import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerQueue, acquireSlot } from '../src/queue.mjs';

const root = process.env.AGENT_FLEET_RUNS_DIR;
const lock = join(root, '.queue-lock');
const ownerPath = join(lock, 'owner.json');
const record = id => ({runId:id, name:id, model:'gpt-test'});
if (process.argv[2] === 'contender') {
  const id = process.argv[3];
  await registerQueue(record(id));
  process.send({id, admitted: await acquireSlot(id)});
  await new Promise(resolve => process.once('message', resolve));
  process.disconnect();
} else {
  // Reproduce the production ENOENT: after mkdir, an older runtime removes
  // the lock before the new owner publishes it. Do not fail the dispatch.
  const original = fs.linkSync;
  let interrupted = false;
  fs.linkSync = (src, dst) => {
    if (!interrupted && dst === ownerPath) {
      interrupted = true;
      fs.rmSync(lock,{recursive:true});
    }
    return original(src,dst);
  };
  syncBuiltinESMExports();
  try {
    await registerQueue(record('interrupted'));
    assert(interrupted);
    assert(fs.existsSync(join(root,'interrupted.queue.json')));
    assert(!fs.existsSync(lock));
  } finally {
    fs.linkSync = original;
    syncBuiltinESMExports();
  }
  fs.unlinkSync(join(root,'interrupted.queue.json'));

  // A dead owner gets reclaimed once even when several launchers race.
  const dead={pid:2_000_000_000,command:'dead worker'};
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerPath,JSON.stringify(dead));
  const age = new Date(Date.now()-10_000);
  fs.utimesSync(lock,age,age);
  const children = Array.from({length:8}, (_,n) =>
    spawn(process.execPath,[fileURLToPath(import.meta.url),'contender','contender-'+n],
      {env:{...process.env,FLEET_SLOT_CAPACITY:'1'},stdio:['ignore','ignore','inherit','ipc']}));
  const exits=children.map(p=>new Promise(resolve=>p.once('exit',resolve)));
  try {
    const admitted=await Promise.all(children.map(p=>new Promise((resolve,reject)=>{
      p.once('message',resolve);
      p.once('error',reject);
      p.once('exit',code=>reject(Error('contender exit '+code)));
    })));
    assert.equal(admitted.filter(r=>r.admitted).length,1,'stale lock recovery must not double-admit');
    assert.equal(fs.readdirSync(root).filter(n=>n.endsWith('.queue.json')).length,8);
    assert(!fs.existsSync(lock));
  } finally {
    for(const p of children) if(p.connected) p.send('finish');
    await Promise.all(exits);
  }

  // Stale expected owner must never remove a different generation.
  fs.mkdirSync(lock);
  const successor={pid:process.pid,command:'new worker',token:'different'};
  fs.writeFileSync(ownerPath,JSON.stringify(successor));
  assert.equal(spawnSync('python3',[fileURLToPath(new URL('../src/queue-reap.py',import.meta.url)),lock],
    {input:JSON.stringify(dead)}).status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerPath,'utf8')),successor);
  fs.unlinkSync(ownerPath); fs.rmdirSync(lock);
  console.log('PASS queue owner publication retry, concurrent stale reaping, no double admission, successor preserved');
}
