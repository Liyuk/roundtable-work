/** Pin upgrade one-shot and start-limit rollback — D14. */
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { openInbox, type InboxHandle } from './inbox.ts';
import { runJournalStep, type Settings } from './pipeline.ts';

export const START_LIMIT_ROLLBACK_ENV = 'ROUNDTABLE_START_LIMIT_ROLLBACK';

export function upgradeJournalId(sha: string): string {
  return `upgrade:${sha}`;
}

export function rollbackJournalId(restoredSha: string): string {
  return `upgrade:rollback:${restoredSha}`;
}

export function releasesRootForEntry(entryPath: string): string {
  return dirname(dirname(dirname(entryPath)));
}

export function candidateInstallDir(releasesRoot: string, sha: string): string {
  return join(releasesRoot, sha);
}

export function candidateEntryPath(releasesRoot: string, sha: string): string {
  return join(candidateInstallDir(releasesRoot, sha), 'bin', 'roundtable');
}

export async function readActiveSha(releasesRoot: string): Promise<string | null> {
  try {
    const text = (await readFile(join(releasesRoot, 'active'), 'utf8')).trim();
    return text || null;
  } catch {
    return null;
  }
}

export async function writeActiveSha(releasesRoot: string, sha: string): Promise<void> {
  await mkdir(releasesRoot, { recursive: true });
  await writeFile(join(releasesRoot, 'active'), `${sha}\n`, 'utf8');
}

export async function writePreviousSha(releasesRoot: string, sha: string): Promise<void> {
  await mkdir(releasesRoot, { recursive: true });
  await writeFile(join(releasesRoot, 'previous'), `${sha}\n`, 'utf8');
}

export async function readPreviousSha(releasesRoot: string): Promise<string | null> {
  try {
    const text = (await readFile(join(releasesRoot, 'previous'), 'utf8')).trim();
    return text || null;
  } catch {
    return null;
  }
}

export async function resolvePinnedSha(entryPath: string, releasesRoot: string): Promise<string> {
  const active = await readActiveSha(releasesRoot);
  if (active) return active;
  return basename(dirname(dirname(entryPath)));
}

async function installDirExists(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export type UpgradeForge = {
  defaultBranchHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: readonly string[] }): Promise<{ number: number }>;
};

export type UpgradeHooks = {
  installCandidate(sha: string, destDir: string): Promise<{ created: boolean }>;
  runDoctor(entryPath: string, workspace: string): Promise<void>;
  runSmoke(entryPath: string): Promise<void>;
  removeCandidate(destDir: string): Promise<void>;
  restartUnit?(): Promise<void>;
};

export type UpgradeRunDeps = {
  workspace: string;
  entryPath: string;
  settings: Settings;
  releasesRoot: string;
  pinnedSha: string;
  forge: UpgradeForge;
  hooks: UpgradeHooks;
  inbox?: InboxHandle;
};

function upgradeFailureBody(sha: string, step: string, detail: string): string {
  return [
    'Roundtable pin upgrade failed checks and the candidate was removed.',
    `Candidate: ${sha}`,
    `Step: ${step}`,
    detail.trim(),
  ].join('\n\n');
}

export async function runUpgradeOneShot(deps: UpgradeRunDeps): Promise<'upgraded' | 'skipped' | 'failed'> {
  if (!deps.settings.upgrade.follow) return 'skipped';

  let head: string;
  try {
    head = await deps.forge.defaultBranchHead();
  } catch {
    return 'skipped';
  }
  if (head === deps.pinnedSha) return 'skipped';

  const inbox = deps.inbox ?? openInbox(deps.workspace);
  const journalId = upgradeJournalId(head);
  if (inbox.applied(journalId)) return 'skipped';

  const destDir = candidateInstallDir(deps.releasesRoot, head);
  const candidateEntry = candidateEntryPath(deps.releasesRoot, head);
  let outcome: 'upgraded' | 'failed' = 'failed';

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade', body: { sha: head } }, async () => {
    let created = false;
    try {
      const install = await deps.hooks.installCandidate(head, destDir);
      created = install.created;
      await deps.hooks.runDoctor(candidateEntry, deps.workspace);
      await deps.hooks.runSmoke(candidateEntry);
      await writePreviousSha(deps.releasesRoot, deps.pinnedSha);
      await writeActiveSha(deps.releasesRoot, head);
      await deps.hooks.restartUnit?.();
      outcome = 'upgraded';
    } catch (err) {
      if (created || await installDirExists(destDir)) {
        await deps.hooks.removeCandidate(destDir);
      }
      const message = err instanceof Error ? err.message : String(err);
      const step = message.startsWith('smoke:') ? 'smoke' : message.startsWith('doctor:') ? 'doctor' : 'install';
      await deps.forge.createIssue({
        title: 'Roundtable pin upgrade refused',
        body: upgradeFailureBody(head, step, message),
        labels: ['type:bug', 'rt:self'],
      });
      outcome = 'failed';
    }
  });

  return outcome;
}

export type RollbackDeps = {
  workspace: string;
  releasesRoot: string;
  failedSha: string;
  forge: UpgradeForge;
  inbox?: InboxHandle;
};

export async function runStartLimitRollback(deps: RollbackDeps): Promise<boolean> {
  const previous = await readPreviousSha(deps.releasesRoot);
  if (!previous) return false;

  const inbox = deps.inbox ?? openInbox(deps.workspace);
  const journalId = rollbackJournalId(previous);
  if (inbox.applied(journalId)) return false;

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade_rollback', body: { previous, failedSha: deps.failedSha } }, async () => {
    await writeActiveSha(deps.releasesRoot, previous);
    await deps.forge.createIssue({
      title: 'Roundtable pin rolled back after restart budget',
      body: [
        'The upgraded pin exhausted the unit start limit.',
        `Failed pin: ${deps.failedSha}`,
        `Active pin restored to: ${previous}`,
      ].join('\n\n'),
      labels: ['type:bug', 'rt:self'],
    });
  });
  return true;
}