import base64
import json
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch
import io
from contextlib import redirect_stdout

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'src'))
import mini

os.environ.setdefault('FLEET_STRICT', '1')

# 远端就绪检查按通道探测：agy 订阅单探 agy，网关 Neon 单只查 Apily 凭据，不因远端缺 agy 被误拒。
assert mini.probe_kind({'to': 'gemini'}) == 'gemini-sub'
assert mini.probe_kind({'to': 'gemini', 'model': 'apily-neon'}) == 'apily'
assert mini.probe_kind({'to': 'gpt', 'model': 'apily-neon'}) == 'gpt'
# 百炼渠道只看 BAILIAN_API_KEY，不要求远端装了 agy。
for _model in ('bailian-qwen4-max', 'bailian-deepseek-flash'):
    assert mini.probe_kind({'to': 'gemini', 'model': _model}) == 'bailian', _model
_mini_source = (root / 'src/mini.py').read_text()
assert "if kind=='gemini-sub':" in _mini_source and "'apily':'APILY_AGENT_FLEET_API_KEY'" in _mini_source
assert "kind in ('gemini','gemini-sub')" not in _mini_source
assert "'bailian':'BAILIAN_API_KEY'" in _mini_source

# Run the exact doctor payload locally with a distinct execution-machine home and ledger.
with tempfile.TemporaryDirectory() as tmp:
    local, remote = Path(tmp) / 'local', Path(tmp) / 'remote'
    repo = remote / 'source'
    binary = repo / 'agent-fleet/bin/fleet'
    binary.parent.mkdir(parents=True)
    binary.touch()
    project = remote / 'project'
    scene = local / 'project/.agent-fleet/scenes/remote-used.md'
    scene.parent.mkdir(parents=True)
    scene.write_text('---\n{}\n---\n规则\n')
    os.utime(scene, (1, 1))
    ledger = remote / '.agent-fleet/ledger.jsonl'
    ledger.parent.mkdir()
    ledger.write_text(json.dumps({'project': str(project), 'scenes': ['remote-used'], 'startedAt': '2099-01-01T00:00:00Z'}))
    def run_remote(script, payload, **kwargs):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        return subprocess.run([sys.executable, '-c', script, data],
                              env={**os.environ, 'HOME': str(remote), 'AGENT_FLEET_LEDGER': str(ledger)},
                              capture_output=True, text=True, **kwargs)
    spec = importlib.util.spec_from_file_location('fleet_doctor', root / 'src/fleet-go.py')
    go = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(go)
    cmd = go.command({'to': 'gemini', 'name': 'research', 'brief': '/tmp/b', 'report': '/tmp/r', 'type': 'research'})
    # 回归：网关路由探测结果和最终派发命令必须是同一个判定。
    # 最终 runner（bin/agent-fleet.mjs 的 fleet copy）把以 apily- / bailian- 开头的 --model 送进网关，其余落到 agy。
    runner_source = (root / 'bin/agent-fleet.mjs').read_text()
    assert "options.flags.model?.startsWith('apily-')" in runner_source, 'fleet copy 的网关判定变了，这条回归要跟着改'
    apily_meta = {'to': 'gemini', 'name': 'apily-check', 'brief': '/tmp/b', 'report': '/tmp/r', 'model': 'apily-neon'}
    apily_cmd = go.command(apily_meta)
    sent = apily_cmd[apily_cmd.index('--model') + 1]
    assert sent == 'apily-neon', sent
    assert apily_cmd[:2] == ['fleet', 'copy'] and '--type' not in apily_cmd and '--agent-mode' not in apily_cmd
    assert mini.probe_kind(apily_meta) == 'apily'
    assert go.order_key('gemini', 'apily-neon') == 'apily'
    # 百炼渠道：两个模型都从 fleet copy 的网关分支出去（不带 --xhigh/--agent-mode），调遣令通道是 bailian，探测只看 BAILIAN_API_KEY。
    assert "options.flags.model?.startsWith('bailian-')" in runner_source, 'fleet copy 的百炼判定变了，这条回归要跟着改'
    for model in ('bailian-qwen4-max', 'bailian-deepseek-flash'):
        bl_meta = {'to': 'gemini', 'name': 'bl', 'brief': '/tmp/b', 'report': '/tmp/r', 'model': model}
        bl_cmd = go.command(bl_meta)
        assert bl_cmd[:2] == ['fleet', 'copy'] and bl_cmd[bl_cmd.index('--model') + 1] == model, bl_cmd
        assert '--agent-mode' not in bl_cmd and '--xhigh' not in bl_cmd and '--type' not in bl_cmd, bl_cmd
        assert go.via_gateway('gemini', model) and go.order_key('gemini', model) == 'bailian', model
        assert mini.probe_kind(bl_meta) == 'bailian', model
    # 反向：不带路由名、或路由名进不了 runner 网关分支的，探测和通道都按 agy 订阅。
    for model in (None, '', 'gemini-4-neon', 'unknown-gateway'):
        assert mini.probe_kind({'to': 'gemini', 'model': model}) == 'gemini-sub', model
        assert go.order_key('gemini', model) == 'gemini', model
        assert not go.via_gateway('gemini', model), model
    assert cmd[cmd.index('--type') + 1] == 'research'
    out = io.StringIO()
    with patch.dict(os.environ, {'HOME': str(local), 'AGENT_FLEET_LEDGER': str(local / 'missing-ledger')}), \
         patch.multiple(mini, on_mini=lambda: False, call=run_remote, REMOTE_BIN=str(binary),
                        LOCAL_HOME=str(local.resolve()), REMOTE_HOME=str(remote.resolve())), redirect_stdout(out):
        go.doctor(scene.parents[2].resolve())
    assert '## 远端执行机\n源码仓：未取到' in out.getvalue(), out.getvalue()
    assert '候选删除场景 remote-used' not in out.getvalue(), out.getvalue()

    # 诊断在本地和远端各领先 5 条时都不报警，任一边达到 6 条即报警，且不改检查对象。
    config, peer = local / 'config', remote / 'config'
    def git(cwd, *args):
        return subprocess.check_output(['git', '-C', str(cwd), '-c', 'user.name=test',
                                        '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
                                        *args], text=True, env={**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null'}).strip()

    def diagnose():
        out = io.StringIO()
        with patch.dict(os.environ, {'HOME': str(local)}), redirect_stdout(out):
            go.machine_checks(repo, config)
        return out.getvalue()

    peer.mkdir()
    git(peer, 'init', '-q', '-b', 'main')
    git(peer, 'commit', '-qm', 'seed', '--allow-empty')
    git(local, 'clone', '-q', str(peer), str(config))
    before = git(config, 'rev-parse', '@{upstream}')
    for n in range(5):
        for side in (config, peer):
            git(side, 'commit', '-qm', side.parent.name + str(n), '--allow-empty')
    assert '警告：全局配置仓' not in diagnose()
    git(peer, 'commit', '-qm', 'sixth remote', '--allow-empty')
    assert '警告：全局配置仓领先 5 条、落后 6 条' in diagnose()
    assert git(config, 'rev-parse', '@{upstream}') == before
    assert not (config / '.git/FETCH_HEAD').exists()
    git(config, 'commit', '-qm', 'sixth local', '--allow-empty')
    git(config, 'remote', 'set-url', 'origin', str(local / 'offline'))
    assert '警告：全局配置仓领先 6 条、落后 0 条（按上次拉取记录）' in diagnose()

# Empty environment overrides must not mask configured Mini paths.
with tempfile.TemporaryDirectory() as home:
    config = Path(home) / '.agent-fleet/mini.json'
    config.parent.mkdir()
    config.write_text(json.dumps({'remote_home': '/remote', 'bin': '/remote/fleet'}))
    env = dict(os.environ, HOME=home, FLEET_MINI_HOME='', FLEET_MINI_BIN='')
    result = subprocess.run([sys.executable, '-c', 'import mini; print(bool(mini.REMOTE_HOME), bool(mini.REMOTE_BIN))'], env={**env, 'PYTHONPATH': str(root / 'src')}, capture_output=True, text=True)
    assert result.stdout.strip() == 'True True'

mini.LOCAL_HOME = '/home/a'
mini.REMOTE_HOME = '/home/b'
mini.REMOTE_BIN = '/home/b/fleet'

assert mini.remote_path('/home/a/Project/x') == '/home/b/Project/x'
assert mini.remote_path('/home/b/.agent-reports/only-mini.md') == '/home/b/.agent-reports/only-mini.md'
assert mini.rewrite_brief('读取 /home/b/.agent-reports/only-mini.md') == '读取 /home/b/.agent-reports/only-mini.md'
assert mini.remote_path('/home/a-archive') == '/home/a-archive'
assert mini.rewrite_brief('正文 /home/a/keep\n- 文本 /home/a/keep\n- /home/a/file\n') == '正文 /home/b/keep\n- 文本 /home/b/keep\n- /home/b/file\n'
assert not mini.referenced_paths('A/C P50/P95 fu/Bin Redis/DB Java/前端代码里找 private/input.txt')
assert mini.referenced_paths('~/.agent-reports/2026-11-0*/x.md') == [str(Path.home() / '.agent-reports')]
assert mini.referenced_paths('/tmp/2026-11-1{4,5}/x') == ['/tmp/2026-11-14/x', '/tmp/2026-11-15/x']
assert mini.referenced_paths('/tmp/report[0-9].md /tmp/report?.md /tmp/*/x.md') == ['/tmp']
assert mini.referenced_paths('--read private/input.txt --write ./out* --cwd ../project') == []
assert mini.rewrite_brief('REPORT: /home/a/r\n普通内容 /home/a-archive') == 'REPORT: /home/b/r\n普通内容 /home/a-archive'
assert mini.referenced_paths('./private/input $HOME/note') == [str(Path.home() / 'note')]
assert mini.local_path('/home/b/Project/x') == '/home/a/Project/x'
assert '/home/a/.agent-reports/rules-slim' in mini.referenced_paths('读取 /home/a/.agent-reports/rules-slim，或 ~/notes')
assert mini.referenced_paths('/home/a/kollab-chain-audit.md「缺陷 7」') == ['/home/a/kollab-chain-audit.md']
for punctuation in '「」『』（）【】，。、；：！？“”‘’\u3000':
    assert mini.referenced_paths('/home/a/file.md' + punctuation + '说明') == ['/home/a/file.md']
assert not mini.referenced_paths('https://example.com/a ../x /api/foo `/api/events`')
with patch.object(mini, 'call', return_value=subprocess.CompletedProcess([], 0, json.dumps({'missing':['/home/b/a'], 'ready':False}), '')):
    with patch.dict(os.environ, {'FLEET_STRICT': '1'}):
        reason = mini.preflight({'to':'claude'}, ['/home/a/a'])
        assert 'Mini 缺少路径：/home/b/a' in reason and 'claude 通道不可用' in reason
    with patch.dict(os.environ, {'FLEET_STRICT': '0'}):
        reason = mini.preflight({'to':'claude'}, ['/home/a/a'])
        assert 'Mini 缺少路径：/home/b/a' not in reason and 'claude 通道不可用' in reason
with patch.object(mini, 'call', return_value=subprocess.CompletedProcess([], 0, json.dumps({'missing':[], 'ready':True}), '')) as remote:
    assert mini.preflight({'to':'gpt', 'name':'unit', 'report':'/tmp/report.md'}, ['/tmp/unit/', '/tmp/report.md', '/tmp/report.checkpoint.md', '/tmp/input']) is None
    assert remote.call_args.args[1]['paths'][-1:] == ['/tmp/input']
with patch.object(mini, 'call', return_value=subprocess.CompletedProcess([], 0, json.dumps({'missing':[], 'ready':True}), '')) as remote:
    for separator in (',', '、', '，', '\n', '； ', ';', ' '):
        paths = ['/home/a/one' + separator + '/home/a/two']
        assert mini.preflight({'to':'gpt', 'object': {'writes': paths}}, []) is None
        assert remote.call_args.args[1]['paths'] == ['/home/b/one', '/home/b/two']
assert mini.split_paths(['/tmp/path with spaces，~/one\n$HOME/two']) == [
    '/tmp/path with spaces', '~/one', '$HOME/two']
with patch.object(mini, 'call', return_value=subprocess.CompletedProcess([], 0, json.dumps({'missing':[], 'ready':True}), '')) as remote:
    assert mini.preflight({'to':'gpt', 'object': {'writes':['/home/a/2026-11-1{4,5}']}}, []) is None
    assert remote.call_args.args[1]['paths'] == ['/home/b/2026-11-14', '/home/b/2026-11-15']

for first in (subprocess.TimeoutExpired('mm', 75), subprocess.CompletedProcess([], 0, '{"timed_out":true}', '')):
    good = subprocess.CompletedProcess([], 0, '{"missing":[],"ready":true}', '')
    with patch.object(mini, 'call', side_effect=[first, good]) as remote:
        assert mini.preflight({'to':'gpt'}, []) is None
        assert remote.call_count == 2 and remote.call_args.kwargs['timeout'] == 75
with patch.object(mini, 'call', side_effect=subprocess.TimeoutExpired('mm', 75)) as remote:
    assert mini.preflight({'to':'gpt'}, []) == 'Mini 环境检查超时（负载高）'
    assert remote.call_count == 2

with tempfile.TemporaryDirectory() as d:
    root_fixture = Path(d)
    (root_fixture / 'src').mkdir()
    (root_fixture / 'src/env.mjs').write_text('export function loadEnvFile() {} export function loadRuntimeEnv() {}')
    (root_fixture / 'bin').mkdir()
    (root_fixture / 'bin/claude').write_text('#!/bin/sh\nexit 0\n')
    (root_fixture / 'bin/claude').chmod(0o755)
    def run_preflight_script(script, payload, timeout=30):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        return subprocess.run([sys.executable, '-c', script, data], capture_output=True, text=True)
    with patch.object(mini, 'REMOTE_HOME', d), patch.object(mini, 'REMOTE_BIN', str(root_fixture / 'bin/fleet')), patch.object(mini, 'call', run_preflight_script), patch.dict(os.environ, {'ANTHROPIC_CREDIT_API_KEY': 'test-only', 'PATH': str(root_fixture / 'bin') + os.pathsep + os.environ['PATH']}):
        assert mini.preflight({'to':'claude'}, []) is None
    (root_fixture / 'bin/claude').write_text('#!/bin/sh\nexit 1\n')
    with patch.object(mini, 'REMOTE_HOME', d), patch.object(mini, 'REMOTE_BIN', str(root_fixture / 'bin/fleet')), patch.object(mini, 'call', run_preflight_script), patch.dict(os.environ, {'PATH': str(root_fixture / 'bin') + os.pathsep + os.environ['PATH']}):
        assert 'claude 通道不可用' in mini.preflight({'to':'claude'}, [])

with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    brief = tmp / 'brief.md'; brief.write_text('REPORT: /home/a/a\n/read /home/a/b')
    meta = {'brief': str(brief), 'report': '/home/a/report.md', 'name': 'unit', 'watchLine': 'nextspace-main'}
    mini.STORE = tmp / 'records'
    got = {}
    def call(script, payload, timeout=30):
        got.update(payload)
        return subprocess.CompletedProcess([], 0, 'runId: run-123\n', '')
    with patch.object(mini, 'call', call), patch.object(mini, 'wait', return_value=0):
        assert mini.launch(meta, ['fleet','code',str(brief),'--report',meta['report']]) == 0
    assert got['line'] == 'nextspace-main'
    assert got['args'] == [mini.REMOTE_BIN,'code',str(brief),'--report','/home/b/report.md','--no-wait']
    assert '/home/b/a' in got['files'][str(brief)]
    assert mini.find('run-123')['name'] == 'unit'
    local = tmp / 'local-runs'; local.mkdir()
    (local / 'local.json').write_text(json.dumps({'runId':'local-id','name':'unit','status':'done','startedAt':'2026-11-10T12:00:00.000Z'}))
    (mini.STORE / 'run-123.json').write_text(json.dumps({'id':'run-123','name':'unit','startedAt':'2026-11-10T11:00:00.000Z'}))
    with patch.dict(os.environ, {'AGENT_FLEET_RUNS_DIR':str(local)}):
        (local / '.wait-any-test.json').write_text(json.dumps([{'runId': 'hidden', 'name': 'unit'}]))
        (local / '.hidden.json').write_text(json.dumps({'runId': 'hidden', 'name': 'unit', 'startedAt': '2099'}))
        (local / 'array.json').write_text(json.dumps(['not a run']))
        (local / 'null.json').write_text('null')
        (local / 'local-id.queue.json').write_text(json.dumps({'runId':'local-id','name':'unit','state':'running','startedAt':12345}))
        assert mini.find('unit')['id'] == 'local-id'
        (local / 'local.json').write_text(json.dumps({'runId':'local-id','name':'unit','status':'running','startedAt':'2026-11-10T10:00:00.000Z'}))
        assert mini.find('unit')['id'] == 'run-123'
        assert mini.find('run-123')['id'] == 'run-123'
        (local / 'exact-id.json').write_text(json.dumps({'runId':'exact-id','name':'exact','status':'running'}))
        assert mini.find('exact-id') == {'id':'exact-id','name':'exact','startedAt':'','local':True}
    # fleet-go read 最新同名记录在本机且没有报告时，不向 Mini 查询旧任务。
    local_home = tmp / 'cli-home'
    mini_records = local_home / '.agent-fleet/mini-runs'; mini_records.mkdir(parents=True)
    (mini_records / 'old.json').write_text(json.dumps({'id':'2026-11-10T10-00-00-000Z-detach-old','name':'same','report':'/home/a/r'}))
    (local / 'same.json').write_text(json.dumps({'runId':'2026-11-10T12-00-00-000Z-detach-new','name':'same','startedAt':'2026-11-10T12:00:00.000Z'}))
    env = dict(os.environ, HOME=str(local_home), AGENT_FLEET_RUNS_DIR=str(local))
    result = subprocess.run([str(root/'bin/fleet-go'), 'read', 'same'], env=env, text=True, capture_output=True)
    assert result.returncode == 1 and '找不到唯一的本机报告' in result.stderr
    pulled = tmp/'pulled.md'
    row = {'status':'done', 'verdict':'ok', 'resultPath':'/home/b/.agent-fleet/runs/run-123.result.md'}
    data = base64.b64encode('/home/b/result\nsecond\nthird\n'.encode()).decode()
    with patch.object(mini, 'progress_chunk', return_value={'offset':0,'lines':[]}), patch.object(mini, 'wait_events', return_value=['help：fixture']) as receipt, patch.object(mini, 'query', side_effect=[ConnectionError(), row]), patch.object(mini.time, 'sleep'), patch.object(mini, 'call', return_value=subprocess.CompletedProcess([],0,json.dumps(data),'')), patch.dict(os.environ, {'HOME':str(tmp)}, clear=False):
        assert mini.wait({'id':'run-123','report':str(pulled)}) == 0
        receipt.assert_called_once_with('run-123', True)
        assert not pulled.exists()
        assert mini.read({'id':'run-123','report':str(pulled)}, 'report', pull=True, row=row) == 0
    assert pulled.read_text().startswith('/home/b/result')
    with patch.object(mini, 'progress_chunk', return_value={'offset':0,'lines':[]}), patch.object(mini, 'wait_events', side_effect=ConnectionError()), patch.object(mini, 'query', return_value={'status':'failed', 'verdict':'fail', 'exitCode':1, 'resultPath':None}):
        assert mini.wait({'id':'failed-run','report':str(tmp/'absent.md')}) == 1
    with patch.object(mini, "MM", str(tmp / "missing-mm")):
        assert not mini.available()
    status_bin = tmp/'status-bin'; status_bin.mkdir()
    status_fleet = status_bin/'fleet'
    status_fleet.write_text('''#!/bin/sh
echo '[{"runId":"old-run","status":"done"}]'
''')
    status_fleet.chmod(0o755)
    def local_call(script, payload, timeout=30, kill_group=False):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        return subprocess.run([sys.executable, '-c', script, data], capture_output=True, text=True)
    launch_bin = tmp/'launch-bin'; launch_bin.mkdir()
    launch_fleet = launch_bin/'fleet'
    line_record = tmp / 'line-env'
    launch_fleet.write_text(f'''#!/bin/sh
if [ "$1" = status ]; then echo "[]"; exit 0; fi
printf '%s\n' "$FLEET_LINE" "${{FLEET_CODEX_MEMORIES-unset}}" "${{FLEET_CODEX_EFFORT-unset}}" > {line_record}
echo "runId: directory-run"
''')
    launch_fleet.chmod(0o755)
    for configured in (launch_bin, launch_fleet):
        for local_codex, expected in (({}, ['unset', 'high']), ({'FLEET_CODEX_MEMORIES': '1', 'FLEET_CODEX_EFFORT': 'xhigh'}, ['1', 'xhigh'])):
            def launch_call(script, payload, timeout=30):
                with patch.dict(os.environ, {'FLEET_CODEX_EFFORT': 'high'}):
                    os.environ.pop('FLEET_CODEX_MEMORIES', None)
                    return local_call(script, payload, timeout)
            with patch.object(mini, 'REMOTE_BIN', str(configured)), patch.object(mini, 'call', launch_call), patch.object(mini, 'wait', return_value=0), patch.object(mini.os, 'getcwd', return_value=str(tmp)), patch.dict(os.environ, local_codex):
                for key in ('FLEET_CODEX_MEMORIES', 'FLEET_CODEX_EFFORT'):
                    if key not in local_codex:
                        os.environ.pop(key, None)
                assert mini.launch({**meta, 'report': str(tmp/'report.md')}, ['fleet', 'code', str(brief), '--report', str(tmp/'report.md')]) == 0
                assert line_record.read_text().splitlines() == ['nextspace-main', *expected]
                assert mini.forward(['status']) == 0
    # 远端派发必须透传 explicit_route / requested_route / reroute_reason / order_override 环境变量
    route_env_record = tmp / 'route-env'
    launch_fleet.write_text(f'''#!/bin/sh
if [ "$1" = status ]; then echo "[]"; exit 0; fi
printf '%s\n' "${{FLEET_EXPLICIT_ROUTE-unset}}" "${{FLEET_REQUESTED_ROUTE-unset}}" "${{FLEET_REROUTE_REASON-unset}}" "${{FLEET_ORDER_OVERRIDE-unset}}" > {route_env_record}
echo "runId: route-env-run"
''')
    with patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini, 'call', local_call), patch.object(mini, 'wait', return_value=0), patch.object(mini.os, 'getcwd', return_value=str(tmp)):
        auto_meta = {**meta, 'report': str(tmp/'report.md'), 'explicit_route': False, 'requested_route': '未点名（默认）', 'reroute_reason': 'apily 停用改走 agy'}
        assert mini.launch(auto_meta, ['fleet', 'copy', str(brief), '--report', str(tmp/'report.md')]) == 0
        assert route_env_record.read_text().splitlines() == ['0', '未点名（默认）', 'apily 停用改走 agy', 'unset']
        override_meta = {**meta, 'report': str(tmp/'report.md'), 'explicit_route': True, 'requested_route': 'apily-neon（Apily 接口）', 'order_override': '紧急验证'}
        assert mini.launch(override_meta, ['fleet', 'copy', str(brief), '--report', str(tmp/'report.md'), '--model', 'apily-neon']) == 0
        assert route_env_record.read_text().splitlines() == ['1', 'apily-neon（Apily 接口）', 'unset', '紧急验证']
    cwd_record = tmp / 'readonly-cwd'
    launch_fleet.write_text(f'#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; exit 0; fi\npwd > {cwd_record}\necho "runId: readonly-run"\n')
    with patch.object(mini, 'REMOTE_HOME', str(tmp)), patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini, 'call', local_call), patch.object(mini, 'wait', return_value=0), patch.object(mini.os, 'getcwd', return_value=str(tmp)), patch.dict(os.environ, {'TMPDIR': str(tmp)}):
        assert mini.launch({**meta, 'report': str(tmp/'report.md'), 'temporary_cwd': True}, ['fleet', 'code', str(brief)]) == 0
    isolated = Path(cwd_record.read_text().strip())
    assert isolated.name.startswith('fleet-readonly-') and not list(isolated.iterdir())
    isolated.rmdir()
    launch_fleet.write_text('#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; exit 0; fi\necho "runId: directory-run"\n')
    # A dispatcher-only cwd must not prevent Mini launch; use the brief repository.
    fallback_brief = tmp/'fallback.md'; fallback_brief.write_text(f'仓库: {tmp}\n')
    with patch.object(mini, 'REMOTE_HOME', str(tmp)), patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini, 'call', local_call), patch.object(mini, 'wait', return_value=0), patch.object(mini.os, 'getcwd', return_value=str(tmp/'absent')):
        output = io.StringIO()
        with redirect_stdout(output):
            assert mini.launch({'brief':str(fallback_brief), 'report':str(tmp/'report.md'), 'name':'fallback'}, ['fleet','code',str(fallback_brief),'--report',str(tmp/'report.md')]) == 0
        assert 'Mini 工作目录不存在，改用：' + str(tmp) in output.getvalue()
    # Missing report inputs and writable directories sync before Mini launch.
    source_home = tmp / 'source-home'; source_home.mkdir()
    target_home = tmp / 'target-home'; target_home.mkdir()
    source_reports = source_home / '.agent-reports'
    source_file = source_reports / 'day' / 'brief-input.md'; source_file.parent.mkdir(parents=True)
    source_file.write_text('input content')
    source_dir = source_reports / 'new-output'
    existing_dir = source_reports / 'existing'; existing_dir.mkdir()
    (existing_dir / 'nested').mkdir(); (existing_dir / 'nested/data.md').write_text('nested')
    remote_file = target_home / '.agent-reports/day/brief-input.md'
    remote_dir = target_home / '.agent-reports/new-output'
    fake_bin = tmp / 'sync-bin'; fake_bin.mkdir()
    codex = fake_bin / 'codex'; codex.write_text('#!/bin/sh\nexit 0\n'); codex.chmod(0o755)
    sync_meta = {'to':'gpt', 'writes':[str(source_dir)], 'brief':str(brief), 'report':str(source_reports/'result.md'), 'name':'sync'}
    with patch.object(mini, 'LOCAL_HOME', str(source_home)), patch.object(mini, 'REMOTE_HOME', str(target_home)), patch.object(mini, 'call', local_call), patch.object(mini, 'wait', return_value=0), patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini.os, 'getcwd', return_value=str(tmp)), patch.dict(os.environ, {'PATH':str(fake_bin)+':'+os.environ['PATH']}):
        remote_only = target_home / '.agent-reports/day/remote-only.md'; remote_only.parent.mkdir(parents=True); remote_only.write_text('remote')
        assert mini.preflight(sync_meta, [str(remote_only), str(source_file), str(source_dir), str(existing_dir)]) is None
        assert remote_file.read_text() == 'input content' and source_dir.is_dir() and remote_dir.is_dir()
        assert (target_home / '.agent-reports/existing/nested/data.md').read_text() == 'nested'
        assert mini.launch(sync_meta, ['fleet','code',str(brief),'--report',sync_meta['report']]) == 0
        with patch.dict(os.environ, {'FLEET_STRICT': '1'}):
            assert '缺少路径' in mini.preflight(sync_meta, [str(source_home/'missing-repo')])
        runs = target_home / '.agent-fleet/runs'; runs.mkdir(parents=True)
        historical = target_home / '.agent-reports/day/historical.md'
        result = runs / 'old.result.md'; result.write_text('historical result')
        (runs / '.wait-any-x.json').write_text('[]')
        (runs / 'other-array.json').write_text('[1, 2]')
        (runs / 'old.json').write_text(json.dumps({'status':'done','reportPath':str(historical),'resultPath':str(result)}))
        assert mini.preflight(sync_meta, [str(historical)]) is None
        assert historical.read_text() == 'historical result'
        historical.unlink()
        (runs / 'old.json').write_text(json.dumps({'status':'running','reportPath':str(historical),'resultPath':str(result)}))
        with patch.dict(os.environ, {'FLEET_STRICT': '1'}):
            assert '缺少路径' in mini.preflight(sync_meta, [str(historical)])

        with patch.object(mini, 'sync_reports', side_effect=OSError('failed')):
            assert '同步失败' in mini.preflight(sync_meta, [str(source_reports/'missing')])
        # 本机改过的输入（含 --body 正文）覆盖 Mini 旧副本；Mini 较新的不动。
        body = source_reports / 'day' / 'task.body.md'; body.write_text('新正文')
        remote_body = target_home / '.agent-reports/day/task.body.md'; remote_body.write_text('旧正文')
        os.utime(remote_body, (1000, 1000))
        remote_file.write_text('Mini 上更新的内容')
        os.utime(source_file, (1000, 1000))
        out = io.StringIO()
        with redirect_stdout(out):
            assert mini.preflight({**sync_meta, 'body': str(body)}, [str(source_file)]) is None
        assert remote_body.read_text() == '新正文' and '（覆盖）' in out.getvalue()
        assert remote_file.read_text() == 'Mini 上更新的内容'
        # 需要的命令：显式行 + 已知命令；否定句不算。Mini 缺命令时给出原因。
        assert mini.required_commands('先 kubectl get pods\n禁止用 aws 写\n需要命令: jq、`fleet-no-such-tool`\nkubectl logs') == ['kubectl', 'jq', 'fleet-no-such-tool']
        need = tmp / 'need.brief.md'; need.write_text('需要命令: fleet-no-such-tool\n')
        with patch.dict(os.environ, {'FLEET_STRICT': '1'}):
            reason = mini.preflight({**sync_meta, 'brief': str(need)}, [])
            assert reason.startswith(mini.TOOLS_MISSING + 'fleet-no-such-tool'), reason
    # Remote case-preserving filesystem spelling applies to the whole brief and cwd.
    project = tmp / 'PROJECT'; project.mkdir()
    (project / 'repo').mkdir()
    (project / 'writable').mkdir()
    spec = importlib.util.spec_from_file_location('fleet_go', root / 'src/fleet-go.py')
    fleet_go = importlib.util.module_from_spec(spec); spec.loader.exec_module(fleet_go)
    entry = '归类：编码；理由：测试\nREPORT: /tmp/r\n' + fleet_go.EARLY_RULE + '\n动作: 只读\n## 授权覆盖\n允许范围\n## 目标\n修复代码\n## 入口\n仓库：/home/a/Project/repo\n可写路径：/home/a/Project/writable\n'
    with patch.object(mini, 'REMOTE_HOME', str(tmp)), patch.object(mini, 'call', local_call):
        lint_brief = tmp / 'lint-default.md'; lint_brief.write_text(entry)
        with patch.dict(os.environ, {'FLEET_DEFAULT_ON': 'mini'}), patch.object(sys, 'argv', ['fleet-go', 'lint', str(lint_brief)]):
            fleet_go.main()
        fake_bin = tmp / 'fake-bin'; fake_bin.mkdir()
        codex = fake_bin / 'codex'; codex.write_text('#!/bin/sh\nexit 0\n'); codex.chmod(0o755)
        with patch.dict(os.environ, {'PATH': str(fake_bin) + ':' + os.environ['PATH']}), patch.object(mini.os, 'getcwd', return_value=str(tmp)):
            assert mini.preflight({'to':'gpt'}, ['/home/a/Project/repo', '/home/a/Project/writable']) is None
            with patch.dict(os.environ, {'FLEET_STRICT': '1'}):
                assert '缺少路径' in mini.preflight({'to':'gpt'}, ['/home/a/Project/missing'])
    case_brief = tmp / 'case.md'; case_brief.write_text(f'文件 {tmp}/Project/demo 和 `{tmp}/Project`')
    with patch.object(mini, 'REMOTE_HOME', str(tmp)), patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini, 'call', local_call), patch.object(mini, 'wait', return_value=0), patch.object(mini.os, 'getcwd', return_value=str(tmp)):
        assert mini.launch({'brief':str(case_brief),'report':str(tmp/'report.md'),'name':'case'}, ['fleet','code',str(case_brief),'--report',str(tmp/'report.md')]) == 0
    assert case_brief.read_text() == f'文件 {tmp}/PROJECT/demo 和 `{tmp}/PROJECT`'
    launch_fleet.write_text('''#!/bin/sh
echo '[{"name":"case","status":"running"}]'
''')
    case_brief.write_text(f'待同步 {tmp}/Project')
    with patch.object(mini, 'REMOTE_HOME', str(tmp)), patch.object(mini, 'REMOTE_BIN', str(launch_fleet)), patch.object(mini, 'call', local_call), patch.object(mini.os, 'getcwd', return_value=str(tmp)):
        try:
            mini.launch({'brief':str(case_brief),'report':str(tmp/'report.md'),'name':'case'}, ['fleet','code',str(case_brief)])
            raise AssertionError('the active Mini brief cannot be overwritten')
        except mini.QueueRejected as error:
            assert '运行中任务冲突' in str(error)
    assert case_brief.read_text() == f'待同步 {tmp}/Project'
    amend_script = '''import base64,json,pathlib,sys
p=json.loads(base64.b64decode(sys.argv[1]))
''' + mini.CANONICAL_SCRIPT + '''
pathlib.Path(canonical(p['path'])).write_text(canonical(p['text']))
'''
    amended = tmp / 'amended.md'
    result = local_call(amend_script, {'path':str(amended), 'text':f'修改 {tmp}/Project/demo', 'home':str(tmp)})
    assert result.returncode == 0, result.stderr
    assert amended.read_text() == f'修改 {tmp}/PROJECT/demo'
    for configured in (status_bin, status_fleet):
        with patch.object(mini, 'REMOTE_BIN', str(configured)), patch.object(mini, 'call', local_call):
            assert mini.query({'id':'old-run'})['status'] == 'done'
            # The exact remote script reads the durable handoff, even if status cache is stale.
            fixture_home = tmp / 'fallback-home'
            raw = fixture_home / '.agent-fleet/runs/old-run.json'
            raw.parent.mkdir(parents=True, exist_ok=True)
            marker = raw.with_suffix('.auto-fallback')
            marker.unlink(missing_ok=True)
            with patch.dict(os.environ, {'HOME':str(fixture_home)}):
                raw.write_text(json.dumps({'status':'failed','autoFallbackPending':True,'pid':os.getpid()}))
                assert mini.query({'id':'old-run'})['autoFallback']['active'] is True
                marker.write_text(json.dumps({'state':'starting','pid':os.getpid(),'candidate':'next'}))
                assert mini.query({'id':'old-run'})['autoFallback']['active'] is True
                marker.write_text(json.dumps({'state':'finished','exitCode':0,'candidate':'next'}))
                assert mini.query({'id':'old-run'})['autoFallback'] == {'active':False,'state':'finished','candidate':'next','exitCode':0}
                terminal = {'status':'failed','failureCode':'refusal','codexErrorCode':'cyberPolicy'}
                handoff = {'state':'finished','exitCode':1,'candidate':'astra','target':'astra-run','targetTerminal':terminal}
                marker.write_text(json.dumps(handoff))
                expected = {**handoff, 'active':False}
                assert mini.query({'id':'old-run'})['autoFallback'] == expected
                with patch.dict(os.environ, {'AGENT_FLEET_RUNS_DIR':str(raw.parent)}):
                    assert mini.wait_poll({'id':'old-run'}, 0, quiet=True)['row']['autoFallback'] == expected
    bin = tmp/'bin'; bin.mkdir()
    fleet = bin/'fleet'
    fleet.write_text('#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; exit 0; fi\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --report ]; then shift; mkdir -p "$(dirname "$1")"; echo result > "$1"; break; fi; shift; done\n')
    fleet.chmod(0o755)
    (tmp / 'sitecustomize.py').write_text("import socket\nsocket.gethostname = lambda: 'dispatch-host'\n")
    env = dict(os.environ, HOME=str(tmp), PATH=str(bin)+':'+os.environ['PATH'], FLEET_DEFAULT_ON='mini', FLEET_LOCAL_HOME='/home/a', FLEET_MINI_HOME='/home/b', FLEET_MINI_BIN='/home/b/fleet')
    env['PYTHONPATH'] = str(tmp)
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','fallback','--to','gpt','--write',str(tmp),'--goal','x','--no-lint'], env=env, text=True, capture_output=True)
    assert proc.returncode != 0 and 'Mini 不可达' in proc.stderr and '补齐' in proc.stderr, (proc.stdout, proc.stderr)
    assert not next((tmp/'.agent-fleet/reports').glob('*/fallback.md'), None)
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','missing-reason','--to','gpt','--on','local','--write',str(tmp),'--goal','x','--no-lint'], env=env, text=True, capture_output=True)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','local-only','--to','gpt','--on','local','--local-reason','测试','--write',str(tmp),'--goal','x','--no-lint'], env=env, text=True, capture_output=True)
    assert proc.returncode == 0 and 'Mini 不可达' not in proc.stdout
    local_meta = next((tmp/'.agent-fleet/reports').glob('*/local-only.brief.json'))
    assert json.loads(local_meta.read_text())['local_reason'] == '测试'
    assert '本机执行偏差：测试' in local_meta.with_suffix('.md').read_text()
    proc = subprocess.run([str(root/'bin/fleet-go'),'relaunch','local-only'], env=env, text=True, capture_output=True)
    assert proc.returncode != 0 and 'Mini 不可达' in proc.stderr
    mm = tmp/'.claude/skills/macmini/scripts/mm'; mm.parent.mkdir(parents=True)
    mm.write_text('''#!/bin/sh
if [ "$1" = --method ]; then echo direct; else
  case "$1" in
    *status*--json*) echo '{"rows":{},"missing":[]}' ;;
    *) echo '{"missing":["/home/b/missing"],"ready":false}' ;;
  esac
fi
''')
    mm.chmod(0o755)
    default_env = dict(env); default_env.pop('FLEET_DEFAULT_ON')
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','dev-default','--to','gpt','--sol','--write',str(tmp),'--goal','x','--no-lint'], env=default_env, text=True, capture_output=True)
    assert proc.returncode != 0 and 'Mini 缺少路径' in proc.stderr, (proc.stdout, proc.stderr)
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','unready','--to','claude-api','--on','mini','--read','/home/a/missing','--write',str(tmp),'--goal','x','--no-lint'], env=env, text=True, capture_output=True)
    assert proc.returncode != 0
    assert 'Mini 缺少路径：/home/b/missing' in proc.stderr and 'claude-api 通道不可用' in proc.stderr and '补齐' in proc.stderr, (proc.stdout, proc.stderr)
    proc = subprocess.run([str(root/'bin/fleet-go'),'new','recheck','--to','gpt','--sol','--read','/home/a/original','--write',str(tmp),'--goal','x','--no-lint','--no-launch'], env=env, text=True, capture_output=True)
    assert proc.returncode == 0, proc.stderr
    # 原 brief 标记 Mini，但最新同名 run 在本机时 amend 不应同步到 Mini。
    metadata_path = next((tmp/'.agent-fleet/reports').glob('*/recheck.brief.json'))
    metadata = json.loads(metadata_path.read_text()); metadata['execution'] = 'mini'
    metadata_path.write_text(json.dumps(metadata))
    local_state = tmp / '.agent-fleet/runs'; local_state.mkdir(parents=True, exist_ok=True)
    (local_state / 'recheck.json').write_text(json.dumps({'runId':'2026-11-10T12-00-00-000Z-detach-local','name':'recheck','startedAt':'2026-11-10T12:00:00.000Z'}))
    remote_state = tmp / '.agent-fleet/mini-runs'; remote_state.mkdir(parents=True, exist_ok=True)
    (remote_state / 'recheck.json').write_text(json.dumps({'id':'2026-11-10T10-00-00-000Z-detach-mini','name':'recheck','report':'/home/a/r','brief':'/home/a/b'}))
    proc = subprocess.run([str(root/'bin/fleet-go'),'amend','recheck','读取 /home/a/revised\n\n另读 /home/a/second','--on','local'], env=env, text=True, capture_output=True)
    assert proc.returncode == 0, proc.stderr
    assert json.loads(next((tmp/'.agent-fleet/reports').glob('*/recheck.brief.json')).read_text())['on'] == 'local'
    proc = subprocess.run([str(root/'bin/fleet-go'),'relaunch','recheck','--on','mini'], env=env, text=True, capture_output=True)
    assert proc.returncode != 0 and '补齐' in proc.stderr, proc.stderr
    metadata = json.loads(next((tmp/'.agent-fleet/reports').glob('*/recheck.brief.json')).read_text())
    assert '/home/a/original' in metadata['paths'] and '/home/a/revised' not in metadata['paths'] and '/home/a/second' not in metadata['paths']
