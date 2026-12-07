# GitHub-native control plane

Status: design, 2026-12-07. Approach B. This change is the design only. It does not change the running loop, the workflows, or the runtime.

The production loop and the generic runtime are two control planes. The production plane is `host/`: 8,313 lines of scheduler, worker, and `host/bin` scripts, plus 4,957 lines of `host/test` (13,270 lines together). The generic plane is `runtime/` JavaScript at 14,235 lines, including `runtime/rtd.mjs` (1,372) and `runtime/lib/daemon-loop.mjs` (194), plus the `bin/rtd` CLI (348). Its shipped example handler (`examples/operator/handler.mjs`, 12 lines) returns exit code 1 for every phase, and its shipped providers (`examples/operator/providers.mjs`, 17 lines) throw on every call. That plane has not been validated end to end.

This design keeps one control plane, and that plane is GitHub. Durable state is a compare-and-swap ref, one state comment, labels, issue and pull-request state, and check runs. GitHub Actions orchestrates, runs the merge checks, gates review, and detects stalls. The local machine runs one stateless worker that claims a job, runs the coding agent, pushes, and exits. Any worker can die at any time. The next worker, or Actions, continues from GitHub. There is no second scheduler to fall back to.

The numbers below are the ones on record. Where a 10× multiple of a baseline is physically impossible, the table says so and names the target this design is actually held to.

## Baseline and targets

Measurement time `T` is 2026-11-16 19:36 UTC. Window `W` is 131.6 h. Source: `docs/autonomy-benchmark.md`. The 72 h exit gate is #414. The efficiency goals are #645. Cost metrics C1–C3 have no usage source, so they are not measurable.

### Exit gate (72 h)

