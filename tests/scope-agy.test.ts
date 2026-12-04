import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { installAgyScope } from '../lib/scope-agy.ts';

const run = promisify(execFile);
const packageRoot = process.env.KITTO_TEST_PACKAGE_ROOT
  ? resolve(process.env.KITTO_TEST_PACKAGE_ROOT)
  : fileURLToPath(new URL('../dist/', import.meta.url));
const cli = join(packageRoot, 'bin/kitto.mjs');

test('Antigravity scopes preserve user hooks, update Node path in place, and emit injectSteps', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'kitto-scope-agy-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const realRoot = join(base, 'real');
  const fixture = join(base, 'linked');
  await mkdir(realRoot, { recursive: true });
  await symlink(realRoot, fixture, 'dir');

  const home = join(fixture, 'home');
  const agyHome = join(home, '.gemini/config');
  const dataHome = join(fixture, 'kitto-data');
  const hookPath = join(agyHome, 'hooks.json');
  const workspace = join(fixture, 'workspace');
  const repo = join(workspace, 'video');

  async function put(path: string, text: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }

  const original = {
    'user-linter': {
      PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: 'true' }] }],
    },
    'kitto-scope': {
      SessionStart: [
        { type: 'command', command: "'/old/node/bin/node' '/old/scope-runtime/integration/scoped-agy/session-start.mjs'", timeout: 5 },
      ],
    },
  };
  await put(hookPath, JSON.stringify(original, null, 2));
  await put(join(workspace, 'AGENTS.md'), 'rc-workspace-domain-rule\n');
  await put(join(workspace, '.agents/skills/domain-skill/SKILL.md'), '---\nname: domain-skill\ndescription: Domain workflow\n---\nBody\n');
  await mkdir(repo, { recursive: true });

  const prevAgy = process.env.AGY_HOME;
  try {
    process.env.AGY_HOME = agyHome;
    const dry = await installAgyScope({ dryRun: true, home, root: workspace, runtime: join(dataHome, 'scope-runtime') });
    assert.equal(dry.changed, true);
    assert.deepEqual(JSON.parse(await readFile(hookPath, 'utf8')), original);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_HOME;
    else process.env.AGY_HOME = prevAgy;
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    AGY_HOME: agyHome,
    KITTO_HOME: dataHome,
    KITTO_NO_CODEGRAPH_INIT: '1',
  };
  await run(process.execPath, [cli, 'setup', '--agents', 'agy', '--workspace', workspace], { env });
  const installed = JSON.parse(await readFile(hookPath, 'utf8'));
  assert.deepEqual(installed['user-linter'], original['user-linter']);
  assert.equal(installed['kitto-scope'].SessionStart.length, 1);

  const command = installed['kitto-scope'].SessionStart[0].command as string;
  const nativeEnv = { ...env };
  delete nativeEnv.KITTO_HOME;
  const child = run('sh', ['-c', command], { env: nativeEnv });
  assert.ok(child.child.stdin);
  child.child.stdin.end(JSON.stringify({ hookEventName: 'SessionStart', cwd: repo, workspacePaths: [repo] }));
  const parsed = JSON.parse((await child).stdout);
  const message = parsed.injectSteps[0].systemMessage.systemMessage as string;
  assert.match(message, /rc-workspace-domain-rule/);
  assert.match(message, /domain-skill: Domain workflow/);

  const emptyCwdChild = run('sh', ['-c', command], { env: nativeEnv });
  assert.ok(emptyCwdChild.child.stdin);
  emptyCwdChild.child.stdin.end(JSON.stringify({ hookEventName: 'SessionStart', cwd: '' }));
  assert.equal((await emptyCwdChild).stdout.trim(), '');
});
