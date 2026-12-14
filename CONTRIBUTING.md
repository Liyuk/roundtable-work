# Contributing to SoloSteward

*(Previously `roundtable-work` — legacy Roundtable maintenance continues on [`release/roundtable-v0.2`](https://github.com/Liyuk/solosteward/tree/release/roundtable-v0.2) / [`roundtable-v0.2.3`](https://github.com/Liyuk/solosteward/releases/tag/roundtable-v0.2.3))*

Thank you for contributing to SoloSteward (`solosteward` / `steward`). This repository self-hosts on the v2 autonomous engineering loop, where both human contributors and automated lanes ship changes through GitHub issues, pull requests, and required CI.

## Prerequisites

- **Node.js 24**: The repository requires Node.js `>=24 <25` (pinned in [.nvmrc](.nvmrc) and `engines.node` in [package.json](package.json)).
- **GitHub CLI (`gh`)**: Required if you run the supervisor or lane workflows locally; authenticate via `gh auth login`.
- **Clean dependency install**: Install dependencies with `npm ci`.

## Local Checks

Before opening a pull request, run the local verification suite with Node 24:

```bash
npm ci
npm test
npm run check
```

Additional checks run in CI ([.github/workflows/check.yml](.github/workflows/check.yml)) or are available for deeper verification:

- `npm run check:architecture-refs` — verifies code paths and issue references in [docs/architecture.md](docs/architecture.md) exist.
- `npm run build:site -- --check` and `npm run validate:site` — verifies [site/](site/) matches a fresh build of [docs/architecture.md](docs/architecture.md).
- `npm run check:leaks` — runs `npm test` and verifies no temporary `ss-*` / `rt-*` or state directory entries leak.
- `npm run doctor` — checks local Node, Git, and agent harness availability.

Note that `npm run check` ([scripts/check.mjs](scripts/check.mjs)) validates all Markdown files in the repository to ensure local links resolve and backticked repo paths exist.

## v2 Issue and PR Workflow

SoloSteward treats GitHub issues as the work queue and enforces a structured contract between issues, branches, and pull requests:

1. **Issue Contract**:
   - Use the issue templates in [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) for bugs or agreed tasks.
   - Executable work items specify:
     - `Files:` — the target files or directories in scope (used by the supervisor to avoid overlapping active lanes).
     - `Acceptance:` — concrete, verifiable acceptance criteria and checks that must pass.
   - Issues labelled `ss:go` are eligible to be claimed (`ss:wip`) by a lane or contributor. Larger requirements (`ss:requirement`) are split into scoped child issues before implementation.

2. **Branches and Commits**:
   - Work in a dedicated branch (automated lanes use `ss/<N>` where `<N>` is the issue number) and never push directly to the default branch.
   - Keep changes focused on the issue scope and preserve existing comments and documentation unrelated to your change.

3. **Pull Requests**:
   - Every change ships through a pull request targeting the default branch.
   - Include `Closes #N` (where `N` is the issue number) in the PR body so the issue is linked and closed on merge.
   - Required CI checks (including `check (ubuntu-latest)` configured in `.solosteward.yml`) must pass.
   - Pull requests require an independent review: in the v2 loop, a passing review must come from a different `runId` than the implementer or fixer on that head commit.
   - Pull requests are merged via squash merge once CI is green and review passes.

## Further Reading

- [README.md](README.md) — project overview and quickstart.
- [docs/architecture.md](docs/architecture.md) — control plane and module catalog.
- [docs/design/v2.md](docs/design/v2.md) — v2 layout, configuration, and lane lifecycle.
- [docs/project-contracts.md](docs/project-contracts.md) — project contracts and state invariants.
