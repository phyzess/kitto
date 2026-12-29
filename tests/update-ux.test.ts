import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { configurationPlan, renderConfigurationPlan } from '../lib/kitto-sync.ts';
import { piAdapter } from '../lib/pi-adapter.ts';
import { loadKittoState } from '../lib/state-io.ts';
import { command, commitAll, fixture, good, withRemote } from './helpers/kitto-fixture.ts';
import { requireEnv } from './helpers/kitto-suite.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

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
  const envKeys = ['KITTO_HOME', 'HOME', 'PATH', 'CALL_LOG', 'CODEX_HOME', 'FAKE_CODEX_STATE'] as const;
  const prevEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    prevEnv.set(key, process.env[key]);
    process.env[key] = requireEnv(f.env, key);
  }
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
    for (const key of envKeys) {
      const prev = prevEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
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

  const syncVerbose = f.maintain('sync', '--verbose');
  good(syncVerbose);
  assert.match(syncVerbose.stdout, /skill same: example \(shared\)/);
  assert.match(syncVerbose.stdout, /instructions same:/);
  assert.doesNotMatch(syncVerbose.stdout, /Unchanged: .*--verbose to list/);

  // Clean update --apply after sync shows commit-based completion without static version
  const apply = f.maintain('update', '--apply');
  good(apply);
  const nextShort = command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim().slice(0, 7);
  assert.match(apply.stdout, new RegExp(`Kitto update complete: runtime [0-9a-f]{7}, configuration ${nextShort}\\.`));
  assert.doesNotMatch(apply.stdout, /skill same:/);
  assert.match(apply.stdout, /Unchanged: .*--verbose to list/);
});

test('piAdapter pull preview matches apply when settings.json is unchanged with machine-only packages', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-update-ux-pi-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, 'repo');
  const home = join(base, 'home');
  const bin = join(base, 'bin');
  const piHome = join(home, '.pi/agent');
  const agentsHome = join(home, '.agents');
  mkdirSync(join(source, 'skills'), { recursive: true });
  mkdirSync(piHome, { recursive: true });
  mkdirSync(bin, { recursive: true });
  cpSync(join(repoRoot, 'config'), join(source, 'config'), {
    recursive: true,
    filter: (p: string) => !p.includes('/config/pi/local'),
  });
  const installLog = join(base, 'installs.log');
  writeFileSync(
    join(bin, 'pi'),
    `#!${process.execPath}\nconst fs = require('node:fs');\nif (process.argv[2] === 'list') { if (fs.existsSync(${JSON.stringify(installLog)})) process.stdout.write(fs.readFileSync(${JSON.stringify(installLog)})); process.exit(0); }\nif (process.argv[2] === 'install') { fs.appendFileSync(${JSON.stringify(installLog)}, process.argv[3] + '\\n'); process.exit(0); }\n`,
    { mode: 0o755 },
  );
  // Seed a machine-only package so mergeSettings emits a second informational line even when unchanged
  writeFileSync(join(piHome, 'settings.json'), JSON.stringify({ packages: ['npm:machine-only-pkg'] }, null, 2));
  const env = { ...process.env, HOME: home, SHELL: '/bin/sh', PATH: `${bin}:${process.env.PATH}` };

  const capturePull = (dryRun: boolean, verbose: boolean): string => {
    const lines: string[] = [];
    const origLog = console.log;
    const prevPath = process.env.PATH;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    process.env.PATH = env.PATH;
    try {
      piAdapter('pull', { source, piHome, agentsHome, home, env, dryRun, verbose });
    } finally {
      console.log = origLog;
      process.env.PATH = prevPath;
    }
    return lines.join('\n');
  };

  // First apply converges state (installs repo packages, writes settings.json keeping machine-only-pkg, etc.)
  capturePull(false, false);
  assert.ok(readFileSync(join(piHome, 'settings.json'), 'utf8').includes('npm:machine-only-pkg'));

  // Subsequent non-verbose preview and apply must both collapse settings.json identically (R1)
  const preview = capturePull(true, false);
  const apply = capturePull(false, false);
  assert.equal(apply, preview);
  assert.match(preview, /^pi: unchanged \(\d+ items; --verbose to list\)\.$/);
  assert.doesNotMatch(preview, /settings\.json/);

  // Verbose apply still expands settings.json and reports machine-only packages kept
  const verboseApply = capturePull(false, true);
  assert.match(verboseApply, /settings\.json/);
  assert.match(verboseApply, /machine-only packages kept:.*npm:machine-only-pkg/);
});
