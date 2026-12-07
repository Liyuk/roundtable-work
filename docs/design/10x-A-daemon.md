# 10x-A: one crash-only resident daemon

Status: design only. Approach A. This document is the architecture and the implementation plan. It specifies one production process, `rtd`, supervised by launchd or systemd, with a durable per-issue journal, an explicit state machine, idempotent steps, and a reconciliation against GitHub on every start. At the end of the plan, `host/` is deleted.

Line counts are `wc -l` on the tree at `0295f4a`. Issue numbers are the repository's. Paths are repository paths.

## 1. Decision

The production loop is a single long-lived `rtd` process. It exits on a broken cycle, a missing workspace, or a cycle deadline. The supervisor starts it again. Every start rebuilds each issue's next step from GitHub, then replays only those journal keys GitHub does not already satisfy. Steps are idempotent. There is one checkout. The unit runs `runtime/rtd.mjs` from that checkout. There is no second directory of scripts, no tmux session, and no in-process "log the error and keep polling" loop.

`runtime/` already contains the libraries this process needs (inbox, timers, outbox, merge key, freeze ledger, recovery table, usage ledger, hygiene scan). They have not completed one real issue. The shipped handler (`examples/operator/handler.mjs`, 12 lines) returns exit code 1. The shipped providers (`examples/operator/providers.mjs`, 17 lines) throw on every method. The live loop is `host/`.

## 2. What fails today, and the mechanism

| Incident | Evidence | Mechanism in the current loop |
| --- | --- | --- |
| Branch pushed, pull request never opened | #808. Seven issues ended `rt:blocked` with a pushed branch and no pull request: #769, #728, #791, #754, #761, #771, #806. The open-PR change merged as #796 and the failures continued, because the live script copy predated `open_pr`. | Pull-request creation is a side path inside `host/rt-work.sh` (1,252 lines), reached only after a Chief `done`. A missing pull request is then counted as a gate failure. `runtime/lib/state.mjs` folds this into the non-resumable phase `finalizing`. |
| Stale copied scripts | #808. The loop home is a separate copy of `host/rt-sched.py`, `host/rt-work.sh`, `host/bin/`, and the policy files. #809 links that copy on idle cycles. | Two trees can disagree. A merged fix is not the running code. |
| Imports resolving outside the checkout, about 485 respawns | #808 comment. After a sync, scripts imported `runtime/lib` relative to the copy, which resolved outside the checkout. Chief wakes failed in seconds. The scheduler respawned the worker about 485 times. | `host/rt-sched.py` treats a fast failed wake as no progress and starts another worker. Nothing checks that imports resolve inside the checkout before a claim. |
| Reviewer timeout at 25 minutes | #808. Independent review timed out at 25 minutes with no output (exit 124), after one retry, and the issue was blocked. `host/policy.md` sets each sub-session to at most 25 minutes. `host/bin/rt-delegate` defaults `RT_DELEGATE_TIMEOUT` to 1,500 seconds. | A timeout is defined as "review unavailable", and the worker still ends the issue on `rt:blocked`, holding the conclusion on a human. |
| Deleted workspace, erroring idle for about two days | #687. During a gate-only run the workspace directory was deleted while the reviewer ran. The scheduler kept a deleted working directory and raised `FileNotFoundError` for about 43 hours. The process stayed alive, so a pid check looked healthy. | `host/rt-sched.py` now exits 3 when the workspace inode is gone (the #687 fix). The `cycle()` body still catches every exception, logs it, and continues. The only starter is `host/start-box.sh` (11 lines), which opens a tmux session. An exit has no supervisor to turn it into a restart. |
| Scheduler started only by tmux | `host/start-box.sh` runs `rt-sched.py` inside tmux. `host/status.sh` reports the tmux session. `deploy/systemd/user/rtd.service` is an uninstalled template and starts `rtd.mjs --loop` without the live switch. The launchd plist fixture uses `KeepAlive` true, which restarts every exit, including a configuration failure. | U3 counts every live start the unit or the watchdog did not make. With no unit, every start is manual. Benchmark: 21 in the 7-day window, 8 in the 72-hour window. |
| Merge checks about 105 minutes per round | Defaults in the host scripts. Test attempts are bounded by `(1 + RERUNS) × 900s + RERUNS × 300s`. `RERUNS` defaults to 1, so 35 minutes (`host/bin/rt-gate0`, 722 lines). The parity process then runs under a 900 second timeout, 15 minutes, and the site check's 300 second default sits inside that timeout (`host/bin/rt-gate0-parity`, 189 lines). The reviewer is 25 minutes (`host/bin/rt-delegate`, `RT_DELEGATE_TIMEOUT` 1,500). High-risk review is 20 minutes (`host/bin/rt-xcheck`, `RT_XCHECK_TIMEOUT` 1,200). Those legs sum to 95 minutes before the red-green rerun of new tests, which uses the same 15-minute test timeout per file. A round that hits the test rerun, parity, both reviews, and a short red-green check is the reported worst case of about 105 minutes for those three legs. The CI watch adds another 20 minutes (`RT_CI_TIMEOUT` 1,200) on the same worker, about 125 minutes of slot hold. | One worker holds its slot for the whole serial chain, including network waits. |
| Legacy verdict protocol | `lib/verdict.mjs` and the `VERDICT_LINE` expressions in `runtime/lib/reviewer-session.mjs` and `runtime/lib/classify.mjs` accept the English line `Verdict: pass`, `Verdict: reject`, or `Verdict: block`, and also a legacy non-English label and three legacy words. `docs/project-contracts.md` says new output must not write the legacy line, and that a later issue removes it. Fixtures, the pages demo, and host tests still emit it. | A parser that accepts two protocols will keep the old one alive. Writers and the parser have to change as separate behaviors. |

The host scheduler's catch-all is the structural opposite of a crash-only daemon: `host/rt-sched.py` logs `ERROR cycle failed` and polls again. `runtime/lib/daemon-loop.mjs` already rethrows a failed pass after writing a stopped heartbeat, and exits 77 (`EXIT_CYCLE_DEADLINE`) when a cycle exceeds its deadline. The production process never takes that path.

## 3. Baselines and targets

Measurement time T is 2026-11-16 19:36 UTC. The rolling window W is 131.6 hours, clipped to production start 2026-11-11 08:00 UTC. W72 is the last 72 hours of that window. Figures are from `docs/autonomy-benchmark.md` unless a later issue is named. Effective time follows that document: host-freeze and recorded pause are excluded, and idle with nothing claimable does not extend a zero-intervention streak.

### 3.1 The 72-hour exit gate

This is the gate the daemon is built to pass. It is #414's five conditions, plus the two conditions named for this design: zero leaks and zero unhealed red CI.

| Condition | Baseline | Target |
| --- | --- | --- |
| Counted interventions in the 72-hour effective window | Fail. At least 26 timestamped rows in W72. U1 MTBI is 2.2 h over W (level 1). U2 longest streak is 9.9 h (level 1). | 0. Level-5 U1 and U2 are at least 72 h. 72 / 2.2 is 33 times the measured MTBI. |
| Non-revert merges by the loop | Pass. 137 in W72. | At least 6. Reverts subtract, and a revert pull request is not work. |
| Self-sourced issue closed by a non-revert merge | Fail. 0 in W72. Over W, L1 is 2/7 days and L2 is 24% (13/54). | At least 1. A decomposition child is not self-sourced. |
| Unhealed stall | Not measurable. No freeze ledger on the host loop. 8 manual starts in W72. U4 self-recovery 18/29 = 62%. #687 then ran about 43 hours of errors while the pid looked healthy. | Every stall is followed by a supervisor restart and a new heartbeat within 60 minutes. A `restart-exhausted` row fails the gate. A host-freeze (wall advanced, monotonic clock did not) is excluded, as the benchmark requires. |
| `self` ledger row in every 24-hour slice | Fail. U6 is not measurable. The host loop writes none. | At least one `source:self` row in each slice. |
| Leaks | The veto ledger is absent, which the benchmark scores as no veto rows. The host worker scans some comment text with `rt-gate0 --scan-text`. `runtime/lib/hygiene.mjs` (151 lines) is a separate scanner and is not that path. | Zero `host-leak` and zero `secret-leak` rows in the window. A delivered body that the scanner would have flagged fails the gate. |
| Unhealed red CI on the default branch | The repeat-failure table records `main-red hold` 8 times. D4 is 4/184 = 2.2% (four revert pull requests). | No 60-minute slice in which the default branch is red and no revert step is in progress. A green default branch, or a merged revert of the breaking commit, heals it. |

