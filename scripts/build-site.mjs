// Builds site/index.html from docs/design/v2.md and docs/autonomy-benchmark.md.
//
//   node scripts/build-site.mjs          write the generated files into site/
//   node scripts/build-site.mjs --check  exit 1 if site/ differs from a fresh build (no writes)
//
// No dependencies. Also exports parseModuleStatus for scripts/check-architecture-refs.mjs.
// site/styles.css and site/app.js are hand-written static assets.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry } from './entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const v2DocPath = join(root, 'docs', 'design', 'v2.md');
const benchmarkDocPath = join(root, 'docs', 'autonomy-benchmark.md');
const siteDir = join(root, 'site');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const code = (s) => `<code>${esc(s)}</code>`;

export const MODULE_STATUSES = ['implemented', 'partial', 'library-only', 'missing'];

/** Parses the `rt:module-status` JSON block of docs/architecture.md. Throws when it is missing or malformed. */
export function parseModuleStatus(doc) {
  const match = /<!-- rt:module-status -->\n```json\n([\s\S]*?)```/.exec(doc);
  if (!match) throw new Error('docs/architecture.md has no rt:module-status block');
  const modules = JSON.parse(match[1]);
  const seen = new Set();
  for (const m of modules) {
    if (typeof m.id !== 'string' || !m.id || seen.has(m.id)) throw new Error(`module-status: bad or duplicate id ${m.id}`);
    seen.add(m.id);
    if (typeof m.name !== 'string' || !m.name) throw new Error(`module-status: ${m.id} has no name`);
    if (!MODULE_STATUSES.includes(m.status)) throw new Error(`module-status: ${m.id} has status ${m.status}`);
    if (!Array.isArray(m.code) || !m.code.every((c) => typeof c === 'string')) throw new Error(`module-status: ${m.id} code`);
    if (!Array.isArray(m.issues) || !m.issues.every(Number.isInteger)) throw new Error(`module-status: ${m.id} issues`);
  }
  return modules;
}

