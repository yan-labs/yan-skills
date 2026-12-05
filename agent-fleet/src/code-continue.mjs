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
export const NO_PROGRESS_STOP = '连续两次续做无进展；无进展停续做，交派单方裁定';

/** 把 park 的 --until 条件脱敏为类型标记，绝不带参数或凭据。 */
export function parkWaitReason(until) {
  const raw = String(until || '').trim();
  if (!raw) return 'park';
  if (raw === 'reply') return 'park:reply';
  const kind = raw.split(':', 1)[0].toLowerCase();
  if (['file', 'run', 'job', 'after', 'at', 'cmd', 'gh-run', 'gh-pr', 'deploy', 'land', 'lock', 'all', 'any'].includes(kind)) {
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
/** 各工作仓的状态。每个仓一份指纹（HEAD、状态、已跟踪文件的差异、未跟踪文件的大小与修改时间），
 * 外加「本单开工以来这里有没有动过」：首次见到的仓没有上一份指纹可比，只凭这一项判断，
 * 只读进去看一眼的旧仓不算进展。 */
export function workRootsState(roots = [], since = 0) {
  const state = {};
  for (const root of [...new Set(roots)].filter(Boolean).sort()) {
    const git = args => {
      try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
      catch { return ''; }
    };
    const stamp = file => { try { const s = statSync(resolve(root, file)); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } };
    const status = git(['status', '--porcelain=v1', '-z']);
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).slice(0, 2000);
    const hash = createHash('sha256').update(git(['rev-parse', 'HEAD'])).update('\0').update(status).update('\0').update(git(['diff', 'HEAD'])).update('\0');
    let active = false;
    for (const file of untracked) {
      const s = stamp(file);
      hash.update(file).update('\0').update(s ? `${s.size}:${s.mtimeMs}` : 'gone').update('\0');
      if (s && s.mtimeMs > since) active = true;
    }
    if (!active) {
      // 提交、切分支都会写 HEAD 的 reflog；已跟踪文件的改动看文件自己的修改时间。
      const reflog = stamp(git(['rev-parse', '--git-path', 'logs/HEAD']).trim());
      active = Boolean(reflog && reflog.mtimeMs > since) ||
        status.split('\0').filter(Boolean).slice(0, 2000).some(entry => { const s = stamp(entry.slice(3)); return s && s.mtimeMs > since; });
    }
    state[root] = { fingerprint: hash.digest('hex'), active };
  }
  return state;
}

/** 本单经 fleet push-head 推送后留下的回执数（runs 目录下 <runId>.push-*.json）。 */
export function pushReceiptCount(runsDirectory, runId) {
  if (!runsDirectory || !runId) return 0;
  try { return readdirSync(runsDirectory).filter(name => name.startsWith(runId + '.push-') && name.endsWith('.json')).length; }
  catch { return 0; }
}

/** 命令文本里 `cd <绝对路径>` 与 `git -C <绝对路径>` 指向的目录：执行者常在任务目录下发命令、再 cd 进自己的 worktree 干活。 */
export function commandDirs(command) {
  if (typeof command !== 'string') return [];
  const dirs = new Set();
  for (const match of command.matchAll(/(?:^|[\s;&|("'])(?:cd|git\s+-C)\s+(["']?)(\/[^\s"';&|)\\]+)\1/g)) dirs.add(match[2]);
  return [...dirs].slice(0, 8);
}

const ACTION_COMMAND = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:git\s+(?:-[Cc]\s+\S+\s+)*push|fleet\s+push-head|gh\s+pr\s+(?:create|ready|edit|merge))(?=\s|$)/;

/** 成功执行的推送与 PR 类命令是实打实的交付动作，按命令加输出去重后计为进展证据。
 * 只认真正被执行的命令：拆成一条条简单命令后，必须以 git push、fleet push-head、gh pr 开头；
 * `echo git push`、`grep "gh pr create"` 这类只是把字样打印或搜索出来的不算。 */
export function actionId(item) {
  const command = item?.command;
  const output = item?.aggregatedOutput ?? item?.aggregated_output ?? '';
  if ((item?.exitCode ?? item?.exit_code) !== 0 || typeof command !== 'string') return null;
  const shell = command.trim().match(/^\S*sh\s+-l?c\s+(["'])([\s\S]*)\1$/);
  const script = shell ? shell[2] : command;
  if (!script.split(/\s*(?:;|&&|\|\||\||\n)\s*/).some(part => ACTION_COMMAND.test(part.trim()))) return null;
  return createHash('sha256').update(JSON.stringify(['action', command, String(output)])).digest('hex');
}

/** 读取回合结束时的实际状态；文件内容指纹能识别同一脏文件再次修改。
 * extra.roots 是本单命令实际进过的其他 git 仓，extra.since 是本单开工时刻（毫秒），extra.runsDir 与 extra.runId 用来数推送回执。 */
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
    roots: workRootsState(extra.roots, extra.since ?? 0), receipts: pushReceiptCount(extra.runsDir, extra.runId) };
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
  // 两边都有的仓比指纹；这一轮才见到的仓没有基线可比，只看开工以来它有没有被动过。
  const rootsBefore = before.roots && typeof before.roots === 'object' ? before.roots : {};
  const rootsAfter = after.roots && typeof after.roots === 'object' ? after.roots : {};
  const workRoots = Object.entries(rootsAfter).some(([root, now]) => root in rootsBefore ? rootsBefore[root].fingerprint !== now.fingerprint : now.active);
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
  if (!auth.some(sentence => /(?:^|[，,：:（(])\s*允许在本地(?:授权)?分支提交|发布全流程(?:授权)?|^授权块：[ \t]*(?:local-commit|deploy-test|deploy-prod)\b|`(?:local-commit|deploy-test|deploy-prod)`/m.test(sentence))) return false;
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
      for (let i = normalized.stage; i < normalized.stages.length; i++) {
        if (!completed.has(i)) remaining.push(normalized.stages[i]);
      }
      if (remaining.length) {
        missing.push(...unblockedItems(remaining, state.report).map(stage => `完成阶段：${stage}`));
      }
    }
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
    instructions: '提交哈希仅在授权含 local-commit、deploy-test 或 deploy-prod 且正文明确要求提交时适用。仅当明确缺少 brief 要求的文件、报告必需节、提交哈希或读回结果时选对应项；覆盖未穷尽、可补证、未确认或只是部分完成都选 done。无法确定也选 done。',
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
