"""fleet free — 一览机器负载/内存/磁盘、heavy排队与执行者在途（只读，30s缓存）。"""
from concurrent.futures import ThreadPoolExecutor
import hashlib, inspect, json, os, pathlib, shlex, signal, socket, subprocess, sys, time, executor_caps as ec, order as order_mod
TTL, GIB, FIT = 30, 1024 ** 3, {'codex': '编码/复核/复杂排查', 'neon': '编码/调研/规划/复审', 'agy': '文案/规则/兜底', 'grok': '图视/社媒', 'gemini-app': '独立额度轻活'}
def probe_host(heavy_dir=''):
    import fcntl, os, pathlib, re, shutil, subprocess, sys
    def locked(p):
        try:
            with open(p, 'rb') as f: return bool(fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB))
        except OSError as e: return isinstance(e, BlockingIOError)
    load, cpus, mem, du = [round(x, 2) for x in os.getloadavg()], os.cpu_count() or 1, None, shutil.disk_usage('/')
    try:
        if os.path.isfile('/proc/meminfo'):
            m = {k: int(v.split()[0]) * 1024 for ln in pathlib.Path('/proc/meminfo').read_text().splitlines() for k, _, v in [ln.partition(':')] if k in ('MemTotal', 'MemAvailable', 'MemFree')}
            mem = [m.get('MemAvailable', m.get('MemFree', 0)), m['MemTotal']] if 'MemTotal' in m else None
        elif sys.platform == 'darwin':
            tot, vm = int(subprocess.check_output(['sysctl', '-n', 'hw.memsize'], text=True, timeout=2)), subprocess.check_output(['vm_stat'], text=True, timeout=2)
            mem = [sum(int(v) for k, v in re.findall(r'^([^:]+):\s+(\d+)\.', vm, re.M) if k in ('Pages free', 'Pages inactive', 'Pages speculative')) * int(re.search(r'page size of (\d+)', vm).group(1)), tot]
    except Exception: pass
    hdir, heavy = heavy_dir or ('/tmp/heavy-slots' if os.path.isdir('/tmp/heavy-slots') else ''), None
    if hdir:
        busy, ubusy, tot_h = sum(locked(f'{hdir}/{i}') for i in range(1, 6)), sum(locked(f'{hdir}/{s}') for s in ('u1', 'u2')), 0
        for pid in (p for p in (os.listdir('/proc') if os.path.isdir('/proc') else ()) if p.isdigit()):
            try: tot_h += any(x == b'heavy' or x.endswith(b'/heavy') for x in pathlib.Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')[:2])
            except OSError: pass
        heavy = {'busy': busy, 'cap': 5, 'urgent': ubusy, 'ucap': 2, 'queued': max(0, tot_h - busy - ubusy)}
    elif (ldir := pathlib.Path('/private/tmp' if sys.platform == 'darwin' else '/tmp') / f'agent-fleet-locks-{os.getuid()}').is_dir():
        heavy = {'busy': sum(locked(str(p)) for p in ldir.glob('heavy-[0-9]*') if re.fullmatch(r'heavy-[1-9][0-9]*', p.name)), 'cap': None, 'urgent': 0, 'ucap': 0, 'queued': sum(locked(str(p)) for p in (ldir / 'heavy-queue').iterdir()) if (ldir / 'heavy-queue').is_dir() else 0}
    return {'load': load, 'cpus': cpus, 'mem': mem, 'disk': [du.free, du.total], 'heavy': heavy}
def load_machines():
    fdir, lhost, cenv = pathlib.Path.home() / '.agent-fleet', socket.gethostname().split('.')[0], os.environ.get('FLEET_MACHINES_CONFIG')
    cpath, raw, entries, lcfg = (pathlib.Path(cenv).expanduser() if cenv else fdir / 'machines.json'), b'', [], {}
    try:
        src = cpath if cpath.is_file() else (fdir / 'mini.json' if not cenv and (fdir / 'mini.json').is_file() else None)
        raw = src.read_bytes() if src else b''; data = json.loads(raw.decode('utf-8')) if raw else None
        if src == cpath and data is not None: entries, lcfg = (data if isinstance(data, list) else data.get('machines') or data.get('remotes') or []), (data.get('local') if isinstance(data, dict) and isinstance(data.get('local'), dict) else {})
        elif isinstance(data, dict) and (data.get('ssh_host') or data.get('mm')) and data.get('remote_home') != data.get('local_home') and data.get('hostname', '').split('.')[0].lower() != lhost.lower(): entries = [{'name': data.get('hostname') or data.get('ssh_host') or 'Mini', 'ssh': data.get('ssh_host'), 'mm': data.get('mm'), 'fit': '日常开发、定向测试、独立 worktree'}]
    except (OSError, ValueError): pass
    self_m = lambda m: m.get('local') is True or str(m.get('hostname') or '').split('.')[0].lower() == lhost.lower()
    lcfg = {**lcfg, **{k: v for m in entries if isinstance(m, dict) and self_m(m) for k, v in m.items()}}
    remotes = [m for m in entries if isinstance(m, dict) and not self_m(m) and (m.get('ssh') or m.get('ssh_host') or m.get('mm') or m.get('cmd'))]
    return {'name': lcfg.get('name') or lhost, 'local': True, 'heavy_dir': lcfg.get('heavy_dir', ''), 'fit': lcfg.get('fit') or '定向测试、小改验证、本地登录态/模拟器'}, remotes, hashlib.sha256(str(cpath).encode() + b'\0' + raw + b'\0' + (os.environ.get('AGENT_FLEET_RUNS_DIR') or str(fdir / 'runs')).encode()).hexdigest()[:16]
def probe_remote(m, timeout):
    rcmd = 'python3 -c ' + shlex.quote(inspect.getsource(probe_host) + f'\nimport json; print(json.dumps(probe_host({m.get("heavy_dir", "")!r})))')
    argv = [*m['cmd'], rcmd] if isinstance(m.get('cmd'), list) and m['cmd'] else (['ssh', '-o', 'BatchMode=yes', '-o', f'ConnectTimeout={max(1, int(timeout))}', '-o', 'ControlMaster=no', '-o', f'ControlPath={pathlib.Path.home() / ".ssh/fleet-cm-%C"}', '--', host, rcmd] if (host := str(m.get('ssh') or m.get('ssh_host') or '').strip()) and not host.startswith('-') else ([str(m['mm']), rcmd] if m.get('mm') else None))
    try:
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True) if argv else None
        out = p.communicate(timeout=timeout)[0] if p else ''
        return res if p and p.returncode == 0 and isinstance(res := json.loads(out), dict) and all(k in res for k in ('load', 'cpus', 'disk')) else None
    except subprocess.TimeoutExpired:
        try: os.killpg(p.pid, signal.SIGKILL)
        except OSError: pass
        return p.communicate() and None
    except (OSError, ValueError): return None