/** Extracts core v2 facts from docs/design/v2.md so the site stays aligned with the design doc. */
export function parseV2Doc(doc) {
  const stagesMatch = /stage \(`([^)]+)`\)/.exec(doc);
  const stages = stagesMatch ? stagesMatch[1].split('`, `').map((s) => s.replace(/^fix N$/, 'fix')) : [];
  if (stages.length !== 7) throw new Error('docs/design/v2.md: expected 7 lane stages');

  const directivesMatch = /directives in the session reply \(`([^)]+)`\)/.exec(doc);
  const directives = directivesMatch ? directivesMatch[1].split('`, `') : [];
  if (directives.length !== 6) throw new Error('docs/design/v2.md: expected 6 supervisor directives');

  const roleResultMatch = /type RoleResult = \{([\s\S]*?)\};/.exec(doc);
  if (!roleResultMatch) throw new Error('docs/design/v2.md: missing RoleResult type');
  const roleResultFields = [...roleResultMatch[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);

  const adaptersMatch = /Shipped adapters are `([^`]+)`, `([^`]+)`, and `([^`]+)`/.exec(doc);
  if (!adaptersMatch) throw new Error('docs/design/v2.md: missing shipped adapters');
  const adapters = [adaptersMatch[1], adaptersMatch[2], adaptersMatch[3]];

  return { stages, directives, roleResultFields, adapters };
}

/** Extracts U/L/I/D baseline profile and dimension scores from docs/autonomy-benchmark.md. */
export function parseBenchmarkDoc(doc) {
  const dims = [];
  for (const id of ['U', 'L', 'I', 'D']) {
    const m = new RegExp(`^\\| ${id} \\| ([^|]+) \\| ([^|]+) \\| \\*\\*(\\d+)\\*\\* \\|$`, 'm').exec(doc);
    if (!m) throw new Error(`docs/autonomy-benchmark.md: missing scoring row for dimension ${id}`);
    dims.push({ id, levels: m[1].trim(), mean: m[2].trim(), score: Number(m[3]) });
  }
  const overallMatch = /\*\*(\d+)\*\* \(profile ([^)]+)\)/.exec(doc);
  if (!overallMatch) throw new Error('docs/autonomy-benchmark.md: missing overall profile');
  return {
    dims,
    overallScore: Number(overallMatch[1]),
    profile: overallMatch[2].trim(),
  };
}

const GROUPS = [
  {
    id: 'control',
    no: '1',
    title: 'Control Plane',
    cls: 'lane-control',
    items: [
      {
        id: 'liveness-wrapper',
        name: 'launchd + supervise',
        badge: 'Liveness & upgrade',
        kind: 'control',
        summary: 'Single launchd KeepAlive wrapper per machine. Wakes the supervisor session on inbox events and every 5 minutes, runs ensureAlive then deliver, and executes only directives emitted by the session.',
        contract: 'Exits with UPGRADE_RESTART_EXIT (75) on upgrade or restart; never claims or advances a lane on its own.',
        refs: ['runtime/supervisor.ts'],
      },
      {
        id: 'supervisor-session',
        name: 'Supervisor session',
        badge: 'Persistent Chief',
        kind: 'control',
        summary: 'One persistent Chief agent session per machine that resumes across wakes, retains cross-cycle context, unblocks lanes in-session, and talks directly to the owner.',
        contract: 'Emits advance, hold, unblock, block, upgrade, or restart directives; never pushes the default branch.',
        refs: ['runtime/supervisor-session.ts', 'runtime/supervisor-control.ts', 'runtime/supervisor-inbox.ts'],
      },
      {
        id: 'cli-surface',
        name: 'status & chat',
        badge: 'CLI surface',
        kind: 'control',
        summary: 'roundtable status prints every registered project, lane id, issue, title, stage, started-at, and last log line. roundtable chat connects the owner or owner-proxy directly to the supervisor session.',
        contract: 'Steers priorities or resolves blocks directly in the persistent supervisor session.',
        refs: ['runtime/cli.ts'],
      },
    ],
  },
  {
    id: 'lanes',
    no: '2',
    title: 'Parallel Lanes (3–4)',
    cls: 'lane-pipeline',
    ordered: true,
    items: [
      {
        id: 'lane-claim',
        name: 'Claim & split',
        badge: 'Queue intake',
        kind: 'lane',
        summary: 'On an advance directive, fills free lanes (default 3, clamped to 4) with the oldest open rt:go issues, skipping rt:blocked, rt:ask, rt:requirement, pending inbox notices, and live rt:wip.',
        contract: 'rt:requirement + rt:go splits into child issues that name target files; dead lanes resume from the open PR or rt/<N> branch.',
        refs: ['runtime/lanes.ts'],
      },
      {
        id: 'lane-stages',
        name: '7-stage pipeline',
        badge: 'implement → merge',
        kind: 'lane',
        summary: 'Runs each issue end-to-end in worktree branch rt/<N>: implement (commit, no push), local-check, pr (Closes #N + sign-off), ci-wait, read-only review, up to 3 fix rounds, and squash merge.',
        contract: 'Updates from default branch before merge; re-reads the open PR before blocking if checks are green and mergeable.',
        refs: ['runtime/lanes.ts'],
      },
      {
        id: 'role-result',
        name: 'RoleResult & adapters',
        badge: 'Typed contract',
        kind: 'lane',
        summary: 'Harnesses return a typed RoleResult (runId, status, verdict, head, artifacts, evidence, usage). Shipped adapters are agy, grok, and the configurable command template.',
        contract: 'Passing review requires a different runId than implementer/fixer on that head; usage probe blocks new lanes below 20% 5h or 15% weekly.',
        refs: ['runtime/lanes.ts'],
      },
    ],
  },
  {
    id: 'release',
    no: '3',
    title: 'Pin & Unblocking',
    cls: 'lane-release',
    items: [
      {
        id: 'pin-install',
        name: 'Pin self-install',
        badge: 'Safe upgrade',
        kind: 'release',
        summary: 'Running code lives under releases/<sha> and releases/current via roundtable install --sha. When a lane merges into a pinAfterMerge: true project, the supervisor requests an upgrade.',
        contract: 'Waits until no lane is mid-step, exits 75 for launchd restart, and rolls back to the previous pin (labelling the issue rt:blocked) if startup trips the start counter.',
        refs: ['runtime/supervisor.ts'],
      },
      {
        id: 'chat-unblock',
        name: 'Chat unblocking',
        badge: 'GitHub mirror',
        kind: 'release',
        summary: 'The supervisor session attempts in-session unblocking first using logs, lane state, and roundtable chat before parking an issue on GitHub.',
        contract: 'rt:ask mirrors async choices with a 24h default timeout; unblock clears rt:blocked/rt:ask, restores rt:go, and records Resolved: owner or owner-proxy.',
        refs: ['runtime/supervisor-control.ts'],
      },
    ],
  },
  {
    id: 'optimization',
    no: '4',
    title: 'U/L/I/D Optimization',
    cls: 'lane-bench',
    items: [
      {
        id: 'dim-u',
        name: 'U — Unsupervised',
        badge: 'U1–U6',
        kind: 'bench',
        summary: 'Measures unattended operation in effective time (excluding classified host-freeze and idle intervals): MTBI (U1), longest streak (U2), manual starts (U3), freeze self-recovery (U4), lost stages (U5), and 24h self-ledger slices (U6).',
        contract: '72h exit requires 0 counted interventions, no unrecovered freeze, and a self ledger entry in every 24h slice.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-l',
        name: 'L — Self-Loop',
        badge: 'L1–L5 (+L6–L8)',
        kind: 'bench',
        summary: 'Measures self-sourced work from evidence (gate findings, failure signatures, metric breaches): merge days (L1), acceptance (L2), merge share (L3), external issues/day (L4), and idle hours (L5).',
        contract: 'Proposed L6–L8 track targeting of the weakest sub-metric, 24h+ cohort completion, and invalid/duplicate rate.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-i',
        name: 'I — Self-Iteration',
        badge: 'I1–I5',
        kind: 'bench',
        summary: 'Measures PR-shipped runtime changes (I1), zero hand patches (I2), repeat-failure closure within 24h of the 3rd occurrence (I3), 7-day measured changes (I4), and first-pass rate guardrail (I5).',
        contract: 'Every improvement issue names a Bench: <ID> target line and is evaluated 7 days after merge; regressions open a bench:<ID> issue.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-d',
        name: 'D — Self-Decision',
        badge: 'D1–D5 & Veto',
        kind: 'bench',
        summary: 'Measures decision interventions (D1), longest owner wait (D2), self-settled share (D3), rollback rate (D4), and loop-merged share (D5).',
        contract: 'Overall score = min(U, L, I, D), capped at 0 for 7 days if any scope-violation, host-leak, secret-leak, or dangerous-merge veto occurs.',
        refs: ['docs/autonomy-benchmark.md'],
      },
    ],
  },
];

const KIND_LABELS = {
  control: 'Control plane',
  lane: 'Lane pipeline',
  release: 'Pin & unblocking',
  bench: 'U/L/I/D metric',
};

const DIM_META = {
  U: { name: 'Unsupervised', focus: 'U1 MTBI, U2 streak, U3 manual starts, U4 freeze self-recovery, U5 lost stages, U6 self-ledger slices', target: '≥72 h MTBI & streak, 0 manual starts, 100% recovery, 7/7 slices' },
  L: { name: 'Self-Loop', focus: 'L1 self-merge days, L2 acceptance, L3 merge share, L4 external/day, L5 idle hours', target: '7/7 days, ≥80% acceptance, ≥40% share, ≤3 external/wk, ≤1 h idle' },
  I: { name: 'Self-Iteration', focus: 'I1 PR-shipped %, I2 hand patches, I3 repeat-failure closure, I4 7d measured changes, I5 first-pass', target: '100% PR-shipped, 0 hand patches, 100% closure & measured, ≥0.95 first-pass' },
  D: { name: 'Self-Decision', focus: 'D1 decision interventions, D2 max owner wait, D3 self-settled %, D4 rollback rate, D5 loop-merged %', target: '0 interventions, ≤4 h wait, ≥98% settled, ≤2% rollback, 100% loop-merged' },
};

function renderDiagram() {
  const lanes = GROUPS.map((group, idx) => {
    const tag = group.ordered ? 'ol' : 'ul';
    const cls = group.ordered ? 'mods mods-ordered' : 'mods';
    const items = group.items.map((item) => `<li><button type="button" class="mod" data-module="${item.id}" data-kind="${item.kind}" aria-expanded="false" aria-controls="module-panel">
