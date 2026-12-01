/**
 * 诊断 OpenCLI dedicated 专用窗口残留的空白窗口。
 * 依赖：Google Chrome 已开、OpenCLI 2.0.3+（`browser sessions` + `browser chrome call windows.getAll`）。
 * 只读不关窗口。
 * 验证日期：2026-12-02。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const unwrap = (stdout) => {
  const parsed = JSON.parse(stdout);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.ok === 'boolean') {
    if (!parsed.ok) throw new Error(parsed.error?.message || 'opencli command failed');
    return parsed.data;
  }
  return parsed;
};

const { stdout: sessionsOut } = await run('opencli', ['browser', 'sessions']);
const sessions = unwrap(sessionsOut) || [];
const heldWindowIds = new Set(sessions.map(s => s.windowId).filter(id => id != null));

const { stdout: windowsOut } = await run('opencli', ['browser', 'chrome', 'call', 'windows.getAll', '[{"populate":true}]']);
const chromeWindows = unwrap(windowsOut) || [];

const blankWindows = [];
for (const win of chromeWindows) {
  const urls = (win.tabs || []).map(tab => tab.url || '');
  if (!urls.length) continue;
  if (!urls.every(url => url === 'about:blank' || url.startsWith('about:blank#opencli-dedicated='))) continue;
  const marker = urls.find(url => url.startsWith('about:blank#opencli-dedicated='));
  const slot = marker?.slice('about:blank#opencli-dedicated='.length) ?? null;
  const category = heldWindowIds.has(win.id) ? 'held' : 'untracked';
  blankWindows.push({ windowId: win.id, slot, category });
}

const counts = { held: 0, untracked: 0 };
for (const win of blankWindows) counts[win.category]++;
console.log(`空白窗口总数=${blankWindows.length} held=${counts.held} untracked=${counts.untracked}`);
for (const win of blankWindows) {
  console.log(`windowId=${win.windowId} slot=${win.slot ?? '-'} 类别=${win.category}`);
}
process.exitCode = counts.untracked ? 2 : 0;
