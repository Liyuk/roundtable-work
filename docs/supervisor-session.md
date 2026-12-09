# Supervisor session

The v2 control plane is one persistent supervisor (Chief) agent session per machine. The owner, or an owner-proxy, talks to that session in natural language. The session follows its constraints and decides what happens next. `launchd` and `roundtable supervise` only keep the session alive: crash restart, pin upgrade, and delivering wakes. They do not claim lanes or decide blocks.

`roundtable status` still prints every project and every lane. Status is not a substitute for the session.

## What is stored

| Path | Role |
| --- | --- |
| `~/.roundtable/supervisor-session.json` | Durable session id, turn count, harness, and last error. A later `roundtable chat` resumes this id. |
| `~/.roundtable/supervisor-session/inbox.jsonl` | Blocks and asks the session is holding for the owner. |
| `~/.roundtable/supervisor-session/transcript.jsonl` | Recent owner and supervisor lines included in the next prompt. |
| `~/.roundtable/supervisor.json` | Optional harness binding for the session. A project `roles.supervisor`, or `roles.supervisor` in `~/.roundtable/config.yml`, is used when this file is absent. |

GitHub labels `rt:ask` and `rt:blocked` may mirror that inbox. They are not the only way to unblock. A reply in the session is enough, including from an owner-proxy.

## Binding

Write `~/.roundtable/supervisor.json`:

```json
{
  "harness": "agy",
  "model": "gemini-4-hydrogen-medium",
  "worktree": "/absolute/path/to/checkout"
}
```

`harness` must support a resumable session (`agy`, or `command` with `{sessionId}` and `{resume}` in the template). `grok` lane workers do not. If this file is absent, `roles.supervisor` on a project or in `~/.roundtable/config.yml` is used, then that project's implementer when its harness can resume. `roundtable chat` with no binding still opens an `agy` session. `roundtable supervise` logs the error and does not run a lane cycle until a resumable harness is configured.

A command binding looks like this:

```json
{
  "harness": "command",
  "model": "local",
  "worktree": "/absolute/path/to/checkout",
  "command": "my-agent --session {sessionId} --resume {resume} --model {model} -p @{promptFile}"
}
```

## Talking to the session

From any directory, against the same home directory the LaunchAgent uses:

```sh
roundtable chat
roundtable chat "What is waiting on me?"
roundtable status
```

The first command creates the session and prints `session <id>` and `resumed false`. The second command prints the same id and `resumed true`, then the supervisor's reply. `roundtable status` still lists lanes.

## When a lane needs the owner

A lane that would stamp `rt:blocked` also appends a block to the supervisor inbox and mirrors the label on GitHub. The next wake, and the next `roundtable chat`, includes that block in the prompt. The supervisor states the question in the reply.

Unblock in the session (owner or owner-proxy):

```sh
roundtable chat "Unblock #123 and continue. I am the owner-proxy."
```

The session answers with a `roundtable-directives` fence. The wrapper executes `unblock`: it clears `rt:blocked` / `rt:ask`, adds `rt:go`, and records `Resolved: owner-proxy` on the issue. The next `advance` directive can claim the lane again. Stripping the GitHub label by hand is not required.

`advance` is the only directive that runs a lane cycle. A reply with no directive, or with `hold`, leaves the lanes where they are.

## Manual smoke

1. Write `~/.roundtable/supervisor.json` as above. Do not point `worktree` at a live production state directory you are not prepared to let the harness read.
2. `roundtable chat` — note the session id and `resumed false`.
3. `roundtable chat "Remember this token: smoke-886. Reply OK."` — same id, `resumed true`.
4. `roundtable chat "What token did I just give you?"` — a resumable harness repeats the token. `roundtable status` still prints lanes and does not consume the session.
5. After a lane blocks, `roundtable chat` lists `pending` / `block #<n>`. Send one unblock sentence as in the example above and confirm `applied unblock #<n> by owner` (or `owner-proxy`).

The automated cover is `test/pipeline/supervisor-chat.test.mjs` (start, resume, one unblock, and a wake that does not advance unless the session says so).

## Directives

The supervisor session ends each reply with a `roundtable-directives` JSON fence. The wrapper executes:

- `advance` — run one lane cycle across registered projects.
- `hold` — do not run a lane cycle this turn.
- `unblock` / `block` — record the owner or owner-proxy decision and mirror `rt:go` or `rt:blocked`.
- `split` — create child issues labeled `rt:go` (with `Parent: #<issue>`, `Files:`, and acceptance) from a parent requirement issue and add `rt:hold` to the parent if absent.
- `promote` — add `rt:go` to a concrete open feature issue.
- `upgrade` — install a merged `pinAfterMerge` SHA.
- `restart` — exit with the upgrade restart code so `launchd` starts the new pin.

`split` and `promote` skip issues labeled `rt:deferred`, `rt:ask`, or `rt:blocked`. `rt:hold` blocks `promote` of the parent itself, `promote` never promotes an issue with an open PR, and at most 3 new `rt:go` issues are created or promoted per wake.

## What supervise is not

`roundtable supervise` under `io.roundtable.supervisor` is the keeper. Each wake ensures the session exists, delivers pending inbox rows plus a tick, and runs only the directives in the session's reply (`advance`, `unblock`, `block`, `split`, `promote`, `hold`, `upgrade`, `restart`). When there are no pending inbox events and the lane/queue fingerprint is unchanged, `roundtable supervise` skips no-op tick turns (still delivering at least once when the queue first becomes empty, and a heartbeat at most every 6h). Pin install and the launchd start budget stay in the wrapper. The v1 observe-only heartbeat supervisor in [supervisor.md](supervisor.md) is not this process. The per-workspace front Chief in [front-chief.md](front-chief.md) is not this session.
