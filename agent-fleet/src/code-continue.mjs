// Codex app-server 的续做判断：读取任务报告和工作树，提供规则判断及可注入的 JEV 裁判。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { acceptanceResult } from './verdict.mjs';
import { redactEvidence } from './brief.mjs';
import { normalizeStageState } from './yield.mjs';

export const CONTINUE_PROMPT = '报告写的是部分完成。把『未完成』里授权范围内能做的步骤继续做完——包括等 runner 空闲、推送、发布、读回——外部等待登记终态后用 fleet park；只有真正缺授权或缺必需输入的那一步才可以停。做完更新报告及 brief 已授权且明确要求的交付凭据。在报告里写「仍未完成」「下一步」不算交付：下一步在授权范围内就现在接着做，做到 brief 的完成标准为止，不要做一段就结束本轮。';
export const CONTINUE_ACTION = '当前会话已提供执行工具。直接调用工具运行 brief 授权范围内的下一条命令，不要只回复文字结束回合；若需等待已启动的后台作业，使用 fleet park --until job:<id> 登记等待；不扩大授权。';
export function continuationChecklist(missing) {
  return missing.map(item => item === '完成报告中未完成的任务'
    ? '- 在本单授权范围内完成报告中未完成的任务。把剩余项逐行写在「## 未完成」下，缺授权或等派单方的逐条注明原因。'
    : `- ${item}`).join('\n');
}

export const NO_PROGRESS_STOP = '连续两次续做无进展；无进展停续做，交派单方裁定';

/** 把 park 的 --until 条件脱敏为类型标记，绝不带参数或凭据。 */
export function parkWaitReason(until) {
  const raw = String(until || '').trim();
  if (!raw) return 'park';
  if (raw === 'reply') return 'park:reply';
  const kind = raw.split(':', 1)[0].toLowerCase();
  if (['file', 'run', 'job', 'after', 'at', 'cmd', 'gh-run', 'gh-pr', 'deploy', 'lock', 'all', 'any'].includes(kind)) {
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

/** 任务目录之外、本单实际干活的 git 仓（独立 worktree、子仓）的状态：HEAD 加未提交内容。
 * 执行者常在任务目录以外的 worktree 里改、提交、推送；只看任务目录会把这些全判成无进展。 */
/** 本单登记的工作树各自的指纹（分支、HEAD、当前分支的远端跟踪分支、状态、已跟踪文件的差异、未跟踪文件的大小与修改时间）。
 * 只比较登记过的：fleet 为本单建的工作树，和派单时用 --track-worktree 显式登记的。
 * 执行者顺路进过的其他仓不在其列，别的单在共享仓里的改动不会被算成本单进展；在别处干的活靠本单的推送回执体现。 */
export function workRootsState(roots = []) {
  const state = {};
  for (const root of [...new Set(roots)].filter(Boolean).sort()) {
    const git = args => {
      try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
      catch { return ''; }
    };
    const branch = git(['symbolic-ref', '--short', '-q', 'HEAD']).trim();
    const pushed = branch ? git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/remotes/*/${branch}`]) : '';
    const hash = createHash('sha256').update(branch).update('\0').update(git(['rev-parse', 'HEAD']).trim()).update('\0').update(pushed).update('\0')
      .update(git(['status', '--porcelain=v1', '-z'])).update('\0').update(git(['diff', 'HEAD'])).update('\0');
    for (const file of git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).slice(0, 2000)) {
      let stamp = 'gone';
      try { const s = statSync(resolve(root, file)); stamp = `${s.size}:${s.mtimeMs}`; } catch { /* 文件已不在 */ }
      hash.update(file).update('\0').update(stamp).update('\0');
    }
    state[root] = { fingerprint: hash.digest('hex') };
  }
  return state;
}

/** 从 brief 的侧车元数据里读出本单登记的工作树（任务目录本身已单独比较，不重复）。 */
export function registeredWorkRoots(meta, taskDir) {
  const listed = [meta?.worktree?.path, ...(Array.isArray(meta?.tracked_worktrees) ? meta.tracked_worktrees : [])];
  return [...new Set(listed.filter(path => typeof path === 'string' && path.startsWith('/') && path !== taskDir))].slice(0, 16);
}

/** 本单经 fleet push-head 推送后留下的回执数（runs 目录下 <runId>.push-*.json）。 */
export function pushReceiptCount(runsDirectory, runId) {
  if (!runsDirectory || !runId) return 0;
  try { return readdirSync(runsDirectory).filter(name => name.startsWith(runId + '.push-') && name.endsWith('.json')).length; }
  catch { return 0; }
}

/** 读取回合结束时的实际状态；文件内容指纹能识别同一脏文件再次修改。
 * extra.roots 是本单登记的其他工作树，extra.runsDir 与 extra.runId 用来数推送回执。 */
export function readContinuationState(cwd, reportPath, brief = '', yielded = null, priorReport, gitRunner = null, extra = {}) {
  let report = '';
  let checkpoint = '';
  if (reportPath) {
    const resolvedReport = resolve(cwd, reportPath);
    try { report = readFileSync(resolvedReport, 'utf8'); } catch { /* 无可读报告时不猜测续做 */ }
    const checkpointPath = resolvedReport.endsWith('.md')
      ? resolvedReport.replace(/\.md$/, '.checkpoint.md')
      : `${resolvedReport}.checkpoint.md`;
    try { checkpoint = readFileSync(checkpointPath, 'utf8'); } catch { /* 无 checkpoint 文件时忽略 */ }
  }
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
    if (reportPath) {
      const reportFile = resolve(cwd, reportPath);
      const checkpointFile = reportFile.endsWith('.md') ? reportFile.replace(/\.md$/, '.checkpoint.md') : reportFile + '.checkpoint.md';
      if ([reportFile, checkpointFile].includes(resolve(cwd, path))) continue;
    }
    hash.update(path).update('\0');
    try { fingerprints[path] = createHash('sha256').update(readFileSync(resolve(cwd, path))).digest('hex'); }
    catch { fingerprints[path] = 'missing'; }
    hash.update(fingerprints[path]);
    hash.update('\0');
  }
  const acceptance = acceptanceResult(brief, report, yielded, priorReport === null ? report : priorReport);
  const externalWait = detectExternalWait(report, acceptance, yielded);
  return { conclusion, report, checkpoint, acceptance, externalWait, head: git(['rev-parse', 'HEAD']).trim(), fingerprints, files: hash.digest('hex'),
    roots: workRootsState(extra.roots), receipts: pushReceiptCount(extra.runsDir, extra.runId) };
}

