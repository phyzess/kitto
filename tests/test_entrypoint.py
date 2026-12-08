"""Shell entrypoint tests: setup.sh only delegates to `kitto setup`."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]

FAKE_NODE = '''#!/usr/bin/env bash
{
    printf 'arg=%s\\n' "$@"
    printf 'stdin_tty=%s\\n' "$([ -t 0 ] && echo 1 || echo 0)"
} > "$KITTO_TEST_NODE_ARGS"
if [ -n "${KITTO_TEST_NODE_EXIT:-}" ]; then
    exit "$KITTO_TEST_NODE_EXIT"
fi
exit 0
'''

FAKE_NPM = '''#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$KITTO_TEST_NPM_ARGS"
exit 0
'''


class SetupEntrypointTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='kitto-entry-')
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.bin = self.base / 'bin'
        self.bin.mkdir()
        self.record = self.base / 'node-args.txt'
        fake = self.bin / 'node'
        fake.write_text(FAKE_NODE)
        fake.chmod(0o755)
        npm = self.bin / 'npm'
        npm.write_text(FAKE_NPM)
        npm.chmod(0o755)
        self.npm_record = self.base / 'npm-args.txt'
        self.checkout = self.base / 'checkout'
        for directory in ('bin', 'lib', 'integration', 'node_modules/vite-plus', 'dist/bin'):
            (self.checkout / directory).mkdir(parents=True)
        shutil.copy2(ROOT / 'setup.sh', self.checkout / 'setup.sh')
        (self.checkout / 'bin/kitto.ts').write_text('')
        (self.checkout / 'package.json').write_text('{}')
        self.built = self.checkout / 'dist/bin/kitto.mjs'
        self.built.write_text('')
        newer = time.time() + 60
        os.utime(self.built, (newer, newer))
        inherited = {key: value for key, value in os.environ.items()
                     if not key.startswith('KITTO_')}
        self.env = {
            **inherited,
            'PATH': str(self.bin) + os.pathsep + os.environ['PATH'],
            'KITTO_TEST_NODE_ARGS': str(self.record),
            'KITTO_TEST_NPM_ARGS': str(self.npm_record),
            'KITTO_HOME': str(self.base / 'kitto-home'),
        }

    def run_setup(self, *args, env=None):
        return subprocess.run(['bash', str(self.checkout / 'setup.sh'), *args], env=env or self.env,
                              stdin=subprocess.DEVNULL, text=True, capture_output=True)

    def node_args(self):
        lines = self.record.read_text().splitlines()
        self.assertTrue(lines, 'fake node was not called')
        args = [line[len('arg='):] for line in lines[:-1]]
        self.assertTrue(args and args[0].endswith('dist/bin/kitto.mjs'), args)
        return args[1:]

    def test_fresh_dist_runs_without_building(self):
        result = self.run_setup('--dry-run')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.npm_record.exists(), 'a fresh dist must not trigger npm')
        self.assertEqual(self.node_args(), ['setup', '--dry-run'])

    def test_stale_dist_is_rebuilt_before_setup(self):
        older = time.time() - 60
        os.utime(self.built, (older, older))
        result = self.run_setup('--dry-run')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('build', self.npm_record.read_text())
        self.assertEqual(self.node_args(), ['setup', '--dry-run'])

    def test_help_delegates_to_kitto_setup(self):
        result = self.run_setup('--help')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.node_args(), ['setup', '--help'])

    def test_exit_code_is_propagated(self):
        result = self.run_setup('--dry-run', env={**self.env, 'KITTO_TEST_NODE_EXIT': '7'})
        self.assertEqual(result.returncode, 7, result.stdout + result.stderr)
        self.assertEqual(self.node_args(), ['setup', '--dry-run'])

    def test_no_args_delegates_to_setup(self):
        result = self.run_setup()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.node_args(), ['setup'])

    def test_options_are_passed_through(self):
        result = self.run_setup('--dry-run', '--agents', 'pi,codex')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.node_args(), ['setup', '--dry-run', '--agents', 'pi,codex'])


if __name__ == '__main__':
    unittest.main()
