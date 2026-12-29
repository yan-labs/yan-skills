import datetime as dt, importlib.machinery, importlib.util, json, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
loader = importlib.machinery.SourceFileLoader("supervise", str(ROOT / "bin/fleet-supervise"))
mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("supervise", loader))
loader.exec_module(mod)


class Supervise(unittest.TestCase):
    def test_counts_recent_wakes_by_source(self):
        now = dt.datetime(2026, 1, 1, 12, tzinfo=dt.timezone.utc)
        row = lambda text, minutes, **kw: json.dumps({"type": "user", "timestamp": (now - dt.timedelta(minutes=minutes)).isoformat(), "message": {"content": text}, **kw})
        rows = [row("你好", 1), row("<task-notification> x is waiting on its own background work", 2), row("<task-notification> done", 3),
                row('<agent-message from="a">', 4, isMeta=True), row("【30 分钟巡检】", 5), row("太早", 31), row("系统", 1, isMeta=True), "坏行"]
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", encoding="utf-8") as f:
            f.write("\n".join(rows)); f.flush()
            got = mod.wakes(f.name, now)
        self.assertEqual(dict(got), {"用户说话": 1, "主管中间等待（没有新结果）": 1, "后台完成通知": 1, "主管或别的会话来信": 1, "定时巡检": 1})

    def test_body_keeps_every_required_part(self):
        doc = (ROOT / "skill/references/supervisor.md").read_text(encoding="utf-8")
        text = mod.body(doc, "demo-ceo", "~/demo", "05:40", None)
        for part in ("进度", "提速和重排", "审查在跑的单", "第一性原理", "复盘和文档", "流程"):
            self.assertIn(f"**{part}**", text)
        for part in ("总要求：先治最大的瓶颈", "需求分析", "拆解", "抽象", "怎样算过", "05:40", "demo-ceo"):
            self.assertIn(part, text)

    def test_decision_prompt_is_whole(self):
        text = mod.decide((ROOT / "skill/references/managers.md").read_text(encoding="utf-8"))
        self.assertIn("1. **到底替用户解决什么**", text)
        self.assertIn("5. **定了就落地**", text)
        self.assertNotIn("## 主管怎么干", text)


if __name__ == "__main__":
    unittest.main()