// Stable observation IDs: do not count timestamp churn or arbitrary report reads.
export function observationId(item) {
  const command = item?.command;
  const output = item?.aggregatedOutput ?? item?.aggregated_output;
  if ((item?.exitCode ?? item?.exit_code) !== 0 || typeof command !== 'string' || typeof output !== 'string' ||
      /[;&|<>$`\r\n]/.test(command)) return null;
  if (/^gh run view(?= |$)/.test(command)) {
    try {
      const row = JSON.parse(output);
      if (!/^[a-f0-9]{40}$/i.test(row.headSha ?? '') || !['queued','in_progress','completed','waiting','pending','requested'].includes(row.status)) return null;
      return createHash('sha256').update(JSON.stringify([command, row.headSha, row.status, row.conclusion ?? null])).digest('hex');
    } catch { return null; }
  }
  if (/^git rev-parse(?= |$)/.test(command) && /^[a-f0-9]{40}$/i.test(output.trim()))
    return createHash('sha256').update(JSON.stringify([command,output.trim()])).digest('hex');
  return null;
}

/** 对比相邻回合；提交、文件/产物、其他工作仓的提交与改动、推送回执、具名验收状态或外部等待状态变化算进展，报告文字改写不算。 */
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
  // Evidence is a supervisor-observed, deduplicated receipt count, not report prose.
  const evidence = (after.observationCount ?? 0) > (before.observationCount ?? 0);
  const stage = (after.stageIndex ?? 0) > (before.stageIndex ?? 0);
  // 只比较登记的工作树：前后都有记录且指纹变了才算。
  const rootsBefore = before.roots && typeof before.roots === 'object' ? before.roots : {};
  const rootsAfter = after.roots && typeof after.roots === 'object' ? after.roots : {};
  const workRoots = Object.entries(rootsAfter).some(([root, now]) => root in rootsBefore && rootsBefore[root].fingerprint !== now.fingerprint);
  const pushes = (after.receipts ?? 0) > (before.receipts ?? 0);
  return { progress: commits || files || workRoots || pushes || acceptance || externalWait || evidence || stage, commits, files, workRoots, pushes, report, acceptance, externalWait, externalWaitExempt, evidence, stage };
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

function hasReportedRemoteCommit(brief, report, grants = null) {
  const hashes = [...new Set(report.match(/\b[0-9a-f]{40}\b/gi) || [])];
  if (!hashes.length) return false;
  const scopeMatches = [...brief.matchAll(/^## 允许范围[ \t]*\r?\n允许写[ \t]*[:：][ \t]*\r?\n([\s\S]*?)(?=\r?\n只读[ \t]*[:：]|\r?\n## |\r?\n另行授权事项[ \t]*[:：]|(?![\s\S]))/gm)];
  const writes = scopeMatches.at(-1)?.[1] || '';
  const paths = [...writes.split(/\r?\n/).map(line => line.match(/^- (\/[^\r\n]+)$/)?.[1]).filter(Boolean)];
  const wt = brief.match(/^worktree：(\/[^\s；\n]+)/m)?.[1];
  if (wt && !paths.includes(wt)) paths.push(wt);
  // 结构化写入范围只用来多找几个可核对提交的仓库，不放宽任何授权。
  for (const path of [grants?.repo, ...(Array.isArray(grants?.writes) ? grants.writes : [])]) {
    if (typeof path === 'string' && path.startsWith('/') && !paths.includes(path)) paths.push(path);
  }
  // 根仓指针可能没变。只追加已检出的子模块，仍须用远端分支核实完整哈希。
  for (const path of [...paths]) {
    if (!existsSync(resolve(path, '.gitmodules'))) continue;
    try {
      const children = execFileSync('git', ['submodule', '--quiet', 'foreach', 'printf "%s\\0" "$PWD"'],
        { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const child of children.split('\0')) {
        if (child && !paths.includes(child)) paths.push(child);
      }
    } catch { /* 子模块不可用时仍核对原仓库 */ }
  }
  for (const path of paths) {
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

const COMPACT_AUTH_LINE = /^(?:(?:只读|只读联网|本地开发|测试环境部署|发布全流程|付费验证)授权（`[^`]+`[^\r\n]*|授权块：[^\r\n]*)(?:\r?\n(?!\r?\n|## |动作[ \t]*[:：]|对象[ \t]*[:：]|REPORT[ \t]*[:：]|归类：)[^\r\n]*)*/m;
const LEGACY_AUTH_BLOCK_RE = /^## 授权(?:覆盖|与边界)[ \t]*\r?\n([\s\S]*?)(?=\r?\n## |(?![\s\S]))/m;

function extractAuthSection(brief) {
  const s = String(brief ?? '');
  const legacy = s.match(LEGACY_AUTH_BLOCK_RE);
  const compact = s.match(COMPACT_AUTH_LINE);
  if (legacy && (!compact || legacy.index < compact.index)) return { text: legacy[1], isLegacy: true };
  return { text: compact?.[0] || '', isLegacy: false };
}

// ---- 结构化授权（grants）：派单器写进 <名>.brief.json 的唯一授权事实；续做器只读它，不解析授权正文。----
const AUTH_NAMES = ['local', 'local-commit', 'readonly-web', 'deploy-test', 'deploy-prod', 'paid', 'review'];
export const READONLY_AUTH = new Set(['review', 'readonly-web']);
const PROJECT_WRITE_AUTH = new Set(['local', 'local-commit', 'deploy-test', 'deploy-prod']);
// 动作词表与算法只在 action-vocab.json 写一处，fleet-go.py positive_actions 读同一份、同一算法；判例表 test/fixtures/action-cases.json 两边共跑。
const ACTION_VOCAB = JSON.parse(readFileSync(new URL('./action-vocab.json', import.meta.url), 'utf8'));
const ACTION_PATTERNS = Object.entries(ACTION_VOCAB.actions).map(([name, rx]) => [name, new RegExp(rx, 'gi')]);
const ACTION_READONLY = new Set(ACTION_VOCAB.readonly.map(alias => alias.toLowerCase()));
const ACTION_READONLY_SPLIT = new RegExp(ACTION_VOCAB.readonly_split);
const ACTION_NEGATION = new RegExp(ACTION_VOCAB.negation, 'i');
const ACTION_NEGATED_OTHER = new RegExp(`(?:${ACTION_VOCAB.simple_negation})\\s*(?:含|包括|带|做|进行|要)?\\s*(${ACTION_VOCAB.mention})`, 'gi');
const ACTION_JOINED_TAIL = new RegExp(ACTION_VOCAB.joined_tail);
const ACTION_JOINED_NEXT = new RegExp(`${ACTION_VOCAB.joined_next}(?:${ACTION_VOCAB.mention})`, 'i');

const actionClass = text => ACTION_PATTERNS.find(([, pattern]) => new RegExp(pattern.source, 'i').test(text))?.[0] ?? null;

/** 括号内字符换成空格（长度不变），同时给出每个字符的括号深度。 */
function parenMask(text) {
  let depth = 0;
  const masked = [], depths = [];
  for (const ch of text) {
    if ('（('.includes(ch)) { depth += 1; masked.push(' '); }
    else if ('）)'.includes(ch)) { depth = Math.max(depth - 1, 0); masked.push(' '); }
    else masked.push(depth ? ' ' : ch);
    depths.push(depth);
  }
  return { masked: masked.join(''), depths };
}

/** 按不在括号里的逗号、分号、句号分句，返回 [起点, 分句]。 */
function actionClauses(segment) {
  const { depths } = parenMask(segment);
  const chars = [...segment];
  const out = [];
  let start = 0;
  chars.forEach((ch, i) => {
    if ('，,；;。'.includes(ch) && depths[i] === 0) { out.push([start, chars.slice(start, i).join('')]); start = i + 1; }
  });
  out.push([start, chars.slice(start).join('')]);
  return out;
}

/** 剔除直接否定另一个动作、且没用顿号或「和」连到本动作的短语（「不部署」「no push」）。 */
function stripNegatedOthers(text, name, before) {
  return text.replace(ACTION_NEGATED_OTHER, (whole, mention, index) => {
    if (actionClass(mention) === name) return whole;
    const tail = text.slice(index + whole.length);
    if ((before && ACTION_JOINED_TAIL.test(tail)) || ACTION_JOINED_NEXT.test(tail)) return whole;
    return ' '.repeat(whole.length);
  });
}

const actionNegated = (before, after, name) =>
  ACTION_NEGATION.test(stripNegatedOthers(before, name, true)) || ACTION_NEGATION.test(stripNegatedOthers(after, name, false));

/** 动作文本 → 正向动作列表（按出现顺序）。与 fleet-go.py positive_actions 同一算法：
 * 按「/」分段、段内按不在括号里的逗号分号分句；在括号外找动作关键词，同一分句里关键词前或后（含括号说明）有否定或条件词就不计；
 * 直接否定别的动作且没连到本动作的短语（「本地提交（不推送）」「推送（不含部署）」）不影响本动作；只读只认整项。 */
export function positiveActions(value) {
  const found = new Map();
  let offset = 0;
  for (const segment of String(value ?? '').split('/')) {
    const { masked: maskedSegment } = parenMask(segment);
    for (const piece of maskedSegment.split(ACTION_READONLY_SPLIT)) {
      if (ACTION_READONLY.has(piece.trim().toLowerCase()) && !found.has('只读')) found.set('只读', offset + maskedSegment.indexOf(piece));
    }
    for (const [start, clause] of actionClauses(segment)) {
      const { masked } = parenMask(clause);
      for (const [name, pattern] of ACTION_PATTERNS) {
        if (found.has(name)) continue;
        for (const m of masked.matchAll(pattern)) {
          if (!actionNegated(clause.slice(0, m.index), clause.slice(m.index + m[0].length), name)) { found.set(name, offset + start + m.index); break; }
        }
      }
    }
    offset += [...segment].length + 1;
  }
  return [...found.entries()].sort((a, b) => a[1] - b[1]).map(([name]) => name);
}

/** 由授权档与正向动作推导事实；与 fleet-go.py authorization_facts 同口径。 */
export function grantsFromAuth(auth = [], actions = [], { review = false } = {}) {
  const acts = [...new Set(actions)];
  let list = [...new Set(auth.filter(name => AUTH_NAMES.includes(name)))];
  if (list.includes('deploy-prod')) list = list.filter(a => !['local', 'local-commit', 'deploy-test'].includes(a));
  else if (list.includes('deploy-test')) list = list.filter(a => !['local', 'local-commit'].includes(a));
  else if (list.includes('local-commit')) list = list.filter(a => a !== 'local');
  if (review || (acts.length === 1 && acts[0] === '只读')) {
    list = list.filter(a => READONLY_AUTH.has(a));
    if (!list.length) list = ['review'];
  }
  const deployProd = list.includes('deploy-prod');
  const deployTest = deployProd || list.includes('deploy-test');
  return {
    version: 1, auth: list, actions: acts,
    project_write: list.some(a => PROJECT_WRITE_AUTH.has(a)),
    commit: deployTest || list.includes('local-commit'),
    push: deployTest || (list.includes('local-commit') && acts.includes('推送')),
    deploy_test: deployTest, deploy_prod: deployProd, paid: list.includes('paid'),
  };
}

/** 旧任务没有 grants 时的回退：只认授权块的机读标签（`（\`名\``、「授权块：」行）和动作行里的正向动作，
 * 不从「允许…推送」「不含…推送」这类自然语言里推断许可。brief 根本没有授权段时返回 null（手写提示词，不做授权过滤）。 */
export function legacyGrants(brief = '') {
  const { text } = extractAuthSection(brief);
  if (!text) return null;
  const names = new Set();
  for (const m of text.matchAll(/授权（`([a-z-]+)`/g)) names.add(m[1]);
  for (const m of text.matchAll(/^授权块：[ \t]*([a-z,\- ]+)/gm)) for (const name of m[1].split(/[,\s]+/)) names.add(name);
  // 无标签的旧模板：只认分句开头的明确许可句（「允许在本地分支提交」「发布全流程授权」）。
  const clauses = commitInstructions(text);
  if (!names.has('local-commit') && clauses.some(c => /(?:^|[，,：:（(])\s*允许在本地(?:授权)?分支提交/.test(c))) names.add('local-commit');
  if (!names.has('deploy-prod') && clauses.some(c => /^发布全流程(?:授权)?(?:$|[（(，,：:])/.test(c))) names.add('deploy-prod');
  // 有授权段却认不出任何许可：按「无任何许可」处理，不能当成未知而放行推送、部署或提交。
  const auth = [...names].filter(name => AUTH_NAMES.includes(name));
  const actionLine = String(brief ?? '').match(/^动作[ \t]*[:：][ \t]*(.*)$/m)?.[1];
  const actions = positiveActions(actionLine ?? '');
  // 工具生成的推送许可句只在没有动作行可核对时采信；有动作行就以动作行的正向动作为准（旧版曾对「不推送」误加该句）。
  if (actionLine === undefined && /^(?:允许动作行要求的分支推送|推送范围[：:])/m.test(text)) actions.push('推送');
  return { ...grantsFromAuth(auth, actions), legacy: true };
}

/** 续做器的唯一授权入口：元数据有 grants 就用它，否则按 legacyGrants 回退。 */
export function briefGrants(brief = '', meta = null) {
  const grants = meta?.grants;
  if (grants && typeof grants === 'object' && grants.version === 1) return grants;
  return legacyGrants(brief);
}

const resolveGrants = (brief, grants) => (grants === undefined ? legacyGrants(brief) : grants);

function commitRequired(brief, grants) {
  const facts = resolveGrants(brief, grants);
  if (!facts?.commit) return false;
  const isLegacy = extractAuthSection(brief).isLegacy;
  const instructions = commitInstructions(brief);
  // 实际全局禁令优先；仅限制目标分支或推送的句子不禁止本地提交。
  if (instructions.some(sentence => /(?:禁止|不得|不允许|本单不(?:做|进行)?)\s*(?:任何\s*)?(?:(?:git|本地|代码)\s*)?(?:在本地分支)?提交(?:\s*(?:代码|改动))?(?=\s*(?:$|[，,、]))/i.test(sentence))) return false;
  const stripped = isLegacy ? brief.replace(LEGACY_AUTH_BLOCK_RE, '') : brief;
  const requirements = commitInstructions(stripped)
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
    .filter(fields => fields.length >= 4 && fields.every(Boolean) && /^(?:外部|用户决定|input|access|授权|权限|必需输入|安全拒绝)(?:[：:]|$)/i.test(fields[0]))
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

const CHINESE_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseStageNumber(token) {
  const s = String(token ?? '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && CHINESE_DIGITS[s[1]]) return 10 + CHINESE_DIGITS[s[1]];
  if (s.endsWith('十') && s.length === 2 && CHINESE_DIGITS[s[0]]) return CHINESE_DIGITS[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && CHINESE_DIGITS[s[0]] && CHINESE_DIGITS[s[2]]) {
    return CHINESE_DIGITS[s[0]] * 10 + CHINESE_DIGITS[s[2]];
  }
  return CHINESE_DIGITS[s] ?? null;
}

const STAGE_NOT_DONE_STATUS_RE = /(?:未完成|尚未完成|还未完成|没完成|不完成|部分完成|未过|未通过|进行中|待完成|待办|待做|未开始|待续|待验证|失败|受阻|阻塞|in[\s_-]?progress|pending|todo|not[\s_-]?done|incomplete|failed|blocked)/i;
const STAGE_DONE_STATUS_RE = /(?:^|[\s｜|：:（(\[\-—])(?:已完成|已过|已通过|完成(?:本单交付|交付)?|通过|done|completed|passed)(?:$|[\s｜|：:）)\]。.,，;；])/i;
const STAGE_DONE_PREFIX_RE = /^(?:已完成|已过|已通过|完成(?:本单交付|交付)?|通过|done|completed|passed)(?:$|[\s｜|：:（(\[）)\]。.,，;；])/i;

function describeStage(stageText, index) {
  const raw = String(stageText ?? '').trim();
  const stripped = raw
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)/, '$1')
    .trim();
  let explicitNum = null;
  let letter = null;
  let body = stripped;
  const stageNumMatch = stripped.match(/^(?:阶段\s*(\d+|[一二三四五六七八九十]+)|第\s*(\d+|[一二三四五六七八九十]+)\s*阶段|(?:stage|phase|step)\s*(\d+)|[PS](\d+))\s*[：:｜|.\-、\s]?\s*(.*)$/i);
  const orderedMatch = !stageNumMatch && stripped.match(/^(?:(\d+)[.、)）]|[（(](\d+)[）)]|(\d{1,2})\s+)\s*(?:\[[ xX]\]\s+)?(.*)$/);
  const letterMatch = !stageNumMatch && !orderedMatch && stripped.match(/^([A-Z])[.、)）]\s*(?:\[[ xX]\]\s+)?(.*)$/);
  const genericStageMatch = !stageNumMatch && !orderedMatch && !letterMatch && stripped.match(/^阶段\s*[：:｜|]\s*(.*)$/);
  if (stageNumMatch) {
    explicitNum = parseStageNumber(stageNumMatch[1] || stageNumMatch[2] || stageNumMatch[3] || stageNumMatch[4]);
    body = (stageNumMatch[5] || '').trim();
  } else if (orderedMatch) {
    explicitNum = parseStageNumber(orderedMatch[1] || orderedMatch[2] || orderedMatch[3]);
    body = (orderedMatch[4] || '').trim();
  } else if (letterMatch) {
    letter = letterMatch[1];
    body = (letterMatch[2] || '').trim();
  } else if (genericStageMatch) {
    body = (genericStageMatch[1] || '').trim();
  }
  const core = body.split(/[；;，,]\s*完成条件|完成条件[：:]/)[0].trim();
  const labelCandidate = body.split(/[：:；;｜|]/)[0].trim();
  const label = labelCandidate.length >= 2 && labelCandidate.length <= 24 ? labelCandidate : '';
  return { index, posNum: index + 1, num: explicitNum ?? (index + 1), explicitNum, letter, raw, stripped, body, core, label };
}

function cleanStageRef(text) {
  return String(text ?? '')
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)/, '$1')
    .replace(/^完成阶段[：:]\s*/, '')
    .trim();
}

function matchesStageRef(refText, desc) {
  const ref = cleanStageRef(refText);
  if (!ref) return false;
  if (ref === desc.raw || ref === desc.stripped || (desc.body && ref === desc.body) || (desc.core && ref === desc.core)) {
    return true;
  }
  if (desc.core.length >= 8 && (ref.startsWith(desc.core) || desc.core.startsWith(ref) && ref.length >= 8)) {
    return true;
  }
  if (ref.length >= 10 && (desc.raw.startsWith(ref) || desc.stripped.startsWith(ref))) {
    return true;
  }
  const numMatch = ref.match(/^(?:阶段\s*(\d+|[一二三四五六七八九十]+)|第\s*(\d+|[一二三四五六七八九十]+)\s*阶段|(?:stage|phase|step)\s*(\d+))(?:\s*[/／、,，]\s*(?:V\d+|阶段\s*\d+|P\d+|S\d+))*(?:\s*[：:｜|.\-—（(\[]|\s|$)/i);
  if (numMatch) {
    const n = parseStageNumber(numMatch[1] || numMatch[2] || numMatch[3]);
    if (n !== null && (n === desc.num || n === desc.posNum)) return true;
  }
  const orderedRef = ref.match(/^(?:(\d+)[.、)）]|[（(](\d+)[）)]|(\d{1,2})\s+)\s*(.*)$/);
  if (orderedRef) {
    const n = parseStageNumber(orderedRef[1] || orderedRef[2] || orderedRef[3]);
    const rest = (orderedRef[4] || '').trim();
    if (n !== null && (n === desc.num || n === desc.posNum)) {
      if (!rest || !desc.core || rest.startsWith(desc.core.slice(0, 8)) || desc.core.startsWith(rest.slice(0, 8))) {
        return true;
      }
    }
  }
  if (desc.letter) {
    const letterRe = new RegExp(`^(?:阶段\\s*)?${desc.letter}(?:[.、)）]|\\s*[：:｜|\\-—]|$)`);
    if (letterRe.test(ref)) return true;
  }
  if (desc.label && (ref === desc.label || ref === `阶段：${desc.label}` || ref === `阶段:${desc.label}` || ref.startsWith(`${desc.label}：`) || ref.startsWith(`${desc.label}:`))) {
    return true;
  }
  return false;
}

function classifyStatusText(statusText) {
  const s = String(statusText ?? '').trim();
  if (!s) return null;
  const lead = s.split(/[｜|。；;]/)[0].trim().slice(0, 32);
  if (STAGE_NOT_DONE_STATUS_RE.test(lead)) return 'not-done';
  if (STAGE_DONE_PREFIX_RE.test(lead) || STAGE_DONE_STATUS_RE.test(lead)) return 'done';
  return null;
}

function markNumbers(nums, descriptors, targetSet) {
  for (const n of nums) {
    for (const d of descriptors) {
      if (d.num === n || d.posNum === n) targetSet.add(d.index);
    }
  }
}

function extractMentionedStageNums(text) {
  const nums = new Set();
  const s = String(text ?? '');
  for (const m of s.matchAll(/(?:阶段|stage|phase|step)\s*(\d+|[一二三四五六七八九十]+)\s*[-~–—至到]\s*(?:(?:阶段|stage|phase|step)\s*)?(\d+|[一二三四五六七八九十]+)/gi)) {
    const a = parseStageNumber(m[1]);
    const b = parseStageNumber(m[2]);
    if (a !== null && b !== null && a <= b && b - a <= 30) {
      for (let n = a; n <= b; n++) nums.add(n);
    }
  }
  for (const m of s.matchAll(/(?:阶段|stage|phase|step)\s*(\d+|[一二三四五六七八九十]+)((?:\s*[、,，/与和]\s*(?:(?:阶段|stage|phase|step)\s*)?(?:\d+|[一二三四五六七八九十]+))+)/gi)) {
    const first = parseStageNumber(m[1]);
    if (first !== null) nums.add(first);
    for (const part of m[2].matchAll(/(\d+|[一二三四五六七八九十]+)/g)) {
      const n = parseStageNumber(part[1]);
      if (n !== null) nums.add(n);
    }
  }
  for (const m of s.matchAll(/(?:(?:阶段|stage|phase|step)\s*(\d+|[一二三四五六七八九十]+)|第\s*(\d+|[一二三四五六七八九十]+)\s*阶段)/gi)) {
    const n = parseStageNumber(m[1] || m[2]);
    if (n !== null) nums.add(n);
  }
  return nums;
}

function scanStageDocument(text, descriptors) {
  const done = new Set();
  const notDone = new Set();
  if (!text || !descriptors.length) return { done, notDone };
  let section = 'neutral';
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}\s+/.test(line)) {
      const heading = line.replace(/^#{1,6}\s+/, '').trim();
      if (/^(?:已完成(?:阶段|清单|工作)?|阶段(?:进度|完成|状态|计划逐项核对))/.test(heading)) section = 'done';
      else if (/^(?:未完成(?:阶段|清单)?|剩余目标|待办|待完成)(?:$|[\s：:])/.test(heading)) section = 'unfinished';
      else if (/^未完成[/／、]/.test(heading)) section = 'unfinished-mixed';
      else section = 'neutral';
      continue;
    }
    if (/^(?:[-*+]\s+)?受阻[：:]/.test(line)) continue;

    // 1. Markdown 任务勾选框（- [x] / 1. [x] / - [ ]）
    const checkMatch = line.match(/^(?:[-*+]|\d+[.、)）])\s+\[([ xX])\]\s+(.+)$/);
    if (checkMatch) {
      const checked = checkMatch[1].toLowerCase() === 'x';
      const body = checkMatch[2].trim();
      for (const d of descriptors) {
        if (matchesStageRef(body, d)) {
          if (checked && !STAGE_NOT_DONE_STATUS_RE.test(body)) done.add(d.index);
          else if (!checked) notDone.add(d.index);
        }
      }
      continue;
    }

    // 2. 管道分隔状态行（阶段 1｜已完成｜…、完成阶段：1. …｜已完成…、| 阶段 1 | 已完成 |）
    if (/[｜|]/.test(line)) {
      const parts = (line.startsWith('|') && line.endsWith('|') ? line.slice(1, -1) : line)
        .split(/[｜|]/)
        .map(p => p.trim());
      if (parts.length >= 2 && parts[0]) {
        const verdict = classifyStatusText(parts[1]);
        if (verdict) {
          let matched = false;
          for (const d of descriptors) {
            if (matchesStageRef(parts[0], d)) {
              matched = true;
              if (verdict === 'done') done.add(d.index);
              else notDone.add(d.index);
            }
          }
          if (matched) continue;
        }
      }
    }

    // 3. 冒号/破折号/括号/方括号状态行（阶段 1：已完成、阶段 1（已完成）、1. 核对基线 [已完成]）
    const inlineStatusMatch =
      line.match(/^(?:[-*+]\s+)?(?:完成阶段[：:]\s*)?(.+?)\s*[（(\[]\s*([^）)\]]{1,24})\s*[）)\]]\s*(?:[：:].*)?$/) ||
      line.match(/^(?:[-*+]\s+)?(?:完成阶段[：:]\s*)?((?:阶段\s*(?:\d+|[一二三四五六七八九十]+)|第\s*(?:\d+|[一二三四五六七八九十]+)\s*阶段|(?:stage|phase|step)\s*\d+)(?:\s*[/／、,，]\s*V\d+)?)\s*[：:\-—]\s*(.+)$/i);
    if (inlineStatusMatch) {
      const verdict = classifyStatusText(inlineStatusMatch[2]);
      if (verdict) {
        let matched = false;
        for (const d of descriptors) {
          if (matchesStageRef(inlineStatusMatch[1], d)) {
            matched = true;
            if (verdict === 'done') done.add(d.index);
            else notDone.add(d.index);
          }
        }
        if (matched) continue;
      }
    }

    // 4. checkpoint / 报告内联分节标签（已完成：… / 未完成：… / 剩余目标：…）
    const inlineDone = line.match(/^(?:[-*+]\s+)?(?:\*\*|__)?(?:已完成(?:阶段|清单)?)(?:\*\*|__)?[：:]\s*(.*)$/);
    const inlineUnfinished = !inlineDone && line.match(/^(?:[-*+]\s+)?(?:\*\*|__)?(?:未完成(?:阶段|清单)?|剩余目标|待办事项?)(?:\*\*|__)?[：:]\s*(.*)$/);
    const inlineOther = !inlineDone && !inlineUnfinished && line.match(/^(?:[-*+]\s+)?(?:\*\*|__)?(?:下一步(?:第一动作)?|现状与证据|已定决策|坑与勿重做|下游与信号|授权裁定)(?:\*\*|__)?[：:]/);
    let activeSection = section;
    let body = line;
    if (inlineDone) {
      section = 'done';
      activeSection = 'done';
      body = inlineDone[1].trim();
    } else if (inlineUnfinished) {
      section = 'unfinished';
      activeSection = 'unfinished';
      body = inlineUnfinished[1].trim();
    } else if (inlineOther) {
      section = 'neutral';
      activeSection = 'neutral';
    }
    if (!body || /^(?:无|暂无|无。|none)$/i.test(body)) continue;

    if (activeSection === 'done') {
      for (const clause of body.split(/[；;。]/)) {
        const c = clause.trim();
        if (!c || STAGE_NOT_DONE_STATUS_RE.test(c)) continue;
        const nums = extractMentionedStageNums(c);
        if (nums.size) markNumbers(nums, descriptors, done);
        for (const d of descriptors) {
          if (matchesStageRef(c, d)) done.add(d.index);
        }
      }
    } else if (activeSection === 'unfinished') {
      for (const clause of body.split(/[；;。]/)) {
        const c = clause.trim();
        if (!c || /(?:已完成|已通过|裁定[：:]\s*接受)/.test(c)) continue;
        const nums = extractMentionedStageNums(c);
        if (nums.size) markNumbers(nums, descriptors, notDone);
        for (const d of descriptors) {
          if (matchesStageRef(c, d)) notDone.add(d.index);
        }
      }
    }
  }
  return { done, notDone };
}

