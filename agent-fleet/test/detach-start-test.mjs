import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { launchDetached, supervise, readState, waitDetached, listDetached } from '../src/detach.mjs';

const self = fileURLToPath(import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));
if (process.argv[2] === '__supervise') {
  if (process.env.MOCK_SLOW_START === '1') await sleep(700);
  if (process.env.MOCK_LOST_READY === '1') {
    const send = process.send.bind(process);
    process.send = (message, ...args) => message.ready === true ? true : send(message, ...args);
  }
  await supervise(self);
  writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, process.argv[3] + '.closed'), 'done');
} else if (process.argv[2] === 'copy') {
  if (process.env.MOCK_CRASH_TRACE) {
    const path = process.env.MOCK_CRASH_TRACE;
    const { interruptionRetries } = await import('../src/interruption.mjs');
    const retry = interruptionRetries({cwd:process.cwd()});
    appendFileSync(path,String(retry.used));
    if (readFileSync(path,'utf8').length > 3) process.exit(1);
    if (!retry.used) retry.next(); // first interruption handled inside the worker
    process.send({agyMetadata:{sessionId:'old-session',agyAgent:true}},()=>process.exit(137));
  } else if (!process.argv.includes('--resume-session')) {
    process.send({agyMetadata:{sessionId:'old-session', agyAgent:true}}, () => process.kill(process.pid,'SIGKILL'));
  } else {
    assert.equal(process.argv[process.argv.indexOf('--resume-session')+1], 'old-session');
    assert.ok(process.argv.includes('--agent-mode'));
    assert.match(process.argv[process.argv.indexOf('--prompt')+1], /中断/);
    process.send({brief:{ok:true,verdict:'ok'}, resultText:'resumed'});
    process.disconnect();
  }
} else if (process.argv[2] === 'execute') {
  if (process.env.MOCK_GATE) {
    const deadline = Date.now() + 60_000;
    while (!existsSync(process.env.MOCK_GATE)) {
      if (Date.now() > deadline) throw Error('test gate timeout');
      await sleep(50);
    }
  } else await sleep(1600);
  process.send({ brief: { ok: true, verdict: 'ok' }, resultText: 'completed' });
  process.disconnect();
} else {
  const root = mkdtempSync(join(tmpdir(), 'detach-start-'));
  process.env.AGENT_FLEET_RUNS_DIR = join(root, 'runs');
  mkdirSync(process.env.AGENT_FLEET_RUNS_DIR);
  process.env.FLEET_DETACH_START_TIMEOUT_MS = '100';
  async function waitClosed(ids) {
    // waitDetached sees the first terminal write, before slot release and the
    // final log append. Keep the fixture alive through the last supervisor write.
    const pending = new Set(ids);
    const deadline = Date.now() + 10_000;
    while (pending.size) {
      for (const id of pending) {
        if (existsSync(join(process.env.AGENT_FLEET_RUNS_DIR, id + '.closed'))) pending.delete(id);
      }
      if (!pending.size) break;
      assert(Date.now() < deadline, 'supervisor cleanup did not finish: ' + [...pending].join(', '));
      await sleep(20);
    }
  }
  try {
    const options = { cwd: root, model: 'gpt-test', noWait: true };
    process.env.MOCK_SLOW_START = '1';
    process.env.FLEET_LINE='nextspace-main';
    const slow = await launchDetached(self, ['execute'], { ...options, name: 'slow' });
    assert.equal(readState(slow).watchLine,'nextspace-main');
    delete process.env.FLEET_LINE;
    assert.ok(readState(slow).readyAt, 'slow boot must have a durable admission receipt');
    delete process.env.MOCK_SLOW_START;
    process.env.MOCK_LOST_READY = '1';
    const lost = await launchDetached(self, ['execute'], { ...options, name: 'lost' });
    assert.ok(readState(lost).readyAt, 'lost IPC acknowledgement recovers from durable receipt');
    delete process.env.MOCK_LOST_READY;
    assert.equal(await waitDetached(slow, { quiet: true, timeout: 30 }), 0);
    assert.equal(await waitDetached(lost, { quiet: true, timeout: 30 }), 0);

    // Initial heartbeat before queue registration must not be mistaken for ready:
    // the second task is explicitly rejected due to a still-active identical name.
    process.env.MOCK_GATE = join(root,'release');
    const first = await launchDetached(self, ['execute'], { ...options, name: 'conflict' });
    try {
      await assert.rejects(launchDetached(self, ['execute'], { ...options, name: 'conflict' }), /任务名或报告.*冲突/);
    } finally {
      writeFileSync(process.env.MOCK_GATE,'release');
      delete process.env.MOCK_GATE;
    }
    assert.equal(await waitDetached(first, { quiet: true, timeout: 30 }), 0);
    // The rejected supervisor also releases its slot. All four must be
    // finished before the stale-lock fixture takes exclusive ownership.
    const previous = listDetached().map(record => record.runId);
    assert.equal(previous.length, 4);
    await waitClosed(previous);
    const recovered = await launchDetached(self,['copy','--agent-mode','--prompt','original'],{...options,model:'agy',name:'recover'});
    assert.equal(await waitDetached(recovered,{quiet:true,timeout:30}),0);
    await waitClosed([recovered]);
    assert.equal(readState(recovered).sessionId,'old-session');
    assert.equal(readState(recovered).status,'done');
    console.log('PASS interrupted worker continues in same slot and session');
    process.env.FLEET_NETWORK_RETRY_DELAYS_MS='1,2,3';
    process.env.MOCK_CRASH_TRACE=join(root,'crashes');
    const crashed=await launchDetached(self,['copy','--agent-mode','--prompt','original'],{...options,model:'agy',name:'crash'});
    delete process.env.FLEET_NETWORK_RETRY_DELAYS_MS;
    delete process.env.MOCK_CRASH_TRACE;
    assert.notEqual(await waitDetached(crashed,{quiet:true,timeout:30}),0);
    await waitClosed([crashed]);
    assert.equal(readState(crashed).status,'failed');
    assert.equal(readState(crashed).sessionId,'old-session');
    assert.equal(readFileSync(join(root,'crashes'),'utf8'),'023');
    console.log('PASS consecutive worker exits release the slot');
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, '.queue-lock'), '', {flag:'wx'});
    const batch = await Promise.all(Array.from({length:20}, (_,i) =>
      launchDetached(self,['execute'],{...options,name:'concurrent-'+i})));
    assert.equal(new Set(batch).size,20);
    for (const id of batch) assert(readState(id).readyAt);
    const results = await Promise.all(batch.map(id => waitDetached(id,{quiet:true,timeout:120})));
    assert(results.every(code => code === 0));
    assert(batch.every(id => readState(id).status === 'done'));
    await waitClosed(batch);
    console.log('PASS 20 concurrent detached launches, durable receipts and terminal results');
    console.log('PASS slow startup, lost IPC, durable ready and queue rejection');
  } catch (error) {
    // A cleanup error must not replace the original assertion failure.
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'launch and cleanup failed'); }
    throw error;
  }
  rmSync(root, { recursive: true, force: true });
}
