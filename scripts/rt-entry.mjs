import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile as fsReadFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAdapterLauncher } from '../runtime/lib/agent-adapter.mjs';
import { dispatchTarget, loadHarnessConfig } from '../runtime/lib/harness.mjs';
import { daemonStatePaths } from '../runtime/lib/daemon-loop.mjs';
import { assertSafeId } from '../runtime/lib/paths.mjs';
import { IN_REPO_DIR, resolveProjectPaths } from '../runtime/lib/project-paths.mjs';
import { loadRouting, renderRolePrompt, routingFacts } from '../runtime/lib/routing.mjs';
import { createSessionStore } from '../runtime/lib/session-store.mjs';
import { buildReviewerPrompt } from '../runtime/lib/reviewer-session.mjs';
import { loadTriageRows } from '../runtime/lib/triage-rows.mjs';
import { recordUsageRow } from '../runtime/lib/usage-ledger.mjs';

const execFileAsync = promisify(execFile);
const USAGE = 'usage: rt-fix.mjs|rt-review.mjs --workspace <dir> [--config <file>] [--task <text> | --gate0 <file>] [--issue <id>]\n';
const FIX_PREFIX = 'Bug fix without an issue number. Make the smallest change that fixes the bug and report evidence.';
const NO_GATE0 = 'No Gate 0 summary was recorded; do not assume tests passed.';

const flag = (argv, name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
// The workspace's project paths select the settings table; a workspace that is not a git repo has none (shipped table).
const projectPathsOf = (workspace, env) => resolveProjectPaths({ workspace, env }).catch((err) => { if (err.code !== 'NOT_A_REPO') throw err; });
const gitHead = async (workspace) => (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace })).stdout.trim();

// Shared path: read config before any spawn, pick the role's harness, launch once as a new session with no resume.
async function launchRole(argv, deps, role, promptOf) {
  const { env = process.env, stdout = process.stdout, stderr = process.stderr, spawnFn = spawn, harnessConfig, readFile = fsReadFile, randomId = randomUUID, git = gitHead, now = Date.now() } = deps;
  const workspace = flag(argv, '--workspace');
  if (!workspace) { stderr.write(`missing --workspace\n${USAGE}`); return 1; }
  try {
    const paths = await projectPathsOf(workspace, env);
    const config = await loadHarnessConfig(flag(argv, '--config') ?? harnessConfig, readFile, paths);
    const name = role(config);
    const routing = flag(argv, '--routing');
    const facts = routing ? routingFacts(await loadRouting(routing), now) : null;
    const target = dispatchTarget(config, name, { model: facts?.roles[name].model }, { env }); // refuses native roles and unlisted launches
    const prompt = await promptOf({ argv, workspace, readFile, git, facts });
    // Usage rows go to the workspace state root; the issue comes from RT_ISSUE, and no row is recorded without one.
    const root = join(workspace, IN_REPO_DIR);
    const recordUsage = (row) => mkdir(root, { recursive: true }).then(() => recordUsageRow(root, row));
    // Thread ids go to the project's sessions dir; a workspace that is not a repo keeps them under its state root.
    const sessionStore = createSessionStore(paths?.sessionsDir ?? join(root, 'sessions'));
    const launch = createAdapterLauncher({ adapter: target.adapter, command: target.command, env, spawnFn, recordUsage, sessionStore });
    return await launch({ workspace, sessionId: randomId(), resume: false, prompt, issue: env.RT_ISSUE, role: name, model: target.model });
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 1;
  }
}

/** Bug fix without an issue: runs the implementer role's harness with the task text. */
export function fixMain(argv, deps = {}) {
  const stderr = deps.stderr ?? process.stderr;
  if (!flag(argv, '--task')) { stderr.write(`missing --task\n${USAGE}`); return Promise.resolve(1); }
  if (!flag(argv, '--routing')) { stderr.write(`missing --routing\n${USAGE}`); return Promise.resolve(1); }
  return launchRole(argv, deps, (config) => config.implementerRole, ({ facts }) => renderRolePrompt(`${FIX_PREFIX}\n\n${flag(argv, '--task')}`, facts));
}

/** Independent review: runs the reviewer role's harness as a new process and session. */
export function reviewMain(argv, deps = {}) {
  return launchRole(argv, deps, () => 'reviewer', async ({ argv: a, workspace, readFile, git }) => {
    const gate0 = flag(a, '--gate0');
    const gate0Summary = gate0 ? await readFile(gate0, 'utf8') : NO_GATE0;
    const issue = flag(a, '--issue');
    const triageFile = flag(a, '--triage-file') ?? (issue && join(daemonStatePaths(join(workspace, IN_REPO_DIR)).stateDir, 'triage', `${assertSafeId(issue)}.json`));
    const previousTriage = triageFile ? await loadTriageRows(triageFile) : [];
    return buildReviewerPrompt({ head: await git(workspace), gate0Summary, previousTriage });
  });
}
