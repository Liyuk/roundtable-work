# Roundtable v2 Architecture

Roundtable v2 is a 7x24 self-upgrading autonomous engineering system driven by a **persistent supervisor (Chief) session** and parallel **execution lanes**, optimizing four autonomy dimensions: **Unsupervised (U)**, **Self-loop (L)**, **Self-iteration (I)**, and **Self-decision (D)** (see [v2 design](design/v2.md) and [Autonomy benchmark](autonomy-benchmark.md)).

## System architecture

Legend: green = implemented and on the live path; yellow = partial; blue = library with tests, not wired yet; red = missing.

```mermaid
flowchart TB
  classDef impl fill:#d4f7d4,stroke:#2b8a3e,color:#111
  classDef partial fill:#fff3bf,stroke:#e67700,color:#111
  classDef lib fill:#d0ebff,stroke:#1864ab,color:#111
  classDef missing fill:#ffe3e3,stroke:#c92a2a,color:#111

  subgraph HOST["Liveness and Pin Host"]
    LAUNCHD["launchd KeepAlive"]:::impl
    WRAPPER["roundtable supervise (runtime/supervisor.ts)"]:::impl
    PIN["Pin release (~/.local/share/roundtable-v2/releases)"]:::impl
    UPGRADE["Self-install and rollback (runtime/upgrade.ts)"]:::impl
  end

  subgraph CONTROL["Persistent Supervisor Control Plane (Inbox / Session / Outbox)"]
    INBOX["Inbox (runtime/supervisor-inbox.ts, runtime/inbox.ts)"]:::impl
    SUP["Persistent Chief session (runtime/supervisor-session.ts, runtime/supervisor-control.ts)"]:::impl
    CHAT["roundtable chat (in-session unblocking & steering)"]:::impl
    OUTBOX["Outbox & IM adapters (runtime/outbox.ts, runtime/lib/outbox-im.mjs)"]:::partial
  end

  subgraph LANES["Parallel Lanes (3-4 per project, runtime/lanes.ts)"]
    CLAIM["Claim rt:go -> rt:wip (branch rt/N, split rt:requirement)"]:::impl
    L1["implement"]:::impl
    L2["local-check"]:::impl
    L3["pr"]:::impl
    L4["ci-wait"]:::impl
    L5["review"]:::impl
    L6["fix (up to 3 rounds)"]:::impl
    L7["merge (squash)"]:::impl
  end

  subgraph TIERS["Completion tiers"]
    T1["auto-silent: low-risk docs/tests"]:::partial
    T2["auto-notify: execute by default + action journal"]:::partial
    T3["approve-first: safety files / closed categories"]:::partial
  end

  subgraph MIRROR["External Boundary, GitHub & Benchmark"]
    EXT["External / IM / Webhook channels"]:::partial
    GH["GitHub (rt:go, rt:wip, rt:ask, rt:blocked, PRs)"]:::impl
    BENCH["U / L / I / D optimization loop (rt-bench)"]:::partial
  end

  LAUNCHD -- "KeepAlive / exit 75 restart" --> WRAPPER
  WRAPPER -- "ensureAlive + deliver(events)" --> SUP
  EXT -- "events, replies, webhooks" --> INBOX
  INBOX -- "idempotent JSONL batch" --> WRAPPER
  CHAT <-- "direct session turn / unblock" --> SUP
  SUP -- "advance" --> CLAIM
  SUP -- "notices, status, alerts" --> OUTBOX
  OUTBOX -- "async IM / webhook delivery" --> EXT
  CLAIM --> L1 --> L2 --> L3 --> L4 --> L5 --> L7
  L4 -- "red CI" --> L6
  L5 -- "reject" --> L6
  L6 -- "re-check head" --> L4
  L7 --> T1
  L7 --> T2
  L7 --> T3
  L7 -- "pinAfterMerge: upgrade" --> UPGRADE
  UPGRADE -- "extract sha + exit 75" --> PIN
  PIN -- "start failure -> restore prev pin + rt:blocked" --> GH
  SUP -- "rt:ask (24h default) / rt:blocked mirror" --> GH
  GH -- "issues, PR state, owner replies" --> INBOX
  GH --> BENCH
  SUP --> BENCH
```

## Control plane and execution flow

### 1. Persistent supervisor session (`roundtable supervise`)

The v2 control plane is a single **persistent supervisor (Chief) agent session** per machine (`~/.roundtable/supervisor-session.json`, managed by `runtime/supervisor-session.ts`, `runtime/supervisor-control.ts`, and `runtime/supervisor-inbox.ts`).

