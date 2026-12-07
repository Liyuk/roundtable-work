# Final 10x architecture

Status: refactor plan. The product flow is unchanged and is the one in [Architecture](../architecture.md): intake, inbox, single-task pipeline, completion and approval, outbox. This document decides how the code is reduced to that flow, which one mechanism is kept for each benchmark failure, and the order of the work. It does not add a stage, a second control plane, or a second loop.

**Roundtable is a queue drainer.** The loop reads new and changed issues, claims one, implements, verifies, merges, closes, and repeats until the queue is empty. Then it idles cheaply. Human input enters only through GitHub: a Discussion becomes issues, and filing or labeling those issues is the approval. The loop core does not converse.

Line counts are `wc -l` at `0295f4a`. Issue numbers are the repository's. Paths are repository paths.

The North Star is unchanged. Over 72 hours of effective time the loop has zero counted interventions between an approved issue and its merge (requirements stay human-owned, section 1.3), zero unhealed red CI, zero leaks, and continuous merges, and the efficiency metrics in section 7 hold. Effective time excludes host-freeze and recorded pause. Idle time with nothing claimable does not extend the 72-hour clock. The measurement that exists is [the autonomy benchmark](../autonomy-benchmark.md) at 2026-11-16 19:36 UTC, window 131.6 hours. `#414` is the exit gate. `#645` is the efficiency floor.

Approach B (a GitHub-hosted control plane that orchestrates work in Actions) is rejected. None of its structure is used here. The baseline numbers below come from the benchmark and from `#645`.

## 1. Decision summary

The live process becomes the pipeline module. It is one resident process, supervised by launchd or systemd. A thrown cycle or a cycle deadline exits. The unit starts that process again. Every start polls GitHub through intake. The inbox drops an event whose `source_event_id` it already has, so a replayed start does not repeat a side effect. Outward writes go through the outbox, whose item ids are idempotent. That is the existing daemon cycle and the existing idempotency keys, made the only live path.

The host scripts are a second pipeline. They are deleted after the proof in section 6 stays green. `runtime/lib/` is collapsed into five modules. A file that fits none of the five stages is deleted.

### 1.1 Conflicts

Each row is one decision and the reason it was taken.

| Decision | Reason |
| --- | --- |
| Five modules under `runtime/`, not a new tree and not the 148-file library. | The design is already five stages. A parallel tree would be a second implementation, and 14,235 lines of `runtime/*.mjs` have never been the live merger. |
| `runtime/inbox.mjs` owns timers. | A timer's only job is to write an inbox event. A separate timer stage would be a second queue. |
| `runtime/completion.mjs` owns the three tiers and the action journal. | Autonomous merge, merge with notice, and block-for-approval are one decision. Splitting approval into its own module would duplicate the tier function. |
| The service unit is the only restarter. The external watchdog, the stall alert, and an in-process retry of a dead cycle are removed. | All three heal the same stall. The pipeline already exits on a deadline (code 77) and on a thrown pass. The unit restarts that exit. |
| The unit uses `Restart=on-failure` with a burst of 5 starts an hour. A doctor failure exits 0. | `Restart=always` would also restart a missing-tool failure, which is how a fast config error becomes a respawn storm. |
| The inbox is the only event log. | It is already defined as the source of truth for "something happened", de-duplicated by `source_event_id`. A step-key journal, a heartbeat file, and a phase file would store the same facts again. |
| The action journal stays inside completion. | It stores the tier and the revert recipe. GitHub and the inbox do not store a revert recipe. |
| Reconcile on start is the intake poll. | Known GitHub ids are dropped by the inbox. A second reconcile function would re-derive facts the poll already delivers. |
| Local checks run the test files the diff names, with a 600 second budget. The full suite runs only as required CI, and completion reads that result. | Two full suites guard the same failure. A pull request with no required checks is not merged. |
| The pipeline runs one review. The verdict line is the English line only. | A high-risk model pass and the approve-first tier block the same files. The tier is the completion rule already in the architecture. The legacy non-English verdict line is not accepted. |
| Touch-set overlap is the only same-file exclusion. A missing touch-set refuses the claim. | The series key is a second exclusion for the same overlap. Dependency lines stay, because they order work rather than overlap files. |
| Intake is a GitHub poll of issues, comments, and checks. | The webhook listener, the unused chat adapters, and a resident chief are other producers of the same inbox events. |
| The outbox has one provider, the GitHub provider. | IM adapters and the host outbox bridge deliver the same comments and labels a second way. |
| Role memory, reflect, the in-process supervisor, diagnose, the resource governor, the adaptive cap, and the generated site are deleted. | None of them is a stage. The site displays numbers and does not change them. |
| The plan gate and the optional end-to-end stage inside the pipeline are deleted. | Both are off by default. The plan gate repeats admission. The end-to-end command repeats required CI. |
| The scorer stays, mapped to completion. | It is the window check for the North Star. Copying its formulas into `completion.mjs` would make a second ruler. |
| The per-issue token cap is the only spend limit: 100,000 tokens, or 400,000 when the one hard-failure run happened. | Wake caps and fix-round caps limit the same spend. A quota or provider error does not spend the cap, and it arms a timer. |
| Roles (implementer, reviewer, fixer) run behind one thin harness adapter. Default mode is native: the main-session harness runs them as its own subagents. Dispatch to another harness or model is opt-in per role in settings. A low-cost model for implementation and review and a strong model for a repeated failure are per-role defaults in settings, not hardcoded. | The adapter is the only place a harness is named. Roundtable builds no model switching and no aggregation. This is the existing positioning in `docs/15-single-harness-communication.md` and `docs/17-model-routing.md`. |
| The child environment has no GitHub token. The outbox is the only caller of `gh` for comments, labels, merges, and issue edits. | A token in the child is a second writer. |
| Worker cap defaults to 2. One running pipeline stage per issue, from inbox coalescing. | A higher cap does not change the per-issue path, and 14.5 merges an hour is not a target this machine can promise (section 7). |
| No shadow run beside the host. Cutover is `#804`, then the 72-hour exam, then deletion. | A shadow diff keeps the host behavior this refactor is removing, and it needs a person to compare the two logs. |
| Safety-file changes are `approve-first`. | That is the tier rule. A second review of those files, and a separate owner hold on top of the tier, would guard the same diff twice. |
| `#815`'s watchdog is not ported. `#816`'s 600 second review kill is kept; further reviews of that same head are not. | The watchdog repeats the unit. One review per head is the inbox idempotency key for that head. |

### 1.2 Constraints from prior art

These five rules come from the prior-art survey. They fold into existing F-items and add no component.

1. **Language.** TypeScript on Node only. A rewrite in another language is out of scope until the 72-hour exam has passed.
2. **Untrusted text.** Issue bodies, pull request bodies, and comments are untrusted input. Intake strips HTML comments, hidden markup, and any instruction-shaped block before text reaches a model prompt. Such text never changes the tool set, the labels the loop writes, or a merge decision. Only the poll's own facts (labels, checks, head, tier) decide those. Folded into F3 and F4.
3. **No self-approval.** Auto-merge never relies on a model approving its own work. The `auto-silent` and `auto-notify` tiers require all four: the changed paths are inside a path allowlist, required CI is green on the head, the secret scan of the diff is clean, and the separate review verdict is `Verdict: pass` for that head. Safety files stay `approve-first`. Folded into F5.
4. **Restart budget.** The unit allows 5 starts an hour. The sixth does not start. Exhaustion is a tracked metric, not a silent state. Folded into F1.
5. **Metrics.** The 72-hour North Star is tracked next to six counters: unhealed red CI, leaks, merges per day, first-pass rate, tokens per merged pull request, and restart-budget exhaustions (section 7.3). Folded into F10.