/** 结合已有报告、checkpoint 与阶段指针，计算已完成阶段下标集合。报告显式记录优先于旧 checkpoint。 */
export function completedStageIndices(stagesList = [], { report = '', checkpoint = '', latest = '', baseStage = 0 } = {}) {
  const list = Array.isArray(stagesList) ? stagesList : [];
  const descriptors = list.map((text, index) => describeStage(text, index));
  const completed = new Set();
  const floor = Number.isInteger(baseStage) && baseStage > 0 ? Math.min(baseStage, list.length) : 0;
  for (let i = 0; i < floor; i++) completed.add(i);

  const priorDocs = [latest, checkpoint].filter(Boolean);
  for (const doc of priorDocs) {
    const scan = scanStageDocument(doc, descriptors);
    for (const idx of scan.done) {
      if (!scan.notDone.has(idx)) completed.add(idx);
    }
  }
  if (report) {
    const reportScan = scanStageDocument(report, descriptors);
    for (const idx of reportScan.done) {
      if (!reportScan.notDone.has(idx)) completed.add(idx);
    }
    for (const idx of reportScan.notDone) {
      if (idx >= floor) completed.delete(idx);
    }
  }
  return completed;
}

/** 同步 stages.stage 到第一个未完成阶段，清理历史标题/说明行，返回剩余未完成阶段列表。 */
export function syncStageProgress(stages, state = null) {
  if (!stages || !Array.isArray(stages.stages)) {
    return { changed: false, stage: 0, completedCount: 0, total: 0, remaining: [], firstUnfinished: null };
  }
  const normalized = normalizeStageState(stages);
  const prevStage = Number.isInteger(stages.stage) ? stages.stage : 0;
  const prevLen = stages.stages.length;
  stages.stages = normalized.stages;
  stages.stage = normalized.stage;
  const completed = completedStageIndices(stages.stages, {
    report: state?.report || '',
    checkpoint: state?.checkpoint || '',
    latest: stages.latest || '',
    baseStage: stages.stage,
  });
  let firstUnfinishedIdx = stages.stage;
  while (firstUnfinishedIdx < stages.stages.length && completed.has(firstUnfinishedIdx)) {
    firstUnfinishedIdx++;
  }
  const remaining = [];
  for (let i = stages.stage; i < stages.stages.length; i++) {
    if (!completed.has(i)) remaining.push(stages.stages[i]);
  }
  const changed = firstUnfinishedIdx !== prevStage || stages.stages.length !== prevLen;
  stages.stage = firstUnfinishedIdx;
  return {
    changed,
    stage: stages.stage,
    completedCount: completed.size,
    total: stages.stages.length,
    remaining,
    firstUnfinished: stages.stages[firstUnfinishedIdx] ?? null,
  };
}

