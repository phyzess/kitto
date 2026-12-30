import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';
import {
  applyExternalSkills,
  formatExternalSkillsPlan,
  loadExternalSkillsManifest,
  planExternalSkills,
  validateExternalSkillsManifest,
} from '../lib/external-skills.ts';
import type { State } from '../types/kitto.d.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Kitto Test',
      GIT_AUTHOR_EMAIL: 'test@kitto.local',
      GIT_COMMITTER_NAME: 'Kitto Test',
      GIT_COMMITTER_EMAIL: 'test@kitto.local',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeSkillRepo(root: string, name: string, subdir: string, fmName: string, body: string): { repoDir: string; commit: string } {
  const repoDir = join(root, `remote-${name}`);
  mkdirSync(join(repoDir, subdir), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  writeFileSync(join(repoDir, subdir, 'SKILL.md'), `---\nname: ${fmName}\ndescription: External ${fmName}\n---\n${body}\n`);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', `add ${fmName}`]);
  const commit = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, commit };
}

test('repository config/external-skills.json is valid and validator rejects malformed manifests', async () => {
  const entries = await loadExternalSkillsManifest(repoRoot);
  assert.ok(entries.length >= 2);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['impeccable', 'better-accessibility'],
  );

  assert.throws(() => validateExternalSkillsManifest({ schema: 2, skills: [] }), /schema must be 1/);
  assert.throws(
    () => validateExternalSkillsManifest({ schema: 1, skills: [{ name: '../evil', repo: 'x', ref: 'a', subdir: 's' }] }),
    /Invalid external skill name/,
  );
  assert.throws(
    () =>
      validateExternalSkillsManifest({
        schema: 1,
        skills: [
          { name: 'dup', repo: 'x', ref: 'a', subdir: 's' },
          { name: 'dup', repo: 'y', ref: 'b', subdir: 's' },
        ],
      }),
    /Duplicate external skill name/,
  );
  assert.throws(
    () => validateExternalSkillsManifest({ schema: 1, skills: [{ name: 'ok', repo: 'x', ref: 'a', subdir: '../escape' }] }),
    /Invalid subdir/,
  );
});