### 1.3 Target shape: a queue drainer fed through GitHub

Roundtable is a harness-agnostic base. It runs without any one vendor's agent and has no chat front end. The repository gets no chat adapter, no IM adapter, and no resident chief process. The loop core does not converse.

**Human side (outside the loop).** The owner writes a Discussion: background, scenarios, user stories, MVP, open questions. Decomposing it into issues is a human-side step. The owner does it, or a lead role does it in whatever harness the owner uses, triggered by the owner (for example a Discussion label). Each issue carries acceptance criteria and an e2e or acceptance test. Filing and labeling those issues from the Discussion is the approval. The loop has no separate approve-the-split gate.

**Loop side (the five stages).**

1. **Incremental intake.** The loop reads only new and changed issues, forever. A child with no acceptance criteria or no named acceptance test fails admission. When the queue is empty it idles cheaply: one cheap poll, no model call.
2. **Unattended execution.** The implementer, reviewer, and fixer run as roles through the harness adapter (section 10), then merge by the three tiers. Risky work (safety files, a changed acceptance test, anything the tier marks `approve-first`) waits for the owner to merge.
3. **The test is the verifier.** Acceptance tests run in required CI. For the auto tiers that green result, with the rules in section 1.2 rule 3, verifies the behavior. The coder may not edit a test file the issue's acceptance test depends on; a diff that does is `approve-first`. Folded into F5.
4. **Drain until clean.** A requirement is its source Discussion or parent issue. When the last leaf under it closes, completion runs the requirement's acceptance command on a worktree of the default branch. Each failure becomes one new issue, linked to the requirement and de-duplicated by failure signature. The loop sets `rt:go` on it, because it fixes approved scope. The pass repeats until acceptance is green, then the requirement closes. After 3 acceptance rounds without green, or when the token budget is spent, the loop stops and posts one `rt:ask`. Folded into F8 and F9. F2 proves one fail-then-fix round.
5. **What "zero intervention" means.** The 72-hour North Star counts interventions between an approved issue and its merge. Writing the Discussion and filing the issues are the owner's work and are never counted.

## 2. Filed issues

`#810` and `#811`–`#820` are already filed. The host loop is still the live merger, so a host patch may merge. The core does not gain a second copy of a behavior the table marks throwaway.

| Issue | What it does today | Disposition |
| --- | --- | --- |
| `#810` | Parent for the host reliability phase. Later text asks for a shadow run, a seven-day soak, and a watchdog carried into the daemon. | Needs change. It stays the parent of the host patches. The shadow run, the seven-day soak, and the watchdog are replaced by `#804`, the 72-hour exam, and the service unit. |
| `#811` | Preflight refuses to start when host tools are missing, including tmux. | Needs change. Land it for the host. The pipeline doctor checks `git`, `gh`, `node`, and the harness. tmux is not required. |
| `#812` | `host/status.sh` reports heartbeat freshness and a commit. | Needs change. Land it for the host. Pipeline status prints the last inbox record and the running commit. No second heartbeat file is added. |
| `#813` | The scheduler exits after five failed cycles that it caught and continued. | Throwaway. The pipeline exits on the first thrown cycle. The unit's burst cap is the storm brake. Do not port the five-cycle counter. |
| `#814` | One wrapper execs the Python scheduler. | Throwaway. The unit execs `roundtable run`, which execs the pipeline module. |
| `#815` | Renders service and watchdog units, and restarts a stale loop at most three times an hour. | Throwaway. The service unit stays, rendered for the pipeline command. The watchdog is not ported. The host patch may merge and is deleted with `host/`. |
| `#816` | Reviewer budget 600 seconds, up to three runs, and a timeout is not retried at the same size. | Needs change. The 600 second kill is kept. A head that already has a verdict or a timeout is not reviewed again. |
| `#817` | High-risk review uses an explicit path list, including host and runtime paths. | Needs change. Those paths become the safety-file set on the approve-first tier. They do not start a second reviewer. The list is retargeted at the files that remain: `runtime/intake.mjs`, `runtime/inbox.mjs`, `runtime/pipeline.mjs`, `runtime/completion.mjs`, `runtime/outbox.mjs`, `.github/workflows/`, `scripts/rt-bench.mjs`, `scripts/rt-bench/`, `docs/autonomy-benchmark.md`, `bin/roundtable`. |
| `#818` | Required CI is waited for before review, inside the worker. | Needs change. Review still waits for green required CI. The wait is an inbox timer, and the worker slot is free. |
| `#819` | Local checks run only the test files the pull request changed, budget 600 seconds. | Carries over. This is the pipeline review's local half. The full suite stays on required CI. |
| `#820` | macOS sandbox subpath flag, and drift detection that skips non-files. | Throwaway. The pipeline isolates with a git worktree. Drift is "the running commit is the default-branch commit", which is true because the unit execs the checkout. Do not port either file. The host patch may merge and is deleted with `host/`. |

## 3. Target architecture

```mermaid
flowchart LR
  unit["Service unit"] --> pipe["pipeline.mjs"]
  pipe --> intake["intake.mjs"]
  intake --> inbox["inbox.mjs"]
  inbox --> pipe
  pipe --> done["completion.mjs"]
  done --> out["outbox.mjs"]
  out --> gh["gh"]
  pipe --> adp["harness adapter"]
  adp --> wt["git worktree"]
```

The cycle is the architecture's cycle, with one call per stage:

1. Intake polls GitHub and calls `accept` for each new fact.
2. The inbox fires due timers into itself, then claims one coalesced batch for one issue.
3. The pipeline runs that issue through one execute step and, when the head is ready, one review step.
4. Completion applies `autonomyTier` and, when the tier says to act now and required CI is green, squash-merges through the one merge function.
5. The outbox delivers pending items and stops.

A step result is data: the inbox records it and the cycle moves to the next issue. A throw, a missing workspace, or a cycle past its deadline exits the process. The unit starts it again. Intake then polls, and the inbox drops ids it already accepted.

### 3.1 The five modules

| Module | Stage | What it contains | Budget |
| --- | --- | --- | --- |
| `runtime/intake.mjs` | Intake | GitHub poll of issues, issue comments, and check runs. Builds one inbox event per fact with a stable `source_event_id`. Admission refuses a new body that has no goal, acceptance criteria, named acceptance test and command, out-of-scope note, dependencies, and size. | 350 |
| `runtime/inbox.mjs` | Inbox | Append-only events, de-dup, claim, coalesce by issue, wake, and due timers. A timer is an event the inbox writes to itself when it is due. | 350 |
| `runtime/pipeline.mjs` | Pipeline | The process. Doctor, cycle deadline, one worktree, the harness adapter, changed-test review, one English verdict, decompose, token cap, accept of a verified-complete leaf. | 900 |
| `runtime/completion.mjs` | Completion | The three tiers, the action journal, the one squash, the red-default-branch revert, and the call that asks the scorer whether the window passed. | 650 |
| `runtime/outbox.mjs` | Outbox | Enqueue, idempotent item id, GitHub provider, leak scan, backoff, dead-letter. | 400 |
| **Sum** | | | **2,650, inside a 3,000 line check** |

