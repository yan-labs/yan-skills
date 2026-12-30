"""Mac Mini transport for detached fleet runs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import base64
from clean import report_roots
from query_guard import output_closed
import routing
import hashlib
import json
import os
import re
import runpy
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import sys
import time

try:
    CONFIG = json.loads((Path.home() / '.agent-fleet/mini.json').read_text())
except (OSError, ValueError):
    CONFIG = {}

MM = os.environ.get('FLEET_MINI_MM', CONFIG.get('mm', str(Path.home() / '.claude/skills/macmini/scripts/mm')))
REMOTE_BIN = (os.environ.get('FLEET_MINI_BIN') or CONFIG.get('bin', ''))
LOCAL_HOME = os.environ.get('FLEET_LOCAL_HOME', CONFIG.get('local_home', str(Path.home()))).rstrip('/')
REMOTE_HOME = (os.environ.get('FLEET_MINI_HOME') or CONFIG.get('remote_home', '')).rstrip('/')
STORE = Path.home() / '.agent-fleet/mini-runs'
# 非交互 ssh 的 PATH 不含 Homebrew 与 ~/.local/bin；远端脚本一律补上，避免把“PATH 没带上”误判成“Mini 没装”。
PATH_FIX = "import os as _os; _os.environ['PATH']=':'.join(dict.fromkeys([*_os.environ.get('PATH','').split(':'),_os.path.expanduser('~/.agent-fleet/runtime/current/agent-fleet/bin'),_os.path.expanduser('~/.local/bin'),_os.path.expanduser('~/Library/pnpm/bin'),_os.path.expanduser('~/Library/pnpm'),'/opt/homebrew/bin','/usr/local/bin']))\n"
REMOTE_FLEET = """
def remote_fleet(configured):
    from pathlib import Path
    binary = Path(configured)
    if binary.is_dir():
        binary /= 'fleet'
    # Migrate legacy transport configuration without changing local config files.
    runtime = Path.home() / '.agent-fleet/runtime/current/agent-fleet/bin/fleet'
    if binary.parts[-4:] == ('yan-skills', 'agent-fleet', 'bin', 'fleet') and runtime.is_file():
        binary = runtime
    return binary.resolve()
"""
TOOLS_MISSING = 'Mini 缺命令：'
# brief 正文出现这些命令即视为需要；其余命令写在「需要命令: a, b」行。
KNOWN_TOOLS = ('kubectl', 'aws', 'gh', 'psql', 'coscli', 'rclone', 'helm', 'terraform')

def required_commands(text):
    names = []
    for line in text.splitlines():
        explicit = re.match(r'^[ \t]*需要命令[ \t]*[:：](.*)$', line)
        if explicit:
            names.extend(x.strip('` ') for x in re.split(r'[,，、/\s]+', explicit.group(1)) if x.strip('` '))
        elif not re.search(r'禁止|不要|不用|不得|不准|别用', line):
            names.extend(t for t in KNOWN_TOOLS if re.search(r'(?<![\w./-])' + t + r'(?![\w-])', line))
    return list(dict.fromkeys(names))

def map_path(value, source, target):
    if source and target and (value == source or value.startswith(source + '/')):
        return target + value[len(source):]
    return value

def remote_path(value):
    if REMOTE_HOME and (value == REMOTE_HOME or value.startswith(REMOTE_HOME + '/')):
        return value
    return map_path(value, LOCAL_HOME, REMOTE_HOME)

def local_path(value):
    return map_path(value, REMOTE_HOME, LOCAL_HOME)

PATH_PATTERN = r"(?<![\w:/.$~-])(?:\$HOME/|~/|\.\.?/|/)(?:\{[^{}\s]+\}|\[[^\]\s「」『』（）【】，。、；：！？“”‘’]+\]|[^\s\"'`<>「」『』（）【】，。、；：！？“”‘’(),;:\[\]{}])+"

def expand_path(value):
    return os.path.abspath(os.path.expanduser(os.path.expandvars(value)))

def rewrite_brief(text):
    return re.sub(PATH_PATTERN, lambda m: remote_path(m.group(0)), text) if LOCAL_HOME and REMOTE_HOME else text

def on_mini():
    machine = os.environ.get('FLEET_MACHINE')
    if machine:
        return machine == 'mini'
    name = os.environ.get('FLEET_MINI_HOSTNAME') or CONFIG.get('hostname', '')
    if name and socket.gethostname().lower().split('.')[0] == name.lower().split('.')[0]:
        return True
    if REMOTE_HOME and LOCAL_HOME and REMOTE_HOME == LOCAL_HOME and CONFIG.get('remote_home'):
        try:
            return Path.home().resolve() == Path(REMOTE_HOME).resolve()
        except OSError:
            return False
    return False

def available():
    timeout = float(os.environ.get('FLEET_MINI_PROBE_TIMEOUT', '15'))
    def probe():
        try:
            p = subprocess.run([MM, '--method'], capture_output=True, text=True, timeout=timeout)
            return p.returncode == 0 and p.stdout.strip() in ('direct', 'thunderbolt', 'lan', 'uu', 'tailscale')
        except (OSError, subprocess.TimeoutExpired):
            return False
    if probe():
        return True
    try:
        refreshed = subprocess.run([MM, '--refresh'], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return False
    if refreshed.returncode != 0:
        return False
    if refreshed.stdout.strip() in ('direct', 'thunderbolt', 'lan', 'uu', 'tailscale'):
        return True
    return probe()

_SSH_MUX_CACHE = {'mm': None, 'args': None, 'at': 0.0}
_SSH_MUX_TTL = 60.0
_SSH_MUX_DISK_TTL = 300.0


def _mm_supports_ssh_args(mm_path):
    """Inspect mm script without spawning it: skip --ssh-args on stubs/mocks that don't implement it."""
    try:
        return b'--ssh-args' in Path(mm_path).read_bytes()
    except OSError:
        return False


def _ssh_mux_cache_file():
    return Path.home() / '.agent-fleet/.mm-ssh-args.json'


def _ssh_mux_cmd(cmd):
    """Build a ControlMaster-multiplexed ssh command using `mm --ssh-args`, or None to fall back to mm."""
    if os.environ.get('FLEET_MINI_SSH_MUX', '1') == '0':
        return None
    if not _mm_supports_ssh_args(MM):
        return None
    now = time.monotonic()
    if _SSH_MUX_CACHE['mm'] != MM or now - _SSH_MUX_CACHE['at'] >= _SSH_MUX_TTL:
        resolved = None
        cache_file = _ssh_mux_cache_file()
        try:
            cached = json.loads(cache_file.read_text())
            if (isinstance(cached, dict) and cached.get('mm') == MM
                    and isinstance(cached.get('args'), list) and cached['args']
                    and time.time() - float(cached.get('at', 0)) < _SSH_MUX_DISK_TTL):
                resolved = cached['args']
        except (OSError, ValueError, TypeError):
            pass
        if resolved is None:
            try:
                probe = subprocess.run([MM, '--ssh-args'], capture_output=True, text=True, timeout=5)
                lines = [line.strip() for line in probe.stdout.splitlines() if line.strip()]
                # Valid ssh args must end with a host/user@host token (not starting with '-').
                if probe.returncode == 0 and lines and not lines[-1].startswith('-'):
                    resolved = lines
                    try:
                        cache_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                        tmp = cache_file.with_suffix(f'.{os.getpid()}.tmp')
                        tmp.write_text(json.dumps({'mm': MM, 'args': resolved, 'at': time.time()}))
                        os.replace(tmp, cache_file)
                    except OSError:
                        pass
            except (OSError, subprocess.SubprocessError):
                resolved = None
        _SSH_MUX_CACHE.update(mm=MM, args=resolved, at=now)
    ssh_args = _SSH_MUX_CACHE['args']
    if not ssh_args:
        return None
    ssh_dir = Path.home() / '.ssh'
    try:
        ssh_dir.mkdir(mode=0o700, exist_ok=True)
    except OSError:
        return None
    return [
        'ssh',
        '-o', 'BatchMode=yes',
        '-o', 'ControlMaster=auto',
        '-o', f'ControlPath={ssh_dir / "fleet-cm-%C"}',
        '-o', 'ControlPersist=10m',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        *ssh_args,
        cmd,
    ]


def invalidate_ssh_mux():
    _SSH_MUX_CACHE.update(mm=None, args=None, at=0.0)
    try:
        _ssh_mux_cache_file().unlink(missing_ok=True)
    except OSError:
        pass


def run_group(argv, timeout):
    """超时就整组结束：只杀直接子进程的话，ssh 还占着管道，返回不了。"""
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try: os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        proc.stdout.close()
        proc.stderr.close()
        proc.wait()
        raise
    return subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)

def call(script, payload, timeout=30, kill_group=False):
    data = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode()).decode()
    cmd = 'python3 -c ' + shlex.quote(script) + ' ' + shlex.quote(data)
    argv = _ssh_mux_cmd(cmd) or [MM, cmd]
    res = run_group(argv, timeout) if kill_group else subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if res.returncode == 255 and argv[0] == 'ssh':
        invalidate_ssh_mux()
    return res

def records():
    if not STORE.exists(): return []
    return [json.loads(p.read_text()) for p in STORE.glob('*.json')]

def find(spec):
    remote = records()
    local_dir = Path(os.environ.get('AGENT_FLEET_RUNS_DIR', Path.home() / '.agent-fleet/runs'))
    # Exact run IDs are the common wait/say path; don't parse every job/stage
    # companion just to discover the already-known detached state file.
    exact_remote = next((r for r in remote if r['id'] == spec), None)
    if exact_remote:
        return exact_remote
    if re.fullmatch(r'[\w-]+', spec):
        try:
            row = json.loads((local_dir / (spec + '.json')).read_text())
            if isinstance(row, dict) and row.get('runId') == spec:
                return {'id': spec, 'name': row.get('name'), 'startedAt': row.get('startedAt', ''), 'local': True}
        except (OSError, ValueError):
            pass
    local = []
    if local_dir.exists():
        for path in local_dir.glob('*.json'):
            if path.name.startswith('.') or path.name.endswith(('.pid.json', '.queue.json')): continue
            try:
                row = json.loads(path.read_text())
                if isinstance(row, dict) and row.get('runId'):
                    local.append({'id': row['runId'], 'name': row.get('name'), 'startedAt': row.get('startedAt', ''), 'local': True})
            except (OSError, ValueError): pass
    rows = remote + local
    exact = [r for r in rows if r['id'] == spec]
    if exact: return exact[0]
    names = [r for r in rows if r.get('name') == spec]
    if names:
        def timestamp(row):
            if row.get('startedAt'): return row['startedAt']
            match = re.match(r'(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z', row['id'])
            return f'{match[1]}:{match[2]}:{match[3]}.{match[4]}Z' if match else ''
        return max(names, key=timestamp)
    rows = [r for r in rows if r['id'].startswith(spec) or (spec.startswith('detach-') and r['id'].endswith(spec))]
    if len(rows) == 1: return rows[0]
    if len(rows) > 1: raise ValueError('任务匹配不唯一，请使用完整 runId。')
    return None


