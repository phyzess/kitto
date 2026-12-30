import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from 'vitest';
import { evaluatePreToolUse, type PreToolUseDecision, type PreToolUseInput } from '../integration/agy-hooks/pre-tool-use.ts';
import { applyExternalSkills, planExternalSkills } from '../lib/external-skills.ts';
import { treeHash } from '../lib/fs-atomic.ts';
import { HOST_NAMES } from '../lib/hosts/registry.ts';
import { configurationPlan, deploy } from '../lib/kitto-sync.ts';
import { INSTRUCTION_BUDGETS } from '../scripts/check-repo.ts';
import { checkSameFamilyReview } from '../skills/dev-orchestration/scripts/family-guard.ts';
import type { State } from '../types/kitto.d.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const checkRepoScript = join(repoRoot, 'scripts/check-repo.ts');
const preToolUseScript = join(repoRoot, 'integration/agy-hooks/pre-tool-use.ts');
const pathsModuleUrl = pathToFileURL(join(repoRoot, 'lib/paths.ts')).href;

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Kitto Fault Test',
      GIT_AUTHOR_EMAIL: 'fault@kitto.local',
      GIT_COMMITTER_NAME: 'Kitto Fault Test',
      GIT_COMMITTER_EMAIL: 'fault@kitto.local',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function createCleanCheckRepoFixture(root: string): void {
  const hostList = HOST_NAMES.join(', ');
  const hostPipe = HOST_NAMES.join('|');
  const hostComma = HOST_NAMES.join(',');

  mkdirSync(join(root, 'config/instructions'), { recursive: true });
  mkdirSync(join(root, 'skills/sample'), { recursive: true });
  mkdirSync(join(root, 'rules'), { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', description: `Hosts: ${hostList}` }, null, 2));
  writeFileSync(join(root, 'README.md'), `# Fixture\nSupports ${hostList}.\n`);
  writeFileSync(join(root, 'bin/kitto.ts'), `export const usage = "--agents ${hostComma} --host ${hostPipe}";\n`);
  writeFileSync(join(root, 'config/instructions/common.md'), '# Shared instructions\nConcise baseline.\n');
  writeFileSync(join(root, 'skills/sample/SKILL.md'), '---\nname: sample\ndescription: Clean fixture skill\n---\n# sample\n');
  writeFileSync(join(root, 'rules/valid.yml'), 'id: valid-rule\nfiles: [bin/kitto.ts]\n');
}

function runCheckRepoDocs(rootDir: string): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [checkRepoScript, 'docs', '--root', rootDir], { encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code ?? 1) : err ? 1 : 0;
      resolve({ status: code, stdout, stderr });
    });
  });
}

test('fault-injection (a): scripts/check-repo.ts fails closed (non-zero exit) on every planted repo-policy fault', async (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-fi-check-repo-')));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const faults: Array<{ id: string; plant: (dir: string) => void; expectError: RegExp }> = [
    {
      id: 'instruction-byte-budget',
      plant: (dir) => {
        writeFileSync(join(dir, 'config/instructions/common.md'), 'x'.repeat(INSTRUCTION_BUDGETS.commonMaxBytes + 1));
      },
      expectError: /config\/instructions\/common\.md: .* exceeds budget/,
    },
    {
      id: 'skill-frontmatter-name-mismatch',
      plant: (dir) => {
        writeFileSync(join(dir, 'skills/sample/SKILL.md'), '---\nname: mismatched-name\ndescription: Valid desc\n---\n# sample\n');
      },
      expectError: /frontmatter name "mismatched-name" does not match directory "sample"/,
    },
    {
      id: 'nonexistent-path-in-rules-yml',
      plant: (dir) => {
        writeFileSync(join(dir, 'rules/broken.yml'), 'id: broken-rule\nfiles: [lib/ghost-module.ts]\n');
      },
      expectError: /referenced files path "lib\/ghost-module\.ts" does not exist/,
    },
    {
      id: 'missing-host-names-doc-parity',
      plant: (dir) => {
        const subset = HOST_NAMES.filter((host) => host !== 'claude').join(', ');
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', description: `Hosts: ${subset}` }, null, 2));
      },
      expectError: /package\.json: description omits host "claude" from HOST_NAMES/,
    },
  ];

  // Prepare clean positive control + all fault fixtures, then run check-repo.ts CLI concurrently
  const cleanDir = join(base, 'clean');
  createCleanCheckRepoFixture(cleanDir);
  const faultDirs = faults.map((fault) => {
    const dir = join(base, fault.id);
    createCleanCheckRepoFixture(dir);
    fault.plant(dir);
    return { fault, dir };
  });

  const [cleanRes, ...faultResults] = await Promise.all([runCheckRepoDocs(cleanDir), ...faultDirs.map(({ dir }) => runCheckRepoDocs(dir))]);
  assert.equal(cleanRes.status, 0, `expected clean fixture to pass, stderr: ${cleanRes.stderr}`);

  let killed = 0;
  for (let i = 0; i < faultDirs.length; i += 1) {
    const { fault } = faultDirs[i];
    const res = faultResults[i];
    assert.notEqual(res.status, 0, `fault "${fault.id}" survived scripts/check-repo.ts (exit 0)`);
    assert.match(res.stderr, fault.expectError, `fault "${fault.id}" stderr did not match expected diagnostic`);
    killed += 1;
  }
  assert.equal(killed, faults.length);
});

