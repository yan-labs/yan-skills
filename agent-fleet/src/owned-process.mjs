// Explicitly registered descendants only. Never select processes by name.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runsDir } from './progress.mjs';
import { collectDescendantPids, readPidPpidTable, processCommand } from './pid.mjs';

// Shared GUI applications and simulator services can host other tasks' resources.
const sharedApplication = /(?:^|[\/ ])(?:Simulator|CoreSimulatorService|Google Chrome|Chromium|Safari|Firefox)(?:$|[\/ ])/i;
const validRun = run => /^[\w-]+$/.test(run || '') && run !== '.' && run !== '..';
const folder = run => {
  if (!validRun(run)) throw new Error('无效任务编号');
  return join(runsDir(), `${run}.owned-processes`);
};
function identity(pid) {
  try {
    // comm excludes command arguments and environment, which may contain secrets.
    const value = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,comm='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!value) return null;
    const birth = execFileSync('python3', [fileURLToPath(new URL('./process-birth.py', import.meta.url)), String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return birth ? JSON.stringify([birth, value]) : null;
  } catch { return null; }
}
function activeWorker(run) {
  folder(run);
  const rec = JSON.parse(readFileSync(join(runsDir(), `${run}.json`), 'utf8'));
  if (!rec.detach || rec.runId !== run || rec.finishedAt || !rec.childPid || !rec.childCommand || processCommand(rec.childPid, { fresh: true }) !== rec.childCommand) throw new Error('任务不在运行或无法确认执行进程身份');
  return rec;
}
export function registerListedResource(run, type, name) {
  const dir = folder(run);
  activeWorker(run);
  if (type === 'browser' ? !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name || '')
    : type === 'simulator' ? !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(name || '') : true) throw new Error('浏览器会话名或模拟器 UUID 无效');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(`${type}:${name}`).digest('hex');
  try { writeFileSync(join(dir, `resource-${key}.json`), JSON.stringify({ type, name }) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return { type, name, registered: true, cleanup: 'list-only' };
}
export function registerOwnedProcess(run, pid) {
  const dir = folder(run);
  pid = Number(pid);
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('无效 PID');
  const rec = activeWorker(run);
  const descendants = collectDescendantPids(rec.childPid, readPidPpidTable());
  if (!descendants.includes(pid)) throw new Error('PID 不属于本任务执行进程的子孙');
  if (processCommand(rec.childPid, { fresh: true }) !== rec.childCommand) throw new Error('执行进程身份已变化');
  const observed = identity(pid);
  if (!observed) throw new Error('无法核对进程身份');
  if (sharedApplication.test(observed)) throw new Error('共享浏览器或模拟器进程不可登记');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, identity: observed }) + '\n', { flag: 'wx', mode: 0o600 });
  return { pid, registered: true };
}
export async function cleanupOwnedProcesses(run) {
  const dir = folder(run);
  let files;
  try { files = readdirSync(dir).filter(name => /^\d+\.json$/.test(name) || /^resource-[a-f0-9]{64}\.json$/.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const notes = [];
  for (const file of files) {
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, file), 'utf8')); }
    catch { notes.push(`跳过进程登记 ${file}：记录无法读取`); continue; }
    if (file.startsWith('resource-')) {
      if ((entry.type === 'browser' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(entry.name || '')) || (entry.type === 'simulator' && /^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(entry.name || '')))
        notes.push(`${entry.type === 'browser' ? '浏览器会话' : '模拟器'} ${entry.name}：仅登记，未关闭`);
      else notes.push(`跳过资源登记 ${file}：记录无效`);
      continue;
    }
    if (!Number.isSafeInteger(entry.pid) || `${entry.pid}.json` !== file || typeof entry.identity !== 'string' || !entry.identity) {
      notes.push(`跳过进程登记 ${file}：身份无效`); continue;
    }
    if (sharedApplication.test(entry.identity)) { notes.push(`跳过进程 ${entry.pid}：共享浏览器或模拟器`); continue; }
    const current = identity(entry.pid);
    if (!current) {
      try { process.kill(entry.pid, 0); notes.push(`跳过进程 ${entry.pid}：无法核对身份`); }
      catch (error) { if (error.code !== 'ESRCH') notes.push(`跳过进程 ${entry.pid}：无法核对身份`); }
      continue;
    }
    if (current !== entry.identity) { notes.push(`跳过进程 ${entry.pid}：身份已变化`); continue; }
    try {
      process.kill(entry.pid, 'SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 250));
      const after = identity(entry.pid);
      if (after === entry.identity) notes.push(`跳过进程 ${entry.pid}：发送终止信号后仍在运行`);
      else if (!after) {
        try { process.kill(entry.pid, 0); notes.push(`跳过进程 ${entry.pid}：无法确认已退出`); }
        catch (error) { if (error.code !== 'ESRCH') notes.push(`跳过进程 ${entry.pid}：无法确认已退出`); }
      }
    } catch (error) { if (error.code !== 'ESRCH') notes.push(`跳过进程 ${entry.pid}：无法停止`); }
  }
  return notes;
}
