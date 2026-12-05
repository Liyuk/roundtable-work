import test from 'node:test';
import assert from 'node:assert/strict';
import { hostSample } from '../../runtime/lib/daemon-loop.mjs';

const MEMINFO = 'MemTotal:       16000000 kB\nMemAvailable:    4000000 kB\n';
const PSI = 'some avg10=1.00 avg60=3.50 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';

// A /proc reader stub: returns the text for a known path and records every path it was asked for.
function procStub(files) {
  const asked = [];
  const proc = (file) => { asked.push(file); return files[file]; };
  return { proc, asked };
}

test('on darwin the host sample reads no /proc file and the ratio is os free over total', () => {
  const { proc, asked } = procStub({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': PSI });
  const s = hostSample({ platform: 'darwin', proc, free: () => 2, total: () => 8 });
  assert.deepEqual(asked, []);
  assert.equal(s.memAvailableRatio, 0.25);
  assert.equal(s.memAvailableMiB, undefined);
  assert.equal(s.memPsiAvg60, undefined);
});

test('on linux the host sample reads MemAvailable and memory PSI from /proc', () => {
  const { proc, asked } = procStub({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': PSI });
  const s = hostSample({ platform: 'linux', proc, free: () => 2, total: () => 8 });
  assert.deepEqual(asked, ['/proc/meminfo', '/proc/pressure/memory']);
  assert.equal(s.memAvailableRatio, 0.25);
  assert.equal(s.memAvailableMiB, 4000000 / 1024);
  assert.equal(s.memPsiAvg60, 3.5);
});

test('on linux with /proc unreadable the ratio falls back to os free memory and MiB and PSI stay undefined', () => {
  const { proc } = procStub({});
  const s = hostSample({ platform: 'linux', proc, free: () => 2, total: () => 8 });
  assert.equal(s.memAvailableRatio, 0.25);
  assert.equal(s.memAvailableMiB, undefined);
  assert.equal(s.memPsiAvg60, undefined);
});
