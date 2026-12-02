#!/usr/bin/env node
// `roundtable init`: writes the existing config files for seven areas, from flags or, on a TTY without --yes, from prompts.
// Everything is validated before any file is written. Re-running with the same input leaves matching files byte-identical.
// Starts no daemon, runs no harness, and writes variable names only (never secret values).
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { isEntry } from './entry.mjs';
import { IN_REPO_DIR } from '../runtime/lib/project-paths.mjs';
import { checkSkills, loadManifest } from './skill-deps.mjs';
import {
  e2eTable, harnessTable, imTables, intakeTable, readJson, RUNTIME_DIR, tightenAutonomy, writeJson,
} from '../runtime/lib/init-config.mjs';

const options = {
  yes: { type: 'boolean', default: false },
  workspace: { type: 'string' },
  'runtime-dir': { type: 'string' },
  role: { type: 'string', multiple: true },
  intake: { type: 'string', multiple: true },
  'im-channel': { type: 'string', multiple: true },
  'im-route': { type: 'string', multiple: true },
  'e2e-command': { type: 'string' },
  'e2e-timeout-ms': { type: 'string' },
  autonomy: { type: 'string', multiple: true },
  'autonomy-host': { type: 'string' },
};

const words = (line) => line.split(/\s+/).filter(Boolean);

// Prompts only for the areas no flag set. Enter keeps the default (nothing written for that area).
async function prompt(input) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question) => (await rl.question(question)).trim();
  try {
    if (!input.roles.length) input.roles = words(await ask('Harness per role: role=native or role=dispatch:harness:model, space-separated (Enter: keep all native): '));
    if (!input.intake.length) input.intake = words(await ask('Intake sources: name=module, space-separated (Enter: none): '));
    if (!input.imChannels.length) input.imChannels = words(await ask('IM channels: name=webhook:URL_ENV, name=slack:URL_ENV or name=telegram:TOKEN_ENV:CHAT_ENV (Enter: none): '));
    if (!input.imRoutes.length) input.imRoutes = words(await ask('IM routes: subtype=channel[,channel], space-separated (Enter: none): '));
    if (input.e2eCommand === undefined) input.e2eCommand = (await ask('E2E command (Enter: unchanged): ')) || undefined;
    if (input.e2eTimeoutMs === undefined) input.e2eTimeoutMs = (await ask('E2E timeout in ms (Enter: unchanged): ')) || undefined;
    if (!input.autonomy.length) input.autonomy = words(await ask('Autonomy, tighten only: key=value, space-separated (Enter: none): '));
    if (input.autonomy.length && !input.autonomyHost) {
      const defaultHost = join(homedir(), '.config', 'rtd', 'autonomy.json');
      input.autonomyHost = (await ask(`Host autonomy file (Enter: ${defaultHost}): `)) || defaultHost;
    }
  } finally {
    rl.close();
  }
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options, strict: true });
  const workspace = resolve(values.workspace ?? process.cwd());
  const runtimeDir = resolve(values['runtime-dir'] ?? RUNTIME_DIR);
  const input = {
    roles: values.role ?? [],
    intake: values.intake ?? [],
    imChannels: values['im-channel'] ?? [],
    imRoutes: values['im-route'] ?? [],
    e2eCommand: values['e2e-command'],
    e2eTimeoutMs: values['e2e-timeout-ms'],
    autonomy: values.autonomy ?? [],
    autonomyHost: values['autonomy-host'] && resolve(values['autonomy-host']),
  };
  if (!values.yes && process.stdin.isTTY && process.stdout.isTTY) await prompt(input);

  // Every value is built and validated first; a failure here leaves all files as they were.
  const plan = [];
  const notes = [];
  const harnessPath = join(runtimeDir, 'harness.config.json');
  if (input.roles.length) plan.push(['runtime/harness.config.json', harnessPath, harnessTable(await readJson(harnessPath), input.roles)]);
  const intakePath = join(workspace, 'runtime', 'intake-sources.config.json');
  if (input.intake.length) plan.push(['runtime/intake-sources.config.json', intakePath, intakeTable(await readJson(intakePath, { sources: [] }), input.intake)]);
  const imPath = join(workspace, IN_REPO_DIR, 'im-routes.json');
  if (input.imChannels.length || input.imRoutes.length) {
    plan.push([`${IN_REPO_DIR}/im-routes.json`, imPath, imTables(await readJson(imPath, { channels: {}, routes: {} }), { channels: input.imChannels, routes: input.imRoutes })]);
  }
  const e2ePath = join(runtimeDir, 'e2e.config.json');
  if (input.e2eCommand !== undefined || input.e2eTimeoutMs !== undefined) {
    const timeoutMs = input.e2eTimeoutMs === undefined ? undefined : Number(input.e2eTimeoutMs);
    plan.push(['runtime/e2e.config.json', e2ePath, e2eTable(await readJson(e2ePath), { command: input.e2eCommand, timeoutMs })]);
  }
  if (input.autonomy.length) {
    if (!input.autonomyHost) throw new Error('--autonomy needs --autonomy-host <file>; the host override is written only to the file you name');
    const defaults = await readJson(join(runtimeDir, 'defaults', 'autonomy.json'));
    const { host, ignored } = tightenAutonomy(defaults, await readJson(input.autonomyHost, {}), input.autonomy);
    plan.push([`autonomy host override (${input.autonomyHost})`, input.autonomyHost, host]);
    notes.push(...ignored.map((entry) => `ignored, not written: ${entry}`));
  }

  for (const [label, path, value] of plan) console.log(`${await writeJson(path, value)} ${label}`);
  for (const note of notes) console.error(`rtd init: ${note}`);
  if (!plan.length) console.log('no areas set: pass flags or answer the prompts to write a file');

  // Skills are reported only: consent is always declined, so nothing is installed.
  const skills = await checkSkills({ manifest: await loadManifest(), target: workspace, consent: async () => false });
  for (const s of skills.skills) console.log(`skill ${s.id} (${s.requirement}): ${s.status}${s.reason ? ` — ${s.reason}` : ''} (report only)`);
}

if (isEntry(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`rtd init: ${error.message}`);
    process.exitCode = 1;
  });
}
