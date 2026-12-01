# Role-to-Model Routing

Status: implemented in `runtime/lib/routing.mjs` and wired through `runtime/rtd.mjs`.

A deployment routes each role to a harness, a model, and a model tier through one table. Role prompts do not name or ban models; the runtime appends a `Routing for this run` facts block to the rendered role prompt instead.

## Roles and tiers

The table must define exactly these seven standing roles (`ROLES` in `runtime/lib/routing.mjs`):

`chief`, `researcher`, `developer`, `fixer`, `reviewer`, `verifier`, `security`

Tiers are ordered low to high: `economy`, `standard`, `strong`. A window's `reviewer` and `fixer` must be at least the `developer` tier, so review and repair are never graded below implementation.

Superseded (RT-P10, #567): the earlier wording that the reviewer is a separate strong-tier cross-check model is replaced by the family map in [Model families](#model-families). The tier rule is still enforced by `validateRouting` for routing windows: a `reviewer` tier other than `strong` is refused. Tier is a routing label; family is the standing rule for which model family a role runs on. The two are separate, and [Open items](#open-items) records the tension.

## Execution modes: the settings table

Where each role runs is set by a second table, the settings table in `runtime/harness.config.json` (validated by `validateModes` in `runtime/lib/harness.mjs`). It is keyed by role, uses the same seven canonical roles and legacy aliases as above, and resolves every role to one of two modes:

- `native` (the default). The role runs as a native subagent of the main session. It is never launched as a process.
- `dispatch`. The role is launched as a process on the named `harness` and `model`, and on nothing else.

```json
{
  "version": 1,
  "defaultMode": "native",
  "mainSession": "host-agent",
  "roles": {
    "chief": { "mode": "native" },
    "developer": { "mode": "dispatch", "harness": "pi", "model": "model-haiku-fake" }
  },
  "families": {
    "chief": { "family": "design" },
    "developer": { "family": "execution" }
  },
  "implementerRole": "developer",
  "deny": []
}
```

Naming. These are four distinct things, and none is a synonym for another:

- **Modes** are `native` and `dispatch` only. They are never harness ids.
- **Harnesses** are the registry entries in `HARNESSES` (`pi`, `codex`, `host-agent`).
- **The main session** is `mainSession`, the in-process harness that runs native roles. It must declare native subagent capability (`subSession: true`); in this repo that is `host-agent`.
- **Dispatch targets** are the `harness` and `model` of a `dispatch` row. A dispatch row may not name `host-agent`: the in-process host is not a dispatch target. `host-agent` is the in-process host that applies this table; it is not a third mode.

Rules, all fail-closed (an error names the role or file and nothing is started):

- Omitted roles inherit `defaultMode`, which must be `native`. A dispatch default would need a harness and model for every role.
- A missing or malformed table, `version` other than 1, an unknown role name, an unknown mode, or a missing `mainSession` is refused.
- A `dispatch` row needs a non-empty known `harness` (not `host-agent`) and a non-empty `model`. There is no implicit fallback to another harness.
- A `native` row must not name a `harness` or `model`.
- `mainSession` must declare `subSession: true`. If it does not, startup fails.
- At launch, `dispatchTarget` is the only gate. It refuses a native role, and any attempt whose harness or model differs from the row (a `--config` flag, the routed facts, or an env override cannot widen it). It also refuses a dispatch harness that is not on PATH, or an explicit executor path that does not exist.
- `rt-fix`, `rt-review`, and `rt-chief start` launch processes, so they need a dispatch row. Under the repo default they refuse, because every role is native.

Native roles on Claude Code. When `mainSession` is `claude-code`, a native role is launched by the Claude Code native subagent adapter, `runtime/lib/claude-code-native.mjs`, through `nativeLaunch` in `runtime/lib/harness.mjs`. It returns a subagent spec `{ role, model, prompt }` and spawns no process. The model comes from the role's family in the settings table (`families`: `design` for `chief` and `researcher`, `execution` for the rest), mapped to a concrete model family by `FAMILY_MODEL` in the adapter. A native row may set its own `model` family, which wins over the family default; that override is accepted only under `claude-code` and never names a harness. A dispatch row is refused by the adapter. `nativeLaunch` fails closed unless the host reports native subagent capability (`{ nativeSubagents: true }`).

The repo default (`runtime/harness.config.json`) is `defaultMode: native` with no dispatch rows: every role runs in the main session. The example `examples/operator/harness.json` declares today's all-roles-on-pi behaviour as explicit dispatch on `pi`, with placeholder model ids. The force-pin `RT_FORCE_HARNESS=pi` in `host/config.env.example` is equivalent to that declaration.

## Model families

Each role starts on one model family. The runtime works with family labels, `design` and `execution`, and this document binds each label to a concrete model family. The standing map is `ROLE_FAMILY` in `runtime/lib/harness.mjs`:

| Label | Model family | Roles | Work |
| --- | --- | --- | --- |
| `design` | Sonnet (design and planning) | `chief`, `researcher` | planning, decomposition, research |
| `execution` | Haiku (execution) | `developer`, `fixer`, `reviewer`, `verifier`, `security` | implementing, fixing, reviewing, verifying, security review |

The settings table declares each role's label in `families` (`runtime/harness.config.json`), keyed by canonical role. The label applies to a role whether its row is `native` or `dispatch`. An omitted entry takes the standing label, so a table with no `families` key gets the map above. `roleFamily(config, role)` returns the resolved entry, after canonicalizing aliases.

Rules, all fail-closed at load time (an error names the role):

- A family label must be `design` or `execution`.
- A role whose entry names a label other than its standing label is refused, unless the entry carries `override`, a non-empty reason string. An override is recorded in the resolved table, so it is visible at startup. Example: `"fixer": { "family": "design", "override": "owner: hard-problem fix round" }`.
- A legacy alias inherits the label of its target role. `opus-fix` resolves to `fixer`, so it is `execution`. The former fixer escalation to the Sonnet family is not a default: it exists only where a table names the override.
- Role prompts name no model id. The label is a value in the table. A `dispatch` row names a concrete model id; the runtime does not read a family from a model id, so the person who writes the row must name a model of the role's family.

Fake placeholder rule: docs, fixtures and examples use fake model ids that carry the family as a marker, such as `model-sonnet-fake` and `model-haiku-fake`. The repo default has no dispatch rows and names no real model id. Real model ids belong in the local deployment, not in this repo.

## Open items

- Tier and family are separate. `validateRouting` still requires a window's `reviewer` tier to be `strong`, so a deployment that runs the reviewer on a haiku model must still label that row `strong`. Whether the tier rule should be dropped is a decision for the owner, not for this change.
- `createModelRouter` (`runtime/lib/routing.mjs`) refuses any allowed model id containing `haiku`. That guard predates this map. It blocks escalation routing (decider, cross-check) on a haiku model, and it is not changed here.
- The runtime uses neutral labels because `test/runtime/hygiene.test.mjs` forbids the concrete family names in runtime code and runtime tests. Allowing them would be an owner decision.

## Legacy role aliases and the alias window

`ROLE_ALIASES` in `runtime/lib/routing.mjs` maps legacy names to a canonical role. The canonical names resolve to themselves. Tables and config files may still use an alias key; `canonicalizeRoles` renames it to the canonical role, and two keys for one role are an error.

| Canonical role | Legacy aliases |
| --- | --- |
| `fixer` | `opus-fix` |
| `reviewer` | `xcheck`, `crosscheck`, `cross-reviewer` |
| `verifier` | `decider`, `acceptor`, `tester` |
| `security` | `threat`, `exploit`, `threat-modeler`, `red-teamer` |

The aliases come from the rename in #560 (landed 2026-11-18). They stay in force until the **later** of:

- (a) a follow-up issue after the RT-P3 series merges and removes them, or
- (b) 14 days after the rename landed.

Therefore the alias window lasts no earlier than **2026-12-02**. This is the only place the window is stated.

## Table schema

Version 1 uses ISO timestamps and one or more non-overlapping, sorted windows:

```json
{
  "version": 1,
  "windows": [
    {
      "id": "2026-11",
      "from": "2026-11-01T00:00:00.000Z",
      "to": "2026-12-01T00:00:00.000Z",
      "roles": {
        "chief": { "harness": "pi", "model": "model-chief", "tier": "standard" },
        "researcher": { "harness": "pi", "model": "model-research", "tier": "standard" },
        "developer": { "harness": "pi", "model": "model-dev", "tier": "standard" },
        "fixer": { "harness": "pi", "model": "model-fix", "tier": "standard" },
        "reviewer": { "harness": "pi", "model": "model-review-strong", "tier": "strong" },
        "verifier": { "harness": "pi", "model": "model-verify", "tier": "standard" },
        "security": { "harness": "pi", "model": "model-security", "tier": "strong" }
      }
    }
  ]
}
```

`model-dev`, `model-review-strong`, and the other ids above are illustrative, obviously fake names; deployments replace them with locally probed ids and must not treat the examples as available models.

Validation (`validateRouting`) rejects: a version other than 1; empty, duplicate-id, unsorted, overlapping, or invalid-timestamp windows; a missing or unknown role, naming the window and role; an empty `harness` or `model`; an unknown tier; a `reviewer` or `fixer` tier below `developer`; and a `reviewer` tier other than `strong`, naming the window and role. A valid table is returned unchanged; the runtime invents no defaults.

## Active window and prompt injection

For a run, `activeWindow(config, now)` selects the window where `from <= now < to`. If no window covers `now`, it throws a `RoutingError` (`code: 'ROUTING_INVALID'`, message prefixed `routing `). `routingFacts(config, now)` returns `{ window: <id>, roles: { <role>: { harness, model, tier } } }`.

`formatRoutingFacts(facts)` renders a Markdown block that starts with `## Routing for this run` and lists one line per role:

```text
- reviewer: harness=pi model=model-review-strong tier=strong
```

The block states that a receipt naming the routed model for its role is expected and allowed, and that only a model absent from the block is a configuration error to report and continue around. `renderRolePrompt(promptText, facts)` appends this block after the role prompt, so the facts are part of the assembled context. The block is the only routing source in prompts; it replaces hard-coded model names and one-tier-for-all wording.

## Gate models and fail-closed behavior

`rtd.mjs --routing FILE` loads and validates the table at startup, before any queue read, lock, or pass. A missing or invalid table prints the `routing ...` error and exits `2`. A valid table supplies `models.reviewer` and `models.crossCheck` to every `runGates` call in the pass.

- Gate 1 (review) runs under the `reviewer` role.
- Gate 2 (second pass, see below) runs under the `reviewer` role and its model.
- Safety-file approval must name the model for the current head.

Without `--routing`, low-risk work still runs, but high-risk work fails closed: a high-risk diff with no configured cross-check model is a genuine failure (`hold: false`), and a safety-file change with no configured cross-check model stays a resumable hold (`hold: true`) with a clear reason. Gate records store gate outcomes, not model names.

## Reviewer second pass (Gate 2) triggers

Gate 1 (one review by the `reviewer` role) runs for every change. The second pass runs **only when the diff hits a trigger**; a diff with no trigger gets Gate 1 alone. There are two checks, and the second pass runs if either reports a reason:

- Host (`host/bin/rt-risk <wt> origin/<base> <issue-title>`, prints one reason line or nothing). A reason is printed when a changed path is under `scripts/`, `.github/`, `runtime/`, `.agents/skills/`, or `profiles/`, or any path has a `templates/` component; a changed file name contains `auth`, `secret`, `credential`, `token`, `deploy`, `network`, `proxy`, `webhook`, or `intake` (case-insensitive); the diff exceeds 400 changed lines (added + deleted); or the issue title contains `I18N`.
- Runtime (`gate2Triggers` in `runtime/lib/gate2-triggers.mjs`, returns reason names). Reasons: `translation` (i18n/locale/translation folders, `.po`/`.xliff`, or per-language `name.zh.md`-style files), `protocol` (verdict, classify, decide, and review-ledger modules, and the skill templates/prompts directories), `security` (the security trigger set below), and `thin-rationale` (the Gate 1 rationale is shorter than 40 characters).

## Security trigger set

The `security` role runs its Gate 2 pass only when a changed path matches the trigger set in `runtime/lib/security-triggers.mjs`. A path matches when one of its tokens (split on `/`, `.`, `_`, `-`, case-insensitive) is in the set. Any match adds the reason `security` to `gate2Triggers`; no match adds nothing.

- auth: `auth`, `oauth`, `login`, `session`, `password`, `rbac`, `permission(s)`
- network: `network`, `http`, `https`, `socket`, `proxy`, `webhook`, `listener`
- secrets: `secret(s)`, `credential(s)`, `token(s)`, `env` (e.g. `.env`), `key(s)`, `pem`
- external input: `intake`, `ingest`, `inbox`, `parse`, `parser`, `input(s)`
- deployment: `deploy`, `deployment`, `docker`, `dockerfile`, `systemd`, `launchd`

Tickets whose changes match none of these skip the security pass.

## Checks

```text
node --test test/runtime/routing.test.mjs
node --test test/runtime/gates.test.mjs
node --test test/runtime/harness-modes.test.mjs test/runtime/harness-config.test.mjs test/runtime/harness.test.mjs
node --test test/runtime/model-families.test.mjs
```
