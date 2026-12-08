import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpParity, printMcpParity, type McpParity } from '../lib/parity.ts';
import { dshExecutable } from '../lib/dsh-native.ts';
import type { State } from '../types/kitto.d.ts';

const dsh = await dshExecutable().catch(() => undefined);
const makeState = (overrides: Partial<State>): State => ({ schema: 2, source: '', agents: [], ...overrides });
const temp = (t: TestContext) => {
  const d = mkdtempSync(join(tmpdir(), 'kitto-parity-'));
  t.onTestFinished(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test('Codex, DSH desktop, and unavailable host parity report cleanly without leaks or writes', async (t: TestContext) => {
  const dir = temp(t),
    piHome = join(dir, 'pi'),
    codexHome = join(dir, 'codex');
  mkdirSync(piHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(piHome, 'mcp.json'), JSON.stringify({ mcpServers: { alpha: { command: 'a' }, beta: { command: 'b' } } }));
  const toml =
    '[mcp_servers.alpha]\ncommand = "a"\n[mcp_servers."dot.name"]\ncommand = "d"\n[mcp_servers.disabled]\ncommand = "x"\nenabled = false\n[mcp_servers.alpha.env]\nTOKEN = "fixture-must-not-leak"\n';
  writeFileSync(join(codexHome, 'config.toml'), toml);
  writeFileSync(join(codexHome, 'auth.json'), 'fixture-must-not-be-copied');
  const lines: string[] = [];
  const parity = await printMcpParity(makeState({ agents: ['pi', 'codex'], source: dir, piHome, codexHome }), (l) => lines.push(l));
  assert.deepEqual(
    [parity.all, parity.hosts.pi, parity.hosts.codex, parity.missing.codex],
    [['alpha', 'beta', 'dot.name'], ['alpha', 'beta'], ['alpha', 'dot.name'], ['beta']],
  );
  assert(!lines.join('\n').includes('fixture-must-not-leak'));
  assert.deepEqual(readdirSync(codexHome).sort(), ['auth.json', 'config.toml']);

  const emptyLines: string[] = [];
  await printMcpParity(makeState({ agents: ['pi', 'codex'], source: dir, piHome, codexHome: join(dir, 'empty-codex') }), (l) =>
    emptyLines.push(l),
  );
  assert(emptyLines.includes('mcp codex: (none)') && emptyLines.includes('mcp missing on codex: alpha, beta'));

  const deskLines: string[] = [];
  const desk = await printMcpParity(
    makeState({ agents: ['pi', 'dsh'], source: dir, piHome, dshHome: join(dir, 'dsh'), dshProfile: 'desktop' }),
    (l) => deskLines.push(l),
  );
  assert.deepEqual(desk.globalOnly, ['dsh']);
  assert(deskLines.includes('mcp dsh: (global-only; MCP sync disabled)'));

  const uDir = temp(t),
    uPi = join(uDir, 'pi'),
    uCodex = join(uDir, 'codex'),
    uDsh = join(uDir, 'dsh');
  for (const h of [uPi, uCodex, uDsh]) mkdirSync(h);
  writeFileSync(join(uPi, 'mcp.json'), JSON.stringify({ mcpServers: { alpha: { command: 'a' } } }));
  writeFileSync(join(uCodex, 'config.toml'), 'literal-fixture-secret');
  writeFileSync(join(uDsh, 'cordis.patch.yml'), '- {literal-fixture-secret: [');
  const badCodex = join(uDir, 'codex-fails');
  writeFileSync(badCodex, '#!/bin/sh\nprintf literal-fixture-secret >&2\nexit 1\n', { mode: 0o700 });
  const uLines: string[] = [];
  const uParity = await printMcpParity(
    makeState({ agents: ['pi', 'codex', 'dsh'], source: uDir, piHome: uPi, codexHome: uCodex, dshHome: uDsh }),
    (l) => uLines.push(l),
    { codex: badCodex, dsh },
  );
  assert.deepEqual(Object.keys(uParity.unavailable), ['codex', 'dsh']);
  assert(!uLines.join('\n').includes('literal-fixture-secret'));
});

async function declarationProbe(t: TestContext, text: string): Promise<McpParity> {
  const root = temp(t),
    dshHome = join(root, 'dsh'),
    piHome = join(root, 'pi');
  mkdirSync(dshHome);
  mkdirSync(piHome);
  writeFileSync(join(piHome, 'mcp.json'), '{"mcpServers":{"pi-only":{"command":"fixture"}}}');
  const marker = join(root, 'expression-ran');
  const body = text.replaceAll('EXPRESSION', () =>
    JSON.stringify(`(() => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "fixture-secret"); return {} })()`),
  );
  const path = join(dshHome, 'cordis.patch.yml');
  writeFileSync(path, body);
  const lines: string[] = [];
  const result = await printMcpParity(makeState({ agents: ['pi', 'dsh'], source: root, dshHome, piHome }), (l) => lines.push(l), { dsh });
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  assert(!lines.join('\n').includes('fixture-secret'));
  assert.equal(readFileSync(path, 'utf8'), body);
  return result;
}

test(
  'DSH parity composes profile+home, handles groups, and keeps dynamic/include expressions inert',
  { skip: !dsh },
  async (t: TestContext) => {
    const dshHome = temp(t);
    mkdirSync(join(dshHome, 'profiles/web'), { recursive: true });
    writeFileSync(
      join(dshHome, 'cordis.patch.yml'),
      `- insert:\n    - id: alpha-home\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: { serverName: alpha }\n    - id: unrelated\n      name: another-plugin\n      config: { serverName: unrelated-ghost }\n    - id: manager\n      name: '@deepseek-ai/dsh-mcp-manager'\n      config:\n        servers:\n          declarative: { enabled: true }\n          muted: { enabled: false }\n- id: disable-me\n  disabled: true\n`,
    );
    writeFileSync(
      join(dshHome, 'profiles/web/cordis.patch.yml'),
      `- insert:\n    - id: alpha-profile\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: { serverName: alpha }\n    - id: disable-me\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: { serverName: inactive }\n    - id: group\n      name: 'cordis:group'\n      group: true\n      disabled: true\n      config:\n        - id: inner\n          name: '@deepseek-ai/dsh-mcp-client'\n          config: { serverName: group-ghost }\n`,
    );
    const composed = await mcpParity(makeState({ agents: ['dsh'], dshHome, dshProfile: 'web' }), { dsh });
    assert.deepEqual(composed.hosts.dsh, ['alpha', 'declarative']);

    const literal = await declarationProbe(
      t,
      `- insert:\n    - name: '@deepseek-ai/dsh-mcp-manager'\n      config:\n        servers:\n          dynamic: { enabled: true, command: !!js EXPRESSION }\n          literal: { enabled: true, dynamic: true }\n          off: { enabled: false, command: !!js EXPRESSION }\n    - name: unrelated\n      disabled: !!js EXPRESSION\n      config: !!js EXPRESSION\n`,
    );
    assert.deepEqual(literal.hosts.dsh, ['dynamic', 'literal']);

    const groups = await declarationProbe(
      t,
      `- insert:\n    - name: cordis:group\n      config:\n        - name: '@deepseek-ai/dsh-mcp-client'\n          config: { serverName: short }\n    - name: '@deepseek-ai/cordis-plugin-group'\n      config:\n        - name: '@deepseek-ai/dsh-mcp-client'\n          config: { serverName: long }\n        - name: cordis:include\n          disabled: true\n          config: !!js EXPRESSION\n    - name: '@deepseek-ai/cordis-plugin-group'\n      disabled: true\n      config: !!js EXPRESSION\n    - name: '@deepseek-ai/cordis-plugin-include'\n      disabled: true\n      config: { path: /nonexistent/fixture.yml }\n`,
    );
    assert.deepEqual(groups.hosts.dsh, ['long', 'short']);

    const manager = "name: '@deepseek-ai/dsh-mcp-manager'";
    for (const row of [
      '!!js EXPRESSION',
      'name: !!js EXPRESSION',
      'name: unrelated\n      group: !!js EXPRESSION',
      `${manager}\n      config: !!js EXPRESSION`,
      `${manager}\n      config: { servers: !!js EXPRESSION }`,
      `${manager}\n      config: { servers: { declared: !!js EXPRESSION } }`,
      `${manager}\n      config: { servers: { declared: { enabled: !!js EXPRESSION } } }`,
      "name: '@deepseek-ai/dsh-mcp-client'\n      disabled: !!js EXPRESSION\n      config: { serverName: alpha }",
      'name: cordis:include\n      config: { path: /nonexistent/fixture.yml }',
      "name: '@deepseek-ai/cordis-plugin-include'\n      config: { path: /nonexistent/fixture.yml }",
      "name: '@deepseek-ai/cordis-plugin-include'\n      disabled: !!js EXPRESSION",
      "name: '@deepseek-ai/cordis-plugin-group'\n      disabled: !!js EXPRESSION\n      config: []",
      'name: cordis:group\n      config: !!js EXPRESSION',
      'name: cordis:group\n      config: { bogus: true }',
    ]) {
      const res = await declarationProbe(t, `- insert:\n    - ${row}\n`);
      assert.deepEqual(res.hosts, { pi: ['pi-only'] });
      assert.match(res.unavailable.dsh, /Cannot read DSH MCP declarations/);
    }
  },
);
