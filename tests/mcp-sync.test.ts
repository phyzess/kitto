import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dshExecutable, loadDshYaml } from '../lib/dsh-native.ts';
import { dshMcpNames } from '../lib/parity.ts';
import * as localYaml from 'yaml';
import { get, list } from '../lib/ownership.ts';
import { loadMergedPiMcpServers } from '../lib/mcp-common.ts';
import { dshMcpRows, piMcpServers, removeDshMcp, syncDshMcp } from '../lib/mcp-sync.ts';
import type { State } from '../types/kitto.d.ts';

type Json = Record<string, any>;
interface YamlModule {
  parseDocument(text: string): { errors: unknown[]; toJS(): Json[] };
  stringify(value: unknown, options?: { lineWidth?: number }): string;
}

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const makeState = (overrides: Partial<State>): State => ({ schema: 2, source: '', agents: [], ...overrides });
const read = (path: string) => readFile(path, 'utf8');
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const executable = await dshExecutable().catch(() => null);
const loadedYaml: YamlModule | null = executable ? await loadDshYaml(executable).catch(() => null) : null;
const yaml = loadedYaml as YamlModule;
const nativeDsh = Boolean(executable && loadedYaml);

test('native DSH yaml is available when the CI job requires it', { skip: !process.env.KITTO_REQUIRE_NATIVE_DSH }, () => {
  assert.equal(nativeDsh, true, 'native DSH and its bundled yaml module must be available');
});

async function temporary(t: TestContext, prefix = 'kitto-mcp-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

async function sourceFixture(
  t: TestContext,
  servers: Record<string, unknown>,
  overlays: { linux?: Record<string, unknown>; macos?: Record<string, unknown> } = {},
) {
  const source = await temporary(t, 'kitto-mcp-source-');
  await writeJson(join(source, 'config/pi/mcp.json'), { mcpServers: servers });
  if (overlays.linux !== undefined) await writeJson(join(source, 'config/pi/platform/linux/mcp.json'), { mcpServers: overlays.linux });
  if (overlays.macos !== undefined) await writeJson(join(source, 'config/pi/platform/macos/mcp.json'), { mcpServers: overlays.macos });
  return source;
}

async function patchFixture(t: TestContext, servers: Record<string, unknown>, initial?: string) {
  const source = await sourceFixture(t, servers);
  const dshHome = await temporary(t, 'kitto-mcp-dsh-');
  const path = join(dshHome, 'cordis.patch.yml');
  if (initial !== undefined) await writeFile(path, initial);
  return { source, dshHome, path };
}

const conflictRow = (serverName: string) => ({
  insert: [
    { id: `mcp-${serverName}`, name: '@deepseek-ai/dsh-mcp-client', config: { serverName, transport: 'stdio', command: serverName } },
  ],
});

const kittoConfigs = (text: string, mod: YamlModule): Map<string, Json> =>
  new Map(
    mod
      .parseDocument(text)
      .toJS()
      .flatMap((item) => item.insert ?? [])
      .filter((row: Json) => row.id?.startsWith('kitto-mcp-'))
      .map((row: Json): [string, Json] => [row.config.serverName, row.config]),
  );

const configOf = (configs: Map<string, Json>, name: string): Json => {
  const config = configs.get(name);
  assert.ok(config);
  return config;
};

const ownedHash = (state: State, name: string): string => {
  const entry = get(state, 'mcp', 'dsh', name);
  assert.ok(entry?.hash);
  return entry.hash;
};

const nativeEnv = (home: string, dshHome: string, kittoHome?: string) => ({
  ...process.env,
  HOME: home,
  ...(kittoHome ? { KITTO_HOME: kittoHome } : {}),
  DSH_HOME: dshHome,
  DSH_AGENTS_HOME: join(home, '.agents'),
  DSH_TELEMETRY_DISABLED: '1',
  PATH: `${dirname(executable!)}${delimiter}${process.env.PATH}`,
});

const nativeStateJson = (home: string, source: string, dshHome: string) =>
  JSON.stringify(
    {
      schema: 1,
      ready: true,
      detached: false,
      removing: false,
      removedAgents: [],
      source,
      agents: ['dsh'],
      dshProfile: 'web',
      agentsHome: join(home, '.agents'),
      piHome: join(home, '.pi'),
      codexHome: join(home, '.codex'),
      dshHome,
      version: '0.2.1',
    },
    null,
    2,
  ) + '\n';

test('Pi MCP source applies the platform overlay and reads private/local files only when opted in', async (t: TestContext) => {
  const source = await sourceFixture(
    t,
    {
      _comment: 'not a server',
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'], directTools: true, lifecycle: 'lazy' },
      codegraph: { command: 'codegraph', args: ['serve', '--mcp'], lifecycle: 'lazy' },
      api: { type: 'http', url: 'https://example.test/mcp', toolExposure: 'auto' },
      plain: { command: 'plain' },
      envServer: { command: 'env-server', env: { TOKEN: '${TOKEN}' } },
      headerServer: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
      'bad/name': { command: 'bad' },
    },
    {
      linux: { codegraph: { enabled: false } },
      macos: { codegraph: { enabled: false }, 'computer-use': { command: 'npx', args: ['computer-use'] } },
    },
  );
  await writeJson(join(source, 'config/pi/mcp.private.json'), { mcpServers: { gitlab: { url: 'https://example.test/mcp' } } });
  await writeJson(join(source, 'config/pi/local/mcp.json'), { mcpServers: { localOnly: { command: 'local' } } });

  const linux = await piMcpServers(source, 'linux');
  assert.deepEqual(
    linux.servers.map((s) => s.name),
    ['context7', 'api', 'plain', 'envServer', 'headerServer'],
  );
  assert.deepEqual(linux.servers[0], { name: 'context7', transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'] });
  assert.deepEqual(linux.servers[1], { name: 'api', transport: 'streamable-http', url: 'https://example.test/mcp' });
  assert.deepEqual(linux.servers[3], {
    name: 'envServer',
    transport: 'stdio',
    command: 'env-server',
    args: [],
    env: { TOKEN: '${credential:TOKEN}' },
    expandTemplates: true,
  });
  assert.deepEqual(linux.servers[4], {
    name: 'headerServer',
    transport: 'streamable-http',
    url: 'https://example.test/mcp',
    headers: { Authorization: 'Bearer ${credential:TOKEN}' },
    expandTemplates: true,
  });
  assert(linux.skipped.some((item) => item.name === 'bad/name'));
  assert(!linux.servers.some((s) => ['gitlab', 'localOnly', 'codegraph'].includes(s.name)));
  assert.deepEqual(
    (await piMcpServers(source, 'linux', { includePrivate: true })).servers.map((s) => s.name),
    ['context7', 'api', 'plain', 'envServer', 'headerServer', 'localOnly', 'gitlab'],
  );
  assert.deepEqual(
    (await piMcpServers(source, 'darwin')).servers.map((s) => s.name),
    ['context7', 'api', 'plain', 'envServer', 'headerServer', 'computer-use'],
  );
});

test('DSH rows use kitto ids, DSH transport names and credential templates', () => {
  const rows = dshMcpRows([
    { name: 'context7', transport: 'stdio', command: 'npx', args: ['-y', 'context7'] },
    { name: 'api', transport: 'streamable-http', url: 'https://example.test/mcp' },
    { name: 'env', transport: 'stdio', command: 'env-mcp', args: [], env: { TOKEN: '${credential:TOKEN}' }, expandTemplates: true },
    {
      name: 'headers',
      transport: 'streamable-http',
      url: 'https://example.test/headers',
      headers: { Authorization: 'Bearer ${credential:AUTH}' },
      expandTemplates: true,
    },
  ]);
  assert.deepEqual(rows, [
    {
      id: 'kitto-mcp-context7',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'context7', transport: 'stdio', command: 'npx', args: ['-y', 'context7'] },
    },
    {
      id: 'kitto-mcp-api',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'api', transport: 'streamable-http', url: 'https://example.test/mcp' },
    },
    {
      id: 'kitto-mcp-env',
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: 'env',
        transport: 'stdio',
        command: 'env-mcp',
        args: [],
        env: { TOKEN: '${credential:TOKEN}' },
        expandTemplates: true,
      },
    },
    {
      id: 'kitto-mcp-headers',
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: 'headers',
        transport: 'streamable-http',
        url: 'https://example.test/headers',
        headers: { Authorization: 'Bearer ${credential:AUTH}' },
        expandTemplates: true,
      },
    },
  ]);
});

