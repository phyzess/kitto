import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';
import {
  applyCodexMcp,
  defaultCodexRun,
  planCodexMcp,
  removeCodexMcp,
  sourceServers,
  sourceTransport,
  transportHash,
} from '../lib/codex-mcp.ts';
import type { CodexRunOptions, McpOperation, SourceServer } from '../lib/codex-mcp.ts';
import { list, markPending, type HeldOwnershipEntry } from '../lib/ownership.ts';
import type { State } from '../types/kitto.d.ts';

const supported = (s: SourceServer | undefined) => {
  assert.ok(s && s.skip === undefined);
  return s;
};
const skipOf = (s: SourceServer | undefined): string => {
  assert.ok(s?.skip);
  return s.skip;
};
const reasonOf = (op: McpOperation | undefined): string => {
  assert.ok(op?.reason);
  return op.reason;
};
const transportOf = (op: McpOperation | undefined) => {
  assert.ok(op && (op.action === 'add' || op.action === 'update'));
  return op.transport;
};
const confirmedOf = (state: State) =>
  Object.fromEntries(
    list(state, 'mcp', 'codex').flatMap((e) => {
      const h = e.status === 'owned' ? e.hash : e.previous;
      return h === undefined ? [] : [[e.name, h]];
    }),
  );
const pendingOf = (state: State) => Object.fromEntries(list(state, 'mcp', 'codex', 'pending').map((e) => [e.name, e.hash]));
const good = (r: SpawnSyncReturns<string>) => assert.equal(r.status, 0, r.stdout + r.stderr);

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const fakeAgent = join(root, 'tests/helpers/fake-agent.cjs');

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'kitto-codex-mcp-'));
  t.onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, 'bin'),
    codexHome = join(temp, 'codex'),
    source = join(temp, 'source'),
    kittoHome = join(temp, 'kitto');
  for (const dir of [bin, codexHome, join(source, 'config/pi'), join(source, 'config/instructions')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(source, 'config/instructions/common.md'), '# Shared\n');
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgent)});\n`, { mode: 0o755 });
  const log = join(temp, 'calls.jsonl'),
    stateFile = join(codexHome, '_fake-codex.json');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(temp, 'home'),
    KITTO_HOME: kittoHome,
    CODEX_HOME: codexHome,
    FAKE_CODEX_STATE: stateFile,
    CALL_LOG: log,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const run = (args: string[], options: CodexRunOptions = {}) => {
    const r = spawnSync('codex', args, { env, encoding: 'utf8', timeout: 15_000, ...options });
    if (r.error || r.status !== 0) throw new Error(r.error?.message || r.stderr?.trim() || `codex exited ${r.status}`);
    return r.stdout.trim();
  };
  const codexState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { mcpServers: {} });
  const saveCodex = (data: unknown) => {
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(stateFile, JSON.stringify(data));
  };
  const writeSource = (servers: Record<string, unknown>) =>
    writeFileSync(join(source, 'config/pi/mcp.json'), JSON.stringify({ mcpServers: servers }));
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const mcpCalls = (action: string) => calls().filter((c) => c.command === 'codex' && c.args[0] === 'mcp' && c.args[1] === action);
  const state = (owned: Record<string, string> = {}): State => ({
    source,
    codexHome,
    agents: ['codex'],
    schema: 2,
    owned: {
      mcp: {
        codex: Object.fromEntries(Object.entries(owned).map(([n, hash]): [string, HeldOwnershipEntry] => [n, { hash, status: 'owned' }])),
      },
    },
  });
  const plan = async (current: State, customRun = run) => {
    const lines: string[] = [];
    const operations = await planCodexMcp(current, {
      run: customRun,
      env,
      home: codexHome,
      platform: 'linux',
      log: (l: unknown) => lines.push(String(l)),
    });
    return { operations, lines };
  };
  const apply = async (current: State, overrides: { run?: typeof run; save?: () => Promise<void> } = {}) => {
    const warnings: string[] = [];
    const operations = await applyCodexMcp(current, {
      run: overrides.run ?? run,
      env,
      home: codexHome,
      platform: 'linux',
      save: overrides.save ?? (async () => writeFileSync(join(temp, 'state.json'), JSON.stringify(current))),
      warn: (l: unknown) => warnings.push(String(l)),
    });
    return { operations, warnings };
  };
  const initSource = () => {
    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.email', 'test@example.invalid'],
      ['config', 'user.name', 'Kitto test'],
      ['add', '.'],
      ['commit', '-m', 'fixture'],
    ]) {
      good(spawnSync('git', ['-C', source, ...args], { env, encoding: 'utf8', timeout: 15_000 }));
    }
  };
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [join(dist, 'bin/kitto.mjs'), ...args], { env, encoding: 'utf8', cwd: root, timeout: 60_000 });
  const maintain = (...args: string[]) =>
    spawnSync(process.execPath, [join(kittoHome, 'runtime/bin/maintain.mjs'), ...args], {
      env,
      encoding: 'utf8',
      cwd: root,
      timeout: 60_000,
    });
  return {
    temp,
    bin,
    codexHome,
    source,
    env,
    kittoHome,
    run,
    codexState,
    saveCodex,
    writeSource,
    calls,
    mcpCalls,
    state,
    plan,
    apply,
    initSource,
    cli,
    maintain,
  };
}

test('source servers merge platform overlay and skip unsupported fields', async (t) => {
  const f = fixture(t);
  f.writeSource({
    plain: { command: 'npx', args: ['-y', 'demo'] },
    http: { url: 'https://example.invalid/mcp' },
    withEnv: { command: 'node', args: ['server.mjs'], env: { TOKEN: '${TOKEN}' } },
    withHeaders: { url: 'https://example.invalid/headers', headers: { Authorization: 'Bearer x' } },
    withEnvHeaders: { url: 'https://example.invalid/env', env_http_headers: { 'X-Token': 'TOKEN' } },
    withTemplate: { command: '${BIN}', args: [] },
    withCwd: { command: 'node', args: [], cwd: '/tmp' },
    withOauth: { url: 'https://example.invalid/oauth', oauth: { clientId: 'x' } },
    withTools: { command: 'node', args: [], tools: ['read'] },
    'dot.name': { command: 'dot-mcp', args: [] },
    disabled: { command: 'off', args: [], enabled: false },
    _hidden: { command: 'hidden' },
    'bad name': { command: 'bad' },
  });
  mkdirSync(join(f.source, 'config/pi/platform/linux'), { recursive: true });
  writeFileSync(
    join(f.source, 'config/pi/platform/linux/mcp.json'),
    JSON.stringify({
      mcpServers: {
        plain: { args: ['-y', 'demo@2'] },
        http: { enabled: false },
        platformOnly: { url: 'https://example.invalid/platform' },
      },
    }),
  );
  const byName = new Map((await sourceServers(f.source, 'linux')).map((s) => [s.name, s]));
  assert.deepEqual(supported(byName.get('plain')).transport, { type: 'stdio', command: 'npx', args: ['-y', 'demo@2'] });
  assert.equal(supported(byName.get('plain')).hash, transportHash(supported(byName.get('plain')).transport));
  assert.deepEqual(supported(byName.get('platformOnly')).transport, { type: 'http', url: 'https://example.invalid/platform' });
  assert.deepEqual(supported(byName.get('dot.name')).transport, { type: 'stdio', command: 'dot-mcp', args: [] });
  for (const hidden of ['http', 'disabled', '_hidden']) assert.equal(byName.has(hidden), false, hidden);
  for (const name of ['withEnv', 'withHeaders', 'withEnvHeaders', 'withTemplate', 'withCwd', 'withOauth', 'withTools']) {
    assert.match(skipOf(byName.get(name)), /not synced in v1|credential template|not supported by codex mcp add/, name);
  }
  assert.match(skipOf(byName.get('bad name')), /name contains characters/);
  assert.deepEqual(sourceTransport({ command: 'npx', args: [] }), { transport: { type: 'stdio', command: 'npx', args: [] } });

  // hostOverrides applies per-host args and strips hostOverrides from resolved entries
  f.writeSource({
    serena: {
      command: 'serena',
      args: ['start-mcp-server', '--context=agent', '--project-from-cwd'],
      hostOverrides: {
        claude: { args: ['start-mcp-server', '--context=claude-code', '--project-from-cwd'] },
        codex: { args: ['start-mcp-server', '--context=codex', '--project-from-cwd'] },
      },
    },
  });
  const codexSerena = (await sourceServers(f.source, 'darwin', { host: 'codex' })).find((s) => s.name === 'serena');
  const claudeSerena = (await sourceServers(f.source, 'darwin', { host: 'claude' })).find((s) => s.name === 'serena');
  const agySerena = (await sourceServers(f.source, 'darwin', { host: 'agy' })).find((s) => s.name === 'serena');
  assert.deepEqual(supported(codexSerena).transport, {
    type: 'stdio',
    command: 'serena',
    args: ['start-mcp-server', '--context=codex', '--project-from-cwd'],
  });
  assert.deepEqual(supported(claudeSerena).transport, {
    type: 'stdio',
    command: 'serena',
    args: ['start-mcp-server', '--context=claude-code', '--project-from-cwd'],
  });
  assert.deepEqual(supported(agySerena).transport, {
    type: 'stdio',
    command: 'serena',
    args: ['start-mcp-server', '--context=agent', '--project-from-cwd'],
  });
});

test('add, idempotent re-sync, update, dotted names, missing CODEX_HOME, and scratch preview', async (t) => {
  const f = fixture(t);
  rmSync(f.codexHome, { recursive: true, force: true });
  f.writeSource({
    alpha: { command: 'alpha-mcp', args: ['serve'] },
    remote: { url: 'https://example.invalid/mcp' },
    'dot.name': { command: 'dot-mcp', args: [] },
  });
  const state = f.state();
  const first = await f.plan(state);
  assert.deepEqual(first.operations.map((o) => `${o.action}:${o.name}`).sort(), ['add:alpha', 'add:dot.name', 'add:remote']);
  assert.match(first.lines.join('\n'), /mcp add: alpha \(codex\)/);
  assert.equal(existsSync(f.codexHome), false);

  await f.apply(state);
  assert.deepEqual(f.codexState().mcpServers.alpha.transport, { type: 'stdio', command: 'alpha-mcp', args: ['serve'] });
  assert.equal(f.codexState().mcpServers.remote.transport.url, 'https://example.invalid/mcp');
  assert.equal(confirmedOf(state).alpha, transportHash({ type: 'stdio', command: 'alpha-mcp', args: ['serve'] }));
  assert.equal(confirmedOf(state)['dot.name'], transportHash({ type: 'stdio', command: 'dot-mcp', args: [] }));
  const before = JSON.stringify(f.codexState().mcpServers);
  assert.deepEqual(
    (await f.plan(state)).operations.map((o) => o.action),
    ['same', 'same', 'same'],
  );
  await f.apply(state);
  assert.equal(f.mcpCalls('add').length, 3);
  assert.equal(JSON.stringify(f.codexState().mcpServers), before);

  f.writeSource({
    alpha: { command: 'alpha-v2-mcp', args: ['serve', '--new'] },
    remote: { url: 'https://example.invalid/mcp' },
    'dot.name': { command: 'dot-mcp', args: [] },
  });
  assert.equal((await f.plan(state)).operations.find((o) => o.name === 'alpha')?.action, 'update');
  await f.apply(state);
  assert.deepEqual(f.codexState().mcpServers.alpha.transport, { type: 'stdio', command: 'alpha-v2-mcp', args: ['serve', '--new'] });
  assert.equal((await f.plan(state)).operations.find((o) => o.name === 'alpha')?.action, 'same');

  const scratch = fixture(t);
  scratch.writeSource({ alpha: { command: 'alpha-mcp', args: [] } });
  writeFileSync(join(scratch.codexHome, 'config.toml'), '[mcp_servers.alpha]\ncommand = "alpha-mcp"\n');
  const seen: string[] = [];
  const ops = await planCodexMcp(scratch.state(), {
    run: (args, opts = {}) => {
      seen.push(opts.env?.CODEX_HOME ?? '');
      if (args[1] === 'list') return '[]';
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
    env: { ...scratch.env },
    home: scratch.codexHome,
    platform: 'linux',
    log: () => {},
  });
  assert.equal(ops[0].action, 'add');
  assert(seen.length > 0 && seen.every((h) => h !== scratch.codexHome && h.startsWith(tmpdir())));
  assert.equal(existsSync(seen[0]), false);
  assert.deepEqual(readdirSync(scratch.codexHome), ['config.toml']);
});

test('pending ownership adopts interrupted writes, verification failures, and timeouts safely', async (t) => {
  const hash = transportHash({ type: 'stdio', command: 'alpha-mcp', args: ['serve'] });

  const f1 = fixture(t);
  f1.writeSource({ alpha: { command: 'alpha-mcp', args: ['serve'] } });
  const s1 = f1.state(),
    p1 = join(f1.temp, 'state.json');
  let saves = 0;
  await assert.rejects(
    f1.apply(s1, {
      save: async () => {
        if (++saves === 2) throw new Error('simulated state write failure');
        writeFileSync(p1, JSON.stringify(s1));
      },
    }),
    /simulated state write failure/,
  );
  const r1 = JSON.parse(readFileSync(p1, 'utf8'));
  assert.equal(pendingOf(r1).alpha, hash);
  assert.equal((await f1.plan(r1)).operations[0].action, 'adopt');
  const adds1 = f1.mcpCalls('add').length;
  await f1.apply(r1);
  assert.equal(f1.mcpCalls('add').length, adds1);
  assert.equal(confirmedOf(r1).alpha, hash);
  assert.deepEqual(pendingOf(r1), {});

  const f2 = fixture(t);
  f2.writeSource({ alpha: { command: 'alpha-mcp', args: ['serve'] } });
  const s2 = f2.state(),
    p2 = join(f2.temp, 'state.json');
  let failList = false;
  await assert.rejects(
    f2.apply(s2, {
      save: async () => writeFileSync(p2, JSON.stringify(s2)),
      run: (args, opts) => {
        if (args[1] === 'add') {
          const out = f2.run(args, opts);
          failList = true;
          return out;
        }
        if (failList && args[1] === 'list') {
          failList = false;
          throw new Error('simulated list failure');
        }
        return f2.run(args, opts);
      },
    }),
    /simulated list failure/,
  );
  const r2 = JSON.parse(readFileSync(p2, 'utf8'));
  assert.equal((await f2.plan(r2)).operations[0].action, 'adopt');
  await f2.apply(r2);
  assert.equal(confirmedOf(r2).alpha, hash);

  const f3 = fixture(t);
  f3.writeSource({ alpha: { command: 'alpha-mcp', args: [] } });
  const s3 = f3.state(),
    p3 = join(f3.temp, 'state.json');
  let saves3 = 0;
  await assert.rejects(
    f3.apply(s3, {
      save: async () => {
        if (++saves3 === 2) throw new Error('fail');
        writeFileSync(p3, JSON.stringify(s3));
      },
    }),
    /fail/,
  );
  const r3 = JSON.parse(readFileSync(p3, 'utf8'));
  f3.writeSource({});
  assert((await f3.plan(r3)).operations.some((o) => o.action === 'remove' && o.name === 'alpha'));
  await f3.apply(r3);
  assert.equal(f3.codexState().mcpServers.alpha, undefined);
  for (const [name, live] of [
    ['beta', {}],
    ['gamma', { gamma: { transport: { type: 'stdio', command: 'user-gamma', args: [] } } }],
  ] as const) {
    const s = f3.state();
    markPending(s, 'mcp', 'codex', name, transportHash({ type: 'stdio', command: `${name}-mcp`, args: [] }));
    f3.saveCodex({ mcpServers: live });
    assert.equal((await f3.plan(s)).operations[0].action, 'forgetPending');
    await f3.apply(s);
    assert.deepEqual(pendingOf(s), {});
  }

  const f4 = fixture(t);
  f4.writeSource({ remote: { url: 'https://example.invalid/mcp' } });
  const s4 = f4.state();
  const { warnings } = await f4.apply(s4, {
    run: (args, opts) => {
      if (args[1] === 'add') {
        f4.run(args, opts);
        throw new Error(`codex mcp add ${args[2]} timed out after 30000ms`);
      }
      return f4.run(args, opts);
    },
  });
  assert.equal(confirmedOf(s4).remote, transportHash({ type: 'http', url: 'https://example.invalid/mcp' }));
  assert.match(warnings.join('\n'), /adopted[\s\S]*codex mcp login remote/);

  const f5 = fixture(t);
  f5.writeSource({ remote: { url: 'https://example.invalid/mcp' } });
  const s5 = f5.state();
  await assert.rejects(
    f5.apply(s5, {
      run: (args, opts) => {
        if (args[1] === 'add') throw new Error('codex mcp add timed out');
        return f5.run(args, opts);
      },
    }),
    /timed out/,
  );
  assert.equal(f5.codexState().mcpServers.remote, undefined);
  assert(pendingOf(s5).remote);

  const f6 = fixture(t);
  f6.writeSource({ remote: { url: 'https://target.example/mcp' } });
  const s6 = f6.state();
  await assert.rejects(
    f6.apply(s6, {
      run: (args, opts) => {
        if (args[1] === 'add') {
          const alt = [...args];
          alt[alt.length - 1] = 'https://user.example/mcp';
          f6.run(alt, opts);
          throw new Error('simulated timeout');
        }
        return f6.run(args, opts);
      },
    }),
    /simulated timeout/,
  );
  assert.equal((await f6.plan(s6)).operations[0].action, 'conflict');
  await f6.apply(s6);
  assert.equal(f6.codexState().mcpServers.remote.transport.url, 'https://user.example/mcp');
  assert.deepEqual(pendingOf(s6), {});

  const f7 = fixture(t);
  f7.writeSource({ alpha: { command: 'alpha-mcp', args: [] } });
  await assert.rejects(
    f7.apply(f7.state(), {
      save: async () => {
        throw new Error('disk full');
      },
    }),
    /disk full/,
  );
  assert.equal(f7.mcpCalls('add').length, 0);
});

test('ownership conflicts, external edits, removals, partial apply, and removeCodexMcp preserve user servers', async (t) => {
  const f = fixture(t);
  f.writeSource({ alpha: { command: 'alpha-mcp', args: [] } });
  const state = f.state();
  await f.apply(state);
  f.saveCodex({ mcpServers: {} });
  assert.equal((await f.plan(state)).operations[0].action, 'add');
  f.writeSource({});
  assert.equal((await f.plan(state)).operations[0].action, 'forget');
  await f.apply(state);
  assert.deepEqual(confirmedOf(state), {});
  f.writeSource({ alpha: { command: 'alpha-mcp', args: [] } });
  f.saveCodex({ mcpServers: { alpha: { transport: { type: 'stdio', command: 'user-alpha-mcp', args: [] } } } });
  assert.equal((await f.plan(state)).operations[0].action, 'conflict');
  await f.apply(state);
  assert.deepEqual(confirmedOf(state), {});

  for (const mutation of ['transport', 'settings'] as const) {
    const fm = fixture(t);
    fm.writeSource({ alpha: { command: 'kitto-mcp', args: ['serve'] } });
    const sm = fm.state();
    await fm.apply(sm);
    const data = fm.codexState();
    if (mutation === 'transport') data.mcpServers.alpha.transport.command = 'user-mcp';
    else data.mcpServers.alpha.enabled_tools = ['read'];
    fm.saveCodex(data);
    assert.equal((await fm.plan(sm)).operations[0].action, 'conflict');
    assert.match((await fm.apply(sm)).warnings.join('\n'), /preserved/);
    const remPreview = await removeCodexMcp(sm, { run: fm.run, env: fm.env, home: fm.codexHome, log: () => {}, warn: () => {} });
    assert.equal(remPreview.operations[0].action, 'conflict');
    await removeCodexMcp(sm, {
      apply: true,
      run: fm.run,
      env: fm.env,
      home: fm.codexHome,
      save: async () => {},
      log: () => {},
      warn: () => {},
    });
    assert(fm.codexState().mcpServers.alpha);
  }

  const fr = fixture(t);
  fr.writeSource({ alpha: { command: 'alpha-mcp', args: [] }, beta: { command: 'beta-mcp', args: [] } });
  const sr = fr.state();
  await fr.apply(sr);
  const data = fr.codexState();
  data.mcpServers.alpha.transport.command = 'edited-mcp';
  data.mcpServers.personal = { transport: { type: 'stdio', command: 'personal-mcp', args: [] } };
  fr.saveCodex(data);
  fr.writeSource({});
  const actions = new Map((await fr.plan(sr)).operations.map((o) => [o.name, o.action]));
  assert.deepEqual([actions.get('alpha'), actions.get('beta'), actions.has('personal')], ['conflict', 'remove', false]);
  await fr.apply(sr);
  assert.equal(fr.codexState().mcpServers.beta, undefined);
  assert.equal(fr.codexState().mcpServers.alpha.transport.command, 'edited-mcp');
  assert(fr.codexState().mcpServers.personal);

  const fp = fixture(t);
  fp.writeSource({ alpha: { command: 'alpha-mcp', args: [] }, beta: { command: 'beta-mcp', args: [] } });
  const sp = fp.state();
  fp.env.FAKE_MCP_FAIL_ADD = 'beta';
  await assert.rejects(fp.apply(sp), /simulated MCP add failure/);
  assert.deepEqual(Object.keys(confirmedOf(sp)), ['alpha']);
  delete fp.env.FAKE_MCP_FAIL_ADD;
  await fp.apply(sp);
  assert.deepEqual(Object.keys(fp.codexState().mcpServers).sort(), ['alpha', 'beta']);
  assert.equal(fp.mcpCalls('add').filter((c) => c.args[2] === 'alpha').length, 1);
});

test('credentials, bearer tokens, private opt-in, and argv redaction work end to end', async (t) => {
  const f = fixture(t);
  f.writeSource({ api: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } } });
  const state = f.state();
  assert.deepEqual(transportOf((await f.plan(state)).operations[0]), {
    type: 'http',
    url: 'https://example.invalid/mcp',
    bearerTokenEnvVar: 'API_TOKEN',
  });
  await f.apply(state);
  assert.deepEqual(f.mcpCalls('add')[0].args, [
    'mcp',
    'add',
    'api',
    '--url',
    'https://example.invalid/mcp',
    '--bearer-token-env-var',
    'API_TOKEN',
  ]);
  assert(!JSON.stringify(f.calls()).includes('Bearer'));
  assert.equal((await f.plan(state)).operations[0].action, 'same');

  const fSkip = fixture(t);
  const token = `ghp_${'c'.repeat(30)}`;
  fSkip.writeSource({
    otherHeader: { url: 'https://example.invalid/other', headers: { 'X-Api-Key': '${API_KEY}' } },
    bearerWithoutScheme: { url: 'https://example.invalid/bare', headers: { Authorization: '${AUTH}' } },
    stdioEnv: { command: 'node', env: { TOKEN: '${TOKEN}' } },
    stdioHeaders: { command: 'node', headers: { Authorization: 'Bearer ${TOKEN}' } },
    leaky: { command: 'npx', args: [`--token=${token}`] },
    userinfo: { url: 'https://user:pass@example.invalid/mcp' },
    query: { url: 'https://example.invalid/mcp?access_token=abcd' },
    sigQuery: { url: 'https://example.invalid/mcp?sig=abcd' },
    authQuery: { url: 'https://example.invalid/mcp?auth=abcd' },
    apikeyQuery: { url: 'https://example.invalid/mcp?apikey=abcd' },
    flag: { command: 'npx', args: ['--api-key', 'abcd'] },
    flagToken: { command: 'npx', args: ['--token', 'abcd'] },
    assign: { command: 'npx', args: ['TOKEN=abcd'] },
    header: { command: 'npx', args: ['--header', 'Authorization: Bearer abcd'] },
    headerSeparate: { command: 'npx', args: ['-H', 'X-Key: abcd'] },
    headerInline: { command: 'npx', args: ['--header=X-Key: abcd'] },
    headerSafe: { command: 'npx', args: ['-H', 'Accept: application/json'] },
    safe: { url: 'https://example.invalid/mcp?tenant=acme' },
  });
  const sSkip = fSkip.state();
  const { operations } = await fSkip.plan(sSkip);
  const byName = new Map(operations.map((o) => [o.name, o]));
  for (const [name, pat] of [
    ['otherHeader', /only Authorization: Bearer \$\{VAR\}/],
    ['stdioEnv', /codex mcp add --env would store a literal/],
    ['leaky', /contains a literal secret \(GitHub token\) at args\[0\]/],
    ['userinfo', /userinfo credentials/],
    ['query', /credential-like query parameter/],
    ['sigQuery', /credential-like query parameter/],
    ['authQuery', /credential-like query parameter/],
    ['apikeyQuery', /credential-like query parameter/],
    ['flag', /args\[1\] looks like a literal credential/],
    ['flagToken', /args\[1\] looks like a literal credential/],
    ['assign', /args\[0\] looks like a literal credential/],
    ['header', /args\[1\] looks like a sensitive header/],
    ['headerSeparate', /args\[1\] looks like a sensitive header/],
    ['headerInline', /args\[0\] looks like a sensitive header/],
  ] as const) {
    assert.equal(byName.get(name)?.action, 'skip', name);
    assert.match(reasonOf(byName.get(name)), pat, name);
  }
  assert(
    !JSON.stringify(operations).includes(token) &&
      !JSON.stringify(operations).includes('abcd') &&
      !JSON.stringify(operations).includes('user:pass'),
  );
  await fSkip.apply(sSkip);
  assert.deepEqual(
    fSkip
      .mcpCalls('add')
      .map((c) => c.args[2])
      .sort(),
    ['headerSafe', 'safe'],
  );

  const fPriv = fixture(t);
  fPriv.writeSource({ plain: { command: 'plain-mcp' } });
  writeFileSync(
    join(fPriv.source, 'config/pi/mcp.private.json'),
    JSON.stringify({
      mcpServers: { privateApi: { url: 'https://private.invalid/mcp', headers: { Authorization: 'Bearer ${PRIVATE_TOKEN}' } } },
    }),
  );
  mkdirSync(join(fPriv.source, 'config/pi/local'), { recursive: true });
  writeFileSync(join(fPriv.source, 'config/pi/local/mcp.json'), JSON.stringify({ mcpServers: { localServer: { command: 'local-mcp' } } }));
  const sPriv = fPriv.state();
  assert.deepEqual(
    (await fPriv.plan(sPriv)).operations.map((o) => `${o.action}:${o.name}`),
    ['add:plain'],
  );
  sPriv.includePrivate = true;
  await fPriv.apply(sPriv);
  assert.equal(fPriv.codexState().mcpServers.privateApi.transport.bearer_token_env_var, 'PRIVATE_TOKEN');
  sPriv.includePrivate = false;
  await fPriv.apply(sPriv);
  assert.deepEqual(Object.keys(fPriv.codexState().mcpServers), ['plain']);

  const failTemp = mkdtempSync(join(tmpdir(), 'kitto-codex-failure-'));
  t.onTestFinished(() => rmSync(failTemp, { recursive: true, force: true }));
  mkdirSync(join(failTemp, 'bin'));
  writeFileSync(join(failTemp, 'bin/codex'), `#!${process.execPath}\nprocess.exit(9)\n`, { mode: 0o755 });
  assert.throws(
    () =>
      defaultCodexRun(['mcp', 'add', 'secret-server-name', '--url', 'https://user:pass@example.invalid/mcp'], {
        env: { ...process.env, HOME: failTemp, CODEX_HOME: join(failTemp, 'codex'), PATH: `${join(failTemp, 'bin')}:${process.env.PATH}` },
      }),
    (err: unknown) => err instanceof Error && /codex mcp add failed/.test(err.message) && !/secret-server-name|user:pass/.test(err.message),
  );
});

