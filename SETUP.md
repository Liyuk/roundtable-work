# Setup: install Roundtable Work into a harness

> Implemented: installing the skill (prompts, templates, Claude Code subagents) once globally, and creating the external per-project config and state for a repository (the repository itself is not written to unless `--in-repo` or the deprecated `--workspace-skill` is used). Not implemented: background scheduling, automatic wake-up after a turn ends, and recovery across restarts. When this is handed to a coding agent to carry out, it must report actual results, and a capability that has not been verified must not be written up as available.

## 1. Installation (executable)

Node.js 24 and a copy of this repository are required. Install once, globally; the target repository is not written to.

```bash
git clone https://github.com/Liyuk/roundtable-work.git
cd roundtable-work
npm run doctor
node scripts/install.mjs --target /path/to/repo --dry-run
node scripts/install.mjs --target /path/to/repo
roundtable doctor --repo /path/to/repo
```

`node scripts/install.mjs --target <repo>` does two things:

1. The skill into the user skill directories, the same as `roundtable skill install` (`--skill-root <dir>` changes the base; the default is the home directory): `.claude/skills/roundtable-work/` and `.agents/skills/roundtable-work/`. The `rt-*.md` subagents are written only by `roundtable skill install --with-agents`.
2. Creates the external per-project roots for `<repo>` (see Config and state roots below). It writes nothing into `<repo>`.

| Option | Effect |
| --- | --- |
| `--target <repo>` | The repository to set up; required |
| `--skill-root <dir>` | Installs the user skill directories under `<dir>` instead of the home directory (required in tests) |
| `--in-repo` | Also writes `<repo>/.roundtable/project.json` (the project id pin). With `limits.json` tightening values it also writes `<repo>/.roundtable/limits.json`. Nothing else |
| `--workspace-skill` | **Deprecated.** Copies the skill, `rt-*.md`, and `.roundtable/{team,policy}.md` into the repository, as older versions did. Prints `DEPRECATED: --workspace-skill writes into the repository` |
| `--harness claude\|codex` | With `--workspace-skill` only: limits the copy to one harness directory |
| `--dry-run` | Only prints the plan |
| `--update` | With `--workspace-skill` only: refreshes copied files that differ from this version |

The install script can be run repeatedly. User-owned files (`team.md`, `policy.md`) are never overwritten.

### Installation layout (what is written where)

| Mode | Writes |
| --- | --- |
| Default | User skill directories; external config and state roots for `<repo>` (see Config and state roots below). Nothing in `<repo>` |
| `--in-repo` | The default, plus `<repo>/.roundtable/project.json` (and `limits.json` only when tightening values are given) |
| `--workspace-skill` (deprecated) | The default, plus the skill and `rt-*.md` copies, and `.roundtable/{team,policy}.md` in `<repo>` |

Commands that never write into the repository: `roundtable paths`, `roundtable doctor`, and `roundtable run` (external state only). `roundtable migrate` changes external state and config and renames the in-repo `state/` (see Migration below).

### CLI

`roundtable` is the package bin (from a clone, `bin/roundtable`). Every command takes `--repo <path>` (default: the current directory) and resolves the repository root with `git rev-parse --show-toplevel`.

| Command | Effect |
| --- | --- |
| `roundtable paths [--json] [--repo <p>]` | Prints the resolved project paths (the machine contract for adapters) |
| `roundtable doctor [--repo <p>] [--json]` | Prints the doctor report; creates no files |
| `roundtable run [--repo <p>] [-- <rtd args>]` | Runs the rtd loop in the foreground, with external state only. Forwards everything after `--` to rtd; rtd needs `--handler`, `--providers` and `--routing` |
| `roundtable migrate --repo <p>` | Migrates a legacy in-repo checkout to the external layout (see Migration below) |
| `roundtable skill install [--with-agents] [--skill-root <dir>]` | Writes the thin skill to the user skill directories only |
| `roundtable skill uninstall [--skill-root <dir>]` | Removes only what `skill install` wrote |

