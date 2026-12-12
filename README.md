# Roundtable Work

Roundtable Work (`roundtable-work`) is a self-upgrading autonomous engineering loop driven by a persistent supervisor session and parallel git-worktree lanes. It treats GitHub issues as the queue, ships every change through pull requests and required CI, keeps running under a host supervisor, and talks back through a direct chat command instead of parking work silently.

This repository self-hosts on Roundtable Work. As of this commit, `gh pr list --repo Liyuk/roundtable-work --state merged --limit 1000 --json headRefName,number` reports 460 merged pull requests (428 from `rt/*` branches).

## What v2 is

- **Persistent supervisor session**: one Chief session per supervisor (`roundtable supervise` keeps it alive and restarts on crash or pin upgrade) retains context across wakes, unblocks lanes in-session, and answers `roundtable chat`.
- **Parallel lanes**: each registered project runs up to 3–4 concurrent lanes on `rt/<N>` branches through `implement` -> `local-check` -> `pr` -> `ci-wait` -> `review` -> `fix` -> `merge`.
- **Roles and harnesses**: roles return a structured `RoleResult` via `agy`, `grok`, or the generic `command` adapter; a passing review must come from a different `runId` than the implementer or fixer on that head.
- **GitHub issues as the queue**: open issues labelled `rt:go` are claimed (`rt:wip`), requirements (`rt:requirement`) are split into child issues, and async escalations mirror to `rt:ask` (with a default and timeout) or `rt:blocked`.

See [docs/architecture.md](docs/architecture.md) for the control plane and module catalog, and [docs/design/v2.md](docs/design/v2.md) for layout, config, and lifecycle details.

## Requirements

- **Node.js** `>=24 <25` (matches `engines.node` in [package.json](package.json)).
- **GitHub CLI (`gh`)** signed in on the host; the repository stores no credentials.
- **An agent harness**: `agy`, `grok`, or any CLI configured through the `command` adapter in `.roundtable.yml`.
- **Host supervisor**: macOS `launchd` is the tested host. The units under [deploy/systemd/](deploy/systemd/) are templates and are not installed automatically.

## Quickstart

Clone the repository, install a pinned release, register a project, and start the macOS `launchd` supervisor:

```bash
git clone https://github.com/Liyuk/roundtable-work.git
cd roundtable-work
node bin/roundtable.ts install --sha "$(git rev-parse HEAD)" --repo .
node bin/roundtable.ts add /path/to/your/repo
node bin/roundtable.ts launchd-plist --global --log-dir ~/.roundtable/logs > ~/Library/LaunchAgents/io.roundtable.supervisor.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.roundtable.supervisor.plist
node bin/roundtable.ts status
node bin/roundtable.ts chat "What is queued?"
```

Every command above is part of `node bin/roundtable.ts` (or `launchctl bootstrap` from [docs/deploy.md](docs/deploy.md)). Add a `.roundtable.yml` in the target repository to set `checkCommand`, `lanes`, `requiredChecks`, and `roles` (see [docs/design/v2.md](docs/design/v2.md)).

To run the supervisor in the foreground instead of under `launchd`, run `node bin/roundtable.ts supervise`. For `launchd` removal, use `launchctl bootout gui/$(id -u)/io.roundtable.supervisor`.

## How it is measured

- **Autonomy benchmark (`rt-bench`)**: scores Unsupervised, Self-loop, Self-iteration, and Self-decision metrics from state ledgers (see [docs/autonomy-benchmark.md](docs/autonomy-benchmark.md)).
  ```bash
  node scripts/rt-bench.mjs --summary --state-dir ~/.roundtable/projects/<owner>__<repo>/state
  ```
- **Prose ablation (`prose-ablation`)**: runs controlled prompt-ablation arms with blinded judge packets (`--dry-run` uses the stub agent).
  ```bash
  node scripts/prose-ablation/run.mjs --dry-run
  ```

No benchmark scores are listed here yet; run the commands above against real ledger data once collected.

## Project contracts

Project contracts and invariants—including identity-key rules for issues, claims, sessions, roles, and pull requests—are in [docs/project-contracts.md](docs/project-contracts.md).

## Core principles

- People set direction and authorization; the supervisor acts within scope and interrupts only when a judgment call is truly needed.
- Sent, claimed, executed, delivered, and accepted are distinct states tracked outside the model's prose.
- Prompts guide behavior; permissions, budgets, safety checks, and merge rules are enforced by code and CI.
- Each piece of work has one authority for scheduling and state, and every change ships through a pull request.

## Maintenance and license

Use Node.js 24 to run `npm ci`, `npm test`, and `npm run check`. These verify the runtime, leak checks, Markdown links, and architecture references. `npm run doctor` checks Node, Git, and candidate harness commands. Licensed under the [MIT License](LICENSE).
