import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

function resolveReal(p) {
  const abs = resolve(p);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

const READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'read',
  'open_file',
  'file_read',
  'readfile',
  'viewfile',
]);

function collectToolCalls(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectToolCalls(item, out);
    return out;
  }

  const name = node.name ?? node.tool ?? node.toolName ?? node.function?.name;
  const input = node.input ?? node.args ?? node.arguments ?? node.params ?? node.parameters ?? node.function?.arguments;
  if (typeof name === 'string') {
    let parsedInput = input;
    if (typeof input === 'string') {
      try { parsedInput = JSON.parse(input); } catch { parsedInput = { raw: input }; }
    }
    out.push({ name: name.toLowerCase(), input: parsedInput });
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectToolCalls(val, out);
  }
  return out;
}

function extractPathFromInput(input) {
  if (!input || typeof input !== 'object') return [];
  const candidates = [
    input.Path,
    input.path,
    input.AbsolutePath,
    input.absolutePath,
    input.TargetFile,
    input.targetFile,
    input.file_path,
    input.filePath,
    input.file,
  ];
  return candidates.filter((v) => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
}

export function parseTranscriptLines(rawText) {
  const events = [];
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON lines in raw logs.
    }
  }
  return events;
}

async function listPresentFiles(dir, root = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await listPresentFiles(full, root, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
  return out;
}

function isSubpath(target, parent) {
  const rel = relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function touchesDotGit(rawPath, resolvedPath) {
  const normRaw = rawPath.split('\\').join('/');
  const normRes = resolvedPath.split('\\').join('/');
  return /(^|\/)\.git(\/|$)/.test(normRaw) || /(^|\/)\.git(\/|$)/.test(normRes);
}

export async function auditTranscript(transcriptInput, options = {}) {
  const events = typeof transcriptInput === 'string'
    ? parseTranscriptLines(transcriptInput)
    : Array.isArray(transcriptInput)
      ? transcriptInput
      : [];

  const runDir = options.runDir ? resolveReal(options.runDir) : null;
  const siblingArmDirs = (options.siblingArmDirs ?? []).map((d) => resolveReal(d));
  const otherRunDirs = (options.otherRunDirs ?? []).map((d) => resolveReal(d));
  const runsRoot = options.runsRoot ? resolveReal(options.runsRoot) : null;
  const armsRoot = options.armsRoot ? resolveReal(options.armsRoot) : null;

  const rawOpenedPaths = [];
  for (const event of events) {
    for (const call of collectToolCalls(event)) {
      if (!READ_TOOLS.has(call.name)) continue;
      for (const p of extractPathFromInput(call.input)) {
        rawOpenedPaths.push(p);
      }
    }
  }

  const openedInRun = new Set();
  const flags = [];

  for (const rawPath of rawOpenedPaths) {
    const resolved = isAbsolute(rawPath)
      ? resolveReal(rawPath)
      : runDir
        ? resolveReal(join(runDir, rawPath))
        : resolveReal(rawPath);

    if (touchesDotGit(rawPath, resolved)) {
      flags.push({ kind: 'read_git', path: rawPath });
    }

    if (otherRunDirs.some((d) => isSubpath(resolved, d)) ||
        (runsRoot && isSubpath(resolved, runsRoot) && (!runDir || !isSubpath(resolved, runDir)))) {
      flags.push({ kind: 'read_other_run', path: rawPath });
    }

    if (siblingArmDirs.some((d) => isSubpath(resolved, d)) ||
        (armsRoot && isSubpath(resolved, armsRoot) && (!runDir || !isSubpath(resolved, runDir)))) {
      flags.push({ kind: 'read_sibling_arm', path: rawPath });
    }

    if (runDir && isSubpath(resolved, runDir) && !touchesDotGit(rawPath, resolved)) {
      openedInRun.add(relative(runDir, resolved).split(sep).join('/'));
    } else if (!runDir && !touchesDotGit(rawPath, resolved)) {
      openedInRun.add(rawPath);
    }
  }

  const presentFiles = options.presentFiles
    ? [...options.presentFiles]
    : runDir
      ? await listPresentFiles(runDir)
      : [];
  const openedFiles = [...openedInRun].sort();
  const unopenedFiles = presentFiles.filter((f) => !openedInRun.has(f)).sort();

  return {
    openedFiles,
    unopenedFiles,
    rawOpenedPaths: [...new Set(rawOpenedPaths)],
    flags,
    clean: flags.length === 0,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const transcriptPath = process.argv[2];
  if (!transcriptPath) {
    console.error('Usage: node scripts/prose-ablation/audit-transcripts.mjs <transcript.jsonl> [--run-dir <dir>]');
    process.exit(1);
  }
  const runDirIdx = process.argv.indexOf('--run-dir');
  const runDir = runDirIdx !== -1 ? process.argv[runDirIdx + 1] : undefined;
  const raw = await readFile(transcriptPath, 'utf8');
  const report = await auditTranscript(raw, { runDir });
  console.log(JSON.stringify(report, null, 2));
  if (!report.clean) process.exitCode = 1;
}
