// Security trigger set: the security (Gate 2 cross-check) pass runs only when a changed path matches.
// A path matches when it CONTAINS one of the SUBSTRINGS below anywhere (case-insensitive), so `mytoken`, `authentication`,
// `networking` and `tokenizer` all trigger: over-triggering only costs an extra security pass, missing one is unsafe.
// The very short words in TOKENS (which occur inside many unrelated words) match only as a whole path token
// (split on "/", ".", "_", "-").
// Categories: auth, network, secrets, external input, deployment.
const SUBSTRINGS = [
  // auth
  'auth', 'login', 'session', 'password', 'rbac', 'permission',
  // network
  'network', 'http', 'socket', 'proxy', 'webhook', 'listener',
  // secrets
  'secret', 'credential', 'token', 'keystore',
  // external input
  'intake', 'ingest', 'inbox', 'parse', 'input',
  // deployment
  'deploy', 'docker', 'systemd', 'launchd',
];
const TOKENS = new Set(['env', 'key', 'keys', 'pem']);

/** True when any changed path touches the security trigger set; pure and path-based. */
export function securityTriggers(changedFiles = []) {
  return changedFiles.some((file) => {
    const path = file.toLowerCase();
    return SUBSTRINGS.some((word) => path.includes(word)) || path.split(/[/._-]/).some((token) => TOKENS.has(token));
  });
}
