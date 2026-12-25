import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '../lib/hosts.ts';
import { meetsBaseline } from '../lib/kitto.ts';
import {
  root,
  dist,
  command,
  fixture,
  good,
  readJson,
  callsOf,
  snapshot,
  withRemote,
  commitAll,
  type Fixture,
} from './helpers/kitto-fixture.ts';

interface HostCall {
  command: string;
  args: string[];
}
const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const v = env[name];
  assert.ok(v, `${name} must be set`);
  return v;
};
const hostCallsOf = (f: Fixture) => callsOf(f) as HostCall[];

function hostsTools(
  f: Fixture,
  { versions = {}, missing = [], id = 'hosts-tools' }: { versions?: Record<string, string>; missing?: string[]; id?: string } = {},
) {
  const bin = join(f.temp, id);
  mkdirSync(bin, { recursive: true });
  const versionsFile = join(bin, 'versions.json'),
    log = join(bin, 'calls.jsonl');
  writeFileSync(versionsFile, JSON.stringify(versions));
  for (const name of ['npm', 'pi', 'codex', 'dsh']) {
    if (!missing.includes(name))
      writeFileSync(
        join(bin, name),
        `#!${process.execPath}\nrequire(${JSON.stringify(join(root, 'tests/helpers/fake-hosts-tool.cjs'))});\n`,
        { mode: 0o755 },
      );
  }
  const env: NodeJS.ProcessEnv = { ...f.env, PATH: bin, HOSTS_VERSIONS: versionsFile, HOSTS_LOG: log, KITTO_OFFLINE: '1' };
  const calls = (): HostCall[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return {
    bin,
    env,
    calls,
    installs: () => calls().filter((c) => c.command === 'npm' && c.args[0] === 'install'),
    versions: () => readJson(versionsFile),
    run: (...args: string[]) => command(process.execPath, [join(dist, 'bin/kitto.mjs'), ...args], env),
  };
}

test('kitto hosts delegates to kitto upgrade --only hosts --no-reconcile and never mutates state', (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'pi,codex', '--source', f.source));
  const tools = hostsTools(f, { versions: { pi: '1.4.0', codex: '0.170.0' } });
  const home = requireEnv(f.env, 'KITTO_HOME'),
    statePath = join(home, 'state.json');
  const before = snapshot(home),
    stateBefore = readFileSync(statePath, 'utf8');

  const check = tools.run('hosts');
  good(check);
  assert.match(check.stdout, /\[hosts\] pi \(1\.4\.0\): delegated — delegated: pi update --self/);
  assert.match(check.stdout, /\[hosts\] codex \(0\.170\.0\): delegated — delegated: codex update/);
  assert.doesNotMatch(check.stdout, /Kitto baseline/);
  assert.doesNotMatch(check.stdout, /dsh/);
  assert.equal(tools.installs().length, 0);
  assert.deepEqual(snapshot(home), before);
  good(tools.run('hosts', '--check'));
  assert.equal(readFileSync(statePath, 'utf8'), stateBefore);
  assert.match(
    command(process.execPath, [join(dist, 'bin/kitto.mjs'), 'hosts'], { ...tools.env, KITTO_HOME: join(f.temp, 'unset') }).stderr,
    /not set up/,
  );

  // Explicit --version pin installs exact target and verifies
  const pinCheck = tools.run('hosts', '--host', 'codex', '--version', '0.169.5');
  good(pinCheck);
  assert.match(pinCheck.stdout, /explicit --version pin \(0\.170\.0 -> 0\.169\.5\)/);
  const pinned = tools.run('hosts', '--host', 'codex', '--version', '0.169.5', '--apply');
  good(pinned);
  assert.match(pinned.stdout, /verified codex 0\.169\.5/);
  assert.deepEqual(tools.installs(), [{ command: 'npm', args: ['install', '--global', '@openai/codex@0.169.5'] }]);
  assert.equal(readFileSync(statePath, 'utf8'), stateBefore);

  for (const [args, pat] of [
    [['hosts', '--version', '1.5.2'], /--version pins one host/],
    [['hosts', '--version', 'latest'], /exact semantic version/],
    [['hosts', '--host', 'dsh'], /Target "dsh" not found/],
    [['hosts', '--check', '--apply'], /Choose either --check or --apply/],
  ] as const) {
    const r = tools.run(...args);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, pat);
  }

  // Missing npm-managed host is installed unpinned when --apply is run
  const fd = fixture(t);
  good(fd.cli('setup', '--agents', 'dsh', '--source', fd.source));
  const dt = hostsTools(fd, { missing: ['dsh'] });
  const dshCheck = dt.run('hosts');
  good(dshCheck);
  assert.match(dshCheck.stdout, /\[hosts\] dsh: install — not installed; --apply installs via npm/);
  const dshApply = dt.run('hosts', '--apply');
  good(dshApply);
  assert.deepEqual(dt.installs(), [{ command: 'npm', args: ['install', '--global', '@deepseek-ai/dsh'] }]);
});

