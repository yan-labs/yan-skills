"""角色选人顺位（2026-12-26 更新）：
- 仅在未点名执行者和模型时自动选人；点名了谁就严格用谁，绝不改写；
- 默认执行（不点名）：Apily Neon（--model apily-neon --xhigh，Apily 接口）优先，停用或无额度时落到 agy（--to gemini，agy 订阅），不再自动选 Codex/GPT；
- 前端（理解意图，或外援写 brief）：Apily Neon 优先，不可用落到 agy，不派 GPT；
- 独立复核（--for，未点名时）：一律新会话，Apily Neon 优先，不可用落到 agy，不用 GPT/Fable/Astra/Opus；
- 巡检（含 snapshot-patrol）：Apily Neon 优先，不可用落到 agy，其次 Claude Sonnet，不派 GPT。

这里只放顺位和判定规则；谁此刻可用由调遣令决定（调用方传入 available），
模型接入参数以 models.config.json 为准。新增或调整候选只改 CANDIDATES。
"""
import re

# to 为 None 表示这条路由还没上线：照常排在顺位里，选人时跳过并说明原因。
# Neon 默认走 Apily；'gemini' 是 agy 订阅通道。两者同属 --to gemini，靠 model 区分。
# channel 是调遣令里的独立通道名；Apily 不受 gemini / gemini-sub 停用令影响。
NEON_ROUTES = ('apily-neon',)
# 只映射显式 agy-* 简写；claude-sonnet / claude-opus 保留给 Anthropic 官方端点（--to claude-api）。
AGY_MODEL_ALIASES = {
    'agy-sonnet': ('claude-sonnet-5-5', 'high', ('low', 'medium', 'high')),
    'agy-opus': ('claude-opus-5-5', 'high', ('low', 'medium', 'high')),
    'agy-carbon': ('gemini-4-carbon', 'medium', ('low', 'medium', 'high')),
    'agy-neon': ('gemini-4-neon', 'high', ('low', 'medium', 'high', 'xhigh')),
    'agy-helium': ('gemini-helium', 'xhigh', ('xhigh',)),
}
AGY_CLAUDE_MODEL_RE = re.compile(r'^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$')
AGY_GEMINI_MODEL_RE = re.compile(r'^(?:gemini-4-(?:neon|hydrogen)-(?:low|medium|high|xhigh)|gemini-4-carbon-(?:low|medium|high))$')
AGY_HELIUM_MODEL_RE = re.compile(r'^gemini-helium-(?:low|medium|high|xhigh)$')
CANDIDATES = {
    'fable': {'label': 'Fable', 'vendor': 'anthropic', 'to': None, 'tier': 'fable'},
    'sonnet': {'label': 'Claude Sonnet', 'vendor': 'anthropic', 'to': 'claude', 'tier': 'sonnet'},
    'agy-sonnet': {'label': 'Claude Sonnet（agy）', 'vendor': 'anthropic', 'to': 'gemini', 'model': 'claude-sonnet-5-5-high', 'channel': 'agy-claude'},
    'agy-opus': {'label': 'Claude Opus（agy）', 'vendor': 'anthropic', 'to': 'gemini', 'model': 'claude-opus-5-5-high', 'channel': 'agy-claude'},
    'agy-carbon': {'label': 'Gemini Carbon（agy）', 'vendor': 'google', 'to': 'gemini', 'model': 'gemini-4-carbon-medium', 'channel': 'gemini-sub'},
    'agy-neon': {'label': 'Gemini Neon（agy）', 'vendor': 'google', 'to': 'gemini', 'model': 'gemini-4-neon-high', 'channel': 'gemini-sub'},
    'agy-helium': {'label': 'Gemini Helium（agy）', 'vendor': 'google', 'to': 'gemini', 'model': 'gemini-helium-xhigh', 'channel': 'gemini-sub'},
    'astra': {'label': 'GPT Astra', 'vendor': 'openai', 'to': 'gpt', 'flag': 'astra'},
    'terra': {'label': 'GPT Terra', 'vendor': 'openai', 'to': 'gpt', 'flag': 'terra'},
    'sol': {'label': 'GPT Sol', 'vendor': 'openai', 'to': 'gpt', 'flag': 'sol'},
    'neon': {'label': 'Apily Neon（Apily 接口）', 'vendor': 'google', 'to': 'gemini', 'model': 'apily-neon', 'channel': 'apily', 'effort': 'xhigh'},
    'gemini': {'label': 'Gemini（agy 订阅）', 'vendor': 'google', 'to': 'gemini', 'channel': 'gemini-sub'},
    'grok': {'label': 'Grok', 'vendor': 'xai', 'to': 'grok'},
}
# 默认执行（不点名）：Apily Neon（xhigh）优先，不可用落到 agy 订阅，不再自动选 Codex/GPT。
DEFAULT = ('neon', 'gemini')
# 独立复核主力：一律新会话，Apily Neon（xhigh）优先，不可用落到 agy 订阅，不用 GPT/Fable/Astra/Opus。
REVIEW_PRIMARY = ('neon', 'gemini')
REVIEW_FALLBACK = ()
# 理解意图与外援写 brief：Apily Neon 优先，不可用落到 agy；都不可用由主会话自己做，不派 GPT。
FRONT = ('neon', 'gemini')
FRONT_VENDORS_EXCLUDED = ('openai',)
# 巡检：Apily Neon 优先，不可用落到 agy，再 Claude Sonnet，不派 GPT。
PATROL = ('neon', 'gemini', 'sonnet')
STAGES = ('brief', 'review', 'patrol')
HIGH_RISK = re.compile(r'删除|清空|清除|清理线|(?:生产|线上)(?:库|数据|环境|发布|写入|变更|开关)|权限|鉴权|计费|扣费|迁移|发布脚本|\bDROP\b|\bDELETE\b|\bTRUNCATE\b', re.I)
ESCALATE_AFTER = 2


