# Role practices

Each role loads its mapped practices through [`scripts/role-practices.mjs`](../scripts/role-practices.mjs). `rt-delegate` calls the loader for every delegation and lists the resolved files in the executor's prompt. It does not read any host-local skills directory.

## Role-to-practice map

| Role | Required practices (in order) | Optional practices |
| --- | --- | --- |
| chief | `architect` (new-module or cross-module design only), `correct`, `show-me-your-work` | none |
| researcher | `show-me-your-work` | `figure-it-out` |
| developer | `tdd` (when the test path is cheap), `implement`, `sequence-verifiable-units`, `prove-it-works`, `show-me-your-work` | `docs` |
| fixer | `diagnosing-bugs` (fix-root-causes), `show-me-your-work` | `attack-the-premise` (after two fixes fail the same gate) |
| reviewer | `blast-radius`, `code-review`, `show-me-your-work` | none (second model only on a high-risk trigger; not implemented) |
| verifier | `prove-it-works`, `show-me-your-work` | none |
| security | `show-me-your-work` | `formal-verification` |

`show-me-your-work` applies to every role. Parallel acceptance (several verifiers, arena-style review) is off by default; the loader's `parallelAcceptanceEnabled()` is true only when `RT_PARALLEL_ACCEPTANCE=1`. The default path is sequential fix-then-retest.

## Resolution order

For each practice, in the map's order:

1. **Verified pinned upstream skill.** The worktree's `.agents/skills/<id>/SKILL.md`, then `.claude/skills/<id>/SKILL.md`. The copy counts only if its `.rt-pin` equals the manifest pin and its tree checksum equals the manifest checksum (the same check as the doctor).
2. **In-repo fallback.** For a required practice without a verified copy, the manifest's `fallbackFile` (`practice/fallback/<id>.md`).

An optional practice is attached only through step 1. If it is absent or not verified, nothing is printed and no error is raised.

A practice that is not in the manifest is treated as optional. A step marked Cursor-only that cannot be loaded prints one `skipped` line, and the remaining steps continue.

## Output

`node scripts/role-practices.mjs <role> [worktree]` prints one tab-separated line per resolved practice:

```
<id>	<required|optional>	<upstream|fallback|skipped>	<path or reason>
```

It exits 0. An unknown role exits 2.
