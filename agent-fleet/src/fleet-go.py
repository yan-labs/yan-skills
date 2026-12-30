"""组装和修订派单 brief，供 fleet-go 命令调用；执行与停止仍交给 fleet。"""
import argparse
import base64
import datetime
import errno
import fcntl
import hashlib
import difflib
import inspect
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import time
import tempfile
import unicodedata
import urllib.parse
import uuid
from codex_quota import read_credits, read_quota
import mini
import order
import worktree
import clean
import review_record
import routing
import executor_caps
import dispatch_defaults
from deploy_registration import (TEST_MERGE_BRANCHES, merge_branches_by_repo, merge_branches_by_service,
                                 registered_merge_branch,
                                 repo_slug, task_origin_repo, valid_deploy_merge_branch)
from types import SimpleNamespace

watch_store = runpy.run_path(str(Path(__file__).with_name('watch-store.py')))

gate_reject = runpy.run_path(str(Path(__file__).with_name('gate-reject.py')))
preview_recorded = False


def record_rejection(attempt, stage, category, name, error, preview=False):
    global preview_recorded
    gate_reject['record'](attempt, stage, category, name, error, preview)
    if preview:
        preview_recorded = True


def gate_rows():
    path = gate_reject['path']()
    if not path.exists():
        return []
    rows = []
    for line in path.read_text().splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def dispatch_gate(args, stage, operation, category=None):
    args.gate_stage = stage
    try:
        result = operation()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        if not isinstance(error, mini.QueueRejected):
            args.reject_recorded = True
            record_rejection(args.attempt_id, stage, getattr(error, 'category', category or stage), args.name, error, getattr(args, 'dry_run', False))
        raise
    args.gate_stage = None
    return result


BLOCKS = Path(__file__).resolve().parents[1] / 'skill/templates/blocks'
SKILL_ROOT = Path(__file__).resolve().parents[1] / 'skill'
LEGACY_RULE = "禁止单纯转发，允许分发子步骤：不能把整个任务原样甩给另一个 agent 后只回'已启动/等结果'就结束当轮；可以拆出边界清晰的子步骤交给更便宜的 agent 做，但你必须自己掌握全局、消化并验证子任务结果，最终给出真正的结论作为你的最终答案"
PRODUCTS = {'gpt': 'Codex', 'claude': 'Claude 订阅', 'claude-api': 'Claude API', 'openai': 'OpenAI',
            'grok': 'Grok', 'opencode': 'OpenCode', 'gemini': 'Gemini', 'gemini-app': 'Gemini-App', 'jev': 'JEV'}
AUTH = ['local', 'local-commit', 'readonly-web', 'deploy-test', 'deploy-prod', 'paid', 'review']
PROJECT_WRITE_AUTH = frozenset({'local', 'local-commit', 'deploy-test', 'deploy-prod'})
READONLY_AUTH = frozenset({'review', 'readonly-web'})
WRITE_DECLARATION = re.compile(
    r'^[ \t]*可写路径[ \t]*[:：][ \t]*([^\n]*(?:\n[ \t]*(?:/|~/|\$HOME/)[^\n]*)*)', re.M)
# 已弃用兼容列表：--pitfalls 块已精简不再渲染，仅保留 shared-tree 提示与参数兼容校验。
PITFALLS = ['node-proxy', 'zsh', 'pnpm-entry', 'local-preview', 'playwright-clean', 'shared-tree', 'secrets', 'fleet-bg', 'ssr-check']

EARLY_RULE = "你是这单的负责人，自己掌握全局；可以把边界清晰的子步骤交给更便宜的 agent，并消化、验证它们的结果，最终给出真正的结论作为你的最终答案。"
GUIDE_REF = 'references/operations.md'
GPT_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'persistent')
PERSISTENT_HINT = '提示：--persistent 请核对 brief 中可自动执行的 VERIFY 终点与时间预算。'


def skill_ref_path(rel, location='local'):
    """返回执行者从任意 cwd 都能直接打开的绝对路径。
    若当前运行来自已部署 runtime（~/.agents/skills/agent-fleet/<rel> 指向同一文件），
    返回稳定的 ~/.agents/skills/agent-fleet/<rel> 绝对路径；否则返回当前源码包内真实绝对路径。
    """
    source = (SKILL_ROOT / rel).resolve()
    installed = Path.home() / '.agents/skills/agent-fleet' / rel
    try:
        if installed.is_file() and installed.resolve() == source:
            target = str(installed)
        else:
            target = str(source)
    except OSError:
        target = str(source)
    return mini.remote_path(target) if location == 'mini' else target


BUILTIN_SCENES = {
    'review-panel': (
        {'description': '评审团单视角只读减法评审', 'keywords': [], 'auth': 'review', 'action': '只读',
         'acceptance': ['≤20行结论/证据/减法/硬伤']},
        '只读核对 diff/报告，严守减法原则，砍过度设计，仅报上线即崩硬伤。输出 ≤20 行：`## 结论` 首行「完成」+建议（继续/收窄/改方案/停单重派）、证据 1–3 条、减法 ≤3 条、硬伤警告。',
    ),
    'snapshot-patrol': (
        {'description': '对齐主要方向、清点后台、逐条复盘用户对话和清授权卡点', 'keywords': [], 'auth': 'review', 'action': '只读',
         'acceptance': ['后台清点与对话复盘都有可查证的记录', '每张需行动的派单有处置结果或下一步']},
        '1. **对齐主要方向。** 逐个过状态文件 `## 方向锚` 段的「主要方向」，没人做又没有真约束的当场派单。\n'
        '2. **清点后台。** 定时任务和子代理用派单方给的清单（执行者自己能查才查）。派单先跑 `fleet ls`，查全部会话、全部执行者的归属、执行与处置状态、未答提问、待验收、待认领和陈旧任务。用 `fleet asks --pending --line <业务线> --older-than 15m` 核本线。跑 `fleet overtime`，满 60 分钟的本轮换班，满 45 分钟的提醒收口。按运维细则当场处置自己的单，唤醒他人的停滞单，逐张认领待认领单或在单上留言说明不能接手的原因。卡死、没必要、能整合、能提前的判据和记录格式见运维细则「15 分钟巡检」。核日志、挂起原因和进度，为需行动的单留决定与证据。\n'
        '3. **复盘对话。** 按上次巡检位置逐条核对本会话连发的每条用户消息，找答复、派单回执或交班条目，补处理遗漏，复查更早的承诺和待办。另派执行者时使用派单方授权提供的消息范围和承诺清单，或由派单方完成复盘并提供记录。写「主要方向」「后台清点」「对话复盘」「授权排查」四行，列用户消息总数、已处理、补处理、未完成、补过的旧承诺及消息位置。缺一步或缺完整记录即未完成。\n'
        '4. **清授权卡点。** 列出所有在等授权、确认、裁定或用户答复的事，逐条对照用户原话和常设授权。已授权的标「主会话自己定」并写依据，真要用户本人做的单列，同一卡点两轮没动的置顶。判据见「巡检与监听」的「巡检」。\n'
        '执行动作须有正文授权。只读执行者核对与报告，需写入、停单、插话或清理的动作交获授权的派单方。正文授权时可追加一行状态至 `.agent-fleet/patrol-status.md`。\n'
        '## 巡检自己的许愿目标\n停滞处理 ≤15m、空等趋近 0、没有实际工作超过 1 小时仍未换班的会话、对照每条线的许愿目标核基线与前后实测。\n'
        '## 自己处理和必须升级的\n正文授权内处理停滞催办与清理；必须升级，不自己拍板：未答 `[CHALLENGE]`、目标或授权变更交主会话。状态追加 `.agent-fleet/patrol-status.md`（需正文授权），回复以「需要裁定：」或「无需裁定：」开头。',
    ),
}


def block(name, values=None):
    text = (BLOCKS / (name + '.md')).read_text().strip()
    for key, value in (values or {}).items():
        text = text.replace('{' + key + '}', value)
    return text


AMBITION_FENCE = re.compile(r'^[ \t]*(```|~~~)')
AMBITION_TOP_HEADING = re.compile(r'^#{1,2} ')


def ambition_lines(text):
    return [re.sub(r'[ \t]+$', '', line) for line in re.split(r'\r\n?|\n', text)]


def has_ambition_module(text, template):
    """完整的许愿块判定，与 src/shortcuts.mjs 的 hasAmbitionModule 同一定义（共用 test/fixtures/ambition-module-cases.json）：
    以模板首行标题为锚，同一节（到下一个一、二级标题为止）含模板其余全部非空行；代码围栏内的引用、行内提到标题、残片都不算。"""
    heading, *rest = [line for line in ambition_lines(template) if line]
    required = set(rest)
    fenced = inside = False
    found = set()
    for line in ambition_lines(text):
        if AMBITION_FENCE.match(line):
            fenced = not fenced
            continue
        if fenced:
            continue
        if line == heading:
            inside, found = True, set()
        elif AMBITION_TOP_HEADING.match(line):
            inside = False
        elif inside and line in required:
            found.add(line)
        if inside and found == required:
            return True
    return False


PREFLOW_STEPS = (
    ('需求分析', '需求分析（受益人与真实回报）', re.compile(r'需求分析')),
    ('拆解', '拆解', re.compile(r'拆解')),
    ('抽象', '抽象（根因）', re.compile(r'抽象')),
    ('许愿目标', '许愿目标（倍数/量法/基线）', re.compile(r'许愿(?:目标|放大)|^(?:\d+[.、]\s*)?\**许愿(?:$|[\s：:（(＊*])')),
)


VERIFY_SECTION = re.compile(r'完成标准|验证|VERIFY|验收', re.I)
VERIFY_COMMAND = re.compile(
    r'\b(?:pnpm|npm|yarn|node|python3?|pytest|go|cargo|git|curl|make|fleet(?:-go)?|EXPLAIN)\s+\S+', re.I)
VERIFY_ASSERTION = re.compile(
    r'\bassert\w*\s*\(\s*\S|退出(?:码)?\s*(?:[0-9]|非零)'
    r'|(?:必须|应|预期)(?:等于|包含|返回|拦截|拒绝|失败)\s*[^\s。；，、]|\d{3}\b', re.I)
VERIFY_NEGATIVE = re.compile(
    r'必须失败|(?:应|预期|必须)(?:拦截|拒绝|失败)|非零|non.?zero|must fail|rejects', re.I)


def inspect_preflow(text, *, require_verify=False):
    """检测派单方正文是否具备必走四步（需求分析、拆解、抽象、许愿目标）；忽略代码围栏与空标题。"""
    lines = str(text or '').splitlines()
    fenced = False
    headings = []
    for idx, raw in enumerate(lines):
        stripped = raw.strip()
        if re.match(r'^(?:```|~~~)', stripped):
            fenced = not fenced
            continue
        if fenced:
            continue
        m = re.match(r'^(#{1,6})[ \t]+(.+?)[ \t]*#*$', stripped)
        if m:
            headings.append((idx, len(m.group(1)), m.group(2).strip()))
    present_set = set()
    verify_present = False
    for pos, (start_idx, level, title) in enumerate(headings):
        end_idx = len(lines)
        for next_idx, next_level, _ in headings[pos + 1:]:
            if next_level <= level:
                end_idx = next_idx
                break
        inner_fenced = False
        has_content = False
        verification_lines = []
        for raw in lines[start_idx + 1:end_idx]:
            line = raw.strip()
            if re.match(r'^(?:```|~~~)', line):
                inner_fenced = not inner_fenced
                continue
            if not line or re.match(r'^#{1,6}[ \t]+', line):
                continue
            has_content = True
            if not inner_fenced or VERIFY_COMMAND.search(line) or VERIFY_ASSERTION.search(line):
                verification_lines.append(line)
        if VERIFY_SECTION.search(title):
            verification = '\n'.join(verification_lines)
            verify_present |= bool(
                (VERIFY_COMMAND.search(verification) or VERIFY_ASSERTION.search(verification))
                and VERIFY_NEGATIVE.search(verification)
            )
        if not has_content:
            continue
        for key, _, pattern in PREFLOW_STEPS:
            if pattern.search(title):
                present_set.add(key)
    present = [key for key, _, _ in PREFLOW_STEPS if key in present_set]
    missing = [key for key, _, _ in PREFLOW_STEPS if key not in present_set]
    return {
        'status': 'ok' if not missing else 'missing',
        'label': '前置流程：全' if not missing else '前置流程：缺',
        'present': present,
        'missing': missing,
        'verify_missing': require_verify and not verify_present,
    }


def verify_hint_required(action, auth):
    return bool(set(parse_actions(action)) & {'实现', '改代码', '本地提交', '部署', '发布'}) or bool(
        set(auth) & {'local-commit', 'deploy-test', 'deploy-prod'} and not is_readonly_action(action))


def format_preflow_checklist(info):
    present = set(info.get('present') or ())
    rows = ['前置四步清单（缺项不拦截，记入台账）：']
    for idx, (key, desc, _) in enumerate(PREFLOW_STEPS, 1):
        mark = '✓' if key in present else '✗'
        rows.append(f'  [{mark}] {idx}. {desc}')
    return '\n'.join(rows)


def format_preflow_hint(info):
    missing = info.get('missing') or []
    if not missing:
        return ''
    return f'提示：brief 缺前置流程（{"、".join(missing)}），已记台账「前置流程：缺」；不拦截继续派发。'


def normalize_auth_list(auth, notify=False):
    ordered = list(dict.fromkeys(a for a in auth if a))
    if 'deploy-prod' in ordered:
        if 'deploy-test' in ordered and notify:
            print('提示：deploy-prod 已覆盖 TEST 发布，自动按 deploy-prod 生成授权块。', file=sys.stderr)
        ordered = [a for a in ordered if a not in ('local', 'local-commit', 'deploy-test')]
    elif 'deploy-test' in ordered:
        # 两档部署授权都已包含本地编辑与提交；不再叠 local 系的块，免得出现「部署未另授权则不做」的冲突句。
        ordered = [a for a in ordered if a not in ('local', 'local-commit')]
    elif 'local-commit' in ordered:
        ordered = [a for a in ordered if a != 'local']
    return ordered


def is_readonly_action(action):
    """正向动作仅有只读时返回 True（空动作或含写/提交/推送/部署/付费等均返回 False；「不推送」这类否定项不算写动作）。"""
    return positive_actions(action) == ['只读']


GRANTS_VERSION = 1
PUSH_NOTE = '允许动作行要求的分支推送。'
FEATURE_PUSH_NOTE = '推送范围：只推本单功能分支并开 PR，不合并、不推环境分支。'


def authorization_facts(auth, *, review=False, action='', deploy_target=None, notify=False):
    """授权的唯一解析入口：把授权档、动作和部署目标一次算成结构化事实（存进元数据 grants）。
    正文渲染、重派刷新、amend 与续做器都只读这份事实，不再对自然语言正文做子串或正则匹配。"""
    acts = positive_actions(action)
    readonly_mode = bool(review) or acts == ['只读']
    normalized = normalize_auth_list(auth or [], notify=(notify and not readonly_mode))
    if readonly_mode:
        effective = [a for a in normalized if a in READONLY_AUTH] or ['review']
    else:
        effective = normalized
    can_write = any(a in PROJECT_WRITE_AUTH for a in effective)
    deploy_prod = 'deploy-prod' in effective
    deploy_test = deploy_prod or 'deploy-test' in effective
    return {
        'version': GRANTS_VERSION,
        'auth': list(effective),
        'actions': acts,
        'project_write': can_write,
        'commit': deploy_test or 'local-commit' in effective,
        # 推送只认两种明确许可：部署档自带推功能分支；local-commit 且正向动作含「推送」。
        'push': deploy_test or ('local-commit' in effective and '推送' in acts),
        'deploy_test': deploy_test,
        'deploy_prod': deploy_prod,
        'paid': 'paid' in effective,
        'deploy_target': deploy_target if deploy_tier(effective) else None,
    }


def effective_authorization(auth, *, review=False, action='', deploy_target=None, notify=False):
    """单一真源：同时计算有效授权、是否允许项目写入与有效部署目标（authorization_facts 的三元组视图）。"""
    facts = authorization_facts(auth, review=review, action=action, deploy_target=deploy_target, notify=notify)
    return facts['auth'], facts['project_write'], facts['deploy_target']


def store_grants(meta, action=None, *, review=None):
    """按元数据里已生效的授权、动作、部署目标与写入范围重算 grants 并写回 meta（新建、重派、修订三处共用）。"""
    action_text = effective_meta_action(meta) if action is None else action
    review_flag = bool(meta.get('review')) if review is None else bool(review)
    facts = authorization_facts(meta.get('auth') or [], review=review_flag,
                                action=action_text, deploy_target=meta.get('deploy_target'))
    if meta.get('neon_autocompact'):
        if meta.get('model') != 'apily-neon' or meta.get('bulk') or not meta.get('report'):
            raise ValueError('--neon-autocompact 仅用于有报告路径的单张 apily-neon 单')
        parts = re.split(r'\s*[/、,，;；]\s*', action_text.strip())
        safe = {'只读', '改代码', '本地提交', '推送', '推功能分支', '推送功能分支'}
        if (not parts or any(part not in safe for part in parts)
                or (set(meta.get('auth') or []) | set(meta.get('configured_auth') or [])) - {'review', 'readonly-web', 'local', 'local-commit'}):
            raise ValueError('仅可为明确的只读、本地代码、提交或功能分支推送开启自动压缩')
        facts['neon_safe_action'] = action_text
    facts.update(grant_scope(meta, facts['project_write']))
    # 版本号随事实变化递增：执行器每轮按最新版本判定，修订时正文与 grants 一起换代。
    prev = meta.get('grants') if isinstance(meta.get('grants'), dict) else {}
    prev_rev = prev.get('rev') if isinstance(prev.get('rev'), int) else 0
    same = prev and {k: v for k, v in prev.items() if k != 'rev'} == facts
    facts['rev'] = prev_rev if same and prev_rev else prev_rev + 1
    meta['grants'] = facts
    return facts


def grant_scope(meta, project_write):
    """grants 的仓库与写入范围；建工作树时 rewrite_worktree 先把 meta 的路径映射到工作树，再用本函数重算，保证授权范围与正文一致。"""
    obj = meta.get('object') or {}
    if not project_write:
        return {'writes': [], 'repo': ''}
    return {'writes': list(dict.fromkeys([*(meta.get('writes') or []), *(obj.get('writes') or [])])),
            'repo': obj.get('repo') or ''}


def meta_grants(meta):
    """读元数据里的结构化授权；旧任务没有 grants 时按元数据字段（不读正文）现算一份。"""
    grants = meta.get('grants')
    if isinstance(grants, dict) and grants.get('version') == GRANTS_VERSION:
        return grants
    return authorization_facts(meta.get('auth') or [], review=bool(meta.get('review')),
                               action=effective_meta_action(meta), deploy_target=meta.get('deploy_target'))


def allows_project_writes(auth, *, review=False, action=''):
    """有效授权是否包含项目/仓库写入权；review、readonly-web、单独 paid、--review 或动作仅只读均不含项目写权。"""
    return effective_authorization(auth, review=review, action=action)[1]


def strip_entry_writes(text):
    """从 ## 入口 节移除 可写路径 声明；若移除后 ## 入口 为空则移除该空节。"""
    def rewrite(match):
        body = WRITE_DECLARATION.sub('', match.group(1))
        body = re.sub(r'\n{3,}', '\n\n', body).strip()
        if not body:
            return ''
        tail = '\n\n' if match.group(0).endswith('\n\n') else '\n'
        return '## 入口\n' + body + tail
    updated = re.sub(r'^## 入口[ \t]*\n([\s\S]*?)(?=^## |\Z)', rewrite, text, count=1, flags=re.M)
    return re.sub(r'\n{3,}', '\n\n', updated)


TOOL_SCOPE_RE = re.compile(
    r'^## 允许范围[ \t]*\n允许写[ \t]*[:：][^\n]*\n[\s\S]*?(?=^## |^另行授权事项[ \t]*[:：]|\Z)',
    re.M,
)
TOOL_SUFFIX_START_RE = re.compile(
    r'^## (?:开工前先看|产物要求|允许范围|验收与报告)[ \t]*$|^另行授权事项[ \t]*[:：]',
    re.M,
)
LEGACY_AUTH_HEAD_RE = re.compile(r'^## 授权(?:覆盖|与边界)[ \t]*\n', re.M)
LEGACY_AUTH_BLOCK_RE = re.compile(
    r'(^## 授权(?:覆盖|与边界)[ \t]*\n).*?(?=\n动作[ \t]*[:：]|\n## |\Z)',
    re.M | re.S,
)


def find_body_span(text, meta):
    """在 brief 中定位 meta['body_text'] 对应的精确起止位置；缺失或不唯一返回 None。"""
    old = meta.get('body_text')
    if not old:
        return None
    if text.count(old) == 1:
        start = text.index(old)
        return start, start + len(old)
    candidates = []
    pos = 0
    while True:
        idx = text.find(old, pos)
        if idx < 0:
            break
        before = text[:idx]
        after = text[idx + len(old):]
        standalone_before = idx == 0 or before.endswith('\n\n')
        standalone_after = after == '' or after == '\n' or after.startswith('\n\n')
        if standalone_before and standalone_after:
            candidates.append((idx, idx + len(old)))
        pos = idx + 1
    return candidates[0] if len(candidates) == 1 else None


def replace_body_span(text, body_span, new_body):
    """用 new_body（已 strip）替换 brief 中的正文区间，保持前后空行整洁。"""
    start, end = body_span
    prefix, suffix = text[:start], text[end:]
    if new_body:
        return prefix + new_body + suffix
    if suffix.strip():
        return prefix.rstrip('\n') + '\n\n' + suffix.lstrip('\n')
    return prefix.rstrip('\n') + '\n'


def insert_entry_when_body_empty(text, entry_text):
    """当正文曾仅含自动入口并在只读收窄时清空、恢复可写后需插回 ## 入口 时，插在工具后缀之前。"""
    entry_text = entry_text.strip()
    if not entry_text:
        return text
    m = TOOL_SUFFIX_START_RE.search(text)
    if m:
        before = text[:m.start()].rstrip('\n')
        after = text[m.start():]
        return before + '\n\n' + entry_text + '\n\n' + after
    return text.rstrip('\n') + '\n\n' + entry_text + '\n'


def rewrite_tool_scope_section(text, *, body_span, report, checkpoint, name, writes=()):
    """只更新工具生成的 ## 允许范围（位于正文之后且以「允许写：」开头），绝不碰正文自带同名标题。"""
    allowed = list(dict.fromkeys(p for p in (report, checkpoint, f'/tmp/{name}/', *writes) if p))
    start_from = body_span[1] if body_span else 0
    matches = list(TOOL_SCOPE_RE.finditer(text, start_from))
    if not matches:
        if writes:
            return text.rstrip() + '\n\n## 允许范围\n允许写：\n' + ''.join(f'- {p}\n' for p in allowed)
        return text
    m = matches[-1]
    section = m.group(0)
    readonly_match = re.search(r'^只读[ \t]*[:：][\s\S]*', section, re.M)
    lines = ['## 允许范围', '允许写：', *('- ' + p for p in allowed)]
    if readonly_match:
        lines.append(readonly_match.group(0).rstrip())
    tail = '\n\n' if section.endswith('\n\n') else '\n'
    return text[:m.start()] + '\n'.join(lines) + tail + text[m.end():]


def replace_tool_auth_section(text, *, body_span, compact_block, effective_auth, values, target, project):
    """只替换工具生成区域的授权块（位于正文之前），绝不误改正文自带的同名「## 授权与边界」。"""
    limit = body_span[0] if body_span else len(text)
    prefix, rest = text[:limit], text[limit:]
    current = MACHINE_CURRENT_SECTION.search(prefix)
    search_start = current.end() if current else 0
    legacy_m = LEGACY_AUTH_HEAD_RE.search(prefix, search_start)
    compact_m = COMPACT_AUTH_RE.search(prefix, search_start)
    if legacy_m and (not compact_m or legacy_m.start() < compact_m.start()):
        rendered_auth = '\n'.join(auth_block(a, values) for a in effective_auth)
        target_note = deploy_target_note(target, project)
        block_m = LEGACY_AUTH_BLOCK_RE.search(prefix, legacy_m.start())
        if block_m:
            label = ('授权块：' + ','.join(effective_auth) + '\n') if not strict_dispatch() else ''
            push_line = ('\n' + values['PUSH_NOTE']) if values.get('PUSH_NOTE') else ''
            replacement = block_m.group(1) + label + rendered_auth + push_line + target_note + '\n'
            prefix = prefix[:block_m.start()] + replacement + prefix[block_m.end():]
    elif compact_m:
        prefix = prefix[:compact_m.start()] + compact_block + prefix[compact_m.end():]
    return prefix + rest


def normalize_action_value(value):
    """规范化动作值，返回不含「动作: 」前缀的字符串。"""
    text = str(value or '').strip()
    if not text:
        return ''
    line = normalize_actions('动作: ' + text)
    return line[len('动作: '):].strip() if line.startswith('动作: ') else text


def effective_meta_action(meta):
    """从元数据读取最近有效动作（显式修订优先，其次 last_action，再兼容旧 actions 列表）。"""
    amended = normalize_action_value(meta.get('amended_action'))
    if amended:
        return amended
    last = normalize_action_value(meta.get('last_action'))
    if last:
        return last
    actions = meta.get('actions') or []
    return normalize_action_value(' / '.join(str(a).strip() for a in actions if str(a).strip()))


def strip_body_action_line(body):
    """移除正文里首条独立的「动作: ...」行（由工具外层承载权威动作时避免冲突或重复）。"""
    updated = re.sub(r'^动作[ \t]*[:：][^\n]*(?:\n|$)', '', body, count=1, flags=re.M)
    return re.sub(r'\n{3,}', '\n\n', updated).strip()


def set_tool_action_line(text, meta, action_text, *, strip_body=True):
    """在工具外层区（正文之前、当前有效口径之后）写入或更新「动作: ...」行；
    若正文里残留独立动作行则一并剥离并同步 meta['body_text']，避免双动作行冲突。"""
    action_text = normalize_action_value(action_text)
    if not action_text:
        return text
    body_span = find_body_span(text, meta)
    if strip_body and body_span:
        body_slice = text[body_span[0]:body_span[1]]
        if re.search(r'^动作[ \t]*[:：]', body_slice, re.M):
            stripped = strip_body_action_line(body_slice)
            if stripped:
                text = replace_body_span(text, body_span, stripped)
                meta['body_text'] = stripped
            else:
                replaced = '动作: ' + action_text
                text = replace_body_span(text, body_span, replaced)
                meta['body_text'] = replaced
            body_span = find_body_span(text, meta)
    limit = body_span[0] if body_span else len(text)
    prefix, rest = text[:limit], text[limit:]
    current = MACHINE_CURRENT_SECTION.search(prefix)
    search_start = current.end() if current else 0
    action_m = re.search(r'^动作[ \t]*[:：].*$', prefix[search_start:], re.M)
    if action_m:
        start = search_start + action_m.start()
        end = search_start + action_m.end()
        prefix = prefix[:start] + '动作: ' + action_text + prefix[end:]
    else:
        legacy_m = LEGACY_AUTH_HEAD_RE.search(prefix, search_start)
        compact_m = COMPACT_AUTH_RE.search(prefix, search_start)
        if legacy_m and (not compact_m or legacy_m.start() < compact_m.start()):
            prefix = prefix[:legacy_m.start()] + '动作: ' + action_text + '\n\n' + prefix[legacy_m.start():]
        elif compact_m:
            after = prefix[compact_m.end():]
            if after.startswith('\n\n'):
                prefix = prefix[:compact_m.end()] + '\n\n动作: ' + action_text + after
            elif after.startswith('\n'):
                prefix = prefix[:compact_m.end()] + '\n\n动作: ' + action_text + '\n' + after
            else:
                prefix = prefix[:compact_m.end()] + '\n\n动作: ' + action_text + '\n\n' + after
        elif re.search(r'^REPORT:[^\n]*\n', prefix, re.M):
            prefix = re.sub(r'(^REPORT:[^\n]*\n)', lambda m: m.group(1) + '动作: ' + action_text + '\n', prefix, count=1, flags=re.M)
        else:
            prefix = '动作: ' + action_text + '\n\n' + prefix
    return prefix + rest


def remove_tool_action_line(text, meta):
    """移除工具外层区（正文之前、当前有效口径之后）因正文省略动作行而临时补写的「动作: ...」行。"""
    body_span = find_body_span(text, meta)
    limit = body_span[0] if body_span else len(text)
    prefix, rest = text[:limit], text[limit:]
    current = MACHINE_CURRENT_SECTION.search(prefix)
    search_start = current.end() if current else 0
    action_m = re.search(r'(?:\n\n|\n)?^动作[ \t]*[:：][^\n]*\n?', prefix[search_start:], re.M)
    if not action_m:
        return text
    start = search_start + action_m.start()
    end = search_start + action_m.end()
    before = prefix[:start].rstrip('\n')
    after = prefix[end:].lstrip('\n')
    sep = '\n\n' if (before and (after or rest.lstrip('\n'))) else ('\n' if before else '')
    prefix = (before + sep + after) if after else (before + sep)
    return prefix + rest


def sync_meta_action(meta, text, action_text):
    """同步元数据中的最近有效动作、actions 列表与 temporary_cwd。"""
    normalized = normalize_action_value(action_text)
    if not normalized:
        return
    meta['last_action'] = normalized
    meta['actions'] = parse_actions(normalized)
    meta['temporary_cwd'] = repository_free(text, set(meta['actions'])) and not entry_repo(text) and not meta.get('explicit_project')


def sync_entry_writes(body, auth, writes, project, report, *, review=False, action='', strict=False):
    """新建与重派刷新共用的入口可写路径同步：仅在有效授权允许项目写时填充，否则不填充且移除残留可写路径。"""
    if allows_project_writes(auth, review=review, action=action):
        if not strict:
            return fill_entry_writes(body, action, writes, project, report)
        return body
    return strip_entry_writes(body)


def sync_brief_writes_and_scope(text, meta, *, can_write, effective_action, report, checkpoint, name,
                                configured_writes, configured_entry_writes):
    """统一同步正文入口可写路径、工具允许范围段、body_text 快照及元数据中的可写路径。"""
    body_span = find_body_span(text, meta)
    if not can_write:
        old_writes = set(meta.get('writes') or [])
        if body_span:
            body_slice = text[body_span[0]:body_span[1]]
            new_body = strip_entry_writes(body_slice).strip()
            if new_body != body_slice:
                text = replace_body_span(text, body_span, new_body)
                meta['body_text'] = new_body
                body_span = find_body_span(text, meta)
        else:
            text = strip_entry_writes(text)
            if meta.get('body_text'):
                meta['body_text'] = strip_entry_writes(meta['body_text']).strip()
        text = rewrite_tool_scope_section(
            text, body_span=body_span, report=report, checkpoint=checkpoint, name=name, writes=(),
        )
        meta['writes'] = []
        if meta.get('parameterPaths'):
            meta['parameterPaths'] = [p for p in meta['parameterPaths'] if p not in old_writes]
        if meta.get('object'):
            meta['object']['writes'] = []
            text = re.sub(r'^对象: .*$', lambda _: '对象: ' + json.dumps(meta['object'], ensure_ascii=False), text, count=1, flags=re.M)
        entry_source = text[body_span[0]:body_span[1]] if body_span else text
        meta['paths'] = list(dict.fromkeys([*meta.get('parameterPaths', []), *entry_paths(entry_source)]))
        return text

    restored_writes = list(configured_writes)
    entry_cap = list(configured_entry_writes) or list(configured_writes)
    if body_span:
        body_slice = text[body_span[0]:body_span[1]]
        if entry_cap and not entry_write_paths(body_slice):
            new_body = fill_entry_writes(body_slice, effective_action, entry_cap, meta.get('project'), report).strip()
            if new_body != body_slice:
                text = replace_body_span(text, body_span, new_body)
                meta['body_text'] = new_body
                body_span = find_body_span(text, meta)
    elif entry_cap and meta.get('body_text') == '':
        new_body = fill_entry_writes('', effective_action, entry_cap, meta.get('project'), report).strip()
        if new_body:
            text = insert_entry_when_body_empty(text, new_body)
            meta['body_text'] = new_body
            body_span = find_body_span(text, meta)
    text = rewrite_tool_scope_section(
        text, body_span=body_span, report=report, checkpoint=checkpoint, name=name, writes=restored_writes,
    )
    meta['writes'] = restored_writes
    if restored_writes:
        meta['parameterPaths'] = list(dict.fromkeys([*(meta.get('parameterPaths') or []), *restored_writes]))
    entry_source = text[body_span[0]:body_span[1]] if body_span else text
    cur_entry_writes = entry_write_paths(entry_source)
    if meta.get('object'):
        effective_obj_writes = [p for p in report_writes([*restored_writes, *cur_entry_writes], report) if p != report]
        meta['object']['writes'] = effective_obj_writes
        text = re.sub(r'^对象: .*$', lambda _: '对象: ' + json.dumps(meta['object'], ensure_ascii=False), text, count=1, flags=re.M)
    meta['paths'] = list(dict.fromkeys([*(meta.get('parameterPaths') or []), *entry_paths(entry_source)]))
    return text


COMPACT_AUTH_RE = re.compile(
    r'^(?:授权块：[^\n]*|(?:只读|只读联网|本地开发|测试环境部署|发布全流程|付费验证)授权（`[^`]+`[^\n]*)'
    r'(?:\n(?!\n|## |动作[ \t]*[:：]|对象[ \t]*[:：]|REPORT[ \t]*[:：]|归类：)[^\n]*)*'
    r'(?:\n\n部署目标:[^\n]*(?:\n（本单唯一的部署目标[^\n]*)?)?',
    re.M,
)


def auth_block(name, values=None):
    vals = dict(values or {})
    task = vals.get('NAME', '')
    merge_branch = vals.get('MERGE_BRANCH', '')
    has_project_write = vals.get('HAS_PROJECT_WRITE', False)
    ro_targets = '本单报告、换班检查点与临时目录'
    if name in READONLY_AUTH:
        return f'只读授权（`{name}`）：可联网、测试、读取授权数据，仅可写{ro_targets}。禁 git 写入、部署、付费及远程写入。'
    if name == 'local':
        return (
            '本地开发授权（`local`）：可按正文在指定设备与工作区编辑、构建和预览。'
            '本单不做 git 提交、推送、部署、线上写入或付费。'
        )
    if name == 'local-commit':
        return (
            '本地开发授权（`local-commit`）：按正文在指定设备与工作区编辑、构建、预览，可在授权分支本地提交并报告哈希。'
            '推送、合入环境分支、部署、线上写入和付费须另有授权。'
        )
    if name == 'deploy-test':
        base = ('测试环境部署授权（`deploy-test`）：可编辑、提交、推功能分支。仅部署登记目标并回读，'
                '用受管 TEST 身份和数据，可编辑保存。禁生产、预发及直接推环境分支。')
        if os.environ.get('FLEET_TRIAGE_DISPATCH') == '1':
            return base + '独立只读复核和测试放行后，用 fleet-go triage-pr merge 执行 squash 合并，再走项目既有测试流水线。'
        if merge_branch:
            return (base + f'仅可向 `{merge_branch}` 开 PR，用 `fleet-go merge-test-pr {task} <PR> --head <完整SHA>`'
                    f'合并后走团队流水线发分支头（子模块加 `--repo <owner/repo>`），禁直发及直接 `gh pr merge`。')
        return base + '禁合入环境分支或覆盖共享 TEST 他人版本。共享 TEST 仅按合测试分支并走流水线发布。'
    if name == 'deploy-prod':
        if os.environ.get('FLEET_TRIAGE_DISPATCH') == '1':
            return ('告警生产发布授权（`deploy-prod`）：限登记目标，允许代码 PR、独立只读复核、测试、'
                    '经 fleet-go triage-pr merge 执行 squash 合并、走项目既有流水线发布和恢复回读。'
                    '禁止直接改写、删除生产数据、清表、库结构迁移、付费和触碰密钥。')
        return (
            '发布全流程授权（`deploy-prod`）：限正文，推分支开 PR 合并走流水线。'
            '开关、受控数据回读，禁迁移。止损见同目录 dispatch-discipline.md。'
        )
    if name == 'paid':
        base = '付费验证授权（`paid`）：允许当前目标必需的付费调用或验证（优先复用已有结果，失败先查因再换策），严守正文预算上限；不含充值、购买订阅或变更套餐。'
        if has_project_write:
            return base
        return base + f'单独 `paid` 不授项目写权，项目文件保持原样，仅可写{ro_targets}。'
    raise ValueError('未知授权块：' + name)


def brief_rule_line(name='', *, orchestrator=False, is_review=False,
                    readonly_review_hint=False, worktree_note='', shared_tree=False, location='local'):
    role = '可派子步骤并负责验收' if orchestrator else '禁转派'
    if os.environ.get('FLEET_TRIAGE_DISPATCH') == '1' and not is_review:
        role = '只允许通过 fleet-go triage-pr review 启动独立只读复核'
    parts = [f'{role}，用户无法动手。']
    if is_review:
        parts.append('## 结论：可放行 / 不可放行（注明必修数）。')
    elif readonly_review_hint:
        parts.append('正式复核结论用可放行 / 不可放行。')
    if shared_tree:
        parts.append('改前 git status。')
    if worktree_note:
        parts.append(worktree_note + '。')
    tmp_dir = f'/tmp/{name}/' if name else '/tmp/<单名>/'
    parts.append(f'限用 {tmp_dir}。')
    parts.append(f'先读 {skill_ref_path(GUIDE_REF, location)}。')
    return ''.join(parts)


def render_auth_section(auth, *, name, report, checkpoint, project=None, deploy_target=None,
                        action='', orchestrator=False, is_review=False, review_readonly=None,
                        worktree_note='', shared_tree=False, location='local', inferred_push=False):
    review_flag = is_review if review_readonly is None else review_readonly
    facts = authorization_facts(auth, review=review_flag, action=action, deploy_target=deploy_target)
    effective_auth, has_project_write, effective_target = facts['auth'], facts['project_write'], facts['deploy_target']
    values = {
        'NAME': name,
        'REPORT': report,
        'CHECKPOINT': checkpoint,
        'MERGE_BRANCH': deploy_merge_branch(effective_target, project),
        'HAS_PROJECT_WRITE': has_project_write,
        'LOCATION': location,
    }
    auth_rendered = [auth_block(a, values) for a in effective_auth]
    auth_joined = '\n'.join(auth_rendered)
    auth_label_prefix = ('授权块：' + ','.join(effective_auth)) if ('deploy-test' in effective_auth or 'deploy-prod' in effective_auth) else ''
    # 只在 local-commit 且正向动作含推送时加推送许可；部署档的授权块自带推功能分支，不重复。
    push_note = (FEATURE_PUSH_NOTE if inferred_push else PUSH_NOTE) if facts['push'] and not facts['deploy_test'] else ''
    values['PUSH_NOTE'] = push_note
    readonly_review_hint = (not is_review) and ('review' in effective_auth)
    rule_line = brief_rule_line(
        name=name, orchestrator=orchestrator,
        is_review=is_review, readonly_review_hint=readonly_review_hint,
        worktree_note=worktree_note, shared_tree=shared_tree, location=location,
    )
    section = '\n'.join(part for part in (auth_label_prefix, auth_joined, push_note, rule_line) if part)
    return section + deploy_target_note(effective_target, project), values, rule_line


def stage_brief_text(name, location='local'):
    discipline_ref = skill_ref_path('references/dispatch-discipline.md', location)
    readme_ref = str(Path.home() / '.agent-fleet/README.md')
    if location == 'mini':
        readme_ref = mini.remote_path(readme_ref)
    return (
        f'## 前端单：只产出 brief\n'
        f'只写 brief 不改项目文件：走四步（需求分析/拆解/抽象/许愿目标 最低 100 倍，往上 1000 倍、1 万倍；只抬高效果，不扩大范围；验收看怎样算过，不看倍数，先查实基线数字及出处）按该规范的正文四块写到 `/tmp/{name}/brief.md`'
        f'（规则见 `{discipline_ref}`，选人见 `{readme_ref}`，先查自明性），'
        f'用 `fleet-go new <名> --body /tmp/{name}/brief.md --brief-from {name} --dry-run` 预览并把命令、执行档位、理由、建议风险档与待裁定事项写进报告；'
        f'无法写文件或跑命令时把 brief 正文完整放进报告「brief 正文」节并注明待派单方预览。'
    )


def rule():
    return '你是这单的负责人，自己掌握全局'


def worktree_call(data, location):
    if location != 'mini':
        return worktree.execute(data)
    script = mini.PATH_FIX + Path(worktree.__file__).read_text() + "\nimport base64,sys\np=json.loads(base64.b64decode(sys.argv[1])); print(json.dumps(execute(p), ensure_ascii=False))"
    result = mini.call(script, data, timeout=30 if data['action'] == 'aggregate-roots' else 600)
    if result.returncode:
        raise ValueError('Mini worktree 操作失败：' + result.stderr)
    return json.loads(result.stdout)


def desktop_parent(location):
    home = mini.REMOTE_HOME if location == 'mini' and mini.REMOTE_HOME else Path.home()
    return Path(home) / 'PROJECT/kcsx/macmini'


def desktop_workspace(meta, location, base):
    """Plan on the execution host. No checkout during preview or while queued."""
    repo = (meta.get('object') or {}).get('repo') or meta.get('project')
    previous = meta.pop('desktop_snapshot', None)
    if not repo or (base and base.startswith(('/', '~'))):
        return base
    if meta_grants(meta)['project_write']:
        return '' if base is None and (meta.get('object') or {}).get('repo') else base
    if meta.get('worktree'):
        return base
    source = mini.expand_path(repo)
    if location == 'mini':
        source = mini.remote_path(source)
    plan = worktree_call({'action': 'desktop-read', 'repo': source, 'task': meta['name'],
                          'desktop_parent': str(desktop_parent(location)),
                          'revision': base or meta.get('candidate_sha') or (previous or {}).get('sha')}, location)
    if plan:
        meta['desktop_snapshot'] = plan
    return None


def desktop_report(meta, text, attempt):
    old = Path(meta['report'])
    stem = re.sub(r'\.retry-[a-f0-9]{12}$', '', old.stem)
    new = old.with_name(f'{stem}.retry-{attempt[:12]}{old.suffix}')
    for src, dst in [(old.with_suffix('.checkpoint.md'), new.with_suffix('.checkpoint.md')), (old, new)]:
        text = text.replace(str(src), str(dst))
        for fields in (meta, meta.get('object') or {}):
            for key in ('paths', 'writes', 'parameterPaths', 'configured_writes', 'configured_entry_writes'):
                if key in fields:
                    fields[key] = [str(dst) if v == str(src) else v for v in fields[key]]
    meta['report'] = str(new)
    return text


def prepare_worktree(name, writes, base, location, repo=None, *, desktop=False, local_root=None):
    """worktree 以入口「仓库:」为准（没有才按 --write 推断），不看 cwd；统一建在 worktree 根目录下 <repo>/<task>，子模块只初始化可写路径所在的那几个。"""
    if not writes and not repo:
        raise ValueError('--worktree 需要入口「仓库: <绝对路径>」或 --write。')
    writes = [path.strip() for part in mini.split_paths(writes) for path in mini.expand_braces(part)]
    convert = lambda p: mini.remote_path(mini.expand_path(p)) if location == 'mini' else mini.expand_path(p)
    payload = {'repo': convert(repo) if repo else None, 'writes': [convert(p) for p in writes]}
    script = """import base64,json,subprocess,sys,pathlib
p=json.loads(base64.b64decode(sys.argv[1]))
def top(x):
 d=next((q for q in (pathlib.Path(x),*pathlib.Path(x).parents) if q.is_dir()),None)
 r=subprocess.run(['git','-C',str(d),'rev-parse','--show-toplevel'],capture_output=True,text=True) if d else None
 return r.stdout.strip() if r and r.returncode==0 else None
roots=[top(p['repo'])] if p['repo'] else sorted({t for t in map(top,p['writes']) if t})
repo=roots[0] if len(roots)==1 else None
real=lambda x: str(pathlib.Path(x).resolve())
rel=[] if not repo else [real(w)[len(real(repo))+1:] for w in p['writes'] if real(w).startswith(real(repo)+'/')]
print(json.dumps({'roots':roots,'writes':rel}))
"""
    if local_root and location == 'local':
        relative = Path(repo).expanduser().resolve().relative_to(local_root)
        found = {'roots': [local_root], 'writes': [str(relative)] if relative.parts else []}
    elif location == 'mini':
        result = mini.call(script, payload)
        if result.returncode: raise ValueError('Mini 上无法解析 worktree 仓库。')
        found = json.loads(result.stdout)
    else:
        found = json.loads(subprocess.run([sys.executable, '-c', script, base64.b64encode(json.dumps(payload).encode()).decode()], capture_output=True, text=True, check=True).stdout)
    roots = [r for r in found['roots'] if r]
    if not roots:
        raise ValueError('--worktree 找不到 git 仓库：' + (f'入口「仓库: {repo}」不是 git 仓库。' if repo else '--write 都不在 git 仓库里；请在正文入口写「仓库: <绝对路径>」。'))
    if len(roots) != 1: raise ValueError('--worktree 的 --write 必须属于同一个仓库；或在入口写「仓库: <绝对路径>」指定。')
    root = roots[0]
    wt_root = convert(str(worktree.default_root())) if os.environ.get('FLEET_WORKTREE_ROOT', '').strip() else str(worktree.default_root(home=mini.REMOTE_HOME if (location == 'mini' and mini.REMOTE_HOME) else None))
    if desktop:
        wt_root = str(desktop_parent(location) / '.gemini-worktrees')
    target = str(worktree.worktree_path(root, name, root=wt_root))
    adopt = bool(base) and str(base).startswith(('/', '~'))
    if adopt:
        # --worktree <已有路径>：接回本单已有的 worktree，不当成基点。
        target, base = convert(base), None
    data = {'action': 'create', 'repo': root, 'path': target, 'branch': 'fleet/' + name + '-' + datetime.date.today().strftime('%Y%m%d'), 'base': base or None, 'writes': found['writes'], 'task': name, 'legacy_match': True}
    if local_root:
        data['local_base'] = True
    if desktop:
        data.update(managed_root=wt_root, desktop_parent=str(desktop_parent(location)))
    return worktree_call(data, location)


def recorded_worktree(meta):
    if meta.get('worktree'):
        return meta['worktree'], meta.get('worktree_location', 'local')
    obj = meta.get('object') or {}
    if not obj.get('repo') or not meta.get('name'):
        return None, None
    # 手工建立的任务目录只从本单明确登记的可写路径反推。
    writes = [Path(path) for path in mini.split_paths(obj.get('writes', []))]
    candidates = {parent for path in writes for parent in (path, *path.parents)
                  if parent.name == meta['name']
                  and (parent.parent.name.endswith('-wt')
                       or parent.parent.name.startswith('wt-')
                       or parent.parent.parent.name == 'worktrees')}
    if len(candidates) != 1:
        return None, None
    target = candidates.pop()
    location = meta.get('on') or 'mini'
    convert = mini.remote_path if location == 'mini' else str
    return {'repo': convert(obj['repo']), 'path': convert(str(target)), 'base': None,
            'branch': 'fleet/' + meta['name'] + '-' + datetime.date.today().strftime('%Y%m%d'),
            'writes': [str(path.relative_to(target)) for path in writes if target in path.parents]}, location


def rewrite_worktree(text, meta, wt, location):
    repo = mini.local_path(wt['repo']) if location == 'mini' else wt['repo']
    target = mini.local_path(wt['path']) if location == 'mini' else wt['path']
    aliases = {repo}
    for value in [*meta.get('writes', []), *([meta['object']['repo']] if (meta.get('object') or {}).get('repo') else [])]:
        resolved = os.path.realpath(value)
        if resolved == repo or resolved.startswith(repo + '/'):
            aliases.add(value[:len(value) - len(resolved[len(repo):])] if resolved != repo else value)
    def mapped_text(value):
        for alias in sorted(aliases, key=len, reverse=True):
            value = re.sub(re.escape(alias) + r'(?=/|[^\w./-]|$)', lambda m: target, value)
        return value
    text = mapped_text(text)
    wt_line = 'worktree：' + target + '；分支：' + wt['branch'] + '；基点：' + str(wt.get('base') or '原有 worktree')
    marker = next((m for m in ('## 目标', '## 我们要解决什么', '## 允许范围', '## 正文') if m in text), None)
    if marker:
        text = text.replace(marker, wt_line + '\n\n' + marker, 1)
    else:
        lines = text.splitlines(keepends=True)
        idx = min(3, len(lines))
        text = ''.join(lines[:idx]) + '\n' + wt_line + '\n' + ''.join(lines[idx:])
    is_readonly = not allows_project_writes(
        meta.get('auth') or (),
        review=bool(meta.get('review')),
        action=' / '.join(meta.get('actions') or ()),
    )
    if not is_readonly:
        task_name = meta.get('name') or wt.get('task') or ''
        prune_hint = f'`fleet-go worktree prune {shlex.quote(task_name)}`（或 ' if task_name else ''
        prune_tail = '）' if task_name else ''
        cleanup = f"合回基础分支 {wt['base']} 并推送后，执行者收尾：{prune_hint}`git -C {shlex.quote(repo)} worktree remove {shlex.quote(target)}` 并 `git -C {shlex.quote(repo)} branch -D {shlex.quote(wt['branch'])}`{prune_tail}；未合回则保留并在报告「收尾」写明释放条件。"
        if re.search(r'^## 验收(?:与报告)?[^\n]*\n', text, flags=re.M):
            text = re.sub(r'(^## 验收(?:与报告)?[^\n]*\n)', lambda m: m.group(1) + cleanup + '\n\n', text, count=1, flags=re.M)
        else:
            text = text.rstrip('\n') + '\n\n' + cleanup + '\n'
    def mapped(value):
        for alias in aliases:
            if value == alias or value.startswith(alias + '/'): return target + value[len(alias):]
        return value
    for key in ('paths', 'writes', 'parameterPaths', 'configured_writes', 'configured_entry_writes'):
        if key in meta:
            meta[key] = [mapped(v) for v in meta.get(key, [])]
    if meta.get('body_text'):
        meta['body_text'] = mapped_text(meta['body_text'])
    if not meta.get('object'):
        meta['object'] = {'repo': target, 'writes': list(meta.get('writes', [])), 'environment': '', 'question': ''}
    if meta.get('object'):
        meta['object']['repo'] = mapped(meta['object']['repo'])
        meta['object']['writes'] = [mapped(v) for v in meta['object']['writes']]
    # Replace serialized object as well as the human-readable paths.
    text = re.sub(r'^对象: .*$', lambda m: '对象: ' + json.dumps(meta['object'], ensure_ascii=False), text, count=1, flags=re.M)
    meta['worktree'] = wt
    meta['worktree_location'] = location
    # 先映射路径、再落授权范围：已有 grants 的仓库与写入路径跟着换到工作树，避免续做核验与队列仍指原仓库。
    if isinstance(meta.get('grants'), dict):
        scope = grant_scope(meta, bool(meta['grants'].get('project_write')))
        if any(meta['grants'].get(k) != v for k, v in scope.items()):
            meta['grants'].update(scope)
            meta['grants']['rev'] = int(meta['grants'].get('rev') or 0) + 1
    return text


def entry_write_paths(entry):
    values = WRITE_DECLARATION.findall(entry)
    return [mini.expand_path(path) for value in mini.split_paths(values)
            if (path := re.split(r'[（(]', value, maxsplit=1)[0].strip()).startswith(('/', '~/', '$HOME/'))]


SECRET_RULES = [
    ('sk-token', r'(?<![A-Za-z0-9_/.-])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])'),
    ('aws-access-key-id', r'(?<![A-Za-z0-9])AKIA[A-Z0-9]{16}(?![A-Za-z0-9])'),
    ('bearer-token', r'(?i:Bearer)\s+[A-Za-z0-9._~+/-]{20,}'),
    ('private-key', r'-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----)?'),
    ('credential-assignment', r'''(?i:\b(?:api[_-]?key|access[_-]?key|token|password|secret|key)\s*=\s*)["']?[A-Za-z0-9_+/-]{20,}={0,2}["']?'''),
]


def secret_findings(text):
    for name, pattern in SECRET_RULES:
        for match in re.finditer(pattern, text):
            number = text.count('\n', 0, match.start()) + 1
            yield f'第 {number} 行：发现疑似密钥字面量；规则 {name}（已隐藏）。'


def redact_secrets(text):
    """将文本里的疑似密钥字面量自动替换为 [REDACTED]，返回 (替换后文本, 替换次数)。"""
    if not text:
        return text, 0
    total = 0
    out = text
    for name, pattern in SECRET_RULES:
        def _sub(match, rule_name=name):
            nonlocal total
            total += 1
            raw = match.group(0)
            if rule_name == 'bearer-token':
                prefix = re.match(r'(?i:Bearer)\s+', raw)
                return (prefix.group(0) if prefix else 'Bearer ') + '[REDACTED]'
            if rule_name == 'credential-assignment':
                prefix = re.match(r'''(?i:\b(?:api[_-]?key|access[_-]?key|token|password|secret|key)\s*=\s*)''', raw)
                return (prefix.group(0) if prefix else '') + '[REDACTED]'
            return '[REDACTED]'
        out = re.sub(pattern, _sub, out)
    return out, total


def sanitize_secrets(text, notify=True):
    redacted, count = redact_secrets(text)
    if count and notify:
        print(f'提示：检测到疑似密钥字面量（{count} 处），已自动替换为 [REDACTED] 后继续派发。', file=sys.stderr)
    return redacted


VALID_ACTIONS = {'只读', '改代码', '本地提交', '推送', '部署', '付费'}
NEG_ACTION_PREFIX = re.compile(r'^(?:只读|不|无|非|未|免|禁止|不得|勿|别)')


def parse_actions(value):
    value = re.sub(r'[（(].*?[）)]', '', value)
    parts = [part for part in re.split(r'[/、,，;；\s和]+', value.strip()) if part]
    out = []
    for part in parts:
        if NEG_ACTION_PREFIX.match(part):
            out.append(part)
            continue
        mapped = [name for name, pattern in (('推送', r'推送|push'), ('部署', r'部署|发布|上线|deploy'),
                                             ('付费', r'付费|paid')) if re.search(pattern, part, re.I)]
        out.extend(mapped or [part])
    return out


ACTION_VOCAB = json.loads(Path(__file__).with_name('action-vocab.json').read_text())
ACTION_PATTERNS = [(name, re.compile(rx, re.I)) for name, rx in ACTION_VOCAB['actions'].items()]
ACTION_READONLY = {alias.lower() for alias in ACTION_VOCAB['readonly']}
ACTION_READONLY_SPLIT = re.compile(ACTION_VOCAB['readonly_split'])
ACTION_NEGATION = re.compile(ACTION_VOCAB['negation'], re.I)
ACTION_NEGATED_OTHER = re.compile('(?:' + ACTION_VOCAB['simple_negation'] + r')\s*(?:含|包括|带|做|进行|要)?\s*(' + ACTION_VOCAB['mention'] + ')', re.I)
ACTION_JOINED_TAIL = re.compile(ACTION_VOCAB['joined_tail'])
ACTION_JOINED_NEXT = re.compile(ACTION_VOCAB['joined_next'] + '(?:' + ACTION_VOCAB['mention'] + ')', re.I)


def _action_class(text):
    return next((name for name, pattern in ACTION_PATTERNS if pattern.search(text)), None)


def _paren_mask(text):
    """括号内字符换成空格（长度不变），返回 (掩码文本, 每个字符的括号深度)。"""
    depth, masked, depths = 0, [], []
    for ch in text:
        if ch in '（(':
            depth += 1
            masked.append(' ')
        elif ch in '）)':
            depth = max(depth - 1, 0)
            masked.append(' ')
        else:
            masked.append(' ' if depth else ch)
        depths.append(depth)
    return ''.join(masked), depths


def _clauses(segment):
    """按不在括号里的逗号、分号、句号分句，返回 (起点, 分句)。"""
    _, depths = _paren_mask(segment)
    out, start = [], 0
    for i, ch in enumerate(segment):
        if ch in '，,；;。' and depths[i] == 0:
            out.append((start, segment[start:i]))
            start = i + 1
    out.append((start, segment[start:]))
    return out


def _strip_negated_others(text, name, before):
    """剔除直接否定另一个动作、且没用顿号或「和」连到本动作的短语（「不部署」「no push」）。"""
    def repl(m):
        if _action_class(m.group(1)) == name:
            return m.group(0)
        tail = text[m.end():]
        if (before and ACTION_JOINED_TAIL.match(tail)) or ACTION_JOINED_NEXT.match(tail):
            return m.group(0)
        return ' ' * len(m.group(0))
    return ACTION_NEGATED_OTHER.sub(repl, text)


def _negated(before, after, name):
    return bool(ACTION_NEGATION.search(_strip_negated_others(before, name, True))
                or ACTION_NEGATION.search(_strip_negated_others(after, name, False)))


def positive_actions(value):
    """动作文本 → 正向动作列表（按出现顺序），与 code-continue.mjs positiveActions 同一词表（action-vocab.json）、同一算法、同一份判例表。
    按「/」分段、段内按不在括号里的逗号分号分句；在括号外找动作关键词，同一分句里关键词前或后（含括号说明）有否定或条件词就不计；
    直接否定别的动作且没连到本动作的短语（「本地提交（不推送）」「推送（不含部署）」）不影响本动作；只读只认整项。"""
    found = {}
    offset = 0
    for segment in str(value or '').split('/'):
        masked_segment, _ = _paren_mask(segment)
        pos = 0
        for piece in ACTION_READONLY_SPLIT.split(masked_segment):
            if piece.strip().lower() in ACTION_READONLY:
                found.setdefault('只读', offset + masked_segment.find(piece))
        for start, clause in _clauses(segment):
            masked, _ = _paren_mask(clause)
            for name, pattern in ACTION_PATTERNS:
                if name in found:
                    continue
                for m in pattern.finditer(masked):
                    if not _negated(clause[:m.start()], clause[m.end():], name):
                        found[name] = offset + start + m.start()
                        break
        offset += len(segment) + 1
    return [name for name, _ in sorted(found.items(), key=lambda kv: kv[1])]


def normalize_actions(text):
    # Legacy footer supplied by the dispatcher. Keep explicit per-PR choices intact.
    text = text.replace('每个 PR 单独一行 Gate-Review: 仓#PR 完整头 tier=B must-fix=数字',
                        '每个 PR 单独一行 Gate-Review: 仓#PR 完整头 tier=<按本单逐仓填写 A 或 B，未指定按项目风险分档> must-fix=数字')

    def normalize(match):
        actions = parse_actions(match.group(1))
        if actions and set(actions) <= VALID_ACTIONS:
            parts = [p for p in re.split(r'[/、,，;；\s和]+(?![^（(]*[）)])', match.group(1).strip()) if p]
            return '动作: ' + ' / '.join(parts)
        return match.group(0)
    return re.sub(r'^动作[ \t]*[:：][ \t]*(.*?)[ \t]*$', normalize, text, flags=re.M)


def normalize_brief(text, to, report):
    first = text.splitlines()[0] if text else ''
    if not first.startswith('归类：'):
        text = f'归类：{PRODUCTS[to]}；理由：按执行者路由\n' + text
        print('提示：已补归类首行。', file=sys.stderr)
    before = text
    text = re.sub(r'^REPORT[ \t]*[:：][ \t]*(/[^\n]+)$', r'REPORT: \1', text, flags=re.M)
    if text != before:
        print('提示：已规范 REPORT 行。', file=sys.stderr)
    if not re.search(r'^REPORT[ \t]*[:：]', text, re.M) and report:
        lines = text.splitlines(keepends=True)
        lines.insert(1, f'REPORT: {report}\n')
        text = ''.join(lines)
        print('提示：已补 REPORT 行。', file=sys.stderr)
    return normalize_actions(text)


def repository_free(text, actions):
    if actions != {'只读'}:
        return False
    goal = re.search(r'^## 目标\s*\n(.*?)(?=^## |\Z)', text, re.M | re.S)
    entry = re.search(r'^##?\s*入口\s*[:：]?\s*\n(.*?)(?=^##?\s|\Z)', text, re.M | re.S)
    scope = (goal.group(1) if goal else '') + '\n' + (entry.group(1) if entry else '')
    return not re.search(r'代码|源码|仓库|worktree|git\b', scope, re.I)


def strict_dispatch():
    return os.environ.get('FLEET_STRICT') == '1'


def declared_action(text):
    match = re.search(r'^动作[ \t]*[:：][ \t]*(.*)$', text, re.M)
    return match.group(1) if match else ''


def gate_skip_reason():
    return ' '.join((os.environ.get('FLEET_GATE_SKIP') or '').split())[:500]


def enforce_dispatch_gate(args, category, label, message):
    if not message:
        return
    skip = gate_skip_reason()
    if skip:
        safe = redact_secrets(skip)[0]
        print(f'提示：已按 FLEET_GATE_SKIP 跳过{label}拦截（原因：{safe}）。', file=sys.stderr)
        record_rejection(args.attempt_id, 'gate-skip', category, args.name,
                         f'skip={skip} | {message}', getattr(args, 'dry_run', False))
        return
    def fail():
        raise ValueError(f'{message}急用可设 FLEET_GATE_SKIP="原因" 放行。')
    dispatch_gate(args, 'gate', fail, category=category)


DEFAULT_GIT_ACTIONS = {'提交', '推送', '开 PR'}
CLI_AUTH = [*AUTH, 'push']


def authorization_gaps(text, action, grants, *, push_alias=False):
    """识别未获授权的交付动作。"""
    if grants['deploy_prod']:
        return set() if not push_alias or grants['push'] else {'推送'}
    required = set()
    acts = set(positive_actions(action))
    if '本地提交' in acts and not grants['commit']:
        required.add('提交')
    if '推送' in acts or push_alias:
        required.add('推送')
    if '部署' in acts and not grants['paid'] and not re.search(r'(?:Mini.*部署|部署.*Mini|发布\s*Mini)', action, re.I):
        required.add('部署')
    prefix = r'(?:^\s*[-*#\d.、)） ]*|[：:、/]|必须|需要|要求|请|完成后|改完|通过后|验证后|随后|提交|并|再|然后|最后|负责|修复后)'
    verbs = r'推送|推到|git +push|(?:开|创建|提)\s*(?:草稿\s*)?PR(?![a-z0-9_])|部署'
    request = re.compile(prefix + r'\s*(' + verbs + ')', re.I)
    boundary = (r'不|禁|勿|别|步骤|隔离环境|模拟|举例|可提交|可改代码|无需|无须|未授权|另行|另需|之外|只读|已|如果|若|等待|'
                r'核对|检查|是否|能否|示例|比如|例如|授权后|交给|由.+(?:负责|做|派发)|派单方推送|主线派|之后|就 signal|'
                r'正文.{0,6}要求|给一句|写明|写清|登记要|重读|\b(?:no|never|without)\b')
    text = re.sub(r'```.*?```', '', text, flags=re.S)
    # 复核对象中的目标分支、历史修复和旧报告摘要只是背景。
    text = re.sub(r'tier\s*=\s*\w+[，,]\s*合入\s*[\w.-]+|^.*?\.md（(?:不可放行|可放行).*$', '', text, flags=re.I | re.M)
    text = re.sub(r'[^。；;\n]*(?:只通知|只提醒|不自动|仅通知|仅提示|不动手)[^。；;\n]*', '', text)
    check_paid = not grants['paid'] and not grants['push']
    paid_request = '付费' in acts
    for clause in re.split(r'[。；;，,\n]', text):
        if re.search(boundary, clause, re.I) or re.match(r'\s*[a-z][\w.-]+\s+(?:去掉|删掉|修改了|修复了)', clause, re.I):
            continue
        if check_paid and not paid_request and re.search(r'付费\s*(?:调用|验证|测试|购买|接口|额度)|调用\s*付费|充值', clause):
            paid_request = True
        for match in request.finditer(clause):
            verb = match[1]
            tail = clause[match.end():].strip()
            if re.match(r'(?:main|master|test|PR)?\s*(?:后|前|会|时|新提交)', tail, re.I):
                continue
            if verb == '部署':
                if re.match(r'(?:$|到|至|在|生产|线上|测试|预发|test\b|prod\b|并)', tail, re.I):
                    required.add('生产部署' if re.match(r'(?:到|至)?\s*(?:生产|线上|prod)', tail, re.I) else '部署')
            elif 'pr' in verb.lower():
                required.add('开 PR')
            elif re.match(r'(?:$|到|至|分支|功能分支|远端|远程|代码|改动|提交|origin|并|和|、开|、提|、合|、部署)', tail, re.I):
                required.add('推送')
    if grants['commit']:
        required.discard('提交')
    if grants['push']:
        required.difference_update({'推送', '开 PR'})
    if grants['deploy_test']:
        required.discard('部署')
    if required & {'推送', '开 PR'} and required <= DEFAULT_GIT_ACTIONS and not grants['paid'] and paid_request:
        required.add('付费')
    return required


def authorization_hint(gaps):
    manual = gaps - DEFAULT_GIT_ACTIONS
    if manual:
        labels = {'生产部署': '生产部署需 --auth deploy-prod',
                  '部署': '部署需按环境补 --auth deploy-test 或 deploy-prod',
                  '付费': '付费需 --auth paid'}
        if '生产部署' in manual:
            manual = manual - {'部署'}
        fixes = [labels[item] for item in labels if item in manual]
    elif gaps:
        fixes = ['、'.join(item for item in ('提交', '推送', '开 PR') if item in gaps)
                 + '缺许可（默认授权仅适用于有可写 Git 仓库、无冲突边界的功能分支任务）']
    else:
        return ''
    return '目标或正文要求的动作缺授权或动作声明：' + '，'.join(fixes) + '。'


PUSH_TO = r'(?:推送|推|直推)[^。；;，,、\n]{0,8}?(?:到|至)'
PUSH_VERB = r'推送|推到|推至|直推|推(?=\s|[a-z0-9`])|\b(?:git\s+)?push\b'


def targeted_push_action(action):
    for _, clause in _clauses(action):
        # A generic push may be followed by the PR action or a parenthetical boundary.
        for match in re.finditer(PUSH_VERB, clause, re.I):
            if _negated(clause[:match.start()], clause[match.end():], '推送'):
                continue
            tail = clause[match.end():].strip()
            target = re.split(
                r'、|(?:并|再|然后|和)\s*(?=开|创建|提)|/\s+(?=改代码|本地提交|开\s*PR|付费|部署)',
                tail, 1,
            )[0].strip()
            # Parentheses can carry a destination as well as a negative boundary.
            target = re.sub(r'[（(]\s*(?:不|只开|仅开)[^）)]*[）)]', '', target).strip()
            if target and not re.fullmatch(r'(?:本单)?(?:功能)?分支', target):
                return True
    return False


def default_git_authorization(auth, action, text, gaps, *, review, sources):
    """仅在派单入口补 Git 默认值，再交给 authorization_facts 解析。"""
    if (not gaps or gaps - DEFAULT_GIT_ACTIONS or review or set(auth) & READONLY_AUTH
            or not set(auth) & PROJECT_WRITE_AUTH or is_readonly_action(action)
            or targeted_push_action(action)):
        return auth, action, None
    text = action + '\n' + text
    if re.search(
        r'(?:不(?:再|要|得|允许|需要|做|会)?|禁止|拒绝|无需|无须|勿|别|暂不)\s*(?:git\s+)?(?:推送|推到|提交|开\s*PR)'
        r'|(?:只|仅)(?:允许|限|做|在|能)?\s*本地|(?:推送|提交)\s*(?:须|需)\s*(?:另行|另有)'
        r'|\b(?:no|never|without|do not|don.t)\s+(?:git\s+)?(?:push|commit)\b|\blocal[- ]only\b',
        text, re.I,
    ):
        return auth, action, None
    test_branches = '|'.join(map(re.escape, TEST_MERGE_BRANCHES))
    protected = rf'{test_branches}|main|master|qa|staging|dev|develop|pre|release|(?:test|prod(?:uction)?)(?:-[a-z0-9_.-]+)?'
    protected_ref = rf'(?:refs/heads/|origin/)?(?:{protected})(?![a-z0-9_./-])'
    for clause in re.split(r'[。；;，,、\n]|\s+/\s+', text):
        clause = re.sub(
            r'(?:不(?:要|得|允许)?|禁止|勿|别|无需|无须|未授权)\s*(?:合并|合入|直推)',
            '', clause,
        )
        if re.search(
            r'(?:合入|合并到|合并\s*(?:PR|$)|(?:gh\s+)?pr\s+merge|git\s+merge)'
            rf'|(?:{PUSH_TO}|推送|推到|推至|直推|推(?=\s|[a-z0-9`]))\s*`?(?:{protected_ref}|(?:环境|生产|线上|发布|测试|预发)分支)'
            rf'|\b(?:git\s+)?push\s+(?:[^\s]+\s+)*(?:[^\s:]*:)?{protected_ref}'
            r'|\bgit\s+push\b[^\n]*\s--(?:all|mirror|tags|delete)\b',
            clause, re.I,
        ):
            return auth, action, None
    for source in dict.fromkeys(filter(None, sources)):
        path = Path(source).expanduser()
        while not path.is_dir() and path != path.parent and path.is_absolute():
            path = path.parent
        try:
            _, repo, _ = dispatch_defaults.git_project(path)
        except ValueError:
            continue
        if not os.access(path, os.W_OK) or not os.access(repo, os.W_OK):
            continue
        push = bool(gaps & {'推送', '开 PR'})
        if push:
            if '推送' not in positive_actions(action):
                action = ' / '.join(filter(None, (action, '推送功能分支')))
            else:
                action = re.sub(r'(^|[ /、])推送(?=$|[ /、])', r'\1推送功能分支', action)
        print('提示：已自动补默认推送授权。', file=sys.stderr)
        return [*auth, 'local-commit'], action, repo
    return auth, action, None


# deploy-test 能合入的分支只有这几条内置的测试分支，写死在这里，不靠登记放行：
# 登记项的 mergeBranch 只能从中选一条，登记成 master、staging 等别的分支一律无效。
def deploy_registry(project=None):
    """本项目登记的部署目标：只读 <项目根>/.agent-fleet/project.json 的 deployTargets。
    用户级或别的项目的登记不参与授权：项目自己没登记的目标，在这个项目里就是没登记。
    格式：{"deployTargets": {"<id>": {"tier": "test" 或 "prod", "label": "说明"}}}。"""
    root = Path(project) if project else project_root(Path.cwd())
    config = root / '.agent-fleet/project.json' if root else None
    if not config or not config.is_file():
        return {}
    targets = json.loads(config.read_text()).get('deployTargets') or {}
    for key, value in targets.items():
        if not isinstance(value, dict) or value.get('tier') not in ('test', 'prod'):
            raise ValueError(f'{config} 里部署目标「{key}」缺 tier（只能是 "test" 或 "prod"）。')
        merge_branches_by_repo(value)
        merge_branches_by_service(value)
        if 'mergeBranch' in value and not valid_deploy_merge_branch(value['tier'], value['mergeBranch']):
            raise ValueError(f'{config} 里部署目标「{key}」的 mergeBranch 无效。测试目标须使用登记允许的测试分支。')
    return targets


def deploy_tier(auth):
    if 'deploy-prod' in auth:
        return 'prod'
    if 'deploy-test' in auth:
        return 'test'
    return None


def require_deploy_target(auth, target, project, *, relaunch_name=None):
    """部署授权须明确选目标，已有目标的同档任务可沿用。"""
    tier = deploy_tier(auth)
    if not tier or (target and target.strip()):
        return
    targets = deploy_registry(project) if project else {}
    ids = sorted(key for key, value in targets.items() if value['tier'] == tier)
    if not ids:
        hint = f'项目没有登记 {tier} 目标，先在项目 .agent-fleet/project.json 的 deployTargets 登记，再指定 --deploy-target。'
    elif relaunch_name:
        hint = '本项目可选 id：' + '、'.join(ids) + (
            f'。用 fleet-go amend {shlex.quote(relaunch_name)} "补齐部署目标" --deploy-target "<登记 id>" 修订后重派。'
        )
    else:
        hint = '本项目可选 id：' + '、'.join(ids) + '。在当前命令加 --deploy-target "<登记 id>"。'
    raise ValueError(f'--auth deploy-{tier} 缺少 --deploy-target。' + hint)


def deploy_merge_branch(target, project=None):
    """登记目标声明的测试分支：deploy-test 指向它时，发布走「PR 合入这一条分支 + 团队流水线」。没有声明或登记无效返回 ''。"""
    if not target:
        return ''
    try:
        registration = deploy_registry(project).get(target) or {}
    except (ValueError, OSError):
        return ''
    return (registration.get('mergeBranch') or '') if registration.get('tier') == 'test' else ''


def deploy_target_note(target, project=None):
    """授权块下面那一行部署目标：由工具按登记写出，执行者只认这一行。"""
    if not target:
        return ''
    try:
        label = (deploy_registry(project).get(target) or {}).get('label') or ''
    except (ValueError, OSError):
        label = ''
    return f'\n\n部署目标: {target}\n（本单唯一的部署目标，项目登记 id' + (f'；{label}' if label else '') + '。正文别处提到的环境不构成授权）'


def replace_option(argv, flag, value=None, *, insert=True):
    """返回 argv 副本，将 --flag 替换为 value（value 为 None 时移除）。"""
    out = []
    i = 0
    replaced = False
    prefix = flag + '='
    while i < len(argv):
        tok = argv[i]
        if tok == flag:
            if not replaced and value is not None:
                out.extend([flag, value])
            replaced = True
            i += 2
            continue
        if tok.startswith(prefix):
            if not replaced and value is not None:
                out.extend([flag, value])
            replaced = True
            i += 1
            continue
        out.append(tok)
        i += 1
    if not replaced and insert and value is not None:
        out.extend([flag, value])
    return out


def replace_positional(argv, old_value, new_value):
    """替换子命令后第一个匹配 old_value 的位置参数。"""
    out = list(argv)
    if len(out) < 2:
        return out
    value_flags = {
        '--to', '--on', '--local-reason', '--tier', '--model', '--make',
        '--why', '--goal', '--body', '--budget', '--forbid', '--pitfalls',
        '--report', '--after', '--environment', '--question', '--override-order', '--user-named',
        '--level', '--type', '--for', '--task-id', '--deliverables', '--action', '--auth',
        '--scene', '--project',
    }
    i = 1
    while i < len(out):
        tok = out[i]
        if tok in value_flags:
            i += 2
            continue
        if tok in ('--write', '--read'):
            i += 1
            while i < len(out) and not out[i].startswith('-'):
                i += 1
            continue
        if tok == '--worktree':
            i += 2 if i + 1 < len(out) and not out[i + 1].startswith('-') else 1
            continue
        if tok.startswith('-'):
            i += 1
            continue
        if tok == old_value:
            out[i] = new_value
            return out
        i += 1
    return out


def sanitize_command(argv, suffix=''):
    cmd = shlex.join(['fleet-go', *argv]) + suffix
    redactor = Path(__file__).resolve().parents[1] / 'bin/redact'
    try:
        sanitized = subprocess.run([str(redactor)], input=cmd, capture_output=True, text=True, check=True).stdout.rstrip('\n')
    except (OSError, subprocess.SubprocessError):
        return None
    return cmd if sanitized == cmd and not list(secret_findings(cmd)) else None


def fix_hint(transform, *, fallback_argv=None, suffix='', label='可复制修正命令：'):
    base = list(sys.argv[1:]) if len(sys.argv) >= 2 and sys.argv[1] in ('new', 'lint', 'amend', 'relaunch') else list(fallback_argv or [])
    if not base:
        return ''
    updated = transform(base)
    cmd = sanitize_command(updated, suffix=suffix)
    return f'\n{label}{cmd}' if cmd else ''


def next_available_name(original, folder):
    suffix = 2
    while report_matches(f'{original}-{suffix}.brief.md') or (folder / f'{original}-{suffix}.md').exists():
        suffix += 1
    return f'{original}-{suffix}'


def next_available_report(report_arg):
    raw = Path(report_arg)
    stem, suffix = raw.stem, raw.suffix
    number = 2
    while True:
        candidate = raw.with_name(f'{stem}-{number}{suffix}')
        if not candidate.expanduser().exists():
            return str(candidate)
        number += 1


def resolve_on_mini_location(args, *, notify=True):
    """已在 Mini 本机运行且未显式指定 --on mini 时，自动填好本机执行位置（不放宽授权）。"""
    if not mini.on_mini():
        return False
    if getattr(args, 'on', None) is None:
        args.on = 'local'
        if hasattr(args, 'local_reason') and not (args.local_reason or '').strip():
            args.local_reason = '已在 Mini 本机运行'
        if notify:
            print('提示：检测到已在 Mini 本机运行，自动使用 --on local（不放宽授权）。', file=sys.stderr)
        return True
    if getattr(args, 'on', None) == 'local' and hasattr(args, 'local_reason') and not (args.local_reason or '').strip():
        args.local_reason = '已在 Mini 本机运行'
        if notify:
            print('提示：检测到已在 Mini 本机运行，已自动补充 --local-reason（不放宽授权）。', file=sys.stderr)
        return True
    return False


def retry_command():
    if len(sys.argv) < 2 or sys.argv[1] not in ('new', 'lint', 'amend', 'relaunch'):
        return None
    return sanitize_command(sys.argv[1:])


def checked(text, to, on='local', extra=False, sol=False, no_lint=False, project=None, auth=None, sensitive_text=None, review=False, branch_check=False, free_action=True, deploy_target=None, allow_stop=False):
    """派单工具不设 brief 拦截，只做密钥字面量脱敏（如有残留）。"""
    return sanitize_secrets(text, notify=False)


RETIRED_GPT_TIERS = {'luna': 'Luna'}


def raw_gpt_tier(meta):
    return (
        meta.get('tier')
        if meta.get('tier') in ('terra', 'sol', 'luna', 'astra')
        else next((tier for tier in ('luna', 'astra', 'terra') if meta.get(tier)), 'sol')
    )


def gpt_tier(meta):
    tier = raw_gpt_tier(meta)
    return 'sol' if tier in RETIRED_GPT_TIERS else tier


def resolve_gpt_options(*, terra=False, sol=False, luna=False, astra=False,
                        fast=False, no_fast=False, low=False, high=False,
                        xhigh=False, max=False, medium=False, persistent=False, base_tier='terra', base_fast=None,
                        base_no_fast=False, notify=True):
    """集中校验并规范化 GPT 档位与 fast 开关；仅显式 --fast 开启 fast。"""
    if fast and no_fast:
        raise ValueError('--fast 和 --no-fast 不能同用。')
    if sum(map(bool, (terra, sol, luna, astra))) > 1:
        raise ValueError('--terra、--sol、--luna 和 --astra 不能同用。')
    if sum(map(bool, (low, medium, high, xhigh, persistent, max))) > 1:
        raise ValueError('推理档位参数不能同用。')
    if max:
        raise ValueError('--max 仅用于原 Luna，Luna 已停派；GPT 可显式选择 --low/--medium/--high/--xhigh/--persistent。')
    if astra or (persistent and not (terra or sol or luna)):
        tier = 'astra'
    elif luna:
        tier = 'sol'
        if notify:
            print('提示：已停派 Luna，改用 Sol。', file=sys.stderr)
    elif sol or terra:
        tier = 'terra' if terra else 'sol'
    elif base_tier in RETIRED_GPT_TIERS:
        tier = 'sol'
        if notify:
            print(f'提示：旧单档位 {RETIRED_GPT_TIERS[base_tier]} 已停派，自动升为 Sol。', file=sys.stderr)
    else:
        tier = base_tier
    if persistent and tier != 'astra':
        raise ValueError('--persistent 仅支持 Astra。')
    if no_fast:
        eff_fast, eff_no_fast = False, True
    elif fast:
        eff_fast, eff_no_fast = True, False
    elif base_fast is not None:
        eff_fast, eff_no_fast = bool(base_fast), bool(base_no_fast)
    else:
        eff_fast, eff_no_fast = False, False
    return tier, eff_fast, eff_no_fast


def via_gateway(to, model):
    """--to gemini 指定网关路由时走对应网关，不走 agy 订阅。"""
    return bool(routing.gateway_route(to, model))


def order_key(to, model=None):
    """调遣令按 Apily、百炼和 agy 订阅各自通道管理。"""
    if via_gateway(to, model):
        return 'apily' if str(model).startswith('apily-') else 'bailian'
    return to


def desktop_model(model):
    if model not in (None, 'carbon'):
        raise ValueError('--to gemini-app 只接受 --model carbon。')
    return 'carbon'


def _codex_quota_blocked(runs_dir):
    if read_credits():
        return False
    try:
        quota = read_quota(runs_dir)
    except (OSError, ValueError, TypeError):
        return False
    if not quota:
        return False
    resets = float(quota.get('resetsAt') or 0)
    if resets and resets * 1000 <= time.time() * 1000:
        return False
    limit = os.environ.get('FLEET_CODEX_QUOTA_LIMIT') or ('90' if os.environ.get('FLEET_STRICT') == '1' else '')
    used = float(quota.get('usedPercent') or 0)
    return used >= 100 or bool(limit and used > float(limit))


def claude_dispatch_model(to, tier, location):
    if to != 'claude':
        return None
    tier = tier or 'sonnet'
    if tier not in ('haiku', 'sonnet', 'opus'):
        raise ValueError(f'Claude 订阅不支持档位 {tier}。')
    if location != 'local' and not mini.on_mini():
        ready = mini.claude_sub_ready()
    else:
        binary = Path(__file__).resolve().parent.parent / 'bin' / 'fleet'
        try:
            ready = subprocess.run([str(binary), 'claude-sub-ready'], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=12).returncode == 0
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ValueError('Claude 订阅就绪探测无法执行或超时。') from error
    if not ready:
        raise ValueError('Claude 订阅不可用：就绪探测未通过（订阅开关、账号登录或调遣令）。')
    return f'claude-sub:{tier}'


def format_route_desc(to, model=None, tier=None, effort=None):
    """格式化实际执行路由与真实渠道（用于「点名 X，实际 X」与元信息）。"""
    if to == 'gemini':
        text = str(model or '').strip()
        if text.startswith('apily-'):
            return f'{text}（Apily 接口）'
        if text.startswith('bailian-'):
            return f'{text}（百炼接口）'
        resolved = routing.resolve_agy_model(text, effort) if text and text != 'agy' else None
        if resolved:
            return f'agy:{resolved}（agy 订阅）'
        if not text or text == 'agy':
            return 'agy（agy 订阅）'
        return text
    if to == 'gpt':
        return f'gpt/{tier or "terra"}（Codex）'
    if to == 'claude':
        return f'{model or ("claude-sub:" + (tier or "sonnet"))}（Claude 订阅）'
    if to == 'claude-api':
        return f'claude-{tier or "sonnet"}（Claude API）'
    if to == 'openai':
        return 'openai（OpenAI API）'
    if to == 'grok':
        return f'grok{":" + str(model) if model else ""}（Grok）'
    if to == 'opencode':
        return 'opencode:gpullm/deepseek（OpenCode 自建 DeepSeek）'
    if to == 'gemini-app':
        return f'gemini-app:{model or "carbon"}（Gemini 桌面版）'
    if to == 'jev':
        return 'jev（JEV）'
    return str(model or to or '未知')


def format_requested_desc(explicit_to, explicit_model, raw_to=None, raw_model=None, raw_tier=None):
    """格式化派单方点名的执行者/模型与真实渠道。"""
    if not explicit_to and not explicit_model:
        return '未点名（默认）'
    if explicit_model and raw_model:
        text = str(raw_model).strip()
        if text.startswith('apily-'):
            return f'{text}（Apily 接口）'
        if text.startswith('bailian-'):
            return f'{text}（百炼接口）'
        if text == 'agy' or routing.resolve_agy_model(text):
            return f'{text}（agy 订阅）'
        return format_route_desc(raw_to or 'gemini', text, raw_tier)
    if raw_to == 'gemini':
        return 'gemini（未点名模型）'
    return format_route_desc(raw_to, None, raw_tier)


def print_route_line(requested_desc, actual_desc, switch_reason=None):
    suffix = f'（原因：{switch_reason}）' if switch_reason else ''
    print(f'路由：点名 {requested_desc}，实际 {actual_desc}{suffix}', file=sys.stderr)


def disabled_channel_failover(to, model, *, task_meta, override_order=None, runs_dir=None):
    """点名通道已停用时不再自动改派；仅保留符号供兼容调用（始终返回 None）。"""
    return None


def command(meta):
    to = meta['to']
    entry = {'gpt': 'code', 'openai': 'openai', 'claude': meta.get('tier') or 'sonnet', 'claude-api': meta.get('tier') or 'sonnet', 'grok': 'grok-cli',
             'opencode': 'opencode', 'gemini-app': 'gemini-app', 'gemini': 'bulk' if meta.get('bulk') else 'copy', 'jev': 'judge'}[to]
    if meta.get('triage_auto'):
        if to != 'gemini' or meta.get('model') not in (None, 'agy', 'apily-neon') or meta.get('bulk'):
            raise ValueError('告警自动分诊只允许 Gemini 默认路由。')
        entry = 'code'
    args = ['fleet', entry, meta['brief']]
    if to == 'opencode':
        writes = (meta.get('object') or {}).get('writes') or meta.get('writes') or []
        root = (meta.get('worktree') or {}).get('path') or (writes[0] if len(writes) == 1 else None) or (meta.get('object') or {}).get('repo') or meta.get('project') or os.getcwd()
        root = Path(root).expanduser()
        if root.is_file():
            root = root.parent
        args.extend(['--cwd', str(root)])
    if to == 'gemini-app':
        root = (meta.get('worktree') or {}).get('path') or (meta.get('object') or {}).get('repo') or meta.get('project')
        if not root:
            raise ValueError('gemini-app 需要 Mini 上已关联的仓库或项目。')
        snapshot = meta.get('desktop_snapshot')
        if snapshot:
            args.extend(['--desktop-source', snapshot['repo'], '--desktop-revision', snapshot['sha']])
            root = snapshot['path']
        args.extend(['--cwd', root])
    if to == 'jev':
        args.append(meta['questions'])
    gateway = via_gateway(to, meta.get('model'))
    if to == 'gemini' and meta.get('type') and (not gateway or meta['type'] in ('copy', 'translation')):
        args.extend(['--type', meta['type']])
    if (gateway or to == 'gpt' or str(meta.get('model') or '').startswith('claude-sub:')) and meta.get('worktree'):
        args.extend(['--cwd', meta['worktree']['path']])
    if to == 'gemini' and meta.get('gemini_agent') and not gateway:
        args.append('--agent-mode')
        if meta.get('worktree'):
            args.extend(['--cwd', meta['worktree']['path']])
        elif not meta.get('temporary_cwd') and (meta.get('cwd_project') or (meta.get('object') or {}).get('repo') or meta.get('project')):
            args.extend(['--cwd', meta.get('cwd_project') or (meta.get('object') or {}).get('repo') or meta['project']])
    args.extend(['--name', meta['name'], '--report', meta['report']])
    if meta.get('workspace') == 'gcp':
        raise ValueError('--workspace gcp 已退役（实验 gcpx 工作区已移除）；请改用默认 --workspace local 或项目 _tools/gcp-run.sh。')
    if to == 'gpt':
        args.extend(['--' + gpt_tier(meta), '--codex-default-effort', routing.codex_default_effort(meta)])
    options = ['review', *GPT_EFFORTS, 'fast', 'no-fast', 'subagents', 'expect-changes'] if to == 'gpt' else ['review', 'low', 'high', 'xhigh', 'max', 'fast', 'no-fast', 'subagents', 'expect-changes']
    for option in options:
        if meta.get(option):
            args.append('--' + option)
    if to == 'gpt' and not meta.get('fast') and not meta.get('no-fast'):
        # 无 fast 记录的旧单保持普通模式，不因升档改变服务档。
        args.append('--no-fast')
    if os.environ.get('FLEET_WAIT_QUIET') == '1': args.append('--quiet')
    if meta.get('no_wait') or os.environ.get('FLEET_DEFAULT_NO_WAIT') == '1': args.append('--no-wait')
    if meta.get('model'):
        # 网关单带标准路由名；agy 显式模型单把简写解析成完整 agy 模型 ID（如 gemini-4-carbon-medium / claude-sonnet-5-5-high）。
        effort = 'low' if meta.get('low') else 'high' if meta.get('high') else 'xhigh' if meta.get('xhigh') else None
        resolved_model = (
            'agy' if to == 'gemini' and meta['model'] == 'agy'
            else routing.gateway_route(to, meta['model']) or (routing.resolve_agy_model(meta['model'], effort) if to == 'gemini' else None) or meta['model']
        )
        args.extend(['--model', resolved_model])
    elif to == 'gemini' and meta.get('triage_auto'):
        # 自动分诊走 fleet code，显式传入 --model agy 避免再按默认切回 apily-neon。
        args.extend(['--model', 'agy'])
    # 放在最后：不带 --no-wait 时，launcher 等到终态或未答 ask 就返回。
    if wake_on_ask(meta): args.append('--wake-on-ask')
    return args


def wake_on_ask(meta):
    """默认提前返回。FLEET_NO_WAKE_ON_ASK=1 时改回阻塞到终态（自动换线、排队改道）。"""
    if meta.get('no_wait') or os.environ.get('FLEET_DEFAULT_NO_WAIT') == '1':
        return False
    return os.environ.get('FLEET_NO_WAKE_ON_ASK') != '1'


def watch_seat(meta):
    return watch_store['current_seat'](os.getcwd(), repo=(meta.get('object') or {}).get('repo'))


def _should_exec_fleet(cmd):
    if os.environ.get('FLEET_GO_NO_EXEC') == '1':
        return False
    if os.environ.get('FLEET_GO_EXEC') == '1':
        return True
    resolved_bin = shutil.which(cmd[0])
    if not resolved_bin:
        return False
    try:
        real_target = Path(resolved_bin).resolve()
        own_fleet = (Path(__file__).resolve().parent.parent / 'bin' / 'fleet').resolve()
        if real_target == own_fleet:
            return True
        return real_target.parts[-3:] == ('agent-fleet', 'bin', 'fleet')
    except OSError:
        return False


def launch(meta, resume_id=None, pending=None):
    """由 new/relaunch 前台替换为 fleet，保留完成通知和退出码。"""
    if meta.get('workspace') == 'gcp':
        raise ValueError('--workspace gcp 已退役（实验 gcpx 工作区已移除）；请改用默认 --workspace local 或项目 _tools/gcp-run.sh。')
    location = meta.get('on') or 'mini'
    if resume_id:
        brief = mini.remote_path(meta['brief']) if location == 'mini' else meta['brief']
        cmd = ['fleet', 'resume', resume_id, f'接着做。先读取最新任务说明 {brief}，核对已完成工作与在途操作，保留原授权、拒绝和停止决定。']
        if meta.get('no_wait') or os.environ.get('FLEET_DEFAULT_NO_WAIT') == '1': cmd.append('--no-wait')
        if os.environ.get('FLEET_WAIT_QUIET') == '1': cmd.append('--quiet')
        for level in (GPT_EFFORTS if meta['to'] == 'gpt' else ('low', 'high', 'xhigh')):
            if meta.get(level): cmd.append('--' + level)
        if wake_on_ask(meta): cmd.append('--wake-on-ask')
    else:
        cmd = command(meta)
    # Relaunch follows its recorded line; pre-line legacy briefs can inherit the current seat's line.
    meta['watchLine'] = meta.get('watchLine') or os.environ.get('FLEET_LINE', '').strip() or None
    meta['line'] = meta['watchLine'] or 'unknown'
    meta['dispatch_session'] = meta.get('dispatch_session') or watch_store['dispatch_session']()
    if meta.get('dispatch_owner') in (None, '', 'unknown'):
        meta['dispatch_owner'] = 'auto' if os.environ.get('FLEET_OWNER') == 'auto' else mini.dispatch_owner() or 'auto'
    def save_metadata(files=None):
        path = Path(meta['brief']).with_suffix('.json')
        data = json.dumps(meta, ensure_ascii=False) + '\n'
        if pending is None: return path.write_text(data)
        if location == 'mini': return pending.update({str(path): data})
        mini.write_revision(meta, {str(path): data, **(files or {})}, watch_store['watch_dir']())
    if location == 'local':
        meta['execution'] = 'local'
        meta['watch_seat'] = watch_seat(meta)
        meta_path = Path(meta['brief']).with_suffix('.json')
        save_metadata(pending)
        launch_env = {
            **os.environ,
            'FLEET_SEAT': meta['watch_seat'] or '',
            'FLEET_LINE': meta['watchLine'] or '',
            'FLEET_DISPATCH_ATTEMPT': meta.get('attemptId') or '',
            'FLEET_DISPATCH_TASK': meta.get('task_id') or '',
            'FLEET_LAUNCH_META_PATH': str(meta_path),
            'FLEET_EXPLICIT_ROUTE': '0' if meta.get('explicit_route') is False else '1',
            'FLEET_REQUESTED_ROUTE': meta.get('requested_route') or '',
            'FLEET_REROUTE_REASON': meta.get('reroute_reason') or '',
            'FLEET_ORDER_OVERRIDE': meta.get('order_override') or '',
        }
        if _should_exec_fleet(cmd):
            try:
                if meta.get('temporary_cwd'):
                    os.chdir(tempfile.mkdtemp(prefix='fleet-readonly-'))
                sys.stdout.flush()
                sys.stderr.flush()
                os.execvpe(cmd[0], cmd, launch_env)
            except OSError as error:
                meta['execution'] = 'failed'
                meta['launch_error'] = str(error)
                save_metadata()
                raise
        started = int(time.time() * 1000)
        try:
            result = subprocess.run(cmd, cwd=tempfile.mkdtemp(prefix='fleet-readonly-') if meta.get('temporary_cwd') else None, env=launch_env)
            runs = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
            admitted = False
            if result.returncode:
                for row_path in runs.glob('*.queue.json'):
                    try:
                        row = json.loads(row_path.read_text())
                        if not isinstance(row, dict):
                            admitted = True
                            break
                        if row.get('briefPath') == meta['brief'] and row.get('createdAt', 0) >= started:
                            admitted = True
                            break
                    except (OSError, ValueError, TypeError):
                        admitted = True
                        break
                if not admitted and json.loads(meta_path.read_text()).get('attemptId') == meta.get('attemptId'):
                    meta['execution'] = 'failed'
                    meta['launch_exit'] = result.returncode
                    save_metadata()
            sys.exit(result.returncode)
        except OSError as error:
            meta['execution'] = 'failed'
            meta['launch_error'] = str(error)
            save_metadata()
            raise
    probe = {**meta, 'pending_brief': pending[meta['brief']]} if pending else meta
    reason = 'Mini 不可达' if not mini.available() else mini.preflight(probe, meta.get('paths', []))
    meta['execution'] = 'failed' if reason else 'mini'
    if not reason:
        meta['watch_seat'] = watch_seat(meta)
    save_metadata()
    if reason:
        hint = (fix_hint(
            lambda argv: replace_option(replace_option(argv, '--on', 'local'), '--local-reason', 'Mini不可达改本机'),
            label='如确认改在本机执行，可复制修正命令：',
        ) if reason == 'Mini 不可达' else '')
        raise ValueError(reason + '；请在 Mini 补齐（建 worktree、同步目录）后重派。' + hint)
    try:
        sys.exit(mini.launch(meta, cmd, pending) if pending else mini.launch(meta, cmd))
    except mini.QueueRejected:
        meta['execution'] = 'failed'
        save_metadata()
        raise


def running(active_only=True, status_timeout=None, recent_seconds=None, name=None, brief=None):
    """读取 fleet 控制面，重启核验需包含 stopped，不能把消失当停止成功。

    Mini 状态一次 ssh 批量取；查询失败时保留 unreachable 行，status_timeout 给定时另提示原因。
    recent_seconds 给定时 Mini 端不返回更早结束的终态行。
    name / brief 给定时只查同名（或同 brief）的任务，判重不必取全量状态；
    本机扫描超时由 FLEET_STATUS_TIMEOUT_SECONDS（默认 60）控制，这里多留 10 秒收尾。
    """
    fresh = status_timeout is None
    scoped = name is not None or brief is not None
    limit = float(os.environ.get('FLEET_STATUS_TIMEOUT_SECONDS', '60'))
    try:
        result = subprocess.run(['fleet', 'status', *(['--running'] if active_only else []), '--json', '--full',
                                 *(['--fresh'] if fresh else []), *(['--name', name] if name else []),
                                 *(['--brief-path', brief] if brief else [])],
                                capture_output=True, text=True, timeout=limit + 10)
    except subprocess.TimeoutExpired:
        raise ValueError(f'子命令 fleet status 超过 {limit + 10:g} 秒未返回；可用 FLEET_STATUS_TIMEOUT_SECONDS 调大扫描上限。') from None
    if result.returncode:
        detail = (result.stderr.strip().splitlines() or [''])[-1]
        raise ValueError(f'子命令 fleet status 失败：exit={result.returncode}。' + (f'原因：{detail}' if detail else ''))
    rows = json.loads(result.stdout)
    if not isinstance(rows, list):
        raise ValueError('fleet status 返回格式不是数组。')
    recs = [rec for rec in mini.records() if not scoped or rec.get('name') == name or (brief is not None and rec.get('brief') == brief)]
    if not recs:
        return rows
    unreachable = lambda rec: {'runId': rec['id'], 'name': rec['name'], 'briefPath': rec['brief'], 'status': 'unreachable', 'state': 'running', 'location': 'mini'}
    try:
        summaries, missing = mini.query_all(recs, fresh=fresh, since=time.time() - recent_seconds if recent_seconds is not None else None,
                                            timeout=status_timeout if status_timeout is not None else 30)
    except mini.StatusError as error:
        if status_timeout is not None:
            print(f'Mini 状态未取到：{error.reason}', file=sys.stderr)
        rows.extend(unreachable(rec) for rec in recs)
        return rows
    for rec in recs:
        row = summaries.get(rec['id'])
        if rec['id'] in missing:
            if not active_only:
                rows.append({**unreachable(rec), 'status': 'missing', 'state': 'missing'})
        elif row is not None:
            row['briefPath'] = rec['brief']
            row['name'] = rec['name']
            row['state'] = row.get('status')
            row['location'] = 'mini'
            if not active_only or row.get('status') in ('running', 'queued', 'parked', 'waiting', 'abnormal'): rows.append(row)
    return rows


def report_matches(filename):
    matches = {}
    for root in clean.report_roots():
        for path in root.glob('*/' + filename):
            if path.is_file():
                matches.setdefault(path.resolve(), path)
    return sorted(matches.values(), key=lambda p: (p.parent.name, str(p)), reverse=True)


def locate(name):
    if name.endswith('.brief.md'):
        path = Path(name).expanduser()
        if not path.is_file(): raise ValueError(f'找不到 brief：{name}')
    else:
        matches = report_matches(name + '.brief.md')
        if not matches:
            raise ValueError(f'找不到 brief：{name}。新派单用 fleet-go new {name} --to <产品> ...')
        if len(matches) > 1:
            raise ValueError(f'{name} 有 {len(matches)} 个跨日期同名 brief：' + '、'.join(map(str, matches)) + f'。\n用最新那份重派（amend 同理，名字换成路径）：fleet-go relaunch {shlex.quote(str(matches[0]))}')
        path = matches[0]
    meta = json.loads(path.with_suffix('.json').read_text())
    if meta.get('to') not in PRODUCTS:
        raise ValueError('brief 元信息缺少有效 --to；请用 fleet-go new --to <产品> 创建新任务。')
    return path, meta


def entry_paths(text):
    match = re.search(r'^## 入口\s*$([\s\S]*?)(?=^## |\Z)', text, re.M)
    if not match:
        return []
    entry = match.group(1)
    return [*([repo] if (repo := entry_repo(text)) else []), *entry_write_paths(entry)]


def fill_entry_writes(body, action, writes, project, report):
    if is_readonly_action(action):
        return body
    repo = entry_repo(body)
    paths = ', '.join(writes or [repo or str(project or Path(report).parent)])
    header = re.search(r'^## 入口[ \t]*$', body, re.M)
    if not header:
        base = repo or project
        return body.rstrip() + '\n\n## 入口\n' + (f'仓库: {base}\n' if base else '') + f'可写路径: {paths}\n'
    end = re.search(r'^## ', body[header.end():], re.M)
    stop = header.end() + end.start() if end else len(body)
    entry = body[header.start():stop]
    if entry_write_paths(entry):
        return body
    sep = '\n\n' if body[stop:] else '\n'
    return body[:stop].rstrip() + f'\n可写路径: {paths}{sep}' + body[stop:]


def with_wish(body, wish):
    if wish and '许愿目标' in inspect_preflow(body)['missing']:
        return body.rstrip() + '\n\n## 许愿目标\n' + wish
    return body


def refresh_body(path, meta, text):
    """--body 文件改过就把新正文换进 brief，修订块和其余样板原样保留。"""
    legacy = 'body_text' not in meta
    body_path = Path(meta['body']) if meta.get('body') else (path.with_name(path.name[:-len('.brief.md')] + '.body.md') if legacy else None)
    if not body_path or not body_path.is_file():
        return text
    raw_body = with_wish(body_path.read_text().strip(), meta.get('line_wish'))
    old = meta.get('body_text')
    body_span = find_body_span(text, meta)
    outer_text = (text[:body_span[0]] + text[body_span[1]:]) if body_span else text
    amended_action = normalize_action_value(meta.get('amended_action'))
    inherited_outer = bool(meta.get('inherited_outer_action'))
    current_outer_action = normalize_action_value(declared_action(outer_text))
    outer_action = '' if inherited_outer else current_outer_action
    body_action = normalize_action_value(declared_action(raw_body))
    prev_action = effective_meta_action(meta)
    explicit_outer_action = amended_action or outer_action
    effective_action = explicit_outer_action or body_action or prev_action
    if explicit_outer_action and re.search(r'^动作[ \t]*[:：]', raw_body, re.M):
        stripped_body = strip_body_action_line(raw_body)
        raw_body = stripped_body if stripped_body else ('动作: ' + explicit_outer_action)
    base_auth = list(meta['configured_auth']) if 'configured_auth' in meta else list(meta.get('auth') or ['local'])
    base_target = meta['configured_deploy_target'] if 'configured_deploy_target' in meta else meta.get('deploy_target')
    configured_writes = list(meta['configured_writes']) if 'configured_writes' in meta else list(meta.get('writes') or [])
    configured_entry_writes = (
        list(meta['configured_entry_writes'])
        if 'configured_entry_writes' in meta
        else (entry_write_paths(old or '') or list((meta.get('object') or {}).get('writes') or []))
    )
    next_facts = authorization_facts(
        base_auth,
        review=bool(meta.get('review')),
        action=effective_action,
        deploy_target=base_target,
    )
    effective_auth, can_write, effective_target = next_facts['auth'], next_facts['project_write'], next_facts['deploy_target']
    write_cap = configured_writes or configured_entry_writes
    body = raw_body
    if meta.get('report'):
        body = narrow_report_entry(body, meta['report'])
        if not legacy:
            body = sync_entry_writes(
                body, effective_auth, write_cap, meta.get('project'), meta['report'],
                review=bool(meta.get('review')), action=effective_action, strict=strict_dispatch(),
            ).strip()
    body = normalize_actions(body)
    if legacy and body_path.stat().st_mtime <= path.stat().st_mtime:
        return text
    prev_push = bool(meta_grants(meta).get('push'))
    next_push = bool(next_facts['push'])
    # 旧版本可能已把推送许可错写进外层授权段（例如动作写「不推送」）；与结构化事实不一致就重渲染。
    rendered_push_note = PUSH_NOTE in outer_text or bool(re.search(r'^推送范围[：:]', outer_text, re.M))
    inferred_push = bool(meta.get('inferred_push'))
    expected_push_note = next_push and not next_facts['deploy_test']
    auth_changed = (
        effective_auth != list(meta.get('auth') or [])
        or effective_target != meta.get('deploy_target')
        or prev_push != next_push
        or rendered_push_note != expected_push_note
        or (expected_push_note and inferred_push and FEATURE_PUSH_NOTE not in outer_text)
    )
    body_has_action = bool(declared_action(body))
    need_set_outer_explicit = bool(explicit_outer_action) and current_outer_action != explicit_outer_action
    need_set_outer_inherited = (not explicit_outer_action) and (not body_action) and bool(effective_action) and current_outer_action != effective_action
    need_remove_outer_inherited = (not explicit_outer_action) and bool(body_action) and inherited_outer and bool(current_outer_action)
    outer_action_changed = need_set_outer_explicit or need_set_outer_inherited or need_remove_outer_inherited
    action_meta_changed = bool(effective_action) and (
        parse_actions(effective_action) != list(meta.get('actions') or [])
        or effective_action != prev_action
    )
    if body == old and not auth_changed and not outer_action_changed and not action_meta_changed:
        return text
    task_name = meta.get('name') or path.name[:-len('.brief.md')]
    if auth_changed:
        require_deploy_target(effective_auth, effective_target, meta.get('project'), relaunch_name=task_name)
    if body != old:
        if not old or not body_span:
            raise ValueError(f'{body_path} 比 brief 新，但无法自动换进 {path}（旧任务没记录正文快照，或 brief 已被 worktree 改写）。\n'
                             f'要用新正文：fleet-go new <新名字> ... --body {shlex.quote(str(body_path))}\n'
                             f'确认沿用当前 brief：fleet-go relaunch {shlex.quote(str(path))} --keep-brief')
        text = replace_body_span(text, body_span, body)
        meta['body_text'] = body
        body_span = find_body_span(text, meta)
    if need_set_outer_explicit:
        text = set_tool_action_line(text, meta, explicit_outer_action, strip_body=False)
        meta.pop('inherited_outer_action', None)
        body_span = find_body_span(text, meta)
    elif need_set_outer_inherited:
        text = set_tool_action_line(text, meta, effective_action, strip_body=False)
        meta['inherited_outer_action'] = True
        body_span = find_body_span(text, meta)
    elif need_remove_outer_inherited:
        text = remove_tool_action_line(text, meta)
        meta.pop('inherited_outer_action', None)
        body_span = find_body_span(text, meta)
    elif body_has_action and not explicit_outer_action:
        meta.pop('inherited_outer_action', None)
    report = meta.get('report') or str(path.with_name(path.name.replace('.brief.md', '.md')))
    checkpoint = str(Path(report).with_suffix('.checkpoint.md'))
    if auth_changed:
        is_review_role = bool(meta.get('review') or meta.get('for') or (meta.get('type') or '').lower() == 'review')
        location = meta.get('on') or 'local'
        worktree_note = '合回推送后清本单worktree与分支，未合写明释放条件' if (meta.get('worktree') and can_write and not is_review_role) else ''
        shared_tree = bool(not meta.get('worktree') and not is_review_role and can_write)
        compact_block, values, _ = render_auth_section(
            effective_auth, name=task_name, report=report, checkpoint=checkpoint,
            project=meta.get('project'), deploy_target=effective_target, action=effective_action,
            orchestrator=(meta.get('type') == 'orchestrate'), is_review=is_review_role,
            review_readonly=bool(meta.get('review')), worktree_note=worktree_note,
            shared_tree=shared_tree, location=location, inferred_push=inferred_push,
        )
        text = replace_tool_auth_section(
            text, body_span=body_span, compact_block=compact_block,
            effective_auth=effective_auth, values=values, target=effective_target,
            project=meta.get('project'),
        )
        meta['auth'] = list(effective_auth)
        meta['deploy_target'] = effective_target
        meta['configured_auth'] = list(base_auth)
        meta['configured_deploy_target'] = base_target
        meta['configured_writes'] = list(configured_writes)
        meta['configured_entry_writes'] = list(configured_entry_writes)
        text = sync_brief_writes_and_scope(
            text, meta, can_write=can_write, effective_action=effective_action,
            report=report, checkpoint=checkpoint, name=task_name,
            configured_writes=configured_writes, configured_entry_writes=configured_entry_writes,
        )
        body = meta.get('body_text', body)
    repo = re.search(r'^仓库[ \t]*[:：][ \t]*([^\s，,；;（(]+)', body, re.M)
    entry_writes = entry_write_paths(body) if can_write else []
    if can_write and entry_writes:
        meta['configured_entry_writes'] = report_writes(entry_writes, report)
    if meta.get('object') or repo:
        previous = meta.get('object') or {}
        effective_writes = [p for p in report_writes([*meta.get('writes', []), *entry_writes], report) if p != report] if can_write else []
        meta['object'] = {**previous, 'repo': repo.group(1).strip('`') if repo else '', 'writes': effective_writes,
                          'environment': previous.get('environment', ''), 'question': previous.get('question', '')}
        text = re.sub(r'^对象: .*$', lambda m: '对象: ' + json.dumps(meta['object'], ensure_ascii=False), text, count=1, flags=re.M)
    meta['paths'] = list(dict.fromkeys([*meta.get('parameterPaths', []), *entry_paths(body)]))
    meta['body'], meta['body_text'] = str(body_path), body
    sync_meta_action(meta, text, effective_action)
    store_grants(meta, effective_action)
    refreshed_preflow = inspect_preflow(body, require_verify=bool(meta.get('persistent')) or verify_hint_required(effective_action, meta.get('auth', ())))
    meta['verify_missing'] = refreshed_preflow['verify_missing']
    meta['preflow'], meta['preflow_missing'] = refreshed_preflow['label'], refreshed_preflow['missing']
    print(f'已按 {body_path} 更新 brief 正文（修订块保留）：{path}', flush=True)
    return text


def ensure_principles(text, *, name='', report=None, location='local'):
    """relaunch/amend 重派时，缺执行共识的旧 brief 补上；已有则原样返回。"""
    if GUIDE_REF in text or 'references/operations.md' in text or '动手前先按工程共识想清楚' in text or '## 思维准则（每单首要' in text:
        return text
    lines = text.splitlines(keepends=True)
    return ''.join(lines[:2]) + brief_rule_line(name=name, location=location) + '\n' + ''.join(lines[2:])


ENTRY_SECTION = re.compile(r'^##?\s*入口\s*[:：]?\s*\n(.*?)(?=^##?\s|\Z)', re.M | re.S)
CONTEXT_TOPICS = {
    '.rankup/infra/alerts.md': re.compile(r'告警|\b(?:alert|alerts|issue)\b', re.I),
    '.rankup/infra/dev-workflow.md': re.compile(
        r'发布|部署|合并|合入|预发|灰度|发版|流水线|实现|改代码|本地提交|开发|修复|\b(?:PR|worktree|staging|TEST|deploy|release)\b', re.I),
    '.rankup/decisions.md': re.compile(r'决策|裁定|授权先例|DEC-\d+', re.I),
    'rankup': re.compile(r'resume|rankup|\bSEO\b|建站|接力|接班|项目记忆', re.I),
}


def collect_context_pointers(body, project, explicit_skills, *, action='', goal='', codex=False, worktree=False, local_cwd=True):
    """收集项目与全局 context-map 指针（只放路径，不全文硬塞）。"""
    pointers = []
    topic_text = '\n'.join(filter(None, (action, goal, ENTRY_SECTION.sub('', body))))
    repo_path = entry_repo(body)
    repo_dir = Path(repo_path).expanduser().resolve() if repo_path else None
    autoloaded = None
    if repo_dir:
        agents = repo_dir / 'AGENTS.md'
        # An explicit repo in the brief need not be the runner's cwd.
        if (codex and (worktree or (local_cwd and Path.cwd().resolve().is_relative_to(repo_dir)))
                and not (repo_dir / 'AGENTS.override.md').is_file()):
            autoloaded = agents.resolve()
        for candidate in (agents, repo_dir / 'CLAUDE.md', repo_dir / 'README.md'):
            if candidate.is_file():
                pointers.append(candidate)
    if project:
        for candidate in (
            project / '.agent-fleet/handbook.md',
            project / '.agent-fleet/README.md',
            project / '.rankup/INDEX.md',
        ):
            if candidate.is_file():
                pointers.append(candidate)
    mapped_skills = []
    if project:
        for rel, topic in CONTEXT_TOPICS.items():
            if rel != 'rankup' and topic.search(topic_text) and (project / rel).is_file():
                pointers.append(project / rel)
    if (project and (project / '.rankup').is_dir() and CONTEXT_TOPICS['rankup'].search(topic_text)
            and (Path.home() / '.agents/skills/rankup/SKILL.md').is_file()):
        mapped_skills.append('rankup')
    # 全局 ~/.agent-fleet/context-map.json（按规则匹配仓库/项目/正文）
    global_map = Path.home() / '.agent-fleet/context-map.json'
    if global_map.is_file():
        gdata = json.loads(global_map.read_text())
        if isinstance(gdata, dict):
            haystack = '\n'.join(filter(None, [str(repo_dir or ''), str(project or ''), body]))
            for rule_item in gdata.get('rules', []):
                if not isinstance(rule_item, dict):
                    continue
                pattern = rule_item.get('match')
                if not isinstance(pattern, str) or not pattern:
                    continue
                if re.search(pattern, haystack, re.I):
                    for s in rule_item.get('skills', []):
                        if isinstance(s, str) and (Path.home() / '.agents/skills' / s / 'SKILL.md').is_file():
                            mapped_skills.append(s)
                    for doc in rule_item.get('documents', []):
                        if isinstance(doc, str):
                            cand = Path(doc).expanduser().resolve()
                            if cand.is_file():
                                pointers.append(cand)
    # 项目级 .agent-fleet/context-map.json（兼容 context.json）
    for rel in ('.agent-fleet/context-map.json', '.agent-fleet/context.json'):
        context_map = (project / rel) if project else None
        if context_map and context_map.is_file():
            mapping = json.loads(context_map.read_text())
            if not isinstance(mapping, dict) or any(
                not isinstance(mapping.get(k, []), list) or any(not isinstance(v, str) for v in mapping.get(k, []))
                for k in ('skills', 'documents')
            ):
                raise ValueError(f'{context_map.name} 的 skills 和 documents 必须是字符串数组')
            mapped_skills.extend(skill for skill in mapping.get('skills', [])
                                 if skill != 'rankup' or CONTEXT_TOPICS['rankup'].search(topic_text))
            topics = {(project / rel).resolve(): topic for rel, topic in CONTEXT_TOPICS.items() if rel != 'rankup'}
            for doc in mapping.get('documents', []):
                candidate = Path(doc).expanduser()
                candidate = candidate if candidate.is_absolute() else project / candidate
                topic = topics.get(candidate.resolve())
                if topic and not topic.search(topic_text):
                    continue
                if not candidate.is_file():
                    raise ValueError('找不到项目文档：' + str(candidate))
                pointers.append(candidate)
            break
    for skill in dict.fromkeys([*mapped_skills, *explicit_skills]):
        if not re.fullmatch(r'[A-Za-z0-9_.-]+', skill):
            raise ValueError('Skill 名称无效：' + skill)
        candidate = Path.home() / '.agents/skills' / skill / 'SKILL.md'
        if not candidate.is_file():
            raise ValueError('找不到 Skill：' + str(candidate))
        pointers.append(candidate)
    unique = {}
    for pointer in pointers:
        resolved = pointer.resolve()
        if resolved != autoloaded:
            unique.setdefault(resolved, pointer)
    return list(unique.values())


def project_root(path):
    path = Path(path).expanduser().resolve()
    home = Path.home().resolve()
    for root in (path, *path.parents):
        if root == home:
            break
        if any((root / marker).is_dir() for marker in ('.agent-fleet', '.rankup')):
            return root
    return None


def resolve_project(explicit=None, repo=None):
    if explicit:
        return project_root(explicit)
    return (project_root(repo) if repo else None) or project_root(Path.cwd())


def scene_paths(root, warn=False):
    global_scenes = Path.home() / '.agent-fleet/scenes'
    builtin_dir = BLOCKS.parent / 'scenes'
    paths = {path.stem: path for path in builtin_dir.glob('*.md')} if builtin_dir.is_dir() else {}
    paths.update({path.stem: path for path in global_scenes.glob('*.md')})
    if root:
        paths.update({path.stem: path for path in (root / '.rankup/dispatch-scenes').glob('*.md')})
        paths.update({path.stem: path for path in (root / '.agent-fleet/scenes').glob('*.md')})
    if warn and any(path.parent.name == 'dispatch-scenes' for path in paths.values()):
        print('警告：请将旧场景从 .rankup/dispatch-scenes/ 迁到 .agent-fleet/scenes/。', file=sys.stderr)
    return dict(sorted(paths.items()))


def dispatch_scenes(root):
    scenes = {name: (dict(data), body) for name, (data, body) in BUILTIN_SCENES.items()}
    for name, path in scene_paths(root, warn=True).items():
        sections = re.split(r'^---[ 	]*$\n', path.read_text(), maxsplit=2, flags=re.M)
        if len(sections) != 3 or sections[0]:
            raise ValueError(f'{path} 缺少 JSON 场景文件头。')
        scenes[name] = (json.loads(sections[1]), sections[2].strip())
    return dict(sorted(scenes.items()))


def context(root):
    path = order.order_path()
    if path.is_file():
        order.pull_for_show(path)
        try:
            print(order.show_text(path, compact=True))
        except (OSError, ValueError):
            print('警告：调遣令无法读取，请运行 fleet-go doctor。', file=sys.stderr)
    if not any(os.getenv(k) for k in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID')):
        try:
            project = watch_store['seat_for'](root or Path.cwd()) or str(root or Path.cwd())
            scope = dict(owner=mini.dispatch_owner(), line=os.getenv('FLEET_LINE') or None, project=project)
            for event in watch_store['request']('lookback-mail', scope, remote=watch_store['remote_machine']()):
                print(event['summary'])
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f'回看通知暂时无法同步：{error}', file=sys.stderr)
    layers = []
    for label, directory in [('全局', Path.home() / '.agent-fleet'),
                             ('项目', root / '.agent-fleet' if root else None)]:
        readme = directory / 'README.md' if directory else None
        if readme and readme.is_file():
            first = next((line.lstrip('# ').strip() for line in readme.read_text().splitlines()[:60] if line.strip()), '')
            layers.append(f'{label}:{readme}' + (f'({first[:40]})' if first else ''))
    if layers:
        print('索引：' + ' · '.join(layers))
    scenes = dispatch_scenes(root)
    if scenes:
        builtin_names = set(BUILTIN_SCENES)
        builtin_list = [n for n in scenes if n in builtin_names]
        project_scenes = [(n, d['description']) for n, (d, _) in scenes.items() if n not in builtin_names]
        parts = ([','.join(builtin_list)] if builtin_list else []) + [f'{n}({desc})' for n, desc in project_scenes]
        print('场景：' + ' · '.join(parts))
    print('优先级：指令>调遣令>项目>全局>默认。')
    if root:
        from alerts_project import pickup, subscription
        try:
            _, products = subscription(root)
        except (OSError, ValueError) as error:
            print(f"项目告警登记有误：{error}")
            return
        if products:
            message = f"项目告警（{'、'.join(products)}）用 fleet alerts digest 查看。程序在修的等结果，误报修监控根因，真故障修好后按授权重新上线并验证。"
            try:
                pending = pickup(watch_store, root, products)
                if pending:
                    message += f"待处理 {len(pending)} 条 " + "、".join(e["run"] for e in pending)
                    message += "。" + pending[0]["summary"]
            except (OSError, ValueError, subprocess.SubprocessError):
                message += "通知暂时无法同步。"
            print(message[:300])


def memory_findings(paths):
    entries = []
    for path in paths:
        if not path.is_file():
            continue
        lines = path.read_text().splitlines()
        limit = 60 if path.name == 'README.md' else 150
        if len(lines) > limit:
            yield '警告', path, f'超过 {limit} 行；合并或精简规则'
        dated = 0
        for n, line in enumerate(lines, 1):
            if re.search(r'用户\s*(?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}|[“「『"‘][^”」』"’\n]{40,}[”」』"’]', line):
                yield '警告', path, f'第 {n} 行疑似原话；提炼规则，原话移到记录'
            dated += bool(re.search(r'(?<!\d)(?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}(?!\d)|\d{1,2}月\d{1,2}日', line))
            if re.search(r'禁止|一律|从不', line) and '适用' not in line:
                yield '警告', path, f'第 {n} 行使用绝对词；补充「适用」条件'
            item = re.match(r'^\s*(?:[-*+] |\d+[.)、] )(.+)', line)
            if item:
                normalized = re.sub(r'[\W_]+', '', item[1].split('适用', 1)[0].casefold())
                if len(normalized) >= 8:
                    earlier = next(((p, i) for p, i, other in entries
                                    if difflib.SequenceMatcher(None, normalized, other).ratio() >= .85), None)
                    if earlier:
                        yield '警告', path, f'第 {n} 行近似重复于 {earlier[0]}:{earlier[1]}；合并条目'
                    entries.append((path, n, normalized))
        if dated >= 3 and dated * 5 >= len(lines):
            yield '警告', path, '日期密度过高；将事件移到记录'
        for finding in secret_findings('\n'.join(lines)):
            yield '错误', path, finding + '从规则移出并轮换凭据'


def machine_checks(source, config):
    import tempfile

    def git(repo, *args, **env):
        try:
            result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True, timeout=5,
                                    env={**os.environ, 'GIT_OPTIONAL_LOCKS': '0', 'GIT_TERMINAL_PROMPT': '0', **env})
            return result.stdout.strip() if result.returncode == 0 else ''
        except (OSError, subprocess.SubprocessError):
            return ''

    def check_order_lag(repo, head, remote):
        if remote and remote[0] == head:
            return
        counts = git(repo, 'rev-list', '--left-right', '--count', head + '...' + remote[0]) if remote else ''
        if remote and not counts:
            # 远端新提交尚未拉取。只借用本地对象，在临时目录补齐历史，不移动任何引用。
            objects = git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
            with tempfile.TemporaryDirectory(prefix='fleet-doctor-') as tmp:
                env = dict(GIT_OBJECT_DIRECTORY=tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES=objects)
                git(repo, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
                    '--no-recurse-submodules', '--refmap=', 'origin', 'HEAD', **env)
                counts = git(repo, 'rev-list', '--left-right', '--count', head + '...' + remote[0], **env)
        label = '' if counts else '（按上次拉取记录）'
        counts = counts or git(repo, 'rev-list', '--left-right', '--count', head + '...@{upstream}')
        if counts:
            ahead, behind = map(int, counts.split())
            if max(ahead, behind) > 5:
                print(f'警告：全局配置仓领先 {ahead} 条、落后 {behind} 条{label}，调遣令可能未同步。')

    def main_clone(repo):
        common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
        return Path(common).parent if common else repo

    runtime = Path.home() / '.agent-fleet/runtime'
    release = Path(source)
    if release.parent == runtime:
        print('运行版本：' + (release / '.fleet-release').read_text().strip())
        source = Path(os.environ.get('FLEET_SOURCE_REPO') or mini.CONFIG.get('source_repo') or str(Path.home() / 'PROJECT/yan-skills'))
    source = main_clone(Path(source))
    for name, repo, remote_ref in [('源码仓', source, 'refs/heads/main'), ('全局配置仓', Path(config), 'HEAD')]:
        head = git(repo, 'rev-parse', 'HEAD') if repo.is_dir() else ''
        if not head:
            print(f'{name}：未取到；请检查安装和 Git 路径')
            continue
        remote = git(repo, 'ls-remote', 'origin', remote_ref).split()
        if name == '全局配置仓':
            check_order_lag(repo, head, remote)
        if not remote:
            print(f'{name}：远端未取到；运行 git -C {shlex.quote(str(repo))} ls-remote origin {remote_ref}')
        elif head != remote[0] or git(repo, 'status', '--porcelain'):
            print(f'{name}：与远端有差异；先运行 git -C {shlex.quote(str(repo))} status')
        else:
            print(f'{name}：与远端一致（{head[:12]}）')

    fleet_skill = runtime / 'current/agent-fleet/skill'
    if not fleet_skill.is_dir():
        fleet_skill = source / 'agent-fleet/skill'
    for name, expected in [('agent-fleet', fleet_skill), ('rankup', source / 'rankup')]:
        link = Path.home() / '.agents/skills' / name
        if link.is_symlink() and expected.is_dir() and link.resolve() == expected.resolve():
            print(f'Skill {name}：软链目标正确')
        else:
            dest = shlex.quote(str(link))
            print(f'Skill {name}：软链目标有差异；移走旧安装后修复：test ! -e {dest} && test ! -L {dest} && '
                  f'ln -s {shlex.quote(str(expected))} {dest}')

    skill_source = Path.home() / '.agents/skills'
    for target in (Path.home() / '.codex/skills', Path.home() / '.claude/skills',
                   Path.home() / '.gemini/config/skills', Path.home() / '.grok/skills'):
        missing = [p.name for p in skill_source.iterdir() if (p / 'SKILL.md').is_file()
                   and not (target / p.name / 'SKILL.md').is_file()] if skill_source.is_dir() else []
        print(f'Skill 目录 {target}：' + (f'缺少 {len(missing)} 项；运行全局 link.sh --check 检查' if missing else '完整'))

    script = Path(config) / 'link.sh'
    if script.is_file():
        try:
            result = subprocess.run(['bash', str(script), '--check'], capture_output=True, timeout=5, cwd=config)
            print('全局软链：' + ('通过' if result.returncode == 0 else
                                  f'有差异；运行 bash {shlex.quote(str(script))} --check 检查'))
        except (OSError, subprocess.SubprocessError):
            print('全局软链：未取到')


def recently_used_scenes(root, cutoff):
    if not root:
        return set()
    try:
        _, rows = ledger_rows()
    except ValueError:
        return set()
    recent = set()
    for row in rows:
        if not isinstance(row, dict) or not row.get('project') or Path(row['project']).expanduser().resolve() != root:
            continue
        try:
            stamp = (row.get('startedAt') or row['date']).replace('Z', '+00:00')
            date = datetime.datetime.fromisoformat(stamp).timestamp()
        except (KeyError, TypeError, ValueError):
            continue
        if date >= cutoff:
            recent.update(row.get('scenes', []))
    return recent


def doctor(root):
    global_layer = Path.home() / '.agent-fleet'
    builtin = BLOCKS.parent / 'scenes'
    scenes = {name: path for name, path in scene_paths(root, warn=True).items() if path.parent != builtin}
    layers = [(global_layer, sorted((global_layer / 'scenes').glob('*.md')))]
    if root:
        layers.append((root / '.agent-fleet', list(scenes.values())))
    for directory, paths in layers:
        for level, path, message in memory_findings([*(directory / name for name in
                                                       ('README.md', 'lessons.md', 'patrol-brief.md')), *paths]):
            print(f'{level} {path}：{message}；编辑：${{EDITOR:-vi}} {shlex.quote(str(path))}')
    if root:
        if len(scenes) > 20:
            print('警告 项目场景超过 20 个；运行 fleet-go scenes 后合并或归档')
        env_file = root / '.agent-fleet/.env'
        if env_file.exists() and not order.git_ok(root, 'check-ignore', '-q', '--', str(env_file)):
            print(f'错误 {env_file} 未被 Git 忽略；在项目 .gitignore 加入 /.agent-fleet/.env，再运行 git check-ignore .agent-fleet/.env（已跟踪的文件需先移出索引）')
    path = order.order_path()
    if path.is_file():
        try:
            orders, _ = order.load(path)
            for executor, item in orders.items():
                if not item.active(order.now_local()):
                    print(f'过期调遣令 {executor}；修复：fleet-go order clear {executor}')
        except (ValueError, OSError):
            print(f'警告 调遣令无法读取；检查：${{EDITOR:-vi}} {shlex.quote(str(path))}')

    source = Path(__file__).resolve().parents[2]
    print('## 本机')
    target = path.resolve()
    config = order.repository(target) if target.parent.is_dir() else None
    machine_checks(source, config or global_layer)
    cutoff = time.time() - 90 * 86400
    recent = recently_used_scenes(root, cutoff) if scenes else set()
    if not mini.on_mini():
        print('## 远端执行机')
        fetched = False
        if mini.REMOTE_BIN:
            script = mini.PATH_FIX + mini.REMOTE_FLEET + 'import base64,datetime,json,os,shlex,subprocess,sys\nfrom pathlib import Path\n'
            script += '\n'.join(inspect.getsource(fn) for fn in (machine_checks, recently_used_scenes, ledger_rows))
            script += """
bin_path, config, project, cutoff = json.loads(base64.b64decode(sys.argv[1]))
binary = remote_fleet(bin_path)
machine_checks(binary.parents[2], config)
print(json.dumps(sorted(recently_used_scenes(Path(project).resolve() if project else None, cutoff))))
"""
            try:
                remote_project = mini.remote_path(str(root)) if scenes else None
                result = mini.call(script, [mini.REMOTE_BIN, mini.remote_path(str(config or global_layer)),
                                            remote_project, cutoff], timeout=25)
                if result.returncode == 0:
                    checks, used = result.stdout.rstrip().rsplit('\n', 1)
                    recent.update(json.loads(used))
                    print(checks)
                    fetched = True
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        if not fetched:
            print('未取到；检查远端连接和 FLEET_MINI_BIN 后重跑 fleet-go doctor')
    for name, path in scenes.items():
        if name not in recent and path.stat().st_mtime < cutoff:
            print(f'候选删除场景 {name}：已取得的账本中 90 天内无使用记录；先查看：cat {shlex.quote(str(path))}')


def select_scenes(args, body, project):
    if args.scene == 'none':
        return []
    scenes = dispatch_scenes(project)
    if args.scene is not None:
        names = list(dict.fromkeys(name.strip() for name in args.scene.split(',')))
        unknown = [name for name in names if name not in scenes]
        if unknown:
            hint = fix_hint(lambda argv: replace_option(argv, '--scene', 'none'))
            raise ValueError('未知场景：' + ', '.join(unknown) + '。请用 fleet-go scenes 查看。' + hint)
    else:
        query = re.sub(r'^##?\s*入口[^\n]*\n.*?(?=^##?\s|\Z)', '', body, flags=re.M | re.S)
        query = ((args.goal or '') + '\n' + query).casefold()
        auth_tokens = [a.strip() for a in str(args.auth or '').split(',') if a.strip()]
        wants_review = bool(args.review or args.for_name or (args.type or '').lower() == 'review' or 'review' in auth_tokens)
        def is_review_scene(name, data):
            scene_auth = [a.strip() for a in str(data.get('auth') or '').split(',') if a.strip()]
            return name == 'readonly-review' or 'review' in scene_auth
        names = [name for name, (data, _) in scenes.items()
                 if (wants_review or not is_review_scene(name, data))
                 and any(keyword.casefold() in query for keyword in data['keywords'] if keyword.strip())]
        if not names and wants_review and 'readonly-review' in scenes:
            names = ['readonly-review']
        if len(names) > 1:
            message = '匹配多个场景：' + ', '.join(names) + '。请指定 --scene <名> 或 --scene none。'
            print('提示：' + message + ' 本次跳过自动场景。', file=sys.stderr)
            return []
        if names:
            print('已自动带场景 ' + names[0], file=sys.stderr)
    return [(name, *scenes[name]) for name in names]


def scene_default(scenes, field):
    values = {data[field] for _, data, _ in scenes if data.get(field)}
    if len(values) > 1:
        option = '档位（如 --terra、--sol、--astra、--tier）' if field == 'tier' else '--' + field
        message = f'场景默认值冲突，请显式指定 {option}。'
        print('提示：' + message + ' 本次使用命令默认值。', file=sys.stderr)
        return None
    return next(iter(values), None)


def entry_repo(text):
    entry_match = ENTRY_SECTION.search(text)
    entry = entry_match.group(1) if entry_match else ''
    match = re.search(r'^[ \t]*(?:[-*][ \t]*)?仓库[ \t]*[:：][ \t]*([^\s，,；;（(]+)', entry, re.M)
    if not match:
        return None
    raw = match.group(1).strip('`')
    return os.path.expanduser(raw) if raw == '~' or raw.startswith('~/') else raw


def dispatch_lessons(text):
    repo = entry_repo(text)
    if not repo or re.search(r'^## 派单场景 · ', text, re.M):
        return text
    text = re.sub(r'^项目派单经验：.*（派单前先读）\n?', '', text, flags=re.M)
    root = project_root(repo)
    if root:
        for name in ('infra/13-dispatch-kit.md', 'dispatch.md'):
            lesson = root / '.rankup' / name
            if lesson.is_file():
                line = f'项目派单经验：{lesson}（派单前先读）'
                print(line, flush=True)
                return text.replace('## 已知坑', '## 已知坑\n' + line, 1) if '## 已知坑' in text else text + '\n## 已知坑\n' + line + '\n'
    return text


def quota_fallback(target, review, original):
    if os.environ.get('FLEET_TRIAGE_DISPATCH') == '1':
        return None
    if target != 'gpt':
        return None
    now = order.now_local()
    try:
        orders, _ = order.load(now=now)
    except (OSError, order.OrderError, UnicodeDecodeError):
        orders = {}
    codex = orders.get('codex')
    stopped = codex and codex.active(now) and codex.state == '停用'
    if stopped and not codex.is_auto:
        return None
    exhausted = bool(stopped and codex.is_auto)
    resets_text = None
    try:
        quota = None if read_credits() else read_quota(Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs'))
        if quota and float(quota['usedPercent']) >= 100 and float(quota['resetsAt']) > time.time():
            exhausted = True
            resets_text = datetime.datetime.fromtimestamp(float(quota['resetsAt'])).astimezone().isoformat(timespec='minutes')
    except (OSError, ValueError, TypeError, KeyError):
        pass
    if not exhausted:
        return None
    if not resets_text and stopped and codex.until_raw and codex.until_raw != order.NO_LIMIT:
        resets_text = codex.until_raw
    until_hint = f'（等 Codex 额度到 {resets_text}）' if resets_text else ''
    print(f'提示：Codex 订阅额度显示已耗尽{until_hint}，按点名继续派发（将排队等待 Codex 额度恢复，不改派其他执行者）。', file=sys.stderr)
    return None


def previous_run(candidates, meta, path, root):
    """Exact task identity wins over names. Admission also covers runs outside status's 24h window."""
    task = meta.get('task_id')
    def matches(row):
        if task and row.get('taskId'):
            return task == row['taskId']
        return row.get('briefPath') == str(path)
    if task:
        state = root / '.task-admission' / (hashlib.sha256(task.encode()).hexdigest() + '.json')
        if state.is_file():
            last = json.loads(state.read_text()).get('lastRun')
            if last and re.fullmatch(r'[\w-]+', last):
                return next((r for r in candidates if r.get('runId') == last), {'runId': last})
    result = next((r for r in candidates if matches(r)), None)
    if result or meta.get('execution') != 'local':
        return result
    # Pre-admission briefs have no durable lastRun. Only scan on a status miss.
    for directory in [root, *sorted(root.parent.glob('runs-archive-*'), reverse=True)]:
        for f in sorted(directory.glob('*.json'), reverse=True):
            if '.' in f.stem: continue
            try:
                raw = f.read_text()
                if (not task or task not in raw) and str(path) not in raw: continue
                row = json.loads(raw)
            except (ValueError, OSError):
                continue
            if isinstance(row, dict) and row.get('detach') and matches(row):
                return row
    return None


def relaunch(name, to=None, tier=None, fast=False, no_fast=False, luna=False, high=False, xhigh=False, max=False, low=False, on=None, pull=False, sol=False, after=None, worktree_base=None, override_order=None, local_reason=None, astra=False, keep_brief=False, model=None, no_wait=False, new_session=False, *, terra=False, medium=False, persistent=False):
    """复用既有 brief 元信息启动；amend 重启与独立 relaunch 共用此入口。"""
    if mini.on_mini() and (on is None or (on == 'local' and not (local_reason or '').strip())):
        if on is None:
            print('提示：检测到已在 Mini 本机运行，自动使用 --on local（不放宽授权）。', file=sys.stderr)
        on = 'local'
        local_reason = (local_reason or '').strip() or '已在 Mini 本机运行'
    if local_reason and on != 'local':
        print('提示：--local-reason 仅用于 --on local，已忽略。', file=sys.stderr)
    path, meta = locate(name)
    if meta.get('neon_autocompact'):
        store_grants(meta)
    if meta.get('scope_error'):
        raise ValueError(meta['scope_error'])
    require_deploy_target(meta.get('auth') or (), meta.get('deploy_target'), meta.get('project'), relaunch_name=name)
    # 缺失 task_id 的旧 brief 不在此随机生成，交由账本 buildRow 按 resumedFrom / 同名链继承，避免过渡期拆单。
    old_to = meta['to']
    old_tier = raw_gpt_tier(meta) if old_to == 'gpt' else meta.get('tier')
    name = meta.get('name') or path.name[:-len('.brief.md')]
    candidates = [r for r in running(False, name=name, brief=str(path)) if r.get('briefPath') == str(path) or r.get('name') == name]
    if any(r.get('status') in ('running', 'queued', 'parked', 'waiting', 'unreachable') for r in candidates):
        raise ValueError('同名任务仍未结束；需要重启请用 amend --restart，未重复派发。')
    candidates.sort(key=lambda r: r.get('startedAt') or r.get('runId') or '', reverse=True)
    runs_root = Path(os.environ.get('AGENT_FLEET_RUNS_DIR', str(Path.home() / '.agent-fleet/runs')))
    fresh = any((new_session, to, tier, model, terra, sol, luna, astra, persistent and old_tier != 'astra'))
    if old_to == 'gemini-app' and not fresh and (candidates or Path(meta['report']).exists()):
        raise ValueError('桌面版任务结束后对话已关闭，重派请使用 --new-session。')
    previous = None if fresh else previous_run(candidates, meta, path, runs_root)
    if not fresh and not previous and candidates:
        raise ValueError('同名历史无法匹配本单，未开启新会话。新开需显式 --new-session。')
    resume_id = previous and previous.get('runId')
    if previous and (not resume_id or not re.fullmatch(r'[\w-]+', resume_id)):
        raise ValueError('原任务没有有效 runId，无法续跑；新开需显式 --new-session。')
    if resume_id:
        location = previous.get('location', 'local')
        if on and on != location:
            raise ValueError('原会话在另一台机器上，切换位置需显式 --new-session。')
        on = location
        if fast or no_fast or worktree_base is not None:
            raise ValueError('原会话保留原服务档和工作区，更改请显式 --new-session。')
    target_to = to or old_to
    if resume_id and target_to == 'claude' and not str(meta.get('model') or '').startswith('claude-sub:'):
        raise ValueError('原会话使用 Claude API。Claude 订阅需使用 --new-session；API 任务须显式选择 --to claude-api。')
    eff_model = model if model is not None or os.environ.get('FLEET_AUTO_FALLBACK_SOURCE') else (meta.get('model') if target_to == old_to else None)
    if not resume_id and target_to == 'claude':
        eff_model = claude_dispatch_model(target_to, tier or (old_tier if old_to == 'claude' else None), on)
    if target_to == 'gemini-app':
        eff_model = desktop_model(eff_model)
    override = override_order or meta.get('order_override')
    queue_reroute = os.environ.pop('FLEET_QUEUE_REROUTE', None) == '1'
    auto_fallback_src = os.environ.get('FLEET_AUTO_FALLBACK_SOURCE')
    relaunch_explicit_to = bool(to or terra or sol or luna or astra or tier) and not queue_reroute and not auto_fallback_src
    relaunch_explicit_model = bool(model) and not queue_reroute and not auto_fallback_src
    if queue_reroute or auto_fallback_src:
        explicit_to = False
        explicit_model = False
        explicit_route = False
    elif relaunch_explicit_to or relaunch_explicit_model:
        explicit_to = relaunch_explicit_to
        explicit_model = relaunch_explicit_model
        explicit_route = True
    else:
        explicit_to = meta.get('explicit_to', True)
        explicit_model = meta.get('explicit_model', True)
        explicit_route = meta.get('explicit_route', True)
    gemini_fallback_reason = None
    # 显式重派 --to gemini 且未点名 --model 时，按 Gemini 新默认（apily-neon 优先，停用落 agy）解析。
    if not resume_id and target_to == 'gemini' and not eff_model and not queue_reroute and not auto_fallback_src and (to == 'gemini' or explicit_route is False):
        gem_default = order.default_gemini_route()
        if gem_default.get('route') == 'apily-neon':
            eff_model = 'apily-neon'
            if not (low or high or xhigh or max):
                xhigh = True
        elif gem_default.get('route') == 'agy':
            eff_model = None
            gemini_fallback_reason = f'默认 apily-neon（Apily 接口）不可用（{gem_default["reason"]}），改用 agy（agy 订阅）'
            print(f'提示：{gemini_fallback_reason}。', file=sys.stderr)
        elif not override:
            raise ValueError(gem_default.get('unavailable') or '调遣令同时停用 apily 与 gemini-sub，无法派单。')
    original = ', '.join([gpt_tier(meta)] + [f'--{k}' for k, v in [('terra', terra), ('sol', sol), ('astra', astra), ('luna', luna), ('fast', fast), ('no-fast', no_fast), ('low', low), ('high', high), ('xhigh', xhigh), ('max', max)] if v])
    attempt = SimpleNamespace(attempt_id=str(uuid.uuid4()), name=name)
    fallback = None if resume_id else dispatch_gate(attempt, 'order', lambda: quota_fallback(to or meta['to'], meta.get('review'), original))
    if fallback:
        to = 'openai'
        eff_model = None
        fast = no_fast = luna = high = xhigh = max = low = terra = sol = astra = False
        meta['fallback_deviation'] = fallback
    deviation = dispatch_gate(attempt, 'order', lambda: order.gate(order_key(to or meta['to'], eff_model), override, model=eff_model))
    text = path.read_text()
    if not keep_brief:
        text = refresh_body(path, meta, text)
    text = sanitize_secrets(text)
    if fallback:
        lines = text.splitlines(keepends=True)
        text = ''.join(lines[:2]) + '\n' + fallback + '\n' + ''.join(lines[2:])
    if deviation:
        meta['order_override'] = override
        if '调遣令偏差：' not in text:
            lines = text.splitlines(keepends=True)
            text = ''.join(lines[:2]) + '\n' + deviation + '\n' + ''.join(lines[2:])
    verdict = report_final(meta)
    if verdict:
        print(f'提示：{name} 已出最终报告（{verdict}），通常建议开返修新单（{rework_command(name)}）；按要求继续重派。', file=sys.stderr)
    prev_stages_run_id = None
    prev_wait_run_id = None
    for previous in candidates:
        run_id = str(previous.get('runId') or '').strip()
        if not re.fullmatch(r'[\w-]+', run_id):
            continue
        # Wait receipts are written independently of stage planning. A
        # relaunch must not revive an old yield; pass an exact historical
        # receipt to the new runner for read-only reconciliation instead.
        old_task = previous.get('taskId')
        task_id = meta.get('task_id')
        same_task = (old_task == task_id if old_task and task_id
                     else previous.get('briefPath') == str(path))
        if prev_wait_run_id is None and same_task:
            try:
                receipt = json.loads((runs_root / f'{run_id}.wait-receipt.json').read_text())
                if isinstance(receipt, dict) and receipt.get('condition'):
                    prev_wait_run_id = run_id
            except (OSError, ValueError):
                pass
        stages_file = runs_root / f'{run_id}.stages.json'
        if prev_stages_run_id is None and stages_file.is_file():
            try:
                stages_data = json.loads(stages_file.read_text())
                if isinstance(stages_data, dict) and stages_data.get('stages'):
                    prev_stages_run_id = run_id
            except (OSError, ValueError):
                pass
    if prev_stages_run_id:
        meta['previous_stages_run_id'] = prev_stages_run_id
    else:
        meta.pop('previous_stages_run_id', None)
    if prev_wait_run_id:
        meta['previous_wait_run_id'] = prev_wait_run_id
    else:
        meta.pop('previous_wait_run_id', None)
    target = to or meta['to']
    if tier and target not in ('claude', 'claude-api'):
        raise ValueError('--tier 仅用于 --to claude|claude-api。')
    if (terra or sol or luna or astra) and target != 'gpt':
        raise ValueError('--terra、--sol、--luna 和 --astra 仅用于 --to gpt。')
    if fast and target != 'gpt':
        raise ValueError('--fast 仅用于 --to gpt。')
    if no_fast and target != 'gpt':
        raise ValueError('--no-fast 仅用于 --to gpt。')
    if max and target != 'gpt':
        raise ValueError('--max 仅用于 --to gpt。')
    if target == 'gemini' and routing.is_agy_helium_model(eff_model):
        medium = False  # Helium 固定 xhigh。
    if (medium or persistent) and target != 'gpt':
        raise ValueError('--medium 和 --persistent 仅用于 --to gpt。')
    effort_flags = dict(low=low, medium=medium, high=high, xhigh=xhigh, persistent=persistent, max=max)
    if (low or high or xhigh) and target not in ('gpt', 'gemini'):
        raise ValueError('--low、--high 和 --xhigh 仅用于 --to gpt|gemini。')
    if target == 'opencode':
        check_opencode_expiry()
    if model and target not in ('grok', 'gemini', 'gemini-app'):
        raise ValueError('--model 仅用于 --to grok|gemini|gemini-app。')
    if target == 'gemini' and eff_model and eff_model != 'agy' and not via_gateway(target, eff_model) and not routing.resolve_agy_model(eff_model):
        raise ValueError('--to gemini 的 --model 只接受网关路由名（如 apily-neon、bailian-qwen4-max）或 agy 模型名/简写（如 agy、agy-neon、agy-helium、agy-carbon、agy-sonnet、agy-opus、gemini-helium-xhigh）；不带 --model 走 Gemini 默认（apily-neon 优先，停用落 agy）。')
    if target == 'gpt':
        selected, eff_fast, eff_no_fast = resolve_gpt_options(
            terra=terra, sol=sol, luna=luna, astra=astra,
            fast=fast, no_fast=no_fast,
            **effort_flags,
            base_tier=old_tier if old_to == 'gpt' else routing.codex_default_tier(meta),
            base_fast=bool(meta.get('fast')) if meta['to'] == 'gpt' else None,
            base_no_fast=bool(meta.get('no-fast')) if meta['to'] == 'gpt' else False,
        )
        if selected != 'astra' and meta.get('persistent') and not any(effort_flags.values()):
            effort_flags['medium'] = True
    else:
        selected, eff_fast, eff_no_fast = None, False, False
        if sum([low, high, xhigh, max]) > 1:
            raise ValueError('--low、--high、--xhigh 和 --max 不能同用。')
    text = ensure_principles(dispatch_lessons(text), name=name, report=meta.get('report'), location=on or meta.get('on') or 'mini')
    if on != 'local' and not mini.available():
        hint = fix_hint(
            lambda argv: replace_option(replace_option(argv, '--on', 'local'), '--local-reason', 'Mini不可达改本机'),
            label='如确认改在本机执行，可复制修正命令：',
        )
        raise ValueError('Mini 不可达；请在 Mini 补齐（建 worktree、同步目录）后重派。' + hint)
    if target == 'gemini' and not via_gateway(target, eff_model) and meta.get('type') not in ('copy', 'translation') and not meta.get('bulk'):
        meta['gemini_agent'] = True
        if not resume_id and worktree_base is None and (meta.get('object') or {}).get('repo') and set(meta.get('actions') or []) != {'只读'}: worktree_base = ''
    else:
        meta.pop('gemini_agent', None)
    if target == 'gemini-app':
        if fresh:
            text = desktop_report(meta, text, attempt.attempt_id.replace('-', ''))
        worktree_base = desktop_workspace(meta, on or 'mini', worktree_base)
    recorded, recorded_location = recorded_worktree(meta)
    if recorded and not worktree_call({**recorded, 'action': 'exists'}, recorded_location)['exists']:
        rebuild = shlex.join(['fleet-go', 'worktree', 'recreate', str(path)])
        if not recorded.get('base'):
            rebuild += ' --base <原环境分支，如 origin/main>'
        raise ValueError(f"本单 worktree 已移除：{recorded['path']}\n先重建再重派：{rebuild}")
    if worktree_base is not None:
        location = on or 'mini'
        existing = meta.get('worktree')
        if existing and meta.get('worktree_location', 'local') != location:
            old = mini.local_path(existing['path']) if meta.get('worktree_location') == 'mini' else existing['path']
            repo = mini.local_path(existing['repo']) if meta.get('worktree_location') == 'mini' else existing['repo']
            text = text.replace(old, repo)
            for key in ('paths', 'writes', 'parameterPaths', 'configured_writes', 'configured_entry_writes'):
                if key in meta:
                    meta[key] = [repo + v[len(old):] if v == old or v.startswith(old + '/') else v for v in meta.get(key, [])]
            meta['object']['repo'] = repo
            meta['object']['writes'] = [repo + v[len(old):] if v == old or v.startswith(old + '/') else v for v in meta['object']['writes']]
            meta.pop('worktree')
        wt = meta.get('worktree') or prepare_worktree(name, (meta.get('object') or {}).get('writes') or meta.get('writes', []), worktree_base, location, (meta.get('object') or {}).get('repo') or None, desktop=target == 'gemini-app')
        if meta.get('worktree'):
            worktree_call(wt, meta.get('worktree_location', location))
        else:
            text = rewrite_worktree(text, meta, wt, location)
    meta['paths'] = list(dict.fromkeys([*meta.get('parameterPaths', meta.get('writes', [])), *entry_paths(text)]))
    text = normalize_brief(text, target, meta.get('report'))
    meta['auth'] = meta.get('auth', [])
    dispatch_gate(attempt, 'lint', lambda: checked(text, target, on or 'mini', True, target == 'gpt', meta.get('no_lint', False), project=meta.get('project'), auth=meta.get('auth', ()), review=meta.get('review', False), deploy_target=meta.get('deploy_target')))
    if target != meta['to']:
        meta.pop('tier', None)
        for option, products in [('tier', ['claude', 'claude-api']), ('review', ['gpt', 'grok', 'gemini', 'claude', 'claude-api', 'openai']),
                                 ('medium', ['gpt']), ('persistent', ['gpt']), ('low', ['gpt', 'gemini']), ('high', ['gpt', 'gemini']), ('xhigh', ['gpt', 'gemini']), ('max', ['gpt']), ('terra', ['gpt']), ('sol', ['gpt']), ('luna', ['gpt']), ('astra', ['gpt']), ('fast', ['gpt']), ('no-fast', ['gpt']), ('model', ['grok', 'gemini', 'gemini-app']), ('subagents', ['grok']),
                                 ('bulk', ['gemini'])]:
            if target not in products:
                meta.pop(option, None)
        if target == 'gpt':
            meta.pop('xhigh', None)
            meta.pop('max', None)
    action_text = (
        normalize_action_value(meta.get('amended_action'))
        or normalize_action_value(declared_action(text))
        or effective_meta_action(meta)
    )
    if action_text:
        sync_meta_action(meta, text, action_text)
    meta.update(to=target, name=name, brief=str(path), attemptId=attempt.attempt_id)
    if eff_model:
        meta['model'] = eff_model
    elif target != old_to or (target == 'claude' and not resume_id) or os.environ.get('FLEET_AUTO_FALLBACK_SOURCE'):
        meta.pop('model', None)
    meta['on'] = on or 'mini'
    meta['local_reason'] = local_reason if on == 'local' else None
    if on == 'local' and (local_reason or '').strip() and local_reason.strip() != '已在 Mini 本机运行' and '本机执行偏差：' + local_reason.strip() not in text:
        lines = text.splitlines(keepends=True)
        text = ''.join(lines[:2]) + '\n本机执行偏差：' + local_reason.strip() + '\n' + ''.join(lines[2:])
    if after is not None: meta['after'] = after
    meta['pull'] = pull
    if no_wait:
        meta['no_wait'] = True
    else:
        meta.pop('no_wait', None)
    if tier:
        meta['tier'] = tier
    if target == 'gpt':
        meta['tier'] = selected
        meta['terra'], meta['sol'], meta['luna'], meta['astra'] = (
            selected == 'terra', selected == 'sol', False, selected == 'astra'
        )
        meta['fast'], meta['no-fast'] = eff_fast, eff_no_fast
        meta['max'] = False
    if any(effort_flags.values()):
        meta.update(effort_flags)
    if target != 'gpt':
        for level in ('medium', 'persistent'):
            meta.pop(level, None)
    elif meta.get('persistent'):
        meta['verify_missing'] = inspect_preflow(meta.get('body_text', ''), require_verify=True)['verify_missing']
        print(PERSISTENT_HINT, file=sys.stderr)
    if target == 'gemini' and not via_gateway(target, eff_model) and not (meta.get('low') or meta.get('high') or meta.get('xhigh')):
        # agy 默认 high，省周额度；深度调研显式 --xhigh（2026-12-20）。
        meta['high'] = True
    pending = {str(path): text}
    if target == 'jev' and not meta.get('questions'):
        meta['questions'] = str(path.with_suffix('.questions.json'))
        pending[meta['questions']] = json.dumps({'decision': {'type': 'noul', 'instructions': text}}, ensure_ascii=False) + '\n'
    meta['dispatch_rerouted'] = bool(queue_reroute or fallback)
    meta['explicit_to'] = explicit_to
    meta['explicit_model'] = explicit_model
    meta['explicit_route'] = explicit_route
    relaunch_effort = 'low' if meta.get('low') else 'high' if meta.get('high') else 'xhigh' if meta.get('xhigh') else None
    requested_desc = (
        format_requested_desc(relaunch_explicit_to, relaunch_explicit_model, target, model, selected if target == 'gpt' else tier)
        if (relaunch_explicit_to or relaunch_explicit_model)
        else (meta.get('requested_route') or format_route_desc(target, eff_model, selected if target == 'gpt' else meta.get('tier'), relaunch_effort))
    )
    actual_desc = format_route_desc(target, eff_model, selected if target == 'gpt' else meta.get('tier'), relaunch_effort)
    meta['requested_route'] = requested_desc
    meta['actual_route'] = actual_desc
    meta['channel'] = order.channel_of(target, eff_model)
    meta['channel_label'] = order.channel_label(meta['channel'])
    explicit_reroute = (os.environ.get('FLEET_REROUTE_REASON') or '').strip()
    if explicit_reroute:
        meta['reroute_reason'] = explicit_reroute
    elif gemini_fallback_reason:
        meta['reroute_reason'] = gemini_fallback_reason
    elif fallback:
        meta['reroute_reason'] = 'quota-fallback:codex->openai'
    elif target != old_to:
        meta['reroute_reason'] = f'relaunch:{old_to}->{target}'
    elif target == 'gpt' and selected != old_tier:
        meta['reroute_reason'] = f'relaunch:tier:{old_tier}->{selected}'
    print_route_line(requested_desc, actual_desc, gemini_fallback_reason)
    if meta.get('neon_autocompact') or not isinstance(meta.get('grants'), dict) or meta['grants'].get('version') != GRANTS_VERSION:
        store_grants(meta)
    dispatch_gate(attempt, 'lint', lambda: launch(meta, resume_id, pending), category='preflight')


def diagnostic_path(value):
    """错误提示只显示形似路径的输入，隐藏误传正文及疑似秘密。"""
    text = str(value)
    if re.search(r'\s|sk-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{32,}|(?:token|password|secret|key)=', text, re.I):
        return '[输入已隐藏]'
    if not (text.startswith(('/', '~/', './', '../')) or '/' in text or Path(text).suffix):
        return '[输入已隐藏]'
    return text


def residuals(run, path, name):
    """只观察唯一任务标记，返回 PID 和归属；cwd 不能区分相邻任务。"""
    result = subprocess.run(['pgrep', '-fl', 'codex exec|grok.*(-p|--prompt-file)'], capture_output=True, text=True)
    if result.returncode not in (0, 1):
        raise ValueError(f'子命令 pgrep 失败：exit={result.returncode}；已停止，未重派。')
    found = []
    for line in result.stdout.splitlines():
        parts = line.split(maxsplit=1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid, cmdline = parts
        # ps 输出未保留 shell 引号；先在原始行识别 runId，不能因路径含引号漏掉。
        exact = bool(re.search(r'(?<![A-Za-z0-9_-])' + re.escape(run['runId']) + r'(?![A-Za-z0-9_-])', cmdline))
        try:
            tokens = shlex.split(line)
        except ValueError:
            tokens = line.split()
        exact = exact or (bool(run.get('resultPath')) and any(tokens[i:i + 2] == ['-o', run['resultPath']] for i in range(len(tokens) - 1)))
        related = str(path) in tokens or any(tokens[i:i + 2] == ['--name', name] for i in range(len(tokens) - 1))
        if exact or related:
            # 只输出识别依据，不打印任意参数，避免正文或秘密被带入诊断。
            summary = '编码执行器 [同一 runId]' if exact else '编码执行器 [brief/--name 匹配，参数已隐藏]'
            found.append((pid, exact, summary))
    return found


def restart(run, path, name, on=None, local_reason=None, relaunch_fn=relaunch):
    """amend 调用：等待本次停止；非 runId 明确归属的残留只告警，不误挡邻居。"""
    subprocess.run(['fleet', 'stop', run['runId']], check=True, capture_output=True, text=True)
    deadline = time.monotonic() + 60
    while True:
        row = next((r for r in running(False, name=name, brief=str(path)) if r['runId'] == run['runId']), None)
        stopped = row is not None and row.get('state', row.get('status')) == 'stopped'
        leftover = residuals(run, path, name)
        if stopped and not leftover:
            break
        if time.monotonic() >= deadline:
            for pid, _, summary in leftover:
                print(f'残留 PID={pid}：{summary}', file=sys.stderr)
            if not stopped:
                raise ValueError('fleet stop 后未确认 stopped 状态；修订已保留，未重派。')
            if any(exact for _, exact, _ in leftover):
                raise ValueError('同一 runId 进程仍有残留；修订已保留，未重派。')
            print('已确认 stopped，残留无法归属同一 runId，继续重新拉起。', file=sys.stderr)
            break
        time.sleep(0.5)
    relaunch_fn(name, on=on, local_reason=local_reason)


MACHINE_CURRENT_SECTION = re.compile(
    r'^## 当前有效口径（[^\n]+）\n.*?\n\n（本节是(?:唯一有效的最新口径|最新的业务口径)[^\n]*\n',
    re.M | re.S,
)
LEGACY_SECTION = re.compile(r'^## (?:最新补充|【修订[ \t]*\d*|(?:主线)?(?:续做|裁定)|补充裁定|当前有效口径)[^\n]*$', re.M)
LEGACY_POINTER = '旧补充已整节移入归档 {name}，其中含禁令和拒做记录，执行前必读。'


def strip_legacy_sections(text):
    """把旧格式的补充、修订、续做、裁定及手写同名节整节移出正文，返回 (正文, 移走的节数)。
    保留由 amend 生成的唯一标准「当前有效口径」节；其余手写同名节一并归档。
    不拆句、不挑内容搬回：旧节原样只留在归档里，正文另加一行指针。
    每节以下一个二级标题或样板首行为界，排在正文最后的节到文末为止。
    有任何一节分不清边界时整份不迁移，返回 (原文, None)。"""
    original, moved = text, 0
    boundary = re.compile(r'^(?:## |动手前先按工程共识|(?:只读|本地开发|测试环境部署|发布全流程|付费验证)授权（|授权块：|' + re.escape(rule()) + '|' + re.escape(EARLY_RULE[:12]) + '|' + re.escape(LEGACY_RULE[:12]) + ')', re.M)
    while True:
        machine = MACHINE_CURRENT_SECTION.search(text)
        machine_start = machine.start() if machine else -1
        head = next((m for m in LEGACY_SECTION.finditer(text) if m.start() != machine_start), None)
        if not head:
            return text, moved
        edge = boundary.search(text[head.end():])
        if edge:
            end = head.end() + edge.start()
        elif text[:head.start()].count('\n') > 5:
            end = len(text)
        else:
            return original, None
        text = text[:head.start()] + text[end:].lstrip('\n')
        moved += 1


def submodule_repo_slug(url, origin):
    """只解析 GitHub URL 或 Git 相对于根仓 origin 的写法。"""
    if url.startswith(('./', '../')):
        # Git 把 origin 当目录。../sibling.git 指向同 owner 的另一个仓库。
        parts = origin.split('/')
        while url.startswith(('./', '../')):
            relative, url = url.split('/', 1)
            if relative == '..':
                if not parts:
                    return ''
                parts.pop()
        return repo_slug('https://github.com/' + '/'.join([*parts, url]))
    if url.startswith(('https://github.com/', 'git@github.com:', 'ssh://git@github.com/')):
        return repo_slug(url)
    return ''


def task_submodule_repos(path, origin):
    """只从 origin 默认分支的本地追踪提交读取子模块清单及对应 gitlink。"""
    git = ['git', '-C', str(path)]
    head = subprocess.run(
        [*git, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}'],
        capture_output=True, text=True,
    )
    if head.returncode:
        return set()
    commit = head.stdout.strip()
    config = subprocess.run(
        [*git, 'config', '--no-includes', '--null', '--blob', commit + ':.gitmodules',
         '--get-regexp', r'^submodule\..*\.(path|url)$'],
        capture_output=True, text=True, errors='surrogateescape',
    )
    if config.returncode:
        return set()
    modules = {}
    for record in config.stdout.rstrip('\0').split('\0'):
        key, _, value = record.partition('\n')
        module, field = key.rsplit('.', 1)
        modules.setdefault(module, {}).setdefault(field, []).append(value)
    candidates = {}
    for fields in modules.values():
        paths, urls = fields.get('path', []), fields.get('url', [])
        if len(paths) == len(urls) == 1 and paths[0]:
            if slug := submodule_repo_slug(urls[0], origin):
                candidates.setdefault(paths[0], []).append(slug)
    if not candidates:
        return set()
    tree = subprocess.run(
        [*git, '--literal-pathspecs', 'ls-tree', '-r', '-z', commit, '--', '.gitmodules', *candidates],
        capture_output=True, text=True, errors='surrogateescape',
    )
    if tree.returncode:
        return set()
    entries = {}
    for record in tree.stdout.split('\0'):
        mode, _, entry_path = record.partition('\t')
        entries[entry_path] = mode.split(' ', 1)[0]
    if entries.get('.gitmodules') not in ('100644', '100755'):
        return set()
    return {slugs[0] for path, slugs in candidates.items() if len(slugs) == 1 and entries.get(path) == '160000'}


def merge_test_pr(args):
    """deploy-test 单合并 PR 的唯一入口：仓库限本单登记的根仓和子模块；合并前核验 PR 的 base 就是本单登记的那条内置测试分支、PR 头就是候选提交，不符就不合并。"""
    _, meta = locate(args.name)
    # 读结构化授权：修订收回部署（如改成只读）后即不可合并；同时仍要求顶层登记过 deploy-test，不比原口径更宽。
    if meta.get('triage_auto'):
        raise ValueError('自动分诊请用 fleet-go triage-pr merge 核验独立复核和测试。')
    facts = meta_grants(meta)
    if not facts.get('deploy_test') or 'deploy-test' not in (meta.get('auth') or []):
        raise ValueError(f'{args.name} 没有 deploy-test 授权，不能用这条命令合并。')
    target = facts.get('deploy_target') or meta.get('deploy_target')
    branch = deploy_merge_branch(target, meta.get('project'))
    if not branch:
        raise ValueError(f'{args.name} 的部署目标 {target} 没有登记可合入的测试分支（只能是 ' + '、'.join(TEST_MERGE_BRANCHES) + ' 之一），不能合并。')
    if not re.fullmatch(r'\d+', args.pr):
        raise ValueError('PR 号要写数字。')
    if not re.fullmatch(r'[0-9a-f]{40}', args.head):
        raise ValueError('--head 要写候选提交的完整 40 位 SHA。')
    slug, where = task_origin_repo(meta)
    if not slug:
        raise ValueError(f'读不出 {args.name} 登记的仓库（{where or "未登记"}）的 GitHub origin，未合并。在本单仓库所在的机器上运行；仓库只从本单登记定，不按当前目录猜。')
    if args.repo and (requested := repo_slug(args.repo)) != slug:
        allowed = {slug} | task_submodule_repos(where, slug)
        if requested not in allowed:
            raise ValueError('--repo 不在本单允许的仓库内，未合并。可合并：' + '、'.join(sorted(allowed)) + '。')
        slug = requested
    repo = ['-R', slug]
    # This fresh read is part of the merge, including when polling is suspended.
    guard = Path(__file__).with_name('github-guard.py')
    try:
        view = subprocess.run([sys.executable, str(guard), '--merge-preflight', slug, args.pr],
                              capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired as exc:
        raise ValueError(f'核对 PR #{args.pr} 超时，未合并。') from exc
    if view.returncode:
        raise ValueError(f'读不到 PR #{args.pr}，未合并：' + (view.stderr or '').strip()[:300])
    try:
        info = json.loads(view.stdout)
    except ValueError:
        raise ValueError(f'PR #{args.pr} 的信息读不出来，未合并。')
    if info.get('state') != 'OPEN':
        raise ValueError(f'PR #{args.pr} 不是打开状态（{info.get("state")}），未合并。')
    if info.get('baseRefName') != branch:
        raise ValueError(f'PR #{args.pr} 的 base 是 {info.get("baseRefName")}，本单只放行合入 {branch}：未合并。把 PR 的 base 改成 {branch} 再来，或交回派单方。')
    if info.get('headRefOid') != args.head:
        raise ValueError(f'PR #{args.pr} 的头是 {info.get("headRefOid")}，和候选提交 {args.head} 不一致：未合并。')
    merge = ['gh', 'pr', 'merge', args.pr, '--' + args.method, '--match-head-commit', args.head, *repo]
    print(f'已核验：{slug} 的 PR #{args.pr} 的 base 是 {branch}，头是候选提交。执行：' + ' '.join(merge), flush=True)
    sys.exit(subprocess.run(merge).returncode)


def triage_review_runs(maker, repo, pr, branch):
    root = review_record.runs_dir()
    rows = [review_record._read_json_dict(path) or {} for path in root.glob('*-detach-*.json')
            if path.name.count('.') == 1]
    prefix = re.fullmatch(r'(alert\d+-[\w-]+-g\d+-t)\d+', maker.get('name') or '')
    makers = [maker]
    if prefix:
        makers += [row for row in rows if row.get('triageAuto') and row.get('taskId')
                   and row.get('runId') != maker['runId'] and not row.get('review')
                   and row.get('auth') == maker.get('auth')
                   and re.fullmatch(re.escape(prefix[1]) + r'\d+', row.get('name') or '')]
    requests = {}
    for origin in makers:
        asks = root / (origin['runId'] + '.asks')
        if not asks.is_file():
            continue
        for line in asks.read_text().splitlines():
            ask = json.loads(line)
            review = ask.get('review') or {}
            if (ask.get('kind') == 'review' and review.get('repo') == repo
                    and review.get('focus', '').startswith(f'自动分诊 PR #{pr} {branch}，')):
                requests[ask['id']] = (origin, review)
    runs = []
    for row in rows:
        binding = requests.get(row.get('reviewRequestId'))
        if not binding or not row.get('review') or not row.get('readonly'):
            continue
        origin, request = binding
        if row.get('forTaskId') != origin['taskId'] or row.get('runId') == origin['runId']:
            continue
        if row.get('status') == 'done' and (not origin.get('sessionId') or not row.get('sessionId')
                                            or row['sessionId'] == origin['sessionId']):
            continue
        if row.get('auth') != ['review'] or row.get('actions') != ['只读']:
            continue
        if row.get('candidateSha') not in [item.split('..')[-1] for item in request['ranges']]:
            continue
        runs.append({**row, 'reviewRanges': request['ranges']})
    return sorted(runs, key=lambda row: row.get('startedAt', ''))


def triage_pr_merge_branch(registration, tier, requested, slug, where, service=None):
    registered_repos = set()
    if tier == 'prod':
        registered_repos.update(merge_branches_by_repo(registration))
        registered_repos.update(merge_branches_by_service(registration))
    if requested != slug and requested not in registered_repos and requested not in task_submodule_repos(where, slug):
        raise ValueError('PR 仓库超出已登记项目。')
    return registered_merge_branch(registration, tier, requested, service)


def triage_pr(args):
    """Request bound review or consume it for the registered alert's PR."""
    _, meta = locate(args.name)
    maker_id = os.environ.get('FLEET_DETACHED_RUN_ID') or os.environ.get('FLEET_SLOT_RUN_ID', '')
    if not meta.get('triage_auto') or not re.fullmatch(r'[\w-]+', maker_id):
        raise ValueError('该入口仅供自动分诊执行单使用。')
    maker = review_record._read_json_dict(review_record.runs_dir() / (maker_id + '.json')) or {}
    if not maker.get('triageAuto') or not maker.get('taskId') or maker['taskId'] != meta.get('task_id'):
        raise ValueError('当前运行与自动分诊任务不匹配。')
    facts = meta_grants(meta)
    if not (facts.get('deploy_test') or facts.get('deploy_prod')):
        raise ValueError('当前分诊任务没有部署授权。')
    target = facts.get('deploy_target')
    slug, where = task_origin_repo(meta)
    requested = repo_slug(args.repo) if args.repo else slug
    if not slug or not requested:
        raise ValueError('PR 仓库超出已登记项目。')
    if not re.fullmatch(r'[0-9a-f]{40}', args.head):
        raise ValueError('--head 须为完整候选提交。')
    project_repo, _ = task_origin_repo({'project': meta.get('project')})
    if not project_repo:
        raise ValueError('无法核对登记项目的 GitHub 仓库。')
    # 读取 GitHub 项目默认分支上的登记，候选工作树与 --base 都不能授予发布分支权限。
    encoded = subprocess.check_output(
        ['gh', 'api', f'repos/{project_repo}/contents/.agent-fleet/project.json', '--jq', '.content'],
        text=True, timeout=25,
    )
    registration = (json.loads(base64.b64decode(encoded)).get('deployTargets') or {}).get(target) or {}
    tier = 'prod' if facts.get('deploy_prod') else 'test'
    branch = triage_pr_merge_branch(registration, tier, requested, slug, where, args.service)
    if branch is None:
        services = merge_branches_by_service(registration).get(requested)
        if services:
            raise ValueError(f'仓库 {requested} 须通过 --service 选择已登记的生产服务：' + '、'.join(sorted(services)) + '。')
        if args.service is not None:
            raise ValueError(f'仓库 {requested} 没有服务 {args.service} 的分支登记。')
        raise ValueError(f'项目发布目标 {target} 缺少仓库 {requested} 的有效 {tier} 发布分支登记。')
    if args.base and args.base != branch:
        raise ValueError(f'本单只允许合入登记的发布分支 {branch}。')
    branch_ref = urllib.parse.quote(branch, safe='/')
    pr = json.loads(subprocess.check_output(
        ['gh', 'pr', 'view', str(args.pr), '-R', requested, '--json',
         'state,headRefOid,baseRefName,baseRefOid,mergeCommit,statusCheckRollup'],
        text=True, timeout=25,
    ))
    if pr.get('headRefOid') != args.head or pr.get('baseRefName') != branch:
        raise ValueError('远端 PR 的头或目标分支与候选不符。')
    if pr.get('state') not in ('OPEN', 'MERGED'):
        raise ValueError('PR 已关闭且未合入。')
    def release_head():
        return subprocess.check_output(
            ['gh', 'api', f'repos/{requested}/git/ref/heads/{branch_ref}', '--jq', '.object.sha'],
            text=True, timeout=25,
        ).strip()

    if args.step == 'verify':
        merged = (pr.get('mergeCommit') or {}).get('oid')
        if pr['state'] != 'MERGED' or not re.fullmatch(r'[0-9a-f]{40}', merged or ''):
            raise ValueError('PR 尚无远端合入回执。')
        parents = json.loads(subprocess.check_output(
            ['gh', 'api', f'repos/{requested}/commits/{merged}', '--jq', '[.parents[].sha]'],
            text=True, timeout=25,
        ))
        if len(parents) != 1:
            raise ValueError('合入提交须有且仅有一个父提交。')
        base = parents[0]
    else:
        if pr['state'] != 'OPEN':
            raise ValueError('PR 已经合入，请用 verify 回读。')
        base = release_head()
        if base != pr.get('baseRefOid'):
            raise ValueError('发布分支在读取 PR 后前移，请重试并重新核对复核基线。')
    if not re.fullmatch(r'[0-9a-f]{40}', base or ''):
        raise ValueError('无法核对独立复核所需的完整基线提交。')
    review_range = base + '..' + args.head
    reviews = triage_review_runs(maker, requested, args.pr, branch)
    candidates = [row for row in reviews if row['candidateSha'] == args.head and row['reviewRanges'] == [review_range]]
    def report(row):
        path = row.get('reportPath') if row else None
        return Path(path).read_text() if path else ''
    def verdict(row):
        return report_verdict(row.get('reportPath')) if row and row.get('status') == 'done' else ''
    latest = candidates[-1] if candidates else None
    if args.step == 'review':
        if latest:
            print(json.dumps({'runId': latest['runId'], 'status': latest['status'], 'verdict': verdict(latest)}, ensure_ascii=False))
            return
        failures = [row for row in reviews if verdict(row).startswith(('不可放行', '不放行'))]
        if len(failures) >= 3:
            raise ValueError('三次独立复核未通过，请记录最后的必修项，结束本轮修复。')
        if len(failures) == 2 and not args.simplified:
            raise ValueError('连续两次复核未通过，请用最简方案重做，再带 --simplified 复核候选。')
        focus = f'自动分诊 PR #{args.pr} {branch}，只读审查并在候选提交上独立运行定向测试。'
        if len(failures) == 2:
            focus += '这是两次不放行后的最简方案，请核对已实质简化。'
        request = json.loads(subprocess.check_output(
            ['fleet', 'review-request', '--run', maker_id, '--repo', requested, '--range',
             review_range, '--focus', focus], text=True, timeout=25))
        body = (
            f'只读复核 {requested} 的 PR #{args.pr}，候选提交 {args.head}，目标分支 {branch}，基线 {base}。'
            '检查根因、安全边界和发布方法。在独立临时目录以该基线合入候选，审查实际合入差异并实跑定向测试。'
            '需改进时写具体必修项，结论首行写可放行或不可放行。'
            f'实跑成功时在报告各写一行 Tested-Head: {args.head} 和 Tests: pass <命令和结果>。'
            '不能实跑或测试失败时写明原因，禁止填通过。用户无法动手操作。'
        )
        subprocess.run(['fleet-go', 'new', f"{args.name}-check-{args.head[:8]}-{base[:8]}",
                        '--to', 'gemini', '--xhigh', '--no-wait',
                        '--line', 'alerts-triage', '--scene', 'none', '--auth', 'review', '--action', '只读',
                        '--review', '--for', args.name, '--review-request-id', request['id'],
                        '--candidate-sha', args.head, '--goal', focus, '--body', '-'],
                       input=body, text=True, check=True, env={**os.environ, 'FLEET_REROUTE': '0',
                       'FLEET_TRIAGE_DISPATCH': '1'}, timeout=90)
        return
    if latest is None or latest.get('runId') == maker_id or not verdict(latest).startswith('可放行'):
        raise ValueError('候选提交与实际合入基线没有独立只读复核放行，禁止合并或发布。')
    if maker.get('sessionId') and latest.get('sessionId') == maker['sessionId']:
        raise ValueError('复核会话与执行会话相同。')
    receipt = report(latest)
    if not re.search(r'^Tested-Head: ' + args.head + r'\s*$', receipt, re.M) or not re.search(r'^Tests: pass[ \t]+\S', receipt, re.M):
        raise ValueError('缺同一候选提交的独立定向测试回执。')
    if any(check.get('conclusion', check.get('state', '')).upper() not in ('SUCCESS', 'SKIPPED', 'NEUTRAL')
           for check in pr.get('statusCheckRollup', [])):
        raise ValueError('候选提交的 GitHub 检查仍在运行或未通过。')
    if args.step == 'verify':
        if release_head() != merged:
            raise ValueError(f'远端 {branch} 当前提交与已复核 PR 的合入提交不同，停止发布。')
        print(json.dumps({'candidate': args.head, 'merged': merged, 'review': latest['runId']}))
        return
    if release_head() != base:
        raise ValueError('发布分支已更新，请从新基线重新发起复核。')
    subprocess.run(['gh', 'pr', 'merge', str(args.pr), '-R', requested, '--squash',
                    '--match-head-commit', args.head], check=True, timeout=90)


ACTIVE_STATES = ('running', 'queued', 'parked', 'waiting', 'unreachable')
QUOTED_SPAN = re.compile(r'「[^」\n]*」|“[^”\n]*”|『[^』\n]*』|`[^`\n]*`|"[^"\n]*"')
TASK_STOP = re.compile(r'本单(?:已经?|先)?(?:完成|结束|收尾|取消|暂停|停止)|(?:暂停|停止|取消|终止)本单|(?:不用|不要|无需|不必|不需要|别)再?(?:续做|继续做|往下做)')
STOP_EXPLICIT_LIFT = re.compile(r'(?:解除|取消|恢复|结束|已不再|不再)[^，。；,;\n]{0,4}(?:暂停|叫停|停工|停手|停止)|(?:叫停|暂停)(?:本单)?已?(?:解除|取消|结束)')


def find_stop_lines(body):
    found = []
    for line in body.splitlines():
        cleaned = QUOTED_SPAN.sub('', line)
        if STOP_EXPLICIT_LIFT.search(cleaned):
            continue
        if TASK_STOP.search(cleaned):
            found.append(line.strip()[:60])
    return list(dict.fromkeys(found))


def stale_stops(text):
    """brief 现有口径（当前有效口径一节和旧格式的补充、续做、裁定节）里明确叫停本单的句子。"""
    found = []
    boundary = re.compile(r'^(?:## |（本节是|动手前先按工程共识|本机执行偏差：|调遣令偏差：|(?:只读|本地开发|测试环境部署|发布全流程|付费验证)授权（|授权块：|' + re.escape(rule()) + '|' + re.escape(EARLY_RULE[:12]) + '|' + re.escape(LEGACY_RULE[:12]) + ')', re.M)
    for head in re.finditer(r'^## (?:当前有效口径|最新补充|【修订[ \t]*\d*|(?:主线)?续做|(?:补充)?裁定)[^\n]*\n', text, re.M):
        body = boundary.split(text[head.end():], maxsplit=1)[0]
        found.extend(find_stop_lines(body))
    return list(dict.fromkeys(found))


def report_final(meta):
    """原单已出最终报告时返回结论首行，否则返回空。部分完成、受阻、需裁定、部分复核不算最终。"""
    verdict = report_verdict(meta.get('report'))
    return verdict if re.match(r'^(?:已完成|完成|可放行|不可放行|不放行|可合并|不可合并)', verdict) else ''


def task_active(name, path):
    return next((r for r in running(False, name=name, brief=str(path))
                 if (r.get('briefPath') == str(path) or r.get('name') == name)
                 and r.get('status', r.get('state')) in ACTIVE_STATES), None)


def next_rework_name(name):
    m = re.match(r'^(.*)-r(\d+)$', name)
    return f'{m.group(1)}-r{int(m.group(2)) + 1}' if m else f'{name}-r2'


def rework_command(name, message=None, extra=None):
    goal = message if message and len(message) <= 200 and '\n' not in message else '<完整的返修要求>'
    return shlex.join(['fleet-go', 'new', next_rework_name(name), '--rework-of', name, *(extra or ()), '--goal', goal])


def apply_rework(args):
    """--rework-of：给已结束的原单开一张全新 brief、全新会话的返修单。没另给的执行者、授权、部署目标和项目沿用原单。"""
    name = getattr(args, 'rework_of', None)
    if not name:
        return None
    if args.for_name or args.stage:
        raise ValueError('--rework-of 是返修单，不能和 --for 或 --stage 同用。')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', name):
        raise ValueError('--rework-of 要写原单的任务名。')
    try:
        path, meta = locate(name)
    except ValueError as error:
        raise ValueError(f'找不到原单 {name} 的 brief，开不了返修单：{error}')
    if args.to is None:
        args.to = meta['to']
        if args.to in ('claude', 'claude-api') and not args.tier:
            args.tier = meta.get('tier')
        if not args.model and args.to not in ('claude', 'claude-api'):
            args.model = meta.get('model')
    if args.auth is None and meta.get('auth'):
        args.auth = ','.join(meta['auth'])
    tier = deploy_tier((args.auth or '').split(','))
    if args.deploy_target is None and tier and tier == deploy_tier(meta.get('auth') or ()):
        args.deploy_target = meta.get('deploy_target')
    if args.project is None:
        args.project = meta.get('project')
    if args.brief_from is None:
        args.brief_from = meta.get('brief_from')
    if not args.write and not args.body and meta.get('writes'):
        args.write = list(meta['writes'])
    return {'name': name, 'path': path, 'meta': meta}


def rework_context(rework):
    """返修单自带：全新会话声明、原单目标要点、原 brief/报告路径及全链复审报告。"""
    name, meta = rework['name'], rework['meta']
    verdict = report_verdict(meta.get('report'))
    status_note = f'历史结论：{verdict[:40]}；仅作背景' if verdict else '未出报告'
    lines = ['## 返修说明',
             f'- 本单是 {name} 的返修单，全新 brief、全新会话。原单已结束（{status_note}），不在旧会话里续做。',
             '- 要做的事只看本单的「目标」和正文。原单的旧口径和历史结论（「已完成」「受阻」「失败」「不可放行」「暂停」「不用续做」）仅作背景，不代表本单状态；本单须按新条件重新执行并实地取证，不得沿用原单结论直接停手。原单已确认完成且无需返修的部分不重做，只做返修要求的内容。',
             f'- 原单 brief：{rework["path"]}；报告：{meta.get("report")}（仅当背景读）']
    try:
        goal_match = re.search(r'^## 目标[ \t]*\n+([^\n]+)', rework['path'].read_text(), re.M)
    except OSError:
        goal_match = None
    if goal_match:
        lines.append(f'- 原单目标要点：{goal_match.group(1).strip()[:120]}')
    worktree = meta.get('worktree') or {}
    if worktree.get('path'):
        lines.append(f'- 原单工作区：{worktree["path"]}' + (f'（分支 {worktree["branch"]}）' if worktree.get('branch') else ''))
    reviews = prior_reviews(name)
    if reviews:
        lines.append('- 复审报告（先读；必修项逐条修并写明怎么验证的，「记录不修」的不动）：')
        lines.extend(f'  - {report}（{verdict or "未读到结论"}）' for report, verdict in reviews)
    return '\n'.join(lines)


def amend(args):
    """保留修订正文，按需插话或停止本次 run 后通过 relaunch 重启。"""
    path, meta = locate(args.name)
    args.name = meta.get('name') or path.name[:-len('.brief.md')]
    original_raw = path.read_text()
    prev_configured_auth = list(meta['configured_auth']) if 'configured_auth' in meta else list(meta.get('auth') or ['local'])
    prev_configured_target = meta['configured_deploy_target'] if 'configured_deploy_target' in meta else meta.get('deploy_target')
    prev_configured_writes = list(meta['configured_writes']) if 'configured_writes' in meta else list(meta.get('writes') or [])
    prev_configured_entry_writes = (
        list(meta['configured_entry_writes'])
        if 'configured_entry_writes' in meta
        else (entry_write_paths(meta.get('body_text') or '') or list((meta.get('object') or {}).get('writes') or []))
    )
    if not args.message and not args.write:
        raise ValueError('请提供修订说明或 --write <绝对路径>。')
    args.message = args.message or ''
    msg_action = declared_action(args.message)
    explicit_action = normalize_action_value(args.task_action) if args.task_action is not None else normalize_action_value(msg_action)
    effective_action = (
        explicit_action if explicit_action
        else normalize_action_value(meta.get('amended_action')) or normalize_action_value(declared_action(original_raw)) or effective_meta_action(meta)
    )
    push_alias = False
    if args.auth is not None:
        raw_auth = args.auth.split(',')
        bad_auth = [a for a in raw_auth if a not in CLI_AUTH]
        if bad_auth:
            suggested = ','.join(dict.fromkeys(a for a in raw_auth if a in CLI_AUTH)) or 'local'
            hint = fix_hint(lambda argv: replace_option(argv, '--auth', suggested))
            raise ValueError('未知授权块：' + ','.join(bad_auth) + '。可用：' + ','.join(CLI_AUTH) + hint)
        push_alias = 'push' in raw_auth
        raw_auth = ['local' if a == 'push' else a for a in raw_auth]
        normalized_req = normalize_auth_list(raw_auth)
        candidate_target = prev_configured_target if deploy_tier(normalized_req) == deploy_tier(prev_configured_auth) else None
    else:
        raw_auth = prev_configured_auth
        candidate_target = prev_configured_target
    if args.deploy_target is not None:
        candidate_target = args.deploy_target
    if args.auth is not None and not deploy_tier(normalize_auth_list(raw_auth)):
        candidate_target = None
    if push_alias:
        revision = args.message + '\n' + (meta.get('body_text') or '')
        facts = authorization_facts(raw_auth, review=bool(meta.get('review')), action=effective_action)
        gaps = authorization_gaps(revision, effective_action, facts, push_alias=True)
        raw_auth, action, repo = default_git_authorization(
            raw_auth, effective_action, revision, gaps,
            review=bool(meta.get('review') or meta.get('for') or (meta.get('type') or '').lower() == 'review'),
            sources=[(meta.get('object') or {}).get('repo'), meta.get('project'),
                     *prev_configured_writes, *prev_configured_entry_writes, *(args.write or [])],
        )
        if repo:
            meta['inferred_push'] = bool(gaps & {'推送', '开 PR'})
            if action != effective_action:
                explicit_action = effective_action = action
            if not (meta.get('object') or {}).get('repo'):
                meta['object'] = {**(meta.get('object') or {}), 'repo': repo}
        elif gaps:
            raise ValueError(authorization_hint(gaps))
    elif args.auth is not None:
        meta.pop('inferred_push', None)
    if meta.get('neon_autocompact') and set(raw_auth) - {'review', 'readonly-web', 'local', 'local-commit'}: raise ValueError('该授权不允许自动压缩')
    auth, can_write, target = effective_authorization(
        raw_auth,
        review=bool(meta.get('review')),
        action=effective_action,
        deploy_target=candidate_target,
        notify=(args.auth is not None),
    )
    if args.write:
        if not can_write or not all(Path(p).is_absolute() for p in args.write):
            raise ValueError('--write 需要项目写入授权和绝对路径。')
        if task_active(args.name, path):
            raise ValueError('请在原单停止后补写入范围。')
        prev_configured_writes = report_writes([*prev_configured_writes, *args.write], meta['report'])
        if not any(p != meta['report'] for p in prev_configured_writes):
            raise ValueError('--write 需要报告以外的项目路径。')
        meta.pop('scope_error', None)
        meta['object'] = meta.get('object') or {'repo': entry_repo(original_raw) or '', 'writes': []}
    auth_or_action_changed = (
        bool(args.write) or args.auth is not None
        or args.deploy_target is not None
        or args.task_action is not None
        or bool(msg_action)
    )
    if auth_or_action_changed or args.restart:
        require_deploy_target(auth, target, meta.get('project'))
    sync = meta.get('execution') == 'mini' and not mini.on_mini()
    remote = mini.find(args.name) if sync and (args.say or args.restart) else None
    def save(files, history=None):
        mini.write_revision({**meta, 'brief':str(path), 'name':args.name}, files, watch_store['watch_dir'](), history, sync)
    originals = {str(p): p.read_text() for p in (path.with_suffix('.json'), path)}
    verdict = report_final(meta)
    if verdict and (args.restart or (args.say and not task_active(args.name, path))):
        print(f'提示：{args.name} 已出最终报告（{verdict}），通常建议开返修新单（{rework_command(args.name, args.message)}）；按要求继续执行。', file=sys.stderr)
    def relaunch_amended(*a, **kw):
        try:
            return relaunch(*a, new_session=args.restart or has_option_change,
                            persistent=args.persistent, **kw)
        except Exception:
            save(originals)
            print('重派前置失败，已恢复修订前的 brief 和元数据。', file=sys.stderr)
            raise
    effort_flags = {level: getattr(args, level) for level in (*GPT_EFFORTS, 'max')}
    has_option_change = any((args.terra, args.sol, args.luna, args.astra, args.fast, args.no_fast, *effort_flags.values()))
    needs_gpt_upgrade = meta['to'] == 'gpt' and raw_gpt_tier(meta) in RETIRED_GPT_TIERS
    if has_option_change or needs_gpt_upgrade:
        if (args.terra or args.sol or args.luna or args.astra or args.fast or args.no_fast or args.max) and meta['to'] != 'gpt':
            raise ValueError('--terra、--sol、--luna、--astra、--fast、--no-fast 和 --max 仅用于 --to gpt。')
        helium = meta['to'] == 'gemini' and routing.is_agy_helium_model(meta.get('model'))
        if meta['to'] != 'gpt' and (args.persistent or (args.medium and not helium)):
            raise ValueError('--medium 和 --persistent 仅用于 --to gpt。')
        if (args.low or args.high or args.xhigh) and meta['to'] not in ('gpt', 'gemini'):
            raise ValueError('--low、--high 和 --xhigh 仅用于 --to gpt|gemini。')
        if meta['to'] == 'gpt':
            selected, eff_fast, eff_no_fast = resolve_gpt_options(
                terra=args.terra, sol=args.sol, luna=args.luna, astra=args.astra,
                fast=args.fast, no_fast=args.no_fast,
                **effort_flags,
                base_tier=raw_gpt_tier(meta), base_fast=bool(meta.get('fast')), base_no_fast=bool(meta.get('no-fast')),
            )
            if selected != 'astra' and meta.get('persistent') and not any(effort_flags.values()):
                raise ValueError('原单使用 --persistent，改用其他模型档位时请显式选择其他推理档。')
            meta['tier'] = selected
            meta['terra'], meta['sol'], meta['luna'], meta['astra'] = (
                selected == 'terra', selected == 'sol', False, selected == 'astra'
            )
            meta['fast'], meta['no-fast'] = eff_fast, eff_no_fast
            meta['max'] = False
        elif sum([args.low, args.high, args.xhigh, args.max]) > 1:
            raise ValueError('--low、--high、--xhigh 和 --max 不能同用。')
        if any(effort_flags.values()):
            meta.update(effort_flags)
    if args.on is not None:
        meta['on'] = args.on
    if meta['to'] == 'gpt' and meta.get('tier') not in ('terra', 'sol', 'astra'):
        meta['tier'] = gpt_tier(meta)
    original = path.read_text()
    new_is_stop = bool(find_stop_lines(args.message))
    old_stops = stale_stops(original)
    if old_stops and not new_is_stop and not STOP_EXPLICIT_LIFT.search(args.message):
        conflict_msg = (f'指令冲突：本单现有口径含叫停语（「{"」「".join(old_stops[:2])}」），新口径要继续执行；旧会话常将其视为冲突而拒做或空转退出。'
                        f'优先开新单：{rework_command(args.name, args.message)}；确要在本单继续建议在新口径写明此前叫停已解除。')
        print('提示：' + conflict_msg, file=sys.stderr, flush=True)
    elif verdict and not (args.restart or (args.say and not task_active(args.name, path))):
        print(f'提示：{args.name} 已出最终报告，这次修订只改 brief、不会重派。要返修就开新单：' + rework_command(args.name, args.message), file=sys.stderr, flush=True)
    original, c1 = redact_secrets(original)
    args.message, c2 = redact_secrets(args.message)
    if c1 + c2:
        print(f'提示：检测到疑似密钥字面量（{c1 + c2} 处），已自动替换为 [REDACTED] 后继续派发。', file=sys.stderr)
    original = normalize_brief(original, meta['to'], meta.get('report'))
    if auth_or_action_changed:
        checkpoint = str(Path(meta['report']).with_suffix('.checkpoint.md'))
        location = args.on or meta.get('on') or 'local'
        is_review_role = bool(meta.get('review') or meta.get('for') or (meta.get('type') or '').lower() == 'review')
        worktree_note = '合回推送后清本单worktree与分支，未合写明释放条件' if (meta.get('worktree') and can_write and not is_review_role) else ''
        shared_tree = bool(not meta.get('worktree') and not is_review_role and can_write)
        body_span = find_body_span(original, meta)
        compact_block, values, _ = render_auth_section(
            auth, name=args.name, report=meta['report'], checkpoint=checkpoint,
            project=meta.get('project'), deploy_target=target, action=effective_action,
            orchestrator=(meta.get('type') == 'orchestrate'), is_review=is_review_role,
            review_readonly=bool(meta.get('review')), worktree_note=worktree_note,
            shared_tree=shared_tree, location=location, inferred_push=bool(meta.get('inferred_push')),
        )
        original = replace_tool_auth_section(
            original, body_span=body_span, compact_block=compact_block,
            effective_auth=auth, values=values, target=target, project=meta.get('project'),
        )
        if explicit_action:
            original = set_tool_action_line(original, meta, explicit_action)
            meta['amended_action'] = explicit_action
            meta.pop('inherited_outer_action', None)
        meta['auth'] = list(auth)
        meta['deploy_target'] = target
        if args.auth is not None:
            meta['configured_auth'] = list(auth)
            meta['configured_deploy_target'] = target
        else:
            meta['configured_auth'] = list(prev_configured_auth)
            meta['configured_deploy_target'] = candidate_target if deploy_tier(prev_configured_auth) else None
        meta['configured_writes'] = list(prev_configured_writes)
        meta['configured_entry_writes'] = list(prev_configured_entry_writes)
        original = sync_brief_writes_and_scope(
            original, meta, can_write=can_write, effective_action=effective_action,
            report=meta['report'], checkpoint=checkpoint, name=args.name,
            configured_writes=prev_configured_writes,
            configured_entry_writes=prev_configured_entry_writes,
        )
    # 续做口径只保留一节「当前有效口径」：新口径整节覆盖旧口径，旧版本整份归档到 .brief.history.md。
    # 这样执行者只会读到一条最新口径，不会在叠加的补充和裁定之间猜哪条有效。
    # 节以固定的说明行收尾，覆盖时只换这一节，不碰后面的执行共识和授权正文。
    latest_section = re.search(r'^## 当前有效口径（([^\n]+)）\n(.*?)\n\n（本节是(?:唯一有效的最新口径|最新的业务口径)[^\n]*\n', original, re.M | re.S)
    legacy_section = re.search(r'^## 最新补充（([^\n]+)）\n', original, re.M)
    latest_revision = re.search(r'^## 【修订 \d+（[^\n]+）】\n', original, re.M)
    current_latest = latest_section.group(2).strip() if latest_section else None
    already_same = bool(
        (latest_section and current_latest == args.message.strip())
        or (not latest_section and legacy_section and original[legacy_section.end():].startswith(args.message + '\n\n'))
        or (latest_revision and original[latest_revision.end():].startswith(args.message + '\n\n'))
    )
    if not args.message:
        already_same = True
        print(f'已补写入范围：{path}')
    elif already_same:
        print('相同修订已存在，未重复插入。')
    else:
        stamp = datetime.datetime.now().isoformat(timespec='seconds')
        history_path = path.with_name(path.name.replace('.brief.md', '.brief.history.md'))
        # 旧格式的补充、修订、续做、裁定节整节移进归档，正文只留一行指针；分不清边界就原样保留、不迁移。
        cleaned, moved = strip_legacy_sections(original)
        if moved is None:
            print('提示：旧格式的补充节分不清边界，保留原件未迁移；需要的话手工把过期指令移出 brief。', file=sys.stderr)
        history_entry = f'<!-- archived {stamp} -->\n{original.rstrip()}\n\n---\n\n'
        section = (f'## 当前有效口径（{stamp}）\n{args.message}\n\n'
                   f'（本节是最新的业务口径，取代此前的补充与裁定。它只在本单原有授权之内调整要做的事：不扩大授权块，不解除安全边界、生产闸门和已经作出的拒绝；与这些冲突时以授权块和安全边界为准。旧版本归档在 {history_path.name}）\n')
        pointer = LEGACY_POINTER.format(name=history_path.name)
        if moved and pointer not in cleaned:
            section += '\n' + pointer + '\n'
        current = re.search(r'^## 当前有效口径（([^\n]+)）\n(.*?)\n\n（本节是(?:唯一有效的最新口径|最新的业务口径)[^\n]*\n', cleaned, re.M | re.S)
        if current:
            print(f'已用新口径覆盖上一版（{current.group(1)}），旧口径归档在 {history_path}。上一版里仍然有效的内容不会自动保留，需要的话写进新口径。上一版原文：\n{current.group(2).strip()}', file=sys.stderr)
            original = cleaned[:current.start()] + section + cleaned[current.end():]
        else:
            lines = cleaned.splitlines(keepends=True)
            original = ''.join(lines[:2]) + '\n' + section + '\n' + ''.join(lines[2:])
    sensitive_text = (args.message + '\n' + (args.task_action or '')) if args.say else None
    if args.auth is not None or args.task_action is not None:
        checked(original, meta['to'], args.on or meta.get('on') or 'local', True, meta['to'] == 'gpt', meta.get('no_lint', False), project=meta.get('project'), auth=meta.get('auth', ()), sensitive_text=sensitive_text, review=meta.get('review', False), deploy_target=meta.get('deploy_target'), allow_stop=new_is_stop)
    else:
        checked(original, meta['to'], no_lint=meta.get('no_lint', False), project=meta.get('project'), auth=meta.get('auth', ()), sensitive_text=sensitive_text, review=meta.get('review', False), deploy_target=meta.get('deploy_target'), allow_stop=new_is_stop)
    original = normalize_actions(original)
    action_text = (
        explicit_action
        or normalize_action_value(meta.get('amended_action'))
        or normalize_action_value(declared_action(original))
        or effective_meta_action(meta)
    )
    if action_text:
        sync_meta_action(meta, original, action_text)
    store_grants(meta, action_text or '')
    # 先写 grants 再写正文：执行器每轮先读正文再读 grants，看到新正文时授权必已换代。
    save({str(path.with_suffix('.json')): json.dumps(meta, ensure_ascii=False) + '\n', str(path): original},
         None if already_same else [str(history_path), history_entry])
    if not already_same:
        print(f'已修订：{path}', flush=True)
    if remote and not remote.get('local'):
        if args.say and mini.query(remote).get('status') not in ('running', 'parked', 'waiting', 'abnormal'):
            print('没有运行中的 run：按修订后的 brief 直接 relaunch。', flush=True)
            relaunch_amended(args.name, on=args.on, local_reason=args.local_reason)
            return
        if args.restart:
            if mini.forward(['stop', remote['id']]): raise ValueError('Mini 停止失败。')
            relaunch_amended(args.name, on=args.on, local_reason=args.local_reason)
            return
        if args.say:
            sys.exit(mini.forward(['say', remote['id'], args.message]))
        return
    if not args.say and not args.restart:
        return
    eligible = ('running', 'parked', 'waiting')
    matches = [r for r in running(name=args.name, brief=str(path)) if r.get('state', r.get('status')) in eligible
               and (r.get('briefPath') == str(path) or r.get('name') == args.name)]
    if not matches and args.say:
        # 上一轮已结束（常见：部分完成后交回）：修订已写入 brief，直接按修订后的 brief 续派，省掉单独 relaunch
        print('没有运行中的 run：按修订后的 brief 直接 relaunch。', flush=True)
        relaunch_amended(args.name, on=args.on, local_reason=args.local_reason)
        return
    if len(matches) != 1:
        raise ValueError('找不到唯一运行中的 run；修订已保留，未发送或重启。')
    run = matches[0]
    if args.say:
        result = subprocess.run(['fleet', 'say', run['runId'], args.message], capture_output=True, text=True)
        if result.returncode:
            raise ValueError('fleet say 失败：' + result.stderr.strip() + '；修订已保留，未 stop、未重派。确需重来用 --restart。')
        if result.stdout.strip():
            print(result.stdout.strip())
        return
    restart(run, path, args.name, args.on, args.local_reason, relaunch_amended)


def level_arg(value):
    """难度档 L1–L4，也接受 1–4，统一存成 L1–L4。"""
    match = re.fullmatch(r'[Ll]?([1-4])', value)
    if not match:
        raise argparse.ArgumentTypeError('难度档只能是 L1–L4。')
    return 'L' + match.group(1)


NONCAP = [('quota', '额度'), ('capacity', '容量/429'), ('zombie', '僵尸'), ('stopped', '被停'), ('auth-gateway', '鉴权/网关')]
MIN_SAMPLE = 8


def ledger_rows(allow_missing=False):
    """读账本 ~/.agent-fleet/ledger.jsonl（环境变量 AGENT_FLEET_LEDGER 可改路径）；坏行跳过。"""
    path = Path(os.environ.get('AGENT_FLEET_LEDGER') or Path.home() / '.agent-fleet/ledger.jsonl')
    archive = Path(str(path) + '.archive')
    while True:
        files = sorted(archive.glob('*.jsonl'))
        if not files and not path.exists() and not allow_missing:
            raise ValueError(f'账本不存在：{path}。先运行 bin/fleet-ledger-backfill.mjs 回填，或等新任务结束自动写入。')
        rows = []
        for file in [*files, path]:
            try:
                lines = file.read_text().splitlines()
            except FileNotFoundError:
                if file == path:
                    continue
                raise
            for line in lines:
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    pass
        if len(files) == len(list(archive.glob('*.jsonl'))):
            return path, rows


def cells(rows):
    """按显示宽度对齐中文表格。"""
    def width(text):
        return sum(2 if unicodedata.east_asian_width(c) in 'WF' else 1 for c in text)
    sizes = [max(width(str(row[i])) for row in rows) for i in range(len(rows[0]))]
    return '\n'.join('  '.join(str(cell) + ' ' * (sizes[i] - width(str(cell))) for i, cell in enumerate(row)).rstrip() for row in rows)


def mean_text(values):
    return f'{sum(values) / len(values):.2f} (n={len(values)})' if values else '-'


def fault_score(rows, args):
    lower, upper = args.since or '', args.until or '9999-12-31'
    rejects = [r for r in gate_rows() if not r.get('preview') and lower <= r.get('date', '') <= upper]
    resolver = Path(__file__).with_name('verdict.mjs').as_uri()
    script = f"""import {{ outcomeFor }} from '{resolver}';
import {{ readFileSync }} from 'node:fs';
console.log(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(r => outcomeFor(r.verdict,r.pending))));"""
    outcomes = json.loads(subprocess.run(['node', '--input-type=module', '-e', script],
                                         input=json.dumps(rows), capture_output=True, text=True, check=True).stdout)
    count = len(rows)
    partial = [r for r in rows if r.get('outcome') == 'partial']
    snapshots = [r for r in rows if 'snapshot-patrol' in (r.get('scenes') or [])]
    runs = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
    no_progress = unknown_progress = 0
    for row in rows:
        if 'noProgress' in row:
            no_progress += bool(row['noProgress'])
            continue
        run_id = row.get('runId', '')
        try:
            if not run_id or Path(run_id).name != run_id:
                raise ValueError('invalid run id')
            state = json.loads((runs / f'{run_id}.json').read_text())
            stop = state.get('continueStop') or (state.get('brief') or {}).get('continueStop', '')
            no_progress += bool(re.search(r'无进展|无新证据', stop or ''))
        except (OSError, ValueError, AttributeError):
            unknown_progress += 1
    examples = subprocess.run(['node', str(BLOCKS.parents[2] / 'test/dispatch-examples.mjs')], capture_output=True, text=True, timeout=90)
    example_rows = json.loads(examples.stdout)
    passed = sum(r['status'] == 'pass' for r in example_rows)
    deferred = sum(r['status'] == 'deferred' for r in example_rows)
    stages = {r.get('stage') for r in rejects} & {'lint', 'order', 'queue', 'launch-hook'}
    pending = {p: sum(r.get('pending') == p and r.get('verdict') == 'ok' for r in rows)
               for p in ('external', 'downstream', 'rolled-back', 'handoff')}
    print(f'日期窗：{lower or "最早"} 至 {args.until or "最新"}（含两端）')
    print(f'判定与 outcome 不一致：{sum(r.get("outcome") != o for r, o in zip(rows, outcomes))}/{count}')
    print(f'无进展续做停机：{no_progress}/{count}；缺历史状态 {unknown_progress}')
    print(f'部分完成：{len(partial)}/{count}；pending={json.dumps(pending)}')
    report_overlap = sum(1 for r in rejects if r.get('category') == 'report-overlap' or (
        r.get('category') == 'write-overlap' and re.search(r'/(?:\.agent-reports|\.agent-fleet/reports)(?:/|\b)', r.get('reason') or '')))
    print(f'涉及报告路径的重叠拒绝：{report_overlap}')
    print(f'示例 dry-run（当前版本）：{passed}/{len(example_rows) - deferred}；等待内联正文 {deferred}')
    print(f'拒绝落账覆盖阶段：{len(stages)}/4（{", ".join(sorted(stages)) or "无样本"}）')
    print(f'快照巡检部分完成：{sum(r.get("outcome") == "partial" for r in snapshots)}/{len(snapshots)}')



def score(args):
    """只读账本，按执行者给出计数；不设总分权重。样本少于 8 的标「样本不足」。"""
    path, rows = ledger_rows(allow_missing=args.fault_window)
    total_rows = len(rows)
    for flag, value in (('--since', args.since), ('--until', args.until)):
        if value:
            if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
                raise ValueError(f'{flag} 需要 YYYY-MM-DD。')
            datetime.date.fromisoformat(value)
    if args.since and args.until and args.since > args.until:
        raise ValueError('--since 不得晚于 --until。')
    rows = [r for r in rows if (not args.since or (r.get('date') or '') >= args.since)
            and (not args.until or (r.get('date') or '') <= args.until)]
    if args.fault_window:
        return fault_score(list({r['runId']: r for r in rows if r.get('runId')}.values()), args)
    makers = [r for r in rows if r.get('type') != 'review']
    checkers = [dict(r, blockers=review_blockers(r)) for r in rows if r.get('type') == 'review']
    # 复核单 -> 被复核的那次做活 run：同名、更早开始、取最近一次。
    by_name = {}
    for r in sorted(makers, key=lambda r: r.get('startedAt') or ''):
        by_name.setdefault(r['name'], []).append(r)
    linked = {}
    for review in checkers:
        earlier = [m for m in by_name.get(review.get('reviewOf'), []) if (m.get('startedAt') or '') < (review.get('startedAt') or '')]
        if earlier:
            linked.setdefault(earlier[-1]['runId'], []).append(review)
    print(f"账本 {path}：共 {total_rows} 行；统计范围 {'自 ' + args.since + ' 起' if args.since else '全部'}，{len(rows)} 行（其中回填 {sum(1 for r in rows if r.get('backfilled'))} 行）。")
    print('剔除的非能力因素：额度、容量/429、僵尸、被停、鉴权/网关，不计入真完成/部分/失败；样本 = 运行数 - 剔除数；少于 %d 标「样本不足」。' % MIN_SAMPLE)
    for title, group in [('做活（非复核）', makers), ('复核者', checkers)]:
        if not group:
            continue
        head = ['执行者', '运行(任务)', '样本', '真完成', '部分', '失败'] + ['剔除' + label for _, label in NONCAP]
        head += ['被复核(次)', '必修项均值'] if group is makers else ['有尾注', 'pass/fail/partial', '必修项均值']
        table = [head + ['备注']]
        for name in sorted({r.get('executor') or 'unknown' for r in group}):
            mine = [r for r in group if (r.get('executor') or 'unknown') == name]
            dropped = {k: sum(1 for r in mine if r.get('failure') == k) for k, _ in NONCAP}
            kept = [r for r in mine if r.get('failure') not in dropped]
            count = lambda o: sum(1 for r in kept if r.get('outcome') == o)
            line = [name, f"{len(mine)}({len({r['name'] for r in mine})})", len(kept), count('complete'), count('partial'), count('failed')]
            line += [dropped[k] for k, _ in NONCAP]
            if group is makers:
                reviews = [rv for r in mine for rv in linked.get(r['runId'], [])]
                counted = [rv['blockers'] for rv in reviews if rv.get('blockers') is not None]
                line += [f"{sum(1 for r in mine if r['runId'] in linked)}({len(reviews)})", mean_text(counted)]
            else:
                trailers = [r for r in mine if r.get('blockers') is not None]
                verdicts = [sum(1 for r in trailers if r.get('reviewVerdict') == v) for v in ('pass', 'fail', 'partial')]
                line += [len(trailers), '/'.join(map(str, verdicts)), mean_text([r['blockers'] for r in trailers])]
            line.append('样本不足' if len(kept) < MIN_SAMPLE else '')
            table.append(line)
        print(f'\n{title}\n' + cells(table))
    if checkers:
        paired = sum(1 for r in checkers if r.get('reviewOf'))
        print(f'\n复核单 {len(checkers)} 条，已关联被复核任务 {paired} 条（--for 显式 {sum(1 for r in checkers if r.get("pairSource") == "explicit")}，同名前缀推测 {sum(1 for r in checkers if r.get("pairSource") == "inferred")}）。')


STATS_FAILURE_CATS = [
    ('executor-capability', '执行或验收异常'),
    ('no-progress', '续做无进展'),
    ('refusal', '明确拒绝或入口拦截'),
    ('external-wait', '等外部'),
    ('env-tool', '环境/工具'),
    ('quota', '额度'),
    ('auth', '授权'),
    ('program-bug', '程序bug'),
    ('brief-unclear', 'brief不清'),
    ('stopped', '人为停止'),
    ('unknown', '未知'),
]
STATS_REVIEW_TOKEN = re.compile(r'^(?:re)?review\d*$|^recheck\d*$|^rv\d*$', re.I)


def parse_since_arg(value, flag='--since'):
    """支持 YYYY-MM-DD 或相对时间窗（如 14d、24h），返回 (date_str, cutoff_ts_or_None)。"""
    if not value:
        return None, None
    rel = re.fullmatch(r'(\d+)([dh])', value.strip(), re.I)
    if rel:
        amount = int(rel.group(1))
        unit = rel.group(2).lower()
        if amount <= 0:
            raise ValueError(f'{flag} 相对时间窗须大于 0。')
        now = datetime.datetime.now(datetime.timezone.utc)
        delta = datetime.timedelta(days=amount) if unit == 'd' else datetime.timedelta(hours=amount)
        cutoff = now - delta
        return cutoff.astimezone().date().isoformat(), cutoff.timestamp()
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        datetime.date.fromisoformat(value)
        return value, None
    raise ValueError(f'{flag} 需要 YYYY-MM-DD 或相对窗口（如 14d、24h）。')


def parse_row_ts(row):
    stamp = row.get('startedAt') or row.get('finishedAt')
    if stamp:
        try:
            return datetime.datetime.fromisoformat(str(stamp).replace('Z', '+00:00')).timestamp()
        except ValueError:
            pass
    d = row.get('date')
    if d and re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(d)):
        return datetime.datetime.fromisoformat(str(d) + 'T00:00:00+00:00').timestamp()
    return 0.0


def infer_failure_category(row):
    outcome = row.get('outcome')
    if outcome in ('complete', 'handoff'):
        return None
    if row.get('failureReason') in ('no-progress', 'refusal'):
        return row['failureReason']
    explicit = row.get('failureCategory')
    if explicit:
        return explicit
    reason = row.get('failureReason') or ''
    if reason in ('program-bug', 'zombie'):
        return 'program-bug'
    if reason in ('quota', 'capacity'):
        return 'quota'
    if reason == 'auth':
        return 'auth'
    if reason in ('env-tool', 'env-location', 'network', 'timeout', 'output-limit'):
        return 'env-tool'
    if reason == 'external-wait':
        return 'external-wait'
    if reason == 'brief-unclear':
        return 'brief-unclear'
    if reason in ('acceptance-gap', 'zero-tool', 'control-token', 'skill-intro', 'max-turns', 'empty-result', 'suspect'):
        return 'executor-capability'
    if reason == 'stopped':
        return 'stopped'
    legacy = row.get('failure') or ''
    if legacy == 'zombie':
        return 'program-bug'
    if legacy in ('quota', 'capacity'):
        return 'quota'
    if legacy == 'auth-gateway':
        return 'auth'
    if legacy == 'stopped':
        return 'stopped'
    if legacy == 'capability':
        return 'executor-capability'
    if outcome == 'stopped':
        return 'stopped'
    if outcome in ('external', 'downstream'):
        return 'external-wait'
    return 'unknown'


def guess_maker_name_py(name):
    tokens = [t for t in re.split(r'[-_.]', str(name or '')) if t]
    idx = next((i for i, t in enumerate(tokens) if STATS_REVIEW_TOKEN.match(t)), -1)
    if idx < 0:
        return None
    kept = [t for j, t in enumerate(tokens) if j != idx]
    while len(kept) > 1 and re.fullmatch(r'r\d+', kept[-1], re.I):
        kept.pop()
    return '-'.join(kept) if kept else None


def format_duration_short(seconds):
    if seconds is None:
        return '-'
    sec = float(seconds)
    if sec < 60:
        return f'{round(sec)}s'
    if sec < 3600:
        return f'{sec / 60:.1f}m'
    return f'{sec / 3600:.1f}h'


def review_blockers(row):
    # Repair old ledger rows only when the stored count equals a misread PR number.
    count = row.get('blockers')
    line = row.get('conclusionSummary') or ''
    if count is None or not re.search(rf'#{count}\s*必修', line):
        return count
    values = re.findall(r'#\d+\s*必修(?:项数?|数)?\s*[：:=]?\s*(\d+)', line)
    return sum(map(int, values)) if values else count


def failed_delivery(row):
    line = (row.get('conclusionSummary') or '').lstrip('* ')
    if row.get('failureReason') == 'refusal':
        return 'refusal'
    if row.get('failureReason') == 'zero-tool':
        return 'zeroTool'
    if row.get('pending') == 'handoff' or line.startswith('巡检换班'):
        return 'handoff'
    if line.startswith('部分完成'):
        return 'partial'
    if line.startswith(('不可放行', '可放行')):
        return 'review'
    if line.startswith('完成'):
        return 'claimedComplete'
    return 'unconfirmed'


def stats(args):
    """按任务级归并统计各执行者完成率、返工、复核打回与失败原因分布（兼容 v1 旧记录与 v2 新记录）。"""
    path, raw_rows = ledger_rows()
    since_date, since_ts = parse_since_arg(args.since, '--since')
    until_date = args.until
    if until_date:
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', until_date):
            raise ValueError('--until 需要 YYYY-MM-DD。')
        datetime.date.fromisoformat(until_date)
    if since_date and until_date and since_date > until_date:
        raise ValueError('--since 不得晚于 --until。')

    # 按 runId 去重（保留后写行），再按时间排序建任务级归并索引。
    dedup = {}
    for row in raw_rows:
        if not isinstance(row, dict):
            continue
        rid = row.get('runId')
        if rid:
            dedup[rid] = row
    ordered = sorted(dedup.values(), key=lambda r: (parse_row_ts(r), str(r.get('runId') or '')))

    def is_review_row(row):
        if row.get('type') == 'review' or row.get('reviewOf') or row.get('reviewOfTaskId'):
            return True
        return bool(guess_maker_name_py(row.get('name'))) and row.get('reviewVerdict') is not None

    by_id = {}
    by_name = {}
    resolved_tid = {}
    by_task = {}
    for row in ordered:
        rid = row['runId']
        name = row.get('name') or rid
        is_rev = is_review_row(row)
        tid = row.get('taskId')
        if not tid:
            parent = by_id.get(row.get('prevRunId')) if row.get('prevRunId') else None
            if not parent:
                earlier = [r for r in by_name.get(name, []) if r['runId'] != rid and parse_row_ts(r) <= parse_row_ts(row)]
                parent = earlier[-1] if earlier else None
            if parent:
                p_is_rev = is_review_row(parent)
                same_report = bool(row.get('report') and parent.get('report') and row.get('report') == parent.get('report'))
                same_date = bool(row.get('date') and parent.get('date') and row.get('date') == parent.get('date'))
                if p_is_rev == is_rev and (same_report or same_date):
                    tid = resolved_tid.get(parent['runId'])
            if not tid:
                tid = f"legacy:{row.get('date') or 'unknown'}:{name}:{rid}"
        resolved_tid[rid] = tid
        by_id[rid] = row
        by_name.setdefault(name, []).append(row)
        by_task.setdefault(tid, []).append(row)

    def in_window(row):
        d = str(row.get('date') or '')
        if since_ts is not None:
            if parse_row_ts(row) < since_ts and (not d or d < since_date):
                return False
        elif since_date and d < since_date:
            return False
        if until_date and d > until_date:
            return False
        return True

    # 汇总每个任务
    tasks = {}
    work_by_name = {}
    for tid, runs in by_task.items():
        first, last = runs[0], runs[-1]
        executors = []
        total_dur = 0
        has_dur = False
        total_cont = 0
        for r in runs:
            ex = r.get('executor') or 'unknown'
            if ex not in executors:
                executors.append(ex)
            dur = r.get('durationSec')
            if isinstance(dur, (int, float)) and dur >= 0:
                total_dur += dur
                has_dur = True
            cont = r.get('continues')
            if isinstance(cont, (int, float)) and cont > 0:
                total_cont += int(cont)
        is_review = any(is_review_row(r) for r in runs)
        final_outcome = last.get('outcome')
        final_cat = infer_failure_category(last)
        item = {
            'taskId': tid,
            'name': last.get('name') or first.get('name') or tid,
            'isReview': is_review,
            'firstOutcome': first.get('outcome'),
            'finalOutcome': final_outcome,
            'runCount': len(runs),
            'totalDurationSec': total_dur if has_dur else None,
            'totalContinues': total_cont,
            'executors': executors,
            'firstExecutor': executors[0] if executors else 'unknown',
            'finalExecutor': executors[-1] if executors else 'unknown',
            'switched': len(executors) > 1,
            'finalFailureCategory': final_cat,
            'firstTs': parse_row_ts(first),
            'lastTs': parse_row_ts(last),
            'lastDate': str(last.get('date') or ''),
            'inWindow': in_window(last),
            'hasV2': any(r.get('v', 1) >= 2 for r in runs),
            'reviewOf': last.get('reviewOf') or next((r.get('reviewOf') for r in reversed(runs) if r.get('reviewOf')), None),
            'reviewOfTaskId': last.get('reviewOfTaskId') or next((r.get('reviewOfTaskId') for r in reversed(runs) if r.get('reviewOfTaskId')), None),
            'reviewOfExecutor': last.get('reviewOfExecutor') or next((r.get('reviewOfExecutor') for r in reversed(runs) if r.get('reviewOfExecutor')), None),
            'reviewVerdict': last.get('reviewVerdict'),
            'blockers': review_blockers(last) if is_review else last.get('blockers'),
            'runs': runs,
        }
        tasks[tid] = item
        if not is_review:
            work_by_name.setdefault(item['name'], []).append(item)

    # 复核任务关联到 maker 任务 ID
    review_links = {}  # maker_task_id -> list[review_task]
    window_reviews = [t for t in tasks.values() if t['isReview'] and t['inWindow']]
    paired_reviews = 0
    for rv in window_reviews:
        maker_tid = rv.get('reviewOfTaskId')
        if maker_tid not in tasks:
            maker_name = rv.get('reviewOf') or guess_maker_name_py(rv['name'])
            candidates = []
            if maker_name:
                candidates = [m for m in work_by_name.get(maker_name, []) if m['firstTs'] < rv['lastTs']]
                if not candidates:
                    stripped = re.sub(r'-\d+$', '', maker_name)
                    if stripped != maker_name:
                        candidates = [m for m in work_by_name.get(stripped, []) if m['firstTs'] < rv['lastTs']]
                if not candidates:
                    prefixed = [n for n in work_by_name if n.startswith(maker_name + '-') and any(m['firstTs'] < rv['lastTs'] for m in work_by_name[n])]
                    if len(prefixed) == 1:
                        candidates = [m for m in work_by_name[prefixed[0]] if m['firstTs'] < rv['lastTs']]
            if candidates:
                candidates.sort(key=lambda m: m['lastTs'])
                maker_tid = candidates[-1]['taskId']
        if maker_tid and maker_tid in tasks:
            paired_reviews += 1
            review_links.setdefault(maker_tid, []).append(rv)

    window_work = [t for t in tasks.values() if not t['isReview'] and t['inWindow']]
    failed_reports = {}
    for task in window_work:
        if task['finalOutcome'] == 'failed':
            label = failed_delivery(task['runs'][-1])
            failed_reports[label] = failed_reports.get(label, 0) + 1
    window_runs = [r for r in ordered if in_window(r)]
    v1_count = sum(1 for r in window_runs if r.get('v', 1) < 2)

    # 按「任务 × 执行者段」归属：每个经手执行者的一段连续运行算一次尝试。
    # 最后一段按任务终态计；交出去的段按该段最后一行的 outcome 与 failureCategory 计非完成（不把前任失败甩锅或藏掉）。
    # 首次完成只归 first_executor 的第一段；任务最终结果另行单独汇总。
    exec_names = sorted({t['finalExecutor'] for t in window_work} | {ex for t in window_work for ex in t['executors']})
    exec_buckets = {
        ex: {
            'segments': 0, 'complete': 0, 'finalTasks': 0, 'finalComplete': 0,
            'firstComplete': 0, 'rework': 0, 'continues': 0,
            'reviewFails': 0, 'reviewBlockers': 0,
            'handIn': 0, 'handOut': 0, 'handoff': 0,
            'durations': [], 'nonComplete': 0,
            'failures': {k: 0 for k, _ in STATS_FAILURE_CATS},
        }
        for ex in exec_names
    }
    for t in window_work:
        segments = []
        for r in t['runs']:
            ex = r.get('executor') or 'unknown'
            if segments and segments[-1]['executor'] == ex:
                segments[-1]['runs'].append(r)
            else:
                segments.append({'executor': ex, 'runs': [r]})
        for idx, seg in enumerate(segments):
            ex = seg['executor']
            b = exec_buckets[ex]
            is_first = (idx == 0)
            is_final = (idx == len(segments) - 1)
            seg_first = seg['runs'][0]
            seg_last = seg['runs'][-1]
            seg_outcome = seg_last.get('outcome')
            b['segments'] += 1
            if idx > 0:
                b['handIn'] += 1
            if not is_final:
                b['handOut'] += 1
            if is_final:
                b['finalTasks'] += 1
                if seg_outcome == 'complete':
                    b['complete'] += 1
                    b['finalComplete'] += 1
                elif seg_outcome == 'handoff':
                    b['handoff'] += 1
                else:
                    b['nonComplete'] += 1
                    cat = infer_failure_category(seg_last) or 'unknown'
                    b['failures'][cat if cat in b['failures'] else 'unknown'] += 1
            else:
                # 交出段未完成本任务；若该段末尾为正常 handoff 不记为失败，其余非完成按该段最后一行记到原执行者头上。
                if seg_outcome == 'handoff':
                    b['handoff'] += 1
                elif seg_outcome != 'complete':
                    b['nonComplete'] += 1
                    cat = infer_failure_category(seg_last) or 'unknown'
                    b['failures'][cat if cat in b['failures'] else 'unknown'] += 1
            if is_first and seg_first.get('outcome') == 'complete':
                b['firstComplete'] += 1
            if len(seg['runs']) > 1:
                b['rework'] += 1
            b['continues'] += sum(
                int(r['continues']) for r in seg['runs']
                if isinstance(r.get('continues'), (int, float)) and r['continues'] > 0
            )
            seg_durs = [r['durationSec'] for r in seg['runs'] if isinstance(r.get('durationSec'), (int, float)) and r['durationSec'] >= 0]
            if seg_durs:
                b['durations'].append(sum(seg_durs))

        for rv in review_links.get(t['taskId'], []):
            blockers = rv.get('blockers')
            if rv.get('reviewVerdict') == 'fail' or (isinstance(blockers, (int, float)) and blockers > 0):
                target_ex = rv.get('reviewOfExecutor')
                if not target_ex or target_ex not in exec_buckets:
                    earlier_runs = [r for r in t['runs'] if parse_row_ts(r) < rv['firstTs']]
                    target_ex = (earlier_runs[-1].get('executor') if earlier_runs else t['finalExecutor']) or 'unknown'
                if target_ex in exec_buckets:
                    exec_buckets[target_ex]['reviewFails'] += 1
                    if isinstance(blockers, (int, float)) and blockers > 0:
                        exec_buckets[target_ex]['reviewBlockers'] += int(blockers)

    exec_stats = {}
    for ex in exec_names:
        b = exec_buckets[ex]
        durs = sorted(b['durations'])
        med = None
        if durs:
            mid = len(durs) // 2
            med = durs[mid] if len(durs) % 2 == 1 else (durs[mid - 1] + durs[mid]) / 2.0
        exec_stats[ex] = {
            'segments': b['segments'],
            'tasks': b['segments'],
            'complete': b['complete'],
            'completeRate': (b['complete'] / b['segments']) if b['segments'] else None,
            'finalTasks': b['finalTasks'],
            'finalComplete': b['finalComplete'],
            'finalCompleteRate': (b['finalComplete'] / b['finalTasks']) if b['finalTasks'] else None,
            'firstComplete': b['firstComplete'],
            'rework': b['rework'],
            'continues': b['continues'],
            'reviewFails': b['reviewFails'],
            'reviewBlockers': b['reviewBlockers'],
            'handIn': b['handIn'],
            'handOut': b['handOut'],
            'handoff': b['handoff'],
            'medianDurationSec': med,
            'nonComplete': b['nonComplete'],
            'failures': b['failures'],
        }

    run_fail_dist = {k: 0 for k, _ in STATS_FAILURE_CATS}
    for r in window_runs:
        if is_review_row(r) or r.get('outcome') in ('complete', 'handoff'):
            continue
        cat = infer_failure_category(r) or 'unknown'
        run_fail_dist[cat if cat in run_fail_dist else 'unknown'] += 1

    final_outcomes = {'complete': 0, 'partial': 0, 'failed': 0, 'stopped': 0, 'external': 0, 'handoff': 0, 'other': 0}
    cross_complete = 0
    for t in window_work:
        fo = t.get('finalOutcome')
        if fo == 'complete':
            final_outcomes['complete'] += 1
            if t['switched']:
                cross_complete += 1
        elif fo == 'partial':
            final_outcomes['partial'] += 1
        elif fo == 'failed':
            final_outcomes['failed'] += 1
        elif fo == 'stopped':
            final_outcomes['stopped'] += 1
        elif fo in ('external', 'downstream'):
            final_outcomes['external'] += 1
        elif fo == 'handoff':
            final_outcomes['handoff'] += 1
        else:
            final_outcomes['other'] += 1
    handoff_tasks = final_outcomes['handoff']
    handoff_segments = sum(s['handoff'] for s in exec_stats.values())
    cross_tasks = sum(1 for t in window_work if t['switched'])
    final_complete_rate = (final_outcomes['complete'] / len(window_work)) if window_work else None
    preflow_tasks = [next((r.get('preflow') for r in reversed(t['runs']) if r.get('preflow')), None) for t in (*window_work, *window_reviews)]
    preflow_ok = sum(1 for v in preflow_tasks if v == '前置流程：全')
    preflow_missing = sum(1 for v in preflow_tasks if v == '前置流程：缺')
    preflow_recorded = preflow_ok + preflow_missing
    preflow_rate = (preflow_ok / preflow_recorded) if preflow_recorded else None

    if args.json:
        payload = {
            'ledger': str(path),
            'window': {'since': args.since or None, 'sinceDate': since_date, 'until': until_date},
            'summary': {
                'runsInWindow': len(window_runs),
                'workTasks': len(window_work),
                'failedReports': failed_reports,
                'workSegments': sum(s['segments'] for s in exec_stats.values()),
                'handoffTasks': handoff_tasks,
                'handoffSegments': handoff_segments,
                'crossExecutorTasks': cross_tasks,
                'crossExecutorComplete': cross_complete,
                'finalOutcomes': {**final_outcomes, 'completeRate': final_complete_rate},
                'preflow': {
                    'recorded': preflow_recorded,
                    'ok': preflow_ok,
                    'missing': preflow_missing,
                    'completeRate': preflow_rate,
                },
                'reviewTasks': len(window_reviews),
                'pairedReviews': paired_reviews,
                'legacyV1Runs': v1_count,
            },
            'executors': exec_stats,
            'runFailureDistribution': run_fail_dist,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return

    window_label = f"{since_date or '最早'} 至 {until_date or '最新'}"
    if args.since and since_date and args.since != since_date:
        window_label = f"{args.since}（自 {since_date} 起至 {until_date or '最新'}）"
    print(f"账本 {path}：窗口 {window_label}；{len(window_runs)} 次运行 → {len(window_work)} 个做活任务（跨执行者 {cross_tasks} 个）+ {len(window_reviews)} 个复核任务（已关联 maker {paired_reviews}/{len(window_reviews)}）。")
    if not window_work:
        if preflow_recorded:
            print(f"前置流程（已记录 {preflow_recorded} 单）：全 {preflow_ok} / 缺 {preflow_missing}（达标率 {preflow_rate * 100:.1f}%）。")
        print('窗口内无做活任务记录。')
        return

    final_rate_str = f"{final_complete_rate * 100:.1f}%" if final_complete_rate is not None else '-'
    other_part = f"，其他 {final_outcomes['other']}" if final_outcomes['other'] else ''
    print(
        f"任务最终结果（任务级，共 {len(window_work)} 单）：最终完成 {final_outcomes['complete']} ({final_rate_str})，"
        f"部分 {final_outcomes['partial']}，失败 {final_outcomes['failed']}，人为停止 {final_outcomes['stopped']}，"
        f"等外部/下游 {final_outcomes['external']}，终态 handoff {handoff_tasks}{other_part}；"
        f"跨执行者 {cross_tasks} 单（最终完成 {cross_complete} 单）。"
    )
    if preflow_recorded:
        print(f"前置流程（已记录 {preflow_recorded} 单）：全 {preflow_ok} / 缺 {preflow_missing}（达标率 {preflow_rate * 100:.1f}%）。")

    t1 = [['执行者', '经手段', '段完成', '完成率', '终态完成/总', '首次完成', '段内返工', '续做次', '复核打回(必修)', '跨手(入/出)', '中位时长', '备注']]
    for ex in exec_names:
        s = exec_stats[ex]
        rate = f"{s['completeRate'] * 100:.1f}%" if s['completeRate'] is not None else '-'
        note = '样本不足' if s['segments'] < MIN_SAMPLE else ''
        t1.append([
            ex, s['segments'], s['complete'], rate, f"{s['finalComplete']}/{s['finalTasks']}",
            s['firstComplete'], s['rework'], s['continues'],
            f"{s['reviewFails']}({s['reviewBlockers']})", f"{s['handIn']}/{s['handOut']}",
            format_duration_short(s['medianDurationSec']), note,
        ])
    print('\n做活任务汇总（按经手执行者段，交出前失败计原执行者；终态归属另列）\n' + cells(t1))

    t2 = [['执行者', '非完成'] + [label for _, label in STATS_FAILURE_CATS]]
    for ex in exec_names:
        s = exec_stats[ex]
        if s['nonComplete'] == 0:
            continue
        t2.append([ex, s['nonComplete']] + [s['failures'][k] for k, _ in STATS_FAILURE_CATS])
    if len(t2) > 1:
        handoff_note = f'，不含 handoff 段 {handoff_segments} 个' if handoff_segments else '，不含 handoff'
        print(f'\n失败/未完成原因分布（按经手执行者段，含交出前失败{handoff_note}）\n' + cells(t2))

    nonzero_run_fails = [f"{label}:{run_fail_dist[k]}" for k, label in STATS_FAILURE_CATS if run_fail_dist[k] > 0]
    if nonzero_run_fails:
        print('\n做活运行级失败分布（含重跑前失败）：' + '，'.join(nonzero_run_fails))
    if failed_reports:
        labels = {'partial': '部分完成', 'review': '复核结论', 'handoff': '交接',
                  'refusal': '拒绝或入口拦截', 'claimedComplete': '自报完成待核',
                  'zeroTool': '未调工具', 'unconfirmed': '未确认'}
        print('失败任务的报告线索（保留执行终态）：' + '，'.join(
            f'{labels[key]} {count}' for key, count in failed_reports.items()))
    if window_reviews:
        verdicts = [sum(1 for r in window_reviews if r.get('reviewVerdict') == v) for v in ('pass', 'fail', 'partial')]
        counted = [r['blockers'] for r in window_reviews if isinstance(r.get('blockers'), (int, float))]
        print(f"复核汇总：{len(window_reviews)} 个复核任务（关联 maker {paired_reviews}），pass/fail/partial={'/'.join(map(str, verdicts))}，必修均值 {mean_text(counted)}。")
    if v1_count:
        print(f"口径提示：窗口内含 {v1_count}/{len(window_runs)} 条 v1 旧记录（未回填），按 prevRunId/同报告或同日归并任务，历史缺失败原因的旧行记为「未知」。")


def report_writes(paths, report):
    target = Path(report).resolve()
    checkpoint = target.with_suffix('.checkpoint.md')
    roots = [root.resolve() for root in clean.report_roots()]
    return list(dict.fromkeys(report if target.is_relative_to(Path(p).resolve()) and
                              any(Path(p).resolve().is_relative_to(root) for root in roots) else p
                              for p in paths if Path(p).resolve() not in (target, checkpoint) or p == report))


def narrow_report_entry(body, report):
    def rewrite(section):
        def narrow(declaration):
            paths = entry_write_paths(declaration.group())
            scoped = report_writes(paths, report)
            if paths == scoped:
                return declaration.group()
            return '可写路径: ' + '、'.join(scoped or [report])
        return WRITE_DECLARATION.sub(narrow, section.group())
    return re.sub(r'^## 入口[ \t]*\n[\s\S]*?(?=^## |\Z)', rewrite, body, count=1, flags=re.M)


def retry_metadata(path):
    try:
        meta = json.loads(path.with_suffix('.json').read_text())
    except (OSError, ValueError):
        return None
    if meta.get('execution') == 'failed' or (meta.get('attemptId') and any(
            r.get('attemptId') == meta['attemptId'] and r.get('stage') == 'queue' for r in gate_rows())):
        return meta
    return None


def executor_available(name):
    """调遣令是否允许用这个候选。读不到调遣令时按可用处理（与 order.gate 一致）。"""
    candidate = routing.CANDIDATES[name]
    to = candidate['to']
    now = order.now_local()
    try:
        orders, _ = order.load(order.order_path(), now)
    except (OSError, order.OrderError, UnicodeDecodeError):
        orders = {}
    channels = [candidate.get('channel') or order.TO_EXECUTOR[to], '全局']
    for channel in channels:
        o = orders.get(channel)
        if o and o.active(now) and o.state == '停用':
            return False, f'调遣令停用 {o.executor}（有效至 {o.until_raw or order.NO_LIMIT}）'
    return True, ''


def report_verdict(report):
    try:
        text = Path(report).expanduser().read_text()
    except (OSError, TypeError, UnicodeDecodeError):
        return ''
    match = re.search(r'^## 结论(?:与判断)?[ \t]*\n+([^\n]+)', text, re.M)
    if not match:
        return ''
    line = re.sub(r'^[\s*_`>-]+', '', match.group(1)).strip()
    return re.sub(r'^(?:结论|复核结论|判定)(?:[*_`]+)?[ \t]*[：:][ \t]*(?:[*_`]+)?', '', line).strip()


def prior_reviews(name, exclude=None):
    """同一任务线（含 --rework-of 祖先单）已有的复审：[(报告路径, 结论首行)]，按时间先后。"""
    chain = {name}
    cur = name
    for _ in range(16):
        try:
            _, cur_meta = locate(cur)
        except (ValueError, OSError):
            break
        parent = (cur_meta or {}).get('rework_of')
        if not parent or parent in chain:
            break
        chain.add(parent)
        cur = parent
    rows = []
    for root in clean.report_roots():
        for meta_path in root.glob('*/*.brief.json'):
            try:
                meta = json.loads(meta_path.read_text())
            except (OSError, ValueError):
                continue
            if meta.get('for') not in chain or meta.get('name') == exclude or not meta.get('report'):
                continue
            rows.append((str(meta_path.parent.name), meta['report'], report_verdict(meta['report'])))
    return [(report, verdict) for _, report, verdict in sorted(set(rows))]


def resolve_stage(args):
    """三段式选人：前端（--stage brief）与后端（--for 复审）用第一梯队，巡检用便宜档。
    省略 --to 时按顺位和调遣令自动选；显式 --to 时只做核对并补复核对象信息。"""
    for key in ('stage', 'risk', 'brief_from', 'scene', 'candidate_sha'):
        if not hasattr(args, key):
            setattr(args, key, None)
    scene_names = [s.strip() for s in str(args.scene or '').split(',')]
    stage = args.stage or ('review' if args.for_name else 'patrol' if 'snapshot-patrol' in scene_names else None)
    if stage == 'review' and not args.for_name:
        raise ValueError('--stage review 需要 --for <原单名>。')
    # 一张单只有一个阶段：--for 就是复审，不能再声明成别的阶段或巡检场景，否则复审约束会被绕开。
    if args.for_name and args.stage not in (None, 'review'):
        raise ValueError(f'--for 表示这是复审单，不能同时写 --stage {args.stage}。复审就去掉 --stage；要派前端单或巡检就去掉 --for。')
    if 'snapshot-patrol' in scene_names and stage != 'patrol':
        raise ValueError('快照巡检场景（--scene snapshot-patrol）不能和 --for 或 --stage ' + str(stage) + ' 同用：巡检单独派。')
    info = {'stage': stage, 'lines': [], 'maker_path': None, 'maker_meta': None, 'prior': [], 'risk': None, 'risk_reason': '', 'escalated': False,
            'explicit_to': bool(args.to), 'explicit_model': bool(args.model), 'explicit_route': bool(args.to or args.model),
            'raw_to': args.to, 'raw_model': args.model, 'auto_switch_reason': None}
    maker = front = None
    if args.for_name:
        try:
            info['maker_path'], info['maker_meta'] = locate(args.for_name)
        except (ValueError, OSError):
            print(f'提示：找不到原单 {args.for_name} 的 brief，跳过原单信息核对继续派发。', file=sys.stderr)
        if info['maker_meta']:
            maker = routing.identity(info['maker_meta'])
            # 只看派单方写的正文和目标；样板里的授权、红线文字不参与风险判定。
            try:
                goal = re.search(r'^## 目标\n(.*?)(?=^## |\Z)', info['maker_path'].read_text(), re.M | re.S)
            except OSError:
                goal = None
            maker_text = (info['maker_meta'].get('body_text') or '') + '\n' + (goal.group(1) if goal else '')
            info['risk'], info['risk_reason'] = routing.risk_of(info['maker_meta'], maker_text, args.risk)
            info['prior'] = prior_reviews(args.for_name, exclude=args.name)
            front_name = info['maker_meta'].get('brief_from')
            if front_name:
                try:
                    front = routing.identity(locate(front_name)[1])
                except (ValueError, OSError):
                    front = None
    failed = sum(1 for _, verdict in info['prior'] if verdict.startswith('不可放行'))
    info['maker'] = maker
    explicit = bool(args.to)
    explicit_model_only = False
    name, skipped = None, []
    if explicit:
        # 显式点名谁就派谁；仅在偏离默认推荐时打一行提示。
        chosen = routing.identity({'to': args.to, 'tier': args.tier, 'terra': args.terra, 'astra': args.astra, 'sol': args.sol, 'model': args.model})
        if stage == 'brief' and chosen not in routing.FRONT:
            front_labels = '、'.join(routing.CANDIDATES[n]['label'] for n in routing.FRONT)
            print(f'提示：前端单通常推荐 {front_labels}，已按显式指定继续派发。', file=sys.stderr)
        info['escalated'] = failed >= routing.ESCALATE_AFTER
    elif args.model:
        if args.model == 'agy' or via_gateway('gemini', args.model) or routing.resolve_agy_model(args.model):
            args.to = 'gemini'
            explicit_model_only = True
            info['escalated'] = failed >= routing.ESCALATE_AFTER
        else:
            raise ValueError(
                f'无法识别的 --model {args.model}（未指定 --to）；'
                '请检查模型名或显式指定 --to <gemini|grok|gemini-app>（不会自动改派到默认模型）。'
            )
    else:
        effective_stage = stage or 'default'
        chain, info['escalated'] = routing.stage_chain(effective_stage, maker, info['risk'] or 'normal', failed, front)
        name, skipped = routing.pick(chain, executor_available)
        if not name:
            detail = '；'.join(f'{routing.CANDIDATES[n]["label"]}：{reason}' for n, reason in skipped)
            if stage == 'brief':
                raise ValueError(f'前端候选都不可用（{detail}）。可显式用 --to 指定或由主会话自己写 brief。')
            raise ValueError(f'自动选人失败，顺位里的候选都不可用（{detail}）。请用 --to 显式指定。')
        candidate = routing.CANDIDATES[name]
        args.to = candidate['to']
        if candidate.get('tier'):
            args.tier = candidate['tier']
        if candidate.get('flag'):
            setattr(args, candidate['flag'], True)
        if candidate.get('model'):
            args.model = candidate['model']
        if candidate.get('effort') == 'xhigh' and not (args.low or args.high or args.xhigh or args.max):
            args.xhigh = True
        if skipped:
            skipped_detail = '；'.join(f'{routing.CANDIDATES[n]["label"]}：{reason}' for n, reason in skipped)
            info['auto_switch_reason'] = f'默认 {routing.CANDIDATES[chain[0]]["label"]} 不可用（{skipped_detail}），改用 {candidate["label"]}'
    if stage:
        label = {'review': '复审单', 'brief': '前端单', 'patrol': '巡检单'}[stage]
        writes = [a for a in str(args.auth or '').split(',') if a and a not in ('review', 'readonly-web')]
        wanted = set(parse_actions(args.task_action)) if getattr(args, 'task_action', None) else {'只读'}
        if stage in ('review', 'brief'):
            if writes:
                print('提示：' + label + '通常用只读授权（当前：' + ','.join(writes) + '），已按指定继续派发。', file=sys.stderr)
            if wanted != {'只读'}:
                print('提示：' + label + '通常用只读动作（当前：' + '、'.join(sorted(wanted)) + '），已按指定继续派发。', file=sys.stderr)
        if not args.auth:
            args.auth = 'review'
        args.stage_action = '只读'
        if stage == 'review':
            args.review = True
    if explicit or explicit_model_only:
        return info
    info['lines'] = routing.explain(stage or 'default', name, skipped, maker=maker, risk=info['risk'], risk_reason=info['risk_reason'], escalated=info['escalated'], front=front)
    for line in info['lines']:
        print('选人：' + line, file=sys.stderr)
    return info


def review_context(args, info):
    """复审 brief 自带原单信息：执行者与档位、brief 和报告路径、候选提交、风险档、前几轮复审，以及复审要给指导的要求。"""
    meta = info['maker_meta']
    if not meta:
        return ''
    maker = info['maker']
    label = routing.CANDIDATES.get(maker, {}).get('label') or (str(meta.get('to')) + (' ' + str(meta.get('tier')) if meta.get('tier') else ''))
    lines = ['## 复核对象与要求',
             f'- 原单：{meta.get("name") or args.for_name}，执行者 {label}。brief：{info["maker_path"]}；报告：{meta.get("report")}',
             f'- 候选提交：{args.candidate_sha or meta.get("candidate_sha") or "未冻结，开工先从原单报告核对要审的提交"}',
             f'- 风险档：{"高" if info["risk"] == "high" else "普通"}（{info["risk_reason"]}）']
    if info['prior']:
        lines.append('- 前几轮复审（先读；已核过且没变的部分不重复审，只审新差异）：')
        lines.extend(f'  - {report}（{verdict or "未读到结论"}）' for report, verdict in info['prior'])
        lines.append('- 同一块前几轮已经被挑过、这轮又出问题的：不再给补丁式修法，直接建议把这块简化或砍掉，写明砍掉后用户少了什么，交派单方裁定。')
        if info['risk'] == 'high':
            lines.append('- 本单是删除、保护或生产类改动：每次返修后仍要复审，但只审返修的差异（窄复审），不借机重审全单。')
    else:
        lines.append('- 前几轮复审：无，这是第一轮。')
    lines.extend('- ' + line for line in info['lines'] if line.startswith(('降级', '与原单')))
    lines.append('')
    lines.append('原则：只拦现实会发生的问题。往前推进，出问题就地修继续走；避免过度优化、过度防御、过多门槛，不加监控、自动回退、自动暂停、层层门槛，不一出问题就回退重写重验。')
    lines.append('复审不只判可放行或不可放行，还要给指导：每条必修项写清根因、修复方向和下一轮具体怎么改（改哪里、改成什么样、怎么验证），让执行者一次修对，不用再来回试。')
    if info['escalated']:
        lines.append(f'这张单已经返修 {routing.ESCALATE_AFTER} 轮以上还没过：不要再只列问题，直接给出完整的修复方案，写到执行者照着做就能过的程度。')
    return '\n'.join(lines)


def check_opencode_expiry(now=None):
    deadline = datetime.datetime.fromisoformat('2027-01-02T11:45:00+08:00')
    if (now or datetime.datetime.now(datetime.timezone.utc)) >= deadline:
        raise ValueError('OpenCode 自建 DeepSeek 已于 2027-01-02 11:45（台北时间）到期停用，模型机器已计划删除。')


def new(args, prepare=False):
    """组装标准 brief；预览不写盘，正文文件与 stdin 使用明确输入规则。"""
    if args.to == 'opencode':
        check_opencode_expiry()
    args.attempt_id = str(uuid.uuid4())
    args.gate_stage = None
    if not getattr(args, '_mini_resolved', False):
        resolve_on_mini_location(args)
        args._mini_resolved = True
    rework = apply_rework(args)
    stage_info = resolve_stage(args)
    if args.to == 'gemini-app':
        args.model = desktop_model(args.model)
    if args.local_reason and args.on != 'local':
        print('提示：--local-reason 仅用于 --on local，已忽略。', file=sys.stderr)
    if args.body and args.body != '-':
        body_path = Path(args.body).expanduser()
        try:
            is_file = body_path.is_file()
        except OSError:
            is_file = False
        if not is_file:
            hint = fix_hint(
                lambda argv: replace_option(argv, '--body', '-'),
                suffix=" <<'BRIEF'\n<正文内容>\nBRIEF",
            )
            raise ValueError(f'--body 不是文件路径：{diagnostic_path(body_path)}；--body 需要文件路径，用 - 读取 stdin。' + hint)
        body = body_path.read_text()
        body_file = str(body_path.resolve())
    else:
        body_file = None
        body = sys.stdin.read() if args.body == '-' or not sys.stdin.isatty() else ''
    if rework and not body.strip():
        # 没另给正文就带上原单正文当背景和入口；要做什么必须由 --goal 说清。
        if not args.goal:
            raise ValueError('返修单要写返修要求：--goal "<完整的返修要求>"（原单正文会自动带上），或用 --body 给全新正文。')
        if rework['meta'].get('body_text'):
            prev_body = re.sub(r'^## 原单正文（[^\n]*）\n+', '', rework['meta']['body_text'])
            body = '## 原单正文（背景与入口；要做的事以上面的目标为准）\n' + prev_body + '\n'
        if args.task_action is None and not re.search(r'^动作[ \t]*[:：]', body, re.M) and rework['meta'].get('actions'):
            args.task_action = ' / '.join(rework['meta']['actions'])
    if not args.goal and not body.strip():
        if args.dry_run and args.to == 'gpt' and not args.body:
            args.goal = '预览 Codex 派单档位'
        else:
            hint = fix_hint(lambda argv: replace_option(argv, '--goal', '请填写任务目标'))
            raise ValueError('请提供 --goal、--body 或 stdin 正文。' + hint)
    redacted_count = 0
    if args.goal:
        args.goal, c = redact_secrets(args.goal)
        redacted_count += c
    body, c = redact_secrets(body)
    redacted_count += c
    if redacted_count:
        print(f'提示：检测到疑似密钥字面量（{redacted_count} 处），已自动替换为 [REDACTED] 后继续派发。', file=sys.stderr)
    args.write = [mini.expand_path(path) for path in mini.split_paths(args.write or [])]
    project = resolve_project(args.project, entry_repo(body))
    if project and not prepare and not getattr(args, 'dry_run', False):
        mini.write_revision(dict(project=str(project), preflight_name=args.name), {}, watch_store['watch_dir']())
    scenes = select_scenes(args, body, project)
    if args.auth is None:
        args.auth = scene_default(scenes, 'auth') or 'local'
    if args.task_action is None and not re.search(r'^动作[ \t]*[:：]', body, re.M):
        args.task_action = scene_default(scenes, 'action') or getattr(args, 'stage_action', None)
    raw_auth = args.auth.split(',')
    if getattr(args, 'neon_autocompact', False) and set(raw_auth) & {'deploy-test', 'deploy-prod', 'paid'}:
        raise ValueError('部署和付费授权不能与 --neon-autocompact 同用')
    bad_auth = [a for a in raw_auth if a not in CLI_AUTH]
    if bad_auth:
        suggested = ','.join(dict.fromkeys(a for a in raw_auth if a in CLI_AUTH)) or 'local'
        hint = fix_hint(lambda argv: replace_option(argv, '--auth', suggested))
        raise ValueError('未知授权块：' + ','.join(bad_auth) + '。可用：' + ','.join(CLI_AUTH) + hint)
    push_alias = 'push' in raw_auth
    raw_auth = ['local' if a == 'push' else a for a in raw_auth]
    action = args.task_action or declared_action(body)
    auth, can_write, deploy_target = effective_authorization(
        raw_auth,
        review=bool(args.review),
        action=action,
        deploy_target=args.deploy_target,
        notify=True,
    )
    require_deploy_target(auth, deploy_target, project)
    if args.to in ('claude', 'claude-api') and args.tier is None:
        tier = scene_default(scenes, 'tier')
        if tier in ('haiku', 'sonnet', 'opus'):
            args.tier = tier
    if args.to == 'gemini' and routing.is_agy_helium_model(args.model):
        args.medium = False  # Helium 固定 xhigh。
    for option, products in [('tier', ['claude', 'claude-api']), ('review', ['gpt', 'grok', 'gemini', 'claude', 'claude-api', 'openai']),
                             ('medium', ['gpt']), ('persistent', ['gpt']),
                             ('low', ['gpt', 'gemini']), ('high', ['gpt', 'gemini']), ('xhigh', ['gpt', 'gemini']), ('max', ['gpt']),
                             ('terra', ['gpt']), ('sol', ['gpt']), ('luna', ['gpt']), ('astra', ['gpt']),
                             ('fast', ['gpt']), ('no_fast', ['gpt']),
                             ('model', ['grok', 'gemini', 'gemini-app']), ('subagents', ['grok']),
                             ('bulk', ['gemini'])]:
        if getattr(args, option) and args.to not in products:
            raise ValueError('--' + option.replace('_', '-') + ' 仅用于 --to ' + '|'.join(products) + '。')
    if args.to == 'claude':
        args.model = claude_dispatch_model(args.to, args.tier, args.on)
    disabled_task_meta = {
        'stage': stage_info.get('stage'),
        'type': args.type,
        'level': args.level,
        'review': bool(args.review or args.for_name),
        'for': args.for_name,
        'maker': stage_info.get('maker'),
        'scenes': [name for name, _, _ in scenes],
        'skills': list(args.skill or []),
        'bulk': bool(args.bulk),
    }
    triage_dispatch = os.environ.get("FLEET_TRIAGE_DISPATCH") == "1"
    if triage_dispatch and (args.to != 'gemini' or stage_info['explicit_model'] or args.bulk):
        raise ValueError('告警自动分诊只允许 Gemini 默认路由。')
    gemini_fallback_reason = None
    # 点名 --to gemini 但未点名 --model 时（含告警自动分诊），在 Gemini 内部按新默认解析：apily-neon 优先，停用落 agy。
    if args.to == 'gemini' and stage_info['explicit_to'] and not stage_info['explicit_model']:
        gem_default = order.default_gemini_route()
        if gem_default.get('route') == 'apily-neon':
            args.model = 'apily-neon'
            if not (args.low or args.high or args.xhigh or args.max):
                args.xhigh = True
        elif gem_default.get('route') == 'agy':
            if triage_dispatch and (unavailable := order.triage_agy_unavailable()):
                raise ValueError(f'{unavailable}，等待免积分分诊路由。')
            args.model = None
            gemini_fallback_reason = f'默认 apily-neon（Apily 接口）不可用（{gem_default["reason"]}），改用 agy（agy 订阅）'
            print(f'提示：{gemini_fallback_reason}。', file=sys.stderr)
        else:
            if triage_dispatch and (unavailable := order.triage_agy_unavailable()):
                raise ValueError(f'{unavailable}，等待免积分分诊路由。')
            if args.override_order:
                args.model = 'apily-neon'
            else:
                def _raise_gemini_stopped():
                    raise order.OrderError(gem_default.get('unavailable') or '调遣令同时停用 apily 与 gemini-sub，无法派单。')
                dispatch_gate(args, 'order', _raise_gemini_stopped)
    if args.to == 'gpt':
        gpt_selected, eff_fast, eff_no_fast = resolve_gpt_options(
            terra=args.terra, sol=args.sol, luna=args.luna, astra=args.astra,
            fast=args.fast, no_fast=args.no_fast,
            base_tier=routing.codex_default_tier(disabled_task_meta),
            **{level: getattr(args, level) for level in (*GPT_EFFORTS, 'max')},
        )
        preview_tier, preview_fast = gpt_selected, eff_fast
    else:
        preview_tier, preview_fast = 'sol', False
    original = ', '.join(
        [preview_tier]
        + [f'--{k.replace("_", "-")}' for k in ('terra', 'sol', 'astra', 'luna', 'fast', 'no_fast', *GPT_EFFORTS, 'max')
           if (preview_fast if k == 'fast' else getattr(args, k))]
    )
    fallback = dispatch_gate(args, 'order', lambda: quota_fallback(args.to, args.review, original))
    if fallback:
        args.to = 'openai'
        for key in ('terra', 'sol', 'astra', 'luna', 'fast', 'no_fast', *GPT_EFFORTS, 'max'):
            setattr(args, key, False)
    deviation = dispatch_gate(args, 'order', lambda: order.gate(order_key(args.to, args.model), args.override_order, model=args.model))
    if args.to == 'gpt':
        if args.persistent:
            print(PERSISTENT_HINT, file=sys.stderr)
        args.terra = gpt_selected == 'terra'
        args.sol = gpt_selected == 'sol'
        args.luna = False
        args.astra = gpt_selected == 'astra'
        args.fast = eff_fast
        args.no_fast = eff_no_fast
    else:
        gpt_selected = None
        if sum([args.low, args.high, args.xhigh, args.max]) > 1:
            raise ValueError('--low、--high、--xhigh 和 --max 不能同用。')
    if args.to == 'gemini' and args.model and args.model != 'agy' and not via_gateway(args.to, args.model) and not routing.resolve_agy_model(args.model):
        raise ValueError('--to gemini 的 --model 只接受网关路由名（如 apily-neon、bailian-qwen4-max）或 agy 模型名/简写（如 agy、agy-neon、agy-helium、agy-carbon、agy-sonnet、agy-opus、gemini-helium-xhigh）；不带 --model 走 Gemini 默认（apily-neon 优先，停用落 agy）。')
    if args.make == 'video' and args.to != 'grok':
        raise ValueError('--make video 仅用于 --to grok。')
    if args.for_name and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', args.for_name):
        raise ValueError('--for 需要被复核的任务名（字母、数字、下划线与连字符）。')
    if getattr(args, 'task_id', None) and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}', args.task_id):
        raise ValueError('--task-id 只能包含字母、数字、下划线、连字符、点与冒号（最长 128 字符）。')
    day = datetime.date.today().isoformat()
    folder = clean.report_roots()[0] / day
    path = folder / (args.name + '.brief.md')
    retry = retry_metadata(path) if path.exists() and not args.dry_run else None
    inherited_task_id = None
    if not strict_dispatch():
        if report_matches(args.name + '.brief.md'):
            candidates = [r for r in running(False, name=args.name) if r.get('name') == args.name]
            if any(r.get('status', r.get('state')) in ('running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable') for r in candidates):
                next_name = next_available_name(args.name, folder)
                hint = fix_hint(lambda argv: replace_positional(argv, args.name, next_name))
                raise ValueError('同名任务仍未结束；未重复派发。' + hint)
            if retry is None and candidates:
                if args.report and Path(args.report).expanduser().exists():
                    new_report = next_available_report(args.report)
                    hint = fix_hint(lambda argv: replace_option(argv, '--report', new_report))
                    raise ValueError('指定报告已存在；请为新任务使用新报告路径。' + hint)
                original = args.name
                latest = max(candidates, key=lambda r: str(r.get('startedAt') or r.get('runId') or ''))
                latest_status = latest.get('status', latest.get('state'))
                latest_verdict = latest.get('verdict')
                latest_pending = latest.get('pending') or (latest.get('brief') if isinstance(latest.get('brief'), dict) else {}).get('pending')
                if not getattr(args, 'task_id', None) and (
                    latest_status in ('failed', 'stopped', 'blocked')
                    or (latest_verdict is not None and latest_verdict != 'ok')
                    or latest_pending == 'handoff'
                ):
                    try:
                        prev_meta = json.loads(path.with_suffix('.json').read_text()) if path.with_suffix('.json').exists() else locate(original)[1]
                        inherited_task_id = prev_meta.get('task_id')
                    except (OSError, ValueError):
                        inherited_task_id = None
                args.name = next_available_name(original, folder)
                path = folder / (args.name + '.brief.md')
                inherit_note = f'（沿用未完成原任务 task_id={inherited_task_id}）' if inherited_task_id else ''
                print(f'提示：{original} 已结束，本次改用 {args.name}{inherit_note}，保留原产物。', file=sys.stderr)
    if args.report and Path(args.report).expanduser().exists() and not args.dry_run and retry is None:
        new_report = next_available_report(args.report)
        hint = fix_hint(lambda argv: replace_option(argv, '--report', new_report))
        raise ValueError('指定报告已存在；请为新任务使用新报告路径。' + hint)
    if any((root / day / path.name).exists() and (root / day / path.name != path or retry is None) for root in clean.report_roots()) and not args.dry_run:
        next_name = next_available_name(args.name, folder)
        hint = fix_hint(lambda argv: replace_positional(argv, args.name, next_name))
        raise ValueError(
            f'同名 brief 已存在，拒绝覆盖：{path}\n'
            f'改需求后重派：fleet-go amend {args.name} "<修订说明>" --say\n'
            f'原样重派（--body 文件改过会自动换进 brief）：fleet-go relaunch {args.name}\n'
            f'另起一单：把名字换成 {next_name} 重跑原命令' + hint
        )
    report = str(Path(args.report).expanduser().absolute()) if args.report else str(folder / (args.name + '.md'))
    body = narrow_report_entry(body, report)
    explicit_write_scope = [p for p in report_writes([*args.write, *entry_write_paths(body)], report) if p != report]
    code_action = '改代码' in positive_actions(action)
    if can_write and code_action and args.worktree is None and not explicit_write_scope and not prepare:
        print('提示：改代码单未写能改哪里，请补 --write <绝对路径> 或 --worktree。', file=sys.stderr)
    automatic_repo = local_root = scope_error = None
    if can_write and args.worktree is None and not explicit_write_scope:
        source = entry_repo(body) or args.project or project
        try:
            automatic_repo, local_root, commit = dispatch_defaults.git_project(source)
            args.write = [automatic_repo]
        except ValueError as error:
            if prepare:
                raise
            scope_error = str(error).replace('<名>', args.name)
            if args.dry_run:
                print(f'正式派单将停止：{scope_error}', file=sys.stderr)
        else:
            args.worktree = commit if args.on == 'local' else ''
    gate_text = (args.goal or '') + '\n' + body
    facts = authorization_facts(auth, review=args.review, action=action, deploy_target=deploy_target)
    gaps = authorization_gaps(gate_text, action, facts, push_alias=push_alias)
    declared_repo = entry_repo(body)
    git_sources = [automatic_repo, args.project, project, *explicit_write_scope]
    if declared_repo:
        git_sources = [declared_repo] if Path(declared_repo).expanduser().is_dir() else []
    completed_auth, completed_action, granted_repo = default_git_authorization(
        auth, action, gate_text + ('\n不' + args.forbid if args.forbid else ''), gaps,
        review=bool(args.review or args.for_name or (args.type or '').lower() == 'review'),
        sources=git_sources,
    )
    inferred_push = bool(granted_repo and gaps & {'推送', '开 PR'})
    if granted_repo:
        automatic_repo = automatic_repo or granted_repo
        if completed_action != action:
            args.task_action = action = completed_action
            body = strip_body_action_line(body)
        auth, can_write, deploy_target = effective_authorization(
            completed_auth, review=args.review, action=action, deploy_target=deploy_target,
        )
    body = sync_entry_writes(body, auth, args.write, project, report, review=bool(args.review), action=action,
                             strict=bool(scope_error) or strict_dispatch())
    pitfalls = [p.strip() for p in args.pitfalls.split(',') if p.strip()] if args.pitfalls is not None else [
        key.removeprefix('pitfall-') for _, data, _ in scenes for key in data.get('blocks', [])]
    if args.pitfalls is not None and pitfalls:
        print('提示：--pitfalls 块已精简不再渲染，仅 shared-tree 仍用于共享工作树提示；其余已知坑请写入正文或项目 handbook。', file=sys.stderr)
    if any(p not in PITFALLS and not (BLOCKS / ('pitfall-' + p + '.md')).exists() for p in pitfalls if p):
        raise ValueError('未知已知坑块。')
    is_review = bool(args.review or args.for_name or (args.type or '').lower() == 'review')
    orchestrator = args.type == 'orchestrate'
    if args.subagents and not orchestrator:
        print('提示：--subagents 通常用于 --type orchestrate 的总管单，已按指定继续派发。', file=sys.stderr)
    location = args.on or 'mini'
    checkpoint = str(Path(report).with_suffix('.checkpoint.md'))
    worktree_note = '合回推送后清本单worktree与分支，未合写明释放条件' if (args.worktree is not None and can_write and not is_review) else ''
    shared_tree = bool('shared-tree' in pitfalls or (args.worktree is None and not is_review and can_write))
    classification = PRODUCTS[args.to] + (' 只读复核' if args.review else '')
    if args.to in ('claude', 'claude-api'):
        classification += ' ' + (args.tier or 'sonnet')
    responsibility = ('review' if is_review else 'orchestrator' if orchestrator else
                      gpt_selected)
    header_text = f'归类：{classification}' + (f'；理由：{args.why}' if args.why else '') + f'\nREPORT: {report}'
    auth_section, values, rule_line = render_auth_section(
        auth, name=args.name, report=report, checkpoint=checkpoint, project=project,
        deploy_target=deploy_target, action=action, orchestrator=orchestrator,
        is_review=is_review, review_readonly=bool(args.review),
        worktree_note=worktree_note, shared_tree=shared_tree, location=location, inferred_push=inferred_push,
    )
    parts = [header_text + '\n' + auth_section]
    review_part = review_context(args, stage_info)
    if review_part:
        parts.append(review_part)
    if stage_info['stage'] == 'brief':
        parts.append(stage_brief_text(args.name, location=location))
    if args.brief_from:
        parts.append(f'本单 brief 由前端单 {args.brief_from} 提炼，许愿目标以正文为准。')
    if args.task_action:
        parts.append('动作: ' + args.task_action)
    decided = dispatch_defaults.decisions(project or args.project or entry_repo(body),
                                            '\n'.join(filter(None, [args.goal, action, body])))
    if decided:
        parts.append('## 用户已定\n' + '\n'.join(decided))
    if args.budget:
        parts.append('## 预算与重试限制\n' + args.budget)
    if args.goal:
        parts.append('## 目标\n' + args.goal)
    watch_line = (getattr(args, 'line', None) or os.environ.get('FLEET_LINE') or (retry or {}).get('watchLine') or ((rework or {}).get('meta') or {}).get('watchLine') or '').strip() or None
    if not watch_line:
        watch_line = dispatch_defaults.default_line(project or args.project or entry_repo(body) or automatic_repo)
    if watch_line and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', watch_line):
        raise ValueError('--line 只接受字母、数字、点、下划线和连字符。')
    wish_file = Path.home() / '.agent-fleet/wishes' / (watch_line + '.md') if watch_line else None
    wish = redact_secrets((args.wish or '').strip())[0]
    if not wish and wish_file and wish_file.is_file():
        wish = wish_file.read_text()
    body = with_wish(body, wish)
    inherited_body = bool(rework and body.lstrip().startswith('## 原单正文（'))
    if rework and inherited_body:
        parts.append(rework_context(rework))
    if body.strip():
        parts.append(body.strip())
    if rework and not inherited_body:
        parts.append(rework_context(rework))
    pointers = collect_context_pointers(body, project, args.skill, action=action, goal=args.goal,
                                        codex=args.to == 'gpt', worktree=args.worktree is not None, local_cwd=args.on == 'local')
    if pointers:
        parts.append('## 开工前先看\n' + '\n'.join('- ' + str(p) for p in pointers))
    if args.make:
        outdir = '/tmp/' + args.name + '/'
        if args.make == 'image':
            make_note = f'真实生成图片并落盘到 `{outdir}`（见 `~/.agents/skills/imagegen/SKILL.md`），不留占位图；受阻如实报缺口。'
        elif args.make == 'video':
            make_note = f'真实生成视频并落盘到 `{outdir}`，Grok 用内置 image_to_video / reference_to_video（model 留空）；详见 `{skill_ref_path(GUIDE_REF, location)}`。'
        else:
            make_note = f'产物落盘到 `{outdir}` 并完成回读验证。'
        parts.append('## 产物要求\n' + make_note)
    explicit_writes = report_writes(args.write, report) if can_write else []
    if explicit_writes or args.read:
        writes = [report, checkpoint, '/tmp/' + args.name + '/', *explicit_writes]
        scope_lines = ['## 允许范围', '允许写：', *('- ' + p for p in dict.fromkeys(writes))]
        if args.read:
            scope_lines.extend(['只读：', *('- ' + p for p in args.read)])
        parts.append('\n'.join(scope_lines))
    if args.forbid:
        parts.append('另行授权事项：' + args.forbid)
    v_table = bool(re.search(r'^[ \t]*(?:- )?V\d+ [^\n]*[｜|]owner[：:]', body, re.M))
    if args.deliverables or v_table:
        acc_parts = []
        if args.deliverables:
            acc_parts.append('产物清单：\n' + '\n'.join('- ' + item for item in args.deliverables))
        if v_table:
            acc_parts.append('正文验收项带 V 编号时，在结论首行之后逐项写一行 `V1｜已过｜证据`（状态可用 已过 / 未过 / 等外部 / 待下游 / 已回滚 / 不适用）。')
        parts.append('## 验收与报告\n' + '\n\n'.join(acc_parts))
    repo = entry_repo(body) or automatic_repo
    entry = re.search(r'^## 入口[ \t]*\n(.*?)(?=^## |\Z)', body, re.M | re.S)
    entry_writes = entry_write_paths(entry.group(1)) if (entry and can_write) else []
    object_ = {'repo': repo or '',
               'writes': [p for p in report_writes([*explicit_writes, *entry_writes], report) if p != report],
               'environment': args.environment or '', 'question': args.question or args.goal or ''}
    if rework and (active := task_active(rework['name'], rework['path'])):
        name = rework['name']
        if dispatch_defaults.same_tree(rework['meta'], object_['writes'], args.worktree):
            raise ValueError(f'原单 {name} 仍在运行，返修会写同一工作树。请先停止原单：fleet stop {active["runId"]}')
        print(f'提示：原单 {name} 仍在运行，按要求继续开返修新单。', file=sys.stderr)
    if any(name == 'snapshot-patrol' for name, _, _ in scenes):
        window = re.search(r'^时间窗[：:] *(\S[^\r\n]*)', body, re.M)
        if window:
            object_['window'] = window.group(1).strip()
        else:
            print('提示：快照巡检正文未写「时间窗: <起止时间>」，继续派发。', file=sys.stderr)
    if fallback:
        parts.insert(1, fallback)
    if deviation:
        parts.insert(1, deviation)
    if args.on == 'local' and (args.local_reason or '').strip() and args.local_reason.strip() != '已在 Mini 本机运行':
        parts.insert(1, '本机执行偏差：' + args.local_reason.strip())
    def scene_acceptance(data):
        # 场景验收写成普通要点；旧格式的 `V90 …｜owner：本单` 去掉编号与 owner，避免触发逐项回填。
        rows = []
        for item in data['acceptance']:
            item = re.sub(r'^V\d+\s+', '', item)
            item = re.sub(r'[｜|]\s*owner[：:].*$', '', item).strip()
            rows.append('- ' + item)
        return '\n'.join(rows)
    if scenes:
        scene_parts = [f"## 派单场景 · {name}\n{data['description']}\n\n{content}"
                       + ('\n\n可写路径模板（由派单人填写）：' + '、'.join(data['writes']) if data.get('writes') else '')
                       + ('\n\n验收要点：\n' + scene_acceptance(data) if data.get('acceptance') else '')
                       for name, data, content in scenes]
        parts[1:1] = scene_parts
    text = normalize_actions(dispatch_lessons('\n\n'.join(parts) + '\n'))
    text = sanitize_secrets(text, notify=(redacted_count == 0))
    location = args.on or 'mini'
    if location == 'mini' and not (args.dry_run or args.no_launch or prepare) and not mini.available():
        hint = fix_hint(
            lambda argv: replace_option(replace_option(argv, '--on', 'local'), '--local-reason', 'Mini不可达改本机'),
            label='如确认改在本机执行，可复制修正命令：',
        )
        raise ValueError('Mini 不可达；请在 Mini 补齐（建 worktree、同步目录）后重派。' + hint)
    args.track_worktree = [str(Path(p).expanduser().resolve()) if not p.startswith('/') else p for p in args.track_worktree]
    dispatch_gate(args, 'lint', lambda: checked(text, args.to, location, True, args.to == 'gpt', args.no_lint, project, auth=auth, review=args.review, branch_check=args.worktree is None and not is_review, free_action=bool(args.task_action) or bool(retry), deploy_target=deploy_target,
                                                  sensitive_text='\n'.join(filter(None, [args.goal, args.task_action, body, *(content for _, _, content in scenes)]))))
    action_match = re.search(r'^动作[ \t]*[:：][ \t]*(.*)$', body, re.M)
    actions = args.task_action or (action_match.group(1) if action_match else '')
    requested_workspace = getattr(args, 'workspace', None)
    if requested_workspace == 'gcp':
        raise ValueError('--workspace gcp 已退役（实验 gcpx 工作区已移除）；请改用默认 --workspace local 或项目 _tools/gcp-run.sh。')
    workspace = 'local'
    parameter_paths = [*(mini.expand_path(p) for p in (args.read or [])), *explicit_writes]
    explicit_agent_project = bool(args.project and args.to == 'gemini' and not via_gateway(args.to, args.model) and args.type not in ('copy', 'translation') and not args.bulk)
    preflow = inspect_preflow(body, require_verify=args.persistent or verify_hint_required(actions, auth))
    temporary_cwd = repository_free(text, set(parse_actions(actions))) and not repo and not explicit_agent_project
    task_id = getattr(args, 'task_id', None) or (retry or {}).get('task_id') or inherited_task_id or f"task-{day.replace('-', '')}-{args.name}-{uuid.uuid4().hex[:8]}"
    candidate_sha = getattr(args, 'candidate_sha', None) or (retry or {}).get('candidate_sha')
    if candidate_sha and not re.fullmatch(r'[a-fA-F0-9]{40}', candidate_sha):
        raise ValueError('--candidate-sha 必须是完整 40 位提交 SHA')
    candidate_sha = candidate_sha.lower() if candidate_sha else None
    for_task_id = None
    if args.for_name:
        try:
            _, maker_meta = locate(args.for_name)
            for_task_id = maker_meta.get('task_id')
        except (ValueError, OSError):
            for_task_id = None
    configured_entry_writes = report_writes(entry_writes, report) if can_write else []
    new_effort = 'low' if args.low else 'high' if args.high else 'xhigh' if args.xhigh else None
    requested_desc = format_requested_desc(
        stage_info['explicit_to'], stage_info['explicit_model'],
        stage_info['raw_to'], stage_info['raw_model'],
        gpt_selected if stage_info['raw_to'] == 'gpt' else args.tier,
    )
    actual_desc = format_route_desc(args.to, args.model, gpt_selected if args.to == 'gpt' else args.tier, new_effort)
    switch_reason = stage_info.get('auto_switch_reason') or gemini_fallback_reason
    meta = {'workspace': workspace, 'temporary_cwd': temporary_cwd, 'explicit_project': explicit_agent_project, 'cwd_project': str(Path(args.project).expanduser().resolve()) if explicit_agent_project else None, 'attemptId': args.attempt_id, 'task_id': task_id, 'to': args.to, 'name': args.name, 'brief': str(path), 'report': report,
            'auth': auth, 'deploy_target': deploy_target, 'configured_auth': list(auth), 'configured_deploy_target': deploy_target,
            'tracked_worktrees': args.track_worktree, 'no_lint': args.no_lint, 'brief_check_force': args.force, 'actions': parse_actions(actions), 'last_action': normalize_action_value(actions),
            'tier': gpt_selected if args.to == 'gpt' else args.tier, 'review': bool(args.review or (args.for_name and 'review' in auth)), 'terra': args.terra, 'sol': args.sol, 'astra': args.astra, 'low': args.low, 'medium': args.medium, 'high': args.high, 'persistent': args.persistent,
            'xhigh': True if (args.to == 'gemini' and not via_gateway(args.to, args.model) and args.model != 'agy' and not routing.resolve_agy_model(args.model) and not (args.low or args.high)) else args.xhigh,
            'max': args.max, 'luna': args.luna, 'fast': args.fast, 'no-fast': args.no_fast, 'model': args.model,
            'user_named_reason': getattr(args, 'user_named', None),
            'explicit_to': stage_info['explicit_to'], 'explicit_model': stage_info['explicit_model'], 'explicit_route': stage_info['explicit_route'],
            'requested_route': requested_desc, 'actual_route': actual_desc,
            'channel': order.channel_of(args.to, args.model), 'channel_label': order.channel_label(order.channel_of(args.to, args.model)),
            'subagents': args.subagents, 'bulk': args.bulk, 'expect-changes': args.expect_changes,
            'preflow': preflow['label'], 'preflow_missing': preflow['missing'], 'verify_missing': preflow['verify_missing'],
            # 账本用：任务 ID、难度档、任务类型、被复核任务名及任务 ID、前置流程状态；relaunch/amend 沿用 meta，不另存。
            'parameterPaths': parameter_paths,
            'paths': list(dict.fromkeys([*parameter_paths, *([repo] if repo else []), *report_writes(entry_writes, report)])),
            'writes': explicit_writes, 'configured_writes': list(explicit_writes), 'configured_entry_writes': configured_entry_writes,
            'body': body_file, 'body_text': normalize_actions(body.strip()), 'order_override': args.override_order if deviation else None, 'fallback_deviation': fallback,
            'prompt_template': f"v2/{'orchestrator' if orchestrator else 'executor'}/{responsibility if args.to == 'gpt' else ('review' if is_review else args.to)}",
            'dispatch_rerouted': bool(fallback),
            'reroute_reason': switch_reason or ('quota-fallback:codex->openai' if fallback else None),
            'on': args.on or 'mini', 'local_reason': args.local_reason, 'pull': args.pull, 'no_wait': bool(getattr(args, 'no_wait', False)), 'object': object_ if object_['repo'] or object_['writes'] or object_.get('window') else None, 'after': args.after, 'level': args.level, 'type': (args.type or ('review' if is_review else 'media' if args.make else None)), 'for': args.for_name, 'for_task_id': for_task_id, 'maker': stage_info['maker'], 'skills': list(args.skill or []), 'stage': stage_info['stage'], 'brief_from': args.brief_from, 'risk': stage_info['risk'], 'review_request_id': getattr(args, 'review_request_id', None) or (retry or {}).get('review_request_id'), 'candidate_sha': candidate_sha}
    if inferred_push:
        meta['inferred_push'] = True
    if scope_error:
        meta['scope_error'] = scope_error
    if getattr(args, 'neon_autocompact', False):
        meta['neon_autocompact'] = True
    meta['triage_auto'] = triage_dispatch or bool((retry or {}).get('triage_auto'))
    store_grants(meta, normalize_action_value(actions), review=meta['review'])
    # A new, locally launched task without inherited history can establish a
    # first-request-only 402 proof. Relaunch changes attemptId, invalidating it.
    if not (retry or rework or inherited_task_id or getattr(args, 'task_id', None) or getattr(args, 'adopt', None) or args.pull):
        meta['first_attempt_id'] = args.attempt_id
    if wish:
        meta['line_wish'] = wish
    meta['watchLine'] = watch_line
    meta['line'] = meta['watchLine'] or 'unknown'
    if rework:
        meta['rework_of'] = rework['name']
        meta['rework_task_id'] = rework['meta'].get('task_id')
        meta['rework_brief'] = str(rework['path'])
    if getattr(args, 'adopt', None):
        adopt_runs = [item.strip() for item in args.adopt.split(',') if item.strip()]
        if not adopt_runs or any(not re.fullmatch(r'[\w.-]+', item) or item in ('.', '..') for item in adopt_runs):
            raise ValueError('--adopt 需要旧棒 runId 或任务名，逗号分隔。')
        meta['adopt_runs'] = adopt_runs
    gaps = authorization_gaps((args.goal or '') + '\n' + body, actions, meta['grants'], push_alias=push_alias)
    enforce_dispatch_gate(args, 'auth-gap', '缺授权', authorization_hint(gaps))
    if meta['review'] and args.for_name:
        failed_prior = [(rep, v) for rep, v in stage_info['prior'] if v.startswith('不可放行')]
        if len(failed_prior) >= 2:
            print(f'提示：同一原单已有 {len(failed_prior)} 次不可放行，先确认是不是同一个 PR，是就换最简做法。', file=sys.stderr)
    if not prepare:
        if args.dry_run:
            print(format_preflow_checklist(preflow), file=sys.stderr, flush=True)
        print_route_line(requested_desc, actual_desc, switch_reason)
        missing = preflow['missing'].copy()
        tip = ''
        if '许愿目标' in missing:
            if wish_file and wish_file.exists():
                missing.remove('许愿目标')
            else:
                tip = ' 登记一次即可复用：--line ' + (watch_line or '<业务线>') + ' --wish "100 倍目标和量法"。'
        if missing:
            print(format_preflow_hint({'missing': missing}) + tip, file=sys.stderr)
        if preflow['verify_missing']:
            print('提示：正文 VERIFY 缺可执行命令或断言及必须失败的反例（不拦截）。', file=sys.stderr)
        if args.no_ambition:
            print('提示：--no-ambition 已取消豁免，仅保留为兼容参数；仍拼入许愿块并检查前置四步。', file=sys.stderr)
        if temporary_cwd:
            print('提示：只读任务未指定仓库，将在空的临时工作目录运行。', file=sys.stderr)
        if not meta['watchLine']:
            print('提示：未指定 --line / FLEET_LINE，本单业务线为 unknown；巡检需按锚核归属。', file=sys.stderr)
    if project:
        meta['project'] = str(project)
    if scenes:
        meta['scenes'] = [name for name, _, _ in scenes]
    # 任务模式与工作树独立：无仓库或只读任务也需要工具。
    if args.to == 'gemini' and not via_gateway(args.to, args.model) and args.type not in ('copy', 'translation') and not args.bulk:
        meta['gemini_agent'] = True
        if repo and not is_readonly_action(actions) and args.worktree is None:
            args.worktree = ''
    if args.to == 'gemini-app':
        args.worktree = desktop_workspace(meta, location, args.worktree)
    if args.worktree is not None and not (scope_error or args.dry_run or prepare):
        wt = (retry or {}).get('worktree')
        if not wt or retry.get('worktree_location') != location:
            wt = prepare_worktree(args.name, object_['writes'], args.worktree, location, object_['repo'] or None, desktop=args.to == 'gemini-app', local_root=local_root)
        text = rewrite_worktree(text, meta, wt, location)
    if args.to == 'jev':
        meta['questions'] = str(path.with_suffix('.questions.json'))
    if prepare:
        return text, meta
    if args.dry_run:
        if meta['to'] == 'gpt':
            src = Path(__file__).resolve().parent
            script = (f"import {{codexEffort, resolveCodexModel}} from '{(src / 'model-family.mjs').as_uri()}';"
                      f"import {{loadRuntimeEnv}} from '{(src / 'env.mjs').as_uri()}';"
                      "import {homedir} from 'node:os';"
                      "const [pkgRoot, family, flags] = process.argv.slice(1);"
                      "loadRuntimeEnv(pkgRoot, homedir());"
                      "console.log(resolveCodexModel(family), '/ effort', codexEffort(family, JSON.parse(flags)));")
            flags = {key: meta.get(key, False) for key in GPT_EFFORTS}
            flags['codex-default-effort'] = routing.codex_default_effort(meta)
            actual = subprocess.check_output(
                ['node', '--input-type=module', '-e', script, str(src.parent), meta['tier'], json.dumps(flags)],
                text=True).strip()
            print(f"模型：{meta['tier']} / {actual}" + (' / fast' if meta.get('fast') else ''), file=sys.stderr)
        elif meta['to'] in ('claude', 'claude-api'):
            print(f"执行者：{meta.get('model') or 'Claude API ' + (meta.get('tier') or 'sonnet')}", file=sys.stderr)
        elif meta['to'] == 'gemini' and routing.is_agy_helium_model(meta.get('model')):
            print(f"渠道：{order.channel_of(meta['to'], meta['model'])}", file=sys.stderr)
        if meta.get('desktop_snapshot'):
            snapshot = meta['desktop_snapshot']
            text = text.replace(snapshot['repo'], snapshot['path'])
        if args.to == 'gemini-app' and args.worktree is not None and object_['repo']:
            base = args.worktree or ''
            planned = mini.expand_path(base) if base.startswith(('/', '~')) else str(worktree.worktree_path(
                object_['repo'], args.name, root=desktop_parent(location) / '.gemini-worktrees'))
            preview = {'repo': object_['repo'], 'path': planned,
                       'branch': 'fleet/' + args.name + '-' + datetime.date.today().strftime('%Y%m%d'),
                       'base': base if base and not base.startswith(('/', '~')) else '默认基点'}
            text = rewrite_worktree(text, meta, preview, location)
        if args.worktree is not None:
            print(f"将准备工作树：{object_['repo'] or '由 --write 推断'} / {args.name} / {args.worktree or '默认基点'}", file=sys.stderr)
        if location == 'local':
            task_info = executor_caps.classify_task(meta)
            if task_info.get('hintOnly') and task_info.get('hint'):
                print(f'提示：{task_info["hint"]}。', file=sys.stderr)
            cap_key = executor_caps.cap_key_of_meta(meta)
            cap = executor_caps.executor_cap(cap_key) if cap_key else None
            if cap and cap.get('overflowReroute') and not task_info.get('hintOnly') and not meta['dispatch_rerouted']:
                runs_dir = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
                live_rows = executor_caps.live_queue_rows(runs_dir)
                cnt = executor_caps.inflight_counts(live_rows).get(cap_key, {'running': 0, 'queued': 0, 'inflight': 0})
                if cnt['inflight'] >= cap['maxInflight']:
                    if meta.get('explicit_route', True):
                        print(f'提示：{cap["label"]} 超限（在途 {cnt["inflight"]}/{cap["maxInflight"]}：在跑 {cnt["running"]}、排队 {cnt["queued"]}），点名通道不改派，实际派发时将留在原队列等空位。', file=sys.stderr)
                    else:
                        cand, reason_tag, _ = executor_caps.pick_overflow_candidate(
                            live_rows,
                            executor_available,
                            source_key=cap_key,
                            task_info=task_info,
                        )
                        if cand:
                            target_key = next((k for k, v in executor_caps.CAP_TO_CANDIDATE.items() if v == cand), '')
                            target_label = executor_caps.EXECUTOR_CAPS.get(target_key, {}).get('label') or routing.CANDIDATES[cand]['label']
                            next_step = f'自动改派到 {target_label}（原因：{reason_tag or "负载"}）'
                        else:
                            next_step = '留在原队列等空位'
                        print(f'提示：{cap["label"]} 超限（在途 {cnt["inflight"]}/{cap["maxInflight"]}：在跑 {cnt["running"]}、排队 {cnt["queued"]}），实际派发时将{next_step}。', file=sys.stderr)
        if 'deploy-prod' in auth and not re.search(r'^.*回滚(?:条件|出口|方案)', body, re.M):
            print('使用默认回滚：发布前版本或开关 0%。', file=sys.stderr)
        blocks = {'header': header_text, 'rule': rule_line,
                  **{f'auth-{a}': auth_block(a, values) for a in auth}}
        total = sum(map(len, blocks.values()))
        print('样板字符数：' + ' '.join(f'{name}={len(value)}' for name, value in blocks.items()) +
              f'；样板占比 {total / len(text):.1%} ({total}/{len(text)})', file=sys.stderr)
        print(text, end='')
        suffix = f"（{gpt_tier(meta).capitalize()}{' / fast' if meta.get('fast') else ''}）" if meta['to'] == 'gpt' else ''
        print('\n将执行：' + shlex.join(command(meta)) + suffix, file=sys.stderr)
        return
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / '.dispatch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists() and (not retry or retry_metadata(path) != retry):
            next_name = next_available_name(args.name, folder)
            hint = fix_hint(lambda argv: replace_positional(argv, args.name, next_name))
            raise ValueError(f'同名 brief 已存在，拒绝覆盖：{path}' + hint)
        with path.open('w' if retry else 'x') as file:
            file.write(text)
        if args.to == 'jev':
            Path(meta['questions']).write_text(json.dumps({'decision': {'type': 'noul', 'instructions': args.goal or body.strip()}}, ensure_ascii=False) + '\n')
        path.with_suffix('.json').write_text(json.dumps(meta, ensure_ascii=False) + '\n')
        # 空文件仅记录本线已提示。预览和批量预检都不改变登记。
        if wish_file and (args.wish or '许愿目标' in preflow['missing']):
            wish_file.parent.mkdir(parents=True, exist_ok=True)
            if args.wish and wish:
                with tempfile.NamedTemporaryFile(mode='w', dir=wish_file.parent, delete=False) as tmp:
                    tmp.write(wish)
                os.replace(tmp.name, wish_file)
            else:
                wish_file.touch(exist_ok=True)
    if scope_error:
        raise ValueError(scope_error)
    if args.no_launch:
        print(f'已生成：{path}')
    else:
        dispatch_gate(args, 'lint', lambda: launch(meta), category='preflight')


def report_ask_status(line, timeout=15):
    label = f'业务线 {line}' if line else '全部业务线'
    command = [str(Path(__file__).resolve().parents[1] / 'bin/fleet'), 'asks', '--pending', '--json']
    if line:
        command.extend(['--line', line])
    try:
        result = mini.run_group(command, timeout)
        result.check_returncode()
        rows = [row for row in json.loads(result.stdout) if row['status'] != 'awaiting-resume']
        age = max((row['ageMs'] for row in rows), default=0)
        minutes = int(age // 60000)
        elapsed = f'{minutes // 60}h{minutes % 60:02d}m' if minutes >= 60 else f'{minutes}m'
        mark = '⚠ 超过 30 分钟｜' if minutes >= 30 else ''
        print(f'{mark}{label}｜未答提问 {len(rows)} 条｜最久挂起 {elapsed}', flush=True)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print(f'{label}｜未答提问统计暂不可用', flush=True)


def batch(args, parser):
    entries = json.loads(Path(args.manifest).read_text())
    if not isinstance(entries, list) or not entries:
        raise ValueError('batch 清单需要非空 JSON 数组，每项是 new 的参数数组。')
    jobs = []
    for argv in entries:
        if not isinstance(argv, list) or not all(isinstance(v, str) for v in argv):
            raise ValueError('batch 每项必须是参数字符串数组。')
        item = parser.parse_args(['new', *argv])
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', item.name):
            raise ValueError('batch 任务名无效。')
        if item.dry_run or item.no_launch or not item.body or item.body == '-':
            raise ValueError('batch 每项须提供 --body 文件，不使用 stdin、--dry-run 或 --no-launch。')
        resolve_on_mini_location(item, notify=False)
        if args.follow and item.no_wait:
            raise ValueError('监听批次由外层统一控制 --no-wait。')
        text, meta = new(item, prepare=True)
        jobs.append((item, text, meta))
    names = [item.name for item, _, _ in jobs]
    if len(set(names)) != len(names):
        raise ValueError('batch 任务名重复。')
    by_name = {meta['name']: meta for _, _, meta in jobs}
    def follows(meta, name, seen=None):
        seen = set() if seen is None else seen
        after = meta.get('after')
        if not after or after in seen: return False
        return after == name or (after in by_name and follows(by_name[after], name, seen | {after}))
    for name, meta in by_name.items():
        if follows(meta, name): raise ValueError('batch --after 存在循环依赖。')
    def batch_writes(item, meta):
        obj = meta.get('object') or {}
        writes = [os.path.realpath(p) for p in obj.get('writes', [])]
        if item.worktree is None:
            return writes
        source = obj.get('repo') or (writes[0] if writes else '')
        while source and not os.path.isdir(source):
            source = os.path.dirname(source)
        root = subprocess.check_output(['git', '-C', source, 'rev-parse', '--show-toplevel'], text=True).strip()
        root = os.path.realpath(root)
        target = str(Path(root).parent / (Path(root).name + '-wt') / item.name)
        return [os.path.realpath(target + p[len(root):]) if p == root or p.startswith(root + '/') else p for p in writes]
    effective_writes = [batch_writes(item, meta) for item, _, meta in jobs]
    overlaps = {}
    for i, a in enumerate(effective_writes):
        for j, b in enumerate(effective_writes):
            overlaps[i, j] = any(x == y or x.startswith(y.rstrip('/') + '/') or y.startswith(x.rstrip('/') + '/') for x in a for y in b)
    print('重叠矩阵（X=可写路径重叠，.=无重叠）', flush=True)
    print('任务 ' + ' '.join(names), flush=True)
    for i, name in enumerate(names):
        print(name + ' ' + ' '.join('-' if i == j else 'X' if overlaps[i, j] else '.' for j in range(len(jobs))), flush=True)
    for i, (_, _, left) in enumerate(jobs):
        for j in range(i):
            right = jobs[j][2]
            if overlaps[i, j] and not (follows(left, right['name']) or follows(right, left['name'])):
                raise ValueError('batch 可写路径重叠；请用 --after 明确串行。')
    if args.dry_run: return
    owner = mini.dispatch_owner()
    if args.follow and not owner:
        raise ValueError('批量监听需要会话标识，可在当前会话设置 FLEET_OWNER 后派单。')
    for item, _, meta in jobs:
        item.no_launch = True
        item.task_id = meta['task_id']
        new(item)
    specs = [meta for _, _, meta in jobs]
    if not (args.follow or args.no_wait):
        run_batch(specs)
        return

    since = int(time.time() * 1000)
    fleet = str(Path(__file__).resolve().parents[1] / 'bin/fleet')
    result = subprocess.run([fleet, 'bg', '--', sys.executable, __file__, '__batch-dispatch',
                             json.dumps([[m['name'], m.get('after'), m['on'], m.get('local_reason')] for m in specs])],
                            capture_output=True, text=True, check=True)
    job = json.loads(result.stdout)
    wait_cmd = [fleet, 'wait', '--owner', owner, '--follow']
    print(f"批次调度 {job['jobId']}，调度日志 {job['logPath']}", flush=True)
    if not args.follow:
        print(f'重挂监听：fleet wait --owner {owner} --follow' if owner else '重挂监听：fleet wait --line <业务线>')
        return
    env = {**os.environ, 'FLEET_WAIT_SINCE': str(since)}
    status = Path(job['logPath']).with_suffix('.json')
    with subprocess.Popen(wait_cmd, env=env) as listener:
        try:
            while True:
                try:
                    code = listener.wait(timeout=2)
                    if code:
                        raise ValueError('监听已退出，请按输出重挂。')
                    return
                except subprocess.TimeoutExpired:
                    try:
                        state = json.loads(status.read_text())
                    except (OSError, ValueError):
                        continue
                    if state.get('status') in ('done', 'failed', 'stopped'):
                        try:
                            if listener.wait(timeout=8) == 0:
                                return
                        except subprocess.TimeoutExpired:
                            pass
                        raise ValueError(f"批次已退出但监听没有事件，请核对调度日志 {job['logPath']}")
        finally:
            if listener.poll() is None:
                listener.terminate()


def run_batch(specs):
    pending = list(specs)
    env = {**os.environ, 'FLEET_NO_WAKE_ON_ASK': '1', 'FLEET_DEFAULT_NO_WAIT': '0'}
    active = {}
    failures = []
    while pending or active:
        for meta in pending[:]:
            after = meta.get('after')
            if after in active or any(item['name'] == after for item in pending):
                continue
            location = ['--on', 'local', '--local-reason', meta['local_reason']] if meta['on'] == 'local' else []
            active[meta['name']] = subprocess.Popen([sys.executable, __file__, 'relaunch', meta['name'], *location], env=env)
            pending.remove(meta)
        for name, proc in list(active.items()):
            code = proc.poll()
            if code is not None:
                if code: failures.append(name)
                del active[name]
        if pending or active: time.sleep(0.1)
    if failures: raise ValueError('batch 任务失败：' + ', '.join(failures))


class DispatchParser(argparse.ArgumentParser):
    def error(self, message):
        if 'new' in sys.argv[1:2] and '--dry-run' in sys.argv:
            record_rejection(str(uuid.uuid4()), 'lint', 'input', '', message, True)
        retry = retry_command()
        super().error(message + ('\n修改后重跑：' + retry if retry else ''))


def user_named_reason(value):
    if not value.strip():
        raise argparse.ArgumentTypeError('用户点名越过组上限需要写明理由')
    return value.strip()


def build_parser():
    """解析公开命令入口；状态默认仅保留非终态及最近一小时。"""
    parser = DispatchParser(description='fleet-go：短参数组装标准 brief；前台执行 fleet。')
    sub = parser.add_subparsers(dest='action', required=True)
    p = sub.add_parser('new', epilog='批量派单：fleet-go new --batch <manifest.json> [--dry-run]')
    p.add_argument('--line', help='业务线，依次取 --line、FLEET_LINE、原单和项目 .agent-fleet/project.json 的 defaultLine')
    p.add_argument('--wish', help='与 --line 一起登记或更新本线许愿原文（最低 100 倍，可写 1000 倍、1 万倍）。后续同线自动带上，正文已有许愿时优先正文。预览不保存。')
    p.add_argument('--no-ambition', action='store_true', help='保留兼容参数（已取消豁免，仍拼入许愿块并检查前置四步）')
    p.add_argument('--quiet', action='store_true')
    p.add_argument('name')
    p.add_argument('--to', choices=PRODUCTS, help='执行者；省略时按顺位与调遣令自动选（默认 apily-neon --xhigh 优先，停用或无额度时落 agy）；点名则严格按点名执行，绝不改派')
    p.add_argument('--stage', choices=routing.STAGES, help='三段式里的角色：brief 前端提炼与写 brief、review 后端复审、patrol 巡检；省略 --to 时据此自动选人')
    p.add_argument('--risk', choices=['high', 'normal'], help='复审风险档；不传则按原单的授权、动作和正文判断')
    p.add_argument('--brief-from', dest='brief_from', help='本单 brief 出自哪张前端单；复审自动选人时会尽量避开它')
    p.add_argument('--on', choices=['mini', 'local'])
    p.add_argument('--local-reason')
    p.add_argument('--pull', action='store_true')
    p.add_argument('--no-wait', action='store_true', help='派发后立即返回 runId，不常驻等待')
    p.add_argument('--tier', choices=['haiku', 'sonnet', 'opus', 'fable'])
    p.add_argument('--model')
    p.add_argument('--make', choices=['image', 'video'])
    for option in ['review', *GPT_EFFORTS, 'max', 'terra', 'sol', 'luna', 'astra', 'fast', 'no-fast', 'subagents', 'bulk', 'expect-changes']:
        p.add_argument('--' + option, action='store_true')
    for option in ['why', 'goal', 'body', 'budget', 'forbid', 'pitfalls', 'report', 'after', 'environment', 'question']:
        p.add_argument('--' + option)
    p.add_argument('--user-named', type=user_named_reason, metavar='理由', help='用户点名本单，允许超出归属组 6 单上限，仍受执行者与机器限制')
    p.add_argument('--override-order', metavar='理由', help='强派调遣令已停用的点名通道（必填理由，仍保持原通道不改派）')
    p.add_argument('--level', type=level_arg, help='难度档 L1–L4，记入账本')
    p.add_argument('--type', type=str.lower, help='任务类型，记入账本：work|review|research|copy|media|orchestrate|judge|ops 等')
    p.add_argument('--for', dest='for_name', help='本单复核的任务名，记入账本做 maker/checker 配对')
    p.add_argument('--rework-of', dest='rework_of', help='本单是哪张已结束原单的返修：全新 brief、全新会话，自动带上原单正文、brief 与报告路径、复审报告；没另给的执行者、授权和项目沿用原单')
    p.add_argument('--adopt', help='总管换棒：接管已结束旧棒（runId 或任务名，逗号分隔）的在途子单与未答求助')
    p.add_argument('--review-request-id', help='复核绑定的原始 review-request ID')
    p.add_argument('--candidate-sha', help='冻结候选的完整提交 SHA；复核须与 maker 候选一致')
    p.add_argument('--task-id', dest='task_id', help='显式指定任务 ID，用于改名重派或换班归并到同一任务')
    p.add_argument('--deliverables', action='append', help='交付物及篇幅上限，可多次指定')
    p.add_argument('--action', dest='task_action', help='动作，多项用 / 分隔：只读、改代码、本地提交、推送、部署、付费')
    p.add_argument('--neon-autocompact', action='store_true', help='仅本张 Apily Neon 单在约 10 万 token 自动压缩')
    p.add_argument('--auth')
    p.add_argument('--deploy-target', help='部署目标：项目 .agent-fleet/project.json 里 deployTargets 登记的 id，须完全相等，一单一个；deploy-test 和 deploy-prod 必填')
    p.add_argument('--track-worktree', action='append', default=[], help='本单还要在这个工作树（绝对路径）里干活：登记后它的提交和改动才算本单进展，可重复')
    p.add_argument('--scene', help='项目场景，逗号分隔；none 跳过自动匹配')
    p.add_argument('--project', help='场景所属项目根目录')
    p.add_argument('--skill', action='append', default=[], help='执行前要读的 Skill 名称，可重复')
    p.add_argument('--no-lint', action='store_true', help='保留兼容参数（已移除 brief 预检）')
    p.add_argument('--force', action='store_true', help='保留兼容参数（已移除 brief 预检）')
    p.add_argument('--worktree', nargs='?', const='')
    p.add_argument('--workspace', choices=['gcp', 'local'], help='工作区位置（仅支持 local；--workspace gcp 已退役并显式拒绝）')
    for option in ['write', 'read']:
        p.add_argument('--' + option, nargs='+', action='extend')
    group = p.add_mutually_exclusive_group()
    group.add_argument('--dry-run', action='store_true')
    group.add_argument('--no-launch', action='store_true')
    for action, help_text in [('scenes', '列出项目派单场景'), ('context', '输出两层派单上下文'),
                              ('doctor', '检查两层规则和安装状态')]:
        sub.add_parser(action, help=help_text).add_argument('--project', default='.')
    p = sub.add_parser('batch', help='JSON 数组，每项为 new 的参数数组；先打印重叠矩阵')
    p.add_argument('manifest')
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--no-wait', action='store_true')
    p = sub.add_parser('amend')
    p.add_argument('--quiet', action='store_true')
    p.add_argument('--local-reason')
    p.add_argument('name')
    p.add_argument('message', nargs='?')
    p.add_argument('--write', nargs='+', help='为已停止的单补写入范围（绝对路径）')
    p.add_argument('--on', choices=['mini', 'local'])
    p.add_argument('--auth', help='替换授权块，逗号分隔')
    p.add_argument('--deploy-target', help='替换部署目标（登记 id）')
    p.add_argument('--action', dest='task_action', help='替换动作行')
    p.add_argument('--terra', action='store_true', help='GPT 任务改用 Terra')
    p.add_argument('--astra', action='store_true', help='GPT 任务改用 Astra')
    p.add_argument('--sol', action='store_true', help='后续重派使用 Sol')
    p.add_argument('--luna', action='store_true', help='已停派 Luna，传入将提示并改用 Sol')
    p.add_argument('--fast', action='store_true', help='后续重派开启 fast')
    p.add_argument('--no-fast', action='store_true', help='后续重派关闭 fast')
    p.add_argument('--low', action='store_true', help='后续重派使用 low 推理')
    p.add_argument('--high', action='store_true', help='后续重派使用 high 推理')
    p.add_argument('--xhigh', action='store_true', help='使用 xhigh 推理（默认 apily-neon 用 xhigh；agy 默认 high，深度调研显式 --xhigh）')
    p.add_argument('--medium', action='store_true', help='GPT 使用 medium 推理')
    p.add_argument('--persistent', action='store_true', help='Astra 持久推理，仅用于有自动验收终点的任务')
    p.add_argument('--max', action='store_true', help='原 Luna max 推理（Luna 已停派）')
    group = p.add_mutually_exclusive_group()
    group.add_argument('--say', action='store_true')
    group.add_argument('--restart', action='store_true')
    p = sub.add_parser('merge-test-pr', help='deploy-test 单合并 PR：核验 PR 的 base 是本单登记的测试分支、头是候选提交后才合并')
    p.add_argument('name', help='本单任务名')
    p.add_argument('pr', help='PR 号')
    p.add_argument('--head', required=True, help='候选提交的完整 SHA')
    p.add_argument('--repo', help='默认用本单登记仓库的 origin；也可指定该仓库登记的子模块')
    p.add_argument('--method', choices=['merge', 'squash', 'rebase'], default='merge')
    p = sub.add_parser('triage-pr', help='自动分诊独立复核、squash 合入和发布前回读')
    p.add_argument('step', choices=['review', 'merge', 'verify'])
    p.add_argument('name')
    p.add_argument('pr', type=int)
    p.add_argument('--head', required=True)
    p.add_argument('--base', help='核对预期分支，须与项目登记的发布分支一致')
    p.add_argument('--service', help='多服务仓库中经部署证据核实的生产服务名')
    p.add_argument('--repo', help='项目登记的 GitHub 仓库或子模块')
    p.add_argument('--simplified', action='store_true', help='连续两次不放行后重新提交最简方案')
    p = sub.add_parser('relaunch')
    p.add_argument('--new-session', action='store_true', help='显式新开会话，默认续跑上次会话')
    p.add_argument('--quiet', action='store_true')
    p.add_argument('name')
    p.add_argument('--keep-brief', action='store_true', help='沿用已拼装 brief，跳过正文文件更新')
    p.add_argument('--worktree', nargs='?', const='')
    p.add_argument('--override-order', metavar='理由', help='强派调遣令已停用的点名通道（必填理由，仍保持原通道不改派）')
    p.add_argument('--after', help='在指定任务结束后运行')
    p.add_argument('--on', choices=['mini', 'local'])
    p.add_argument('--local-reason')
    p.add_argument('--pull', action='store_true')
    p.add_argument('--no-wait', action='store_true', help='派发后立即返回 runId，不常驻等待')
    p.add_argument('--to', choices=PRODUCTS)
    p.add_argument('--tier', choices=['haiku', 'sonnet', 'opus', 'fable'])
    p.add_argument('--model')
    p.add_argument('--terra', action='store_true', help='GPT 任务改用 Terra')
    p.add_argument('--astra', action='store_true', help='GPT 任务改用 Astra')
    p.add_argument('--sol', action='store_true', help='GPT 任务使用 Sol')
    p.add_argument('--luna', action='store_true', help='已停派 Luna，传入将提示并改用 Sol')
    p.add_argument('--low', action='store_true', help='GPT/Gemini 任务使用 low 推理')
    p.add_argument('--high', action='store_true', help='GPT/Gemini 任务使用 high 推理')
    p.add_argument('--xhigh', action='store_true', help='使用 xhigh 推理（默认 apily-neon 用 xhigh；agy 默认 high，深度调研显式 --xhigh）')
    p.add_argument('--medium', action='store_true', help='GPT 使用 medium 推理')
    p.add_argument('--persistent', action='store_true', help='Astra 持久推理，仅用于有自动验收终点的任务')
    p.add_argument('--max', action='store_true', help='原 Luna max 推理（Luna 已停派）')
    p.add_argument('--fast', action='store_true', help='GPT 任务开启 fast（默认普通模式）')
    p.add_argument('--no-fast', action='store_true', help='GPT 任务关闭 fast')
    p = sub.add_parser('clean', help='按修改时间直接删除旧日志、报告与已合并 worktree（本机与 Mini）')
    p.add_argument('--older-than', default='7d')
    p.add_argument('--json', action='store_true', help='输出逐文件明细JSON；默认只输出摘要与聚合待确认清单')
    p.add_argument('--include-backups', nargs='+', default=[], metavar='PATH', help='用户逐项同意后，显式指定待确认的证据/备份路径')
    p.add_argument('--dry-run', action='store_true')
    p = sub.add_parser('worktree', help='管理任务 worktree（prune / recreate / migrate）')
    p.add_argument('operation', choices=['prune', 'recreate', 'migrate'])
    p.add_argument('targets', nargs='*', help='任务名（prune/recreate）或仓库路径（migrate）')
    p.add_argument('--base', help='手工 worktree 的原环境分支，如 origin/main')
    p.add_argument('--all', action='store_true', help='批量检查全部已登记且已结单的 fleet worktree（默认 dry-run 只盘点，加 --apply 才真删）')
    p.add_argument('--apply', action='store_true', help='prune --all 或 migrate 时实际执行安全清理（默认 dry-run 只盘点）')
    p.add_argument('--dry-run', action='store_true', help='仅检查并输出原因，不实际删除')
    p.add_argument('--no-fetch', action='store_true', help='跳过 git fetch origin --prune')
    p.add_argument('--min-age-hours', type=float, default=None, help='migrate 最近改动保护窗口（小时，默认 24）')
    p.add_argument('--on', choices=['mini', 'local'], default=None, help='migrate 执行位置（默认本机）')
    p.add_argument('--json', action='store_true', help='输出结构化 JSON')
    p = sub.add_parser('read')
    p.add_argument('name')
    group = p.add_mutually_exclusive_group()
    for option in ['report', 'result', 'log']: group.add_argument('--' + option, action='store_true')
    p.add_argument('--head', type=int)
    p.add_argument('--pull', action='store_true')
    for action in ['say', 'stop']:
        p = sub.add_parser(action)
        p.add_argument('name')
        if action == 'say':
            p.add_argument('message')
            p.add_argument('--ask', help='答复指定未答信号 ID（支持完整 ID 或唯一前缀）')
            p.add_argument('--urgent', action='store_true', help='标记紧急插话')
    p = sub.add_parser('lint')
    p.add_argument('--project', help='brief 所属项目根目录')
    p.add_argument('brief')
    p.add_argument('--no-lint', action='store_true', help='仅豁免样板 lint，仍检查入口与授权')
    codex_tier = p.add_mutually_exclusive_group()
    codex_tier.add_argument('--terra', action='store_true')
    codex_tier.add_argument('--sol', action='store_true')
    p.add_argument('--on', choices=['mini', 'local'], default=None)
    p.add_argument('--to', choices=PRODUCTS, default='gemini')
    order.add_parser(sub)
    review_record.add_parser(sub)
    sub.add_parser('team')
    p = sub.add_parser('patrol', help='汇总在途任务实况')
    p.add_argument('--summary', action='store_true')
    p.add_argument('--json', action='store_true')
    p.add_argument('--expire-asks', action='store_true')
    p.add_argument('--older-than')
    p = sub.add_parser('status')
    p.add_argument('--all', action='store_true')
    p.add_argument('--line', default=os.environ.get('FLEET_LINE') or None)
    p = sub.add_parser('score')
    p.add_argument('--fault-window', action='store_true', help='输出判定和派单的七项指标')
    p.add_argument('--until', help='只统计该日期（YYYY-MM-DD）及以前的账本行')
    p.add_argument('--since', help='只统计该日期（YYYY-MM-DD）及以后的账本行')
    p = sub.add_parser('stats', help='按执行者输出任务级完成率、返工与失败原因分布')
    p.add_argument('--since', help='起始时间窗：相对窗口（如 14d、24h）或 YYYY-MM-DD')
    p.add_argument('--until', help='截止日期（YYYY-MM-DD）')
    p.add_argument('--json', action='store_true', help='输出结构化 JSON')
    return parser


def active_worktree_refs(exclude_name=None, location='local'):
    active_states = ('running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable')
    rows = [r for r in running(active_only=True) if r.get('status') in active_states]
    names = set()
    refs = []
    conv = (lambda p: mini.remote_path(mini.expand_path(p))) if location == 'mini' else mini.expand_path
    for row in rows:
        r_name = row.get('name') or row.get('runId') or 'unknown'
        if exclude_name and row.get('name') == exclude_name:
            continue
        if row.get('name'):
            names.add(row['name'])
        candidates = []
        if isinstance(row.get('name'), str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', row['name']):
            candidates.append(f"/tmp/{row['name']}")
        if isinstance(row.get('cwd'), str) and row['cwd'].startswith('/'):
            candidates.append(row['cwd'])
        wt = row.get('worktree')
        if isinstance(wt, dict) and isinstance(wt.get('path'), str):
            candidates.append(wt['path'])
        brief = row.get('briefPath')
        if isinstance(brief, str) and brief.endswith('.md'):
            meta_file = Path(brief[:-3] + '.json')
            if meta_file.is_file():
                try:
                    m = json.loads(meta_file.read_text())
                except (OSError, ValueError):
                    m = {}
                mwt = m.get('worktree')
                if isinstance(mwt, dict) and isinstance(mwt.get('path'), str):
                    candidates.append(mwt['path'])
                for tw in m.get('tracked_worktrees') or []:
                    if isinstance(tw, str) and tw.startswith('/'):
                        candidates.append(tw)
                for wp in (m.get('object') or {}).get('writes') or []:
                    if isinstance(wp, str) and wp.startswith('/'):
                        candidates.append(wp)
        for p in dict.fromkeys(candidates):
            refs.append((r_name, conv(p)))
    return names, refs


def registered_worktrees():
    found = []
    seen = set()
    sources = []
    for root in clean.report_roots():
        if root.is_dir():
            sources.extend(sorted(root.glob('*/*.brief.json'), reverse=True))
    runs_dir = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
    if runs_dir.is_dir():
        sources.extend(sorted(runs_dir.glob('*.json'), reverse=True))
    for path in sources:
        if path.name.startswith('.') or path.name.endswith(('.pid.json', '.queue.json')):
            continue
        try:
            row = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(row, dict) or not isinstance(row.get('worktree'), dict):
            continue
        wt = row['worktree']
        if not wt.get('path') or not wt.get('repo'):
            continue
        loc = row.get('worktree_location') or row.get('worktreeLocation') or 'local'
        key = (loc, worktree.canonical_path(wt['path']))
        if key in seen:
            continue
        seen.add(key)
        name = row.get('name') or wt.get('task') or path.stem
        found.append({'name': name, 'worktree': wt, 'location': loc})
    return found


def validate_worktree_target(name):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', name) and not name.endswith('.brief.md'):
        raise ValueError('名称只能包含字母、数字、下划线与连字符。')


def print_migrate_report(result):
    s = result['summary']
    mode = '已执行安全清理' if result['apply'] else 'dry-run 仅盘点（加 --apply 执行安全清理）'
    print(f"存量 worktree 迁移盘点 [{mode}]")
    print(f"扫描仓库 {len(result['repos'])} 个，共 {s['total']} 条登记：可安全删除 {s['safeRemove']}（已删 {s['appliedRemove']}），残留元数据 {s['safePruneMetadata']}（已清 {s['appliedPruneMetadata']}），保留 {s['kept']}。")
    if result['reclaimed']:
        header = '已删除：' if result['apply'] else '可安全删除：'
        print('\n' + header)
        for item in result['reclaimed']:
            br = '(detached)' if item['detached'] else (item['branch'] or '-')
            print(f"  - {item['path']} [{br}] — {item['evidence']}")
    if result['prunedMetadata']:
        header = '已清理残留登记：' if result['apply'] else '可清理残留登记（目录已缺失）：'
        print('\n' + header)
        for item in result['prunedMetadata']:
            print(f"  - {item['path']} — {item['evidence']}")
    if result['kept']:
        print('\n保留清单：')
        for item in result['kept']:
            br = '(detached)' if item['detached'] else (item['branch'] or '-')
            print(f"  - {item['path']} [{br}] — {'；'.join(item['reasons'])}")
    if result.get('errors'):
        print('\n错误与告警（已按 fail-closed 保留受影响项）：')
        for err in result['errors']:
            print(f"  - {err['path']}: {err['error']}")


def worktree_command(args):
    if args.operation == 'migrate':
        location = args.on or 'local'
        if location == 'mini' and not mini.available():
            raise ValueError('Mini 不可达，无法在 Mini 执行 worktree migrate。')
        repos = args.targets or [os.getcwd()]
        conv = (lambda p: mini.remote_path(mini.expand_path(p))) if location == 'mini' else mini.expand_path
        _, refs = active_worktree_refs(location=location)
        payload = {
            'action': 'migrate',
            'repos': [conv(r) for r in repos],
            'apply': bool(args.apply and not args.dry_run),
            'no_fetch': bool(args.no_fetch),
            'active_refs': refs,
        }
        if args.min_age_hours is not None:
            payload['min_age_hours'] = args.min_age_hours
        result = worktree_call(payload, location)
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            print_migrate_report(result)
        return

    if args.all and args.operation != 'prune':
        raise ValueError('--all 仅支持 fleet-go worktree prune。')

    if args.operation == 'prune' and args.all:
        if args.targets:
            raise ValueError('prune --all 不接受单独任务名。')
        apply_mode = bool(args.apply and not args.dry_run)
        dry_run = not apply_mode
        items = registered_worktrees()
        reclaimed, kept = [], []
        active_by_loc = {}
        for item in items:
            loc = item['location']
            if loc not in active_by_loc:
                active_by_loc[loc] = active_worktree_refs(location=loc)
            active_names, refs = active_by_loc[loc]
            if item['name'] in active_names:
                kept.append({'name': item['name'], 'path': item['worktree']['path'], 'reasons': ['任务仍在运行或未结单']})
                continue
            try:
                res = worktree_call({
                    **item['worktree'],
                    'action': 'prune',
                    'active_refs': refs,
                    'dry_run': dry_run,
                    'no_fetch': bool(args.no_fetch),
                }, loc)
                if dry_run and not res.get('safe', True):
                    kept.append({'name': item['name'], 'path': item['worktree']['path'], 'reasons': res.get('reasons') or ['不满足回收条件']})
                else:
                    reclaimed.append({'name': item['name'], 'path': item['worktree']['path'], 'evidence': res.get('evidence'), 'pruned': bool(res.get('pruned'))})
            except (ValueError, subprocess.CalledProcessError, OSError) as exc:
                kept.append({'name': item['name'], 'path': item['worktree']['path'], 'reasons': [str(exc)]})
        out = {'apply': apply_mode, 'dryRun': dry_run, 'reclaimed': reclaimed, 'kept': kept}
        if args.json:
            print(json.dumps(out, ensure_ascii=False))
        else:
            mode = '已执行安全清理' if apply_mode else 'dry-run 仅盘点（加 --apply 执行安全清理）'
            verb = '已回收' if apply_mode else '可回收'
            print(f"已扫描 {len(items)} 条登记 worktree [{mode}]：{verb} {len(reclaimed)}，保留 {len(kept)}。")
            for r in reclaimed:
                print(f"  - [{verb}] {r['name']}: {r['path']}（{r.get('evidence') or 'ok'}）")
            for k in kept:
                print(f"  - [保留] {k['name']}: {k['path']} — {'；'.join(k['reasons'])}")
        return

    if args.operation == 'prune' and not args.targets:
        raise ValueError('fleet-go worktree prune 需要指定任务名，或显式使用 --all（默认 dry-run 只盘点，加 --apply 才真删）。')
    if len(args.targets) != 1:
        raise ValueError(f'fleet-go worktree {args.operation} 需要且仅需要一个任务名。')
    target_name = args.targets[0]
    validate_worktree_target(target_name)
    path, meta = locate(target_name)
    task_name = meta.get('name') or path.name[:-len('.brief.md')]
    if any(r.get('name') == task_name and r.get('status') in ('running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable') for r in running(False, name=task_name)):
        raise ValueError('任务仍在运行。')
    if args.operation == 'prune':
        if not meta.get('worktree'):
            raise ValueError('任务没有登记 worktree。')
        loc = meta.get('worktree_location', 'local')
        _, refs = active_worktree_refs(exclude_name=task_name, location=loc)
        res = worktree_call({
            **meta['worktree'],
            'action': 'prune',
            'active_refs': refs,
            'dry_run': bool(args.dry_run),
            'no_fetch': bool(args.no_fetch),
        }, loc)
        if args.json:
            print(json.dumps(res, ensure_ascii=False))
        elif args.dry_run:
            if res.get('safe'):
                print(f"可安全删除 worktree：{meta['worktree']['path']}（{res.get('evidence')}）")
            else:
                print(f"保留 worktree：{meta['worktree']['path']} — {'；'.join(res.get('reasons') or [])}")
        else:
            print('已删除 worktree；保留重建记录。')
    else:
        old, location = recorded_worktree(meta)
        if not old:
            raise ValueError('任务没有唯一的已登记 worktree 路径。')
        base = args.base or old.get('base')
        if not base:
            raise ValueError('手工 worktree 未登记基线；请提供 --base <原环境分支>。')
        created = worktree_call({**old, 'action': 'recreate', 'base': base}, location)
        original = path.read_text()
        text = original.replace('；分支：' + old['branch'] + '；', '；分支：' + created['branch'] + '；', 1)
        text = text.replace('branch -D ' + shlex.quote(old['branch']) + '`',
                            'branch -D ' + shlex.quote(created['branch']) + '`', 1)
        if text != original:
            path.write_text(text)
        meta.update(worktree=created, worktree_location=location)
        path.with_suffix('.json').write_text(json.dumps(meta, ensure_ascii=False) + '\n')
        print(f"已重建 worktree：{created['path']}（{created['branch']}）")


def main():
    parser = build_parser()
    if any(a == '--kind' or a.startswith('--kind=') for a in sys.argv[1:]):
        raise ValueError('请使用 --to gpt|openai|claude|claude-api|grok|gemini|gemini-app|jev。')
    argv = sys.argv[1:]
    monitored_batch = argv[:2] == ['new', '--batch']
    # message 改为可选后，argparse 会把 amend 名 --say 正文 的正文留在余项。
    args, extra = parser.parse_known_args(['batch', *argv[2:]] if monitored_batch else argv)
    if args.action == 'amend' and args.message is None and len(extra) == 1 and not extra[0].startswith('-'):
        args.message = extra[0]
    elif extra:
        parser.error('unrecognized arguments: ' + ' '.join(extra))
    if args.action == 'batch':
        args.follow = monitored_batch and not args.no_wait
    try:
        if getattr(args, 'quiet', False): os.environ['FLEET_WAIT_QUIET'] = '1'
        if args.action in ('new', 'amend', 'relaunch') and getattr(args, 'on', None) == 'mini' and mini.on_mini():
            hint = fix_hint(
                lambda argv: replace_option(replace_option(argv, '--on', 'local'), '--local-reason', '已在Mini本机运行')
                if not any(t == '--local-reason' or t.startswith('--local-reason=') for t in argv)
                else replace_option(argv, '--on', 'local'),
            )
            raise ValueError('已在 Mini 上；请使用 --on local --local-reason <理由> 或在派单机执行 --on mini。' + hint)
        if args.action in ('new', 'relaunch'):
            resolve_on_mini_location(args)
            args._mini_resolved = True
            if args.action == 'new' and args.on is None:
                args.on = os.environ.get('FLEET_DEFAULT_ON', 'mini')
        elif args.action == 'lint' and args.on is None:
            args.on = 'local' if mini.on_mini() else os.environ.get('FLEET_DEFAULT_ON', 'mini')
        if hasattr(args, 'name') and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', args.name) and not (args.action in ('relaunch', 'amend', 'worktree') and args.name.endswith('.brief.md')):
            raise ValueError('名称只能包含字母、数字、下划线与连字符。')
    except ValueError as error:
        if args.action == 'new' and args.dry_run:
            record_rejection(str(uuid.uuid4()), 'lint', 'input', getattr(args, 'name', ''), error, True)
        raise
    if args.action == 'new':
        try:
            new(args)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            if not args.gate_stage:
                record_rejection(args.attempt_id, 'lint', 'input', args.name, error, args.dry_run)
            raise
    elif args.action == 'context':
        context(project_root(args.project))
    elif args.action == 'doctor':
        doctor(project_root(args.project))
    elif args.action == 'scenes':
        for name, (data, _) in dispatch_scenes(project_root(args.project)).items():
            print(f"{name}\t{data['description']}")
    elif args.action == 'batch':
        batch(args, parser)
    elif args.action == 'amend':
        amend(args)
    elif args.action == 'merge-test-pr':
        merge_test_pr(args)
    elif args.action == 'triage-pr':
        triage_pr(args)
    elif args.action == 'relaunch':
        relaunch(args.name, args.to, args.tier, args.fast, args.no_fast, args.luna, args.high, args.xhigh, args.max, args.low, args.on, args.pull, args.sol, args.after, args.worktree, args.override_order, args.local_reason, args.astra, args.keep_brief, model=args.model, no_wait=getattr(args, 'no_wait', False), new_session=args.new_session, terra=args.terra, medium=args.medium, persistent=args.persistent)
    elif args.action == 'order':
        order.main(args)
    elif args.action == 'review':
        review_record.main(args)
    elif args.action == 'clean':
        clean.command(args)
    elif args.action == 'worktree':
        worktree_command(args)
    elif args.action == 'read':
        rec = mini.find(args.name)
        if not rec or rec.get('local'):
            if args.log or args.result or args.pull:
                raise ValueError('找不到 Mini 任务，无法读取日志、结果或拉回文件。')
            name = (rec.get('name') if rec else None) or args.name
            briefs = report_matches(name + '.brief.md')
            reports = report_matches(name + '.md')
            if briefs:
                _, meta = locate(name)
                path = Path(meta['report'])
            elif len(reports) == 1:
                path = reports[0]
            else:
                raise ValueError('找不到唯一的本机报告；请检查报告目录。')
            content = path.read_text()
            print(''.join(content.splitlines(keepends=True)[:args.head]), end='')
            return
        sys.exit(mini.read(rec, 'log' if args.log else 'result' if args.result else 'report', args.head, args.pull))
    elif args.action in ('say', 'stop'):
        cmd = ['fleet', args.action, args.name]
        if args.action == 'say':
            cmd.append(args.message)
            if args.ask: cmd.extend(['--ask', args.ask])
            if args.urgent: cmd.append('--urgent')
        os.execvp('fleet', cmd)
    elif args.action == 'patrol':
        os.execvp('node', ['node', str(Path(__file__).with_name('patrol.mjs'))] + (['--summary'] if args.summary else []) + (['--json'] if args.json else []) + (['--expire-asks'] if args.expire_asks else []) + (['--older-than', args.older_than] if args.older_than else []))
    elif args.action == 'team':
        os.execvp('fleet', ['fleet', 'team'])
    elif args.action == 'lint':
        brief_path = Path(args.brief)
        original = brief_path.read_text()
        sanitized = sanitize_secrets(original)
        normalized = normalize_brief(sanitized, args.to, str(brief_path.resolve().with_suffix('.report.md')))
        if normalized != original:
            brief_path.write_text(normalized)
        print('lint 通过。')
    elif args.action == 'score':
        score(args)
    elif args.action == 'stats':
        stats(args)
    else:
        limit = float(os.environ.get('FLEET_MINI_STATUS_TIMEOUT', '10'))
        report_ask_status(args.line, limit)
        rows = running(False, status_timeout=limit, recent_seconds=None if args.all else 3600)
        # fleet status 只返回最近 24 小时；补入本地已结束的历史记录。
        folder = Path(os.environ.get('AGENT_FLEET_RUNS_DIR', Path.home() / '.agent-fleet/runs'))
        known = {r['runId'] for r in rows}
        scan_dirs = [folder]
        if args.all and folder.parent.is_dir():
            scan_dirs.extend(sorted((d for d in folder.parent.glob('runs-archive-*') if d.is_dir()), reverse=True))
        for scan_dir in scan_dirs:
            if not scan_dir.is_dir():
                continue
            candidates = []
            for p in scan_dir.glob('*.json'):
                n = p.name
                if n.startswith('.'):
                    continue
                if n.endswith('.pid.json') or n.count('.') == 1:
                    candidates.append(p)
            for path in sorted(candidates, key=lambda p: p.name.endswith('.pid.json')):
                try:
                    rec = json.loads(path.read_text())
                except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if not isinstance(rec, dict):
                    continue
                if path.name.endswith('.pid.json'):
                    run_id = path.name[:-len('.pid.json')]
                    if not rec.get('finished'):
                        continue
                    # shortcut: 前台记录可能未存结束时间，以终态写盘时间近似；持久化补齐后改用字段。
                    finished_at = rec.get('finishedAt') or datetime.datetime.fromtimestamp(path.stat().st_mtime, datetime.timezone.utc).isoformat()
                    existing = next((r for r in rows if r['runId'] == run_id), None)
                    if existing:
                        existing.setdefault('finishedAt', finished_at)
                    if any(run_id == k or run_id.startswith(k + '-task-') for k in known):
                        continue
                    rec['finishedAt'] = finished_at
                    # 前台历史无 status 字段，沿用 fleet 的日志终态判定。
                    log = Path(rec['logPath']).read_text() if rec.get('logPath') and Path(rec['logPath']).exists() else ''
                    rec.update(runId=run_id, status='failed' if re.search(r'\] done error', log) else 'done')
                if rec.get('runId') and rec.get('runId') not in known and rec.get('status') in ('done', 'failed', 'stopped', 'blocked'):
                    rows.append(rec)
                    known.add(rec['runId'])
        if not args.all:
            cutoff = datetime.datetime.now(datetime.timezone.utc).timestamp() - 3600
            selected = []
            for r in rows:
                stamp = r.get('finishedAt') or r.get('startedAt')
                recent = stamp and datetime.datetime.fromisoformat(stamp.replace('Z', '+00:00')).timestamp() >= cutoff
                if r.get('state', r.get('status')) not in ('done', 'failed', 'stopped', 'blocked', 'missing', 'archived') or recent:
                    selected.append(r)
            rows = selected
        rows.sort(key=lambda r: r.get('startedAt') or '', reverse=True)
        for r in rows:
            warning = '⚠ ' if r.get('launchDetached') else ''
            elapsed = r.get('duration', '?')
            if r.get('status') == 'parked':
                elapsed = f"总计{elapsed} {r.get('parkSummary') or '本轮等待时间未知'}"
                if r.get('parkWarning'):
                    elapsed += f" ⚠ {r['parkWarning']}"
            orphan_hint = f" ⚠ 孤儿作业={len(r['orphanJobs'])}" if r.get('orphanJobs') else ''
            print(f"{warning}{r['runId'][-16:]} {r.get('status', '?')} {elapsed} {Path(r.get('briefPath') or r.get('name') or '?').name} {r.get('model', '?')} {r.get('location', 'local')}{orphan_hint}")
            if warning:
                print('请用 fleet wait ' + r['runId'] + ' 挂上通知。')
        if not rows:
            print('没有符合筛选条件的任务。')
        if folder.is_dir() and any(folder.glob('*.job.json')):
            watch_script = Path(__file__).resolve().parent.parent / 'bin' / 'fleet-watch.py'
            if watch_script.is_file():
                try:
                    import runpy
                    orphans = runpy.run_path(str(watch_script))['find_orphan_jobs'](folder)
                except Exception:
                    orphans = []
                if orphans:
                    print('【孤儿后台作业（父单已结束、作业仍在跑）】')
                    for o in orphans:
                        age = f"{int(o['ageMs'] // 1000)}s" if isinstance(o.get('ageMs'), (int, float)) else '?'
                        parent = f"{o['parentName']}({o['parentRunId']}, {o['parentStatus']})" if o.get('parentName') else f"{o['parentRunId']}({o['parentStatus']})"
                        cmd = f"  cmd={o['command']}" if o.get('command') else ''
                        print(f"{o['jobId']}  pid={o.get('pid') or '?'}  父单={parent}  运行={age}{cmd}")


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['__batch-dispatch']:
            keys = ('name', 'after', 'on', 'local_reason')
            run_batch([dict(zip(keys, spec)) for spec in json.loads(sys.argv[2])])
        else:
            main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        if sys.argv[1:2] == ['new'] and '--dry-run' in sys.argv and not preview_recorded:
            record_rejection(str(uuid.uuid4()), 'lint', 'input', '', error, True)
        # 不回显正文、命令参数或状态内容，避免错误输出带出秘密。
        if isinstance(error, ValueError):
            message = str(error)
        elif isinstance(error, OSError):
            message = f'路径/子命令 {error.filename if error.filename in ("fleet", "pgrep") else diagnostic_path(error.filename) if error.filename else "未知"}：{errno.errorcode.get(error.errno, "OSError")}。'
        else:
            cmd = getattr(error, 'cmd', None)
            executable = Path(cmd[0]).name if isinstance(cmd, (list, tuple)) and cmd else '未知'
            message = f'子命令 {executable}：{type(error).__name__} exit={getattr(error, "returncode", "未知")}。'
        retry = retry_command()
        if retry and '修改后重跑：' not in message and '可复制修正命令：' not in message:
            message += '\n修改后重跑：' + retry
        print('错误：' + message, file=sys.stderr)
        sys.exit(1)