test('external skills materialize across ~/.agents/skills and ~/.claude/skills, enforce name==dirName, handle conflicts/--adopt, and prune removals', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  const goodRepo = makeSkillRepo(base, 'good', 'skills/design-a', 'design-a', 'Design A body');
  const mismatchRepo = makeSkillRepo(base, 'bad', 'skills/bad-dir', 'different-name', 'Mismatch body');

  writeFileSync(
    join(source, 'config/external-skills.json'),
    JSON.stringify(
      {
        schema: 1,
        skills: [
          { name: 'design-a', repo: goodRepo.repoDir, ref: goodRepo.commit, subdir: 'skills/design-a' },
          { name: 'bad-dir', repo: mismatchRepo.repoDir, ref: mismatchRepo.commit, subdir: 'skills/bad-dir' },
        ],
      },
      null,
      2,
    ),
  );

  const state: State = {
    schema: 2,
    source,
    agents: ['agy', 'claude'],
    agentsHome,
    claudeHome,
  };

  // Preview is read-only
  const preview = await planExternalSkills(state, { home, backupStamp: '2026-01-01T00-00-00-000Z' });
  assert.equal(preview.items.length, 4);
  assert.ok(preview.items.every((item) => item.action === 'materialize'));
  assert.equal(existsSync(join(agentsHome, 'skills/design-a')), false);

  // Apply materializes valid skill into BOTH shared and claude, rejects mismatched name non-fatally
  const warnings: string[] = [];
  await applyExternalSkills(state, preview, { warn: (...args) => warnings.push(args.join(' ')) });
  assert.equal(existsSync(join(agentsHome, 'skills/design-a/SKILL.md')), true);
  assert.equal(existsSync(join(claudeHome, 'skills/design-a/SKILL.md')), true);
  assert.equal(existsSync(join(agentsHome, 'skills/bad-dir')), false);
  assert.ok(warnings.some((line) => line.includes('frontmatter name "different-name" does not match "bad-dir"')));

  // Second plan reports 'same' for materialized skill and 'invalid' for cached mismatch
  const second = await planExternalSkills(state, { home });
  const designItems = second.items.filter((item) => item.name === 'design-a');
  assert.deepEqual(
    designItems.map((item) => item.action),
    ['same', 'same'],
  );
  const badItems = second.items.filter((item) => item.name === 'bad-dir');
  assert.deepEqual(
    badItems.map((item) => item.action),
    ['invalid', 'invalid'],
  );
  const logs: string[] = [];
  const unchanged = formatExternalSkillsPlan(second, { verbose: false, log: (...a) => logs.push(a.join(' ')), warn: () => {} });
  assert.equal(unchanged, 2);

  // Local edit triggers non-fatal conflict; --adopt backs up and restores declared version
  writeFileSync(join(agentsHome, 'skills/design-a/SKILL.md'), 'local override\n');
  const conflictPlan = await planExternalSkills(state, { home });
  assert.equal(conflictPlan.items.find((i) => i.group === 'external-shared' && i.name === 'design-a')?.action, 'conflict');

  const adoptPlan = await planExternalSkills(state, { home, adopt: true, backupStamp: '2026-01-02T00-00-00-000Z' });
  const adoptItem = adoptPlan.items.find((i) => i.group === 'external-shared' && i.name === 'design-a');
  assert.equal(adoptItem?.action, 'adopt');
  assert.ok(adoptItem?.backupPath);
  await applyExternalSkills(state, adoptPlan, { adopt: true, warn: () => {} });
  assert.match(readFileSync(join(agentsHome, 'skills/design-a/SKILL.md'), 'utf8'), /Design A body/);
  assert.equal(readFileSync(join(adoptItem!.backupPath!, 'SKILL.md'), 'utf8'), 'local override\n');

  // Removing skill from manifest removes unmodified owned copies cleanly
  writeFileSync(join(source, 'config/external-skills.json'), JSON.stringify({ schema: 1, skills: [] }));
  const removePlan = await planExternalSkills(state, { home });
  assert.deepEqual(
    removePlan.items.map((item) => item.action),
    ['remove', 'remove'],
  );
  await applyExternalSkills(state, removePlan, { warn: () => {} });
  assert.equal(existsSync(join(agentsHome, 'skills/design-a')), false);
  assert.equal(existsSync(join(claudeHome, 'skills/design-a')), false);
});

test('transient offline/failed materialize preserves prior ownership so subsequent ref update succeeds without false conflict', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-offline-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  // Commit v1 in local git repo and materialize online
  const repo = makeSkillRepo(base, 'evolving', 'skills/design-b', 'design-b', 'Design B v1');
  const manifestPath = join(source, 'config/external-skills.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'design-b', repo: repo.repoDir, ref: repo.commit, subdir: 'skills/design-b' }] }),
  );
  const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };
  await applyExternalSkills(state, await planExternalSkills(state, { home }), { warn: () => {} });
  assert.match(readFileSync(join(agentsHome, 'skills/design-b/SKILL.md'), 'utf8'), /Design B v1/);

  // Simulate transient failure (e.g. offline/unreachable ref) on bump
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [{ name: 'design-b', repo: repo.repoDir, ref: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', subdir: 'skills/design-b' }],
    }),
  );
  const offlineWarnings: string[] = [];
  await applyExternalSkills(state, await planExternalSkills(state, { home }), { warn: (...a) => offlineWarnings.push(a.join(' ')) });
  assert.ok(offlineWarnings.some((line) => line.includes('external-skill skipped: design-b')));
  // Ownership of v1 must still be preserved in state
  assert.ok(state.owned?.skill?.['external-shared']?.['design-b']?.hash);
  assert.ok(state.owned?.skill?.['external-claude']?.['design-b']?.hash);

  // Now commit v2 in remote repo and point manifest at v2 — must update cleanly without --adopt or false conflict
  writeFileSync(join(repo.repoDir, 'skills/design-b/SKILL.md'), '---\nname: design-b\ndescription: External design-b\n---\nDesign B v2\n');
  git(repo.repoDir, ['add', '.']);
  git(repo.repoDir, ['commit', '-m', 'bump to v2']);
  const v2Commit = git(repo.repoDir, ['rev-parse', 'HEAD']);
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'design-b', repo: repo.repoDir, ref: v2Commit, subdir: 'skills/design-b' }] }),
  );

  const recoveryWarnings: string[] = [];
  await applyExternalSkills(state, await planExternalSkills(state, { home }), { warn: (...a) => recoveryWarnings.push(a.join(' ')) });
  assert.deepEqual(recoveryWarnings, []);
  assert.match(readFileSync(join(agentsHome, 'skills/design-b/SKILL.md'), 'utf8'), /Design B v2/);
  assert.match(readFileSync(join(claudeHome, 'skills/design-b/SKILL.md'), 'utf8'), /Design B v2/);
});

