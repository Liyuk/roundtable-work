"""Idle task sourcing (#555): pure rules for the scheduler's idle scan. No I/O, no model call.

Self-sourced issues (rt:self / follow-ups) are labelled rt:go only with evidence, a fingerprint and a Bench line
(docs/idle-sourcing.md). Recurring failures use the same thresholds as the self-review failure-repeat rule
(docs/self-supervision.md, selfReview.failureRepeat).
"""
import math
import re

MAX_CANDIDATES = 10   # bound on state/idle-candidates.json
DAILY_CAP = 3         # self-sourced issues admitted per day
OPEN_CAP = 5          # self-sourced issues open at once
RECURRING_COUNT = 3   # the same signature this many times ...
RECURRING_DAYS = 7    # ... within this many days
DAY_S = 86400


def evidence_gaps(body):
    """Which of 'evidence', 'fingerprint', 'Bench line' a self-sourced issue body lacks. Empty list = complete."""
    gaps = []
    if not re.search(r"(?im)^\W*evidence\b", body or ""):
        gaps.append("evidence")
    if not re.search(r"(?im)^\W*fingerprint\b", body or ""):
        gaps.append("fingerprint")
    if not re.search(r"(?m)^Bench: \S", body or ""):
        gaps.append("Bench")
    return gaps


def valid_record(r):
    """A parsed failure record recurring() can use: str source and signature, int-or-null issue, finite numeric at."""
    if not isinstance(r, dict) or not isinstance(r.get("source"), str) or not isinstance(r.get("signature"), str):
        return False
    if r.get("issue") is not None and (not isinstance(r["issue"], int) or isinstance(r["issue"], bool)):
        return False
    at = r.get("at")
    return isinstance(at, (int, float)) and not isinstance(at, bool) and math.isfinite(at)


def recurring(records, now):
    """Failure signatures seen RECURRING_COUNT or more times in RECURRING_DAYS days.

    records: dicts {source: 'gate'|'correct', signature, issue (number or null), at (epoch seconds)}.
    Returns [{source, ref, reason, issues}] in first-seen order, issues capped at 5.
    """
    groups = {}
    for r in records:
        if now - r["at"] <= RECURRING_DAYS * DAY_S:
            groups.setdefault((r["source"], r["signature"]), []).append(r)
    out = []
    for (source, sig), rs in groups.items():
        if len(rs) >= RECURRING_COUNT:
            issues = sorted({r["issue"] for r in rs if r.get("issue") is not None})[:5]
            out.append({"source": source, "ref": sig, "action": "chief", "reason": "recurring: %d in %d d" % (len(rs), RECURRING_DAYS),
                        "issues": issues})
    return out
