import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { applyUpgrade, parseUpgradeArgs, planUpgrade, renderUpgradePlan } from '../lib/upgrade.ts';
import type { HostName, State } from '../types/kitto.d.ts';

function makeFixture(t: { onTestFinished: (fn: () => void) => void }) {
  const base = mkdtempSync(join(tmpdir(), 'kitto-upgrade-test-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'kitto-home');
  const source = join(base, 'repo');
  const piHome = join(base, 'pi-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(source, 'config/pi'), { recursive: true });
  mkdirSync(join(piHome, 'npm/node_modules/@plannotator/pi-extension'), { recursive: true });
  mkdirSync(join(piHome, 'npm/node_modules/pi-subagents'), { recursive: true });

  writeFileSync(
    join(source, 'config/pi/settings.json'),
    JSON.stringify({
      packages: ['npm:@plannotator/pi-extension', 'npm:pi-subagents', 'git:github.com/ayghri/i-have-adhd'],
    }),
  );
  writeFileSync(
    join(piHome, 'npm/node_modules/@plannotator/pi-extension/package.json'),
    JSON.stringify({ name: '@plannotator/pi-extension', version: '0.29.0' }),
  );
  writeFileSync(join(piHome, 'npm/node_modules/pi-subagents/package.json'), JSON.stringify({ name: 'pi-subagents', version: '0.89.0' }));
  writeFileSync(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
        'dap-debug': { command: 'dap-mcp-server', args: [] },
      },
    }),
  );
  writeFileSync(
    join(source, 'config/dependencies.json'),
    JSON.stringify([{ piCommand: 'dap-mcp-server', executable: 'dap-mcp-server', install: { mise: 'npm:dap-mcp-server' } }]),
  );

  const state: State = {
    schema: 2,
    source,
    piHome,
    agents: ['pi', 'codex', 'dsh', 'agy', 'claude'],
    dshProfile: 'web',
  };
  return { base, home, source, piHome, state };
}

test('parseUpgradeArgs validates flags, categories, and exact --version pins', () => {
  assert.deepEqual(parseUpgradeArgs([]), {});
  assert.deepEqual(parseUpgradeArgs(['--apply', '--only', 'hosts,mcp', '--target', 'dsh', '--no-reconcile', '--verbose']), {
    apply: true,
    only: ['hosts', 'mcp'],
    target: 'dsh',
    noReconcile: true,
    verbose: true,
  });
  assert.throws(() => parseUpgradeArgs(['--check', '--apply']), /Choose either --check or --apply/);
  assert.throws(() => parseUpgradeArgs(['--apply', '--json']), /--json is only supported in check mode/);
  assert.throws(() => parseUpgradeArgs(['--only', 'bogus']), /Unknown --only category/);
  assert.throws(() => parseUpgradeArgs(['--version', 'latest']), /exact semantic version/);
  assert.throws(() => parseUpgradeArgs(['--unknown']), /Unknown upgrade option/);
});