test('CLI setup, --include-private, scratch probes, missing MCP source, and maintain remove', (t) => {
  const f = fixture(t);
  f.saveCodex({ mcpServers: { personal: { transport: { type: 'stdio', command: 'personal-mcp', args: [] } } } });
  f.writeSource({ alpha: { command: 'alpha-mcp', args: ['serve'] }, personal: { command: 'kitto-personal', args: [] } });
  writeFileSync(
    join(f.source, 'config/pi/mcp.private.json'),
    JSON.stringify({
      mcpServers: { privateApi: { url: 'https://private.invalid/mcp', headers: { Authorization: 'Bearer ${PRIVATE_TOKEN}' } } },
    }),
  );
  f.initSource();
  const marker = join(f.codexHome, 'invocations.log');
  writeFileSync(
    join(f.bin, 'codex'),
    `#!${process.execPath}\nconst fs = require('node:fs'), path = require('node:path');\nif (process.env.CODEX_HOME) { fs.mkdirSync(process.env.CODEX_HOME, { recursive: true }); fs.appendFileSync(path.join(process.env.CODEX_HOME, 'invocations.log'), 'x'); }\nrequire(${JSON.stringify(fakeAgent)});\n`,
    { mode: 0o755 },
  );

  const preview = f.cli('setup', '--agents', 'codex', '--source', f.source, '--dry-run');
  good(preview);
  assert.match(preview.stdout, /mcp add: alpha \(codex\)[\s\S]*mcp conflict: personal \(codex\)/);
  assert.equal(existsSync(join(f.kittoHome, 'state.json')), false);
  assert.equal(existsSync(marker), false);

  good(f.cli('setup', '--agents', 'codex', '--source', f.source, '--include-private'));
  const readState = () => JSON.parse(readFileSync(join(f.kittoHome, 'state.json'), 'utf8'));
  assert.equal(readState().includePrivate, true);
  assert(f.codexState().mcpServers.alpha && f.codexState().mcpServers.privateApi);
  assert.equal(f.codexState().mcpServers.personal.transport.command, 'personal-mcp');

  rmSync(marker, { force: true });
  good(f.maintain('status'));
  assert.equal(existsSync(marker), false);

  const adds = f.mcpCalls('add').length;
  good(f.cli('setup'));
  assert.equal(readState().includePrivate, true);
  assert.equal(f.mcpCalls('add').length, adds);

  good(f.cli('setup', '--no-include-private'));
  assert.equal(readState().includePrivate, false);
  assert.equal(f.codexState().mcpServers.privateApi, undefined);

  const prevRem = f.maintain('remove');
  good(prevRem);
  assert.match(prevRem.stdout, /mcp remove: alpha \(codex\)/);
  assert(f.codexState().mcpServers.alpha);
  good(f.maintain('remove', '--apply'));
  assert.equal(f.codexState().mcpServers.alpha, undefined);
  assert(f.codexState().mcpServers.personal);
  assert.equal(readState().detached, true);

  const fMissing = fixture(t);
  writeFileSync(join(fMissing.source, 'config/pi/AGENTS.md'), 'No MCP source here.');
  fMissing.initSource();
  const res = fMissing.cli('setup', '--agents', 'codex', '--source', fMissing.source);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /MCP sync requires a readable Pi MCP source/);
  assert.equal(existsSync(join(fMissing.kittoHome, 'state.json')), false);
});

