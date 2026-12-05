// Roundtable commit attribution trailers. Pure: no I/O.
const KEY = /^Roundtable-(?:Issue|Harness|Model):/;
const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;
// Hostnames, IPv4/IPv6 addresses, and absolute home-directory paths must never reach a commit message.
const IPV4 = /\bv?(?:\d{1,3}\.){3}\d{1,3}\b/;
const IPV6 = /[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,}/i;
const DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i;
const HOME_PATH = /(?:^|[\s=:(])(?:\/Users\/|\/home\/|\/root\b|~\/|[A-Za-z]:\\Users\\)/i;
const PRIVATE = [IPV4, IPV6, DOMAIN, HOME_PATH];

function checkValue(name, value) {
  if (typeof value !== 'string' || !SAFE_VALUE.test(value)) throw new TypeError(`${name} must be a plain identifier`);
  if (PRIVATE.some((pattern) => pattern.test(value))) throw new TypeError(`${name} must not contain a host, address, or home path`);
  return value;
}

// harness and model must come from routing config, not free text; the pattern check is defense in depth.
/** Append (or replace) the Roundtable trailers. Applying it again to its own output returns the same message. */
export function applyCommitTrailers(message, { issue, harness, model }) {
  if (!Number.isSafeInteger(issue) || issue < 1) throw new TypeError('issue must be a positive integer');
  const trailers = [
    `Roundtable-Issue: #${issue}`,
    `Roundtable-Harness: ${checkValue('harness', harness)}`,
    `Roundtable-Model: ${checkValue('model', model)}`,
  ];
  const body = message.split('\n').filter((line) => !KEY.test(line)).join('\n').trimEnd();
  return `${body}\n\n${trailers.join('\n')}\n`;
}
