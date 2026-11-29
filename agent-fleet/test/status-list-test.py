import os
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
print('status skips list records: OK')
