import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { doctorReport } from './doctor.mjs';
import { migrateProject } from './migrate.mjs';
import { IN_REPO_DIR, resolveProjectPaths } from './project-paths.mjs';
import { installSkill, uninstallSkill } from './skill-install.mjs';

// The rtd entry the `rtd` service unit runs (bin/rtd: `node runtime/rtd.mjs --work-root <root> --github --loop ...`).
const RTD = fileURLToPath(new URL('../rtd.mjs', import.meta.url));
const USAGE = `usage: roundtable <command> [--repo <path>]
  paths [--json]                       print the resolved project paths
  doctor [--json]                      print the doctor report (writes nothing)
  run [--repo <path>] [-- <rtd args>]  run the rtd loop in the foreground
  migrate [--repo <path>]              move a legacy in-repo layout to the external layout
  skill install [--with-agents] [--skill-root <dir>]
  skill uninstall [--skill-root <dir>]
`;
const UNAVAILABLE = {
  init: 'roundtable init is not available yet (#606)',
};
const OPTIONS = {
  repo: { type: 'string' },
  json: { type: 'boolean' },
  'with-agents': { type: 'boolean' },
  'skill-root': { type: 'string' },
};

/**
 * CLI entry. Returns the exit code: 0 ok, 1 command or doctor failed, 2 usage error or not a git work tree,
 * 3 fail-closed refusal (invalid config or harness table). `deps.launch(argv, { cwd, env })` runs a child process and
 * resolves to its exit code; bin/roundtable provides it, so this module never spawns a process itself.
 */
export async function main(argv, deps = {}) {
  const { env = process.env, home = homedir(), cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr, launch } = deps;
  const dash = argv.indexOf('--');
  const args = dash < 0 ? argv : argv.slice(0, dash);
  const passthrough = dash < 0 ? [] : argv.slice(dash + 1);
  let parsed;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    stderr.write(`roundtable: ${err.message}\n${USAGE}`);
    return 2;
  }
  const { values: v, positionals: [cmd, sub] } = parsed;
  if (Object.hasOwn(UNAVAILABLE, cmd)) {
    stderr.write(`${UNAVAILABLE[cmd]}\n`);
    return 2;
  }
  const repo = resolve(cwd, v.repo ?? '.');
  const paths = () => resolveProjectPaths({ workspace: repo, env, home });

  const commands = {
    async paths() {
      const resolved = await paths();
      stdout.write(v.json ? `${JSON.stringify(resolved)}\n` : Object.entries(resolved).map(([key, value]) => `${key}=${value}\n`).join(''));
      return 0;
    },
    async doctor() {
      const { lines, failed } = await doctorReport({ repo, env, home });
      stdout.write(v.json ? `${JSON.stringify({ lines, failed })}\n` : lines.map((line) => `${line}\n`).join(''));
      return failed ? 1 : 0;
    },
    async run() {
      const resolved = await paths();
      const workRoot = resolved.layout === 'external' ? join(resolved.anchorRoot, IN_REPO_DIR) : resolved.inRepoDir;
      return launch([RTD, '--work-root', workRoot, '--github', '--loop', ...passthrough], { cwd: resolved.repoRoot, env });
    },
    async migrate() {
      const { migrated, leftovers } = await migrateProject({ repoRoot: repo, env, home });
      if (!migrated) {
        stdout.write('nothing to migrate\n');
        return 0;
      }
      stdout.write('migrated; leftovers kept, delete by hand if unwanted:\n');
      for (const path of leftovers) stdout.write(`${path}\n`);
      return 0;
    },
    async skill() {
      const skillRoot = v['skill-root'] ? resolve(cwd, v['skill-root']) : home;
      if (sub !== 'install' && sub !== 'uninstall') {
        stderr.write(USAGE);
        return 2;
      }
      const result = sub === 'install'
        ? await installSkill({ skillRoot, withAgents: v['with-agents'] })
        : await uninstallSkill({ skillRoot });
      for (const path of result.written) stdout.write(`wrote ${relative(skillRoot, path)}\n`);
      for (const path of result.removed) stdout.write(`removed ${relative(skillRoot, path)}\n`);
      return 0;
    },
  };
  if (!Object.hasOwn(commands, cmd)) {
    stderr.write(USAGE);
    return 2;
  }
  try {
    return await commands[cmd]();
  } catch (err) {
    const message = String(err.message).replaceAll(home, '~');
    if (err.code === 'NOT_A_REPO') {
      stderr.write(`roundtable: not a git work tree: ${repo.replaceAll(home, '~')}\n`);
      return 2;
    }
    stderr.write(`roundtable ${cmd}: ${message}\n`);
    return err.code === 'FAIL_CLOSED' ? 3 : 1;
  }
}
