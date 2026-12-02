import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `roundtable init` CLI tests. Every run uses temp directories and injected paths; the tracked runtime/ files are only copied.
const root = fileURLToPath(new URL('..', import.meta.url));
const init = join(root, 'scripts', 'init.mjs');
const doctor = join(root, 'scripts', 'doctor.mjs');
const rtd = join(root, 'bin', 'rtd');
const SHIPPED = ['harness.config.json', 'e2e.config.json', 'defaults/autonomy.json'];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, 'runtime');
  for (const file of SHIPPED) {
    mkdirSync(join(runtimeDir, file, '..'), { recursive: true });
    cpSync(join(root, 'runtime', file), join(runtimeDir, file));
  }
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  return { dir, runtimeDir, workspace, host: join(dir, 'host', 'autonomy.json') };
}

const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

// Every area set by flags, plus an autonomy override written to the injected host path.
const everyArea = (f) => [
  '--yes', '--workspace', f.workspace, '--runtime-dir', f.runtimeDir,
  '--role', 'developer=dispatch:pi:tokenarmy/example-execution-model',
  '--role', 'chief=dispatch:pi:tokenarmy/claude-sonnet-5-5',
  '--intake', 'news=adapters/news.mjs',
  '--im-channel', 'ops=webhook:OPS_HOOK_URL',
  '--im-route', 'merge-notice=ops',
  '--e2e-command', 'npm test', '--e2e-timeout-ms', '900000',
  '--autonomy', 'silentPaths=docs/**,test/**', '--autonomy', 'notifyTtlDays=3',
  '--autonomy-host', f.host,
];

test('flag-driven init sets every area, writes no daemon state, and the doctor validates the result', (t) => {
  const f = fixture(t);
  const r = run(init, everyArea(f));
  assert.equal(r.status, 0, r.stderr);

  const harness = json(join(f.runtimeDir, 'harness.config.json'));
  assert.deepEqual(harness.roles.developer, { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'tokenarmy/example-execution-model' });
  assert.deepEqual(harness.roles.chief, { mode: 'dispatch', harness: 'pi', family: 'sonnet', model: 'tokenarmy/claude-sonnet-5-5' });
  assert.equal(harness.roles.reviewer, undefined);
  assert.deepEqual(json(join(f.workspace, 'runtime', 'intake-sources.config.json')), { sources: [{ name: 'news', module: 'adapters/news.mjs' }] });
  assert.deepEqual(json(join(f.workspace, '.roundtable', 'im-routes.json')).channels, { ops: { type: 'webhook', urlEnv: 'OPS_HOOK_URL' } });
  assert.deepEqual(json(join(f.workspace, '.roundtable', 'im-routes.json')).routes, { 'merge-notice': ['ops'] });
  const e2e = json(join(f.runtimeDir, 'e2e.config.json'));
  assert.deepEqual(e2e.e2e, { command: 'npm test', timeoutMs: 900000 });
  assert.deepEqual(json(f.host), { silentPaths: ['docs/**', 'test/**'], notifyTtlDays: 3 });
  assert.equal(existsSync(join(f.workspace, '.roundtable', 'state')), false, 'init must not start the daemon or create state');

  const d = run(doctor, ['--json', '--target', f.workspace, '--runtime-dir', f.runtimeDir, '--autonomy-host', f.host]);
  assert.equal(d.status, 0, d.stderr);
  const files = JSON.parse(d.stdout).configFiles;
  assert.ok(files.length >= 5);
  assert.ok(files.every((c) => c.ok), JSON.stringify(files));
});

test('re-running the same input exits 0 and leaves every file byte-identical', (t) => {
  const f = fixture(t);
  assert.equal(run(init, everyArea(f)).status, 0);
  const paths = [join(f.runtimeDir, 'harness.config.json'), join(f.runtimeDir, 'e2e.config.json'), f.host,
    join(f.workspace, 'runtime', 'intake-sources.config.json'), join(f.workspace, '.roundtable', 'im-routes.json')];
  const before = paths.map((p) => [readFileSync(p), statSync(p).mtimeMs]);
  const again = run(init, everyArea(f));
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /^written /m);
  paths.forEach((p, i) => {
    assert.deepEqual(readFileSync(p), before[i][0], p);
    assert.equal(statSync(p).mtimeMs, before[i][1], `${p} was rewritten`);
  });
});

test('a loosening autonomy value is ignored and reported, never written as a wider allow-list', (t) => {
  const f = fixture(t);
  const r = run(init, ['--yes', '--runtime-dir', f.runtimeDir, '--workspace', f.workspace,
    '--autonomy', 'kinds=merge,deploy-prod', '--autonomy', 'notifyTtlDays=30', '--autonomy', 'safetyApprover=anyone',
    '--autonomy-host', f.host]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /kinds:deploy-prod/);
  assert.match(r.stderr, /notifyTtlDays/);
  assert.match(r.stderr, /safetyApprover/);
  assert.deepEqual(json(f.host), { kinds: ['merge'], notifyTtlDays: 7, safetyApprover: 'decider' });
  assert.doesNotMatch(readFileSync(f.host, 'utf8'), /deploy-prod|anyone|30/);
});

