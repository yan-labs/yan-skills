#!/usr/bin/env python3
"""Audit skill layout: .agents/skills is the only source; .claude/skills and .codex/skills only link to it."""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import sys
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path


@dataclass
class Issue:
    kind: str
    name: str
    detail: str
    fix: str


@dataclass
class ScopeResult:
    label: str
    root: Path
    agents: Path
    claude: Path
    mode: str = ""
    issues: list[Issue] = field(default_factory=list)
    n_agents_skills: int = 0
    n_claude_entries: int = 0


def _q(path: Path) -> str:
    return shlex.quote(str(path))


def _children(path: Path) -> dict[str, Path]:
    if not path.is_dir():
        return {}
    return {
        child.name: child
        for child in path.iterdir()
        if not child.name.startswith(".")
    }


def _describe(path: Path) -> str:
    if path.is_symlink():
        target = os.readlink(path)
        suffix = " (broken)" if not path.exists() else ""
        return f"symlink -> {target}{suffix}"
    if path.is_dir():
        return "real directory"
    if path.exists():
        return "exists but not a directory"
    return "not present"


def _relative_child_target(name: str) -> str:
    return f"../../.agents/skills/{name}"


def audit_scope(label: str, root: Path) -> ScopeResult | None:
    root = root.expanduser().resolve()
    agents = root / ".agents" / "skills"
    claude = root / ".claude" / "skills"
    agents_present = agents.is_symlink() or agents.exists()
    claude_present = claude.is_symlink() or claude.exists()
    codex_present = (root / ".codex" / "skills").is_dir()
    if not agents_present and not claude_present and not codex_present:
        return None

    result = ScopeResult(label=label, root=root, agents=agents, claude=claude)

    if not agents_present:
        if claude.is_symlink() and not claude.exists():
            result.mode = "parent-symlink-broken"
            result.issues.append(Issue(
                kind="broken-symlink",
                name="<.claude/skills>",
                detail=f"{claude} -> {os.readlink(claude)} (target missing)",
                fix=(
                    f"rm {_q(claude)}\n"
                    f"  mkdir -p {_q(agents)}\n"
                    f"  ln -s {_q(agents)} {_q(claude)}"
                ),
            ))
            return result

        result.mode = "no-agents"
        claude_children = _children(claude)
        result.n_claude_entries = len(claude_children)
        for name, child in sorted(claude_children.items()):
            destination = agents / name
            result.issues.append(Issue(
                kind="orphan-in-claude",
                name=name,
                detail=f"{child} has no source under {agents}",
                fix=(
                    f"mkdir -p {_q(agents)}\n"
                    f"  mv {_q(child)} {_q(destination)}\n"
                    f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(child)}"
                ),
            ))
        return result

    agents_children = _children(agents)
    result.n_agents_skills = len(agents_children)

    if not claude_present:
        result.mode = "no-claude"
        for name in sorted(agents_children):
            mirror = claude / name
            result.issues.append(Issue(
                kind="missing-link",
                name=name,
                detail=f"{agents / name} has no counterpart in {claude}",
                fix=(
                    f"mkdir -p {_q(claude)}\n"
                    f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                ),
            ))
        return result

    if claude.is_symlink():
        try:
            resolved = claude.resolve(strict=True)
        except (FileNotFoundError, OSError):
            resolved = None
        expected = agents.resolve()
        if resolved == expected:
            result.mode = "parent-symlink"
            result.n_claude_entries = result.n_agents_skills
            return result
        kind = "broken-symlink" if resolved is None else "wrong-target"
        result.mode = f"parent-symlink-{kind}"
        detail = f"{claude} -> {os.readlink(claude)}"
        if resolved is None:
            detail += " (target missing)"
        else:
            detail += f" (resolves to {resolved}, expected {expected})"
        result.issues.append(Issue(
            kind=kind,
            name="<.claude/skills>",
            detail=detail,
            fix=f"rm {_q(claude)}\n  ln -s {_q(agents)} {_q(claude)}",
        ))
        return result

    result.mode = "per-child"
    claude_children = _children(claude)
    result.n_claude_entries = len(claude_children)

    for name in sorted(set(agents_children) | set(claude_children)):
        in_agents = name in agents_children
        in_claude = name in claude_children

        if in_agents and not in_claude:
            mirror = claude / name
            result.issues.append(Issue(
                kind="missing-link",
                name=name,
                detail=f"{agents / name} has no symlink in {claude}",
                fix=f"ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}",
            ))
            continue

        mirror = claude_children[name]

        if in_claude and not in_agents:
            if mirror.is_symlink():
                target = os.readlink(mirror)
                if not mirror.exists():
                    result.issues.append(Issue(
                        kind="broken-symlink",
                        name=name,
                        detail=f"{mirror} -> {target} (target missing, no source in .agents)",
                        fix=f"rm {_q(mirror)}",
                    ))
                else:
                    destination = agents / name
                    result.issues.append(Issue(
                        kind="wrong-target",
                        name=name,
                        detail=f"{mirror} -> {target} (no {destination} exists)",
                        fix=(
                            "# Decide whether to copy the external target into .agents:\n"
                            f"  cp -R {_q(mirror)}/ {_q(destination)}\n"
                            f"  rm {_q(mirror)}\n"
                            f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                        ),
                    ))
            else:
                destination = agents / name
                result.issues.append(Issue(
                    kind="orphan-in-claude",
                    name=name,
                    detail=f"{mirror} is a real entry but {destination} does not exist",
                    fix=(
                        f"mv {_q(mirror)} {_q(destination)}\n"
                        f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                    ),
                ))
            continue

        source = agents / name
        if mirror.is_symlink():
            target = os.readlink(mirror)
            try:
                resolved = mirror.resolve(strict=True)
            except (FileNotFoundError, OSError):
                resolved = None
            expected = source.resolve()
            if resolved is None:
                result.issues.append(Issue(
                    kind="broken-symlink",
                    name=name,
                    detail=f"{mirror} -> {target} (broken)",
                    fix=(
                        f"rm {_q(mirror)}\n"
                        f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                    ),
                ))
            elif resolved != expected:
                result.issues.append(Issue(
                    kind="wrong-target",
                    name=name,
                    detail=f"{mirror} -> {target} (resolves to {resolved}, expected {expected})",
                    fix=(
                        f"rm {_q(mirror)}\n"
                        f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                    ),
                ))
        else:
            result.issues.append(Issue(
                kind="not-symlink",
                name=name,
                detail=f"{mirror} is a real entry, duplicating {source}",
                fix=(
                    "# Inspect for divergence first, then collapse to a symlink:\n"
                    f"  diff -rq {_q(mirror)} {_q(source)}\n"
                    f"  rm -rf {_q(mirror)}\n"
                    f"  ln -s {shlex.quote(_relative_child_target(name))} {_q(mirror)}"
                ),
            ))

    return result