spec = importlib.util.spec_from_file_location('fleet_go_tools', root / 'src/fleet-go.py')
fg = importlib.util.module_from_spec(spec); spec.loader.exec_module(fg)
# Same-name retry after preflight rejection refreshes the source and only checks declarations.
with tempfile.TemporaryDirectory() as location:
    local = Path(location)
    repo = local / 'repo'
    repo.mkdir()
    body = local / 'body.md'
    required = repo / 'required'
    optional = repo / 'optional'
    body.write_text(f'## 入口\n仓库: {repo}\n可写路径: {required}\n旧正文\n')
    parser = fg.build_parser()
    argv = ['new', 'retry-preflight', '--to', 'gpt', '--sol', '--body', str(body), '--on', 'mini']
    def remote(script, payload, **kwargs):
        if 'paths' in payload:
            missing = [p for p in payload['paths'] if not Path(p).exists()]
            return subprocess.CompletedProcess([], 0, json.dumps({'missing': missing, 'ready': True}), '')
        raise AssertionError('unexpected remote operation')
    with patch.dict(os.environ, {'HOME': location, 'AGENT_FLEET_GATE_REJECTS': str(local / 'rejects.jsonl')}), \
         patch.multiple(fg.mini, available=lambda: True, REMOTE_HOME=location, LOCAL_HOME=location,
                        REMOTE_BIN='fixture', call=remote, sync_reports=lambda *_: [],
                        launch=lambda *_: 0), patch.object(fg, 'watch_seat', return_value=None), \
         patch.object(fg, 'worktree_call', return_value={'roots': []}):
        try:
            fg.new(parser.parse_args(argv))
            raise AssertionError('missing path should be rejected')
        except ValueError as error:
            assert f'Mini 缺少路径：{required}' in str(error), error
        body.write_text(f'## 入口\n仓库: {repo}\n可写路径: {repo}\n顺带说明 `{optional}` 尚未创建。\n')
        try:
            fg.new(parser.parse_args(argv))
        except SystemExit as status:
            assert status.code == 0
        brief = next((local / '.agent-fleet/reports').glob('*/retry-preflight.brief.md'))
        assert str(optional) in brief.read_text() and '旧正文' not in brief.read_text()
        assert json.loads(brief.with_suffix('.json').read_text())['paths'] == [str(repo)]