test('reference env/headers become DSH credential templates; literal values are skipped', { skip: !loadedYaml }, async (t: TestContext) => {
  const literalToken = `ghp_${'a'.repeat(30)}`;
  const openAiToken = `sk-${'b'.repeat(30)}`;
  const rejected: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      'literalEnv',
      { command: 'literal-env', env: { TOKEN: 'plain-literal' } },
      /env\.TOKEN is a literal value; only \$\{VAR\} references are synced/,
    ],
    ['partialEnv', { command: 'partial-env', env: { TOKEN: 'prefix-${TOKEN}' } }, /env\.TOKEN is not a whole \$\{VAR\} reference/],
    [
      'literalBearer',
      { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer short-token' } },
      /headers\.Authorization is not a credential reference/,
    ],
    [
      'secretHeader',
      { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: `Bearer ${literalToken}` } },
      /contains a literal secret \(GitHub token\) at headers\.Authorization/,
    ],
    ['secretArgs', { command: 'npx', args: [`--token=${openAiToken}`] }, /contains a literal secret \(openai-style key\) at args\[0\]/],
    [
      'partialHeader',
      { type: 'http', url: 'https://example.test/mcp', headers: { 'X-Api-Key': 'prefix-${KEY}' } },
      /headers\.X-Api-Key is not a whole \$\{VAR\} reference/,
    ],
    ['urlTemplate', { type: 'http', url: 'https://example.test/${TENANT}/mcp' }, /url contains a credential template/],
    [
      'urlUserinfo',
      { type: 'http', url: 'https://user:pass@example.test/mcp' },
      /url contains userinfo credentials; only env\/headers references are synced/,
    ],
    ['urlQueryToken', { type: 'http', url: 'https://example.test/mcp?access_token=abcd' }, /url has a credential-like query parameter/],
    ['urlQueryKey', { type: 'http', url: 'https://example.test/mcp?api-key=abcd' }, /url has a credential-like query parameter/],
    ['cmdFlag', { command: 'npx', args: ['--api-key', 'abcd'] }, /args\[1\] looks like a literal credential/],
    ['cmdAssign', { command: 'npx', args: ['TOKEN=abcd'] }, /args\[0\] looks like a literal credential/],
    ['cmdHeader', { command: 'npx', args: ['--header', 'Authorization: Bearer abcd'] }, /args\[1\] looks like a sensitive header/],
  ];
  const servers: Record<string, unknown> = {
    envServer: { command: 'env-server', env: { TOKEN: '${TOKEN}', OTHER: '${OTHER_KEY}' } },
    bearerServer: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
    headerServer: { type: 'http', url: 'https://example.test/mcp', headers: { 'X-Api-Key': '${API_KEY}' } },
    urlQuerySafe: { type: 'http', url: 'https://example.test/mcp?tenant=acme' },
    ...Object.fromEntries(rejected.map(([name, cfg]) => [name, cfg])),
  };
  const { source, dshHome, path } = await patchFixture(t, servers);
  const warnings: string[] = [];
  assert.equal((await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: (l: unknown) => warnings.push(String(l)) })).changed, true);
  const configs = kittoConfigs(await read(path), yaml);
  assert.deepEqual(configOf(configs, 'envServer').env, { TOKEN: '${credential:TOKEN}', OTHER: '${credential:OTHER_KEY}' });
  assert.deepEqual(configOf(configs, 'bearerServer').headers, { Authorization: 'Bearer ${credential:TOKEN}' });
  assert.deepEqual(configOf(configs, 'headerServer').headers, { 'X-Api-Key': '${credential:API_KEY}' });
  for (const name of ['envServer', 'bearerServer', 'headerServer']) assert.equal(configOf(configs, name).expandTemplates, true);
  assert.equal(configOf(configs, 'urlQuerySafe').url, 'https://example.test/mcp?tenant=acme');
  const joined = warnings.join('\n');
  for (const [name, , pattern] of rejected) {
    assert.equal(configs.has(name), false, name);
    assert.match(joined, new RegExp(`skipped ${name} \\(${pattern.source}`), name);
  }
  assert.doesNotMatch(joined, /plain-literal|short-token|ghp_|sk-|user:pass|abcd/);
  assert.equal((await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: () => {} })).changed, false);
});

