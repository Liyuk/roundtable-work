# roundtable CLI reference

| Command | Writes | Output |
| --- | --- | --- |
| `roundtable paths [--json] [--repo <p>]` | nothing | `key=value` lines, or one JSON object with `--json` |
| `roundtable doctor [--json] [--repo <p>]` | nothing | `LAYOUT`, `LAYERS`, `LAYER`, `CONFIG`, `REJECTED`, `HARNESS`, `WARN`, `STATE` lines |
| `roundtable run [--repo <p>] [-- <rtd args>]` | external state only | runs the rtd loop in the foreground; its stdio and exit code pass through |
| `roundtable skill install [--with-agents] [--skill-root <dir>]` | user skill directories only | copies the thin skill; `--with-agents` also copies the role agents |
| `roundtable skill uninstall [--skill-root <dir>]` | user skill directories only | removes exactly what `skill install` wrote |
| `roundtable init [--repo <p>]` | loop home and `limits.json` (existing file kept) | creates the loop home; prints each file written, then `PASS`/`FAIL` per host check (gh auth, pi, codex, free disk); a `FAIL` prints one `fix:` line |
| `roundtable migrate` | not available yet | exits 2 |

`--repo` may appear anywhere in the arguments and defaults to the current directory. The repository root is the git top level.

Doctor reports a repository whose in-repo state uses the legacy layout with a `WARN` line; run the migration when it is available.
Doctor never prints a home directory prefix: it shows `~` in its place.

Exit codes: 0 ok; 1 command or doctor failed; 2 usage error or not a git work tree; 3 fail-closed refusal (invalid config or harness table).