test('planUpgrade and applyUpgrade enforce R1 single-plan equivalence, dsh no-downgrade, delegated native updaters, and reconcile', async (t) => {
  const { home, state } = makeFixture(t);
  const npmLatest: Record<string, string> = {
    '@deepseek-ai/dsh': '0.2.1', // older than installed prerelease 0.2.2-rc.5 -> must NOT downgrade
    '@plannotator/pi-extension': '0.29.53', // newer than 0.29.0 -> upgrade
    'pi-subagents': '0.89.0', // same -> up-to-date
    '@upstash/context7-mcp': '4.8.0',
  };
  const versions: Record<HostName, string> = {
    pi: '1.11.0',
    codex: '0.172.0',
    dsh: '0.2.2-rc.5',
    agy: '1.6.4',
    claude: '2.1.347',
  };

  const plan = await planUpgrade(
    state,
    { only: ['hosts', 'pi-packages', 'mcp'] },
    {
      queryLatestNpm: async (pkg) => npmLatest[pkg] ?? null,
      probeCli: (name) => ({ status: 'found', current: versions[name] }),
      hasExecutable: () => true,
    },
  );

  // dsh prerelease 0.2.2-rc.5 must NOT be downgraded to 0.2.1
  const dshAction = plan.actions.find((a) => a.category === 'hosts' && a.name === 'dsh');
  assert.equal(dshAction?.action, 'up-to-date');
  assert.match(dshAction?.reason ?? '', /refusing silent downgrade/);
  assert.equal(dshAction?.command, undefined);

  // Native self-update hosts use verified delegated commands without fabricating target versions
  const piHost = plan.actions.find((a) => a.category === 'hosts' && a.name === 'pi');
  const codexHost = plan.actions.find((a) => a.category === 'hosts' && a.name === 'codex');
  const agyHost = plan.actions.find((a) => a.category === 'hosts' && a.name === 'agy');
  const claudeHost = plan.actions.find((a) => a.category === 'hosts' && a.name === 'claude');
  assert.deepEqual(piHost?.command, ['pi', 'update', '--self']);
  assert.deepEqual(codexHost?.command, ['codex', 'update']);
  assert.deepEqual(agyHost?.command, ['agy', 'update']);
  assert.deepEqual(claudeHost?.command, ['claude', 'update']);
  assert.equal(claudeHost?.target, null);

  // Pi packages: outdated -> upgrade, current -> up-to-date, git -> delegated
  const plannotator = plan.actions.find((a) => a.category === 'pi-packages' && a.name === '@plannotator/pi-extension');
  const subagents = plan.actions.find((a) => a.category === 'pi-packages' && a.name === 'pi-subagents');
  assert.equal(plannotator?.action, 'upgrade');
  assert.deepEqual(plannotator?.command, ['pi', 'update', '--extension', 'npm:@plannotator/pi-extension']);
  assert.equal(subagents?.action, 'up-to-date');

  // Default rendering collapses up-to-date items and prints post-upgrade reconcile notice
  const defaultOut: string[] = [];
  renderUpgradePlan(plan, { verbose: false, log: (...a) => defaultOut.push(a.join(' ')) });
  assert.ok(defaultOut.some((l) => /Up to date: 2 items \(--verbose to list\)\./.test(l)));
  assert.ok(defaultOut.some((l) => l === 'post-upgrade: run kitto sync --apply'));
  assert.ok(!defaultOut.some((l) => l.includes('[hosts] dsh')));

  // --verbose expands up-to-date items and omits collapsed summary
  const verboseOut: string[] = [];
  renderUpgradePlan(plan, { verbose: true, log: (...a) => verboseOut.push(a.join(' ')) });
  assert.ok(verboseOut.some((l) => l.includes('[hosts] dsh')));
  assert.ok(!verboseOut.some((l) => /Up to date: .*--verbose to list/.test(l)));

  // --json outputs valid structured plan
  const jsonOut: string[] = [];
  renderUpgradePlan(plan, { json: true, log: (...a) => jsonOut.push(a.join(' ')) });
  const parsed = JSON.parse(jsonOut.join('\n'));
  assert.equal(parsed.reconcile, true);
  assert.equal(parsed.actions.length, plan.actions.length);

  // R1: applyUpgrade executes the exact commands planned in plan.actions, then reconciles once
  const plannedCommands = plan.actions.filter((a) => a.command?.length).map((a) => a.command);
  const executedCommands: string[][] = [];
  let reconcileCount = 0;
  const result = await applyUpgrade(state, plan, {
    home,
    runCommand: (cmd) => executedCommands.push(cmd),
    reconcileConfig: async () => {
      reconcileCount++;
    },
    log: () => {},
  });
  assert.deepEqual(executedCommands, plannedCommands);
  assert.equal(reconcileCount, 1);
  assert.equal(result.reconciled, true);
  assert.equal(result.failed.length, 0);
});