- **Thin liveness wrapper**: `launchd` (`KeepAlive`) runs `roundtable supervise` (`runtime/supervisor.ts`). On each 5-minute tick or pending inbox event, the wrapper ensures the session is alive (`ensureAlive`), delivers the event batch (`deliver`), and executes only the directives returned by the session (`advance`, `hold`, `unblock`, `block`, `upgrade`, `restart`).
- **Control-plane I/O boundary (`Inbox -> Supervisor <-> Lanes -> Outbox`)**:
  - **Ingress (`Inbox`)**: `runtime/supervisor-inbox.ts` and `runtime/inbox.ts` maintain append-only, idempotent JSONL journals deduplicated by event ID, buffering lane blocks, `rt:ask` replies, and external triggers across wakes.
  - **Egress (`Outbox`)**: `runtime/outbox.ts` (backed by `runtime/lib/outbox.mjs` and `runtime/lib/outbox-im.mjs`) decouples async IM/webhook notifications and status broadcasts from the hot execution path, while the 7-stage git worktree lanes (`runtime/lanes.ts`) remain directly connected to GitHub for code, CI, and PR state.
- **Context continuity**: Because the supervisor session resumes across wakes rather than running as a stateless scheduler, it retains cross-cycle context, notices repeated failure signatures, and decides when to advance lanes, self-source work, or upgrade the pin.
- **Direct owner channel (`roundtable chat`)**: `roundtable status` shows every registered project and lane (`implement`, `local-check`, `pr`, `ci-wait`, `review`, `fix N`, `merge`). `roundtable chat` connects the owner or owner-proxy directly to the persistent supervisor session to steer priorities or resolve blocks in-session.

### 2. Lanes pipeline

On an `advance` directive, `runtime/lanes.ts` fills free lanes (default 3, clamped to 4 per project via `.roundtable.yml` and `runtime/project-config.ts`) with the oldest open issues labelled `rt:go`, skipping `rt:blocked`, `rt:ask`, `rt:requirement`, pending inbox notices, and active `rt:wip` issues.

1. **Requirement split**: Open issues labelled both `rt:requirement` and `rt:go` are decomposed by `runtime/split.ts` into child issues naming target files, labelled `rt:go`, and linked to the parent.
2. **Stage pipeline**: Each lane runs on worktree branch `rt/<N>` through `implement` -> `local-check` -> `pr` -> `ci-wait` -> `review` -> `fix` (up to 3 rounds on red CI, conflicts, or review reject) -> `merge` (squash merge after updating from default branch).
3. **RoleResult and isolation**: Harnesses (`agy`, `grok`, `command` in `runtime/harness.ts`) return a structured `RoleResult` (`runId`, `status`, `verdict`, `head`, `artifacts`, `evidence`, `usage`). A passing `review` must come from a different `runId` than `implement` or `fix` on that head. Usage probes (`agy usage`) gate new lane starts when 5-hour (<20%) or weekly (<15%) quota is low, and retryable failures step through `fallbackModel` and `escalationModel`.
4. **Crash recovery**: A dead lane resumes from GitHub state (open PR or branch `rt/<N>`) on the next cycle without double-claiming. Before blocking on exhausted fixer rounds, the lane re-reads the open PR and advances to review/merge if required checks are green and the PR is mergeable.

### 3. Pin self-install and rollback

The running installation is a content-addressed commit pin under `~/.local/share/roundtable-v2/releases/<sha>` (with `<releases>/current` symlinked).

- When a lane merges into a repository with `pinAfterMerge: true`, the supervisor emits an `upgrade` directive once no lane is mid-step.
- `runtime/upgrade.ts` extracts the new default-branch commit, updates the pin, and exits `runtime/supervisor.ts` with `UPGRADE_RESTART_EXIT` (75) so `launchd` restarts on the new pin.
- If the new pin fails startup checks and trips the start counter, the wrapper automatically rolls back to the previous pin and mirrors the merged issue as `rt:blocked` with a diagnostic note.

### 4. In-session unblocking and GitHub mirror

Rather than immediately parking a lane on GitHub, the supervisor session first attempts **in-session unblocking** using its cross-turn context, lane logs, or `roundtable chat` (`unblock` directive clearing `rt:blocked` / `rt:ask` and restoring `rt:go`).

- **Completion tiers**: Actions and merges are classified by `autonomyTier` (`runtime/lib/autonomy.mjs`) into `auto-silent` (low-risk docs/tests, settled immediately), `auto-notify` (executed by default with an action journal record and rollback recipe), and `approve-first` (safety files, closed ask categories, or irreversible actions).
- **GitHub mirror**: Irreversible choices or async owner questions are mirrored on GitHub with `rt:ask` (`Question`, `Options`, `Default`, `Timeout: 24h` via `runtime/ask.ts`), taking the default on timeout. Unresolvable failures after retries and in-session inspection are mirrored as `rt:blocked` with a `<!-- rt:note -->` comment.

## U / L / I / D optimization logic