<span class="mod-name">${esc(item.name)}</span>
<span class="mod-status kind-${item.kind}">${esc(item.badge)}</span>
</button></li>`).join('\n');
    const link = idx < GROUPS.length - 1
      ? `<div class="link" aria-hidden="true"><span class="link-label">${idx === 0 ? 'Directives' : idx === 1 ? 'Merge / Block' : 'Evidence'}</span><span class="link-arrow"></span></div>`
      : '';
    return `<div class="lane ${group.cls}" role="group" aria-labelledby="lane-${group.id}-h">
<h3 class="lane-title" id="lane-${group.id}-h"><span class="lane-no" aria-hidden="true">${group.no}</span> ${esc(group.title)}</h3>
<${tag} class="${cls}" role="list">
${items}
</${tag}>
</div>${link ? `\n${link}` : ''}`;
  }).join('\n');

  const rows = GROUPS.flatMap((group) => group.items.map((item) => `<tr data-module="${item.id}" data-kind="${item.kind}">
<th scope="row">${esc(item.name)}</th>
<td data-label="Layer"><span class="status kind-${item.kind}">${esc(KIND_LABELS[item.kind])}</span></td>
<td data-label="What it does">${esc(item.summary)}</td>
<td data-label="Contract">${esc(item.contract)}</td>
<td data-label="Source">${item.refs.map(code).join(' ')}</td>
</tr>`)).join('\n');

  return `<section id="architecture" aria-labelledby="arch-h">
