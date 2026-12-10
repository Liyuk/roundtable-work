import test from 'node:test';
import assert from 'node:assert/strict';
import { createShadowGitHub, createShadowProvider, diffDecisions } from '../../runtime/lib/shadow.mjs';

// A live tracker double that counts every call, reads included.
function countingClient(issue) {
  const calls = [];
  const record = (name, fn) => async (...args) => { calls.push(name); return fn(...args); };
  const client = {
    listComments: record('listComments', async () => issue.comments),
    listOpenPullRequests: record('listOpenPullRequests', async () => []),
    setBase: record('setBase', async () => {}),
    getPullRequest: record('getPullRequest', async () => ({ state: 'open' })),
    createIssue: record('createIssue', async () => ({ number: 99 })),
    addLabel: record('addLabel', async () => {}),
    removeLabel: record('removeLabel', async () => {}),
    createComment: record('createComment', async () => {}),
    squashMerge: record('squashMerge', async () => ({ mergeCommit: 'a'.repeat(40) })),
    closePullRequest: record('closePullRequest', async () => {}),
  };
  return { client, calls };
}

test('a shadow GitHub client forwards reads and turns every write into a recorded no-op without touching the live client', async () => {
  const issue = { comments: [{ body: 'x' }] };
  const { client, calls } = countingClient(issue);
  const attempted = [];
  const shadow = createShadowGitHub(client, attempted);
  assert.deepEqual(await shadow.listComments(14), issue.comments);
  for (const name of ['createIssue', 'addLabel', 'removeLabel', 'createComment', 'squashMerge', 'closePullRequest']) {
    assert.equal(await shadow[name](1, 'x'), undefined);
  }
  assert.deepEqual(calls, ['listComments']);
  assert.deepEqual(attempted, ['createIssue', 'addLabel', 'removeLabel', 'createComment', 'squashMerge', 'closePullRequest']);
});

test('an unknown GitHub method is fenced, not forwarded', async () => {
  let called = false;
  const attempted = [];
  const shadow = createShadowGitHub({ deleteRepository: async () => { called = true; } }, attempted);
  assert.equal(await shadow.deleteRepository(), undefined);
  assert.equal(called, false);
  assert.deepEqual(attempted, ['deleteRepository']);
});

test('a read-only provider wrapper fences every method it is given', async () => {
  let called = false;
  const attempted = [];
  const git = createShadowProvider({ createRevert: async () => { called = true; } }, new Set(), attempted);
  assert.equal(await git.createRevert({}), undefined);
  assert.equal(called, false);
  assert.deepEqual(attempted, ['createRevert']);
});

test('identical decisions give an empty diff; a differing live decision gives one entry; a missing live decision is null', () => {
  assert.deepEqual(diffDecisions({ 14: 'done', 15: 'wait' }, { 14: 'done', 15: 'wait' }), []);
  assert.deepEqual(diffDecisions({ 14: 'done' }, { 14: 'wait' }), [{ issue: '14', shadow: 'done', live: 'wait' }]);
  assert.deepEqual(diffDecisions({ 14: 'done' }, {}), [{ issue: '14', shadow: 'done', live: null }]);
});