Dimension scores at T: U 0, L 1, I 1, D 2, overall 0. Level 5 on a dimension requires every sub-metric at 5. The exit gate is the unsupervised bar. The same process has to move L, I, and D, because an overall score is the minimum of the four.

### 3.2 The four efficiency metrics

#645 states merges per effective hour. The other three are the benchmark and `host/bin/rt-kpi` (297 lines). `rt-kpi`'s shipped field map yields no pull-request rows, so its first-pass, throughput, token, and waste figures stay null in tests. The numbers below are the ones that exist.

| Metric | Definition used here | Baseline | Floor that must already hold | 10× target |
| --- | --- | --- | --- | --- |
| Merges per uptime hour | Non-revert loop merges divided by effective awake hours. Same quantity as #645 "merges per effective hour". (`rt-kpi` `effective_throughput` is merges per effective day, `|M| / (EH / 24)`, and is a different scale.) | 3.0 for 11-13 through 11-19; 1.45 for 11-20 through 11-22; 0 on 11-21, with 17 open `rt:go` issues and 0 claimable for 2.4 awake hours (#645). | #645: at least 1.5 on every awake day that has an `rt:go` backlog, and no awake day with 0 merges while that backlog is non-empty. | 14.5 per effective hour, ten times the 1.45 recent baseline. |
| First-pass merge rate | Benchmark I5: merged pull requests with gate evidence and no gate failure or rework, over merged pull requests with gate evidence. The strict rate this design will publish also excludes a lenient waive and a counted intervention, matching the spirit of `first_pass_merge_rate` in `rt-kpi` (reverted pull requests out of the numerator, null when the cohort is empty). | I5 is 186/188 = 0.989 over Pacific days 11-11 through 11-15 (level 5). 13 merged pull requests had no gate evidence and are outside the cohort. The strict rate is unmeasured, because lenient mode (`RT_LENIENT=1` in `host/policy.md`) can merge after the review budget and still look green. | I5 stays at least 0.95 with n at least 20. A window that falls below that stops the ramp. | Strict miss rate ten times lower than 2/188: at most 0.106% misses, so the strict rate is at least 0.9989, once a window of at least 20 strict merges exists. |
| Tokens per completed issue | Benchmark C1. Sum of input plus output tokens on usage rows of issues closed by a non-revert pull request merged in the window, divided by the number of those issues. A missing or unparseable row makes the metric not measurable. It is never stored as zero. | Not measurable. C1 has no source. The only corpus is in `docs/cases/2026-11-roundtable-self-loop.md`: 93 Chief wakes, 85 completed turns, 414.7 million input tokens (404.4 million cache hits, 97.5%) and 2.0 million output tokens. pi and haiku wakes recorded nothing. That corpus is not a per-issue rate. | C1 level 5 is at most 100,000 tokens per completed issue, cohort at least 20. The level-0 line is above 2,000,000. 2,000,000 / 100,000 is 20 times. | At most 100,000 per completed issue. That is the level-5 line, and it is 20 times under the level-0 line of more than 2,000,000. No measured per-issue baseline exists, so this cell is not a measured rate divided by ten. The first measurable window is what a later ten-times claim would use. Sections 6 and 7 are what make 100,000 reachable. |
| Waste rate | `rt-kpi` `waste_rate`: tokens on reverted pull requests, on blocked issues that did not merge, and on revert-helper rows, divided by those tokens plus tokens on merged issues. Null when the denominator is 0. | Not measured. No production window is in the tree, and the shipped field map leaves `blocked_issues` unmapped so the rate is partial. Related quantities, not the rate: 51 fail verdicts and 38 fix rounds in the November case; 54 Gate 2 follow-up issues of which 38 were closed not-planned; 14 reviewer runs with no verdict; about 485 respawns on #808. | Publish the rate every day once usage rows exist. A day with a null rate is a failed measurement, not a zero. | At most 0.05 of tokens in a window of at least 20 completed issues. No measured rate exists to divide by ten. After the first measured window, the target becomes the lower of 0.05 and one tenth of that measured rate. |

Capacity check for 14.5 merges per hour. After the series-key fix, average concurrency in the November case was 3.54 against a cap of 8. The historical cap cited by the architecture is 6 to 8. Today's same-worker hold is about 125 minutes (section 2), which is at most about 0.48 merges an hour per worker; six workers in that hold stay under 3 an hour. Section 6 splits the hold into an implementation hold (one haiku turn plus at most 180 seconds of local gate) and a review hold (capped at 25 minutes, and skipped when the tree already has a pass). CI holds nothing. Reaching 14.5 from a cap of 6 requires those two holds together to stay at or under about 25 minutes per merge, because 6 × 60 / 25 = 14.4. A review that burns the full 25 minutes on every issue misses 14.5 and still clears the #645 floor of 1.5.

### 3.3 Other #645 rows the same machine has to clear

These are #645's published targets. They are floors, not extra ten-times numbers.