def expand_braces(token):
    expanded = [token]
    while any(re.search(r'\{([^{}]+)\}', value) for value in expanded):
        next_values = []
        for value in expanded:
            brace = re.search(r'\{([^{}]+)\}', value)
            if brace:
                next_values.extend(value[:brace.start()] + part + value[brace.end():] for part in brace.group(1).split(','))
            else: next_values.append(value)
        expanded = next_values
    return expanded


def split_paths(values):
    return [part.strip() for value in values
            for part in re.split(r'[,，、;；\s]+(?=(?:/|~/|\$HOME/))', value)
            if part.strip()]


def referenced_paths(text):
    paths = []
    # Only filesystem roots, never relative paths or routes such as /api/foo.
    roots = (LOCAL_HOME, '/Users', '/Volumes', '/tmp', '/private', '/home')
    for match in re.finditer(PATH_PATTERN, text):
        token = match.group(0).rstrip('.。')
        if not (token.startswith('~/') or token.startswith('$HOME/') or any(token == root or token.startswith(root + '/') for root in roots if root)):
            continue
        for value in expand_braces(token):
            path = expand_path(value)
            if any(c in path for c in '*?['):
                path = os.path.dirname(path[:min(path.index(c) for c in '*?[' if c in path)])
            paths.append(path)
    return list(dict.fromkeys(paths))

def sync_reports(meta, paths):
    """把本机新旧报告目录下的输入同步到 Mini：缺的补齐；已有文件本机较新且内容不同就覆盖。"""
    roots = report_roots(LOCAL_HOME)
    declared = split_paths([*meta.get('writes', []), *(meta.get('object') or {}).get('writes', [])])
    writes = {expand_path(p.strip()) for part in declared for p in expand_braces(part)}
    targets = []
    for value in dict.fromkeys(paths):
        path = Path(expand_path(value))
        if not any(path.is_relative_to(root) for root in roots): continue
        if not path.exists():
            if str(path) not in writes: continue
            path.mkdir(parents=True, exist_ok=True)
        targets.append(path)
    if not targets: return []
    stat = """import base64,json,pathlib,sys
p=json.loads(base64.b64decode(sys.argv[1])); out=[]
for x in p:
 f=pathlib.Path(x); out.append(None if not f.exists() else ('dir' if f.is_dir() else f.stat().st_mtime))
print(json.dumps(out))
"""
    result = call(stat, [remote_path(str(p)) for p in targets])
    if result.returncode: raise OSError('传输失败')
    states = json.loads(result.stdout)
    push = """import base64,json,os,pathlib,sys
p=json.loads(base64.b64decode(sys.argv[1])); path=pathlib.Path(p['path'])
if p['data'] is None: path.mkdir(parents=True,exist_ok=True)
else:
 path.parent.mkdir(parents=True,exist_ok=True); data=base64.b64decode(p['data'])
 if p['mode']=='create':
  try:
   with path.open('xb') as f: f.write(data)
  except FileExistsError: sys.exit(0)
 elif path.exists() and path.read_bytes()==data: sys.exit(0)
 else:
  tmp=path.with_name(path.name+'.fleet-sync'); tmp.write_bytes(data); os.replace(tmp,path)
 os.utime(path,(p['mtime'],p['mtime'])); print('written')
"""
    synced = []
    for path, state in zip(targets, states):
        if state is None:
            mode, items = 'create', ([path, *path.rglob('*')] if path.is_dir() else [path])
        elif state != 'dir' and path.is_file() and path.stat().st_mtime > state + 1:
            mode, items = 'overwrite', [path]
        else:
            continue
        for item in items:
            if item.is_symlink(): raise OSError('报告路径包含符号链接')
            data = None if item.is_dir() else base64.b64encode(item.read_bytes()).decode()
            result = call(push, {'path': remote_path(str(item)), 'data': data, 'mode': mode, 'mtime': item.stat().st_mtime})
            if result.returncode: raise OSError('传输失败')
            if result.stdout.strip() == 'written': synced.append(str(item) + ('（覆盖）' if mode == 'overwrite' else ''))
    return synced

def claude_sub_ready():
    if not REMOTE_BIN:
        return False
    script = PATH_FIX + REMOTE_FLEET + """
import base64,json,subprocess,sys
binary = remote_fleet(json.loads(base64.b64decode(sys.argv[1])))
probe = subprocess.run([str(binary), 'claude-sub-ready'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
sys.exit(probe.returncode)
"""
    try:
        return call(script, REMOTE_BIN, timeout=12).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def probe_kind(meta):
    """远端就绪检查按通道探测：agy 订阅单探 agy；网关路由（apily / bailian）只看对应凭据在不在，不要求远端装了 agy。"""
    if meta.get('to') == 'claude' and str(meta.get('model') or '').startswith('claude-sub:'):
        return 'claude-sub'
    if meta.get('to') != 'gemini':
        return meta.get('to')
    if not routing.gateway_route('gemini', meta.get('model')):
        return 'gemini-sub'
    model = str(meta.get('model') or '')
    return 'apily' if model.startswith('apily-') else 'bailian' if model.startswith('bailian-') else 'gemini-sub'


def preflight(meta, paths):
    if not REMOTE_HOME or not REMOTE_BIN: return 'Mini 路径未配置（FLEET_MINI_HOME、FLEET_MINI_BIN）'
    script = PATH_FIX + REMOTE_FLEET + """import base64,json,os,pathlib,shutil,subprocess,sys
p=json.loads(base64.b64decode(sys.argv[1]))
""" + CANONICAL_SCRIPT + """
p['paths']=[canonical(x) for x in p['paths']]
# 仅回填已结束 run 明确声明的 REPORT，原子创建且不覆盖现有文件。
for record in (pathlib.Path(p['home'])/'.agent-fleet/runs').glob('*.json'):
 try:
  row=json.loads(record.read_text())
  if not isinstance(row,dict): continue
  report=row.get('reportPath'); result=row.get('resultPath')
  if row.get('status') not in ('done','failed','stopped','blocked') or not report or canonical(report) not in p['paths'] or not result: continue
  target=pathlib.Path(canonical(report)); content=pathlib.Path(result).read_bytes()
  if not content.strip() or target.exists(): continue
  import tempfile
  target.parent.mkdir(parents=True,exist_ok=True)
  fd,tmp=tempfile.mkstemp(dir=target.parent,prefix=target.name+'.',suffix='.tmp')
  try:
   with os.fdopen(fd,'wb') as f: f.write(content)
   os.link(tmp,target)
  finally: os.unlink(tmp)
 except (OSError,ValueError,TypeError): pass
missing=[x for x in p['paths'] if not pathlib.Path(x).exists()]; tools=[t for t in p.get('commands',[]) if not shutil.which(t)]
kind=p['kind']; binary=remote_fleet(p['bin']); root=binary.parent.parent; envnames={'openai':'OPENAI_CREDIT_API_KEY','jev':'TYPESAFE_API_KEY','apily':'APILY_AGENT_FLEET_API_KEY','bailian':'BAILIAN_API_KEY'}
timed_out=False
try:
 if kind=='gemini-app':
  cmd=[str(pathlib.Path.home()/'.local/bin/gemini-app-run'),'check']
 elif kind=='gemini-sub':
  cmd=[os.environ.get('FLEET_AGY_BIN','agy'),'--help']
 elif kind=='claude-sub':
  cmd=[str(binary),'claude-sub-ready']
 elif kind in ('claude', 'claude-api'):
  cmd=['claude','auth','status']
 elif kind in envnames:
  js="import {loadModelsConfig,resolveModel} from './src/config.mjs'; import {loadRuntimeEnv} from './src/env.mjs'; loadRuntimeEnv(process.cwd(), process.argv[2]); try { if (process.argv[1] === 'APILY_AGENT_FLEET_API_KEY') resolveModel('apily-neon',loadModelsConfig()); else if (!process.env[process.argv[1]]) process.exit(1); } catch { process.exit(1); }"
  cmd=['node','--input-type=module','-e',js,envnames[kind],p['home']]
 elif kind in ('gpt','grok'):
  cmd=['codex','login','status'] if kind=='gpt' else ['grok','models']
 else: cmd=None
 ready=bool(cmd) and subprocess.run(cmd,cwd=root,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=60).returncode==0
except subprocess.TimeoutExpired: ready=False; timed_out=True
except OSError: ready=False
print(json.dumps({'missing':missing,'ready':ready,'tools':tools,'timed_out':timed_out}))
"""
    report = os.path.normpath(meta['report']) if meta.get('report') else None
    checkpoint = os.path.splitext(report)[0] + '.checkpoint.md' if report else None
    temp = os.path.normpath('/tmp/' + meta['name']) if meta.get('name') else None
    def is_input(path):
        path = os.path.normpath(expand_path(path))
        return path not in (report, checkpoint, temp) and not (temp and path.startswith(temp + os.sep))
    declared = [*meta.get('writes', []), *(meta.get('object') or {}).get('writes', [])]
    inputs = list(dict.fromkeys(p.strip() for part in split_paths([*paths, *declared])
                                for p in expand_braces(part) if is_input(p)))
    try:
        text = meta.get('pending_brief') or (Path(meta['brief']).read_text() if meta.get('brief') and Path(meta['brief']).is_file() else '')
    except OSError:
        text = ''
    payload = {'paths': [remote_path(expand_path(p)) for p in inputs], 'kind': probe_kind(meta), 'bin': REMOTE_BIN, 'home': REMOTE_HOME, 'commands': required_commands(text)}
    try:
        try:
            synced = sync_reports(meta, [*([meta['body']] if meta.get('body') else []), *inputs])
            if synced: print('Mini 已同步报告文件：' + '、'.join(synced), flush=True)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            return 'Mini 报告同步失败：' + '、'.join([*([meta['body']] if meta.get('body') else []), *inputs])
        for attempt in range(2):
            try:
                result = call(script, payload, timeout=75)
                if result.returncode: return 'Mini 环境检查失败'
                value = json.loads(result.stdout)
                if not value.get('timed_out'): break
            except subprocess.TimeoutExpired:
                value = {'timed_out': True}
            if attempt == 0:
                print('Mini 环境检查超时（负载高），自动重试一次', file=sys.stderr, flush=True)
        if value.get('timed_out'): return 'Mini 环境检查超时（负载高）'
        reasons = []
        if value.get('tools'): reasons.append(TOOLS_MISSING + '、'.join(value['tools']) + '（已按登录 shell 补 /opt/homebrew/bin 仍找不到）')
        if value['missing']: reasons.append('Mini 缺少路径：' + value['missing'][0] + '\n'
                                                  + '\n'.join('- ' + p for p in value['missing'][1:])
                                                  + '\n请检查路径是否存在、是否分隔符写错。')
        if reasons and os.environ.get('FLEET_STRICT') != '1':
            print('提示：' + '；'.join(reasons).replace('\n', ' '), file=sys.stderr)
            reasons.clear()
        if not value['ready']: reasons.append('Mini 的 ' + meta['to'] + ' 通道不可用')
        return '；'.join(reasons) if reasons else None
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError):
        return 'Mini 环境检查失败'