test('kitto hosts handles npm/version/permission/partial failures without touching Kitto state', (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'pi', '--source', f.source));
  const home = requireEnv(f.env, 'KITTO_HOME'),
    stateBefore = readFileSync(join(home, 'state.json'), 'utf8');

  const tFail = hostsTools(f, { versions: { pi: '1.4.0' }, id: 't-fail' });
  tFail.env.HOSTS_NPM_FAIL = '1';
  assert.match(tFail.run('hosts', '--host', 'pi', '--version', '1.5.2', '--apply').stderr, /exit 9/);
  assert.equal(tFail.versions().pi, '1.4.0');

  const tBroken = hostsTools(f, { versions: { pi: 'garbage' }, id: 't-broken' });
  assert.match(tBroken.run('hosts', '--apply').stderr, /Cannot read the current version/);

  const tMalformed = hostsTools(f, { versions: { pi: '1.5.2-alpha..2' }, id: 't-mal' });
  assert.match(tMalformed.run('hosts', '--version', '1.5.2-alpha..2').stderr, /exact semantic version/);
  assert.match(tMalformed.run('hosts', '--apply').stderr, /Cannot read the current version/);

  const tNoNpm = hostsTools(f, { versions: { pi: '1.4.0' }, missing: ['npm'], id: 't-nonpm' });
  assert.match(tNoNpm.run('hosts', '--host', 'pi', '--version', '1.5.2', '--apply').stderr, /npm was not found on PATH/);

  const tNoop = hostsTools(f, { versions: { pi: '1.4.0' }, id: 't-noop' });
  tNoop.env.HOSTS_NPM_NOOP = '1';
  assert.match(tNoop.run('hosts', '--host', 'pi', '--version', '1.5.2', '--apply').stderr, /Kitto wrote no state/);

  const tPerm = hostsTools(f, { versions: { pi: '1.4.0' }, id: 't-perm' });
  tPerm.env.HOSTS_NPM_PERMISSION = '1';
  const perm = tPerm.run('hosts', '--host', 'pi', '--version', '1.5.2', '--apply');
  assert.match(perm.stderr, /npm config set prefix|administrator/);
  assert.match(perm.stdout, /Summary:\n  succeeded \(0\): none\n  failed \(1\): pi/);
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), stateBefore);

  const fm = fixture(t);
  good(fm.cli('setup', '--agents', 'pi,codex', '--source', fm.source));
  const tm = hostsTools(fm, { missing: ['pi', 'codex'] });
  tm.env.HOSTS_NPM_FAIL_PACKAGE = '@openai/codex';
  const part = tm.run('hosts', '--apply');
  assert.notEqual(part.status, 0);
  assert.match(part.stdout, /Summary:\n  succeeded \(1\): pi\n  failed \(1\): codex/);
  assert.equal(tm.versions().installed['@earendil-works/pi-coding-agent'], '9.9.9');
});