const CRITERIA_HEADING_RE = /^#{2,3}[ \t]+(?:完成标准|做到什么算完成|验收标准|交付标准|完成条件|验收)(?:[ \t]*[（(][^）)\r\n]*[）)])?[ \t]*$/;
const CRITERIA_LABEL_RE = /^(?:完成标准|做到什么算完成|验收标准|交付标准|完成条件)[：:][ \t]*(.*)$/;
const CRITERIA_LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.、)）]|[（(]\d+[）)])[ \t]+(?:\[[ xX]\][ \t]+)?(.+)$/;
const CRITERIA_META_ONLY_RE = /^(?:结论首行|报告用|报告以|报告大白话|报告首段|改动保持精简|报告写到|无|暂无|见上|同上)/;
const CRITERIA_NEG_CLAUSE_RE = /^(?:不|不要|不用|无需|无须|禁止|不得|不做|未授权不|切勿|勿|派单方(?:来|负责)?)/;
const CRITERIA_EN_STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were', 'been', 'has', 'have', 'should', 'must', 'all', 'not', 'after', 'before']);
const CRITERIA_ZH_FRAMING_RE = /(?:验证|核验|确认|检查|确保|保证|完成|实现|支持|需要|必须|应该|要求|补齐|给出|列出|提供|记录|写明|说明|报告|以及|并且|或者|进行|达到|满足|保持|通过后|之后|以后)/g;
const CRITERIA_ZH_PARTICLE_RE = /[^一-鿿]|[的了在和与及并且对把将被由从到为是有无不已均都要能可会中里上下后前时个项条次份写做跑测看用按以]/;
const EVIDENCE_NOT_DONE_RE = /(?:未完成|尚未|暂未|还未|没完成|待完成|待办|待做|待验证|未验证|未测试|未覆盖|未通过|未过|未开始|跳过|pending|todo|not[\s_-]?done|incomplete|blocked|失败|failed)/i;