SKIP_DIRS = {"node_modules", ".git", "worktrees", ".worktrees", "Library", ".Trash", ".cache", "dist", "build", ".next"}


def _frontmatter_name(skill_md: Path) -> str | None:
    try:
        text = skill_md.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = re.match(r"^---\r?\n(.*?)\r?\n---", text, re.S)
    if not match:
        return None
    for line in match.group(1).splitlines():
        if line.startswith("name:"):
            return line[5:].strip().strip("'\"")
    return None


def content_checks(result: ScopeResult, global_agents: Path | None) -> None:
    """Checks beyond the .claude mirror: SKILL.md validity, .codex/skills copies, project copies of global skills."""
    agents, root = result.agents, result.root
    agents_children = _children(agents)
    for name, child in sorted(agents_children.items()):
        if child.is_symlink() and not child.exists():
            result.issues.append(Issue("broken-symlink", name, f"{child} -> {os.readlink(child)} (source missing)", f"rm {_q(child)}"))
            continue
        skill_md = child / "SKILL.md"
        if not skill_md.is_file():
            result.issues.append(Issue(
                "no-skill-md", name,
                f"{child} has no SKILL.md, so no agent loads it",
                f"# Restore SKILL.md, or remove the leftover:\n  mv {_q(child)} ~/.Trash/",
            ))
            continue
        declared = _frontmatter_name(skill_md)
        if declared is None:
            result.issues.append(Issue("bad-frontmatter", name, f"{skill_md} has no frontmatter name", "# Add ---\\nname: ...\\ndescription: ...\\n--- to SKILL.md"))
        elif declared != name:
            result.issues.append(Issue(
                "name-mismatch", name,
                f"{skill_md} declares name {declared!r}; agents list it under that name, not {name!r}",
                f"# Rename the directory or the frontmatter name so they match:\n  mv {_q(child)} {_q(agents / declared)}",
            ))
        if (global_agents is not None and not child.is_symlink() and (global_agents / name).exists()
                and not os.path.samefile(global_agents / name, child)):
            result.issues.append(Issue(
                "shadows-global", name,
                f"{child} is a project copy of global {global_agents / name}; it shadows the global version and goes stale",
                f"# If nothing project-specific is in it:\n  diff -rq {_q(child)} {_q(global_agents / name)}\n  git -C {_q(root)} rm -r .agents/skills/{shlex.quote(name)}",
            ))

    codex = root / ".codex" / "skills"
    if codex.is_symlink():
        if codex.resolve() != agents.resolve():
            result.issues.append(Issue("wrong-target", "<.codex/skills>", f"{codex} -> {os.readlink(codex)}", f"rm {_q(codex)}"))
        return
    for name, child in sorted(_children(codex).items()):
        if child.is_symlink():
            if not child.exists():
                result.issues.append(Issue("broken-symlink", f".codex/{name}", f"{child} -> {os.readlink(child)} (broken)", f"rm {_q(child)}"))
            elif name in agents_children and child.resolve() != (agents / name).resolve():
                result.issues.append(Issue("wrong-target", f".codex/{name}", f"{child} resolves to {child.resolve()}, not {agents / name}", f"rm {_q(child)}\n  ln -s {_q(agents / name)} {_q(child)}"))
            continue
        if name in agents_children:
            result.issues.append(Issue(
                "codex-copy", name,
                f"{child} is a real copy beside {agents / name}; Codex loads both and one goes stale",
                f"diff -rq {_q(child)} {_q(agents / name)}\n  mv {_q(child)} ~/.Trash/\n  ln -s {_q(agents / name)} {_q(child)}",
            ))
        else:
            result.issues.append(Issue(
                "codex-only", name,
                f"{child} exists only under .codex/skills, so Claude never sees it",
                f"mv {_q(child)} {_q(agents / name)}\n  ln -s {_q(agents / name)} {_q(child)}",
            ))