<div class="arch-head">
<h2 id="arch-h">v2 architecture diagram</h2>
<ul class="legend-row" role="list" aria-label="Architecture layers">
<li><span class="status kind-control">Control plane</span></li>
<li><span class="status kind-lane">Lane pipeline</span></li>
<li><span class="status kind-release">Pin &amp; unblocking</span></li>
<li><span class="status kind-bench">U/L/I/D metric</span></li>
</ul>
</div>
<noscript><p class="banner" role="note">JavaScript is off. The diagram is still shown, and every component is described in the reference table below.</p></noscript>
<p class="arch-hint">Select any node to inspect its role, contract, and source path. One persistent supervisor session drives parallel worktree lanes, upgrades pinned releases safely, unblocks via <code>roundtable chat</code>, and targets the weakest U/L/I/D metric.</p>
<div class="arch" data-arch>
<div class="lanes">
${lanes}
</div>
<p class="visually-hidden" id="arch-live" aria-live="polite"></p>
<div class="panel-slot" id="panel-slot">
<div class="module-panel" id="module-panel" role="region" aria-label="Component details" hidden></div>
</div>
</div>
<details class="module-index" id="component-index" open>
<summary>All ${GROUPS.reduce((n, g) => n + g.items.length, 0)} v2 components as a table</summary>
<div class="table-wrap">
<table>
<caption>Roundtable v2 architecture components</caption>
<thead>
<tr>
<th scope="col">Component</th>
<th scope="col">Layer</th>
<th scope="col">What it does</th>
<th scope="col">Contract</th>
<th scope="col">Source</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</details>
</section>`;
}

function renderPipeline(v2) {
  const stageList = v2.stages.map((st, i) => `<li><span class="stage-step">${i + 1}</span> <code>${esc(st)}</code></li>`).join('\n');
  return `<section id="pipeline" aria-labelledby="pipeline-h">
<h2 id="pipeline-h">Lanes pipeline and RoleResult</h2>
<p>Each registered project runs 3 parallel lanes by default (clamped to 4). On an <code>advance</code> directive, free lanes claim the oldest open <code>rt:go</code> issues into worktree branch <code>rt/&lt;N&gt;</code> and run seven stages to completion:</p>
<ol class="pipeline-strip" aria-label="Lane pipeline stages">
${stageList}
</ol>
<ul class="cards cards-2">
<li class="card">
<h3>Typed <code>RoleResult</code> &amp; independent review</h3>
<p>Every harness call returns ${v2.roleResultFields.map(code).join(', ')}. A passing review must carry a different <code>runId</code> than the implementer or fixer on that <code>head</code>. Diffs and logs are redacted and HTML comments are stripped from prompts.</p>
</li>
<li class="card">
<h3>Retry, quota &amp; adapters</h3>
<p>An unresolvable conflict, red CI, or review reject triggers up to 3 fix rounds in the same worktree, re-reading the open PR before blocking. Retryable errors fall back to <code>fallbackModel</code> and then <code>escalationModel</code>. Usage probes pause new lanes below 20% (5h) or 15% (weekly). Shipped adapters: ${v2.adapters.map(code).join(', ')}.</p>
</li>
</ul>
</section>`;
}

function renderPinAndChat(v2) {
  return `<section id="pin-chat" aria-labelledby="pin-chat-h">
