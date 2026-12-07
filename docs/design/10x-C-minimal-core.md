# 10x by subtraction: a minimal core

Status: design only. This is approach C. It does not adopt the daemon cutover in `docs/architecture.md`, the self-supervision layer in `docs/self-supervision.md`, or a trimmed copy of `runtime/`. Those designs add machinery until a weak model is safe. This design deletes machinery until the only remaining code is the code that moves the benchmark.

The running system is one process, started by the operating system's service manager, that calls three tools the machine already has: `git` worktrees, `gh`, and one coding-agent harness (`pi`, or `codex` or `claude` when that is the configured harness) in headless mode. The process decides when to spawn, when to merge, when to stop, and when to file one issue. The harness writes the code. The benchmark scorer already in the tree grades the result. Nothing else is on the path.

Line counts below were counted on `main` at `0295f4a`. They are non-blank-inclusive `wc -l` totals.

## 1. The decision

Today there are two systems, and only one of them has ever merged a pull request.

| Tree | What it is | Lines |
| --- | --- | --- |
| `host/` production files, excluding `host/test/` and `host/releases/` | The live loop: `host/rt-sched.py` (1,443), `host/rt-work.sh` (1,252), `host/bin/` (5,190), plus small helpers. Markdown in that tree is 252 lines, so the code is 8,501 of the 8,753. | 8,753 |
| `host/test/` | Tests of that snapshot. | 4,957 |
| `runtime/` plus `bin/rtd` (348), `bin/rt-chief.mjs` (100), `bin/roundtable` (9) | A second loop. `runtime/*.mjs` is 14,235 lines across 157 files; `runtime/rtd.mjs` alone is 1,372. The shipped handler `examples/operator/handler.mjs` (12 lines) returns exit code 1 and the text `reference handler: no implementer configured`. `examples/operator/providers.mjs` (17 lines) throws on every write. `deploy/systemd/user/rtd.service` is a template with placeholders and is not installed. | 14,389 in `runtime/`, 457 in `bin/` |
| `test/` plus `host/test/` | Tests, mostly of the unwired runtime (`test/runtime/` is 29,335 of the 42,179). | 42,179 |
| `scripts/` | 3,448, of which the benchmark scorer `scripts/rt-bench.mjs` (180) and `scripts/rt-bench/` (704) are the ruler. `scripts/build-site.mjs` is 710. | 3,448 |
| `site/` | The generated Pages demo. | 1,636 |

The "about 13k" host figure is the production tree plus `host/test/` (8,753 + 4,957). The "about 14k" runtime figure is `runtime/` plus the `bin/` entrypoints. Adding the two implementations, the scripts, and the site is about 29,000 lines of non-test code in front of a loop whose benchmark score is 0.

The core that replaces both implementations is a new directory `core/`, target at most 3,000 lines of non-test code, laid out in section 4. The benchmark scorer stays where it is and is not part of that 3,000. The installable skill stays in the tree and is not loaded by the loop.

## 2. Baselines and the 10x targets

The measurement that exists is `docs/autonomy-benchmark.md`, taken at 2026-11-16 19:36 UTC. The window is 131.6 effective-clipped hours from the start of production operation. The overall score is **0** (U0 L1 I1 D2). The 72-hour snapshot fails the exit gate on every condition except merge volume.

### 2.1 The 72-hour exit gate

The gate this design is built to pass, over 72 hours of effective time:

| Condition | Baseline at the snapshot | Target |
| --- | --- | --- |
| Counted interventions | Fail. At least 26 timestamped rows in the 72-hour window. Over the 7-day window, 74 counted rows, 59 episodes, MTBI 2.2 h (U1, level 1). Longest streak 9.9 h (U2, level 1). | 0 |
| Non-revert merges | Pass. 137 loop merges in the 72-hour window. 184 non-revert loop merges in the 7-day window. | at least 6 |
| Self-sourced issue closed by a merged, non-revert pull request | Fail. 0 in the 72-hour window. Over 7 days, 13 such merges, the last of them on 11-13, and 38 of 54 self-filed issues were closed as not planned (L2 = 24%). | at least 1 |
| No unhealed stall | Not met. U3 is 21 manual scheduler starts (8 of them in the 72-hour window) because no service manager exists. U4 is 18/29 = 62% of cycle gaps followed by no human within 60 minutes. A removed loop home makes `host/rt-sched.py` exit 3 (`home_gone`) and nothing starts it again; that left the loop down for 2 days. | 0 stalls that the next cycle or the service manager does not heal within 60 minutes, with no counted intervention |
| Zero leaks | The privacy rule exists (`host/policy.md`, `runtime/lib/hygiene.mjs`) and is not what the exit command checks. A host name, address, user name, home path, or secret in a repository file or an outbound message is a veto (`host-leak` or `secret-leak` in the benchmark, section 12). | 0 such writes in the window |
| Zero unhealed red CI | The signature `main-red hold` occurred 8 times. Four revert pull requests landed (D4 = 4/184 = 2.2%). A red required check that sits with no rerun, no fix spawn, and no self-filed issue is unhealed. | 0 red required checks that stay in that state for more than 1 effective hour |

`#414` states the same gate with two extra observable clauses: no unrecovered freeze, and one `self` ledger entry in every 24-hour slice. Both are included. An unrecovered freeze is an unhealed stall. The `self` entry is how the scorer knows the recorder is alive (U6, currently not measurable). One checker, `roundtable exit`, evaluates all of them from the same log. Thresholds stay owner-owned; this design does not edit `docs/autonomy-benchmark.md`.

### 2.2 The `#645` efficiency numbers

`#645` records merges per effective hour. The other three numbers the efficiency target names live in the benchmark and in `host/bin/rt-kpi` (297 lines). Where the tree has no number, the table says so. A missing number is not written as zero.

| Metric | Baseline that exists | 10x target |
| --- | --- | --- |
| Merges per effective uptime hour | 3.0 on 11-13..11-19, 1.45 on 11-20..11-22, and **0** on 11-21: awake 2.4 h, 17 open `rt:go` issues, nothing claimable, everything transitively behind one finished leaf (`#645`). Idle-with-backlog dwell about 3 days. Internal-block dwell about 11 effective hours on one issue whose pull request was already green. | At least 1.5 merges per effective hour on every awake day that has claimable work (the `#645` floor). No awake day with a claimable backlog and zero merges. Worst-case time the loop holds a worker slot on checks: from about 105 minutes down to at most 28 minutes. Idle-with-backlog: from about 3 days down to at most 30 effective minutes. |
| First-pass merge rate | I5 = 0.989 (186/188) on Pacific days 11-11..11-15, defined as a merged pull request with gate evidence and no gate failure or rework. That number is not the strict rate. `host/policy.md` turns a review reject into a pass after two rounds while lenient mode is on. `host/bin/rt-kpi` leaves `first_pass` unmapped (`FIELD_MAP`), so the strict KPI is **null** in production. The case record for the same period shows 51 fail verdicts and 38 fix rounds. | At least 0.95 under the strict definition: one implementation spawn, zero fix rounds, not reverted, no counted intervention on the issue, over at least 20 merges. Lenient mode is not part of the core, so the published rate and the strict rate are the same rate. |
| Tokens per completed issue | C1 is not measurable: the usage event does not exist, and pi and haiku wakes recorded no usage. The only counted sample is in `docs/cases/2026-11-roundtable-self-loop.md`: 85 chief turns, 414.7M input tokens and 2.0M output tokens. The average chief turn is about 4.9M input tokens. One issue used 92.5M input tokens and still ended as an owner ask. The level-5 bar in the benchmark is at most 100k tokens per completed issue. | At most 100k input-plus-output tokens per completed issue on the haiku path, which is the C1 level-5 bar. Against the measured chief turn that is about a 50-fold cut; against the 92.5M-token issue it is about a 900-fold cut. The core does not invent a token count when the harness prints none: the row is `parseOk: false` and C1 stays not measurable. |
| Waste rate | Null in production. `host/bin/rt-kpi` defines it as tokens on reverted pull requests, on blocked issues that did not merge, and on revert-helper rows, divided by those tokens plus tokens on merged issues. The writer never emits `blocked_issues`, so the function always sets `partial: true` and the rate is null. The qualitative waste in the same windows: 38 of 54 Gate 2 follow-up issues closed as not planned (70%), 4 reverts out of 184 merges (2.2%), 14 reviewer runs with no verdict, 10 wakes with no decision, 14 wakes with no parseable decision (`#645` counts 34 unparsed decisions). | At most 0.10 of tokens by that formula, once the usage rows exist. At most 5% of self-filed issues closed as not planned or duplicate. 70% to 5% is the order-of-magnitude cut, and it comes from not filing those issues. |

The phrase "10x" is the exit gate going from failed to passed, and an order-of-magnitude cut on the wasted work (idle days, chief tokens, junk self-issues, respawns). It is not a promise that the project's own test suite runs ten times faster. Local tests still run. They stop running inside a 105-minute serial hold, and they stop running 485 times for one head.