with patch.object(fg.mini, 'LOCAL_HOME', '/home/a'), patch.object(fg.mini, 'REMOTE_HOME', '/home/b'), patch.object(fg.mini, 'call') as remote, patch.object(fg.worktree, 'execute', side_effect=AssertionError('local worktree')):
    remote.side_effect = [subprocess.CompletedProcess([], 0, json.dumps({'roots':['/home/b/repo'], 'writes':['src']}), ''), subprocess.CompletedProcess([], 0, json.dumps({'repo':'/home/b/repo','path':'/home/b/.agent-fleet/worktrees/repo/task'}), '')]
    result = fg.prepare_worktree('task', ['/home/a/repo/src'], '', 'mini', '/home/a/repo')
    assert result['path'] == '/home/b/.agent-fleet/worktrees/repo/task'
    assert remote.call_args_list[0].args[1]['repo'] == '/home/b/repo'
    assert remote.call_args_list[1].args[1]['path'] == '/home/b/.agent-fleet/worktrees/repo/task'
with tempfile.TemporaryDirectory() as d:
    brief = Path(d) / 'tools.brief.md'; brief.write_text('x')
    with patch.object(fg.mini, 'available', return_value=True), patch.object(fg.mini, 'preflight', return_value=mini.TOOLS_MISSING + 'kubectl（x）'), patch.object(fg.subprocess, 'run') as fallback, patch.object(fg.os, 'execvp') as local:
        try:
            fg.launch({'to': 'gpt', 'name': 'tools', 'brief': str(brief), 'report': str(Path(d) / 'r.md'), 'on': None})
            raise AssertionError('should refuse')
        except ValueError as error:
            assert 'Mini 缺命令：kubectl' in str(error) and '补齐' in str(error)
        assert not fallback.called and not local.called