test('legacy unowned pinned npx MCP entries in codex migrate cleanly while custom servers stay preserved', async (t) => {
  const f = fixture(t);
  f.writeSource({
    context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
    codegraph: { command: 'codegraph', args: ['serve', '--mcp'] },
    custom: { command: 'npx', args: ['-y', 'custom-mcp'] },
  });
  f.run(['mcp', 'add', 'context7', '--', 'npx', '-y', '@upstash/context7-mcp@4.7.3']);
  f.run(['mcp', 'add', 'codegraph', '--', 'codegraph', 'serve', '--mcp']);
  f.run(['mcp', 'add', 'custom', '--', 'my-custom-bin']);
  // Empty ownership ledger (legacy install)
  const state = f.state();
  const plan = await f.plan(state);
  assert.deepEqual(
    plan.operations.map((o) => `${o.action}:${o.name}`),
    ['update:context7', 'adopt:codegraph', 'conflict:custom'],
  );
  await f.apply(state);
  assert.deepEqual(f.codexState().mcpServers.context7.transport, {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
  });
  assert.equal(f.codexState().mcpServers.custom.transport.command, 'my-custom-bin');
  assert.equal((await f.plan(state)).operations.find((o) => o.name === 'context7')?.action, 'same');
  assert.equal((await f.plan(state)).operations.find((o) => o.name === 'codegraph')?.action, 'same');
});

