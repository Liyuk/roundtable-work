/** Secret redaction and failure signatures shared by lane prompts, notes, and logs. */
import { createHash } from 'node:crypto';

const SECRET = [
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /\bgh[pousr]_[A-Za-z0-9_]+/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+\S+/gi,
  /\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S+/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET) out = out.replace(pattern, '[redacted]');
  return out;
}

export function clipRedacted(text: string, max = 2000): string {
  const clean = redactSecrets(text).replace(/\r/g, '').trim();
  if (clean.length <= max) return clean;
  return clean.slice(-max);
}

export function oneLine(text: string, max = 240): string {
  return clipRedacted(text, max).replace(/\s+/g, ' ').trim();
}

export function diffHasSecret(diff: string): boolean {
  const added = diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !/^\+\+\+(?:$|\s)/.test(line))
    .map((line) => line.slice(1))
    .join('\n');
  return redactSecrets(added) !== added;
}

/** Drop hunks whose path matches a configured sensitive path. Always redact secrets. */
export function redactDiff(diff: string, sensitivePaths: readonly string[]): string {
  const blocks = diff.split(/(?=^diff --git )/m);
  const kept = blocks.map((block) => {
    const header = block.split('\n')[0] ?? '';
    const path = header.match(/ b\/(\S+)/)?.[1] ?? '';
    if (path && sensitivePaths.some((needle) => needle && (path === needle || path.startsWith(needle.replace(/\/$/, '') + '/')))) {
      return `diff --git a/${path} b/${path}\n[redacted sensitive path]\n`;
    }
    return redactSecrets(block);
  });
  return kept.join('');
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const FAILURE_LINE_RE = /\b(?:not ok|error|fail|assert|expected|cannot find)\b|error|fail|assert/i;
const WRAPPER_LINE_RE = /^(?:check command failed|local tests failed)$/i;

function normalizeFailureLine(line: string): string {
  return redactSecrets(line)
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    // Timestamps
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, ' ')
    // Durations
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|ns|sec|min|[smh])\b/gi, ' ')
    // Run IDs and UUIDs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\brun[_-]?id\s*[:=]\s*\S+/gi, 'run_id')
    .replace(/\brun-[a-z0-9-]*\d[a-z0-9-]*/gi, '<run>')
    .replace(/\/runs\/\d+/gi, '/runs/<id>')
    // Worktree and temp paths
    .replace(/(?:[^\s:'"()]+[/\\])*worktrees[/\\][^/\s:'"()]+[/\\]/gi, '')
    .replace(/(?:\/private)?\/var\/folders\/[^\s:'"()]+\/T\/[^/\s:'"()]+/g, '<tmp>')
    .replace(/(?:\/private)?\/tmp\/[^/\s:'"()]+/g, '<tmp>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s:'"()]+\\AppData\\Local\\Temp\\[^\\\s:'"()]+/gi, '<tmp>')
    .replace(/\/(?:Users|home)\/[^/\s:'"()]+/g, '<home>')
    // Hex / SHA strings
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{8,64}\b/gi, '<hex>')
    // Numbers
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Compute a deterministic signature for a check or CI failure output.
 * Returns `<8-char-hash>: <first normalized line>`.
 */
export function failureSignature(text: string): string {
  const rawLines = text
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(/\r/g, '')
    .split('\n');

  const failureLines: string[] = [];
  const fallbackLines: string[] = [];

  for (const raw of rawLines) {
    const norm = normalizeFailureLine(raw);
    if (!norm) continue;
    if (fallbackLines.length < 5) fallbackLines.push(norm);
    if (!WRAPPER_LINE_RE.test(norm) && FAILURE_LINE_RE.test(raw) && failureLines.length < 5) {
      failureLines.push(norm);
    }
    if (failureLines.length >= 5) break;
  }

  const kept = failureLines.length > 0 ? failureLines : (fallbackLines.length > 0 ? fallbackLines : ['unknown failure']);
  const hash = createHash('sha256').update(kept.join('\n')).digest('hex').slice(0, 8);
  const firstLine = kept[0].slice(0, 120);
  return `${hash}: ${firstLine}`;
}

/** Extract the normalized first line from a `failureSignature` string. */
export function failureSignatureLine(signature: string): string {
  return signature.replace(/^[0-9a-f]{8}:\s*/, '');
}
