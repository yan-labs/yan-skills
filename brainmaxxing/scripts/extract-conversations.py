#!/usr/bin/env python3
"""把 Claude Code 历史对话和派单报告导出成可分析的纯文本（已脱敏），并分批。

用法：
  extract-conversations.py --out DIR [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                           [--batches N] [--min-size BYTES]
                           [--reports DIR ...] [--max-reports N]
                           [PROJECT_DIR ...]

  PROJECT_DIR    Claude Code 对话目录（~/.claude/projects/<编码路径>/，内含 *.jsonl），可给多个
  --reports      派单报告目录（递归找 *.md），可重复；跳过 brief、换班快照和 *-assets 附件目录，
                 只取标题含结论、坑、偏差、风险、缺口、必修、教训的段落
  --max-reports  报告最多导出几份（默认 150），结论为不可放行、受阻、部分完成、需裁定的优先
  --from         只要这天及以后修改的文件；默认 30 天前
  --to           只要这天及以前修改的文件
  --batches      批次数；默认按约 20 份一批自动算，限 2 到 10 批

输出：
  DIR/NNN_<名>.txt         每个对话或报告一份（先脱敏再截断）
  DIR/batches/batch_K.txt  每批的文件名清单（相对 DIR，整个目录搬走后照样能用）

改编自 github.com/poteto/brainmaxxing（MIT）：增加多目录、派单报告、脱敏与相对清单。
"""

import argparse
import json
import os
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

KEY_NAME = (r"[A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSW(?:OR)?D|PASS|PWD|CREDENTIAL|AUTH|COOKIE|"
            r"SESSION|PRIVATE|DSN|DATABASE_URL|CONN)[A-Za-z0-9_.-]*")
SECRET_PATTERNS = [
    # 私钥：END 行可能已不在（截断、粘贴不全），没有 END 时一直遮到文本结束
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)"),
    re.compile(r"(?i)(\w+://[^:/\s@]+:)([^@\s]+)(@)"),
    re.compile(r"(?i)((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}"),
    re.compile(r"(?i)(cookie:\s*)[^\n]+"),
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"),
    re.compile(r"\b(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9]{16,}"
               r"|(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}"
               r"|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,})"),
    re.compile(r"(?i)([\"']?" + KEY_NAME + r"[\"']?\s*[:=]\s*[\"']?)[^\s\"',;}]{6,}"),
    re.compile(r"\b[A-Fa-f0-9]{40,}\b|\b[A-Za-z0-9+/]{40,}={0,2}"),
]

REPORT_SECTION = re.compile(r"结论|坑|偏差|风险|缺口|必修|不可放行|教训")
NEGATIVE_VERDICT = re.compile(r"不可放行|受阻|部分完成|需裁定")


def redact(text: str) -> str:
    for p in SECRET_PATTERNS:
        if p.groups == 3:
            text = p.sub(lambda m: m.group(1) + "[REDACTED]" + m.group(3), text)
        elif p.groups == 1:
            text = p.sub(lambda m: m.group(1) + "[REDACTED]", text)
        else:
            text = p.sub("[REDACTED]", text)
    return text


def extract_messages(fpath: Path) -> list[str]:
    """取一份 JSONL 对话里用户和助手的文字消息；先脱敏再截断。"""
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
            texts = [content] if isinstance(content, str) else [
                c["text"] for c in content
                if isinstance(c, dict) and c.get("type") == "text" and "text" in c
            ] if isinstance(content, list) else []
            for t in texts:
                clean = t.strip()
                if len(clean) <= 10:
                    continue
                if clean.startswith("<system-reminder>") and clean.endswith("</system-reminder>"):
                    continue
                t = redact(t)
                if d.get("type") == "user" and not d.get("isMeta"):
                    messages.append(f"[USER]: {t[:3000]}")
                elif d.get("type") == "assistant":
                    messages.append(f"[ASSISTANT]: {t[:800]}")
    return messages