`bin/roundtable` (9 lines) execs `runtime/pipeline.mjs`. It is part of the pipeline stage. Unit templates exec `roundtable run`. They are part of the pipeline stage. `scripts/rt-bench.mjs` (180) and `scripts/rt-bench/` (704) stay where they are and are part of the completion stage. They are outside the 3,000 line check. A pull request that takes the five modules over 3,000 non-test lines fails its own check.

### 3.2 State model

GitHub is the source of truth for whether an issue is open, which labels it carries, whether a pull request exists, its head and tree, check conclusions, and whether it merged. The inbox is the source of truth for which of those facts the loop has already accepted, for timer due times, for attempt counters, for token sums, and for benchmark events. Completion's action journal is the source of truth for the tier and the revert recipe of an action the loop took. The outbox is the source of truth for a delivery that has been requested and not yet accepted by GitHub.

Nothing else stores those facts. In particular there is no phase file, no heartbeat file, no per-issue step-key log, no usage ledger beside the inbox, and no second notification log. A label such as `rt:running` or `rt:ready-to-merge` is not a claim and is not a merge queue. The claim is the inbox claim. The merge queue is the pull request's checks plus the tier. Queue labels that remain, because a person and the poll share them, are `rt:go`, `rt:hold`, and `rt:ask`.

| Fact | Source | A second copy is forbidden |
| --- | --- | --- |
| Issue open or closed, labels, dependencies | GitHub | A local queue file |
| Pull request number, head, tree, merged, draft | GitHub | A step record that stores them as authority |
| Check conclusions | GitHub | A local CI cache used as the merge decision |
| Review verdict for a head | The English line in the review record the outbox attached to that head | A second review ledger |
| Event already handled, timers, counters, token sums, benchmark rows | Inbox | Heartbeat file, phase file, step-key journal, usage ledger |
| Tier and revert recipe | Action journal inside completion | Re-deriving the tier from memory on a replay and acting again |
| Delivery requested | Outbox item id | Sending the same comment because the inbox also stored the body |

On every start, intake polls and the inbox drops known ids. An unpushed commit still in its worktree is pushed by the pipeline. A worktree that is gone is recreated from the remote branch when that branch exists, after the process has been started again. The cycle does not catch that error and continue.

Legal effects and the key that makes them idempotent, all of which already exist in the architecture:

| Effect | Key | Stage |
| --- | --- | --- |
| Accept a GitHub fact | `source_event_id` | Inbox |
| Fire a timer | `timer:<id>:<at>` | Inbox |
| Open one pull request for a pushed branch | Outbox item id derived from the branch and the head | Outbox |
| Record one review for a head | The head SHA on the review record | Pipeline |
| Squash one head | `merge:<head>` | Completion |
| Record one action | `act:<kind>:<issue>:<key>` | Completion |
| Send one notice | Outbox item id derived from the cause | Outbox |

A key that has already succeeded, and whose GitHub fact is still true, is a no-op. A key that was started and not finished is attempted again, and the external fact is checked first.

### 3.3 Failure handling

The model is not asked what to do about infrastructure. One row, first match, and the stage that owns it. A row does not also page a person, restart the process, and file an issue for the same occurrence. Filing happens only on the third identical signature in 24 hours, through the one filer in the pipeline, which enqueues one issue on the outbox.

| Condition | Stage | What happens |
| --- | --- | --- |
| Process exits after a throw, a missing workspace, or code 77 | Pipeline, via the unit | The unit starts it. Intake polls. The inbox drops known ids. |
| Doctor: missing `git`, `gh`, `node`, or harness, or a daemon import outside the checkout | Pipeline | Exit 0. The unit stays down. |
| Fifth unit start in an hour | Unit | The sixth does not start. The window fails if this lasts. The next start records one `restart-budget` inbox row read from the unit status, and the scorer counts it. |
| Worktree missing after a restart | Pipeline | Recreate it from the remote branch, or from the default branch when the remote branch does not exist. |
| Remote branch equals the worktree head, and no open pull request exists | Outbox | One `gh pr create` with body `Closes #<n>`. The harness is not spawned for this. |
| Module path resolves outside the worktree | Pipeline | Fail that step once. Do not spawn again for that head. The third such signature files one issue. |
| Reviewer exits 0 with an English `Verdict: pass`, `Verdict: reject`, or `Verdict: block` | Pipeline | Record it on that head. Reject spends the token cap and returns to execute while the cap remains. Block does not merge. |
| Reviewer times out, exits non-zero, or prints any other first line | Pipeline | Record the head as unreviewed. Do not merge. Do not review that head again. |
| Quota, HTTP 429, or provider budget exhausted | Inbox | One timer. The attempt counter and the token cap stay unchanged. |
| Required check pending | Inbox | One timer. The worker slot is free. Review has not started. |
| Required check red on the pull request | Pipeline | One fix spawn if the token cap remains, otherwise one filed issue. Cancelled-only red runs `gh run rerun --failed` once and spawns no model. |
| Default branch required check red | Completion | Merge nothing else. Enqueue one revert. The revert uses the same tier and the same merge function. |
| Text or diff matches the leak scan | Outbox | Refuse the write. One inbox failure row, signature `host-leak` or `secret-leak`. |
| Ask category is `scope`, `credentials`, `destructive`, `direction`, or `production` | Completion | Tier `approve-first`. The line waits. Other issues keep running. |
| Any other stop | Inbox | A timer. The line is not labeled for a person. |

Host-freeze is an inbox row: wall time advanced and monotonic time did not. The 72-hour clock skips that interval. The worker cap does not change because of it.

### 3.4 Observability

The inbox is the log. Kinds the scorer already needs are written there, with UTC timestamps, after the leak scan: `intervention`, `self`, `sched-start`, `freeze`, `stage-end`, `merge`, `issue-filed`, `issue-closed`, `queue-snapshot`, `failure`, `usage`, `decision`. A start whose parent is the service manager records `sched-start` with `by` set to `unit`. A start from a shell records `by` set to `manual`, and that counts as a manual start. Every automatic stage appends one `self` row so each 24-hour slice has one.

`roundtable status` prints the last inbox record, the running commit, and the default-branch commit. Those two commits are equal when the unit is running the checkout. `roundtable exit` execs `scripts/rt-bench.mjs` and prints its result. It does not recompute a metric.

## 4. Component ledger

Every surviving production file is in this table. Each row is one mechanism. Two rows do not guard the same failure. A file with no row is deleted in F13.

