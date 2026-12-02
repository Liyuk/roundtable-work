import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { loadConfigLayers } from './config-layers.mjs';
import { familyOverridesOf, loadHarnessConfig, inRepoHarnessIgnored, resolveHarnessConfigFile } from './harness.mjs';
import { resolveProjectPaths } from './project-paths.mjs';

// Invalid config or harness table refuses with code FAIL_CLOSED (the CLI maps it to exit 3).
const failClosed = (promise) => promise.catch((err) => { throw Object.assign(err, { code: 'FAIL_CLOSED' }); });
const onPath = (name, env) => (env.PATH ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, name)));

/** Paths shown to the user: the home prefix becomes `~`, so no real account directory is printed. */
export const displayPath = (path, home) => (path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path);

/**
 * Shared doctor core for `roundtable doctor` and `rtd doctor`. Reads only; never writes.
 * Returns the output lines and the number of failed checks (FAIL lines).
 */
export async function doctorReport({ repo, env = process.env, home = homedir() }) {
  const paths = await resolveProjectPaths({ workspace: repo, env, home });
  const show = (path) => displayPath(path, home);
  const lines = [`LAYOUT ${paths.layout} project=${paths.projectId} source=${paths.projectIdSource}`];
  if (paths.layout === 'legacy-in-repo') lines.push(`WARN layout=legacy-in-repo; run: roundtable migrate --repo ${show(paths.repoRoot)}`);

  const config = await failClosed(loadConfigLayers({ name: 'limits', workspace: paths.repoRoot, env, home }));
  lines.push('LAYERS defaults < global < project < overlay');
  for (const layer of config.layers) lines.push(`LAYER ${layer.name} ${layer.present ? 'present' : 'absent'} ${show(layer.path)}`);
  const max = config.values.maxConcurrentWorkers;
  lines.push(max === undefined ? 'CONFIG defaults only' : `CONFIG maxConcurrentWorkers=${max} (${config.sources.maxConcurrentWorkers})`);
  for (const r of config.rejected) lines.push(`REJECTED ${r.key} (${r.layer}): ${r.reason}`);

  const { file, table } = await resolveHarnessConfigFile(paths);
  const harness = await failClosed(loadHarnessConfig(file));
  lines.push(`HARNESS table=${table} ${show(file)}`);
  if (inRepoHarnessIgnored(paths)) lines.push('WARN in-repo harness.json ignored');
  for (const { role, family } of familyOverridesOf(harness)) lines.push(`OVERRIDE role=${role} family=${family}`);

  const dispatched = new Set(Object.values(harness.roles).filter((row) => row.mode === 'dispatch').map((row) => row.harness));
  const failures = [...dispatched].filter((name) => !onPath(name, env)).map((name) => `FAIL harness ${name} not found on PATH`);
  lines.push(`STATE ${show(paths.stateDir)}`, ...failures);
  return { lines, failed: failures.length };
}
