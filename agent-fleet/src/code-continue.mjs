// Codex app-server 的续做判断：读取任务报告和工作树，提供规则判断及可注入的 JEV 裁判。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { acceptanceResult } from './verdict.mjs';
import { redactEvidence } from './brief.mjs';

export const CONTINUE_PROMPT = '报告写的是部分完成。把『未完成』里授权范围内能做的步骤继续做完——包括等 runner 空闲、推送、发布、读回——外部等待登记终态后用 fleet park；只有真正缺授权或缺必需输入的那一步才可以停。做完更新报告及 brief 已授权且明确要求的交付凭据。';
export const CONTINUE_ACTION = '当前会话已提供执行工具。直接调用工具运行 brief 授权范围内的下一条命令，不要只回复文字结束回合；若需等待已启动的后台作业，使用 fleet park --until job:<id> 登记等待；不扩大授权。';
export const NO_PROGRESS_STOP = '连续两次续做无进展；无进展停续做，交派单方裁定';

/** 把 park 的 --until 条件脱敏为类型标记，绝不带参数或凭据。 */
export function parkWaitReason(until) {
  const raw = String(until || '').trim();
  if (!raw) return 'park';
  if (raw === 'reply') return 'park:reply';
  const kind = raw.split(':', 1)[0].toLowerCase();
  if (['file', 'run', 'job', 'after', 'at', 'cmd', 'gh-run', 'gh-pr', 'land', 'lock', 'all', 'any'].includes(kind)) {
    return `park:${kind}`;
  }
  return 'park:other';
}

