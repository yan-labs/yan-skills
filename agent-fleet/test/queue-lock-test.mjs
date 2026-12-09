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
  } else if (process.argv[2] === 'stalled-owner') {
    const mode = process.argv[3] || 'enoent';
    const gate = join(runs, `resume-stalled-${mode}`);
    const origLink = fs.linkSync;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    let stalledOnce = false;
    fs.linkSync = (source, dest) => {
      if (!stalledOnce && dest === join(lock, 'owner.json')) {
        stalledOnce = true;
        process.send({ stalled: true });
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(gate)) {
          if (Date.now() > deadline) throw new Error('stalled-owner gate timeout');
          Atomics.wait(waitBuf, 0, 0, 20);
        }
      }
      return origLink(source, dest);
    };
    syncBuiltinESMExports();
    await registerQueue(record(`stalled-${mode}`));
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
    const dead = spawnSync(process.execPath, [self,'dead-owner'], {timeout:30000});
    assert.equal(dead.signal,'SIGKILL');
    assert.equal(JSON.parse(fs.readFileSync(join(lock,'owner.json'))).pid,dead.pid);
    const recovered = spawnSync(process.execPath,[self,'recover'],{timeout:30000});
    assert.equal(recovered.status,0,recovered.error?.message || recovered.stderr.toString());
    assert.equal(queueRecord('recovered').state,'queued');
    assert(!fs.existsSync(lock));

    // 1. Stale orphan empty .queue-lock (aged > 15s) is atomically reaped and retried, never throws.
    const past = new Date(Date.now() - 20_000);
    fs.mkdirSync(lock);
    fs.utimesSync(lock, past, past);
    await registerQueue(record('after-empty-orphan'));
    assert.equal(queueRecord('after-empty-orphan').state, 'queued');
    assert(!fs.existsSync(lock));

    // 2. Stale orphan .queue-lock with leftover dead owner.json.tmp (no owner.json) is cleaned and retried.
    fs.mkdirSync(lock);
    fs.writeFileSync(join(lock, 'owner.json.tmp'), JSON.stringify({ pid: dead.pid, command: 'dead-legacy' }));
    fs.utimesSync(lock, past, past);
    await registerQueue(record('after-tmp-orphan'));
    assert.equal(queueRecord('after-tmp-orphan').state, 'queued');
    assert(!fs.existsSync(lock));

    // 3. Stale .queue-lock with corrupt/truncated owner.json is cleaned and retried without JSON error.
    fs.mkdirSync(lock);
    fs.writeFileSync(join(lock, 'owner.json'), '{');
    fs.utimesSync(lock, past, past);
    await registerQueue(record('after-corrupt-owner'));
    assert.equal(queueRecord('after-corrupt-owner').state, 'queued');
    assert(!fs.existsSync(lock));

    // 4. Owner write delay WITHIN stale threshold: waiter waits patiently for delayed owner, does not reap.
    const prevStaleMs = process.env.FLEET_QUEUE_LOCK_STALE_MS;
    process.env.FLEET_QUEUE_LOCK_STALE_MS = '5000';
    try {
      fs.mkdirSync(lock);
      const lockIno = fs.statSync(lock, { bigint: true }).ino;
      let ownerWritten = false;
      let ownerReleased = false;
      const waiterPromise = registerQueue(record('waited-for-slow-owner')).then(() => {
        assert(ownerReleased, 'waiter must not acquire before delayed live owner releases');
      });
      await new Promise(r => setTimeout(r, 120));
      assert.equal(fs.statSync(lock, { bigint: true }).ino, lockIno, 'fresh empty lock must not be reaped early');
      fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, command: '', token: 'delayed-live' }));
      ownerWritten = true;
      await new Promise(r => setTimeout(r, 120));
      assert(ownerWritten);
      ownerReleased = true;
      fs.rmSync(lock, { recursive: true, force: true });
      await waiterPromise;
      assert.equal(queueRecord('waited-for-slow-owner').state, 'queued');
    } finally {
      if (prevStaleMs === undefined) delete process.env.FLEET_QUEUE_LOCK_STALE_MS;
      else process.env.FLEET_QUEUE_LOCK_STALE_MS = prevStaleMs;
    }

    // 5a. Owner write delay EXCEEDING stale threshold (ENOENT recovery): waiter reaps & wins;
    // stalled holder wakes up, detects ENOENT on linkSync, retries cleanly, and also succeeds.
    {
      const stalled = spawn(process.execPath, [self, 'stalled-owner', 'enoent'], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        env: { ...process.env, FLEET_QUEUE_LOCK_STALE_MS: '120' },
      });
      const stalledExit = new Promise(resolve => stalled.once('exit', resolve));
      try {
        await new Promise((resolve, reject) => {
          stalled.once('message', msg => msg?.stalled ? resolve() : reject(new Error('unexpected ipc')));
          stalled.once('exit', code => reject(new Error(`stalled-owner exited early: ${code}`)));
        });
        process.env.FLEET_QUEUE_LOCK_STALE_MS = '120';
        await registerQueue(record('waiter-reaped-stalled'));
        assert.equal(queueRecord('waiter-reaped-stalled').state, 'queued');
        assert(!fs.existsSync(lock));
        fs.writeFileSync(join(runs, 'resume-stalled-enoent'), 'go');
      } finally {
        delete process.env.FLEET_QUEUE_LOCK_STALE_MS;
        if (!fs.existsSync(join(runs, 'resume-stalled-enoent'))) fs.writeFileSync(join(runs, 'resume-stalled-enoent'), 'go');
      }
      assert.equal(await stalledExit, 0);
      assert.equal(queueRecord('stalled-enoent').state, 'queued');
      fs.rmSync(join(runs, 'resume-stalled-enoent'), { force: true });
    }

    // 5b. Owner write delay EXCEEDING stale threshold (EEXIST recovery): another live holder
    // already holds .queue-lock with owner.json when stalled holder wakes up; stalled holder
    // must NOT clobber the live owner.json, waits for release, and then succeeds.
    {
      const stalled = spawn(process.execPath, [self, 'stalled-owner', 'eexist'], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        env: { ...process.env, FLEET_QUEUE_LOCK_STALE_MS: '120' },
      });
      const stalledExit = new Promise(resolve => stalled.once('exit', resolve));
      try {
        await new Promise((resolve, reject) => {
          stalled.once('message', msg => msg?.stalled ? resolve() : reject(new Error('unexpected ipc')));
          stalled.once('exit', code => reject(new Error(`stalled-owner exited early: ${code}`)));
        });
        fs.rmdirSync(lock);
        fs.mkdirSync(lock);
        const liveOwner = { pid: process.pid, command: '', token: 'live-holder-guard' };
        fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify(liveOwner));
        fs.writeFileSync(join(runs, 'resume-stalled-eexist'), 'go');
        await new Promise(r => setTimeout(r, 150));
        assert.deepEqual(JSON.parse(fs.readFileSync(join(lock, 'owner.json'), 'utf8')), liveOwner,
          'stalled holder must not overwrite active owner.json');
        assert.equal(queueRecord('stalled-eexist'), null, 'stalled holder must not run critical section while locked');
        fs.rmSync(lock, { recursive: true, force: true });
      } finally {
        if (!fs.existsSync(join(runs, 'resume-stalled-eexist'))) fs.writeFileSync(join(runs, 'resume-stalled-eexist'), 'go');
      }
      assert.equal(await stalledExit, 0);
      assert.equal(queueRecord('stalled-eexist').state, 'queued');
      fs.rmSync(join(runs, 'resume-stalled-eexist'), { force: true });
    }

    // 6. Concurrent contention on an aged empty .queue-lock in directory mode: all 8 register,
    // only 1 acquires the single slot, and no lock/temp debris remains.
    for (const id of ['recovered', 'after-empty-orphan', 'after-tmp-orphan', 'after-corrupt-owner', 'waited-for-slow-owner', 'waiter-reaped-stalled', 'stalled-enoent', 'stalled-eexist']) {
      await setSlotState(id, 'done');
    }
    fs.mkdirSync(lock);
    fs.utimesSync(lock, past, past);
    process.env.FLEET_SLOT_CAPACITY = '1';
    const dirContenders = Array.from({length: 8}, (_, i) => 'dir-contender-' + i);
    await Promise.all(dirContenders.map(id => registerQueue(record(id))));
    const dirAdmissions = await Promise.all(dirContenders.map(id => acquireSlot(id)));
    assert.equal(dirAdmissions.filter(Boolean).length, 1);
    assert.equal(dirContenders.filter(id => queueRecord(id).state === 'running').length, 1);
    for (const id of dirContenders) await setSlotState(id, 'done');
    delete process.env.FLEET_SLOT_CAPACITY;
    assert(!fs.existsSync(lock));
    assert.deepEqual(fs.readdirSync(runs).filter(n => n.startsWith('.queue-')), []);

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
