// Local file-system notifications are hints, never wake receipts. Always
// re-probe the durable condition, including after a dropped watch event.
import { watch, existsSync, statSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { runsDir } from './progress.mjs';
import { duration, parkInterval, recordParkCheck } from './yield.mjs';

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
  // Only the actual wait loop advances this clock. A separate timer could
  // keep reporting progress even when a condition probe never returns.
  let lastCheck = -Infinity;
  const markCheck = () => {
    const now = Date.now();
    if (now >= lastCheck && now - lastCheck < 250) return;
    try { recordParkCheck(id, entry, now); lastCheck = now; }
    catch { /* diagnostics must never prevent a wake */ }
  };
  markCheck();
  const existingFiles = new Set();
  const dirSources = new Map();
  const addDir = (dir, name) => {
    if (!dirSources.has(dir)) dirSources.set(dir, new Set());
    dirSources.get(dir).add(name);
  };
  // Watch existing target files individually (avoiding cross-task FSEvents noise from
  // watching all of runsDir()). Fall back to directory watching only for condition
  // targets that do not yet exist (or non-runsDir file: parents).
  const addTarget = (dir, name, { watchDirIfAbsent = true } = {}) => {
    const filePath = join(dir, name);
    if (existsSync(filePath)) {
      existingFiles.add(filePath);
    } else if (watchDirIfAbsent) {
      addDir(dir, name);
    }
  };
  const sourceId = entry.sourceId || id;
  // .inbox is created by ensureInbox before park; .stop is paired with SIGTERM;
  // .wake.json is polled on the park interval (or paired with .inbox write).
  addTarget(root, id + '.inbox', { watchDirIfAbsent: false });
  addTarget(root, id + '.stop', { watchDirIfAbsent: false });
  addTarget(root, sourceId + '.wake.json', { watchDirIfAbsent: false });
  for (const condition of leaves(entry.until)) {
    const colon = condition.indexOf(':');
    const kind = condition.slice(0, colon), value = condition.slice(colon + 1);
    if (kind === 'job') addTarget(root, value + '.job.json', { watchDirIfAbsent: true });
    else if (kind === 'run' || kind === 'compat-run') {
      const jsonPath = join(root, value + '.json');
      const pidPath = join(root, value + '.pid.json');
      if (existsSync(jsonPath) || existsSync(pidPath)) {
        if (existsSync(jsonPath)) existingFiles.add(jsonPath);
        if (existsSync(pidPath)) existingFiles.add(pidPath);
      } else {
        addDir(root, value + '.json');
        addDir(root, value + '.pid.json');
      }
    } else if (kind === 'file') {
      let path = resolve(cwd, value);
      // An absent parent can itself be created while waiting.
      while (!existsSync(dirname(path)) && dirname(path) !== path) path = dirname(path);
      addDir(dirname(path), basename(path));
    }
  }
  let dirty = false, waiter = null, closed = false;
  const watchers = new Set();
  const trigger = () => {
    dirty = true;
    waiter?.();
  };
  const statSig = (p) => {
    try {
      const s = statSync(p, { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}`;
    } catch { return null; }
  };
  const watchFile = (filePath) => {
    if (closed) return;
    const beforeSig = statSig(filePath);
    let w;
    try {
      w = watch(filePath, (eventType) => {
        trigger();
        if (eventType === 'rename' && !closed) {
          // Atomic replacement swapped the inode: re-attach once the new file is present.
          try { w.close(); } catch {}
          watchers.delete(w);
          if (existsSync(filePath)) watchFile(filePath);
        }
      });
      w.on('error', () => {
        try { w.close(); } catch {}
        watchers.delete(w);
        trigger();
      });
      w.unref?.();
      watchers.add(w);
      // Close the Darwin kqueue EVFILT_VNODE registration micro-window with one
      // post-poll stat check (zero ongoing timers).
      const settle = setTimeout(() => {
        if (!closed && statSig(filePath) !== beforeSig) trigger();
      }, 25);
      settle.unref?.();
    } catch { /* polling fallback */ }
  };
  for (const filePath of existingFiles) watchFile(filePath);
  for (const [dir, names] of dirSources) {
    try {
      const watcher = watch(dir, (_type, name) => {
        if (name != null && !names.has(String(name))) return;
        trigger();
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch {}
        watchers.delete(watcher);
        trigger();
      });
      watcher.unref?.();
      watchers.add(watcher);
    } catch { /* polling fallback */ }
  }
  return {
    interval: parkInterval(entry.until),
    wake() { trigger(); },
    changed() { markCheck(); const value = dirty; dirty = false; return value; },
    wait(ms, signal) {
      markCheck(); // a slow probe finished, about to sleep for another interval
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
    close() {
      closed = true;
      waiter?.();
      for (const watcher of watchers) {
        try { watcher.close(); } catch {}
      }
      watchers.clear();
    },
  };
}
