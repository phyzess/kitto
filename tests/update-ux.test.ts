import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { configurationPlan, renderConfigurationPlan } from '../lib/kitto-sync.ts';
import { loadKittoState } from '../lib/state-io.ts';
import { command, commitAll, fixture, good, withRemote } from './helpers/kitto-fixture.ts';
import { requireEnv } from './helpers/kitto-suite.ts';

test('kitto update and sync collapse unchanged items by default, expand with --verbose, and use commit identity', async (t) => {
  const f = fixture(t);
  good(f.cli('setup', '--agents', 'codex', '--source', f.source));
  withRemote(f);
  const headShort = command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim().slice(0, 7);

  // Default update --check: commit-based header, no Host CLIs spam, no same: spam, collapsed summary
  const preview = f.cli('update', '--check');
  good(preview);
  assert.match(preview.stdout, new RegExp(`Kitto update \\(source ${headShort}\\) preview \\(no writes\\)\\.`));
  assert.doesNotMatch(preview.stdout, /Host CLIs/);
  assert.doesNotMatch(preview.stdout, /skill same:/);
  assert.doesNotMatch(preview.stdout, /instructions same:/);
  assert.doesNotMatch(preview.stdout, /launcher same:/);
  assert.match(preview.stdout, /Unchanged: .*skill.*instruction.*launcher.*--verbose to list/);

  // --verbose lists every unchanged item and omits the collapsed summary
  const previewVerbose = f.cli('update', '--check', '--verbose');
  good(previewVerbose);
  assert.match(previewVerbose.stdout, /skill same: example \(shared\)/);
  assert.match(previewVerbose.stdout, /instructions same:/);
  assert.match(previewVerbose.stdout, /launcher same:/);
  assert.doesNotMatch(previewVerbose.stdout, /Unchanged: .*--verbose to list/);

  // R1: configurationPlan is pure (no console side effects) and renderConfigurationPlan drives both preview and apply identically
  const home = requireEnv(f.env, 'KITTO_HOME');
  const prevHome = process.env.KITTO_HOME;
  process.env.KITTO_HOME = home;
  try {
    const state = await loadKittoState(home, { dryRun: true });
    const pureLogs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => pureLogs.push(args.join(' '));
    let plan;
    try {
      plan = await configurationPlan(state);
    } finally {
      console.log = origLog;
    }
    assert.deepEqual(pureLogs, [], 'configurationPlan must not emit console.log side effects');

    const defaultLines: string[] = [];
    renderConfigurationPlan(plan, { verbose: false, log: (...args) => defaultLines.push(args.join(' ')) });
    assert.ok(!defaultLines.some((line) => line.startsWith('skill same:') || line.startsWith('instructions same:')));
    assert.ok(defaultLines.some((line) => /^Unchanged: .*--verbose to list/.test(line)));

    const verboseLines: string[] = [];
    renderConfigurationPlan(plan, { verbose: true, log: (...args) => verboseLines.push(args.join(' ')) });
    assert.ok(verboseLines.length > defaultLines.length);
    assert.ok(verboseLines.some((line) => line.startsWith('skill same:')));
    assert.ok(verboseLines.some((line) => line.startsWith('instructions same:')));
    assert.ok(!verboseLines.some((line) => /^Unchanged: .*--verbose to list/.test(line)));
  } finally {
    if (prevHome === undefined) delete process.env.KITTO_HOME;
    else process.env.KITTO_HOME = prevHome;
  }

  // Mutations are always shown in default mode; sync preview matches sync apply
  writeFileSync(join(f.source, 'skills/example/SKILL.md'), 'mutated skill content');
  commitAll(f, 'mutate skill');
  good(command('git', ['push', 'origin', 'main'], f.env, f.source));

  const syncPreview = f.maintain('sync');
  good(syncPreview);
  assert.match(syncPreview.stdout, /skill copy: example \(shared\)/);
  assert.doesNotMatch(syncPreview.stdout, /instructions same:/);
  assert.match(syncPreview.stdout, /Unchanged: .*instruction.*--verbose to list/);

  const syncApply = f.maintain('sync', '--apply');
  good(syncApply);
  assert.equal(syncApply.stdout, syncPreview.stdout);

  // Clean update --apply after sync shows commit-based completion without static version
  const apply = f.maintain('update', '--apply');
  good(apply);
  const nextShort = command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim().slice(0, 7);
  assert.match(apply.stdout, new RegExp(`Kitto update complete: runtime [0-9a-f]{7}, configuration ${nextShort}\\.`));
  assert.doesNotMatch(apply.stdout, /skill same:/);
  assert.match(apply.stdout, /Unchanged: .*--verbose to list/);
});
