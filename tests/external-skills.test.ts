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
