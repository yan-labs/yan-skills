"""Private HOME, real fleet-go brief generation, fake detached executor."""
import datetime
import json
import os
from pathlib import Path
import plistlib
import select
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
FAKE = r'''#!/usr/bin/env python3
import sys,os,time,json,subprocess
from pathlib import Path
args=sys.argv[1:]
def value(k): return args[args.index(k)+1]
name=args[1]
root=Path.home()
body=sys.stdin.read()
if os.getenv('BRIEFS'):
    r=subprocess.run([os.environ['BRIEFS'],*args,'--no-launch'],input=body,text=True,
                     stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
    if r.returncode:
        sys.stderr.write(r.stderr); sys.exit(r.returncode)
    meta=json.loads(next((root/'.agent-fleet/reports').glob('*/'+name+'.brief.json')).read_text())
    assert meta['task_id']==value('--task-id')
    if '--for' in args:
        maker=json.loads((root/'.agent-fleet/runs'/(value('--for')+'.json')).read_text())
        assert meta['for_task_id']==maker['taskId'] and meta['review'] and meta['auth']==['review']
review='--review' in args
verdict='不可放行' if review and (name.endswith('check1') or os.getenv('TWICE')) else '可放行' if review else '完成'
report=root/(name+'.md')
report.write_text('## 结论\n'+verdict+'。\n保留原文：第一行\n第二行')
row=dict(name=name,runId=name,line=value('--line'),taskId=value('--task-id'),detach=True,
         status='running' if os.getenv('HOLD') else 'done',verdict='ok',reportPath=str(report),
         auth=[value('--auth')],actions=[value('--action')],review=review)
if review:
    row['forTaskId']=json.loads((root/'.agent-fleet/runs'/(value('--for')+'.json')).read_text())['taskId']
with (root/'calls').open('a') as f: print(json.dumps([name,time.time(),args,body]),file=f)
out=root/'.agent-fleet/runs'/(name+'.json')
tmp=out.with_suffix('.tmp')
tmp.write_text(json.dumps(row))
tmp.replace(out)
if name in os.getenv('END','').split(','): print('end',file=sys.stderr,flush=True)
'''