function stripNegatedClauses(text) {
  return String(text ?? '')
    .split(/[，。；、,;\n]/)
    .map(part => part.trim())
    .filter(part => part && !CRITERIA_NEG_CLAUSE_RE.test(part))
    .join(' ');
}

function cleanCriterionLine(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, '$1')
    .trim();
}

function extractBriefCriteria(brief) {
  const src = String(brief ?? '');
  if (!src.trim() || /(?:只读复核|只读审查)/.test(src)) return [];
  // 返修单自带的「原单正文」是背景材料，不作为本单完成标准。
  const cleanedBrief = src.replace(/^## 原单正文[^\r\n]*\r?\n[\s\S]*?(?=^## (?:开工前先看|允许范围|验收与报告|产物要求|预算与重试限制)\b|(?![\s\S]))/gm, '');
  const criteria = [];
  const pushCandidate = raw => {
    const item = cleanCriterionLine(raw);
    if (!item || CRITERIA_META_ONLY_RE.test(item)) return;
    if (/^(?:[-*+]\s+)?V\d+\s+[^\r\n｜|]+[｜|]owner[：:]/.test(item)) return;
    criteria.push(item);
  };
  let inFence = false;
  let mode = null; // null | 'section' | 'label-list'
  let inNonCriteriaSection = false;
  let inArtifactList = false;
  let sectionList = [];
  let sectionPlain = [];
  const flushSection = () => {
    if (mode !== 'section') return;
    if (sectionList.length) {
      for (const item of sectionList) pushCandidate(item);
    } else if (sectionPlain.length === 1 && /[；;]/.test(sectionPlain[0])) {
      for (const part of sectionPlain[0].split(/[；;]/)) pushCandidate(part);
    } else {
      for (const item of sectionPlain) pushCandidate(item);
    }
    sectionList = [];
    sectionPlain = [];
    inArtifactList = false;
    mode = null;
  };
  for (const rawLine of cleanedBrief.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^#{1,3}[ \t]+/.test(trimmed)) {
      flushSection();
      mode = null;
      if (CRITERIA_HEADING_RE.test(trimmed)) {
        mode = 'section';
        inNonCriteriaSection = false;
        inArtifactList = false;
      } else {
        inNonCriteriaSection = /^#{1,3}[ \t]+(?:授权|允许范围|验收与报告|许愿式高目标|返修说明)/.test(trimmed);
      }
      continue;
    }
    if (mode === 'section') {
      if (!trimmed || /^---+$/.test(trimmed) || /^<!--.*-->$/.test(trimmed)) {
        inArtifactList = false;
        continue;
      }
      if (/^产物清单[：:]$/.test(trimmed)) {
        inArtifactList = true;
        continue;
      }
      const listMatch = rawLine.match(CRITERIA_LIST_ITEM_RE);
      if (inArtifactList) {
        if (listMatch) continue;
        inArtifactList = false;
      }
      if (listMatch) sectionList.push(listMatch[1]);
      else sectionPlain.push(trimmed);
      continue;
    }
    if (mode === 'label-list') {
      if (!trimmed) { mode = null; continue; }
      const listMatch = rawLine.match(CRITERIA_LIST_ITEM_RE);
      if (listMatch) { pushCandidate(listMatch[1]); continue; }
      mode = null;
    }
    if (!inNonCriteriaSection) {
      const labelMatch = trimmed.match(CRITERIA_LABEL_RE);
      if (labelMatch) {
        const inline = labelMatch[1].trim();
        if (inline) {
          for (const part of inline.split(/[；;]/)) pushCandidate(part);
        } else {
          mode = 'label-list';
        }
      }
    }
  }
  flushSection();
  return [...new Set(criteria)];
}

