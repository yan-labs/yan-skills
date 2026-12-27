"""Replay ordered historical receipts without running dispatch, report text or shell commands."""
import json
import re
import runpy
from pathlib import Path


def history(root, project, manifest):
    flow = runpy.run_path(str(Path(project)/'agent-fleet/bin/fleet-flow'))
    chains = re.findall(r'^\|([a-f0-9]{8}(?: → [a-f0-9]{8})*)\|[^|]+\|[^|]+\|([^|\n]+)\|$', manifest.read_text(), re.M)
    if not chains:
        raise ValueError('缺历史样本')
    files = {}
    for folder in [root/'runs', *root.glob('runs-archive-*')]:
        for f in folder.glob('*-detach-????????.json'):
            key = f.stem[-8:]
            if key in files and files[key].stem != f.stem:
                raise ValueError('尾号冲突')
            files[key] = f
    results = {}
    for sequence, expected in chains:
        ids = sequence.split(' → ')
        if any(i not in files for i in ids):
            results[ids[0]] = '缺记录'
            continue
        runs = [json.loads(files[i].read_text()) for i in ids]
        first = runs[0]
        meta = json.loads(Path(first['briefPath']).with_suffix('.json').read_text())
        plan = flow['validate'](dict(name='history', project=str(Path(first['cwd']).expanduser()),
            goal=(first.get('scopeObject') or {}).get('question') or first['name'],
            auth=first['auth'][0], actions=first['actions'], authorized=True,
            target=meta.get('deploy_target'), writes=(first.get('scopeObject') or {}).get('writes') or []))
        reason = flow['gate'](plan)
        task = dict(phase=0, plan=plan, line='history')
        for row in runs:
            if reason or task.get('done'):
                break
            task['ticket'] = row['taskId']
            flow['command'](task)
            reason = flow['advance'](task, row, 0)
        if task.get('done'):
            reason = '直接通过' if task['phase'] == 2 else '返修后通过'
        results[ids[0]] = '一致' if reason == expected else (reason or '未结束')
    return results
