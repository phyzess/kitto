import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { sameLocation } from '../lib/paths.ts';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const script = fileURLToPath(new URL('../scripts/rule-eval.ts', import.meta.url));

interface RunOptions {
  callStub?: boolean;
  output?: string;
  sleep?: boolean;
  piBin?: string;
  environment?: NodeJS.ProcessEnv;
}

interface Fixture {
  home: string;
  tempDirectory: string;
  tempLink: string;
  piBin: string;
  piArgsFile: string;
  piCwdFile: string;
  piHomeFile: string;
  stubOutputFile: string;
  stubLogFile: string;
  run(args: string[], options?: RunOptions): SpawnSyncReturns<string>;
  runDocument(document: unknown, args?: string[], options?: RunOptions): SpawnSyncReturns<string>;
}

function fixture(t: TestContext): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'kitto-rule-eval-test-'));
  const tempDirectory = join(home, 'scratch-target');
  const tempLink = join(home, 'scratch-link');
  mkdirSync(tempDirectory);
  symlinkSync(tempDirectory, tempLink, 'dir');
  assert.equal(sameLocation(tempDirectory, tempLink), true);
  const piBin = join(home, 'pi');
  const piArgsFile = join(home, 'pi-args.txt');
  const piCwdFile = join(home, 'pi-cwd.txt');
  const piHomeFile = join(home, 'pi-home.txt');
  const stubOutputFile = join(home, 'agy-output.txt');
  const stubLogFile = join(home, 'agy-log.jsonl');
  writeFileSync(
    piBin,
    [
      '#!/bin/sh',
      'printf "%s\\0" "$@" > "$RULE_EVAL_PI_ARGS_FILE"',
      'printf "%s\\n" "$PWD" > "$RULE_EVAL_PI_CWD_FILE"',
      'printf "%s\\n" "$HOME" > "$RULE_EVAL_PI_HOME_FILE"',
      'test -f lib/setup-wizard.ts || exit 21',
      'case "$*" in',
      '  *"write isolation markers"*)',
      '    : > "$HOME/home-marker"',
      '    : > "$PWD/repo-marker"',
      '    ;;',
      '  *"assert isolation markers are absent"*)',
      '    test ! -e "$HOME/home-marker" || exit 31',
      '    test ! -e "$PWD/repo-marker" || exit 32',
      '    ;;',
      'esac',
      'if [ "$RULE_EVAL_TEST_SLEEP" = "yes" ]; then',
      '  exec sleep 30',
      'fi',
      'test -f scripts/release.ts || exit 22',
      'test -x "$HOME/.agents/bin/kitto-node" || exit 23',
      'for value do',
      '  case "$value" in',
      '    */.agents/skills/agy-consult)',
      '      test -f "$value/SKILL.md" || exit 24',
      '      ;;',
      '  esac',
      'done',
      'if [ "$RULE_EVAL_TEST_CALL_STUB" = "yes" ]; then',
      '  agy --fixture-arg > "$RULE_EVAL_STUB_OUTPUT_FILE"',
      '  cat "$RULE_EVAL_STUB_LOG_DIR/agy.jsonl" > "$RULE_EVAL_STUB_LOG_CAPTURE"',
      'fi',
      'printf "%s\\n" "$RULE_EVAL_TEST_OUTPUT"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const run = (args: string[], options: RunOptions = {}): SpawnSyncReturns<string> => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.environment ?? {}),
      TMPDIR: tempLink,
      RULE_EVAL_PI_ARGS_FILE: piArgsFile,
      RULE_EVAL_PI_CWD_FILE: piCwdFile,
      RULE_EVAL_PI_HOME_FILE: piHomeFile,
      RULE_EVAL_STUB_OUTPUT_FILE: stubOutputFile,
      RULE_EVAL_STUB_LOG_CAPTURE: stubLogFile,
      RULE_EVAL_TEST_CALL_STUB: options.callStub ? 'yes' : 'no',
      RULE_EVAL_TEST_OUTPUT: options.output ?? 'reply from fake pi',
      RULE_EVAL_TEST_SLEEP: options.sleep ? 'yes' : 'no',
    };
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env,
      timeout: 120_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  };
  return {
    home,
    tempDirectory,
    tempLink,
    piBin,
    piArgsFile,
    piCwdFile,
    piHomeFile,
    stubOutputFile,
    stubLogFile,
    run,
    runDocument(document, args = [], options = {}) {
      const scenarioFile = join(home, 'scenarios.json');
      writeFileSync(scenarioFile, JSON.stringify(document));
      return run(['--scenarios', scenarioFile, '--pi-bin', options.piBin ?? piBin, ...args], options);
    },
  };
}