test('same repo at different refs uses isolated cache dirs, materialize+adopt always backs up, and empty manifest prunes absent targets', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-multi-ref-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  const repo = makeSkillRepo(base, 'shared-repo', 'skills/skill-v1', 'skill-v1', 'Content from ref1');
  const ref1 = repo.commit;
  mkdirSync(join(repo.repoDir, 'skills/skill-v2'), { recursive: true });
  writeFileSync(
    join(repo.repoDir, 'skills/skill-v1/SKILL.md'),
    '---\nname: skill-v1\ndescription: External skill-v1\n---\nMutated at ref2\n',
  );
  writeFileSync(
    join(repo.repoDir, 'skills/skill-v2/SKILL.md'),
    '---\nname: skill-v2\ndescription: External skill-v2\n---\nContent from ref2\n',
  );
  git(repo.repoDir, ['add', '.']);
  git(repo.repoDir, ['commit', '-m', 'add v2 and mutate v1']);
  const ref2 = git(repo.repoDir, ['rev-parse', 'HEAD']);

  const manifestPath = join(source, 'config/external-skills.json');
  const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };

  // Seed cache for ref1 first, then add ref2 from the SAME repo and apply both
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'skill-v1', repo: repo.repoDir, ref: ref1, subdir: 'skills/skill-v1' }] }),
  );
  await applyExternalSkills(state, await planExternalSkills(state, { home }), { warn: () => {} });

  // Delete skill-v1 target so it plans as 'copy' from ref1 while skill-v2 plans as 'materialize' at ref2
  rmSync(join(agentsHome, 'skills/skill-v1'), { recursive: true, force: true });
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [
        { name: 'skill-v2', repo: repo.repoDir, ref: ref2, subdir: 'skills/skill-v2' },
        { name: 'skill-v1', repo: repo.repoDir, ref: ref1, subdir: 'skills/skill-v1' },
      ],
    }),
  );
  const multiPlan = await planExternalSkills(state, { home });
  assert.notEqual(
    multiPlan.items.find((i) => i.name === 'skill-v1')?.cacheDir,
    multiPlan.items.find((i) => i.name === 'skill-v2')?.cacheDir,
  );
  await applyExternalSkills(state, multiPlan, { warn: () => {} });
  assert.match(readFileSync(join(agentsHome, 'skills/skill-v1/SKILL.md'), 'utf8'), /Content from ref1/);
  assert.match(readFileSync(join(agentsHome, 'skills/skill-v2/SKILL.md'), 'utf8'), /Content from ref2/);
  assert.match(readFileSync(join(claudeHome, 'skills/skill-v1/SKILL.md'), 'utf8'), /Content from ref1/);
  assert.match(readFileSync(join(claudeHome, 'skills/skill-v2/SKILL.md'), 'utf8'), /Content from ref2/);

  // Plan with adopt: false, then apply with adopt: true on a pre-existing unowned target: backup must still be created
  const repo3 = makeSkillRepo(base, 'adopt-fallback', 'skills/skill-v3', 'skill-v3', 'Upstream v3');
  mkdirSync(join(agentsHome, 'skills/skill-v3'), { recursive: true });
  writeFileSync(join(agentsHome, 'skills/skill-v3/SKILL.md'), 'Local unmanaged v3\n');
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'skill-v3', repo: repo3.repoDir, ref: repo3.commit, subdir: 'skills/skill-v3' }] }),
  );
  const noAdoptPlan = await planExternalSkills(state, { home, adopt: false });
  assert.equal(noAdoptPlan.items.find((i) => i.name === 'skill-v3')?.backupPath, undefined);
  await applyExternalSkills(state, noAdoptPlan, { adopt: true, warn: () => {} });
  assert.match(readFileSync(join(agentsHome, 'skills/skill-v3/SKILL.md'), 'utf8'), /Upstream v3/);
  const backupRoot = join(home, 'backups/skills/external-shared');
  assert.equal(existsSync(backupRoot), true);

  // Manually delete targets and clear manifest: stale ownership must be pruned even when plan.items is empty
  rmSync(join(agentsHome, 'skills/skill-v3'), { recursive: true, force: true });
  rmSync(join(claudeHome, 'skills/skill-v3'), { recursive: true, force: true });
  writeFileSync(manifestPath, JSON.stringify({ schema: 1, skills: [] }));
  const emptyPlan = await planExternalSkills(state, { home });
  assert.equal(emptyPlan.items.length, 0);
  await applyExternalSkills(state, emptyPlan, { warn: () => {} });
  assert.deepEqual(state.owned?.skill?.['external-shared'], {});
  assert.deepEqual(state.owned?.skill?.['external-claude'], {});
});