| Metric | Baseline | Target |
| --- | --- | --- |
| Idle-with-backlog dwell | About 3 days. On 11-21 the leaf #562 was verified complete with no pull request, the re-check handled only parents that had a children file, and 17 `rt:go` issues waited behind it. | Diagnosis within 30 effective minutes. Auto-resolved or escalated within 2 effective hours. |
| Internal-block dwell | About 11 effective hours for #598, on "gate pipeline re-entered too many times", while pull request #617 was green. | No owner wait for an internal reason. Retry within 1 effective hour. Alert if still blocked at 2. |
| Owner wait with no pull request | Unbounded (#562). | Alert after 4 effective hours. None older than 24 effective hours. |
| Silent terminal issues | At least 1 (#177). | 0. |
| Skipped cycles from a GitHub read error | About 1 a day (10 in the #645 window). | At most 0.1 a day. Orphan recovery, sweeps, and default-branch health still run on a partial read. |
| Unparsed decision rate | 34 events. | At most 1% of wakes. A format variant appends a deterministic fallback and spends no block. |
| Deploy drift | Live scripts differed from `host/` on the default branch. | The running commit is the default-branch commit, or the heartbeat names the differing files and raises one stall alert. |

## 4. Target architecture

### 4.1 Components

```mermaid
flowchart LR
  SUP["launchd or systemd"] --> WRAP["in-repo run wrapper"]
  WRAP --> RTD["rtd --loop --live"]
  RTD --> DOC["doctor: imports, workspace, version pin"]
  RTD --> REC["reconcile on start"]
  GH["GitHub issues, pull requests, checks"] --> REC
  REC --> MACH["pure next-step function"]
  J["step journal"] --> MACH
  MACH --> STEP["one idempotent step"]
  STEP --> POOL["worker pool"]
  POOL --> PI["pi: haiku or Opus"]
  STEP --> OB["outbox"]
  OB --> GH
  RTD --> HB["heartbeat, freeze ledger, usage, veto, self ledger"]
  WD["watchdog timer"] --> HB
  WD --> SUP
```

| Component | Responsibility | Lives in |
| --- | --- | --- |
| Supervisor | Starts the process at boot and after a restartable exit. Stays down after a doctor failure. Allows 5 starts in an hour. The sixth is refused, and the watchdog writes one `restart-exhausted` row. | launchd LaunchAgent, or the systemd user unit rendered by `rtd install` (`scripts/install.mjs`, 189 lines; templates under `deploy/systemd/user/`). |
| Run wrapper | Maps child exit codes onto the supervisor contract in section 4.3. The unit's program is this wrapper, and the wrapper's program is `node runtime/rtd.mjs` from the checkout. | `bin/rtd` (348 lines) grows the exit map. The wrapper is in the checkout. |
| `rtd` | One resident process. Startup doctor, process lock, reconcile, then the cycle: heartbeat, gap classification, timers, inbox, at most one step per admitted issue, outbox flush, bounded wait. | `runtime/rtd.mjs` (1,372 lines) and `runtime/lib/daemon-loop.mjs` (194 lines). |
| Doctor | Resolves every runtime import from the checkout root. A resolution outside the checkout, a missing workspace, a version-pin miss, or a missing handler export exits before any claim. | `scripts/doctor.mjs` (126 lines) plus a checkout-confinement check. `runtime/lib/version-pin.mjs` already refuses a pin miss. |
| Reconciler | On every start, and on each cycle for issues whose GitHub facts changed, derives the next step. | New pure module, called from `rtd.mjs`. `runtime/lib/reconcile.mjs` (44 lines) already returns one terminal action; the new function covers the whole state set. |
| Step journal | Append-only record of step keys, budgets, and `self` rows. | `.roundtable/state/steps/<issue>.jsonl` under the workspace state directory. |
| Issue machine | Pure function from GitHub facts plus journal to one next step. | New module. The phase list in `runtime/lib/state.mjs` (418 lines) changes to the states in section 4.2. |
| Worker pool | Child processes, one step each, sandboxed. The slot is released when the step's next wait is a timer or a GitHub event. Cap from `effectiveCap` and the resource governor, already in the daemon cycle. | `runtime/lib/workers.mjs` (144 lines), `runtime/lib/harness.mjs` (254 lines), sandbox behavior ported from `host/bin/rt-sandbox` (63 lines). |
| Outbox | The only path for comments, labels, and merge calls. | `runtime/lib/outbox.mjs` (126 lines), `runtime/lib/outbox-github.mjs`. |
| Watchdog | A second unit. Reads the heartbeat and the freeze ledger. Restarts the daemon unit when the heartbeat is older than three polls and the gap is not a host-freeze. | `scripts/rtd-watchdog.mjs` (146 lines) and `deploy/systemd/user/rtd-watchdog.timer`. |
| Bench writer | Appends the events in `docs/autonomy-benchmark.md` section 9 so `scripts/rt-bench.mjs` (180 lines) can score the gate. The daemon writes them. It does not score itself. | Existing ledger modules (`interventions.mjs` 82, `usage-ledger.mjs` 76, `liveness.mjs` 63) plus the step journal. |

The inbox, timers, action journal, and autonomy tiers stay. They answer a different question from the step machine. The action journal (`.roundtable/state/actions.jsonl`, `runtime/lib/action-journal.mjs`, 175 lines) records owner-visible actions and their revert recipes. The step journal records where an issue is in the machine. A merge writes both: a step key `merge:<head>` and an action record.

GitHub is the source of truth for whether an issue is open, which labels it carries, whether a pull request exists, its head and tree, check conclusions, a review comment bound to that tree, and whether the pull request merged. The journal is the source of truth for step keys, attempt counters, and `self` rows. On a conflict, the GitHub fact wins and a `reconcile` row records the correction. An unpushed commit is invisible to GitHub. If the worktree still has it, the push step runs. If the worktree is gone and the remote branch does not have it, the issue is `implementing` again and the attempt counter in the journal stands.

### 4.2 State model

`runtime/lib/state.mjs` today lists four phases, `developing`, `testing`, `reviewing`, `finalizing`, and marks `finalizing` non-resumable. Pull-request creation, review, CI, and merge share that one phase. The machine below replaces those four names. `runtime/lib/queue.mjs` terminal states (`done`, `stop`, `out-of-scope`, `cancelled`, `failed`, `blocked`, `waiting_person`, `interrupted`) stay as the names a queue file may carry; each one maps to a single state below so a silent terminal cannot sit unlabeled.

States:

| State | Meaning | Slot |
| --- | --- | --- |
| `admitted` | Open, eligible, dependencies met, not claimed. | free |
| `planning` | Opus plan or decomposition. Skipped when the admission size and the decompose triggers do not fire. | held |
| `implementing` | haiku via pi, one attempt. | held |
| `gating` | Budgeted local gate, bound to the tree. | held, at most 180 seconds |
| `pushed` | Remote branch contains the head. | free once the push call has returned |
| `pr-open` | A pull request number is bound to that branch and head. | free |
| `reviewing` | haiku reviewer, separate process, bound to the tree. | held, at most 25 minutes |
| `awaiting-review` | Reviewer timed out or was unavailable. One timer. | free |
| `awaiting-ci` | Required checks pending. | free |
| `high-risk` | Opus read-only review. Runs during `awaiting-ci` when the trigger set matches. | held only for that process |
| `merging` | Squash through the existing merge entry point. | held for the API call |
| `merged` | GitHub reports the pull request merged at this head. | free |
| `closing` | Issue close in progress. | free after the API call |
| `closed` | GitHub reports the issue closed with acceptance evidence. | free |
| `waiting` | Quota, provider, or a due timer. | free |
| `blocked-internal` | Internal cause, retry timer armed. | free |
| `ask` | A closed red-line category only. | free |
| `held` | Owner hold, or a dependency that is not yet closed. | free |
| `abandoned` | Stop, out of scope, or cancelled, with a journal reason. | free |

One cycle runs at most one step of one issue. The pure function returns that step or `wait`.

Legal steps and their keys:

| From | Step | Key | To, when the external fact exists |
| --- | --- | --- | --- |
| `admitted` | `claim` | `claim:<issue>:<epoch>` | `planning` or `implementing` |
| `planning` | `plan` | `plan:<issue>:<body-hash>` | `implementing`, or `held` when children were filed |
| `implementing` | `commit-and-push` | `push:<branch>:<tree>` | `pushed` |
| `pushed` | `ensure-pr` | `ensure-pr:<branch>:<head>` | `pr-open` |
| `pr-open` | `local-gate` | `gate0:<tree>` | `gating` |
| `gating` | local-gate pass | `gate0:<tree>` | `reviewing` |
| `gating` | local-gate fail | `gate0:<tree>` | `implementing` while the fix budget remains, otherwise `blocked-internal` |
| `reviewing` | `review` pass | `review:<tree>` | `awaiting-ci` |
| `reviewing` | `review` reject | `review:<tree>` | `implementing` while the fix budget remains, otherwise `blocked-internal` |
| `reviewing` | `review` block | `review:<tree>` | `blocked-internal` |
| `reviewing` | `review-timeout` | `review-timeout:<tree>:<n>` | `awaiting-review` |
| `awaiting-review` | `review` | `review:<tree>` | `reviewing` when the timer fires |
| `awaiting-ci` | `high-risk` | `high-risk:<tree>` | stays `awaiting-ci`; the record is attached and does not merge by itself |
| `awaiting-ci` | `merge` | `merge:<head>` | `merging`, then `merged` when GitHub reports the squash |
| `merged` | `close` | `close:<issue>:<head>` | `closing`, then `closed` |
| `admitted` or `held` | `close` | `close:<issue>:no-pr` | `closing`, then `closed`, when the issue is verified complete and needs no pull request |
| `blocked-internal` | `retry` | `retry:<issue>:<cause>:<n>` | the state the cause interrupted |
| any non-terminal | `reconcile` | `reconcile:<issue>:<github-updated>` | the state GitHub implies |

A result row that repeats the step's key is the completion of that step, not a second run. The key is written `done` only when the result is recorded. A key already `done`, whose external fact is still true, returns `wait`. A key with `status: started` and no `done` is run again. The effect checks the external fact first: `ensure-pr` adopts an existing pull request for the branch; `merge` returns when that head is already on the default branch; `close` returns when the issue is already closed.

`ensure-pr` is the #808 step. The gate does not run until a pull request number exists. A missing pull request is this step's unfinished key, and it is never a gate failure.

A verified-complete issue that needs no pull request takes `close` directly from `admitted` or `held`. Dependents re-derive on the next cycle. That is the #562 deadlock: the leaf closes, and the issues that named it become claimable. A red default branch does not turn that leaf into `ask`.

Attempt counters persist only in the journal file. A deleted workspace takes that file with it. GitHub facts still produce the next step. The counters are then rebuilt from GitHub evidence: one review comment bound to the tree counts as one review, and a missing comment counts as zero attempts. The rebuild does not invent attempts the evidence does not show.

### 4.3 Failure handling

Exit codes are a closed set:

| Code | Meaning | Wrapper exits | Supervisor |
| --- | --- | --- | --- |
| 0 | Clean stop, or this process lost the lock to a live daemon. | 0 | stays down |
| 1 | Uncaught exception in the cycle. | 1 | restarts |
| 2 | Doctor failure: import outside the checkout, missing handler, bad routing, version pin. | 0, after one alert | stays down |
| 3 | Workspace missing or its inode changed. | 1 | restarts into a fresh reconcile |
| 77 | Cycle deadline. Already `EXIT_CYCLE_DEADLINE`. | 1 | restarts |

The wrapper is what makes launchd and systemd agree. launchd `KeepAlive` with `SuccessfulExit` false restarts any non-zero status, including 2. The wrapper turns 2 into 0 after a single outbox alert, and turns 1, 3, and 77 into 1. systemd uses `Restart=on-failure`, `RestartSec=30`, `StartLimitIntervalSec=3600`, `StartLimitBurst=5`. launchd uses `SuccessfulExit` false and `ThrottleInterval` 30. The unit may start 5 times in an hour. The sixth start does not spawn, and the watchdog writes `restart-exhausted`. That cap is what keeps a fast failure from becoming another 485 respawns at the supervisor layer.

The cycle does not catch and continue. A throw exits 1. A missing workspace exits 3 on the line that notices it, which is the first line of the cycle as well as startup. A GitHub read error does not exit. The cycle heartbeats, runs orphan recovery and default-branch health from the last complete snapshot, and claims nothing new when that snapshot is older than one poll. That is the #645 partial-read rule, and it is fail-closed on new claims.

| Failure | Detection | Next step | Spends the fix budget |
| --- | --- | --- | --- |
| Workspace gone | inode or directory missing | exit 3 | no |
| Import outside the checkout | doctor, before claim | exit 2, one alert | no |
| Identical step failure, 1st and 2nd | same signature and issue | timer, doubling from 1 minute, slot free | no |
| Identical step failure, 3rd in 24 h | journal count | one self issue, fingerprint `fail:<signature>`, no further spawn for that signature until its timer | no |
| Reviewer exit 124 or empty output | child status | `awaiting-review`, one retry timer, `rt:blocked` absent | no |
| Reviewer `Verdict: reject` | parser, tree still current | `implementing` if the fix budget remains, else `blocked-internal` with a timer | yes |
| Reviewer `Verdict: block` | parser, tree still current | `blocked-internal` with a timer; the next retry is a new review, not a new implementation | no |
| Quota, 402, 429 | existing classifier | `waiting` and a due timer | no |
| Required check red | checks API | one fix round, then `blocked-internal` | yes |
| Required check pending | checks API | `awaiting-ci`, slot free | no |
| Default branch red | `mainStatus` | pause claims and merges; one revert key; the existing `recoverRedMain` path | no |
| Host-freeze | wall advanced, monotonic did not | freeze-ledger row; cap may drop; stall math skips the interval | no |
| Scheduler stall | both clocks advanced, or the watchdog | exit 77 if inside the cycle; the unit restarts | no |
| Hygiene hit on an outbound body | `scanHygiene` before enqueue | dead-letter, one veto row, one self issue; the body is not retried. A finding kind of `home-path`, `private-hostname`, `denylisted-name`, or an address maps to veto kind `host-leak`. A finding kind of `credential` maps to `secret-leak`. | no |
| Child attempts to remove the state directory | sandbox denial | step result `sandbox-denied`; directory still present | no |

Infrastructure recovery is the table. The model is not asked what to do about an import path, a timeout, or a missing directory.

Red lines that may enter `ask` are the closed set already in the policy: credentials, destructive operations, scope change, direction change, and safety-file merge approval when the approver is the owner. Every other block is `blocked-internal` and retries. A decision text that does not parse takes the deterministic fallback in `runtime/lib/decisions.mjs` and is counted in the unparsed-decision metric. It does not enter `ask`.

### 4.4 Observability

Every automatic transition appends a `self` row (`source:self`, category, issue, step key, reason) so U6 is measurable. The benchmark's event list is the schema: intervention, freeze, sched-start (`by: unit` or `by: watchdog`), stage-end, merge, issue-filed, issue-closed, queue snapshot, deploy, failure, change-eval, usage, wait, decision, and the veto row. Timestamps are UTC. Text fields go through the hygiene scan.

`rtd status` prints, from files: the state and the last step key of each open issue, the GitHub head it is bound to, the running commit, the default-branch commit, heartbeat age, restart count in the last hour, and the drift list. The drift list is empty when those two commits are equal. When they differ, it names repository paths and contains no absolute path.

A sched-start row written by the unit or the watchdog is `self`. A start with no such row is a manual start and counts in U3. During the 72-hour window the operator does not start the process by hand.

The running commit is recorded on each heartbeat. I1 (pull-request-shipped runtime changes) becomes measurable because the process that runs is the checkout a merged pull request advanced. I2 (hand patches) goes to zero because there is no out-of-tree script to patch. A patch on a running checkout is a commit, and the drift list shows it until it is pushed and fast-forwarded, which is a pull request, not a hand patch.

## 5. Why each target moves

| Target | Mechanism |
| --- | --- |
| 0 counted interventions over 72 effective hours | The unit and the watchdog are the only starters, so a restart is `self`. Doctor failures stay down instead of paging a human. Internal blocks retry. The only `ask` states are the red lines. Cutover itself is an owner action and starts the clock; the clock does not include the migration. |
| At least 6 non-revert merges | Slot-free CI and review waits, so a cap of 6 spends its time in implementation. The #562 shape closes the leaf and releases dependents, so a backlog cannot sit at 0 claimable. |
| At least 1 self-sourced close | The third identical failure files one issue with evidence, a fingerprint, and a `Bench:` line, under the existing daily cap of 3 and open cap of 5. The idle scan labels it `rt:go` only when that evidence is present (`docs/idle-sourcing.md`). |
| No unhealed stall | Exit 1, 3, and 77 restart. The watchdog restarts a stale heartbeat. The sixth start in an hour does not spawn and writes `restart-exhausted`, which fails the gate visibly instead of looping. Host-freeze is ledgered and excluded. |
| `self` row every 24 hours | Every automatic step appends one, including the idle reconcile that finds nothing to do. A quiet day still has the row. |
| Zero leaks | The outbox is the only write path, and `scanHygiene` runs before enqueue. A hit is dead-lettered and vetoed. |
| Zero unhealed red CI | A red default branch pauses claims and has one revert key. The gate fails while a 60-minute slice stays red with no revert in progress. |
| 14.5 merges per effective hour | Section 6. The implementation hold is one haiku turn plus at most 180 seconds of local gate. CI does not hold a slot. Review holds a slot only while its process runs, capped at 25 minutes, and a passing tree is not reviewed again. Reaching 14.5 from a cap of 6 requires that implementation hold plus review hold stay at or under about 25 minutes per merge (6 × 60 / 25 = 14.4). The #645 floor (1.5, and no zero day) is the early bar. A review that runs to its 25-minute cap on every issue misses 14.5 and still clears 1.5. |
| Strict first-pass at least 0.9989 | Gate 1 stays a separate process with an acceptance-only prompt. A reject spends the fix budget and is a miss. A lenient waive is a miss, so the rate cannot be inflated by merging anyway. High-risk findings stay on Opus. A window under the I5 floor of 0.95 stops raising the worker cap. |
| At most 100,000 tokens per completed issue | Implementation and ordinary review are haiku. Opus runs only for planning and the hard-bug roles in section 7. A tree is reviewed once per `review:<tree>` key. A fast failure backs off instead of respawning. Usage rows exist for pi and Opus, including failures, so C1 can leave "not measurable". |
| Waste rate at most 0.05 | The same backoff, the same once-per-tree review, no Gate 2 follow-up issue for an out-of-scope or low finding (the policy already says this; the machine enforces it by having no such step), and a revert counted as waste by the `rt-kpi` formula. |
| I1 100%, I2 0 | The running process is the checkout. A runtime change counts when the heartbeat's commit contains it. There is no script copy to hand-patch. |
| I3 100% of signatures that repeat 3 times | One self issue per signature, updated in place, within 24 hours of the third hit. |
| U3 0 | No tmux starter. `roundtable run` enables the unit. A second start exits 0. |
| D1 0, D3 at least 98% | Red-line `ask` only. The decider path stays for scope and direction, and a non-red-line timeout takes the recommendation already stored on the card (`runtime/lib/reconcile.mjs` does this for terminal asks). |
| D4 at most 2% | The merge key and the red-main pause stay. Faster merges do not skip required checks. |
| Unparsed decisions at most 1% | One re-ask, then the deterministic fallback. The English verdict issue removes a second protocol that today parses as a different shape. |

## 6. Merge-check design

The current round is serial inside one worker. At the defaults the local leg is 50 minutes (35 minutes of test attempts plus the 15-minute parity cap; the site check sits inside that cap). The reviewer is 25 minutes and the high-risk reviewer is 20 minutes, so those three legs are 95 minutes before red-green and about 105 minutes with one short red-green check. The CI watch adds 20 minutes on the same worker, about 125 minutes of slot hold. The machine splits that chain.

**Local gate.** Bound to the tree, key `gate0:<tree>`. When the pull request has required checks, the local command list is the deterministic scans only: privacy scan, safety-static, frozen-contract count, the red-green check for a new test file, and the test files the diff names. The full suite stays on CI. The step's wall budget is 180 seconds, shared by every command in the list, including red-green. A timeout ends the step, frees the slot, and arms a timer. That attempt does not merge. When the pull request has no required checks, the local gate runs the full suite once under the same 180-second budget and a pass is recorded as `local-suite`. With no required checks and no recorded `local-suite` pass, the merge step is refused. An absent CI configuration cannot become a silent skip.

**Ordinary review.** Separate OS process, haiku via pi, prompt from `buildReviewerPrompt` in `runtime/lib/reviewer-session.mjs`. The first line is `Verdict: pass`, `Verdict: reject`, or `Verdict: block`. The prompt already forbids the reviewer from running tests. The verdict binds to the tree. A later commit invalidates it. Exit 124, a signal, or an empty first line moves the issue to `awaiting-review` and arms one timer. The fix budget is unchanged. A second timeout files nothing by itself; the third identical signature uses the failure rule and files one self issue. `rt:blocked` is not applied.

**High-risk review.** The trigger set already in `runtime/lib/gate2-triggers.mjs` and `runtime/lib/security-triggers.mjs`. Opus, read-only sandbox, key `high-risk:<tree>`. It is admitted while the issue is `awaiting-ci`. It does not precede the CI wait and it does not hold the implementation slot. An in-scope high or critical finding with a concrete trigger fails the merge. Anything else is one pull-request comment and no new issue.

**CI.** `awaiting-ci` stores the head and releases the worker. A check-suite event, or a timer at the poll interval, re-derives the step. `gh pr checks --watch` is not a step. Pending checks are `wait`. A green required set plus a passing review bound to that head plus a passing or skipped high-risk record is the only input that returns `merge`.

**Merge.** `runtime/lib/merge.mjs` (94 lines) stays the only squash. The key remains `merge:<head>`. The entry point still requires the gate record's issue, head, and tree to match the live pull request. A replay of the same head performs no second squash. Safety-file paths still require the recorded approval. The tier function (`runtime/lib/autonomy.mjs`) still runs before the squash; this design passes `tierOf`, which `rtd.mjs` does not pass today, so a high-risk or safety-file change stays `approve-first` and an ordinary green change proceeds.

**Default branch.** Each cycle reads main status. Red pauses new claims and new merges and ensures one revert key, using `recoverRedMain` in `runtime/lib/gates.mjs`. A dangling import after the revert refuses the revert with the existing `blocked-dangling` result and raises one alert. Claims resume when the default branch is green.

The implementation hold is one haiku turn plus at most 180 seconds of local gate. The review hold is the reviewer process, capped at 25 minutes, and it is a separate step. CI and the awaiting-review timer hold no slot. High-risk review overlaps CI. That split is the capacity argument in section 3.2: 14.5 merges an hour from a cap of 6 needs the two holds together to stay at or under about 25 minutes, against today's about 125 minutes of same-worker hold.

## 7. Worker and model routing

Implementation is haiku, dispatched through the pi harness. Design and hard bugs are Opus, dispatched through the same pi harness by default, so there is one process contract, one sandbox, and one usage parser. A deployment whose pi cannot serve Opus sets the design-role harness to the harness that can. Startup refuses a design role whose model id is a haiku id, and refuses an implementation role whose model id is an Opus id.

| Work | Role | Model class | Harness |
| --- | --- | --- | --- |
| Implementation, ordinary fix, ordinary Gate 1 review | `developer`, `fixer`, `reviewer` | haiku | pi |
| Plan, decomposition, research, self-issue text | `chief`, `researcher` | Opus | pi |
| Fix round after the ordinary fix budget, safety-file judgment, high-risk review, exploitability | `fixer` with the hard-bug override, `verifier`, `security` | Opus | pi |

This replaces the standing map in `docs/17-model-routing.md`, which binds the design family to a Sonnet-class model and the execution family, including the reviewer, to haiku, while `validateRouting` still requires the reviewer tier to be `strong`. For this design the ordinary reviewer is haiku and the tier rule that forces `strong` on that role is removed. High-risk and safety stay Opus, which is the stronger model on the work that can fail the gate by itself.

`createModelRouter` in `runtime/lib/routing.mjs` (158 lines) refuses any allowed model id containing `haiku`. That guard is limited to design roles. Execution roles require a haiku id. Prompts name no model id. The routing facts block, already appended by `renderRolePrompt`, is the only place a run learns its model.

Children get no GitHub credential environment. Writes go through the outbox. The sandbox gives the state directory to the child as read-only, and gives a writer role a writable worktree only. A read-only role (reviewer, high-risk, verifier, security) gets a read-only worktree. This is the #687 constraint: a reviewer shell cannot delete the workspace. The worktree lives outside the state directory so a child working directory is not the directory the daemon reads on the next cycle.

Budgets, unchanged in meaning, stored in the journal: at most 4 implementation wakes per issue, at most 2 ordinary fix rounds, at most 1 Opus fix round, at most 1 exploitability judgment, reviewer timeouts not counted as fix rounds. A quota error spends none of these.

## 8. What to delete, what to keep

### 8.1 Delete when the cutover issue's recorded merge exists

These files are the production loop, the copy layer, or the tmux starter. Their behaviors that the machine still needs are ported by earlier issues. The deletion issue removes the files and does not change runtime behavior in the same pull request.

| Path | Lines | Why it goes |
| --- | --- | --- |
| `host/rt-sched.py` | 1,443 | The poll loop, the catch-all, the claim rules. Replaced by the daemon cycle plus the pure machine. |
| `host/rt-work.sh` | 1,252 | The per-issue wake loop and the serial gates. Replaced by one step per cycle. |
| `host/rt-loop.sh` | 66 | Older wake loop. |
| `host/start-box.sh` | 11 | tmux starter. |
| `host/status.sh` | 52 | tmux status. `rtd status` replaces it. |
| `host/link-home.sh` | 26 | Keeps a second script tree. The unit runs the checkout. |
| `host/drift.py` | 54 | Compares live copies with `host/`. Drift becomes commit identity. |
| `host/idle_source.py` | 56 | Idle scan. The rules move into the daemon cycle; `docs/idle-sourcing.md` stays the contract. |
| `host/trace.py` | 21 | Host-log helper. |
| `host/outbox-bridge.mjs` | 142 | Host outbox shim. The runtime outbox is the only writer. |
| `host/policy.md` | 67 | Budgets and merge rules. The ones that remain are in the runtime modules named above and in `docs/project-contracts.md`. |
| `host/chief-prompt.md` | 71 | Host chief prompt. Role prompts in the skill package are the writer. |
| `host/README-v2.md` | 114 | Documents the host loop. |
| `host/config.env.example` | 89 | Host environment. Routing is the JSON table. |
| `host/deploy` | 99 | Deploys a versioned copy of the host scripts. |
| `host/bin/` wrappers | 1,427 across the files not in the port list below | Shell entrypoints for the host worker (`rt-agent` 199, `rt-delegate` 98, `rt-xcheck` 97, `rt-decide` 63, `rt-stage-run` 44, and the smaller shims). |
| `host/test/` | 4,957 | Tests of the deleted scripts. Rewritten tests live under `test/runtime/` and land with the behavior they cover, not with the deletion. |

Host production files outside `host/test/` are 8,753 lines. With the tests, `host/` is 13,710 lines.

### 8.2 Port the behavior, then delete the file

| Path | Lines | Behavior the daemon keeps | Lands in |
| --- | --- | --- | --- |
| `host/bin/rt-gate0` | 722 | Privacy, safety-static, frozen contracts, flaky-test handling. The full suite runs only as the no-CI local suite, under the 180-second budget. | A runtime module called by the `gating` step. The shell script is deleted with `host/`. |
| `host/bin/rt-gate0-parity` | 189 | Portability and site checks. | Same module, still budgeted. |
| `host/bin/rt-merge` | 181 | Last-moment re-checks: open, not draft, mergeable, checks green, `Closes #n`, gate comment bound to the head. | `runtime/lib/merge.mjs`, which already binds issue, head, and tree. The extra predicates move there. |
| `host/bin/rt-kpi` | 297 | The seven KPI formulas, including first-pass, tokens per merged issue, and waste rate. | `scripts/rt-bench.mjs` gains these formulas so the daily snapshot publishes them. |
| `host/bin/rt-metrics` | 1,398 | Effective-time helpers the benchmark still uses. | Keep the functions the bench calls; delete the host CLI. |
| `host/bin/rt-metrics-report` | 294 | Report text. | The bench snapshot is the report. |
| `host/bin/rt-sandbox` | 63 | Mount isolation. State directory read-only. Worktree is the only writable tree for a writer role. | The worker spawn path in `runtime/lib/harness.mjs`. |
| `host/bin/rt-risk` | 19 | High-risk path and size triggers. | `runtime/lib/gate2-triggers.mjs`, already present. |
| `host/bin/rt-safety` | 31 | Safety-file set. | `runtime/lib` safety check already used by merge. |
| `host/bin/rt-compact-log` | 185 | Log digest without absolute paths. | The status and alert formatter. |
| `host/bin/rt-exploit-classify` | 192 | Exploitability parse. | The Opus hard-bug step. |
| `host/bin/rt-xcheck-classify` | 192 | High-risk finding parse. | The `high-risk` step. |

Port list subtotal: 3,763 lines. Wrapper subtotal: 1,427 lines. `host/bin/` together: 5,190 lines across 34 files.

### 8.3 Keep

`runtime/` is 14,235 lines of `.mjs`, of which `runtime/rtd.mjs` is 1,372. This is the daemon and its libraries. It stays. The work in this plan edits it; it does not rewrite it.

Kept as they are, and called from the cycle: `runtime/lib/event-inbox.mjs` (96), `runtime/lib/event-claim.mjs` (113), `runtime/lib/event-timers.mjs` (65), `runtime/lib/outbox.mjs` (126), `runtime/lib/merge.mjs` (94), `runtime/lib/gates.mjs` (258), `runtime/lib/liveness.mjs` (63), `runtime/lib/recovery.mjs`, `runtime/lib/action-journal.mjs` (175), `runtime/lib/autonomy.mjs` (81), `runtime/lib/hygiene.mjs` (151), `runtime/lib/usage-ledger.mjs` (76), `runtime/lib/interventions.mjs` (82), `runtime/lib/recurring-failure.mjs` (98), `runtime/lib/harness.mjs` (254), `runtime/lib/routing.mjs` (158), `runtime/lib/reviewer-session.mjs`, `runtime/lib/workers.mjs` (144), `runtime/lib/worktree.mjs` (150), `runtime/supervisor/heartbeat.mjs`, `scripts/rtd-watchdog.mjs` (146), `scripts/rt-bench.mjs` (180), `scripts/install.mjs` (189), `bin/rtd` (348), `bin/rt-chief.mjs` (100).

`examples/operator/handler.mjs` and `examples/operator/providers.mjs` stay fail-closed stubs in the repository. A real handler is supplied by the operator and is not committed. The stub is what makes an unconfigured `rtd` refuse to report success.

`docs/autonomy-benchmark.md`, `docs/project-contracts.md`, `docs/architecture.md`, and `docs/idle-sourcing.md` stay. They are contracts. Where this design disagrees with `docs/17-model-routing.md` on the reviewer tier and the design-model family, the routing issue updates that document in the same pull request. `docs/architecture.md` is updated in the deletion issue so the site catalog stops listing `host/rt-sched.py` as a live timer path; that edit regenerates `site/` in the same pull request, because CI compares the site to the catalog.

The skill package under `.agents/skills/roundtable-work/` stays. Role prompts stay English. Continuation words stay `continue`, `wait`, `ask`, `done`, `stop`.

## 9. Migration

Each phase merges on its own and has a check that can fail. Phases 1 through 4 leave `host/` as the live merger, so the production loop keeps merging while the daemon's steps grow tests. That is the sequence that makes each phase verifiable. Phase 5 is the point where `rtd` merges real pull requests. Phase 6 deletes `host/`. The 72-hour clock starts after phase 5's operator steps, not before.

**Phase 1. Crash-only exits.** The cycle does not catch and continue. Doctor runs before any claim. Exit codes match section 4.3. Check: a test injects a throw and observes exit 1 with no second cycle; a test points an import outside the checkout and observes exit 2 and zero worker spawns; a test removes the workspace and observes exit 3. `host/` is unchanged.

**Phase 2. Journal and the pull-request steps.** The pure function, the step journal, `ensure-pr`, and `awaiting-ci` exist. Check: a fixture with a pushed branch and no pull request returns `ensure-pr` and does not return a gate failure; a crash injected between push and create, then a restart, yields one pull request in the fake GitHub log; a pending-check fixture drops the running-worker count to the pre-claim value. Still no live writes.

**Phase 3. The rest of the machine, in the issue order of section 12.** Review timeout, 180-second local gate, high-risk overlap, merge replay, GitHub reconcile with an empty state directory, the verified-complete leaf, internal retry, the three-failure self issue, the sandbox, routing, the English verdict, usage rows, the hygiene veto, commit-identity drift, and the red-main pause. Each issue's acceptance is a test. `host/` still merges.

**Phase 4. The unit is the start path.** `roundtable run` renders and starts the supervisor. The rendered program is the wrapper onto `runtime/rtd.mjs`. The rendered text contains no tmux. A live host-scheduler pid file makes `roundtable run` exit 2. Check: unit-file tests, plus #804 on a clean machine (section 10).

**Phase 5. Exclusive live cutover.** The operator stops the host scheduler and starts the unit with the live switch. `rtd` refuses the live switch while that pid file names a live process. One real issue goes from claim to a merged pull request. The operator kills the daemon after a push and before the pull request exists, the supervisor restarts it, and exactly one pull request exists afterward. The same drill for a merge: a kill during `merging` yields one squash. These two drills are recorded, sanitized, on the cutover issue. This phase is an owner action. It starts the 72-hour clock. It does not by itself pass the gate.

**Phase 6. Delete `host/`.** After the phase 5 record exists, the deletion issue removes the files in section 8.1. Check: those paths are absent, `npm test` exits 0, and `npm run check:architecture-refs` exits 0. Rollback of this phase is a revert pull request. Restoring the files does not start them. Starting them again is an owner action and ends the 72-hour window.

**Phase 7. The window.** The exit command from issue 27 is already merged. The operator leaves the unit running. The gate passes when a 72-hour effective window meets section 3.1, and the daily snapshot shows the section 3.2 floors. A failure inside the window files one self issue per regressed metric, under the benchmark's regression rule, and the window continues if the stall is healed by the unit.

## 10. How #804 validates it

#804 is operator-run. It has no `rt:*` label, so the loop does not claim it. Its current acceptance is: on a clean macOS host and a clean Linux host, `roundtable init` then `roundtable run` with a real handler reaches a spawned worker; the fresh-install drift list is empty; the commands and sanitized outputs are recorded on the issue; the setup example uses paths that work from the project directory.

For this design, that acceptance validates phase 4 and nothing later. The operator record has to show the following, or the run validated the host loop instead of the daemon:

- The process list contains `runtime/rtd.mjs` and does not contain `rt-sched.py` or `rt-work.sh`.
- The parent of that process is launchd on macOS and systemd on Linux.
- The spawned child is a pi process with the haiku model id from the routing table.
- The drift list is empty, meaning the running commit equals the default-branch commit.
- After the operator kills the daemon, a new pid appears without a hand start, and the step journal gains a reconcile row.
- The recorded text contains no host name, IP, user name, absolute path, or secret. #804 already requires that.

#804 does not validate a merged pull request, the 72-hour gate, token totals, or the deletion of `host/`. Those are phase 5, phase 7, the usage issue, and phase 6. A stub handler cannot satisfy #804: `examples/operator/handler.mjs` returns exit 1 and spawns no worker. The real handler is the operator's, on a machine that has model credentials, which is why #804 stays operator-run.

## 11. Risks

| Risk | What it does to the gate | What the plan does |
| --- | --- | --- |
| Reconcile derives the wrong step from a partial GitHub read | A double merge, a dropped issue, or a false close. Any of these is an intervention or a revert. | Phase 3's empty-directory fixtures cover the shapes that have already failed: pushed with no pull request, pending checks, verified-complete with no pull request, green head with a bound review. A read error claims nothing new. The merge key is unchanged. |
| The 180-second local gate hides a failure the required checks also miss | A bad merge, then a revert, which spends D4. | No required checks and no recorded full-suite pass refuses the merge. The I5 floor stops the cap if first-pass falls. |
| haiku Gate 1 lowers first-pass | I5 drops under 0.95 and the ten-times miss-rate target is unreachable. | The reviewer is a separate process with an acceptance-only prompt. High-risk stays Opus. A window under 0.95 does not raise the worker cap and files one self issue. The rollback of this risk is a routing-table change, which is a pull request, not a return to `host/`. |
| launchd or systemd respawns a doctor failure | A new 485, counted as restarts, and `restart-exhausted` fails the gate. | The wrapper maps exit 2 to a single alert and exit 0. The burst cap is 5 per hour. |
| Deleting `host/` removes the only proven merger before `rtd` has merged | The loop stops until a human intervenes. That ends the window. | Phase 6 is after a recorded real merge and the two kill drills. The deletion pull request contains no behavior change. |
| Unpushed work dies with the worktree | Tokens are spent twice. Waste rises. | The push key runs as soon as the commit exists. A lost worktree re-enters `implementing` with the journal's attempt count, so the budget still ends the issue. |
| The legacy verdict alias is rejected while a review in flight uses it | That review classifies as blocked and is re-run. One extra review, not a stuck issue. | The prompt issue merges first and only writes the English line. The parser issue merges after that. In-flight legacy reviews take `awaiting-review` and are re-run. They do not enter `ask`. |
| A fast self-issue filer floods the backlog | L2 and L8 fall. The daily cap of 3 and the open cap of 5 already exist. | The filer uses those caps and updates an open fingerprint instead of opening a second issue. |
| 14.5 merges an hour is treated as passed because W72 once had 137 merges | 137 in 72 calendar hours is 1.9 an hour, which clears #645's 1.5 floor and misses 14.5. | The exit gate's merge count stays "at least 6". The 14.5 target is a separate daily figure on effective hours, published by the bench, and a miss files one self issue. It does not fail the 72-hour intervention row. |

## 12. Ordered issues

One observable behavior each. The acceptance is the check. Size is a warning, not a reason to split a behavior. The role is who implements it: haiku via pi, or Opus where a wrong patch double-merges, drops work, or breaks the sandbox. Dependencies are earlier numbers. Issues with no dependency between them can run together.

| # | Behavior | Acceptance check | Role | Depends on | Warning |
| --- | --- | --- | --- | --- | --- |
| 1 | A throw inside the cycle exits 1 and the process does not start another cycle. | A test injects a throw. The process status is 1. A heartbeat write of `running` does not appear after the throw. | haiku | — | — |
| 2 | A missing workspace exits 3 before the next claim. | A test removes the workspace directory during a cycle. Status is 3. The claim provider is not called. | haiku | 1 | — |
| 3 | An import that resolves outside the checkout exits 2 before any claim. | A fixture module outside the tree. Status is 2. Worker spawn count is 0. | haiku | 1 | — |
| 4 | The supervisor restarts exit 1, 3, and 77, stays down on exit 2, and allows 5 starts in an hour. | Rendered systemd and launchd units match section 4.3. A wrapper test maps 2 to 0 and 77 to 1. Five starts in the hour each spawn. The sixth does not spawn and writes `restart-exhausted`. | haiku | 1 | — |
| 5 | A second daemon, finding the lock held, exits 0. | A test holds the lock. The second process status is 0 and it writes no heartbeat. | haiku | 1 | — |
| 6 | A pushed branch with no pull request returns the step `ensure-pr`, and a missing pull request is not a gate failure. | Fixture in, `ensure-pr` out, with key `ensure-pr:<branch>:<head>`. A gate fixture with no pull request number is refused before any gate command. | haiku | — | — |
| 7 | `ensure-pr` creates one pull request across a crash between push and create. | Fake GitHub. Kill after the push record. Restart. The create call count is 1 and the journal has one `done` key. | Opus | 5, 6 | — |
| 8 | Pending required checks move the issue to `awaiting-ci` and free the slot. | Fixture. State is `awaiting-ci`. Running-worker count equals the count before the claim. No checks-watch process is spawned. | haiku | 6 | — |
| 9 | A reviewer exit 124 records `awaiting-review`, arms one timer, leaves the fix budget unchanged, and leaves `rt:blocked` unset. | Fixture with exit 124. Those four facts. A second run before the timer does not spawn a reviewer. | haiku | 6 | — |
| 10 | With required checks configured, the local gate's command list contains no full-suite command, and the step budget is 180 seconds. | Fixture. The command list has the scans and the diff's test files only. A hung command is aborted at 180 seconds and the slot is free. | haiku | 6 | The port of `host/bin/rt-gate0` is 722 lines. Keep the command list and the budget as this issue, and move one scan per follow-up only if the diff exceeds admission. |
| 11 | A high-risk diff in `awaiting-ci` admits the Opus high-risk step without a checks-watch process. | Fixture with a path under `runtime/`. State shows `high-risk` in flight and `awaiting-ci` still set. Process list has the reviewer and no checks watch. | haiku | 8 | — |
| 12 | A second merge attempt for the same head performs no second squash. | Fake provider. Two calls of the merge step. Squash call count is 1. Journal key `merge:<head>` is `done`. | Opus | 8 | — |
| 13 | An empty state directory plus GitHub fixtures yields the same next step as a full journal. | Two fixtures: a green head with a review bound to its tree returns `merge`; a pushed branch and no pull request returns `ensure-pr`. | Opus | 7, 12 | The pure function plus fixtures may pass 400 lines. Split by fixture if admission refuses the diff. The acceptance stays one function, one step. |
| 14 | A verified-complete issue that needs no pull request closes, and an issue that depends on it becomes claimable. | Fixture of a satisfied leaf, a held parent, and a dependent. After one cycle the leaf is closed and the dependent's state is `admitted`. | haiku | 13 | — |
| 15 | An internal block arms a retry timer. Only a closed red-line category enters `ask`. | A wake-budget fixture has no owner label and has a timer. A credentials fixture enters `ask`. | haiku | 13 | — |
| 16 | The third identical failure signature in 24 hours files or updates one self issue and spawns no further worker for that signature. | Three injected failures. Issue-create count is 1. Spawn count after the third is 0 until the timer. The body has a fingerprint and a `Bench:` line. | haiku | 3 | — |
| 17 | A child process cannot remove the state directory. | A reviewer command that removes the state directory fails. The directory remains. The step result is `sandbox-denied`. | Opus | 9 | — |
| 18 | `developer`, `fixer`, and `reviewer` dispatch on pi to a haiku model id. `chief`, `researcher`, and the hard-bug roles dispatch to an Opus model id. | `validateRouting` rejects a haiku id on `chief` and an Opus id on `developer`, and accepts the table in section 7. The design-role guard in `createModelRouter` still rejects a haiku id. Prompts contain no model id. | haiku | — | Touches `runtime/lib/routing.mjs`, the harness config, and `docs/17-model-routing.md`. One table, one pull request. |
| 19 | Rendered role prompts emit the English verdict line and do not emit the legacy label. | The rendered reviewer prompt contains `Verdict: pass`, `Verdict: reject`, and `Verdict: block`. The legacy label alternative inside `VERDICT_LINE` in `runtime/lib/reviewer-session.mjs` and `runtime/lib/classify.mjs` is absent from that prompt. | haiku | — | — |
| 20 | The legacy verdict alias classifies as blocked. | One fixture per legacy word currently accepted in `lib/verdict.mjs`, and one fixture with the legacy label as the first line. Each result is blocked. An English `Verdict: pass` on a clean tree is a pass. | haiku | 19 | Many fixtures under `test/` and `host/test/` still use the legacy line. Updating them is part of this acceptance. |
| 21 | Every model child appends one usage row, including a failed child. | A child that prints token counts appends one row with `parseOk` true. A child that prints none appends one row with `parseOk` false. C1 on a window that contains the second row is not measurable. | haiku | 18 | — |
| 22 | An outward body that fails the hygiene scan is not delivered, and one veto row is appended. | Three bodies, sent one at a time: a dotted quad, a home-directory path, and a credential assignment. The provider log stays empty. The first two append veto kind `host-leak`. The third appends `secret-leak`. | haiku | — | — |
| 23 | Heartbeat drift is empty when the running commit equals the default-branch commit, and names repository paths when it does not. | The equal-commit fixture shows an empty drift list. The unequal fixture names the repository paths that differ and the alert body has no absolute path. | haiku | — | — |
| 24 | `roundtable run` starts the supervisor unit, and exits 2 when the host scheduler pid file names a live process. | A non-dry-run run leaves the unit active and its program is `runtime/rtd.mjs`. Dry-run text contains no `tmux`. A live pid file yields status 2 and the unit is not started. | haiku | 4 | — |
| 25 | A red default branch admits no claim and enqueues one revert keyed by the breaking commit. A later green status admits claims. | Fixture. Claim count is 0 while red. Revert key count is 1. After green, an admitted issue can be claimed and no second revert key is written. | Opus | 12 | — |
| 26 | The files in section 8.1 are absent and the suite passes. | Those paths do not exist. `npm test` exits 0. `npm run check:architecture-refs` exits 0. The site catalog no longer names `host/rt-sched.py` as a live path. | haiku | 7, 12, 14, 17, 24, and the phase 5 record | Many files. One mechanical pull request. No runtime behavior change in that pull request. |
| 27 | The exit command exits 0 only when every condition in section 3.1 holds. | One fixture where all conditions hold, status 0. One fixture per condition with that condition broken, status non-zero. Idle time in the fixture does not extend the 72-hour clock. | haiku | 16, 21, 22, 25 | — |

Bench lines for the issues that move a measured metric, written into the issue body when the issue is filed:

- 1 and 4: `Bench: U4 62% -> 100% (level 1 -> 5) within 7 d`
- 14: `Bench: L5 7.5 -> 1 (level 2 -> 5) within 7 d`
- 16: `Bench: I3 0/7 -> 100% (level 0 -> 5) within 7 d`
- 18 and 21: `Bench: C1 n/m -> 100000 (level 0 -> 5) within 7 d`
- 24: `Bench: U3 21 -> 0 (level 0 -> 5) within 7 d`
- 26: `Bench: I1 0% -> 100% (level 0 -> 5) within 7 d` and `Bench: I2 42 -> 0 (level 0 -> 5) within 7 d`
- 27: the exit gate in section 3.1, checked by the command rather than by a single sub-metric.

Issues 6 through 13 carry the merges-per-hour target together: `Bench: merges-per-effective-hour 1.45 -> 14.5 (level n/a -> n/a) within 7 d`. They do not each claim the whole jump.
