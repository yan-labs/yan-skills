#!/usr/bin/env python3
"""把 Claude Code 历史对话和派单报告导出成可分析的纯文本，并分批。

用法：
  extract-conversations.py --out DIR [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                           [--batches N] [--min-size BYTES] [--reports DIR ...]
                           [PROJECT_DIR ...]

  PROJECT_DIR  Claude Code 对话目录（~/.claude/projects/<编码路径>/，内含 *.jsonl），可给多个
  --reports    派单报告目录（递归找 *.md，只取「结论」「坑」「偏差/风险/缺口」「必修」等段），可重复
  --from       只要这天及以后修改的文件；默认 30 天前
  --to         只要这天及以前修改的文件
  --batches    批次数（默认 5）

输出：
  DIR/NNN_<名>.txt        每个对话或报告一份（已脱敏）
  DIR/batches/batch_K.txt  每批的文件清单

改编自 github.com/poteto/brainmaxxing（MIT）：增加多目录、派单报告与脱敏。
"""

import argparse
import json
import os
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

SECRET_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"AIza[0-9A-Za-z_\-]{30,}"),
    re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S),
    re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-]{16,}"),
    re.compile(
        r"(?i)((?:api[_-]?key|secret|token|password|passwd|authorization)[\"']?\s*[:=]\s*[\"']?)"
        r"[^\s\"',;]{8,}"
    ),
]

REPORT_SECTION = re.compile(r"结论|坑|偏差|风险|缺口|必修|不可放行|教训")


def redact(text: str) -> str:
    for pattern in SECRET_PATTERNS:
        if pattern.groups:
            text = pattern.sub(lambda m: m.group(1) + "[REDACTED]", text)
        else:
            text = pattern.sub("[REDACTED]", text)
    return text


def extract_messages(fpath: Path) -> list[str]:
    """取一份 JSONL 对话里用户和助手的文字消息。"""
    messages = []
    with open(fpath, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except (json.JSONDecodeError, ValueError):
                continue
            msg = d.get("message", {})
            if not isinstance(msg, dict):
                continue
            content = msg.get("content", "")
            texts = []
            if isinstance(content, str):
                texts.append(content)
            elif isinstance(content, list):
                texts += [c["text"] for c in content
                          if isinstance(c, dict) and c.get("type") == "text" and "text" in c]
            for t in texts:
                clean = t.strip()
                if len(clean) <= 10:
                    continue
                if clean.startswith("<system-reminder>") and clean.endswith("</system-reminder>"):
                    continue
                if d.get("type") == "user" and not d.get("isMeta"):
                    messages.append(f"[USER]: {t[:3000]}")
                elif d.get("type") == "assistant":
                    messages.append(f"[ASSISTANT]: {t[:800]}")
    return messages


def extract_report(fpath: Path, max_lines: int = 40) -> list[str]:
    """取派单报告里标题含结论、坑、偏差、风险、缺口、必修的段落。"""
    out, keep, kept = [], False, 0
    with open(fpath, encoding="utf-8", errors="replace") as f:
        for line in f:
            if line.startswith("#"):
                keep = line.startswith("# ") or bool(REPORT_SECTION.search(line))
                kept = 0
            if keep and kept < max_lines:
                out.append(line.rstrip("\n"))
                kept += 1
    return out if any(l.strip() and not l.startswith("#") for l in out) else []


def in_range(fpath: Path, start, end) -> bool:
    mod = datetime.fromtimestamp(fpath.stat().st_mtime).date()
    return (start is None or mod >= start) and (end is None or mod <= end)


def main():
    parser = argparse.ArgumentParser(description="导出历史对话和派单报告供 ruminate 分析（已脱敏）。")
    parser.add_argument("project_dirs", nargs="*", type=Path, help="Claude Code 对话目录")
    parser.add_argument("--out", required=True, type=Path, help="输出目录")
    parser.add_argument("--reports", action="append", default=[], type=Path, help="派单报告目录，可重复")
    parser.add_argument("--batches", type=int, default=5)
    parser.add_argument("--from", dest="from_date", type=date.fromisoformat,
                        default=date.today() - timedelta(days=30))
    parser.add_argument("--to", dest="to_date", type=date.fromisoformat)
    parser.add_argument("--min-size", type=int, default=500)
    args = parser.parse_args()
    if not args.project_dirs and not args.reports:
        parser.error("至少给一个对话目录或 --reports 目录")

    sources = []  # (mtime, kind, path)
    for d in args.project_dirs:
        for f in d.glob("*.jsonl"):
            if f.stat().st_size >= args.min_size and in_range(f, args.from_date, args.to_date):
                sources.append((f.stat().st_mtime, "chat", f))
    for d in args.reports:
        for f in d.rglob("*.md"):
            if ".brief" in f.name or not in_range(f, args.from_date, args.to_date):
                continue
            sources.append((f.stat().st_mtime, "report", f))
    sources.sort(key=lambda s: s[0], reverse=True)

    args.out.mkdir(parents=True, exist_ok=True)
    os.chmod(args.out, 0o700)
    written = []
    for kind, f in ((k, p) for _, k, p in sources):
        parts = extract_messages(f) if kind == "chat" else extract_report(f)
        if not parts:
            continue
        name = f.stem if kind == "chat" else f"report_{f.parent.name}_{f.stem}"
        target = args.out / f"{len(written):03d}_{name}.txt"
        target.write_text(redact("\n\n".join(parts) if kind == "chat" else "\n".join(parts)),
                          encoding="utf-8")
        written.append(target)

    chats = sum(1 for _, k, _ in sources if k == "chat")
    print(f"候选：对话 {chats} 份、报告 {len(sources) - chats} 份（{args.from_date} 起）；"
          f"有内容并导出 {len(written)} 份", file=sys.stderr)

    batch_dir = args.out / "batches"
    batch_dir.mkdir(exist_ok=True)
    size = max(1, -(-len(written) // max(1, args.batches)))
    for b in range(args.batches):
        chunk = written[b * size:(b + 1) * size]
        if chunk:
            (batch_dir / f"batch_{b}.txt").write_text("\n".join(map(str, chunk)) + "\n")
            print(f"批次 {b}：{len(chunk)} 份", file=sys.stderr)
    print(args.out)


if __name__ == "__main__":
    main()
