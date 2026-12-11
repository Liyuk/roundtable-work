import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ROLE_RESULT_CONTRACT as HARNESS_CONTRACT } from '../../runtime/harness.ts';
import { ROLE_RESULT_CONTRACT, roleResultContract, roleResultSchema } from '../../runtime/pipeline.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

test('ROLE_RESULT_CONTRACT names every required key and every status/verdict enum value', () => {
  const schema = roleResultSchema();
  assert.equal(HARNESS_CONTRACT, ROLE_RESULT_CONTRACT);
  assert.match(ROLE_RESULT_CONTRACT, /^Reply with only a RoleResult JSON object/);

  for (const key of schema.required) {
    assert.equal(ROLE_RESULT_CONTRACT.includes(`${key} (`), true, `missing required key ${key}`);
  }
  for (const statusValue of schema.properties.status.enum) {
    assert.equal(
      ROLE_RESULT_CONTRACT.includes(JSON.stringify(statusValue)),
      true,
      `missing status enum value ${statusValue}`,
    );
  }
  const verdictEnum = schema.properties.verdict.anyOf.find((branch) => Array.isArray(branch.enum))?.enum ?? [];
  assert.ok(verdictEnum.length > 0);
  for (const verdictValue of verdictEnum) {
    assert.equal(
      ROLE_RESULT_CONTRACT.includes(JSON.stringify(verdictValue)),
      true,
      `missing verdict enum value ${verdictValue}`,
    );
  }
});

test('runtime/*.ts contains exactly one occurrence of "Reply with only a RoleResult"', () => {
  const runtimeDir = join(repoRoot, 'runtime');
  const files = readdirSync(runtimeDir).filter((name) => name.endsWith('.ts'));
  let count = 0;
  for (const file of files) {
    const source = readFileSync(join(runtimeDir, file), 'utf8');
    const matches = source.match(/Reply with only a RoleResult/g);
    if (matches) count += matches.length;
  }
  assert.equal(count, 1);
});

test('adding a key to a cloned schema changes the generated contract', () => {
  const cloned = structuredClone(roleResultSchema());
  cloned.required.push('extraKey');
  cloned.properties.extraKey = { type: 'boolean' };

  const derived = roleResultContract(cloned);
  assert.notEqual(derived, ROLE_RESULT_CONTRACT);
  assert.equal(derived.includes('extraKey (boolean)'), true);
});