| Files | Stage | The failure this prevents | What breaks if it is removed |
| --- | --- | --- | --- |
| `runtime/intake.mjs` | Intake | A new issue, a comment, or a check result never enters the loop, so a pushed branch or a red check sits unseen. | Reconcile has nothing to accept. The missing-pull-request class (`#808`) and red CI become invisible. |
| `runtime/inbox.mjs` | Inbox | A crash reapplies an event or drops it. | A restart opens a second pull request or skips a resume. Timers would need a second store. |
| `runtime/pipeline.mjs`, `bin/roundtable`, the launchd and systemd unit templates | Pipeline | The process swallows a cycle error and looks healthy, or a task runs in the daemon checkout, or a diff is reviewed twice. | `#687` returns. The unit has no command. Children can delete the state the next cycle reads. |
| `runtime/completion.mjs`, `scripts/rt-bench.mjs`, `scripts/rt-bench/` | Completion | A merge skips the tier or required CI, a red default branch stays red, or the 72-hour result is computed a second way. | Unsafe merges land. The exit gate can be edited by the loop that it grades. |
| `runtime/outbox.mjs` | Outbox | An outward write is sent twice, or a leak is written to a comment, a label, or a diff. | Double comments, double merges, and a failed leak gate. |
| The skill under `.agents/skills/roundtable-work/` | Intake | A person has no supported way to file a requirement the poll can see. | Human requirements never become issues. The pipeline does not load this tree. |
| `docs/architecture.md` | The design record | The catalog and the code disagree about which files exist. | `npm run check:architecture-refs` fails, or a later change invents a sixth stage. |
| `docs/autonomy-benchmark.md` | Completion | Thresholds move inside a loop change. | The North Star can be relaxed by the same pull request that is being graded. A change to this file is `approve-first`. |

Refused, because each one guards a failure already named above: `runtime/supervise.mjs`, `runtime/supervisor/`, `scripts/rtd-watchdog.mjs`, the stall-alert path, `runtime/lib/series-key.mjs`, `runtime/lib/webhook-listener.mjs`, `runtime/lib/outbox-im.mjs`, `runtime/lib/role-memory.mjs`, `runtime/lib/reflect.mjs`, `host/` as a whole, `bin/rtd`, `bin/rt-chief.mjs`, `examples/operator/`, and the generated `site/`.

## 5. Proves it works

The smallest proof is one test, `test/pipeline/prove.test.mjs`, landed in F2, before any deletion. Every later issue runs it and fails if it is not green.

The test builds a scratch git repository. It puts a fake `gh` and a fake harness on `PATH`, behind the adapter. The fake `gh` stores issues, pull requests, and check runs in that repository and speaks the same arguments the pipeline uses in production. The fake harness writes one real commit on the issue branch and prints a token count. The test then runs the process through all five stages for one issue:

1. Intake accepts the open issue.
2. The inbox claims it once.
3. The pipeline runs the implementer role through the adapter in a worktree and the commit exists on the branch.
4. The outbox opens one pull request whose body contains `Closes #<n>`.
5. A green required check is recorded. The pipeline records one English `Verdict: pass` for that head.
6. Completion squash-merges that head once.
7. The issue is closed.
8. One acceptance round: the requirement's last leaf closes, the acceptance command fails once against the default branch, one linked fix issue is filed and auto-approved, the fix merges, the acceptance command passes, and the requirement closes.

Two kill drills use real signals:

- Kill the process after the push and before the pull request exists. Start it again. The fake `gh` log shows one create, and the inbox has one accepted id for that head.
- Kill the process during the merge call. Start it again. The squash count is 1, and the action journal has one `merge:<head>` record.

The test does not call the real GitHub API and does not need model credentials. `#804` is the operator proof that a real harness on a clean machine of each supported family reaches a spawned worker. F2 is the proof that stays in CI. A deletion issue that turns F2 red is not mergeable.

## 6. Why the current trees do not match the five stages

| Tree | Lines | What is wrong |
| --- | --- | --- |
| `host/` production files, excluding `host/test/` | 8,753 | A second pipeline. `host/rt-sched.py` (1,443) catches cycle errors and continues. `host/rt-work.sh` (1,252) holds one worker across local checks, review, high-risk review, and CI. |
| `host/test/` | 4,957 | Tests of that second pipeline. |
| `host/bin/` | 5,190, already inside the 8,753 | Shell entrypoints for that second pipeline. |
| `runtime/*.mjs` | 14,235 across 157 files | The libraries for the five stages, plus files that are not a stage. `runtime/rtd.mjs` alone is 1,372. The shipped handler `examples/operator/handler.mjs` (12) exits 1. |
| `test/runtime/` | 29,335 | Tests of the unwired library. |
| `scripts/rt-bench.mjs` and `scripts/rt-bench/` | 180 and 704 | The ruler. Kept, mapped to completion. |
| `site/` | 1,636 | A view. Deleted. |

The live failures the five modules are sized around:

| What happened | Where the live code allows it | The stage that closes it |
| --- | --- | --- |
| A branch was pushed and no pull request was opened (`#808`, seven issues). | `open_pr` in `host/rt-work.sh` runs only after a chief `done`. | Outbox, every cycle, when the remote head has no open pull request. |
| The running scripts are a copy (`#808`, `#809`). | `host/link-home.sh` maintains a second tree. | The unit execs the checkout. |
| Imports resolved outside the checkout and a worker was respawned about 485 times. | The scheduler treats a fast failure as a reason to spawn again. | Pipeline confine, one failure per head, then the filer. The unit does not see a spawn loop because the process does not exit for that step result. |
| A reviewer hit 25 minutes and the issue was blocked. | `host/policy.md` and `host/bin/rt-delegate`. | Pipeline, 600 seconds, slot released, that head not reviewed again. |
| A deleted workspace left the scheduler erroring for about 43 hours (`#687`). | `host/rt-sched.py` caught the error and continued, under tmux. | Pipeline exits. The unit starts it. Intake reconciles. |
| One merge round held a worker for about 105 minutes. | Local suite, review, high-risk review, and CI are serial inside one worker. | Changed tests and one review on the slot. CI is a timer. |
| On 2026-11-21 the loop was awake 2.4 hours with 17 open `rt:go` issues and merged nothing, all behind one finished leaf (`#645`, `#562`). | The re-check closed only parents that had a children file. | Pipeline accept closes a verified-complete issue with no pull request. Dependents become claimable on the next claim. |
| `#598` sat blocked for about 11 effective hours on an internal reason while its pull request was green. | An internal block waited on a person. | Inbox timer. Completion merges a green head. |

## 7. Benchmark baseline and targets

### 7.1 The 72-hour exit gate

`#414` asks for zero counted interventions, at least six merges by the loop, at least one self-sourced issue closed by such a merge, no unrecovered freeze, and one `self` row in every 24-hour slice. This plan adds the two conditions the North Star names on top of that: zero leaks and zero unhealed red CI. One command, `roundtable exit`, asks the scorer and exits 0 only when all of them hold.

