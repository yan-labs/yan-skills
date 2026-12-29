import json, runpy, sqlite3, tempfile, unittest
from pathlib import Path
T = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/takeover.py'))
M = 60000
NOW = 100 * 60 * M


class Takeover(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        directory = Path(self.dir.name) / 'org.md'
        directory.write_text('总目录')
        self.config = dict(prefix='demo-', project='/p', directory=str(directory))
        self.rows, self.calls = [dict(name='fix', runId='r1', owner='demo-ui', executionStatus='running')], []

    def call(self, command, *args, stdin=None):
        self.calls.append((command, *args))
        return json.dumps(self.rows)

    def check(self, state, seen, now=NOW):
        self.calls.clear()
        return T['check'](self.config, state, seen, now, self.call)

    def started(self):
        return [c for c in self.calls if c[:2] == ('fleet-go', 'new')]

    def test_presence_uses_whole_group(self):
        db = sqlite3.connect(':memory:')
        db.executescript('CREATE TABLE dispatch_presence(owner,at,ended); CREATE TABLE dispatch_listeners(owner,pid,expiry);')
        db.executemany('INSERT INTO dispatch_presence VALUES(?,?,0)', [('demo-ceo', 5), ('demo-ui', 9), ('demox', 99)])
        self.assertEqual(T['online_at'](db, 'demo-', 50), 9)
        db.execute("INSERT INTO dispatch_listeners VALUES('demo-ui',1,60)")
        self.assertEqual(T['online_at'](db, 'demo-', 50), 50)

    def test_starts_once_when_everyone_is_offline(self):
        self.assertEqual(self.check({}, NOW - 14 * M), {})
        self.assertEqual(self.calls, [])
        state = self.check({}, NOW - 15 * M)
        self.assertEqual(len(self.started()), 1)
        self.rows.append(dict(name=state['run'], runId='a1', owner='auto', executionStatus='running'))
        later = self.check(state, NOW - 15 * M, NOW + 6 * M)
        self.assertEqual(self.started(), [])
        self.assertEqual(later['run'], state['run'])

    def test_no_work_or_never_online_stays_quiet(self):
        self.rows.clear()
        self.check({}, NOW - 60 * M)
        self.assertEqual(self.started(), [])
        self.assertIsNone(T['decide']({}, 0, NOW))

    def test_next_shift_adopts_previous_and_failures_are_capped(self):
        state = dict(run='demo-acting-1', startedAt=NOW - 61 * M, starts=[NOW - 61 * M])
        self.rows = [dict(name='demo-acting-1', runId='a1', owner='auto', executionStatus='done'),
                     dict(name='child', runId='c1', owner='a1', executionStatus='running')]
        self.check(state, NOW - 80 * M)
        self.assertIn('--adopt', self.started()[0])
        self.assertIn('a1', self.started()[0])
        self.check({**state, 'starts': [NOW - 3 * M, NOW - 2 * M, NOW - M]}, NOW - 80 * M)
        self.assertEqual(self.started(), [])

    def test_failed_dispatch_moves_to_next_executor(self):
        def broken(command, *args, stdin=None):
            self.calls.append((command, *args))
            if command == 'fleet-go':
                raise RuntimeError('额度用完')
            return json.dumps(self.rows)
        state = T['check'](self.config, {}, NOW - 20 * M, NOW, broken)
        self.assertIn('agy-carbon', self.started()[0])
        self.assertIsNone(T['decide'](state, NOW - 20 * M, NOW + M))
        self.check(state, NOW - 20 * M, NOW + 5 * M)
        self.assertIn('gpt', self.started()[0])

    def test_returning_owner_gets_command_back_once(self):
        state = dict(run='demo-acting-1', startedAt=NOW - 20 * M)
        self.rows.append(dict(name='demo-acting-1', runId='a1', owner='auto', executionStatus='parked'))
        state = self.check(state, NOW - M)
        self.assertEqual([c[:3] for c in self.calls if c[1] == 'say'], [('fleet', 'say', 'a1')])
        self.assertTrue(next(c for c in self.calls if c[1] == 'say')[3].startswith('紧急：'))
        self.check(state, NOW)
        self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