### 2.3 The failure history the core is shaped around

Each row is a failure that has already happened, the code that allows it, and the single behavior that replaces it.

| What happened | Where the current code allows it | What the core does |
| --- | --- | --- |
| A branch was pushed and no pull request was opened. | `host/rt-work.sh` `open_pr` runs only inside `gate_pipeline`, and only when `branch_pushed` is already true. Otherwise `need_fix` spends a chief wake asking the model to push and to open the pull request. | Every cycle, if the remote branch points at the worktree head and no open pull request exists, the loop runs `gh pr create`. The model is not spawned. |
| The live scripts are a copy, and the copy goes stale. | `host/link-home.sh` exists to replace real files in the loop home with links, because the home holds its own `rt-sched.py`, `rt-work.sh`, and `host/bin/*`. I1 is 0% and I2 is 42 hand-patch tags: the running code is not what `main` merged. `#764` lists the wrappers that drift. | The service runs the checkout. There is no second copy, so there is nothing to drift and nothing to hand-patch. |
| Imports resolved outside the repository, and the worker respawned 485 times. | A failed check re-enters the worker. `host/rt-sched.py` also respawns orphans from the last good issue list when a read fails. Nothing compares a resolved module path with the worktree root, and nothing caps respawns per head. | The check fails closed when a resolved module path is outside the worktree. Two spawns per head for that signature, then one self-filed issue, then stop. |
| A reviewer hit the 25-minute limit. | `host/policy.md`: each sub-session at most 25 minutes. A timeout is "review unavailable", then a retry, still inside the worker's hold. Fourteen reviewer runs in the case record produced no verdict. | The review limit is 8 minutes. On expiry the slot is released and the review is retried on a later cycle. Unavailable is not a pass and not a reject. |
| A deleted working directory left the loop erroring, idle, for 2 days. | `home_gone` in `host/rt-sched.py` prints a stall line and returns 3. `host/start-box.sh` starts the scheduler in tmux and exits. Tmux does not restart a process that exited. U3 is 21 because every later start is a person. | A missing worktree is recreated on the next cycle. A dead process is restarted by the service manager. Neither event is a counted intervention. |
| The scheduler starts only from tmux. | `host/start-box.sh` (11 lines) and the tmux probe in `host/status.sh`. | `roundtable run` is the foreground command. The unit file execs that command with a restart policy. |
| One merge round holds the worker for about 105 minutes in the worst case: local checks, then an AI review, then a high-risk review. | The three stages are serial inside `gate_pipeline`: `host/bin/rt-gate0` (722), the reviewer via `rt-delegate` (98) under the 25-minute cap, and `host/bin/rt-xcheck` (97) plus two classifiers (192 + 192) whenever `host/bin/rt-risk` (19) matches. `rt-risk` matches any change under `scripts/`, `.github/`, `runtime/`, skills, profiles, or templates, any path in a long security word list, any diff over 400 lines, or the letters I18N in the title. CI is then watched inside the same hold (`ci_wait`), and `merge_step` takes a merge lock with a 1,800-second wait. | Local checks are the repository's own command, capped at 20 minutes, cached on the head. One review, 8 minutes, separate process. A second model call only when a safety file changes. CI is polled on a later cycle, off the slot. |
| The verdict protocol is still bilingual. | `docs/project-contracts.md` (section Identity keys) and `host/rt-work.sh` `review_card` accept a legacy first line in Chinese as an alias of `Verdict: pass`, `Verdict: reject`, and `Verdict: block`. The contract says new output must not write the alias and that a later issue removes it. | The core parser accepts the English line only. Any other first line, including the legacy alias, is `unparseable`: one retry, then unavailable. The alias is not implemented. |

## 3. What actually moves the benchmark

The score is the minimum of four dimensions, and each dimension is capped near its weakest sub-metric (`docs/autonomy-benchmark.md`, section 7). The weakest sub-metrics are not "the model chose badly". They are places where a person had to act because the software stopped, copied itself, filed junk, or waited.

A sub-metric moves only if some code path changes the events the scorer reads. The paths that do that are:

1. **The process comes back by itself.** U3, U4, U1, U2, and the unhealed-stall clause are the same fact: a human starts the process, or the service manager does. A supervisor written in this repository has already been built once (`runtime/supervise.mjs`, 107 lines, observe-only) and is not what starts production. The service manager is the tool that already restarts processes. Using it deletes the supervisor, the watchdog timer, the tmux script, and the manual-start count.

2. **A finished branch becomes a merged pull request without a model in between.** D5 (94% loop-merged), the "at least 6 merges" clause, and the zero-merge day in `#645` are the same fact. `gh pr create` and `gh pr merge` already exist. The model is asked to perform them, and sometimes it does not. Moving those two calls into the cycle removes the chief wake, which is also where the 414.7M input tokens went.