def find_project_roots(base: Path, max_depth: int = 5) -> list[Path]:
    """Every directory under base that holds .agents/skills, .claude/skills or .codex/skills."""
    roots: set[Path] = set()
    base = base.expanduser().resolve()
    for current, dirs, _files in os.walk(base):
        depth = len(Path(current).relative_to(base).parts)
        if any((Path(current) / sub / "skills").is_symlink() or (Path(current) / sub / "skills").exists() for sub in (".agents", ".claude", ".codex")):
            roots.add(Path(current).resolve())
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and depth < max_depth and not (Path(current) / d).is_symlink()]
    return sorted(roots)


def _issue_summary(issues: list[Issue]) -> str:
    counts = Counter(issue.kind for issue in issues)
    preferred = ["orphan-in-claude", "codex-copy", "shadows-global", "codex-only", "missing-link", "not-symlink",
                 "broken-symlink", "wrong-target", "no-skill-md", "name-mismatch", "bad-frontmatter"]
    ordered = [(kind, counts.pop(kind)) for kind in preferred if counts[kind]]
    ordered.extend(sorted(counts.items()))
    return ", ".join(f"{count} {kind}" for kind, count in ordered)


def print_report(results: list[ScopeResult]) -> int:
    print("Skill link check")
    print("=" * 16)
    if not results:
        print("No .agents/skills or .claude/skills found in the selected scope(s).")
        return 0

    total = 0
    for result in results:
        print(f"\n[{result.label}] {result.root}")
        print(f"  .agents/skills: {_describe(result.agents)} ({result.agents})")
        print(f"  .claude/skills: {_describe(result.claude)} ({result.claude})")
        print(f"  Mode: {result.mode}")
        if result.mode == "parent-symlink" and not result.issues:
            print(f"  OK: {result.n_agents_skills} skills consistent (parent-symlink layout).")
            continue
        if not result.issues:
            print("  OK: No issues.")
            continue
        print(f"  WARN: {len(result.issues)} issue(s): {_issue_summary(result.issues)}")
        for issue in sorted(result.issues, key=lambda item: (item.kind != "orphan-in-claude", item.kind, item.name)):
            total += 1
            print(f"\n    [{issue.kind}] {issue.name}")
            print(f"      {issue.detail}")
            print("      Suggested fix (review before running):")
            for line in issue.fix.splitlines():
                print(f"        {line}")

    print(f"\nTotal issues: {total}" if total else "\nAll selected scopes look healthy.")
    return total


def json_report(results: list[ScopeResult]) -> int:
    payload = {
        "ok": not any(result.issues for result in results),
        "total_issues": sum(len(result.issues) for result in results),
        "scopes": [],
    }
    for result in results:
        item = asdict(result)
        item["root"] = str(result.root)
        item["agents"] = str(result.agents)
        item["claude"] = str(result.claude)
        item["issue_counts"] = dict(Counter(issue.kind for issue in result.issues))
        payload["scopes"].append(item)
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload["total_issues"]


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-root", type=Path, default=Path.cwd(), help="project root to audit")
    parser.add_argument("--scan", type=Path, action="append", default=[], help="audit every project under this directory (repeatable)")
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--project-only", action="store_true", help="skip the global home scope")
    scope.add_argument("--global-only", action="store_true", help="skip the project scope")
    parser.add_argument("--json", action="store_true", help="emit stable JSON evidence")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    project_root = args.project_root.expanduser().resolve()
    home = Path.home().resolve()
    results: list[ScopeResult] = []

    global_agents = home / ".agents" / "skills"

    if args.scan:
        roots = sorted({r for base in args.scan for r in find_project_roots(base)} - {home})
    elif not args.global_only:
        roots = [project_root] if project_root != home else []
    else:
        roots = []
    for root in roots:
        project = audit_scope("Project", root)
        if project is not None:
            content_checks(project, global_agents)
            results.append(project)

    if not args.project_only and (args.global_only or args.scan or project_root != home):
        global_result = audit_scope("Global", home)
        if global_result is not None:
            content_checks(global_result, None)
            results.append(global_result)

    total = json_report(results) if args.json else print_report(results)
    return 1 if total else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
