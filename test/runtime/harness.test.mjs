import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { collect } from '../../runtime/harness.ts';

test('collect appends solosteward timeout prefix to stderr on harness timeout', async () => {
  let killedWith = null;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = (signal) => {
    killedWith = signal;
  };

  const spawn = () => child;
  const promise = collect(spawn, 'fake-cli', [], {}, 1);
  stderr.emit('data', Buffer.from('partial stderr'));

  const collected = await promise;
  assert.equal(collected.code, 124);
  assert.equal(killedWith, 'SIGKILL');
  assert.equal(collected.stderr, 'partial stderr\nsolosteward: harness timed out');
  assert.equal(collected.stderr.includes('roundtable: harness timed out'), false);
});
