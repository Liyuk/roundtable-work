import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { INBOX_FILE, STATE_DIR, defaultStateDir, inboxPath, openInbox } from '../../runtime/inbox.ts';

test('journal state is under .roundtable/state/', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const row = { id: 'source_event_id:poll:1', kind: 'poll', body: { issue: 828 } };
  assert.equal(inbox.append(row), true);
  assert.equal(inbox.path, inboxPath(root));
  assert.equal(inbox.path, join(root, STATE_DIR, INBOX_FILE));
  assert.equal(defaultStateDir(root), join(root, STATE_DIR));
});

test('a second append of the same id is a no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const row = { id: 'timer:idle:1', kind: 'timer', body: {} };
  assert.equal(inbox.append(row), true);
  assert.equal(inbox.append({ ...row, body: { changed: true } }), false);
  assert.deepEqual(inbox.rows(), [row]);
  const lines = readFileSync(inbox.path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).type, 'row');
});

test('a kill between append and effect applies the effect once on replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const row = { id: 'merge:abc123', kind: 'merge', body: { head: 'abc123' } };
  {
    const inbox = openInbox(root);
    assert.equal(inbox.append(row), true);
    assert.equal(inbox.applied(row.id), false);
  }
  let runs = 0;
  {
    const inbox = openInbox(root);
    await inbox.replay(async () => {
      runs += 1;
    });
    assert.equal(runs, 1);
    assert.equal(inbox.applied(row.id), true);
  }
  {
    const inbox = openInbox(root);
    await inbox.replay(async () => {
      runs += 1;
    });
    assert.equal(runs, 1);
    const lines = readFileSync(inbox.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).type, 'applied');
  }
});