/** 识别有效外部等待（park、等待流水线、具名验收等外部），单纯改写报告不命中。 */
export function detectExternalWait(report = '', acceptance = null, yielded = null) {
  if (yielded?.type === 'park' && !yielded.resolvedAt) {
    const reason = parkWaitReason(yielded.until);
    return { waiting: true, reason, key: `${reason}:${createHash('sha256').update(String(yielded.until || '')).digest('hex').slice(0, 12)}` };
  }
  if (yielded?.external) {
    return { waiting: true, reason: yielded.type === 'blocked' ? 'park-timeout' : 'park-external', key: `external:${yielded.type || 'yield'}` };
  }
  if (acceptance?.pending === 'external') {
    return { waiting: true, reason: 'acceptance-external', key: `acceptance:external:${acceptance.counts?.external ?? 0}` };
  }
  const text = String(report || '');
  const pipelineRef = text.match(/\bgh-run:[^\s`"'）)]+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+/i)?.[0];
  if (pipelineRef && /等待|进行中|排队|running|queued|in_progress|pending|park/i.test(text)) {
    return { waiting: true, reason: 'pipeline-wait', key: `pipeline:${createHash('sha256').update(pipelineRef).digest('hex').slice(0, 12)}` };
  }
  const pipelineLine = text.match(/^[ \t]*(?:[-*][ \t]*)?(?:等待流水线|流水线等待|等待\s*(?:CI|Actions|构建|部署流水线))[^\r\n]*?(?:run[#:\s]*\d+|job[#:\s]*\S+|#[0-9]+|in_progress|queued|pending)[^\r\n]*/im)?.[0];
  if (pipelineLine) {
    return { waiting: true, reason: 'pipeline-wait', key: `pipeline:${createHash('sha256').update(pipelineLine.trim()).digest('hex').slice(0, 12)}` };
  }
  return { waiting: false, reason: null, key: null };
}

/** 读取回合结束时的实际状态；文件内容指纹能识别同一脏文件再次修改。 */
export function readContinuationState(cwd, reportPath, brief = '', yielded = null, priorReport, gitRunner = null) {
  let report = '';
  try { if (reportPath) report = readFileSync(resolve(cwd, reportPath), 'utf8'); } catch { /* 无可读报告时不猜测续做 */ }
  const conclusion = report.match(/^## 结论(?:与判断)?[^\S\r\n]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1]?.trim().split(/\r?\n/)[0]?.replace(/^\*\*/, '') || '';
  const git = args => {
    if (gitRunner) return gitRunner(args);
    try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return ''; }
  };
  const paths = [...new Set([...git(['diff', '--relative', '--name-only', 'HEAD', '-z']).split('\0'), ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')].filter(Boolean))].sort();
  const declared = brief.match(/^产物清单：\n(?:- .*\n)*/m)?.[0] || '';
  for (const line of declared.split('\n')) {
    const path = line.match(/^- .*?[：:]\s*([^\s（(]+)/)?.[1];
    if (path && !paths.includes(path)) paths.push(path);
  }
  paths.sort();
  // shortcut: 共享工作树里的其他人改动也算进展；需要区分作者时再加入任务归属。
  const hash = createHash('sha256');
  const fingerprints = Object.create(null);
  for (const path of paths) {
    if (reportPath && resolve(cwd, path) === resolve(cwd, reportPath)) continue;
    hash.update(path).update('\0');
    try { fingerprints[path] = createHash('sha256').update(readFileSync(resolve(cwd, path))).digest('hex'); }
    catch { fingerprints[path] = 'missing'; }
    hash.update(fingerprints[path]);
    hash.update('\0');
  }
  const acceptance = acceptanceResult(brief, report, yielded, priorReport === null ? report : priorReport);
  const externalWait = detectExternalWait(report, acceptance, yielded);
  return { conclusion, report, acceptance, externalWait, head: git(['rev-parse', 'HEAD']).trim(), fingerprints, files: hash.digest('hex') };
}

/** 对比相邻回合；仅提交、文件/产物、具名验收状态或外部等待状态变化算进展，报告文字改写不算。 */
export function continuationProgress(before, after) {
  const commits = before.head !== after.head;
  const files = before.files !== after.files;
  const report = before.report !== after.report;
  const statuses = state => {
    try { return JSON.stringify(JSON.parse(state?.acceptance?.table || '[]').map(([id, row]) => [id, row?.status ?? null])); } catch { return '[]'; }
  };
  const acceptance = statuses(before) !== statuses(after);
  const waitKey = state => {
    if (state?.externalWait) return `${state.externalWait.waiting ? '1' : '0'}:${state.externalWait.key || state.externalWait.reason || ''}`;
    return `pending:${state?.acceptance?.pending ?? 'none'}`;
  };
  const externalWait = before.acceptance?.pending !== after.acceptance?.pending || waitKey(before) !== waitKey(after);
  const externalWaitExempt = Boolean(after?.externalWait?.waiting);
  return { progress: commits || files || acceptance || externalWait, commits, files, report, acceptance, externalWait, externalWaitExempt };
}

const REPORT_SECTIONS = ['规则回执', '结论', '实际执行', '改动与产物', '验证证据', '偏差', '未完成/风险/需要用户决定的事'];

function hasCarriedCommit(brief, report, cwd, gitRunner) {
  const lines = brief.split('\n').filter(line => /续接|上一轮|上轮/.test(line) && /提交/.test(line));
  const reported = report.match(/\b[0-9a-f]{7,40}\b/gi) || [];
  for (const hash of lines.flatMap(line => line.match(/\b[0-9a-f]{7,40}\b/gi) || [])) {
    try {
      const run = args => gitRunner ? gitRunner(args) : execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const full = run(['rev-parse', '--verify', `${hash}^{commit}`]).trim();
      if (!reported.some(value => full.startsWith(value.toLowerCase()))) continue;
      run(['merge-base', '--is-ancestor', full, 'HEAD']);
      return true;
    } catch { /* 不存在或不在当前历史中的提交不算 */ }
  }
  return false;
}

function hasReportedRemoteCommit(brief, report) {
  const hashes = [...new Set(report.match(/\b[0-9a-f]{40}\b/gi) || [])];
  if (!hashes.length) return false;
  const writes = brief.match(/## 允许范围\n允许写：\n([\s\S]*?)(?=\n只读：|\n## |$)/)?.[1] || '';
  for (const line of writes.split('\n')) {
    const path = line.match(/^- (\/[^\n]+)$/)?.[1];
    if (!path) continue;
    try {
      execFileSync('git', ['fetch', '--all', '--quiet'], { cwd: path, stdio: 'ignore' });
      for (const hash of hashes) {
        try {
          execFileSync('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: path, stdio: 'ignore' });
          if (execFileSync('git', ['branch', '-r', '--contains', hash], { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) return true;
        } catch { /* 报告中的哈希不是可用的远端提交 */ }
      }
    } catch { /* 非仓库或 fetch 失败不能证明远端提交 */ }
  }
  return false;
}

// 先分句再分类：模板引用和条件说明不构成本单指令。
function commitInstructions(text) {
  return text.split('\n').filter(line => !/^\s*(?:## 改动与产物|REPORT 按|(?:报告)?模板(?:引用|说明)?[：:]|>)/.test(line))
    .flatMap(line => line.split(/[。；;]/))
    .map(sentence => sentence.trim())
    .filter(sentence => !/(?:^|[：:]\s*)(?:如果|若|当|仅当|仅在|只有).*?(?:提交|哈希)|授权[^，,]*才.*?(?:提交|哈希)/.test(sentence));
}

function commitRequired(brief) {
  const authBlock = /## 授权(?:覆盖|与边界)\r?\n([\s\S]*?)(?=\r?\n## |$)/;
  const auth = commitInstructions(brief.match(authBlock)?.[1] || '');
  if (!auth.some(sentence => /(?:^|[，,：:（(])\s*允许在本地(?:授权)?分支提交|发布全流程(?:授权)?|^授权块：[ \t]*(?:local-commit|deploy-prod)\b|`(?:local-commit|deploy-prod)`/m.test(sentence))) return false;
  const instructions = commitInstructions(brief);
  // 实际全局禁令优先；仅限制目标分支或推送的句子不禁止本地提交。
  if (instructions.some(sentence => /(?:禁止|不得|不允许|本单不(?:做|进行)?)\s*(?:任何\s*)?(?:(?:git|本地|代码)\s*)?(?:在本地分支)?提交(?:\s*(?:代码|改动))?(?=\s*(?:$|[，,、]))/i.test(sentence))) return false;
  const requirements = commitInstructions(brief.replace(authBlock, ''))
    .filter(clause => !/收工前对照|完成标志/.test(clause) && /要求|必须|需要|给出|给|列出|提供|包含|附上|记录|补齐|验收[：:]|提交(?:一次|代码|改动|修复|并)/.test(clause));
  return requirements.some(clause => /提交哈希|commit hash|(?:本地)?提交(?:一次|代码|改动|修复|并)|(?:必须|需要|要求)提交/i.test(clause)
    && !/不(?:要|用|需|必)?提交|无需提交|无须提交|禁止提交|不.*commit/i.test(clause));
}

export function acceptanceContinuation(before, after, logProgress = false) {
  const acceptance = after.acceptance;
  if (!acceptance || acceptance.pending === 'handoff' || !acceptance.unmet.length) return { missing: [], blocked: false };
  const progress = before.head !== after.head || before.acceptance?.table !== acceptance.table || logProgress;
  return { missing: acceptance.unmet, blocked: !progress };
}

/** 结构化阻塞可携带验收编号或阶段名称；未明确关联时不阻止其他事项。 */
export function reportBlockers(report = '') {
  return [...String(report).matchAll(/^[ \t]*(?:[-*][ \t]*)?受阻[：:]([^\r\n]*)/gm)]
    .map(match => match[1].split(/[｜|]/).map(field => field.trim()))
    .filter(fields => fields.length >= 4 && fields.every(Boolean) && /^(?:外部|用户决定|input|access|授权|权限|必需输入)(?:[：:]|$)/i.test(fields[0]))
    .map(fields => fields.join('｜'));
}

export function unblockedItems(items, report) {
  const blockers = reportBlockers(report);
  if (!blockers.length) return items;
  const matched = items.filter(item => blockers.some(line => {
    const id = item.match(/\bV\d+\b/i)?.[0];
    return id ? new RegExp(`\\b${id}\\b`, 'i').test(line) : line.includes(item);
  }));
  return items.filter(item => !matched.includes(item));
}

export function reportContinuation(state, stages = null) {
  if (state.yield || state.acceptance?.pending === 'handoff') return [];
  const missing = [];
  if (/^(?:未完成|部分完成)/.test(state.conclusion || '')) {
    const blockers = reportBlockers(state.report);
    const section = String(state.report || '').match(/^## 未完成[^\r\n]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] || '';
    const items = section.split(/\r?\n/).map(line => line.replace(/^\s*(?:[-*]|\d+[.、])\s*/, '').trim())
      .filter(line => line && !/^受阻[：:]|^(?:无|暂无|无。)$/.test(line));
    if (!blockers.length) missing.push('完成报告中未完成的任务');
    else missing.push(...unblockedItems(items, state.report).map(item => `完成未完成项：${item}`));
  }
  if (Array.isArray(stages?.stages) && Number.isInteger(stages.stage) && stages.stage < stages.stages.length) {
    missing.push(...unblockedItems(stages.stages.slice(stages.stage), state.report).map(stage => `完成阶段：${stage}`));
  }
  return missing;
}

/** 第一层只检查报告结构及 brief 明确要求的交付凭据，不以“完成”二字代替证据。 */
export function continuationRules(state, brief, cwd = process.cwd(), initial = null, gitRunner = null) {
  if (state.conclusion.startsWith('失败') || state.yield) return [];
  const missing = [];
  missing.push(...reportContinuation(state));
  for (const line of brief.match(/^产物清单：\n(?:- .*\n)*/m)?.[0].split('\n').slice(1) ?? []) {
    const path = line.match(/^- .*?[：:]\s*([^\s（(]+)/)?.[1];
    if (path && !existsSync(resolve(cwd, path))) missing.push(`缺少文件：${path}`);
  }
  const legacySeven = /写七节|七节[：:]|REPORT 模板/.test(brief);
  if (legacySeven) {
    for (const section of REPORT_SECTIONS) {
      if (!state.report.match(new RegExp(`^## ${section}[^\\S\\r\\n]*$`, 'm'))) missing.push(`补齐报告「${section}」`);
    }
  } else if (!state.report.trim()) {
    missing.push('写出任务报告');
  }
  // 模板里的产物示例不是任务要求；只认明确交付指令，并按凭据类型排除否定要求。
  const requirements = brief.split('\n').filter(line => !/收工前对照|完成标志|^## 改动与产物|^REPORT 按/.test(line))
    .flatMap(line => line.split(/[。；;]|[，,](?=(?:不|无需|无须|禁止))/))
    .filter(clause => /要求|必须|需要|给出|给|列出|提供|包含|附上|记录|补齐|验收[：:]/.test(clause));
  const needsCommit = commitRequired(brief);
  const action = brief.match(/^动作[ \t]*[:：][ \t]*(.*)$/m)?.[1];
  const needsImplementation = action === undefined || action.split('/').some(item => item.replace(/[（(].*?[）)]/g, '').trim() === '改代码');
  const needsReadback = requirements.some(clause => /读回结果|回读结果/.test(clause) && !/不(?:要|用|需|必)?(?:读回|回读)|无需(?:读回|回读)|无须(?:读回|回读)|禁止(?:读回|回读)/.test(clause));
  if (needsCommit && needsImplementation && initial && /^(?:部分完成|未完成)/.test(state.conclusion) && state.head === initial.head && !hasCarriedCommit(brief, state.report, cwd, gitRunner) && !(gitRunner ? false : hasReportedRemoteCommit(brief, state.report))) missing.push('缺少实现改动和提交');
  if (needsCommit && !/\b[0-9a-f]{7,40}\b/i.test(state.report)) missing.push('补齐 brief 要求的提交哈希');
  if (needsReadback && !/(?:读回|回读)[^\n]*(?:通过|成功|一致|正常|published|HTTP\s*200|结果[：:]\s*\S)/i.test(state.report)) missing.push('补齐 brief 要求的实际读回结果');
  return missing;
}

/** JEV 只判断明确缺失的硬性产物；不因证据可补充或置信度低续做。 */
export async function judgeContinuation({ brief, report, finalReply, judge, yield: yielded }) {
  if (yielded) return { decision: 'done', reason: '显式 yield，不自动续做' };
  const questions = { deliverable: {
    type: 'choice',
    instructions: '提交哈希仅在授权含 local-commit 或 deploy-prod 且正文明确要求提交时适用。仅当明确缺少 brief 要求的文件、报告必需节、提交哈希或读回结果时选对应项；覆盖未穷尽、可补证、未确认或只是部分完成都选 done。无法确定也选 done。',
    criteria: { done: '没有明确缺失的硬性产物', file: '缺少 brief 要求的文件', section: '缺少报告必需节', ...(commitRequired(brief) ? { commit: '缺少已授权且明确要求的提交哈希' } : {}), readback: '缺少要求的读回结果' },
  } };
  try {
    const payload = JSON.parse(redactEvidence({ state: { brief, report, finalReply }, questions }));
    const result = await judge(payload);
    const answer = result.answers?.deliverable;
    if (result.ok && answer?.choice === 'commit' && !commitRequired(brief)) return { decision: 'done', confidence: answer.confidence };
    if (!result.ok || !Object.hasOwn(questions.deliverable.criteria, answer?.choice) || !Number.isFinite(answer?.confidence))
      return { decision: 'skip', confidence: null, reason: 'JEV 不可用或返回不完整' };
    if (answer.confidence < 0.55 || answer.choice === 'done') return { decision: 'done', confidence: answer.confidence };
    return { decision: 'continue', confidence: answer.confidence, missing: [questions.deliverable.criteria[answer.choice]] };
  } catch {
    return { decision: 'skip', confidence: null, reason: 'JEV 不可用或调用失败' };
  }
}