| Condition | Baseline | 10× arithmetic | Target this design is held to |
| --- | --- | --- | --- |
| Counted interventions | Fail. At least 26 timestamped rows in the 72 h snapshot. Mean time between interventions is 2.2 h (74 counted rows, 59 episodes, over 131.6 h). | 2.2 h × 10 = 22 h, which is still short of the gate. | 0 counted interventions in 72 h of effective time. Mean time between interventions at least 72 h (33× the 2.2 h baseline). |
| Non-revert merges | Pass. 137 loop merges in the 72 h snapshot. | Already above 6. | At least 6, and no awake day with backlog greater than 0 and 0 merges (#645). |
| Self-sourced issue closed | Fail. 0 in the 72 h snapshot. Over 7 days, self acceptance is 24% (13 net merged of 54) and the self share of merges is 7.1% (13/184). | 10× of 0 is still 0. 10× of 24% exceeds 100%. | At least 1 self-sourced issue closed by a merged pull request in the 72 h window. Self acceptance toward the level-5 bar of at least 80%. |
| No unhealed stall | Not measurable. 29 cycle gaps, self-recovery 18/29 = 62%, and 8 manual starts inside the 72 h window. A deleted loop home left the scheduler erroring for about 43 h while its pid still looked alive (#687). | 43 h / 10 = 4.3 h. | Every expired lease is claimable again within 20 minutes, with no local directory required. Unhealed stalls in the window: 0. |
| Zero leaks | The veto kinds exist (`host-leak`, `secret-leak`). The snapshot does not publish a leak count. | The gate is already 0. | 0 `host-leak` and 0 `secret-leak` rows in the window. A pull request that adds a forbidden token fails its hygiene check and is not merged. |
| Zero unhealed red CI | `main-red hold` is one of the seven repeated failure signatures (8 occurrences in `W`). The host pauses claims on a red default branch and can spawn a revert (`host/rt-sched.py` `check_main`). Healing still depends on that process being alive. | 8 / 10 is under 1. | A red default branch pauses merges and opens one revert pull request from Actions. Unhealed red CI at the end of the window: 0. |

The same snapshot's other level-5 gaps that this design moves, with the same rule (10× or the gate, whichever is stricter):

| ID | Baseline | Target |
| --- | --- | --- |
| U3 manual scheduler starts | 21 in `W` (8 in the 72 h window) | 0. There is no scheduler process to start. |
| U5 lost stages | 5 (3 timeouts, 2 signal kills) | 0. A killed worker leaves a lease and a remote branch, and the attempt is counted. |
| U6 self-ledger slices | not measurable | 7/7. Every Actions cycle appends a `self` record. |
| I1 changes shipped by pull request | 0% (42 hand patches, because the live loop was outside the tree) | 100% of control-plane changes. The live code is the default branch. |
| I2 hand patches | 42 | 0. There is no loop home of copied scripts to patch. |
| I3 repeat-failure closure | 0/7 | 100% of signatures that occur at least 3 times get one self issue within 24 h. |
| D1 decision interventions | 11 | 0 for internal reasons. Owner waits stay limited to credentials, destructive operations, scope or direction, and safety-file approval. |

### Efficiency (#645, plus the rates named for this design)

| Metric | Baseline | 10× arithmetic | Target this design is held to |
| --- | --- | --- | --- |
| Merges per uptime hour | 3.0 (13–19 Nov), 1.45 (20–22 Nov), 0 on 21 Nov with 17 open `rt:go` issues and nothing claimable (#645). | 1.45 × 10 = 14.5 merges per hour, one merge every 4 minutes. The check suite cannot do that. | At least 4.5 merges per uptime hour on a day that has backlog, which is the occupancy win below, and no awake day at 0 while backlog is greater than 0. |
| First-pass merge rate | I5 = 0.989 (186/188) over the Pacific days 11–15 Nov. 13 merged pull requests had no gate evidence. Already level 5 (at least 0.95). | A rate cannot be multiplied by 10 past 1. | Stay at least 0.95 with n at least 20, and take unevidenced merges from 13 to 0. Every merge carries check runs bound to that head. |
| Tokens per completed issue | C1 is not measurable. No usage rows exist. | There is no baseline to multiply. | At most 100,000 tokens per completed issue once usage is recorded (C1 level 5, cohort at least 20). Until the rows exist the metric stays not measurable, and a missing row is never stored as 0. |
| Waste rate | Not a named #645 row. Defined here as job attempts that crash before a push or that push a head identical to the previous attempt, divided by all job attempts. The incident this design has to close is an import that resolved outside the checkout and was respawned 485 times. That count is not in a ledger row in this repository. Lost stages: 5. Unparsed decisions: 34 events (#645, target at most 1%). | 485 / 10 = 49 wasted respawns on that incident. | At most 10% of attempts are waste. A crash loop on one issue is capped at 5 Haiku attempts plus 1 Opus attempt (6), which is about 80× fewer model runs than 485. |

Occupancy is why merges per hour move by about 4.5× and not by 10×. One round today holds the worker for the whole serial chain. The defaults are: local tests at 15 minutes with one rerun and up to 5 minutes of quiet-wait (`RT_GATE0_TEST_TIMEOUT` 900, `RERUNS` 1, `RERUN_WAIT_S` 300 in `host/bin/rt-gate0`), the reviewer at 25 minutes with one retry (`RT_DELEGATE_TIMEOUT` 1500 in `host/bin/rt-delegate`, attempts 1 and 2 in `gate1_current`), the high-risk review at 20 minutes (`RT_XCHECK_TIMEOUT` 1200 in `host/bin/rt-xcheck`), and the CI wait at 20 minutes (`RT_CI_TIMEOUT` 1200 in `host/rt-work.sh`). Tests plus one review plus the high-risk review, with the test rerun, is 35 + 25 + 20 = 80 minutes. Adding the review retry and the CI wait reaches 125 minutes. The observed worst case of about 105 minutes sits in that range and is the hold time used below. After the split, that chain runs on Actions and the worker is free at push. A coding session of about 30 minutes plus a 105 minute hold is about 135 minutes of worker time today, and about 30 minutes after the split, which is 4.5×. Reaching 14.5 merges an hour would also require the test suite itself to shrink several times over, and this design does not claim that.

### Failures this architecture is built to make unreachable

| What happened | Where it still lives | What GitHub state does instead |
| --- | --- | --- |
| Branch pushed, pull request never opened. Seven issues ended blocked that way after the fix had already merged (#808, including #769, #728, #791, #754, #761, #771, #806). | `open_pr` in `host/rt-work.sh` runs only if the live script is the merged one. | A push of `rt/<n>-*` with no open pull request is opened by Actions, once. |
| Stale copied scripts. The live loop home is a separate copy, so merged `host/` fixes do not run (#764, #808). `host/drift.py` (54 lines) can report the drift; it cannot fix a process that is running the copy. | `host/start-box.sh` starts whatever directory it was pointed at. | The worker refuses to claim unless its checkout SHA is the default branch. There is no copy. |
| Imports resolved outside the checkout, 485 respawns. The count is not in a ledger row here. The scheduler still respawns orphans when a read fails (`host/rt-sched.py`, the open-issue list). Attempt counters live under the loop home. | Crash policy `BACKOFF_MIN` of 15, 60, 240 minutes, then block, is local state. | The attempt count lives on the state ref. An escaping import spends one attempt. The sixth Haiku claim does not happen. |
| Reviewer times out at 25 minutes and the worker is stuck inside that wait. | `RT_DELEGATE_TIMEOUT` default 1500 seconds. | The review is an Actions job with its own 8 minute cap. The coding worker has already exited. |
| Deleted loop home, scheduler erroring for about 43 h, pid still "healthy" (#687). The brief's "2 days" is this incident. | `home_gone` in `host/rt-sched.py` exits only if that code is the code that is running. Logs lived inside the deleted directory. | Nothing durable is in a local directory. Stall detection is an Actions job. A missing directory has no input to it. |
| Scheduler starts only from tmux. | `host/start-box.sh` (11 lines) starts `host/rt-sched.py` in a detached tmux session and does not install a service. `docs/deploy.md` states that a multiplexer does not restart a process after a crash, a reboot, or a logout. U3 is 21 because every start is manual. | Actions `schedule` plus issue and pull-request events are the scheduler. U3's source, a live process start, no longer exists. |
| Serial merge checks, about 105 minutes of worker hold per round. | The chain in the efficiency section. | The required checks run together. Wall clock is the slowest check, not the sum. |
| Legacy non-English verdict line still accepted. | `docs/project-contracts.md`, Identity keys. `host/bin/rt-delegate` maps it. New output is already required to be `Verdict: pass`, `Verdict: reject`, or `Verdict: block`. | The Actions review check accepts only that English first line. Any other first line, including the legacy alias, is a failed check. |

## Target architecture

### Components

```mermaid
flowchart LR
  subgraph GH["GitHub"]
    REF["refs/rt/state/N and refs/rt/claim-lock"]
    CMT["one state comment"]
    LAB["one phase label"]
    PR["pull request"]
    CHK["check runs"]
    BENCH["refs/rt/bench and refs/rt/alive"]
  end
  subgraph ACT["GitHub Actions"]
    REC["reconcile"]
    OPEN["open pull request"]
    REV["review and high-risk"]
    TEST["checks and hygiene"]
    MRG["merge"]
    RED["default-branch health"]
    STL["stall and self-source"]
  end
  subgraph BOX["Any machine"]
    WK["stateless worker"]
    PI["pi: Haiku or Opus"]
  end
  WK -->|"fast-forward the ref"| REF
  WK --> PI
  WK -->|"push rt/N-job"| PR
  REF --> CMT
  REF --> LAB
  REC --> REF
  REC --> CMT
  REC --> LAB
  OPEN --> PR
  REV --> CHK
  TEST --> CHK
  MRG --> CHK
  MRG --> PR
  RED --> MRG
  STL --> REF
  BENCH --> STL
  WK -->|"heartbeat SHA only"| BENCH
```

Six components, and no others.

1. **State ref.** `refs/rt/state/<issue>` is an orphan commit chain. The commit body is the state JSON. Updating the ref is a fast-forward: the writer sends a child of the commit it read, and the update fails when the ref has moved. That is the lock. A comment cannot do this, because two writers can both edit a comment. The comment stays, as the human-readable projection, and it is never the lock.
2. **Claim lock.** `refs/rt/claim-lock` is a second chain. A worker fast-forwards it before choosing an issue and fast-forwards a release when the claim is written. Two workers racing the lock produce one winner. The body carries `holder` and `until`. A holder whose `until` is past is an expired parent, so the next writer still fast-forwards; it does not force the ref.
3. **Projections.** Exactly one issue comment, marked `<!-- rt:state v=1 -->`, and exactly one phase label. The reconcile workflow rewrites both from the ref. A hand-edited label is put back on the next reconcile. `docs/project-contracts.md` already says a label alone is not a claim. That rule stays.
4. **Check runs.** `checks`, `hygiene`, `review`, and `review-high-risk`, each bound by GitHub to a commit SHA. These are the gate evidence.
5. **Actions workflows.** Reconcile, open-pr, review, checks, merge, default-branch health, stall and bench. They are the scheduler, the merge gate, and the stall detector. They start from events. The 15 minute schedule is only the backstop.
6. **Stateless worker.** One process. It claims, clones into a temporary directory, runs `pi`, pushes, updates the ref, deletes the temporary directory, and exits. The temporary directory is scratch. Losing it loses nothing that GitHub does not already have.

The worker's GitHub credential can push branches that match `rt/*` and can read issues. It cannot push the default branch, cannot force-push, cannot write workflow files, and cannot merge. The merge workflow's token is the only token that merges. The review workflow's token is the only token that writes the review check. The coding agent and the reviewer are different actors, which keeps the independent-review rule in `docs/project-contracts.md`: a Gate 1 pass is a separate process from the author.

`runtime/rtd.mjs --loop` is not started. `host/rt-sched.py` is not started. Pure functions from `runtime/lib/` are imported by the worker and by thin scripts the workflows run. They are libraries. They are not a second loop.

### State model

Authoritative JSON on `refs/rt/state/<issue>`:

```json
{
  "v": 1,
  "epoch": 7,
  "issue": 123,
  "phase": "claimed",
  "job": "implement",
  "lease": { "holder": "w-7f3ac91e", "until": "2026-12-07T06:00:00.000Z" },
  "notBefore": "2026-12-07T05:40:00.000Z",
  "head": null,
  "tree": null,
  "pr": null,
  "attempts": { "implement": 1, "fix": 0, "hard": 0 },
  "family": "execution",
  "passed": [],
  "usage": [],
  "blockedReason": null,
  "signature": null,
  "codeSha": "0123abcd0123abcd",
  "updated": "2026-12-07T05:40:00.000Z"
}
```

`holder` is `w-` plus 8 random hex characters minted by the process. It is not a machine name, a user name, or a path. `codeSha` is the default-branch commit the worker is running. `passed` lists gate ids recorded for `head`. `usage` appends `{ job, inTok, outTok, parseOk }` and never includes a prompt.

Phases, exactly one:

| Phase | Meaning | Phase label |
| --- | --- | --- |
| `go` | Claimable. | `rt:go` |
| `claimed` | Lease held. | `rt:running` |
| `pushed` | Remote head exists, pull request may still be missing. | `rt:running` |
| `review` | Pull request open, checks in flight. | `rt:review` |
| `fix` | A required check failed; a fix job is claimable after `notBefore`. | `rt:go` |
| `hard` | Haiku budget spent; one Opus job is claimable. | `rt:go` |
| `merge` | Required checks are green on the current head and the diff is not a safety file. | `rt:merge` |
| `blocked` | Owner-category reason only. | `rt:blocked` |
| `hold` | Waiting on a dependency or a child. | `rt:hold` |
| `done` | Merged or closed with acceptance evidence. | issue closed, label `rt:merged` |

`blockedReason` is one of `credentials`, `destructive`, `scope`, `safety-file`. Any other reason stays off `blocked`. That is the #645 rule: internal mechanics retry or file a self issue, and they do not wait on the owner.

Budgets, stored on the ref so they survive a crash: `implement` 3, `fix` 2, `hard` 1. Backoff before the next claim of the same issue: 15 minutes, then 60, then 240, matching today's `BACKOFF_MIN`, written as `notBefore`.

Dependencies stay the existing line syntax (`Depends on` / `Blocked by`), parsed the same way `parse_deps` parses them in `host/rt-sched.py`. Series exclusion stays `runtime/lib/series-key.mjs` (6 lines): the worker will not claim an issue whose series key matches an issue in `claimed` or `pushed`. The claim lock makes that read-and-claim atomic.

`refs/rt/alive` is a heartbeat chain. The worker fast-forwards it at the start of each poll with `{ at, codeSha }` and no other fields. Reconcile treats a newest `at` older than 30 minutes, together with at least one claimable issue, as "no worker". An idle worker that finds nothing to claim still moves this ref, so an empty queue is distinguishable from a dead machine.

`refs/rt/bench` is an append-only chain of daily snapshots. The bench workflow writes it. `scripts/rt-bench.mjs` reads GitHub-shaped objects, not a local ledger.

### Failure handling

| Failure | Detection | Result | Budget |
| --- | --- | --- | --- |
| Worker process killed, machine sleep, or temporary directory deleted | Lease `until` passes with no fast-forward | Phase returns to the claimable phase for that job. Remote commits stay. The next worker clones the branch. | The killed attempt counts once, when the lease expires without a newer `head`. |
| Two workers claim the same issue | The loser's ref update is not a fast-forward | Loser exits 0 and does not push. | No attempt spent by the loser. |
| Worker dies after push and before the pull request exists | Phase `pushed`, `pr` null, branch `rt/<n>-*` equals `head` | The open-pr workflow opens exactly one pull request and moves the phase to `review`. A second run sees the open pull request and stops. | No model run. |
| Review job times out or returns a first line that is not the English verdict | Check conclusion `timed_out` or `failure` on that SHA | Phase `fix` or, when the fix budget is spent, phase `hard`. The coding worker is not involved. | One review attempt. A timeout is not a pass. |
| Import resolves outside the clone | Worker preflight, before `pi` is started | The attempt is recorded with signature `import-outside-checkout`. Phase follows the budget. There is no immediate respawn. | One attempt. |
| Same test failure after the Haiku budgets | `attempts.fix` is 2 and `head` did not change the failing signature | Phase `hard`, family `design`, one Opus run through `pi`. | The one hard attempt. |
| Opus job still fails | `attempts.hard` is 1 | The issue moves to `hold`. The stall workflow files one self issue with the signature and a `Bench:` line, under the daily cap, and the original depends on it. It does not move to `blocked`. | No further model run on the same tree. |
| Default branch red after a merge | The health workflow sees the Check workflow fail on the default branch | Merges pause (reconcile will not move any issue to `merge`). One rerun of the failed jobs. If that is still red, one revert pull request. | No coding claim while the pause holds. |
| GitHub unavailable | Ref update fails | The worker exits. It does not keep a local queue. When the API returns, the schedule reconciles. | No extra attempt. |
| Actions minutes exhausted | Jobs stay queued | The stall workflow, on its next successful run, records `minutes-queued` on the bench ref. It does not move the review onto the laptop. | No respawn. |
| Safety-file diff, including `.github/workflows/` | `safetyFiles` in `runtime/lib/safety.mjs` | Phase `blocked`, reason `safety-file`. The merge workflow does not squash. | No retry. |
| Worker checkout SHA is not the default branch | Compared before the claim lock is taken | The worker exits without claiming and moves `refs/rt/alive` with that SHA. Reconcile comments once that the worker is stale. | No attempt. |
| Loop-home directory deleted | No signal. The directory is not an input. | Leases expire on the clock. The alive ref stops moving. Stall detection runs anyway. | No manual start. |

A fix job whose new head differs from the reviewed head clears `passed` and returns to `review` after the push. Green checks on the old SHA do not merge. That is the same binding `createMergeEntryPoint` in `runtime/lib/merge.mjs` already enforces (`evidence.head` and `evidence.tree` must match the persisted record and the live pull request).

### Observability

The audit log is the commit chain on `refs/rt/state/<issue>`, `refs/rt/claim-lock`, `refs/rt/alive`, and `refs/rt/bench`. Each epoch is a commit. Actions job logs expire; the refs do not.

Check-run names and conclusions are the gate record. The merge script refuses to merge when the successful checks' SHA differs from the pull request head.

The bench snapshot records, from GitHub objects only: counted interventions (human label changes, human comments, human merges, human workflow reruns; Actions-authored events are `self`), non-revert merges, self-sourced closures, open leases past `until`, leak vetoes, and the default-branch check conclusion. A missing source stays not measurable. It is not written as zero.

Every comment and check summary passes `scanHygiene` (`runtime/lib/hygiene.mjs`) before it is posted. Bodies carry issue numbers, SHAs, phases, and counts. They do not carry machine names, user names, addresses, or absolute paths.

A worker heartbeat that stops is visible as `refs/rt/alive` going stale, which is a GitHub object, so a deleted disk cannot hide it. That is the opposite of #687, where the liveness check saw a live pid and the logs were in the directory that had been removed.

## Why this hits 10×

Each row is the mechanism, the baseline it moves, and the target from the tables above.

| Metric | Mechanism |
| --- | --- |
| Interventions and mean time between them (2.2 h to at least 72 h) | The events that were interventions are removed as a class. Nobody starts a scheduler (U3 21 to 0): Actions starts from webhooks and a schedule. Nobody copies a script into a loop home (I2 42 to 0): a stale checkout cannot claim. Nobody opens the pull request by hand (#808): the open-pr workflow does. Nobody restarts a wedged reviewer: the review job ends on its own cap. Owner-only actions stay owner-only and are excluded up to the existing cap. |
| Self-sourced closure (0 in the 72 h window to at least 1) | The stall workflow files from evidence it already has: a signature seen 3 times, a bench regression, or an idle queue with claimable work that is stuck on a missing label. Caps stay 3 per day and 5 open, from `docs/autonomy-benchmark.md`. The issue body carries a `Bench:` line, so it counts as self-originated and is scorable. Decomposition children stay labeled and do not count as self-originated. |
| Unhealed stall (43 h of error-idle, 62% recovery, to 0 unhealed) | A stall is an expired timestamp on a ref. Healing is a fast-forward that does not read a local file. The 43 h incident needed a human because the process was alive and the state was gone. Here the process being alive is irrelevant, and the state is the ref. |
| Leaks (target 0) | Hygiene is a required check, fail closed if the denylist secret is missing. The worker's child environment contains no GitHub token and no Actions secret. Review output is scanned before the check summary is written. |
| Unhealed red CI (8 holds that depended on the scheduler, to 0) | The health workflow is triggered by a push to the default branch. It does not depend on a machine. One rerun, then one revert, and a pause that reconcile enforces. |
| Merges per uptime hour (0 on the bad day, 1.45 recently, to at least 4.5 with backlog, and never 0) | The worker returns to the queue at push instead of holding the issue for the 105 minute chain. The 21 Nov failure (17 `rt:go` issues, 0 claimable, one leaf stuck) is a reconcile rule: a verified-complete leaf with green checks is closed by the merge workflow's sibling rule, and dependents become claimable. The worker never sits in `rt:blocked` for "gate pipeline re-entered too many times" (#598 in the #645 write-up): that counter lives on the ref and the next phase is `hard` or a self issue. |
| First-pass rate (keep at least 0.989, unevidenced 13 to 0) | Merge calls `createMergeEntryPoint`, which throws when gate evidence is missing or stale. There is no lenient path that records a review as a pull-request comment and merges anyway (that path is `lenient_record_findings` in `host/rt-work.sh`). |
| Tokens per issue (not measurable, to at most 100,000 once measured) | Usage is appended on the ref for every job, including failures, which is what C1 requires. The Haiku implement job is the default. Opus runs only for design issues and the one hard attempt. Review on Actions is a bounded API call over the diff, not a 25 minute agent session inside the worker. |
| Waste rate (485 respawns, to at most 6 model runs and at most 10% waste) | The attempt counters are on the ref. A crash does not respawn inside the same process, and the scheduler that used to respawn orphans is not running. An attempt whose push does not move `head` still increments the counter, so a no-op loop spends the budget. |

What 10× does not mean is stated here so it is not implied later. It does not mean 14.5 merges per hour. It does not mean the test suite runs in a tenth of the time. It does not mean first-pass becomes 9.89. Those are the wrong multiples of the measured numbers.

## What to delete or keep

### Delete after the cutover proof

These are the control plane. They go when, and only when, the #804 record says the worker and Actions completed a kill-and-resume on both operating systems. Until that record exists they stay on the default branch and the host scheduler can still be started by hand.

| Path | Lines | Why it goes |
| --- | --- | --- |
| `host/rt-sched.py` | 1,443 | The scheduler. Poll, claim, spawn, main-red, stall cycle, idle source. |
| `host/rt-work.sh` | 1,252 | The worker. Gates, review, CI wait, `open_pr`, merge, all in one process. |
| `host/rt-loop.sh` | 66 | Older loop entry. |
| `host/start-box.sh` | 11 | Starts the scheduler in tmux. |
| `host/link-home.sh` | 26 | Maintains the copied loop home. |
| `host/status.sh` | 52 | Reads local scheduler state. |
| `host/drift.py` | 54 | Compares a live copy against the tree. There is no copy. |
| `host/idle_source.py` | 56 | Rules move into the stall workflow; the file goes with the scheduler. |
| `host/trace.py` | 21 | Scheduler tracing. |
| `host/outbox-bridge.mjs` | 142 | Writes through the local outbox. Actions writes are the side effects. |
| `host/bin/` | 5,190 | Production wrappers the scheduler puts on `PATH`, including `rt-delegate` (98), `rt-xcheck` (97), `rt-gate0` (722), `rt-merge` (181), `rt-metrics` (1,398), `rt-agent` (199), `rt-revert` (74), `rt-sandbox` (63). |
| `host/test/` | 4,957 | Tests of the scripts above. They go in the same change as the scripts they import. |
| `runtime/lib/daemon-loop.mjs` | 194 | The other scheduler. It is not started, and then it is deleted once nothing imports it. |
| `runtime/rtd.mjs` as a long-running process | 1,372 | The file stays until the pure helpers it contains have a caller in the worker or a workflow script. The `--loop` entry is not installed. |

That is the whole host control plane: 8,313 production lines and 4,957 test lines.

### Keep and call

These are pure or already tested. The worker and the workflow scripts import them. They are not a second loop.

| Path | Lines | Role in this design |
| --- | --- | --- |
| `runtime/lib/merge.mjs` | 94 | The only squash decision. The merge workflow calls `createMergeEntryPoint`. |
| `runtime/lib/safety.mjs` | 16 | Safety-file set, including `.github/workflows/`. |
| `runtime/lib/merge-risk.mjs` | 35 | Risk label used by the tier decision. |
| `runtime/lib/local-checks.mjs` | 23 | Kept for `ciAllowsMerge`'s shape. The local-check bypass is not used: absent CI is a failed merge, not a worker-attested pass. |
| `runtime/lib/pr-record.mjs` | 62 | The machine-readable record stored on the state ref. |
| `runtime/lib/hygiene.mjs` | 151 | `scanHygiene` on every outward body. |
| `runtime/lib/gate2-triggers.mjs` | 19 | Whether `review-high-risk` runs. |
| `runtime/lib/security-triggers.mjs` | 27 | The path set `gate2Triggers` calls. |
| `runtime/lib/gates.mjs` | 258 | Verdict parsing once the legacy alias is removed. |
| `runtime/lib/series-key.mjs` | 6 | Series exclusion at claim time. |
| `runtime/lib/decompose-triggers.mjs` | 34 | When a design job splits an issue instead of implementing it. |
| `runtime/lib/budget.mjs` | 72 | Budget arithmetic, fed from the ref rather than a local file. |
| `runtime/lib/usage-ledger.mjs` | 76 | Row shape for C1–C3. The store is the state ref, not a local jsonl file. |
| `runtime/lib/stall.mjs` | 99 | Stall classification, fed queue snapshots built from refs. |
| `runtime/lib/autonomy.mjs` | 81 | Tier function. Safety files stay approve-first. A green `review-high-risk` check is the approval for `risk:high`, the one tier change described in the merge section. |
| `runtime/lib/routing.mjs` | 158 | Window table for the worker. See the routing section for the Haiku guard. |
| `runtime/lib/harness.mjs` | 254 | Dispatch mode and the family allow-list. |
| `scripts/rt-bench.mjs` and `scripts/rt-bench/` | 180 + 704 | The scorer. Inputs become GitHub objects with the same shapes the tests already feed. |
| `.github/workflows/check.yml` | 34 | Stays the `checks` required workflow: `npm test` on `ubuntu-latest` and `macos-latest`. It is not rewritten into a second test runner. |

### Leave in place, fail closed, do not pretend they are live

| Path | Lines | Treatment |
| --- | --- | --- |
| `examples/operator/handler.mjs` | 12 | Stays a stub that fails every phase. The production worker is a new program, not a fill-in of this stub. |
| `examples/operator/providers.mjs` | 17 | Stays a stub that throws. Actions does not grow a 15-method provider. |
| `bin/rtd` | 348 | Stays the CLI for the libraries and for `roundtable run` launching the worker. It does not gain a new daemon mode. |

## Merge-check design

A pull request is mergeable only when all of the following hold on the **current** head SHA. The merge workflow re-reads the head and then calls `createMergeEntryPoint`. A green check on a parent SHA does not count.

Four required check runs, started together by the `pull_request` event (`synchronize` and `opened`). None of them `needs` another, so the wall clock is the maximum, not the sum.

| Check | Where it runs | Cap | Pass rule |
| --- | --- | --- | --- |
| `checks` | The existing Check workflow, `ubuntu-latest` and `macos-latest`, `npm test`. | The workflow's own job cap. | Both matrix legs succeed on this SHA. |
| `hygiene` | Ubuntu job, `scanHygiene` over the diff. The denylist is a secret. A missing secret fails the check. | 5 minutes. | No forbidden token in added text. The summary names the rule id and not the token. |
| `review` | Ubuntu job. Separate Actions actor from the worker. | 8 minutes. | First line is exactly `Verdict: pass`, `Verdict: reject`, or `Verdict: block`, case-insensitive. `pass` succeeds. `reject` and `block` fail the check. Any other first line, including the legacy non-English alias, fails the check. A timeout fails the check. |
| `review-high-risk` | Ubuntu job, only when `gate2Triggers` returns a reason (translation, protocol, security, thin rationale) or `host/bin/rt-risk`'s path rules match (scripts, workflows, runtime, skills, profiles, templates, the security token set, over 400 changed lines, or an I18N title). | 15 minutes. | Trigger absent: the check is written as success with the summary `not-triggered`, so the required context is stable. Trigger present: an Opus-class model, same English-only discipline, fail closed on timeout. |

The current host rules that move with this design, unchanged:

- Gate 1 judges acceptance criteria and a concrete high-risk defect. Style notes do not fail the check. That text is the focus block in `host/bin/rt-delegate`.
- Gate 2 fails only on an in-scope high or critical finding with a concrete trigger, which is the merge bar in `host/bin/rt-xcheck`.
- A reviewer that changes the tree invalidates its own verdict. On Actions the review job has `contents: read` and no push credential, so it cannot change the tree. The independence check is the actor, not a tree-diff after the fact.

`review` receives the pull-request diff. When the diff is larger than the model context, the check fails with the summary `diff-too-large` and the phase becomes `hard`. The Opus job then runs locally, in the clone, where it can read the whole tree. Actions still owns the gate: the local job's push just produces a new SHA, and a new `review` check has to pass on that SHA. A large diff is not silently reviewed from a 60,000-byte excerpt (that truncation is `review_card` in `host/rt-work.sh`).

### Merge workflow

Triggered when a required check completes. Steps:

1. Re-read the pull-request head, the changed paths, and the four check conclusions for that SHA.
2. If any required check is missing, pending, or not success, stop. The phase stays `review`.
3. If `safetyFiles(paths)` is non-empty, set phase `blocked` with reason `safety-file` and stop. This includes any change under `.github/workflows/`, so the loop cannot edit its own control plane and then merge it.
4. Call `createMergeEntryPoint` with `tierOf` from `autonomyTier`. `auto-silent` and `auto-notify` squash. `approve-first` sets `blocked` or leaves an approval comment and does not squash. High risk is approve-first in the current tier function; for this design a **passed** `review-high-risk` check is the approval, so `risk:high` with that check green is allowed to squash, and `risk:high` without it is not. Safety files stay approve-first with the owner as the approver. That is a deliberate narrowing of "high risk always waits for a human", and it is the only tier change.
5. Squash with the merge token. The state ref moves to `done` with the merge commit. A replay sees `done` and the same head and does nothing. The entry point's existing `merge:<head>` guard stays.
6. The pull-request body contains a closing reference to the issue, so the merge closes it. The bench job counts the merge only when that close happened and the title is not a revert.

The local-check bypass in `ciAllowsMerge` is not wired. A pull request with no `checks` run is not merged on the worker's word.

### Default-branch health

On a push to the default branch, if the Check workflow fails:

1. Reconcile stops moving issues to `merge`.
2. The failed jobs are rerun once for that SHA.
3. If the rerun is still red, one revert pull request is opened for the merge that introduced the SHA, and it goes through the same four checks. A second health run does not open a second revert.

### English verdict

New review checks write only `Verdict: pass`, `Verdict: reject`, or `Verdict: block`. The legacy alias documented under Identity keys in `docs/project-contracts.md` fails the check. The frozen words `continue`, `wait`, `ask`, `done`, and `stop` stay as they are. Removing the alias is the first behavior in the issue list, and it lands before the review workflow is required, so in-flight pull requests get one re-run rather than a silent pass.

## Worker and model routing

Two families, both through `pi`, both as a dispatched process. The settings table in `runtime/lib/harness.mjs` already allows this: `ALLOWED_FAMILIES` maps `design` to `opus` or `sonnet`, and `execution` to `haiku` or `codex`. This design uses the two ends of that allow-list and no others.

| Job | When | Family | Harness | Model class |
| --- | --- | --- | --- | --- |
| `implement` | Phase `go`, the issue is not marked design, implement attempts under 3. | `execution` | `pi` | Haiku |
| `fix` | Phase `fix`, fix attempts under 2. | `execution` | `pi` | Haiku |
| `design` | The issue asks for a decomposition, a research note, or a plan, or `decompose-triggers` fired. | `design` | `pi` | Opus |
| `hard` | Implement and fix budgets are spent, the signature is `import-outside-checkout`, the review check said `diff-too-large`, or the issue carries `rt:hard`. | `design` | `pi` | Opus, one attempt |

`docs/17-model-routing.md` binds the design label to the Sonnet family and the execution label to Haiku, and it runs the reviewer as an execution role. For this control plane the binding is the table above. Design and hard bugs are Opus. Implementation and ordinary fixes are Haiku. Review is not a worker role: Gate 1 is the Actions `review` check on a Haiku-class API model, and Gate 2 is the Actions `review-high-risk` check on an Opus-class API model. Role prompts still do not name a model id. The dispatch row in the deployment's routing file names the concrete id, and that id stays out of the repository. Docs, fixtures, and examples keep using fake ids.

`createModelRouter` in `runtime/lib/routing.mjs` rejects an allow-list that contains a Haiku model id. That guard exists so the escalation and decider path cannot run on Haiku. The implement job must not be routed through `createModelRouter`. It goes through the harness dispatch row, which already accepts the execution family. Putting the Haiku id into `RT_ALLOWED_MODELS` would make `createModelRouter` throw and would take the decider path down with it. The worker does not set that variable for the implement job.

The reviewer tier rule in `validateRouting` (reviewer tier `strong`) applies to the runtime gate path. After cutover that path is not what writes the review check, so a Haiku Gate 1 on Actions does not need a `strong` label to satisfy a table it does not consult. A hard-bug fixer that runs Opus sets `familyOverride` with a non-empty reason, which `validateRow` already requires when a role leaves its standing family.

Child environment of `pi`: no `GH_` or `GITHUB_` variables, no Actions secrets, `NODE_PATH` empty, current directory the clone, and a preflight that resolves every import in the changed files and fails the attempt when a resolved path sits outside the clone. That preflight is what turns the 485-respawn incident into one counted attempt. The agent is allowed to commit and push the issue branch. It is not allowed to merge, to push the default branch, or to force-push.

Lease: 20 minutes, refreshed every 5 minutes by a sidecar that only fast-forwards the state ref. The sidecar does not talk to the model. If the sidecar cannot refresh, the coding process checks the epoch before it pushes and exits without pushing when the epoch has moved. A second worker can claim only after `until`.

`roundtable init` writes the repo coordinates and confirms that the GitHub credential can push `rt/*`, that `pi` can complete a one-shot Haiku probe and a one-shot Opus probe, and that there is room for one clone. It does not copy scripts, and it does not create a scheduler unit. `roundtable run` starts the worker in the foreground. A service manager may restart that process; a multiplexer is not required and is not started.

## Migration

Each phase ships on its own and is verifiable on the default branch before the next phase starts. Rollback of every phase before the last is the same: stop setting the control flag, and the host scheduler is still startable. The flag is a repository variable, `RT_CONTROL`, read by both sides. Unset means today's host loop. `github` means the host scheduler spawns nothing.

**Phase 0. This document.** No behavior change. Verify: the file exists on the branch and `npm test` is unchanged.

**Phase 1. English verdict is the only accepted first line.** The parser returns unavailable for the legacy alias. Verify: the classify tests exit 0, and a fixture with the legacy first line is not a pass. In-flight reviews are re-requested; they are not failed shut in this phase.

**Phase 2. State ref and claim lock, library only.** A fake ref store proves one winner and one stale-writer failure. The host loop does not call it yet. Verify: `node --test` on the new test exits 0, and no workflow has been added.

**Phase 3. Shadow projection.** The host scheduler also writes the ref and the comment after it claims, and still makes its own decisions. Verify: for a claimed issue in a fixture, the comment epoch equals the ref epoch, and a second comment is not created. Drift between the host decision and the ref is a log line, not a behavior change.

**Phase 4. Actions opens a missing pull request.** On a push of `rt/<n>-*` (today's `rt/<n>-pi` names included), if no open pull request exists, the workflow opens one. A second run does not open another. The host may also try; a duplicate create is ignored when an open pull request for that head already exists. Verify: a fixture branch with no pull request gains exactly one, and the #808 shape (pushed head, no pull request) is covered by a test with a fake GitHub.

**Phase 5. The four checks run on the pull request, in parallel.** The host worker stops calling the local reviewer, the local high-risk review, and the local `npm test`, and it stops sleeping on CI. It pushes and returns. Merge is still the host's `rt-merge` until the next phase, and `rt-merge` now requires the four check runs. Verify: a test pull request shows the four checks starting without `needs` between them, and a merge function refuses a head whose `review` check is on the parent SHA. Measure one real pull request: the time from push to all-green is the slowest check, not the sum of the 25, 20, and 15 minute caps.

**Phase 6. Actions merges.** The merge workflow squashes when phase `merge` is legal. Safety files stay blocked. The host stops calling `rt-merge` for issues whose ref phase is `merge`. Verify: a docs-only green pull request merges with the host scheduler stopped, and a workflow-file pull request stays open with reason `safety-file`.

**Phase 7. The stateless worker claims one label.** Issues carrying `rt:gha` are claimed from the ref by the worker and ignored by the host scheduler. Budgets, the import preflight, the lease sidecar, and the alive ref are in this phase. Verify: kill the worker after the push; a second process on a fresh temporary directory resumes; the attempt count did not reset; an import fixture that points outside the clone increments the attempt by one and does not loop.

**Phase 8. Stall, health, and bench workflows.** Expired leases, missing pull requests, red default branch, and repeated signatures are handled with the host scheduler still running for unlabeled issues. Verify: an expired fixture lease becomes claimable with no local directory present; a repeated signature files one self issue; a red default-branch fixture pauses merges.

**Phase 9. Cutover.** Set `RT_CONTROL=github`. The host scheduler exits without spawning. `roundtable run` starts only the worker. Verify: this is the #804 record, below. The 72 h gate is not claimed in this phase. It is observed afterward by the bench workflow.

**Phase 10. Delete the host control plane.** The files in the delete table go, in one change, after the #804 record exists. Verify: `npm test` exits 0, and no launcher references `host/rt-sched.py`.

Rollback after phase 9: unset `RT_CONTROL` and start the host scheduler again, which is still in the tree until phase 10. Issues left in `rt:running` are readable from the state comment, which is the same recovery the current cutover note in `docs/architecture.md` describes, done from GitHub rather than from a local pid file. Rollback after phase 10 is a revert of the deletion commit. It is a code change, not a flag.

## How #804 validates it

#804 is the operator-run proof that `init` then `run` reaches a worker on a clean macOS machine and a clean Linux machine, with a real handler, no hand-copied files, an empty drift list, and sanitized transcripts on the issue. It exists because a real model credential is held by a person, so the loop must not claim the issue. That constraint stays.

#804 does not, by itself, prove the 72 h gate. It proves the architecture's load-bearing claim: a worker is replaceable, and GitHub is the state. The 72 h numbers are the bench workflow's job after cutover, over effective time, with the rules in `docs/autonomy-benchmark.md`.

The operator records all of the following on #804, for each operating system, with machine names, user names, addresses, absolute paths, and secrets removed:

1. A clean machine. No copied loop home, no tmux session, no pre-existing scheduler process.
2. `roundtable init` and `roundtable run` with a real `pi` login. The worker process is the only long-running process. No scheduler process appears.
3. The worker claims a seeded issue, pushes `rt/<n>-implement`, and the operator kills the worker.
4. A second `roundtable run`, on the same machine after the temporary directory has been removed, or on the other operating system, continues that issue from the state ref. It does not need a file from the first machine.
5. With the worker stopped, the open-pr workflow has opened exactly one pull request if the worker died before opening one, and the four checks run on the pushed SHA.
6. For a seeded docs-only issue, the merge workflow squashes while no worker process is running.
7. The drift list is empty, because there is no script copy to drift. The alive ref `codeSha` equals the default branch.
8. The commands and the sanitized outputs are pasted on #804.

Acceptance of this design's phase 9 is that record, on both operating systems. Acceptance of the exit gate is a later bench snapshot, and #804's text should say that so the two are not collapsed into one claim.

## Risks and limits

These are limits of this design, not a menu of other architectures.

**Actions minutes.** A 15 minute reconcile that only reads the API and exits within 30 seconds is about 32 minutes a day, about 1,000 minutes a month. Review jobs are the real cost: an 8 minute Haiku review and a 15 minute Opus review, on Ubuntu, per pull request, with concurrency capped at 2. The existing Check workflow already runs `npm test` on Ubuntu and macOS on every push and pull request; this design does not add a second test run. macOS hosted minutes are billed at 10×, so review jobs stay on Ubuntu. A day at the 4.5 merges-per-hour target burns review minutes quickly. If the quota runs out, jobs queue, merges wait, and the bench records `minutes-queued`. The loop does not relocate review onto the laptop to avoid the bill.

**Schedule is a backstop, not a clock.** `schedule` can be delayed under load. On a public repository GitHub disables scheduled workflows after 60 days without activity. The common path is event-driven: push, pull request, and `repository_dispatch` from the worker when it exits. The schedule heals a missed event. The next push or a manual dispatch turns a disabled schedule back on. The bench treats a missing reconcile for more than 2 hours as a stall, not as a quiet success.

**Secrets.** The `pi` login stays on the machine. It is not placed in an Actions secret. Hosted runners therefore cannot run the coding agent, and a machine that is off means no new commits, while already-pushed pull requests still get their checks, their review, and their merge. That is the availability split, and it is intentional. The review API key is a repository secret available to the review workflow only. The worker token cannot read it. Check summaries and logs must not print it; the hygiene check scans those bodies too. The denylist is a secret for the same reason it is kept out of the tree today. A missing review secret fails the review check closed.

**Latency.** Claim latency is one worker poll (60 seconds) plus the claim-lock round trip. Stall detection is at most one schedule interval (15 minutes) plus the lease (20 minutes), so a dead worker's issue is claimable within about 20 minutes and is commented within about 35 minutes. That is the 43 h incident brought under the #645 30 minute diagnosis bar. It is not instantaneous.

**Rate limits.** Workers poll with conditional requests. The claim lock serializes claim decisions, so a fleet of machines does not stampede the issue list. At this repository's volume one list-refs call covers the state refs. Pagination is required the day that call truncates, and the worker fails closed if the list is incomplete rather than claiming from a partial page.

**Review quality.** An 8 minute API review of a diff is a weaker reader than a 25 minute agent sitting in the worktree. The compensation is fail-closed: oversized diffs, thin rationales, and protocol or security paths become the Opus high-risk check or the local Opus hard job. The design accepts that ordinary Gate 1 is cheaper and shallower, and it keeps first-pass honest by refusing to merge without the check rather than by lengthening the Haiku review back to 25 minutes.

**Force-updates of `refs/rt/*`.** Fast-forward is the lock only if the worker token and the workflow token cannot force-update those refs. A ruleset has to say that. A token that can force-push the state ref can steal a lease. The worker token specified above cannot.

**Self-modification.** Because workflow files are safety files, the loop cannot merge a change to its own gates without the owner. That is the point. It also means a broken workflow is an owner fix, and that fix is an `owner-only` intervention, not a counted one, as long as it stays inside the owner-only cap. A habit of editing workflows by hand will burn the cap and show up as interventions. The migration phases are the planned edits; after cutover they should be rare.

**Inactivity and a single machine.** This design removes the scheduler as a single point of failure and keeps the coding agent as a single point of *progress*. Two machines can run the worker; the claim lock makes that safe. Zero machines means the queue waits. That wait is visible, and it is not counted as unsupervised success, which matches the effective-time rule: idle with nothing running and nothing claimable does not extend the 72 h clock, and idle with claimable work and no alive ref is a stall.

**Metric gaming.** Writing `self` on every Actions cycle makes U6 measurable; it does not make the other rows move. The scorer keeps ignoring loop-authored summaries when the raw objects exist. Closing an issue without a merged pull request still does not count. Re-labeling `blocked` to `hold` does not reset an owner-wait clock, and this design avoids that path by not using `blocked` for internal reasons in the first place.

## Ordered issue list

One observable behavior per issue. The size line is a warning for a Haiku implementer: stay inside it, and stop rather than widen the change. Dependencies are earlier issues in this list. None of these issues is filed by this document.

### GB-01 — A non-English verdict first line is unavailable

**Behavior.** A review whose first line is not `Verdict: pass`, `Verdict: reject`, or `Verdict: block` is classified unavailable and is not a pass.

**Depends on.** None.

**Acceptance.** `node --test test/runtime/classify.test.mjs` exits 0. The fixture whose first line is the legacy alias named in `docs/project-contracts.md` under Identity keys is unavailable. The three English lines still map to pass, fail, and blocked.

**Size.** About 80 lines in the parser and its fixtures. Fits a Haiku claim. Do not edit prompt policy in this issue.

### GB-02 — A stale state-ref writer loses

**Behavior.** Two concurrent updates of `refs/rt/state/<issue>` produce one winner. The writer whose parent is not the current commit is rejected and does not change the ref.

**Depends on.** None.

**Acceptance.** A unit test with a fake ref store: the second fast-forward from the same parent fails, and the stored epoch is the winner's epoch.

**Size.** About 200 lines for the ref module and the test. Fits a Haiku claim if the module does not also write comments.

### GB-03 — The claim lock admits one claimer

**Behavior.** Two workers taking `refs/rt/claim-lock` from the same parent produce one holder. The loser does not write an issue ref.

**Depends on.** GB-02.

**Acceptance.** A unit test: loser gets the stale-parent error, and exactly one issue ref moves to `claimed`.

**Size.** About 150 lines. Fits a Haiku claim.

### GB-04 — One state comment mirrors the ref

**Behavior.** After a successful claim, the issue has exactly one comment marked `<!-- rt:state v=1 -->`, and its epoch equals the ref. A second run replaces the body and does not add a comment.

**Depends on.** GB-02.

**Acceptance.** A fake-GitHub test asserts one comment id before and after a second projection, and equal epochs.

**Size.** About 150 lines. Fits a Haiku claim.

### GB-05 — The phase label mirrors the ref

**Behavior.** The issue's single phase label is the label in the state-model table. A hand-added second phase label is removed on reconcile.

**Depends on.** GB-04.

**Acceptance.** A fake-GitHub test starts from phase `go` with an extra `rt:blocked`, runs reconcile, and finds only `rt:go`.

**Size.** About 120 lines. Fits a Haiku claim.

### GB-06 — A pushed branch with no pull request gains exactly one

**Behavior.** A push of a branch matching `rt/<issue>-*` whose head equals the state ref, with no open pull request, results in one open pull request. A second run does not open another.

**Depends on.** GB-02.

**Acceptance.** A fake-GitHub test covers the #808 shape, including a branch named `rt/<n>-pi`. Assert one pull request after two runs.

**Size.** About 200 lines plus a thin workflow. Warning: keep the decision in the testable script and the workflow as a caller. If the workflow grows past a checkout and one script call, stop.

### GB-07 — Merge is refused unless the four checks are green on this head

**Behavior.** The merge decision throws when `checks`, `hygiene`, `review`, or `review-high-risk` is missing or is green on a different SHA, and when the persisted evidence head differs from the live head.

**Depends on.** GB-02.

**Acceptance.** A test feeds `createMergeEntryPoint` a parent-SHA review check and asserts it throws. A test with all four green on the live head, a docs-only path list, and no safety file returns a squash decision.

**Size.** About 200 lines of adapter and tests. Warning: do not rewrite `runtime/lib/merge.mjs`. Call it.

### GB-08 — The review check fails closed on timeout and on a bad first line

**Behavior.** The `review` check on a pull-request head succeeds only for an English `Verdict: pass` inside 8 minutes. Timeout and any other first line fail the check on that SHA.

**Depends on.** GB-01.

**Acceptance.** A test of the result mapper: pass, reject, block, a legacy first line, an empty body, and a timeout. The workflow timeout is 8 minutes and the job does not depend on `checks`.

**Size.** About 200 lines. Warning: copy the existing Gate 1 decision rule; do not invent a new review policy. The model call stays behind a fake in the test.

### GB-09 — High-risk is skipped-success when nothing triggered

**Behavior.** `review-high-risk` is success with summary `not-triggered` when `gate2Triggers` is empty and the risk script prints nothing. It is a real Opus check when either reports a reason.

**Depends on.** GB-08.

**Acceptance.** Unit tests: a docs-only file list is `not-triggered`; a file under `.github/workflows/` is triggered; a missing model result on a triggered diff is a failure.

**Size.** About 120 lines. Fits a Haiku claim. Reuse `runtime/lib/gate2-triggers.mjs`.

### GB-10 — A safety-file pull request is not merged

**Behavior.** A pull request whose changed paths match `safetyFiles` ends in phase `blocked` with reason `safety-file`, and the merge function does not squash.

**Depends on.** GB-07.

**Acceptance.** A test path list containing `.github/workflows/check.yml` blocks. A docs-only list does not.

**Size.** About 80 lines. Fits a Haiku claim. Reuse `runtime/lib/safety.mjs`.

### GB-11 — A red default branch pauses merges and opens one revert

**Behavior.** A failed Check workflow on the default branch stops new `merge` phases, reruns the failed jobs once, and opens one revert pull request if the rerun is still red. A second health run does not open a second revert.

**Depends on.** GB-07.

**Acceptance.** A fake-GitHub test: first failure reruns; second failure opens one revert; a third run opens nothing; an issue in `review` is not moved to `merge` while the pause holds.

**Size.** About 250 lines. Warning: port the existing `check_main` decisions; do not redesign revert. If the change touches `runtime/lib/merge.mjs`, stop.

### GB-12 — A live lease cannot be claimed twice

**Behavior.** An issue whose lease `until` is in the future stays with its holder. A second worker's claim is rejected.

**Depends on.** GB-03.

**Acceptance.** A test: the second claim leaves epoch, holder, and phase unchanged.

**Size.** About 100 lines. Fits a Haiku claim.

### GB-13 — Killing the worker leaves the branch and the lease

**Behavior.** A worker killed after it has pushed leaves the remote branch and the state ref intact. Nothing in the worker's temporary directory is required to describe the job.

**Depends on.** GB-12.

**Acceptance.** A test runs a fake agent that writes a commit and then raises the killed-process error. The ref still shows the head SHA and the holder. A second worker before `until` does not claim.

**Size.** About 200 lines. Fits a Haiku claim if the agent is a fake. Do not shell out to `pi` in this issue.

### GB-14 — An expired lease is claimable with no local directory

**Behavior.** When `until` is past, a worker that has no local state for that issue fast-forwards the phase to `claimed` for itself and clones the remote branch.

**Depends on.** GB-13.

**Acceptance.** A test with an empty working directory and an expired ref results in a new holder and the same head SHA.

**Size.** About 150 lines. Fits a Haiku claim.

### GB-15 — Implement runs Haiku through pi; design and hard bugs run Opus through pi

**Behavior.** A claim of job `implement` or `fix` launches `pi` with the execution-family model. A claim of job `design` or `hard` launches `pi` with the design-family Opus model. The prompt text contains no model id.

**Depends on.** GB-12.

**Acceptance.** A test of the launcher records the argv for each job and asserts the family. A test asserts `createModelRouter` is not called on the implement path. Fake model ids only.

**Size.** About 200 lines. Warning: do not put a real model id in the tree, and do not add the Haiku id to `RT_ALLOWED_MODELS`.

### GB-16 — An import outside the checkout spends one attempt

**Behavior.** When a changed file resolves a module outside the clone, the worker records signature `import-outside-checkout`, increments the attempt by one, and exits. It does not start `pi`, and it does not claim the issue again in the same process.

**Depends on.** GB-15.

**Acceptance.** A fixture package that imports a parent outside the clone produces one attempt increment and zero `pi` launches across two worker invocations started back to back. The second invocation is held by `notBefore`.

**Size.** About 180 lines. Fits a Haiku claim.

### GB-17 — The Haiku budget stops, then one Opus job runs

**Behavior.** After 3 implement attempts and 2 fix attempts, the next claim is job `hard` and the family is design. After that one attempt, a further failure moves the issue to `hold` and does not claim it again.

**Depends on.** GB-15.

**Acceptance.** A state-machine test drives six failures and asserts the job sequence `implement`, `implement`, `implement`, `fix`, `fix`, `hard`, then `hold`. A seventh claim is refused.

**Size.** About 150 lines. Fits a Haiku claim. This is the 485-respawn cap.

### GB-18 — A worker not on the default-branch SHA does not claim

**Behavior.** If the worker's checkout SHA differs from the default branch, it exits before taking the claim lock and records that SHA on `refs/rt/alive`.

**Depends on.** GB-12.

**Acceptance.** A test with a mismatched SHA asserts no issue ref changed, and the alive ref carries the mismatched SHA.

**Size.** About 100 lines. Fits a Haiku claim.

### GB-19 — Token counts land on the state ref

**Behavior.** Every finished job appends `{ job, inTok, outTok, parseOk }` on the issue ref. A completed issue with no usage row stays not measurable for C1; it is not stored as zero tokens.

**Depends on.** GB-02.

**Acceptance.** A test appends a row and reads it back. A second test with a missing row reports not measurable. No prompt text is stored.

**Size.** About 120 lines. Fits a Haiku claim. Reuse the row shape in `runtime/lib/usage-ledger.mjs`.

### GB-20 — An expired lease produces one stall comment within 30 minutes

**Behavior.** A lease past `until` by 30 minutes, or claimable work with `refs/rt/alive` older than 30 minutes, produces one comment naming the issue number and the phase. A second run does not add a second comment. No local path is an input.

**Depends on.** GB-04 and GB-14.

**Acceptance.** A fake-GitHub test with an expired ref and no directory asserts one comment and the issue number. A second call keeps the comment count at one.

**Size.** About 200 lines. Fits a Haiku claim. Reuse `runtime/lib/stall.mjs` for classification.

### GB-21 — The bench snapshot records the six exit-gate counters from GitHub

**Behavior.** A bench run fed only issues, pull requests, check runs, and ref bodies writes the six exit-gate counters (interventions, non-revert merges, self-sourced closures, unhealed stalls, leaks, red CI) and writes "not measurable" when a source is missing.

**Depends on.** GB-19 and GB-20.

**Acceptance.** `node --test` of the adapter against a fixture shaped like the GitHub objects. A missing usage source yields a null C1, not 0. Actions-authored events are `self` and are not counted as interventions.

**Size.** About 250 lines. Warning: call `scripts/rt-bench.mjs` and the modules under `scripts/rt-bench/`. Do not reimplement the formulas.

### GB-22 — A repeated signature files one self issue

**Behavior.** The third occurrence of a failure signature files one issue labeled `rt:self` and `rt:go`, with a `Bench:` line and the signature in the body, or updates the open issue that already has that signature. A fourth occurrence does not file another. The daily cap of 3 is enforced.

**Depends on.** GB-21.

**Acceptance.** A fake-GitHub test: three events, one issue; a fourth event, still one issue; a fourth signature on the same day, no new issue once the cap is reached.

**Size.** About 200 lines. Fits a Haiku claim. Port the cap rules from `host/idle_source.py`; do not port the file.

### GB-23 — With the control flag set, the host scheduler spawns nothing

**Behavior.** When `RT_CONTROL=github`, `host/rt-sched.py` exits before spawning a worker and before taking a claim.

**Depends on.** GB-06, so a pushed branch still gets a pull request while the flag is on.

**Acceptance.** A host test runs one cycle with the flag set and asserts zero spawn calls.

**Size.** About 80 lines. Fits a Haiku claim. This is a guard, not the deletion.

### GB-24 — `roundtable run` starts the worker and no scheduler

**Behavior.** On a machine with no loop home, `roundtable run` starts the stateless worker and does not start tmux, `host/rt-sched.py`, or `runtime/rtd.mjs --loop`.

**Depends on.** GB-14 and GB-18.

**Acceptance.** A CLI test with a fake exec records one worker invocation and zero scheduler invocations. The #804 operator steps match this command.

**Size.** About 200 lines. Warning: do not copy `host/bin` into a home directory as part of init. If the change starts writing a second script tree, stop.

### GB-25 — The host control-plane files are gone

**Behavior.** After the #804 record exists, the files in the delete table are absent, `npm test` exits 0, and no remaining file starts `host/rt-sched.py`.

**Depends on.** GB-23, GB-24, and the #804 record.

**Size.** This is a large deletion, thousands of lines including `host/test`. Warning: a Haiku claim should take it only as a deletion of the named paths plus the test references that then fail to import. If a surviving module needs a redesign, stop and leave that module.

**Acceptance.** `npm test` exits 0. A search for a launcher of `host/rt-sched.py` finds nothing.
