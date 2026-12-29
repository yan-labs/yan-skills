"""Require a merged test PR before opening a production fe-api PR."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


_PR_VFL = {"-R":"repo","--repo":"repo","-B":"base","--base":"base","-b":"body","--body":"body","-F":"bfile","--body-file":"bfile","--recover":"r",**dict.fromkeys("-t --title -H --head -a --assignee -l --label -m --milestone -p --project -r --reviewer -T --template --attach".split(),"")}
_PR_BFL = {"-d":"d","--draft":"d","--undo":"u","-e":"e","--editor":"e","-w":"w","--web":"w"}
def _pr_warn(m):
    print(f"gh: {m}，跳过测试门禁放行。", file=sys.stderr)
    return 0
def _pr_norm(s):
    s = re.sub(r"\.git/?$", "", s.strip().rstrip("/"))
    m = re.match(r"^(?:https?://(?:[^/@]+@)?|ssh://(?:[^/@]+@)?|git@)?([^/:]+)[:/]([^/]+/[^/]+)$", s, re.I)
    return (m.group(2) if m.group(1).lower() == "github.com" else f"{m.group(1)}/{m.group(2)}").lower() if m else (s.lower() if s.count("/") == 1 and all(s.split("/")) else "")
def _pr_repo(arg, pos, sub):
    m = not arg and sub == "ready" and pos and re.match(r"^https?://([^/]+)/([^/]+/[^/]+)/pull/\d+", pos[0], re.I)
    if raw := (arg or (f"{m.group(1)}/{m.group(2)}" if m else os.environ.get("GH_REPO", ""))):
        return _pr_norm(raw)
    try:
        lns = subprocess.check_output(["git", "config", "--get-regexp", r"^remote\..*\.(url|gh-resolved)$"], text=True, stderr=subprocess.DEVNULL, timeout=2).splitlines()
    except (OSError, subprocess.SubprocessError):
        return ""
    urls = {k.split(".", 1)[1][:-4]: v for ln in lns for k, _, v in [ln.partition(" ")] if k.endswith(".url")}
    br = next((k.split(".", 1)[1][:-12] for ln in lns for k, _, v in [ln.partition(" ")] if k.endswith(".gh-resolved") and v == "base"), "")
    return _pr_norm(next((urls[c] for c in (br, "origin", "upstream", *(urls if len(urls) == 1 else ())) if c in urls), ""))
def pr_test_gate(real_gh, argv):
    REPO, TMAP, TR, FA = "next-space/fe-api", {"master": "test", "buildin": "test-oversea"}, {"","1","t","T","true","True","TRUE"}, {"0","f","F","false","False","FALSE"}
    cmd, pos, o, flg, it = [], [], {}, dict.fromkeys("duwer", False), iter(argv)
    for a in it:
        if a == "--":
            pos.extend(it)
            break
        if a in ("-h", "--help"):
            return None
        fl, eq, val = a.partition("=")
        if not eq and len(a) > 2 and a[0] == "-" and a[1] != "-" and a[:2] in _PR_VFL:
            fl, eq, val = a[:2], "=", a[2:]
        if fl in _PR_VFL:
            if (val := val if eq else next(it, None)) is None:
                break
            if (k := _PR_VFL[fl]) == "r":
                flg["r"] = True
            elif k:
                o[k] = val
                k in ("body", "bfile") and o.pop("bfile" if k == "body" else "body", None)
        elif fl in _PR_BFL:
            bk = _PR_BFL[fl]
            flg[bk] = True if (not eq or val in TR) else (False if val in FA else flg[bk])
        elif fl.startswith("-") and not eq and not fl.startswith("--"):
            if "h" in fl[1:]:
                return None
            for ch in "dew":
                flg[ch] |= ch in fl[1:]
        elif not fl.startswith("-"):
            (cmd if len(cmd) < 2 else pos).append(a)
    if len(cmd) < 2 or cmd[0] != "pr" or cmd[1] not in ("create", "new", "ready"):
        return None
    sub = cmd[1]
    if (sub != "ready" and flg["d"]) or (sub == "ready" and flg["u"]):
        return 0
    if not (resolved := _pr_repo(o.get("repo", ""), pos, sub)) or resolved != REPO:
        return 0 if resolved else _pr_warn("无法解析目标仓库")
    dl, env, self_num = time.monotonic() + 8.0, {**os.environ, "FLEET_GITHUB_GUARD": "0"}, None
    def run(c, e=None):
        if dl - time.monotonic() <= 0.05:
            raise subprocess.TimeoutExpired(c, 8)
        return subprocess.run(c, capture_output=True, text=True, timeout=dl - time.monotonic(), env=e)
    try:
        if sub != "ready":
            base, body, bfile = o.get("base", ""), o.get("body"), o.get("bfile")
            if not base and (cur := run(["git", "symbolic-ref", "--short", "HEAD"]).stdout.strip()):
                base = run(["git", "config", "--get", f"branch.{cur}.gh-merge-base"]).stdout.strip()
        else:
            vr = run([real_gh, "pr", "view", *pos[:1], "--json", "baseRefName,body,number"] + (["-R", REPO] if pos and not pos[0].startswith(("http://", "https://")) else []), env)
            if vr.returncode != 0:
                return _pr_warn("查 GitHub 失败")
            info = json.loads(vr.stdout)
            base, body, bfile, self_num = info.get("baseRefName") or "", info.get("body") or "", None, info.get("number")
        if not base or base not in TMAP:
            return 0 if base else _pr_warn("无法解析目标分支")
        if skip := os.environ.get("PR_SKIP_TEST_GATE", "").strip():
            try:
                lp = Path.home() / ".agent-fleet/logs/pr-test-gate.log"
                lp.parent.mkdir(parents=True, exist_ok=True)
                with lp.open("a", encoding="utf-8") as f:
                    f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}\trepo={REPO}\tcmd=pr {sub}\tbase={base}\treason={' '.join(skip.split())[:500]}\n")
            except OSError:
                pass
            return 0
        if sub != "ready":
            if flg["e"] or flg["w"] or flg["r"] or (body is None and bfile is None) or bfile == "-":
                return _pr_warn("正文来自交互/编辑器/标准输入")
            if bfile is not None:
                body = Path(bfile).read_text(encoding="utf-8", errors="replace")
        need = TMAP[base]
        refs = list(dict.fromkeys(int(m.group(1)) for m in re.finditer(r"(?:https?://github\.com/next-space/fe-api/pull/|next-space/fe-api#|(?<![A-Za-z0-9._/&-])#)(\d+)(?![0-9A-Za-z_])", body or "", re.I) if int(m.group(1)) > 0 and int(m.group(1)) != self_num))
        if refs:
            q = 'query{repository(owner:"next-space",name:"fe-api"){' + " ".join(f"p{x}:pullRequest(number:{x}){{state baseRefName}}" for x in refs[:20]) + "}}"
            gr = run([real_gh, "api", "graphql", "-f", f"query={q}"], env)
            doc = json.loads(gr.stdout)
            rdata = (doc.get("data") or {}).get("repository")
            if not isinstance(rdata, dict) or any(e.get("type") != "NOT_FOUND" for e in (doc.get("errors") or [])) or (gr.returncode != 0 and not doc.get("errors")):
                return _pr_warn("查 GitHub 失败")
            if any(isinstance(v, dict) and v.get("state") == "MERGED" and v.get("baseRefName") == need for v in rdata.values()):
                return 0
        print(f'gh: 拦下 {REPO} 指向 {base} 的正式 PR：正文未引用已合并到 {need} 的测试 PR；请先合并测试 PR 并在正文写上 #<号>（或先加 --draft），急发请带 PR_SKIP_TEST_GATE="原因" 重跑。', file=sys.stderr)
        return 64
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError):
        return _pr_warn("查 GitHub/读正文失败或超时")


if __name__ == "__main__":
    sys.exit(pr_test_gate(sys.argv[1], sys.argv[2:]) or 0)
