import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIRECTIVES,
  MAX_NEW_GO_PER_WAKE,
  loadSupervisorRolePrompt,
  parseSupervisorDirectives,
} from '../../runtime/supervisor-control.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const promptPath = join(root, 'runtime', 'prompts', 'supervisor-session.md');

test('DIRECTIVES registry entries have non-empty summaries of at most 60 characters', () => {
  const keys = Object.keys(DIRECTIVES);
  assert.ok(keys.length > 0);
  for (const [type, meta] of Object.entries(DIRECTIVES)) {
    assert.ok(meta.shape.includes(`"type":"${type}"`), `${type} shape must include its type`);
    assert.ok(meta.summary.length > 0, `${type} summary must be non-empty`);
    assert.ok(meta.summary.length <= 60, `${type} summary (${meta.summary.length}) exceeds 60 chars`);
  }
});

test('every registry type round-trips through parseSupervisorDirectives and unknown types are rejected', () => {
  for (const [type, meta] of Object.entries(DIRECTIVES)) {
    const sample = meta.shape.replace('"<commit>"', '"0123456"');
    for (const fenceName of ['solosteward-directives', 'roundtable-directives']) {
      const fenced = `\`\`\`${fenceName}\n{"actions":[${sample}]}\n\`\`\``;
      const parsed = parseSupervisorDirectives(fenced);
      assert.equal(parsed.length, 1, `${type} (${fenceName}) should round-trip through parseSupervisorDirectives`);
      assert.equal(parsed[0].type, type);
    }
  }

  const unknown = '```solosteward-directives\n{"actions":[{"type":"not_in_registry"}]}\n```';
  assert.deepEqual(parseSupervisorDirectives(unknown), []);
});

test('rendered supervisor role prompt lists exactly the registry types and expands placeholders', async () => {
  const prompt = await loadSupervisorRolePrompt();
  assert.equal(prompt.includes('{{DIRECTIVES}}'), false);
  assert.equal(prompt.includes('{{MAX_NEW_GO}}'), false);

  const listed = [...prompt.matchAll(/^- `\{"type":"([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(listed, Object.keys(DIRECTIVES));
});

test('static supervisor-session.md contains no "type": literal, no digit count, and stays within 1500 bytes', () => {
  const staticMd = readFileSync(promptPath, 'utf8');
  assert.equal(
    staticMd.includes('"type":'),
    false,
    'static supervisor-session.md must not hardcode "type": literals; use {{DIRECTIVES}}',
  );
  assert.doesNotMatch(
    staticMd,
    /\b\d+\b/,
    'static supervisor-session.md must not hardcode digit counts; use {{MAX_NEW_GO}} or move the rule into code',
  );
  const bytes = Buffer.byteLength(staticMd, 'utf8');
  assert.ok(
    bytes <= 1500,
    `runtime/prompts/supervisor-session.md is ${bytes} bytes (max 1500); move the rule into code or a test instead of growing the prompt`,
  );
});