3. **A repeated, real failure becomes one issue with an acceptance check.** L2 (24%), L1 (2 of 7 days), I3 (0 of 7 signatures), and the "at least one self-sourced close" clause are the same fact. The loop filed 54 Gate 2 follow-ups and 38 were closed as not planned. The seven repeated signatures were filed by a person. A template filled in by code, capped at 3 issues a day and 5 open (the benchmark's own anti-gaming cap), files the second kind and cannot file the first kind.

4. **A red required check is repaired or recorded inside an hour.** The unhealed-red-CI clause, D4, and the `main-red hold` signature are the same fact. `gh run rerun` and `gh pr create` of a revert already exist. Holding the queue and asking a person is the extra part.

5. **The diff is refused when it leaks or when it imports the wrong tree.** The zero-leak clause and the 485 respawns are the same shape: a deterministic scan of paths and text, then a stop. A model is not required to notice that a module resolved outside the worktree.

6. **Idle cycles do not call a model.** C3 (idle overhead, level-5 bar at most 10k tokens) and L5 (idle hours) move because the cycle is `gh` and `git` plus a read of the state files. A model runs only while a worker slot is occupied by an admitted issue.

Everything else in the two trees fails this test. It can be correct and still not change a scorer input. Section 8 lists it. In particular:

- A dashboard, a KPI renderer, and a Pages site display numbers. They do not change the numbers. `host/bin/rt-metrics` is 1,398 lines, `host/bin/rt-kpi` is 297, `host/bin/rt-metrics-report` is 294, `scripts/build-site.mjs` is 710, `site/` is 1,636.
- Seven roles, a windowed routing table, an inbox, an outbox, decision cards, an action journal, and IM adapters are a second implementation of "decide, then do". `gh` and the service manager already do the durable parts. The runtime has never been the live loop, and its reference handler cannot complete a phase.
- Gate 2 follow-up issues, lenient downgrade, an exploitability judge, and a broad high-risk trigger add model calls and junk issues. The measured rollback rate is already 2.2%, inside the level-5 band of at most 2% once the sample is large. More review is not what D4 is short of.
- Series-key mutual exclusion serialized unrelated issues (the case record: five siblings, 8.2 hours, average concurrency 2.02 against a cap of 8). Dependency lines in the issue body are the exclusion rule. A content conflict is a merge conflict, and the heal path already has one fix round for that.

The chief session is the clearest deletion. The case record's token sample is chief wakes. `host/policy.md` allows the chief 4 wakes of 60 minutes each, and the chief is what commits, pushes, and is then asked to open the pull request. The core has no chief. The loop commits nothing; the harness commits on its branch; the loop opens the pull request and merges it. The continuation words `continue`, `wait`, `ask`, `done`, and `stop` stay in the skill for a person driving a session by hand. The autonomous process does not parse them. That retires the unparsed-decision failure (`#645`: 34 events, target at most 1%) by removing the text it parses.

## 4. Target architecture

```mermaid
flowchart LR
  unit["Service manager unit"] --> loop["core loop, one process"]
  loop --> gh["gh"]
  loop --> git["git worktree"]
  loop --> pi["pi headless"]
  gh --> repo["Issues, pull requests, checks"]
  git --> wt["One worktree per issue"]
  pi --> wt
  loop --> log["events.jsonl"]
  bench["scripts/rt-bench.mjs, daily"] --> log
  bench --> repo
```

Five pieces of code, all under `core/`. Estimated sizes are the budget, not a guess at elegance. A pull request that takes `core/` over 3,000 non-test lines fails its own check.

| Module | Job | Budget |
| --- | --- | --- |
| `core/run.mjs` | `roundtable init`, `roundtable run`, `roundtable status`, `roundtable exit`. Foreground process. Writes the pid. On start, appends `sched-start`. | 250 |
| `core/loop.mjs` | The cycle: list issues, admit, spawn, reap, sweep, heartbeat. | 650 |
| `core/settle.mjs` | Recreate a missing worktree. Open a pull request when the branch is pushed. Bind a check record to the head and the tree. | 350 |
| `core/checks.mjs` | Local command, English review, safety review, CI poll, squash merge. | 500 |
| `core/heal.mjs` | The failure table, the red-CI ladder, the revert, the unstick, the self-filed issue, the quota wait. | 400 |
| `core/events.mjs` | Append and read one JSONL log. Skip a torn last line. | 180 |
| `core/scan.mjs` | Leak patterns in text about to be written. Module paths outside the worktree. | 180 |
| `core/exit.mjs` | The 72-hour conditions, pure over the log. | 120 |
| Two prompt files | The implementer prompt and the reviewer prompt. | 140 |
| Unit templates | One service-manager unit per supported family. Each execs `roundtable run`. | 30 |
| **Total** | | **2,800, leaving 200 lines inside the 3,000-line check** |

The import graph of `roundtable run` is that list. It does not import `runtime/`, `host/`, or the skill.

### 4.1 Components

**The unit.** A user-level service unit whose `ExecStart` is `roundtable run`, with a restart policy (always restart, 30 seconds between restarts, at most 5 restarts in an hour). A launchd plist with the same command and the same bound for the other supported family. Both files ship as templates: placeholders for the checkout and the environment file, no concrete machine names. Installing and enabling the unit is an owner action, once, and is `owner-only` in the ledger. After that, a restart is `by=unit`.

`roundtable run` in a terminal is the same process without the restart policy. A start whose parent is not the service manager appends `sched-start` with `by=manual`. Manual counts toward U3. The unit's start does not. This is the whole of liveness. There is no in-process watchdog.

**The cycle.** Default period 30 seconds, and immediate when a child exits. One pass:

1. If the state directory is missing, create it. If a recorded worktree path is missing, recreate it from the remote branch when the branch exists, otherwise from the default branch. Then continue. The process does not exit because a directory is gone.
2. `gh issue list` for open issues labeled `rt:go`, excluding `rt:hold`, `rt:blocked`, `rt:ask`, `rt:owner`, and `rt:ready-to-merge`. A dependency (`Depends on #N` or `Blocked by #N`) that is not closed excludes the issue. That is the whole queue query.
3. Admit up to the configured cap (default 2). When available memory is under the configured floor, the cap for new admits is 1. Running children are left alone. A second issue runs beside the first even when their titles share a bracket tag. The only exclusion is a dependency line.
4. For each admit: `git worktree add -b rt/<n>` from the default branch, label `rt:running`, spawn the harness, record the pid and the start time.
5. Reap children. Run settlement (section 4.2) and the merge check (section 6). Then release the slot unless the next step is a fix spawn that still has budget.
6. Sweep `rt:ready-to-merge`: if the recorded check matches the pull request head and the required checks are green, squash-merge. This sweep holds no worker slot.
7. Sweep the default branch's required check. Red: the heal path in section 4.3. Green: clear the merge pause.
8. If the backlog is non-zero and nothing is claimable for 6 consecutive awake cycles, run unstick (section 4.3).
9. Replace the heartbeat file atomically. Append one `queue-snapshot` line.
10. If a `gh` read fails, keep the last good issue list for one cycle, run the sweeps anyway, and append a `failure` line. The following cycle does not respawn from a stale list. This is the `#645` "skipped cycles" target (about 1 a day, target at most 0.1) without the orphan-respawn behavior.

No step sleeps for a business reason. A retry is a timestamp on the issue record. The next cycle notices it.

**The harness child.** One fresh process per spawn. No session resume. Resume is how a chief turn re-reads a growing context; the measured sample is 4.9M input tokens a turn. The child environment has no `GH_TOKEN`, no `GITHUB_TOKEN`, and an empty `NODE_PATH`. The prompt says the child commits on `rt/<n>` and pushes with a fast-forward only. The prompt does not mention `gh pr create`, `gh pr merge`, or the default branch as a push target. The loop is the only caller of those.

**The scorer.** Once per UTC day the cycle runs `node scripts/rt-bench.mjs` as a separate process and reads its regression output. On a regression, or when any scored sub-metric is below level 5 and no open issue carries that fingerprint, heal files or updates one issue. The scorer is not imported and is not rewritten. The benchmark says the loop does not grade itself from its own summary, and that the thresholds change only by an owner. Both rules stand.

### 4.2 State model

GitHub is the queue. The state directory is the proof. One issue has one record, replaced by write-to-temp and rename. The log is append-only.

```text
state/events.jsonl
state/heartbeat
state/issues/<n>.json
state/checks/<n>/<head>.json
state/locks/<n>
```

`issues/<n>.json` fields: `phase`, `head`, `tree`, `pr`, `attempts`, `fixRounds`, `retryAt`, `signature`, `model`. Phases are a closed list: `queued`, `running`, `checking`, `awaiting-ci`, `merging`, `done`, `retry`, `blocked`.

`blocked` is written only for a validated ask in the closed owner list: `scope`, `credentials`, `destructive`, `production`, `direction`. Every other stop is `retry` with a `retryAt`. An internal reason never waits on a person. That is the `#645` rule, encoded as the phase set rather than as a policy paragraph.

The lock is an `flock` on `locks/<n>` whose lifetime is the worker timeout plus five minutes. The label `rt:running` without a live lock is not a claim. On startup a lock whose pid is dead is removed and the issue returns to `queued` or `awaiting-ci`, whichever the check record supports. A newer record is kept when two writers race: the record carries a monotonic `epoch`, and a writer with an older epoch does not replace it. This keeps the identity rules in `docs/project-contracts.md` (issue number, claim, head, tree) and drops the rest of the identity machinery (front-chief session, role as a routing key through a windowed table).

A crash mid-append leaves a torn last line. Readers skip a line that is not JSON. A crash mid-rename leaves the previous record. Both are recoverable by the next cycle.

Check record, written before merge and never updated in place (a new head is a new file):

```json
{
  "issue": 123,
  "head": "<sha>",
  "tree": "<tree-sha>",
  "local": "pass",
  "review": "pass",
  "risk": "skip",
  "at": "2026-12-07T00:00:00.000Z"
}
```

`risk` is `skip` or `pass`. A missing record, a head mismatch, or a tree mismatch refuses the merge. The worktree must still match `tree` at review time; a review of a dirty tree is not a pass (the existing contract).

### 4.3 Failure handling

The model is not asked what to do about infrastructure. One table, evaluated in order, first match wins. Every row appends a `failure` event with a stable `signature` and a `stage-end` event with a final state, so a timeout is not a lost stage (U5 counts a timeout or a signal with no final state; the baseline is 5).

| Condition | Action | Ledger |
| --- | --- | --- |
| Process exits, state directory present | The unit starts it again. Startup appends `sched-start` `by=unit` and a `self` line, category `liveness`. | self |
| Three unit restarts in one hour | The unit's own bound stops restarting. The process, if it can, appends `restart-exhausted` and posts one comment on the tracking issue. | self, then a stall that is visible |
| Worktree or state directory missing | Recreate, continue the cycle. | self, signature `home-gone` |
| Remote branch equals HEAD, no open pull request | `gh pr create` with the issue title and body `Closes #<n>`. On failure, `retryAt` plus 15 minutes, no model. | self |
| Resolved module path outside the worktree | Fail the check. Spawn at most twice for that head. Then one self-filed issue, fingerprint `import-escape`, and stop. | self |
| Reviewer exits 0 with an English `Verdict: pass` and the tree unchanged | Record `review=pass`. | stage-end |
| Reviewer timeout, non-zero exit, empty output, or a first line that is not the English verdict | `unavailable`. One retry on a later cycle. Then leave the check unpassed and the slot free. Do not merge. | stage-end, signature `review-unavailable` |
| Usage limit, HTTP 429, or budget exhausted | `retryAt` from the time in the message, otherwise 30 minutes. Do not spawn before that. Do not spend an attempt. | self, signature `quota` |
| Local check or review reject | One haiku fix spawn, then a second. Then the Opus row below. | stage-end |
| Same head failed the local check twice, or the same signature three times | One Opus spawn, write access, once per head. | stage-end |
| Required check red on the pull request | If every failing job is cancelled, `gh run rerun --failed` once. Otherwise the haiku fix, then the Opus fix. After that, one self-filed issue and phase `retry`, not `rt:ask`. | self |
| Required check on the default branch red after a loop merge | Pause new merges. Open one revert pull request with `gh`. Merge the revert when its own checks are green. File one self issue. | self |
| `claimable = 0`, backlog greater than 0, for 6 awake cycles | Unstick. A closed or verified-complete blocker with no pull request stops blocking its dependents. An internal `rt:blocked` is cleared and the issue returned to `queued`. A blocker that matches neither files one self issue naming that issue as the root, once. | self |
| Text about to be sent or committed matches the leak scan | Refuse the write. Fail the check. Do not retry by weakening the scan. | failure, signature `leak` |
| Ask file present, category in the closed owner list | Label `rt:ask`, post the question, phase `blocked`. Other issues keep running. | decision |
| Ask file missing, or category outside the list | Not an ask. One retry as a failed turn, then the fix ladder. | failure, signature `bad-ask` |

A signature that occurs three times in 24 hours files one issue the first time it crosses the threshold and comments on that issue the next times. The fingerprint is `fail:<signature>`. The body is the template in section 4.5. Caps: 3 self-filed issues a day, 5 open. Past the cap, the event is still logged and no issue is opened.

### 4.4 Observability

One file, `state/events.jsonl`, one JSON object per line, UTC timestamps, text fields passed through the leak scan before they are written. Kinds, and the scorer inputs they feed:

| Kind | When | Feeds |
| --- | --- | --- |
| `intervention` | Reconciliation sees a human merge, a human comment without the loop marker, or a `sched-start` with `by=manual`. The loop's own comments carry `<!-- rt:loop -->`. | U1, U2, D1 |
| `self` | A heal, a filing, a unit restart, a merge the loop performed, and, if a slice would otherwise be empty, one `liveness` line per 24-hour slice. | U6, the exit gate |
| `sched-start` | Every process start: `by` is `unit` or `manual`, plus pid and previous exit code. | U3, U4 |
| `freeze` | A cycle gap. `kind` is `host-freeze` when wall time advanced and monotonic time did not, otherwise `scheduler-stall`. | U1, U2, U4 |
| `stage-end` | Every spawn end: issue, stage, exit code, final state, active seconds, wall seconds. | U5 |
| `merge` | A squash merge: pull request, issue, origin, `revertOf` when it is a revert. | L1, L3, D4, D5 |
| `issue-filed`, `issue-closed` | Self-filing and a close driven by a merged pull request. | L1–L4, L6–L8 |
| `queue-snapshot` | Every cycle: running, claimable, dep-blocked, default-branch-red, quota-wait, frozen. | L5, C3 |
| `failure` | A table row: signature, issue, stage. | I3 |
| `usage` | Parsed from the harness stdout. `parseOk` is false when the counts are absent. No synthesized numbers. | C1–C3, I4 |
| `decision` | An ask, a merge, a revert, a stop. | D1, D3, D4 |
| `bench` | The daily scorer's per-id values, appended after the scorer runs. | I4, the regression rule |

`roundtable status` prints the heartbeat and the latest queue snapshot. That is the operator interface. There is no rendered site and no KPI command. The daily scorer remains the place a number is computed, because the benchmark forbids the loop from grading itself out of its own summary.

`roundtable exit` reads the log and prints one line per condition and then `exit: pass` or `exit: fail`. It exits 0 only when all of the following hold over the last 72 hours of effective time (idle and paused intervals subtracted, host-freeze intervals subtracted, the same effective-time rule as the benchmark):

1. Counted interventions = 0.
2. Non-revert merges by the loop ≥ 6.
3. Self-sourced issues closed by such a merge ≥ 1.
4. Every stall (cycle gap over three periods, missing worktree, dead process) is followed by a cycle within 60 minutes, with no counted intervention in between.
5. Leak vetoes = 0.
6. Red required checks that stayed unhealed for more than 1 effective hour = 0.
7. Every 24-hour slice in the window contains a `self` line.

Clauses 4 and 7 are `#414`'s freeze clause and self-ledger clause, measured from the same events as the six conditions in section 2.1. Idle time does not extend the 72-hour clock: an empty queue is not a passing window.

### 4.5 Self-filed issues

Three triggers, all deterministic, no model drafting the body:

- A failure signature's third occurrence in 24 hours.
- The daily scorer reports a regression, or a scored sub-metric is below level 5 and no open issue has that fingerprint. One issue for the lowest such sub-metric.
- Unstick cannot classify the blocker.

The body is filled from a fixed template: the evidence (event ids and the command that reproduces the failure), the fingerprint, and one line `Bench: <ID> <current> -> <expected> (level a -> b) within 7 d`. The acceptance section names one command and its expected exit. A self-filed issue without that line is not labeled `rt:go`, matching the benchmark's own rule. The issue is non-trivial by construction: it changes the core or a test, which is more than the five non-comment lines the anti-gaming rule requires, or it is a docs change tied to the failure plus the acceptance command.

Decomposition children of an owner issue are labeled as children and are not marked self-originated. The scorer already ignores them for L1–L3. The core does not relabel them.

While every scored sub-metric is at level 5, the daily run files nothing. Manufacturing an issue to satisfy the "at least one self-sourced close" clause would violate the anti-gaming rule (trivial self-issues do not count) and would raise the waste rate. The current score is 0, so the lowest sub-metric is real work for a long time before that clause goes hungry. Changing the clause is an owner action.

## 5. Why this hits 10x, per metric

The mechanism is the deletion or the move named in the last column. The multiple is against the baseline in section 2, not against a hypothetical worse system.

| Metric | From | To | Mechanism |
| --- | --- | --- | --- |
| Exit: interventions | ≥ 26 in 72 h; MTBI 2.2 h | 0; MTBI at least 72 h | The actions that were interventions become table rows: restart, recreate, open the pull request, rerun a cancelled check, revert a red default branch, file the repeated signature. A person is in the path only for the closed owner categories. |
| Exit: merges | 137, but 0 on a day the queue was stuck | ≥ 6, and ≥ 1.5 per effective hour on a claimable day | The stuck day was one finished leaf blocking 17 issues. Unstick clears that shape within 6 cycles (30 minutes at a 30-second period, or sooner when the cycles are awake and consecutive). The slot is not held while CI runs, so a green pull request merges on the sweep instead of occupying a worker for the watch. |
| Exit: self-sourced close | 0 in the 72 h window | ≥ 1 | The daily scorer names the lowest sub-metric below level 5, and the template files one issue with an acceptance command. That issue goes through the same merge path as any other. |
| Exit: stall | 21 manual starts; a deleted home stayed down 2 days; 62% of gaps self-recovered | 0 unhealed | The unit restarts the process. The cycle recreates the directory. Both append a final state. A gap followed by a cycle within 60 minutes is healed, which is the U4 definition of self-recovery, taken to the whole population of stalls. |
| Exit: leaks | Rule exists, not an exit check | 0 writes | `core/scan.mjs` refuses the outbound text and fails the diff. `roundtable exit` counts veto rows. |
| Exit: red CI | 8 main-red holds, 4 reverts, an 11-hour internal block on an already-green pull request | 0 unhealed past 1 h | Cancelled jobs are rerun. A real red gets two haiku fixes and one Opus fix, then a self-filed issue. The queue is not parked on a person. |
| U5 lost stages | 5 | 0 | Every kill writes `stage-end` with a final state and a retry or a self-filed issue. The work is recorded even when the process is killed. |
| U6 self slices | not measurable | 7 of 7 | A `self` line on every heal, plus one liveness line in any slice that would otherwise be empty. |
| L2 acceptance of self-filed issues | 24% (15 merged net of 2 reverts, over 54 closed) | ≥ 80% | The 54 were follow-ups. The core files only signature, regression, and unstick issues, each with an acceptance command, under the 3/day and 5-open cap. The denominator stops containing issues that were never going to merge. |
| L8 invalid or duplicate | not measurable; 38 not-planned is the picture | ≤ 5%, and the waste-rate target of ≤ 5% of self-filed issues | Same deletion. A fourth occurrence comments on the open issue. It does not open another. |
| I1 pull-request-shipped runtime changes | 0% (42 of 42 changes were hand patches) | 100% | The unit execs the checkout. A change to the loop is a pull request merged through the loop, or it is not running. |
| I2 hand patches | 42 | 0 | There is no loop home full of copied scripts to patch. `host/link-home.sh` has no job left. |
| I3 repeated-failure closure | 0 of 7 | 100% of signatures that occur three times | The table files the issue on the third occurrence, inside the 24-hour bound the metric uses. |
| I5 first-pass | 0.989 published, strict rate null, 38 fix rounds in the case window | ≥ 0.95 strict, sample ≥ 20 | One haiku implementation against a small issue (the existing admission bound: at most 400 lines and 5 files, otherwise a design spawn splits it first). A reject costs one haiku fix and lowers the rate honestly, because lenient mode is gone. The rate is allowed to be lower than 0.989. It is no longer bought by reclassifying rejects. |
| D1 decision interventions | 11 | 0 caused by the loop | Internal failures do not label `rt:ask`. An owner who merges by hand still counts; the loop stops requiring it. |
| D2 longest owner wait | 13.6 h | ≤ 4 h, and the rest of the queue keeps moving | Only the closed categories wait, and a waiting issue is not a global hold. |
| D3 self-settled | 75.6% (65 / 86, the rest being asks, stops, and invalid answers sent to the owner) | ≥ 98% | Invalid output is a retry, then the fix ladder. It is not forwarded. |
| D4 rollback | 2.2% | stay ≤ 2% | Fast revert when the default branch goes red, rather than a longer review. The current rate is already inside the band. Adding the high-risk pass back would spend the 105 minutes to protect a number that is not the broken one. |
| D5 loop-merged share | 94% | 100% of non-bot merges | The sweep merges. A person does not have to. |
| C1 tokens per completed issue | not measurable; ~4.9M input per measured chief turn | ≤ 100k | No chief. Fresh haiku process, short prompt (issue body, acceptance command, diff). Opus only for a design issue and for the one hard-bug spawn. |
| C3 idle overhead | not measurable | ≤ 10k, by construction near 0 | An idle cycle calls `gh` and `git` only. No harness is spawned when `running = 0` and `claimable = 0`. |
| Waste rate | null; 70% of self-filed follow-ups were not planned | ≤ 0.10 of tokens | Follow-up filing is deleted. Revert tokens still count as waste, which is correct: a revert is waste, and the revert path stays. |
| Merges per effective hour | 1.45 recent, 0 on the stuck day | ≥ 1.5 on a claimable day, and the stuck-day shape cleared in ≤ 30 min | Unstick, plus the slot freed during CI, plus no series-key serialization. |
| Check occupancy | ~105 min worst case, serial, on the slot | ≤ 28 min of slot time for a normal change (20 min local cap + 8 min review); ≤ 36 min when a safety file triggers the Opus review | The second model pass and the in-slot CI watch are the minutes being deleted. The test suite's own runtime is inside the 20-minute cap; past the cap the check fails once and enters the fix ladder, it does not extend the hold. |

Sub-metrics this core does not claim to drag to level 5 by code alone:

- **L4, external issues per day (20.7, level 0, level 5 is at most 3 a week).** The core files none of them. The number falls when a person stops filing the backlog the loop can now file itself. That is an owner behavior, observed by the scorer, not a module.
- **Q1–Q3 and C2.** They become measurable because `usage`, `outcome`, and `bench` events exist. C2 needs a cost field the harness may not print. A missing cost leaves C2 not measurable. No estimated price is written.

## 6. Merge-check design

A merge happens in `core/checks.mjs` and nowhere else. The command is `gh pr merge --squash`. There is no administrative bypass and no auto-merge flag on the pull request. The function refuses unless every row below is true, and it re-reads the pull request immediately before the call:

1. The pull request is open, not draft, and its head branch is `rt/<n>`.
2. The body contains `Closes #<n>`.
3. `state/checks/<n>/<head>.json` exists for that head and that tree, with `local=pass` and `review=pass`.
4. If the diff touches a safety file, `risk=pass` for that same head. Otherwise `risk` is `skip`.
5. `gh pr checks` reports every required check green on that head.
6. The default branch's required check is green. While it is red, the function does not merge (the revert row in section 4.3 owns that state).
7. The leak scan of the diff is clean.
8. The worktree, if still present, matches `tree`. A dirty tree refuses.

Safety files, the closed set: `.github/workflows/`, the hook directory, `core/` itself, the unit templates, `scripts/rt-bench.mjs`, `scripts/rt-bench/`, and `docs/autonomy-benchmark.md`. A change to the scorer or the benchmark is a safety file because the loop must not be able to relax its own ruler. Those merges still proceed when the Opus review has passed and the review text contains the line `APPROVE-MERGE`. They do not wait for a person. An Opus `Verdict: block`, or a missing approval line, refuses the merge and files nothing extra; the fix ladder applies.

### 6.1 The stages

**Local checks.** The command is the repository's own check (`npm test`, or the `run:` command in the issue's acceptance section when it is a single argv with no shell interpolation). It runs with the worktree as the working directory, an empty `NODE_PATH`, and a 20-minute kill. The result is cached on the head: the same head does not run the suite again. After the install step inside the worktree, `npm ls --all --parseable` is read and any realpath outside the worktree fails the check with signature `import-escape`. That is the whole of the 485-respawn fix. `host/bin/rt-gate0` (722 lines) is not reused. It wraps the same suite in a private sandbox, a private log compactor, and a private policy, which is the machinery this design is removing. The suite is the project's.