`roundtable init [--repo <p>]` creates the loop home (state, logs, tickets, memory, sessions, worktrees, `project.json`) and `limits.json` in the project config directory, with `maxConcurrentWorkers` detected from CPUs and free memory. An existing `limits.json` is never overwritten. Exit codes: `0` ok; `1` command or doctor failed; `2` usage error or `--repo` is not a git work tree; `3` fail-closed refusal (invalid config or harness table, unknown harness, missing capability, version-pin mismatch).

### Shadow run with operator flags

`roundtable run` launches rtd with `--github --loop` only, so pass the operator flags after `--`:

```sh
roundtable run --repo <repo> -- --handler examples/operator/handler.mjs --providers examples/operator/providers.mjs --routing examples/operator/routing.json --loop --poll-ms 50
```

The reference modules report every phase as failed and stub the providers, so a live run needs real modules (see [docs/operator-guide.md](docs/operator-guide.md) "Reference modules shadow run").

### Uninstall

Delete the skill directories (`<user home>/.claude/skills/roundtable-work/`, `<user home>/.agents/skills/roundtable-work/`, and `<user home>/.claude/agents/rt-*.md` if installed with `--with-agents`) or run `roundtable skill uninstall`. To remove a repository's external state, delete the directories under the config root and the state base (see Config and state roots below). For a repository set up with `--in-repo` or `--workspace-skill`, delete `<repo>/.roundtable/` and the copied `.claude/` and `.agents/` skill directories.

### Initialize the config files (`rtd init`)

`rtd init` (run as `node bin/rtd init`, or `rtd init` once the package is linked) writes the existing config files for seven areas: harness mode and model per role (`runtime/harness.config.json`), intake sources (`runtime/intake-sources.config.json`), IM routes (`.roundtable/im-routes.json`), the e2e command and timeout (`runtime/e2e.config.json`), tighten-only autonomy (a host override file you name), and a skills report. The skills report is read-only and installs nothing. Init starts no daemon, runs no harness, and writes no secret values: an IM channel stores only the name of the environment variable that holds its URL or token.

- Interactive: run `node bin/rtd init` in a terminal. It prompts for each area that no flag set; Enter keeps the current value.
- Flag-driven: `node bin/rtd init --yes --workspace /path/to/workspace` plus the flags below. With `--yes`, or when stdin or stdout is not a terminal, it never prompts.

| Flag | Area |
| --- | --- |
| `--role <role>=native` or `--role <role>=dispatch:<harness>:<model>` | Harness mode per role (repeatable; default `native`) |
| `--intake <name>=<module>` | Intake source (repeatable) |
| `--im-channel <name>=webhook:<URL_ENV>`, `slack:<URL_ENV>` or `telegram:<TOKEN_ENV>:<CHAT_ENV>` | IM channel; the value is an environment variable name, never the value itself |
| `--im-route <subtype>=<channel>[,<channel>]` | IM route (repeatable) |
| `--e2e-command <cmd>`, `--e2e-timeout-ms <n>` | E2e stage |
| `--autonomy <key>=<value>` with `--autonomy-host <file>` | Autonomy, tighten only; the host override is written only to the file you name |

Notes:

- Autonomy never widens. A value looser than the shipped default (an entry not in the default list, a longer TTL, or an approver other than `owner`) is ignored: it is not written and is reported on stderr. A list is written as its intersection with the defaults.
- Unset areas are left as they are. Re-running with the same input exits 0 and leaves every matching file byte-identical.
- Role models are plain settings. Execution-tier model IDs are accepted in the settings table; the escalation path (`createModelRouter`) refuses any model ID containing the execution family name, so keep escalation on a model from another family.
- Verify with `npm run doctor` (checks the shipped tables) and `rtd doctor --workspace /path/to/workspace --autonomy-host <file>` (checks the workspace files too). A broken file is printed as `INVALID` with the reason, and the command exits 1.


## 2. Configuration (hand it to the agent)

Open the harness in the workspace and have the agent run "Use roundtable-work to configure the team". Following the skill's [setup flow](.agents/skills/roundtable-work/references/setup.md), it will:

1. Check, read-only, the existing configuration and the delegation, messaging, waiting, and wake-up tools that are actually available in the current session (compare with the [harness mapping](.agents/skills/roundtable-work/references/harnesses.md)).
2. Ask only the questions that are missing and affect authorization or acceptance: the workspace and long-term goal, which actions need no confirmation and which need confirmation, roles, budget, and whether to enable external events or timers.
3. Edit `team.md` and `policy.md` in the per-project config directory (`<config root>/projects/<projectId>/`); for existing settings, show the diff before changing them. Do not ask for credentials in the conversation, and by default do not automatically merge, deploy, or send messages externally.

### Configuration layers

Safety limits are read from four layers (`loadConfigLayers` in `runtime/lib/config-layers.mjs`), in this order: `defaults` (`runtime/defaults/limits.json`) < `global` (`<config root>/limits.json`) < `project` (`<repo>/.roundtable/limits.json`, optional, in-repo) < `overlay` (`<config root>/projects/<projectId>/limits.json`, external per-project). Layer names are reported as `defaults`, `global`, `project`, or `overlay`. A missing file means no layer. Every key is tighten-only: an upper layer may only make a value stricter than the layer below it. Numeric caps take the lower value, the permission flag `allowAutoFollowups` stays on only if every layer keeps it on, and `rejected` entries record looser or unknown values with a reason but never the value. A malformed layer file fails the load; `rtd doctor` then prints `CONFIG unavailable` and its exit code is unchanged. `rtd doctor` prints each effective key as `CONFIG <key>=<value> (<layer>)` and each rejected entry as `REJECTED <layer> <key>: <reason>`; `rtd doctor --json` returns `config` (key to `{value, layer}`) and `rejected`. `roundtable doctor` prints `LAYERS defaults < global < project < overlay` and one `LAYER <name> present|absent <path>` line per layer. Every key is tighten-only: an upper layer may only make a value stricter than the layer below it. Numeric caps take the lower value, the permission flag `allowAutoFollowups` stays on only if every layer keeps it on, and `rejected` entries record looser or unknown values with a reason but never the value. A malformed layer file fails the load; `rtd doctor` then prints `CONFIG unavailable` and its exit code is unchanged. `rtd doctor` prints each effective key as `CONFIG <key>=<value> (<layer>)` and each rejected entry as `REJECTED <layer> <key>: <reason>`; `rtd doctor --json` returns `config` (key to `{value, layer}`) and `rejected`.

`requiredVersionRange` pins the installed rtd to a semver-style range (the same syntax as `engines`, for example `>=0.2.0 <0.3.0`, `^0.2.0`, `~0.2.1`). It defaults to `null` (no pin). A layer may set it only when the layer below has it `null`; a later attempt is listed in `rejected` with a reason only. The installed version is the `version` in this checkout's `package.json`. Startup of the daemon refuses to start and `rtd doctor` fails (`version-pin`, `DOCTOR_VERSION_PIN`) when the installed version does not satisfy the range; both print the range and the installed version.

### Config and state roots

| Root | Resolution (first match wins) | Holds |
| --- | --- | --- |
| Config root | `$RTW_CONFIG_DIR` → `$XDG_CONFIG_HOME/rtd` → `~/.config/rtd` | Machine-global config: `limits.json`, optional `harness.json`, and `projects/<projectId>/` (overlay) |
| State base | `$RTW_STATE_DIR` → `$XDG_STATE_HOME/roundtable` → `~/.local/state/roundtable` | Per-project state and lock records |

`RTW_CONFIG_DIR` and `RTW_STATE_DIR` are for tests and ephemeral runs. There is no `~/.roundtable/` tree. The resolver is `runtime/lib/project-paths.mjs` (`configRoot`, `stateBase`, `resolveProjectPaths`).

### Project id

The project id is resolved in this order; `projectIdSource` reports which one applied:

