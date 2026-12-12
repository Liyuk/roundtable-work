import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { deriveRepo, readGitHub } from '../scripts/rt-bench/github.mjs';
import { computeC } from '../scripts/rt-bench/metrics-cost.mjs';
import { collect, main } from '../scripts/rt-bench.mjs';

const NOW_ISO = '2026-11-17T00:00:00.000Z';
const NOW = Date.parse(NOW_ISO);

function memoryIo(files = {}, githubRun) {
  const io = {
    files: { ...files },
    out: '',
    err: '',
    githubRun,
    async readText(path) {
      return path in io.files ? io.files[path] : null;
    },
    async appendText(path, text) {
      io.files[path] = (io.files[path] ?? '') + text;
    },
    stdout(text) {
      io.out += text;
    },
    stderr(text) {
      io.err += text;
    },
  };
  return io;
}

const FIXTURE_ISSUES = [
  {
    number: 10,
    createdAt: '2026-11-15T10:00:00Z',
    closedAt: '2026-11-16T10:00:00Z',
    labels: [{ name: 'rt:self' }, { name: 'bug' }],
    body: 'Self issue body',
  },
  {
    number: 11,
    createdAt: '2026-11-15T12:00:00Z',
    closedAt: null,
    labels: [],
    body: null,
  },
];

const FIXTURE_PRS = [
  {
    number: 20,
    title: 'Fix issue 10',
    mergedAt: '2026-11-16T10:00:00Z',
    closingIssuesReferences: [{ number: 10 }],
    body: 'Closes #10',
  },
  {
    number: 21,
    title: 'Revert "Bad change"',
    mergedAt: '2026-11-16T11:00:00Z',
    closingIssuesReferences: [],
    body: 'Some context\nRevert of #19\n',
  },
  {
    number: 22,
    title: 'Roll back #18',
    mergedAt: '2026-11-16T12:00:00Z',
    closingIssuesReferences: [{ number: 11 }],
    body: 'revertOf: #18',
  },
];

function fakeRunner(issues = FIXTURE_ISSUES, prs = FIXTURE_PRS, calls = []) {
  return async (args) => {
    calls.push(args);
    if (args[0] === 'issue') return issues;
    if (args[0] === 'pr') return prs;
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
}

test('deriveRepo uses explicit --repo, then <owner>__<repo> basename, else null', () => {
  assert.equal(deriveRepo({ repo: 'acme/widget' }), 'acme/widget');
  assert.equal(deriveRepo({ repo: 'acme/widget', projectDir: '/x/other__proj' }), 'acme/widget');
  assert.equal(deriveRepo({ projectDir: '/Users/dev/.roundtable/projects/Liyuk__roundtable-work' }), 'Liyuk/roundtable-work');
  assert.equal(deriveRepo({ projectDir: '/tmp/rt-bench-proj-1234' }), null);
  assert.equal(deriveRepo({ repo: 'not-a-repo', projectDir: '/tmp/plain' }), null);
  assert.equal(deriveRepo({}), null);
});

test('readGitHub calls fixed gh commands and normalizes issues and PRs', async () => {
  const calls = [];
  const result = await readGitHub({
    repo: 'acme/widget',
    run: fakeRunner(FIXTURE_ISSUES, FIXTURE_PRS, calls),
    now: () => NOW,
  });

  assert.deepEqual(calls, [
    ['issue', 'list', '--repo', 'acme/widget', '--state', 'all', '--limit', '1000', '--json', 'number,createdAt,closedAt,labels,body'],
    ['pr', 'list', '--repo', 'acme/widget', '--state', 'merged', '--limit', '1000', '--json', 'number,title,mergedAt,closingIssuesReferences,body'],
  ]);
  assert.equal(result.asOf, NOW);
  assert.deepEqual(result.issues, [
    { number: 10, createdAt: '2026-11-15T10:00:00Z', closedAt: '2026-11-16T10:00:00Z', labels: ['rt:self', 'bug'], body: 'Self issue body' },
    { number: 11, createdAt: '2026-11-15T12:00:00Z', closedAt: null, labels: [], body: '' },
  ]);
  assert.deepEqual(result.prs, [
    { number: 20, title: 'Fix issue 10', mergedAt: '2026-11-16T10:00:00Z', closes: [10], revertOf: undefined },
    { number: 21, title: 'Revert "Bad change"', mergedAt: '2026-11-16T11:00:00Z', closes: [], revertOf: 19 },
    { number: 22, title: 'Roll back #18', mergedAt: '2026-11-16T12:00:00Z', closes: [11], revertOf: 18 },
  ]);
});

test('collect populates github source and computeC returns measurable C1 and C2', async () => {
  const proj = '/fixture/acme__widget';
  const usageLine = JSON.stringify({
    at: '2026-11-16T09:00:00.000Z',
    issue: 10,
    inTok: 40000,
    outTok: 10000,
    parseOk: true,
    cost: 0.15,
  });
  const io = memoryIo({
    [join(proj, 'state', 'usage.jsonl')]: `${usageLine}\n`,
  });

  const before = Date.now();
  const sources = await collect(io, proj, {
    projectDir: proj,
    githubRun: fakeRunner(),
  });
  const after = Date.now();

  assert.ok(sources.github.asOf >= before && sources.github.asOf <= after);
  assert.equal(sources.github.issues.length, 2);
  assert.equal(sources.github.prs.length, 3);

  const [c1, c2] = computeC({ now: NOW, sources });
  assert.equal(c1.id, 'C1');
  assert.equal(c1.measurable, true);
  assert.equal(c1.value, 50000);
  assert.equal(c2.id, 'C2');
  assert.equal(c2.measurable, true);
  assert.equal(c2.value, 0.15);
});

test('failing gh runner logs one stderr line and --summary still exits 0', async () => {
  const proj = '/fixture/acme__widget';
  const failingRun = async () => {
    throw new Error('gh auth required');
  };
  const io = memoryIo({}, failingRun);

  const code = await main(['--summary', '--project-dir', proj, '--now', NOW_ISO], io);
  assert.equal(code, 0);
  const errLines = io.err.trimEnd().split('\n').filter(Boolean);
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /github reader failed/);
  assert.match(io.out, /^\| Dim \| Sub-metric \| Current value \| Level \| Level-5 target \|/m);
  assert.match(io.out, /Scores: U \d · L \d · I \d · D \d · overall \d/);
});

test('--no-github skips the runner even when --repo is provided', async () => {
  const calls = [];
  const io = memoryIo({}, fakeRunner(FIXTURE_ISSUES, FIXTURE_PRS, calls));

  const code = await main(['--summary', '--repo', 'acme/widget', '--no-github', '--now', NOW_ISO], io);
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.equal(io.err, '');
});
