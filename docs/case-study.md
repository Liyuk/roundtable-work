# SoloSteward Live Case Study

> Legacy note: SoloSteward was previously named Roundtable (`roundtable-work`). The legacy v0.2 line is preserved on the `release/roundtable-v0.2` branch. The `460c8a7` snapshot below was measured prior to the SoloSteward rebrand using the legacy `~/.roundtable` state directory; current SoloSteward installs use `~/.solosteward`, `.solosteward.yml`, `ss:*` labels, and `ss/<N>` branches.

Measured on **2026-12-17** using `rt-bench --summary --state-dir ~/.solosteward/projects/Liyuk__solosteward/state` (live SoloSteward project state), and compared against the **2026-11-16** baseline (`U0 L1 I1 D2`) in [autonomy-benchmark.md](autonomy-benchmark.md) and the **2026-12-14** pre-rebrand snapshot (`460c8a7`). Unmeasurable metrics are reported as `n/m` (level `0`), never filled with zeros or estimates.

Benchmark specification: [autonomy-benchmark.md](autonomy-benchmark.md). Follow-up ledger-writer issue: [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).

## 1. Live snapshot (2026-12-17)

Observed `rt-bench --summary --state-dir ~/.solosteward/projects/Liyuk__solosteward/state` output on **2026-12-17**:

| Dim | Sub-metric | Current value | Level | Level-5 target |
|---|---|---|---|---|
| U | U1 MTBI | 120.1 h | 5 | ≥72 h |
| U | U2 longest streak | 63.5 h | 4 | ≥72 h |
| U | U3 manual starts | 0 | 5 | 0 |
| U | U4 freeze self-recovery | 100.0% | 4 | 100% |
| U | U5 lost stages | 2 | 3 | 0 |
| U | U6 self-ledger slices | 4/7 | 2 | 7/7 |
| L | L1 days with self merge | 0/7 | 0 | 7/7 |
| L | L2 self acceptance | n/m | 0 | ≥80% |
| L | L3 self share of merges | 0.0% | 0 | ≥40% |
| L | L4 external issues/day | 19.1 | 0 | ≤3/week |
| L | L5 idle hours | 47.9 h | 0 | ≤1 h |
| L | L6 self targets weakest | n/m | 0 | 100%, cohort ≥5 |
| L | L7 self completion | n/m | 0 | ≥80%, cohort ≥5 |
| L | L8 invalid/duplicate rate | n/m | 0 | 0%, cohort ≥5 |
| I | I1 PR-shipped changes | n/m | 0 | 100% |
| I | I2 hand patches | n/m | 0 | 0 |
| I | I3 repeat-failure closure | n/m | 0 | 100% |
| I | I4 measured changes | n/m | 0 | 100% |
| I | I5 first-pass rate | n/m | 0 | ≥0.95 |
| D | D1 decision interventions | 1 | 4 | 0 |
| D | D2 longest owner wait | 59.3 h | 1 | ≤4 h |
| D | D3 self-settled | 92.9% | 3 | ≥98% |
| D | D4 rollback rate | 0.0% | 5 | ≤2% |
| D | D5 loop-merged share | 100.0% | 5 | 100% |
| Q | Q1 rework/revert rate | n/m | 0 | ≤2% |
| Q | Q2 14-day survival | n/m | 0 | ≥98% |
| Q | Q3 per-issue bench delta | n/m | 0 | 100% |
| C | C1 tokens per completed issue | n/m | 0 | ≤100k |
| C | C2 cost per completed issue | n/m | 0 | ≤0.20 |
| C | C3 idle overhead tokens | n/m | 0 | ≤10k |
Scores: U 3 · L 0 · I 0 · D 2 · overall 0

Summary counts: **15** sub-metrics measured (U1, U2, U3, U4, U5, U6, L1, L3, L4, L5, D1, D2, D3, D4, D5); **15** sub-metrics `n/m` (level `0`).

**Progress vs. 2026-11-16 baseline (`U0 L1 I1 D2`):**

- **Unsupervised (`U`: `0 → 3`)**: `U3` manual starts dropped `21 → 0` (level `5`), `U4` freeze self-recovery rose `62% → 100.0%` (level `4`), `U1` MTBI reached `120.1 h` (level `5`), and `U6` self-ledger coverage rose to `4/7` slices.
- **Self-Decision (`D`: `2 → 2`)**: `D4` rollback rate improved `2.2% → 0.0%` (level `5`) and `D5` loop-merged share reached `100.0%` (level `5`, up from `94.0%`).
- **Why `overall` remains `0`**: Under strict conjunction (`overall = min(U, L, I, D)`), `L = 0` (quiet idle queue at `47.9 h` and no `ss:self`-labelled self-originated merges in the 7-day window) and `I = 0` (unwired `I1`–`I5` runtime ledgers, all `n/m`) keep the overall score at `0`.