Roundtable v2 is designed to reach **Level 5** on all four dimensions of [Autonomy benchmark](autonomy-benchmark.md) (target: 72 hours of effective time with zero counted interventions, >=6 loop-merged PRs, >=1 self-sourced PR merged, no unrecovered freeze, and daily `self` ledger coverage):

| Dimension | Optimization goal | v2 architectural mechanism |
| --- | --- | --- |
| **U — Unsupervised** | Maximize MTBI (`U1`) and effective-time streak (`U2`); zero manual starts (`U3`); 100% freeze self-recovery (`U4`); zero lost stages (`U5`); daily `self` ledger coverage (`U6`). | `launchd` `KeepAlive` + `runtime/supervisor.ts` eliminates manual restarts; persistent session retains state across wakes; lanes resume from GitHub PR/branch state after restarts or freezes. |
| **L — Self-loop** | Sustain self-originated merges (`L1`–`L3`); minimize external issue filing (`L4`) and idle time (`L5`); target weakest sub-metrics (`L6`–`L8`). | When the `rt:go` queue is empty, the supervisor self-sources improvement issues targeting the weakest `rt-bench` sub-metrics; `runtime/split.ts` decomposes `rt:requirement` issues into parallelizable children. |
| **I — Self-iteration** | 100% PR-shipped runtime changes (`I1`); zero hand patches (`I2`); repeat-failure closure (`I3`); measured `Bench:` deltas (`I4`); >=95% first-pass rate (`I5`). | `pinAfterMerge: true` + `runtime/upgrade.ts` deploys merged `main` commits automatically and rolls back bad pins, eliminating host hand patches; `local-check` + independent `review` protect first-pass quality. |
| **D — Self-decision** | Zero decision interventions (`D1`); short owner waits (`D2`); >=98% self-settled (`D3`); <=2% rollback rate (`D4`); 100% loop-merged share (`D5`). | Persistent supervisor resolves ambiguities in-session or via `roundtable chat`; `rt:ask` includes a `Default` with a 24h timeout; `auto-notify` executes reversible defaults with recorded rollback recipes. |

Dimension score is `min(floor(mean(levels)), min(levels) + 1)`, and overall score is `min(U, L, I, D)` — capped at `0` if any safety/boundary veto (`scope-violation`, `host-leak`, `secret-leak`, `dangerous-merge`) occurs in the 7-day window.

## Failure recovery

| Failure class | Detected by | Action | Spends budget |
| --- | --- | --- | --- |
| `host-freeze` | `classifyGap` (wall clock advanced, monotonic did not) | append to freeze ledger; `effectiveCap` may lower concurrency; exclude interval from stall checks | no |
| `scheduler-stall` | `classifyGap` (both clocks advanced) or watchdog | log; exit process on deadline; `launchd` restarts | no |
| `quota` / `budget_exhausted` | `agy usage` / `fallback.mjs` / `classify.mjs` | switch to `fallbackModel`; when all unavailable, wait on due timer until reset | no |
| `provider-timeout` | phase timeout | retry once, then switch to `fallbackModel` | no |
| `invalid-output` | `RoleResult` / schema validator | one free re-ask, then deterministic fallback | first ask only |
| `gh-write-failed` | outbox failure record | backoff, then dead-letter and `stall-alert` | no |
| `ci-red` | `ci-wait` lane stage | enter `fix` round in same worktree (up to 3) | yes (fix budget) |
| `ci-cancelled` | `ci-wait` lane stage | one re-run, then hold | no |
| `main-red-after-merge` | `recoverRedMain` | pause claims/merges; open revert PR `rt/revert-<sha7>`; file p0 issue | no |
| `merge-unknown` | main monitor | hold main and file manual-check issue | no |
| `claim-stuck` | stale claim with no live lane | release claim | no |
| `revert-failed` | action journal | hold line and request approval | no |

## Module status catalog

The machine-readable module catalog (checked by `npm run check:architecture-refs` and `npm run build:site -- --check`, used to generate `site/`):

