"""Offline regression checks: python -B scripts/test_ark_memory.py"""

import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

import ark_memory as probe


ROLLUP = b'Pss: 1024 kB\nSwapPss: 128 kB\nRss: 4096 kB\n'
SERVICE = b'/private/agent-service/0.8.0/dist/index.js'
THEIA = b'/private/lib/backend/main.js'


class ProbeTest(unittest.TestCase):
    def setUp(self):
        self.files = {}
        self.entries = ['self']
        self.reads = []
        for mock in (patch.object(probe.os, 'getuid', return_value=1000, create=True),
                     patch.object(probe.os, 'listdir', return_value=self.entries),
                     patch.object(probe, 'open', self.open_proc, create=True)):
            mock.start()
            self.addCleanup(mock.stop)

    def add(self, pid, parent, *args, uid=1000, rollup=ROLLUP):
        self.entries.append(str(pid))
        self.files[pid, 'status'] = f'PPid:\t{parent}\nUid:\t{uid}\t{uid}\n'.encode()
        self.files[pid, 'cmdline'] = b'\0'.join(args) + b'\0'
        self.files[pid, 'smaps_rollup'] = rollup

    def open_proc(self, path, mode):
        self.assertEqual(mode, 'rb')
        prefix, pid, name = path.rsplit('/', 2)
        self.assertEqual(prefix, '/proc')
        key = int(pid), name
        self.reads.append(key)
        data = self.files[key]
        if data is None:
            raise PermissionError('private')
        return io.BytesIO(data)

    def report(self, *args, status=0):
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            self.assertEqual(probe.main(list(args)), status)
        return output.getvalue()

    def test_auto_selects_entry_scripts_and_descendants_once(self):
        self.add(10, 1, b'node', b'--require', b'private', SERVICE, b'secret')
        self.add(11, 10, b'nodejs', THEIA)
        self.add(12, 11, b'/private/clangd')
        self.add(13, 1, b'node', b'other.js', SERVICE)
        self.add(14, 1, b'node', b'-e', THEIA)
        self.add(15, 1, b'node', SERVICE, uid=2000)
        self.add(16, 1, b'electron', THEIA)
        report = self.report()
        self.assertEqual([pid for pid, name in self.reads if name == 'smaps_rollup'], [10, 11, 12, 16])
        self.assertNotIn((15, 'cmdline'), self.reads)
        self.assertNotRegex(report, 'private|secret|clangd|index.js|main.js')
        self.assertIn('language server', report)
        self.assertIn('Total Pss: 4.00', report)
        self.assertIn('Total SwapPss: 0.50', report)
        self.assertNotIn('Total RSS', report)

    def test_explicit_overlapping_trees_exclude_other_users(self):
        self.add(20, 1, b'custom')
        self.add(21, 20, b'plugin-host')
        self.add(22, 21, b'child')
        self.add(23, 20, b'child', uid=2000)
        self.add(24, 23, b'child')
        self.add(25, 1, b'node', SERVICE)
        report = self.report('20', '21', '20', '23')
        self.assertEqual([pid for pid, name in self.reads if name == 'smaps_rollup'], [20, 21, 22])
        self.assertNotIn((23, 'cmdline'), self.reads)
        self.assertIn('Total Pss: 3.00 (partial: 3/4)', report)
        self.assertRegex(report, r'23\s+unknown\s+unknown')

    def test_partial_coverage_is_per_metric(self):
        self.add(30, 1, b'node', SERVICE, rollup=b'Pss: 512 kB\nRss: 4096 kB\n')
        self.add(31, 30, b'child', rollup=None)
        self.add(32, 1, b'child')
        self.files[32, 'status'] = None
        report = self.report()
        self.assertIn('Process scan incomplete', report)
        self.assertIn('Total Pss: 0.50 (partial: 1/2)', report)
        self.assertIn('Total SwapPss: unknown (partial: 0/2)', report)
        self.assertNotIn('private', report)

    def test_builtin_mcp_subtotals_only_include_exact_entries(self):
        exa = b'/private/dist/agent-tools/exa-proxy.js'
        playwright = b'/private/node_modules/@playwright/mcp/cli.js'
        self.add(40, 1, b'node', SERVICE)
        self.add(41, 40, b'node', exa, b'secret')
        self.add(42, 40, b'node', exa, rollup=b'Pss: 512 kB\n')
        self.add(43, 40, b'node', playwright, rollup=b'SwapPss: 256 kB\n')
        self.add(44, 43, b'/private/ms-playwright/chromium/chrome')
        self.add(45, 40, b'node', playwright + b'.bak')
        self.add(46, 40, b'node', b'/private/exa-proxy.js', exa)
        report = self.report()
        self.assertRegex(report, r'44\s+43\s+child\s')
        self.assertRegex(report, r'45\s+40\s+MCP\s')
        self.assertRegex(report, r'46\s+40\s+child\s')
        self.assertNotRegex(report, 'private|secret|proxy.js|cli.js|chromium')
        self.assertIn('Subtotal built-in MCP: MCP/Exa=2 MCP/Playwright=1 '
                      'Pss: 1.50 (partial: 2/3) SwapPss: 0.38 (partial: 2/3)', report)
        self.assertIn('MCP/Exa: Pss: 1.50 SwapPss: 0.12 (partial: 1/2)', report)
        self.assertIn('MCP/Playwright: Pss: unknown (partial: 0/1) SwapPss: 0.25', report)
        self.assertIn('Total Pss: 5.50 (partial: 6/7)', report)
        self.assertIn('Total SwapPss: 0.88 (partial: 6/7)', report)

    def test_usage_and_empty_scan(self):
        for arg, status in [('--help', 0), ('private', 2)]:
            report = self.report(arg, status=status)
            self.assertIn('python3 scripts/ark_memory.py [PID ...]', report)
            self.assertNotIn('private', report)
        probe.os.listdir.assert_not_called()
        self.assertIn('No matching processes', self.report(status=1))


if __name__ == '__main__':
    unittest.main()
