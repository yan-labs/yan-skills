from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPT = SKILL_DIR / "check.py"
SPEC = importlib.util.spec_from_file_location("skill_link_check", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)


class SkillLinkCheckTests(unittest.TestCase):
    def test_parent_symlink_layout_is_clean(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agents = root / ".agents" / "skills"
            agents.mkdir(parents=True)
            (agents / "demo").mkdir()
            (root / ".claude").mkdir()
            (root / ".claude" / "skills").symlink_to(agents)

            result = MODULE.audit_scope("Project", root)

            self.assertIsNotNone(result)
            self.assertEqual("parent-symlink", result.mode)
            self.assertEqual([], result.issues)

    def test_per_child_layout_reports_all_core_issue_types(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agents = root / ".agents" / "skills"
            claude = root / ".claude" / "skills"
            agents.mkdir(parents=True)
            claude.mkdir(parents=True)
            for name in ("missing", "duplicate", "broken", "wrong"):
                (agents / name).mkdir()
            (claude / "duplicate").mkdir()
            (claude / "orphan").mkdir()
            (claude / "broken").symlink_to("../../.agents/skills/nope")
            outside = root / "outside"
            outside.mkdir()
            (claude / "wrong").symlink_to(outside)

            result = MODULE.audit_scope("Project", root)
            kinds = {issue.kind for issue in result.issues}

            self.assertEqual(
                {"missing-link", "not-symlink", "orphan-in-claude", "broken-symlink", "wrong-target"},
                kinds,
            )

    def test_broken_parent_symlink_is_not_silently_clean(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".claude").mkdir()
            (root / ".claude" / "skills").symlink_to("../missing-skills")

            result = MODULE.audit_scope("Project", root)

            self.assertEqual("parent-symlink-broken", result.mode)
            self.assertEqual(["broken-symlink"], [issue.kind for issue in result.issues])

    def test_json_mode_is_machine_readable_and_nonzero_on_findings(self) -> None:
        with tempfile.TemporaryDirectory(prefix="skill link check ") as tmp:
            root = Path(tmp)
            self._skill(root / ".agents" / "skills" / "demo")

            completed = subprocess.run(
                [sys.executable, str(SCRIPT), "--project-root", str(root), "--project-only", "--json"],
                check=False,
                capture_output=True,
                text=True,
            )
            payload = json.loads(completed.stdout)

            self.assertEqual(1, completed.returncode)
            self.assertFalse(payload["ok"])
            self.assertEqual(1, payload["total_issues"])
            self.assertIn("'", payload["scopes"][0]["issues"][0]["fix"])


    def _skill(self, path: Path, name: str | None = None) -> None:
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(f"---\nname: {name or path.name}\ndescription: d\n---\n")

    def test_content_checks_flag_codex_copies_shadowing_and_bad_skills(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            global_agents = base / "home" / ".agents" / "skills"
            self._skill(global_agents / "shared")
            root = base / "proj"
            agents = root / ".agents" / "skills"
            self._skill(agents / "shared")
            self._skill(agents / "local")
            self._skill(agents / "renamed", name="other")
            (agents / "refs-only").mkdir()
            (root / ".claude").mkdir()
            (root / ".claude" / "skills").symlink_to("../.agents/skills")
            codex = root / ".codex" / "skills"
            self._skill(codex / "local")
            self._skill(codex / "codex-only")
            (codex / "gone").symlink_to("../../nowhere")
            (codex / ".system").mkdir()

            result = MODULE.audit_scope("Project", root)
            MODULE.content_checks(result, global_agents)
            found = {(issue.kind, issue.name) for issue in result.issues}

            self.assertEqual(
                {
                    ("shadows-global", "shared"),
                    ("name-mismatch", "renamed"),
                    ("no-skill-md", "refs-only"),
                    ("codex-copy", "local"),
                    ("codex-only", "codex-only"),
                    ("broken-symlink", ".codex/gone"),
                },
                found,
            )

    def test_global_link_into_project_is_not_shadowing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "proj"
            self._skill(root / ".agents" / "skills" / "tool")
            (root / ".claude").mkdir()
            (root / ".claude" / "skills").symlink_to("../.agents/skills")
            global_agents = base / "home" / ".agents" / "skills"
            global_agents.mkdir(parents=True)
            (global_agents / "tool").symlink_to(root / ".agents" / "skills" / "tool")

            result = MODULE.audit_scope("Project", root)
            MODULE.content_checks(result, global_agents)

            self.assertEqual([], result.issues)

    def test_scan_finds_nested_projects_and_skips_node_modules(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "a" / ".agents" / "skills").mkdir(parents=True)
            (base / "group" / "b" / ".claude" / "skills").mkdir(parents=True)
            (base / "a" / "node_modules" / "x" / ".agents" / "skills").mkdir(parents=True)

            roots = MODULE.find_project_roots(base)

            self.assertEqual([(base / "a").resolve(), (base / "group" / "b").resolve()], roots)


if __name__ == "__main__":
    unittest.main()
