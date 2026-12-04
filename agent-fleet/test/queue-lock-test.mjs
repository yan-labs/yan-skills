import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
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
  // Exercise both sides of publication. A legacy mkdir owner may appear before
  // the exclusive rename; a stale reaper may also remove our published generation
  // and a competitor immediately rebuild it, before our readback.
  for (const timing of ['before', 'after']) {
    const original = childProcess.spawnSync;
    let interrupted = false, checked = false, oldFd;
    childProcess.spawnSync = (cmd, args, options) => {
      if (!interrupted && args?.[0]?.endsWith('/queue-lock-publish.py')) {
        interrupted = true;
        let result;
        if (timing === 'after') {
          result = original(cmd,args,options);
          assert.equal(result.status,0);
          oldFd = fs.openSync(lock,'r'); // keep original inode distinct
          fs.rmSync(lock,{recursive:true});
        }
        fs.mkdirSync(lock);
        if (timing === 'before') {
          result = original(cmd,args,options);
          assert.equal(result.status,1,'exclusive publish must not replace even an empty lock');
        }
        setTimeout(() => {
          assert.deepEqual(fs.readdirSync(lock), [], 'must never install our owner into successor mkdir');
          checked = true;
          fs.rmdirSync(lock);
        }, 20);
        return result;
      }
      return original(cmd,args,options);
    };
    syncBuiltinESMExports();
    try {
      await registerQueue(record('interrupted-'+timing));
      assert(interrupted && checked);
      assert(fs.existsSync(join(root,'interrupted-'+timing+'.queue.json')));
      assert(!fs.existsSync(lock));
    } finally {
      childProcess.spawnSync = original;
      syncBuiltinESMExports();
      if (oldFd !== undefined) fs.closeSync(oldFd);
    }
    fs.unlinkSync(join(root,'interrupted-'+timing+'.queue.json'));
  }

  // An old reaper may replace the generation between our final owns() check
  // and release. The release helper must not unlink the new owner's file.
  const originalRelease = childProcess.spawnSync;
  const replacement = {pid:process.pid,command:'other',token:'successor'};
  let replaced = false;
  childProcess.spawnSync = (cmd,args,options) => {
    if (!replaced && args?.[0]?.endsWith('/queue-reap.py') && args.includes('--release')) {
      replaced = true;
      fs.rmSync(lock,{recursive:true});
      fs.mkdirSync(lock);
      fs.writeFileSync(ownerPath, JSON.stringify(replacement));
    }
    return originalRelease(cmd,args,options);
  };
  syncBuiltinESMExports();
  try {
    await registerQueue(record('released'));
    assert(replaced);
    assert.deepEqual(JSON.parse(fs.readFileSync(ownerPath,'utf8')),replacement);
  } finally {
    childProcess.spawnSync = originalRelease;
    syncBuiltinESMExports();
  }
  fs.unlinkSync(ownerPath); fs.rmdirSync(lock);
  fs.unlinkSync(join(root,'released.queue.json'));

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