# A non-object queue record follows the existing conservative unreadable-record path.
with tempfile.TemporaryDirectory() as d:
    folder = Path(d)
    brief = folder / 'queue.brief.md'; brief.write_text('x')
    (folder / 'bad.queue.json').write_text('[]')
    meta = {'to': 'gpt', 'name': 'queue', 'brief': str(brief), 'on': 'local', 'local_reason': 'test'}
    with patch.dict(os.environ, {'AGENT_FLEET_RUNS_DIR': d}), patch.object(fg, 'watch_seat', return_value=None), patch.object(fg, 'command', return_value=['unused']), patch.object(fg.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)):
        try:
            fg.launch(meta)
            raise AssertionError('expected failed launch')
        except SystemExit as error:
            assert error.code == 1
    assert 'launch_exit' not in json.loads(brief.with_suffix('.json').read_text())
# 批量取 Mini 状态：一次调用、Mini 端过滤、失败原因分类。
import datetime
from contextlib import redirect_stderr
with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    now = datetime.datetime.now(datetime.timezone.utc)
    iso = lambda minutes: (now - datetime.timedelta(minutes=minutes)).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    runs = tmp / '.agent-fleet/runs'; runs.mkdir(parents=True)
    archive = tmp / '.agent-fleet/runs-archive-fixture'; archive.mkdir()
    (archive / 'archived.json').write_text('{}')
    # 24 小时内：fleet status 返回；24 小时外：只在 run 文件里。
    listed = [{'runId': 'live', 'status': 'running', 'startedAt': iso(120), 'extra': 'x'},
              {'runId': 'old-listed', 'status': 'done', 'startedAt': iso(300), 'finishedAt': iso(180)}]
    (runs / 'old-file.json').write_text(json.dumps({'runId': 'old-file', 'status': 'done', 'startedAt': iso(400), 'finishedAt': iso(300)}))
    (runs / 'recent-file.json').write_text(json.dumps({'runId': 'recent-file', 'status': 'failed', 'startedAt': iso(30), 'finishedAt': iso(5)}))
    (runs / 'stale-file.json').write_text(json.dumps({'runId': 'stale-file', 'status': 'running', 'startedAt': iso(3000)}))
    bin_dir = tmp / 'bin'; bin_dir.mkdir()
    fleet = bin_dir / 'fleet'; fleet.write_text('#!/bin/sh\ncat "$LISTED"\n'); fleet.chmod(0o755)
    (tmp / 'listed.json').write_text(json.dumps(listed))
    recs = [{'id': i, 'name': i, 'brief': 'b'} for i in ('live', 'old-listed', 'old-file', 'recent-file', 'stale-file', 'gone', 'archived')]
    calls = []
    def local_run(script, payload, timeout=30, kill_group=False):
        calls.append(timeout)
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        env = dict(os.environ, HOME=str(tmp), LISTED=str(tmp / 'listed.json'))
        return subprocess.run([sys.executable, '-c', script, data], capture_output=True, text=True, env=env)
    with patch.object(mini, 'REMOTE_BIN', str(bin_dir)), patch.object(mini, 'call', local_run):
        rows, missing = mini.query_all(recs, since=now.timestamp() - 3600, timeout=7)
        assert sorted(rows) == ['archived', 'live', 'recent-file', 'stale-file'] and missing == ['gone'], (rows, missing)
        assert rows['archived']['status'] == 'archived'
        assert set(rows['live']) == set(mini.STATUS_KEYS) and 'extra' not in rows['live']
        rows, missing = mini.query_all(recs)
        assert sorted(rows) == ['archived', 'live', 'old-file', 'old-listed', 'recent-file', 'stale-file'] and missing == ['gone']
        assert len(calls) == 2 and calls[0] == 7
        fleet.write_text('#!/bin/sh\nexit 1\n')
        try:
            mini.query_all(recs); raise AssertionError('fleet status failure must raise')
        except mini.StatusError as error:
            assert error.reason == 'Mini 端 fleet status 失败'
    # 失败原因：超时 / 连接失败 / 远端异常 / 格式错误，不带远端输出。
    def failing(result):
        outcome = (lambda *a, **k: (_ for _ in ()).throw(result)) if isinstance(result, BaseException) else (lambda *a, **k: result)
        with patch.object(mini, 'call', outcome):
            try: mini.query_all(recs, timeout=2)
            except mini.StatusError as error: return error.reason
        raise AssertionError('should raise')
    done = lambda code, out='', err='': subprocess.CompletedProcess([], code, out, err)
    assert failing(subprocess.TimeoutExpired('mm', 2)) == '超时（2.0 秒内无响应）'
    assert failing(done(255, err='secret-detail')) == '连接失败（exit=255）'
    assert failing(done(1, err='❌ Mac Mini 不可达（直连和 Tailscale 均失败）')) == '连接失败（exit=1）'
    assert failing(done(1, err='secret-detail')) == 'Mini 端取数失败（exit=1）'
    assert failing(done(0, out='not json')) == '返回格式错误'
    assert failing(OSError('no mm')) == '连接失败（本机 mm 命令不可用）'
    # fleet-go.running：300 条记录只调一次 mm；连接失败保留 unreachable，status 模式另打印原因。
    many = [{'id': f'run-{i}', 'name': f'n{i}', 'brief': f'/b/{i}'} for i in range(300)]
    count = []
    def counted(script, payload, timeout=30, kill_group=False):
        count.append(len(payload['ids']))
        return done(0, json.dumps({'rows': {'run-7': {'runId': 'run-7', 'status': 'running'}, 'run-8': {'runId': 'run-8', 'status': 'done'}}, 'missing': ['run-9']}))
    fake_local = subprocess.CompletedProcess([], 0, '[{"runId": "local-1", "status": "running"}]', '')
    with patch.object(fg.mini, 'records', return_value=many), patch.object(fg.mini, 'call', counted), patch.object(fg.subprocess, 'run', return_value=fake_local):
        got = fg.running(False, status_timeout=5, recent_seconds=3600)
        assert count == [300] and [r['runId'] for r in got] == ['local-1', 'run-7', 'run-8', 'run-9']
        assert got[1]['location'] == 'mini' and got[1]['briefPath'] == '/b/7' and got[1]['state'] == 'running' and got[3]['status'] == 'missing'
        assert [r['runId'] for r in fg.running(True)] == ['local-1', 'run-7']
    with patch.object(fg.mini, 'records', return_value=many), patch.object(fg.mini, 'call', lambda *a, **k: done(255, err='x')), patch.object(fg.subprocess, 'run', return_value=fake_local):
        err = io.StringIO()
        with redirect_stderr(err):
            got = fg.running(False, status_timeout=5)
        assert len(got) == 301 and got[1]['status'] == 'unreachable' and err.getvalue() == 'Mini 状态未取到：连接失败（exit=255）\n', err.getvalue()
        got = fg.running(False)
        assert len(got) == 301 and got[1]['status'] == 'unreachable'