test('applyUpgrade respects --no-reconcile, reports partial failures without swallowing, and allows explicit --version pin', async (t) => {
  const { home, state } = makeFixture(t);

  // Explicit --version pin overrides dsh no-downgrade protection
  const pinPlan = await planUpgrade(
    state,
    { only: ['hosts'], target: 'dsh', version: '0.2.1', noReconcile: true },
    {
      probeCli: () => ({ status: 'found', current: '0.2.2-rc.5' }),
    },
  );
  assert.equal(pinPlan.reconcile, false);
  assert.equal(pinPlan.actions.length, 1);
  assert.equal(pinPlan.actions[0].action, 'upgrade');
  assert.deepEqual(pinPlan.actions[0].command, ['npm', 'install', '--global', '@deepseek-ai/dsh@0.2.1']);

  let reconciled = false;
  const pinResult = await applyUpgrade(state, pinPlan, {
    home,
    runCommand: () => {},
    probeCli: () => ({ status: 'found', current: '0.2.1' }),
    reconcileConfig: async () => {
      reconciled = true;
    },
    log: () => {},
  });
  assert.equal(reconciled, false);
  assert.deepEqual(pinResult.succeeded, ['dsh']);

  // Partial failure: runs remaining items, still reconciles succeeded items, and throws aggregated error
  const multiPlan = await planUpgrade(
    state,
    { only: ['hosts'] },
    {
      queryLatestNpm: async () => '0.2.1',
      probeCli: (name) => ({ status: 'found', current: name === 'dsh' ? '0.2.2-rc.5' : '1.0.0' }),
    },
  );
  const logs: string[] = [];
  await assert.rejects(
    () =>
      applyUpgrade(state, multiPlan, {
        home,
        runCommand: (cmd) => {
          if (cmd[0] === 'codex') throw new Error('simulated codex failure');
        },
        reconcileConfig: async () => {
          reconciled = true;
        },
        log: (...a) => logs.push(a.join(' ')),
      }),
    /codex: simulated codex failure/,
  );
  assert.equal(reconciled, true);
  assert.ok(logs.some((l) => l.includes('post-upgrade: reconciling local configuration')));
  assert.ok(logs.includes('Summary:'));
  assert.ok(logs.some((l) => l === '  succeeded (3): pi, agy, claude'));
  assert.ok(logs.some((l) => l === '  up-to-date (1): dsh'));
  assert.ok(logs.some((l) => l === '  failed (1): codex'));

  // Total failure: skips reconcile and logs explicit guidance
  reconciled = false;
  const allFailLogs: string[] = [];
  await assert.rejects(
    () =>
      applyUpgrade(state, multiPlan, {
        home,
        runCommand: (cmd) => {
          throw new Error(`simulated ${cmd[0]} failure`);
        },
        reconcileConfig: async () => {
          reconciled = true;
        },
        log: (...a) => allFailLogs.push(a.join(' ')),
      }),
    /pi: simulated pi failure/,
  );
  assert.equal(reconciled, false);
  assert.ok(allFailLogs.some((l) => l.includes('skipped reconciliation') && l.includes('kitto sync --apply')));
});

