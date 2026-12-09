// Local file-system notifications are hints, never wake receipts. Always
// re-probe the durable condition, including after a dropped watch event.
import { watch, existsSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import { runsDir } from './progress.mjs';
import { duration } from './yield.mjs';

function leaves(condition) {
  return /^(all|any):/.test(condition)
    ? JSON.parse(condition.slice(4)).flatMap(leaves) : [condition];
}

export function nextTimerAt(entry, now = Date.now()) {
  const targets = leaves(entry.until).flatMap(condition =>
    condition.startsWith('after:') ? [entry.at + duration(condition.slice(6))]
      : condition.startsWith('at:') ? [Date.parse(condition.slice(3))] : []);
  return Math.min(Infinity, ...targets.filter(at => at > now));
}

export function parkEvents(entry, id, cwd) {
  const root = runsDir();
  const sources = new Map();
  const add = (dir, name) => {
    if (!sources.has(dir)) sources.set(dir, new Set());
    sources.get(dir).add(name);
  };
  const sourceId = entry.sourceId || id;
  add(root, id + '.inbox');
  add(root, id + '.stop');
  add(root, sourceId + '.wake.json');
  for (const condition of leaves(entry.until)) {
    const colon = condition.indexOf(':');
    const kind = condition.slice(0, colon), value = condition.slice(colon + 1);
    if (kind === 'job') add(root, value + '.job.json');
    else if (kind === 'run' || kind === 'compat-run') {
      add(root, value + '.json');
      add(root, value + '.pid.json');
    } else if (kind === 'file') {
      let path = resolve(cwd, value);
      // An absent parent can itself be created while waiting.
      while (!existsSync(dirname(path)) && dirname(path) !== path) path = dirname(path);
      add(dirname(path), basename(path));
    }
  }
  let dirty = false, waiter = null;
  const watchers = [];
  for (const [dir, names] of sources) {
    try {
      const watcher = watch(dir, (_type, name) => {
        if (name != null && !names.has(String(name))) return;
        dirty = true;
        waiter?.();
      });
      watcher.on('error', () => { watcher.close(); dirty = true; waiter?.(); });
      watchers.push(watcher);
    } catch { /* polling fallback */ }
  }
  return {
    changed() { const value = dirty; dirty = false; return value; },
    wait(ms, signal) {
      if (dirty || signal?.aborted) return Promise.resolve();
      return new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          waiter = null;
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, Math.min(ms, 2147483647)));
        waiter = done;
        signal?.addEventListener('abort', done, { once: true });
      });
    },
    close() { waiter?.(); for (const watcher of watchers) watcher.close(); },
  };
}
