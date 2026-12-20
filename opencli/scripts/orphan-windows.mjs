/**
 * 诊断 OpenCLI dedicated 专用窗口残留的空白窗口。
 * 依赖：Google Chrome 已开、OpenCLI 2.0.3+，支持任务组状态查询。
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
  let stdout;
  try {
    ({ stdout } = await run('opencli', args));
  } catch (error) {
    if (error.stdout) {
      const result = JSON.parse(error.stdout);
      if (result?.ok === false) {
        throw Object.assign(new Error(result.error?.message), { code: result.error?.code });
      }
    }
    throw error;
  }
  return unwrap(stdout);
}

const { profiles } = await opencli('profile', 'list');
const blankWindows = [];
const errors = [];
for (const { contextId, connected } of profiles) {
  if (!connected) continue;
  const route = ['--profile', contextId, 'browser'];
  try {
    const sessions = await opencli(...route, 'sessions');
    const heldWindows = new Set(sessions.map(({ windowId }) => windowId));
    const windows = await opencli(...route, 'chrome', 'call', 'windows.getAll', '[{"populate":true}]');
    for (const win of windows) {
      const urls = (win.tabs || []).map(tab => tab.pendingUrl || tab.url || '');
      const markers = urls.map(url => url.match(/^(?:about:blank#opencli-dedicated=|chrome-extension:\/\/[a-p]{32}\/idle\.html#task-)(.+)$/));
      if (!urls.length || !urls.every((url, i) => url === 'about:blank' || markers[i])) continue;
      const slot = markers.find(Boolean)?.[1] ?? null;
      let held = heldWindows.has(win.id);
      if (!held && win.tabs.some(({ groupId }, i) => groupId >= 0 && markers[i]?.[0].startsWith('chrome-extension:'))) {
        const groups = await opencli(...route, 'chrome', 'call', 'tabGroups.query', JSON.stringify([{ windowId: win.id }]));
        for (const { id, title } of groups) {
          const name = title?.match(/^OpenCLI · (.+)$/)?.[1];
          if (!name || !win.tabs.some(({ groupId }) => groupId === id)) continue;
          try {
            const status = await opencli(...route, 'group', 'status', name);
            if (status.windowId === win.id && status.groupId === id) {
              held = true;
              break;
            }
          } catch (error) {
            if (error.code !== 'group_required') throw error;
          }
        }
      }
      const category = held ? 'held' : 'untracked';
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
