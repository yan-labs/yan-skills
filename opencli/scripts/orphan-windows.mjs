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

async function opencli(...args) {
  return unwrap((await run('opencli', args)).stdout);
}

const { profiles } = await opencli('profile', 'list');
const blankWindows = [];
const errors = [];
for (const { contextId, connected } of profiles) {
  if (!connected) continue;
  const route = ['--profile', contextId, 'browser'];
  try {
    const sessions = await opencli(...route, 'sessions');
    const key = (id) => JSON.stringify([contextId, id]);
    const heldWindows = new Set(sessions.map(({ windowId }) => key(windowId)));
    const windows = await opencli(...route, 'chrome', 'call', 'windows.getAll', '[{"populate":true}]');
    for (const win of windows) {
      const urls = (win.tabs || []).map(tab => tab.pendingUrl || tab.url || '');
      const markers = urls.map(url => url.match(/^(?:about:blank#opencli-dedicated=|chrome-extension:\/\/[a-p]{32}\/idle\.html#task-)(.+)$/));
      if (!urls.length || !urls.every((url, i) => url === 'about:blank' || markers[i])) continue;
      const slot = markers.find(Boolean)?.[1] ?? null;
      const category = heldWindows.has(key(win.id)) ? 'held' : 'untracked';
      blankWindows.push({ contextId, windowId: win.id, slot, category });
    }
  } catch (error) {
    errors.push(contextId);
    console.error(`contextId=${contextId} 窗口检查失败：${error.message}`);
  }
}

const counts = { held: 0, untracked: 0 };
for (const win of blankWindows) counts[win.category]++;
console.log(`空白窗口总数=${blankWindows.length} held=${counts.held} untracked=${counts.untracked} 检查失败身份=${errors.length}`);
for (const win of blankWindows) {
  console.log(`contextId=${win.contextId} windowId=${win.windowId} slot=${win.slot ?? '-'} 类别=${win.category}`);
}
process.exitCode = errors.length ? 1 : counts.untracked ? 2 : 0;
