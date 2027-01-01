"""Exercise the Mini guard without invoking any real build or test runner."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class GuardTest(unittest.TestCase):
    def test_route(self):
        shims = Path(__file__).resolve().parents[1] / 'shims'
        with tempfile.TemporaryDirectory() as directory:
            env = dict(os.environ, PATH=directory + ':' + os.environ['PATH'],
                       FLEET_MACHINE='mini', FLEET_HEAVY_BYPASS='1')
            for command, code in [
                ('go test -parallel=1 ./controller', 42),
                ('go test -parallel 8 ./controller', 64),
                ('pnpm test -- --runInBand', 64),
                ('pnpm exec vitest run --maxWorkers 8', 64),
                ('jest -t=one', 42), ('pnpm -w build', 64),
                ('pnpm exec vitest run --config vitest.config.ts', 64),
                ('pnpm exec jest --listTests', 42),
                ('pnpm e2e single.spec.ts', 42),
                ('go test ./...', 64), ('go build ./cmd/...', 64),
                ('go test -parallel=4 ./controller', 64),
                ('pnpm -r run build', 64), ('pnpm exec vitest run', 64),
                ('pnpm test', 64), ('jest --ci', 64), ('go version', 42),
                ('go test -run TestOne ./controller', 42),
                ('pnpm exec vitest run single.test.ts', 42),
                ('pnpm run build --help', 42), ('pnpm -v', 42),
            ]:
                tool, *args = command.split()
                fake = Path(directory) / tool
                fake.write_text('#!/bin/sh\nexit 42\n')
                fake.chmod(0o755)
                with self.subTest(command=command):
                    result = subprocess.run([shims / tool, *args], env=env, capture_output=True)
                    self.assertEqual(result.returncode, code, result.stderr)
            env['FLEET_MACHINE'] = 'client'
            self.assertEqual(subprocess.call([shims / 'go', 'test', './...'], env=env), 42)


if __name__ == '__main__':
    unittest.main()