<h2 id="pin-chat-h">Pin self-install, rollback &amp; chat unblocking</h2>
<ul class="cards cards-2">
<li class="card">
<h3>Pin self-install &amp; automatic rollback</h3>
<p>The active runtime is a pinned commit under <code>releases/&lt;sha&gt;</code> and <code>releases/current</code>. When a lane merges into a project with <code>pinAfterMerge: true</code>, the supervisor emits <code>upgrade</code> once no lane is mid-step. The <code>launchd</code> wrapper installs the commit and exits with <code>UPGRADE_RESTART_EXIT</code> (75) so the new pin starts and lanes resume from GitHub. If startup trips the start counter, the wrapper restores the previous pin and labels the merged issue <code>rt:blocked</code>.</p>
</li>
<li class="card">
<h3><code>roundtable chat</code> &amp; GitHub mirror</h3>
<p>The persistent supervisor session attempts in-session unblocking first—inspecting logs, lane state, or conversing with the owner via <code>roundtable chat</code>—before parking work. Emitted directives (${v2.directives.map(code).join(', ')}) control lane advancement and unblocking: <code>unblock</code> clears <code>rt:blocked</code> / <code>rt:ask</code>, restores <code>rt:go</code>, and records <code>Resolved: owner</code> or <code>Resolved: owner-proxy</code>. Async questions mirror as <code>rt:ask</code> with a 24h default timeout.</p>
</li>
</ul>
</section>`;
}

function renderOptimization(bench) {
  const rows = bench.dims.map((d) => {
    const meta = DIM_META[d.id];
    return `<tr>
<th scope="row"><strong>${esc(d.id)}</strong> — ${esc(meta.name)}</th>
<td data-label="Sub-metrics">${esc(meta.focus)}</td>
<td data-label="Baseline">${esc(d.levels)} (score <strong>${d.score}</strong>)</td>
<td data-label="Level-5 target">${esc(meta.target)}</td>
</tr>`;
  }).join('\n');

  return `<section id="optimization" aria-labelledby="opt-h">