test('sensitive query keys and header flags are refused without values', { skip: !loadedYaml }, async (t: TestContext) => {
  const queryKeys = [
    'sig',
    'signature',
    'auth',
    'apikey',
    'api_key',
    'access_token',
    'refresh_token',
    'credential',
    'token',
    'key',
    'secret',
    'password',
  ];
  const argChecks: Array<[string, string[], RegExp]> = [
    ['headerSeparate', ['-H', 'X-Key: abcd'], /args\[1\] looks like a sensitive header/],
    ['headerInline', ['--header=X-Key: abcd'], /args\[0\] looks like a sensitive header/],
    ['headerNameThenValue', ['--header', 'X-Key', 'abcd'], /args\[1\] looks like a sensitive header/],
    ['headerInlineNameThenValue', ['--header=X-Key', 'abcd'], /args\[0\] looks like a sensitive header/],
    ['headerValue', ['-H', 'X-Custom: some-long-unbroken-value-1234'], /args\[1\] looks like a credential header value/],
    ['flagToken', ['--token', 'abcd'], /args\[1\] looks like a literal credential/],
    ['flagSecret', ['--secret=abcd'], /args\[0\] looks like a literal credential/],
  ];
  const servers: Record<string, unknown> = {
    ...Object.fromEntries(queryKeys.map((k) => [`query_${k}`, { type: 'http', url: `https://example.test/mcp?${k}=abcd` }])),
    safeQuery: { type: 'http', url: 'https://example.test/mcp?tenant=acme&monkey=1&author=me&design=plain&signal=ok' },
    headerSafe: { command: 'npx', args: ['-H', 'Accept: application/json'] },
    ...Object.fromEntries(argChecks.map(([name, args]) => [name, { command: 'npx', args }])),
  };
  const { source, dshHome, path } = await patchFixture(t, servers);
  const warnings: string[] = [];
  await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: (l: unknown) => warnings.push(String(l)) });
  const configs = kittoConfigs(await read(path), yaml);
  assert.deepEqual([...configs.keys()], ['safeQuery', 'headerSafe']);
  assert.equal(configOf(configs, 'safeQuery').url, 'https://example.test/mcp?tenant=acme&monkey=1&author=me&design=plain&signal=ok');
  const joined = warnings.join('\n');
  for (const k of queryKeys) assert.match(joined, new RegExp(`skipped query_${k} \\(url has a credential-like query parameter`), k);
  for (const [name, , pat] of argChecks) assert.match(joined, new RegExp(`skipped ${name} \\(${pat.source}`), name);
  assert.doesNotMatch(joined, /abcd/);
});

