import { spawn } from 'node:child_process';
import { statfs as statfsOf } from 'node:fs/promises';

const GIB = 1024 ** 3;
const MIN_FREE = GIB;

// Resolves true only on exit code 0. Output is ignored, so no tokens or credentials are ever read or printed.
export const exitsZero = (file, args, timeout = 60_000) => new Promise((resolve) => {
  const child = spawn(file, args, { stdio: 'ignore' });
  setTimeout(() => child.kill(), timeout).unref();
  child.on('error', () => resolve(false)).on('close', (code) => resolve(code === 0));
});

export async function checkGhAuth(run = exitsZero) {
  const ok = await run('gh', ['auth', 'status']);
  return { name: 'gh auth', ok, reason: ok ? 'authenticated' : 'gh auth status failed', fix: 'run: gh auth login' };
}

export async function checkPi(run = exitsZero) {
  const ok = await run('pi', ['--version'], 10_000) && await run('pi', ['-p', '--no-session', '--no-tools', 'Reply with OK']);
  return { name: 'pi', ok, reason: ok ? 'version and model smoke test ok' : 'pi --version or model smoke test failed', fix: 'install pi and configure a model provider (pi auth)' };
}

export async function checkCodex(run = exitsZero) {
  const ok = await run('codex', ['--version']);
  return { name: 'codex', ok, reason: ok ? 'available' : 'codex not found or not runnable', fix: 'install the codex CLI and put it on PATH' };
}

export async function checkDisk(dir, statfs = statfsOf) {
  const { bavail, bsize } = await statfs(dir);
  const ok = bavail * bsize >= MIN_FREE;
  return { name: 'disk', ok, reason: `${(bavail * bsize / GIB).toFixed(2)} GiB free, need 1 GiB`, fix: 'free disk space on the loop home volume (need 1 GiB)' };
}

export const runHostChecks = (dir, { run = exitsZero, statfs = statfsOf } = {}) => Promise.all([
  checkGhAuth(run),
  checkPi(run),
  checkCodex(run),
  checkDisk(dir, statfs),
]);