CANONICAL_SCRIPT = '''
import re
home=pathlib.Path(p['home']); names=[x.name for x in home.iterdir() if x.name.lower()=='project'] if home.is_dir() else []
if len(names)==1:
 pattern=re.compile(re.escape(str(home)) + r'/project(?![\\w-])',re.I)
 def canonical(value): return pattern.sub(lambda _: str(home / names[0]),value)
else:
 def canonical(value): return value
'''

class QueueRejected(ValueError):
    pass


def write_revision(meta, files, watch, history=None, remote=False):
    if remote: launch(meta, [], files, history)
    elif (watch / 'standby.json').is_file():
        cmd = ['node', str(Path(__file__).with_name('standby-worker.mjs')), 'write', meta.get('project') or '', meta.get('preflight_name','')]
        if subprocess.run(cmd, input=json.dumps(dict(files=files, history=history)), text=True).returncode: raise ValueError('修订未通过指挥权检查。')
        return
    if history:
        with open(history[0], 'a') as f: f.write(history[1])
    for name, text in files.items(): Path(name).write_text(text)


def launch(meta, argv, pending=None, history=None):
    brief = pending[meta['brief']] if pending else Path(meta['brief']).read_text()
    files = {remote_path(k): rewrite_brief(v) for k,v in (pending or {meta['brief']: brief}).items()}
    if argv and meta.get('questions') and remote_path(meta['questions']) not in files:
        files[remote_path(meta['questions'])] = Path(meta['questions']).read_text()
    metadata = Path(meta['brief']).with_suffix('.json')
    if not pending and metadata.exists():
        files[remote_path(str(metadata))] = rewrite_brief(metadata.read_text())
    args = list(argv) or [REMOTE_BIN]
    for i, value in enumerate(args):
        if (i == 2 and args[1] != 'resume') or (i and args[i-1] in ('--report', '--read', '--write', '--cwd')):
            args[i] = remote_path(expand_path(value))
    args[0] = REMOTE_BIN
    args.append('--no-wait')
    match = re.search(r'^\s*仓库\s*[:：]\s*(/[^\s`]+)', brief, re.M)
    repo = remote_path(match.group(1)) if match else ''
    payload = {'files': files, 'args': args, 'cwd': remote_path(os.getcwd()), 'repo': repo, 'report': remote_path(meta['report']), 'home': REMOTE_HOME, 'temporary_cwd': meta.get('temporary_cwd', False)}
    payload.update(project=remote_path(meta.get('project') or ''), amend=not argv,
                   history=[remote_path(history[0]), rewrite_brief(history[1])] if history else None)
    payload['name'] = meta['name']
    payload['attempt'] = meta.get('attemptId') or ''
    payload['task_id'] = meta.get('task_id') or ''
    payload['strict'] = os.environ.get('FLEET_STRICT', '')
    payload['codex_env'] = {key: os.environ[key] for key in ('FLEET_CODEX_MEMORIES', 'FLEET_CODEX_EFFORT', 'FLEET_EPOCH')
                            if os.environ.get(key)}
    payload['seat'] = meta.get('watch_seat') or ''
    payload['line'] = meta.get('watchLine') or ''
    payload['session'] = meta.get('dispatch_session') or ''
    payload['owner'] = meta.get('dispatch_owner') or ''
    payload['parent'] = (os.environ.get('FLEET_SLOT_RUN_ID') or os.environ.get('FLEET_DETACHED_RUN_ID')
                         or os.environ.get('FLEET_PARENT_RUN_ID') or '')
    payload['explicit_route'] = ('0' if meta.get('explicit_route') is False
                                 else ('1' if meta.get('explicit_route') is True else ''))
    payload['requested_route'] = meta.get('requested_route') or ''
    payload['reroute_reason'] = meta.get('reroute_reason') or ''
    payload['order_override'] = meta.get('order_override') or ''
    script = PATH_FIX + REMOTE_FLEET + '''import base64,fcntl,json,os,pathlib,subprocess,sys,tempfile
p=json.loads(base64.b64decode(sys.argv[1]));
''' + CANONICAL_SCRIPT + '''
p['args']=[canonical(x) for x in p['args']]; p['cwd']=canonical(p['cwd']); p['repo']=canonical(p['repo']); p['report']=canonical(p['report'])
if not p['amend'] and p.get('temporary_cwd'):
 p['cwd']=tempfile.mkdtemp(prefix='fleet-readonly-')
if not pathlib.Path(p['cwd']).is_dir():
 p['cwd']=p['repo'] if p['repo'] and pathlib.Path(p['repo']).is_dir() else p['home']
 print('Mini 工作目录不存在，改用：' + p['cwd'], flush=True)
p['files']={canonical(k):canonical(v) for k,v in p['files'].items()}
p['args'][0]=str(remote_fleet(p['args'][0]))
transfer_lock=pathlib.Path(next(iter(p['files']))).parent/'.dispatch.lock'
transfer_lock.parent.mkdir(parents=True,exist_ok=True)
lock=transfer_lock.open('a')
fcntl.flock(lock,fcntl.LOCK_EX)
if not p['amend'] and any(pathlib.Path(name).exists() for name in p['files']):
 state=subprocess.run([p['args'][0],'status','--json','--full','--fresh'],capture_output=True,text=True,check=True)
 for row in json.loads(state.stdout):
  if row.get('status') not in ('running','queued','parked','waiting','abnormal'): continue
  brief=row.get('briefPath')
  if row.get('name')==p['name'] or (brief and str(pathlib.Path(brief).resolve()) in p['files']):
   sys.exit('[fleet-queue-rejected] 任务名或 brief 与 Mini 运行中任务冲突。')
if (pathlib.Path(os.environ.get('FLEET_WATCH_DIR') or pathlib.Path.home()/'.agent-fleet/watch')/'standby.json').is_file():
 for name in p['files']: pathlib.Path(name).parent.mkdir(parents=True,exist_ok=True)
 guard=pathlib.Path(p['args'][0]).parent.parent/'src/standby-worker.mjs'
 history=list(map(canonical,p['history'])) if p['history'] else None
 r=subprocess.run(['node',str(guard),'write',canonical(p['project']),'' if p['amend'] else p['name']],
                  input=json.dumps(dict(files=p['files'],history=history)),text=True,env={**os.environ,**p['codex_env']})
 if r.returncode: sys.exit(r.returncode)
 p['files'].clear()
elif p['history']:
 with open(canonical(p['history'][0]),'a') as f: f.write(canonical(p['history'][1]))
for name,text in p['files'].items():
 f=pathlib.Path(name); f.parent.mkdir(parents=True,exist_ok=True); f.write_text(text)
if p['amend']: sys.exit(0)
pathlib.Path(p['report']).parent.mkdir(parents=True,exist_ok=True)
r=subprocess.run(p['args'],cwd=p['cwd'],env={**os.environ,**p['codex_env'],'FLEET_MACHINE':'mini','FLEET_STRICT':p['strict'],'FLEET_SEAT':p['seat'],'FLEET_LINE':p['line'],'FLEET_DISPATCH_SESSION':p['session'],'FLEET_OWNER':p['owner'],'FLEET_PARENT_RUN_ID':p['parent'],'FLEET_DISPATCH_ATTEMPT':p['attempt'],'FLEET_DISPATCH_TASK':p['task_id'],**({'FLEET_EXPLICIT_ROUTE':p['explicit_route']} if p.get('explicit_route') else {}),**({'FLEET_REQUESTED_ROUTE':p['requested_route']} if p.get('requested_route') else {}),**({'FLEET_REROUTE_REASON':p['reroute_reason']} if p.get('reroute_reason') else {}),**({'FLEET_ORDER_OVERRIDE':p['order_override']} if p.get('order_override') else {})},capture_output=True,text=True); print(r.stdout,end=''); print(r.stderr,end='',file=sys.stderr); sys.exit(r.returncode)
'''
    p = call(script, payload)
    if p.returncode and '[fleet-queue-rejected]' in (p.stderr or ''):
        raise QueueRejected((p.stderr or '')[-2000:])
    if p.returncode: raise ValueError('Mini 启动失败；请检查 Mini 端任务状态，避免重复启动。\n' + ((p.stderr or '') + (p.stdout or ''))[-600:])
    if not argv: return
    for line in (p.stderr or '').splitlines():
        if line.startswith(('提示：重复问题：', '提示：可写路径重叠：')):
            print(line, file=sys.stderr)
    if p.stdout.startswith('Mini 工作目录不存在'): print(p.stdout.splitlines()[0], flush=True)
    m = re.search(r'^runId: (\S+)', p.stdout, re.M)
    if not m: raise ValueError('Mini 启动回执缺少 runId；请先检查 Mini 端状态。')
    for name, text in (pending or {}).items(): Path(name).write_text(text)
    rec = {'id': m.group(1), 'name': meta['name'], 'report': meta['report'], 'brief': meta['brief'],
           'line': meta.get('line'), 'owner': meta.get('dispatch_owner')}
    if meta.get('worktree'):
        rec['worktree'] = meta['worktree']
        rec['worktreeLocation'] = meta.get('worktree_location', 'mini')
    STORE.mkdir(parents=True, exist_ok=True)
    (STORE / (rec['id'] + '.json')).write_text(json.dumps(rec, ensure_ascii=False) + '\n')
    print('Mini runId: ' + rec['id'], flush=True)
    if meta.get('no_wait') or os.environ.get('FLEET_DEFAULT_NO_WAIT') == '1':
        return 0
    # 远端命令仍带 --no-wait（ssh 不能堵到任务结束）。本机轮询在未答 ask 或终态时返回。
    return wait(rec, meta.get('pull', False), '--quiet' in argv, wake_on_ask=os.environ.get('FLEET_NO_WAKE_ON_ASK') != '1')

STATUS_KEYS = ('runId', 'taskId', 'status', 'state', 'verdict', 'exitCode', 'resultPath', 'startedAt', 'finishedAt', 'model', 'duration', 'parkSummary', 'parkWarning', 'heartbeatAt', 'launchDetached', 'activeMs', 'waitMs', 'pollCount', 'pending', 'autoFallbackPending')

