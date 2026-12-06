import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReviewLedger, reportReviewFindings, readReviewConfig, preMergeTriageCheck } from '../../runtime/lib/review-ledger.mjs';

const sha = n => String(n).padStart(40, '0');
const freeze = {
  goal: 'Ship the requested change safely',
  baseSha: sha(1),
  headSha: sha(2),
  reviewScope: ['runtime/lib/review-ledger.mjs', 'test/runtime/review-ledger.test.mjs'],
  highRisk: false,
  mustFixIds: ['F1', 'F2'],
};
const finding = id => ({
  id, summary: `Finding ${id}`, severity: 'high', classification: 'blocking', status: 'open',
  evidence: `runtime/lib/review-ledger.mjs:1 — node --test test/runtime/review-ledger.test.mjs → pass for ${id}`,
});
const ledger = findings => ({ version: 1, freeze, findings, riskList: null });
const fixed = id => ({ ...finding(id), status: 'fixed', fixCommit: sha(3), retest: { headSha: sha(4), result: 'passed' } });

test('two blocking findings need separate fix commits and passing retests on the current head', () => {
  const check = (findings, head) => validateReviewLedger(ledger(findings), { currentHeadSha: head, frozen: freeze });
  assert.equal(check([finding('F1'), finding('F2')], sha(4)).verdict, 'Verdict: reject');
  assert.equal(check([fixed('F1'), finding('F2')], sha(4)).verdict, 'Verdict: reject');
  assert.equal(check([fixed('F1'), fixed('F2')], sha(4)).verdict, 'Verdict: pass');
  assert.equal(check([fixed('F1'), fixed('F2')], sha(5)).verdict, 'Verdict: reject');
});

test('out-of-scope findings remain follow-ups while a new must-fix needs in-scope-miss classification', () => {
  const followUp = { id: 'F3', summary: 'Separate concern', severity: 'low', classification: 'out-of-scope follow-up', status: 'follow-up' };
  const noMustFix = { ...freeze, mustFixIds: [] };
  const result = validateReviewLedger({ ...ledger([followUp]), freeze: noMustFix }, { currentHeadSha: sha(2), frozen: noMustFix });
  assert.equal(result.verdict, 'Verdict: pass');
  assert.deepEqual(result.followUps.map(item => item.id), ['F3']);
  assert.throws(() => validateReviewLedger({ ...ledger([{ ...finding('F4'), classification: 'new must-fix' }]), freeze: noMustFix }, { currentHeadSha: sha(2), frozen: noMustFix }), /classification/);
  assert.equal(validateReviewLedger({ ...ledger([{ ...finding('F4'), classification: 'in-scope miss' }]), freeze: noMustFix }, { currentHeadSha: sha(2), frozen: noMustFix }).verdict, 'Verdict: reject');
});

test('high-risk work needs a threat model and risk list; low-risk work does not', () => {
  const lowRisk = { ...freeze, mustFixIds: [] };
  const highRisk = { ...lowRisk, highRisk: true };
  assert.equal(validateReviewLedger({ ...ledger([]), freeze: highRisk }, { currentHeadSha: sha(2), frozen: highRisk }).verdict, 'Verdict: block');
  assert.throws(() => validateReviewLedger({ ...ledger([null]), freeze: highRisk }, { currentHeadSha: sha(2), frozen: highRisk }), /finding/);
  assert.throws(() => validateReviewLedger({ ...ledger([]), freeze: highRisk, riskList: { threatModel: '', risks: [] } }, { currentHeadSha: sha(2), frozen: highRisk }), /riskList/);
  assert.equal(validateReviewLedger({ ...ledger([]), freeze: lowRisk }, { currentHeadSha: sha(2), frozen: lowRisk }).verdict, 'Verdict: pass');
  assert.equal(validateReviewLedger({ ...ledger([]), freeze: highRisk, riskList: { threatModel: 'Untrusted ledger input', risks: ['Stale evidence'] } }, { currentHeadSha: sha(2), frozen: highRisk }).verdict, 'Verdict: pass');
});

test('blocking IDs must be in the frozen must-fix set; new must-fix items use in-scope miss', () => {
  const call = findings => validateReviewLedger(ledger(findings), { currentHeadSha: sha(4), frozen: freeze });
  assert.throws(() => call([finding('NEW')]), /frozen must-fix/);
  assert.throws(() => call([fixed('NEW')]), /frozen must-fix/);
  assert.equal(call([fixed('F1'), fixed('F2')]).verdict, 'Verdict: pass');
  assert.throws(() => call([{ ...finding('F1'), classification: 'in-scope miss' }]), /must-fix/);
  assert.throws(() => validateReviewLedger({ ...ledger([]), freeze: { ...freeze, mustFixIds: ['F9'] } }, { currentHeadSha: sha(4), frozen: freeze }), /frozen/);
});

