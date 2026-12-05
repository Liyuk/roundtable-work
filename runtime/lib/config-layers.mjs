// Layered config: built-in defaults < global (<configRoot>/<name>.json) < project (<workspace>/<IN_REPO_DIR>/<name>.json)
// < overlay (<configRoot>/projects/<projectId>/<name>.json).
// Every key is tighten-only: an upper layer may only be stricter than the value below it. Rules per key:
//   min    number cap: the lowest value wins
//   and    boolean permission: stays on only if every layer keeps it on
//   subset array: intersects with the lower layer; entries the upper layer adds are rejected
//   pin    string or null: a layer may set it only when the lower layer has null
//   cap    number, 0 means unlimited: 0 only when the lower layer is 0; otherwise the lower positive value wins
//   ratio  number in (0, 1]: a layer may only lower it
//   overlay string or null: only the external overlay layer may set it (an in-repo or global file cannot)
// Looser or unknown upper-layer entries are dropped and listed in `rejected` (reason only, never the value).
// A default key with no rule fails the load. Layer files are untrusted: wrong types fail the load.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_REPO_DIR, configRoot, resolveProjectPaths } from './project-paths.mjs';

const RULES = {
  limits: {
    maxConcurrentWorkers: 'min', testConcurrency: 'min', maxDecideCallsPerIssue: 'min', maxFixRoundsPerIssue: 'min', maxAttemptsPerAssignment: 'min',
    maxWakeupsPerIssue: 'min', maxReviewRoundsPerIssue: 'min', maxSessionMinutes: 'min', maxIssueOutputTokens: 'cap', warnRatio: 'ratio',
    allowAutoFollowups: 'and', requiredVersionRange: 'pin', holdoutCommand: 'overlay',
  },
};

const typeError = (layer, key) => new Error(`Config ${layer} value has the wrong type: ${key}`);

function applyRule(rule, lower, value, layer, key) {
  if (rule === 'min') {
    if (typeof value !== 'number' || value < 0) throw typeError(layer, key);
    return value > lower ? { reason: 'looser than lower layer' } : { next: value };
  }
  if (rule === 'pin') {
    if (value !== null && typeof value !== 'string') throw typeError(layer, key);
    return lower === null ? { next: value } : { reason: 'lower layer already sets it' };
  }
  if (rule === 'cap') {
    if (typeof value !== 'number' || value < 0) throw typeError(layer, key);
    const looser = value === 0 ? lower !== 0 : lower !== 0 && value > lower;
    return looser ? { reason: 'looser than lower layer' } : { next: value };
  }
  if (rule === 'ratio') {
    if (typeof value !== 'number') throw typeError(layer, key);
    return value <= 0 || value > 1 || value > lower ? { reason: 'outside (0, 1] or looser than lower layer' } : { next: value };
  }
  if (rule === 'overlay') {
    if (layer !== 'overlay') return { reason: 'only the external overlay may set it' };
    if (value !== null && typeof value !== 'string') throw typeError(layer, key);
    return { next: value };
  }
  if (rule === 'and') {
    if (typeof value !== 'boolean') throw typeError(layer, key);
    return value && !lower ? { reason: 'looser than lower layer' } : { next: lower && value };
  }
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw typeError(layer, key);
  const extra = value.filter((entry) => !lower.includes(entry)).length;
  return { next: lower.filter((entry) => value.includes(entry)), reason: extra ? `${extra} entries not in lower layer` : null };
}

/** Pure merge: defaults, then each layer in order. Returns { values, sources, rejected }. */
function mergeLayers(defaults, rules, layers) {
  for (const key of Object.keys(defaults)) if (!rules[key]) throw new Error(`Config key has no tighten-only rule: ${key}`);
  const values = { ...defaults };
  const sources = Object.fromEntries(Object.keys(defaults).map((key) => [key, 'defaults']));
  const rejected = [];
  for (const { name, values: layer } of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (!Object.hasOwn(defaults, key)) {
        rejected.push({ layer: name, key, reason: 'unknown key' });
        continue;
      }
      const { next, reason } = applyRule(rules[key], values[key], value, name, key);
      if (reason) rejected.push({ layer: name, key, reason });
      if (next !== undefined) {
        values[key] = next;
        sources[key] = name;
      }
    }
  }
  return { values, sources, rejected };
}

// Errors name only the key or the file path, never file content. Returns null when the layer is absent.
async function readLayer(path) {
  if (!path) return null;
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  let layer;
  try { layer = JSON.parse(text); }
  catch { throw new Error(`Config file is not valid JSON: ${path}`); }
  if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) throw new Error(`Config file must contain a JSON object: ${path}`);
  return layer;
}

// A workspace that is not a git work tree has no project id, so its overlay layer is simply absent.
const notRepo = (err) => { if (err.code !== 'NOT_A_REPO') throw err; return null; };

export async function loadConfigLayers({
  name,
  workspace,
  rules = RULES[name],
  env = process.env,
  home = homedir(),
  projectId,
  defaultsPath = fileURLToPath(new URL(`../defaults/${name}.json`, import.meta.url)),
  globalPath = join(configRoot(env, home), `${name}.json`),
}) {
  const id = projectId ?? (await resolveProjectPaths({ workspace, env, home }).catch(notRepo))?.projectId;
  const entries = [
    { name: 'global', path: globalPath },
    { name: 'project', path: join(workspace, IN_REPO_DIR, `${name}.json`) },
    { name: 'overlay', path: id ? join(configRoot(env, home), 'projects', id, `${name}.json`) : null },
  ];
  const loaded = await Promise.all(entries.map(({ path }) => readLayer(path)));
  const defaults = JSON.parse(await readFile(defaultsPath, 'utf8'));
  const merged = mergeLayers(defaults, rules, entries.map(({ name: layer }, i) => ({ name: layer, values: loaded[i] ?? {} })));
  const layers = [
    { name: 'defaults', path: defaultsPath, present: true },
    ...entries.map(({ name: layer, path }, i) => ({ name: layer, path, present: loaded[i] !== null })),
  ];
  return { ...merged, layers };
}

// CLI for bin/rtd: `node config-layers.mjs <workspace>` prints the limits layers as JSON.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(await loadConfigLayers({ name: 'limits', workspace: process.argv[2] })));
}
