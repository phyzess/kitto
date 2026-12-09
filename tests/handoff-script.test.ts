import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { sameLocation } from '../lib/paths.ts';

const script = fileURLToPath(new URL('../skills/context-budget/scripts/handoff.ts', import.meta.url));
const hindsightScript = fileURLToPath(new URL('../skills/hindsight/scripts/hindsight.ts', import.meta.url));

type Fixture = {
  root: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  run(args: string[], envOverride?: NodeJS.ProcessEnv): SpawnSyncReturns<string>;
};

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'kitto-handoff-'));
  assert.match(relative(base, root), /^kitto-handoff-[^/]+$/);
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '--initial-branch', 'main']);
  git(repo, ['config', 'user.email', 'kitto@example.test']);
  git(repo, ['config', 'user.name', 'Kitto Test']);
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'initial commit']);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, 'home'),
    XDG_DATA_HOME: join(root, 'xdg-data'),
    KITTO_HOME: join(root, 'kitto-home'),
  };
  delete env.KITTO_VAULT_DIR;
  mkdirSync(env.HOME as string, { recursive: true });
  mkdirSync(env.XDG_DATA_HOME as string, { recursive: true });
  mkdirSync(env.KITTO_HOME as string, { recursive: true });

  return {
    root,
    repo,
    env,
    run(args: string[], envOverride?: NodeJS.ProcessEnv) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        env: envOverride ? { ...env, ...envOverride } : env,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    },
  };
}

test('handoff reports clean and dirty Git facts as Markdown and JSON', (t) => {
  const f = fixture(t);
  const clean = f.run(['--dir', f.repo, '--ticket', 'KIT-7', '--goal', 'finish the doctor checks', '--verify', 'npm run check', '--json']);
  assert.equal(clean.status, 0, clean.stderr);
  const cleanReport = JSON.parse(clean.stdout);
  assert.equal(cleanReport.repo, 'repo');
  assert.equal(cleanReport.git.branch, 'main');
  assert.equal(cleanReport.git.head, git(f.repo, ['rev-parse', 'HEAD']));
  assert.equal(cleanReport.git.clean, true);
  assert.deepEqual(cleanReport.git.statusShort, []);
  assert.deepEqual(cleanReport.git.recentCommits, ['initial commit']);
  assert.equal(cleanReport.goal, 'finish the doctor checks');
  assert.equal(cleanReport.verify, 'npm run check');

  writeFileSync(join(f.repo, 'README.md'), 'changed\n');
  const dirty = f.run(['--dir', f.repo]);
  assert.equal(dirty.status, 0, dirty.stderr);
  assert.match(dirty.stdout, /^# repo 交接：continue the current work/m);
  assert.match(dirty.stdout, /## 1\. 可核对的状态/);
  assert.match(dirty.stdout, /- 工作树：dirty/);
  assert.match(dirty.stdout, /README\.md/);
  assert.match(dirty.stdout, /## 2\. 从这里开始/);
  assert.match(dirty.stdout, /## 3\. 别踩/);
});

test('handoff writes nested output and prints the written path', (t) => {
  const f = fixture(t);
  const output = join(f.repo, 'handoffs', 'KIT-7.json');
  const result = f.run(['--dir', f.repo, '--ticket', 'KIT-7', '--out', output, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `Wrote ${output}`);
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(report.ticket, 'KIT-7');
  assert.equal(report.git.clean, true);
});

test('handoff reports help and usage errors with the expected exit codes', (t) => {
  const f = fixture(t);

  const help = f.run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Usage: handoff\.ts /);

  const bogus = f.run(['--bogus']);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.stdout, '');
  assert.match(bogus.stderr, /unknown argument --bogus/);

  const missingOut = f.run(['--out']);
  assert.equal(missingOut.status, 2);
  assert.equal(missingOut.stdout, '');
  assert.match(missingOut.stderr, /--out requires a value/);
});

test('handoff rejects a non-Git directory with exit code 2', (t) => {
  const base = realpathSync(tmpdir());
  const directory = mkdtempSync(join(base, 'kitto-handoff-not-git-'));
  assert.match(relative(base, directory), /^kitto-handoff-not-git-[^/]+$/);
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, '--dir', directory], { encoding: 'utf8', timeout: 60_000, env: process.env });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /not a Git repository/);
});