class Flow(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.runs = self.home / '.agent-fleet/runs'
        self.runs.mkdir(parents=True)
        self.env = dict(HOME=temp.name, PATH=os.environ['PATH'], TMPDIR=temp.name, FLEET_MACHINE='mini', FLEET_OWNER='operator',
                        PYTHONDONTWRITEBYTECODE='1', AGENT_FLEET_RUNS_DIR=str(self.runs))
        (self.home / 'src').symlink_to(ROOT / 'src')
        (self.home / 'bin').mkdir()
        self.cli = self.home / 'bin/fleet-flow'
        shutil.copy(Path(os.environ.get('FLOW_BIN', ROOT / 'bin/fleet-flow')), self.cli)
        self.cli.chmod(0o755)
        fake = self.cli.with_name('fleet-go')
        fake.write_text(FAKE)
        fake.chmod(0o755)

    def go(self, *args):
        return subprocess.check_output([self.cli, 'dev', *args], env=self.env, text=True)

    def item(self, name, **updates):
        return dict(dict(name=name, project=str(self.home), goal=name, authorized=True,
                         auth='local', writes=[str(self.home / name)]), **updates)

    def load(self, *items):
        path = self.home / 'batch'
        path.write_text(json.dumps(items))
        self.go('load', path)

    def calls(self):
        file = self.home / 'calls'
        return [json.loads(s) for s in file.read_text().splitlines()] if file.exists() else []

    def names(self):
        return [c[0] for c in self.calls()]

    def chain(self):
        self.load(self.item('maker', auth='local-commit', approval='maker', body='不发布、不部署，推送功能分支',
                            action='改代码、本地提交、推送功能分支并开 PR'),
                  self.item('next', after='maker', body='不发布、不部署、不推送', exempt='简单配置'))
        self.go('on')

    def test_chain(self):
        self.chain()
        self.env.update(END='next', BRIEFS=str(ROOT / 'bin/fleet-go'))
        with subprocess.Popen([self.cli, 'dev', 'watch'], env=self.env, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as proc:
            try:
                self.assertTrue(select.select([proc.stderr], [], [], 15)[0])
                self.assertEqual(proc.stderr.readline().strip(), 'end')
            finally:
                proc.terminate()
                out, err = proc.communicate(timeout=5)
        self.assertEqual(self.names(), ['maker','maker-check1','maker-fix','maker-check2','next'], err)
        self.assertEqual(out, '')
        calls = self.calls()
        self.assertEqual(calls[2][3], (self.home / 'maker-check1.md').read_text())
        self.assertIn('--rework-of', calls[2][2])
        self.assertIn('maker-fix', calls[3][2])
        print('交接秒数', [round(b[1]-a[1],3) for a,b in zip(calls,calls[1:])], '调度提醒', len(out.splitlines()))

    def wait_owner(self, owner='operator', timeout='50ms'):
        result = subprocess.run([ROOT/'bin/fleet', 'wait', '--owner', owner, '--follow', '--timeout', timeout],
                                env=self.env, capture_output=True, text=True, timeout=10)
        self.assertIn(result.returncode, (0, 1), result.stderr)
        self.assertTrue(result.stdout, result.stderr)
        return json.loads(result.stdout)['events']

    def test_owner(self):
        self.chain()
        for _ in range(5):
            self.go('tick')
        self.assertEqual(self.names(), ['maker','maker-check1','maker-fix','maker-check2','next'])
        self.assertEqual(self.wait_owner(), [])
        self.go('transfer', 'second')
        with subprocess.Popen([ROOT/'bin/fleet', 'wait', '--owner', 'second', '--follow', '--timeout', '8s'],
                              env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as listener:
            self.assertTrue(select.select([listener.stderr], [], [], 5)[0])
            self.assertIn('正在监听', listener.stderr.readline())
            self.go('tick')
            out, err = listener.communicate(timeout=10)
            self.assertEqual(listener.returncode, 0, err)
        self.assertEqual(self.wait_owner(), [])
        events = json.loads(out)['events']
        self.assertEqual(len(events), 1)
        self.assertIn('全部完成', events[0]['summary'])
        self.assertEqual(self.wait_owner('second'), [])
        self.go('transfer', 'operator')
        self.assertEqual(self.wait_owner(), [])

    def test_first_line(self):
        import runpy
        verdict = runpy.run_path(str(self.cli))['report_verdict']
        for word in ('可放行', '不可放行', '完成', '部分完成', '受阻', '需裁定'):
            self.assertEqual(verdict('**' + word + '**。详情'), word)
        for report in ('待确认\n正文可放行', '通过\n可放行', '\n可放行', '完成了吗', '可放行（待验证）', '可放行 / 不可放行',
                       '可放行\n## 结论\n未知\n可放行', '可放行前请核对'):
            self.assertIsNone(verdict(report))
        self.assertEqual(verdict('可放行\n## 结论\n不可放行（必修 2 项）'), '不可放行')
        self.assertEqual(verdict('可放行（0 项必修）'), '可放行')

    def test_linked_scope(self):
        repo, tree = self.home/'repo', self.home/'tree'
        def git(*args):
            subprocess.run(['git', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
                            *args], env=self.env, check=True, stdout=subprocess.DEVNULL)
        git('init', '-q', str(repo))
        git('-C', str(repo), 'commit', '--allow-empty', '-qm', 'base')
        git('-C', str(repo), 'worktree', 'add', '-q', '--detach', str(tree))
        self.load(self.item('main', project=str(repo), writes=[]),
                  self.item('shared', writes=[]), self.item('linked', project=str(tree), writes=[]),
                  self.item('child', writes=[str(tree/'src')]))
        self.go('on', '--slots', '4')
        self.env['HOLD'] = '1'
        out = self.go('tick')
        self.assertEqual(out.count('等写入范围'), 2)
        self.assertEqual(self.names(), ['linked'])
        args = self.calls()[0][2]
        self.assertEqual(args[args.index('--write')+1], str(tree.resolve()))

    def test_explicit_deployment(self):
        def deploy(name, **kw):
            return self.item(name, auth='deploy-prod', **kw)
        self.load(deploy('valid', actions=['部署'], deploy_target='prod'),
                  deploy('implicit', target='prod'), deploy('missing', action='部署'),
                  deploy('denied', action='部署', target='prod', authorized=False),
                  deploy('mixed', action='部署', target='prod', goal='部署并删除记录'),
                  deploy('write', action='部署', target='prod', goal='写入生产数据'),
                  deploy('changed', action='部署', target='prod', approval='旧目标'),
                  self.item('cost', auth='paid', action='付费'))
        self.go('on', '--slots', '9')
        out = self.go('tick')
        self.assertEqual(self.names(), ['valid'])
        self.assertIn('等明确部署动作授权', out)
        self.assertIn('等部署目标', out)
        self.assertIn('等删除逐项授权', out)
        self.assertIn('等写入生产逐项授权', out)
        self.assertIn('--deploy-target', self.calls()[0][2])
        self.go('tick')
        self.assertIn('原授权不含再次执行', self.go('tick'))
        self.assertEqual(self.names(), ['valid', 'valid-check1'])

    def test_local_goal_does_not_override_action(self):
        self.load(self.item('ui', auth='local-commit', goal='付费按钮修复'),
                  self.item('prepare', auth='local-commit', goal='上线前准备和发布表'),
                  self.item('pay', auth='local-commit', goal='付费按钮修复', action='付款'),
                  self.item('publish', auth='local-commit', goal='上线前检查并发布'))
        self.go('on', '--slots', '4')
        self.go('tick')
        self.assertCountEqual(self.names(), ['ui', 'prepare'])

    def test_sensitive(self):
        self.load(self.item('live', goal='上线新版本'), self.item('pay', action='付款'),
                  self.item('remove', action='删除记录'), self.item('send', goal='对外发消息'),
                  self.item('target', target='prod'), self.item('release', action='部署'))
        self.go('on')
        self.go('tick')
        self.assertEqual(self.names(), [])
        self.assertEqual(len(self.wait_owner()), 6)
        self.go('tick')
        self.assertEqual(self.wait_owner(), [])

    def test_readonly_release_check(self):
        self.load(self.item('look', goal='核对发布结果', auth='review', writes=[]),
                  self.item('act', goal='发布网页'))
        self.go('on')
        self.go('tick')
        self.assertEqual(self.names(), ['look'])

    def test_launch_error(self):
        self.load(self.item('fail'))
        self.go('on')
        self.cli.with_name('fleet-go').unlink()
        self.go('tick')
        self.go('tick')
        self.assertIn('派单回执异常', self.wait_owner()[0]['summary'])
        self.assertEqual(self.wait_owner(), [])

    def test_service_restart(self):
        self.env.update(HOLD='1', END='first,second')
        self.load(self.item('first', exempt='文案'))
        service = plistlib.loads((ROOT/'launchd/dev.agent-fleet.flow.plist').read_bytes())
        self.assertTrue(service['KeepAlive'] and service['RunAtLoad'])
        executable, *service_args = service['ProgramArguments']
        self.assertEqual(Path(executable).name, self.cli.name)

        def start():
            proc = subprocess.Popen([self.cli, *service_args], env=self.env, stderr=subprocess.PIPE, stdout=subprocess.PIPE)
            self.addCleanup(proc.communicate, timeout=5)
            self.addCleanup(proc.terminate)
            return proc

        def dispatched(proc):
            self.assertTrue(select.select([proc.stderr], [], [], 6)[0])
            msg = proc.stderr.readline()
            if msg != b'end\n':
                self.fail(msg)

        proc = start()
        self.assertFalse(select.select([proc.stderr], [], [], 0.3)[0])
        self.go('on')
        dispatched(proc)
        self.assertEqual(start().wait(timeout=4), 0)
        proc.kill()
        proc.wait(timeout=4)
        path = self.runs/'first.json'
        path.write_text(json.dumps({**json.loads(path.read_text()), 'status':'done'}))
        batch = self.home/'batch'
        batch.write_text(json.dumps([self.item('second')]))
        for args in (['load', batch], ['on']):
            subprocess.check_call([self.cli, 'other', *args], env=self.env)
        dispatched(start())
        self.assertEqual(self.names(), ['first','second'])
        events = self.wait_owner()
        self.assertEqual(len(events), 1)
        self.assertIn('first｜全部完成', events[0]['summary'])

    def test_unread_transfer(self):
        self.load(self.item('live', goal='上线新版本'))
        self.go('on')
        self.go('tick')
        self.go('transfer', 'new-owner')
        self.assertEqual(self.wait_owner(), [])
        self.assertIn('等部署授权', self.wait_owner('new-owner')[0]['summary'])
        self.assertEqual(self.wait_owner('new-owner'), [])

    def test_stop(self):
        self.env['TWICE'] = '1'
        self.chain()
        notices = ''.join(self.go('tick') for _ in range(7))
        self.assertEqual(notices.count('两轮未过'), 1)
        self.assertIn('两轮未过', self.wait_owner()[0]['summary'])
        self.assertEqual(self.names(), ['maker','maker-check1','maker-fix','maker-check2'])

    def test_gates(self):
        self.go('add', '新发现', '--source', 'a')
        self.go('add', '新发现', '--source', 'b')
        self.assertEqual(self.go('list').count('新发现'), 1)
        self.load(self.item('waiting', until='job:bg'), self.item('publish', goal='发布', auth='deploy-prod', target='prd'),
                  self.item('blocked'), self.item('ok', authorized=False))
        self.go('tick')
        self.assertEqual(self.calls(), [])
        self.go('on', '--slots', '4')
        (self.runs/'other.json').write_text(json.dumps(dict(detach=True, runId='other', status='running',
                    scopeObject=dict(writes=[str(self.home/'blocked/a')]))))
        self.go('tick')
        self.assertEqual(self.calls(), [])
        self.assertIn('拆分', self.go('patrol'))
        (self.runs/'bg.job.json').write_text('{"status":"done","exitCode":0}')
        self.env['HOLD']='1'
        with subprocess.Popen([self.cli, 'dev', 'tick'], env=self.env) as second:
            self.go('tick')
            self.assertEqual(second.wait(), 0)
        self.assertEqual(self.names(), ['waiting'])

    def test_priorities_and_discovery(self):
        self.env['HOLD'] = '1'
        self.load(self.item('plain'), self.item('last', last=True), self.item('hub'),
                  self.item('one', after='hub'), self.item('two', after='hub'),
                  self.item('urgent', urgent=True, discovery=True))
        self.go('add', 'urgent', '--name', 'urgent', '--source', 'worker')
        self.go('on', '--slots', '2')
        self.go('tick')
        self.assertEqual(self.names(), ['hub', 'last'])
        self.go('add', 'urgent', '--name', 'urgent', '--source', 'worker', '--authorized')
        self.go('on', '--slots', '3')
        self.go('tick')
        self.assertEqual(self.names(), ['hub', 'last', 'urgent'])

    def test_reminder(self):
        self.env['HOLD'] = '1'
        self.load(self.item('question', reply=dict(question='按哪个顺序', answer='先处理文案', reversible=True)))
        self.go('on')
        self.go('tick')
        fake = self.cli.with_name('fleet')
        fake.write_text('#!/bin/sh\necho "$@" >> "$HOME/replies"\n')
        fake.chmod(0o755)
        ask = dict(type='ask', id='ask1', kind='decision', text='按哪个顺序',
                   at='2020-01-01T00:00:00Z')
        (self.runs/'question.asks').write_text(json.dumps(ask))
        self.assertIn('建议先处理文案', self.go('tick'))
        self.assertEqual(self.wait_owner(), [])
        ask.update(id='ask2', text='需要裁定', kind='challenge')
        (self.runs/'question.asks').write_text(json.dumps(ask))
        self.go('tick')
        self.assertIn('ask2', self.wait_owner()[0]['summary'])
        self.assertEqual(self.go('tick'), '')
        self.assertEqual((self.home/'replies').read_text(), 'say question 先处理文案 --ask ask1\n')

    def test_at_and_events(self):
        self.env.update(HOLD='1', END='timer')
        self.go('on')
        due = time.time() + 1
        at = datetime.datetime.fromtimestamp(due, datetime.timezone.utc).isoformat()
        with subprocess.Popen([self.cli, 'dev', 'watch'], env=self.env, stderr=subprocess.PIPE) as proc:
            try:
                self.load(self.item('timer', until='at:' + at))
                self.assertTrue(select.select([proc.stderr], [], [], 5)[0])
                self.assertEqual(proc.stderr.readline().strip(), b'end')
                delay = self.calls()[0][1] - due
                self.assertTrue(0 <= delay < 3, delay)
                print('到点延迟秒数', round(delay, 3))
            finally:
                proc.terminate()
                proc.wait()

    def test_job_and_run_events(self):
        self.env.update(HOLD='1', END='background,follow')
        self.go('on', '--slots', '2')
        self.load(self.item('background', until='job:bg'), self.item('follow', until='run:previous'))
        with subprocess.Popen([self.cli, 'dev', 'watch'], env=self.env, stderr=subprocess.PIPE) as proc:
            try:
                # A real watch transition, with no tick command between job and run.
                start = time.time()
                (self.runs/'bg.job.json').write_text('{"status":"done","exitCode":0}')
                self.assertTrue(select.select([proc.stderr], [], [], 5)[0])
                self.assertEqual(proc.stderr.readline().strip(), b'end')
                self.assertEqual(self.names(), ['background'])
                next_start = time.time()
                (self.runs/'previous.json').write_text('{"status":"done","verdict":"ok"}')
                # The fake executor signals completion via a dedicated pipe.
                self.assertTrue(select.select([proc.stderr], [], [], 5)[0])
                self.assertEqual(proc.stderr.readline().strip(), b'end')
                self.assertEqual(self.names(), ['background','follow'])
                delays = [round(c[1]-t, 3) for c,t in zip(self.calls(), [start, next_start])]
                self.assertLess(max(delays), 3)
                print('后台、前单恢复秒数', delays)
            finally:
                proc.terminate()
                proc.wait()

    def test_patrol_and_aging(self):
        self.env['HOLD'] = '1'
        self.load(self.item('old'), self.item('fresh', urgent=True))
        self.go('on')
        self.assertEqual(self.go('patrol'), '')
        path = self.home/'.agent-fleet/flow/plans.json'
        db = json.loads(path.read_text())
        db['lines']['dev']['tasks']['old']['since'] -= 7201
        path.write_text(json.dumps(db))
        self.assertIn('old', self.go('patrol'))
        self.go('tick')
        self.assertEqual(self.names(), ['old'])

    def test_reorder(self):
        self.env['HOLD'] = '1'
        self.go('on')
        self.load(self.item('first', exempt='文案'), self.item('second'), self.item('urgent'))
        self.go('tick')
        self.go('priority', 'urgent', 'urgent')
        self.go('tick')
        self.assertEqual(self.names(), ['first'])
        path = self.runs/'first.json'
        path.write_text(json.dumps({**json.loads(path.read_text()), 'status':'done'}))
        self.go('tick')
        self.assertEqual(self.names(), ['first','urgent'])


CLOCK_HOOK = r'''
import os, sys, time
_real_time = time.time
def _fake_time():
    if os.path.basename(sys.argv[0]) in ('fleet-flow', 'fleet-go'):
        path = os.environ.get('FLOW_FAKE_CLOCK')
        if path:
            try:
                return float(open(path).read().strip())
            except OSError:
                pass
    return _real_time()
time.time = _fake_time
'''


def iso_ts(value):
    return datetime.datetime.fromisoformat(value).timestamp()


class SharedSlot(unittest.TestCase):
    go, item, load, calls, names = (
        Flow.go, Flow.item, Flow.load, Flow.calls, Flow.names)

    def wait_owner(self, owner='operator', timeout='50ms'):
        result = subprocess.run([ROOT/'bin/fleet', 'wait', '--owner', owner, '--follow',
                                 '--interval', '0', '--timeout', timeout],
                                env=self.env, capture_output=True, text=True, timeout=10)
        self.assertIn(result.returncode, (0, 1), result.stderr)
        self.assertTrue(result.stdout, result.stderr)
        return json.loads(result.stdout)['events']

    def setUp(self):
        Flow.setUp(self)
        hook = self.home / 'pyhook'
        hook.mkdir()
        (hook / 'sitecustomize.py').write_text(CLOCK_HOOK)
        self.clock_file = self.home / 'clock'
        self.env.update(PYTHONPATH=str(hook), FLOW_FAKE_CLOCK=str(self.clock_file), HOLD='1')

    def at(self, iso_value):
        ts = iso_ts(iso_value)
        self.clock_file.write_text(repr(ts))
        return ts

    def finish(self, name, status='done', verdict='ok', **extra):
        path = self.runs / (name + '.json')
        row = json.loads(path.read_text())
        row.update(status=status, verdict=verdict, **extra)
        path.write_text(json.dumps(row))

    def started_at(self, name):
        return next(c[1] for c in self.calls() if c[0] == name)

    def tonight_items(self, alpha_extra=None, beta_extra=None, gamma_extra=None):
        alpha = self.item('alpha', resource='oversea-builder', minutes=60, exempt='文案', **(alpha_extra or {}))
        beta = self.item('beta', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                         minutes=60, deadline='2026-12-28T03:30:00+08:00', exempt='文案', **(beta_extra or {}))
        gamma = self.item('gamma', resource='oversea-builder', minutes=30, exempt='文案', **(gamma_extra or {}))
        return alpha, beta, gamma

    def test_shared_slot_late_alpha_same_night(self):
        # 甲晚到 21:10 才就绪：不空等、不并发抢机、不跳到凌晨，乙仍按期在 03:30 前收完。
        self.at('2026-12-27T20:50:00+08:00')
        alpha, beta, gamma = self.tonight_items(alpha_extra=dict(until='job:alpha-prep'))
        self.load(alpha, beta, gamma)
        self.go('on', '--slots', '3')

        # 20:50：甲未就绪、乙未到最早时间，丙直接占用机器，机器不空转。
        self.go('tick')
        self.assertEqual(self.names(), ['gamma'])
        self.assertEqual(self.started_at('gamma'), iso_ts('2026-12-27T20:50:00+08:00'))

        # 21:10：甲就绪，但丙仍在跑（20:50..21:20），同一资源只放一件，甲等待不并发。
        self.at('2026-12-27T21:10:00+08:00')
        (self.runs / 'alpha-prep.job.json').write_text('{"status":"done","exitCode":0}')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma'])

        # 21:20：丙交还，甲立刻当晚接手（不跳到凌晨）。
        self.at('2026-12-27T21:20:00+08:00')
        self.finish('gamma')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'alpha'])
        self.assertEqual(self.started_at('alpha'), iso_ts('2026-12-27T21:20:00+08:00'))

        # 22:14：乙到最早时间，但甲仍在跑（21:20..22:20），乙顺延等待。
        self.at('2026-12-27T22:14:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'alpha'])

        # 22:20：甲交还，乙立刻接手并在 23:20（<= 03:30）收完。
        self.at('2026-12-27T22:20:00+08:00')
        self.finish('alpha')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'alpha', 'beta'])
        self.assertEqual(self.started_at('beta'), iso_ts('2026-12-27T22:20:00+08:00'))

        self.at('2026-12-27T23:20:00+08:00')
        self.finish('beta')
        self.go('tick')
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertEqual(len(notices), 3)
        self.assertTrue(all('全部完成' in s for s in notices), notices)

    def test_shared_slot_early_alpha_starts_immediately(self):
        # 甲提前 20:30 就绪且机器空：20:30 立刻开始（不死等原定 20:50），同机丙排队，非同机任务照常并行。
        self.at('2026-12-27T20:30:00+08:00')
        alpha, beta, gamma = self.tonight_items()
        side = self.item('side', exempt='文案')
        self.load(alpha, beta, gamma, side)
        self.go('on', '--slots', '3')

        self.go('tick')
        self.assertEqual(self.names(), ['alpha', 'side'])
        self.assertEqual(self.started_at('alpha'), iso_ts('2026-12-27T20:30:00+08:00'))

        # 21:30：甲交还，丙立刻接上；22:00 丙交还；22:14 乙开工并在 23:14 收完。
        self.at('2026-12-27T21:30:00+08:00')
        self.finish('alpha')
        self.finish('side')
        self.go('tick')
        self.assertEqual(self.names(), ['alpha', 'side', 'gamma'])
        self.assertEqual(self.started_at('gamma'), iso_ts('2026-12-27T21:30:00+08:00'))

        self.at('2026-12-27T22:00:00+08:00')
        self.finish('gamma')
        self.go('tick')
        self.assertEqual(self.names(), ['alpha', 'side', 'gamma'])

        self.at('2026-12-27T22:14:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['alpha', 'side', 'gamma', 'beta'])
        self.assertEqual(self.started_at('beta'), iso_ts('2026-12-27T22:14:00+08:00'))

    def test_shared_slot_yields_to_protect_deadline(self):
        # 甲晚到会让乙错过最晚时间 03:30：甲（即便更紧急/先来）让位给乙，并通知主对话一次原因。
        self.at('2026-12-27T20:50:00+08:00')
        prev = self.item('prev', resource='oversea-builder', exempt='文案')
        alpha, beta, _ = self.tonight_items(alpha_extra=dict(urgent=True, until='job:alpha-prep'))
        self.load(prev, alpha, beta)
        self.go('on', '--slots', '3')
        self.go('tick')
        self.assertEqual(self.names(), ['prev'])

        # 02:10：前一件交还且甲就绪；甲需 60 分，先跑甲会让乙到 04:10 才收完（超 03:30）。
        self.at('2026-12-28T02:10:00+08:00')
        (self.runs / 'alpha-prep.job.json').write_text('{"status":"done","exitCode":0}')
        self.finish('prev')
        self.go('tick')
        self.assertEqual(self.names(), ['prev', 'beta'])
        self.assertEqual(self.started_at('beta'), iso_ts('2026-12-28T02:10:00+08:00'))

        events = [e['summary'] for e in self.wait_owner()]
        yield_notices = [s for s in events if '让位' in s]
        self.assertEqual(len(yield_notices), 1, events)
        self.assertIn('oversea-builder', yield_notices[0])
        self.assertIn('beta', yield_notices[0])
        self.assertIn('03:30', yield_notices[0])

        # 乙运行期间再次 tick 不重复通知。
        self.at('2026-12-28T02:30:00+08:00')
        self.go('tick')
        self.assertEqual(self.wait_owner(), [])

        # 03:10：乙按期收完，甲立刻接上。
        self.at('2026-12-28T03:10:00+08:00')
        self.finish('beta')
        self.go('tick')
        self.assertEqual(self.names(), ['prev', 'beta', 'alpha'])
        self.assertEqual(self.started_at('alpha'), iso_ts('2026-12-28T03:10:00+08:00'))

    def test_shared_slot_yields_for_future_deadline_and_fills_gap(self):
        # 乙未到最早时间 22:14 但窗口紧（23:30 截止）：22:00 时甲（60m）让位，丙（30m）能塞进空隙且不耽误乙。
        self.at('2026-12-27T22:00:00+08:00')
        alpha = self.item('alpha', resource='oversea-builder', minutes=60, exempt='文案')
        gamma = self.item('gamma', resource='oversea-builder', minutes=30, exempt='文案')
        beta = self.item('beta', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                         minutes=60, deadline='2026-12-27T23:30:00+08:00', exempt='文案')
        self.load(alpha, gamma, beta)
        self.go('on', '--slots', '3')

        self.go('tick')
        self.assertEqual(self.names(), ['gamma'])
        yields = [e['summary'] for e in self.wait_owner() if '让位' in e['summary']]
        self.assertEqual(len(yields), 1, yields)

        # 22:30：丙结束，甲仍需让位（不重复发通知），乙立刻开跑（22:30..23:30 <= 23:30）。
        self.at('2026-12-27T22:30:00+08:00')
        self.finish('gamma')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'beta'])
        self.assertFalse([e for e in self.wait_owner() if '让位' in e['summary']])

        # 23:30：乙结束，甲开跑。
        self.at('2026-12-27T23:30:00+08:00')
        self.finish('beta')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'beta', 'alpha'])

    def test_shared_slot_lost_contact_blocks_next(self):
        # 占用者失联（abnormal、心跳过期、缺回执停下）都不能自动当已交还；核到终态或显式 release 才放第二件。
        self.at('2026-12-27T21:00:00+08:00')
        a = self.item('a', resource='oversea-builder', exempt='文案')
        b = self.item('b', resource='oversea-builder', exempt='文案')
        c = self.item('c', resource='oversea-builder', exempt='文案')
        self.load(a, b, c)
        self.go('on', '--slots', '3')

        # 1) abnormal 失联不放 b，通知一次；核到 stopped 终态后立刻放 b。
        self.go('tick')
        self.assertEqual(self.names(), ['a'])
        self.finish('a', status='abnormal', verdict='fail')
        self.go('tick')
        self.assertEqual(self.names(), ['a'])
        lost_notices = [e['summary'] for e in self.wait_owner() if '失联' in e['summary']]
        self.assertEqual(len(lost_notices), 1, lost_notices)
        self.at('2026-12-27T21:05:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['a'])
        self.assertEqual(self.wait_owner(), [])
        self.assertIn('失联', self.go('list'))

        # 核到终态 stopped -> 释放资源，b 立刻开工。
        self.finish('a', status='stopped', verdict='stopped')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b'])

        # 2) 运行中且心跳正常时拒绝 release；心跳过期（>=90s）失联不放 c；确认 failed 终态后立刻放 c。
        self.finish('b', status='running', heartbeatAt='2026-12-27T21:05:00+08:00')
        res = subprocess.run([self.cli, 'dev', 'release', 'b'], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(res.returncode, 0)
        self.at('2026-12-27T21:10:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b'])
        self.assertEqual(len([e for e in self.wait_owner() if '失联' in e['summary']]), 1)
        self.finish('b', status='failed', verdict='fail')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c'])

        # 2b) 已见运行记录随后文件消失 -> 视为失联，不放下一件，且只通知一次。
        self.go('tick')  # 记录 seen_run
        (self.runs / 'c.json').unlink()
        self.load(self.item('after-vanish', resource='oversea-builder', exempt='文案'))
        self.at('2026-12-27T21:11:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c'])
        vanish_notices = [e['summary'] for e in self.wait_owner() if '文件丢失' in e['summary']]
        self.assertEqual(len(vanish_notices), 1, vanish_notices)
        self.at('2026-12-27T21:15:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c'])
        self.assertEqual(self.wait_owner(), [])
        self.go('release', 'c')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c', 'after-vanish'])
        self.finish('after-vanish', status='done', verdict='ok')
        self.go('tick')

        # 3) 派单缺回执（120s 后设 stop），再次 tick 仍不能把资源放给后续任务；核实后 release 才放行。
        d = self.item('d', resource='oversea-builder', exempt='文案')
        e = self.item('e', resource='oversea-builder', exempt='文案')
        self.load(d, e)
        fake = self.cli.with_name('fleet-go')
        orig_fake = fake.read_text()
        fake.write_text('#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n')
        fake.chmod(0o755)
        self.at('2026-12-27T21:20:00+08:00')
        self.go('tick')
        # 超过 120 秒缺回执 -> 标 stop
        self.at('2026-12-27T21:23:00+08:00')
        self.go('tick')
        # 恢复正常 fake，再次 tick：d 虽有 stop 但缺终态，绝不放 e！
        fake.write_text(orig_fake)
        fake.chmod(0o755)
        self.at('2026-12-27T21:25:00+08:00')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c', 'after-vanish'])
        # 人工核实机器空闲后显式 release d -> e 立刻开工。
        self.go('release', 'd')
        self.go('tick')
        self.assertEqual(self.names(), ['a', 'b', 'c', 'after-vanish', 'e'])

    def test_shared_slot_priority_no_estimate_and_review_release(self):
        # 无预计用时按紧急 > 解锁 > 只差一步 > 先来先做；只读复核不占共用资源，返修重新排队占资源。
        self.at('2026-12-27T20:00:00+08:00')
        self.load(
            self.item('maker', resource='oversea-builder'),
            self.item('plain', resource='oversea-builder', exempt='文案'),
            self.item('last', resource='oversea-builder', last=True, exempt='文案'),
            self.item('hub', resource='oversea-builder', exempt='文案'),
            self.item('child1', after='hub', exempt='文案'),
            self.item('child2', after='hub', exempt='文案'),
            self.item('urgent', resource='oversea-builder', urgent=True, exempt='文案'),
        )
        self.go('on', '--slots', '3')
        self.go('tick')
        self.assertEqual(self.names(), ['urgent'])

        self.finish('urgent')
        self.go('tick')
        self.assertEqual(self.names(), ['urgent', 'hub'])

        self.finish('hub')
        self.go('tick')
        # child1/child2 无 resource 可并行；共享资源由 last 拿走。
        self.assertCountEqual(self.names()[2:], ['last', 'child1', 'child2'])

        self.finish('last')
        self.finish('child1')
        self.finish('child2')
        self.go('tick')
        # maker 先于 plain（先来先做）
        self.assertEqual(self.names()[-1], 'maker')

        # maker 执行结束进入只读首审：复核不占 oversea-builder，plain 立刻拿到机器与 maker-check1 并行！
        self.finish('maker')
        self.go('tick')
        self.assertCountEqual(self.names()[-2:], ['maker-check1', 'plain'])

        # maker-check1 不可放行 -> maker 进入 phase 2 返修，需等 plain 交还 oversea-builder 才开跑。
        self.finish('maker-check1')
        self.go('tick')
        self.assertNotIn('maker-fix', self.names())
        self.finish('plain')
        self.go('tick')
        self.assertEqual(self.names()[-1], 'maker-fix')

    def test_shared_slot_unschedulable_cross_line_and_validation(self):
        # 1) 两个冲突截止时间不死锁：早截止先跑，另一个排不下通知一次。
        self.at('2026-12-27T22:00:00+08:00')
        self.load(
            self.item('d1', resource='oversea-builder', minutes=60, deadline='2026-12-27T23:00:00+08:00', exempt='文案'),
            self.item('d2', resource='oversea-builder', minutes=60, deadline='2026-12-27T23:10:00+08:00', exempt='文案'),
        )
        self.go('on', '--slots', '2')
        self.go('tick')
        self.assertEqual(self.names(), ['d1'])
        missed = [e['summary'] for e in self.wait_owner() if '排不下' in e['summary']]
        self.assertEqual(len(missed), 1, missed)
        self.assertIn('d1', missed[0])
        self.go('tick')
        self.assertEqual(self.wait_owner(), [])
        self.at('2026-12-27T23:00:00+08:00')
        self.finish('d1')
        self.go('tick')
        self.assertEqual(self.names(), ['d1', 'd2'])

        # 2) 占用者超时占用导致截止任务已排不下：通知一次并写明被谁挡住，不重复刷屏。
        self.finish('d2')
        self.go('tick')
        self.wait_owner()  # 清空前一段通知
        self.at('2026-12-28T01:00:00+08:00')
        self.load(
            self.item('hog', resource='oversea-builder', exempt='文案'),
            self.item('late-beta', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                      minutes=60, deadline='2026-12-28T03:30:00+08:00', exempt='文案'),
        )
        self.go('tick')
        self.assertEqual(self.names()[-1], 'hog')
        self.assertEqual(self.wait_owner(), [])
        # 02:31：hog 仍占着机器，late-beta 需 60 分，已无法在 03:30 前收完。
        self.at('2026-12-28T02:31:00+08:00')
        self.go('tick')
        blocked = [e['summary'] for e in self.wait_owner() if '排不下' in e['summary']]
        self.assertEqual(len(blocked), 1, blocked)
        self.assertIn('hog', blocked[0])
        self.assertIn('oversea-builder', blocked[0])
        self.assertIn('03:30', blocked[0])
        self.at('2026-12-28T02:45:00+08:00')
        self.go('tick')
        self.assertEqual(self.wait_owner(), [])
        self.finish('hog')
        self.go('tick')
        self.assertEqual(self.names()[-1], 'late-beta')
        self.finish('late-beta')
        self.go('tick')

        # 3) 跨业务线共用资源：lineA 和 lineB 互斥，且高优/紧期限跨线生效。
        self.go('off')
        batch_a = self.home / 'a.json'
        batch_b = self.home / 'b.json'
        batch_a.write_text(json.dumps([self.item('line-a', resource='shared-box', minutes=60, exempt='文案')]))
        batch_b.write_text(json.dumps([self.item('line-b', resource='shared-box', minutes=60,
                                                 deadline='2026-12-28T00:30:00+08:00', exempt='文案')]))
        self.at('2026-12-27T23:10:00+08:00')
        for line, path in (('alpha', batch_a), ('beta', batch_b)):
            subprocess.check_call([self.cli, line, 'load', str(path)], env=self.env)
            subprocess.check_call([self.cli, line, 'on', '--slots', '2'], env=self.env)
        # 23:10：alpha 先跑会让 beta 到 01:10 错过 00:30，即便先 tick alpha 也会让位给 beta。
        subprocess.check_call([self.cli, 'alpha', 'tick'], env=self.env)
        subprocess.check_call([self.cli, 'beta', 'tick'], env=self.env)
        self.assertEqual(self.names()[-1], 'line-b')
        # beta 占着 shared-box 期间，alpha 不能进。
        subprocess.check_call([self.cli, 'alpha', 'tick'], env=self.env)
        self.assertEqual(self.names()[-1], 'line-b')
        # beta 结束后 alpha 接手。
        self.at('2026-12-28T00:10:00+08:00')
        self.finish('line-b')
        subprocess.check_call([self.cli, 'alpha', 'tick'], env=self.env)
        self.assertEqual(self.names()[-1], 'line-a')

        # 3) 字段校验：无时区 deadline、deadline 早于 until、非法 minutes、非法 resource 均报错。
        for bad in (
            self.item('bad1', resource='bad name'),
            self.item('bad2', deadline='2026-12-28T03:30:00'),
            self.item('bad3', until='at:2026-12-27T22:14:00+08:00', deadline='2026-12-27T22:00:00+08:00'),
            self.item('bad4', minutes=0),
            self.item('bad5', minutes=True),
        ):
            p = self.home / 'bad.json'
            p.write_text(json.dumps([bad]))
            res = subprocess.run([self.cli, 'dev', 'load', str(p)], env=self.env, capture_output=True, text=True)
            self.assertNotEqual(res.returncode, 0, bad)

    def test_shared_slot_serve_multi_line_handoff(self):
        # 真实 serve 多线模式：两线共用 oversea-builder，高优线先拿机，交还后由文件事件立刻唤醒另一线接手。
        env = {k: v for k, v in self.env.items() if k != 'FLOW_FAKE_CLOCK'}
        env.update(HOLD='1', END='fast,slow')
        batch_a = self.home / 'slow.json'
        batch_b = self.home / 'fast.json'
        batch_a.write_text(json.dumps([self.item('slow', resource='oversea-builder', exempt='文案')]))
        batch_b.write_text(json.dumps([self.item('fast', resource='oversea-builder', urgent=True, exempt='文案')]))
        for line, path in (('a', batch_a), ('b', batch_b)):
            subprocess.check_call([self.cli, line, 'load', str(path)], env=env)
            subprocess.check_call([self.cli, line, 'on', '--slots', '2'], env=env)
        with subprocess.Popen([self.cli, 'serve'], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stderr], [], [], 8)[0])
                self.assertEqual(proc.stderr.readline().strip(), b'end')
                self.assertEqual(self.names(), ['fast'])
                self.finish('fast')
                self.assertTrue(select.select([proc.stderr], [], [], 8)[0])
                self.assertEqual(proc.stderr.readline().strip(), b'end')
                self.assertEqual(self.names(), ['fast', 'slow'])
            finally:
                proc.terminate()
                proc.communicate(timeout=5)

    def test_shared_slot_deadline_review_phase_no_false_miss(self):
        # 默认需复核的带 deadline 任务按期完工进入只读复核（check1/check2）时不误报「排不下」。
        self.at('2026-12-28T01:45:00+08:00')
        beta = self.item('beta', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                         minutes=60, deadline='2026-12-28T03:30:00+08:00')
        plain = self.item('plain', minutes=60, deadline='2026-12-28T03:30:00+08:00')
        self.load(beta, plain)
        self.go('on', '--slots', '3')

        self.go('tick')
        self.assertCountEqual(self.names(), ['beta', 'plain'])
        self.assertEqual(self.wait_owner(), [])

        # 02:45：两件均按期完工（距 03:30 尚余 45 分钟），进入只读首审 check1，均不得误报排不下。
        self.at('2026-12-28T02:45:00+08:00')
        self.finish('beta')
        self.finish('plain')
        self.go('tick')
        self.assertCountEqual(self.names()[2:], ['beta-check1', 'plain-check1'])
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)

        # 若 beta-check1 不可放行，在尚余窗口内返修（01:50->02:50 模拟）或返修完工进 check2 同样不误报。
        self.at('2026-12-28T02:00:00+08:00')
        self.finish('beta-check1')
        self.go('tick')
        self.assertIn('beta-fix', self.names())
        self.at('2026-12-28T02:50:00+08:00')
        self.finish('beta-fix')
        self.go('tick')
        self.assertIn('beta-check2', self.names())
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)

    def test_gate_rejection_stops_cleanly_without_retry(self):
        # 真实 fleet-go 门禁拦截时（缺授权 / 自动派复核遇到快检红灯）：
        # fleet-flow 停在明确「派单被拦」状态、只通知一次、后续 tick 不无限重试，也不锁死共用资源。
        self.env.pop('FLOW_FAKE_CLOCK', None)
        self.env.pop('HOLD', None)
        self.env['BRIEFS'] = str(ROOT / 'bin/fleet-go')
        # 1) 缺授权拦截：auth=local 但正文要求推送并开草稿 PR；同线另一个共用资源任务必须不受阻。
        self.load(
            self.item('bad-auth', resource='shared-box', auth='local', body='推送分支并开草稿 PR', exempt='文案'),
            self.item('good-peer', resource='shared-box', auth='local', body='只改本地文件，不推送', exempt='文案'),
        )
        self.go('on', '--slots', '2')
        self.go('tick')
        self.go('tick')
        self.go('tick')
        self.assertEqual(self.names(), ['good-peer'])
        notices = [e['summary'] for e in self.wait_owner()]
        blocked_notices = [s for s in notices if '派单被拦' in s and '缺授权' in s]
        self.assertEqual(len(blocked_notices), 1, notices)
        self.assertIn('派单被拦', self.go('list'))
        # 后续 tick 不得再重试或重发通知
        self.go('tick')
        self.assertEqual(self.wait_owner(), [])
        self.assertEqual(self.names(), ['good-peer'])

    def test_shared_slot_dual_deadline_uses_margin_and_blocks_urgent(self):
        # 场景 A：22:00 时 beta（at:22:14, 60m, 截止 23:30，有 16m 余量）+ gamma（就绪, 30m, 截止 23:40）。
        # 应先跑 gamma（22:00..22:30）再跑 beta（22:30..23:30），0 条排不下告警。
        self.at('2026-12-27T22:00:00+08:00')
        beta = self.item('beta', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                         minutes=60, deadline='2026-12-27T23:30:00+08:00', exempt='文案')
        gamma = self.item('gamma', resource='oversea-builder',
                          minutes=30, deadline='2026-12-27T23:40:00+08:00', exempt='文案')
        self.load(beta, gamma)
        self.go('on', '--slots', '3')

        self.go('tick')
        self.assertEqual(self.names(), ['gamma'])
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)

        self.at('2026-12-27T22:30:00+08:00')
        self.finish('gamma')
        self.go('tick')
        self.assertEqual(self.names(), ['gamma', 'beta'])
        self.assertEqual(self.started_at('beta'), iso_ts('2026-12-27T22:30:00+08:00'))
        self.at('2026-12-27T23:30:00+08:00')
        self.finish('beta')
        self.go('tick')
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)

        # 场景 B：同场景再加 15m 紧急无截止 alpha，alpha 必须让位，不挤爆 gamma/beta 截止时间。
        self.at('2026-12-27T22:00:00+08:00')
        alpha2 = self.item('alpha2', resource='oversea-builder', urgent=True, minutes=15, exempt='文案')
        beta2 = self.item('beta2', resource='oversea-builder', until='at:2026-12-27T22:14:00+08:00',
                          minutes=60, deadline='2026-12-27T23:30:00+08:00', exempt='文案')
        gamma2 = self.item('gamma2', resource='oversea-builder',
                           minutes=30, deadline='2026-12-27T23:40:00+08:00', exempt='文案')
        self.load(alpha2, beta2, gamma2)

        self.go('tick')
        self.assertEqual(self.names()[-1], 'gamma2')
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)
        self.assertTrue([s for s in notices if '让位' in s], notices)

        self.at('2026-12-27T22:30:00+08:00')
        self.finish('gamma2')
        self.go('tick')
        self.assertEqual(self.names()[-1], 'beta2')
        notices = [e['summary'] for e in self.wait_owner()]
        self.assertFalse([s for s in notices if '排不下' in s], notices)

        self.at('2026-12-27T23:30:00+08:00')
        self.finish('beta2')
        self.go('tick')
        self.assertEqual(self.names()[-1], 'alpha2')

    def test_shared_slot_occupied_prerequisite_attribution(self):
        # 占用期间因自身前置（job:）未满足而超期，应报真实前置条件而非错归因给占用者；
        # 若占用者本身就是前置祖先且失联，仍优先报失联占用者。
        self.at('2026-12-28T02:00:00+08:00')
        occ = self.item('occ', resource='oversea-builder', exempt='文案')
        waiter = self.item('waiter', resource='oversea-builder', until='job:prep',
                           minutes=60, deadline='2026-12-28T03:30:00+08:00', exempt='文案')
        self.load(occ, waiter)
        self.go('on', '--slots', '3')

        self.go('tick')
        self.assertEqual(self.names(), ['occ'])
        self.assertEqual(self.wait_owner(), [])

        # 02:35：occ 正常运行中，waiter 卡在 job:prep，须指明「等后台任务成功 prep」而非「被 occ 占用」。
        self.at('2026-12-28T02:35:00+08:00')
        self.go('tick')
        notices = [e['summary'] for e in self.wait_owner()]
        waiter_miss = [s for s in notices if 'waiter' in s and '排不下' in s]
        self.assertEqual(len(waiter_miss), 1, notices)
        self.assertIn('等后台任务成功 prep', waiter_miss[0])
        self.assertNotIn('被 occ 占用', waiter_miss[0])

        # 再测失联祖先场景：occ2 失联，after='occ2' 的 child2 报「被失联占用者 occ2 挡住」。
        self.at('2026-12-28T02:00:00+08:00')
        occ2 = self.item('occ2', resource='other-box', exempt='文案')
        child2 = self.item('child2', resource='other-box', after='occ2',
                           minutes=60, deadline='2026-12-28T03:30:00+08:00', exempt='文案')
        self.load(occ2, child2)
        self.go('tick')
        self.assertEqual(self.names()[-1], 'occ2')
        self.finish('occ2', status='abnormal', verdict='fail')
        self.at('2026-12-28T02:35:00+08:00')
        self.go('tick')
        notices = [e['summary'] for e in self.wait_owner()]
        child2_miss = [s for s in notices if 'child2' in s and '排不下' in s]
        self.assertEqual(len(child2_miss), 1, notices)
        self.assertIn('失联占用者 occ2', child2_miss[0])


if __name__ == '__main__':
    unittest.main()
