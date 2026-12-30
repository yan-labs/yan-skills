import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root = mkdtempSync(join(tmpdir(), 'say-warning-'));
const runs = join(root, 'runs'), home = join(root, 'home'), watch = join(root, 'watch');
for (const dir of [runs, home, watch]) mkdirSync(dir, {recursive:true});
Object.assign(process.env, {HOME:home, AGENT_FLEET_RUNS_DIR:runs, FLEET_WATCH_DIR:watch, FLEET_MACHINE:'mini', FLEET_OWNER:'operator', FLEET_SAY_WARNING_MS:'1'});
const {appendInbox, acknowledgeMail} = await import('../src/inbox.mjs');
const {deliverSay} = await import('../src/control.mjs');
const fleet = new URL('../bin/fleet', import.meta.url).pathname;
const fleetRoot = new URL('..', import.meta.url).pathname;
const wait = (extraEnv={}) => spawnSync(fleet, ['wait','--owner','operator','--follow','--batch-asks','--interval=15m','--timeout=400ms'], {env:{...process.env, ...extraEnv}, encoding:'utf8', timeout:10000});
const selfCmd = execFileSync('ps', ['-p', String(process.pid), '-o', 'command='], {encoding:'utf8'}).trim();
const put = (id, model, status='running', extra={}) => writeFileSync(join(runs,id+'.json'), JSON.stringify({runId:id, taskId:id, detach:true, status, name:id, model, startedAt:new Date().toISOString(), heartbeatAt:new Date().toISOString(), dispatchOwner:'operator', ...extra}));
const putQueue = (id, state) => writeFileSync(join(runs,id+'.queue.json'), JSON.stringify({runId:id, state, updatedAt:Date.now()}));
const send = (id,text) => appendInbox(id,{type:'say',text}).messageId;
const mail = id => join(runs,'deferred-mail',id+'.json');
const age = id => {const x=JSON.parse(readFileSync(mail(id))); x.at=new Date(Date.now()-10000).toISOString(); writeFileSync(mail(id),JSON.stringify(x));};
put('neon','apily-neon'); put('codex','gpt-6.1-terra'); put('ended','apily-neon'); put('parked','apily-neon','parked');
const n=send('neon','改变口径'), c=send('codex','原样消息'), e=send('ended','结束消息'), p=send('parked','停等消息');
assert.match(JSON.parse(readFileSync(mail(n))).text,/先用一句话复述/);
assert.equal(JSON.parse(readFileSync(mail(c))).text,'原样消息');
assert.match(JSON.parse(readFileSync(mail(n))).text,/fleet mailbox ack/);
for (const id of [n,c,e,p]) age(id);
put('ended','apily-neon','done');
let out=wait();
assert.equal(out.status,0,out.stderr);
assert.match(out.stdout,/可能没收到：neon/);
assert.doesNotMatch(out.stdout,/结束消息|原样消息|停等消息/);
out=wait(); assert.doesNotMatch(out.stdout,/say-warning/);
put('ack','apily-neon'); const a=send('ack','已收'); age(a);
symlinkSync('ack', join(runs,'deferred-mail',a+'.claim'));
acknowledgeMail(a, 'ack');
out=wait(); assert.doesNotMatch(out.stdout,/say-warning/);

// 真实停等状态（status=running + queue.state=parked）投递时与先插话后停等扫描时均不误报
const liveOpts = {pid:process.pid, command:selfCmd, childPid:process.pid, childCommand:selfCmd};
put('parked-queue','apily-neon','running',liveOpts);
putQueue('parked-queue','parked');
const pq = deliverSay('parked-queue','队列停等消息').messageId;
assert.equal(Boolean(JSON.parse(readFileSync(mail(pq))).echoWatch), false);
assert.equal(JSON.parse(readFileSync(mail(pq))).text, '队列停等消息');
age(pq);
put('say-then-park','apily-neon','running',liveOpts);
putQueue('say-then-park','running');
const sp = deliverSay('say-then-park','运行插话后停等').messageId;
assert.equal(JSON.parse(readFileSync(mail(sp))).echoWatch, true);
age(sp);
putQueue('say-then-park','parked');
out=wait();
assert.doesNotMatch(out.stdout,/say-warning|队列停等消息|运行插话后停等/);

// 旧版协调器探针（FLEET_WAIT_PROBE=1 且无 FLEET_WAIT_SAY）不发 say-warning，不阻塞正常事件
put('legacy-probe-neon','apily-neon'); const lp=send('legacy-probe-neon','旧探针跳过'); age(lp);
const legacyProbe = wait({FLEET_WAIT_PROBE:'1'});
assert.equal(legacyProbe.status, 1, legacyProbe.stderr);
assert.equal(JSON.parse(legacyProbe.stdout.trim()).event, 'timeout');