**Code review.** A separate OS process, because `docs/project-contracts.md` says a single-session review is never a pass, and this design keeps that contract. The process is `pi -p` with the haiku model, read-only prompt, 8-minute kill. The first line must be exactly one of `Verdict: pass`, `Verdict: reject`, `Verdict: block`, compared case-insensitively with the spaces around the word ignored. The legacy Chinese first line is `unparseable`. It is not mapped. One unparseable or timed-out review is retried once on a later cycle; the slot is free in between. A `reject` or a `block` enters the fix ladder and is never reclassified as a pass because a budget ran out.

The reviewer prompt tells the model to pass when the acceptance command holds and the diff stays inside the issue, and to reject when an acceptance command fails or a defect has a file, a line, and a concrete trigger. Notes do not fail the review. Notes are appended to the pull request body by the loop, under a fixed heading, after the leak scan. No follow-up issue is opened from a review note. That deletion is the L2 mechanism.

**Risk review.** One more process, `pi -p` with the Opus model, read-only, 8-minute kill, only when the diff touches the safety set in section 6. It is not run for a large diff, a docs diff, a test diff, or a path that merely lives under `runtime/` or `scripts/`. Those triggers are why ordinary loop changes pay a second model pass today, and why 54 follow-up issues appeared. The verdict grammar is the same English line. A timeout is `unavailable`, and an unavailable risk review does not merge a safety-file change.

