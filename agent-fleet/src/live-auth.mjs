// 执行器共用的「最新授权」读取：每次续做判定前重读派单正文与元数据里的 grants。
// amend 先写 grants 再写正文，所以看到新正文时授权已经换代；运行中撤销的推送、部署或付费在下一次判定就生效。
import { readFileSync } from 'node:fs';
import { briefGrants } from './code-continue.mjs';
import { queueRecord } from './queue.mjs';

const readText = path => { try { return path ? readFileSync(path, 'utf8') : null; } catch { return null; } };
const readMeta = path => { try { return path ? JSON.parse(readFileSync(path, 'utf8')) : null; } catch { return null; } };

/** 派单正文路径：调用方给的优先，否则取本槽位队列记录里登记的 briefPath。 */
export function resolveBriefPath(briefPath = null) {
  if (briefPath) return briefPath;
  const slot = process.env.FLEET_SLOT_RUN_ID;
  try { return (slot && queueRecord(slot)?.briefPath) || null; } catch { return null; }
}

/** 返回 liveAuth()：{ brief, grants, rev, meta }。
 * 正文没被修订时 brief 沿用启动时的 prompt（判定口径与原来一致）；修订过就把 prompt 里的旧正文换成新正文，换不了就直接用新正文。
 * 元数据有 grants 就用它，旧任务没有 grants 时由 briefGrants 按授权标签回退。 */
export function createLiveAuth({ prompt = '', briefPath = null } = {}) {
  const path = resolveBriefPath(briefPath);
  const metaPath = path ? path.replace(/\.md$/, '.json') : null;
  const initialText = readText(path);
  const initialMeta = readMeta(metaPath);
  const live = () => {
    const text = readText(path);
    const brief = text == null || text === initialText ? prompt
      : (initialText && prompt.includes(initialText) ? prompt.replace(initialText, () => text) : text);
    const meta = readMeta(metaPath) || initialMeta;
    return { brief, grants: briefGrants(brief, meta), rev: meta?.grants?.rev ?? null, meta };
  };
  live.briefPath = path;
  live.initialMeta = initialMeta;
  return live;
}
