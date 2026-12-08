
import { appendFile } from 'node:fs/promises';
import { buildPrRecord, upsertPrRecord } from "file:///Users/kunli/.roundtable/projects/Liyuk__roundtable-work/worktrees/889/runtime/lib/pr-record.mjs";
let issue = '53';
const RATIONALE = "Reviewed the diff against the acceptance criteria and found no defects in the changed behaviour.\n\n```rt-triage\n[]\n```";
const log = async (...v) => appendFile("/Users/kunli/.roundtable/projects/Liyuk__roundtable-work/worktrees/889/rt53-cli-TZxePy/calls.jsonl", JSON.stringify(v)+'\n');
export default {
 context: { async get({recovery}) { return recovery ? {pr:91,head:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',tree:'reverttree',highRisk:false,changedFiles:['x']} : {pr:90,head:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',tree:'tree',highRisk:false,changedFiles:['x']}; } },
 gates: { async gate0(input) { await log('gate0'); issue = input.issue; return true; }, async reviewer({head}) { await log('reviewer'); return {passed:true,head,rationale:RATIONALE}; }, async crossCheck() { return true; } },
 git: { async revertPlan() { return { deleted: [], files: new Map() }; }, async createRevert() { await log('revert'); return {sha:'1234567'}; } },
 github: {
  async setBase() {}, async getPullRequest(pr) { return { body: (pr === 90 ? 'Closes #53 Closes #54 ' : 'Closes #92 ') + upsertPrRecord('', buildPrRecord({issue, head: pr === 90 ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', tree: pr === 90 ? 'tree' : 'reverttree', passed: ['gate0', 'gate1', 'ci'], rounds: { gate1: { role: 'reviewer', harness: 'test', model: 'test-reviewer' } }})), state:'open',draft:false,mergeable:true,head:pr === 90 ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',files:['x']}; },
  async requiredGreen(pr) { return pr === 90 || true; },
  async squashMerge(pr,options) { await log('squash',pr,options); return {mergeCommit:pr === 90 ? 'abcdef0123456789' : '1111111111111111'}; },
  async addLabel() {}, async recordedEscalationApproval() {}, async createComment() {},
  async mainStatus() { return {head:'abcdef0123456789',status:"green"}; },
  async openRevertPullRequest() { await log('revert-pr'); return {number:91,head:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'}; },
  async createIssue(arg) { await log('bug',arg.labels); return {number:92}; },
 },
 observation: (() => { let sha='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; return {
  expectedSha({expectedSha}) { sha=expectedSha || 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; return sha; },
  issue:{async get(){return {state:'open',labels:['rt:running']};}}, worktree:{async inspect(){return {dirty:false};}},
  git:{async head(){return sha;},async commit(){return {sha};}},
  evidence:{async checks(){return {sha,conclusion:'success'};},async review(){return {sha,conclusion:'approved'};}}
 }; })()
};