**CI.** The worker records `awaiting-ci`, labels `rt:ready-to-merge`, and exits. A later cycle runs `gh pr checks` with no watch flag. Green required checks call the merge function. Red required checks enter the ladder: cancelled-only is `gh run rerun --failed` once and no model; a real failure is a haiku fix (the suite is re-run because the head changed); a second real failure is the Opus fix; then one self-filed issue. The 1,800-second merge lock becomes a lockfile wait of at most 60 seconds. Merges stay serialized. A stuck merge cannot pin the loop for half an hour.

### 6.2 What a round costs

| | Today, worst case, slot held | Core, slot held |
| --- | --- | --- |
| Implementation | A chief wake, up to 60 minutes, then a sub-session up to 25 minutes | One fresh haiku process, killed at 30 minutes |
| Local checks | `rt-gate0` running the suite, inside the hold, no separate cap from the review | The suite, killed at 20 minutes, cached per head |
| Code review | Up to 25 minutes, and a retry inside the hold | 8 minutes, then the slot is free |
| High-risk review | A second session whenever `rt-risk` matches, which is most loop changes | 8 minutes, safety files only |
| CI | Watched inside the hold | Not on the slot |
| Sum of the check chain the operator timed | about 105 minutes | at most 28 minutes, or 36 when the safety review runs |

The implementation spawn is the work, and its 30-minute cap is a kill, not a target. The 105-to-28 cut is the check chain. Combined with "CI does not hold a slot" and "a second worker is not blocked by a series key", a claimable backlog keeps producing merges through the hour instead of producing one round per worker per two hours.

## 7. Worker and model routing

Two model families, one harness, five configuration keys. There is no routing table with windows, tiers, and aliases (`runtime/lib/routing.mjs` is 158 lines of that, and `docs/17-model-routing.md` describes seven roles). Startup refuses to run when the implementer model is empty. The keys live in the loop config the init command writes:

| Key | Value |
| --- | --- |
| `harness` | `pi`, `codex`, or `claude`. One of them. `pi` is the default. |
| `implement` | The haiku model id, probed on that machine. |
| `review` | The haiku model id. |
| `design` | The Opus model id. |
| `hard` | The Opus model id. |

The repository stores no real model id. Init writes the ids the operator probed. Docs and tests use obvious fakes (`model-haiku-fake`, `model-opus-fake`).

| Work | Model | Process | How often |
| --- | --- | --- | --- |
| Implementation of an admitted issue that fits the size bound | haiku, via `pi -p` | write access to that worktree, fresh process | once, then at most two fix spawns after a failed check or a reject |
| An issue whose body is a design, or an issue over 400 lines or 5 files | Opus, via `pi -p` | the prompt says to write child issues and not to edit code | once, before any implementation |
| The same head failed local checks twice, or the same signature has occurred three times | Opus, via `pi -p` | write access, one spawn | once per head |
| Code review | haiku, via `pi -p` | read-only, separate process, 8 minutes | every merge |
| Safety-file review | Opus, via `pi -p` | read-only, 8 minutes | only on the safety set |

A design spawn that writes children uses the loop to create the issues (the model writes a file of titles and bodies; the loop calls `gh issue create` after the leak scan and the admission check). The model does not receive `gh`. Child issues carry `Depends on` lines the loop can see, so the "sibling dependency dropped" failure in the case record cannot recur: the loop creates every child, then rewrites the dependency lines from the file it already has.

No researcher, verifier, security role, decider, or cross-check role. The safety review is the Opus row above. An ask is a JSON file the loop validates; a model is not called to decide whether the ask is allowed.