test('private and local MCP sources are opt-in for DSH sync', { skip: !loadedYaml }, async (t: TestContext) => {
  const { source, dshHome, path } = await patchFixture(t, { context7: { command: 'npx' }, shared: { command: 'shared', args: ['base'] } });
  await writeJson(join(source, 'config/pi/local/mcp.json'), {
    mcpServers: { shared: { args: ['local'] }, localOnly: { command: 'local', env: { LOCAL_TOKEN: '${LOCAL_TOKEN}' } } },
  });
  await writeJson(join(source, 'config/pi/mcp.private.json'), {
    mcpServers: { privateApi: { type: 'http', url: 'https://private.test/mcp', headers: { Authorization: 'Bearer ${PRIVATE_TOKEN}' } } },
  });

  await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: () => {} });
  let configs = kittoConfigs(await read(path), yaml);
  assert.deepEqual([...configs.keys()], ['context7', 'shared']);
  assert.deepEqual(configOf(configs, 'shared').args, ['base']);

  assert.equal((await syncDshMcp(makeState({ source, dshHome, includePrivate: true }), { yaml, warn: () => {} })).changed, true);
  configs = kittoConfigs(await read(path), yaml);
  assert.deepEqual([...configs.keys()], ['context7', 'shared', 'localOnly', 'privateApi']);
  assert.deepEqual(configOf(configs, 'shared').args, ['local']);
  assert.deepEqual(configOf(configs, 'localOnly').env, { LOCAL_TOKEN: '${credential:LOCAL_TOKEN}' });
  assert.deepEqual(configOf(configs, 'privateApi').headers, { Authorization: 'Bearer ${credential:PRIVATE_TOKEN}' });

  assert.equal((await syncDshMcp(makeState({ source, dshHome, includePrivate: false }), { yaml, warn: () => {} })).changed, true);
  assert.deepEqual([...kittoConfigs(await read(path), yaml).keys()], ['context7', 'shared']);
});

test('removeDshMcp removes credential template rows and KITTO_NO_MCP_SYNC disables sync', async (t: TestContext) => {
  process.env.KITTO_NO_MCP_SYNC = '1';
  t.onTestFinished(() => {
    delete process.env.KITTO_NO_MCP_SYNC;
  });
  const lines: string[] = [];
  const disabled = await syncDshMcp(makeState({ source: '/missing', dshHome: '/missing' }), { log: (l: unknown) => lines.push(String(l)) });
  assert.equal(disabled.disabled, true);
  assert.match(lines.join('\n'), /KITTO_NO_MCP_SYNC=1/);
  delete process.env.KITTO_NO_MCP_SYNC;
  if (!loadedYaml) return;

  const { source, dshHome, path } = await patchFixture(t, {
    envServer: { command: 'env-server', env: { TOKEN: '${TOKEN}' } },
    headerServer: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
  });
  await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: () => {} });
  assert.deepEqual((await removeDshMcp(makeState({ dshHome }), { yaml, dryRun: true, log: () => {} })).removed, [
    'envServer',
    'headerServer',
  ]);
  await removeDshMcp(makeState({ dshHome }), { yaml, log: () => {} });
  assert.doesNotMatch(await read(path), /kitto-mcp-|credential:/);
});

