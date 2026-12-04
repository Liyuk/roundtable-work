#!/usr/bin/env node
// CLI for the front Chief session. `status` reads the ledger only; `start` launches the chief role's configured harness.
// RT_AGENT_BIN, when set, is an explicit override: it is run with `chief --front --session <id> --new|--resume` and the prompt on stdin.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile as fsReadFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startFrontChief, statusOf } from '../runtime/lib/front-chief.mjs';
import { childEnv, createAdapterLauncher } from '../runtime/lib/agent-adapter.mjs';
import { dispatchTarget, loadHarnessConfig } from '../runtime/lib/harness.mjs';
import { createSessionStore } from '../runtime/lib/session-store.mjs';
import { createWriteProxy, runHostCommand, startWriteProxy } from '../runtime/lib/gh-write-proxy.mjs';
import { loadRouting, routingFacts } from '../runtime/lib/routing.mjs';
import { IN_REPO_DIR, resolveProjectPaths } from '../runtime/lib/project-paths.mjs';
import { assembleRolePrompt } from '../runtime/lib/role-prompt.mjs';
import { issueTotals, loadUsageLedger, recordUsageRow } from '../runtime/lib/usage-ledger.mjs';
import { checkTokenBudget, loadBudget, saveBudget } from '../runtime/lib/budget.mjs';
import { loadConfigLayers } from '../runtime/lib/config-layers.mjs';
import { assertSafeId } from '../runtime/lib/paths.mjs';

const USAGE = 'usage: front-chief.mjs status|start --workspace <dir> [--role-prompt <file>] [--routing <file>]\n';

const flag = (argv, name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };

function defaultLaunch(command, env) {
  return ({ workspace, sessionId, resume, prompt }) => new Promise((resolve, reject) => {
    const child = spawn(command, ['chief', '--front', '--session', sessionId, resume ? '--resume' : '--new'], { cwd: workspace, env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
    child.stdin.on('error', () => {}); // the launcher may exit without reading the prompt
    child.stdin.end(prompt);
  });
}

export async function main(argv, deps = {}) {
  const { env = process.env, stdout = process.stdout, stderr = process.stderr, readFile = fsReadFile } = deps;
  const [command, ...rest] = argv;
  const workspace = flag(rest, '--workspace');
  if (!workspace) { stderr.write(`missing --workspace\n${USAGE}`); return 1; }
  try {
    if (command === 'status') {
      stdout.write(`${JSON.stringify(await statusOf(workspace, readFile), null, 2)}\n`);
      return 0;
    }
    if (command !== 'start') { stderr.write(USAGE); return 1; }
    // The table is the project overlay, else the global one, else shipped; a workspace that is not a git repo has none.
    const paths = await resolveProjectPaths({ workspace, env }).catch((err) => { if (err.code !== 'NOT_A_REPO') throw err; });
    const config = await loadHarnessConfig(deps.harnessConfig, readFile, paths); // fails closed on an invalid table, before any spawn
    const routing = flag(rest, '--routing');
    const facts = routing ? routingFacts(await loadRouting(routing), Date.now()) : undefined;
    // The chief must be a dispatch row; a native chief is the main session and is never started as a process. RT_AGENT_BIN, when set, is the executable for that row.
    const target = dispatchTarget(config, 'chief', { model: facts?.roles.chief.model }, { env, command: env.RT_AGENT_BIN });
    const socketDir = await mkdtemp(join(tmpdir(), 'rt-gh-'));
    const socketPath = join(socketDir, 'gh.sock');
    const proxy = await startWriteProxy({ socketPath, proxy: createWriteProxy({ repo: env.RT_GH_REPO, execute: (cmd) => (deps.execute ?? runHostCommand)({ ...cmd, cwd: workspace }) }) });
    try {
      // Usage goes to the workspace state root under the issue named by RT_ISSUE; the model comes from --routing when given.
      const root = join(workspace, IN_REPO_DIR);
      const recordUsage = (row) => recordUsageRow(root, row);
      const sessionStore = createSessionStore(paths?.sessionsDir ?? join(root, 'sessions'));
      // Output-token circuit-breaker: warns once at warnRatio of the cap, stops before launch at the cap. Skipped without RT_ISSUE.
      if (env.RT_ISSUE) {
        const { values: limits } = await loadConfigLayers({ name: 'limits', workspace, env });
        const counterPath = join(root, 'state', 'budget', `${assertSafeId(env.RT_ISSUE)}.json`);
        const counters = await loadBudget(counterPath, env.RT_ISSUE);
        const used = issueTotals(await loadUsageLedger(root, env.RT_ISSUE), env.RT_ISSUE).outputTokens;
        const r = checkTokenBudget(counters, { used, cap: limits.maxIssueOutputTokens, warnRatio: limits.warnRatio });
        if (r.counters !== counters) {
          await mkdir(dirname(counterPath), { recursive: true });
          await saveBudget(counterPath, r.counters);
        }
        if (r.decision === 'stop') {
          stderr.write(`budget_exceeded issue=${env.RT_ISSUE} used=${used} cap=${r.cap}\n`);
          return 4;
        }
        if (r.decision === 'warn') stderr.write(`token_budget_warning issue=${env.RT_ISSUE} used=${used} cap=${r.cap}\n`);
      }
      const launch = deps.launch ?? (env.RT_AGENT_BIN
        ? defaultLaunch(target.command, { ...childEnv(env), RT_GH_PROXY_SOCKET: socketPath })
        : createAdapterLauncher({ adapter: target.adapter, command: target.command, env, spawnFn: spawn, proxySocket: socketPath, recordUsage, sessionStore }));
      const roleFile = flag(rest, '--role-prompt');
      const rolePrompt = roleFile ? await readFile(roleFile, 'utf8') : await assembleRolePrompt('chief', { readFile });
      const result = await startFrontChief({ workspace, launch, rolePrompt, readFile, issue: env.RT_ISSUE, model: target.model });
      if (!result.started) { stderr.write('already running: another front Chief session holds the lock\n'); return 3; }
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    } finally {
      await proxy.close();
      await rm(socketDir, { recursive: true, force: true });
    }
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