print('PASS: path rewrite, mini command assembly, unavailable fallback')

# Remote follow reconnects once and uses the status cache interval.
with patch.object(mini, 'query', side_effect=[ConnectionError(), {'status':'running','model':'codex'}, {'status':'done','verdict':'ok'}]), \
     patch.object(mini, 'progress_chunk', side_effect=[{'offset':1,'lines':['12:00:00 [codex] 运行 a']}, {'offset':1,'lines':[]}]), \
     patch.object(mini, 'wait_events', return_value=[]), patch.object(mini, 'record_quota_order'), \
     patch.object(mini.time, 'sleep') as pause, patch('sys.stderr', new_callable=io.StringIO) as errors:
    assert mini.wait({'id':'reconnect','report':'/tmp/report'}) == 0
    assert [call.args[0] for call in pause.call_args_list] == [15, 15]
    assert errors.getvalue().count('Mini 连接中断') == 1

# Exercise the actual remote payload locally, including its Node module resolution.
with tempfile.TemporaryDirectory() as tmp:
    result = Path(tmp) / 'job.result.md'
    log = Path(tmp) / 'job.log'
    log.write_text(json.dumps({'method':'item/started','params':{'item':{'type':'commandExecution','command':'pnpm test'}}}) + '\n')
    def local_progress(script, payload, timeout=30):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        return subprocess.run([sys.executable,'-c',script,data],capture_output=True,text=True,timeout=timeout)
    with patch.object(mini, 'call', local_progress), patch.object(mini, 'REMOTE_BIN', str(root/'bin/fleet')):
        chunk = mini.progress_chunk({'id':'job'}, {'resultPath':str(result),'model':'codex'}, 0)
        assert len(chunk['lines']) == 1 and '运行 pnpm test' in chunk['lines'][0]
        assert mini.progress_chunk({'id':'job'}, {'resultPath':str(result),'model':'codex'}, chunk['offset'])['lines'] == []

