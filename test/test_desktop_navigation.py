"""Deterministic UIA edge cases, no foreground, mouse, or keyboard access."""
import asyncio
import os
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import patch
import runpy
import sys
import threading
import unittest

script = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/desktop-input.py"))
run = script["navigate_on_worker"]


class CancellationTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        # Finish loading the real UIA worker before any cancellation deadline starts.
        from windows_mcp.infrastructure import thread_affinity
        cls.affinity = thread_affinity

    async def test_cancel_before_worker_starts_releases_signal(self):
        signal = Path(os.environ["K_TEST_SCRATCH"]) / "cancel-queued"
        entered = asyncio.Event()

        async def pending(job, *args):
            entered.set()
            await asyncio.Future()

        with patch.dict(os.environ, K_DESKTOP_INTERRUPT=str(signal)), \
                patch.object(self.affinity, "run_uia_affine", pending):
            task = asyncio.create_task(script["navigate"]("test", ["A"]))
            await asyncio.wait_for(entered.wait(), 2)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertFalse(signal.exists())

    async def test_cancel_keeps_signal_until_worker_exits(self):
        signal = Path(os.environ["K_TEST_SCRATCH"]) / "cancel-active"
        started, release = threading.Event(), threading.Event()
        observed = []

        def worker(title, path, timeout, stopped, fd):
            started.set()
            release.wait(5)
            observed.append((stopped.is_set(), os.fstat(fd).st_size))

        with patch.dict(os.environ, K_DESKTOP_INTERRUPT=str(signal)), \
                patch.dict(run.__globals__, navigate_on_worker=worker):
            task = asyncio.create_task(script["navigate"]("test", ["A"]))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 3))
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertTrue(signal.exists())
                other = await script["navigate"]("test", ["B"])
                self.assertEqual(other["attemptedSteps"], 0)
            finally:
                release.set()
                for _ in range(200):
                    if not signal.exists():
                        break
                    await asyncio.sleep(0.01)
            self.assertEqual(observed, [(True, 0)])
            self.assertFalse(signal.exists())


class NavigationTest(unittest.TestCase):
    def setUp(self):
        self.stopped = threading.Event()
        self.hwnd, self.now = 1, 0
        self.clicks = []
        self.nodes = [self.button("A")]
        uia = Obj(ControlFromHandle=lambda h: Obj(FindAll=lambda scope, name: list(self.nodes)),
                  CreatePropertyCondition=lambda prop, name: name, PropertyId=Obj(NameProperty=1),
                  TreeScope=Obj(TreeScope_Descendants=4), ControlType=Obj(
                      ButtonControl=1, HyperlinkControl=2, ListItemControl=3, TabItemControl=4),
                  PatternId=Obj(InvokePattern=1, SelectionItemPattern=2),
                  ControlFromPoint=lambda x, y: self.nodes[0],
                  ControlsAreSame=lambda a, b: a is b)
        self.enterContext(patch.dict(sys.modules, {"windows_mcp": Obj(uia=uia)}))
        self.enterContext(patch.dict(run.__globals__, active_window=lambda title: (self.hwnd, 1, 1),
                                    time=Obj(monotonic=lambda: self.now), os=Obj(fstat=lambda fd: Obj(st_size=0))))

    def button(self, name):
        def invoke(waitTime):
            self.clicks.append((name, waitTime))
            return self.after()
        return Obj(Name=name, IsOffscreen=False, IsPassword=False, IsEnabled=True, ControlType=1,
                   BoundingRectangle=Obj(xcenter=lambda: 1, ycenter=lambda: 2, width=lambda: 2, height=lambda: 4),
                   GetPattern=lambda kind: Obj(Invoke=invoke, Select=invoke), GetParentControl=lambda: None)

    def after(self):
        self.nodes = [self.button("B")]
        return True

    def check(self, path, status, clicks):
        result = run("fixture", path, 1000, self.stopped, 0)
        self.assertEqual(result["status"], status, result)
        self.assertEqual(self.clicks, [(name, 0) for name in clicks])
        self.assertEqual(result["attemptedSteps"], len(clicks))
        return result

    def test_instant_and_observe_only(self):
        self.assertEqual(self.check(["A"], "verified", [])["verifiedSteps"], 0)
        self.assertEqual(self.check(["A", "B"], "verified", ["A"])["verifiedSteps"], 1)

    def test_ambiguous_or_preexisting(self):
        for name in ["A", "B"]:
            self.nodes = [self.button("A"), self.button(name)]
            self.check(["A", "B"], "stopped", [])

    def test_selection_and_empty_bounds(self):
        for kind in (3, 4):
            self.clicks.clear()
            self.nodes = [self.button("A")]
            self.nodes[0].ControlType = kind
            self.check(["A", "B"], "verified", ["A"])
        self.clicks.clear()
        self.nodes = [self.button("A")]
        self.nodes[0].BoundingRectangle.width = lambda: 0
        self.check(["A", "B"], "stopped", [])

    def test_blocked_targets(self):
        for attrs in [dict(IsEnabled=False), dict(IsPassword=True), dict(IsOffscreen=True), dict(ControlType=6)]:
            self.nodes = [self.button("A")]
            vars(self.nodes[0]).update(attrs)
            self.check(["A", "B"], "stopped", [])
        self.nodes = [self.button("overlay"), self.button("A")]
        self.check(["A", "B"], "stopped", [])
        self.check(["A"], "stopped", [])

    def test_changed_foreground_and_late_result(self):
        for attr in ("hwnd", "now"):
            self.clicks.clear()
            self.after = lambda: setattr(self, attr, 2) or True
            self.check(["A", "B", "C"], "stopped", ["A"])

    def test_occluded_intermediate_does_not_count_as_verified(self):
        def cover():
            self.nodes = [self.button("overlay"), self.button("B")]
            return True
        self.after = cover
        self.assertEqual(self.check(["A", "B", "C"], "stopped", ["A"])["verifiedSteps"], 0)

    def test_unknown_result_or_cancel_cannot_replay(self):
        for callback in [lambda: False, lambda: self.stopped.set() or True]:
            self.clicks.clear()
            self.after = callback
            self.check(["A", "B"], "stopped", ["A"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