## 2. Historical snapshot (`460c8a7`, 2026-12-14)

Measured on **2026-12-14** against commit `460c8a7` (`Liyuk/roundtable-work`, legacy `release/roundtable-v0.2` era) using `rt-bench --summary --state-dir ~/.roundtable/projects/Liyuk__roundtable-work/state` (now `~/.solosteward/projects/<owner>__<repo>/state` in SoloSteward) after symlink fix `#1111` and the `#1111`–`#1116` batch merged. Every figure in this section comes verbatim from that live measurement, the corresponding project ledger snapshot, or verified repository and pull-request metadata.

Observed `rt-bench --summary` output on the live v2 project directory:

| Dim | Sub-metric | Current value | Level | Level-5 target |
|---|---|---|---|---|
| U | U1 MTBI | 120.5 h | 5 | ≥72 h |
| U | U2 longest streak | 120.5 h | 5 | ≥72 h |
| U | U3 manual starts | 0 | 5 | 0 |
| U | U4 freeze self-recovery | n/m | 0 | 100% |
| U | U5 lost stages | 0 | 5 | 0 |
| U | U6 self-ledger slices | 2/7 | 1 | 7/7 |
| L | L1 days with self merge | 0/7 | 0 | 7/7 |
| L | L2 self acceptance | n/m | 0 | ≥80% |
| L | L3 self share of merges | 0.0% | 0 | ≥40% |
| L | L4 external issues/day | 18.0 | 0 | ≤3/week |
| L | L5 idle hours | 47.5 h | 0 | ≤1 h |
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
| D | D5 loop-merged share | 85.5% | 2 | 100% |
| Q | Q1 rework/revert rate | n/m | 0 | ≤2% |
| Q | Q2 14-day survival | n/m | 0 | ≥98% |
| Q | Q3 per-issue bench delta | 100.0% | 4 | 100% |
| C | C1 tokens per completed issue | n/m | 0 | ≤100k |
| C | C2 cost per completed issue | n/m | 0 | ≤0.20 |
| C | C3 idle overhead tokens | n/m | 0 | ≤10k |

Scores: **U 1 · L 0 · I 0 · D 3 · overall 0**

Summary counts: **15** sub-metrics measured (U1, U2, U3, U5, U6, L1, L3, L4, L5, D1, D2, D3, D4, D5, Q3); **15** sub-metrics `n/m` (level `0`).

## 3. Live ledger snapshot at measurement time (2026-12-14)

Files present in the live v2 project directory at measurement time:

| File | Size | Notes |
|---|---|---|
| `state/bench.jsonl` | 2 rows | Benchmark snapshot events consumed by Q3 |
| `state/decisions.jsonl` | 5 rows | Decision / verdict resolution events |
| `state/interventions.jsonl` | 10 rows | Intervention and `source=self` ledger rows |
| `state/outcomes.jsonl` | 5 rows | Outcome events consumed by Q1/Q2 |
| `state/queue-snapshot.jsonl` | 694 rows | Queue snapshots consumed by L5 |
| `state/sched.log` | 180 lines | Scheduler start, cycle-gap, and stage-end records |
| `logs/runs.jsonl` | 259 rows | Run and token usage records used by `readRunsUsage` |
| `logs/supervisor.log` | 491 lines | Supervisor log |

Missing ledgers in the live project state directory at measurement time:

- `state/veto.jsonl`

## 4. What is measured (2026-12-14)

Fifteen of the 30 sub-metrics produced numeric values at `460c8a7`:

- **U1 MTBI — `120.5 h` (level `5`, target `>=72 h`).** Computed from `state/interventions.jsonl` after excluding `source=self` rows from counted interventions (`#1100` / `#1104`).
- **U2 longest streak — `120.5 h` (level `5`, target `>=72 h`).** Computed from `state/interventions.jsonl`.
- **U3 manual starts — `0` (level `5`, target `0`).** Computed from `state/sched.log`, preserving `by=unit|watchdog|manual` (`#1099` / `#1102`).
- **U5 lost stages — `0` (level `5`, target `0`).** Computed from `state/sched.log` stage-end records.
- **U6 self-ledger slices — `2/7` (level `1`, target `7/7`).** Computed from `state/interventions.jsonl`.
- **L1 days with self merge — `0/7` (level `0`, target `7/7`).** Read from GitHub via `scripts/rt-bench/github.mjs`. No 24 h slice in the window contained a merged PR closing a self-originated (`ss:self` / legacy `rt:self`, non-decomposition) issue.
- **L3 self share of merges — `0.0%` (level `0`, target `>=40%`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Zero merged non-revert loop PRs in the window closed a self-originated issue.
- **L4 external issues/day — `18.0` (level `0`, target `<=3/week`).** Read from GitHub via `scripts/rt-bench/github.mjs`. Issues created without `ss:self` / `ss:followup` (legacy `rt:self` / `rt:followup`) averaged 18.0 per day across the measurement window.
- **L5 idle hours — `47.5 h` (level `0`, target `<=1 h`).** Computed by `scripts/rt-bench/metrics-li.mjs` from `state/queue-snapshot.jsonl`.
- **D1 decision interventions — `0` (level `5`, target `0`).** Computed from `state/interventions.jsonl` / `state/decisions.jsonl`.
- **D2 longest owner wait — `3.6 h` (level `5`, target `<=4 h`).** Preserved across `source=self` filtering in `#1100` / `#1104`.
- **D3 self-settled — `100.0%` (level `5`, target `>=98%`).** Computed from `state/decisions.jsonl`.
- **D4 rollback rate — `0.0%` (level `5`, target `<=2%`).** Computed from GitHub / outcome records.
- **D5 loop-merged share — `85.5%` (level `2`, target `100%`).** Computed from GitHub PR records; improved from `81.0%` (level `1`) at `e6c113d`, raising overall `D` score from `2` to `3`.
- **Q3 per-issue bench delta — `100.0%` (level `4`, target `100%`).** Computed from `state/bench.jsonl` snapshots.

## 5. What is `n/m` and why (2026-12-14)

The other **15** sub-metrics are `n/m` (level `0`) under the rule in [autonomy-benchmark.md](autonomy-benchmark.md) section 2 that a missing or stale source is never scored as zero:

| Sub-metrics | Count | Why `n/m` at `460c8a7` |
|---|---|---|
| U4 | 1 | Freeze self-recovery has no qualifying freeze events in `state/sched.log` (zero denominator). |
| L2 | 1 | Zero closed self-originated issues in the window (zero denominator). |
| L6, L7, L8 | 3 | Owner-proposed self-originated cohort metrics; empty cohort / no self-originated issues meeting cohort rules. |
| I1, I2, I3, I4, I5 | 5 | Missing runtime sources (`deploys`, `handPatches`, `failures`, `issueActivity`, `changeEvals`, and `daily` rows). |
| Q1, Q2 | 2 | No qualifying rework/revert or 14-day survival denominator in the current measurement window. |
| C1, C2, C3 | 3 | Owner-proposed cost metrics; `logs/runs.jsonl` provides token counts, but no `cost` field or complete per-issue/idle usage coverage matching the C1–C3 reliability rules. |

`state/veto.jsonl` is also absent. Per [autonomy-benchmark.md](autonomy-benchmark.md) section 12, a missing veto ledger means no recorded veto events rather than an `n/m` sub-metric.

## 6. Relevant repository milestones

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
| #1109 | #1110 | `1b6a44b` | `2026-12-13T12:41:06Z` | `docs: update case-study.md with post-Neon-review rt-bench snapshot (e6c113d)` |
| #1112 | #1119 | `4f49bf9` | `2026-12-14T09:23:12Z` | `harness: add claude and codex command presets and example configs` |
| #1113 | #1118 | `0438967` | `2026-12-14T09:32:24Z` | `cli: add roundtable systemd-unit command for Linux 7x24 hosting` |
| #1111 | #1117 | `45d5b80` | `2026-12-14T09:43:28Z` | `rt-bench: resolve symlinks in CLI entry guard` |
| #1115 | #1121 | `c1ab1f3` | `2026-12-14T10:40:08Z` | `chore: add repository, homepage, bugs, and keywords metadata to package.json` |
| #1114 | #1120 | `f35f621` | `2026-12-14T10:48:01Z` | `docs: add CONTRIBUTING.md, SECURITY.md, and CODE_OF_CONDUCT.md for v2` |
| #1116 | #1122 | `460c8a7` | `2026-12-14T10:56:03Z` | `docs: upgrade README.md with badges, architecture diagram, quickstart, and comparison` |

## 7. Next step

Emitting the remaining ledger events (`state/veto.jsonl` and runtime sources for I1–I5 and C1–C3) is tracked in [#1055](https://github.com/Liyuk/roundtable-work/issues/1055).
