"""三段式选人：前端（理解意图、提炼、写 brief）按 Neon、Fable 的顺位，不用任何 GPT 档；
后端（复审加指导）用第一梯队 Fable、Neon、Astra；中间（执行、巡检）用便宜档。

这里只放顺位和判定规则；谁此刻可用由调遣令决定（调用方传入 available），
模型接入参数以 models.config.json 为准。新增或调整候选只改 CANDIDATES。
"""
import re

# to 为 None 表示这条路由还没上线：照常排在顺位里，选人时跳过并说明原因。
# Neon 只走 Kollab 网关（fleet copy --model kollab-gateway-neon）；'gemini' 是 agy 订阅通道。两者同属 --to gemini，靠 model 区分。
# channel 是调遣令里管这条通道的执行者名：Neon 的额度和停用状态走网关那条（gemini），与 agy 订阅（gemini-sub）互不影响。
NEON_ROUTES = ('kollab-gateway-neon', 'kollab-gateway', 'kollab-gateway-argon')
CANDIDATES = {
    'fable': {'label': 'Fable', 'vendor': 'anthropic', 'to': 'claude', 'tier': 'fable'},
    'astra': {'label': 'GPT Astra', 'vendor': 'openai', 'to': 'gpt', 'flag': 'astra'},
    'sol': {'label': 'GPT Sol', 'vendor': 'openai', 'to': 'gpt', 'flag': 'sol'},
    'terra': {'label': 'GPT Terra', 'vendor': 'openai', 'to': 'gpt', 'flag': 'terra'},
    'neon': {'label': 'Gemini Neon', 'vendor': 'google', 'to': 'gemini', 'model': 'kollab-gateway-neon', 'channel': 'gemini'},
    'gemini': {'label': 'Gemini（agy）', 'vendor': 'google', 'to': 'gemini', 'channel': 'gemini-sub'},
    'grok': {'label': 'Grok', 'vendor': 'xai', 'to': 'grok'},
}
FIRST_TIER = ('fable', 'neon', 'astra')
# 理解意图与许愿提炼：Neon 最会读意图、敢放卫星，排第一；不派 GPT：它偏防御，容易把许愿读成字面硬指标，或先论证做不到。
FRONT = ('neon', 'fable')
FRONT_VENDORS_EXCLUDED = ('openai',)
REVIEW_FALLBACK = ('sol', 'gemini', 'grok')
SPOT_CHECK = ('neon', 'sol', 'gemini')
PATROL = ('gemini', 'sol')
STAGES = ('brief', 'review', 'patrol')
HIGH_RISK = re.compile(r'删除|清空|清除|清理线|(?:生产|线上)(?:库|数据|环境|发布|写入|变更|开关)|权限|鉴权|计费|扣费|迁移|发布脚本|\bDROP\b|\bDELETE\b|\bTRUNCATE\b', re.I)
ESCALATE_AFTER = 2


def gateway_route(to, model):
    """--to gemini 的单最终走哪条 Kollab 网关路由：返回标准路由名；走 agy 订阅返回 None。
    这是唯一的判定处，远端就绪探测、调遣令通道和最终派发命令都用它，避免探测与执行各判各的。
    指向 Neon 的旧别名（裸的 kollab-gateway、kollab-gateway-argon）统一解析成 kollab-gateway-neon；
    其余按 fleet copy 的规则：路由名以 kollab-gateway- 开头才走网关。"""
    if to != 'gemini':
        return None
    route = 'kollab-gateway-neon' if model in NEON_ROUTES else str(model or '')
    return route if route.startswith('kollab-gateway-') else None


def identity(meta):
    """把任务元数据归到候选名；认不出的返回 None（不参与排除）。"""
    to = (meta or {}).get('to')
    if to in ('gpt', 'openai'):
        tier = meta.get('tier')
        if tier not in ('terra', 'sol', 'astra'):
            tier = 'astra' if meta.get('astra') else 'sol' if meta.get('sol') else 'terra'
        return tier
    if to == 'claude':
        return 'fable' if meta.get('tier') == 'fable' else 'claude-' + str(meta.get('tier') or 'sonnet')
    if to == 'gemini':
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
    # 原单的授权和动作是硬事实：含发布或付费就必须由第一梯队审，--risk normal 不能把它降档。
    # 只部署到测试机（deploy-test）不算发布。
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


def _cross_vendor_first(names, avoid_vendors):
    return sorted(names, key=lambda n: vendor(n) in avoid_vendors)


def review_chain(maker, risk='normal', failed_rounds=0, front=None):
    """复审顺位。高风险或返修超过两轮：第一梯队在前，其后才是降级候选；普通抽查：Neon、Sol、Gemini（agy）在前。
    永远排除 maker 本人；尽量避开 maker 的厂商和前端提炼者。"""
    escalated = failed_rounds >= ESCALATE_AFTER
    avoid_vendors = {vendor(maker)} - {None}
    first = [n for n in FIRST_TIER if n != maker]
    first = _cross_vendor_first(first, avoid_vendors)
    if front in first and len(first) > 1:
        first = [n for n in first if n != front] + [front]
    cheap = [n for n in (REVIEW_FALLBACK if risk == 'high' or escalated else SPOT_CHECK) if n != maker]
    chain = first + cheap if risk == 'high' or escalated else cheap + first
    return list(dict.fromkeys(chain)), escalated


def stage_chain(stage, maker=None, risk='normal', failed_rounds=0, front=None):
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
    """该用第一梯队却落到了别处，才算降级。"""
    return bool(stage == 'review' and (risk == 'high' or escalated) and name not in FIRST_TIER)


def explain(stage, name, skipped, *, maker=None, risk=None, risk_reason='', escalated=False, front=None):
    label = CANDIDATES[name]['label']
    role = {'brief': '前端（理解意图、提炼与写 brief）', 'review': '后端（复审加指导）', 'patrol': '巡检'}[stage]
    lines = [f'{role}自动选 {label}。']
    if stage == 'review':
        lines.append(f'原单执行者：{CANDIDATES.get(maker, {}).get("label", maker or "未知")}；风险档：{"高" if risk == "high" else "普通"}（{risk_reason}）。')
        if escalated:
            lines.append(f'已有 {ESCALATE_AFTER} 轮以上复审未过：升级为第一梯队，直接给出修复方案。')
        if front:
            lines.append(f'前端提炼者：{CANDIDATES.get(front, {}).get("label", front)}，复审尽量不用同一个。')
        if vendor(name) and vendor(name) == vendor(maker):
            lines.append('与原单同一厂商、不同档位：不同厂商的候选当前都不可用。')
    for skipped_name, reason in skipped:
        lines.append(f'跳过 {CANDIDATES[skipped_name]["label"]}：{reason}')
    if downgraded(name, stage, risk or 'normal', escalated):
        lines.append(f'降级：第一梯队当前都不可用，改由 {label} 承担。报告里注明这次是降级。')
    return lines
