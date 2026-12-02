---
name: roundtable-work
description: Roundtable Work setup and operation for a git repository. Use when the user asks to set up, check, run, or inspect roundtable for a repo, or to install this skill. Calls the `roundtable` CLI; contains no runtime code.
---

# Roundtable Work (thin skill)

This skill only tells you how to drive the `roundtable` command. All logic lives in the CLI.

Always pass the repository as an absolute path with `--repo`:

- `roundtable paths --repo <abs path>`: show the resolved project paths. Writes nothing.
- `roundtable doctor --repo <abs path>`: show layers, config, harness table and state. Writes nothing.
- `roundtable run --repo <abs path>`: run the loop in the foreground until stopped.
- `roundtable skill install [--with-agents]`: install this skill and, optionally, the role agents into the user's skill directories.
- `roundtable skill uninstall`: remove exactly what the install wrote.

Exit codes: 0 ok, 1 command or doctor failed, 2 usage error or the path is not a git work tree, 3 refused by fail-closed config or harness checks.

If `roundtable` is not on PATH, say so and stop; do not reimplement its behavior.

See [references/cli.md](references/cli.md) for the full command table and output lines.