def query(rec, timeout=20, kill_group=False, *, passive=False):
    script = PATH_FIX + REMOTE_FLEET + '''import base64,json,pathlib,subprocess,sys
p=json.loads(base64.b64decode(sys.argv[1])); binary=remote_fleet(p['bin']); r=subprocess.run([str(binary),'status','--json','--full',*([] if p['passive'] else ['--fresh'])],capture_output=True,text=True,check=True); rows=json.loads(r.stdout); row=next((x for x in rows if x.get('runId')==p['id']),None)
root=pathlib.Path.home()/'.agent-fleet'; runs=root/'runs'
raw_path=runs/(p['id']+'.json')
raw=None; archived_dir=None
try: raw=json.loads(raw_path.read_text())
except FileNotFoundError:
    for d in sorted(root.glob('runs-archive-*'), reverse=True):
        cand=d/(p['id']+'.json')
        if cand.is_file():
            raw=json.loads(cand.read_text()); archived_dir=d; break
if row is None:
    if raw is None: raise FileNotFoundError(raw_path)
    row=raw
# The passive status index may be stale at the exact failed->handoff boundary.
if raw and raw.get('autoFallbackPending'): row=raw
if archived_dir is not None and row.get('resultPath') and not pathlib.Path(row['resultPath']).is_file():
    arch_res=archived_dir/(p['id']+'.result.md')
    if arch_res.is_file(): row={**row, 'resultPath': str(arch_res)}
output={k:row.get(k) for k in p['keys']}
if row.get('autoFallbackPending'):
    import os
    def alive(pid, command=None):
        if not isinstance(pid,int) or isinstance(pid,bool) or pid<=0: return False
        try: os.kill(pid,0)
        except ProcessLookupError: return False
        except PermissionError: return True
        if not command: return True
        ps=subprocess.run(['ps','-p',str(pid),'-o','command='],capture_output=True,text=True)
        current=ps.stdout.strip()
        return not current or current==command
    try: handoff=json.loads((runs/(p['id']+'.auto-fallback')).read_text())
    except (OSError,ValueError): handoff=None
    active=(not handoff and (alive(row.get('pid'),row.get('command')) or alive(row.get('autoFallbackPid')))) or (handoff and handoff.get('state')=='starting' and alive(handoff.get('pid')))
    output['autoFallback']={'active':bool(active),**{k:(handoff or {}).get(k) for k in ('state','candidate','exitCode')}}
    output['autoFallback'].update({k:handoff[k] for k in ('target','targetTerminal') if handoff and k in handoff})

brief=row.get('brief'); output['usage']=brief.get('usage') if isinstance(brief,dict) else None
print(json.dumps(output))
'''
    if kill_group:
        p = call(script, {**rec, 'bin': REMOTE_BIN, 'keys': STATUS_KEYS, 'passive': passive}, timeout=timeout, kill_group=True)
    else:
        p = call(script, {**rec, 'bin': REMOTE_BIN, 'keys': STATUS_KEYS, 'passive': passive}, timeout=timeout)
    if p.returncode: raise ConnectionError('Mini 状态暂不可读')
    return json.loads(p.stdout)

class StatusError(ConnectionError):
    """批量取 Mini 状态失败；reason 只写失败类别，不带远端输出。"""
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason

def query_all(recs, since=None, timeout=20, *, fresh=False):
    """一次 ssh 取 recs 的 run 摘要（Mini 端只跑一次 fleet status，再补读 24 小时外的 run 文件）。

    since 是 epoch 秒：给定时 Mini 端丢弃更早结束的终态行，不传输。
    返回 (rows, missing)：rows 为 {runId: 摘要}，missing 是 Mini 上找不到记录的 runId。
    """
    script = PATH_FIX + REMOTE_FLEET + '''import base64,datetime,json,pathlib,subprocess,sys
p=json.loads(base64.b64decode(sys.argv[1])); binary=remote_fleet(p['bin'])
try: live={x.get('runId'):x for x in json.loads(subprocess.run([str(binary),'status','--json','--full',*(['--fresh'] if p['fresh'] else [])],capture_output=True,text=True,check=True).stdout)}
except Exception: sys.exit(3)
root=pathlib.Path.home()/'.agent-fleet'; runs=root/'runs'; rows={}; missing=[]
archives=[d for d in root.glob('runs-archive-*') if d.is_dir()]
def stamp(row):
    try: return datetime.datetime.fromisoformat((row.get('finishedAt') or row.get('startedAt')).replace('Z','+00:00')).timestamp()
    except Exception: return None
for i in p['ids']:
    row=live.get(i)
    if row is None:
        try: row=json.loads((runs/(i+'.json')).read_text())
        except FileNotFoundError:
            if any((d/(i+'.json')).is_file() for d in archives):
                rows[i]={'runId':i,'status':'archived'}
            else: missing.append(i)
            continue
        except (OSError,ValueError): sys.exit(4)
    if p['since'] is not None and row.get('status') in ('done','failed','stopped','blocked'):
        t=stamp(row)
        if t is not None and t<p['since']: continue
    rows[i]={k:row.get(k) for k in p['keys']}
print(json.dumps({'rows':rows,'missing':missing}))
'''
    payload = {'ids': [r['id'] for r in recs], 'bin': REMOTE_BIN, 'since': since, 'fresh': fresh, 'keys': STATUS_KEYS}
    try:
        p = call(script, payload, timeout=timeout, kill_group=True)
    except subprocess.TimeoutExpired:
        raise StatusError(f'超时（{timeout:.1f} 秒内无响应）')
    except OSError:
        raise StatusError('连接失败（本机 mm 命令不可用）')
    if p.returncode == 255 or (p.returncode == 1 and '不可达' in p.stderr):
        raise StatusError(f'连接失败（exit={p.returncode}）')
    if p.returncode == 3:
        raise StatusError('Mini 端 fleet status 失败')
    if p.returncode:
        raise StatusError(f'Mini 端取数失败（exit={p.returncode}）')
    try:
        data = json.loads(p.stdout)
        return data['rows'], data['missing']
    except (ValueError, KeyError, TypeError):
        raise StatusError('返回格式错误')

def read(rec, kind='report', head=None, pull=False, row=None):
    row = row or query(rec)
    paths = {'report': remote_path(rec['report']), 'result': row.get('resultPath'),
             'log': (row.get('resultPath') or '').removesuffix('.result.md') + '.log'}
    path = paths[kind]
    script = """import base64,json,pathlib,sys
p=json.loads(base64.b64decode(sys.argv[1])); f=pathlib.Path(p['path'])
if not f.is_file() and p.get('kind') in ('result','log') and p.get('id'):
    ext='.result.md' if p['kind']=='result' else '.log'
    for d in sorted((pathlib.Path.home()/'.agent-fleet').glob('runs-archive-*'), reverse=True):
        cand=d/(p['id']+ext)
        if cand.is_file(): f=cand; break
data=f.read_bytes() if f.is_file() else None
print(json.dumps(base64.b64encode(data).decode() if data is not None else None))
"""
    if not path: print('Mini 文件路径不可用', file=sys.stderr); return 1
    p = call(script, {'path': path, 'kind': kind, 'id': rec.get('id')}, timeout=20)
    if p.returncode: raise ConnectionError('Mini 文件暂不可读')
    data = json.loads(p.stdout)
    if data is None: print('Mini 文件不存在：' + path, file=sys.stderr); return 1
    content = base64.b64decode(data).decode()
    if pull:
        dest = Path(rec['report']) if kind == 'report' else Path.home()/'.agent-fleet/runs'/(rec['id'] + ('.result.md' if kind == 'result' else '.log'))
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content)
        print('已拉回：' + str(dest))
    else:
        print(''.join(content.splitlines(keepends=True)[:head]) if head is not None else content, end='')
    return 0