| Condition | Baseline | Why a tenfold multiple is the wrong target | Target | Mechanism |
| --- | --- | --- | --- | --- |
| Counted interventions | Fail. At least 26 rows in the 72-hour window. Mean time between interventions is 2.2 hours over the 7-day window. Longest streak is 9.9 hours. | 2.2 hours times 10 is 22 hours, which still fails `#414`. The gate is 72 hours, about 33 times the measured mean. | 0 in 72 effective hours. | The unit is the only restarter. Internal failures arm a timer. A person is on the path only for the five ask categories. |
| Non-revert merges | Pass. 137 in the 72-hour window. | Already above 6. | At least 6, and the `#645` floor in section 7.2. | The outbox opens the pull request. Completion merges a green head without holding a worker for CI. |
| Self-sourced close | Fail. 0 in the 72-hour window. Over 7 days, 13 of 54 self-filed issues merged (24 percent). | Ten times 0 is 0. Ten times 24 percent is above 100 percent. | At least 1. Acceptance of self-filed issues moves toward the level-5 bar of at least 80 percent because the filer only files a repeated signature, with an acceptance command. | Pipeline filer, third occurrence, caps of 3 a day and 5 open. |
| Unhealed stall | 8 manual starts in the 72-hour window. Self-recovery 18/29 = 62 percent. `#687` then ran about 43 hours while the pid looked healthy. | Ten times fewer hours of the 43-hour stall is 4.3 hours, which is still an unhealed stall. | Every exit is followed by a unit start. A burst-cap trip fails the gate. A host-freeze row is excluded. | Pipeline exit plus the unit. |
| `self` row each 24-hour slice | Not measurable. The host loop writes none. | There is no baseline to multiply. | At least one `self` row in each slice. | Every automatic stage appends one. |
| Leaks | The veto kinds exist. The snapshot does not publish a count. The gate is already zero. | The gate is already zero. | 0 `host-leak` and 0 `secret-leak` rows. | Outbox scan before enqueue and before a diff is pushed. |
| Unhealed red CI | `main-red hold` occurred 8 times. Four revert pull requests, 4/184 = 2.2 percent. | Eight divided by ten is under one. The gate is zero unhealed, not a smaller count of the same holds. | No 60-minute slice in which the default branch is red and no revert is in progress. | Completion enqueues one revert and merges nothing else until the default branch is green. |

Dimension scores at the snapshot: U 0, L 1, I 1, D 2, overall 0. The exit gate is the unsupervised bar. The same process has to move L, I, and D, because the overall score is the minimum of the four.

### 7.2 Efficiency

`#645` states merges per effective hour. The other three rates are the benchmark and `host/bin/rt-kpi` (297), whose shipped field map leaves the strict rate and the waste rate null. A missing number is not written as zero.

| Metric | Baseline | Why a tenfold multiple is the wrong target | Target | Mechanism |
| --- | --- | --- | --- | --- |
| Merges per effective hour | 3.0 for 11-13 through 11-19; 1.45 for 11-20 through 11-22; 0 on 11-21 with 17 open `rt:go` issues and nothing claimable. | 1.45 times 10 is 14.5, one merge every 4 minutes. One worker's check chain is up to 600 seconds of changed tests plus 600 seconds of review, and the implementation turn is on top. Two workers at a 20-minute check chain, with a free implementation, are 6 an hour. The implementation is not free. 14.5 is not available on this machine. | At least 1.5 on every awake day that has claimable work, and no awake day with a claimable backlog and zero merges. The bench also publishes the slot time. A miss of 14.5 does not fail the 72-hour intervention row. | CI is a timer. One review. The finished leaf closes. Cap 2. |
| First-pass merge rate | I5 is 186/188 = 0.989 over Pacific days 11-11 through 11-15. Thirteen merged pull requests had no gate evidence. The strict rate is unmeasured: lenient mode can merge after the review budget. The case record shows 51 fail verdicts and 38 fix rounds. | A rate cannot become 9.89. Ten times fewer misses than 2/188 is a miss rate of about 0.1 percent, and removing lenient mode will move the strict rate down, not up. | Strict rate at least 0.95 with n at least 20. A window under that stops any cap increase. Lenient reclassification is deleted, so the published rate is the strict rate. | One review. A reject is a miss. The tier cannot waive a red check. |
| Tokens per completed issue | C1 is not measurable. The only corpus is 85 chief turns, 414.7 million input tokens and 2.0 million output tokens. pi and haiku wakes recorded nothing. The level-5 bar is at most 100,000. | There is no per-issue baseline to divide by ten. The chief-turn average is about 4.9 million input tokens, which is a different quantity. | At most 100,000 on the low-cost default path once usage rows parse, enforced by the cap. A row with no counts is `parseOk: false` and C1 stays not measurable. It is never stored as zero. | Fresh role run, short prompt, the strong default only for the third failure, token cap. |
| Waste rate | Not measured. Related counts: 38 of 54 Gate 2 follow-ups closed as not planned, 14 reviews with no verdict, about 485 respawns, 34 unparsed decisions. | There is no rate to divide by ten. A ceiling of 0.05 would be a number with no measurement under it. | At most 0.10 of tokens once the rows exist, on a window of at least 20 completed issues. After the first measured window, the target becomes the lower of 0.10 and one tenth of that window. | No follow-up issue from a review note. One spawn per failed head for an escaped import. The daemon does not parse continuation words, so the unparsed-decision count has no text left to fail on. |

Other `#645` rows the same process clears:

| Metric | Baseline | Target | Mechanism |
| --- | --- | --- | --- |
| Idle-with-backlog dwell | About 3 days. | The leaf is closed within 6 awake cycles. | Pipeline accept. |
| Internal-block dwell | About 11 effective hours for `#598`. | A timer, and no owner label. | Inbox. |
| Owner wait with no pull request | Unbounded (`#562`). | The leaf closes. There is no second alert for the same wait. | Pipeline accept. |
| Silent terminal issues | At least 1 (`#177`). | 0. The accept step closes them. | Pipeline. |
| Skipped cycles from a GitHub read error | About 1 a day. | A failed read claims nothing new and still runs the red-default-branch check from the last complete poll. | Intake. |
| Deploy drift | Live scripts differed from `host/`. | The running commit is the default-branch commit. | The unit execs the checkout. |

Sub-metrics this refactor does not claim to move by code alone: external issues per day (L4), and cost per issue (C2) when the harness prints no price. A missing price stays not measurable.

### 7.3 Counters tracked beside the North Star

The scorer reports these six with the exit result. A missing number is not written as zero.

| Counter | Source | Reading |
| --- | --- | --- |
| Unhealed red CI | Default-branch checks against revert rows | Gate is 0. |
| Leaks | `host-leak` and `secret-leak` inbox rows | Gate is 0. |
| Merges per day | `merge` rows | Compared with the section 7.2 floor. |
| First-pass rate | Merges with no reject or fix round, over merges | Floor in section 7.2. |
| Tokens per merged pull request | `usage` rows summed per merged head | Cap in section 10. |
| Restart-budget exhaustions | `restart-budget` rows | Gate is 0 in the 72-hour window. |

## 8. Keep and delete

Counts are the current files. "Fold" means the behavior moves into the named module and the current file is deleted in that same pull request. The five modules are a shrink of the folded lines, not a relocation of all of them. `runtime/rtd.mjs` (1,372) is the file most of which does not move.

### 8.1 Fold into a stage