// 跨设备监听（wait_board_pair）：单发提醒、同任务双提醒区分、同批提醒+提问+交单、重挂不重报
const pyPair = `
from concurrent.futures import ThreadPoolExecutor
import contextlib, importlib.util, io, json, os, pathlib, sys
root = pathlib.Path(sys.argv[1])
base = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('mini_pair', root / 'src/mini.py')
sys.path.insert(0, str(root / 'src'))
mini = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mini)
mini.output_closed = lambda fd: False

def mk_env(side):
    d = base / f'pair_{side}'
    for sub in ('home', 'runs', 'watch'): (d / sub).mkdir(parents=True, exist_ok=True)
    e = {**os.environ, 'HOME': str(d / 'home'), 'AGENT_FLEET_RUNS_DIR': str(d / 'runs'),
         'FLEET_WATCH_DIR': str(d / 'watch'), 'FLEET_OWNER': 'operator',
         'FLEET_DISPATCH_SESSION': 'operator', 'FLEET_SAY_WARNING_MS': '1'}
    if side == 1: e['FLEET_MACHINE'] = 'mini'
    else: e.pop('FLEET_MACHINE', None)
    return d, e

d0, e0 = mk_env(0)
d1, e1 = mk_env(1)
envs = {0: e0, 1: e1}

def fake_pair(r, command, opts, timeout, probe=None, snapshots=None):
    calls = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for side in (0, 1):
            p = dict(probe or {})
            if snapshots and side in snapshots: p['FLEET_WAIT_SEEN'] = str(snapshots[side])
            cmd = ['node', str(root / 'bin/agent-fleet.mjs'), command, *opts, '--local']
            calls.append(pool.submit(mini.board_process, cmd, timeout, {**envs[side], **p}))
        return [c.result() for c in calls]

def fake_store(r, reqs):
    calls = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for side, req in reqs.items():
            cmd = ['python3', str(root / 'src/watch-store.py'), '--serve']
            calls.append(pool.submit(mini.board_process, cmd, 5, envs[side], json.dumps(req)))
        return [c.result() for c in calls]

mini.board_pair = fake_pair
mini.board_store = fake_store

def run_wait(opts):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = mini.wait_board_pair(root, opts)
    return code, json.loads(out.getvalue().strip().splitlines()[-1]), err.getvalue()

seed = '''
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const runs = process.env.AGENT_FLEET_RUNS_DIR;
const { appendInbox } = await import(process.argv[1]);
const now = new Date().toISOString();
writeFileSync(join(runs, 'pneon.json'), JSON.stringify({runId:'pneon',taskId:'pneon',detach:true,status:'running',name:'pneon',model:'apily-neon',startedAt:now,heartbeatAt:now,dispatchOwner:'operator'}));
for (const t of ['提醒甲', '提醒乙']) {
  const id = appendInbox('pneon', {type:'say', text:t}).messageId;
  const p = join(runs, 'deferred-mail', id + '.json');
  const row = JSON.parse(readFileSync(p, 'utf8'));
  row.at = new Date(Date.now() - 10000).toISOString();
  writeFileSync(p, JSON.stringify(row));
}
'''
import subprocess
subprocess.run(['node', '--input-type=module', '-e', seed, str(root / 'src/inbox.mjs')], env=e1, check=True)
code, payload, err = run_wait(['--owner', 'operator', '--follow', '--batch-asks', '--interval=15m', '--timeout=500ms'])
assert code == 0 and payload['event'] == 'say-warning' and len(payload['events']) == 2, (code, payload, err)
assert '跨设备监听有设备异常' not in err and '可能没收到：pneon，提醒甲' in err and '可能没收到：pneon，提醒乙' in err, err
code2, payload2, err2 = run_wait(['--owner', 'operator', '--follow', '--batch-asks', '--interval=15m', '--timeout=400ms'])
assert code2 == 1 and payload2['event'] == 'timeout' and payload2['events'] == [] and '跨设备监听有设备异常' not in err2, (code2, payload2, err2)

# 同批：提醒 + 提问 + 交单
seed_mix = '''
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const runs = process.env.AGENT_FLEET_RUNS_DIR;
const { appendInbox } = await import(process.argv[1]);
const now = new Date().toISOString();
const id = appendInbox('pneon', {type:'say', text:'同批提醒'}).messageId;
const p = join(runs, 'deferred-mail', id + '.json');
const row = JSON.parse(readFileSync(p, 'utf8'));
row.at = new Date(Date.now() - 10000).toISOString();
writeFileSync(p, JSON.stringify(row));
writeFileSync(join(runs, 'pask.json'), JSON.stringify({runId:'pask',taskId:'pask',detach:true,status:'running',name:'pask',model:'gpt-6.1-terra',startedAt:now,heartbeatAt:now,dispatchOwner:'operator'}));
writeFileSync(join(runs, 'pask.asks'), JSON.stringify({id:'a1',runId:'pask',kind:'decision',text:'请裁定',at:now}) + '\\\\n');
writeFileSync(join(runs, 'pdone.json'), JSON.stringify({runId:'pdone',taskId:'pdone',detach:true,status:'done',verdict:'ok',name:'pdone',model:'gpt-6.1-terra',startedAt:now,heartbeatAt:now,finishedAt:now,dispatchOwner:'operator'}));
'''
subprocess.run(['node', '--input-type=module', '-e', seed_mix, str(root / 'src/inbox.mjs')], env=e1, check=True)
code3, payload3, err3 = run_wait(['--owner', 'operator', '--follow', '--interval=0', '--timeout=500ms'])
assert code3 == 0 and sorted(x['event'] for x in payload3['events']) == ['pending', 'say-warning', 'terminal'], (code3, payload3, err3)
assert '跨设备监听有设备异常' not in err3 and '可能没收到：pneon，同批提醒' in err3, err3
`;
const pairOut = spawnSync('python3', ['-c', pyPair, fleetRoot, root], {env:process.env, encoding:'utf8', timeout:30000});
assert.equal(pairOut.status, 0, pairOut.stderr || pairOut.stdout);

rmSync(root, {recursive:true, force:true});
console.log('say warning fixtures passed');