@contextmanager
def parent_slot_released():
    parent = os.environ.get('FLEET_SLOT_RUN_ID') or os.environ.get('FLEET_DETACHED_RUN_ID')
    if not parent:
        yield
        return
    lease = subprocess.Popen(['node', str(Path(__file__).with_name('queue.mjs')), '--wait-parent'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        if lease.stdout.readline().strip() != 'ready': raise ValueError('父单让槽失败')
        yield
    finally:
        lease.communicate()
        if lease.returncode: raise ValueError('父单恢复槽位失败')


def print_dispatch_wake(run_id, signals, file=None, owner=None, line=None):
    """未答 ask 叫醒派单方时打印的下一步。已答复的信号不要走这里。"""
    out = file or sys.stdout
    for ask in signals:
        kind = ask.get('kind') or 'ask'
        text = (ask.get('text') or '').strip()
        tag = f"【提问超时 {int((ask.get('ageMs') or 0) // 60000)}m{' urgent' if ask.get('urgent') else ''}】" if ask.get('overdue') else ''
        print(f"[agent-fleet] {tag}未答 {kind} runId={run_id} askId={ask.get('id')}{(' ' + text) if text else ''}", file=out, flush=True)
        print(f'回复：fleet say {run_id} "<答复>" --ask {ask.get("id")}', file=out, flush=True)
    print('本单仍在运行。答复后重挂（run_in_background:true）：', file=out, flush=True)
    rehang = f'fleet wait --owner {owner} --follow' if owner and owner != 'unknown' else (f'fleet wait --line {line}' if line and line != 'unknown' else f'fleet wait --any {run_id}')
    print(rehang, file=out, flush=True)


def row_is_terminal(row):
    terminal = row.get('status') not in ('running', 'queued', 'parked', 'waiting', 'abnormal')
    handoff = row.get('autoFallback') or {}
    if terminal and row.get('autoFallbackPending') and handoff.get('active'):
        return False
    return terminal


def wait(rec, pull=False, quiet=False, wake_on_ask=False):
    with parent_slot_released():
        return _wait(rec, pull, quiet, wake_on_ask=wake_on_ask)


def record_quota_order(rec, row):
    """Mini 上的 run 失败结束：只读 Mini 端结构化状态文件里的 failureSignal 和 Codex 用量记录，交给调遣令自动记账；绝不扫 .log / .result.md 自由文本。失败告警，不影响任务。"""
    try:
        if row.get('verdict') == 'ok' or row.get('status') == 'stopped': return
        result = row.get('resultPath') or ''
        state_path = result.removesuffix('.result.md') + '.json' if result else ''
        script = PATH_FIX + '''import base64,json,pathlib,sys
p=json.loads(base64.b64decode(sys.argv[1]))
signal=None
for cand in (p.get('state'), str(pathlib.Path.home()/'.agent-fleet/runs'/(str(p.get('runId') or '') + '.json'))):
    if not cand: continue
    f=pathlib.Path(cand)
    if not f.is_file(): continue
    try:
        st=json.loads(f.read_text(errors='replace'))
        brief=st.get('brief') if isinstance(st.get('brief'), dict) else {}
        fr=brief.get('failureReport') if isinstance(brief.get('failureReport'), dict) else {}
        for s in (st.get('failureSignal'), brief.get('failureSignal'), fr.get('failureSignal')):
            if isinstance(s, dict) and s.get('code'):
                signal=s
                if s.get('code') != 'unknown': break
        if signal: break
    except Exception:
        pass
quota=None
try: quota=json.loads((pathlib.Path.home()/'.agent-fleet/runs/codex-quota.json').read_text())
except Exception: pass
print(json.dumps({'failureSignal':signal,'codexQuota':quota}))
'''
        p = call(script, {'state': state_path, 'runId': rec.get('id')}, timeout=20)
        if p.returncode:
            print('警告：无法读取 Mini 任务状态，未检查额度调遣令。', file=sys.stderr)
            return
        data = json.loads(p.stdout)
        signal = data.get('failureSignal')
        if not isinstance(signal, dict) or signal.get('code') not in ('quota', 'channel-unavailable'):
            return
        import order
        order.auto_record({'runId': rec['id'], 'name': rec.get('name'), 'route': row.get('route') or row.get('model'), 'finishedAt': row.get('finishedAt'),
                           'failureSignal': signal, 'codexQuota': data.get('codexQuota')},
                          warn=lambda message: print(message, file=sys.stderr))
    except Exception as error:
        print(f'警告：Mini 额度调遣令自动记账失败（{type(error).__name__}）。', file=sys.stderr)

def guard_remote_mailbox(*, probe=False):
    return runpy.run_path(str(Path(__file__).with_name('watch-store.py')))['guard_mailbox_write'](probe=probe)


def wait_events(run, terminal):
    guard_remote_mailbox()
    script = PATH_FIX + REMOTE_FLEET + '''import base64,json,pathlib,subprocess,sys
binary, data = json.loads(base64.b64decode(sys.argv[1]))
binary = remote_fleet(binary)
sys.exit(subprocess.run([str(binary), 'watch', '--serve'], input=json.dumps(['wait-events', data]), text=True).returncode)
'''
    reply = call(script, [REMOTE_BIN, dict(run=run, terminal=terminal)], timeout=12)
    if reply.returncode:
        raise ConnectionError('Mini 信箱暂不可读')
    return json.loads(reply.stdout)


def progress_chunk(rec, row, offset):
    script = PATH_FIX + REMOTE_FLEET + """import base64,json,pathlib,subprocess,sys
p=json.loads(base64.b64decode(sys.argv[1])); binary=remote_fleet(p['bin'])
module=binary.resolve().parent.parent/'src/live-progress.mjs'
code="const m=await import(process.argv[1]); const r=m.readProgress(process.argv[2], Number(process.argv[3]), process.argv[4]); r.reports=m.reportProgress(process.argv[5]); console.log(JSON.stringify(r))"
result=subprocess.run(['node','--input-type=module','-e',code,module.as_uri(),p['log'],str(p['offset']),p['model'],p['report']],capture_output=True,text=True,check=True)
print(result.stdout,end='')
"""
    result_path = row.get('resultPath') or ''
    log = result_path.removesuffix('.result.md') + '.log' if result_path else ''
    result = call(script, {'bin': REMOTE_BIN, 'log': log, 'offset': offset, 'model': row.get('model') or 'fleet', 'report': remote_path(rec.get('report') or '')}, timeout=12)
    if result.returncode: raise ConnectionError('Mini 过程日志暂不可读')
    return json.loads(result.stdout)


def wait_poll(rec, offset, quiet=False, timeout=20):
    """Combined single-SSH poll for status + incremental progress + ask events (replaces 3 SSH calls/tick)."""
    script = PATH_FIX + REMOTE_FLEET + r'''import base64,datetime,json,os,pathlib,re,runpy,subprocess,sys,time
p=json.loads(base64.b64decode(sys.argv[1]))
run_id=p['id']; root=pathlib.Path.home()/'.agent-fleet'; runs=pathlib.Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or (root/'runs'))
raw_path=runs/(run_id+'.json')
def load_row():
    try:
        return json.loads(raw_path.read_text()), None
    except FileNotFoundError:
        for d in sorted(runs.parent.glob('runs-archive-*'), reverse=True):
            cand=d/(run_id+'.json')
            if cand.is_file():
                return json.loads(cand.read_text()), d
        return None, None
row, archived_dir = load_row()
if row is None:
    raise FileNotFoundError(raw_path)

def alive(pid, command=None):
    if not isinstance(pid,int) or isinstance(pid,bool) or pid<=0: return False
    try: os.kill(pid,0)
    except ProcessLookupError: return False
    except PermissionError: return True
    if not command: return True
    ps=subprocess.run(['ps','-ww','-p',str(pid),'-o','command='],capture_output=True,text=True)
    current=ps.stdout.strip()
    return not current or current==command

state=row.get('status')
if state=='running':
    hb=row.get('heartbeatAt') or ''
    hb_stale=False
    try:
        hb_ts=datetime.datetime.fromisoformat(hb.replace('Z','+00:00')).timestamp()
        hb_stale=(time.time()-hb_ts)>=90.0
    except Exception:
        hb_stale=True
    if hb_stale or not alive(row.get('pid')):
        if not alive(row.get('pid'), row.get('command')) and not alive(row.get('childPid'), row.get('childCommand')):
            # Re-read raw_path before declaring zombie to close normal-exit TOCTOU race.
            fresh, fresh_arch = load_row()
            if fresh is not None:
                row = fresh
                if fresh_arch is not None: archived_dir = fresh_arch
            if row.get('status') != 'running':
                state = row.get('status')
            elif alive(row.get('pid'), row.get('command')) or alive(row.get('childPid'), row.get('childCommand')):
                hb2=row.get('heartbeatAt') or ''
                try:
                    hb2_stale=(time.time()-datetime.datetime.fromisoformat(hb2.replace('Z','+00:00')).timestamp())>=90.0
                except Exception:
                    hb2_stale=True
                state='abnormal' if (hb2_stale or not alive(row.get('pid'), row.get('command'))) else 'running'
            else:
                # Confirmed zombie crash: invoke fleet status --fresh once to persist reconcileDetached
                # (failed status, failureSignal: zombie, dead-snapshot.json, result.md).
                try:
                    subprocess.run([str(remote_fleet(p['bin'])), 'status', '--json', '--full', '--fresh'], capture_output=True, text=True, timeout=15)
                except Exception:
                    pass
                reconciled, rec_arch = load_row()
                if reconciled is not None:
                    row = reconciled
                    if rec_arch is not None: archived_dir = rec_arch
                state = row.get('status')
                if state == 'running':
                    state = 'failed'
        else:
            state='abnormal'
    if state=='running':
        try:
            q=json.loads((runs/(run_id+'.queue.json')).read_text())
            if q.get('state') in ('queued','parked','waiting'): state=q['state']
        except (OSError,ValueError): pass
        if state=='running' and isinstance(row.get('agyQueue'), dict) and row['agyQueue'].get('waiting'):
            state='queued'

if archived_dir is not None and row.get('resultPath') and not pathlib.Path(row['resultPath']).is_file():
    arch_res=archived_dir/(run_id+'.result.md')
    if arch_res.is_file(): row={**row, 'resultPath': str(arch_res)}

output={k:row.get(k) for k in p['keys']}
output['status']=state; output['state']=state
if state=='failed' and not output.get('verdict'):
    output['verdict']='fail'
    output['exitCode']=output.get('exitCode') or 1
if row.get('autoFallbackPending'):
    try: handoff=json.loads((runs/(run_id+'.auto-fallback')).read_text())
    except (OSError,ValueError): handoff=None
    active=(not handoff and (alive(row.get('pid'),row.get('command')) or alive(row.get('autoFallbackPid')))) or (handoff and handoff.get('state')=='starting' and alive(handoff.get('pid')))
    output['autoFallback']={'active':bool(active),**{k:(handoff or {}).get(k) for k in ('state','candidate','exitCode')}}
    output['autoFallback'].update({k:handoff[k] for k in ('target','targetTerminal') if handoff and k in handoff})
brief=row.get('brief'); output['usage']=brief.get('usage') if isinstance(brief,dict) else None

terminal=state not in ('running','queued','parked','waiting','abnormal')
handoff=output.get('autoFallback') or {}
if terminal and output.get('autoFallbackPending') and handoff.get('active'):
    terminal=False

if terminal and p.get('schedule'):
    fleet_root=remote_fleet(p['bin']).parent.parent
    project=row.get('project') or row.get('cwd')
    if p.get('anchor') or row.get('briefPath') or (project and (pathlib.Path(project)/'.agent-fleet/project.json').is_file()):
        script="import {notifySchedule} from './src/schedule.mjs'; import {readState} from './src/detach.mjs'; notifySchedule([readState(process.argv[1],{includeArchive:true})],process.argv[2])"
        try:
            check=subprocess.run(['node','--input-type=module','-e',script,run_id,p.get('anchor') or ''],cwd=fleet_root,capture_output=True,text=True,timeout=5)
            output['schedule']=check.stderr.strip() if not check.returncode else '排期表检查失败，请核对版本。'
        except (OSError,subprocess.TimeoutExpired):
            output['schedule']='排期表检查失败，请核对 Mini。'

chunk={'offset':p['offset'],'lines':[],'reports':[]}
events=[]; events_ok=True
if not p['quiet']:
    binary=remote_fleet(p['bin']); fleet_root=binary.parent.parent
    redactor=None
    try:
        redactor=runpy.run_path(str(fleet_root/'bin/redact'))['redact_lines']
    except Exception: pass
    def redact_text(text):
        if redactor:
            try: return ''.join(redactor([text]))
            except Exception: pass
        return text
    result_path=row.get('resultPath') or ''
    log_path=result_path[:-len('.result.md')]+'.log' if result_path.endswith('.result.md') else str(runs/(run_id+'.log'))
    if not pathlib.Path(log_path).is_file() and archived_dir is not None:
        arch_log=archived_dir/(run_id+'.log')
        if arch_log.is_file(): log_path=str(arch_log)
    off=int(p['offset'] or 0)
    if log_path and pathlib.Path(log_path).is_file():
        with open(log_path,'rb') as f:
            size=os.fstat(f.fileno()).st_size
            if off>size: off=0
            if size>off:
                f.seek(off); buf=f.read(size-off)
                end=buf.rfind(b'\n')
                if end>=0:
                    chunk['offset']=off+end+1
                    model=row.get('model') or 'fleet'
                    label='codex' if re.search(r'codex|gpt',model,re.I) else ('grok' if re.search(r'grok',model,re.I) else re.sub(r'[^\w.-]','-',str(model)))
                    ts=time.strftime('%H:%M:%S')
                    for raw_line in buf[:end+1].decode('utf-8','replace').split('\n'):
                        idx=raw_line.find('{')
                        if idx<0: continue
                        try: ev=json.loads(raw_line[idx:])
                        except ValueError: continue
                        if not isinstance(ev,dict): continue
                        item=(ev.get('params') or {}).get('item') if isinstance(ev.get('params'),dict) else None
                        item=item or ev.get('item') or ev
                        if not isinstance(item,dict): continue
                        kind=str(item.get('type') or '')
                        inp=item.get('input') or item.get('rawInput') or {}
                        if not isinstance(inp,dict): inp={}
                        name=str(item.get('name') or item.get('toolName') or '')
                        method=str(ev.get('method') or '')
                        ev_type=str(ev.get('type') or '')
                        text=None; line_label=label
                        if re.fullmatch(r'fleet/(park|wake|queued)', method):
                            line_label=method[6:]
                            detail=ev.get('detail')
                            text=detail.strip() if isinstance(detail,str) and detail.strip() else {'park':'等待外部条件','wake':'已唤醒','queued':'等待执行槽位'}[line_label]
                        elif method in ('item/started',) or ev_type=='item.started':
                            if re.search(r'commandExecution|command_execution', kind):
                                text='运行 '+str(item.get('command') or '')
                            elif method=='item/started' and re.search(r'fileChange|file_change', kind):
                                changes=item.get('changes')
                                text='改 '+(', '.join(str(x.get('path','')) for x in changes if isinstance(x,dict)) if isinstance(changes,list) else str(item.get('path') or '文件'))
                        elif ev_type=='item.completed' and re.search(r'fileChange|file_change', kind):
                            changes=item.get('changes')
                            text='改 '+(', '.join(str(x.get('path','')) for x in changes if isinstance(x,dict)) if isinstance(changes,list) else str(item.get('path') or '文件'))
                        if not text and kind in ('tool_use','tool_call'):
                            if re.search(r'bash|shell|command|terminal',name,re.I) or inp.get('command'):
                                text='运行 '+str(inp.get('command') or '')
                            elif re.search(r'edit|write|patch',name,re.I):
                                text='改 '+str(inp.get('file_path') or inp.get('path') or '文件')
                            elif re.search(r'plan|todo',name,re.I):
                                text='更新计划'
                        elif not text and re.search(r'plan',kind,re.I) and re.search(r'started|completed|updated', method or ev_type):
                            text='更新计划'
                        if text:
                            safe=re.sub(r'\s+',' ',redact_text(text)).strip()
                            chunk['lines'].append(f'{ts} [{line_label}] {safe}'[:160])
    rep_path=p.get('report') or ''
    if rep_path and pathlib.Path(rep_path).is_file():
        try:
            ts=time.strftime('%H:%M:%S')
            for line in pathlib.Path(rep_path).read_text('utf-8','replace').split('\n'):
                if re.match(r'^V\d+\s*[｜|]\s*(?:已过|未过|等外部|待下游|已回滚|不适用)', line):
                    safe=re.sub(r'[\r\n\t]+',' ',redact_text(line))
                    chunk['reports'].append(f'{ts} [report] {safe}'[:160])
        except OSError: pass
    # Only touch watch-store SQLite when terminal or an .asks file exists for this run.
    if p['mailbox'] and (terminal or (runs/(run_id+'.asks')).is_file()):
        try:
            sys.path.insert(0, str(fleet_root/'src'))
            ws=runpy.run_path(str(fleet_root/'src/watch-store.py'))
            events=ws['request']('wait-events', {'run': run_id, 'terminal': terminal}, remote=False)
        except Exception:
            events_ok=False

unanswered=[]; awaiting_resume=False
ask_file=runs/(run_id+'.asks')
if ask_file.is_file():
    def load_lines(path):
        try: text=path.read_text(errors='replace')
        except OSError: return []
        rows=[]
        for line in text.splitlines():
            try: item=json.loads(line)
            except ValueError: continue
            if isinstance(item, dict): rows.append(item)
        return rows
    asks=[a for a in load_lines(ask_file) if a.get('kind')!='progress' and isinstance(a.get('id'), str) and isinstance(a.get('at'), str)]
    expired={a['id'] for a in load_lines(runs/(run_id+'.asks-expired')) if isinstance(a.get('id'), str)}
    replied=set()
    for entry in load_lines(runs/(run_id+'.inbox')):
        if entry.get('type')=='say' and isinstance(entry.get('askId'), str): replied.add(entry['askId'])
    mail_dir=runs/'deferred-mail'
    if mail_dir.is_dir():
        for mail_path in mail_dir.glob('*.json'):
            try: mail=json.loads(mail_path.read_text(errors='replace'))
            except (OSError, ValueError): continue
            if isinstance(mail, dict) and isinstance(mail.get('askId'), str) and (mail.get('runId')==run_id or mail.get('askOwnerId')==run_id):
                replied.add(mail['askId'])
    open_asks=[a for a in asks if a['id'] not in expired and a['id'] not in replied]
    awaiting_resume=any(a['id'] in replied for a in asks)
    review_ids={a['id'] for a in open_asks if a.get('kind')=='review'}
    if review_ids and row.get('taskId'):
        linked=set(); task=row.get('taskId')
        ids_key=sorted(review_ids)
        cache_path=None; stamp=None
        if re.fullmatch(r'[\w.-]+', run_id):
            cache_path=root/'watch'/'review-links'/(run_id+'.json')
            try: stamp=runs.stat().st_mtime_ns
            except OSError: stamp=None
        cached=None
        if cache_path is not None and stamp is not None:
            try: cached=json.loads(cache_path.read_text())
            except (OSError, ValueError): cached=None
        if isinstance(cached, dict) and cached.get('task')==task and cached.get('ids')==ids_key and cached.get('stamp')==stamp and isinstance(cached.get('linked'), list):
            linked=set(x for x in cached['linked'] if isinstance(x, str))
        else:
            for cand in runs.glob('*.json'):
                if cand.name.count('.')!=1 or cand.name==run_id+'.json' or cand.name.startswith('.'): continue
                try: recj=json.loads(cand.read_text(errors='replace'))
                except (OSError, ValueError): continue
                if isinstance(recj, dict) and recj.get('review') and recj.get('forTaskId')==task and recj.get('reviewRequestId') in review_ids:
                    linked.add(recj['reviewRequestId'])
            if cache_path is not None and stamp is not None:
                try:
                    cache_path.parent.mkdir(parents=True, exist_ok=True)
                    cache_path.write_text(json.dumps({'task':task,'ids':ids_key,'linked':sorted(linked),'stamp':stamp}))
                except OSError: pass
        open_asks=[a for a in open_asks if a['id'] not in linked]
    redact_bin=remote_fleet(p['bin']).parent.parent/'bin'/'redact'
    def clip(text):
        safe=re.sub(r'\s+',' ', text or '').strip()[:400]
        if redact_bin.is_file():
            try:
                done=subprocess.run([str(redact_bin)], input=safe, capture_output=True, text=True, timeout=5)
                if done.returncode==0: return (done.stdout or '').strip()[:400]
            except (OSError, subprocess.TimeoutExpired): pass
            return '[REDACTED]'
        return safe
    for a in open_asks:
        unanswered.append({'id':a['id'],'kind':a.get('kind') or 'ask','text':clip(a.get('text') if isinstance(a.get('text'), str) else '')})
print(json.dumps({'row':output,'chunk':chunk,'events':events,'eventsOk':events_ok,'unanswered':unanswered,'awaitingResume':awaiting_resume}))
'''
    p = call(script, {
        'id': rec['id'],
        'bin': REMOTE_BIN,
        'keys': STATUS_KEYS,
        'offset': offset,
        'schedule': sys.argv[1:2] in (['wait'], ['wait-any']),
        'anchor': remote_path(option_value(sys.argv, '--anchor') or os.getenv('FLEET_ANCHOR', '')),
        'quiet': quiet,
        'mailbox': not quiet and guard_remote_mailbox(probe=True),
        'report': remote_path(rec.get('report') or ''),
    }, timeout=timeout, kill_group=True)
    if p.returncode:
        raise ConnectionError('Mini 状态暂不可读')
    return json.loads(p.stdout)


_ORIG_QUERY = query
_ORIG_PROGRESS_CHUNK = progress_chunk
_ORIG_WAIT_EVENTS = wait_events


def _wait(rec, pull=False, quiet=False, wake_on_ask=False):
    owner = dispatch_owner()
    lease = dict(owner=owner, pid=os.getpid()) if wake_on_ask and owner and rec.get('owner') == owner else None
    root = Path(__file__).resolve().parents[1]

    def renew():
        if lease:
            board_store(root, {0: ['board-listening', lease]})

    try:
        return _wait_progress(rec, pull, quiet, wake_on_ask, renew)
    finally:
        if lease:
            board_store(root, {0: ['board-listening', {**lease, 'stop': True}]})


def _wait_progress(rec, pull, quiet, wake_on_ask, renew):
    warned_mailbox = False
    noted_resume = set()
    offset = 0
    last = None
    repeated = count = omitted = 0
    disconnected = False
    reports = set()
    use_combined = (query is _ORIG_QUERY and progress_chunk is _ORIG_PROGRESS_CHUNK and wait_events is _ORIG_WAIT_EVENTS)
    def emit(line):
        print(line, flush=True)
    while True:
        renew()
        try:
            if use_combined:
                polled = wait_poll(rec, offset, quiet=quiet)
                row = polled['row']
                chunk = polled['chunk']
                polled_events = polled.get('events') or []
                polled_events_ok = polled.get('eventsOk', True)
            else:
                row = query(rec, kill_group=True, passive=True)
                chunk = progress_chunk(rec, row, offset) if not quiet else {'offset': offset, 'lines': [], 'reports': []}
                polled_events = None
                polled_events_ok = True
            if not quiet:
                offset = chunk['offset']
                fresh_reports = [line for line in chunk.get('reports', []) if line[9:] not in reports]
                reports.update(line[9:] for line in fresh_reports)
                for line in chunk['lines'] + fresh_reports:
                    key = re.match(r'^\S+ (\[[^]]+\] (?:运行|改|更新计划|等待外部条件|已唤醒|等待执行槽位))', line)
                    key = key.group(1) if key else line
                    if key == last:
                        repeated += 1
                        continue
                    if repeated:
                        if count < 300:
                            emit(f'           [progress] 同类事件另有 {repeated} 条'); count += 1
                        else: omitted += repeated
                        repeated = 0
                    last = key
                    if count < 300: emit(line); count += 1
                    else: omitted += 1
            disconnected = False
            terminal = row.get('status') not in ('running', 'queued', 'parked', 'waiting', 'abnormal')
            handoff = row.get('autoFallback') or {}
            if terminal and row.get('autoFallbackPending') and handoff.get('active'):
                terminal = False
            if use_combined:
                if not polled_events_ok and not quiet:
                    if not warned_mailbox:
                        print('Mini 信箱暂不可读。', file=sys.stderr, flush=True)
                        warned_mailbox = True
                elif not quiet:
                    for summary in polled_events:
                        print(f"[agent-fleet] 【待答复 ask】runId={rec['id']} {summary}，用 fleet say {rec['id']} 回复。", flush=True)
            else:
                try:
                    for summary in ([] if quiet else wait_events(rec['id'], terminal)):
                        print(f"[agent-fleet] 【待答复 ask】runId={rec['id']} {summary}，用 fleet say {rec['id']} 回复。", flush=True)
                except (ConnectionError, OSError, subprocess.SubprocessError, ValueError):
                    if not warned_mailbox:
                        print('Mini 信箱暂不可读。', file=sys.stderr, flush=True)
                        warned_mailbox = True
            if terminal:
                if repeated:
                    if count < 300: emit(f'           [progress] 同类事件另有 {repeated} 条')
                    else: omitted += repeated
                if omitted: emit(f'           [progress] 超出上限，省略 {omitted} 条事件')
                if row.get('autoFallbackPending') and handoff.get('state') == 'finished':
                    record_quota_order(rec, row)
                    target = handoff.get('targetTerminal') or {}
                    fields = (('runId', handoff.get('target')), ('status', target.get('status')),
                              ('failure', target.get('failureCode')), ('codexErrorCode', target.get('codexErrorCode')))
                    detail = ''.join(f' {key}={value}' for key, value in fields if value)
                    print(f"[agent-fleet] 自动换线 {handoff.get('candidate')} 终态 exit={handoff.get('exitCode')}{detail}", flush=True)
                    if pull or os.environ.get('FLEET_PULL_REPORTS') == '1':
                        if read(rec, 'report', pull=True, row=row): return 1
                    return 0 if handoff.get('exitCode') == 0 else 1
                break
            if wake_on_ask and use_combined:
                signals = polled.get('unanswered') or []
                if signals:
                    print_dispatch_wake(rec['id'], signals, owner=rec.get('owner'), line=rec.get('line'))
                    return 0
                if polled.get('awaitingResume') and rec['id'] not in noted_resume:
                    print(f"[agent-fleet] {rec['id']} 有已答复、等任务恢复的信号，继续等到终态或新的未答信号。", file=sys.stderr, flush=True)
                    noted_resume.add(rec['id'])
        except (ConnectionError, OSError, subprocess.TimeoutExpired, ValueError):
            if not disconnected: print('Mini 连接中断，等待重连…', file=sys.stderr, flush=True)
            disconnected = True
        time.sleep(5 if wake_on_ask else 15)
    record_quota_order(rec, row)
    while True:
        try:
            result = row.get('resultPath') or ''
            log = result.removesuffix('.result.md') + '.log' if result else ''
            print('verdict: ' + str(row.get('verdict')))
            if result: read(rec, 'result', head=3, row=row)
            print('Mini REPORT: ' + remote_path(rec['report']))
            print('Mini result: ' + result)
            print('Mini log: ' + log)
            if pull or os.environ.get('FLEET_PULL_REPORTS') == '1':
                report_error = read(rec, 'report', pull=True, row=row)
                result_error = read(rec, 'result', pull=True, row=row)
                if report_error or result_error: return row.get('exitCode') or 1
            usage = row.get('usage')
            if isinstance(usage, dict):
                values = [usage.get(k) for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')]
                total = sum(values) if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in values) else 0
                print('缓存命中率 ' + (f'{100 * values[1] / total:.2f}%' if total > 0 else '未知'))
            print('终态摘要：' + str(row.get('verdict')))
            if rec.get('owner') and rec['owner'] not in ('auto', 'unknown'):
                print(f"重挂监听：fleet wait --owner {rec['owner']} --follow")
            elif rec.get('line') and rec['line'] != 'unknown':
                print(f"重挂监听：fleet wait --line {rec['line']}")
            if row.get('schedule'): print(row['schedule'], file=sys.stderr)
            return 0 if row.get('verdict') == 'ok' else (row.get('exitCode') or 1)
        except (ConnectionError, OSError, subprocess.TimeoutExpired):
            print('Mini 连接中断，等待重连…', file=sys.stderr, flush=True); time.sleep(5)

def wait_any_cli(argv):
    """Mini 上的 fleet wait --any：任一终态或未答 ask 即返回。已答复的不返回。"""
    timeout = None
    ids = []
    index = 0
    while index < len(argv):
        if argv[index] == '--anchor':
            index += 2
            continue
        if argv[index] == '--timeout' and index + 1 < len(argv):
            timeout = float(argv[index + 1])
            index += 2
            continue
        if argv[index].startswith('--'):
            index += 1
            continue
        ids.append(argv[index])
        index += 1
    if not ids:
        print('用法: fleet wait --any <runId>...', file=sys.stderr)
        return 2
    recs = []
    for spec in ids:
        rec = find(spec)
        if not rec or rec.get('local'):
            print(spec + ' 不是 Mini 上的任务。', file=sys.stderr)
            return 2
        recs.append(rec)
    with parent_slot_released():
        return _wait_any(recs, timeout)


def wait_any_cursor_path(ids):
    root = Path(os.environ.get('AGENT_FLEET_RUNS_DIR', Path.home() / '.agent-fleet/runs'))
    key = hashlib.sha256(json.dumps(sorted(ids), separators=(',', ':')).encode()).hexdigest()
    return root / ('.wait-any-' + key + '.json')


def load_reported_asks(path):
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return set()
    return {item for item in data if isinstance(item, str)} if isinstance(data, list) else set()


def save_reported_asks(path, seen):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + f'.{os.getpid()}.tmp')
    temp.write_text(json.dumps(sorted(seen), separators=(',', ':')))
    os.replace(temp, path)


def _wait_any(recs, timeout):
    started = time.time()
    noted = set()
    cursor = wait_any_cursor_path([rec['id'] for rec in recs])
    seen = load_reported_asks(cursor)
    while True:
        for rec in recs:
            try:
                polled = wait_poll(rec, 0, quiet=True, timeout=20)
            except (ConnectionError, OSError, subprocess.TimeoutExpired, ValueError):
                continue
            row = polled['row']
            signals = [item for item in (polled.get('unanswered') or []) if isinstance(item, dict)]
            fresh = [item for item in signals if item.get('id') not in seen]
            if fresh and not row_is_terminal(row):
                seen.update(item.get('id') for item in fresh if item.get('id'))
                try:
                    save_reported_asks(cursor, seen)
                except OSError:
                    pass
                print(json.dumps({'runId': rec['id'], 'event': 'pending', 'signals': fresh}, ensure_ascii=False), flush=True)
                print_dispatch_wake(rec['id'], fresh, file=sys.stderr)
                return 0
            if polled.get('awaitingResume') and rec['id'] not in noted:
                print(f"[agent-fleet] {rec['id']} 有已答复、等任务恢复的信号，继续等到终态或新的未答信号。", file=sys.stderr, flush=True)
                noted.add(rec['id'])
            if row_is_terminal(row):
                print(json.dumps({'runId': rec['id'], 'event': 'terminal', 'status': row.get('status')}, ensure_ascii=False), flush=True)
                print(f"本单已结束，无需再挂监听。runId={rec['id']}", file=sys.stderr, flush=True)
                if row.get('schedule'): print(row['schedule'], file=sys.stderr)
                return 0 if row.get('verdict') == 'ok' else (row.get('exitCode') or 1)
        if timeout is not None and time.time() - started >= timeout:
            return 1
        time.sleep(5)


def forward(args):
    p = call(PATH_FIX + REMOTE_FLEET + '''import base64,json,pathlib,subprocess,sys
p,epoch=json.loads(base64.b64decode(sys.argv[1])); _os.environ['FLEET_EPOCH']=epoch; p[0]=str(remote_fleet(p[0])); r=subprocess.run(p, text=True); sys.exit(r.returncode)
''', [[REMOTE_BIN, *args], os.environ.get('FLEET_EPOCH','')], timeout=90)
    sys.stdout.write(p.stdout); sys.stderr.write(p.stderr)
    return p.returncode

def dispatch_owner():
    for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_OWNER',
                'FLEET_DISPATCH_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'):
        value = os.environ.get(key, '')
        if value not in ('unknown', 'auto') and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}', value):
            return value
    return ''