test('declarative tools and skills via optional capabilities.json handle absent, clean, dirty, non-git, and invalid states', async (t) => {
  const { base, home, state } = makeFixture(t);
  const manifestPath = join(home, 'capabilities.json');

  // 1. Absent capabilities.json is a zero-op
  const emptyPlan = await planUpgrade(state, { only: ['tools', 'skills'], noReconcile: true }, { capabilitiesPath: manifestPath });
  assert.deepEqual(emptyPlan.actions, []);

  // 2. Build fake external tool + real git skill repos (clean behind, clean up-to-date, dirty) + non-git dir
  const bin = join(base, 'tool-bin');
  mkdirSync(bin, { recursive: true });
  const fakeTool = join(bin, 'plannotator');
  writeFileSync(
    fakeTool,
    `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('plannotator 0.29.53'); process.exit(0); }\nif (process.argv[2] === 'update' && process.argv[3] === '--check') { console.log('Update available: 0.30.0'); process.exit(0); }\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );

  const scanDir = join(base, 'external-skills');
  mkdirSync(scanDir, { recursive: true });
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  // Create bare origin + seed commit
  const origin = join(base, 'origin.git');
  mkdirSync(origin, { recursive: true });
  git(origin, ['init', '--bare']);

  const seed = join(base, 'seed');
  git(base, ['clone', origin, seed]);
  writeFileSync(join(seed, 'SKILL.md'), 'v1\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'v1']);
  git(seed, ['push', 'origin', 'HEAD']);

  // Clone clean-behind and dirty-repo at v1
  const cleanBehind = join(scanDir, 'clean-behind');
  const dirtyRepo = join(scanDir, 'dirty-repo');
  git(scanDir, ['clone', origin, cleanBehind]);
  git(scanDir, ['clone', origin, dirtyRepo]);
  writeFileSync(join(dirtyRepo, 'SKILL.md'), 'local dirty edit\n');

  // Push v2 to origin, then clone clean-current at v2
  writeFileSync(join(seed, 'SKILL.md'), 'v2\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'v2']);
  git(seed, ['push', 'origin', 'HEAD']);
  const cleanCurrent = join(scanDir, 'clean-current');
  git(scanDir, ['clone', origin, cleanCurrent]);

  // Non-git directory under scanDir
  const nonGit = join(scanDir, 'static-pack');
  mkdirSync(nonGit, { recursive: true });
  writeFileSync(join(nonGit, 'README.md'), 'not a git repo\n');

  writeFileSync(
    manifestPath,
    JSON.stringify({
      tools: [
        { name: 'plannotator', version: [fakeTool, '--version'], check: [fakeTool, 'update', '--check'], upgrade: [fakeTool, 'update'] },
        { name: 'broken-check-tool', check: ['nonexistent-check-bin-xyz', '--check'], upgrade: [fakeTool, 'update'] },
        { name: 'missing-tool', upgrade: ['definitely-not-installed-xyz', 'update'] },
      ],
      skillRepos: [cleanBehind],
      skillScanDirs: [scanDir],
    }),
  );

  const plan = await planUpgrade(
    state,
    { only: ['tools', 'skills'], noReconcile: true },
    { capabilitiesPath: manifestPath, hasExecutable: (cmd) => cmd === fakeTool },
  );

  const planTool = plan.actions.find((a) => a.category === 'tools' && a.name === 'plannotator');
  const brokenCheckTool = plan.actions.find((a) => a.category === 'tools' && a.name === 'broken-check-tool');
  const missingTool = plan.actions.find((a) => a.category === 'tools' && a.name === 'missing-tool');
  const behindSkills = plan.actions.filter((a) => a.category === 'skills' && a.name === 'clean-behind');
  const behindSkill = behindSkills[0];
  const currentSkill = plan.actions.find((a) => a.category === 'skills' && a.name === 'clean-current');
  const dirtySkill = plan.actions.find((a) => a.category === 'skills' && a.name === 'dirty-repo');
  const nonGitSkill = plan.actions.find((a) => a.category === 'skills' && a.name === 'static-pack');

  assert.equal(planTool?.action, 'delegated');
  assert.equal(planTool?.current, '0.29.53');
  assert.deepEqual(planTool?.command, [fakeTool, 'update']);
  assert.equal(brokenCheckTool?.action, 'manual');
  assert.equal(brokenCheckTool?.command, undefined);
  assert.match(brokenCheckTool?.reason ?? '', /check failed:/);
  assert.equal(missingTool?.action, 'manual');

  // clean-behind listed in both skillRepos and skillScanDirs must be deduplicated via sameLocation
  assert.equal(behindSkills.length, 1);
  assert.equal(behindSkill?.action, 'upgrade');
  assert.deepEqual(behindSkill?.command, ['git', '-C', cleanBehind, 'pull', '--ff-only']);
  assert.equal(currentSkill?.action, 'up-to-date');
  assert.equal(dirtySkill?.action, 'manual');
  assert.match(dirtySkill?.reason ?? '', /dirty working tree/);
  assert.equal(nonGitSkill?.action, 'manual');
  assert.match(nonGitSkill?.reason ?? '', /not a git repository/);

  // Apply actually fast-forwards clean-behind and leaves dirty-repo untouched
  const applyRes = await applyUpgrade(state, plan, { home, log: () => {} });
  assert.deepEqual(applyRes.failed, []);
  assert.ok(applyRes.succeeded.includes('plannotator'));
  assert.ok(applyRes.succeeded.includes('clean-behind'));
  assert.equal(readFileSync(join(cleanBehind, 'SKILL.md'), 'utf8'), 'v2\n');
  assert.equal(readFileSync(join(dirtyRepo, 'SKILL.md'), 'utf8'), 'local dirty edit\n');

  // 3. Invalid capabilities.json is reported as unreadable and blocks applyUpgrade
  writeFileSync(manifestPath, '{ broken json');
  const badPlan = await planUpgrade(state, { only: ['tools'], noReconcile: true }, { capabilitiesPath: manifestPath });
  assert.equal(badPlan.actions.length, 1);
  assert.equal(badPlan.actions[0].action, 'unreadable');
  await assert.rejects(() => applyUpgrade(state, badPlan, { home, log: () => {} }), /Cannot read the current version/);

  // 4. Colliding names across categories are disambiguated as category/name in Summary
  const collidingPlan = {
    categories: ['mcp' as const, 'deps' as const],
    actions: [
      {
        category: 'mcp' as const,
        name: 'ast-grep',
        channel: 'npx',
        current: null,
        target: null,
        action: 'delegated' as const,
        command: ['echo', 'mcp'],
        reason: 'refresh',
      },
      {
        category: 'deps' as const,
        name: 'ast-grep',
        channel: 'brew',
        current: null,
        target: null,
        action: 'delegated' as const,
        command: ['echo', 'deps'],
        reason: 'upgrade',
      },
    ],
    reconcile: false,
  };
  const collidingLogs: string[] = [];
  const collidingRes = await applyUpgrade(state, collidingPlan, {
    home,
    runCommand: () => {},
    log: (...a) => collidingLogs.push(a.join(' ')),
  });
  assert.deepEqual(collidingRes.succeeded, ['mcp/ast-grep', 'deps/ast-grep']);
  assert.ok(collidingLogs.some((l) => l === '  succeeded (2): mcp/ast-grep, deps/ast-grep'));

  // 5. deps support uv tool upgrades and native self-update check/upgrade commands, and manual items include reasons in Summary
  const depBin = join(base, 'dep-bin');
  mkdirSync(depBin, { recursive: true });
  const fakeCodegraph = join(depBin, 'codegraph');
  writeFileSync(
    fakeCodegraph,
    `#!${process.execPath}\nif (process.argv[2] === 'upgrade' && process.argv[3] === '--check') { console.log('Update available: 1.5.0'); process.exit(0); }\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );
  const fakeUv = join(depBin, 'uv');
  writeFileSync(
    fakeUv,
    `#!${process.execPath}\nif (process.argv[2] === 'tool' && process.argv[3] === 'list') console.log('serena-agent v1.7.0');\n`,
    {
      mode: 0o755,
    },
  );
  writeFileSync(join(depBin, 'serena'), `#!${process.execPath}\n`, { mode: 0o755 });
  writeFileSync(
    join(state.source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        codegraph: { command: 'codegraph', args: ['serve', '--mcp'] },
        serena: { command: 'serena', args: ['start-mcp-server'] },
      },
    }),
  );
  writeFileSync(
    join(state.source, 'config/dependencies.json'),
    JSON.stringify([
      {
        piCommand: 'codegraph',
        executable: 'codegraph',
        check: [fakeCodegraph, 'upgrade', '--check'],
        upgrade: [fakeCodegraph, 'upgrade'],
      },
      { piCommand: 'serena', executable: 'serena', install: { uv: 'serena-agent' } },
      { piCommand: 'codegraph', executable: 'missing-manual-tool' },
    ]),
  );
  const prevPath = process.env.PATH;
  process.env.PATH = depBin;
  try {
    const depPlan = await planUpgrade(
      state,
      { only: ['deps'], noReconcile: true },
      { hasExecutable: (name) => name === 'uv' || name === fakeCodegraph },
    );
    const cg = depPlan.actions.find((a) => a.name === 'codegraph');
    const sr = depPlan.actions.find((a) => a.name === 'serena-agent');
    const mm = depPlan.actions.find((a) => a.name === 'missing-manual-tool');
    assert.equal(cg?.action, 'delegated');
    assert.deepEqual(cg?.command, [fakeCodegraph, 'upgrade']);
    assert.equal(sr?.action, 'delegated');
    assert.equal(sr?.current, '1.7.0');
    assert.deepEqual(sr?.command, ['uv', 'tool', 'upgrade', 'serena-agent']);
    assert.equal(mm?.action, 'manual');

    const depLogs: string[] = [];
    const depRes = await applyUpgrade(state, depPlan, {
      home,
      runCommand: () => {},
      log: (...a) => depLogs.push(a.join(' ')),
    });
    assert.deepEqual(depRes.succeeded, ['codegraph', 'serena-agent']);
    assert.equal(depRes.manual.length, 1);
    assert.equal(depRes.manual[0].name, 'missing-manual-tool');
    assert.ok(depLogs.some((l) => l.startsWith('  manual (1): missing-manual-tool (')));

    // uv-declared binary present on PATH but not installed via `uv tool` falls back to manual instead of failing uv tool upgrade
    writeFileSync(fakeUv, `#!${process.execPath}\nconsole.log('');\n`, { mode: 0o755 });
    const nonUvPlan = await planUpgrade(
      state,
      { only: ['deps'], target: 'serena-agent', noReconcile: true },
      { hasExecutable: (name) => name === 'uv' },
    );
    assert.equal(nonUvPlan.actions[0]?.action, 'manual');
    assert.match(nonUvPlan.actions[0]?.reason ?? '', /not managed by uv/);
  } finally {
    process.env.PATH = prevPath;
  }
});