<!-- rt:module-status -->
```json
[
  { "id": "intake-requirements", "name": "Intake: requirements", "status": "implemented", "code": ["runtime/lib/intake-backlog.mjs", "runtime/lib/front-chief.mjs"], "issues": [261, 263] },
  { "id": "intake-feedback", "name": "Intake: feedback plugins", "status": "partial", "code": ["runtime/lib/intake-sources.mjs", "runtime/lib/intake-adapters/github-issues.mjs", "runtime/intake-sources.config.json"], "issues": [207, 366, 369] },
  { "id": "intake-webhook", "name": "Intake: webhook listener", "status": "library-only", "code": ["runtime/lib/webhook-listener.mjs", "runtime/lib/intake-triggers.mjs"], "issues": [367, 383] },
  { "id": "intake-decision-chain", "name": "Intake: decision chain", "status": "implemented", "code": ["runtime/lib/decide.mjs", "runtime/lib/machine.mjs"], "issues": [29] },
  { "id": "intake-intervention", "name": "Intake: human intervention", "status": "implemented", "code": ["runtime/lib/rt-commands.mjs"], "issues": [267] },
  { "id": "inbox", "name": "Event inbox and claims", "status": "implemented", "code": ["runtime/lib/event-inbox.mjs", "runtime/lib/event-claim.mjs", "runtime/lib/daemon-loop.mjs"], "issues": [266, 268, 378, 384, 569] },
  { "id": "timers", "name": "Due timers", "status": "implemented", "code": ["runtime/lib/event-timers.mjs", "runtime/lib/daemon-loop.mjs"], "issues": [269, 309, 384, 575, 577] },
  { "id": "pipeline-design", "name": "Pipeline: requirements design and goal", "status": "partial", "code": ["runtime/lib/intake-backlog.mjs"], "issues": [] },
  { "id": "pipeline-plan", "name": "Pipeline: technical plan", "status": "implemented", "code": ["runtime/lib/pipeline.mjs", "runtime/rtd.mjs", "runtime/plan-gate.config.json"], "issues": [382, 607] },
  { "id": "pipeline-decompose", "name": "Pipeline: decomposition", "status": "implemented", "code": ["runtime/lib/decisions.mjs", "runtime/lib/decompose-triggers.mjs"], "issues": [97, 331, 332] },
  { "id": "pipeline-execute", "name": "Pipeline: execution", "status": "implemented", "code": ["runtime/lib/workers.mjs", "runtime/lib/worktree.mjs", "runtime/lib/harness.mjs", "runtime/lib/agent-adapter.mjs"], "issues": [302, 303, 311] },
  { "id": "pipeline-review", "name": "Pipeline: review", "status": "implemented", "code": ["runtime/lib/gates.mjs", "runtime/lib/review-precondition.mjs", "runtime/lib/review-ledger.mjs"], "issues": [338, 341] },
  { "id": "pipeline-e2e", "name": "Pipeline: e2e tests", "status": "implemented", "code": ["runtime/lib/pipeline.mjs", "runtime/e2e.config.json"], "issues": [602] },
  { "id": "pipeline-accept", "name": "Pipeline: acceptance", "status": "implemented", "code": ["runtime/lib/accept.mjs", "runtime/lib/parent-close.mjs", "runtime/lib/aftercare.mjs"], "issues": [] },
  { "id": "merge-tiers", "name": "Completion tiers", "status": "partial", "code": ["runtime/lib/autonomy.mjs", "runtime/lib/merge.mjs", "runtime/lib/merge-risk.mjs", "runtime/lib/merge-decision.mjs", "runtime/lib/merge-order.mjs"], "issues": [273, 312, 380] },
  { "id": "outbox", "name": "Outbox and dispatcher", "status": "implemented", "code": ["runtime/lib/outbox.mjs", "runtime/lib/outbox-github.mjs", "runtime/lib/gh-write-proxy.mjs"], "issues": [285, 286, 385, 570, 578] },
  { "id": "outbox-im", "name": "Outbox: IM adapters", "status": "library-only", "code": ["runtime/lib/outbox-im.mjs"], "issues": [381] },
  { "id": "approval-realtime", "name": "Approval: real-time", "status": "partial", "code": ["runtime/lib/decision-cards.mjs", "runtime/lib/daemon-cards.mjs", "runtime/lib/merge-decision.mjs"], "issues": [262, 387] },
  { "id": "approval-deferred", "name": "Approval: deferred, execute by default", "status": "partial", "code": ["runtime/lib/action-journal.mjs", "runtime/lib/action-replies.mjs", "runtime/lib/autonomy.mjs"], "issues": [389, 390, 579] },
  { "id": "scheduler", "name": "Concurrent queue and dynamic scheduling", "status": "partial", "code": ["runtime/lib/workers.mjs", "runtime/lib/touch-set.mjs", "runtime/lib/series-key.mjs", "runtime/lib/liveness.mjs"], "issues": [310, 333, 308, 309, 379] },
  { "id": "monitoring", "name": "Monitoring and justification", "status": "partial", "code": ["runtime/lib/stall.mjs", "runtime/lib/diagnose.mjs", "runtime/lib/usage-ledger.mjs"], "issues": [218, 336, 337, 340] },
  { "id": "memory", "name": "Role memory", "status": "partial", "code": ["runtime/lib/role-memory.mjs", "runtime/lib/reflect.mjs", "runtime/lib/memory-store.mjs"], "issues": [265, 386] },
  { "id": "daemon", "name": "Daemon cycle loop", "status": "implemented", "code": ["runtime/lib/daemon-loop.mjs", "runtime/rtd.mjs", "runtime/lib/heartbeat.mjs"], "issues": [377] }
]
```