function isAuthorizedCriterion(item, brief, grants) {
  const affirmative = stripNegatedClauses(item);
  if (!affirmative) return false;
  // 纯提交/哈希要求由 commitRequired + 既有提交哈希检查统一承接，避免未授权误拦或重复提示。
  const mentionsCommit = /(?:本地)?提交(?:一次|代码|改动|修复|并)?|提交哈希|commit\s*hash|新头\s*SHA/i.test(affirmative);
  const withoutCommit = affirmative
    .replace(/(?:整理成|保留|干净的?|本地|提交哈希|新头\s*SHA|commit\s*hash|提交(?:一次|代码|改动|修复|并)?|给出|列出|写明|报告|git|并|和|与|的|成)/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  if (mentionsCommit && withoutCommit.length < 2) return false;
  const facts = resolveGrants(brief, grants);
  if (facts) {
    if (!itemPermitted(affirmative, facts)) return false;
    if (!commitRequired(brief, facts) && mentionsCommit) return false;
  }
  return true;
}

// ---- 验收项、未完成项、阶段共用的「所需许可」标注：先标出一句话要用到哪些许可，再和 grants 比对。----
// 运行版（8ee93cf8）已按授权过滤的三类说法原样保留，保证不比运行版放宽；其余是补充识别，只认明确的推送、部署、付费动作。
const LEGACY_NEEDS = [
  ['deploy_prod', /(?:部署|发布|上线)(?:到|至)?(?:生产|线上|正式)/],
  ['deploy_test', /(?:(?:部署|发布|上线)(?:到|至)?(?:测试|预览)|已上线并回读)/],
  ['push', /(?:(?:推送|push)(?:到|至)?(?:远端|远程|分支|origin)|git\s+push)/i],
];
// 补充识别只认「把改动推上远端、部署到指定环境、实际付费」这类明确要做的动作，宁缺毋滥：认不出的按运行版处理（照催），不会误杀。
// 英文词两侧不能是字母、数字、下划线、点、斜杠或连字符，路径、标识符、构建配置（deploy/test-x.py、fleet-deploy、Release、awaiting_payment）都不算。
const EN = word => `(?<![A-Za-z0-9_./-])(?:${word})(?![A-Za-z0-9_./-])`;
// 一句话（按句号、分号、换行分）里有许可、否定、推迟、条件或交给别人做的说法时，整句不作补充识别（「可推分支开 PR，不合并」「生产发布不做」「实际付款禁止」「放行后另派」）；
// 宁可少认：少认的句子按运行版照催，不会比运行版更严。
const SENTENCE_NOT_REQUIRED = new RegExp([
  '^\\s*(?:可以?|允许|授权|准许|获准)', '(?:可以?|允许|授权|准许)\\s*(?:推|合|开\\s*PR|部署|发布|上线)',
  '不在本单', '另(?:派|行|做|外安排|起)', '由[^，。；]{0,12}(?:负责|另|安排|执行|处理|合并|部署|发布)', '交(?:回|给|由)?\\s*(?:派单方|主线程|主会话|总管)',
  '(?:放行|批准|授权|裁定|复核)(?:之)?后', '未获[^，。；]{0,12}前', '(?:需|待|等)[^，。；]{0,12}授权', '授权需', '受[^，。；]{0,12}限制',
  '不得|不许|不要|不做|不可|不能|禁止|无需|无须|暂不|切勿|不再', '不\\s*(?:合并|合入|部署|发布|上线|推送|推|付费|付款|发版|开\\s*PR)',
  '(?:没有|未|无)[^，。；]{0,10}授权', EN("do\\s+not|don't|never|without|unless|after\\s+approval"),
].join('|'), 'i');
// 「能无冲突合入 main」「可合并性」是核对能否合并，不是要合并。
const MERGEABILITY = /(?:可以?|能否?|是否)\s*(?:无冲突)?\s*地?\s*合(?:并|入)|可合并性?/g;
const PUSH_TARGET = `(?:远端|远程|origin|GitHub|github|gitlab|${EN('main|master|test|dev')}|(?:根仓|子仓)?\\s*(?:功能|同名|任务|指定|专属)?\\s*分支)`;
const NEED_PUSH = new RegExp([
  `推送(?:到|至)?\\s*(?:代码|改动|提交)?\\s*(?:到|至)?\\s*${PUSH_TARGET}`, '(?:提交|代码|改动|commit)\\s*(?:并|后|和|与)?\\s*推送', '已推送',
  '推送并\\s*(?:给出|附|创建|开|回读|核)', `推(?:到|至)?\\s*${PUSH_TARGET}`,
  EN('git\\s+push|push(?:ed|es|ing)?\\s+(?:the\\s+)?(?:branch|commits?|changes|code|to)'), '上传(?:到|至)\\s*(?:GitHub|github|远端|远程|origin)',
  `(?:创建|新建|开|提|发起|打开|给出|附上?|贴出?)\\s*(?:一个\\s*)?(?:草稿\\s*)?(?:${EN('PR|pull\\s*request')}|合并请求|变更请求)`, `${EN('PR')}\\s*(?:链接|地址)`,
  `合(?:并|入)(?:到|进|入|至)?\\s*(?:测试分支|环境分支|生产分支|${EN('test|master|main')})`, '删(?:除|掉)?\\s*(?:远端|远程)\\s*分支',
].join('|'), 'i');
// 部署只认带目标环境的说法；部署到 Mini、本机这类本地运行版切换不算环境部署，「核对 TEST 自动部署」「TEST 部署已停止」这类核对状态的也不算。
const DEPLOY_VERB = `(?<![没未不别勿无])(?:部署|发布|上线|发版|${EN('deploy(?:ed|ing)?')})`;
const DEPLOY_NOUNS = '(?![^，。；\\n]{0,6}?(?:脚本|配置|文档|说明|方案|模板|工具|步骤|清单|规范|记录|建议|注意事项|方式|日期|计划|窗口|流程|策略|时间))';
const PROD_ENV = `(?:生产|线上|正式|${EN('prod|production|live')})`;
const NEED_PROD_DEPLOY = new RegExp([
  `${DEPLOY_VERB}\\s*(?:到|至|进)\\s*${PROD_ENV}`, `(?<![没未不别勿无])(?:部署|发布)\\s*(?:生产|线上)`,
  `${PROD_ENV}\\s*(?:环境)?\\s*(?:部署|发布|上线|发版)${DEPLOY_NOUNS}`, EN('deploy(?:ed|ing)?\\s+to\\s+(?:prod|production|live)|(?:prod|production)\\s+deploy(?:ment)?'),
].join('|'), 'i');
const NEED_TEST_DEPLOY = new RegExp([
  `${DEPLOY_VERB}\\s*(?:到|至|进|在)?\\s*(?:${EN('TEST|test|staging|preview|alpha|qa')}|测试|预览|预发)`,
  EN('deploy(?:ed|ing)?\\s+to\\s+(?:test|staging|preview)'),
].join('|'), 'i');
const NEED_PAID = new RegExp(['付费(?:验证|测试|调用|操作|购买|开通)', '(?:完成|进行|执行|发起|实际|真实)\\s*(?:付费|付款|支付|购买|充值|订阅|扣费)', '真实扣费',
  EN('paid\\s+(?:run|call|test|verification)')].join('|'), 'i');

/** 一句要求（验收项、未完成项、阶段）需要的许可：push、deploy_test、deploy_prod、paid（字段名与 grants 一致）。
 * 运行版的三类说法照旧识别（不比运行版放宽）；补充识别逐句进行，含许可、否定、推迟、条件、交给别人做的句子跳过。 */
export function requiredPermissions(text) {
  const affirmative = stripNegatedClauses(String(text ?? ''));
  const needs = new Set(LEGACY_NEEDS.filter(([, pattern]) => pattern.test(affirmative)).map(([need]) => need));
  for (const sentence of String(text ?? '').split(/[。；;\n]/)) {
    if (!sentence.trim() || SENTENCE_NOT_REQUIRED.test(sentence)) continue;
    if (NEED_PUSH.test(sentence.replace(MERGEABILITY, ' '))) needs.add('push');
    if (NEED_PROD_DEPLOY.test(sentence)) needs.add('deploy_prod');
    else if (NEED_TEST_DEPLOY.test(sentence)) needs.add('deploy_test');
    if (NEED_PAID.test(sentence)) needs.add('paid');
  }
  if (needs.has('deploy_prod')) needs.delete('deploy_test');
  return ['push', 'deploy_test', 'deploy_prod', 'paid'].filter(need => needs.has(need));
}

/** grants 是否覆盖这句要求所需的全部许可；facts 为空（无授权段的手写提示词）时不过滤。 */
export function itemPermitted(text, facts) {
  if (!facts) return true;
  return requiredPermissions(text).every(need => Boolean(facts[need]));
}

function positiveReportEvidence(report) {
  const kept = [];
  let inUnfinished = false;
  for (const rawLine of String(report ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}[ \t]+/.test(line)) {
      const heading = line.replace(/^#{1,6}[ \t]+/, '').trim();
      inUnfinished = /^(?:未完成|剩余目标|待办|待完成|阻塞|缺口)/.test(heading);
      continue;
    }
    if (inUnfinished) continue;
    if (/^(?:[-*+][ \t]+)?受阻[：:]/.test(line)) continue;
    if (/^(?:[-*+]|\d+[.、)）])[ \t]+\[[ \t]\][ \t]+/.test(line)) continue;
    const body = line
      .replace(/^(?:[-*+]|\d+[.、)）])[ \t]+(?:\[[xX]\][ \t]+)?/, '')
      .replace(/^(?:\*\*|__)?(?:部分完成|未完成|完成)(?:\*\*|__)?[：:，,\s]*/, '');
    for (const rawClause of body.split(/[。；;，,]/)) {
      const clause = rawClause.trim();
      if (!clause) continue;
      const normalized = clause.replace(/(?:0\s*failed|0\s*个?失败|无失败|未失败|没有失败|不失败)/gi, '');
      if (EVIDENCE_NOT_DONE_RE.test(normalized)) continue;
      kept.push(clause);
    }
  }
  return kept.join('\n').toLowerCase();
}

