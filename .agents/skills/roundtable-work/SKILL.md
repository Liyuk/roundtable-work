---
name: roundtable-work
description: Roundtable Work setup and operation for a git repository. Use when the user asks to set up, check, run, or inspect roundtable for a repo, or to install this skill. Calls the `roundtable` CLI; contains no runtime code.
metadata:
  version: "0.2.3"
---

# Roundtable Work

This skill drives the `roundtable` CLI. All runtime logic, prompts, and state live in the `roundtable` package.

Pass the workspace path with `--workspace <path>` where supported:

- `roundtable init [--workspace <path>] [--e2e-command <cmd>] [--required-check <name>]...`: write `.roundtable/settings.json` and an empty state directory.
- `roundtable add <repo-path-or-owner/repo>`: register a project and migrate settings once.
- `roundtable install --sha <sha> --repo <checkout> [--releases <dir>]`: extract a pin and point `current/active` at it (idempotent).
- `roundtable launchd-plist --workspace <ws> [--releases <dir>]` / `roundtable launchd-plist --global --log-dir <dir> [--releases <dir>]`: print a LaunchAgent plist or the machine supervisor plist to stdout (does not call `launchctl`).
- `roundtable doctor [--workspace <path>]`: validate settings, harness, and production dependencies (exit 78 on failure).
- `roundtable run [--workspace <path>]`: doctor, then the queue-draining daemon.
- `roundtable supervise`: keep the supervisor session alive (liveness, crash-restart, pin upgrade).
- `roundtable chat [<message>] [--workspace <path>] [--harness <name>] [--model <name>] [--effort <level>] [--reset] [--stop] [--history]`: open, resume, or message the persistent supervisor session.
- `roundtable supervisor`: alias of `chat`.
- `roundtable inbox serve [--host <ip>] [--port <n>] [--secret <s|env>]`: run the local HTTP webhook receiver for supervisor-inbox.
- `roundtable inbox send --text <msg> [--channel <ch>] [--sender <id>] [--external-id <id>] [--issue <n>] [--slug <name>] [--json]`: record a deduplicated inbound message in the supervisor inbox.
- `roundtable inbox list [--pending] [--json]`: list supervisor inbox notices.
- `roundtable outbox list [--status <pending|delivered|dead_letter>] [--channel <ch>] [--json]`: list supervisor outbox entries.
- `roundtable outbox flush [--channel <ch>]`: deliver pending supervisor outbox entries via configured webhooks.
- `roundtable rollback [--workspace <path>]`: restore the previous pin after a failed upgrade (oneshot).
- `roundtable status` / `roundtable status [--workspace <path>]`: list every project and lane, or print the pinned version, the last journal record, and counters (starts no role).

If `roundtable` is not on `PATH`, say so and stop; do not reimplement its behavior.
