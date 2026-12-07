#!/usr/bin/env python3
"""Scheduler cycle failures (#813): 5 consecutive raising cycles alert once (RT_STALL_KIND=cycle-failing) and exit 4.
Run by host/test/sched-cycle-failure.test.mjs (exit 0 = pass). Fake cycle; no GitHub, no real worker."""
import atexit
import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = tempfile.mkdtemp(prefix="rt-sched-cycle-failure-")
atexit.register(shutil.rmtree, ROOT, True)
os.environ["RT_HOME"] = ROOT
os.environ["RT_GH_REAL"] = "/bin/false"
HOST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
spec = importlib.util.spec_from_file_location("rt_sched", os.path.join(HOST, "rt-sched.py"))
rs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rs)


class CycleFailure(unittest.TestCase):
    def test_action_continues_below_limit_and_exits_at_five(self):
        self.assertEqual(rs.cycle_failure_action(4), "continue")
        self.assertEqual(rs.cycle_failure_action(5), "exit")

    def test_five_raising_cycles_alert_once_and_return_4(self):
        log = os.path.join(ROOT, "alert.log")
        s = rs.Sched(True, False)
        s.poll = 0
        s.cycle = mock.Mock(side_effect=RuntimeError("boom"))
        with mock.patch.dict(os.environ, {"RT_STALL_ALERT_CMD": 'echo "$RT_STALL_KIND" >> "%s"' % log}):
            self.assertEqual(s.run(), 4)
        self.assertEqual(s.cycle.call_count, 5)
        with open(log) as f:
            self.assertEqual(f.read().split(), ["cycle-failing"])


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
