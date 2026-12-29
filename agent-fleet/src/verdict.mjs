// 假成功检测:根据 SDK 收尾状态、是否改了文件、最终回复文本,给出一个 verdict。
// 纯函数,不读盘、不发网,方便单测。--judge 的 JEV 调用在 brief.mjs 里做完后再 overlay。

export const CONTROL_TOKEN_MARKERS = [
  '<|tool_calls_section_begin|>',
  '<|tool_call_begin|>',
  '<|tool_call_end|>',
  '<|tool_calls_section_end|>',
  '<minimax:tool_call>',
  '<tool_call>',
];

const INTRO_MARKERS = ['## 核心命令', '什么时候用', '本 Skill', '本 skill'];

export function hasControlTokens(text) {
  if (!text) return false;
  const s = String(text);
  return CONTROL_TOKEN_MARKERS.some((m) => s.includes(m));
}

/** 启发式:最终回复在复述 Skill/项目介绍,而不是任务结果。 */
export function looksLikeSkillIntro(text) {
  if (!text) return false;
  const s = String(text);
  return INTRO_MARKERS.some((m) => s.includes(m));
}

export function isEmptyResult(text) {
  return !String(text ?? '').trim();
}

/**
 * @param {object} input
 * @param {boolean} [input.ok]
 * @param {string} [input.subtype]
 * @param {string|null} [input.result]
 * @param {string} [input.error]
 * @param {boolean} [input.expectChanges]
 * @param {boolean} [input.hasNewCommits]
 * @param {boolean} [input.hasUncommittedChanges]
 * @param {number} [input.judgeConfidence]  JEV noul 的 confidence;缺省表示没跑 judge
 * @param {boolean} [input.stopped]  被本工具 stop 或外部信号打断
 * @returns {{ verdict: 'ok'|'partial'|'suspect'|'fail'|'needs-review'|'stopped', note?: string }}
 */
export function computeVerdict({
  ok = false,
  subtype = null,
  result = null,
  error = null,
  expectChanges = false,
  hasNewCommits = false,
  hasUncommittedChanges = false,
  judgeConfidence = undefined,
  stopped = false,
} = {}) {
  const hasChanges = Boolean(hasNewCommits || hasUncommittedChanges);
  const hitMaxTurns = subtype === 'error_max_turns';
  const text = result ?? '';
  const empty = isEmptyResult(text);
  const control = hasControlTokens(text);

  if (stopped) return { verdict: 'stopped', note: error || '任务被停止', reasonCode: 'stopped' };
  if (control) return { verdict: 'fail', note: '最终回复含裸 tool-call 控制 token', reasonCode: 'control-token' };
  if (error && !hitMaxTurns) return { verdict: 'fail', note: error, reasonCode: null };
  if (!ok && !hitMaxTurns) return { verdict: 'fail', note: error || '任务失败', reasonCode: null };
  if (empty && !hitMaxTurns) return { verdict: 'fail', note: '结果为空', reasonCode: 'empty-result' };

  if (looksLikeSkillIntro(text) && !hasChanges) {
    return { verdict: 'suspect', note: '最终回复像在复述 Skill/项目介绍', reasonCode: 'skill-intro' };
  }
  if (expectChanges && !hasChanges) {
    return { verdict: 'suspect', note: '声明需要改文件,但运行期间零提交、零改动', reasonCode: 'suspect' };
  }

  if (hitMaxTurns && hasChanges) {
    return { verdict: 'partial', note: '可能已完成', reasonCode: 'max-turns' };
  }
  if (hitMaxTurns) {
    return { verdict: empty ? 'fail' : 'suspect', note: '撞到 max-turns 且没有文件改动', reasonCode: 'max-turns' };
  }

  if (!ok) return { verdict: 'fail', note: error || '任务失败', reasonCode: null };
  if (empty) return { verdict: 'fail', note: '结果为空', reasonCode: 'empty-result' };

  if (typeof judgeConfidence === 'number' && judgeConfidence < 0.55) {
    return { verdict: 'needs-review', note: `JEV 置信度 ${judgeConfidence} < 0.55`, reasonCode: 'suspect' };
  }

  return { verdict: 'ok', reasonCode: null };
}