test('handoff --vault matches hindsight project-key, shares across worktrees, and respects vault resolution order', (t) => {
  const f = fixture(t);
  git(f.repo, ['remote', 'add', 'origin', 'https://user:token@GitHub.com/Phyzess/Kitto.git']);

  const keyRes = spawnSync(process.execPath, [hindsightScript, 'project-key', '--dir', f.repo], {
    encoding: 'utf8',
    timeout: 60_000,
    env: f.env,
  });
  assert.equal(keyRes.status, 0, keyRes.stderr);
  const expectedKey = keyRes.stdout.trim();

  const defaultResult = f.run(['--dir', f.repo, '--ticket', 'KIT-124', '--goal', 'wire L2 handoffs', '--vault']);
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  const expectedDefaultPath = join(f.env.KITTO_HOME as string, 'vault', 'projects', expectedKey, 'handoffs', 'KIT-124.md');
  assert.equal(defaultResult.stdout.trim(), `Wrote ${expectedDefaultPath}`);
  assert.match(readFileSync(expectedDefaultPath, 'utf8'), /^# repo 交接：wire L2 handoffs/m);

  const stateVault = join(f.root, 'state-vault');
  writeFileSync(join(f.env.KITTO_HOME as string, 'state.json'), JSON.stringify({ schema: 2, memory: { dir: stateVault } }));
  const stateResult = f.run(['--dir', f.repo, '--ticket', 'KIT-state', '--vault']);
  assert.equal(stateResult.status, 0, stateResult.stderr);
  assert.equal(existsSync(join(stateVault, 'projects', expectedKey, 'handoffs', 'KIT-state.md')), true);

  const envVault = join(f.root, 'env-vault');
  const envResult = f.run(['--dir', f.repo, '--ticket', 'KIT-env', '--vault'], { KITTO_VAULT_DIR: envVault });
  assert.equal(envResult.status, 0, envResult.stderr);
  assert.equal(existsSync(join(envVault, 'projects', expectedKey, 'handoffs', 'KIT-env.md')), true);

  const worktreeDir = join(f.root, 'wt-feature');
  git(f.repo, ['worktree', 'add', '-b', 'feat/l2/handoff', worktreeDir]);
  const cliVault = join(f.root, 'cli-vault');
  const wtResult = f.run(['--dir', worktreeDir, '--goal', 'worktree handoff', '--vault', '--vault-dir', cliVault, '--json'], {
    KITTO_VAULT_DIR: envVault,
  });
  assert.equal(wtResult.status, 0, wtResult.stderr);
  const parsed = JSON.parse(wtResult.stdout) as {
    path: string;
    projectKey: string;
    vault: string;
    handoff: { goal: string; git: { branch: string } };
  };
  assert.equal(parsed.projectKey, expectedKey);
  assert.equal(sameLocation(parsed.vault, cliVault), true);
  assert.equal(parsed.path, join(cliVault, 'projects', expectedKey, 'handoffs', 'feat-l2-handoff.md'));
  assert.equal(parsed.handoff.goal, 'worktree handoff');
  assert.equal(parsed.handoff.git.branch, 'feat/l2/handoff');
  assert.match(readFileSync(parsed.path, 'utf8'), /^# wt-feature 交接：worktree handoff/m);
});

test('handoff --vault sanitizes ticket and branch filenames, rejects conflicts, and works with symlinked TMPDIR', (t) => {
  const f = fixture(t);
  const vaultTarget = join(f.root, 'vault-real');
  const tmpTarget = join(f.root, 'tmp-real');
  const links = join(f.root, 'links');
  mkdirSync(vaultTarget, { recursive: true });
  mkdirSync(tmpTarget, { recursive: true });
  mkdirSync(links, { recursive: true });
  const vaultLink = join(links, 'vault-link');
  const tmpLink = join(links, 'tmp-link');
  const repoLink = join(links, 'repo-link');
  symlinkSync(vaultTarget, vaultLink);
  symlinkSync(tmpTarget, tmpLink);
  symlinkSync(f.repo, repoLink);

  const traversal = f.run(['--dir', repoLink, '--ticket', '../../etc/passwd', '--vault', '--vault-dir', vaultLink, '--json'], {
    TMPDIR: tmpLink,
  });
  assert.equal(traversal.status, 0, traversal.stderr);
  const traversalJson = JSON.parse(traversal.stdout) as { path: string; projectKey: string };
  const expectedHandoffsDir = join(vaultLink, 'projects', traversalJson.projectKey, 'handoffs');
  assert.equal(sameLocation(dirname(traversalJson.path), expectedHandoffsDir), true);
  assert.equal(traversalJson.path, join(expectedHandoffsDir, 'etc-passwd.md'));
  assert.equal(existsSync(traversalJson.path), true);

  const dotsOnly = f.run(['--dir', f.repo, '--ticket', '../..', '--vault', '--vault-dir', vaultTarget, '--json']);
  assert.equal(dotsOnly.status, 0, dotsOnly.stderr);
  const dotsJson = JSON.parse(dotsOnly.stdout) as { path: string; projectKey: string };
  assert.equal(dotsJson.path, join(vaultTarget, 'projects', dotsJson.projectKey, 'handoffs', 'handoff.md'));

  const conflict = f.run(['--dir', f.repo, '--vault', '--out', join(f.root, 'out.md')]);
  assert.equal(conflict.status, 2);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /--vault and --out cannot be used together/);

  const orphanVaultDir = f.run(['--dir', f.repo, '--vault-dir', vaultTarget]);
  assert.equal(orphanVaultDir.status, 2);
  assert.equal(orphanVaultDir.stdout, '');
  assert.match(orphanVaultDir.stderr, /--vault-dir requires --vault/);

  const emptyVaultDir = f.run(['--dir', f.repo, '--vault', '--vault-dir', '   ']);
  assert.equal(emptyVaultDir.status, 2);
  assert.equal(emptyVaultDir.stdout, '');
  assert.match(emptyVaultDir.stderr, /--vault-dir requires a non-empty value/);
});

test('handoff --check reports unchanged, ahead, and branch_changed drift states', (t) => {
  const f = fixture(t);
  const mdOut = join(f.root, 'handoff.md');
  assert.equal(f.run(['--dir', f.repo, '--ticket', 'KIT-99', '--out', mdOut]).status, 0);

  const same = f.run(['--dir', f.repo, '--check', mdOut, '--json']);
  assert.equal(same.status, 0, same.stderr);
  const sameJson = JSON.parse(same.stdout);
  assert.equal(sameJson.drift, 'unchanged');
  assert.equal(sameJson.clean, true);

  writeFileSync(join(f.repo, 'README.md'), 'second\n');
  git(f.repo, ['add', 'README.md']);
  git(f.repo, ['commit', '-m', 'second commit']);

  const ahead = f.run(['--dir', f.repo, '--check', mdOut, '--json']);
  assert.equal(ahead.status, 1, ahead.stderr);
  assert.equal(JSON.parse(ahead.stdout).drift, 'ahead');

  git(f.repo, ['checkout', '-b', 'feat/other']);
  const branchChanged = f.run(['--dir', f.repo, '--check', mdOut]);
  assert.equal(branchChanged.status, 1, branchChanged.stderr);
  assert.match(branchChanged.stdout, /Handoff check: branch_changed/);
});

test('handoff records optional --session-id and --log-ref provenance in Markdown and JSON without breaking --check', (t) => {
  const f = fixture(t);

  const baseline = f.run(['--dir', f.repo, '--json']);
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.equal(JSON.parse(baseline.stdout).provenance, undefined);
  const baselineMd = f.run(['--dir', f.repo]);
  assert.equal(baselineMd.status, 0, baselineMd.stderr);
  assert.doesNotMatch(baselineMd.stdout, /^- Provenance:/m);

  const bothJson = f.run([
    '--dir',
    f.repo,
    '--ticket',
    'KIT-201',
    '--session-id',
    'conv-abc-123',
    '--log-ref',
    'turns-2026-12.tsv#seq1420',
    '--json',
  ]);
  assert.equal(bothJson.status, 0, bothJson.stderr);
  assert.deepEqual(JSON.parse(bothJson.stdout).provenance, {
    sessionId: 'conv-abc-123',
    logRef: 'turns-2026-12.tsv#seq1420',
  });

  const mdPath = join(f.root, 'prov-handoff.md');
  const bothMd = f.run([
    '--dir',
    f.repo,
    '--ticket',
    'KIT-201',
    '--session-id',
    'conv-abc-123',
    '--log-ref',
    'turns-2026-12.tsv#seq1420',
    '--out',
    mdPath,
  ]);
  assert.equal(bothMd.status, 0, bothMd.stderr);
  const writtenMd = readFileSync(mdPath, 'utf8');
  const section1 = writtenMd.split('## 2. 从这里开始')[0] ?? '';
  assert.match(section1, /## 1\. 可核对的状态/);
  assert.match(section1, /^- Provenance: session=conv-abc-123, log=turns-2026-12\.tsv#seq1420$/m);

  const checkResult = f.run(['--dir', f.repo, '--check', mdPath, '--json']);
  assert.equal(checkResult.status, 0, checkResult.stderr);
  assert.equal(JSON.parse(checkResult.stdout).drift, 'unchanged');

  const sessionOnly = f.run(['--dir', f.repo, '--session-id', 'conv-only']);
  assert.equal(sessionOnly.status, 0, sessionOnly.stderr);
  assert.match(sessionOnly.stdout, /^- Provenance: session=conv-only$/m);

  const logOnly = f.run(['--dir', f.repo, '--log-ref', 'episodes-2026-12.tsv#seq42', '--json']);
  assert.equal(logOnly.status, 0, logOnly.stderr);
  assert.deepEqual(JSON.parse(logOnly.stdout).provenance, { logRef: 'episodes-2026-12.tsv#seq42' });

  const emptySession = f.run(['--dir', f.repo, '--session-id', '   ']);
  assert.equal(emptySession.status, 2);
  assert.match(emptySession.stderr, /--session-id requires a non-empty value/);

  const emptyLogRef = f.run(['--dir', f.repo, '--log-ref', '']);
  assert.equal(emptyLogRef.status, 2);
  assert.match(emptyLogRef.stderr, /--log-ref requires a non-empty value/);
});

test('handoff blocks literal secrets before writing --vault or --out while allowing prose query params', (t) => {
  const f = fixture(t);
  const vaultDir = join(f.root, 'vault-secret-gate');

  const secretCases: Array<{ name: string; flag: '--goal' | '--verify'; value: string }> = [
    { name: 'github_pat', flag: '--goal', value: 'rotate github_pat_1234567890abcdefghij123456 immediately' },
    { name: 'slack xoxb', flag: '--verify', value: 'SLACK_TOKEN=xoxb-1234567890-abcdefghij npm test' },
    {
      name: 'jwt',
      flag: '--goal',
      value: 'debug token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij1234567890',
    },
    { name: 'userinfo url', flag: '--verify', value: 'curl https://alice:supersecret@example.com/api' },
    { name: 'openai key', flag: '--goal', value: 'use sk-1234567890abcdef123456' },
    { name: 'aws key', flag: '--verify', value: 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE npm test' },
    { name: 'pem key', flag: '--goal', value: '-----BEGIN PRIVATE KEY-----' },
  ];

  for (const [index, entry] of secretCases.entries()) {
    const outPath = join(f.root, `blocked-${index}.md`);
    const outRes = f.run(['--dir', f.repo, '--ticket', `SEC-${index}`, entry.flag, entry.value, '--out', outPath]);
    assert.equal(outRes.status, 2, `expected --out secret block for ${entry.name}`);
    assert.equal(outRes.stdout, '');
    assert.match(outRes.stderr, /\$\{VAR\}/, `expected placeholder guidance for ${entry.name}`);
    assert.equal(existsSync(outPath), false, `must not write ${outPath} on secret block`);

    const vaultRes = f.run(['--dir', f.repo, '--ticket', `SEC-V-${index}`, entry.flag, entry.value, '--vault', '--vault-dir', vaultDir]);
    assert.equal(vaultRes.status, 2, `expected --vault secret block for ${entry.name}`);
    assert.equal(vaultRes.stdout, '');
    assert.match(vaultRes.stderr, /\$\{VAR\}/);
    assert.equal(existsSync(vaultDir), false, `must not create vault output for ${entry.name}`);
  }

  const proseOut = join(f.root, 'prose-allowed.md');
  const proseRes = f.run([
    '--dir',
    f.repo,
    '--ticket',
    'PROSE-1',
    '--goal',
    'document https://example.com/docs?token=placeholder&key=docs query syntax',
    '--out',
    proseOut,
  ]);
  assert.equal(proseRes.status, 0, proseRes.stderr);
  assert.equal(existsSync(proseOut), true);

  const proseVault = f.run([
    '--dir',
    f.repo,
    '--ticket',
    'PROSE-2',
    '--goal',
    'explain ?key= and ?token= handling without credentials',
    '--vault',
    '--vault-dir',
    vaultDir,
  ]);
  assert.equal(proseVault.status, 0, proseVault.stderr);
  assert.match(proseVault.stdout, /^Wrote /);

  // Branch names containing sk- inside words and bare-username SSH URLs must not trigger false positives
  git(f.repo, ['checkout', '-b', 'feat/task-model-routing-v2']);
  const safeBranchVault = f.run([
    '--dir',
    f.repo,
    '--goal',
    'integrate flask-sqlalchemy-integration from ssh://git@github.com/org/repo.git',
    '--vault',
    '--vault-dir',
    vaultDir,
  ]);
  assert.equal(safeBranchVault.status, 0, safeBranchVault.stderr);
  assert.match(safeBranchVault.stdout.trim(), /feat-task-model-routing-v2\.md$/);
});
