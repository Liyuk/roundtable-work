import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { doctorReport } from './doctor.mjs';
import { initLoopHome } from './init.mjs';
import { migrateProject } from './migrate.mjs';
import { resolveProjectPaths } from './project-paths.mjs';
import { parseHeartbeat } from '../supervisor/heartbeat.mjs';
import { installSkill, uninstallSkill } from './skill-install.mjs';

// The rtd entry the `rtd` service unit runs (bin/rtd: `node runtime/rtd.mjs --work-root <root> --github --loop ...`).
const RTD = fileURLToPath(new URL('../rtd.mjs', import.meta.url));
const USAGE = `usage: roundtable <command> [--repo <path>]
  init [--repo <path>]                 create the loop home and limits file, then check gh, pi, codex and free disk
  paths [--json]                       print the resolved project paths
  status [--repo <path>]               print the heartbeat summary of the running loop
  doctor [--json]                      print the doctor report (writes nothing)
  run [--repo <path>] [--keep-awake] [-- <rtd args>]  run the rtd loop in the foreground
                                       --keep-awake (macOS only) runs rtd under caffeinate -i
  migrate [--repo <path>]              move a legacy in-repo layout to the external layout
  skill install [--with-agents] [--skill-root <dir>]
  skill uninstall [--skill-root <dir>]
`;
const OPTIONS = {
  repo: { type: 'string' },
  json: { type: 'boolean' },
  'with-agents': { type: 'boolean' },
  'skill-root': { type: 'string' },
  'keep-awake': { type: 'boolean' },
};

/**
 * CLI entry. Returns the exit code: 0 ok, 1 command or doctor failed, 2 usage error or not a git work tree,
 * 3 fail-closed refusal (invalid config or harness table). `deps.launch(argv, { cwd, env })` runs a child process and
 * resolves to its exit code. The direct-run guard below provides it; bin/roundtable only launches this file.
 */
export async function main(argv, deps = {}) {
  const { env = process.env, home = homedir(), cwd = process.cwd(), platform = process.platform, stdout = process.stdout, stderr = process.stderr, launch } = deps;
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
  const repo = resolve(cwd, v.repo ?? '.');
  const paths = () => resolveProjectPaths({ workspace: repo, env, home });

  const commands = {
    async init() {
      const { written, checks } = await initLoopHome(await paths());
      for (const file of written) stdout.write(`wrote ${file.replaceAll(home, '~')}\n`);
      for (const c of checks) stdout.write(c.ok ? `PASS ${c.name}: ${c.reason}\n` : `FAIL ${c.name}: ${c.reason}\n  fix: ${c.fix}\n`);
      return checks.every((c) => c.ok) ? 0 : 1;
    },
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
    async status() {
      const { heartbeatFile } = await paths();
      let text;
      try { text = await readFile(heartbeatFile, 'utf8'); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      const hb = parseHeartbeat(text);
      const where = heartbeatFile.replaceAll(home, '~');
      if (!hb.ok) {
        stderr.write(`roundtable status: ${hb.reason === 'missing' ? `no heartbeat at ${where}` : `invalid heartbeat at ${where}: ${hb.reason}${hb.field ? ` (${hb.field})` : ''}`}\n`);
        return 1;
      }
      const { value: h } = hb;
      const times = [['writtenAt', h.writtenAt], ['daemon.lastCycleAt', h.daemon.lastCycleAt],
        ['frontChief.lastTurnAt', h.frontChief.lastTurnAt], ['lastMaterialProgress.at', h.lastMaterialProgress?.at]];
      const outOfRange = times.find(([, ms]) => ms !== undefined && Number.isNaN(new Date(ms).getTime()));
      if (outOfRange) {
        stderr.write(`roundtable status: invalid heartbeat at ${where}: invalid-time (${outOfRange[0]})\n`);
        return 1;
      }
      const progress = h.lastMaterialProgress ? `${h.lastMaterialProgress.kind} at ${new Date(h.lastMaterialProgress.at).toISOString()}` : 'none';
      stdout.write([
        `writtenAt: ${new Date(h.writtenAt).toISOString()}`,
        `daemon state: ${h.daemon.state}`,
        `daemon lastCycleAt: ${new Date(h.daemon.lastCycleAt).toISOString()}`,
        `frontChief state: ${h.frontChief.state}`,
        `frontChief lastTurnAt: ${new Date(h.frontChief.lastTurnAt).toISOString()}`,
        `lastMaterialProgress: ${progress}`,
      ].map((line) => `${line}\n`).join(''));
      return 0;
    },
    async run() {
      if (v['keep-awake'] && platform !== 'darwin') {
        stderr.write('roundtable: --keep-awake is supported on macOS only\n');
        return 2;
      }
      const resolved = await paths();
      const external = resolved.layout === 'external';
      const workRoot = external ? resolved.anchorRoot : resolved.inRepoDir;
      const wrap = v['keep-awake'] ? ['caffeinate', '-i'] : undefined;
      return launch([RTD, '--work-root', workRoot, ...(external ? ['--anchor', '--repo-root', resolved.repoRoot] : []), '--github', '--loop', ...passthrough], { cwd: resolved.repoRoot, env, wrap });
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

const launch = (argv, { cwd, env, wrap }) => new Promise((resolve) => {
  const [command, args] = wrap ? [wrap[0], [...wrap.slice(1), process.execPath, ...argv]] : [process.execPath, argv];
  spawn(command, args, { cwd, env, stdio: 'inherit' }).on('exit', (code) => resolve(code ?? 1));
});

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2), { launch });