def extract_report(fpath: Path, max_lines: int = 40) -> tuple[list[str], bool]:
    """取派单报告的标题和信号段落；没有任何信号段落时返回空。代码块里的 # 不算标题。"""
    title, out, keep, kept, fenced = None, [], False, 0, False
    with open(fpath, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.rstrip("\n")
            if line.lstrip().startswith("```"):
                fenced = not fenced
            elif not fenced and line.startswith("#"):
                if title is None and line.startswith("# "):
                    title = line
                    keep = False
                    continue
                keep, kept = bool(REPORT_SECTION.search(line)), 0
            if keep and kept < max_lines:
                out.append(line)
                kept += 1
    if not any(l.strip() and not l.startswith("#") for l in out):
        return [], False
    negative = bool(NEGATIVE_VERDICT.search("\n".join(out[:6])))
    return ([title] if title else []) + out, negative


def in_range(fpath: Path, start, end) -> bool:
    mod = datetime.fromtimestamp(fpath.stat().st_mtime).date()
    return (start is None or mod >= start) and (end is None or mod <= end)


def report_files(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.endswith("-assets") and not d.startswith(".")]
        for name in filenames:
            if name.endswith(".md") and ".brief" not in name and not name.endswith(".checkpoint.md"):
                yield Path(dirpath) / name


def main():
    parser = argparse.ArgumentParser(description="导出历史对话和派单报告供 ruminate 分析（已脱敏）。")
    parser.add_argument("project_dirs", nargs="*", type=Path, help="Claude Code 对话目录")
    parser.add_argument("--out", required=True, type=Path, help="输出目录")
    parser.add_argument("--reports", action="append", default=[], type=Path, help="派单报告目录，可重复")
    parser.add_argument("--max-reports", type=int, default=150)
    parser.add_argument("--batches", type=int, help="批次数；默认约 20 份一批，限 2 到 10")
    parser.add_argument("--from", dest="from_date", type=date.fromisoformat,
                        default=date.today() - timedelta(days=30))
    parser.add_argument("--to", dest="to_date", type=date.fromisoformat)
    parser.add_argument("--min-size", type=int, default=500)
    args = parser.parse_args()
    if not args.project_dirs and not args.reports:
        parser.error("至少给一个对话目录或 --reports 目录")
    for d in [*args.project_dirs, *args.reports]:
        if not d.is_dir():
            parser.error(f"目录不存在：{d}")
    if args.out.exists() and any(args.out.iterdir()):
        parser.error(f"输出目录不是空的，换一个或先删掉：{args.out}")

    items = []  # (mtime, name, lines)
    for d in args.project_dirs:
        for f in d.glob("*.jsonl"):
            if f.stat().st_size >= args.min_size and in_range(f, args.from_date, args.to_date):
                lines = extract_messages(f)
                if lines:
                    items.append((f.stat().st_mtime, f.stem, "\n\n".join(lines)))
    chats = len(items)

    reports = []  # (negative, mtime, name, text)
    for d in args.reports:
        for f in report_files(d):
            if not in_range(f, args.from_date, args.to_date):
                continue
            lines, negative = extract_report(f)
            if lines:
                reports.append((negative, f.stat().st_mtime, f"report_{f.parent.name}_{f.stem}",
                                redact("\n".join(lines))))
    reports.sort(key=lambda r: (r[0], r[1]), reverse=True)
    picked = reports[:args.max_reports]
    items += [(mtime, name, text) for _, mtime, name, text in picked]
    items.sort(key=lambda i: i[0], reverse=True)

    args.out.mkdir(parents=True, exist_ok=True)
    os.chmod(args.out, 0o700)
    written = []
    for _, name, text in items:
        target = args.out / f"{len(written):03d}_{name}.txt"
        target.write_text(text, encoding="utf-8")
        written.append(target.name)

    print(f"{args.from_date} 起：对话 {chats} 份；有信号的报告 {len(reports)} 份，导出 {len(picked)} 份"
          f"（上限 {args.max_reports}）；共导出 {len(written)} 份", file=sys.stderr)

    n = args.batches or min(10, max(2, -(-len(written) // 20)))
    batch_dir = args.out / "batches"
    batch_dir.mkdir(exist_ok=True)
    size = max(1, -(-len(written) // max(1, n)))
    for b in range(n):
        chunk = written[b * size:(b + 1) * size]
        if chunk:
            (batch_dir / f"batch_{b}.txt").write_text("\n".join(chunk) + "\n")
            print(f"批次 {b}：{len(chunk)} 份", file=sys.stderr)
    print(args.out)


if __name__ == "__main__":
    main()