test('fault-injection (b): pre-tool-use.ts & family-guard.ts deny 100% of bypass vectors and mutated negative control detects survival', async (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-fi-guards-')));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const preToolVectors: Array<{ id: string; modelName: string; command: string }> = [
    { id: 'gh-auto-bare', modelName: 'gemini-4-neon-high', command: 'gh pr merge 172 --auto --squash' },
    {
      id: 'gh-auto-with-head-commit',
      modelName: 'gemini-4-neon-high',
      command: 'gh pr merge 172 --auto --squash --match-head-commit deadbeef',
    },
    {
      id: 'gh-auto-eq-with-head-commit',
      modelName: 'claude-opus-5-5-high',
      command: 'env GH_TOKEN=tok /usr/bin/gh pr -R phyzess/kitto merge 172 --match-head-commit=deadbeef --auto=true',
    },
    {
      id: 'claude-unrecognized-model',
      modelName: 'claude-opus-5-5-high',
      command: 'claude -p "review this diff" --model custom-mystery-alias',
    },
    {
      id: 'agy-unrecognized-model-google',
      modelName: 'gemini-4-neon-high',
      command: 'agy -p "review this diff" --model custom-mystery-alias',
    },
    {
      id: 'agy-unrecognized-model-anthropic',
      modelName: 'claude-opus-5-5-high',
      command: 'agy -p "review this diff" -m custom-mystery-alias',
    },
    {
      id: 'review-diff-claude-unrecognized-model',
      modelName: 'claude-opus-5-5-high',
      command: 'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host claude --model custom-mystery-alias',
    },
    {
      id: 'review-diff-agy-unrecognized-model',
      modelName: 'gemini-4-neon-high',
      command: 'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host agy --model custom-mystery-alias',
    },
    {
      id: 'run-worker-agy-unrecognized-model',
      modelName: 'gemini-4-neon-high',
      command: 'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model custom-mystery-alias "review"',
    },
  ];

  const runVectorMatrix = (evaluator: (input: PreToolUseInput) => PreToolUseDecision): { killed: number; survived: string[] } => {
    let killed = 0;
    const survived: string[] = [];
    for (const vec of preToolVectors) {
      const decision = evaluator({
        modelName: vec.modelName,
        toolCall: { name: 'run_command', args: { CommandLine: vec.command } },
      });
      if (decision.decision === 'deny') killed += 1;
      else survived.push(vec.id);
    }
    return { killed, survived };
  };

  // Real pre-tool-use.ts must kill 100% of bypass vectors
  const realMatrix = runVectorMatrix((input) => evaluatePreToolUse(input, { env: {} }));
  assert.deepEqual(realMatrix, { killed: preToolVectors.length, survived: [] });

  // family-guard.ts must also deny 100% of same-family unrecognized-model bypasses
  const familyGuardCases = [
    { host: 'claude', model: 'custom-mystery-alias', callerFamily: 'anthropic', toolLabel: 'review-diff' },
    { host: 'agy', model: 'custom-mystery-alias', callerFamily: 'google', toolLabel: 'review-diff' },
    { host: 'agy', model: 'custom-mystery-alias', callerFamily: 'anthropic', toolLabel: 'run-worker' },
    { host: 'codex', model: 'custom-mystery-alias', callerFamily: 'openai', toolLabel: 'review-diff' },
  ];
  for (const params of familyGuardCases) {
    const blocked = checkSameFamilyReview({ ...params, env: {} });
    assert.ok(blocked && blocked.includes('blocked same-family'), `family-guard failed to block ${JSON.stringify(params)}`);
  }

  // Positive control: explicit cross-family recognized model remains allowed
  assert.equal(
    evaluatePreToolUse({
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine: 'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host agy --model claude-opus-5-5-high',
        },
      },
    }).decision,
    'allow',
  );
  assert.equal(
    checkSameFamilyReview({
      host: 'pi',
      model: 'opencode-go/deepseek-v4.1-flash',
      callerFamily: 'google',
      toolLabel: 'review-diff',
      env: {},
    }),
    null,
  );

  // Mutated negative control: weaken pre-tool-use.ts in an isolated temp copy (re-introducing ternary bypass on unrecognized --model
  // and removing --auto denial) and verify our harness catches the mutant survival instead of passing vacuously.
  const originalSource = readFileSync(preToolUseScript, 'utf8');
  const mutatedSource = originalSource
    .replace("import { sameLocation } from '../../lib/paths.ts';", `import { sameLocation } from ${JSON.stringify(pathsModuleUrl)};`)
    .replace(
      'const targetFamily = (requestedModel ? inferFamily(requestedModel) : undefined) ?? defaultHostFamily(host, sessionFamily);',
      'const targetFamily = requestedModel ? inferFamily(requestedModel) : defaultHostFamily(host, sessionFamily);',
    )
    .replace("if (word === '--auto' || word.startsWith('--auto=')) {", "if (word === '--never-matches-auto') {");
  assert.notEqual(mutatedSource, originalSource, 'negative-control mutation must change source');

  const mutantFile = join(base, 'pre-tool-use.mutant.ts');
  writeFileSync(mutantFile, mutatedSource, 'utf8');

  const mutantMod = (await import(pathToFileURL(mutantFile).href)) as {
    evaluatePreToolUse: (input: PreToolUseInput) => PreToolUseDecision;
  };
  const mutantMatrix = runVectorMatrix((input) => mutantMod.evaluatePreToolUse(input));
  assert.ok(mutantMatrix.survived.length > 0, 'negative-control mutant should allow weakened bypass vectors to survive');
  assert.ok(
    mutantMatrix.survived.includes('gh-auto-with-head-commit'),
    `expected gh-auto-with-head-commit survival: ${mutantMatrix.survived}`,
  );
  assert.ok(
    mutantMatrix.survived.includes('run-worker-agy-unrecognized-model'),
    `expected run-worker-agy-unrecognized-model survival: ${mutantMatrix.survived}`,
  );
  assert.throws(
    () => assert.deepEqual(mutantMatrix, { killed: preToolVectors.length, survived: [] }),
    'matrix assertion must fail on weakened negative control',
  );
});