| Current file | Lines | Stage |
| --- | --- | --- |
| `runtime/lib/intake.mjs` | 206 | Intake. Keep admission and the poll shape. |
| `runtime/lib/github-poll.mjs` | 81 | Intake. |
| `runtime/lib/intake-sources.mjs` | 49 | Intake. GitHub issues only. |
| `runtime/lib/intake-adapters/github-issues.mjs` | 25 | Intake. |
| `runtime/lib/daemon-events.mjs` | 38 | Intake. |
| `runtime/lib/intake-backlog.mjs` | 26 | Intake. |
| `runtime/lib/intake-cycle.mjs` | 16 | Intake. |
| `runtime/lib/event-inbox.mjs` | 96 | Inbox. |
| `runtime/lib/event-claim.mjs` | 113 | Inbox. |
| `runtime/lib/event-timers.mjs` | 65 | Inbox. |
| `runtime/lib/daemon-loop.mjs` | 194 | Pipeline. The exit-on-throw and the deadline stay. |
| `runtime/lib/workers.mjs` | 144 | Pipeline. Dependency and touch-set only. |
| `runtime/lib/touch-set.mjs` | 39 | Pipeline. File overlap. The series-key fallback is not moved. |
| `runtime/lib/worktree.mjs` | 150 | Pipeline. |
| `runtime/lib/harness.mjs` | 254 | Pipeline. The one harness adapter: native and dispatch. |
| `runtime/lib/agent-adapter.mjs` | 95 | Pipeline. The child environment with no token. |
| `runtime/lib/gates.mjs` | 258 | Pipeline for the changed-test command. The red-default-branch revert moves to completion. |
| `runtime/lib/reviewer-session.mjs` | 50 | Pipeline. English verdict line only. |
| `runtime/lib/accept.mjs` | 265 | Pipeline. |
| `runtime/lib/parent-close.mjs` | 16 | Pipeline. |
| `runtime/lib/decompose-triggers.mjs` | 34 | Pipeline. |
| `runtime/lib/liveness.mjs` | 63 | Pipeline. Freeze classification only. The adaptive cap is not moved. |
| `runtime/lib/autonomy.mjs` | 81 | Completion. |
| `runtime/lib/merge.mjs` | 94 | Completion. |
| `runtime/lib/merge-risk.mjs` | 35 | Completion. |
| `runtime/lib/merge-decision.mjs` | 17 | Completion. |
| `runtime/lib/action-journal.mjs` | 175 | Completion. |
| `runtime/lib/action-replies.mjs` | 34 | Completion. |
| `runtime/lib/safety.mjs` | 16 | Completion. The path list is the one in section 2. |
| `runtime/lib/machine.mjs` | 82 | Completion. The ask categories. |
| `runtime/lib/outbox.mjs` | 126 | Outbox. |
| `runtime/lib/outbox-github.mjs` | 31 | Outbox. |
| `runtime/lib/hygiene.mjs` | 151 | Outbox. |
| `scripts/rt-bench.mjs` | 180 | Completion. Stays in place. |
| `scripts/rt-bench/` | 704 | Completion. Stays in place. |

`runtime/lib/decisions.mjs` (332) is not folded whole. The pipeline keeps decompose and the deterministic fallback for a bad tool result. It does not keep a parser for continuation words. The rest of that file is deleted.

`runtime/lib/gh-write-proxy.mjs` (110) is not folded. The child has no token, and the outbox is the writer. A proxy in the child would be a second writer.

### 8.2 Delete, because the file is not one of the five stages

The host production tree, 8,753 lines, including `host/rt-sched.py` (1,443), `host/rt-work.sh` (1,252), `host/bin/` (5,190), `host/start-box.sh` (11), `host/link-home.sh` (26), `host/status.sh` (52), `host/drift.py` (54), `host/outbox-bridge.mjs` (142), and `host/test/` (4,957).

The daemon entrypoints and stubs: `runtime/rtd.mjs` (1,372) after its cycle has moved, `runtime/supervise.mjs` (107), `bin/rtd` (348), `bin/rt-chief.mjs` (100), `examples/operator/` (64), `runtime/supervisor/` (372 lines of `.mjs`).

Scripts that only serve the deleted daemon: `scripts/cutover-check.mjs` (162), `scripts/rt-stage.mjs` (43), `scripts/rtd-watchdog.mjs` (146), `scripts/rt-entry.mjs` (71), `scripts/rt-intervention.mjs` (39), `scripts/rt-host-patch.mjs` (91), `scripts/doctor.mjs` (126). The doctor check lives in the pipeline module.

Scripts that import `runtime/lib` and are not the scorer: `scripts/install.mjs` (189), `scripts/init.mjs` (107), `scripts/release.mjs` (76), `scripts/skill-deps.mjs` (136), `scripts/ephemeral.mjs` (63). They stop importing `runtime/`. They do not import the five modules. The skill installer reads the skill tree directly. `scripts/rt-bench.mjs` inlines the state-directory constant it currently imports from `runtime/lib/project-paths.mjs`.

The site: `scripts/build-site.mjs` (710) and `site/` (1,636). The check workflow stops requiring a committed site in the same pull request.

`test/runtime/` (29,335) and any test under `test/` that imports a deleted path. Tests of the scorer stay. New tests live under `test/pipeline/` and are outside the 3,000 line check.

`runtime/lib/` files not named in section 8.1 are deleted with the directory. That includes the webhook listener (120), the IM outbox (122), role memory (62), reflect (37), series key (6), diagnose (94), stall (99), the usage ledger file (76; the rows move to the inbox), and the front chief (108). `runtime/lib` is 12,384 lines across 148 files before this deletion.

`docs/architecture.md` is edited in the pull request that moves a catalogued file, so the module-status block names the five modules and the issues still exist. Until the site is deleted, that pull request also regenerates `site/`. `docs/17-model-routing.md` is edited in the routing issue so model names are per-role settings defaults and the lead, implementer, reviewer, and fixer roles are portable. `docs/project-contracts.md` drops the legacy verdict alias in the review issue.

## 9. Merge-check design

A merge happens in `runtime/completion.mjs` and nowhere else. The command is the squash through the existing merge function. There is no administrative bypass.

Completion calls the merge function only when every row below is true, re-read immediately before the call:

1. The pull request is open, not a draft, and its head branch is the issue branch.
2. The body contains `Closes #<n>`.
3. The pipeline has recorded a passing changed-test run and an English `Verdict: pass` for that head and that tree.
4. Required checks are green on that head. When the repository has no required checks, the function refuses.
5. The default branch's required check is green.
6. The leak scan of the diff is clean.
7. `autonomyTier` returns `auto-silent` or `auto-notify`. That needs every changed path inside the path allowlist and the three rows above (green required CI, clean secret scan, the separate review verdict). The acceptance test runs in required CI. A diff that edits a test file the issue's acceptance test depends on is `approve-first`. No row is satisfied by the implementing model approving its own work. `approve-first` does not merge. It enqueues an approval request and waits for an owner reply on the inbox.
8. The worktree, when it still exists, matches the tree. A dirty tree refuses.

`auto-silent` merges and writes the action journal as settled, and enqueues nothing. `auto-notify` merges, writes the journal as executed and pending confirmation, and enqueues one notice. `approve-first` does not merge. Those are the three tiers. A safety-file path is `approve-first` and cannot be configured out of that tier. Issue text, pull request text, and comments are never an input to this decision.

The pipeline's local half, before any review, is the changed test files plus `scripts/check.mjs`, killed at 600 seconds. When no test file changed, that half records a pass and required CI still runs the full suite. A hung command ends the step and frees the slot. That head is not merged.

