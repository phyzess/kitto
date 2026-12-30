import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { probeDesktopProfile } from '../lib/dsh-profile.ts';
import { composeInstructions } from '../lib/host-config.ts';
import { HOST_SPECS } from '../lib/hosts/registry.ts';
import { meetsBaseline, parseOptions, replaceDirectory } from '../lib/kitto.ts';
import { newerStable, updateNotice } from '../lib/update-notice.ts';
import { skillNames, root, command, fixture, good, readJson } from './helpers/kitto-fixture.ts';
import { requireEnv, hostCallsOf } from './helpers/kitto-suite.ts';

test('options, baselines, Node preflight, atomic directory replace, and shared rule invariants', async (t) => {
  assert.deepEqual(parseOptions(['--agents', 'pi,codex,pi']).agents, ['pi', 'codex']);
  for (const args of [
    ['--agents', 'other'],
    ['--source'],
    ['--run'],
    ['--agents', 'pi,'],
    ['--recover', '--agents', 'pi'],
    ['--include-private', '--no-include-private'],
    ['--recover', '--include-private'],
  ]) {
    assert.throws(() => parseOptions(args));
  }
  assert.equal(parseOptions(['--include-private'])['include-private'], true);
  assert.equal(parseOptions(['--no-include-private'])['no-include-private'], true);

  for (const [v, exp] of [
    ['0.2.2-rc.2', true],
    ['0.2.2-rc.1', false],
    ['0.2.2-rc.10', true],
    ['0.2.2', true],
    ['0.2.1', false],
    ['0.3.0-rc.1', true],
    ['bad', false],
  ] as const) {
    assert.equal(meetsBaseline(v, '0.2.2-rc.2'), exp);
  }
  assert.equal(meetsBaseline('0.2.2-rc.2', '0.2.2'), false);

  const emptyPath = mkdtempSync(join(tmpdir(), 'kitto-node-preflight-'));
  t.onTestFinished(() => rmSync(emptyPath, { recursive: true, force: true }));
  const probe = (v: string) =>
    command(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { checkSelectedHosts } from './lib/kitto.ts'; Object.defineProperty(process.versions, 'node', { value: process.argv[1] }); checkSelectedHosts(['pi'], true);`,
        v,
      ],
      { HOME: emptyPath, PATH: emptyPath },
    );
  const min = HOST_SPECS.pi.node!;
  assert.equal(probe(`${min}-rc.1`).status, 1);
  good(probe(min));

  const rep = mkdtempSync(join(tmpdir(), 'kitto-replace-'));
  t.onTestFinished(() => rmSync(rep, { recursive: true, force: true }));
  mkdirSync(join(rep, 'src'));
  writeFileSync(join(rep, 'src/SKILL.md'), 'new');
  mkdirSync(join(rep, 'dst'));
  writeFileSync(join(rep, 'dst/SKILL.md'), 'old');
  await replaceDirectory(join(rep, 'src'), join(rep, 'dst'));
  assert.equal(readFileSync(join(rep, 'dst/SKILL.md'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(rep).sort(), ['dst', 'src']);

  assert.doesNotMatch(readFileSync(join(root, 'config/codex/skills/i-have-adhd/SKILL.md'), 'utf8'), /disable-model-invocation/);
  assert.equal(existsSync(join(root, 'config/dsh/skills/i-have-adhd')), false);
  const common = readFileSync(join(root, 'config/instructions/common.md'), 'utf8');
  for (const pat of [
    /若当前会话已挂载 `i-have-adhd` skill.*未部署时跳过，勿在文件系统搜索/,
    /加载 `hindsight` skill.*hindsight\.ts recall --format compact/,
    /mem-log\.ts/,
    /agy-consult.*不同家族/,
    /pending-route/,
    /T0、单模型单人任务跳过/,
    /无独立工具时用 `rg`\/`find`/,
    /发布、外部消息、不可逆或破坏性操作在最终执行前确认/,
  ]) {
    assert.match(common, pat);
  }
  assert.doesNotMatch(common, /\.pi\/hindsight\.jsonl/);
  assert.match(readFileSync(join(root, 'config/codex/AGENTS.md'), 'utf8'), /\$CODEX_HOME/);
  assert.match(readFileSync(join(root, 'config/dsh/AGENTS.md'), 'utf8'), /\$DSH_HOME/);
  assert.match(readFileSync(join(root, 'config/codex/skills/i-have-adhd/agents/openai.yaml'), 'utf8'), /allow_implicit_invocation: true/);
  assert.equal(
    composeInstructions('\uFEFF# 共享\r\n\r\n- 规则一\r\n', '## Host\r\n\r\n- 宿主规则\r\n'),
    '# 共享\n\n- 规则一\n\n<!-- kitto:host-addendum -->\n\n## Host\n\n- 宿主规则\n',
  );
});

test('shared rules compose across all hosts, redeploy edits, export Pi addendum, and notice is rate-limited', async (t) => {
  const fMiss = fixture(t);
  rmSync(join(fMiss.source, 'config/instructions'), { recursive: true });
  assert.match(fMiss.cli('setup', '--agents', 'codex,dsh', '--source', fMiss.source).stderr, /config\/instructions\/common\.md/);

  const f = fixture(t);
  const addenda = { pi: 'Pi addendum only', codex: 'Codex addendum only', dsh: 'DSH addendum only' };
  for (const [host, text] of Object.entries(addenda)) {
    mkdirSync(join(f.source, 'config', host), { recursive: true });
    writeFileSync(join(f.source, 'config', host, 'AGENTS.md'), text);
  }
  mkdirSync(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), { recursive: true });
  mkdirSync(requireEnv(f.env, 'CODEX_HOME'), { recursive: true });
  mkdirSync(requireEnv(f.env, 'DSH_HOME'), { recursive: true });
  writeFileSync(join(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), 'AGENTS.md'), 'Local Pi note\n');
  writeFileSync(join(requireEnv(f.env, 'CODEX_HOME'), 'AGENTS.md'), 'Local Codex note\n');
  writeFileSync(join(requireEnv(f.env, 'DSH_HOME'), 'AGENTS.md'), 'Local DSH note\n');

  good(f.cli('setup', '--agents', 'pi,codex,dsh', '--source', f.source));
  const common = readFileSync(join(f.source, 'config/instructions/common.md'), 'utf8').trim();
  const files = {
    pi: join(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), 'AGENTS.md'),
    codex: join(requireEnv(f.env, 'CODEX_HOME'), 'AGENTS.md'),
    dsh: join(requireEnv(f.env, 'DSH_HOME'), 'AGENTS.md'),
  };
  for (const [host, file] of Object.entries(files)) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.split(common).length - 1, 1);
    assert.equal(text.split('<!-- kitto:host-addendum -->').length - 1, 1);
    assert.equal(text.split(addenda[host as keyof typeof addenda]).length - 1, 1);
  }
  assert.match(readFileSync(files.pi, 'utf8'), /^Local Pi note\n[\s\S]*<!-- kitto:begin -->[\s\S]*<!-- kitto:end -->/);
  assert.match(readFileSync(files.codex, 'utf8'), /^Local Codex note\n[\s\S]*<!-- kitto:begin -->[\s\S]*<!-- kitto:end -->/);
  assert.match(readFileSync(files.dsh, 'utf8'), /^Local DSH note\n[\s\S]*<!-- kitto:begin -->[\s\S]*<!-- kitto:end -->/);

  const commonPath = join(f.source, 'config/instructions/common.md');
  writeFileSync(commonPath, readFileSync(commonPath, 'utf8').replace('shared-marker', 'shared-marker-v2'));
  good(f.maintain('sync', '--apply'));
  for (const file of Object.values(files)) assert.match(readFileSync(file, 'utf8'), /shared-marker-v2/);
  assert.match(readFileSync(files.pi, 'utf8'), /^Local Pi note\n/);

  writeFileSync(files.pi, `${readFileSync(files.pi, 'utf8').replace('Pi addendum only', 'Pi addendum edited')}\nTrailing user rule\n`);
  good(f.maintain('export', '--apply'));
  assert.equal(readFileSync(join(f.source, 'config/pi/AGENTS.md'), 'utf8'), 'Pi addendum edited\n');
  good(f.maintain('sync', '--apply'));
  assert.match(readFileSync(files.pi, 'utf8'), /^Local Pi note\n[\s\S]*<!-- kitto:end -->\n\nTrailing user rule\n$/);
  writeFileSync(files.pi, '# legacy full AGENTS\n');
  assert.match(f.maintain('export', '--apply').stderr, /host-specific section/);

  assert.equal(newerStable('0.2.0-rc.1', '0.1.0'), false);
  assert.equal(newerStable('0.1.0', '0.1.0-dev.0'), true);
  assert.equal(newerStable('0.1.0', '0.2.0'), false);
  const cache = join(f.home, 'notice');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'state.json'), JSON.stringify({ source: f.source }));
  writeFileSync(join(cache, 'update-check.json'), 'null');
  let calls = 0;
  const checkGit = () => {
    calls++;
    return { local: 'aaaaaaa1111111', remote: 'bbbbbbb2222222' };
  };
  assert.match((await updateNotice(cache, { checkGit, now: 100 })) ?? '', /aaaaaaa -> bbbbbbb/);
  assert.equal(await updateNotice(cache, { checkGit, now: 200 }), undefined);
  assert.equal(calls, 1);
  assert.equal(
    await updateNotice(cache, {
      checkGit: () => {
        throw new Error('offline');
      },
      now: 86_400_101,
    }),
    undefined,
  );
});

test('setup preview, pnpm preflight, DSH desktop profile detection/probing, and native registration', (t) => {
  const f = fixture(t);
  const before = readdirSync(f.home);
  good(f.cli('setup', '--agents', 'pi,codex,dsh', '--source', f.source, '--dry-run'));
  assert.deepEqual(readdirSync(f.home), before);
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /"install"|"marketplace"/);

  writeFileSync(join(f.temp, 'bin/pnpm'), `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
  assert.match(f.cli('setup', '--agents', 'dsh', '--source', f.source).stderr, /require pnpm/);
  assert.ok(
    f
      .cli('setup', '--agents', 'dsh', '--source', f.source, '--install-agents', '--dry-run')
      .stdout.includes('Install missing DSH prerequisite: pnpm'),
  );

  mkdirSync(join(f.source, 'config/dsh/skills/desktop-example'), { recursive: true });
  writeFileSync(join(f.source, 'config/dsh/skills/desktop-example/SKILL.md'), 'Desktop host skill');
  writeFileSync(join(f.source, 'config/dsh/AGENTS.md'), 'Desktop portable rules');
  const dshProfile = join(requireEnv(f.env, 'DSH_HOME'), 'profiles/desktop');
  const dryArgs = ['setup', '--agents', 'dsh', '--dsh-profile', 'desktop', '--source', f.source, '--dry-run'];
  assert.match(f.cli(...dryArgs).stderr, /has not been initialized/);
  mkdirSync(dshProfile, { recursive: true });
  writeFileSync(join(dshProfile, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }));
  f.env.FAKE_DSH_CLI = 'npm';
  assert.match(f.cli(...dryArgs).stderr, /npm CLI and cannot manage the desktop profile/);
  delete f.env.FAKE_DSH_CLI;
  assert.match(f.cli(...dryArgs).stdout, /initialized profile detected/);

  assert.equal(probeDesktopProfile({ dshHome: requireEnv(f.env, 'DSH_HOME'), env: f.env }).kind, 'desktop-cli');
  chmodSync(dshProfile, 0o555);
  try {
    assert.equal(probeDesktopProfile({ dshHome: requireEnv(f.env, 'DSH_HOME'), env: f.env }).kind, 'desktop-cli');
  } finally {
    chmodSync(dshProfile, 0o755);
  }
  f.env.FAKE_DSH_PROBE_DELAY_MS = '1000';
  assert.equal(probeDesktopProfile({ dshHome: requireEnv(f.env, 'DSH_HOME'), env: f.env, timeoutMs: 150 }).kind, 'timeout');
  delete f.env.FAKE_DSH_PROBE_DELAY_MS;

  const bin = join(f.temp, 'bin');
  const git = command('which', ['git'], f.env).stdout.trim();
  rmSync(join(bin, 'dsh'));
  symlinkSync(git, join(bin, 'git'));
  f.env.PATH = bin;
  const deskRes = f.cli('setup', '--agents', 'dsh', '--dsh-profile', 'Desktop', '--source', f.source, '--install-agents');
  good(deskRes);
  assert.equal(readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json')).dshProfile, 'desktop');
  assert.match(f.maintain('versions').stdout, /app-managed/);
  good(f.maintain('remove', '--apply'));
  assert.equal(readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json')).detached, true);

  const fAll = fixture(t);
  writeFileSync(join(fAll.source, 'config/pi/mcp.private.json'), '{"YOUR_SECRET":"fixture"}');
  good(fAll.cli('setup', '--agents', 'pi,codex,dsh', '--source', fAll.source));
  const runtime = join(requireEnv(fAll.env, 'KITTO_HOME'), 'runtime');
  assert.equal(existsSync(join(runtime, 'config')), false);
  const skill = readFileSync(join(runtime, 'integration/skills/kitto/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /KITTO_RUNNER/);
  const help = skill.match(/^'.*kitto-node' .* route --help$/m)?.[0];
  assert.ok(help);
  symlinkSync(process.execPath, join(fAll.temp, 'bin/node'));
  assert.match(command('/bin/sh', ['-c', help], { ...fAll.env, PATH: join(fAll.temp, 'bin') }).stdout, /kitto route resolve/);
  const calls = hostCallsOf(fAll);
  assert(calls.some((c) => c.command === 'pi' && c.args[0] === 'install' && c.args[1] === runtime));
  assert(calls.some((c) => c.command === 'codex' && c.args.join(' ') === 'plugin add kitto@phyzess-kitto'));
  assert(calls.some((c) => c.command === 'dsh' && c.args.join(' ') === `plugin --profile web add ${runtime}`));
  const entry = join(runtime, 'bin/kitto.mjs');
  assert.equal(resolve(entry), join(resolve(fAll.temp), 'home/kitto/runtime/bin/kitto.mjs'));
  rmSync(entry);
  assert.match(command('/bin/sh', ['-c', help], { ...fAll.env, PATH: join(fAll.temp, 'bin') }).stderr, /MODULE_NOT_FOUND/);
});

test('skill conflicts, keepExistingSkills, owned sync/removal, foreign symlinks, and resumable failure', (t) => {
  const f1 = fixture(t),
    target1 = join(requireEnv(f1.env, 'PI_AGENTS_DIR'), 'skills/example');
  mkdirSync(target1, { recursive: true });
  writeFileSync(join(target1, 'SKILL.md'), 'local work');
  assert.match(f1.cli('setup', '--agents', 'codex', '--source', f1.source).stderr, /Skill conflict/);
  assert.equal(existsSync(join(requireEnv(f1.env, 'KITTO_HOME'), 'runtime')), false);

  const f2 = fixture(t);
  const local = join(requireEnv(f2.env, 'PI_AGENTS_DIR'), 'skills/example'),
    owned = join(requireEnv(f2.env, 'PI_AGENTS_DIR'), 'skills/managed/SKILL.md');
  const source = join(f2.source, 'skills/example/SKILL.md'),
    hostLocal = join(requireEnv(f2.env, 'PI_CODING_AGENT_DIR'), 'skills/host-example');
  const hostSource = join(f2.source, 'config/pi/skills/host-example'),
    state = join(requireEnv(f2.env, 'KITTO_HOME'), 'state.json');
  for (const d of [local, hostSource, join(f2.source, 'skills/managed')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(local, 'SKILL.md'), 'local shared skill');
  writeFileSync(join(f2.source, 'skills/managed/SKILL.md'), 'managed skill');
  writeFileSync(join(hostSource, 'SKILL.md'), 'host skill');
  mkdirSync(join(requireEnv(f2.env, 'PI_CODING_AGENT_DIR'), 'skills'), { recursive: true });
  symlinkSync(local, hostLocal, 'dir');
  good(
    command(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { setup } from './dist/lib/kitto.mjs'; await setup(${JSON.stringify({ source: f2.source, agents: ['pi'], keepExistingSkills: true })});`,
      ],
      f2.env,
    ),
  );
  assert.deepEqual(skillNames(readJson(state), 'shared', 'kept'), ['example']);
  assert.deepEqual(skillNames(readJson(state), 'pi', 'kept'), ['host-example']);
  assert.deepEqual(skillNames(readJson(state), 'shared', 'owned'), ['managed']);
  rmSync(source);
  good(f2.maintain('sync', '--apply'));
  writeFileSync(source, 'new source body');
  good(f2.maintain('sync', '--apply'));
  assert.equal(readFileSync(join(local, 'SKILL.md'), 'utf8'), 'local shared skill');
  writeFileSync(owned, 'local edit');
  assert.match(f2.maintain('sync', '--apply').stderr, /Skill conflict/);

  const f3 = fixture(t),
    t3 = join(requireEnv(f3.env, 'PI_AGENTS_DIR'), 'skills/example/SKILL.md');
  good(f3.cli('setup', '--agents', 'codex', '--source', f3.source));
  writeFileSync(join(f3.source, 'skills/example/SKILL.md'), 'new shared body');
  good(f3.maintain('sync'));
  assert.doesNotMatch(readFileSync(t3, 'utf8'), /new shared/);
  good(f3.maintain('sync', '--apply'));
  assert.equal(readFileSync(t3, 'utf8'), 'new shared body');
  writeFileSync(t3, 'local edit');
  assert.notEqual(f3.maintain('sync', '--apply').status, 0);
  writeFileSync(t3, 'new shared body');
  rmSync(join(f3.source, 'skills/example'), { recursive: true });
  good(f3.maintain('sync', '--apply'));
  assert.equal(existsSync(t3), false);

  const f4 = fixture(t);
  mkdirSync(join(requireEnv(f4.env, 'PI_AGENTS_DIR'), 'skills'), { recursive: true });
  symlinkSync(f4.temp, join(requireEnv(f4.env, 'PI_AGENTS_DIR'), 'skills/example'));
  assert.match(f4.cli('setup', '--agents', 'codex', '--source', f4.source).stderr, /links elsewhere/);

  const f5 = fixture(t);
  f5.env.FAIL_HOST = 'codex';
  assert.notEqual(f5.cli('setup', '--agents', 'codex', '--source', f5.source).status, 0);
  assert.equal(readJson(join(requireEnv(f5.env, 'KITTO_HOME'), 'state.json')).ready, false);
  delete f5.env.FAIL_HOST;
  good(f5.cli('setup'));
  assert.equal(readJson(join(requireEnv(f5.env, 'KITTO_HOME'), 'state.json')).ready, true);
});

test('graduated unowned skill conflict is non-fatal on ready installs and --adopt backs up before replacing', (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'pi,codex', '--source', f.source));

  // Simulate a pre-existing local unmanaged skill graduating into Kitto source
  const agentsSkills = join(requireEnv(f.env, 'PI_AGENTS_DIR'), 'skills');
  const localGraduated = join(agentsSkills, 'graduated');
  mkdirSync(localGraduated, { recursive: true });
  writeFileSync(join(localGraduated, 'SKILL.md'), 'local unmanaged graduated skill\n');

  const bundledGraduated = join(f.source, 'skills/graduated');
  mkdirSync(bundledGraduated, { recursive: true });
  writeFileSync(join(bundledGraduated, 'SKILL.md'), 'kitto bundled graduated skill\n');

  const commonPath = join(f.source, 'config/instructions/common.md');
  writeFileSync(commonPath, `${readFileSync(commonPath, 'utf8')}\n- unblocked-instruction-update\n`);

  // kitto status must not crash on skill conflict
  const st = f.maintain('status');
  good(st);
  assert.match(`${st.stdout}\n${st.stderr}`, /skill conflict: graduated \(shared\)/);

  // kitto sync --apply must NOT deadlock instructions/other skills; preserves conflicting local skill
  const syncRes = f.maintain('sync', '--apply');
  good(syncRes);
  assert.match(`${syncRes.stdout}\n${syncRes.stderr}`, /skill conflict: graduated \(shared\)/);
  assert.equal(readFileSync(join(localGraduated, 'SKILL.md'), 'utf8'), 'local unmanaged graduated skill\n');
  assert.match(readFileSync(join(requireEnv(f.env, 'PI_CODING_AGENT_DIR'), 'AGENTS.md'), 'utf8'), /unblocked-instruction-update/);
  assert.match(readFileSync(join(requireEnv(f.env, 'CODEX_HOME'), 'AGENTS.md'), 'utf8'), /unblocked-instruction-update/);

  // Preview with --adopt does not mutate disk
  const preview = f.maintain('sync', '--adopt');
  good(preview);
  assert.match(preview.stdout, /skill adopt: graduated \(shared\) \(backup -> /);
  assert.equal(readFileSync(join(localGraduated, 'SKILL.md'), 'utf8'), 'local unmanaged graduated skill\n');

  // Apply with --adopt backs up local skill to KITTO_HOME/backups/skills/shared/graduated-* and deploys bundled copy
  good(f.maintain('sync', '--apply', '--adopt'));
  assert.equal(readFileSync(join(localGraduated, 'SKILL.md'), 'utf8'), 'kitto bundled graduated skill\n');
  const backupRoot = join(requireEnv(f.env, 'KITTO_HOME'), 'backups/skills/shared');
  const backups = readdirSync(backupRoot).filter((name) => name.startsWith('graduated-'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(backupRoot, backups[0], 'SKILL.md'), 'utf8'), 'local unmanaged graduated skill\n');
  assert.ok(skillNames(readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json')), 'shared', 'owned').includes('graduated'));

  // Legacy un-bracketed Pi AGENTS.md upgrades cleanly to managed block without duplication
  const fLegacy = fixture(t);
  const piDir = requireEnv(fLegacy.env, 'PI_CODING_AGENT_DIR');
  mkdirSync(piDir, { recursive: true });
  const legacyCommon = readFileSync(join(fLegacy.source, 'config/instructions/common.md'), 'utf8').trim();
  writeFileSync(join(piDir, 'AGENTS.md'), `${legacyCommon}\n\n<!-- kitto:host-addendum -->\n\nLegacy Pi addendum\n`);
  good(fLegacy.cli('setup', '--agents', 'pi', '--source', fLegacy.source));
  const upgraded = readFileSync(join(piDir, 'AGENTS.md'), 'utf8');
  assert.equal(upgraded.split('<!-- kitto:begin -->').length - 1, 1);
  assert.equal(upgraded.split('<!-- kitto:end -->').length - 1, 1);
  assert.equal(upgraded.split('<!-- kitto:host-addendum -->').length - 1, 1);
  assert.equal(upgraded.split(legacyCommon).length - 1, 1);

  // Prior ownership hash is preserved when deploy skips a conflicted owned or removed skill
  const fConflict = fixture(t);
  good(fConflict.cli('setup', '--agents', 'codex', '--source', fConflict.source));
  const statePath = join(requireEnv(fConflict.env, 'KITTO_HOME'), 'state.json');
  const priorHash = readJson(statePath).owned.skill.shared.example.hash;
  assert.ok(priorHash);
  writeFileSync(join(requireEnv(fConflict.env, 'PI_AGENTS_DIR'), 'skills/example/SKILL.md'), 'local conflict edit\n');
  rmSync(join(fConflict.source, 'skills/example'), { recursive: true });
  good(
    command(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { loadKittoState } from './dist/lib/state-io.mjs'; import { configurationPlan, deploy } from './dist/lib/kitto-sync.mjs'; const state = await loadKittoState(process.env.KITTO_HOME); const plan = await configurationPlan(state, { allowConflicts: true }); await deploy(state, true, plan);`,
      ],
      fConflict.env,
    ),
  );
  assert.equal(readJson(statePath).owned.skill.shared.example.hash, priorHash);
});
