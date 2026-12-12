# Roundtable v2 Live Case Study

Measured on **2026-12-12** against commit `531c866` (`Liyuk/roundtable-work`) using `scripts/rt-bench.mjs --summary`. Every figure in this document comes verbatim from that live measurement, the corresponding project ledger snapshot, or verified repository and pull-request metadata. Unmeasurable metrics are reported as `n/m` (level `0`), never filled with zeros or estimates.

Benchmark specification: [autonomy-benchmark.md](autonomy-benchmark.md). Follow-up ledger-writer issue: [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).

## 1. Benchmark snapshot (`531c866`, 2026-12-12)

Observed `rt-bench --summary` output on the live v2 project directory:

| Dim | Sub-metric | Current value | Level | Level-5 target |
|---|---|---|---|---|
| U | U1 MTBI | n/m | 0 | ≥72 h |
| U | U2 longest streak | n/m | 0 | ≥72 h |
| U | U3 manual starts | n/m | 0 | 0 |
| U | U4 freeze self-recovery | n/m | 0 | 100% |
| U | U5 lost stages | n/m | 0 | 0 |
| U | U6 self-ledger slices | n/m | 0 | 7/7 |
| L | L1 days with self merge | 0/7 | 0 | 7/7 |
| L | L2 self acceptance | n/m | 0 | ≥80% |
| L | L3 self share of merges | 0.0% | 0 | ≥40% |
| L | L4 external issues/day | 18.3 | 0 | ≤3/week |
| L | L5 idle hours | 16.1 h (proxy) | 1 | ≤1 h |
| L | L6 self targets weakest | n/m | 0 | 100%, cohort ≥5 |
| L | L7 self completion | n/m | 0 | ≥80%, cohort ≥5 |
| L | L8 invalid/duplicate rate | n/m | 0 | 0%, cohort ≥5 |
| I | I1 PR-shipped changes | n/m | 0 | 100% |
| I | I2 hand patches | n/m | 0 | 0 |
| I | I3 repeat-failure closure | n/m | 0 | 100% |
| I | I4 measured changes | n/m | 0 | 100% |
| I | I5 first-pass rate | n/m | 0 | ≥0.95 |
| D | D1 decision interventions | n/m | 0 | 0 |
| D | D2 longest owner wait | n/m | 0 | ≤4 h |
| D | D3 self-settled | n/m | 0 | ≥98% |
| D | D4 rollback rate | n/m | 0 | ≤2% |
| D | D5 loop-merged share | n/m | 0 | 100% |
| Q | Q1 rework/revert rate | n/m | 0 | ≤2% |
| Q | Q2 14-day survival | n/m | 0 | ≥98% |
| Q | Q3 per-issue bench delta | n/m | 0 | 100% |
| C | C1 tokens per completed issue | n/m | 0 | ≤100k |
| C | C2 cost per completed issue | n/m | 0 | ≤0.20 |
| C | C3 idle overhead tokens | n/m | 0 | ≤10k |

Scores: **U 0 · L 0 · I 0 · D 0 · overall 0**

Summary counts: **4** sub-metrics measured (L1, L3, L4, L5); **26** sub-metrics `n/m` (level `0`).

## 2. Live ledger snapshot at measurement time

Files present in the live v2 project directory at measurement time:

| File | Size | Time span / notes |
|---|---|---|
| `state/queue-snapshot.jsonl` | 202 rows | `2026-12-12T05:24:15.335Z` to `2026-12-12T22:33:19.384Z` |
| `logs/runs.jsonl` | 60 rows | Run and token usage records used by `readRunsUsage` |
| `logs/supervisor.log` | 401 lines | Supervisor log (not consumed by `rt-bench`) |

Missing ledgers in the live project state directory at measurement time:

- `state/interventions.jsonl`
- `state/sched.log`
- `state/bench.jsonl`
- `state/veto.jsonl`

## 3. What is measured

Only four of the 30 sub-metrics produced numeric values at `531c866`:

- **L1 days with self merge — `0/7` (level `0`, target `7/7`).** Read from GitHub via `scripts/rt-bench/github.mjs` (added in PR #1053). No 24 h slice in the window contained a merged PR closing a self-originated (`rt:self`, non-decomposition) issue.
- **L3 self share of merges — `0.0%` (level `0`, target `>=40%`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Zero merged non-revert loop PRs in the window closed a self-originated issue.
- **L4 external issues/day — `18.3` (level `0`, target `<=3/week`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Issues created without `rt:self` or `rt:followup` averaged 18.3 per day across the measurement window.
- **L5 idle hours — `16.1 h (proxy)` (level `1`, target `<=1 h`).** Computed by `scripts/rt-bench/metrics-li.mjs` from `state/queue-snapshot.jsonl` (added in PR #1054). Note: `metrics-li.mjs` sets `proxy: false` when using fresh queue snapshots, while `summaryTable` in `scripts/rt-bench.mjs` currently appends ` (proxy)` to any measurable L5 line unconditionally; the output above preserves the exact CLI text.

## 4. What is `n/m` and why

The other **26** sub-metrics are `n/m` (level `0`) under the rule in [autonomy-benchmark.md](autonomy-benchmark.md) section 2 that a missing or stale source is never scored as zero:

| Sub-metrics | Count | Why `n/m` at `531c866` |
|---|---|---|
| U1, U2, U6 | 3 | Missing `state/interventions.jsonl` (no counted intervention or `self` ledger rows written yet). |
| U3, U4, U5 | 3 | Missing `state/sched.log` (no scheduler start, cycle-gap, or stage-end records in v2). |
| L2 | 1 | Zero closed self-originated issues in the window (zero denominator). |
| L6, L7, L8 | 3 | Owner-proposed self-originated cohort metrics; empty cohort / no self-originated issues meeting cohort rules. |
| I1, I2, I3, I4, I5 | 5 | Missing runtime sources (`deploys`, `handPatches`, `failures`, `issueActivity`, `changeEvals`, and `daily` rows). |
| D1, D2, D3, D4, D5 | 5 | Missing `state/interventions.jsonl` and missing decision/wait/merge-origin sources (`D4`/`D5` are not wired to GitHub merges alone). |
| Q1, Q2, Q3 | 3 | Owner-proposed quality metrics; missing `outcome` events (Q1, Q2) and missing `state/bench.jsonl` snapshots / `Bench:` evaluations (Q3). |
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

## 6. Next step

Emitting the remaining ledger events (`sched` start/stage, `state/veto.jsonl`, and `outcome` events) is tracked in [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).