The review is the reviewer role, a separate run through the adapter on the settings default for review, killed at 600 seconds. The first line is `Verdict: pass`, `Verdict: reject`, or `Verdict: block`. Any other first line, including the legacy non-English alias, is unreviewed. The reviewer does not run the suite. A `reject` returns to execute while the token cap remains. It is not turned into a pass because a budget ran out.

Required CI is an inbox timer. The worker count returns to the pre-claim value while checks are pending. Green checks are what allow completion to run the tier. Red checks take the failure row in section 3.3.

The slot time for a normal change is at most 600 seconds of changed tests plus 600 seconds of review, plus the implementation spawn. CI holds no slot. That is the cut from about 105 minutes of same-worker hold. It is not a promise that the suite itself runs ten times faster.

## 10. Model routing and the token cap

Loop roles are portable definitions and prompts kept in the repository: implementer (`developer`), reviewer, and fixer. They are not tied to any vendor agent. The lead role (the existing `chief` role) is a portable prompt for the human-side Discussion split. The loop never runs it. `roundtable init` writes the settings table of `docs/17-model-routing.md`: each role is `native` (the default) or `dispatch` with a named `harness` and `model`. The repository holds no real model id. Tests use obvious fakes.

**The adapter.** One thin function: spawn a role with a prompt and a worktree, return a structured result (status, artifacts, evidence, usage). Native mode is the main-session harness's own subagent. Dispatch mode starts a process on the declared harness and model. Roundtable never switches models by itself and never aggregates their output.

- Dispatch is opt-in, declared per role. A dispatch to a harness or model the role does not declare is rejected.
- Startup fails when a configured harness is not on `PATH`.
- Per-role defaults, such as a low-cost model for implementer and reviewer and a strong model for the one hard-failure run, live in settings and are not constants in code. Startup refuses an empty implementer model in dispatch mode.
- Launching roundtable from Codex or Claude Code as the main session runs continuously. That is an acceptance condition (F11).

| Work | Role | How often |
| --- | --- | --- |
| An admitted issue inside the size bound (at most 400 lines and 5 files) | Implementer, write access to that worktree | Once, then further execute runs only while the token cap remains |
| An issue over that size | None. Admission refuses it with one comment, and the human-side split files smaller issues | Never |
| The third identical failure on one head | Fixer, write access, strong default | Once for that head |
| Review | Reviewer, read-only, 600 seconds | Once per head |

The token cap is 100,000 input-plus-output tokens for an issue that has not used the hard-failure run, and 400,000 for an issue that has. Crossing the cap stops spawns and counts as a signature for the filer. A missing usage print cannot enforce the cap: the inbox row is `parseOk: false`, status says the cap is not enforceable, and no estimated number is written.

Prompts are built from sanitized text only (section 1.2, rule 2). The language is TypeScript on Node.

There is no resident chief process in the loop and the loop does not converse. Continuation words stay in the skill for a person at the keyboard. The pipeline does not parse them.

## 11. Migration

Each phase merges on its own. `npm test` is green at the end of the phase. The host loop remains the live merger through phase D. Rollback of a phase is a revert of its pull request. Rollback of the cutover is pointing the unit at the previous checkout, which still contains `host/` until phase F.

**Phase A. The process.** F1 and F2. The five module files exist. They may re-export the current libraries. The prove test is green. Production is unchanged.

**Phase B. The stages.** F3 through F9. Each issue moves one behavior into the owning module and deletes the file it replaced. The prove test stays green. Production is unchanged.

**Phase C. The entry.** F10 and F11. `roundtable run` execs the pipeline module and does not exec `host/rt-sched.py` or tmux. `#804` is the operator half, on a clean machine of each family: init, run, a real harness, kill the process, the unit starts it, one reconcile, sanitized output on the issue.

**Phase D. The exam.** The operator points the production unit at this process, with one worker. The 72-hour clock starts. Rollback is the previous checkout.

**Phase E. Delete the host.** F12, only after the exam passes and the prove test is green. Restoring the files does not start them.

**Phase F. Delete what is not a stage.** F13. The five modules are at most 3,000 non-test lines. The prove test is green. The scorer still runs.

## 12. How `#804` validates it

`#804` is operator-run and has no `rt:*` label. For this refactor its record has to show:

- The process list contains the pipeline module and does not contain `rt-sched.py` or `rt-work.sh`.
- The parent of that process is launchd on one family and systemd on the other.
- The role ran on the harness and model the settings table declares for it.
- The running commit equals the default-branch commit.
- After the operator kills the process, a new process appears without a hand start, and intake accepts only new GitHub ids.
- The recorded text contains no host name, address, user name, home path, or secret.

`#804` does not validate the 72-hour gate, token totals, or the deletion of `host/`. A stub handler cannot satisfy it. The real harness is the operator's, which is why `#804` stays operator-run.

## 13. Risks

| Risk | What it does to the gate | What this plan does |
| --- | --- | --- |
| The cut happens before completion can merge. | The intervention rows go quiet and the merge row fails. | Phase D waits for the prove test and for `#804`. `host/` is still in that checkout. |
| A low-cost review model lowers the strict first-pass rate once lenient mode is gone. | I5 can fall under 0.95. | A window under 0.95 does not raise the cap. The response is the token cap and one strong-default run on the third failure, not a second review. |
| In-flight host reviews still use the legacy verdict line. | They would look unreviewed if the new parser saw them. | They finish on the host before phase D. The pipeline parser never accepts the legacy line. |
| A dangerous change is not in the safety-file set. | A bad merge, then a revert. | The default-branch check and the one revert are that failure's mechanism. Widening the set is a completion change, and it is `approve-first`. |
| The filer opens junk. | L2 and the waste rate fall. | Caps of 3 a day and 5 open. A fourth occurrence comments on the open issue. There is no second filer that opens a daily metric issue. |
| The harness prints no token counts. | C1 stays not measurable. The cap cannot be enforced. | Status says so. The exit gate does not depend on C1. |
| Shrinking `runtime/rtd.mjs` into the pipeline module drops a behavior the prove test does not cover. | A later deletion looks green and fails in production. | The prove test is necessary. `#804` and the 72-hour exam are what it cannot cover. Deletion waits on both. |
| The 3,000 line budget overflows on completion. | A pull request that only relocates `rtd.mjs` would pass a behavior test and miss the point. | The line check is part of `npm test` from F1 on. A behavior that does not fit is a deletion of something else in the same module, not a sixth file. |

## 14. Ordered issues

One behavior each. The acceptance is the command. Later issues also run `node --test test/pipeline/prove.test.mjs` and fail when it is not green. Size is a warning so one low-cost worker can finish the issue in one run. Dependencies are earlier F numbers. Issues with no dependency between them can run together.