function hasEvidence(value) {
  const normalized = String(value ?? '').replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '').trim();
  return normalized !== '' && !/^(?:无|暂无|没有|n\/?a|none|略|同上|待补)$/i.test(normalized);
}

const CONCLUSION_HEADING = /^## 结论(?:与判断)?[ \t]*$/m;
const conclusionText = report => String(report ?? '').match(/^## 结论(?:与判断)?[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';
/** 报告唯一的机读约定：「结论」节第一行的开头词。没有结论节时跳过标题行取首个非标题行。 */
export function conclusionLine(report) {
  const text = String(report ?? '');
  const body = CONCLUSION_HEADING.test(text) ? conclusionText(text) : text;
  const line = body
    .split(/\r?\n/)
    .filter(raw => !/^\s*#/.test(raw))
    .map(raw => raw.replace(/^[\s*_`>-]+/, '').trim())
    .find(Boolean) ?? '';
  return line.replace(/^(?:结论|复核结论|判定)(?:[*_`]+)?[ \t]*[：:][ \t]*(?:[*_`]+)?/, '').trim();
}
/** 复核结论只看结论首行：「不可放行」/「有必修」→ fail，「可放行」/「可合并」/「无必修」→ pass，「部分复核」→ partial。 */
export function reviewConclusion(report) {
  const line = conclusionLine(report);
  // A PR number precedes the count in “#123 必修 2 项”. Sum per-PR counts
  // only when the report does not already lead with an aggregate.
  const explicit = /必修(?:项数?|数)?\s*[：:=]?\s*(\d+)/;
  const first = line.split(/#\d+/)[0];
  const total = first.match(explicit)?.[1] ?? first.match(/(\d+)\s*(?:项|条|个)?必修/)?.[1];
  const perPr = [...line.matchAll(/#\d+\s*必修(?:项数?|数)?\s*[：:=]?\s*(\d+)/g)];
  const count = Number(total ?? (perPr.length ? perPr.reduce((n, m) => n + Number(m[1]), 0)
    : line.replace(/#\d+/g, '').match(explicit)?.[1] ?? line.replace(/#\d+/g, '').match(/(\d+)\s*(?:项|条|个)?必修/)?.[1] ?? 0));
  if (/^(?:不可放行|不放行|不可合并|不合并|有必修|存在必修)/.test(line)) {
    return { blockers: Math.max(1, count), verdict: 'fail' };
  }
  if (/^部分复核/.test(line)) return { blockers: count, verdict: 'partial' };
  if (/^(?:可放行|可合并|无必修)/.test(line)) return { blockers: 0, verdict: 'pass' };
  return null;
}
const handoffMarker = report => conclusionText(report).trimStart().match(/^巡检换班[，,:：][^\r\n]*/)?.[0]?.trim();

export function acceptanceResult(brief = '', report = '', yielded = null, priorReport) {
  const forbiddenOwner = /^(?:[ \t-]*受阻[：:][^\r\n]*(?:维护方|负责人|owner)|.*owner[：:]\s*外部[：:]).*$/im.test(report + '\n' + brief);
  if (forbiddenOwner) return { verdict: 'needs-review', pending: 'none', unmet: [], counts: null, table: '', note: '禁止虚构外部负责人；改为本单自行取数或用结构化信号交派单方。' };
  const items = new Map();
  const sections = [...brief.matchAll(/^## (?:验收|派单场景 · [^\r\n]+)[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)];
  for (const [, section] of sections) {
    for (const [, id, owner] of section.matchAll(/^[ \t]*(?:- )?(V\d+) +[^\r\n｜|]+[｜|]owner[：:] *(本单|派单方|下游[:：][^\r\n｜|]+)(?=[｜|]|\r?$)/gm)) {
      items.set(id, owner.trim());
    }
  }
  for (const [, section] of sections) {
    for (const [, owner] of section.matchAll(/^[ \t]*(?:- )?V\d+[^\r\n]*?[｜|]owner[：:] *([^\r\n｜|]+)/gm)) {
      if (!/^(?:本单|派单方|下游[:：]\s*\S+)$/.test(owner.trim())) return { verdict: 'needs-review', pending: 'none', unmet: [], counts: null, table: '', note: '验收 owner 仅允许本单、派单方或点名下游 run。' };
    }
  }
  const conclusion = conclusionText(report);
  const marker = handoffMarker(report);
  // A relaunch may inherit the report, but not the previous executor's patrol handoff.
  const handoff = yielded?.type === 'handoff' || Boolean(marker && marker !== handoffMarker(priorReport));
  if (!items.size) return handoff ? { verdict: 'ok', pending: 'handoff', unmet: [], counts: null, table: '' } : null;
  const rows = new Map();
  const reviewNatural = ['pass', 'fail'].includes(reviewConclusion(report)?.verdict);
  const reviewComplete = /(?:只读复核|只读审查)/.test(brief) && (/^LEDGER:[ \t]*blockers=\d+[ \t]+verdict=(?:pass|fail)[ \t]*$/im.test(report) || reviewNatural);
  for (const [, id, status, deviation, evidence] of conclusion.matchAll(/^[ \t]*(?:- )?(V\d+)[ \t]*[｜|][ \t]*(已过|未过|等外部|待下游|已回滚|不适用)(?:[（(]([^）)\r\n]+)[）)])?[ \t]*[｜|][ \t]*([^\s\r\n][^\r\n]*)/gm)) {
    rows.set(id, { status, evidence: evidence.trim(), ...(deviation ? { deviation } : {}) });
  }
  const rollback = /^(?:[- ]*回滚(?:条件|出口|方案)[：:] *[^\s]|授权块：[^\r\n]*deploy-prod\b|发布全流程授权（`deploy-prod`)|正文没写回滚条件时，用/m.test(brief);
  const unmet = [], missing = [];
  const counts = { passed: 0, failed: 0, external: 0, downstream: 0, rolledBack: 0, na: 0, missing: 0, total: items.size };
  let pending = 'none';
  for (const [id, owner] of items) {
    const status = rows.get(id)?.status;
    if (!status) {
      if (reviewComplete) counts.passed++;
      else counts.missing++;
    } else if (status === '已过') {
      if (owner === '本单' && !hasEvidence(rows.get(id)?.evidence)) counts.missing++;
      else counts.passed++;
    } else if (status === '未过') counts.failed++;
    else if (status === '等外部') counts.external++;
    else if (status === '待下游') counts.downstream++;
    else if (status === '已回滚') counts.rolledBack++;
    else if (status === '不适用') counts.na++;
    if (owner === '本单') {
      if (status === '未过' && !reviewComplete) unmet.push(id);
      else if ((!status && !reviewComplete) || status === '等外部' || status === '待下游' || (status === '已回滚' && !rollback) || (status === '已过' && !hasEvidence(rows.get(id)?.evidence))) missing.push(id);
    }
    if (status === '等外部' || (!status && owner === '派单方')) pending = 'external';
    else if ((status === '待下游' || (!status && owner.startsWith('下游'))) && pending !== 'external') pending = 'downstream';
    else if (status === '已回滚' && rollback && pending === 'none') pending = 'rolled-back';
  }
  if (handoff) return { verdict: counts.failed === counts.total && !reviewComplete ? 'partial' : 'ok', pending: 'handoff', unmet: [], counts, table: JSON.stringify([...items.keys()].sort().map(id => [id, rows.get(id)])) };
  if (yielded?.external || yielded?.type === 'park') pending = 'external';
  return {
    verdict: unmet.length || (counts.failed === counts.total && !reviewComplete) ? 'partial' : missing.length ? 'needs-review' : 'ok',
    pending, unmet, missing, counts, table: JSON.stringify([...items.keys()].sort().map(id => [id, rows.get(id)])),
  };
}

export function outcomeFor(verdict, pending = 'none') {
  if (verdict === 'stopped') return 'stopped';
  if (pending === 'handoff' && verdict === 'partial') return 'handoff';
  if (verdict === 'ok') return pending === 'none' ? 'complete' : pending;
  return verdict === 'partial' ? 'partial' : 'failed';
}
