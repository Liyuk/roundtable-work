import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  main,
  renderGlobalSystemdUnit,
  renderSystemdUnit,
} from '../runtime/cli.ts';
import { CURRENT_LINK, PACKAGE_BIN } from '../runtime/upgrade.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('renderGlobalSystemdUnit renders a systemd --user unit with supervise, restart policy, logs, and no placeholders', () => {
  const unit = renderGlobalSystemdUnit({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/roundtable',
    nodePath: '/usr/local/bin/node',
  });
  const entry = `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}`;
  assert.match(unit, /^\[Unit\]$/m);
  assert.match(unit, /^\[Service\]$/m);
  assert.match(unit, /^\[Install\]$/m);
  assert.match(unit, new RegExp(`^ExecStart=/usr/local/bin/node ${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} supervise$`, 'm'));
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=5$/m);
  assert.match(unit, /^StandardOutput=append:\/var\/log\/roundtable\/supervisor\.out\.log$/m);
  assert.match(unit, /^StandardError=append:\/var\/log\/roundtable\/supervisor\.err\.log$/m);
  assert.match(unit, /^Environment=SOLOSTEWARD_SUPERVISOR=systemd$/m);
  assert.match(unit, /^Environment=ROUNDTABLE_SUPERVISOR=systemd$/m);
  assert.match(unit, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin"$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.doesNotMatch(unit, /<[a-z-]+>/);
});

test('systemd-unit --global uses default releases root unless --releases overrides it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rt-systemd-base-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-systemd-home-'));
  const customReleases = join(base, 'custom-releases');
  const logDir = join(home, 'logs');
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  let out = '';
  const stdout = { write: (s) => { out += s; } };
  const codeDefault = await main(['systemd-unit', '--global', '--log-dir', logDir], {
    home,
    env: { ...process.env, XDG_DATA_HOME: '' },
    stdout,
  });
  assert.equal(codeDefault, 0);
  const defaultEntry = join(home, '.local', 'share', 'solosteward', 'releases', CURRENT_LINK, PACKAGE_BIN);
  assert.ok(out.includes(defaultEntry));
  assert.ok(out.includes(`StandardOutput=append:${join(logDir, 'supervisor.out.log')}`));
  assert.ok(out.includes(`StandardError=append:${join(logDir, 'supervisor.err.log')}`));
  assert.doesNotMatch(out, /<[a-z-]+>/);

  out = '';
  const codeCustom = await main(['systemd-unit', '--global', '--log-dir', logDir, '--releases', customReleases], {
    home,
    env: { ...process.env, XDG_DATA_HOME: '' },
    stdout,
  });
  assert.equal(codeCustom, 0);
  assert.ok(out.includes(join(customReleases, CURRENT_LINK, PACKAGE_BIN)));
  assert.doesNotMatch(out, /<[a-z-]+>/);
});

test('systemd-unit validates required --global and --log-dir flags', async () => {
  let err = '';
  const stderr = { write: (s) => { err += s; } };
  assert.equal(await main(['systemd-unit'], { stderr }), 2);
  assert.match(err, /--global is required/);

  err = '';
  assert.equal(await main(['systemd-unit', '--global'], { stderr }), 2);
  assert.match(err, /--global requires --log-dir/);
});

test('usage help and deploy docs document systemd-unit and systemd --user setup', async () => {
  let err = '';
  const code = await main(['unknown-command'], { stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 2);
  assert.match(err, /systemd-unit --global --log-dir <dir> \[--releases <dir>\]/);

  const deployDoc = readFileSync(join(repoRoot, 'docs/deploy.md'), 'utf8');
  assert.match(deployDoc, /solosteward systemd-unit --global --log-dir/);
  assert.match(deployDoc, /systemctl --user enable --now/);
  assert.match(deployDoc, /loginctl enable-linger/);
});

test('loadUnitTemplate and loadRollbackUnitTemplate prefer solosteward templates and render cleanly', async () => {
  const executableLines = (unit) => unit.split('\n').filter((l) => l.trim() && !l.trimStart().startsWith('#')).join('\n');

  const unitTemplate = await loadUnitTemplate();
  assert.match(unitTemplate, /^Description=SoloSteward queue drainer$/m);
  assert.match(unitTemplate, /^OnFailure=solosteward-rollback\.service$/m);
  const renderedUnit = renderSystemdUnit(
    { workspace: '/ws', entry: `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}` },
    unitTemplate,
  );
  assert.match(renderedUnit, /^WorkingDirectory=\/ws$/m);
  assert.match(renderedUnit, new RegExp(`^ExecStart=/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN} run --workspace /ws$`, 'm'));
  assert.doesNotMatch(executableLines(renderedUnit), /<[a-z-]+>/);

  const rollbackTemplate = await loadRollbackUnitTemplate();
  assert.match(rollbackTemplate, /^Description=SoloSteward pin rollback after unit failure$/m);
  assert.match(rollbackTemplate, /^ExecStartPost=systemctl --user reset-failed solosteward\.service$/m);
  assert.match(rollbackTemplate, /^ExecStartPost=systemctl --user start solosteward\.service$/m);
  const renderedRollback = renderSystemdUnit(
    { workspace: '/ws', entry: `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}` },
    rollbackTemplate,
  );
  assert.match(renderedRollback, new RegExp(`^ExecStart=/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN} rollback --workspace /ws$`, 'm'));
  assert.doesNotMatch(executableLines(renderedRollback), /<[a-z-]+>/);
});
