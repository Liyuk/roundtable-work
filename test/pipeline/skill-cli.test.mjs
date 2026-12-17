import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const BIN = join(root, 'bin', 'solosteward.ts');
const SKILL_PATH = join(root, '.agents', 'skills', 'roundtable-work', 'SKILL.md');

/** Parse top-level command names from `roundtable` USAGE output. */
function parseUsageCommands(usageText) {
  const commands = new Set();
  for (const line of usageText.split(/\r?\n/)) {
    const match = line.match(/^  ([a-z][a-z0-9-]*)(?:\s|$)/);
    if (match) commands.add(match[1]);
  }
  return commands;
}

/** Extract every `roundtable <cmd>` command name from backticked CLI invocations in SKILL.md. */
function extractSkillCommands(markdown) {
  const commands = [];
  for (const match of markdown.matchAll(/`roundtable\s+([a-z][a-z0-9-]*)(?=[\s`])/g)) {
    commands.push(match[1]);
  }
  return commands;
}

/** Assert every `roundtable <cmd>` in `markdown` is present in `usageCommands`. */
function assertSkillCommandsValid(markdown, usageCommands) {
  const commands = extractSkillCommands(markdown);
  assert.ok(commands.length > 0, 'expected at least one `roundtable <cmd>` in SKILL.md');
  const unknown = commands.filter((cmd) => !usageCommands.has(cmd));
  if (unknown.length > 0) {
    assert.fail(`SKILL.md references unknown roundtable command(s): ${unknown.join(', ')}`);
  }
  return commands;
}

function readUsageCommands() {
  const res = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(res.status, 2, res.stderr || res.stdout);
  const usageText = res.stderr || res.stdout;
  const commands = parseUsageCommands(usageText);
  assert.ok(commands.size > 0, `failed to parse commands from USAGE:\n${usageText}`);
  return commands;
}

test('SKILL.md only lists commands accepted by the v2 CLI USAGE', () => {
  const usageCommands = readUsageCommands();
  const skillMd = readFileSync(SKILL_PATH, 'utf8');
  const extracted = assertSkillCommandsValid(skillMd, usageCommands);
  for (const cmd of extracted) {
    assert.ok(usageCommands.has(cmd), `unexpected command: ${cmd}`);
  }
});

test('extractSkillCommands rejects unknown command `roundtable nosuchcmd`', () => {
  const usageCommands = readUsageCommands();
  const bogusSkill = '# Roundtable Work\n\n- `roundtable nosuchcmd`: does not exist.\n';
  assert.throws(
    () => assertSkillCommandsValid(bogusSkill, usageCommands),
    /nosuchcmd/,
  );
});
