// Legacy lock critical section from 2f3e5e3, retained for archive/shallow checkouts.
import {mkdirSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {runsDir} from '../../src/progress.mjs';
import {isRecordedProcessAlive,processCommand} from '../../src/pid.mjs';

function read(path) {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

async function locked(fn) {
  mkdirSync(runsDir(), { recursive: true });
  const lock = join(runsDir(), '.queue-lock');
  for (;;) {
    try { mkdirSync(lock); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const owner = read(join(lock, 'owner.json'));
      if (!owner) {
        let age;
        try { age = Date.now() - statSync(lock).mtimeMs; } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (age > 15000) throw new Error('槽位锁缺少持有者记录；请由协调者清理 .queue-lock 后重试。');
      }
      if (owner && !isRecordedProcessAlive(owner.pid, owner.command)) { rmSync(lock, { recursive: true, force: true }); continue; }
      await new Promise(r => setTimeout(r, 20));
    }
  }
  const ownerPath = join(lock, 'owner.json');
  writeFileSync(ownerPath + '.tmp', JSON.stringify({ pid: process.pid, command: processCommand(process.pid) }));
  renameSync(ownerPath + '.tmp', ownerPath);
  try { return await fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

export async function registerQueue(rec) {
  await locked(() => {
    const path = join(runsDir(), rec.runId + '.queue.json');
    const row = {...rec, pid:process.pid, command:processCommand(process.pid), state:'queued'};
    writeFileSync(path+'.tmp',JSON.stringify(row));
    renameSync(path+'.tmp',path);
  });
}