# Mini unreachable refreshes connection detection once before deciding.
with tempfile.TemporaryDirectory() as tmp_dir:
    tmp = Path(tmp_dir)
    log_file = tmp / 'mm-calls.log'
    state_file = tmp / 'mm-state'
    mm_stub = tmp / 'mm-refresh-stub'
    mm_stub.write_text('''#!/bin/sh
echo "$*" >> "$MM_LOG"
if [ "$1" = "--refresh" ]; then
  if [ "$MM_REFRESH_FAIL" = "1" ]; then exit 1; fi
  echo tailscale > "$MM_STATE"
  echo "refreshed"
  exit 0
fi
if [ "$1" = "--method" ]; then
  if [ -f "$MM_STATE" ]; then cat "$MM_STATE"; exit 0; fi
  exit 1
fi
exit 1
''')
    mm_stub.chmod(0o755)
    with patch.object(mini, 'MM', str(mm_stub)):
        with patch.dict(os.environ, {'MM_LOG': str(log_file), 'MM_STATE': str(state_file), 'MM_REFRESH_FAIL': '0'}):
            assert mini.available() is True
            assert log_file.read_text().splitlines() == ['--method', '--refresh', '--method']
            log_file.write_text('')
            assert mini.available() is True
            assert log_file.read_text().splitlines() == ['--method']
        state_file.unlink()
        log_file.write_text('')
        with patch.dict(os.environ, {'MM_LOG': str(log_file), 'MM_STATE': str(state_file), 'MM_REFRESH_FAIL': '1'}):
            assert mini.available() is False
            assert log_file.read_text().splitlines() == ['--method', '--refresh']