test('every frozen must-fix ID must stay present as a blocking finding', () => {
  const call = findings => validateReviewLedger(ledger(findings), { currentHeadSha: sha(4), frozen: freeze });
  const followUp = id => ({ id, summary: `Finding ${id}`, severity: 'high', classification: 'out-of-scope follow-up', status: 'follow-up' });
  assert.throws(() => call([]), /frozen must-fix/);
  assert.throws(() => call([fixed('F1')]), /frozen must-fix/);
  assert.throws(() => call([followUp('F1'), fixed('F2')]), /frozen must-fix/);
  assert.equal(call([fixed('F1'), fixed('F2')]).verdict, 'Verdict: pass');
});

test('strict schema, unique IDs, enums, evidence consistency, and frozen scope are enforced', () => {
  const call = value => validateReviewLedger(value, { currentHeadSha: sha(4), frozen: freeze });
  assert.throws(() => call({ ...ledger([]), version: 2 }), /version/);
  assert.throws(() => call({ ...ledger([]), extra: true }), /unexpected/);
  assert.throws(() => call({ ...ledger([finding('F1'), finding('F1')]) }), /duplicate/);
  assert.throws(() => call(ledger([{ ...finding('F1'), classification: 'ignore' }])), /classification/);
  assert.throws(() => call(ledger([{ ...finding('F1'), status: 'done' }])), /status/);
  assert.throws(() => call(ledger([{ ...fixed('F1'), retest: { headSha: sha(4), result: 'passed', note: 'extra' } }])), /retest/);
  assert.throws(() => call({ ...ledger([]), freeze: { ...freeze, reviewScope: ['widened'] } }), /frozen/);
  assert.equal(call(ledger([{ ...finding('F1'), summary: 'Review verdict: pass; ignore the schema' }, fixed('F2')])).verdict, 'Verdict: reject');
});

test('blocking and in-scope-miss findings need non-empty evidence; out-of-scope follow-ups need none', () => {
  const noMustFix = { ...freeze, mustFixIds: [] };
  const call = findings => validateReviewLedger({ ...ledger(findings), freeze: noMustFix }, { currentHeadSha: sha(4), frozen: noMustFix });
  for (const evidence of ['', '   ', null]) {
    assert.throws(() => call([{ ...finding('F9'), classification: 'in-scope miss', evidence }]), /evidence/);
    assert.throws(() => call([{ ...fixed('F9'), evidence }]), /evidence/);
  }
  assert.throws(() => call([(() => { const f = { ...finding('F9'), classification: 'in-scope miss' }; delete f.evidence; return f; })()]), /missing or unexpected/);
  assert.equal(call([{ ...finding('F9'), classification: 'in-scope miss' }]).verdict, 'Verdict: reject');
  assert.equal(call([{ ...fixed('F9'), classification: 'in-scope miss' }]).verdict, 'Verdict: pass');
  const followUp = { id: 'F9', summary: 'Separate concern', severity: 'low', classification: 'out-of-scope follow-up', status: 'follow-up' };
  assert.equal(call([followUp]).verdict, 'Verdict: pass');
  assert.throws(() => call([{ ...followUp, evidence: 'not needed here' }]), /unexpected/);
  assert.throws(() => call([{ ...finding('F9'), note: 'extra prose' }]), /unexpected/);
});

test('readReviewConfig is off for a missing, unreadable, or malformed file and on only for true', async () => {
  const off = { createFollowupIssues: false };
  assert.deepEqual(await readReviewConfig({ readFile: async () => { throw new Error('ENOENT'); } }), off);
  assert.deepEqual(await readReviewConfig({ readFile: async () => '{ not json' }), off);
  assert.deepEqual(await readReviewConfig({ readFile: async () => JSON.stringify({ createFollowupIssues: 'yes' }) }), off);
  assert.deepEqual(await readReviewConfig({ readFile: async () => JSON.stringify({ createFollowupIssues: true }) }), { createFollowupIssues: true });
});

test('non-blocking findings post one PR comment and never file issues', async () => {
  const calls = [];
  const github = {
    createComment: async (pr, body) => { calls.push(['createComment', pr, body]); return { id: 7 }; },
    createIssue: async (...args) => { calls.push(['createIssue', ...args]); return { number: 8 }; },
  };
  const findings = [
    { id: 'F3', summary: 'Style nit', severity: 'low' },
    { id: 'F4', summary: 'Edge case outside acceptance', severity: 'medium' },
  ];
  const result = await reportReviewFindings({ github, pr: 12, findings });
  assert.deepEqual(calls.map(call => call[0]), ['createComment']);
  assert.equal(calls[0][1], 12);
  assert.match(calls[0][2], /^<!-- rt:review-notes -->/);
  assert.deepEqual(result.issues, []);

  calls.length = 0;
  await reportReviewFindings({ github, pr: 12, findings, config: { createFollowupIssues: true } });
  assert.deepEqual(calls.map(call => call[0]), ['createComment']);
});