def is_agy_helium_model(model):
    text = str(model or '').strip()
    return text == 'agy-helium' or bool(AGY_HELIUM_MODEL_RE.fullmatch(text))


def resolve_agy_model(model, effort=None):
    """解析 agy 原生模型名或简写。Helium 固定使用 xhigh。"""
    raw = str(model or '').strip()
    if not raw:
        return None
    if raw in AGY_MODEL_ALIASES:
        base, default_tier, allowed = AGY_MODEL_ALIASES[raw]
        req = str(effort or '').strip().lower()
        if req in allowed:
            tier = req
        elif req == 'xhigh' and 'high' in allowed:
            tier = 'high'
        else:
            tier = default_tier
        return f'{base}-{tier}'
    if is_agy_helium_model(raw):
        return 'gemini-helium-xhigh'
    if AGY_CLAUDE_MODEL_RE.fullmatch(raw) or AGY_GEMINI_MODEL_RE.fullmatch(raw):
        return raw
    return None


def gateway_route(to, model):
    """--to gemini 的单最终走哪条网关路由：返回标准路由名；走 agy 订阅返回 None。
    这是唯一的判定处，远端就绪探测、调遣令通道和最终派发命令都用它，避免探测与执行各判各的。
    路由名以 apily- 或 bailian- 开头才走网关。"""
    if to != 'gemini':
        return None
    route = str(model or '')
    return route if route.startswith(('apily-', 'bailian-')) else None


def identity(meta):
    """把任务元数据归到候选名；认不出的返回 None（不参与排除）。"""
    to = (meta or {}).get('to')
    if to in ('gpt', 'openai'):
        tier = meta.get('tier')
        if tier in ('terra', 'sol', 'astra'):
            return tier
        if tier == 'luna' or meta.get('luna'):
            return 'sol'
        return next((name for name in ('terra', 'sol', 'astra') if meta.get(name)), 'sol')
    if to in ('claude', 'claude-api'):
        tier = str(meta.get('tier') or 'sonnet')
        if tier in ('fable', 'sonnet'):
            return tier
        return 'claude-' + tier
    if to == 'gemini':
        agy_m = resolve_agy_model(meta.get('model'))
        if agy_m:
            if is_agy_helium_model(agy_m):
                return 'agy-helium'
            if agy_m.startswith('claude-opus-'):
                return 'agy-opus'
            if agy_m.startswith('claude-sonnet-'):
                return 'agy-sonnet'
            if agy_m.startswith('gemini-4-carbon-'):
                return 'agy-carbon'
            return 'gemini'
        if str(meta.get('model') or '').startswith('bailian-'):
            return None  # 百炼渠道只点名使用，不是自动顺位里的候选，不参与复核排除。
        return 'neon' if meta.get('model') in NEON_ROUTES else 'gemini'
    return to if to in CANDIDATES else None


def vendor(name):
    if name in CANDIDATES:
        return CANDIDATES[name]['vendor']
    return 'anthropic' if str(name).startswith('claude-') else None