# Auto-detect Mini host via mini.json (local_home == remote_home == HOME) without relaxing auth.
with tempfile.TemporaryDirectory() as tmp_dir:
    tmp = Path(tmp_dir)
    cfg = tmp / '.agent-fleet/mini.json'
    cfg.parent.mkdir(parents=True)
    cfg.write_text(json.dumps({'local_home': str(tmp), 'remote_home': str(tmp), 'bin': str(root / 'bin/fleet')}))
    orders = tmp / '.agents/dispatch-order.md'
    orders.parent.mkdir(parents=True)
    orders.write_text('| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n')
    env = {k: v for k, v in os.environ.items() if k not in ('FLEET_MACHINE', 'FLEET_MINI_HOSTNAME', 'FLEET_LOCAL_HOME', 'FLEET_MINI_HOME', 'FLEET_MINI_BIN', 'FLEET_DEFAULT_ON')}
    env.update(HOME=str(tmp), FLEET_MINI_MM=str(tmp / 'missing-mm'))
    detected = subprocess.run([str(root / 'bin/fleet-go'), 'new', 'mini-auto-config', '--write', str(tmp), '--to', 'gpt', '--goal', '测试自动识别', '--no-launch', '--no-lint'], env=env, text=True, capture_output=True)
    assert detected.returncode == 0, (detected.stdout, detected.stderr)
    assert '检测到已在 Mini 本机运行' in detected.stderr
    saved_meta = json.loads(next((tmp / '.agent-fleet/reports').glob('*/mini-auto-config.brief.json')).read_text())
    assert saved_meta['on'] == 'local' and saved_meta['local_reason'] == '已在 Mini 本机运行'
    # 自动识别本机不会放宽默认授权块（仍只含 local 授权），缺部署授权时被拦，设 FLEET_GATE_SKIP 放行仍保持 local 授权
    blocked_deploy = subprocess.run([str(root / 'bin/fleet-go'), 'new', 'mini-auto-auth', '--to', 'gpt', '--action', '部署', '--goal', '上线', '--dry-run', '--no-lint'], env=env, input='## 入口\n仓库: /tmp\n可写路径: /tmp/example\n', text=True, capture_output=True)
    assert blocked_deploy.returncode == 1 and '缺授权或动作声明' in blocked_deploy.stderr, (blocked_deploy.stdout, blocked_deploy.stderr)
    preview = subprocess.run([str(root / 'bin/fleet-go'), 'new', 'mini-auto-auth', '--to', 'gpt', '--action', '部署', '--goal', '上线', '--dry-run', '--no-lint'], env={**env, 'FLEET_GATE_SKIP': 'test'}, input='## 入口\n仓库: /tmp\n可写路径: /tmp/example\n', text=True, capture_output=True)
    assert preview.returncode == 0 and '本单不做 git 提交、推送、部署、线上写入或付费' in preview.stdout, (preview.stdout, preview.stderr)
print('PASS: mini refresh probe & auto-detect on Mini')

# Bulk dry-run keeps a broken repository and continues to the next entry.
from types import SimpleNamespace
items = [{'name': n, 'location': 'local', 'worktree': {'path': '/tmp/' + n, 'repo': '/tmp/' + n}}
         for n in ('broken', 'healthy')]
def fake_prune(payload, loc):
    if payload['repo'].endswith('broken'):
        raise subprocess.CalledProcessError(128, ['git'])
    return {'safe': True, 'evidence': 'fixture'}
args = SimpleNamespace(operation='prune', all=True, targets=[], apply=False, dry_run=True, no_fetch=True, json=True)
with patch.object(fg, 'registered_worktrees', return_value=items), patch.object(fg, 'active_worktree_refs', return_value=(set(), [])), patch.object(fg, 'worktree_call', side_effect=fake_prune), redirect_stdout(io.StringIO()) as out:
    fg.worktree_command(args)
result = json.loads(out.getvalue())
assert [x['name'] for x in result['kept']] == ['broken']
assert [x['name'] for x in result['reclaimed']] == ['healthy']

# The original failed run remains nonterminal to remote wait while successor runs.
for state, code, expected in [('finished', 0, 0), ('finished', 1, 1), ('skipped', None, 1)]:
    row = {'status':'failed', 'verdict':'fail', 'exitCode':1, 'autoFallbackPending':True}
    rec = {'id':'fixture','report':'/fixture/report.md'}
    handoff = {'active':False,'state':state,'exitCode':code,'candidate':'fixture-next'}
    if state == 'finished' and code == 1:
        handoff.update(target='astra-run', targetTerminal={'status':'failed','failureCode':'refusal','codexErrorCode':'cyberPolicy'})
    with patch.object(mini,'query',side_effect=[{**row,'autoFallback':{'active':True,'state':'starting'}},{**row,'autoFallback':handoff}]) as query, patch.object(mini.time,'sleep'), patch.object(mini,'record_quota_order') as quota, patch.dict(os.environ,{'FLEET_PULL_REPORTS':'0'}), redirect_stdout(io.StringIO()) as output:
        assert mini._wait(rec,quiet=True) == expected
        assert query.call_count == 2 and quota.call_count == 1
        if handoff.get('target'):
            assert 'runId=astra-run status=failed failure=refusal codexErrorCode=cyberPolicy' in output.getvalue()