test('sparse checkout materializes only declared subdir and emits progress log before network fetch', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-sparse-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  const repoDir = join(base, 'remote-monorepo');
  mkdirSync(join(repoDir, 'skills/design-a'), { recursive: true });
  mkdirSync(join(repoDir, 'skills/other-skill'), { recursive: true });
  mkdirSync(join(repoDir, 'unrelated-top'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  writeFileSync(join(repoDir, 'skills/design-a/SKILL.md'), '---\nname: design-a\ndescription: A\n---\nBody A\n');
  writeFileSync(join(repoDir, 'skills/other-skill/SKILL.md'), '---\nname: other-skill\ndescription: Other\n---\nOther\n');
  writeFileSync(join(repoDir, 'unrelated-top/large.txt'), 'should not be checked out\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init monorepo']);
  const commit = git(repoDir, ['rev-parse', 'HEAD']);

  const manifestPath = join(source, 'config/external-skills.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'design-a', repo: repoDir, ref: commit, subdir: 'skills/design-a' }] }),
  );
  const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };

  const plan = await planExternalSkills(state, { home });
  const cacheDir = plan.items[0]!.cacheDir;
  const events: string[] = [];
  await applyExternalSkills(state, plan, {
    log: (...args) => events.push(`log:${args.join(' ')}`),
    warn: (...args) => events.push(`warn:${args.join(' ')}`),
  });

  // Declared subdir materialized; unrelated top-level and sibling dirs absent in cacheDir
  assert.equal(existsSync(join(cacheDir, 'skills/design-a/SKILL.md')), true);
  assert.equal(existsSync(join(cacheDir, 'unrelated-top')), false);
  assert.equal(existsSync(join(cacheDir, 'skills/other-skill')), false);
  assert.match(readFileSync(join(agentsHome, 'skills/design-a/SKILL.md'), 'utf8'), /Body A/);
  assert.match(readFileSync(join(claudeHome, 'skills/design-a/SKILL.md'), 'utf8'), /Body A/);

  // Exactly one progress log emitted across external-shared + external-claude
  assert.deepEqual(events, [`log:external-skill fetching: design-a (${repoDir} @ ${commit.slice(0, 7)})...`]);

  // Verify progress log is emitted BEFORE network fetch fails on an unreachable repo
  const unreachableRepo = join(base, 'does-not-exist.git');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [{ name: 'missing-remote', repo: unreachableRepo, ref: commit, subdir: 'skills/missing-remote' }],
    }),
  );
  const failEvents: string[] = [];
  await applyExternalSkills(state, await planExternalSkills(state, { home }), {
    log: (...args) => failEvents.push(`log:${args.join(' ')}`),
    warn: (...args) => failEvents.push(`warn:${args.join(' ')}`),
  });
  assert.equal(failEvents[0], `log:external-skill fetching: missing-remote (${unreachableRepo} @ ${commit.slice(0, 7)})...`);
  assert.ok(failEvents.some((line) => line.startsWith('warn:external-skill skipped: missing-remote')));
});