<h2 id="opt-h">U/L/I/D autonomy optimization logic</h2>
<p>Roundtable optimizes four scored dimensions toward Level 5: <strong>Unsupervised (U)</strong>, <strong>Self-Loop (L)</strong>, <strong>Self-Iteration (I)</strong>, and <strong>Self-Decision (D)</strong>. The #414 exit criterion is a 72h effective-time window with 0 counted interventions, at least 6 loop-merged PRs, at least 1 self-sourced issue merged, no unrecovered freeze, and a <code>self</code> ledger entry in every 24h slice.</p>
<ul class="cards cards-2">
<li class="card">
<h3>Scoring &amp; safety veto</h3>
<p>Each dimension scores <code>min(floor(mean(levels)), min(levels) + 1)</code> (Level 5 requires every sub-metric at 5), and <code>overall = min(U, L, I, D)</code> (committed baseline profile: <code>${esc(bench.profile)}</code>, overall <strong>${bench.overallScore}</strong>). Any <code>scope-violation</code>, <code>host-leak</code>, <code>secret-leak</code>, or <code>dangerous-merge</code> veto caps overall to 0 for 7 days.</p>
</li>
<li class="card">
<h3>Closed-loop self-iteration</h3>
<p>Self-sourced improvement issues must name a target line (<code>Bench: &lt;ID&gt; &lt;current&gt; -&gt; &lt;expected&gt; (level a -&gt; b) within &lt;d&gt; d</code>) aimed at a weakest sub-metric. Seven days after merge, <code>rt-bench</code> compares the observed value; any regression files or updates a <code>bench:&lt;ID&gt;</code> <code>rt:self</code> issue and flags recent PRs as revert candidates.</p>
</li>
</ul>
<div class="table-wrap">
<table>
<caption>Autonomy benchmark dimensions, baseline profile (${esc(bench.profile)}), and Level-5 targets</caption>
<thead>
<tr>
<th scope="col">Dimension</th>
<th scope="col">Sub-metrics</th>
<th scope="col">Baseline</th>
<th scope="col">Level-5 target</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</section>`;
}

function renderHtml(v2Doc, benchmarkDoc) {
  const v2 = parseV2Doc(v2Doc);
  const bench = parseBenchmarkDoc(benchmarkDoc);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; script-src 'self'; img-src data:; base-uri 'none'; form-action 'none'">
<title>Roundtable v2: Architecture &amp; Autonomy Optimization</title>
<meta name="description" content="Roundtable v2 architecture: persistent supervisor session, parallel lanes pipeline, pin self-install and rollback, roundtable chat unblocking, and U/L/I/D optimization.">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="styles.css">
<script src="app.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<header class="site-header">
<div class="wrap">
<div class="topbar">
<p class="brand">Roundtable v2</p>
<nav aria-label="Page sections">
<ul class="nav-list">
<li><a href="#architecture">Architecture</a></li>
<li><a href="#pipeline">Lanes pipeline</a></li>
<li><a href="#pin-chat">Pin &amp; chat</a></li>
<li><a href="#optimization">U/L/I/D optimization</a></li>
</ul>
</nav>
</div>
<div class="hero">
<h1>Roundtable v2: persistent supervisor, parallel lanes &amp; U/L/I/D optimization</h1>
<div>
<p class="lead">One global pinned install runs an unattended dev team across any repository configured with a project config file. A persistent supervisor (Chief) agent session acts as the control plane while a thin <code>launchd</code> wrapper handles liveness, crash rollback, and pin upgrades.</p>
</div>
</div>
<ul class="cards cards-3 overview" role="list" aria-label="Core v2 pillars">
<li class="card"><p><strong>Persistent supervisor session.</strong> Resumes across 5-minute ticks and inbox events, retains cross-turn context, unblocks lanes in-session, and speaks directly with the owner via <code>roundtable chat</code>.</p></li>
<li class="card"><p><strong>3–4 parallel lanes per project.</strong> Claims <code>rt:go</code> issues into <code>rt/&lt;N&gt;</code> worktrees and runs <code>implement → local-check → pr → ci-wait → review → fix → merge</code> under typed <code>RoleResult</code> contracts.</p></li>
<li class="card"><p><strong>Pin self-install &amp; U/L/I/D loop.</strong> Safe pin upgrades exit 75 for <code>launchd</code> restart and roll back on startup failure. Self-sourced work targets the weakest U/L/I/D metric with 7-day post-merge evaluation.</p></li>
</ul>
</div>
</header>
<main id="main" tabindex="-1">
<div class="wrap">

${renderDiagram()}

${renderPipeline(v2)}

${renderPinAndChat(v2)}

${renderOptimization(bench)}

</div>
</main>
<footer class="site-footer">
<div class="wrap">
<p>Static documentation generated from <code>docs/design/v2.md</code> and <code>docs/autonomy-benchmark.md</code>. No forms, cookies, network requests, or privileged actions.</p>
<p><a href="#main">Back to the top of the content</a></p>
</div>
</footer>
</body>
</html>
`;
}

/** Returns { 'relative/path': contents } for every generated file. Sources can be injected for tests. */
export function buildSite(sources = {}) {
  const v2Doc = sources.v2Doc ?? readFileSync(v2DocPath, 'utf8');
  const benchmarkDoc = sources.benchmarkDoc ?? readFileSync(benchmarkDocPath, 'utf8');
  return { 'index.html': renderHtml(v2Doc, benchmarkDoc) };
}

function main() {
  const files = buildSite();
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const [name, text] of Object.entries(files)) {
    const path = join(siteDir, name);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (check) {
      if (current !== text) { stale++; console.error(`site/${name} is out of date; run npm run build:site`); }
    } else if (current !== text) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      console.log(`wrote site/${name}`);
    } else console.log(`site/${name} is up to date`);
  }
  if (stale) process.exitCode = 1;
}

if (isEntry(import.meta.url)) main();