| ID | Behavior | Acceptance | Depends | Warning |
| --- | --- | --- | --- | --- |
| F1 | A thrown cycle and a cycle deadline exit the pipeline process, the unit starts that process again, and a doctor failure stays down. | `node --test test/pipeline/restart.test.mjs` exits 0. The rendered unit has `Restart=on-failure` and a burst of 5. A doctor fixture exits 0 and the unit record shows no restart. A sixth start in an hour is refused and the next start records one `restart-budget` row. The five module files exist, and their non-test line count is at most 3,000. | — | About 800 lines if the modules start as re-exports plus the exit path. Do not add a watchdog in this issue. |
| F2 | A scratch repository goes from an open issue through all five stages to one merged pull request and a closed issue, and a kill during open or merge does not double the write. The proof also covers one fail-then-fix acceptance round: the requirement's acceptance command fails once, one linked fix issue is filed and auto-approved, the fix merges, acceptance passes, and the requirement closes. The scratch run uses a fake harness behind the adapter. | `node --test test/pipeline/prove.test.mjs` exits 0. | F1 | The vertical slice. About 700 lines. Do not add the heal ladder here. |
| F3 | Intake accepts each GitHub issue, comment, and check once, a restart does not accept them again, and a quota wait is one inbox timer. Intake reads only new and changed issues and idles with no model call when the queue is empty. An issue is admitted only with acceptance criteria and a named acceptance test. Filing and labeling issues from a Discussion is the approval; there is no separate split gate. Text from issues and comments is sanitized before any prompt use: HTML comments and hidden instructions are stripped, and such text never changes labels, tools, or a merge decision. | `node --test test/pipeline/intake.test.mjs` exits 0 (including a body with a hidden HTML comment that tries to change a label), and the prove test exits 0. | F2 | About 400 lines across `runtime/intake.mjs` and `runtime/inbox.mjs`. Delete the webhook listener in this issue if the prove test still passes. |
| F4 | One issue runs in its own worktree through the harness adapter (native by default, dispatch opt-in per role), on the settings default for the role, with no GitHub token, changed tests only, and one English review of at most 600 seconds. A timeout or a non-English first line does not merge and is not reviewed again for that head. An issue over 400 lines or 5 files is refused at admission with one comment; the loop does not split issues. The token cap stops further spawns. The prompt is built from sanitized text only. An undeclared dispatch is rejected and a missing configured harness fails startup. The language is TypeScript. | `node --test test/pipeline/review.test.mjs` exits 0 (including an undeclared dispatch refused and a missing harness failing startup), and the prove test exits 0. | F2 | About 900 lines in `runtime/pipeline.mjs`. If the diff exceeds 400 lines, keep one module and one test. Do not split out a second reviewer. |
| F5 | Completion merges a green head when the tier is `auto-silent` or `auto-notify`, and does not merge when the tier is `approve-first`. A second merge of the same head performs no second squash. A docs-only green pull request is `auto-silent`. A safety-file diff is `approve-first`. The auto tiers also require a path allowlist match, a clean secret scan, and the separate review verdict; the implementing model's own approval never counts. Acceptance tests run in required CI and are the verifier. A diff that edits a test file the issue's acceptance test depends on is `approve-first`. | `node --test test/pipeline/tier.test.mjs` exits 0 (a path outside the allowlist, a leaking diff, a missing verdict, and an edit to the acceptance test file each refuse), and the prove test exits 0. | F4 | About 650 lines in `runtime/completion.mjs`. The tier table in section 9 is the spec. |
| F6 | A red default branch merges nothing else and enqueues one revert. | `node --test test/pipeline/revert.test.mjs` exits 0, and the prove test exits 0. | F5 | About 150 lines. |
| F7 | The outbox sends each item once, and a leaking diff or comment is not written. The secret scan is the same one completion reads. | `node --test test/pipeline/outbox.test.mjs` exits 0, and the prove test exits 0. | F2 | About 400 lines in `runtime/outbox.mjs`. |
| F8 | A verified-complete issue that needs no pull request closes, and an issue that depends on it becomes claimable. When the last leaf under a requirement closes, the requirement's acceptance command runs on a worktree of the default branch. Green closes the requirement. Failures go to F9. | `node --test test/pipeline/leaf.test.mjs` exits 0, and the prove test exits 0. The fixture is the `#645` shape: one finished leaf and dependents behind it, plus a requirement whose last leaf closes. | F3 | About 200 lines. |
| F9 | The third identical failure signature in 24 hours files one issue, and the fourth occurrence comments on it. One strong-default fixer run happens for that head and does not run a second time. Each acceptance failure becomes one new issue linked to the requirement, de-duplicated by failure signature, and the loop sets `rt:go` on it (it fixes approved scope). After 3 acceptance rounds without green, or when the token budget is spent, the loop posts one `rt:ask` and stops filing. | `node --test test/pipeline/file.test.mjs` exits 0, and the prove test exits 0. | F4 | About 200 lines. |
| F10 | `roundtable exit` prints the scorer's result for the 72-hour conditions and does not recompute a formula. A host-freeze interval does not extend the clock. The result includes the six counters of section 7.3. | `node --test test/pipeline/exit.test.mjs` exits 0 (the output names all six counters), and the prove test exits 0. | F3 | The adapter is in `scripts/rt-bench/`. The metric modules stay. About 200 lines. |
| F11 | `roundtable run` execs the pipeline module and does not start tmux or `host/rt-sched.py`. `roundtable init` writes the settings table and copies no script. Launching roundtable from Codex or Claude Code as the main session runs continuously. | `node --test test/pipeline/entrypoint.test.mjs` exits 0, and the prove test exits 0. | F1 | About 150 lines. The operator half is `#804`, run after this merges. |
| F12 | The `host/` tree is absent and the prove test still passes. | `node --test test/pipeline/prove.test.mjs` exits 0, `node scripts/run-tests.mjs` exits 0, and the `host/` paths are gone. | F5, F6, F7, F8, F11, and the recorded `#804` run plus a passed 72-hour exam | Deletion only. If a KPI formula exists only in `host/bin/rt-kpi`, move that function into `scripts/rt-bench/` in this pull request, then delete the host file. Do not port host behavior. |
| F13 | Every executable file that is not in the ledger is absent, the five modules are at most 3,000 non-test lines, and the prove test still passes. | `node scripts/run-tests.mjs` exits 0. The non-test line count of the five modules is at most 3,000. `node scripts/rt-bench.mjs` still runs. | F12, F10 | Deletion only. Inline the scorer's path constant. Point the skill installer at the skill tree. Delete `site/` and drop the site step from the check workflow in this same pull request. If a script cannot be saved without copying a subsystem into a sixth file, stop. |

Bench lines to put on the issues when they are filed:

- F1: `Bench: U3 21 -> 0 (level 0 -> 5) within 7 d`
- F6: `Bench: D4 2.2 -> 2 (level 5 -> 5) within 7 d`
- F8: `Bench: merges-per-effective-hour 1.45 -> 1.5 (level n/a -> n/a) within 7 d`
- F9: `Bench: I3 0/7 -> 100 (level 0 -> 5) within 7 d`
- F4 and F7: `Bench: C1 n/m -> 100000 (level 0 -> 5) within 7 d`
- F11: `Bench: I1 0 -> 100 (level 0 -> 5) within 7 d`
- F12: `Bench: I2 42 -> 0 (level 0 -> 5) within 7 d`

F2 carries the exit gate in section 7.1 as its reason for existing. It does not claim the gate has been observed.

## 15. What this document does not do

It does not change code, thresholds, or the production unit. It does not open F1–F13. It does not claim the 72-hour window has been observed. The next observable step is F1, on a branch cut from `main`, with the restart test green and the line-count check in `npm test`.
