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
    subprocess.run([os.environ['BRIEFS'],*args,'--no-launch'],input=body,text=True,check=True,
                   stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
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
        shutil.copy(ROOT / 'bin/fleet-flow', self.cli)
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
                  self.item('next', after='maker', body='不发布、不部署，推送功能分支', exempt='简单配置'))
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


if __name__ == '__main__':
    unittest.main()