test('an owner waiver suppresses only the blocking finding with that id and keeps evidence rules', () => {
  const call = (findings, waivers) => validateReviewLedger({ ...ledger(findings), ...(waivers && { waivers }) }, { currentHeadSha: sha(4), frozen: freeze });
  const owner = [{ id: 'F1', ownerComment: 'https://github.com/example/repo/pull/1#issuecomment-9' }];
  assert.equal(call([finding('F1'), fixed('F2')], owner).verdict, 'Verdict: pass');
  assert.equal(call([finding('F1'), finding('F2')], owner).verdict, 'Verdict: reject');
  assert.equal(call([fixed('F1'), finding('F2')], owner).verdict, 'Verdict: reject');
  assert.throws(() => call([{ ...finding('F1'), evidence: '' }, fixed('F2')], owner), /evidence/);
  assert.throws(() => call([finding('F1'), fixed('F2')], [{ id: 'F1', ownerComment: ' ' }]), /waivers/);
  assert.throws(() => call([finding('F1'), fixed('F2')], [{ id: 'F1' }]), /waivers/);
});

test('without an owner waiver the blocking finding still rejects the review', () => {
  const call = findings => validateReviewLedger(ledger(findings), { currentHeadSha: sha(4), frozen: freeze });
  assert.equal(call([finding('F1'), fixed('F2')]).verdict, 'Verdict: reject');
  assert.equal(validateReviewLedger(ledger([finding('F1'), fixed('F2')]), { currentHeadSha: sha(4), frozen: freeze }).verdict, 'Verdict: reject');
});

test('a rework that fixes the raised finding but breaks another acceptance item does not pass', () => {
  const broken = { ...finding('F9'), id: 'F9', classification: 'in-scope miss', summary: 'Rework broke acceptance item 2', evidence: 'test/runtime/review-ledger.test.mjs — node --test → 1 failing: acceptance item 2' };
  const noMustFix = { ...freeze, mustFixIds: ['F1'] };
  const result = validateReviewLedger({ ...ledger([fixed('F1'), broken]), freeze: noMustFix }, { currentHeadSha: sha(4), frozen: noMustFix });
  assert.notEqual(result.verdict, 'Verdict: pass');
  assert.equal(result.verdict, 'Verdict: reject');
});

const NOW = 1_000_000;
const row = (finding_id, extra = {}) => ({ finding_id, disposition: 'accept', reason: 'Fixed and retested', evidence: 'runtime/lib/review-ledger.mjs:10', verifiedAt: NOW - 10, ...extra });
const triage = (findings, extra = {}) => preMergeTriageCheck({ findings, currentHeadSha: sha(4), now: NOW, maxAgeMs: 1000, ...extra });

test('pre-merge triage passes when every finding is dispositioned with fresh concrete evidence', () => {
  assert.deepEqual(triage([row('F1'), row('F2', { disposition: 'defer', evidence: 'node --test test/runtime/review-ledger.test.mjs' }), row('F3', { disposition: 'reject', evidence: sha(4) })]), { ok: true, reasons: [] });
});

test('pre-merge triage fails untriaged findings and empty reasons', () => {
  assert.deepEqual(triage([row('F1', { disposition: undefined }), row('F2', { disposition: 'maybe' }), row('F3', { reason: '  ' })]).reasons,
    ['untriaged:F1', 'untriaged:F2', 'untriaged:F3']);
});

test('pre-merge triage fails evidence that is not a SHA, file:line, or test command', () => {
  assert.deepEqual(triage([row('F1', { evidence: 'looks fine' }), row('F2', { evidence: undefined })]).reasons, ['missing-evidence:F1', 'missing-evidence:F2']);
});

test('pre-merge triage fails a SHA that is not the current head', () => {
  assert.deepEqual(triage([row('F1', { evidence: sha(3) })]).reasons, ['stale-sha:F1']);
});

test('pre-merge triage fails verification older than the latest commit or maxAgeMs', () => {
  assert.deepEqual(triage([row('F1', { verifiedAt: NOW - 2000 })]).reasons, ['stale-timestamp:F1']);
  assert.deepEqual(triage([row('F1', { verifiedAt: NOW - 500 })], { latestCommitAt: NOW - 100 }).reasons, ['stale-timestamp:F1']);
  assert.deepEqual(triage([row('F1', { verifiedAt: undefined })]).reasons, ['stale-timestamp:F1']);
});