test('sync preserves unrelated YAML, comments and !!js, then leaves a clean file alone', { skip: !loadedYaml }, async (t: TestContext) => {
  const before = `# Home patch comments stay.
- insert:
    - id: mcp-codegraph
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: codegraph

- id: agent-instructions
  config:
    enabled: !!js process.env.KITTO_INSTRUCTIONS
`;
  const { source, dshHome, path } = await patchFixture(
    t,
    {
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'] },
      api: { type: 'http', url: 'https://example.test/mcp' },
    },
    before,
  );
  const profileHome = join(dshHome, 'profiles', 'web');
  await mkdir(profileHome, { recursive: true });
  await writeFile(join(profileHome, 'cordis.patch.yml'), '- insert:\n    - id: agent-instructions\n      name: fixture-instructions\n');

  assert.equal((await syncDshMcp(makeState({ source, dshHome }), { yaml })).changed, true);
  const after = await read(path);
  assert(after.startsWith(before.trimEnd()));
  assert.match(after, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(after, /# Home patch comments stay\./);
  assert.match(after, /!!js process\.env\.KITTO_INSTRUCTIONS/);
  const parsed = yaml.parseDocument(after);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual([...kittoConfigs(after, yaml).keys()], ['context7', 'api']);
  assert.deepEqual(await dshMcpNames(dshHome), ['api', 'codegraph', 'context7']);

  const info = await stat(path);
  const logs: string[] = [];
  assert.equal((await syncDshMcp(makeState({ source, dshHome }), { yaml, log: (l: unknown) => logs.push(String(l)) })).changed, false);
  assert.equal((await stat(path)).ino, info.ino);
  assert.equal(await read(path), after);
  assert(logs.some((l) => /up to date/.test(l)));
});

test('sync removes stale kitto rows, skips external conflicts, and supports dry-run', { skip: !loadedYaml }, async (t: TestContext) => {
  const { source, dshHome, path } = await patchFixture(
    t,
    { alpha: { command: 'alpha' }, beta: { command: 'beta' } },
    '# keep\n- insert:\n    - id: foreign\n      name: example\n',
  );
  await syncDshMcp(makeState({ source, dshHome }), { yaml });
  assert.match(await read(path), /kitto-mcp-alpha[\s\S]*kitto-mcp-beta/);
  await writeJson(join(source, 'config/pi/mcp.json'), { mcpServers: { alpha: { command: 'alpha' } } });
  await syncDshMcp(makeState({ source, dshHome }), { yaml });
  let after = await read(path);
  assert.match(after, /kitto-mcp-alpha/);
  assert.doesNotMatch(after, /kitto-mcp-beta/);
  assert.match(after, /# keep[\s\S]*id: foreign/);
  await writeJson(join(source, 'config/pi/mcp.json'), { mcpServers: {} });
  await syncDshMcp(makeState({ source, dshHome }), { yaml });
  after = await read(path);
  assert.doesNotMatch(after, /kitto-mcp-/);
  assert.equal(yaml.parseDocument(after).errors.length, 0);

  const conflict = await patchFixture(
    t,
    { context7: { command: 'npx' }, alpha: { command: 'alpha' } },
    yaml.stringify([conflictRow('context7')], { lineWidth: 0 }),
  );
  const warnings: string[] = [];
  assert.equal(
    (
      await syncDshMcp(makeState({ source: conflict.source, dshHome: conflict.dshHome }), {
        yaml,
        warn: (l: unknown) => warnings.push(String(l)),
      })
    ).changed,
    true,
  );
  assert(warnings.some((l) => /skipped context7 \(already declared in .*cordis\.patch\.yml\)/.test(l)));
  const conflictAfter = await read(conflict.path);
  assert.equal(conflictAfter.match(/serverName: context7/g)?.length, 1);
  assert.match(conflictAfter, /kitto-mcp-alpha/);

  const onlyConflict = await patchFixture(t, { context7: { command: 'npx' } }, yaml.stringify([conflictRow('context7')], { lineWidth: 0 }));
  const unchanged = await read(onlyConflict.path);
  assert.equal(
    (await syncDshMcp(makeState({ source: onlyConflict.source, dshHome: onlyConflict.dshHome }), { yaml, warn: () => {} })).changed,
    false,
  );
  assert.equal(await read(onlyConflict.path), unchanged);

  const dry = await patchFixture(t, { context7: { command: 'npx' } });
  const logs: string[] = [];
  assert.equal(
    (
      await syncDshMcp(makeState({ source: dry.source, dshHome: dry.dshHome }), {
        yaml,
        dryRun: true,
        log: (l: unknown) => logs.push(String(l)),
      })
    ).changed,
    true,
  );
  assert.equal(await exists(dry.path), false);
  assert(logs.some((l) => /would update .* \(1 server\)/.test(l)));
  await writeFile(dry.path, '# untouched\n[]\n');
  assert.equal((await syncDshMcp(makeState({ source: dry.source, dshHome: dry.dshHome }), { yaml, dryRun: true })).changed, true);
  assert.equal(await read(dry.path), '# untouched\n[]\n');
});

test(
  'invalid YAML shapes, aliases, empty/null patches, and document-end markers are handled safely',
  { skip: !loadedYaml },
  async (t: TestContext) => {
    const { source, dshHome, path } = await patchFixture(t, { context7: { command: 'npx' } });
    const badShapes: Array<[string, RegExp]> = [
      ['- insert: [\n', /not valid YAML/],
      ['- insert:\n    - id: kitto-mcp-old\n    - id: mcp-foreign\n', /mixes kitto-mcp-\* rows/],
      ['serverName: context7\n', /top-level YAML sequence/],
      ['[{ insert: [{ id: foreign }] }]\n', /flow-style YAML/],
      [
        '- &managed\n  insert:\n    - id: kitto-mcp-stale\n      name: stale\n- insert:\n    - *managed\n',
        /Refusing to write the DSH home patch: Unresolved alias/,
      ],
    ];
    for (const [content, err] of badShapes) {
      await writeFile(path, content);
      await assert.rejects(syncDshMcp(makeState({ source, dshHome }), { yaml }), err);
      assert.equal(await read(path), content);
    }

    for (const [label, content] of [
      ['flow-empty', '# empty for now\n[]\n'],
      ['null', 'null\n'],
      ['tilde', '~\n'],
      ['comment-null', '# keep\nnull\n'],
    ]) {
      const f = await patchFixture(t, { context7: { command: 'npx' } }, content);
      await syncDshMcp(makeState({ source: f.source, dshHome: f.dshHome }), { yaml });
      const after = await read(f.path);
      assert.doesNotMatch(after, /^(?:null|~)[ \t]*$/m, label);
      assert.match(after, /kitto-mcp-context7/, label);
      const parsed = yaml.parseDocument(after);
      assert.equal(parsed.errors.length, 0, label);
      assert(Array.isArray(parsed.toJS()), label);
      const info = await stat(f.path);
      assert.equal((await syncDshMcp(makeState({ source: f.source, dshHome: f.dshHome }), { yaml, log: () => {} })).changed, false, label);
      assert.equal((await stat(f.path)).ino, info.ino, label);
    }

    const endMarker = await patchFixture(
      t,
      { context7: { command: 'npx' } },
      '# keep\n- insert:\n    - id: foreign\n      name: example\n...  # end marker\n# tail comment\n\n',
    );
    await syncDshMcp(makeState({ source: endMarker.source, dshHome: endMarker.dshHome }), { yaml });
    let after = await read(endMarker.path);
    assert(after.endsWith('...  # end marker\n# tail comment\n\n'));
    assert.equal(after.match(/^\.\.\./gm)?.length, 1);
    assert.equal(yaml.parseDocument(after).errors.length, 0);
    await writeJson(join(endMarker.source, 'config/pi/mcp.json'), { mcpServers: {} });
    await syncDshMcp(makeState({ source: endMarker.source, dshHome: endMarker.dshHome }), { yaml });
    assert.doesNotMatch(await read(endMarker.path), /kitto-mcp-/);
    assert((await read(endMarker.path)).endsWith('...  # end marker\n# tail comment\n\n'));

    const onlyEnd = await patchFixture(t, { context7: { command: 'npx' } }, '...\n');
    await syncDshMcp(makeState({ source: onlyEnd.source, dshHome: onlyEnd.dshHome }), { yaml });
    assert((await read(onlyEnd.path)).endsWith('...\n'));

    const blockScalar = await patchFixture(
      t,
      { context7: { command: 'npx' } },
      '- insert:\n    - id: foreign\n      name: example\n      config:\n        text: |\n          ...\n',
    );
    await syncDshMcp(makeState({ source: blockScalar.source, dshHome: blockScalar.dshHome }), { yaml });
    after = await read(blockScalar.path);
    assert.equal(yaml.parseDocument(after).toJS()[0].insert[0].config.text, '...\n');
    await writeJson(join(blockScalar.source, 'config/pi/mcp.json'), { mcpServers: {} });
    await syncDshMcp(makeState({ source: blockScalar.source, dshHome: blockScalar.dshHome }), { yaml });
    assert.match(await read(blockScalar.path), /text: \|\n          \.\.\.\n/);
    assert.doesNotMatch(await read(blockScalar.path), /kitto-mcp-/);
  },
);

test(
  'profile patches, mcp-manager declarations, multiple insert normalization, and removeDshMcp edge cases',
  { skip: !loadedYaml },
  async (t: TestContext) => {
    const { source, dshHome, path } = await patchFixture(t, {
      context7: { command: 'npx' },
      alpha: { command: 'alpha' },
      beta: { command: 'beta' },
      delta: { command: 'delta' },
      gamma: { command: 'gamma' },
      epsilon: { command: 'epsilon' },
    });
    const profileDir = join(dshHome, 'profiles', 'web');
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, 'cordis.patch.yml'),
      yaml.stringify(
        [
          { insert: [{ id: 'profile-a', name: 'example' }] },
          { insert: [{ id: 'profile-b', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'alpha' } }] },
          {
            insert: [
              {
                id: 'profile-manager',
                name: '@deepseek-ai/dsh-mcp-manager',
                config: { servers: { epsilon: { transport: 'stdio', command: 'epsilon' } } },
              },
            ],
          },
        ],
        { lineWidth: 0 },
      ),
    );
    await writeFile(
      path,
      yaml.stringify(
        [
          { insert: [{ id: 'home-client', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'context7' } }] },
          {
            id: 'mcp-manager',
            config: {
              servers: { beta: { transport: 'stdio', command: 'beta' }, gamma: { transport: 'stdio', command: 'gamma', enabled: false } },
            },
          },
          { insert: [{ id: 'home-other', name: 'example' }] },
        ],
        { lineWidth: 0 },
      ),
    );

    const warnings: string[] = [];
    assert.equal(
      (await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: (l: unknown) => warnings.push(String(l)) })).changed,
      true,
    );
    const wText = warnings.join('\n');
    for (const pat of [
      /skipped context7 \(already declared in .*cordis\.patch\.yml\)/,
      /skipped alpha \(already declared in .*profiles\/web\/cordis\.patch\.yml\)/,
      /skipped beta \(already declared in .*cordis\.patch\.yml \(mcp-manager\)\)/,
      /skipped epsilon \(already declared in .*profiles\/web\/cordis\.patch\.yml \(mcp-manager\)\)/,
    ]) {
      assert.match(wText, pat);
    }
    const after = await read(path);
    assert.deepEqual([...kittoConfigs(after, yaml).keys()], ['delta', 'gamma']);
    assert.equal((await syncDshMcp(makeState({ source, dshHome }), { yaml, warn: () => {} })).changed, false);

    const norm = await patchFixture(t, { alpha: { command: 'next' } });
    const stale = (name: string) => ({
      insert: [
        {
          id: `kitto-mcp-${name}`,
          name: '@deepseek-ai/dsh-mcp-client',
          config: { serverName: name, transport: 'stdio', command: 'old', args: [] },
        },
      ],
    });
    await writeFile(
      norm.path,
      yaml.stringify([{ insert: [{ id: 'foreign', name: 'example' }] }, stale('alpha'), stale('beta')], { lineWidth: 0 }) +
        '...  # end marker\n# tail comment\n\n',
    );
    await syncDshMcp(makeState({ source: norm.source, dshHome: norm.dshHome }), { yaml });
    const normAfter = await read(norm.path);
    assert.equal(normAfter.match(/kitto-mcp-alpha/g)?.length, 1);
    assert.doesNotMatch(normAfter, /kitto-mcp-beta/);
    assert.match(normAfter, /command: next/);
    assert(normAfter.endsWith('...  # end marker\n# tail comment\n\n'));

    const rem = await patchFixture(
      t,
      { context7: { command: 'npx' }, api: { type: 'http', url: 'https://example.test/mcp' } },
      '# keep\n- id: agent-instructions\n  config:\n    enabled: !!js process.env.KITTO_INSTRUCTIONS\n',
    );
    await syncDshMcp(makeState({ source: rem.source, dshHome: rem.dshHome }), { yaml });
    const beforeRem = await read(rem.path);
    const logs: string[] = [];
    const preview = await removeDshMcp(makeState({ dshHome: rem.dshHome }), {
      yaml,
      dryRun: true,
      log: (l: unknown) => logs.push(String(l)),
    });
    assert.deepEqual(preview.removed, ['context7', 'api']);
    assert(logs.some((l) => /would remove 2 Kitto MCP servers/.test(l)));
    assert.equal(await read(rem.path), beforeRem);
    assert.equal((await removeDshMcp(makeState({ dshHome: rem.dshHome }), { yaml })).changed, true);
    assert.doesNotMatch(await read(rem.path), /kitto-mcp-/);
    assert.match(await read(rem.path), /!!js process\.env\.KITTO_INSTRUCTIONS/);
    assert.equal((await removeDshMcp(makeState({ dshHome: rem.dshHome }), { yaml, log: () => {} })).changed, false);

    for (const [label, content] of [
      ['invalid', '- insert: [\n'],
      ['flow', '[{ insert: [{ id: foreign }] }]\n'],
      ['mixed', '- insert:\n    - id: kitto-mcp-old\n    - id: foreign\n'],
      ['mapping', 'serverName: context7\n'],
    ]) {
      const badHome = await temporary(t, 'kitto-mcp-dsh-');
      const badPath = join(badHome, 'cordis.patch.yml');
      await writeFile(badPath, content);
      const badWarnings: string[] = [];
      assert.equal(
        (await removeDshMcp(makeState({ dshHome: badHome }), { yaml, warn: (l: unknown) => badWarnings.push(String(l)) })).changed,
        false,
        label,
      );
      assert(
        badWarnings.some((l) => /skipped removal/.test(l)),
        label,
      );
      assert.equal(await read(badPath), content, label);
    }
  },
);

