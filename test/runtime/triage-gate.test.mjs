import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGates } from '../../runtime/lib/gates.mjs';
import { runSeparateReviewer } from '../../runtime/lib/reviewer-session.mjs';
import { createTriageGate } from '../../runtime/lib/triage-rows.mjs';

const GATE0 = 'Gate 0 passed on the current head';
const fence = (rows) => `\`\`\`rt-triage\n${JSON.stringify(rows)}\n\`\`\``;
const BLOCKING = { finding_id: 'F1', disposition: 'blocking', reason: 'missing guard', evidence: 'a.mjs:3 guard absent' };

async function fakeReviewer(dir, reply) {
  const command = join(dir, 'fake-pi');
  await writeFile(command, '#!/bin/sh\nprintf \'%s\' "$@" > "$RT_FAKE_ARGS_FILE"\ncat "$RT_FAKE_REPLY_FILE"\n');
  await chmod(command, 0o755);
  await writeFile(join(dir, 'reply.txt'), reply);
  return { RT_REVIEWER_COMMAND: command, RT_FAKE_ARGS_FILE: join(dir, 'args'), RT_FAKE_REPLY_FILE: join(dir, 'reply.txt') };
}

async function runRound({ file, head, env, ci, squashed }) {
  return runGates({
    issue: '53', head, tree: `tree-${head}`, changedFiles: [], pr: 90, models: { reviewer: 'pi' },
    state: { async get() { return undefined; }, async put() {} },
    store: { async load() { return { ledger: [] }; }, async append() {} },
    gates: {
      async gate0() { return { passed: true }; },
      reviewer: ({ head: reviewed, previousTriage }) => runSeparateReviewer({ head: reviewed, gate0Summary: GATE0, previousTriage, env }),
      async crossCheck() { return { passed: true }; },
    },
    ci: { async requiredGreen() { return ci; } },
    merge: { async squash() { squashed.push(head); return { merged: true }; } },
    github: { async getPullRequest() { return { body: 'Closes #53' }; }, async recordedEscalationApproval() { return null; }, async addLabel() {} },
    ...(await createTriageGate({ file, issue: '53' })),
  });
}

test('a review with untriaged earlier findings is held at the triage step and never squashed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt793-triage-'));
  try {
    const file = join(dir, 'triage', '53.json');
    const squashed = [];
    const first = await runRound({ file, head: 'h1', env: await fakeReviewer(dir, `Verdict: pass\n${fence([BLOCKING])}`), ci: { status: 'pending' }, squashed });
    assert.equal(first.gate, 'ci');
    assert.equal(first.hold, true);

    const second = await runRound({ file, head: 'h2', env: await fakeReviewer(dir, `Verdict: pass\n${fence([])}`), ci: { green: true }, squashed });
    assert.deepEqual(second, { status: 'blocked', gate: 'triage', reason: 'untriaged findings: F1', hold: false });
    assert.deepEqual(squashed, []);
    assert.match(await readFile(join(dir, 'args'), 'utf8'), /- F1 \(blocking\): missing guard/);

    const third = await runRound({ file, head: 'h3', env: await fakeReviewer(dir, `Verdict: pass\n${fence([{ ...BLOCKING, disposition: 'non-blocking', evidence: '' }])}`), ci: { green: true }, squashed });
    assert.equal(third.status, 'merged');
    assert.deepEqual(squashed, ['h3']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