test('kitto hosts leaves Desktop app-managed, does not downgrade installed hosts, and keeps update --check clean', (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'codex', '--source', f.source));
  withRemote(f);
  const tools = hostsTools(f, { versions: { pi: '1.0.0', codex: '0.169.0', dsh: '0.1.0' } });
  assert.doesNotMatch(f.cli('update', '--check').stdout, /Host CLIs/);
  good(tools.run('hosts', '--host', 'codex', '--version', '0.170.0', '--apply'));
  assert.deepEqual(
    tools.installs().map((c) => c.args[2]),
    ['@openai/codex@0.170.0'],
  );
  assert(!tools.calls().some((c) => c.command === 'pi' || c.command === 'dsh'));
  const maintainHosts = command(process.execPath, [join(requireEnv(f.env, 'KITTO_HOME'), 'runtime/bin/maintain.mjs'), 'hosts'], tools.env);
  good(maintainHosts);
  assert.match(maintainHosts.stdout, /check only; no writes/);

  const fd = fixture(t);
  mkdirSync(join(fd.source, 'config/dsh'), { recursive: true });
  writeFileSync(join(fd.source, 'config/dsh/AGENTS.md'), 'Desktop portable rules');
  commitAll(fd, 'desktop rules');
  good(fd.cli('setup', '--agents', 'dsh', '--dsh-profile', 'desktop', '--source', fd.source));
  const statePath = join(requireEnv(fd.env, 'KITTO_HOME'), 'state.json');
  writeFileSync(statePath, JSON.stringify({ ...readJson(statePath), dshProfile: 'Desktop' }, null, 2) + '\n');
  const dt = hostsTools(fd, { missing: ['dsh'] });
  assert.match(dt.run('hosts').stdout, /app-managed by DeepSeek Harness Desktop/);
  assert.match(dt.run('hosts', '--apply').stdout, /Summary:\n  succeeded \(0\): none\n  manual \(1\): dsh \(/);
  assert.match(dt.run('hosts', '--host', 'dsh', '--version', '0.2.2-rc.2', '--apply').stderr, /app-managed/);
});

test('version comparison, unpinned install verification, and capability probing without baseline gates', (t) => {
  for (const [a, b, exp] of [
    ['1.0.0-alpha-2', '1.0.0-alpha-10', 1],
    ['1.0.0-rc.1', '1.0.0-rc.2', -1],
    ['0.2.2-rc.3', '0.2.2-rc.1', 1],
    ['1.0.0', '1.0.0-rc.9', 1],
    ['1.0.0-9007199254740992', '1.0.0-9007199254740993', -1],
    ['1.0.0+first', '1.0.0+second', 0],
  ] as const)
    assert.equal(compareVersions(a, b), exp);
  assert.equal(meetsBaseline(' v1.0.0+build ', '1.0.0'), true);
  for (const bad of ['1.0', '01.0.0', '1.0.0-alpha..2', '1.0.0-01', '1.0.0+build.', '1.0.0_foo']) {
    assert.equal(compareVersions(bad, '1.0.0'), null);
    assert.equal(meetsBaseline(bad, '1.0.0'), false);
  }

  const fInstall = fixture(t);
  const tInstall = hostsTools(fInstall, { missing: ['pi', 'npm'] });
  const marker = join(tInstall.bin, 'installed');
  writeFileSync(
    join(tInstall.bin, 'pi'),
    `#!${process.execPath}\nif (!require('node:fs').existsSync(${JSON.stringify(marker)})) process.exit(1);\nconsole.log('pi 1.5.3');\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(tInstall.bin, 'npm'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));\n`,
    { mode: 0o755 },
  );
  const mod = new URL('../lib/kitto.ts', import.meta.url).href;
  const invoke = (body: string) =>
    command(
      process.execPath,
      ['--input-type=module', '-e', `import { checkSelectedHosts, installMissingHosts } from ${JSON.stringify(mod)}; ${body}`],
      tInstall.env,
    );
  good(invoke("installMissingHosts(['pi'])"));
  assert.equal(readFileSync(marker, 'utf8'), 'install --global @earendil-works/pi-coding-agent');
  good(invoke("checkSelectedHosts(['pi'], false)"));

  // Older version does not emit baseline warning; capability probe drives plugin registration
  const fOld = fixture(t);
  fOld.env.FAKE_HOST_VERSIONS = JSON.stringify({ codex: '0.167.1' });
  const oldRes = fOld.cli('setup', '--agents', 'pi,codex', '--source', fOld.source);
  good(oldRes);
  assert.doesNotMatch(oldRes.stderr, /older than the tested baseline/);
  assert(hostCallsOf(fOld).some((c) => c.command === 'codex' && c.args[0] === 'plugin' && c.args.includes('add')));

  const fNoHelp = fixture(t);
  fNoHelp.env.FAKE_HOST_NO_HELP = 'codex';
  const noHelp = fNoHelp.cli('setup', '--agents', 'pi,codex', '--source', fNoHelp.source);
  good(noHelp);
  assert.match(noHelp.stderr, /no plugin subcommand/);
  assert(!hostCallsOf(fNoHelp).some((c) => c.command === 'codex' && c.args[0] === 'plugin' && !c.args.includes('--help')));
});
