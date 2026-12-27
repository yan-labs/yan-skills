"""Run real fleet-go against an isolated local repository and fake status only."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

script = Path(__file__).resolve().parents[1] / 'bin/fleet-go'
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp).resolve()
    repo = home / 'project'
    config = repo / '.agent-fleet'
    config.mkdir(parents=True)
    fake = home / 'fleet'
    fake.write_text('#!/bin/sh\n[ "$1" = status ] || exit 10\necho "${ROWS:-[]}"\n')
    fake.chmod(0o755)
    env = dict(os.environ, HOME=str(home), PATH=tmp + ':' + os.environ['PATH'],
               FLEET_LINE='', FLEET_WORKTREE_ROOT=tmp + '/trees', FLEET_STRICT='1')
    def go(*args, fail=False):
        cmd = [script, *args, '--on', 'local', '--local-reason', 'fixture']
        if args[0] == 'new':
            cmd += ['--no-launch', '--no-lint', '--workspace', 'local', '--to', 'gpt', '--goal', '核查订单状态']
        r = subprocess.run(cmd, cwd=home, env=env, capture_output=True, text=True, input='')
        assert (r.returncode != 0) == fail, r.stderr
        return r.stderr

    def meta(name):
        return json.loads(next(home.glob('.agent-fleet/reports/*/' + name + '.brief.json')).read_text())

    assert '--write' in go('new', 'missing', '--auth', 'local', fail=True)
    assert '绝对路径' in go('amend', 'missing', '--write', 'relative', fail=True)
    go('amend', 'missing', '--write', str(repo))
    assert meta('missing')['grants']['writes'] == [str(repo)]
    assert not meta('missing').get('scope_error')
    (config / 'project.json').write_text('{"defaultLine":"billing"}')
    (home / '.agents').mkdir()
    (home / '.agents/decisions.md').write_text('- **订单状态**：全局订单状态约定\n')
    (repo / 'decisions.md').write_text('## 用户已定\n- **订单状态**：保留历史记录\n- **其他模块**：无关\n')
    for args in (['init', '-q'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base']):
        subprocess.run(['git', *args], cwd=repo, env=env, check=True)
    go('new', 'maker', '--project', str(repo), '--auth', 'local-commit')
    m = meta('maker')
    tree = Path(m['worktree']['path'])
    assert (tree / '.git').is_file() and m['grants']['writes'] == [str(tree)]
    assert m['object']['repo'] == str(tree) and m['line'] == 'billing'
    text = Path(m['brief']).read_text()
    assert '全局订单状态约定' not in text
    assert '保留历史记录' in text and 'decisions.md:2' in text and '其他模块' not in text
    go('new', 'readonly', '--project', str(repo), '--auth', 'review', '--line', 'explicit')
    assert 'worktree' not in meta('readonly') and meta('readonly')['line'] == 'explicit'
    assert '项目写入授权' in go('amend', 'readonly', '--write', str(repo), fail=True)
    (config / 'project.json').write_text('{"defaultLine":"bad line"}')
    env['ROWS'] = json.dumps([dict(name='maker', runId='active-id', status='running', briefPath=m['brief'])])
    assert 'fleet stop active-id' in go('new', 'same', '--rework-of', 'maker', '--write', str(tree / 'sub'), fail=True)
    assert '仍在运行' in go('new', 'other', '--rework-of', 'maker', '--write', str(repo))
    go('new', 'unknown', '--project', str(repo), '--auth', 'review')
    assert meta('unknown')['line'] == 'unknown'
