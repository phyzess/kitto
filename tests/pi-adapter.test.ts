import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDependencies } from '../lib/dependencies.ts';
import { piAdapter, type PiAdapterOptions, type PiCommand } from '../lib/pi-adapter.ts';
import {
  composeAgents,
  exportMcp,
  extractAgents,
  mergeMcp,
  mergeSettings,
  readList,
  recordSettings,
  sanitizeSettings,
} from '../lib/pi-settings.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (p: string) => readFileSync(p, 'utf8');
const readJson = (p: string) => JSON.parse(read(p));
const put = (p: string, data: unknown) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, JSON.stringify(data));
  return p;
};
const boundary = '<!-- kitto:host-addendum -->';
const exitedPid = () => spawnSync(process.execPath, ['-e', '']).pid;

interface RunResult {
  output: string;
  error: Error | null;
}
interface PiFixture {
  base: string;
  repo: string;
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  installLog: string;
  pi: string;
  agents: string;
  local: string;
  machine: string;
  shared: string;
  owned?: ReturnType<typeof recordSettings>;
  run(command: PiCommand, extra?: Partial<PiAdapterOptions>): RunResult;
  ok(command: PiCommand, extra?: Partial<PiAdapterOptions>): RunResult;
  snapshot(): Record<string, string | null>;
}