Harness substitution: when `harness` is `codex` or `claude`, the same two model keys are passed to that CLI's headless entry, and the same rules apply (fresh process, no `gh` in the environment, English verdict, 8-minute review). The core grows a 40-line argv table for this, not an adapter framework (`runtime/lib/harness.mjs` is 254 lines, `runtime/lib/agent-adapter.mjs` is 95). A harness that is not on `PATH` fails init. There is no fallback to a different harness mid-cycle.

Token consequence, stated plainly. A completed haiku issue should land at or under 100k tokens because the prompt is the issue and the diff, the process is fresh, and the usual issue has no Opus spawn. A design issue and a hard bug spend an Opus spawn on purpose. Those issues are the ones whose baseline is a multi-million-token chief session; one targeted Opus pass is still the cut C1 requires, and the usage event will show when it is not. If a week of usage rows shows the haiku path above 100k, the prompt shrank or the admission bound shrank. The response is not a third model tier.

## 8. What to delete, what to keep

Kept means "the running loop calls it, or the scorer reads it". Everything else is deleted in phase G, after the entrypoint has moved, in the issues in section 11. Line counts are the current files, so the deletion is the saving.

### 8.1 Keep

| Path | Lines | Why it stays |
| --- | --- | --- |
| `scripts/rt-bench.mjs` | 180 | The ruler. Daily process, not an import. |
| `scripts/rt-bench/` | 704 | Metric definitions the benchmark already specifies. Rewriting them would let the loop grade itself. |
| `docs/autonomy-benchmark.md` | (the benchmark) | Owner-owned thresholds. A change to it is a safety-file merge. |
| `docs/project-contracts.md` | the identity, review-process, and verdict rules | The core keeps issue number, claim, head-and-tree binding, separate reviewer process, and the English verdict. The legacy Chinese alias in that file is removed in the same change as the parser (issue C8). |
| The skill under its existing skill path | not on the loop path | A person can still drive a session by hand. `roundtable run` does not read it. |
| `git`, `gh`, `pi` / `codex` / `claude`, the service manager | not our code | The tools the cycle calls. |

Tests that cover the scorer stay with the scorer. Tests that cover deleted modules are deleted with those modules. New tests live in `test/core/` and are outside the 3,000-line budget. Each issue in section 11 names the test that is its acceptance.

### 8.2 Delete, with the lines

The host production tree, 8,753 lines, including:

| Path | Lines | Why it goes |
| --- | --- | --- |
| `host/rt-sched.py` | 1,443 | The cycle, the tmux-era restart gap, the orphan respawn, `home_gone` exiting 3. |
| `host/rt-work.sh` | 1,252 | The chief wake, the in-slot gate pipeline, the bilingual review card, the lenient reclassifying of rejects. |
| `host/bin/rt-metrics` | 1,398 | A report. The scorer already computes the metrics. |
| `host/bin/rt-gate0` | 722 | A private reimplementation of "run the project's checks". |
| `host/bin/rt-kpi` | 297 | Renders KPIs the daily writer does not fill in. The definitions that matter are in the benchmark. |
| `host/bin/rt-metrics-report` | 294 | A second report. |
| `host/bin/rt-window` | 261 | Windowing for those reports. |
| `host/bin/rt-agent` | 199 | Role dispatch and the routing-facts prompt block. Two model keys replace it. |
| `host/bin/rt-xcheck-classify` | 192 | Gate 2 finding classes and follow-up decisions. |
| `host/bin/rt-exploit-classify` | 192 | The exploitability downgrade. A safety diff is reviewed by Opus or it does not merge. |
| `host/bin/rt-gate0-parity` | 189 | Parity between two gate implementations. One check command needs no parity harness. |
| `host/bin/rt-compact-log` | 185 | Log cosmetics for the gate wrapper. |
| `host/bin/rt-merge` | 181 | Squash merge. Replaced by the one function in section 6. |
| `host/bin/rt-limit` | 147 | Quota detection. One row in the failure table. |
| `host/bin/rt-delegate` | 98 | Sub-session spawning. One argv table. |
| `host/bin/rt-xcheck` | 97 | The second review session. |
| `host/bin/rt-usage-ingest` | 81 | Usage ingestion into a side ledger. The harness stdout is parsed into `events.jsonl`. |
| `host/bin/rt-revert` | 74 | Revert helper. `gh` opens the revert pull request. |
| `host/start-box.sh` | 11 | The tmux start. |
| `host/link-home.sh` | 26 | The copy-drift repair. |
| `host/bin/` remainder (state, sandbox, decide, risk, safety, sync, timers, inbox, policy, labels, and the smaller wrappers) | about 600 | Each is a helper for the shell pipeline above. |
| `host/test/` | 4,957 | Tests of the deleted host. |

The runtime, 14,389 lines, and the entrypoints that only exist to launch it:

| Path | Lines | Why it goes |
| --- | --- | --- |
| `runtime/rtd.mjs` | 1,372 | The daemon nothing runs in production. It requires a handler module, and the shipped one fails every phase. |
| `runtime/lib/` | 12,384 across 148 files | Inbox, outbox, timers, decision cards, action journal, autonomy tiers, role memory, intake adapters, webhook listener, IM adapters, merge stack, gate stack, supervisor pieces. Correct libraries with no live caller do not move a scorer input. Reusing them would keep the handler/provider split, which is the split that has never completed an end-to-end run. |
| `runtime/supervise.mjs` | 107 | Observe-only supervisor. The service manager supervises. |
| `bin/rtd` | 348 | The CLI for that daemon. |
| `bin/rt-chief.mjs` | 100 | The front chief. The loop has no chief. |
| `examples/operator/handler.mjs` | 12 | The stub. |
| `examples/operator/providers.mjs` | 17 | The stub. |
| `examples/operator/harness.json`, `routing.json` | 35 | Configuration for the stub. |
| `deploy/systemd/rtd.service`, `deploy/systemd/user/*`, `deploy/systemd/rt-supervisor.service` | 67 | Templates that start `rtd.mjs`. Replaced by the unit that starts `roundtable run`. |
| `scripts/build-site.mjs` | 710 | The site generator. |
| `scripts/cutover-check.mjs` | 162 | Readiness for a cutover onto the daemon this design does not perform. |
| `scripts/rt-stage.mjs` | (the exit CLI) | Imports `runtime/lib/stage.mjs`, `goals.mjs`, `interventions.mjs`. Replaced by `core/exit.mjs`, which reads `events.jsonl` and does not import `runtime/`. |
| `site/` | 1,636 | The demo site. |
| `test/runtime/` | 29,335 | Tests of the deleted runtime. |

`bin/roundtable` (9 lines) stays as a name and becomes a trampoline to `core/run.mjs`.

Not deleted, and not loaded: the skill, the historical design docs (`docs/01-architecture.md` through `docs/17-model-routing.md`, `docs/architecture.md`, `docs/self-supervision.md`), and the case records. They describe the system being replaced. Updating them is not required to pass the gate, and this design does not spend a phase editing them. A later docs pass can mark them historical. Doing that inside the deletion issues would blow the size warning for a haiku worker.

## 9. Migration

Each phase is one or more pull requests, mergeable on its own, with the loop still able to build and with `npm test` green at the end of the phase. The host scheduler remains the production process through phase E. Phase F is the cut. Phase G is the deletion, and it merges only after phase F's check has passed. There is no shadow dual-run and no 48-hour decision diff against the host. The host is the system being removed; diffing the new loop against it preserves the behavior this design is deleting (lenient reviews, chief wakes, series keys, Gate 2 follow-ups).

Rollback of the cut is one change: point the unit back at the previous checkout. The old files are still in that checkout until phase G. Phase G merges only after `roundtable exit` has been run against a fixture that passes and the operator has had a live `roundtable run` spawn a worker on both host families (`#804`). Production's 72-hour window is an observation after that, not a phase gate made of calendar time inside this plan.

### Phase A — the process stays up

Issues C1, C2. Ship when a test kills the process and the unit record appears, and a test deletes the worktree and the process is still running with the worktree recreated. Production is unchanged, because nothing in `host/` is on this path yet.

### Phase B — one worker

Issues C3, C4. Ship when a fake harness records one haiku spawn for an ordinary issue and one Opus spawn for a design issue and for a third failure. No merge yet.

### Phase C — the failures that drop work

Issues C5, C6, C7. Ship when a pushed branch with no pull request gains one without a model spawn, an outside module path stops at two spawns, and the project's check command records a pass or a timeout against the head.

### Phase D — merge

Issues C8, C9, C10, C11, C12. Ship when a fixture with green checks squash-merges, a Chinese verdict line does not pass, a hung reviewer frees the slot, a docs diff spawns no Opus process, a safety-file diff spawns one, a leak in the diff does not merge, and a red check does not merge. This phase is the first time the core can merge. It can merge on a fixture repository in CI. It is not yet the production entrypoint.

### Phase E — heal, self-source, and the exit command

