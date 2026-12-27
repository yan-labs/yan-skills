import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from release_train import tick

LANES = {f"service{i}/{env}": dict(environment=env, branch="main" if env == "production" else "test",
                                   pipeline="fake", build=2, stage=3, observe=15 if env == "production" else 10)
         for env in ("production", "test") for i in range(5)}
PROJECT = dict(name="demo", mode="rehearsal", lanes=LANES)
FIRST = next(iter(LANES))
LIVE = "模拟上线，开始自测观察"


def change(i, **kw):
    return dict(dict(owner=("同事" if i > 20 else "开发者") + str(i), id=str(i),
                     db=False, risk="normal", ready=0, merged=True, green=True), **kw)


def event(t, changes, lane=FIRST, base="old", head="new", **kw):
    return dict(dict(now=t, seq=t, lane=lane, base=base, head=head, branch=LANES[lane]["branch"],
                     ancestor=True, complete=True, changes=changes, built=head, verified=head,
                     approved=head), **kw)


class Train(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "train.db"

    def run_tick(self, *args, **kw):
        return tick(self.path, PROJECT, event(*args, **kw))

    def test_burst(self):
        batches = {lane: [change(i) for i in range(n+1, 24, 10)] for n, lane in enumerate(LANES)}
        times = {}
        for t in (0, 2, 5, 6):
            for lane, batch in batches.items():
                for row in self.run_tick(t, batch, lane):
                    if row["step"] == LIVE:
                        self.assertEqual(row["changes"], batches[row["lane"]])
                        for c in row["changes"]:
                            self.assertNotIn(c["id"], times)
                            times[c["id"]] = t - c["ready"]
        self.assertEqual(times, {str(i): 5 if (i-1)%10 < 5 else 2 for i in range(1, 24)})
        print("就绪到模拟上线（分钟）", times)

    def test_overlap_and_refresh(self):
        self.run_tick(0, [change(1)])
        self.run_tick(5, [change(1)])
        def next_tick(t, head, batch):
            return [r["step"] for r in self.run_tick(t, batch, base="new", head=head,
                    health=dict(head="new", smoke=True, stable=True))]
        self.assertIn("模拟打包和预发", next_tick(6, "a", [change(2)]))
        self.assertNotIn(LIVE, next_tick(19, "a", [change(2)]))
        self.assertIn("分支变化，撤销旧准备", next_tick(20, "b", [change(2), change(21)]))
        self.assertEqual(next_tick(25, "b", [change(2), change(21)]), [LIVE])

    def test_rollback(self):
        batch = [change(1), change(2)]
        self.run_tick(0, batch)
        self.run_tick(5, batch)
        health = dict(head="new", newRate=1.41, oldRate=.83, bad="2", attributed=True)
        self.assertEqual(self.run_tick(6, [], base="new", health=health)[0]["step"], "观察中")
        health["sameWindow"] = True
        self.assertIn("退回 old", self.run_tick(7, [], base="new", health=health)[0]["step"])
        self.assertIn("等待", self.run_tick(8, batch, head="other")[0]["step"])
        self.run_tick(9, batch[:1], head="fixed")
        row = self.run_tick(14, batch[:1], head="fixed")[0]
        self.assertEqual((row["step"], row["changes"]), (LIVE, batch[:1]))

    def test_risk_and_harm(self):
        high = change(2, risk="login")
        for t, item in enumerate([high, change(2, db=True), change(2, green=False), change(2, merged=False)]):
            self.assertIn("等待", self.run_tick(t, [change(1), item])[0]["step"])
        self.run_tick(4, [high])
        self.assertNotIn(LIVE, str(self.run_tick(9, [high], verified="old")))
        self.assertEqual(self.run_tick(10, [high])[0]["step"], LIVE)
        self.assertIn("退回 old", self.run_tick(11, [], base="new", health=dict(head="new", ongoingHarm=True))[0]["step"])

        self.assertIn("等待退回后归因", self.run_tick(12, [change(3)], head="fix")[0]["step"])

    def test_immediate_departure(self):
        for t in (0, 5):
            self.run_tick(t, [change(1)])
        for t in (6, 11, 19, 20):
            rows = self.run_tick(t, [change(2)], base="new", head="next",
                                 health=dict(head="new", smoke=True, stable=True))
            self.assertEqual(LIVE in [r["step"] for r in rows], t == 20)

    def test_off_and_restart(self):
        self.assertEqual(tick(self.path, {}, {}), [])
        self.assertFalse(self.path.exists())
        config = self.path.with_suffix(".json")
        config.write_text(json.dumps(PROJECT))
        cmd = [sys.executable, str(Path(sys.path[0]) / "release_train.py"), str(config), str(self.path)]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as p:
            try:
                for t in (0, 5):
                    print(json.dumps(event(t, [change(1)])), file=p.stdin, flush=True)
                    row = json.loads(p.stdout.readline())
                self.assertEqual(row["step"], LIVE)
            finally:
                p.kill()
        self.assertEqual(self.run_tick(5, [change(1)]), [])
        self.assertEqual(self.run_tick(6, [], base="new")[0]["step"], "观察中")
        self.run_tick(7, [change(2)], head="next", base="new")
        rows = self.run_tick(20, [change(2)], head="next", base="new",
                             health=dict(head="new", smoke=True, stable=True))
        self.assertEqual(rows[-1]["step"], LIVE)


if __name__ == "__main__":
    unittest.main()
