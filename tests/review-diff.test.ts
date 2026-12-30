import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/dev-orchestration/scripts/review-diff.ts', import.meta.url));

function git(cwd: string, args: string[]): void {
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
}

function fixture(t: TestContext) {
  const rawRoot = mkdtempSync(join(tmpdir(), 'kitto-review-diff-test-'));
  const root = realpathSync(rawRoot);
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, 'repo');
  const linkedRepo = join(root, 'repo-link');
  const bin = join(root, 'bin');
  const piBin = join(bin, 'pi');
  const callsLog = join(root, 'pi-calls.jsonl');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(repo, linkedRepo);

  git(repo, ['init', '-b', 'main']);
  mkdirSync(join(repo, 'packages', 'core'), { recursive: true });
  mkdirSync(join(repo, 'apps', 'api'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'core', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'apps', 'api', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);

  git(repo, ['checkout', '-b', 'feat/test']);
  writeFileSync(join(repo, 'packages', 'core', 'a.ts'), `export const a = ${JSON.stringify('alpha-'.repeat(120))};\n`);
  writeFileSync(join(repo, 'packages', 'core', 'a.test.ts'), 'export const ignoredTest = true;\n');
  writeFileSync(join(repo, 'apps', 'api', 'b.ts'), `export const b = ${JSON.stringify('beta-'.repeat(120))};\n`);
  writeFileSync(join(repo, 'apps', 'api', 'routeTree.gen.ts'), 'export const generated = true;\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\npackages: {}\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat changes']);

  const stubPi = (opts: { output?: string; scriptBody?: string } = {}) => {
    const body =
      opts.scriptBody ??
      `process.stdout.write(${JSON.stringify(opts.output ?? 'Verdict: PASS\n\nNo P0 or P1 findings in this shard.\n')});`;
    writeFileSync(
      piBin,
      `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n${body}\n`,
      { mode: 0o755 },
    );
    chmodSync(piBin, 0o755);
  };

  const readCalls = (): Array<{ args: string[]; cwd: string }> => {
    if (!existsSync(callsLog)) return [];
    return readFileSync(callsLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; cwd: string });
  };

  const run = (args: string[], dir = linkedRepo): SpawnSyncReturns<string> =>
    spawnSync(process.execPath, [script, '-C', dir, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PI_BIN: piBin,
      },
    });

  return { root, repo, linkedRepo, stubPi, readCalls, run };
}

test('single-plan dry-run matches executed shards, excludes tests/lockfiles/generated, and forwards --no-tools + --thinking low', (t) => {
  const f = fixture(t);
  f.stubPi();

  const dry = f.run(['--base', 'main', '--host', 'pi', '--model', 'deepseek/deepseek-flash', '--max-bytes', '1200', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryDoc = JSON.parse(dry.stdout);
  assert.equal(dryDoc.status, 'dry-run');
  assert.deepEqual(dryDoc.plan.includedFiles, ['apps/api/b.ts', 'packages/core/a.ts']);
  assert.deepEqual(dryDoc.plan.excludedFiles, ['apps/api/routeTree.gen.ts', 'packages/core/a.test.ts', 'pnpm-lock.yaml']);
  assert.equal(dryDoc.plan.shards.length, 2);
  assert.equal(f.readCalls().length, 0);

  const outDir = join(f.root, 'reports');
  const exec = f.run([
    '--base',
    'main',
    '--host',
    'pi',
    '--model',
    'deepseek/deepseek-flash',
    '--max-bytes',
    '1200',
    '--out-dir',
    outDir,
    '--json',
  ]);
  assert.equal(exec.status, 0, exec.stderr);
  const execDoc = JSON.parse(exec.stdout);
  assert.equal(execDoc.status, 'success');
  assert.deepEqual(execDoc.plan, dryDoc.plan);
  assert.equal(execDoc.shards.length, 2);
  assert.ok(existsSync(join(outDir, 'shard-01.md')));
  assert.ok(existsSync(join(outDir, 'shard-02.md')));
  assert.ok(existsSync(join(outDir, 'review-summary.md')));

  const calls = f.readCalls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.args.includes('--no-tools'), `expected --no-tools in ${JSON.stringify(call.args)}`);
    assert.equal(call.args[call.args.indexOf('--thinking') + 1], 'low');
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'deepseek/deepseek-flash');
    assert.match(call.args.at(-1) ?? '', /You have NO tools available\. Reply in plain Markdown ONLY/);
  }
});

