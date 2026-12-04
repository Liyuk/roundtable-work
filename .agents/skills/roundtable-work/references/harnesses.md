# Harness Interface and Adapters

A harness is the agent runtime that runs a role's session. This file describes the harness interface in the runtime, each built-in adapter and its declared capabilities, the degraded review path, and how to map host tools in a live session. Facts below come from `runtime/lib/harness.mjs`, `runtime/lib/agent-adapter.mjs`, and `runtime/lib/reviewer-session.mjs`, and from `runtime/harness.config.json`.

## Inbound Contract: How a Host Calls Roundtable Work

A host that has the thin skill installed does not run the loop itself. It calls the `roundtable` CLI, and the CLI resolves the project from the repository:

```text
roundtable <cmd> --repo <abs path>
```

- `<cmd>` is one of `paths [--json]`, `doctor [--json]`, `run`, `migrate`, `skill install|uninstall`. `init` is not available yet (#606).
- `--repo <abs path>` must be an absolute path to a directory inside a git work tree. Omitting it uses the current directory. A path that is not a git work tree is a usage error (exit 2).
- Use `paths --json` to read the resolved project id, layout, and state directories. Do not hard-code them.
- stdout carries results; stderr carries diagnostics. With `--json`, stdout is a single JSON object.
- The daemon's state is `<work root>/state/`. For the external layout the work root is `<state base>/projects/<projectId>/`; for the legacy layout it is `<repo>/.roundtable/`. Service units log to the layout's `logs/` directory. SETUP.md, "Daemon state path and service logs", has the details.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | OK |
| `1` | The command or the doctor check failed |
| `2` | Usage error, or `--repo` is not a git work tree |
| `3` | Fail-closed refusal: invalid config or harness table, unknown harness, missing capability, or version-pin mismatch |

The thin skill is installed only into user skill directories, never into the target repository:

- `<skill-root>/.claude/skills/roundtable-work/` (Claude Code)
- `<skill-root>/.agents/skills/roundtable-work/` (Codex and other Agent Skills harnesses)

`<skill-root>` is the user home directory unless `--skill-root` is given. The thin skill is `SKILL.md` plus `references/`; it contains no runtime code and only tells the host to call `roundtable <cmd> --repo <abs path>`.

## Harness Interface

A harness is an object with this shape:

```text
{ name, capabilities: { subSession, writeFiles, invocation, modelSelect }, modelSelect, resumeSupport, buildArgs, parseThreadId? }
```

- `name`: the harness name used in `runtime/harness.config.json`.
- `capabilities.subSession`: whether the harness runs as a sub-session of the caller.
- `capabilities.writeFiles`: whether the harness can write files in the workspace.
- `capabilities.invocation`: how the harness is invoked: `bash-wrapped`, `exec`, or `in-process`.
- `capabilities.modelSelect` and `modelSelect`: whether the harness can select a model (`--model` or `-m`). A harness without it is refused by `dispatchTarget`.
- `resumeSupport`: `'verified'` or `'unverified'`. It stays `'unverified'` until the manual check in [Codex manual resume check](#codex-manual-resume-check) passes.
- `buildArgs({ prompt, sessionId, resume, model, workspace, threadId })`: returns `{ args, resume }`, where `resume` is `'verified'`, `'unverified'`, or `'none'`. `threadId` is the harness-issued id from a previous turn, or `null`. `workspace` is the absolute worktree path, the same as the spawn `cwd`. `buildArgs` returns `null` for `host-agent` and `claude-code`, which spawn nothing.
- `parseThreadId(output)` (optional): returns the harness thread id from the output, or `null`.

Registry and lookup:

- `HARNESSES` is the frozen registry of the three harnesses below.
- `selectHarness(name)` returns the harness, or throws `unknown harness: <name>` for an unknown name. Prototype names such as `toString` are rejected too (fail closed, using `Object.hasOwn`).
- `loadHarnessConfig` reads and validates `runtime/harness.config.json`, the settings table. Each role is `native` (runs as a subagent of the main session, `mainSession`, which must have `subSession: true`) or `dispatch` (a process on a named `harness` and `model`). Omitted roles are native. Modes are not harness ids, and `host-agent` is not a dispatch target. Anything undeclared fails closed. `implementerRole` names the role that writes code.
- `dispatchTarget` is the launch gate. It refuses a native role, a harness with `modelSelect` not `true` (`harness "<h>" for role "<r>" cannot select a model`), an attempt whose harness or model differs from the row, and a dispatch harness that is not installed. It returns `{ adapter, model, command, family }`.

Role-class family check (`validateModes`):

- Role classes: `design` (`chief`, `researcher`) may run on `opus` or `sonnet`. `execution` (`developer`, `fixer`, `reviewer`, `verifier`, `security`) may run on `haiku` or `codex`.
- A dispatch row to a non-codex harness needs `family`. A codex dispatch row's family is implicitly `codex`; if given it must be `codex`.
- A role on a family outside its class fails (`role "<r>" (<class>) cannot run on family "<f>" without familyOverride`) unless the row sets `familyOverride`, a non-empty reason. Doctor prints `OVERRIDE role=<r> family=<f>` for each overridden role.
- A native row may set `family` but never `harness` or `model` (except under a Claude Code main session).
- The `families` map (#567) is checked by the same rule. Its effective family is the concrete family of its label, and a reason is its `override`.

Example: a mixed table with placeholder model ids.

```json
{
  "version": 1,
  "defaultMode": "native",
  "mainSession": "host-agent",
  "roles": {
    "chief":      { "mode": "native", "family": "opus" },
    "researcher": { "mode": "native", "family": "sonnet" },
    "developer":  { "mode": "dispatch", "harness": "codex", "model": "model-dev" },
    "fixer":      { "mode": "dispatch", "harness": "codex", "model": "model-dev" },
    "reviewer":   { "mode": "native" },
    "verifier":   { "mode": "native" },
    "security":   { "mode": "native" }
  }
}
```

Launching a process:

- `createAdapterLauncher({ adapter, command, env, spawnFn, proxySocket, recordUsage, sessionStore })` returns `launch({ workspace, sessionId, resume, prompt, issue, role, model })`, which resolves to the exit code.
- The child process runs with `cwd` set to the workspace, and its args come from `buildArgs`.
- A `modelSelect` adapter with an empty `model` is refused: `model required for <harness>`.
- With `sessionStore` (`runtime/lib/session-store.mjs`), the stored thread id for the `sessionId` is passed to `buildArgs`. A thread id parsed from stdout, then stderr, is written back. Writes go to `<sessionsDir>/<harness>.json` through a temp file and a rename.
- `childEnv` strips every variable whose name starts with `GH_` or `GITHUB_` from the child environment, so role sessions never receive a GitHub write token. If `proxySocket` is set, `RT_GH_PROXY_SOCKET` is added.
- An `in-process` harness is refused with an error; it can never be launched as a process.

## Adapters

### `pi`

- Capabilities: `subSession: false`, `writeFiles: true`, `invocation: 'bash-wrapped'`, `modelSelect: true`, `resumeSupport: 'unverified'`.
- Arguments: `['--session-id', <id>, '--model', <model>, '-p', <prompt>]`. A resume request returns `resume: 'unverified'`.
- Verified: `pi --help` lists `--model <pattern>` and `--session-id <id>`.
- A separate `pi -p` process is a different session from the caller, so `subSession` is `false`.
- Verified: the `--session-id` and `-p` flags exist in `pi --help`.
- Not verified: that a second call with the same id continues the same conversation.

### `codex`

- Capabilities: `subSession: false`, `writeFiles: true`, `invocation: 'exec'`.
- Arguments for a new turn, exactly: `['exec', '-m', <model>, '-C', <workspace>, '-s', 'workspace-write', '--', <prompt>]`.
- Arguments for a resumed turn: `['exec', 'resume', <threadId>, '--', <prompt>]`, run with `cwd` set to the workspace. This runs only when `resumeSupport` is `'verified'`. It is `'unverified'`, so a resume request runs the new-turn args and returns `resume: 'unverified'`.
- The runtime `sessionId` is never passed to codex. `parseThreadId` reads the first `thread.started` JSONL line with a string `thread_id`, else the `session id: <uuid>` header line, else `null`.
- No danger-full-access or approval-bypass flag is ever passed.
- `codex exec` is a separate process, so `subSession` is `false`.
- Verified: `codex exec --help` lists `-m, --model`, `-C, --cd`, `-s, --sandbox` and `--json`. `codex exec resume --help` exists.
- Not verified: a resumed turn. `exec` assigns its own thread id, so the runtime's `sessionId` is never sent to codex. Resume stays `'unverified'` until the manual check below passes.

### Codex manual resume check

This check decides whether `resumeSupport` may become `'verified'`. Flipping it is a separate change. Until the check passes, keep `resumeSupport: 'unverified'`. Use placeholders only; never record a real thread id, account, or host path in a shared file.

1. Turn 1: `codex exec --json -m <model> -C <workspace> -s workspace-write -- "Remember this token: <TOKEN>. Reply OK."`. Record the `thread_id` from the `thread.started` line as `<THREAD_ID>`.
2. Turn 2: `codex exec resume <THREAD_ID> -- "What token did I ask you to remember? Reply with the token only."`. Run it with `cwd` set to the same workspace.
3. Pass: the second turn's reply contains `<TOKEN>`. Fail: it does not, or the resume errors. Record the outcome and the codex version with the result.
4. Only after a pass may `resumeSupport` be changed to `'verified'`, in its own change with the evidence recorded.

### `host-agent`

- Capabilities: `subSession: true`, `writeFiles: true`, `invocation: 'in-process'`.
- `buildArgs` returns `null`. The agent runs inside the host and spawns nothing.
- The runtime never launches it: `createAdapterLauncher` refuses in-process harnesses.

## Review Path and Degradation

Gate 1 review runs the reviewer as a separate OS process.

- The command is `RT_REVIEWER_COMMAND`, default `pi -p`. It is split on whitespace and spawned without a shell. The prompt is the last argument, and `--model <model>` is added when a model is routed.
- The reviewer runs read-only. `buildReviewerPrompt` tells it not to run tests and not to modify files. It judges the recorded Gate 0 summary, which is the test evidence.
- The verdict is the first line of the reply, exactly `Verdict: pass`, `Verdict: reject`, or `Verdict: block` (pass, reject, or block). These tokens are machine contract strings and must not be translated. Any other first line is treated as blocked. The legacy Chinese first lines `审查结论：通过`, `审查结论：打回`, and `审查结论：阻塞` are parse-only aliases; writers must not emit them.

Degraded path:

- If the reviewer binary cannot be found (`ENOENT`) and a single-session review callback is supplied, the review falls back to a degraded single-session review in the author's session.
- The result is labelled `independent: false` with `note: 'not independent'`. This label is required on every degraded review.
- Gates refuse a degraded result as a Gate 1 pass. A degraded review never counts as independent review.
- If no callback is supplied and the binary is missing, the launcher returns `REVIEWER_UNAVAILABLE`.

Read-only sandbox guidance:

- If the reviewer's sandbox is read-only, do not force tests inside it, and do not stall waiting for a writable sandbox.
- Rely on the recorded Gate 0 summary (test evidence), and still give a verdict on the first line, using the exact tokens above.
- Do not end the review silently. If the evidence is insufficient to judge, the verdict is `Verdict: block` with the reason in the rationale. The legacy alias `审查结论：阻塞` is still parsed as block but must not be written.

## Host Capability Mapping

Before starting, check the actual tools available in the current session. A tool named in this section is not supported until it has been invoked or its presence in the session's tool list has been confirmed. If a tool is not found, treat that capability as unsupported.

| Capability | Purpose | Claude Code (listed, not verified) | Codex (listed, not verified) |
| --- | --- | --- | --- |
| Create sub-session | Delegate execution and independent review | `Agent` (or `Task`) tool; `subagent_type` may select `rt-developer`, `rt-reviewer`, `rt-fixer`, `rt-researcher` from `.claude/agents/` | In-session collaboration tools such as `spawn_agent`; or `codex exec` for non-interactive execution |
| Receipt granularity | Record delegation events | Usually only started and completed | Depends on the tool |
| Send follow-up to existing sub-session | Fixes and target revisions | `SendMessage` (if available) | Tools such as `followup_task` |
| Wait for results | Collect delivery cards | Foreground calls return directly. Background runs (`run_in_background`) notify Chief's new turn; observed on desktop 2026-11-10, same application session only | Tools such as `wait_agent` |
| Wake up after turn ends | Continue without external prompting | Scheduled-task or timer tools (for example `CronCreate`, `/loop`) if present in the session | Not verified |
| Skill discovery | Load this skill | `.claude/skills/<name>/SKILL.md`, and `<user home>/.claude/skills/` | `.agents/skills/<name>/SKILL.md` |

Receipts: the host gives two receipts, started and completed. Record the rest as unverified (`sent+started` and `returned` only). Do not infer `delivered` or `acknowledged` from them.

When the harness has both application-level sessions (visible to the user, independently running) and in-process sub-agents, deliver delegation cards to sub-agents by default. Use application-level sessions only for tasks the user asked to run independently.

## Recording Method

Write one capability line in the continuation record or ticket during the first turn, for example:

```text
Host: Claude Code · sub-session: listed, not verified (Agent) · follow-up: listed, not verified (SendMessage) · wake-up after turn: not verified · evidence: session tool list
```

For each capability not personally invoked, write "listed but not verified". Do not write "supported" just because a document or this table names a tool.

## Strategies by Capability

- **Can create a sub-session and collect results**: the author and the reviewer use different sub-sessions. Chief reads only delivery cards and the necessary evidence.
- **The sub-agent's working directory differs from the workspace** (the session was opened in another repository): write absolute paths on the card. A harness's isolated working tree usually applies only to the session's own repository and does not replace workspace isolation.
- **Sub-sessions cannot communicate directly**: all communication goes through Chief: author → Chief → reviewer → Chief → author.
- **Can only wait in the foreground**: Chief waits and continues within the current turn. Tell the user that the session will not continue automatically after the turn ends.
- **No delegation capability**: one session executes sequentially. Mark the review as "self-check, not independent" (degraded; not independent).
- **Has post-turn wake-up capability**: set a wake-up only for a registered wait condition. State the purpose, interval, validity period, and stop conditions. Do not create timer tasks without authorization.