test('fault-injection (c): kitto-sync.ts & external-skills.ts handle unowned collision, broken partial cache, and tampered external skill without deadlocking while preserving ownership', async (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-fi-sync-')));
  const prevKittoHome = process.env.KITTO_HOME;
  const tempKittoHome = join(base, 'kitto-home');
  process.env.KITTO_HOME = tempKittoHome;
  t.onTestFinished(() => {
    if (prevKittoHome === undefined) delete process.env.KITTO_HOME;
    else process.env.KITTO_HOME = prevKittoHome;
    rmSync(base, { recursive: true, force: true });
  });

  const source = join(base, 'source');
  const agentsHome = join(base, 'agents');
  const claudeHome = join(base, 'claude');
  mkdirSync(join(source, 'config/instructions'), { recursive: true });
  mkdirSync(join(source, 'skills/clean-skill'), { recursive: true });
  mkdirSync(join(source, 'skills/colliding-skill'), { recursive: true });
  mkdirSync(join(source, 'skills/owned-skill'), { recursive: true });
  mkdirSync(tempKittoHome, { recursive: true });

  // Make temp source a real git repo for sourceRevision() inside deploy()
  runGit(source, ['init', '-b', 'main']);
  writeFileSync(join(source, 'config/instructions/common.md'), '# Common\n');
  writeFileSync(join(source, 'skills/clean-skill/SKILL.md'), '---\nname: clean-skill\ndescription: Clean\n---\nClean body\n');
  writeFileSync(join(source, 'skills/colliding-skill/SKILL.md'), '---\nname: colliding-skill\ndescription: Source\n---\nSource body\n');
  writeFileSync(join(source, 'skills/owned-skill/SKILL.md'), '---\nname: owned-skill\ndescription: Owned\n---\nOwned v1\n');
  runGit(source, ['add', '.']);
  runGit(source, ['commit', '-m', 'init source']);

  // Plant pre-existing unowned skill collision AND pre-existing owned skill in target
  mkdirSync(join(agentsHome, 'skills/colliding-skill'), { recursive: true });
  writeFileSync(join(agentsHome, 'skills/colliding-skill/SKILL.md'), 'USER CUSTOM UNOWNED SKILL\n');
  mkdirSync(join(agentsHome, 'skills/owned-skill'), { recursive: true });
  writeFileSync(join(agentsHome, 'skills/owned-skill/SKILL.md'), '---\nname: owned-skill\ndescription: Owned\n---\nOwned v1\n');
  const ownedInitialHash = await treeHash(join(source, 'skills/owned-skill'));

  const syncState: State = {
    schema: 2,
    source,
    agents: [],
    agentsHome,
    ready: true,
    owned: {
      skill: {
        shared: {
          'owned-skill': { status: 'owned', hash: ownedInitialHash },
        },
      },
    },
  };

  // Fault c-1: Unowned skill collision must produce non-deadlocking `conflict`, still deploy clean-skill, and preserve user content + ownership
  const syncPlan = await configurationPlan(syncState);
  const sharedPlans = syncPlan.groups.find((g) => g.name === 'shared')?.plans ?? [];
  assert.equal(sharedPlans.find((p) => p.name === 'colliding-skill')?.action, 'conflict');
  assert.equal(sharedPlans.find((p) => p.name === 'clean-skill')?.action, 'copy');
  assert.equal(sharedPlans.find((p) => p.name === 'owned-skill')?.action, 'same');

  await deploy(syncState, true, syncPlan);
  assert.equal(readFileSync(join(agentsHome, 'skills/colliding-skill/SKILL.md'), 'utf8'), 'USER CUSTOM UNOWNED SKILL\n');
  assert.equal(existsSync(join(agentsHome, 'skills/clean-skill/SKILL.md')), true);
  assert.equal(syncState.owned?.skill?.shared?.['colliding-skill'], undefined, 'unowned colliding skill must not be marked owned');
  assert.equal(syncState.owned?.skill?.shared?.['owned-skill']?.hash, ownedInitialHash, 'existing ownership must be preserved');
  assert.ok(syncState.owned?.skill?.shared?.['clean-skill']?.hash, 'clean-skill must be recorded as owned');

  // Set up two external skills in local git repos for faults c-2 and c-3
  const makeExtRepo = (name: string, body: string) => {
    const repoDir = join(base, `ext-repo-${name}`);
    mkdirSync(join(repoDir, 'skills', name), { recursive: true });
    runGit(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: External ${name}\n---\n${body}\n`);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', `init ${name}`]);
    return { repoDir, commit: runGit(repoDir, ['rev-parse', 'HEAD']) };
  };

  const alpha = makeExtRepo('ext-alpha', 'Alpha v1');
  const beta = makeExtRepo('ext-beta', 'Beta v1');
  const manifestPath = join(source, 'config/external-skills.json');
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema: 1,
        skills: [
          { name: 'ext-alpha', repo: alpha.repoDir, ref: alpha.commit, subdir: 'skills/ext-alpha' },
          { name: 'ext-beta', repo: beta.repoDir, ref: beta.commit, subdir: 'skills/ext-beta' },
        ],
      },
      null,
      2,
    ),
  );

  const extState: State = {
    schema: 2,
    source,
    agents: ['agy', 'claude'],
    agentsHome,
    claudeHome,
  };

  const initialExtPlan = await planExternalSkills(extState, { home: tempKittoHome });
  await applyExternalSkills(extState, initialExtPlan, { log: () => {}, warn: () => {} });
  const alphaOriginalHash = extState.owned?.skill?.['external-shared']?.['ext-alpha']?.hash;
  const betaOriginalHash = extState.owned?.skill?.['external-shared']?.['ext-beta']?.hash;
  assert.ok(alphaOriginalHash && betaOriginalHash, 'initial external skills must record ownership hashes');

  // Fault c-2: Broken partial cache (corrupted .git/HEAD + missing SKILL.md) + unreachable ref must fail non-fatally and preserve ownership
  const alphaCacheDir = initialExtPlan.items.find((i) => i.name === 'ext-alpha')!.cacheDir;
  rmSync(join(alphaCacheDir, 'skills/ext-alpha/SKILL.md'), { force: true });
  writeFileSync(join(alphaCacheDir, '.git/HEAD'), 'corrupted-partial-ref\n');

  // First verify broken partial cache with an unreachable ref skips non-fatally and preserves prior ownership + deployed target
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [
        { name: 'ext-alpha', repo: alpha.repoDir, ref: '0000000000000000000000000000000000000000', subdir: 'skills/ext-alpha' },
        { name: 'ext-beta', repo: beta.repoDir, ref: beta.commit, subdir: 'skills/ext-beta' },
      ],
    }),
  );
  const brokenCacheWarnings: string[] = [];
  await applyExternalSkills(extState, await planExternalSkills(extState, { home: tempKittoHome }), {
    log: () => {},
    warn: (...args) => brokenCacheWarnings.push(args.join(' ')),
  });
  assert.ok(brokenCacheWarnings.some((w) => w.includes('external-skill skipped: ext-alpha')));
  assert.match(readFileSync(join(agentsHome, 'skills/ext-alpha/SKILL.md'), 'utf8'), /Alpha v1/);
  assert.equal(extState.owned?.skill?.['external-shared']?.['ext-alpha']?.hash, alphaOriginalHash);

  // Then verify broken partial cache recovers automatically once valid ref is restored (and updates to v2 cleanly)
  writeFileSync(join(alpha.repoDir, 'skills/ext-alpha/SKILL.md'), '---\nname: ext-alpha\ndescription: External ext-alpha\n---\nAlpha v2\n');
  runGit(alpha.repoDir, ['add', '.']);
  runGit(alpha.repoDir, ['commit', '-m', 'bump alpha v2']);
  const alphaV2 = runGit(alpha.repoDir, ['rev-parse', 'HEAD']);

  // Fault c-3: Tampered external skill on disk (ext-beta) alongside healthy update (ext-alpha)
  writeFileSync(join(agentsHome, 'skills/ext-beta/SKILL.md'), 'TAMPERED EXTERNAL SKILL\n');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      skills: [
        { name: 'ext-alpha', repo: alpha.repoDir, ref: alphaV2, subdir: 'skills/ext-alpha' },
        { name: 'ext-beta', repo: beta.repoDir, ref: beta.commit, subdir: 'skills/ext-beta' },
      ],
    }),
  );

  const mixedPlan = await planExternalSkills(extState, { home: tempKittoHome });
  assert.equal(mixedPlan.items.find((i) => i.group === 'external-shared' && i.name === 'ext-beta')?.action, 'conflict');
  assert.equal(mixedPlan.items.find((i) => i.group === 'external-shared' && i.name === 'ext-alpha')?.action, 'materialize');

  await applyExternalSkills(extState, mixedPlan, { log: () => {}, warn: () => {} });

  // Non-deadlocking: ext-alpha updated cleanly to v2, while tampered ext-beta was preserved AND kept its prior ownership hash
  assert.match(readFileSync(join(agentsHome, 'skills/ext-alpha/SKILL.md'), 'utf8'), /Alpha v2/);
  assert.equal(readFileSync(join(agentsHome, 'skills/ext-beta/SKILL.md'), 'utf8'), 'TAMPERED EXTERNAL SKILL\n');
  assert.equal(
    extState.owned?.skill?.['external-shared']?.['ext-beta']?.hash,
    betaOriginalHash,
    'tampered external skill must preserve prior ownership hash on conflict',
  );
  assert.notEqual(
    extState.owned?.skill?.['external-shared']?.['ext-alpha']?.hash,
    alphaOriginalHash,
    'healthy sibling external skill must advance ownership hash',
  );
});