test('a loosening value against an existing tighter host file is ignored; the stored key keeps its host value', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.host, '..'), { recursive: true });
  writeFileSync(f.host, JSON.stringify({ silentPaths: ['docs/**'], notifyTtlDays: 3 }));
  const r = run(init, ['--yes', '--runtime-dir', f.runtimeDir, '--workspace', f.workspace,
    '--autonomy', 'notifyTtlDays=30', '--autonomy', 'silentPaths=docs/**,test/**', '--autonomy-host', f.host]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /ignored, not written: notifyTtlDays/);
  assert.match(r.stderr, /silentPaths:test\/\*\*/);
  assert.deepEqual(json(f.host), { silentPaths: ['docs/**'], notifyTtlDays: 3 });
});

test('a tightening value against an existing host file is applied as the narrower value', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.host, '..'), { recursive: true });
  writeFileSync(f.host, JSON.stringify({ silentPaths: ['docs/**', 'test/**', 'README.md'], notifyTtlDays: 7 }));
  const r = run(init, ['--yes', '--runtime-dir', f.runtimeDir, '--workspace', f.workspace,
    '--autonomy', 'silentPaths=docs/**', '--autonomy', 'notifyTtlDays=2', '--autonomy-host', f.host]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(json(f.host), { silentPaths: ['docs/**'], notifyTtlDays: 2 });
});

test('a missing host file gets the defaults-based override, as before', (t) => {
  const f = fixture(t);
  const r = run(init, ['--yes', '--runtime-dir', f.runtimeDir, '--workspace', f.workspace,
    '--autonomy', 'silentPaths=docs/**,test/**', '--autonomy', 'notifyTtlDays=30', '--autonomy-host', f.host]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /notifyTtlDays/);
  assert.deepEqual(json(f.host), { silentPaths: ['docs/**', 'test/**'], notifyTtlDays: 7 });
});

test('autonomy values need an explicit --autonomy-host; without it nothing is written', (t) => {
  const f = fixture(t);
  const r = run(init, ['--yes', '--runtime-dir', f.runtimeDir, '--workspace', f.workspace, '--autonomy', 'notifyTtlDays=3']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--autonomy-host/);
  assert.equal(existsSync(join(f.workspace, '.roundtable')), false);
});

test('an IM channel given a value instead of an environment variable name is refused and nothing is written', (t) => {
  const f = fixture(t);
  const r = run(init, ['--yes', '--workspace', f.workspace, '--runtime-dir', f.runtimeDir, '--im-channel', 'ops=webhook:https://hooks.example.invalid/x', '--im-route', 'digest=ops']);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /hooks\.example/);
  assert.equal(existsSync(join(f.workspace, '.roundtable', 'im-routes.json')), false);
});

test('an unsupported role mode is refused with no file changed', (t) => {
  const f = fixture(t);
  const before = readFileSync(join(f.runtimeDir, 'harness.config.json'));
  const r = run(init, ['--yes', '--workspace', f.workspace, '--runtime-dir', f.runtimeDir, '--role', 'developer=host-agent:pi:m']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mode|host-agent/);
  assert.deepEqual(readFileSync(join(f.runtimeDir, 'harness.config.json')), before);
});

test('doctor reports a broken settings table with a specific failure and no paths', (t) => {
  const f = fixture(t);
  const table = json(join(f.runtimeDir, 'harness.config.json'));
  table.roles.developer = { mode: 'dispatch', harness: 'host-agent', model: 'm' };
  writeFileSync(join(f.runtimeDir, 'harness.config.json'), JSON.stringify(table));
  const d = run(doctor, ['--json', '--runtime-dir', f.runtimeDir]);
  assert.equal(d.status, 1);
  const bad = JSON.parse(d.stdout).configFiles.find((c) => c.file === 'runtime/harness.config.json');
  assert.equal(bad.ok, false);
  assert.match(bad.message, /host-agent/);
  assert.doesNotMatch(d.stdout, new RegExp(f.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const text = run(doctor, ['--runtime-dir', f.runtimeDir]);
  assert.match(text.stdout, /^ {2}config runtime\/harness\.config\.json: INVALID/m);
});

test('doctor reports a broken workspace intake table', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.workspace, 'runtime'));
  writeFileSync(join(f.workspace, 'runtime', 'intake-sources.config.json'), JSON.stringify({ sources: [{ name: 'news' }] }));
  const d = run(doctor, ['--json', '--target', f.workspace, '--runtime-dir', f.runtimeDir]);
  assert.equal(d.status, 1);
  const bad = JSON.parse(d.stdout).configFiles.find((c) => c.file === 'runtime/intake-sources.config.json');
  assert.equal(bad.ok, false);
});

test('bin/rtd init launches scripts/init.mjs with the given flags', (t) => {
  const f = fixture(t);
  const out = execFileSync(process.execPath, [rtd, 'init', '--yes', '--workspace', f.workspace, '--runtime-dir', f.runtimeDir, '--role', 'developer=native'], { encoding: 'utf8' });
  assert.match(out, /harness\.config\.json/);
  assert.deepEqual(json(join(f.runtimeDir, 'harness.config.json')).roles.developer, { mode: 'native' });
});

test('SETUP.md and docs/deploy.md document both init modes and the verification commands', () => {
  const setup = readFileSync(join(root, 'SETUP.md'), 'utf8');
  const deploy = readFileSync(join(root, 'docs', 'deploy.md'), 'utf8');
  for (const term of ['rtd init', '--yes', 'npm run doctor', 'rtd doctor']) assert.ok(setup.includes(term), `SETUP.md: ${term}`);
  for (const term of ['rtd init', '--yes', 'npm run doctor']) assert.ok(deploy.includes(term), `docs/deploy.md: ${term}`);
});