def dispatch_local_command(root, command, options):
    scripts = {'asks': 'src/asks-cli.mjs', 'wait': 'bin/agent-fleet.mjs', 'archive-runs': 'bin/fleet-runs-archive.mjs'}
    argv = ['node', str(root / scripts.get(command, 'src/board-cli.mjs'))]
    if command not in ('asks', 'archive-runs'):
        argv.append(command)
    return [*argv, *options]


def dispatch_remote_command(args, probe=None, store_request=None):
    guard_remote_mailbox()
    script = PATH_FIX + REMOTE_FLEET + """
import base64,json,os,subprocess,sys
binary,args,owner,line,since,probe,request=json.loads(base64.b64decode(sys.argv[1]))
os.environ.update(FLEET_MACHINE='mini', FLEET_OWNER=owner, FLEET_LINE=line, FLEET_WAIT_SINCE=since)
os.environ.update(probe)
path=str(remote_fleet(binary))
if request is not None:
    sys.exit(subprocess.run([path,'watch','--serve'], input=json.dumps(request), text=True).returncode)
os.execv(path,[path,*args])
"""
    payload = [REMOTE_BIN, args, dispatch_owner(), os.environ.get('FLEET_LINE', ''),
               os.environ.get('FLEET_WAIT_SINCE', ''), {'FLEET_EPOCH': os.environ.get('FLEET_EPOCH', ''), **(probe or {})}, store_request]
    data = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode()).decode()
    remote = 'python3 -c ' + shlex.quote(script) + ' ' + shlex.quote(data)
    return _ssh_mux_cmd(remote) or [MM, remote]