test(
  'maintain remove and native DSH loader handle synced, credential, and broken patches',
  { skip: !nativeDsh, timeout: 60_000 },
  async (t: TestContext) => {
    assert.ok(executable);
    const home = await temporary(t, 'kitto-mcp-native-');
    const dshHome = join(home, '.dsh');
    const kittoHome = join(home, 'kitto');
    const path = join(dshHome, 'cordis.patch.yml');
    const source = await sourceFixture(t, { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'] } });
    await mkdir(dshHome, { recursive: true });
    await mkdir(kittoHome, { recursive: true });
    await writeFile(path, '# keep\n- insert:\n    - id: foreign\n      name: example\n');
    await syncDshMcp(makeState({ source, dshHome }), { yaml });
    const statePath = join(kittoHome, 'state.json');
    await writeFile(statePath, nativeStateJson(home, source, dshHome));
    const env = nativeEnv(home, dshHome, kittoHome);
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [join(dist, 'bin/maintain.mjs'), 'remove', ...args], { encoding: 'utf8', timeout: 45_000, env });

    const before = await read(path);
    assert.match(run(), /would remove 1 Kitto MCP server/);
    assert.equal(await read(path), before);
    run('--apply');
    const after = await read(path);
    assert.doesNotMatch(after, /kitto-mcp-/);
    assert.match(after, /# keep[\s\S]*id: foreign/);
    assert.equal(JSON.parse(await read(statePath)).detached, true);

    const broken = '- insert: [\n';
    await writeFile(path, broken);
    await writeFile(statePath, nativeStateJson(home, source, dshHome));
    const res = spawnSync(process.execPath, [join(dist, 'bin/maintain.mjs'), 'remove', '--apply'], {
      encoding: 'utf8',
      timeout: 45_000,
      env,
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /skipped removal/);
    assert.equal(await read(path), broken);
    assert.equal(JSON.parse(await read(statePath)).detached, true);

    const credSource = await sourceFixture(t, {
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'] },
      envServer: { command: 'env-server', env: { TOKEN: '${TOKEN}' } },
      headerServer: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
    });
    const dumpHome = await temporary(t, 'kitto-mcp-native-');
    const dumpDsh = join(dumpHome, '.dsh');
    await syncDshMcp(makeState({ source: credSource, dshHome: dumpDsh }), { yaml });
    const dumped = execFileSync(executable, ['web', '--dump-config'], {
      encoding: 'utf8',
      timeout: 45_000,
      env: nativeEnv(dumpHome, dumpDsh),
    });
    for (const pat of [
      /id: kitto-mcp-context7/,
      /serverName: context7/,
      /transport: stdio/,
      /id: kitto-mcp-envServer/,
      /id: kitto-mcp-headerServer/,
      /expandTemplates: true/,
      /\$\{credential:TOKEN\}/,
      /Bearer \$\{credential:TOKEN\}/,
    ]) {
      assert.match(dumped, pat);
    }
    assert.doesNotMatch(dumped, /literal secret/i);
  },
);

async function ledgerFixture(t: TestContext) {
  const source = await sourceFixture(t, { alpha: { command: 'alpha-mcp' }, beta: { command: 'beta-mcp' } });
  const dshHome = join(await temporary(t, 'kitto-mcp-ledger-'), '.dsh');
  await mkdir(dshHome, { recursive: true });
  const messages: string[] = [];
  return {
    state: makeState({ source, dshHome }),
    path: join(dshHome, 'cordis.patch.yml'),
    messages,
    options: { yaml: localYaml, log: () => {}, warn: (m: unknown) => messages.push(String(m)) },
  };
}

test('DSH ownership ledger records fingerprints, preserves external edits, and keeps legacy behavior', async (t: TestContext) => {
  const f = await ledgerFixture(t);
  await syncDshMcp(f.state, { ...f.options, dryRun: true });
  assert.deepEqual(list(f.state, 'mcp', 'dsh'), []);
  await syncDshMcp(f.state, f.options);
  assert.deepEqual(
    list(f.state, 'mcp', 'dsh', 'owned').map((e) => e.name),
    ['kitto-mcp-alpha', 'kitto-mcp-beta'],
  );
  assert.match(ownedHash(f.state, 'kitto-mcp-alpha'), /^[0-9a-f]{64}$/);
  assert.deepEqual(f.messages, []);

  await writeFile(f.path, (await read(f.path)).replace('alpha-mcp', 'user-alpha'));
  const recorded = ownedHash(f.state, 'kitto-mcp-alpha');
  await syncDshMcp(f.state, f.options);
  assert.match(await read(f.path), /user-alpha/);
  assert.match(f.messages.join('\n'), /preserved kitto-mcp-alpha/);
  assert.equal(ownedHash(f.state, 'kitto-mcp-alpha'), recorded);
  await syncDshMcp(f.state, f.options);
  assert.equal((await read(f.path)).match(/kitto-mcp-alpha/g)?.length, 1);

  const rem = await ledgerFixture(t);
  await syncDshMcp(rem.state, rem.options);
  await writeFile(rem.path, (await read(rem.path)).replace('beta-mcp', 'user-beta'));
  await removeDshMcp(rem.state, { ...rem.options, dryRun: true });
  assert.equal(list(rem.state, 'mcp', 'dsh').length, 2);
  await removeDshMcp(rem.state, rem.options);
  assert.doesNotMatch(await read(rem.path), /kitto-mcp-alpha/);
  assert.match(await read(rem.path), /kitto-mcp-beta/);
  assert.match(rem.messages.join('\n'), /preserved kitto-mcp-beta/);
  assert.deepEqual(
    list(rem.state, 'mcp', 'dsh').map((e) => e.name),
    ['kitto-mcp-beta'],
  );

  const leg = await ledgerFixture(t);
  await syncDshMcp(leg.state, leg.options);
  const legacy = makeState({ source: leg.state.source, dshHome: leg.state.dshHome });
  await writeFile(leg.path, (await read(leg.path)).replace('alpha-mcp', 'user-alpha'));
  await syncDshMcp(legacy, leg.options);
  assert.doesNotMatch(await read(leg.path), /user-alpha/);
  assert.deepEqual(leg.messages, []);
  assert.equal(list(legacy, 'mcp', 'dsh', 'owned').length, 2);
});

test('loadMergedPiMcpServers gates requireExecutable servers dynamically by PATH availability and strips requireExecutable', async (t: TestContext) => {
  const source = await sourceFixture(t, {
    codegraph: { command: 'codegraph', args: ['serve', '--mcp'], requireExecutable: true },
    serena: { command: 'serena', args: ['start-mcp-server'], requireExecutable: true },
    context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
  });

  const withCodegraph = await loadMergedPiMcpServers(source, 'linux', {
    hasExecutable: (bin) => bin === 'codegraph',
  });
  assert.deepEqual(withCodegraph.get('codegraph'), { command: 'codegraph', args: ['serve', '--mcp'] });
  assert.deepEqual(withCodegraph.get('serena'), { command: 'serena', args: ['start-mcp-server'], enabled: false });
  assert.deepEqual(withCodegraph.get('context7'), { command: 'npx', args: ['-y', '@upstash/context7-mcp'] });

  const withNone = await loadMergedPiMcpServers(source, 'linux', { hasExecutable: () => false });
  assert.equal(withNone.get('codegraph')?.enabled, false);
  assert.equal(withNone.get('serena')?.enabled, false);
  assert.equal(withNone.get('context7')?.enabled, undefined);
});
