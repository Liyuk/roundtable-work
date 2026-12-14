import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Checks for docs/architecture.md: English only, one Mermaid v2 system diagram, the required v2 and U/L/I/D
// sections, no outdated v1 host-script claims, a valid module-status block, and runtime paths that exist.

const root = fileURLToPath(new URL('..', import.meta.url));
const doc = readFileSync(join(root, 'docs', 'architecture.md'), 'utf8');
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

test('architecture doc is English only', () => {
  assert.doesNotMatch(doc, CJK);
});

test('architecture doc has one Mermaid flowchart with the v2 structure, tiers, and status classes', () => {
  const blocks = [...doc.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 1);
  const [chart] = blocks;
  assert.match(chart, /^flowchart /);
  for (const node of ['HOST', 'CONTROL', 'LANES', 'TIERS', 'MIRROR', 'SUP', 'CHAT', 'UPGRADE', 'BENCH']) {
    assert.match(chart, new RegExp(`\\b${node}\\b`), node);
  }
  for (const stage of ['implement', 'local-check', 'pr', 'ci-wait', 'review', 'fix', 'merge']) {
    assert.ok(chart.includes(stage), `stage ${stage} in diagram`);
  }
  for (const cls of ['impl', 'partial', 'lib', 'missing']) assert.match(chart, new RegExp(`classDef ${cls} `), cls);
});

test('architecture doc has the required v2 and U/L/I/D sections', () => {
  for (const heading of [
    '## System architecture',
    '## Control plane and execution flow',
    '### 1. Persistent supervisor session (`solosteward supervise`)',
    '### 2. Lanes pipeline',
    '### 3. Pin self-install and rollback',
    '### 4. In-session unblocking and GitHub mirror',
    '## U / L / I / D optimization logic',
    '## Failure recovery',
    '## Module status catalog',
  ]) assert.ok(doc.includes(`\n${heading}\n`), heading);
  for (const tier of ['auto-silent', 'auto-notify', 'approve-first']) assert.ok(doc.includes(`\`${tier}\``), tier);
  for (const dim of ['**U — Unsupervised**', '**L — Self-loop**', '**I — Self-iteration**', '**D — Self-decision**']) {
    assert.ok(doc.includes(dim), dim);
  }
});

test('architecture doc has no outdated v1 host-script or cutover claims', () => {
  const prose = doc.split('<!-- rt:module-status -->')[0];
  assert.doesNotMatch(prose, /host\/rt-sched\.py|host\/rt-work\.sh|Production cutover plan|status\.tsv/);
});

test('module-status block is valid and its code paths exist', () => {
  const match = /<!-- rt:module-status -->\n```json\n([\s\S]*?)```/.exec(doc);
  assert.ok(match, 'module-status block');
  const modules = JSON.parse(match[1]);
  const ids = new Set();
  for (const m of modules) {
    assert.ok(typeof m.id === 'string' && !ids.has(m.id), `id ${m.id}`);
    ids.add(m.id);
    assert.ok(typeof m.name === 'string' && m.name.length > 0);
    assert.ok(['implemented', 'partial', 'library-only', 'missing'].includes(m.status), `${m.id} status`);
    assert.ok(Array.isArray(m.issues) && m.issues.every(Number.isInteger));
    for (const path of m.code) assert.ok(existsSync(join(root, path)), `${m.id}: ${path}`);
  }
});

test('runtime paths named in the doc exist', () => {
  const paths = new Set([...doc.matchAll(/`((?:runtime|bin|scripts|deploy)\/[\w./-]+\.(?:ts|mjs|json|service))`/g)].map((m) => m[1]));
  for (const path of paths) {
    assert.ok(existsSync(join(root, path)), path);
  }
});

test('the docs that point at the catalog or the site name the reference and freshness checks', () => {
  for (const file of ['docs/architecture.md', 'docs/pages-demo/deployment.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.match(text, /check:architecture-refs/, `${file}: reference check`);
    assert.match(text, /build:site -- --check/, `${file}: freshness check`);
  }
});
