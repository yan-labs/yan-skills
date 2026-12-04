import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireSlot, registerQueue, queueRecord, setSlotState } from '../src/queue.mjs';

const root = process.argv[2] ? null : fs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'fleet-lock-test-'));
if (root) process.env.AGENT_FLEET_RUNS_DIR = root;
const runs = process.env.AGENT_FLEET_RUNS_DIR;
const lock = join(runs, '.queue-lock');
const record = id => ({runId: id, name: id, model: 'codex'});
const self = fileURLToPath(import.meta.url);
try {
  if (['legacy','late-legacy'].includes(process.argv[2])) {
    // Pause the legacy writer after its dead-owner decision, before removal.
    const original = fs.rmSync;
    fs.rmSync = (p, options) => {
      if (p === lock && !fs.existsSync(join(runs, 'observed'))) {
        fs.writeFileSync(join(runs, 'observed'), '');
        const end = Date.now() + 10000;
        while (!fs.existsSync(join(runs, 'release'))) {
          assert(Date.now() < end);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return original(p, options);
    };
    syncBuiltinESMExports();
    const legacy = await import(process.env.FLEET_TEST_LEGACY_QUEUE
      ? pathToFileURL(process.env.FLEET_TEST_LEGACY_QUEUE) : './fixtures/legacy-queue.mjs');
    if (process.argv[2] === 'late-legacy') {
      await assert.rejects(legacy.registerQueue(record('late')), {code:'ENOTDIR'});
    } else {
      await legacy.registerQueue(record('old'));
      await new Promise(resolve => process.once('disconnect',resolve));
    }
  } else if (process.argv[2] === 'crash') {
    // Kill the actual writer inside its callback, after the helper exited.
    const rename = fs.renameSync;
    fs.renameSync = (source, dest) => {
      if (dest === join(runs,'crash.queue.json')) {
        const probe = spawnSync('python3',['-c',
          'import fcntl,sys\nwith open(sys.argv[1]) as f:\n try: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\n except BlockingIOError: sys.exit(75)',lock]);
        assert.equal(probe.status,75,'writer must still own the OS lock');
        process.kill(process.pid, 'SIGKILL');
      }
      return rename(source,dest);
    };
    syncBuiltinESMExports();
    await registerQueue(record('crash'));
  } else {
    fs.mkdirSync(lock);
    fs.writeFileSync(join(lock,'owner.json'), JSON.stringify({pid:2000000000}));
    const legacy = spawn(process.execPath,[self,'legacy'],{stdio:['ignore','inherit','inherit','ipc']});
    const exited = new Promise(resolve => legacy.once('exit',resolve));
    for (let i=0; i<500 && !fs.existsSync(join(runs,'observed')); i++) await delay(10);
    assert(fs.existsSync(join(runs,'observed')));
    const pending = registerQueue(record('new'));
    await delay(200);
    assert.equal(queueRecord('new'),null);
    fs.writeFileSync(join(runs,'release'),'');
    await pending;
    assert.equal(queueRecord('new').state,'queued');
    assert.equal(queueRecord('old').state,'queued');
    await assert.rejects(registerQueue({...record('duplicate'),name:'old'}), /任务名或报告.*冲突/);
    assert.equal(queueRecord('duplicate'),null);
    legacy.disconnect();
    assert.equal(await exited,0);
    fs.writeFileSync(lock,'',{flag:'wx'});
    assert.equal(spawnSync(process.execPath,[self,'late-legacy'],{stdio:'inherit'}).status,0);
    assert.equal(queueRecord('late'),null);
    const crash = spawnSync(process.execPath,[self,'crash']);
    assert.equal(crash.signal,'SIGKILL');
    assert.equal(queueRecord('crash'),null);
    await registerQueue(record('survivor'));
    assert.equal(queueRecord('survivor').state,'queued');
    for (const id of ['new','survivor']) await setSlotState(id,'done');
    process.env.FLEET_SLOT_CAPACITY = '1';
    const ids = Array.from({length:8}, (_,i) => 'contender-'+i);
    await Promise.all(ids.map(id => registerQueue(record(id))));
    const admissions = await Promise.all(ids.map(id => acquireSlot(id)));
    assert.equal(admissions.filter(Boolean).length,1);
    assert.equal(ids.filter(id => queueRecord(id).state === 'running').length,1);
    console.log('PASS old/new registration, crash releases flock, eight contenders for one slot');
  }
} finally {
  if (root) fs.rmSync(root,{recursive:true,force:true});
}
