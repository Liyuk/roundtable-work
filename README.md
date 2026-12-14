# SoloSteward

[![CI](https://github.com/Liyuk/solosteward/actions/workflows/check.yml/badge.svg)](https://github.com/Liyuk/solosteward/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24](https://img.shields.io/badge/node-24-brightgreen.svg)](package.json)

*(Previously `roundtable-work` — legacy Roundtable maintenance continues on [`release/roundtable-v0.2`](https://github.com/Liyuk/solosteward/tree/release/roundtable-v0.2) / [`roundtable-v0.2.3`](https://github.com/Liyuk/solosteward/releases/tag/roundtable-v0.2.3))*

SoloSteward (`solosteward`, alias `steward`) is a self-upgrading autonomous engineering loop driven by a persistent supervisor session and parallel git-worktree lanes. It treats GitHub issues as the queue, ships every change through pull requests and required CI, keeps running under a host supervisor, and talks back through a direct chat command instead of parking work silently.

This repository self-hosts on SoloSteward (previously Roundtable Work). As of the initial v2 self-hosting milestone, `gh pr list --repo Liyuk/solosteward --state merged --limit 1000 --json headRefName,number` reported 460 merged pull requests (428 from `rt/*` legacy branches; new work uses `ss/*` branches).

## Architecture

```mermaid
flowchart LR
  GH["GitHub Issues (ss:go, ss:requirement)"] --> SUP["Persistent Supervisor (solosteward supervise + Chief session)"]
  SUP --> LANES["Parallel Worktree Lanes (ss/N: implement -> local-check -> pr)"]
  LANES --> REV["Independent Review + CI (ci-wait -> distinct-runId review -> fix)"]
  REV --> MERGE["Auto-Merge & Self-Upgrade (squash merge + pin release / exit 75 restart)"]
  SUP <-- "solosteward chat / inbox / outbox" --> GH
```

- **Persistent supervisor session**: one Chief session per supervisor (`solosteward supervise` or `steward supervise` keeps it alive and restarts on crash or pin upgrade) retains context across wakes, unblocks lanes in-session, and answers `solosteward chat`.
- **Parallel lanes**: each registered project runs up to 3–4 concurrent lanes on `ss/<N>` branches through `implement` -> `local-check` -> `pr` -> `ci-wait` -> `review` -> `fix` -> `merge`.
- **Roles and harnesses**: roles return a structured `RoleResult` via `agy`, `grok`, `claude`, `codex`, or the generic `command` adapter; a passing review must come from a different `runId` than the implementer or fixer on that head.
- **GitHub issues as the queue**: open issues labelled `ss:go` are claimed (`ss:wip`), requirements (`ss:requirement`) are split into child issues, and async escalations mirror to `ss:ask` (with a default and timeout) or `ss:blocked`.

See [docs/architecture.md](docs/architecture.md) for the full control plane and module catalog, and [docs/design/v2.md](docs/design/v2.md) for layout, config, and lifecycle details.

## 5-Minute Quickstart

### Prerequisites

- **Node.js** `>=24 <25` (matches `engines.node` in [package.json](package.json))
- **GitHub CLI (`gh`)** signed in on the host (the repository stores no credentials)
- **An agent harness**: `claude`, `codex`, `agy`, `grok`, or any CLI configured through the `command` adapter in `.solosteward.yml`

### 1. Install and register a repository

```bash
git clone https://github.com/Liyuk/solosteward.git
cd solosteward
npm link   # exposes `solosteward` and `steward`
solosteward install --sha "$(git rev-parse HEAD)" --repo .
solosteward add /path/to/your/repo
```

### 2. Add a `.solosteward.yml` preset to your repository

Copy one of the ready-to-use harness presets into the root of `/path/to/your/repo` as `.solosteward.yml`:

- **Claude Code CLI (`claude -p`)**: [docs/examples/solosteward-claude.yml](https://github.com/Liyuk/solosteward/blob/main/docs/examples/solosteward-claude.yml)
  ```bash
  cp docs/examples/solosteward-claude.yml /path/to/your/repo/.solosteward.yml
  ```
- **OpenAI Codex CLI (`codex exec`)**: [docs/examples/solosteward-codex.yml](https://github.com/Liyuk/solosteward/blob/main/docs/examples/solosteward-codex.yml)
  ```bash
  cp docs/examples/solosteward-codex.yml /path/to/your/repo/.solosteward.yml
  ```
- **Pi CLI (`pi -p`)**: [docs/examples/solosteward-pi.yml](https://github.com/Liyuk/solosteward/blob/main/docs/examples/solosteward-pi.yml)
  ```bash
  cp docs/examples/solosteward-pi.yml /path/to/your/repo/.solosteward.yml
  ```

Each preset configures `checkCommand`, `lanes`, `sensitivePaths`, `requiredChecks`, and per-role `harness` / `model` settings (see [docs/design/v2.md](docs/design/v2.md) for all options).

### 3. Start the supervisor

Run in the foreground:

```bash
solosteward supervise
```

Or install as a persistent host service:

- **macOS (`launchd`)**:
  ```bash
  solosteward launchd-plist --global --log-dir ~/.solosteward/logs > ~/Library/LaunchAgents/io.solosteward.supervisor.plist
  launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.solosteward.supervisor.plist
  ```
  (Remove with `launchctl bootout gui/$(id -u)/io.solosteward.supervisor`.)
- **Linux (`systemd --user`)**: generate a unit with `solosteward systemd-unit --global --log-dir ~/.solosteward/logs` (see [docs/deploy.md](docs/deploy.md)).

### 4. Inspect and steer

```bash
solosteward status
solosteward chat "What is queued?"
```

(The `steward` alias can be used interchangeably with `solosteward`.)

## How SoloSteward Compares

| Capability | SoloSteward (`solosteward`) | Single-shot coding agents | Multi-agent chat frameworks |
|---|---|---|---|
| **Work queue** | GitHub Issues (`ss:go`, `ss:requirement`) | Manual prompt per task | Ad-hoc prompt or script |
| **Execution isolation** | Parallel git worktrees (`ss/<N>`) | Single working directory | Shared workspace or in-memory state |
| **Verification & review** | Local `checkCommand`, required CI, and independent reviewer (`runId` separation) | Self-check / manual user review | Conversational agreement between agents |
| **Liveness & persistence** | Host-supervised 7x24 Chief session (`launchd` / `systemd`), crash & pin-upgrade recovery | Ephemeral per-session | Stops when script or chat ends |
| **Governance & state** | Code-enforced budgets, `ss:ask` / `ss:blocked` escalation, external JSONL ledgers | Prompt-level instructions | Transcript-bound state |

## Case Study and Benchmarks

- **Live Case Study**: See [docs/case-study.md](docs/case-study.md) for a live `rt-bench` snapshot measured at commit `e6c113d` (reporting `142.2 h` U1 MTBI, `100.0%` D3 self-settled rate, and `1.4%` Q1 rework/revert rate across 16 measured sub-metrics).
- **Autonomy benchmark (`rt-bench`)**: scores Unsupervised, Self-loop, Self-iteration, and Self-decision metrics from state ledgers (see [docs/autonomy-benchmark.md](docs/autonomy-benchmark.md)).
  ```bash
  node scripts/rt-bench.mjs --summary --state-dir ~/.solosteward/projects/<owner>__<repo>/state
  ```
- **Prose ablation (`prose-ablation`)**: runs controlled prompt-ablation arms with blinded judge packets (`--dry-run` uses the stub agent).
  ```bash
  node scripts/prose-ablation/run.mjs --dry-run
  ```

## Project Contracts and Principles

Project contracts and invariants—including identity-key rules for issues, claims, sessions, roles, and pull requests—are in [docs/project-contracts.md](docs/project-contracts.md).

- People set direction and authorization; the supervisor acts within scope and interrupts only when a judgment call is truly needed.
- Sent, claimed, executed, delivered, and accepted are distinct states tracked outside the model's prose.
- Prompts guide behavior; permissions, budgets, safety checks, and merge rules are enforced by code and CI.
- Each piece of work has one authority for scheduling and state, and every change ships through a pull request.

## Contributing and License

See [CONTRIBUTING.md](https://github.com/Liyuk/solosteward/blob/main/CONTRIBUTING.md) for local setup, verification commands (`npm ci`, `npm test`, `npm run check`, `npm run doctor`), and pull request guidelines. Licensed under the [MIT License](LICENSE).
