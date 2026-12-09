import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireSlot, registerQueue, queueRecord, queueRows, setSlotState } from '../src/queue.mjs';

const root = process.argv[2] ? null : fs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'fleet-lock-test-'));
if (root) process.env.AGENT_FLEET_RUNS_DIR = root;
const runs = process.env.AGENT_FLEET_RUNS_DIR;
const lock = join(runs, '.queue-lock');
const record = id => ({runId: id, name: id, model: 'codex'});
const self = fileURLToPath(import.meta.url);
try {
  if (['legacy','late-legacy','dead-owner'].includes(process.argv[2])) {
    if (process.argv[2] === 'dead-owner') {
      const rename = fs.renameSync;
      fs.renameSync = (source, dest) => {
        if (dest === join(runs, 'old.queue.json')) process.kill(process.pid, 'SIGKILL');
        return rename(source, dest);
      };
      syncBuiltinESMExports();
    }
    const legacy = await import(process.env.FLEET_TEST_LEGACY_QUEUE
      ? pathToFileURL(process.env.FLEET_TEST_LEGACY_QUEUE) : './fixtures/legacy-queue.mjs');
    if (process.argv[2] === 'late-legacy') {
      await assert.rejects(legacy.registerQueue(record('late')), {code:'ENOTDIR'});
    } else {
      await legacy.registerQueue(record('old'));
      process.send({ registered: true });
      await new Promise(resolve => process.once('disconnect',resolve));
    }
  } else if (process.argv[2] === 'recover') {
    await registerQueue(record('recovered'));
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
    // Old binaries write the same files with no cache protocol. Terminal
    // cache hits must not mask replacement, in-place edits, corruption or deletion.
    const cachedPath = join(runs, 'cached.queue.json');
    const cachedRow = { runId:'cached', name:'old', state:'done', object:{ writes:['/a'] } };
    fs.writeFileSync(cachedPath, JSON.stringify(cachedRow));
    queueRows()[0].object.writes.push('/mutated');
    assert.deepEqual(queueRows()[0], cachedRow);
    const tmp = cachedPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({...cachedRow, state:'queued'}));
    fs.renameSync(tmp, cachedPath);
    assert.equal(queueRows()[0].state,'queued');
    fs.writeFileSync(cachedPath, JSON.stringify(cachedRow));
    assert.equal(queueRows()[0].name,'old');
    fs.writeFileSync(cachedPath, JSON.stringify({...cachedRow,name:'new'}));
    assert.equal(queueRows()[0].name,'new');
    fs.writeFileSync(cachedPath, '{');
    assert.throws(() => queueRows(), /JSON 损坏/);
    fs.unlinkSync(cachedPath);
    assert.deepEqual(queueRows(), []);
    const dead = spawnSync(process.execPath, [self,'dead-owner'], {timeout:5000});
    assert.equal(dead.signal,'SIGKILL');
    assert.equal(JSON.parse(fs.readFileSync(join(lock,'owner.json'))).pid,dead.pid);
    const recovered = spawnSync(process.execPath,[self,'recover'],{timeout:5000});
    assert.equal(recovered.status,0,recovered.error?.message || recovered.stderr.toString());
    assert.equal(queueRecord('recovered').state,'queued');
    const legacy = spawn(process.execPath,[self,'legacy'],{stdio:['ignore','inherit','inherit','ipc']});
    const exited = new Promise(resolve => legacy.once('exit',resolve));
    try {
      await new Promise((resolve,reject) => {
        legacy.once('message',resolve);
        legacy.once('exit',() => reject(new Error('legacy registration failed')));
      });
      await registerQueue(record('new'));
      assert.equal(queueRecord('new').state,'queued');
      assert.equal(queueRecord('old').state,'queued');
      await assert.rejects(registerQueue({...record('duplicate'),name:'old'}), /任务名或报告.*冲突/);
      assert.equal(queueRecord('duplicate'),null);
    } finally { if (legacy.connected) legacy.disconnect(); }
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