test('two skills sharing the same (repo, ref) with different subdirs both materialize cleanly via sparse-checkout add', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-shared-ref-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  const repoDir = join(base, 'remote-multi-skill');
  mkdirSync(join(repoDir, 'skills/skill-one'), { recursive: true });
  mkdirSync(join(repoDir, '.agents/skills/skill-two'), { recursive: true });
  mkdirSync(join(repoDir, 'unrelated-docs'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  writeFileSync(join(repoDir, 'skills/skill-one/SKILL.md'), '---\nname: skill-one\ndescription: One\n---\nSkill One\n');
  writeFileSync(join(repoDir, '.agents/skills/skill-two/SKILL.md'), '---\nname: skill-two\ndescription: Two\n---\nSkill Two\n');
  writeFileSync(join(repoDir, 'unrelated-docs/guide.md'), 'unrelated\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'add two skills']);
  const commit = git(repoDir, ['rev-parse', 'HEAD']);

  const manifestPath = join(source, 'config/external-skills.json');
  const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };

  // Materialize skill-one first
  writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, skills: [{ name: 'skill-one', repo: repoDir, ref: commit, subdir: 'skills/skill-one' }] }),
  );
  const firstPlan = await planExternalSkills(state, { home });
  const cacheDir = firstPlan.items[0]!.cacheDir;
  const warnings: string[] = [];
  await applyExternalSkills(state, firstPlan, { log: () => {}, warn: (...a) => warnings.push(a.join(' ')) });
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(join(cacheDir, 'skills/skill-one/SKILL.md')), true);
  assert.equal(existsSync(join(cacheDir, '.agents/skills/skill-two/SKILL.md')), false);
  assert.equal(existsSync(join(cacheDir, 'unrelated-docs')), false);

  // Add skill-two pointing at the SAME (repo, ref) with a different subdir — must add without clobbering skill-one
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [
        { name: 'skill-one', repo: repoDir, ref: commit, subdir: 'skills/skill-one' },
        { name: 'skill-two', repo: repoDir, ref: commit, subdir: '.agents/skills/skill-two' },
      ],
    }),
  );
  const secondPlan = await planExternalSkills(state, { home });
  assert.equal(secondPlan.items.find((i) => i.name === 'skill-one')?.action, 'same');
  assert.equal(secondPlan.items.find((i) => i.name === 'skill-two')?.action, 'materialize');
  assert.equal(secondPlan.items.find((i) => i.name === 'skill-two')?.cacheDir, cacheDir);

  const secondWarnings: string[] = [];
  await applyExternalSkills(state, secondPlan, { log: () => {}, warn: (...a) => secondWarnings.push(a.join(' ')) });
  assert.deepEqual(secondWarnings, []);
  assert.equal(existsSync(join(cacheDir, 'skills/skill-one/SKILL.md')), true);
  assert.equal(existsSync(join(cacheDir, '.agents/skills/skill-two/SKILL.md')), true);
  assert.equal(existsSync(join(cacheDir, 'unrelated-docs')), false);
  assert.match(readFileSync(join(agentsHome, 'skills/skill-one/SKILL.md'), 'utf8'), /Skill One/);
  assert.match(readFileSync(join(agentsHome, 'skills/skill-two/SKILL.md'), 'utf8'), /Skill Two/);
  assert.match(readFileSync(join(claudeHome, 'skills/skill-two/SKILL.md'), 'utf8'), /Skill Two/);

  // Both skills materialized together in one fresh apply also work without clobbering
  const freshHome = join(base, 'fresh-home');
  const freshAgents = join(base, 'fresh-agents');
  const freshClaude = join(base, 'fresh-claude');
  mkdirSync(freshHome, { recursive: true });
  const freshState: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome: freshAgents, claudeHome: freshClaude };
  const freshPlan = await planExternalSkills(freshState, { home: freshHome });
  const freshWarnings: string[] = [];
  await applyExternalSkills(freshState, freshPlan, { log: () => {}, warn: (...a) => freshWarnings.push(a.join(' ')) });
  assert.deepEqual(freshWarnings, []);
  const freshCacheDir = freshPlan.items[0]!.cacheDir;
  assert.equal(existsSync(join(freshCacheDir, 'skills/skill-one/SKILL.md')), true);
  assert.equal(existsSync(join(freshCacheDir, '.agents/skills/skill-two/SKILL.md')), true);
  assert.equal(existsSync(join(freshCacheDir, 'unrelated-docs')), false);
  assert.match(readFileSync(join(freshAgents, 'skills/skill-one/SKILL.md'), 'utf8'), /Skill One/);
  assert.match(readFileSync(join(freshAgents, 'skills/skill-two/SKILL.md'), 'utf8'), /Skill Two/);
});