test('marks oversized single-file shard as truncated (multibyte-safe) and supports --include-all and literal pathspecs', (t) => {
  const f = fixture(t);
  f.stubPi();
  writeFileSync(join(f.repo, 'apps', 'api', 'huge.ts'), `export const huge = ${JSON.stringify('汉'.repeat(800))};\n`);
  writeFileSync(join(f.repo, 'apps', 'api', 'glob*file.ts'), 'export const literal = true;\n');
  git(f.repo, ['add', '.']);
  git(f.repo, ['commit', '-m', 'add huge multibyte and glob-named files']);

  const dry = f.run(['--base', 'main', '--host', 'pi', '--max-bytes', '1024', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const doc = JSON.parse(dry.stdout);
  const hugeShard = doc.plan.shards.find((s: { files: string[] }) => s.files.includes('apps/api/huge.ts'));
  assert.ok(hugeShard, 'expected dedicated shard for huge.ts');
  assert.equal(hugeShard.truncated, true);
  assert.ok(hugeShard.bytes <= 1024, `expected truncated shard <= 1024B, got ${hugeShard.bytes}`);
  assert.ok(hugeShard.originalBytes > 1024);
  assert.ok(doc.plan.includedFiles.includes('apps/api/glob*file.ts'));

  const exec = f.run(['--base', 'main', '--host', 'pi', '--max-bytes', '1024', '--json']);
  assert.equal(exec.status, 0, exec.stderr);
  const hugeCall = f.readCalls().find((call) => (call.args.at(-1) ?? '').includes('apps/api/huge.ts'));
  assert.ok(hugeCall, 'expected reviewer call for huge.ts');
  assert.ok(!(hugeCall.args.at(-1) ?? '').includes('\uFFFD'), 'truncation must not split UTF-8 characters');

  const allDry = f.run(['--base', 'main', '--host', 'pi', '--include-all', '--dry-run', '--json']);
  assert.equal(allDry.status, 0, allDry.stderr);
  const allDoc = JSON.parse(allDry.stdout);
  assert.equal(allDoc.plan.excludedFiles.length, 0);
  assert.ok(allDoc.plan.includedFiles.includes('packages/core/a.test.ts'));
  assert.ok(allDoc.plan.includedFiles.includes('pnpm-lock.yaml'));
});

test('fails with garbled status when reviewer emits raw tool-call tags under --no-tools', (t) => {
  const f = fixture(t);
  f.stubPi({ output: '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="bash"></｜｜DSML｜｜ calls>\n' });

  const res = f.run(['--base', 'main', '--host', 'pi', '--model', 'deepseek/deepseek-flash', '--json']);
  assert.equal(res.status, 1);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.status, 'failed');
  assert.equal(doc.shards[0].status, 'garbled');
  assert.match(doc.shards[0].error, /raw tool-call output/);
});

test('validates required flags, bounds, and unknown flags', (t) => {
  const f = fixture(t);
  for (const [args, code, pattern] of [
    [['--host', 'pi'], 2, /missing --base/],
    [['--base', 'main'], 2, /missing --host/],
    [['--base', '-evil', '--host', 'pi'], 2, /--base must be a git ref/],
    [['--base', 'main', '--head', '-evil', '--host', 'pi'], 2, /--head must be a git ref/],
    [['--base', 'main', '--host', 'codex', '--effort', 'low'], 2, /--effort is only supported/],
    [['--base', 'main', '--host', 'pi', '--max-bytes', '100'], 2, /--max-bytes must be/],
    [['--base', 'main', '--host', 'pi', '--bogus'], 64, /unknown flag/],
  ] as const) {
    const res = f.run([...args]);
    assert.equal(res.status, code);
    assert.match(res.stderr, pattern);
  }
});

test('review-diff self-checks same-family reviews via --caller-family/--caller-model and KITTO_CALLER_FAMILY', (t) => {
  const f = fixture(t);
  f.stubPi();

  const blockedFlag = f.run(['--base', 'main', '--host', 'pi', '--model', 'deepseek/deepseek-chat', '--caller-family', 'deepseek']);
  assert.equal(blockedFlag.status, 2);
  assert.match(blockedFlag.stderr, /same-family/);
  assert.equal(f.readCalls().length, 0);

  const blockedClaude = f.run(['--base', 'main', '--host', 'claude', '--caller-model', 'claude-opus-5-5-high']);
  assert.equal(blockedClaude.status, 2);
  assert.match(blockedClaude.stderr, /same-family/);

  const allowedCross = f.run([
    '--base',
    'main',
    '--host',
    'pi',
    '--model',
    'deepseek/deepseek-chat',
    '--caller-family',
    'google',
    '--json',
  ]);
  assert.equal(allowedCross.status, 0, allowedCross.stderr);
  assert.ok(f.readCalls().length > 0);
});
