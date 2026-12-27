import { executorEnv } from './env.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { attachArtifacts, fillReport, inspectGit, redactEvidence, snapshotGit } from './brief.mjs';
import { acknowledgeMail, watchInbox } from './inbox.mjs';
import { processCommand, writePidRecord } from './pid.mjs';
import { runsDir } from './progress.mjs';

const model = 'gemini-app:carbon';
const source = fileURLToPath(new URL('.', import.meta.url));
const dock = join(homedir(), '.local/bin/gemini-app-run');
const cidPattern = /^sidebar\.conversation\.c_[a-z0-9]+$/i;

export function checkDesktopFlags(flags) {
  if (flags.model !== undefined && flags.model !== 'carbon') throw new Error('桌面版只接受 --model carbon。');
  if (!flags.cwd || !flags.report || flags.attach || flags['resume-session'] ||
      ['low', 'high', 'xhigh', 'max'].some(key => flags[key])) {
    throw new Error('桌面版需要 --cwd、--report 和后台监督，不支持思考档位或恢复终态对话。');
  }
}

// Only structured responses cross the process boundary. Never log AX content,
// subprocess argv (which may include paths), or the user's other conversations.
function invoke(file, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd, env: executorEnv(), timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, out, stderr) => {
      if (err) {
        const reason = stderr.match(/^Gemini: [^\r\n]+/m)?.[0];
        reject(new Error(reason || `Gemini 桌面检查失败（${basename(file)}，${err.code ?? err.signal}）`));
        return;
      }
      try { resolve(JSON.parse(out)); } catch { reject(new Error('桌面助手未返回有效结果。')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ? JSON.stringify(input) : '');
  });
}
const desktop = {
  parent: join(homedir(), 'PROJECT/kcsx/macmini'),
  ax: req => invoke('/usr/bin/swift', [join(source, 'gemini-app.swift')], req),
  gate: () => invoke('python3', ['-c', "import order; order.gate('gemini-app'); print('true')"], null, source),
  mount: cwd => invoke(dock, ['resolve-mount', '--dir', cwd, '--json']),
};

// The supervisor owns this detached checkout, including when the worker fails.
// Never adopt an existing path, delete a branch or force-remove local changes.
export function prepareDesktopSnapshot(flags, parent = desktop.parent) {
  const repo = flags['desktop-source'], sha = flags['desktop-revision'];
  if (!repo && !sha) return;
  const cwd = resolve(flags.cwd);
  const root = join(realpathSync(parent), '.gemini-worktrees');
  if (!repo || !/^[0-9a-f]{40}$/.test(sha) || dirname(dirname(cwd)) !== root || existsSync(cwd)) {
    throw new Error('只读工作树路径或版本不符，未投递。');
  }
  for (const path of [root, dirname(cwd)]) {
    if (!existsSync(path)) mkdirSync(path);
    if (realpathSync(path) !== path) throw new Error('只读工作树目录不能是符号链接。');
  }
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const verify = () => {
    if (realpathSync(cwd) !== cwd || git(cwd, 'rev-parse', 'HEAD') !== sha ||
        git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD' ||
        git(cwd, 'status', '--porcelain', '--ignored')) {
      throw new Error('只读工作树版本或内容已改变，保留现场。');
    }
  };
  git(repo, 'worktree', 'add', '--detach', cwd, sha);
  verify();
  return () => {
    verify();
    git(repo, 'worktree', 'remove', cwd);
  };
}

export function verifyMount(cwd, info, parent = desktop.parent) {
  // Never fall back to a broader personal folder or a nested project bookmark.
  if (!info.ok || !info.mount_dir || !info.connected_folders?.includes(parent)) throw new Error('工作区未关联 Gemini 的 macmini 目录。');
  const mount = realpathSync(parent);
  const path = relative(mount, realpathSync(cwd));
  if (path === '..' || path.startsWith('..' + sep)) {
    throw new Error('任务目录不在 Gemini 已关联的 macmini 下。请通过 fleet-go 为任务准备工作树。');
  }
  if (info.connected_folders.filter(p => basename(p) === basename(mount)).length !== 1) {
    throw new Error('Gemini 已关联多个同名 macmini 目录，无法核对选中的目录。');
  }
  return mount;
}

export async function dispatchTurn(task, prompt, driver = desktop) {
  await driver.gate();
  const selected = await driver.ax({ ...task, action: 'select' });
  // GeminiDock read-model also matches sidebar titles containing 'pro'.
  const read = await driver.ax({ ...task, action: 'read' });
  if (selected.model !== 'Carbon，选择模型' || read.model !== selected.model) {
    throw new Error('未确认 Carbon，未投递。');
  }
  const sent = await driver.ax({ ...task, action: 'send', prompt });
  if (!cidPattern.test(sent.cid) || (task.cid && sent.cid !== task.cid) || sent.model !== 'carbon') {
    throw new Error('未确认新对话编号或模型，禁止重发。');
  }
  return sent.cid;
}

