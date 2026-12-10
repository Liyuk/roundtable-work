import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// Deploy and bin are launch or configuration only. Keep these rules short and explicit.
const WRITE_CALLS = /\bgh\s+(pr\s+(merge|create|close|edit)|issue\s+(create|edit|comment|close))\b|squashMerge|addLabel|removeLabel|createComment|createIssue|closePullRequest|createRevert|openRevertPullRequest/;
const RUNTIME_IMPORT_OWNER = 'bin/rt-chief.mjs'; // the front-chief CLI is the only launcher allowed to import runtime modules

function launchFiles(dir) {
  return readdirSync(join(ROOT, dir), { recursive: true })
    .map((name) => `${dir}/${name}`)
    .filter((rel) => statSync(join(ROOT, rel)).isFile());
}

test('the rtd unit starts runtime/rtd.mjs only, in shadow mode (no --live in the template)', () => {
  const unit = readFileSync(join(ROOT, 'deploy/systemd/rtd.service'), 'utf8');
  const execStart = unit.match(/^ExecStart=(.*)$/m)[1];
  const scripts = execStart.match(/\S+\.(?:mjs|js|sh|py)\b/g) ?? [];
  assert.deepEqual(scripts.map((path) => basename(path)), ['rtd.mjs']);
  assert.match(scripts[0], /runtime\/rtd\.mjs$/);
  assert.doesNotMatch(execStart, /(^|\s)--live(\s|$)/);
  assert.doesNotMatch(execStart, /\b(sh|bash)\b/, 'ExecStart must not run a shell script');
});

test('every file under bin/ and deploy/ is launch or configuration only', () => {
  const files = [...launchFiles('bin'), ...launchFiles('deploy')];
  assert.ok(files.length > 0);
  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(rel, /\.(sh|py)$/, `${rel}: no shell or Python scripts`);
    assert.doesNotMatch(text, /^#!.*\b(sh|bash|python3?)\b/m, `${rel}: no shell or Python shebang`);
    assert.doesNotMatch(text, WRITE_CALLS, `${rel}: no GitHub write call`);
    const runtimeImports = [...text.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map((m) => m[1]).filter((spec) => spec.includes('runtime/'));
    if (rel !== RUNTIME_IMPORT_OWNER) assert.deepEqual(runtimeImports, [], `${rel}: only ${RUNTIME_IMPORT_OWNER} may import runtime modules`);
  }
});
