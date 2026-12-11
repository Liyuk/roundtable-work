import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function stripAgentNotes(text) {
  return text
    .replace(/<!--\s*rt:note[\s\S]*?-->/gi, '')
    .replace(/^\s*(?:Agent\s*note|Note|Arm|Model)\s*:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n');
}

export function blindText(text, extraTokens = []) {
  if (!text) return '';
  let out = stripAgentNotes(String(text));

  // Strip git diff index / commit headers containing SHAs.
  out = out.replace(/^(index\s+)[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}/gim, '$1<REDACTED_SHA>..<REDACTED_SHA>');
  out = out.replace(/^(commit\s+)[0-9a-f]{7,40}\b/gim, '$1<REDACTED_SHA>');
  out = out.replace(/^(From\s+)[0-9a-f]{7,40}\b/gim, '$1<REDACTED_SHA>');

  // Strip full 40-char hex SHAs and UUIDs.
  out = out.replace(/\b[0-9a-f]{40}\b/gi, '<REDACTED_SHA>');
  out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<REDACTED_ID>');

  // Strip branch names and arm/run identifiers.
  out = out.replace(/\brefs\/heads\/[^\s"'`]+/g, '<REDACTED_BRANCH>');
  out = out.replace(/\b(?:rt|arm|prose-ablation)\/[A-Za-z0-9._-]+/g, '<REDACTED_BRANCH>');
  out = out.replace(/\barm-[A-C]\b/g, '<REDACTED_ARM>');
  out = out.replace(/\bT[12]-[A-C]-(?:r|rep)?\d+\b/g, '<REDACTED_RUN>');
  out = out.replace(/\brun[_-]?id\s*[:=]\s*["']?[A-Za-z0-9._-]+["']?/gi, 'runId=<REDACTED_ID>');
  out = out.replace(/\brun-[A-Za-z0-9._-]+\b/g, '<REDACTED_RUN>');
  out = out.replace(/\b(?:On branch|branch)\s+[A-Za-z0-9._/-]+/gi, 'branch <REDACTED_BRANCH>');

  for (const marker of extraTokens) {
    if (typeof marker === 'string' && marker.length >= 4) {
      const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped, 'g'), '<REDACTED>');
    }
  }

  return out.trim();
}

export function shuffleWithRng(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function buildBlindedJudgePacket(pairs, options = {}) {
  const rng = mulberry32(options.seed ?? 988);
  const blindedPairs = pairs.map((pair, idx) => {
    const swap = idx % 2 === 1;
    const first = swap ? pair.right : pair.left;
    const second = swap ? pair.left : pair.right;
    const extraTokens = [
      first.branch,
      first.sha,
      first.runId,
      second.branch,
      second.sha,
      second.runId,
    ].filter(Boolean);

    const pairId = `pair-${idx + 1}`;
    return {
      pairId,
      task: pair.task,
      candidateA: blindText(first.artifact, extraTokens),
      candidateB: blindText(second.artifact, extraTokens),
      _key: {
        pairId,
        candidateA: { arm: first.arm, runId: first.runId, replicate: first.replicate },
        candidateB: { arm: second.arm, runId: second.runId, replicate: second.replicate },
        swapped: swap,
      },
    };
  });

  const shuffled = shuffleWithRng(blindedPairs, rng);
  return {
    judgeInput: shuffled.map(({ _key, ...publicPair }) => publicPair),
    unblindingKey: shuffled.map((p) => p._key),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error('Usage: node scripts/prose-ablation/blind.mjs <pairs.json> [--seed 988]');
    process.exit(1);
  }
  const seedIdx = process.argv.indexOf('--seed');
  const seed = seedIdx !== -1 ? Number(process.argv[seedIdx + 1]) : 988;
  const pairs = JSON.parse(await readFile(inputPath, 'utf8'));
  console.log(JSON.stringify(buildBlindedJudgePacket(pairs, { seed }), null, 2));
}
