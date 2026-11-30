// Security trigger set: the security (Gate 2 cross-check) pass runs only when a changed path matches.
// A path matches when one of its tokens (split on "/", ".", "_", "-") starts with a category stem below,
// or equals one of the short words in SHORT (so `tokenizer` and `keyboard` do not match).
// Categories: auth, network, secrets, external input, deployment.
const STEMS = [
  'auth', 'oauth', 'login', 'session', 'password', 'rbac', 'permission',
  'network', 'http', 'socket', 'proxy', 'webhook', 'listener',
  'secret', 'credential', 'keystore',
  'intake', 'ingest', 'inbox', 'parse', 'input',
  'deploy', 'docker', 'systemd', 'launchd',
];
const SHORT = new Set(['key', 'keys', 'env', 'pem', 'token', 'tokens']);

/** True when any changed path touches the security trigger set; pure and path-based. */
export function securityTriggers(changedFiles = []) {
  return changedFiles.some(file => file.toLowerCase().split(/[/._-]/).some(token => SHORT.has(token) || STEMS.some(stem => token.startsWith(stem))));
}
