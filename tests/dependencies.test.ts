import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencyPlan, installDependencies, isPipExternallyManaged, npxPackage, pipInstallArgs } from '../lib/dependencies.ts';
import type { State } from '../types/kitto.d.ts';

test('dependency notes reflect the shared skill and MCP reasons for each executable', async (t) => {
  const source = mkdtempSync(join(tmpdir(), 'kitto-dependencies-'));
  t.onTestFinished(() => rmSync(source, { recursive: true, force: true }));
  for (const skill of ['my-cli', 'codegraph']) {
    const directory = join(source, 'skills', skill);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'SKILL.md'), 'Fixture skill');
  }
  mkdirSync(join(source, 'config/pi'), { recursive: true });
  writeFileSync(
    join(source, 'config/dependencies.json'),
    JSON.stringify([
      { skill: 'my-cli', executable: 'my-cli' },
      { skill: 'codegraph', executable: 'codegraph' },
      { piCommand: 'codegraph', executable: 'codegraph' },
      { piCommand: 'plain-tool', executable: 'plain-tool' },
    ]),
  );
  writeFileSync(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' }, plain: { command: 'plain-tool' } } }),
  );

  const plan = await dependencyPlan({ schema: 2, source, agents: ['pi'], piHome: join(source, 'pi-home') });
  assert.deepEqual(
    plan.map(({ name, note }) => [name, note]),
    [
      ['my-cli', 'Binary check only.'],
      ['codegraph', 'Binary check only. Verify MCP tools in the active session.'],
      ['plain-tool', undefined],
    ],
  );
});

test('unpinned mise specs and unversioned npx MCP specs never force downgrades or emit @null', async (t) => {
  assert.deepEqual(npxPackage({ command: 'npx', args: ['-y', '@upstash/context7-mcp'] }), ['@upstash/context7-mcp', null]);
  assert.deepEqual(npxPackage({ command: 'npx', args: ['-y', 'ast-grep-mcp'] }), ['ast-grep-mcp', null]);

  const base = mkdtempSync(join(tmpdir(), 'kitto-dependencies-unpinned-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, 'repo');
  const bin = join(base, 'bin');
  mkdirSync(join(source, 'config/pi'), { recursive: true });
  mkdirSync(bin, { recursive: true });

  writeFileSync(
    join(source, 'config/dependencies.json'),
    JSON.stringify([
      { piCommand: 'dap-mcp-server', executable: 'dap-mcp-server', install: { mise: 'npm:dap-mcp-server' } },
      { piNpx: 'ast-grep-mcp', executable: 'ast-grep', install: { mise: 'npm:@ast-grep/cli' } },
    ]),
  );
  writeFileSync(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        'dap-debug': { command: 'dap-mcp-server', args: [] },
        'ast-grep': { command: 'npx', args: ['-y', 'ast-grep-mcp'] },
      },
    }),
  );
  writeFileSync(join(bin, 'mise'), `#!${process.execPath}\nif (process.argv[2] === 'current') console.log('9.9.9');\n`, { mode: 0o755 });
  // Only ast-grep is installed on PATH (at a newer version 9.9.9); dap-mcp-server is missing
  writeFileSync(join(bin, 'ast-grep'), `#!${process.execPath}\n`, { mode: 0o755 });

  const prevPath = process.env.PATH;
  const origLog = console.log;
  const lines: string[] = [];
  process.env.PATH = `${bin}`;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    const state: State = { schema: 2, source, agents: ['pi'], piHome: join(base, 'pi-home') };
    const plan = await dependencyPlan(state);
    const astGrep = plan.find((item) => item.name === '@ast-grep/cli');
    const dap = plan.find((item) => item.name === 'dap-mcp-server');
    assert.equal(astGrep?.target, null);
    assert.equal(astGrep?.available, true);
    assert.equal(dap?.target, null);
    assert.equal(dap?.available, false);

    await installDependencies(state, false);
    assert.ok(lines.some((line) => line.includes('Available: @ast-grep/cli')));
    assert.ok(lines.some((line) => line.includes('Would run: mise use -g npm:dap-mcp-server (Pi MCP dap-debug)')));
    assert.ok(!lines.some((line) => line.includes('@null')));

    // Invalid mise version spec is still rejected
    writeFileSync(
      join(source, 'config/dependencies.json'),
      JSON.stringify([{ piCommand: 'dap-mcp-server', executable: 'dap-mcp-server', install: { mise: 'npm:dap-mcp-server@not-a-semver' } }]),
    );
    await assert.rejects(() => dependencyPlan(state), /Invalid dependency declaration/);
  } finally {
    process.env.PATH = prevPath;
    console.log = origLog;
  }
});