def collect(fresh=False):
    local, remotes, sig = load_machines()
    cfile, timeout = pathlib.Path.home() / '.agent-fleet/cache' / f'free-{sig}.json', max(0.5, float(os.environ.get('FLEET_FREE_TIMEOUT', '5')))
    try:
        with (None if fresh else cfile).open('rb') as f:
            if 0 <= (age := time.time() - os.fstat(f.fileno()).st_mtime) < TTL: return {**json.load(f), 'cachedAge': round(age, 1)}
    except (AttributeError, OSError, ValueError): pass
    with ThreadPoolExecutor(max_workers=max(1, len(remotes) + 1)) as pool: results = [(m, f.result()) for m, f in [(local, pool.submit(probe_host, local['heavy_dir'])), *((m, pool.submit(probe_remote, m, timeout)) for m in remotes)]]
    machines, counts = [], ec.inflight_counts(ec.live_queue_rows(pathlib.Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or pathlib.Path.home() / '.agent-fleet/runs')))
    for m, d in results:
        name, fit = m.get('name') or m.get('ssh') or m.get('ssh_host') or 'remote', m.get('fit') or ('完整构建、全量测试、压测' if ((d or {}).get('heavy') or {}).get('cap') else '远程开发与并发任务')
        if not d: machines.append({'name': name, 'local': bool(m.get('local')), 'state': '未知', 'advice': '未知，连不上或超时，先换其他机器'}); continue
        h = d.get('heavy'); rs = [r for c, r in ((d['load'][0] / max(1, d['cpus']) >= 1.0, '高负载'), (d['mem'] and (d['mem'][0] < 2 * GIB or (d['mem'][1] > 0 and d['mem'][0] / d['mem'][1] < 0.1)), '内存紧'), (d['disk'][0] < 10 * GIB, '磁盘紧'), (h and ((h['cap'] and h['busy'] >= h['cap']) or h['queued'] > 0), 'heavy排队')) if c]
        machines.append({**d, 'name': name, 'local': bool(m.get('local')), 'state': '忙' if rs else '闲', 'advice': f'忙（{"/".join(rs)}），重活先换地方；仅留必在本机的轻活' if rs else f'闲，适合{fit}'})
    try: orders, now = order_mod.load()[0], order_mod.now_local()
    except (OSError, order_mod.OrderError): orders, now = {}, None
    gstop, execs = bool(orders.get('全局') and now and orders['全局'].effective_state(now) == '停用'), []
    for k, sp in ec.EXECUTOR_CAPS.items():
        ci, c, sts = ec.executor_cap(k), counts.get(k, {'running': 0, 'queued': 0, 'inflight': 0}), {orders[ch].effective_state(now) for ch in sp.get('channels', []) if ch in orders and now}
        st, adv = (('忙', '忙（调遣令停用），暂不派、换其他执行者') if gstop or '停用' in sts else ('忙', '忙（已满/排队），先换空闲执行者') if c['inflight'] >= ci['maxInflight'] or c['queued'] > 0 or c['running'] >= ci['maxParallel'] else ('闲', f'闲{("（优先）" if "优先" in sts else "（省着用）" if "省着用" in sts else "")}，适合{FIT.get(k, "通用任务")}'))
        execs.append({'key': k, 'label': sp['label'], **c, 'cap': ci['maxInflight'], 'state': st, 'advice': adv})
    snap = {'at': round(time.time(), 1), 'machines': machines, 'executors': execs}
    try: cfile.parent.mkdir(mode=0o700, parents=True, exist_ok=True); tmp = cfile.with_suffix(f'.{os.getpid()}.tmp'); tmp.write_text(json.dumps(snap, ensure_ascii=False), encoding='utf-8'); os.chmod(tmp, 0o600); os.replace(tmp, cfile)
    except OSError: pass
    return snap