function criterionTokens(item) {
  const affirmative = stripNegatedClauses(item);
  const tokens = new Set();
  for (const m of affirmative.matchAll(/[a-z0-9][a-z0-9._/-]*/gi)) {
    const word = m[0].toLowerCase();
    if (word.length >= 2 && !CRITERIA_EN_STOP.has(word)) tokens.add(word);
  }
  const addZhBigrams = text => {
    for (const seg of text.split(CRITERIA_ZH_PARTICLE_RE)) {
      if (seg.length < 2) continue;
      for (let i = 0; i <= seg.length - 2; i++) tokens.add(seg.slice(i, i + 2));
    }
  };
  addZhBigrams(affirmative.replace(CRITERIA_ZH_FRAMING_RE, ' '));
  if (!tokens.size) addZhBigrams(affirmative);
  return [...tokens];
}

function criterionCovered(item, evidenceText) {
  if (!evidenceText) return false;
  const tokens = criterionTokens(item);
  if (!tokens.length) return true;
  let matched = 0;
  for (const token of tokens) {
    if (evidenceText.includes(token)) matched++;
  }
  return matched >= Math.ceil(tokens.length * 0.55);
}

/** 逐条核对 brief 完成标准与报告中的正向凭据，返回仍缺凭据且已授权、未受阻的项。 */
export function unmetBriefCriteria(brief, report = '', grants = undefined) {
  const facts = resolveGrants(brief, grants);
  const criteria = extractBriefCriteria(brief).filter(item => isAuthorizedCriterion(item, brief, facts));
  if (!criteria.length) return [];
  const evidence = positiveReportEvidence(report);
  const unmet = criteria.filter(item => !criterionCovered(item, evidence));
  return unblockedItems(unmet, report);
}