test('defaultCodexRun and planCodexMcp survive project mise.toml shims and mise-activated sibling Node PATH', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-codex-mise-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const realBase = join(base, 'real'),
    temp = join(base, 'link');
  mkdirSync(realBase);
  symlinkSync(realBase, temp);

  const home = join(temp, 'home'),
    project = join(temp, 'project'),
    shims = join(temp, 'shims'),
    codexHome = join(temp, 'codex'),
    source = join(temp, 'source');
  for (const dir of [home, project, shims, codexHome, join(source, 'config/pi')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, 'mise.toml'), '[tools]\nnode = "24.15.0"\n');
  writeFileSync(join(source, 'config/pi/mcp.json'), JSON.stringify({ mcpServers: { alpha: { command: 'alpha-mcp', args: [] } } }));

  // Case 1: mise shim fails whenever cwd contains mise.toml or transient MISE_* vars are present
  const shimLog = join(temp, 'shim.log');
  writeFileSync(
    join(shims, 'codex'),
    `#!/bin/sh
if [ -f "$PWD/mise.toml" ] || [ -n "$MISE_NODE_VERSION" ] || [ -n "$__MISE_DIFF" ]; then
  echo "mise ERROR codex is not provided by the active node@24.15.0 (set by $PWD/mise.toml)" >&2
  exit 1
fi
printf '%s\\n' "$PWD" > ${JSON.stringify(shimLog)}
echo '[]'
`,
    { mode: 0o755 },
  );
  const previousCwd = process.cwd();
  try {
    process.chdir(project);
    const out = defaultCodexRun(['mcp', 'list', '--json'], {
      env: {
        HOME: home,
        PATH: `${shims}:/usr/bin:/bin`,
        CODEX_HOME: codexHome,
        MISE_NODE_VERSION: '24.15.0',
        __MISE_DIFF: 'project-diff',
      },
    });
    assert.equal(out, '[]');
    assert.ok(sameLocation(readFileSync(shimLog, 'utf8').trim(), home));
  } finally {
    process.chdir(previousCwd);
  }

  // Case 2: mise activate replaced node@26/bin with node@24.15.0/bin (no codex in 24.15.0, codex in 26)
  const installs = join(temp, 'installs/node'),
    node24Bin = join(installs, '24.15.0/bin'),
    node26Bin = join(installs, '26.15.1/bin');
  mkdirSync(node24Bin, { recursive: true });
  mkdirSync(node26Bin, { recursive: true });
  symlinkSync('./26.15.1', join(installs, '26'));
  writeFileSync(join(node24Bin, 'node'), '#!/bin/sh\necho v24.15.0\n', { mode: 0o755 });
  writeFileSync(join(node26Bin, 'node'), '#!/bin/sh\necho v26.15.1\n', { mode: 0o755 });
  writeFileSync(join(node26Bin, 'codex'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  const toolNode26 = join(installs, '26/bin/node');

  const savedPath = process.env.PATH;
  const savedHome = process.env.HOME;
  const savedMiseNode = process.env.MISE_NODE_VERSION;
  try {
    process.env.PATH = `${node24Bin}:/usr/bin:/bin`;
    process.env.HOME = home;
    process.env.MISE_NODE_VERSION = '24.15.0';
    const state: State = {
      schema: 2,
      source,
      codexHome,
      agents: ['codex'],
      toolNode: { path: toolNode26, version: '26.15.1', source: 'mise' },
    };
    const ops = await planCodexMcp(state, { platform: 'linux', log: () => {} });
    assert.deepEqual(
      ops.map((op) => `${op.action}:${op.name}`),
      ['add:alpha'],
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedMiseNode === undefined) delete process.env.MISE_NODE_VERSION;
    else process.env.MISE_NODE_VERSION = savedMiseNode;
  }
});