export function answer(text, stamp) {
  const start = text.indexOf(stamp + ' START');
  const end = text.indexOf(stamp + ' END', start + stamp.length + 6);
  if (start < 0 || end < 0) throw new Error('没有收到本轮完整回答，未判成功。');
  const body = text.slice(start + stamp.length + 6, end).trim();
  if (!body) throw new Error('本轮报告为空。');
  // AX exposes rendered Markdown. Restore the machine-readable heading
  // when Gemini has rendered away the leading hashes.
  return redactEvidence(body.replace(/^结论(?=\r?\n)/, '## 结论').replace(/^\uFFFC/gm, ''));
}

export async function runDesktop({ prompt, cwd, reportPath }, driver = desktop) {
  const runId = process.env.FLEET_DETACHED_RUN_ID;
  if (!runId || !process.send) throw new Error('Gemini 桌面任务必须由 fleet 监督执行。');
  if (existsSync(reportPath)) throw new Error('报告路径已存在，未投递桌面任务。');
  const started = Date.now(), before = snapshotGit(cwd);
  const logPath = join(runsDir(), runId + '.log');
  const log = note => appendFileSync(logPath, '[gemini-app] ' + note + '\n');
  const task = { marker: 'Fleet-' + randomUUID(), cid: null };
  const record = finished => writePidRecord(runId, { pid: process.pid, command: processCommand(process.pid),
    startedAt: new Date(started).toISOString(), model, route: model, cwd, logPath, finished, sessionId: task.cid, resumeBlocked: true });
  let stopped = false, error, result, turn = 0;
  const pending = [];
  record(false);
  const inbox = watchInbox(runId, entry => {
    if (entry.type === 'say') pending.push(entry);
    if (entry.type === 'stop') stopped = true;
  }, { onMail: entry => pending.push(entry) });
  try {
    task.mount = verifyMount(cwd, await driver.mount(cwd), driver.parent);
    let instructions = prompt, batch = [];
    do {
      if (stopped) throw new Error('任务已停止。');
      const stamp = task.marker + '-' + (++turn);
      const text = [task.marker + '。工作目录限定为 ' + realpathSync(cwd) + '，不得访问同级项目。',
        instructions, '报告由 fleet 从本轮回复保存，不写报告文件。请以纯文本回复，第一行和末行分别原样写',
        stamp + ' START', stamp + ' END', '两行之间写完整报告，首行写「## 结论」，下一行用完成、部分完成、受阻或需裁定开头。'].join('\n');
      log('正在核对任务模式、工作目录和 Carbon');
      task.cid = await dispatchTurn(task, text, driver);
      process.send({ desktopReceipt: { ...task, turn } });
      record(false);
      for (const entry of batch) if (entry.messageId) acknowledgeMail(entry.messageId, runId);
      log(`第 ${turn} 轮已选择并回读 Carbon，已投递至 ${task.cid}`);
      let response, waiting = false;
      do {
        if (stopped) throw new Error('任务已停止。');
        response = await driver.ax({ ...task, action: 'observe' });
        if (Boolean(response.unavailable) !== waiting) {
          waiting = Boolean(response.unavailable);
          process.send({ desktopWaiting: waiting });
          log(waiting ? '本单对话暂不可读，保留席位等待恢复' : '本单编号和首条标记已重新核实');
        }
        if (waiting || response.busy) await delay(2000);
      } while (waiting || response.busy);
      result = answer(response.text, stamp);
      inbox.pump({ forceMail: true });
      batch = pending.splice(0);
      instructions = batch.map(entry => entry.text).join('\n');
    } while (instructions && !stopped);
  } catch (err) {
    error = redactEvidence(err.message);
    if (result) error += '\n\n上轮已回收的报告（本次续做未完成）\n' + result;
  } finally {
    inbox.stop();
    record(true);
  }
  const output = attachArtifacts({ model, cwd, reportPath, prompt, result: error ? undefined : result, error,
    stopped, ok: !error && !stopped, durationMs: Date.now() - started }, logPath, inspectGit(cwd, before));
  if (!fillReport(reportPath, output.resultPath)) throw new Error('本单报告无法回收，保留原文件。');
  return output;
}

export async function cleanupDesktop(rec, driver = desktop) {
  const receipt = rec.desktopReceipt;
  if (rec.model !== model || !receipt) return;
  if (!['done', 'failed', 'blocked', 'stopped'].includes(rec.status) || !rec.finishedAt ||
      !cidPattern.test(receipt.cid) || !/^Fleet-[a-f0-9-]{36}$/.test(receipt.marker) ||
      !rec.reportPath || !existsSync(rec.reportPath) || !readFileSync(rec.reportPath, 'utf8').trim()) {
    throw new Error('终态、对话归属或报告未确认，未删除。');
  }
  // The selection may also change between collecting the report and cleanup.
  let response;
  do {
    response = await driver.ax({ ...receipt, action: 'delete' });
    if (response.unavailable) await delay(2000);
  } while (response.unavailable);
  if (response.absent !== receipt.cid) throw new Error('删除后未能确认侧栏已移除对应编号。');
  return response.absent;
}