def risk_of(meta, text='', explicit=None):
    """返回 (档位, 理由)。高风险：删除、生产、权限、计费、迁移、发布脚本。"""
    meta = meta or {}
    auth = set(meta.get('auth') or [])
    actions = set(meta.get('actions') or [])
    forced = ''
    if 'deploy-prod' in auth or ('部署' in actions and 'deploy-test' not in auth):
        forced = '原单含发布授权或部署动作'
    elif 'paid' in auth or '付费' in actions:
        forced = '原单含付费'
    if forced:
        return 'high', forced + ('；--risk normal 不能降档' if explicit == 'normal' else '')
    if explicit in ('high', 'normal'):
        return explicit, '派单方用 --risk 指定'
    hit = HIGH_RISK.search(text or '')
    if hit:
        return 'high', f'原单正文提到「{hit.group()}」'
    return 'normal', '原单未涉及删除、生产、权限、计费、迁移或发布脚本'


def codex_review(meta):
    return bool(meta.get('review') or meta.get('for') or meta.get('stage') == 'review'
                or str(meta.get('type') or '').lower() == 'review')


def codex_complex(meta):
    return (meta.get('level') in ('L3', 'L4')
            or str(meta.get('type') or '').lower() in ('debug', 'incident', 'troubleshoot')
            or bool({'db-gray', 'delete-archive', 'editor-parity', 'sync-reconnect'}.intersection(meta.get('scenes') or ())))


def codex_default_tier(meta):
    return 'sol' if codex_review(meta) or codex_complex(meta) else 'terra'


def codex_default_effort(meta):
    if codex_review(meta):
        return 'medium'
    return 'high' if codex_complex(meta) or identity(meta) == 'terra' else 'medium'


def review_chain(maker, risk='normal', failed_rounds=0, front=None):
    """复核顺位：一律新会话；Apily Neon（xhigh）优先，不可用落到 agy 订阅，不用 GPT/Fable/Astra/Opus。
    复核者与 maker 只需不同会话，同模型另开会话也允许。"""
    escalated = failed_rounds >= ESCALATE_AFTER
    chain = [*REVIEW_PRIMARY, *REVIEW_FALLBACK]
    return list(dict.fromkeys(chain)), escalated


def stage_chain(stage, maker=None, risk='normal', failed_rounds=0, front=None):
    if stage in (None, 'default'):
        return list(DEFAULT), False
    if stage == 'brief':
        return list(FRONT), False
    if stage == 'patrol':
        return list(PATROL), False
    if stage == 'review':
        return review_chain(maker, risk, failed_rounds, front)
    raise ValueError('未知阶段：' + str(stage))


def pick(chain, available):
    """按顺位取第一个可用的。available(name) 返回 (bool, 原因)。返回 (候选名或 None, [(跳过的, 原因)])。"""
    skipped = []
    for name in chain:
        candidate = CANDIDATES[name]
        if not candidate.get('to'):
            skipped.append((name, candidate.get('missing') or '路由未上线'))
            continue
        ok, reason = available(name)
        if ok:
            return name, skipped
        skipped.append((name, reason or '不可用'))
    return None, skipped


def downgraded(name, stage, risk='normal', escalated=False):
    """独立复核主力（agy、Apily Neon）均不可用而落到备选时，记为降级。"""
    return bool(stage == 'review' and name not in REVIEW_PRIMARY)


def explain(stage, name, skipped, *, maker=None, risk=None, risk_reason='', escalated=False, front=None):
    label = CANDIDATES[name]['label']
    role = {None: '默认执行', 'default': '默认执行', 'brief': '前端（理解意图与外援写 brief）', 'review': '独立复核', 'patrol': '巡检'}[stage]
    lines = [f'{role}自动选 {label}。']
    if stage == 'review':
        lines.append(f'原单执行者：{CANDIDATES.get(maker, {}).get("label", maker or "未知")}；风险档：{"高" if risk == "high" else "普通"}（{risk_reason}）。')
        if escalated:
            lines.append(f'已有 {ESCALATE_AFTER} 轮以上复审未过：本轮直接给出完整修复方案。')
        if name == maker:
            lines.append('与原单同模型、全新独立会话复核。')
        elif vendor(name) and vendor(name) == vendor(maker):
            lines.append('与原单同一厂商、不同档位：优先顺位候选当前不可用。')
    for skipped_name, reason in skipped:
        lines.append(f'跳过 {CANDIDATES[skipped_name]["label"]}：{reason}')
    if downgraded(name, stage, risk or 'normal', escalated):
        lines.append(f'降级：Apily Neon 与 agy 当前都不可用，改由 {label} 承担。报告里注明这次是降级。')
    return lines