1. **In-repo pin** (`in-repo`): `<repo>/.roundtable/project.json`, field `projectId`, matching `^[a-z0-9][a-z0-9-]{0,63}$`.
2. **Derived** (`derived`): deterministic, no network, no remote URL read. The git common directory is resolved (linked worktrees of one clone share it). The slug is the lowercased basename of the main checkout with runs of non-alphanumerics replaced by `-`, at most 40 characters (`repo` if empty). The hash is the first 12 hex characters of `sha256('rtw-project-v1\0' + commonDir)`. The id is `<slug>-<hash>`.

Two clones get different ids. A linked worktree gets the same id as its parent clone. A `--repo` path that is not inside a git work tree is a usage error (exit 2). The raw path is never stored in committed files.

Note that moving a clone changes its derived id, so its state would no longer be found by default. Two ways keep state:

- Pin the id before moving: `node scripts/install.mjs --target <repo> --in-repo` writes `.roundtable/project.json` with the current id. The pin file moves with the clone and keeps the id.
- Or rename the two `projects/<id>` directories (one under the config root, one under the state base) to the new derived id.

### Layout

Each project has a per-project config directory (overlay) under the config root and a state directory under the state base:

```
<config root>/                                  machine-global config
  limits.json                                   global layer
  harness.json                                  global harness table (optional)
  projects/<projectId>/                         external per-project config ("overlay")
    project.json                                { "version": 1, "projectId": "...", "inRepo": false }
    limits.json                                 overlay layer (tighten-only)
    harness.json                                per-project harness table (optional)
    team.md, policy.md

<state base>/projects/<projectId>/              per-project state = lock anchor
  <lock files>
  state/                                        inbox, ledger, usage ledger, heartbeat
  sessions/                                     reserved for the outbound-adapter follow-up
  logs/
  tickets/   memory/
  worktrees/<issue>-<role>/
  harness-candidates.json
```

`team.md` and `policy.md` resolve to the overlay directory first, then to the in-repo `.roundtable/` copy (read-only fallback).

### Layouts

`resolveProjectPaths` returns a `layout`:

- **`legacy-in-repo`**: `<repo>/.roundtable/state/` exists and `<config root>/projects/<projectId>/project.json` does not. State paths stay at the old in-repo locations, and the lock anchor keeps its old rule (the state base, or `<state base>/projects/<projectId>` when an in-repo pin exists). `roundtable doctor` prints `WARN layout=legacy-in-repo; run: roundtable migrate --repo <path>`. Existing checkouts keep working with no action until they are migrated.
- **`external`**: every other case. All state lives under `<state base>/projects/<projectId>/`.

### Daemon state path and service logs

The daemon's work root follows the layout:

- **`external`**: the work root is the external anchor, `<state base>/projects/<projectId>/`. Its state is `<anchor>/state/` and its logs are `<anchor>/logs/`. The daemon's state is not under `<repo>/.roundtable/`.
- **`legacy-in-repo`**: the work root is `<repo>/.roundtable/`, state is `<repo>/.roundtable/state/`, and logs are `<repo>/.roundtable/logs/`.

`rtd install` renders the systemd units and the launchd plist with these paths. The service runs `rtd.mjs --work-root <work root>` and writes `rtd.out.log` and `rtd.err.log` to the logs directory (`StandardOutput` and `StandardError` in the unit, `StandardOutPath` and `StandardErrorPath` in the plist). For the external layout, `rtd install` creates the logs directory (not in `--dry-run`), because the service opens its log files before the daemon starts. For the legacy layout, `rtd install` writes only the unit files, so create `<repo>/.roundtable/logs/` before the first start, or the service cannot open its logs.

### Harness table

The harness table is selected, not merged. The first file that exists is used: `<config root>/projects/<projectId>/harness.json` (overlay), then `<config root>/harness.json` (global), then the shipped `runtime/harness.config.json`. `roundtable doctor` prints `HARNESS table=overlay|global|shipped <path>`.

An in-repo `<repo>/.roundtable/harness.json` is **never read**: a repository must not choose dispatch targets for the user. If that file exists, doctor prints `WARN in-repo harness.json ignored`.

### Migration

`roundtable migrate --repo <path>` converts a `legacy-in-repo` checkout to the external layout. Legacy checkouts keep working with no action until it is run.

It refuses (exit 1) when:

- the heartbeat is fresh, or a lock is held at the anchor root;
- `<state base>/projects/<projectId>/state/` already exists and is non-empty.

When it runs, it:

- moves `state/`, `tickets/`, `memory/`, and `harness-candidates.json` to the external state directory, and logs to its `logs/` directory;
- copies `team.md` and `policy.md` to the overlay directory; the in-repo copies stay as a read-only fallback;
- writes `<config root>/projects/<projectId>/project.json`;
- renames the in-repo `state/` to `state.migrated`, which turns legacy detection off;
- leaves `.roundtable/project.json` and `.roundtable/limits.json` in place as the `project` layer;
- prints the leftovers (`.roundtable/install.json`, `state.migrated/`, and in-repo `.claude/` and `.agents/` copies) and deletes none of them;
- does not start the daemon.

### Model and reviewer environment keys

Routing reads these keys (`runtime/lib/routing.mjs`, `ROUTE_ENV`). `RT_ALLOWED_MODELS` is required: there are no built-in default models, so the deployment must list every approved model ID (comma-separated).

| Key | Used for |
| --- | --- |
| `RT_ALLOWED_MODELS` | Approved model IDs; required, no default |
| `RT_MODEL` | Default for chief, developer, verification (fallback for their specific keys) |
| `RT_CHIEF_MODEL` / `RT_DEVELOPER_MODEL` / `RT_VERIFICATION_MODEL` | Per-role overrides of `RT_MODEL` |
| `RT_REVIEWER_MODEL` | Reviewer / Gate 1 (falls back to `RT_MODEL`) |
| `RT_CROSSCHECK_MODEL` | Gate 2 cross-check (no fallback) |
| `RT_DECIDER_MODEL` | Escalation / decider (no fallback); the issue's `RT_ESCALATE_MODEL` maps to this key |
| `RT_DECIDE_MAX` | Escalation attempt budget (default 2) |
| `RT_REVIEWER_COMMAND` | Command for the independent reviewer process (default `pi -p`), see `runtime/lib/reviewer-session.mjs` |

An independent Gate 1 review runs the reviewer as a separate OS process. A single-session review (`reviewInSession`) returns `independent: false` and never counts as a Gate 1 pass.

## 3. Choosing a deployment form

1. **In-harness setup** (default): the harness provides sessions, delegation, and notifications; Roundtable Work provides roles, rules, and templates; the harness is the sole scheduling authority.
2. **Harness + thin adapter**: when the harness lacks some observable capabilities, fill them in with a minimal adapter, and state the state authority and failure boundaries.
3. **Standalone control layer**: enable only when a real gap has been verified and an implementation exists; it owns its own state, events, authorization, and scheduling, and does not assign work in duplicate with the harness.

Record any missing required capability as a gap: when the next turn cannot be triggered reliably, do not promise that it runs without someone prompting it; when permissions cannot be restricted, do not promise safe full automation.

## 4. Acceptance and handover

First run a low-risk goal in read-only, observation, or sandbox mode:

1. Create a test ticket and confirm the user identity, permissions, version, and owner.
2. Delegate it to an executor and see real receipts for sending, claiming, starting, and completion; the delivery card attaches the actual checks.
3. Have the independent review send it back once and confirm that the original executor receives it and fixes it; while the goal is incomplete, the Chief continues without being prompted, or states the specific wait condition in the continuation record.
4. Advanced (requires harness or adapter support): inject recoverable faults, duplicate events, and process restarts; simulate the user revising the goal, the executor being unavailable, and no progress; verify the authorization threshold for adding or removing roles.

Handover to the user: how it runs, deployment and permissions, where state and records are kept, how to pause and revoke, verification results, unsupported capabilities, next steps, and the actual running cost. For every check, state what was actually executed; if it was not run, mark it as not run.

## What diagnostics can prove

`npm run doctor` only checks the version commands of the candidate CLIs (node, git, claude, codex, pi, dsh); `--target` additionally checks the installed files and version. It does not check login credentials, and it cannot prove that session creation, notifications, background wake-up, or permission control work; those must be actually run through as described in section 4.
