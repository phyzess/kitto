import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { command, fixture, good, readJson } from './helpers/kitto-fixture.ts';
import { type ComponentRow, requireEnv } from './helpers/kitto-suite.ts';

test('native removal is previewable/repeatable, resumes after failure, and blocks foreign registrations', (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'pi,codex,dsh', '--source', f.source));
  good(f.maintain('sync', '--apply'));
  const codexFile = join(requireEnv(f.env, 'CODEX_HOME'), '_fake-codex.json'),
    other = readJson(codexFile);
  other.installed.push({ pluginId: 'other@personal', marketplaceName: 'personal' });
  other.marketplaces.push({ name: 'personal', root: '/other' });
  writeFileSync(codexFile, JSON.stringify(other));
  const dshFile = join(requireEnv(f.env, 'DSH_HOME'), 'profiles/web/package.json'),
    profile = readJson(dshFile);
  profile.dependencies.other = '1.0.0';
  profile.dsh.profile.bundles.push('other');
  writeFileSync(dshFile, JSON.stringify(profile));
  const files = [
    codexFile,
    dshFile,
    join(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), 'settings.json'),
    join(requireEnv(f.env, 'KITTO_HOME'), 'state.json'),
  ];
  const before = files.map((p) => readFileSync(p, 'utf8'));
  good(f.maintain('remove'));
  assert.deepEqual(
    files.map((p) => readFileSync(p, 'utf8')),
    before,
  );
  good(f.maintain('remove', '--apply'));
  good(f.maintain('remove', '--apply'));
  assert.equal(readJson(files[3]).detached, true);
  assert.deepEqual(
    readJson(codexFile).installed.map((x: { pluginId: string }) => x.pluginId),
    ['other@personal'],
  );
  assert.equal(readJson(dshFile).dependencies.other, '1.0.0');
  assert.equal(readJson(files[2]).packages.length, 0);
  assert.match(f.maintain('sync', '--apply').stderr, /detached/);
  good(f.cli('setup'));
  assert.equal(readJson(files[3]).ready, true);

  const f2 = fixture(t);
  good(f2.cli('setup', '--agents', 'pi,codex,dsh', '--source', f2.source));
  f2.env.FAIL_HOST = 'codex';
  f2.env.FAIL_ACTION = 'remove';
  f2.env.FAIL_STAGE = 'marketplace';
  assert.notEqual(f2.maintain('remove', '--apply').status, 0);
  const stPath = join(requireEnv(f2.env, 'KITTO_HOME'), 'state.json');
  assert.deepEqual(readJson(stPath).removedAgents, ['pi']);
  rmSync(f2.source, { recursive: true });
  delete f2.env.FAIL_HOST;
  good(f2.maintain('remove', '--apply'));
  assert.equal(readJson(stPath).detached, true);
  good(f2.maintain('status'));

  const f3 = fixture(t);
  good(f3.cli('setup', '--agents', 'pi,codex', '--source', f3.source));
  const c3 = join(requireEnv(f3.env, 'CODEX_HOME'), '_fake-codex.json'),
    d3 = readJson(c3);
  d3.marketplaces[0].root = '/foreign';
  writeFileSync(c3, JSON.stringify(d3));
  assert.match(f3.maintain('remove', '--apply').stderr, /another location/);
  const alias = join(f3.temp, 'kitto-alias');
  symlinkSync(requireEnv(f3.env, 'KITTO_HOME'), alias);
  d3.marketplaces[0].root = alias;
  writeFileSync(c3, JSON.stringify(d3));
  good(f3.maintain('remove', '--apply'));
  assert.equal(readJson(join(requireEnv(f3.env, 'KITTO_HOME'), 'state.json')).detached, true);
});

for (const agent of ['codex', 'dsh']) {
  test(`${agent}-only setup, sync and versions work without Pi files`, (t) => {
    const f = fixture(t);
    if (agent === 'codex') for (const n of ['settings.json', 'AGENTS.md', 'i-have-adhd-always']) rmSync(join(f.source, `config/pi/${n}`));
    else rmSync(join(f.source, 'config/pi'), { recursive: true });
    const bin = join(f.temp, 'bin');
    symlinkSync(command('which', ['git'], f.env).stdout.trim(), join(bin, 'git'));
    f.env.PATH = bin;
    const home = requireEnv(f.env, agent === 'codex' ? 'CODEX_HOME' : 'DSH_HOME');
    mkdirSync(join(f.source, 'config', agent, 'skills/host-example'), { recursive: true });
    writeFileSync(join(f.source, 'config', agent, 'skills/host-example/SKILL.md'), 'Host only');
    const source = join(f.source, 'config', agent, 'AGENTS.md');
    writeFileSync(source, 'Portable rules');
    mkdirSync(home, { recursive: true });
    const instructions = join(home, 'AGENTS.md');
    writeFileSync(instructions, 'My local rules\n');
    good(f.cli('setup', '--agents', agent, '--source', f.source, ...(agent === 'dsh' ? ['--dsh-profile', 'headless'] : [])));
    assert.match(readFileSync(instructions, 'utf8'), /My local rules\n[\s\S]*Portable rules/);
    assert.equal(readFileSync(join(home, 'skills/host-example/SKILL.md'), 'utf8'), 'Host only');
    const report = JSON.parse(f.maintain('versions').stdout);
    assert(report.components.some((r: ComponentRow) => r.owner === agent && Boolean(r.channel)));
    assert(!report.components.some((r: ComponentRow) => r.owner === 'pi'));
    good(f.maintain('deps', '--apply'));
    writeFileSync(source, 'Updated portable rules');
    good(f.maintain('sync', '--apply'));
    const updated = readFileSync(instructions, 'utf8');
    writeFileSync(instructions, updated.replace('Updated portable rules', 'Edited locally'));
    assert.match(f.maintain('sync', '--apply').stderr, /Local changes inside/);
    if (agent === 'dsh') {
      writeFileSync(instructions, updated);
      good(f.maintain('remove', '--apply'));
      assert(!readJson(join(home, 'profiles/headless/package.json')).dependencies['@phyzess/kitto']);
    }
  });
}