def board_process(argv, timeout, env=None, input_text=None):
    try:
        with subprocess.Popen(argv, stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env) as proc:
            try:
                out, err = proc.communicate(input_text, timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                return (124, '', '读取跨设备派单状态超时。')
            return (proc.returncode, out, err)
    except OSError as error:
        return (1, '', str(error))


def board_pair(root, command, options, timeout, probe=None, snapshots=None):
    local = dispatch_local_command(root, command, [*options, '--local'])
    local_probe = dict(probe or {})
    remote_probe = dict(probe or {})
    for side, snapshot in (snapshots or {}).items():
        (local_probe if side == 0 else remote_probe)['FLEET_WAIT_SEEN'] = str(snapshot)
    if 'FLEET_ANCHOR' in remote_probe:
        remote_probe['FLEET_ANCHOR'] = remote_path(remote_probe['FLEET_ANCHOR'])
    remote = dispatch_remote_command([command, *options], probe=remote_probe)
    with ThreadPoolExecutor(max_workers=2) as pool:
        left = pool.submit(board_process, local, timeout, {**os.environ, **local_probe})
        right = pool.submit(board_process, remote, timeout)
        return [left.result(), right.result()]


def board_store(root, requests):
    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = []
        if 0 in requests:
            local = ['python3', str(root / 'src/watch-store.py'), '--serve']
            calls.append(pool.submit(board_process, local, 3, input_text=json.dumps(requests[0])))
        if 1 in requests:
            remote = dispatch_remote_command([], store_request=requests[1])
            calls.append(pool.submit(board_process, remote, 3))
        return [call.result() for call in calls]


def option_value(options, name, default=None):
    for i, option in enumerate(options):
        if option == name:
            return options[i + 1] if i + 1 < len(options) else default
        if option.startswith(name + '='):
            return option.split('=', 1)[1]
    return default


def wait_board_pair(root, options):
    raw_timeout = option_value(options, '--timeout')
    deadline = float('inf')
    if raw_timeout is not None:
        match = re.fullmatch(r'(\d+(?:\.\d+)?)(ms|s|m|h)?', raw_timeout)
        if not match or float(match[1]) <= 0:
            raise ValueError('监听超时须为正数，支持 ms/s/m/h。')
        deadline = time.monotonic() + float(match[1]) * {None: 1, 'ms': .001, 's': 1, 'm': 60, 'h': 3600}[match[2]]
    forwarded = []
    skip = False
    for option in options:
        if skip:
            skip = False
        elif option in ('--timeout', '--anchor'):
            skip = True
        elif not option.startswith(('--timeout=', '--anchor=')):
            forwarded.append(option)
    owner = option_value(options, '--owner')
    line = option_value(options, '--line')
    rehang = shlex.join(['fleet', 'wait', '--owner', owner, '--follow'] if owner else ['fleet', 'wait', '--line', line or 'unknown'])
    if option_value(options, '--interval') is not None:
        rehang += ' --interval ' + shlex.quote(option_value(options, '--interval'))
    if '--batch-asks' in options: rehang += ' --batch-asks'
    anchor = option_value(options, '--anchor') or os.getenv('FLEET_ANCHOR')
    if anchor: rehang += ' --anchor ' + shlex.quote(anchor)
    lease = dict(owner=owner, pid=int.from_bytes(os.urandom(6), 'big')) if owner and owner == dispatch_owner() else None
    probe = {'FLEET_WAIT_PROBE': '1', 'FLEET_WAIT_SAY': '1', 'FLEET_WAIT_LEASE': str(lease['pid']) if lease else ''}
    if anchor: probe['FLEET_ANCHOR'] = anchor
    if lease:
        board_store(root, {0: ['board-listening', lease]})
    connected = {0}
    snapshots = {}
    failures = 0
    print(f'[agent-fleet] 正在监听本机和 Mini，包含之后新派的单。重挂：{rehang}', file=sys.stderr, flush=True)
    try:
        while True:
            if output_closed(1):
                return 1
            span = max(1, int(min(3, deadline - time.monotonic()) * 1000))
            events = {}
            errors = []
            receipts = {}
            notices = []
            ready = False
            for side, (code, out, err) in enumerate(board_pair(
                    root, 'wait', [*forwarded, '--quiet', '--timeout', f'{span}ms'], 12, probe=probe, snapshots=snapshots)):
                try:
                    payload = json.loads(out)
                    if code not in (0, 1) or payload.get('event') not in ('timeout', 'pending', 'terminal-ask', 'terminal', 'alert', 'flow', 'say-warning'):
                        raise ValueError('invalid listener output')
                    connected.add(side)
                    cursor = payload.get('cursor') or payload.get('receipt') or {}
                    if 'seenThrough' in cursor:
                        snapshots.setdefault(side, cursor.pop('seenThrough'))
                    ready |= bool(payload['events']) and not payload.get('held', False)
                    notices.extend(line[7:] for line in err.splitlines() if line.startswith('排期提醒 >>'))
                    for event in payload['events']:
                        signal_ids = tuple(signal['id'] for signal in event.get('signals', []))
                        events[(event['runId'], event['event'], event.get('messageId'), signal_ids)] = event
                    if payload.get('cursor'):
                        receipts[side] = ['board-wait-cursor', dict(payload['cursor'], events=[])]
                    if payload.get('receipt'):
                        receipts[side] = ['board-wait-cursor', payload['receipt']]
                except (ValueError, KeyError, TypeError):
                    label = '本机' if side == 0 else 'Mini'
                    errors.append(f'{label}：{err.strip() or "监听没有返回事件。"}')
            failures = failures + 1 if errors else 0
            if errors:
                print('跨设备监听有设备异常：' + '\n'.join(errors), file=sys.stderr, flush=True)
            if ready or failures >= 5 or time.monotonic() >= deadline:
                if not ready:
                    events.clear()
                    receipts.clear()
                    notices.clear()
                ordered = sorted(events.values(), key=lambda item: item['event'] != 'pending')
                if any(item['event'] not in ('alert', 'say-warning') for item in ordered):
                    for _, receipt in receipts.values():
                        receipt['delivered'] = True
                else:
                    receipts = {side: req for side, req in receipts.items() if req[1]['events']}
                body = ordered[0] if ordered else {'event': 'error' if errors else 'timeout', 'line': line, 'owner': owner}
                if errors:
                    body = {**body, 'errors': errors}
                print(json.dumps({**body, 'events': ordered, 'rehang': rehang}, ensure_ascii=False), flush=True)
                for event in ordered:
                    print_dispatch_event(event)
                print(f'重挂监听：{rehang}', file=sys.stderr, flush=True)
                for notice in dict.fromkeys(notices): print(notice, file=sys.stderr)
                # Record delivery only after the coordinator has copied the batch to its output.
                if receipts and any(code for code, _, _ in board_store(root, receipts)):
                    print('部分事件未登记送达，下次监听可能重复显示。', file=sys.stderr, flush=True)
                return 0 if events else 1
            if errors:
                time.sleep(min(1, max(0, deadline - time.monotonic())))
    finally:
        if lease:
            board_store(root, {side: ['board-listening', {**lease, 'stop': True}] for side in connected})


def print_dispatch_event(event):
    if event['event'] in ('flow', 'say-warning'):
        print(event['summary'], file=sys.stderr, flush=True)
        return
    if event['event'] == 'alert':
        print(f"项目告警：{event['summary']}", file=sys.stderr, flush=True)
        return
    label = f"{event['name']}，编号 {event['id']}，报告 {event.get('reportPath') or '未登记'}"
    if event['event'] == 'pending':
        print(f'派单 {label}，待回复。', file=sys.stderr, flush=True)
        print_dispatch_wake(event['runId'], event['signals'], owner=event.get('owner'), line=event.get('line'), file=sys.stderr)
    elif event.get('signals'):
        print(f"派单 {label}，终态前提问 {'、'.join(s['id'] for s in event['signals'])}，随报告验收。", file=sys.stderr, flush=True)
    else:
        print(f"派单 {label}，执行已结束（{event['status']}），待验收。", file=sys.stderr, flush=True)


def dispatch_board_command(args):
    command, *options = args
    root = Path(__file__).resolve().parents[1]
    isolated = on_mini() or not REMOTE_BIN or os.environ.get('AGENT_FLEET_RUNS_DIR') or os.environ.get('FLEET_WATCH_DIR')
    # 本机监听查询直接读同一份登记，省去 Python → Node → Python 两次启动。
    if command == 'listening' and '--local' in options:
        owner = option_value(options, '--owner')
        if owner and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}', owner) and sorted(options) == sorted(['--local', '--owner', owner]):
            store = runpy.run_path(str(root / 'src/watch-store.py'))
            print(json.dumps({'listening': store['request']('board-listening', {'owner': owner})}, separators=(',', ':')))
            return
    if '--local' in options or '--help' in options or isolated:
        argv = dispatch_local_command(root, command, options)
        os.execvp(argv[0], argv)
    if command == 'wait':
        sys.exit(wait_board_pair(root, options))
    if command == 'overtime':
        rows = []
        for code, out, err in board_pair(root, command, ['--raw'], 30):
            if code:
                raise ValueError(err.strip() or '读取跨设备超时任务失败。')
            rows.extend(json.loads(out))
        argv = dispatch_local_command(root, '__overtime', ['--json'] if '--json' in options else [])
        return subprocess.run(argv, input=json.dumps(rows, ensure_ascii=False), text=True).returncode
    if command == 'ls' or (command == 'asks' and 'close' not in options and '--backfill-lines' not in options):
        rows = []
        for code, out, err in board_pair(root, command, [*options, '--json'], 13):
            if code:
                raise ValueError(err.strip() or '读取跨设备派单状态失败。')
            rows.extend(json.loads(out))
        if command == 'ls':
            unique = {row['id']: row for row in rows}
            argv = dispatch_local_command(root, '__render', [option_value(options, '--sort', 'priority'), *(['--json'] if '--json' in options else [])])
            subprocess.run(argv, input=json.dumps(list(unique.values()), ensure_ascii=False), text=True, check=True)
        else:
            unique = {(row['runId'], row['id']): row for row in rows}
            rows = sorted(unique.values(), key=lambda row: (row['kind'] != 'challenge', -row['ageMs']))
            if '--json' in options or not any(re.match(r'^--(?:line|older-than)(?:=|$)', option) for option in options):
                print(json.dumps(rows, ensure_ascii=False, indent=2))
            elif rows:
                for row in rows:
                    print(f"{row['line']}  {row['name']}  {row['ageMs'] // 60000} 分钟  {row['kind']}  {row['summary']}  ({row['runId']}, ask {row['id']})")
            else:
                print('没有符合条件的未答提问。')
        return
    if command in ('heartbeat', 'listening', 'wake'):
        results = board_pair(root, command, options, 13)
        failures = [error.strip() or '设备未返回回执。' for code, _, error in results if code]
        if command == 'listening':
            listening = any(json.loads(out)['listening'] for code, out, _ in results if code == 0)
            print(json.dumps({'listening': listening}))
            if listening:
                return
        elif command == 'heartbeat':
            print(json.dumps({'recorded': not failures}))
        else:
            for _, out, _ in results:
                sys.stdout.write(out)
        if failures:
            raise ValueError('跨设备处置可能只完成一部分：' + '\n'.join(failures))
        return
    if command == 'asks' and options[:1] == ['close']:
        target = options[1] if len(options) > 1 else ''
    elif command in ('close', 'claim') and options and not options[0].startswith('--'):
        target = options[0]
    elif command == 'archive-runs':
        target = option_value(options, '--run', '')
    else:
        target = ''
    if target:
        if command in ('asks', 'archive-runs') and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', target):
            runs = Path.home() / '.agent-fleet/runs'
            filename = target + '.json'
            local = (runs / filename).is_file() or any(runs.parent.glob('runs-archive-*/' + filename))
        else:
            result = subprocess.run(dispatch_local_command(root, 'ls', ['--json', '--local']),
                                    capture_output=True, text=True, check=True, timeout=13)
            local = any(target in (row['id'], row['runId']) for row in json.loads(result.stdout))
        if local:
            argv = dispatch_local_command(root, command, [*options, '--local'])
            os.execvp(argv[0], argv)
    argv = dispatch_remote_command(args)
    os.execvp(argv[0], argv)