def render(d):
    out = [f'== 机器（{"缓存 " + str(d["cachedAge"]) + "s 前，--fresh 刷新" if "cachedAge" in d else "实时"}）==']
    for m in d['machines']:
        lbl, h = m['name'] + ('（本机）' if m.get('local') else ''), m.get('heavy')
        if m['state'] == '未知': out.append(f'{lbl}  负载 未知  空闲内存 未知  磁盘 未知  | {m["advice"]}'); continue
        mm, hs = (f'{m["mem"][0]/GIB:.1f}/{m["mem"][1]/GIB:.1f}G' if m.get('mem') else '未知'), (f'  heavy {h["busy"]}/{h["cap"]}{("+加急" + str(h["urgent"]) + "/" + str(h["ucap"])) if h.get("urgent") else ""} 排队{h["queued"]}' if h and h['cap'] else (f'  heavy {h["busy"]} 排队{h["queued"]}' if h else ''))
        out.append(f'{lbl}  负载 {"/".join(f"{x:.2f}" for x in m["load"])} ({m["cpus"]}核)  空闲内存 {mm}  磁盘余 {m["disk"][0]/GIB:.0f}/{m["disk"][1]/GIB:.0f}G{hs}  | {m["advice"]}')
    return '\n'.join([*out, '== 执行者 ==', *(f'{e["label"]}  在途 {e["inflight"]}/{e["cap"]}{"" if not e["queued"] else "（跑" + str(e["running"]) + " 排" + str(e["queued"]) + "）"}  | {e["advice"]}' for e in d['executors'])])
if __name__ == '__main__':
    print('用法: fleet free [--fresh] [--json]  # 一览机器资源、heavy排队与执行者在途（只读，30s缓存）' if any(a in ('-h', '--help') for a in sys.argv[1:]) else (json.dumps(collect(fresh='--fresh' in sys.argv[1:]), ensure_ascii=False, indent=2) if '--json' in sys.argv[1:] else render(collect(fresh='--fresh' in sys.argv[1:]))))