test('dependency preview/apply, installer checks, conflicts, clone retry, and tag switching', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.source, 'skills/codegraph'));
  writeFileSync(join(f.source, 'skills/codegraph/SKILL.md'), 'CodeGraph');
  writeFileSync(
    join(f.source, 'config/dependencies.json'),
    JSON.stringify([
      { skill: 'codegraph', executable: 'codegraph' },
      { piCommand: 'codegraph', executable: 'codegraph' },
      { piCommand: 'dap-mcp-server', executable: 'dap-mcp-server', install: { mise: 'npm:dap-mcp-server@0.1.17' } },
    ]),
  );
  writeFileSync(
    join(f.source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' }, debug: { command: 'dap-mcp-server', enabled: false } } }),
  );
  good(f.cli('setup', '--agents', 'pi,codex', '--source', f.source));
  const prev = f.maintain('deps');
  assert.equal(prev.stdout.match(/(?:Missing|Available): codegraph/g)?.length, 1);
  assert.doesNotMatch(prev.stdout, /dap-mcp-server/);
  const mcpPath = join(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), 'mcp.json'),
    cfg = readJson(mcpPath);
  cfg.mcpServers.debug.enabled = true;
  writeFileSync(mcpPath, JSON.stringify(cfg));
  const bin = join(f.temp, 'bin');
  symlinkSync(command('which', ['git'], f.env).stdout.trim(), join(bin, 'git'));
  f.env.PATH = bin;
  assert.match(f.maintain('deps').stdout, /Missing installer mise/);
  assert.match(f.maintain('deps', '--apply').stdout, /Unresolved managed dependencies/);
  writeFileSync(join(bin, 'mise'), `#!${process.execPath}\nif (process.argv[2] === "current") console.log("0.1.17");\n`, { mode: 0o755 });
  assert.match(f.maintain('deps', '--apply').stdout, /still unavailable after install/);
  writeFileSync(join(bin, 'dap-mcp-server'), `#!${process.execPath}\n`, { mode: 0o755 });
  assert.match(f.maintain('deps', '--apply').stdout, /Ready: .*dap-mcp-server/);

  const rule = { agent: 'codex', executable: 'test-tool', install: { mise: 'npm:test-tool@1.2.3' } };
  writeFileSync(join(f.source, 'config/dependencies.json'), JSON.stringify([rule, { ...rule, install: { mise: 'npm:test-tool@2.0.0' } }]));
  assert.match(f.maintain('deps', '--apply').stderr, /Conflicting dependency declarations/);

  const fClone = fixture(t),
    mirror = join(fClone.temp, 'remote.git'),
    gitcfg = join(fClone.temp, 'gitconfig'),
    url = 'https://kitto.invalid/config.git';
  const git = (...a: string[]) => command('git', a, fClone.env, fClone.source);
  const first = git('rev-parse', 'HEAD').stdout.trim();
  good(git('tag', 'v1'));
  writeFileSync(join(fClone.source, 'skills/example/SKILL.md'), 'second snapshot');
  good(git('add', '.'));
  good(git('commit', '-m', 'second'));
  const second = git('rev-parse', 'HEAD').stdout.trim();
  good(git('tag', 'v2'));
  good(git('clone', '--bare', fClone.source, mirror));
  writeFileSync(gitcfg, '');
  fClone.env.GIT_CONFIG_GLOBAL = gitcfg;
  good(git('config', '--file', gitcfg, `url.${mirror}.insteadOf`, url));
  const conflict = join(requireEnv(fClone.env, 'PI_AGENTS_DIR'), 'skills/example');
  mkdirSync(conflict, { recursive: true });
  writeFileSync(join(conflict, 'SKILL.md'), 'local work');
  const managed = join(requireEnv(fClone.env, 'KITTO_HOME'), 'config');
  mkdirSync(managed, { recursive: true });
  assert.match(fClone.cli('setup', '--agents', 'codex', '--source', url, '--ref', 'v1').stderr, /Unregistered checkout/);
  rmSync(managed, { recursive: true });
  assert.match(fClone.cli('setup', '--agents', 'codex', '--source', url, '--ref', 'v1').stderr, /Skill conflict/);
  rmSync(conflict, { recursive: true });
  good(fClone.cli('setup', '--agents', 'codex', '--source', url, '--ref', 'v1'));
  const st = () => readJson(join(requireEnv(fClone.env, 'KITTO_HOME'), 'state.json'));
  assert.deepEqual(st().deployed, { commit: first, dirty: false, detached: true });
  assert.match(fClone.maintain('update', '--apply').stderr, /pinned to a detached revision/);
  writeFileSync(join(st().source, 'local-note'), 'local');
  assert.match(fClone.cli('setup', '--ref', 'v2').stderr, /local changes/);
  rmSync(join(st().source, 'local-note'));
  good(fClone.cli('setup', '--ref', 'v2'));
  assert.equal(st().deployed.commit, second);
});