if __name__ == '__main__':
    if sys.argv[1:2] == ['standby']:
        if len(sys.argv) != 4 or sys.argv[2] not in ('away','status','back'): sys.exit('用法 fleet standby away|status|back 项目路径')
        project = str(Path(sys.argv[3]).expanduser().resolve())
        if not on_mini(): sys.exit(forward(['standby', sys.argv[2], remote_path(project)]))
        os.execvp('node', ['node', str(Path(__file__).with_name('standby-worker.mjs')), sys.argv[2], project])
    if sys.argv[1:2] == ['dispatch-board']:
        try:
            sys.exit(dispatch_board_command(sys.argv[2:]))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            sys.exit(f'派单总表不可用：{error}')
    if len(sys.argv) > 1 and sys.argv[1] == 'wait-any':
        sys.exit(wait_any_cli(sys.argv[2:]))
    rec = find(sys.argv[2]) if len(sys.argv) > 2 else None
    if not rec: sys.exit(2)
    if sys.argv[1] == 'local-id':
        if rec.get('local'): print(rec['id'])
        sys.exit(0)
    if rec.get('local'): sys.exit(2)
    if sys.argv[1] == 'has': sys.exit(0)
    if sys.argv[1] == 'wait':
        extra = sys.argv[3:]
        sys.exit(wait(rec, '--pull' in extra, '--quiet' in extra, '--wake-on-ask' in extra))
    sys.exit(forward([sys.argv[1], rec['id'], *sys.argv[3:]]))
