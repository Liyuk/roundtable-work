import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReviewerPrompt, reviewInSession, runSeparateReviewer } from '../../runtime/lib/reviewer-session.mjs';
import { runGates } from '../../runtime/lib/gates.mjs';

const GATE0 = 'Gate 0 passed: 412 tests, 0 failures on head h1';

async function fakePi(dir, firstLine) {
  const file = join(dir, 'fake-pi');
  await writeFile(file, `#!/bin/sh
echo $$ > "$RT_FAKE_PID_FILE"
printf '%s' "$@" > "$RT_FAKE_ARGS_FILE"
printf '%s\\n' '${firstLine}'
echo 'Reviewed the diff against the acceptance criteria and found no defects in the changed behaviour.'
`);
  await chmod(file, 0o755);
  return file;
}

async function withFake(firstLine, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'rt244-reviewer-'));
  try {
    const command = await fakePi(dir, firstLine);
    const env = { ...process.env, RT_REVIEWER_COMMAND: command, RT_FAKE_PID_FILE: join(dir, 'pid'), RT_FAKE_ARGS_FILE: join(dir, 'args') };
    await fn({ env, dir });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('the reviewer prompt carries the recorded Gate 0 summary and forbids running tests', () => {
  const prompt = buildReviewerPrompt({ head: 'h1', gate0Summary: GATE0 });
  assert.match(prompt, /Gate 0 passed: 412 tests, 0 failures on head h1/);
  assert.match(prompt, /Verdict: pass.*Verdict: reject.*Verdict: block/s);
  assert.match(prompt, /do not run tests/i);
});

test('the separate reviewer runs in another OS process and its verdict is an independent Gate 1 pass', async () => {
  await withFake('Verdict: pass', async ({ env, dir }) => {
    const result = await runSeparateReviewer({ head: 'h1', gate0Summary: GATE0, env });
    const childPid = Number(await readFile(join(dir, 'pid'), 'utf8'));
    assert.notEqual(result.pid, process.pid);
    assert.equal(result.pid, childPid);
    assert.equal(result.exitCode, 0);
    assert.deepEqual({ status: result.status, head: result.head, independent: result.independent }, { status: 'pass', head: 'h1', independent: true });
    assert.match(await readFile(join(dir, 'args'), 'utf8'), /Gate 0 passed: 412 tests/);
  });
});

test('a rejected verdict from the separate reviewer is not a pass', async () => {
  await withFake('Verdict: reject', async ({ env }) => {
    const result = await runSeparateReviewer({ head: 'h1', gate0Summary: GATE0, env });
    assert.equal(result.status, 'reject');
  });
});

test('the legacy Chinese first line is still accepted as a pass alias', async () => {
  await withFake('审查结论：通过', async ({ env }) => {
    assert.equal((await runSeparateReviewer({ head: 'h1', gate0Summary: GATE0, env })).status, 'pass');
  });
});

test('a separate reviewer without a verdict line is blocked, not passed', async () => {
  await withFake('Verdict: maybe', async ({ env }) => {
    const result = await runSeparateReviewer({ head: 'h1', gate0Summary: GATE0, env });
    assert.equal(result.status, 'blocked');
  });
});

test('the independent reviewer pass is accepted by runGates as Gate 1', async () => {
  await withFake('Verdict: pass', async ({ env }) => {
    const records = new Map();
    const result = await runGates({
      issue: '244', head: 'h1', tree: 't1', changedFiles: [], models: { reviewer: 'pi' },
      state: { async get(id) { return records.get(id); }, async put(id, value) { records.set(id, structuredClone(value)); } },
      gates: {
        async gate0() { return { passed: true }; },
        reviewer: ({ head }) => runSeparateReviewer({ head, gate0Summary: GATE0, env }),
      },
      ci: { async requiredGreen() { return { green: true }; } },
      merge: { async squash() { return { merged: true }; } },
      github: { async getPullRequest() { return { body: 'Closes #244' }; }, async recordedEscalationApproval() { return null; }, async addLabel() {} },
    });
    assert.equal(result.status, 'merged');
    assert.ok(records.get('244').passed.includes('gate1'));
  });
});

test('single-session review is marked not independent and never passes Gate 1', async () => {
  const result = await reviewInSession({ head: 'h1', gate0Summary: GATE0, review: async (prompt) => {
    assert.match(prompt, /Gate 0 passed: 412 tests/);
    return 'Verdict: pass';
  } });
  assert.equal(result.independent, false);
  assert.equal(result.note, 'not independent');

  const records = new Map();
  const gated = await runGates({
    issue: '244', head: 'h1', tree: 't1', changedFiles: [], models: { reviewer: 'pi' },
    state: { async get(id) { return records.get(id); }, async put(id, value) { records.set(id, structuredClone(value)); } },
    gates: { async gate0() { return { passed: true }; }, reviewer: async () => result },
    ci: { async requiredGreen() { return { green: true }; } },
    merge: { async squash() { throw new Error('must not merge'); } },
    github: { async getPullRequest() { return { body: 'Closes #244' }; }, async recordedEscalationApproval() { return null; }, async addLabel() {} },
  });
  assert.equal(gated.status, 'blocked');
  assert.equal(gated.gate, 'gate1');
  assert.ok(!records.get('244')?.passed.includes('gate1'));
});

const PRIOR = [
  { finding_id: 'F1', disposition: 'accept', reason: 'null guard added', evidence: 'runtime/x.mjs:12' },
  { finding_id: 'F2', disposition: 'reject', reason: 'behaviour is intended', evidence: 'a1b2c3d' },
];

test('prior triage rows are rendered with an instruction to verify accepted fixes and challenge rejections', () => {
  const prompt = buildReviewerPrompt({ head: 'h1', gate0Summary: GATE0, previousTriage: PRIOR });
  for (const row of PRIOR) assert.ok(prompt.includes(`${row.finding_id} | ${row.disposition}`));
  assert.match(prompt, /verify.*accepted/i);
  assert.match(prompt, /challenge.*rejection/i);
});

test('an absent or empty previousTriage leaves the reviewer prompt unchanged', () => {
  const base = buildReviewerPrompt({ head: 'h1', gate0Summary: GATE0 });
  assert.equal(buildReviewerPrompt({ head: 'h1', gate0Summary: GATE0, previousTriage: undefined }), base);
  assert.equal(buildReviewerPrompt({ head: 'h1', gate0Summary: GATE0, previousTriage: [] }), base);
});

test('the separate reviewer and the single-session review forward previousTriage into the prompt', async () => {
  await withFake('Verdict: pass', async ({ env, dir }) => {
    await runSeparateReviewer({ head: 'h1', gate0Summary: GATE0, previousTriage: PRIOR, env });
    assert.match(await readFile(join(dir, 'args'), 'utf8'), /F1 \| accept.*F2 \| reject/s);
  });
  let seen;
  await reviewInSession({ head: 'h1', gate0Summary: GATE0, previousTriage: PRIOR, review: async (prompt) => { seen = prompt; return 'Verdict: pass'; } });
  assert.match(seen, /F1 \| accept.*F2 \| reject/s);
});
