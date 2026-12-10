import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// Deploy and bin are launch or configuration only. Keep these rules short and explicit.
const WRITE_CALLS = /\bgh\s+(pr\s+(merge|create|close|edit)|issue\s+(create|edit|comment|close))\b|squashMerge|addLabel|removeLabel|createComment|createIssue|closePullRequest|createRevert|openRevertPullRequest/;

function launchFiles(dir) {
  return readdirSync(join(ROOT, dir), { recursive: true })
    .map((name) => `${dir}/${name}`)
    .filter((rel) => statSync(join(ROOT, rel)).isFile());
}

test('every file under bin/ and deploy/ is launch or configuration only', () => {
  const files = [...launchFiles('bin'), ...launchFiles('deploy')];
  assert.ok(files.length > 0);
  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(rel, /\.(sh|py)$/, `${rel}: no shell or Python scripts`);
    assert.doesNotMatch(text, /^#!.*\b(sh|bash|python3?)\b/m, `${rel}: no shell or Python shebang`);
    assert.doesNotMatch(text, WRITE_CALLS, `${rel}: no GitHub write call`);
    const runtimeImports = [...text.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map((m) => m[1]).filter((spec) => spec.includes('runtime/'));
    assert.deepEqual(runtimeImports, [], `${rel}: bin/ and deploy/ must not import runtime modules`);
  }
});
