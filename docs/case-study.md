# Roundtable v2 Live Case Study

Measured on **2026-12-13** against commit `e6c113d` (`Liyuk/roundtable-work`) using `rt-bench --summary --project-dir ~/.roundtable/projects/Liyuk__roundtable-work` after the post-Neon-review batch merged. Every figure in this document comes verbatim from that live measurement, the corresponding project ledger snapshot, or verified repository and pull-request metadata. Unmeasurable metrics are reported as `n/m` (level `0`), never filled with zeros or estimates.

Benchmark specification: [autonomy-benchmark.md](autonomy-benchmark.md). Follow-up ledger-writer issue: [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).

## 1. Benchmark snapshot (`e6c113d`, 2026-12-13)

Observed `rt-bench --summary` output on the live v2 project directory:

| Dim | Sub-metric | Current value | Level | Level-5 target |
|---|---|---|---|---|
| U | U1 MTBI | 142.2 h | 5 | ≥72 h |
| U | U2 longest streak | 142.2 h | 5 | ≥72 h |
| U | U3 manual starts | 0 | 5 | 0 |
| U | U4 freeze self-recovery | n/m | 0 | 100% |
| U | U5 lost stages | 0 | 5 | 0 |
| U | U6 self-ledger slices | 1/7 | 1 | 7/7 |
| L | L1 days with self merge | 0/7 | 0 | 7/7 |
| L | L2 self acceptance | n/m | 0 | ≥80% |
| L | L3 self share of merges | 0.0% | 0 | ≥40% |
| L | L4 external issues/day | 21.9 | 0 | ≤3/week |
| L | L5 idle hours | 25.8 h | 0 | ≤1 h |
| L | L6 self targets weakest | n/m | 0 | 100%, cohort ≥5 |
| L | L7 self completion | n/m | 0 | ≥80%, cohort ≥5 |
| L | L8 invalid/duplicate rate | n/m | 0 | 0%, cohort ≥5 |
| I | I1 PR-shipped changes | n/m | 0 | 100% |
| I | I2 hand patches | n/m | 0 | 0 |
| I | I3 repeat-failure closure | n/m | 0 | 100% |
| I | I4 measured changes | n/m | 0 | 100% |
| I | I5 first-pass rate | n/m | 0 | ≥0.95 |
| D | D1 decision interventions | 0 | 5 | 0 |
| D | D2 longest owner wait | 3.6 h | 5 | ≤4 h |
| D | D3 self-settled | 100.0% | 5 | ≥98% |
| D | D4 rollback rate | 0.0% | 5 | ≤2% |
| D | D5 loop-merged share | 81.0% | 1 | 100% |
| Q | Q1 rework/revert rate | 1.4% | 5 | ≤2% |
| Q | Q2 14-day survival | 100.0% | 4 | ≥98% |
| Q | Q3 per-issue bench delta | n/m | 0 | 100% |
| C | C1 tokens per completed issue | n/m | 0 | ≤100k |
| C | C2 cost per completed issue | n/m | 0 | ≤0.20 |
| C | C3 idle overhead tokens | n/m | 0 | ≤10k |

Scores: **U 1 · L 0 · I 0 · D 2 · overall 0**

Summary counts: **16** sub-metrics measured (U1, U2, U3, U5, U6, L1, L3, L4, L5, D1, D2, D3, D4, D5, Q1, Q2); **14** sub-metrics `n/m` (level `0`).

## 2. Live ledger snapshot at measurement time

Files present in the live v2 project directory at measurement time:

| File | Size | Notes |
|---|---|---|
| `state/decisions.jsonl` | 3 rows | Decision / verdict resolution events |
| `state/interventions.jsonl` | 6 rows | Intervention and `source=self` ledger rows |
| `state/outcomes.jsonl` | 5 rows | Outcome events consumed by Q1/Q2 |
| `state/queue-snapshot.jsonl` | 368 rows | Queue snapshots consumed by L5 |
| `state/sched.log` | 122 lines | Scheduler start, cycle-gap, and stage-end records |
| `logs/runs.jsonl` | 220 rows | Run and token usage records used by `readRunsUsage` |
| `logs/supervisor.log` | 471 lines | Supervisor log |

Missing ledgers in the live project state directory at measurement time:

- `state/bench.jsonl`
- `state/veto.jsonl`

## 3. What is measured

Sixteen of the 30 sub-metrics produced numeric values at `e6c113d`:

- **U1 MTBI — `142.2 h` (level `5`, target `>=72 h`).** Computed from `state/interventions.jsonl` after excluding `source=self` rows from counted interventions (`#1100` / `#1104`).
- **U2 longest streak — `142.2 h` (level `5`, target `>=72 h`).** Computed from `state/interventions.jsonl`.
- **U3 manual starts — `0` (level `5`, target `0`).** Computed from `state/sched.log`, preserving `by=unit|watchdog|manual` (`#1099` / `#1102`).
- **U5 lost stages — `0` (level `5`, target `0`).** Computed from `state/sched.log` stage-end records.
- **U6 self-ledger slices — `1/7` (level `1`, target `7/7`).** Computed from `state/interventions.jsonl`.
- **L1 days with self merge — `0/7` (level `0`, target `7/7`).** Read from GitHub via `scripts/rt-bench/github.mjs`. No 24 h slice in the window contained a merged PR closing a self-originated (`rt:self`, non-decomposition) issue.
- **L3 self share of merges — `0.0%` (level `0`, target `>=40%`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Zero merged non-revert loop PRs in the window closed a self-originated issue.
- **L4 external issues/day — `21.9` (level `0`, target `<=3/week`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Issues created without `rt:self` or `rt:followup` averaged 21.9 per day across the measurement window.
- **L5 idle hours — `25.8 h` (level `0`, target `<=1 h`).** Computed by `scripts/rt-bench/metrics-li.mjs` from `state/queue-snapshot.jsonl`.
- **D1 decision interventions — `0` (level `5`, target `0`).** Computed from `state/interventions.jsonl` / `state/decisions.jsonl`.
- **D2 longest owner wait — `3.6 h` (level `5`, target `<=4 h`).** Preserved across `source=self` filtering in `#1100` / `#1104`.
- **D3 self-settled — `100.0%` (level `5`, target `>=98%`).** Computed from `state/decisions.jsonl`.
- **D4 rollback rate — `0.0%` (level `5`, target `<=2%`).** Computed from GitHub / outcome records.
- **D5 loop-merged share — `81.0%` (level `1`, target `100%`).** Computed from GitHub PR records.
- **Q1 rework/revert rate — `1.4%` (level `5`, target `<=2%`).** Computed from `state/outcomes.jsonl` and GitHub PR records.
- **Q2 14-day survival — `100.0%` (level `4`, target `>=98%`).** Computed from `state/outcomes.jsonl` and GitHub PR records.

## 4. What is `n/m` and why

The other **14** sub-metrics are `n/m` (level `0`) under the rule in [autonomy-benchmark.md](autonomy-benchmark.md) section 2 that a missing or stale source is never scored as zero:

| Sub-metrics | Count | Why `n/m` at `e6c113d` |
|---|---|---|
| U4 | 1 | Freeze self-recovery has no qualifying freeze events in `state/sched.log` (zero denominator). |
| L2 | 1 | Zero closed self-originated issues in the window (zero denominator). |
| L6, L7, L8 | 3 | Owner-proposed self-originated cohort metrics; empty cohort / no self-originated issues meeting cohort rules. |
| I1, I2, I3, I4, I5 | 5 | Missing runtime sources (`deploys`, `handPatches`, `failures`, `issueActivity`, `changeEvals`, and `daily` rows). |
| Q3 | 1 | Missing `state/bench.jsonl` snapshots / `Bench:` evaluations. |
| C1, C2, C3 | 3 | Owner-proposed cost metrics; `logs/runs.jsonl` provides token counts, but no `cost` field or complete per-issue/idle usage coverage matching the C1–C3 reliability rules. |

`state/veto.jsonl` is also absent. Per [autonomy-benchmark.md](autonomy-benchmark.md) section 12, a missing veto ledger means no recorded veto events rather than an `n/m` sub-metric.

## 5. Relevant repository milestones

Commits on `main` leading up to this snapshot:

| Issue | PR | Commit | Merged (UTC) | Summary |
|---|---|---|---|---|
| #1037 | #1040 | `5127783` | `2026-12-12T05:00:05Z` | Point `rt-bench` at the v2 project dir and derive usage rows from `logs/runs.jsonl`. |
| #1038 | #1041 | `d737d47` | `2026-12-12T05:16:39Z` | Append `state/queue-snapshot.jsonl` each cycle for L5 and C3. |
| #1039 | #1042 | `1403c13` | `2026-12-12T05:41:23Z` | Write `interventions.jsonl` from block/unblock and read it in `rt-bench`. |
| #1048 | #1053 | `9cf4398` | `2026-12-12T21:58:23Z` | Add GitHub reader (`scripts/rt-bench/github.mjs`) for PR/issue metrics. |
| #1049 | #1054 | `531c866` | `2026-12-12T22:22:20Z` | Compute L5 idle hours from `state/queue-snapshot.jsonl`. |
| #1101 | #1103 | `e19fd15` | `2026-12-13T11:56:44Z` | `supervisor-control: only log verdict resolve for self unblocks` |
| #1099 | #1102 | `6b26148` | `2026-12-13T11:56:46Z` | `rt-bench: preserve by=unit\|watchdog\|manual in readSchedLog` |
| #1100 | #1104 | `41019aa` | `2026-12-13T11:59:59Z` | `rt-bench: exclude source=self from counted interventions while preserving D2 waits` |
| #1105 | #1107 | `8201770` | `2026-12-13T12:24:28Z` | `rt-bench: deriveRepo from parent dir of --state-dir` |
| #1106 | #1108 | `e6c113d` | `2026-12-13T12:29:24Z` | `test(rt-bench): add E2E test for real ledgers through collect() and runBench()` |

## 6. Next step

Emitting the remaining ledger events (`state/bench.jsonl`, `state/veto.jsonl`, and runtime sources for I1–I5 and C1–C3) is tracked in [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).
