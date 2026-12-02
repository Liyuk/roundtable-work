# Setup: install Roundtable Work into a harness

> Implemented: installing the skill (prompts, templates, Claude Code subagents) into a workspace and generating the `.roundtable/` configuration. Not implemented: background scheduling, automatic wake-up after a turn ends, and recovery across restarts. When this is handed to a coding agent to carry out, it must report actual results, and a capability that has not been verified must not be written up as available.

## 1. Installation (executable)

Node.js 24 and a copy of this repository are required.

```bash
git clone https://github.com/Liyuk/roundtable-work.git
cd roundtable-work
npm run doctor
node scripts/install.mjs --target /path/to/workspace --dry-run
node scripts/install.mjs --target /path/to/workspace
node scripts/doctor.mjs --target /path/to/workspace
```

| Option | Effect |
| --- | --- |
| `--harness claude` | Installs to `.claude/skills/roundtable-work/` and writes the `rt-developer`, `rt-fixer`, `rt-reviewer`, and `rt-researcher` subagents into `.claude/agents/` |
| `--harness codex` | Installs to `.agents/skills/roundtable-work/` (Codex and other harnesses that read the Agent Skills directory) |
| Default | Installs both |
| `--dry-run` | Only prints the plan |
| `--update` | Upgrade: refreshes skill files and `rt-*` subagents that differ from the new version |

The install script can be run repeatedly. `.roundtable/team.md` and `policy.md` belong to the user and are never overwritten under any circumstances; locally modified skill files are replaced only when `--update` is added. To uninstall: delete the skill directories above, `.claude/agents/rt-*.md`, and `.roundtable/`.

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
3. Edit `.roundtable/team.md` and `policy.md`; for existing settings, show the diff before changing them. Do not ask for credentials in the conversation, and by default do not automatically merge, deploy, or send messages externally.

### Configuration layers

Safety limits are read from three layers (`runtime/lib/config-layers.mjs`): built-in defaults (`runtime/defaults/limits.json`) < global (`~/.config/rtd/limits.json`) < project (`.roundtable/limits.json` in the workspace). A missing file means no layer. Every key is tighten-only: an upper layer may only make a value stricter than the layer below it. Numeric caps take the lower value, the permission flag `allowAutoFollowups` stays on only if every layer keeps it on, and `rejected` entries record looser or unknown values with a reason but never the value. A malformed layer file fails the load; `rtd doctor` then prints `CONFIG unavailable` and its exit code is unchanged. `rtd doctor` prints each effective key as `CONFIG <key>=<value> (<layer>)` and each rejected entry as `REJECTED <layer> <key>: <reason>`; `rtd doctor --json` returns `config` (key to `{value, layer}`) and `rejected`.

`requiredVersionRange` pins the installed rtd to a semver-style range (the same syntax as `engines`, for example `>=0.2.0 <0.3.0`, `^0.2.0`, `~0.2.1`). It defaults to `null` (no pin). A layer may set it only when the layer below has it `null`; a later attempt is listed in `rejected` with a reason only. The installed version is the `version` in this checkout's `package.json`. Startup of the daemon refuses to start and `rtd doctor` fails (`version-pin`, `DOCTOR_VERSION_PIN`) when the installed version does not satisfy the range; both print the range and the installed version.

### Per-project state root

Each project keeps its lock records under its own state root, so two projects on one machine never share them. The anchor holds only lock records; the inbox, ledger, and logs stay per workspace under `<workspace>/.roundtable/state/` and are unchanged. The root is derived from the project id in `<workspace>/.roundtable/project.json` (`"projectId"`, lowercase letters, digits and hyphens, at most 64 characters): `<base>/projects/<projectId>`, where `<base>` is `$XDG_STATE_HOME/roundtable` or `~/.local/state/roundtable`. A workspace without the file keeps the legacy `<base>` layout. Setting `RTW_STATE_DIR` overrides the derived root for every project. `anchorRootOf` in `runtime/lib/lock.mjs` is the one function that computes it.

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