test('recovers cleanly from interrupted or partial cacheDir states', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-recovery-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const repo = makeSkillRepo(base, 'recoverable', 'skills/recover-me', 'recover-me', 'Recovered body');

  const cases: Array<{ label: string; corrupt: (cacheDir: string) => void }> = [
    {
      label: 'non-git partial dir',
      corrupt: (cacheDir) => {
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(join(cacheDir, 'partial.tmp'), 'interrupted');
      },
    },
    {
      label: 'broken empty .git dir',
      corrupt: (cacheDir) => {
        mkdirSync(join(cacheDir, '.git'), { recursive: true });
      },
    },
    {
      label: 'git init with origin but no HEAD commit',
      corrupt: (cacheDir) => {
        mkdirSync(cacheDir, { recursive: true });
        git(cacheDir, ['init']);
        git(cacheDir, ['remote', 'add', 'origin', repo.repoDir]);
      },
    },
  ];

  for (const [idx, scenario] of cases.entries()) {
    const sub = join(base, `case-${idx}`);
    const source = join(sub, 'source');
    const home = join(sub, 'kitto-home');
    const agentsHome = join(sub, 'agents');
    const claudeHome = join(sub, 'claude');
    mkdirSync(join(source, 'config'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(source, 'config/external-skills.json'),
      JSON.stringify({ schema: 1, skills: [{ name: 'recover-me', repo: repo.repoDir, ref: repo.commit, subdir: 'skills/recover-me' }] }),
    );
    const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };

    const initialPlan = await planExternalSkills(state, { home });
    const cacheDir = initialPlan.items[0]!.cacheDir;
    scenario.corrupt(cacheDir);

    const planAfterCorrupt = await planExternalSkills(state, { home });
    assert.equal(planAfterCorrupt.items[0]?.action, 'materialize', `${scenario.label}: expected materialize`);
    const warnings: string[] = [];
    await applyExternalSkills(state, planAfterCorrupt, { log: () => {}, warn: (...a) => warnings.push(a.join(' ')) });
    assert.deepEqual(warnings, [], `${scenario.label}: expected zero warnings`);
    assert.match(readFileSync(join(agentsHome, 'skills/recover-me/SKILL.md'), 'utf8'), /Recovered body/, scenario.label);
    assert.match(readFileSync(join(claudeHome, 'skills/recover-me/SKILL.md'), 'utf8'), /Recovered body/, scenario.label);
    assert.equal(existsSync(join(cacheDir, 'partial.tmp')), false, `${scenario.label}: leftover partial file removed`);
  }
});

test('branch and tag refs materialize via shallow sparse fetch and hit cache on subsequent plans', async (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-ext-skills-symbolic-ref-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const source = join(base, 'source');
  const home = join(base, 'kitto-home');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(home, { recursive: true });

  const repo = makeSkillRepo(base, 'symbolic', 'skills/sym-skill', 'sym-skill', 'Symbolic v1');
  git(repo.repoDir, ['tag', '-a', 'v1.0.0', '-m', 'release v1.0.0']);

  const manifestPath = join(source, 'config/external-skills.json');
  const state: State = { schema: 2, source, agents: ['agy', 'claude'], agentsHome, claudeHome };

  for (const symbolicRef of ['main', 'v1.0.0']) {
    writeFileSync(
      manifestPath,
      JSON.stringify({ schema: 1, skills: [{ name: 'sym-skill', repo: repo.repoDir, ref: symbolicRef, subdir: 'skills/sym-skill' }] }),
    );
    const firstPlan = await planExternalSkills(state, { home });
    assert.equal(firstPlan.items[0]?.action, 'materialize', `${symbolicRef}: first plan should materialize`);
    const warnings: string[] = [];
    await applyExternalSkills(state, firstPlan, { log: () => {}, warn: (...a) => warnings.push(a.join(' ')) });
    assert.deepEqual(warnings, [], `${symbolicRef}: expected zero warnings`);
    assert.match(readFileSync(join(agentsHome, 'skills/sym-skill/SKILL.md'), 'utf8'), /Symbolic v1/);

    const secondPlan = await planExternalSkills(state, { home });
    assert.deepEqual(
      secondPlan.items.map((item) => item.action),
      ['same', 'same'],
      `${symbolicRef}: second plan should hit cache without refetching`,
    );
  }
});