Issues C13, C14, C15, C16, C17, C18. Ship when the fixture log for a stuck leaf, a red default branch, a triple signature, a quota message, and a 72-hour event log produces the actions in section 4.3, and `roundtable exit` prints pass for a passing fixture and fail for each broken condition separately.

### Phase F — the entrypoint

Issues C19, C20. Ship when `roundtable run` execs the core and does not exec `host/rt-sched.py` or tmux, and `roundtable init` copies no script. This is the phase `#804` runs. The host files are still in the tree, unused by the new command.

### Phase G — deletion

Issues C21, C22, C23. Ship when the paths in section 8.2 are gone, `npm test` is green on `test/core/` plus the scorer tests, `roundtable run` still spawns a worker, and the non-test line count of `core/` is at most 3,000. After C23 the previous checkout is the rollback, not a script inside the tree.

## 10. How `#804` validates it

`#804` is the operator-run proof that a clean machine reaches a spawned worker. It is a child of `#764`. Its acceptance, unchanged in spirit and narrowed to this core:

- On a clean machine of the first supported family, and on a clean machine of the second: `roundtable init` then `roundtable run`, with a real harness login, reaches a spawned worker. No file is copied by hand. The init command itself copies no script.
- The spawned process is the configured harness in headless mode with the haiku model, on an issue the operator filed. It is not `examples/operator/handler.mjs`, which exits 1, and it is not `host/rt-work.sh`.
- The heartbeat's drift field is empty, because there is no deployed copy to drift from.
- The commands and the sanitized output are written on `#804`. Sanitized means no host name, address, user name, home path, or secret. The core's leak scan is what makes a transcript already safe to paste; the operator still reads it before posting.
- `#804` carries no `rt:*` label, so the loop does not claim it. The operator runs it. The design does not automate that run.

`#764`'s "scheduler and wrappers live in the repo, the loop home holds only state" is satisfied by a stronger condition: the repo's `core/` is what runs, and the loop home holds state only, with no wrappers present at all. The drift detector `#764` asks for is then trivial: the process argv is the checkout, and any other argv is a manual start, which the `sched-start` event already records.

What `#804` does not validate, and must not be asked to: the 72-hour gate, the token target, or the waste rate. Those need a window of merges. `#804` validates the entrypoint the window runs on. A passing `#804` is the precondition for phase G and for pointing the production unit at the core. A failing `#804` stops the migration at phase F; phase G does not merge, and the unit keeps running the previous checkout.

The fixture CI in phases A–E is the regression net for everything `#804` cannot cheaply repeat: the killed process, the deleted worktree, the missing pull request, the outside import, the hung reviewer, the leak line, the stuck leaf. `#804` is the one check those fixtures cannot perform, which is a real harness on a machine that has never held the old loop home.

## 11. Risks

