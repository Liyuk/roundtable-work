# Idle task sourcing (#555)

When the scheduler has nothing to claim, `host/rt-sched.py` runs a fixed, deterministic scan in the same cycle. It makes no model call and files no issue by itself. It labels at most a few eligible issues `rt:go` and writes a bounded candidate list for Chief.

## When it runs

Only in a cycle where all of these hold (otherwise nothing is written and nothing is labelled):

- the scheduler is live: not a dry run, no `STOP` file, and not in the cycle-gap resume hold;
- the GitHub reads for this cycle succeeded (`claims_ok`) and main CI is not red;
- no resource hold is active (load, memory or memory pressure over the `RT_*` thresholds);
- no issue is claimable after the claim gates (`cands` is empty). A quota wait returns earlier in the cycle, so it also prevents the scan.

## What it looks at

1. **Open issues that are eligible but not claimable only for a missing `rt:go`.** These are loop-created issues (`rt:self`, `rt:followup`, or a `Gate 2 follow-up` title) whose only skip reason is `rt:followup/rt:self without rt:go`.
2. **Recurring failures** from `state/failure-records.jsonl`: one JSON object per line, `{"source": "gate" | "correct", "signature": "...", "issue": <number or null>, "at": <epoch seconds>}`. A signature seen 3 or more times in the last 7 days is a candidate. This is the same threshold as `selfReview.failureRepeat` in `docs/self-supervision.md`. The file is the input contract; the producer that writes it is not part of this step.

## Auto-label rules (item 1 only)

An item may be labelled `rt:go` only when all of these hold:

- **Evidence:** the body has an `Evidence` heading or line, a `Fingerprint:` line, and a `Bench: <ID> <from> -> <to> (level a -> b) within <d> d` line (`docs/autonomy-benchmark.md`).
- **Daily cap:** fewer than 3 labels were added today (`state/idle-scan.json`, local date).
- **Open cap:** fewer than 5 other open self-sourced issues exist (any open `rt:self` or follow-up issue, not counting this one).

An item that fails any rule is not labelled. It stays a `chief` candidate with the reason.

Recurring failures (item 2) always stay `chief` candidates. They are never auto-labelled, and the step does not file new issues.

## Output

`state/idle-candidates.json`, written on each idle cycle:

```json
{"at": "<local time>", "candidates": [
  {"source": "issue", "ref": "#5", "action": "labelled", "reason": "evidence complete, under caps"},
  {"source": "issue", "ref": "#6", "action": "chief", "reason": "missing Bench"},
  {"source": "gate", "ref": "<signature>", "action": "chief", "reason": "recurring: 3 in 7 d", "issues": [7]}
]}
```

The list is capped at 10 entries. Chief reads it as data (see step 5 of `host/chief-prompt.md`). Nothing in the list authorizes filing, merging or changing scope. The file is overwritten on each idle cycle and is not removed when the scan does not run, so check `at` before relying on it.

## Tests

`host/test/idle-source.test.mjs` runs real scheduler cycles against a fake `gh` (no GitHub, no network). It covers the labelled and chief paths, missing evidence and missing `Bench:`, the daily and open caps, a claimable issue, a STOP file and a resource hold.