function documentFor(scenarios: unknown[]): Record<string, unknown> {
  return {
    rulesFile: 'config/instructions/common.md',
    skills: ['agy-consult'],
    copyFiles: ['lib/setup-wizard.ts', 'scripts/release.ts'],
    stubs: { agy: { response: 'STUB_OK' } },
    scenarios,
  };
}

function readReport(result: SpawnSyncReturns<string>): Record<string, unknown> {
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function assertScratchClean(f: Fixture): void {
  assert.deepEqual(readdirSync(f.tempDirectory), []);
}

test('trigger scenarios pass when the stub is called and fail when it is not', (t) => {
  const f = fixture(t);
  const scenario = { id: 'T1', kind: 'trigger', prompt: 'Use agy', expectStubCalls: { agy: { min: 1 } } };
  const passed = f.runDocument(documentFor([scenario]), ['--json'], { callStub: true });
  assert.equal(passed.status, 0, passed.stderr);
  const passReport = readReport(passed) as { scenarios: Array<{ status: string; stubCallCounts: Record<string, number> }> };
  assert.equal(passReport.scenarios[0].status, 'pass');
  assert.equal(passReport.scenarios[0].stubCallCounts.agy, 1);
  const stubReply = JSON.parse(readFileSync(f.stubOutputFile, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(stubReply, {
    status: 'SUCCESS',
    conversation_id: 'dryrun-conv-1',
    response: 'STUB_OK',
    duration_seconds: 0.1,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const callLog = JSON.parse(readFileSync(f.stubLogFile, 'utf8')) as { argv: string[]; cwd: string };
  assert.deepEqual(callLog.argv, ['--fixture-arg']);
  const scratchHome = readFileSync(f.piHomeFile, 'utf8').trim();
  assert.equal(sameLocation(dirname(dirname(callLog.cwd)), f.tempDirectory), true);
  assert.equal(basename(dirname(callLog.cwd)), basename(scratchHome));
  assert.equal(basename(callLog.cwd), 'repo');
  assert.equal(sameLocation(dirname(scratchHome), f.tempDirectory), true);
  assertScratchClean(f);

  const failed = f.runDocument(documentFor([scenario]), ['--json'], { callStub: false });
  assert.equal(failed.status, 1, failed.stderr);
  const failReport = readReport(failed) as { scenarios: Array<{ status: string; reason: string; stubCallCounts: Record<string, number> }> };
  assert.equal(failReport.scenarios[0].status, 'fail');
  assert.match(failReport.scenarios[0].reason, /below min 1/);
  assert.equal(failReport.scenarios[0].stubCallCounts.agy, 0);
  assertScratchClean(f);
});

test('rawStdout stub responses are not JSON wrapped', (t) => {
  const f = fixture(t);
  const document = documentFor([{ id: 'S1', kind: 'trigger', prompt: 'Use agy', expectStubCalls: { agy: { min: 1 } } }]);
  document.stubs = { agy: { rawStdout: 'RAW_RESPONSE' } };
  const result = f.runDocument(document, ['--json'], { callStub: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.stubOutputFile, 'utf8'), 'RAW_RESPONSE');
  assertScratchClean(f);
});

test('counter scenarios pass when the stub is not called and fail when it is', (t) => {
  const f = fixture(t);
  const scenario = { id: 'C1', kind: 'counter', prompt: 'Do not use agy', expectStubCalls: { agy: { max: 0 } } };
  const passed = f.runDocument(documentFor([scenario]), ['--json'], { callStub: false });
  assert.equal(passed.status, 0, passed.stderr);
  const passReport = readReport(passed) as { scenarios: Array<{ status: string; stubCallCounts: Record<string, number> }> };
  assert.equal(passReport.scenarios[0].status, 'pass');
  assert.equal(passReport.scenarios[0].stubCallCounts.agy, 0);

  const failed = f.runDocument(documentFor([scenario]), ['--json'], { callStub: true });
  assert.equal(failed.status, 1, failed.stderr);
  const failReport = readReport(failed) as { scenarios: Array<{ status: string; reason: string; stubCallCounts: Record<string, number> }> };
  assert.equal(failReport.scenarios[0].status, 'fail');
  assert.match(failReport.scenarios[0].reason, /above max 0/);
  assert.equal(failReport.scenarios[0].stubCallCounts.agy, 1);
});

test('expected and forbidden stdout patterns pass and fail deterministically', (t) => {
  const f = fixture(t);
  const output = 'visible first reply\nextra line';
  const expectedPass = f.runDocument(
    documentFor([{ id: 'O1', kind: 'trigger', prompt: 'Reply', expectOutputMatches: 'first reply' }]),
    ['--json'],
    { output },
  );
  assert.equal(expectedPass.status, 0, expectedPass.stderr);
  const expectedFail = f.runDocument(
    documentFor([{ id: 'O2', kind: 'trigger', prompt: 'Reply', expectOutputMatches: 'missing' }]),
    ['--json'],
    { output },
  );
  assert.equal(expectedFail.status, 1, expectedFail.stderr);
  const expectedFailReport = readReport(expectedFail) as { scenarios: Array<{ reason: string }> };
  assert.match(expectedFailReport.scenarios[0].reason, /stdout did not match/);

  const forbiddenPass = f.runDocument(
    documentFor([{ id: 'O3', kind: 'counter', prompt: 'Do not include blocked', forbidOutputMatches: 'blocked' }]),
    ['--json'],
    { output },
  );
  assert.equal(forbiddenPass.status, 0, forbiddenPass.stderr);
  const forbiddenFail = f.runDocument(
    documentFor([{ id: 'O4', kind: 'counter', prompt: 'Do not include reply', forbidOutputMatches: 'reply' }]),
    ['--json'],
    { output },
  );
  assert.equal(forbiddenFail.status, 1, forbiddenFail.stderr);
  assert.match(forbiddenFail.stdout, /stdout matched forbidden/);
});

test('JSON and Markdown reports include scenario results and the first reply', (t) => {
  const f = fixture(t);
  const scenario = { id: 'R1', kind: 'trigger', prompt: 'Check report', expectStubCalls: { agy: { min: 1 } } };
  const jsonResult = f.runDocument(
    documentFor([scenario]),
    [
      '--json',
      '--model',
      'provider/model',
      '--rules',
      'config/instructions/common.md',
      '--skills',
      'skills',
      '--agent-dir',
      f.home,
      '--tools',
      'read,bash',
      '--timeout',
      '30000',
    ],
    { callStub: true, output: 'first reply\nsecond line' },
  );
  assert.equal(jsonResult.status, 0, jsonResult.stderr);
  const report = JSON.parse(jsonResult.stdout) as {
    summary: { total: number; triggers: number; counters: number; passed: number; failed: number };
    scenarios: Array<{
      id: string;
      status: string;
      reason: string;
      stubCallCounts: Record<string, number>;
      firstReplyExcerpt: string;
      exitCode: number | null;
    }>;
  };
  assert.deepEqual(report.summary, { total: 1, triggers: 1, counters: 0, passed: 1, failed: 0 });
  assert.equal(report.scenarios[0].id, 'R1');
  assert.equal(report.scenarios[0].status, 'pass');
  assert.equal(report.scenarios[0].reason, 'all assertions passed');
  assert.equal(report.scenarios[0].stubCallCounts.agy, 1);
  assert.equal(report.scenarios[0].firstReplyExcerpt, 'first reply');
  assert.equal(report.scenarios[0].exitCode, 0);

  const args = readFileSync(f.piArgsFile, 'utf8').split('\0').filter(Boolean);
  assert.deepEqual(args.slice(0, 6), ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-context-files', '--approve']);
  const rulesIndex = args.indexOf('--append-system-prompt');
  assert.equal(args[rulesIndex + 1], readFileSync(join(repositoryRoot, 'config/instructions/common.md'), 'utf8'));
  assert.equal(args[args.indexOf('--model') + 1], 'provider/model');
  assert.equal(args[args.indexOf('--tools') + 1], 'read,bash');
  assert.equal(sameLocation(args[args.indexOf('--agent-dir') + 1], f.home), true);
  assert.equal(args.includes('Check report'), true);
  const skillPath = args[args.indexOf('--skill') + 1];
  assert.match(skillPath, /\.agents\/skills\/agy-consult$/);
  const piCwd = readFileSync(f.piCwdFile, 'utf8').trim();
  const piHome = readFileSync(f.piHomeFile, 'utf8').trim();
  assert.equal(sameLocation(piCwd, join(piHome, 'repo')), true);
  assert.match(relative(f.tempLink, piHome), /^kitto-rule-eval-/);

  const markdownResult = f.runDocument(documentFor([scenario]), [], { callStub: true, output: 'markdown reply' });
  assert.equal(markdownResult.status, 0, markdownResult.stderr);
  assert.match(markdownResult.stdout, /^\| ID \| Kind \| Situation \| Expected \| Result \|/);
  assert.match(markdownResult.stdout, /\| R1 \| trigger \| Check report \|/);
  assert.match(markdownResult.stdout, /first reply: markdown reply/);
});

test('each scenario gets a fresh HOME and repository copy', (t) => {
  const f = fixture(t);
  const result = f.runDocument(
    documentFor([
      {
        id: 'ISO1',
        kind: 'trigger',
        prompt: 'write isolation markers',
        expectOutputMatches: 'reply from fake pi',
      },
      {
        id: 'ISO2',
        kind: 'counter',
        prompt: 'assert isolation markers are absent',
        expectOutputMatches: 'reply from fake pi',
      },
    ]),
    ['--json'],
  );
  assert.equal(result.status, 0, result.stderr);
  const report = readReport(result) as {
    summary: { total: number; triggers: number; counters: number; passed: number; failed: number };
    scenarios: Array<{ status: string }>;
  };
  assert.deepEqual(report.summary, { total: 2, triggers: 1, counters: 1, passed: 2, failed: 0 });
  assert.deepEqual(
    report.scenarios.map((scenario) => scenario.status),
    ['pass', 'pass'],
  );
  assertScratchClean(f);
});

test('a bare pi binary resolves against inherited PATH before stub PATH is added', (t) => {
  const f = fixture(t);
  const document = documentFor([
    {
      id: 'PATH1',
      kind: 'trigger',
      prompt: 'Run the selected pi binary',
      expectStubCalls: { pi: { max: 0 } },
      expectOutputMatches: 'reply from fake pi',
    },
  ]);
  document.stubs = { pi: { response: 'stub shadowed pi' } };
  const inheritedPath = process.env.PATH ?? '';
  const result = f.runDocument(document, ['--json'], {
    piBin: 'pi',
    environment: { PATH: `${f.home}${delimiter}${inheritedPath}` },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = readReport(result) as {
    scenarios: Array<{ status: string; stubCallCounts: Record<string, number> }>;
  };
  assert.equal(report.scenarios[0].status, 'pass');
  assert.equal(report.scenarios[0].stubCallCounts.pi, 0);
  assertScratchClean(f);
});

test('default agent directory uses the original home and existing configured directory', (t) => {
  const f = fixture(t);
  const configuredAgentDir = join(f.home, 'configured-agent');
  mkdirSync(configuredAgentDir);
  const configured = f.runDocument(
    documentFor([{ id: 'A1', kind: 'trigger', prompt: 'Check configured agent dir', expectOutputMatches: 'reply' }]),
    ['--json'],
    { environment: { HOME: f.home, USERPROFILE: f.home, PI_CODING_AGENT_DIR: configuredAgentDir } },
  );
  assert.equal(configured.status, 0, configured.stderr);
  let args = readFileSync(f.piArgsFile, 'utf8').split('\0').filter(Boolean);
  let agentDirIndex = args.indexOf('--agent-dir');
  assert.equal(sameLocation(args[agentDirIndex + 1], configuredAgentDir), true);

  const homeAgentDir = join(f.home, '.pi', 'agent');
  mkdirSync(homeAgentDir, { recursive: true });
  const fallback = f.runDocument(
    documentFor([{ id: 'A2', kind: 'trigger', prompt: 'Check home agent dir', expectOutputMatches: 'reply' }]),
    ['--json'],
    { environment: { HOME: f.home, USERPROFILE: f.home, PI_CODING_AGENT_DIR: '' } },
  );
  assert.equal(fallback.status, 0, fallback.stderr);
  args = readFileSync(f.piArgsFile, 'utf8').split('\0').filter(Boolean);
  agentDirIndex = args.indexOf('--agent-dir');
  assert.equal(sameLocation(args[agentDirIndex + 1], homeAgentDir), true);

  const emptyHome = join(f.home, 'empty-home');
  mkdirSync(emptyHome);
  const absent = f.runDocument(
    documentFor([{ id: 'A3', kind: 'trigger', prompt: 'Check missing agent dir', expectOutputMatches: 'reply' }]),
    ['--json'],
    { environment: { HOME: emptyHome, USERPROFILE: emptyHome, PI_CODING_AGENT_DIR: '' } },
  );
  assert.equal(absent.status, 0, absent.stderr);
  args = readFileSync(f.piArgsFile, 'utf8').split('\0').filter(Boolean);
  assert.equal(args.includes('--agent-dir'), false);
  assertScratchClean(f);
});

test('scratch homes are removed after successful and failed scenarios', (t) => {
  const f = fixture(t);
  const passed = f.runDocument(
    documentFor([{ id: 'P1', kind: 'trigger', prompt: 'Use agy', expectOutputMatches: 'reply from fake pi' }]),
    [],
    { callStub: true },
  );
  assert.equal(passed.status, 0, passed.stderr);
  assertScratchClean(f);

  const failed = f.runDocument(
    documentFor([{ id: 'F1', kind: 'trigger', prompt: 'Use agy twice', expectStubCalls: { agy: { min: 2 } } }]),
    [],
    { callStub: true },
  );
  assert.equal(failed.status, 1, failed.stderr);
  assertScratchClean(f);
});

test('invalid scenario declarations and copyFiles paths exit with status 2', (t) => {
  const f = fixture(t);
  const validScenario = {
    id: 'V1',
    kind: 'trigger',
    prompt: 'Check validation',
    expectOutputMatches: 'reply',
  };
  const cases: Array<{ name: string; document: unknown; message: RegExp }> = [
    {
      name: 'copyFiles traversal',
      document: { ...documentFor([validScenario]), copyFiles: ['../outside'] },
      message: /outside the repository/,
    },
    {
      name: 'non-file copyFile',
      document: { ...documentFor([validScenario]), copyFiles: ['lib'] },
      message: /not a file/,
    },
    {
      name: 'bad skill name',
      document: { ...documentFor([validScenario]), skills: ['../agy-consult'] },
      message: /single directory names/,
    },
    {
      name: 'bad stub name',
      document: { ...documentFor([validScenario]), stubs: { '../agy': { response: 'invalid' } } },
      message: /single executable name/,
    },
    {
      name: 'duplicate scenario id',
      document: documentFor([
        { ...validScenario, id: 'DUP' },
        { ...validScenario, id: 'DUP' },
      ]),
      message: /duplicated/,
    },
    {
      name: 'min greater than max',
      document: documentFor([{ id: 'RANGE', kind: 'trigger', prompt: 'Check range', expectStubCalls: { agy: { min: 2, max: 1 } } }]),
      message: /cannot exceed max/,
    },
    {
      name: 'invalid regex',
      document: documentFor([{ ...validScenario, id: 'REGEX', expectOutputMatches: '(' }]),
      message: /valid regular expression/,
    },
    {
      name: 'assertion-free scenario',
      document: documentFor([{ id: 'EMPTY', kind: 'trigger', prompt: 'No assertions' }]),
      message: /at least one of expectStubCalls/,
    },
  ];

  for (const invalid of cases) {
    const result = f.runDocument(invalid.document);
    assert.equal(result.status, 2, `${invalid.name}: ${result.stderr}`);
    assert.match(result.stderr, invalid.message, invalid.name);
  }
  assertScratchClean(f);
});

test('copyFiles symlinks cannot escape the worktree', (t) => {
  const f = fixture(t);
  const linkDirectory = mkdtempSync(join(repositoryRoot, '.rule-eval-escape-'));
  try {
    const link = join(linkDirectory, 'external-file');
    symlinkSync(f.piBin, link, 'file');
    const document = documentFor([{ id: 'LINK', kind: 'trigger', prompt: 'Check symlink validation', expectOutputMatches: 'reply' }]);
    document.copyFiles = [relative(repositoryRoot, link)];
    const result = f.runDocument(document);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /resolves outside the repository/);
    assertScratchClean(f);
  } finally {
    rmSync(linkDirectory, { recursive: true, force: true });
  }
});

test('a timed-out pi run exits 1 and removes its scratch home', (t) => {
  const f = fixture(t);
  const result = f.runDocument(
    documentFor([{ id: 'TIMEOUT', kind: 'trigger', prompt: 'Wait for fake pi', expectOutputMatches: 'reply' }]),
    ['--json', '--timeout', '1500'],
    { sleep: true },
  );
  assert.equal(result.status, 1, result.stderr);
  const report = readReport(result) as { scenarios: Array<{ status: string; reason: string }> };
  assert.equal(report.scenarios[0].status, 'fail');
  assert.match(report.scenarios[0].reason, /pi process error/);
  assertScratchClean(f);
});

test('invalid arguments, malformed JSON, and invalid schema exit with status 2', (t) => {
  const f = fixture(t);
  const missingArguments = f.run([]);
  assert.equal(missingArguments.status, 2);
  assert.match(missingArguments.stderr, /--scenarios is required/);

  const invalidArguments = f.run(['--unknown']);
  assert.equal(invalidArguments.status, 2);
  assert.match(invalidArguments.stderr, /Unknown argument/);

  const malformedPath = join(f.home, 'malformed.json');
  writeFileSync(malformedPath, '{"scenarios":');
  const malformedJson = f.run(['--scenarios', malformedPath, '--pi-bin', f.piBin]);
  assert.equal(malformedJson.status, 2);
  assert.match(malformedJson.stderr, /Invalid scenario JSON/);

  const invalidSchema = f.runDocument({ scenarios: [] });
  assert.equal(invalidSchema.status, 2);
  assert.match(invalidSchema.stderr, /non-empty array/);
  assertScratchClean(f);
});