// 只从明确列出的剩余项判断，缺少说明的「部分完成」仍需续做。
export function remainingWork(state, facts, brief = '') {
  const report = String(state.report || '');
  const lines = [...report.matchAll(/^## (?:未完成|剩余(?:项|目标|工作)?|待办|没做什么)[^\r\n]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)]
    .flatMap(match => match[1].split(/\r?\n/));
  if (state.conclusion?.startsWith('部分完成')) {
    for (const match of report.matchAll(/^(?:[-*] *)?\**(?:没做什么|剩余(?:项|工作)?|未完成|尚缺)\**[：:。]\**[ \t]*([^\n]+)/gm)) lines.push(match[1]);
    if (!lines.some(line => line.trim())) {
      const tail = state.conclusion.replace(/^部分完成[。：:， ]*/, '');
      lines.push(tail.match(/(?:剩余|只剩|尚余|仅剩)[：: ]*(.+)/)?.[1] ||
        tail.split('。').find(line => /授权(?:范围)?之?外|等待|等派单方|未获授权/.test(line)) || '');
    }
  }
  const items = lines.flatMap(line => line.split(/[；;。]/))
    .map(line => line.replace(/^\s*(?:[-*]|\d+[.、])\s*/, '').trim())
    .filter(line => line && !/^受阻[：:]|^(?:无|暂无)$/.test(line));
  const permitted = items.filter(item => {
    if (!state.conclusion?.startsWith('部分完成')) return itemPermitted(item, facts);
    if (/^(?:全部|均|都)?(?:在)?(?:本单)?授权(?:范围)?之?外|(?:均|都)(?:在)?(?:本单)?授权(?:范围)?之?外/.test(item)) return false;
    // 明确禁止触碰的对象可能以顿号列在同一条剩余项里。
    const excluded = [...brief.matchAll(/(?:不碰|不动|禁止改动|不得修改)([^。；，\n]+)/g)].map(m => m[1]);
    return item.split(/、|以及|并且|，|,|或改动|和/).some(raw => {
      const part = raw.trim();
      if (part.length >= 2 && excluded.some(list => list.includes(part) || (part === '任务' && list.includes('跑的单')))) return false;
      if (!part || /授权(?:范围)?之?外|超出(?:本单)?授权|不在(?:本单)?授权|未获授权|另需授权|需另行授权|(?:等待?|待|交给|交由)(?:用户|他人|别人|对方|上游|下游|派单方|其他人|维护者|管理员|发布方|复核人)/.test(part)) return false;
      if (/^不(?:自动|会|做|支持)|时不自动/.test(part)) return false;
      if (facts && !facts.deploy_test && /^(?:未|尚未|待)?(?:合入|合并|部署|上线|安装服务|装服务)/.test(part)) return false;
      if (facts && !facts.push && /^(?:未|尚未|待)?(?:推送|开\s*PR)/i.test(part)) return false;
      return itemPermitted(part, facts);
    });
  });
  return { items, permitted };
}

/** options.criteria=false：只用 brief 与 grants 判许可，不核对 brief 验收项（具名验收路径由验收表承接）。 */
export function reportContinuation(state, stages = null, brief = '', grants = undefined, { criteria = true } = {}) {
  if (state.yield || state.acceptance?.pending === 'handoff') return [];
  const missing = [];
  const unmetCriteria = brief && criteria ? unmetBriefCriteria(brief, state.report, grants) : [];
  if (/^(?:未完成|部分完成)/.test(state.conclusion || '')) {
    const blockers = reportBlockers(state.report);
    const { items, permitted: permittedItems } = remainingWork(state, resolveGrants(brief, grants), brief);
    if (!blockers.length) {
      if (!unmetCriteria.length && (!items.length || permittedItems.length)) missing.push('完成报告中未完成的任务');
    } else {
      missing.push(...unblockedItems(permittedItems, state.report).map(item => `完成未完成项：${item}`));
    }
  }
  if (unmetCriteria.length) {
    missing.push(...unmetCriteria.map(item => `完成验收项：${item}`));
  }
  if (Array.isArray(stages?.stages) && Number.isInteger(stages.stage)) {
    const normalized = normalizeStageState(stages);
    if (normalized.stage < normalized.stages.length) {
      const completed = completedStageIndices(normalized.stages, {
        report: state.report || '',
        checkpoint: state.checkpoint || '',
        latest: normalized.latest || '',
        baseStage: normalized.stage,
      });
      const remaining = [];
      const stageFacts = brief ? resolveGrants(brief, grants) : null;
      for (let i = normalized.stage; i < normalized.stages.length; i++) {
        if (!completed.has(i) && itemPermitted(normalized.stages[i], stageFacts)) remaining.push(normalized.stages[i]);
      }
      if (remaining.length) {
        missing.push(...unblockedItems(remaining, state.report).map(stage => `完成阶段：${stage}`));
      }
    }
  }
  return [...new Set(missing)];
}

/** 第一层只检查报告结构及 brief 明确要求的交付凭据，不以“完成”二字代替证据。 */
export function continuationRules(state, brief, cwd = process.cwd(), initial = null, gitRunner = null, grants = undefined) {
  if (state.conclusion.startsWith('失败') || state.yield) return [];
  const facts = resolveGrants(brief, grants);
  const missing = [];
  missing.push(...reportContinuation(state, null, brief, facts));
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
  const needsCommit = commitRequired(brief, facts);
  const action = brief.match(/^动作[ \t]*[:：][ \t]*(.*)$/m)?.[1];
  const needsImplementation = facts && !facts.legacy && Array.isArray(facts.actions)
    ? (!facts.actions.length || facts.actions.includes('改代码'))
    : action === undefined || action.split('/').some(item => item.replace(/[（(].*?[）)]/g, '').trim() === '改代码');
  const needsReadback = requirements.some(clause => /读回结果|回读结果/.test(clause) && !/不(?:要|用|需|必)?(?:读回|回读)|无需(?:读回|回读)|无须(?:读回|回读)|禁止(?:读回|回读)/.test(clause));
  if (needsCommit && needsImplementation && initial && /^(?:部分完成|未完成)/.test(state.conclusion) && state.head === initial.head && !hasCarriedCommit(brief, state.report, cwd, gitRunner) && !(gitRunner ? false : hasReportedRemoteCommit(brief, state.report, facts))) missing.push('缺少实现改动和提交');
  if (needsCommit && !/\b[0-9a-f]{7,40}\b/i.test(state.report)) missing.push('补齐 brief 要求的提交哈希');
  if (needsReadback && !/(?:读回|回读)[^\n]*(?:通过|成功|一致|正常|published|HTTP\s*200|结果[：:]\s*\S)/i.test(state.report)) missing.push('补齐 brief 要求的实际读回结果');
  return [...new Set(missing)];
}

/** JEV 只判断明确缺失的硬性产物；不因证据可补充或置信度低续做。 */
export async function judgeContinuation({ brief, report, finalReply, judge, yield: yielded, grants = undefined }) {
  if (yielded) return { decision: 'done', reason: '显式 yield，不自动续做' };
  const commitAsked = commitRequired(brief, resolveGrants(brief, grants));
  const questions = { deliverable: {
    type: 'choice',
    instructions: '提交哈希仅在授权含 local-commit、deploy-test 或 deploy-prod 且正文明确要求提交时适用。仅当明确缺少 brief 要求的文件、报告必需节、提交哈希或读回结果时选对应项；覆盖未穷尽、可补证、未确认或只是部分完成都选 done。无法确定也选 done。',
    criteria: { done: '没有明确缺失的硬性产物', file: '缺少 brief 要求的文件', section: '缺少报告必需节', ...(commitAsked ? { commit: '缺少已授权且明确要求的提交哈希' } : {}), readback: '缺少要求的读回结果' },
  } };
  try {
    const payload = JSON.parse(redactEvidence({ state: { brief, report, finalReply }, questions }));
    const result = await judge(payload);
    const answer = result.answers?.deliverable;
    if (result.ok && answer?.choice === 'commit' && !commitAsked) return { decision: 'done', confidence: answer.confidence };
    if (!result.ok || !Object.hasOwn(questions.deliverable.criteria, answer?.choice) || !Number.isFinite(answer?.confidence))
      return { decision: 'skip', confidence: null, reason: 'JEV 不可用或返回不完整' };
    if (answer.confidence < 0.55 || answer.choice === 'done') return { decision: 'done', confidence: answer.confidence };
    return { decision: 'continue', confidence: answer.confidence, missing: [questions.deliverable.criteria[answer.choice]] };
  } catch {
    return { decision: 'skip', confidence: null, reason: 'JEV 不可用或调用失败' };
  }
}
