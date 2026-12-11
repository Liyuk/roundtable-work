const PREFIX_RE = /^(?:runtime|bin|scripts|test|docs|\.agents|deploy|site|\.github)\//;
const SUFFIX_RE = /(?:\/|\.[a-zA-Z0-9]+)$/;
const SKIP_RE = /[<>*{$]/;

/**
 * Scan Markdown for backticked tokens and link targets that name a repo path
 * (starting with runtime/, bin/, scripts/, test/, docs/, .agents/, deploy/, site/,
 * or .github/ and ending in a file extension or '/') and return any that do not
 * exist according to `existsFn`. Skips fenced code blocks and tokens containing
 * `<`, `>`, `*`, `{`, or `$`.
 */
export function findDeadRefs(markdown, existsFn) {
  const dead = [];
  const lines = markdown.split(/\r?\n/);
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const char = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = char;
        fenceLen = len;
        continue;
      }
      if (char === fenceChar && len >= fenceLen && fenceMatch[2].trim() === '') {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const candidates = [];
    for (const m of line.matchAll(/`([^`\n]+)`/g)) candidates.push(m[1]);
    for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) candidates.push(m[1].split('#')[0]);

    for (const raw of candidates) {
      const tok = raw.trim();
      if (!tok || /\s/.test(tok)) continue;
      if (SKIP_RE.test(tok)) continue;
      if (!PREFIX_RE.test(tok) || !SUFFIX_RE.test(tok)) continue;
      if (!existsFn(tok)) dead.push({ line: i + 1, path: tok });
    }
  }

  return dead;
}
