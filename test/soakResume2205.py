"""Synthetic files and process exits only. No real worker or observation."""
import multiprocessing
import os
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from stream_soak_resume import collect_due, next_slot

PIN = 'a'*64
START = 100000
BASE = dict(pin=PIN, version='2.20.6', verified=True, closed=False,
            start=START, last_slot=0, last_at=START)


def crash(root):
    collect_due(root, PIN, lambda: BASE, lambda: START+60000, lambda _: os._exit(17))


class Resume(unittest.TestCase):
    def test_deadlines(self):
        for change in (dict(closed=True), dict(version='2.20.4'), dict(version='2.20.5'), dict(verified=1),
                       dict(last_at=START-1), dict(pin='b'*64), dict(last_slot=True)):
            self.assertEqual(next_slot({**BASE, **change}, PIN, START+60000), 'hold')
        for offset, result in ((0, 'wait'), (60000, 1), (90000, 'wait'),
                               (125*60000, 125), (2880*60000+29999, 2880),
                               (2880*60000+30000, 'ended')):
            self.assertEqual(next_slot(BASE, PIN, START+offset), result)
        self.assertEqual(next_slot(BASE, PIN, START-1), 'hold')

    def test_reentry(self):
        with tempfile.TemporaryDirectory() as root:
            def run(cb):
                return collect_due(root, PIN, lambda: BASE, lambda: START+60000, cb)
            self.assertEqual(run(lambda _: self.assertEqual(run(self.fail), 'busy')), 'attempted')
            self.assertEqual(run(self.fail), 'claimed')
            stamps = iter([START+120000, START+150000])
            self.assertEqual(collect_due(root, PIN, lambda: BASE, lambda: next(stamps), self.fail), 'hold')
            os.chmod(root, 0o755)
            with self.assertRaises(PermissionError):
                run(self.fail)

    def test_process_loss(self):
        with tempfile.TemporaryDirectory() as root:
            child = multiprocessing.get_context('spawn').Process(target=crash, args=(root,))
            child.start()
            child.join(5)
            self.assertEqual(child.exitcode, 17)
            seen = []
            for n, answer in ((1,'claimed'), (123,'attempted')):
                self.assertEqual(collect_due(root, PIN, lambda: BASE, lambda: START+60000*n, seen.append),answer)
            self.assertEqual(seen,[123])


if __name__ == '__main__':
    unittest.main()
