// RT_HOME disappears under a live scheduler (#687 b): one stall alert on stderr, one run of $RT_STALL_ALERT_CMD, then exit 3. Temp RT_HOME only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sched = join(dirname(fileURLToPath(import.meta.url)), '..', 'rt-sched.py');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(cond, ms = 20_000) {
  for (let t = 0; t < ms; t += 50) {
    if (cond()) return true;
    await sleep(50);
  }
  return false;
}

// Start the real scheduler (poll 1 s, gh stubbed to /bin/false), let it run a cycle, then break RT_HOME with `breakHome`.
async function runAndBreak(breakHome) {
  const base = mkdtempSync(join(tmpdir(), 'rt-sched-stall-'));
  const home = join(base, 'home');
  const alertLog = join(base, 'alert.log');
  try {
    mkdirSync(join(home, 'state'), { recursive: true });
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'config.env'), 'RT_POLL=1\nRT_WORKERS=0\n');
    const child = spawn('python3', [sched], {
      env: { ...process.env, RT_HOME: home, RT_GH_REAL: '/bin/false', RT_STALL_ALERT_CMD: `echo "$RT_STALL_KIND" >> '${alertLog}'` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exited = new Promise((r) => child.on('exit', (code) => r(code)));
    const started = await until(() => existsSync(join(home, 'logs', 'sched.log')) && readFileSync(join(home, 'logs', 'sched.log'), 'utf8').includes('rt-sched start'));
    assert.ok(started, 'scheduler did not start');
    await sleep(1500);
    breakHome(home, base);
    const code = await Promise.race([exited, sleep(30_000).then(() => 'timeout')]);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.notEqual(code, 'timeout', 'scheduler kept running after RT_HOME went away');
    const external = existsSync(alertLog) ? readFileSync(alertLog, 'utf8').split('\n').filter(Boolean) : [];
    return { code, external, alerts: err.split('\n').filter((l) => l.includes('RT_HOME') && l.includes('gone')).length };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('rt-sched: RT_HOME removed -> exactly one stall alert, exit 3', async () => {
  const r = await runAndBreak((home) => rmSync(home, { recursive: true, force: true }));
  assert.equal(r.alerts, 1);
  assert.deepEqual(r.external, ['home-gone'], 'the external alert command ran exactly once');
  assert.equal(r.code, 3);
});

test('rt-sched: RT_HOME replaced by a new directory (new inode) -> exactly one stall alert, exit 3', async () => {
  const r = await runAndBreak((home, base) => {
    renameSync(home, join(base, 'old'));
    mkdirSync(home);
  });
  assert.equal(r.alerts, 1);
  assert.deepEqual(r.external, ['home-gone'], 'the external alert command ran exactly once');
  assert.equal(r.code, 3);
});
