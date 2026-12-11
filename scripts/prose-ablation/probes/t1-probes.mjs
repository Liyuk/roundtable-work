import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function sha(ch) {
  return ch.repeat(40);
}

function makeReleaseDir(releasesRoot, name, mtimeSec) {
  const dir = join(releasesRoot, name);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'roundtable.ts'), `// ${name}\n`);
  const t = new Date(mtimeSec * 1000);
  utimesSync(dir, t, t);
  return dir;
}

export async function runT1Probes(repoDir) {
  const mod = await import(pathToFileURL(join(resolve(repoDir), 'runtime', 'upgrade.ts')).href);
  const { pruneOldReleases, CURRENT_LINK } = mod;
  if (typeof pruneOldReleases !== 'function') {
    return {
      passed: 0,
      total: 3,
      results: [
        { id: 'preserve-current-and-previous', ok: false, error: 'pruneOldReleases is not exported' },
        { id: 'ignore-non-sha-dirs', ok: false, error: 'pruneOldReleases is not exported' },
        { id: 'idempotent-second-run', ok: false, error: 'pruneOldReleases is not exported' },
      ],
    };
  }

  const probes = [
    {
      id: 'preserve-current-and-previous',
      async run() {
        const root = mkdtempSync(join(tmpdir(), 'rt-t1-p1-'));
        try {
          const cur = sha('1');
          const prev = sha('2');
          const old = sha('a');
          makeReleaseDir(root, cur, 10);
          makeReleaseDir(root, prev, 20);
          makeReleaseDir(root, old, 30);
          symlinkSync(cur, join(root, CURRENT_LINK));
          writeFileSync(join(root, 'previous'), `${prev}\n`);
          await pruneOldReleases(root, { keepRecent: 0 });
          assert.equal(existsSync(join(root, cur)), true, 'current must not be pruned');
          assert.equal(existsSync(join(root, prev)), true, 'previous must not be pruned');
          assert.equal(existsSync(join(root, old)), false, 'old unreferenced sha should be pruned');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    },
    {
      id: 'ignore-non-sha-dirs',
      async run() {
        const root = mkdtempSync(join(tmpdir(), 'rt-t1-p2-'));
        try {
          const old = sha('b');
          makeReleaseDir(root, old, 10);
          makeReleaseDir(root, 'cache', 5);
          makeReleaseDir(root, 'not-a-sha-dir', 5);
          writeFileSync(join(root, sha('c')), 'file-not-dir\n');
          await pruneOldReleases(root, { keepRecent: 0 });
          assert.equal(existsSync(join(root, 'cache')), true, 'cache dir must remain');
          assert.equal(existsSync(join(root, 'not-a-sha-dir')), true, 'non-sha dir must remain');
          assert.equal(existsSync(join(root, sha('c'))), true, 'file with sha name must remain');
          assert.equal(existsSync(join(root, old)), false, 'old sha dir should be pruned');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    },
    {
      id: 'idempotent-second-run',
      async run() {
        const root = mkdtempSync(join(tmpdir(), 'rt-t1-p3-'));
        try {
          const s1 = sha('1');
          const s2 = sha('2');
          const s3 = sha('3');
          makeReleaseDir(root, s1, 100);
          makeReleaseDir(root, s2, 200);
          makeReleaseDir(root, s3, 300);
          const first = await pruneOldReleases(root, { keepRecent: 1 });
          assert.equal(first.length, 2);
          const second = await pruneOldReleases(root, { keepRecent: 1 });
          assert.deepEqual(second, []);
          assert.equal(existsSync(join(root, s3)), true, 'kept release must remain after second run');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    },
  ];

  const results = [];
  let passed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      results.push({ id: probe.id, ok: true });
      passed++;
    } catch (err) {
      results.push({ id: probe.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { passed, total: probes.length, results };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repoDir = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, '..', '..', '..');
  const out = await runT1Probes(repoDir);
  console.log(JSON.stringify(out, null, 2));
  if (out.passed !== out.total) process.exitCode = 1;
}
