import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  // Partial failure: runs remaining items, skips reconcile, and throws aggregated error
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
  assert.equal(reconciled, false);
  assert.ok(logs.some((l) => l.includes('Summary: succeeded pi, agy, claude; failed codex; skipped dsh.')));
});