test('PEP 668 externally-managed Python uses --user --break-system-packages for pip installs', (t) => {
  assert.deepEqual(pipInstallArgs('debugpy', { externallyManaged: false }), ['-m', 'pip', 'install', 'debugpy']);
  assert.deepEqual(pipInstallArgs('debugpy', { externallyManaged: false, upgrade: true }), [
    '-m',
    'pip',
    'install',
    '--upgrade',
    'debugpy',
  ]);
  assert.deepEqual(pipInstallArgs('debugpy', { externallyManaged: true }), [
    '-m',
    'pip',
    'install',
    '--user',
    '--break-system-packages',
    'debugpy',
  ]);
  assert.deepEqual(pipInstallArgs('debugpy', { externallyManaged: true, upgrade: true }), [
    '-m',
    'pip',
    'install',
    '--user',
    '--break-system-packages',
    '--upgrade',
    'debugpy',
  ]);

  const bin = mkdtempSync(join(tmpdir(), 'kitto-pep668-'));
  t.onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  const fakeManaged = join(bin, 'python-managed');
  const fakeVenv = join(bin, 'python-venv');
  writeFileSync(fakeManaged, `#!${process.execPath}\nconsole.log('1');\n`, { mode: 0o755 });
  writeFileSync(fakeVenv, `#!${process.execPath}\nconsole.log('0');\n`, { mode: 0o755 });
  assert.equal(isPipExternallyManaged(fakeManaged), true);
  assert.equal(isPipExternallyManaged(fakeVenv), false);
});

test('uv tool manager and self-update check/upgrade fields are validated and merged', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-dependencies-uv-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, 'repo');
  const bin = join(base, 'bin');
  mkdirSync(join(source, 'config/pi'), { recursive: true });
  mkdirSync(bin, { recursive: true });

  writeFileSync(
    join(source, 'config/dependencies.json'),
    JSON.stringify([
      { piCommand: 'serena', executable: 'serena', install: { uv: 'serena-agent' } },
      { piCommand: 'codegraph', executable: 'codegraph', check: ['codegraph', 'upgrade', '--check'], upgrade: ['codegraph', 'upgrade'] },
    ]),
  );
  writeFileSync(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        serena: { command: 'serena', args: [] },
        codegraph: { command: 'codegraph', args: [] },
      },
    }),
  );
  writeFileSync(
    join(bin, 'uv'),
    `#!${process.execPath}\nif (process.argv[2] === 'tool' && process.argv[3] === 'list') console.log('serena-agent v1.7.0');\n`,
    {
      mode: 0o755,
    },
  );

  const prevPath = process.env.PATH;
  const origLog = console.log;
  const lines: string[] = [];
  process.env.PATH = bin;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    const state: State = { schema: 2, source, agents: ['pi'], piHome: join(base, 'pi-home') };
    const plan = await dependencyPlan(state);
    const serena = plan.find((item) => item.name === 'serena-agent');
    const codegraph = plan.find((item) => item.name === 'codegraph');
    assert.equal(serena?.manager, 'uv');
    assert.equal(serena?.installed, '1.7.0');
    assert.equal(serena?.available, false);
    assert.deepEqual(codegraph?.check, ['codegraph', 'upgrade', '--check']);
    assert.deepEqual(codegraph?.upgrade, ['codegraph', 'upgrade']);

    await installDependencies(state, false);
    assert.ok(lines.some((line) => line.includes('Would run: uv tool install serena-agent (Pi MCP serena)')));
  } finally {
    process.env.PATH = prevPath;
    console.log = origLog;
  }
});
