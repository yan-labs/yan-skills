import os
import json
import time
from datetime import datetime, timezone
from pathlib import Path
import subprocess
import tempfile

script = Path(__file__).resolve().parents[1] / 'src' / 'fleet-go.py'
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    runs = root / 'runs'
    runs.mkdir()
    (runs / '.wait-any-test.json').write_text('[]')
    (runs / 'other.pid.json').write_text('[]')
    fleet = root / 'fleet'
    fleet.write_text('#!/bin/sh\nprintf "[]\\n"\n')
    fleet.chmod(0o755)
    env = dict(os.environ, HOME=directory, AGENT_FLEET_RUNS_DIR=str(runs), PATH=directory + ':' + os.environ['PATH'])
    result = subprocess.run(['python3', str(script), 'status'], env=env, text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    # A five-hour run has just re-parked on a reply. Do not show the run age
    # as the current wait, or treat a marker from a previous wait as current.
    now = int(time.time() * 1000)
    started = datetime.fromtimestamp(now/1000 - 18000, timezone.utc).isoformat()
    (runs / 'sample.json').write_text(json.dumps(dict(runId='sample', name='fixture',
        detach=True, status='parked', startedAt=started)))
    (runs / 'sample.yield').write_text(json.dumps(dict(type='park', until='reply', at=now-60000, yieldId='second')))
    marker = runs / 'sample.park-check'
    env['PATH'] = str(script.parents[1] / 'bin') + ':' + env['PATH']
    for generation in ('first', 'second'):
        marker.write_text(json.dumps(dict(start=now-60000, yieldId=generation, checkedAt=now-33000)))
        subprocess.run(['fleet', 'status', '--fresh', '--json', '--full'], env=env, check=True, capture_output=True)
        output = subprocess.check_output(['python3', str(script), 'status'], env=env, text=True)
        assert '总计300m' in output and '本轮等待（答复）1m' in output, output
        assert ('未更新' in output) == (generation == 'second'), output
print('status skips list records and distinguishes current park from total runtime: OK')