function fixture(t: TestContext): PiFixture {
  const base = mkdtempSync(join(tmpdir(), 'kitto-adapter-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo with ' quote"),
    home = join(base, 'home'),
    bin = join(base, 'bin');
  mkdirSync(join(repo, 'skills'), { recursive: true });
  mkdirSync(home);
  mkdirSync(bin);
  cpSync(join(root, 'config'), join(repo, 'config'), { recursive: true, filter: (p: string) => !p.includes('/config/pi/local') });
  const installLog = join(base, 'installs.log');
  writeFileSync(
    join(bin, 'pi'),
    `#!${process.execPath}\nconst fs = require('node:fs');\nif (process.argv[2] === 'list') { if (fs.existsSync(${JSON.stringify(installLog)})) process.stdout.write(fs.readFileSync(${JSON.stringify(installLog)})); process.exit(0); }\nif (process.argv[2] === 'install') { fs.appendFileSync(${JSON.stringify(installLog)}, process.argv[3] + '\\n'); process.exit(Number(process.env.FAKE_PI_INSTALL_EXIT || 0)); }\n`,
    { mode: 0o755 },
  );
  const env = { ...process.env, HOME: home, SHELL: '/bin/sh', PATH: `${bin}:${process.env.PATH}` };
  const f: PiFixture = {
    base,
    repo,
    home,
    bin,
    env,
    installLog,
    pi: join(home, '.pi/agent'),
    agents: join(home, '.agents'),
    local: join(repo, 'config/pi/local'),
    machine: join(home, '.pi/agent/settings.json'),
    shared: join(repo, 'config/pi/settings.json'),
    run: (command, extra = {}) => {
      const lines: string[] = [],
        log = console.log,
        prevPath = process.env.PATH;
      console.log = (...args: unknown[]) => lines.push(args.join(' '));
      process.env.PATH = f.env.PATH;
      let error: Error | null = null;
      try {
        piAdapter(command, { source: repo, piHome: f.pi, agentsHome: f.agents, home, env: f.env, ...extra });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      } finally {
        console.log = log;
        process.env.PATH = prevPath;
      }
      return { output: lines.join('\n'), error };
    },
    ok: (command, extra) => {
      const r = f.run(command, extra);
      assert.equal(r.error, null, r.output + (r.error?.message ?? ''));
      return r;
    },
    snapshot: () =>
      Object.fromEntries(
        readdirSync(base, { recursive: true, encoding: 'utf8' }).map((n) => {
          const p = join(base, n);
          return [relative(base, p), statSync(p).isFile() ? readFileSync(p).toString('latin1') : null];
        }),
      ),
  };
  return f;
}

const merge = (f: PiFixture) => {
  mergeSettings(f.shared, f.machine, f.local, f.machine, { previous: f.owned ?? [] });
  f.owned = recordSettings(f.shared, f.machine, f.local);
};
const lockWith = (f: PiFixture, pid?: number) => {
  const lock = join(f.local, '.sync-lock');
  mkdirSync(lock, { recursive: true });
  if (pid !== undefined) writeFileSync(join(lock, 'pid'), `${pid}\n`);
  return lock;
};
const lockOutput = (r: RunResult) => `${r.output}\n${r.error?.message ?? ''}`;

test('preview/status do not write, clean preview creates nothing, and missing shared layer fails', (t: TestContext) => {
  const f1 = fixture(t);
  put(f1.machine, { packages: ['npm:personal'] });
  const b1 = f1.snapshot();
  f1.ok('status');
  f1.ok('pull', { dryRun: true });
  assert.deepEqual(f1.snapshot(), b1);

  const f2 = fixture(t);
  const b2 = f2.snapshot();
  f2.ok('pull', { dryRun: true });
  assert.deepEqual(f2.snapshot(), b2);
  assert.equal(existsSync(f2.installLog), false);

  const f3 = fixture(t);
  rmSync(join(f3.repo, 'config/instructions/common.md'));
  const r = f3.run('pull');
  assert.match(r.error?.message ?? '', /missing shared instructions/);
  assert.equal(existsSync(join(f3.pi, 'AGENTS.md')), false);
  assert.equal(existsSync(join(f3.local, '.sync-lock')), false);
});

test('Pi AGENTS pull/push composes, exports addendum, accepts BOM/CRLF, and rejects invalid pushes', (t: TestContext) => {
  const f = fixture(t);
  f.ok('pull');
  const common = read(join(f.repo, 'config/instructions/common.md')).trim();
  const addendum = read(join(f.repo, 'config/pi/AGENTS.md')).trim();
  const deployed = read(join(f.pi, 'AGENTS.md'));
  assert(
    deployed.startsWith(`<!-- kitto:begin -->\n${common}`) && deployed.includes(addendum) && deployed.endsWith('<!-- kitto:end -->\n'),
  );
  assert.equal(deployed.split(boundary).length - 1, 1);
  assert.equal(statSync(join(f.pi, 'AGENTS.md')).mode & 0o777, 0o600);

  // User content outside managed block survives pull, reports clean in status, and is excluded from push
  const machine = join(f.pi, 'AGENTS.md');
  writeFileSync(machine, `User prefix rule\n\n${deployed}\nUser suffix rule\n`);
  assert.match(f.ok('status').output, /=(?:\u001b\[0m)?\s+AGENTS\.md/);
  f.ok('pull');
  assert.match(read(machine), /^User prefix rule\n\n<!-- kitto:begin -->[\s\S]*<!-- kitto:end -->\n\nUser suffix rule\n$/);

  writeFileSync(machine, read(machine).replace('## Pi 专属补充', '## Pi 专属补充（预览）'));
  const snapBefore = f.snapshot();
  assert.match(f.ok('push', { dryRun: true }).output, /\[dry-run\] cp -f/);
  assert.deepEqual(f.snapshot(), snapBefore);

  writeFileSync(machine, `\uFEFF${read(machine).replace('（预览）', '（本机修改）').replaceAll('\n', '\r\n')}`);
  f.ok('push');
  const exported = read(join(f.repo, 'config/pi/AGENTS.md'));
  assert(
    exported.includes('（本机修改）') &&
      !exported.includes('# 共享工作规则') &&
      !exported.includes('User prefix rule') &&
      !exported.includes('User suffix rule') &&
      !exported.includes('\r'),
  );

  writeFileSync(
    join(f.repo, 'config/instructions/common.md'),
    `${read(join(f.repo, 'config/instructions/common.md'))}\n- new shared rule marker\n`,
  );
  f.ok('pull');
  assert.equal(read(machine).split('new shared rule marker').length - 1, 1);

  const refusals: Array<[string, (fx: PiFixture) => void, RegExp, boolean?]> = [
    ['no-prefix', (fx) => writeFileSync(join(fx.pi, 'AGENTS.md'), '# legacy\n'), /host-specific section/],
    [
      'truncated-line',
      (fx) => {
        const p = join(fx.repo, 'config/instructions/common.md');
        writeFileSync(p, `${read(p).trimEnd().split('\n').slice(0, -1).join('\n')}\n`);
      },
      /shared rules differ/,
      true,
    ],
    [
      'truncated-section',
      (fx) => {
        const p = join(fx.repo, 'config/instructions/common.md');
        const txt = read(p);
        writeFileSync(p, `${txt.slice(0, txt.indexOf('\n## 会话开始\n'))}\n`);
      },
      /shared rules differ/,
      true,
    ],
    [
      'no-boundary',
      (fx) =>
        writeFileSync(
          join(fx.pi, 'AGENTS.md'),
          `${read(join(fx.repo, 'config/instructions/common.md')).trim()}\n\n${read(join(fx.repo, 'config/pi/AGENTS.md')).trim()}\n`,
        ),
      /host-specific section/,
    ],
  ];
  for (const [label, mutate, pat, touchSettings] of refusals) {
    const fx = fixture(t);
    fx.ok('pull');
    mutate(fx);
    if (touchSettings) put(fx.machine, { ...readJson(fx.machine), theme: 'light' });
    const sBefore = read(fx.shared),
      aBefore = read(join(fx.repo, 'config/pi/AGENTS.md'));
    const res = fx.run('push');
    assert.match(res.error?.message ?? '', pat, label);
    assert.equal(read(fx.shared), sBefore, label);
    assert.equal(read(join(fx.repo, 'config/pi/AGENTS.md')), aBefore, label);
    assert.equal(existsSync(join(fx.local, '.sync-lock')), false, label);
  }

  const { base } = fixture(t);
  const c = join(base, 'c.md'),
    a = join(base, 'a.md'),
    out = join(base, 'out.md'),
    ext = join(base, 'ext.md');
  writeFileSync(c, '\uFEFF# Shared\r\n\r\n- one\r\n');
  writeFileSync(a, '## Host\r\n\r\n- two\r\n');
  composeAgents(c, a, out);
  assert.equal(read(out), `# Shared\n\n- one\n\n${boundary}\n\n## Host\n\n- two\n`);
  assert.match(extractAgents(out, c, ext), /exported/);
  assert.equal(read(ext), '## Host\n\n- two\n');
  writeFileSync(out, '# not composed\n');
  assert.throws(() => extractAgents(out, c, ext), /no .* boundary/);
  writeFileSync(out, `# Shared\n\n- one\n\n${boundary}\n\n${boundary}\n\n## Host\n`);
  assert.throws(() => extractAgents(out, c, ext), /more than one/);
  writeFileSync(a, `${boundary}\n`);
  assert.throws(() => composeAgents(c, a, out), /reserved shared\/host boundary/);
});

test('settings, packages, MCP merge/export, env file, and subagent isolation work cleanly', (t: TestContext) => {
  const f = fixture(t);
  const sharedPkgs = readJson(f.shared).packages;
  put(f.machine, { packages: [] });
  const recorded: unknown[] = [];
  f.ok('pull', { dryRun: true, onPackages: (s) => recorded.push(s) });
  assert.deepEqual<unknown[]>(recorded, []);
  f.ok('pull', { onPackages: (s) => recorded.push(s) });
  assert.deepEqual(recorded, [sharedPkgs]);
  assert.equal(existsSync(join(f.local, 'managed-packages.json')), false);
  assert.equal(statSync(join(f.home, '.pi-agent-env')).mode & 0o777, 0o600);
  const deployed = readJson(f.machine);
  assert.deepEqual(deployed.subagents?.agentOverrides?.worker?.extensions, []);
  assert.deepEqual(deployed.subagents?.agentOverrides?.delegate?.extensions, []);

  put(f.shared, { packages: [] });
  put(f.machine, { packages: ['npm:old-shared', 'npm:personal'] });
  f.ok('pull', { ownedPackages: ['npm:old-shared'] });
  assert.deepEqual(readJson(f.machine).packages, ['npm:personal']);

  const f2 = fixture(t);
  const objEntry = { source: 'npm:object-form', extensions: ['a'] };
  put(f2.shared, { packages: [objEntry, 'npm:shared'] });
  put(f2.machine, { packages: ['npm:shared', 'npm:personal'], runtimeKey: 'keep', lastChangelogVersion: 'x' });
  merge(f2);
  assert.deepEqual(readJson(f2.machine).packages, [objEntry, 'npm:shared', 'npm:personal']);
  assert.equal(readJson(f2.machine).runtimeKey, 'keep');
  put(f2.shared, { packages: [] });
  merge(f2);
  assert.deepEqual(readJson(f2.machine).packages, ['npm:personal']);
  put(f2.machine, { packages: ['npm:personal', 'npm:later'] });
  merge(f2);
  assert.deepEqual(readJson(f2.machine).packages, ['npm:personal', 'npm:later']);

  mkdirSync(f2.local, { recursive: true });
  writeFileSync(join(f2.local, 'packages.txt'), '# comment\ngit:example/repo#v1.2.3\n');
  assert.deepEqual(readList(join(f2.local, 'packages.txt')), ['git:example/repo#v1.2.3']);

  put(f2.shared, { defaultModel: 'shared', nested: { a: 1, b: 2 }, theme: 'dark' });
  put(join(f2.local, 'settings.json'), { defaultModel: 'local', nested: { a: 99 }, secret: 'x' });
  put(f2.machine, {
    defaultModel: 'local',
    nested: { a: 99, b: 3 },
    secret: 'x',
    theme: 'light',
    apiKey: 'sk-nope',
    lastChangelogVersion: 'r',
  });
  const expSet = join(f2.base, 'export.json');
  sanitizeSettings(f2.machine, f2.shared, f2.local, expSet);
  const resSet = readJson(expSet);
  assert.deepEqual(resSet, { defaultModel: 'shared', nested: { a: 1, b: 3 }, packages: [], theme: 'light' });

  const b = f2.base;
  const repoMcp = put(join(b, 'repo.json'), { mcpServers: { x: { command: 'new', args: ['new'] } } });
  const machMcp = put(join(b, 'mach.json'), {
    other: true,
    mcpServers: { x: { command: 'old', enabled: false }, personal: { command: 'mine', args: ['sk-this-should-not-travel'] } },
  });
  const platMcp = put(join(b, 'plat.json'), { mcpServers: { only: { command: 'mac' } } });
  const locMcp = put(join(b, 'loc.json'), { mcpServers: { x: { command: 'local', enabled: true } } });
  const outMcp = join(b, 'out.json');
  mergeMcp(repoMcp, platMcp, '', machMcp, outMcp);
  assert.deepEqual(readJson(outMcp).mcpServers.x, { command: 'new', args: ['new'], enabled: false });
  assert('only' in readJson(outMcp).mcpServers && 'personal' in readJson(outMcp).mcpServers && readJson(outMcp).other === true);
  mergeMcp(repoMcp, '', locMcp, machMcp, outMcp);
  assert.equal(readJson(outMcp).mcpServers.x.enabled, true);
  const expMcp = join(b, 'exp-mcp.json');
  exportMcp(repoMcp, outMcp, platMcp, locMcp, '', expMcp);
  assert.deepEqual(readJson(expMcp), { mcpServers: { x: { command: 'new', args: ['new'] } } });
  const badMcp = put(join(b, 'bad.json'), { mcpServers: { bad: { command: 'x', args: ['sk-this-should-not-travel'] } } });
  assert.throws(() => exportMcp(badMcp, badMcp, '', '', '', join(b, 'nope.json')), /literal secret/);

  // hostOverrides is stripped from live Pi mcp.json on mergeMcp and preserved from repo on exportMcp
  const ovRepo = put(join(b, 'ov-repo.json'), {
    mcpServers: {
      serena: {
        command: 'serena',
        args: ['start-mcp-server', '--context=agent'],
        requireExecutable: true,
        hostOverrides: { claude: { args: ['start-mcp-server', '--context=claude-code'] } },
      },
    },
  });
  const ovLive = join(b, 'ov-live.json');
  const ovExp = join(b, 'ov-exp.json');
  mergeMcp(ovRepo, '', '', ovLive, ovLive, { hasExecutable: (bin) => bin === 'serena' });
  assert.deepEqual(readJson(ovLive).mcpServers.serena, { command: 'serena', args: ['start-mcp-server', '--context=agent'] });
  exportMcp(ovRepo, ovLive, '', '', '', ovExp);
  assert.deepEqual(readJson(ovExp).mcpServers.serena.hostOverrides, { claude: { args: ['start-mcp-server', '--context=claude-code'] } });
  assert.equal(readJson(ovExp).mcpServers.serena.requireExecutable, true);
  // Missing executable auto-disables in live Pi mcp.json while stripping requireExecutable
  mergeMcp(ovRepo, '', '', ovLive, ovLive, { hasExecutable: () => false });
  assert.deepEqual(readJson(ovLive).mcpServers.serena, {
    command: 'serena',
    args: ['start-mcp-server', '--context=agent'],
    enabled: false,
  });

  const fEnv = fixture(t);
  writeFileSync(join(fEnv.home, '.pi-agent-env'), 'SYNTHETIC_TOKEN=keep-me\n');
  fEnv.ok('pull');
  const snap = fEnv.snapshot();
  fEnv.ok('pull');
  assert.equal(read(join(fEnv.home, '.pi-agent-env')), 'SYNTHETIC_TOKEN=keep-me\n');
  assert.deepEqual(fEnv.snapshot(), snap);
  mkdirSync(join(fEnv.agents, 'skills/third-party'), { recursive: true });
  writeFileSync(join(fEnv.agents, 'skills/third-party/SKILL.md'), 'third-party');
  fEnv.ok('push');
  assert.equal(existsSync(join(fEnv.repo, 'skills/third-party')), false);
});

test('locking, install failure cleanup, package skip, and mise version check', async (t: TestContext) => {
  const f1 = fixture(t);
  const l1 = lockWith(f1);
  assert(f1.run('pull').error && existsSync(l1) && !existsSync(f1.machine));

  const f2 = fixture(t);
  lockWith(f2, 1);
  assert.match(lockOutput(f2.run('pull')), /仍在运行/);
  assert.doesNotMatch(lockOutput(f2.run('pull')), /rm -rf/);

  const f3 = fixture(t);
  lockWith(f3, exitedPid());
  assert.match(lockOutput(f3.run('pull', { isAlive: () => true })), /仍在运行/);
  assert.match(lockOutput(f3.run('pull')), /已退出/);
  const unver = f3.run('pull', { isAlive: () => undefined });
  assert.match(lockOutput(unver), /无法确认/);
  assert.doesNotMatch(lockOutput(unver), /--break-lock|rm -rf/);

  const f4 = fixture(t),
    seen: string[] = [],
    dry: string[] = [];
  f4.ok('pull', { onLock: (l) => seen.push(read(join(l, 'pid')).trim()), onUnlock: (l) => seen.push(l) });
  assert.equal(seen[0], String(process.pid));
  assert.equal(existsSync(join(f4.local, '.sync-lock')), false);
  f4.ok('pull', { dryRun: true, onLock: (l) => dry.push(l) });
  assert.deepEqual(dry, []);

  const f5 = fixture(t);
  f5.env.FAKE_PI_INSTALL_EXIT = '7';
  assert(f5.run('pull').error && !existsSync(f5.machine) && !existsSync(join(f5.local, '.sync-lock')));

  const f6 = fixture(t);
  mkdirSync(f6.local, { recursive: true });
  writeFileSync(join(f6.local, 'packages.skip.txt'), 'npm:@plannotator/pi-extension\nhttps://github.com/ayghri/i-have-adhd\n');
  const res = f6.ok('pull');
  assert.doesNotMatch(res.output, /pi install (npm:@plannotator\/pi-extension|git:github\.com\/ayghri\/i-have-adhd)/);
  assert(
    !readJson(f6.machine).packages.some((e: string | { source?: string }) =>
      /plannotator|i-have-adhd/.test(typeof e === 'string' ? e : (e.source ?? '')),
    ),
  );

  const f7 = fixture(t);
  writeFileSync(join(f7.bin, 'mise'), `#!${process.execPath}\nif (process.argv[2] === 'current') console.log('0.0.1');\n`, { mode: 0o755 });
  const prev = process.env.PATH,
    log = console.log,
    lines: string[] = [];
  process.env.PATH = f7.env.PATH;
  console.log = (...a: unknown[]) => lines.push(a.join(' '));
  try {
    await installDependencies({ schema: 2, source: f7.repo, piHome: f7.pi, agents: ['pi'] }, false);
  } finally {
    console.log = log;
    process.env.PATH = prev;
  }
  assert(lines.some((l) => l.includes('mise use -g npm:dap-mcp-server')));
  assert(!lines.some((l) => l.includes('@null')));
});

test('packageKey deduplication supersedes pinned specs, prunes local packages.txt, and matches pi list', (t: TestContext) => {
  const f = fixture(t);
  put(f.shared, {
    packages: ['npm:@plannotator/pi-extension', 'git:github.com/ayghri/i-have-adhd'],
  });
  put(f.machine, {
    packages: [
      'npm:@plannotator/pi-extension@0.29.0',
      'git:github.com/ayghri/i-have-adhd@1ecea1993b7fce257ffbd686c070948b5e07eda6',
      'npm:personal-ext@2.0.0',
    ],
  });
  mkdirSync(f.local, { recursive: true });
  writeFileSync(
    join(f.local, 'packages.txt'),
    '# stale pinned duplicate + older machine-only pin\nnpm:@plannotator/pi-extension@0.29.0\nnpm:personal-ext@1.0.0\n',
  );

  mergeSettings(f.shared, f.machine, f.local, f.machine, { previous: ['npm:@plannotator/pi-extension@0.29.0'] });
  recordSettings(f.shared, f.machine, f.local);

  assert.deepEqual(readJson(f.machine).packages, [
    'npm:@plannotator/pi-extension',
    'git:github.com/ayghri/i-have-adhd',
    'npm:personal-ext@2.0.0',
  ]);
  assert.deepEqual(readList(join(f.local, 'packages.txt')), ['npm:personal-ext@2.0.0']);

  // Externally upgraded pinned version on disk is not duplicated or exported as a new upstream addition
  put(f.machine, {
    packages: ['npm:@plannotator/pi-extension@0.29.53', 'git:github.com/ayghri/i-have-adhd@deadbeef', 'npm:personal-ext@2.0.0'],
  });
  const exported = join(f.base, 'exported-settings.json');
  sanitizeSettings(f.machine, f.shared, f.local, exported);
  assert.deepEqual(readJson(exported).packages, ['npm:@plannotator/pi-extension', 'git:github.com/ayghri/i-have-adhd']);

  // stepPackages matches pinned entries reported by `pi list` against unpinned repo specs via packageKey
  writeFileSync(
    f.installLog,
    'User packages:\n  npm:@plannotator/pi-extension@0.29.53\n  git:github.com/ayghri/i-have-adhd@1ecea1993b7fce257ffbd686c070948b5e07eda6\n',
  );
  const beforeLog = read(f.installLog);
  const res = f.ok('pull', { verbose: true });
  assert.equal(read(f.installLog), beforeLog);
  assert.doesNotMatch(res.output, /pi install (npm:@plannotator\/pi-extension|git:github\.com\/ayghri\/i-have-adhd)/);
});