print('PASS - Mini wait follows auto fallback active, success, failure and skipped')

import datetime
from contextlib import redirect_stderr

wake_rec = {'id': 'wake-run', 'report': '/tmp/none.md'}
wake_chunk = {'offset': 0, 'lines': [], 'reports': []}

def poll_ask(record, offset, quiet=False, timeout=20):
    return {'row': {'status': 'running'}, 'chunk': dict(wake_chunk), 'events': [], 'eventsOk': True,
            'unanswered': [{'id': 'ask-1', 'kind': 'review', 'text': '请复核'}], 'awaitingResume': False}

with patch.object(mini, 'wait_poll', side_effect=poll_ask), patch.object(mini, 'record_quota_order'), redirect_stdout(io.StringIO()) as wake_out, redirect_stderr(io.StringIO()):
    assert mini._wait(wake_rec, quiet=True, wake_on_ask=True) == 0
wake_text = wake_out.getvalue()
assert 'fleet wait --any wake-run' in wake_text and 'askId=ask-1' in wake_text and '终态摘要' not in wake_text, wake_text

lease_rec = {**wake_rec, 'owner': 'blocking-owner'}
with patch.dict(os.environ, {'FLEET_OWNER': 'blocking-owner', 'FLEET_SLOT_RUN_ID': '', 'FLEET_DETACHED_RUN_ID': ''}), \
        patch.object(mini, 'wait_poll', side_effect=poll_ask), patch.object(mini, 'board_store') as lease_store, \
        redirect_stdout(io.StringIO()):
    assert mini._wait(lease_rec, quiet=True, wake_on_ask=True) == 0
    lease = {'owner': 'blocking-owner', 'pid': os.getpid()}
    assert [call.args[1] for call in lease_store.call_args_list] == [
        {0: ['board-listening', lease]}, {0: ['board-listening', {**lease, 'stop': True}]},
    ]

wake_sleeps = []
wake_calls = {'n': 0}

def poll_later(record, offset, quiet=False, timeout=20):
    wake_calls['n'] += 1
    if wake_calls['n'] == 1:
        return {'row': {'status': 'running'}, 'chunk': dict(wake_chunk), 'events': [], 'eventsOk': True, 'unanswered': [], 'awaitingResume': False}
    return {'row': {'status': 'done', 'verdict': 'ok', 'exitCode': 0}, 'chunk': dict(wake_chunk), 'events': [], 'eventsOk': True, 'unanswered': [], 'awaitingResume': False}

with patch.object(mini, 'wait_poll', side_effect=poll_later), patch.object(mini.time, 'sleep', side_effect=lambda n: wake_sleeps.append(n)), patch.object(mini, 'record_quota_order'), redirect_stdout(io.StringIO()):
    assert mini._wait(wake_rec, quiet=True, wake_on_ask=True) == 0
assert wake_sleeps == [5], wake_sleeps

with tempfile.TemporaryDirectory() as cursor_dir:
    cursor_env = {'AGENT_FLEET_RUNS_DIR': cursor_dir}

    def same_ask(record, offset, quiet=False, timeout=20):
        return {'row': {'status': 'running'}, 'chunk': dict(wake_chunk), 'events': [], 'eventsOk': True,
                'unanswered': [{'id': 'ask-1', 'kind': 'review', 'text': '请复核'}], 'awaitingResume': False}

    with patch.dict(os.environ, cursor_env), patch.object(mini, 'wait_poll', side_effect=same_ask), redirect_stdout(io.StringIO()) as first_out, redirect_stderr(io.StringIO()):
        assert mini._wait_any([{'id': 'mini-a'}], None) == 0
    assert 'ask-1' in first_out.getvalue()
    with patch.dict(os.environ, cursor_env), patch.object(mini, 'wait_poll', side_effect=same_ask), patch.object(mini.time, 'sleep'), redirect_stdout(io.StringIO()) as second_out, redirect_stderr(io.StringIO()):
        assert mini._wait_any([{'id': 'mini-a'}], 0.05) == 1
    assert second_out.getvalue() == '', second_out.getvalue()

    def new_ask(record, offset, quiet=False, timeout=20):
        return {'row': {'status': 'running'}, 'chunk': dict(wake_chunk), 'events': [], 'eventsOk': True,
                'unanswered': [{'id': 'ask-1', 'kind': 'review', 'text': '请复核'}, {'id': 'ask-2', 'kind': 'resource', 'text': '新的'}], 'awaitingResume': False}

    with patch.dict(os.environ, cursor_env), patch.object(mini, 'wait_poll', side_effect=new_ask), redirect_stdout(io.StringIO()) as third_out, redirect_stderr(io.StringIO()):
        assert mini._wait_any([{'id': 'mini-a'}], None) == 0
    third = json.loads(third_out.getvalue())
    assert [item['id'] for item in third['signals']] == ['ask-2'], third
print('PASS - Mini wake_on_ask、5 秒轮询与 wait-any 游标')

with tempfile.TemporaryDirectory() as clip_dir:
    clip_home = Path(clip_dir) / 'home'
    clip_runs = clip_home / '.agent-fleet' / 'runs'
    clip_runs.mkdir(parents=True)
    clip_bin = Path(clip_dir) / 'agent-fleet' / 'bin'
    clip_bin.mkdir(parents=True)
    (clip_bin / 'fleet').write_text('#!/bin/sh\nexit 0\n')
    (clip_bin / 'fleet').chmod(0o755)
    (clip_bin / 'redact').write_text('#!/bin/sh\nexit 1\n')
    (clip_bin / 'redact').chmod(0o755)
    clip_pid = os.getpid()
    clip_command = subprocess.check_output(['ps', '-ww', '-p', str(clip_pid), '-o', 'command='], text=True).strip()
    clip_now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    clip_id = 'clip-run'
    (clip_runs / f'{clip_id}.json').write_text(json.dumps({
        'detach': True, 'runId': clip_id, 'status': 'running', 'pid': clip_pid, 'command': clip_command,
        'heartbeatAt': clip_now, 'taskId': 'task-clip', 'model': 'agy',
    }))
    (clip_runs / f'{clip_id}.asks').write_text(json.dumps({
        'id': 'rev-1', 'runId': clip_id, 'kind': 'review', 'text': 'SECRET-VALUE', 'at': '2026-12-16T00:00:00Z',
    }) + '\n')
    (clip_runs / 'reviewer.json').write_text(json.dumps({
        'runId': 'reviewer', 'review': True, 'forTaskId': 'task-clip', 'reviewRequestId': 'rev-1', 'status': 'running',
    }))
    clip_last = {}

    def local_call(script, payload, timeout=30, kill_group=False):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        result = subprocess.run([sys.executable, '-c', script, data],
                                env={**os.environ, 'HOME': str(clip_home), 'AGENT_FLEET_RUNS_DIR': str(clip_runs)},
                                capture_output=True, text=True)
        clip_last['err'] = result.stderr
        clip_last['out'] = result.stdout
        return result

    def poll_or_fail(record):
        try:
            return mini.wait_poll(record, 0, quiet=True)
        except Exception as error:
            raise AssertionError(f'{error}\n{clip_last.get("err")}\n{clip_last.get("out")}') from error

    with patch.object(mini, 'call', local_call), patch.object(mini, 'REMOTE_BIN', str(clip_bin / 'fleet')), patch.object(mini, 'LOCAL_HOME', str(clip_home)), patch.object(mini, 'REMOTE_HOME', str(clip_home)):
        linked = poll_or_fail({'id': clip_id, 'report': ''})
        assert linked['unanswered'] == [], linked
        (clip_runs / 'reviewer.json').write_text(json.dumps({
            'runId': 'reviewer', 'review': False, 'forTaskId': 'task-clip', 'reviewRequestId': 'rev-1', 'status': 'running',
        }))
        held = poll_or_fail({'id': clip_id, 'report': ''})
        assert held['unanswered'] == [], held
        (clip_runs / 'bump.json').write_text('{}\n')
        shown = poll_or_fail({'id': clip_id, 'report': ''})
        assert shown['unanswered'] and shown['unanswered'][0]['text'] == '[REDACTED]', shown
    assert (clip_home / '.agent-fleet/watch/review-links' / f'{clip_id}.json').is_file()
print('PASS - Mini redact 失败时不回原文，复核关联按目录时间缓存')