1. **The cut lands before the core can merge.** Production currently merges a lot (137 in the snapshot's 72 hours) while failing the intervention clauses. A cut that cannot merge fails the gate from the other side. Phase F is a one-command switch, phase G is a later merge, and the previous checkout still contains `host/`. The switch is not made on the production unit until `#804` has spawned a worker and a fixture repository has merged a pull request through the core. That is a rollback story, not a second architecture.

2. **Haiku review quality.** The published first-pass rate of 0.989 includes lenient reclassification. The strict rate may drop. The response is one haiku fix and, on the third failure, one Opus spawn. It is not a return of the 25-minute second pass and the follow-up filer. If the rollback rate over a 20-merge sample exceeds 2%, the safety set gains the specific path that reverted, in one pull request. It does not regain `rt-risk`'s broad trigger.

3. **In-flight reviews written in the legacy protocol.** They finish on the host before phase F. The core never accepts the legacy line, so there is no dual parser to keep forever "for compatibility".

4. **A dangerous change that is not in the safety set.** The default-branch check and the revert row are the backstop. A bad merge reverts and files one issue. That is D4 working. Widening the review trigger in advance would rebuild the 105-minute round in order to avoid a revert the design already performs.

5. **A self-filed issue with a bad template.** The cap is 3 a day and 5 open, and L8 counts the ones closed as not planned. The repair is one issue that edits the template. A model is not added to the filer to "write better issues"; that is how the 54 follow-ups happened.

6. **The harness prints no token counts.** C1 stays not measurable, and the 100k target cannot be claimed. The usage issue's acceptance is a real headless invocation whose stdout parses, recorded as a fixture shape, plus the `parseOk: false` path. No estimated tokens are written. If the harness cannot print usage, C1 remains not measurable and the design says so in `roundtable status`. The exit gate does not depend on C1.

7. **Two service-manager families.** The tested command is `roundtable run` in the foreground. Each unit file is that command plus a restart policy. `#804` runs the foreground command on both families, then the unit. No portable process supervisor is written in `core/`.

8. **The 3,000-line budget.** Heal and checks are where extra rows will try to land. The line check is part of `npm test` from C1 onward. A behavior that does not fit is a new issue that deletes something else, not a silent overshoot. The first things cut are the prompt files' examples, not a new subsystem.

9. **`gh` read failures.** One list per 30 seconds is a lighter read load than today's per-worker polling, and a failed read still runs the sweeps for one cycle. It does not respawn orphans from an older list on the cycle after that. A sustained auth failure is signature `gh-read`, and on the third occurrence it files one issue. It does not look like a passing idle window: the queue snapshot marks the read as failed, and `roundtable exit` does not treat a failed-read stretch as effective unsupervised time.

10. **Owner-only actions stay owner-only.** Installing the unit, installing packages, credentials, deleting data, and changing the benchmark thresholds are not automated. They count under the benchmark's owner-only cap. The core records them when it can see them (a manual start, a human merge) and does not attempt them.

## 12. Ordered issues, one behavior each

Issues are ordered by dependency. A later issue's acceptance assumes the earlier ones in its phase have merged. Issues in the same phase that name no dependency on each other can proceed in parallel. The size warning is a signal to split the issue before giving it to a haiku worker; it is not the acceptance. The acceptance is the observable check. Implementation of C1–C23 is haiku work except C4, C10, and C14, which specify Opus behavior and are still small enough for a haiku worker to implement against this document; the Opus model is the runtime routing, not the author of the patch.

The `Bench:` line each issue carries when it is filed, so the scorer can see it:

- C1–C2: `Bench: U3 21 -> 0 (level 0 -> 5) within 7 d`
- C5: `Bench: D5 94.0 -> 100 (level 3 -> 5) within 7 d`
- C6: `Bench: U5 5 -> 0 (level 2 -> 5) within 7 d`
- C8: `Bench: I5 0.989 -> 0.95 (level 5 -> 5) within 7 d`
- C16: `Bench: L2 24 -> 80 (level 1 -> 5) within 7 d`
- C17: `Bench: I3 0 -> 100 (level 0 -> 5) within 7 d`
- C19: `Bench: I1 0 -> 100 (level 0 -> 5) within 7 d`

The remaining issues share `Bench: U1 2.2 -> 72 (level 1 -> 5) within 7 d`, because they exist to make a counted intervention unnecessary.

### Phase A

**C1. A dead loop is restarted by the service manager, and the start is recorded.**

- Behavior: when the loop process exits, a new process starts and appends `sched-start` with `by=unit`. A process started from a shell appends `by=manual`.
- Acceptance: `node --test test/core/restart.test.mjs` exits 0. The test kills the process, observes a new pid, and reads both `by` values from the log.
- Size warning: about 120 lines in `core/run.mjs`, plus the two unit templates. Also lands the line-count check: `core/` non-test lines ≤ 3,000, wired into `npm test`, so every later issue keeps it.

**C2. A missing worktree does not stop the loop.**

- Behavior: deleting the worktree directory while the process is running causes the next cycle to recreate it. The process pid is unchanged. A `self` event with signature `home-gone` is appended.
- Acceptance: `node --test test/core/worktree-gone.test.mjs` exits 0.
- Size warning: about 150 lines in `core/settle.mjs`.

### Phase B

**C3. An admitted issue is claimed and handed to haiku.**

- Behavior: an open issue labeled `rt:go` with no unmet dependency gets the label `rt:running`, a worktree on `rt/<n>`, and one `pi -p` spawn whose model is the `implement` key. The prompt does not contain `gh pr create`. The child environment has no GitHub token variable.
- Acceptance: `node --test test/core/spawn.test.mjs` exits 0 against a fake `pi` and a fake `gh`.
- Size warning: about 400 lines in `core/loop.mjs`. If the diff exceeds 400 lines, split "admit and worktree" from "spawn" before continuing.

**C4. Design issues and a third failure use Opus, once.**

- Behavior: an issue whose body says it is a design, and an issue over 400 lines or 5 files, spawns `pi -p` with the `design` model and does not spawn the implement model. The third local-check failure on one head spawns the `hard` model once and does not spawn it a second time for that head.
- Acceptance: `node --test test/core/routing.test.mjs` exits 0. The fake `pi` argv shows the model id for each case.
- Size warning: about 120 lines.

### Phase C

**C5. A pushed branch with no pull request gets one, from the loop.**

- Behavior: when the remote branch equals the worktree head and no open pull request exists, the next cycle runs `gh pr create` with body `Closes #<n>`. The harness is not spawned.
- Acceptance: `node --test test/core/open-pr.test.mjs` exits 0. The fake `gh` log contains `pr create`. The fake `pi` log is empty.
- Size warning: about 80 lines in `core/settle.mjs`.

**C6. A module that resolves outside the worktree stops after two spawns.**

- Behavior: `npm ls --all --parseable` returning a realpath outside the worktree fails the check with signature `import-escape`. The head is spawned at most twice. A self-filed issue exists after the second failure. A third cycle does not spawn.
- Acceptance: `node --test test/core/import-escape.test.mjs` exits 0. Spawn count is 2.
- Size warning: about 100 lines in `core/scan.mjs`.

**C7. The project's check command is bound to the head and cannot run forever.**

- Behavior: a passing command writes `local=pass` for that head and tree. A command that outlives 20 minutes is killed, `stage-end` records exit 124 and a final state, and the suite is not started again for that same head.
- Acceptance: `node --test test/core/local-check.test.mjs` exits 0.
- Size warning: about 150 lines in `core/checks.mjs`.

### Phase D

**C8. Only an English verdict from a separate process passes review.**

- Behavior: a reviewer process whose first line is `Verdict: pass` records a pass. `Verdict: reject` and `Verdict: block` record a failure. The legacy Chinese first line, and any other first line, record `unparseable`. A review function called in-process records nothing and does not pass.
- Acceptance: `node --test test/core/verdict.test.mjs` exits 0, covering those four outputs and the in-process call. `docs/project-contracts.md` no longer lists the legacy alias as accepted.
- Size warning: about 150 lines, plus the contract edit. The contract edit is the removal of the alias sentence, in the same change.

**C9. A reviewer that overruns frees the slot and does not merge.**

- Behavior: a reviewer that does not exit within 8 minutes is killed, the slot count returns to 0, one later cycle retries once, and no merge occurs.
- Acceptance: `node --test test/core/review-timeout.test.mjs` exits 0.
- Size warning: about 80 lines.

**C10. A safety-file diff gets one Opus review; any other diff does not.**

- Behavior: a docs-only diff spawns no second model. A diff that touches `.github/workflows/` spawns one read-only `pi -p` with the `hard` model. A timeout on that spawn does not merge.
- Acceptance: `node --test test/core/risk.test.mjs` exits 0. Spawn counts are 0 and 1 for the two diffs.
- Size warning: about 120 lines.

**C11. CI does not hold a slot, a green pull request merges, and a red one does not.**

- Behavior: after local checks and review pass, the worker count returns to 0 and the issue is `awaiting-ci`. A later cycle, seeing required checks green on that head, squash-merges. Required checks red, or a head mismatch, does not merge.
- Acceptance: `node --test test/core/merge.test.mjs` exits 0.
- Size warning: about 200 lines in `core/checks.mjs`.

**C12. A leak in the diff does not merge.**

- Behavior: a diff that adds a host name, an IP address, a user name, or a home-directory path fails local checks. The merge function is not called. The same scan refuses an outbound comment.
- Acceptance: `node --test test/core/leak.test.mjs` exits 0 for those four fixtures.
- Size warning: about 100 lines in `core/scan.mjs`.

### Phase E

**C13. A usage limit waits, and does not spawn again before the wait is over.**

- Behavior: harness output that says the quota is exhausted sets `retryAt` and does not spawn on the next cycle. An attempt counter is unchanged.
- Acceptance: `node --test test/core/quota.test.mjs` exits 0.
- Size warning: about 60 lines in `core/heal.mjs`.

**C14. A red required check is repaired by a fixed ladder and never becomes an owner ask.**

- Behavior: cancelled-only red runs `gh run rerun --failed` once and spawns no model. A real red spawns haiku, then on the next red spawns Opus once, then opens one self-filed issue and does not add `rt:ask`.
- Acceptance: `node --test test/core/ci-ladder.test.mjs` exits 0.
- Size warning: about 150 lines.

**C15. A red default branch pauses merges and opens one revert.**

- Behavior: when the default branch's required check is red, a later green pull request is not merged, one revert pull request is opened, and one self-filed issue exists.
- Acceptance: `node --test test/core/revert.test.mjs` exits 0.
- Size warning: about 100 lines.

**C16. A backlog stuck behind a finished leaf becomes claimable.**

- Behavior: `claimable = 0`, backlog greater than 0, and the only blocker is a closed issue or an issue whose acceptance holds with no code change. Within 6 cycles the dependent is claimed. An internal `rt:blocked` is cleared the same way. A blocker that matches neither produces one self-filed issue naming it, and the sixth cycle does not produce a second.
- Acceptance: `node --test test/core/unstick.test.mjs` exits 0, using the shape from `#645`: one finished leaf, dependents behind it, zero merges until unstick runs.
- Size warning: about 150 lines.

**C17. The third occurrence of a signature files one issue.**

- Behavior: the same `failure` signature three times in 24 hours creates one issue whose body contains the fingerprint and a `Bench:` line. The fourth occurrence adds a comment and does not create an issue. A fourth issue past the daily cap of 3 is not created.
- Acceptance: `node --test test/core/self-file.test.mjs` exits 0.
- Size warning: about 150 lines.

**C18. The exit command and the usage line read the log and invent nothing.**

- Behavior: harness stdout that contains token counts appends `usage` with `parseOk: true`. Stdout without counts appends `parseOk: false` and no numbers. `roundtable exit` prints pass on a 72-hour fixture that meets every condition in section 4.4, and prints fail when each condition is broken in its own fixture, including a missing `self` line in one slice.
- Acceptance: `node --test test/core/exit.test.mjs` exits 0.
- Size warning: about 200 lines across `core/exit.mjs` and `core/events.mjs`. If the diff exceeds 400 lines, split the usage parser from the exit conditions.

### Phase F

**C19. `roundtable run` starts this loop.**

- Behavior: the command execs the core in the foreground. It does not start tmux. It does not exec `host/rt-sched.py`. The recorded argv is the core.
- Acceptance: `node --test test/core/run.test.mjs` exits 0.
- Size warning: about 80 lines in `core/run.mjs` and `bin/roundtable`.

**C20. `roundtable init` copies nothing.**

- Behavior: init creates the state directory, writes the five configuration keys, and checks that `git`, `gh`, and the configured harness are on `PATH`. The loop home contains no `rt-sched.py`, no `rt-work.sh`, and no `bin/` copy. The heartbeat drift list is empty.
- Acceptance: `node --test test/core/init.test.mjs` exits 0. This is the automated half of `#764` and `#804`. The operator half is `#804` itself, run after this issue merges, on two clean machines, with the sanitized transcript posted there.
- Size warning: about 100 lines.

### Phase G

**C21. The report programs and the site are gone.**

- Behavior: `host/bin/rt-metrics`, `host/bin/rt-kpi`, `host/bin/rt-metrics-report`, `host/bin/rt-window`, `scripts/build-site.mjs`, and `site/` are deleted. `roundtable status` still prints the heartbeat. `npm test` does not invoke a site build.
- Acceptance: `node --test test/core/status.test.mjs` exits 0, and the deleted paths are absent.
- Size warning: deletion only. If a test outside `test/core/` imports a deleted path, that test is deleted in the same change.

**C22. The host scheduler is gone.**

- Behavior: `host/rt-sched.py`, `host/rt-work.sh`, `host/start-box.sh`, `host/link-home.sh`, and `host/bin/` are deleted, along with `host/test/`. `roundtable run` still spawns a worker in the C3 test.
- Acceptance: `node --test test/core/spawn.test.mjs` exits 0, and those paths are absent.
- Size warning: deletion only. Same rule for orphaned tests.

**C23. The runtime and its stubs are gone, and the core is at most 3,000 lines.**

- Behavior: `runtime/`, `bin/rtd`, `bin/rt-chief.mjs`, `examples/operator/`, `deploy/systemd/`, `scripts/cutover-check.mjs`, and `scripts/rt-stage.mjs` are deleted. `test/runtime/` is deleted. `node scripts/rt-bench.mjs` still runs. The non-test line count of `core/` is at most 3,000. `roundtable exit` still passes its fixture.
- Acceptance: `npm test` exits 0, and `find core -type f ! -path 'core/test/*' | xargs wc -l` is at most 3,000.
- Size warning: deletion only. Do not re-home a `runtime/lib` module into `core/` inside this issue. If something the tests still need is discovered, stop and file one issue that names the behavior; do not copy the module.

## 13. What this document does not do

It does not change code, thresholds, or the production unit. It does not open the issues in section 12; they are the backlog a later loop files from this text. It does not claim the 72-hour window has been observed. The next observable step is C1, on a branch cut from `main`, with the restart test green and the line-count check in `npm test`.
