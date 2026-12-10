---
name: roundtable-work
description: Roundtable Work setup and operation for a git repository. Use when the user asks to set up, check, run, or inspect roundtable for a repo, or to install this skill. Calls the `roundtable` CLI; contains no runtime code.
metadata:
  version: "0.2.3"
---

# Roundtable Work

This skill drives the `roundtable` CLI. All runtime logic, prompts, and state live in the `roundtable` package.

Always pass the repository as an absolute path with `--repo`:

- `roundtable paths --repo <abs path>`: show the resolved project paths. Writes nothing.
- `roundtable doctor --repo <abs path>`: show layers, config, harness table and state. Writes nothing.
- `roundtable run --repo <abs path>`: run the loop in the foreground until stopped.
- `roundtable status --repo <abs path>`: show version, last journal record, and counters.
- `roundtable skill install`: install the thin skill into the user's skill directories.
- `roundtable skill uninstall`: remove exactly what the install wrote.

Exit codes: `0` ok, `1` command or doctor failed, `2` usage error or the path is not a git work tree, `3` refused by fail-closed config or harness checks.

If `roundtable` is not on `PATH`, say so and stop; do not reimplement its behavior.
