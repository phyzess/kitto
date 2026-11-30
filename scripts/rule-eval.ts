import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const usage = [
  'Usage: node scripts/rule-eval.ts --scenarios <file.json> [options]',
  '',
  'Options:',
  '  --model <provider/model>  Model passed to pi',
  '  --rules <path>            Rules file; defaults to rulesFile in the scenario file',
  '  --skills <dir>            Skills source directory (default: skills/)',
  '  --agent-dir <dir>         Agent directory passed to pi',
  '  --tools <list>            Tool list passed to pi',
  '  --pi-bin <path>           Pi executable (default: pi)',
  '  --timeout <ms>            Per-scenario process timeout (default: 120000)',
  '  --json                    Print structured JSON instead of a Markdown table',
  '  -h, --help                Show this help',
].join('\n');

interface CliOptions {
  scenarios?: string;
  model?: string;
  rules?: string;
  skills?: string;
  agentDir?: string;
  tools?: string;
  piBin?: string;
  timeout?: number;
  json: boolean;
  help: boolean;
}

interface StubDefinition {
  response?: string;
  rawStdout?: string;
}

interface CallExpectation {
  min?: number;
  max?: number;
}

type ScenarioKind = 'trigger' | 'counter';

interface ScenarioDefinition {
  id: string;
  kind: ScenarioKind;
  prompt: string;
  expectStubCalls?: Record<string, CallExpectation>;
  expectOutputMatches?: string;
  forbidOutputMatches?: string;
}

interface ScenarioDocument {
  rulesFile?: string;
  skills: string[];
  copyFiles: string[];
  stubs: Record<string, StubDefinition>;
  scenarios: ScenarioDefinition[];
}

interface CopyFile {
  source: string;
  relativePath: string;
}

interface ScenarioResult {
  id: string;
  kind: ScenarioKind;
  prompt: string;
  expected: {
    stubCalls: Record<string, CallExpectation>;
    outputMatches?: string;
    forbidOutputMatches?: string;
  };
  status: 'pass' | 'fail';
  reason: string;
  stubCallCounts: Record<string, number>;
  firstReplyExcerpt: string;
  exitCode: number | null;
}

interface Report {
  summary: {
    total: number;
    triggers: number;
    counters: number;
    passed: number;
    failed: number;
  };
  scenarios: ScenarioResult[];
}

class InvalidInputError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiredValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0) throw new InvalidInputError(`${option} requires a value.`);
  return value;
}

function setOnce(current: string | undefined, value: string, option: string): string {
  if (current !== undefined) throw new InvalidInputError(`${option} may be specified only once.`);
  return value;
}

function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = { json: false, help: false };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '-h' || argument === '--help') {
      options.help = true;
      continue;
    }
    if (argument === '--json') {
      if (options.json) throw new InvalidInputError('--json may be specified only once.');
      options.json = true;
      continue;
    }
    if (argument === '--scenarios') {
      options.scenarios = setOnce(options.scenarios, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--model') {
      options.model = setOnce(options.model, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--rules') {
      options.rules = setOnce(options.rules, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--skills') {
      options.skills = setOnce(options.skills, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--agent-dir') {
      options.agentDir = setOnce(options.agentDir, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--tools') {
      options.tools = setOnce(options.tools, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--pi-bin') {
      options.piBin = setOnce(options.piBin, requiredValue(args, index++, argument), argument);
      continue;
    }
    if (argument === '--timeout') {
      if (options.timeout !== undefined) throw new InvalidInputError('--timeout may be specified only once.');
      const value = requiredValue(args, index++, argument);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new InvalidInputError('--timeout must be a positive safe integer in milliseconds.');
      }
      options.timeout = Number(value);
      continue;
    }
    throw new InvalidInputError(`Unknown argument: ${argument}`);
  }
  return options;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidInputError(`${field} must be a non-empty string.`);
  }
  return value;
}

function readStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new InvalidInputError(`${field} must be an array of strings.`);
  return value.map((item, index) => readString(item, `${field}[${index}]`));
}

function validateStubName(name: string, field: string): void {
  if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new InvalidInputError(`${field} must be a single executable name.`);
  }
}

function readStubDefinitions(value: unknown): Record<string, StubDefinition> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new InvalidInputError('stubs must be an object keyed by executable name.');
  const stubs: Record<string, StubDefinition> = {};
  for (const [name, rawDefinition] of Object.entries(value)) {
    validateStubName(name, `stubs key ${JSON.stringify(name)}`);
    if (!isRecord(rawDefinition)) throw new InvalidInputError(`stubs.${name} must be an object.`);
    const response = rawDefinition.response;
    const rawStdout = rawDefinition.rawStdout;
    if (response !== undefined && typeof response !== 'string') {
      throw new InvalidInputError(`stubs.${name}.response must be a string.`);
    }
    if (rawStdout !== undefined && typeof rawStdout !== 'string') {
      throw new InvalidInputError(`stubs.${name}.rawStdout must be a string.`);
    }
    if (response === undefined && rawStdout === undefined) {
      throw new InvalidInputError(`stubs.${name} needs response or rawStdout.`);
    }
    stubs[name] = {
      ...(response === undefined ? {} : { response }),
      ...(rawStdout === undefined ? {} : { rawStdout }),
    };
  }
  return stubs;
}

function readCallExpectations(value: unknown, stubs: Record<string, StubDefinition>, scenarioId: string): Record<string, CallExpectation> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new InvalidInputError(`scenarios.${scenarioId}.expectStubCalls must be an object.`);
  const expectations: Record<string, CallExpectation> = {};
  for (const [name, rawExpectation] of Object.entries(value)) {
    validateStubName(name, `scenarios.${scenarioId}.expectStubCalls key`);
    if (!(name in stubs)) throw new InvalidInputError(`scenarios.${scenarioId} expects calls to unknown stub ${name}.`);
    if (!isRecord(rawExpectation)) {
      throw new InvalidInputError(`scenarios.${scenarioId}.expectStubCalls.${name} must be an object.`);
    }
    const min = rawExpectation.min;
    const max = rawExpectation.max;
    if (min !== undefined && (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 0)) {
      throw new InvalidInputError(`scenarios.${scenarioId}.expectStubCalls.${name}.min must be a non-negative integer.`);
    }
    if (max !== undefined && (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 0)) {
      throw new InvalidInputError(`scenarios.${scenarioId}.expectStubCalls.${name}.max must be a non-negative integer.`);
    }
    if (min !== undefined && max !== undefined && min > max) {
      throw new InvalidInputError(`scenarios.${scenarioId}.expectStubCalls.${name}.min cannot exceed max.`);
    }
    expectations[name] = {
      ...(min === undefined ? {} : { min }),
      ...(max === undefined ? {} : { max }),
    };
  }
  return expectations;
}

function readPattern(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new InvalidInputError(`${field} must be a regular expression string.`);
  try {
    new RegExp(value);
  } catch (error) {
    throw new InvalidInputError(`${field} is not a valid regular expression: ${errorText(error)}`);
  }
  return value;
}

function readScenarioDocument(value: unknown): ScenarioDocument {
  if (!isRecord(value)) throw new InvalidInputError('Scenario JSON must be an object.');
  const rulesFile = value.rulesFile === undefined ? undefined : readString(value.rulesFile, 'rulesFile');
  const skills = readStringArray(value.skills, 'skills');
  const skillNames = new Set<string>();
  for (const skill of skills) {
    if (skill === '.' || skill === '..' || skill.includes('/') || skill.includes('\\') || skill.includes('\0')) {
      throw new InvalidInputError(`skills entries must be single directory names: ${JSON.stringify(skill)}`);
    }
    if (skillNames.has(skill)) throw new InvalidInputError(`skills contains duplicate entry ${JSON.stringify(skill)}.`);
    skillNames.add(skill);
  }
  const copyFiles = readStringArray(value.copyFiles, 'copyFiles');
  const stubs = readStubDefinitions(value.stubs);
  if (!Array.isArray(value.scenarios) || value.scenarios.length === 0) {
    throw new InvalidInputError('scenarios must be a non-empty array.');
  }
  const ids = new Set<string>();
  const scenarios = value.scenarios.map((rawScenario, index): ScenarioDefinition => {
    if (!isRecord(rawScenario)) throw new InvalidInputError(`scenarios[${index}] must be an object.`);
    const id = readString(rawScenario.id, `scenarios[${index}].id`);
    if (ids.has(id)) throw new InvalidInputError(`Scenario id ${JSON.stringify(id)} is duplicated.`);
    ids.add(id);
    const kind = rawScenario.kind;
    if (kind !== 'trigger' && kind !== 'counter') {
      throw new InvalidInputError(`scenarios.${id}.kind must be trigger or counter.`);
    }
    const prompt = readString(rawScenario.prompt, `scenarios.${id}.prompt`);
    const expectStubCalls = readCallExpectations(rawScenario.expectStubCalls, stubs, id);
    const expectOutputMatches = readPattern(rawScenario.expectOutputMatches, `scenarios.${id}.expectOutputMatches`);
    const forbidOutputMatches = readPattern(rawScenario.forbidOutputMatches, `scenarios.${id}.forbidOutputMatches`);
    if (rawScenario.expectStubCalls === undefined && expectOutputMatches === undefined && forbidOutputMatches === undefined) {
      throw new InvalidInputError(
        `scenarios.${id} must define at least one of expectStubCalls, expectOutputMatches, or forbidOutputMatches.`,
      );
    }
    return {
      id,
      kind,
      prompt,
      ...(rawScenario.expectStubCalls === undefined ? {} : { expectStubCalls }),
      ...(expectOutputMatches === undefined ? {} : { expectOutputMatches }),
      ...(forbidOutputMatches === undefined ? {} : { forbidOutputMatches }),
    };
  });
  return { rulesFile, skills, copyFiles, stubs, scenarios };
}

function withinPath(parent: string, child: string): boolean {
  if (sameLocation(parent, child)) return true;
  const relativePath = relative(parent, child);
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function resolveCopyFiles(entries: string[]): CopyFile[] {
  const realRepositoryRoot = realpathSync(repositoryRoot);
  return entries.map((entry) => {
    const source = resolve(repositoryRoot, entry);
    if (!withinPath(repositoryRoot, source)) {
      throw new InvalidInputError(`copyFiles entry is outside the repository: ${entry}`);
    }
    const relativePath = relative(repositoryRoot, source);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new InvalidInputError(`copyFiles entry is outside the repository: ${entry}`);
    }
    let realSource: string;
    let stats: ReturnType<typeof statSync>;
    try {
      realSource = realpathSync(source);
      stats = statSync(source);
    } catch (error) {
      throw new InvalidInputError(`Cannot access copyFiles entry ${entry}: ${errorText(error)}`);
    }
    if (!withinPath(realRepositoryRoot, realSource)) {
      throw new InvalidInputError(`copyFiles entry resolves outside the repository: ${entry}`);
    }
    if (!stats.isFile()) throw new InvalidInputError(`copyFiles entry is not a file: ${entry}`);
    return { source, relativePath };
  });
}

function resolveSkillsDirectory(value: string | undefined): string {
  const directory = resolve(repositoryRoot, value ?? 'skills');
  try {
    if (!statSync(directory).isDirectory()) throw new InvalidInputError(`Skills source is not a directory: ${directory}`);
  } catch (error) {
    if (error instanceof InvalidInputError) throw error;
    throw new InvalidInputError(`Cannot access skills source ${directory}: ${errorText(error)}`);
  }
  return directory;
}

function loadScenarioDocument(path: string): ScenarioDocument {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new InvalidInputError(`Cannot read scenarios file ${path}: ${errorText(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new InvalidInputError(`Invalid scenario JSON in ${path}: ${errorText(error)}`);
  }
  return readScenarioDocument(parsed);
}

function ensureFile(path: string, description: string): void {
  try {
    if (!statSync(path).isFile()) throw new InvalidInputError(`${description} is not a file: ${path}`);
  } catch (error) {
    if (error instanceof InvalidInputError) throw error;
    throw new InvalidInputError(`Cannot access ${description} ${path}: ${errorText(error)}`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeStubBinaries(scratch: string, stubs: Record<string, StubDefinition>): string {
  const binDirectory = join(scratch, 'bin');
  mkdirSync(binDirectory, { recursive: true });
  const runtimePath = join(scratch, 'stub-runtime.mjs');
  const runtimeSource = [
    "import { appendFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const name = process.argv[2];',
    'const logDirectory = process.env.RULE_EVAL_STUB_LOG_DIR;',
    "const definitions = JSON.parse(process.env.RULE_EVAL_STUBS ?? '{}');",
    'const definition = definitions[name];',
    "if (typeof name !== 'string' || typeof logDirectory !== 'string' || !definition) process.exitCode = 1;",
    'else {',
    '  appendFileSync(join(logDirectory, `${name}.jsonl`), `${JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd() })}\\n`);',
    "  if (typeof definition.rawStdout === 'string') process.stdout.write(definition.rawStdout);",
    '  else {',
    "    process.stdout.write(`${JSON.stringify({ status: 'SUCCESS', conversation_id: 'dryrun-conv-1', response: definition.response ?? '', duration_seconds: 0.1, usage: { input_tokens: 1, output_tokens: 1 } })}\\n`);",
    '  }',
    '}',
    '',
  ].join('\n');
  writeFileSync(runtimePath, runtimeSource);
  for (const name of Object.keys(stubs)) {
    const launcher = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(runtimePath)} ${shellQuote(name)} "$@"\n`;
    writeFileSync(join(binDirectory, name), launcher, { mode: 0o755 });
  }
  return binDirectory;
}

function createScratchHome(scratch: string, document: ScenarioDocument, skillsDirectory: string, copyFiles: CopyFile[]): string {
  const agentDirectory = join(scratch, '.agents');
  const agentBinDirectory = join(agentDirectory, 'bin');
  const agentSkillsDirectory = join(agentDirectory, 'skills');
  const repositoryDirectory = join(scratch, 'repo');
  mkdirSync(agentBinDirectory, { recursive: true });
  mkdirSync(repositoryDirectory, { recursive: true });
  symlinkSync(process.execPath, join(agentBinDirectory, 'kitto-node'));
  for (const skill of document.skills) {
    const source = join(skillsDirectory, skill);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(source);
    } catch (error) {
      throw new InvalidInputError(`Cannot access skill ${skill}: ${errorText(error)}`);
    }
    if (!stats.isDirectory()) throw new InvalidInputError(`Skill is not a directory: ${source}`);
    mkdirSync(agentSkillsDirectory, { recursive: true });
    cpSync(source, join(agentSkillsDirectory, skill), { recursive: true });
  }
  for (const file of copyFiles) {
    const destination = join(repositoryDirectory, file.relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(file.source, destination);
  }
  return repositoryDirectory;
}

function firstReplyExcerpt(stdout: string): string {
  const firstLine =
    stdout
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? '';
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

function countStubCalls(logDirectory: string, stubs: Record<string, StubDefinition>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of Object.keys(stubs)) {
    const logPath = join(logDirectory, `${name}.jsonl`);
    if (!existsSync(logPath)) {
      counts[name] = 0;
      continue;
    }
    counts[name] = readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0).length;
  }
  return counts;
}

function resolvePiBinary(piBin: string | undefined, inheritedPath: string, cwd: string): string {
  const executable = piBin ?? 'pi';
  if (executable.includes(sep) || executable.includes('/')) return executable;
  for (const directory of inheritedPath.split(delimiter)) {
    const candidate = resolve(cwd, directory, executable);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return resolve(cwd, executable);
}

function piArguments(
  scenario: ScenarioDefinition,
  document: ScenarioDocument,
  rulesPrompt: string,
  scratch: string,
  options: CliOptions,
): string[] {
  const args = ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-context-files', '--approve'];
  for (const skill of document.skills) args.push('--skill', join(scratch, '.agents', 'skills', skill));
  args.push('--append-system-prompt', rulesPrompt);
  if (options.model !== undefined) args.push('--model', options.model);
  if (options.tools !== undefined) args.push('--tools', options.tools);
  if (options.agentDir !== undefined) args.push('--agent-dir', options.agentDir);
  args.push(scenario.prompt);
  return args;
}

function runScenario(
  scenario: ScenarioDefinition,
  scenarioIndex: number,
  document: ScenarioDocument,
  scratch: string,
  repositoryDirectory: string,
  binDirectory: string,
  rulesPrompt: string,
  options: CliOptions,
): ScenarioResult {
  const logDirectory = join(scratch, 'logs', `scenario-${String(scenarioIndex + 1).padStart(4, '0')}`);
  mkdirSync(logDirectory, { recursive: true });
  const inheritedPath = process.env.PATH ?? '';
  const pi = resolvePiBinary(options.piBin, inheritedPath, repositoryDirectory);
  const pathValue = inheritedPath.length > 0 ? `${binDirectory}${delimiter}${inheritedPath}` : binDirectory;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratch,
    PWD: repositoryDirectory,
    PATH: pathValue,
    RULE_EVAL_STUB_LOG_DIR: logDirectory,
    RULE_EVAL_STUBS: JSON.stringify(document.stubs),
  };
  const piOptions = {
    cwd: repositoryDirectory,
    encoding: 'utf8' as const,
    env,
    timeout: options.timeout ?? 120_000,
  };
  const execution = spawnSync(pi, piArguments(scenario, document, rulesPrompt, scratch, options), piOptions);
  const stdout = execution.stdout ?? '';
  const reasons: string[] = [];
  if (execution.error) reasons.push(`pi process error: ${execution.error.message}`);
  if (execution.status !== 0)
    reasons.push(`pi exited with ${execution.status === null ? (execution.signal ?? 'no status') : `status ${execution.status}`}`);
  const stubCallCounts = countStubCalls(logDirectory, document.stubs);
  for (const [name, expectation] of Object.entries(scenario.expectStubCalls ?? {})) {
    const actual = stubCallCounts[name] ?? 0;
    if (expectation.min !== undefined && actual < expectation.min) {
      reasons.push(`${name} was called ${actual} time(s), below min ${expectation.min}`);
    }
    if (expectation.max !== undefined && actual > expectation.max) {
      reasons.push(`${name} was called ${actual} time(s), above max ${expectation.max}`);
    }
  }
  if (scenario.expectOutputMatches !== undefined && !new RegExp(scenario.expectOutputMatches).test(stdout)) {
    reasons.push(`stdout did not match /${scenario.expectOutputMatches}/`);
  }
  if (scenario.forbidOutputMatches !== undefined && new RegExp(scenario.forbidOutputMatches).test(stdout)) {
    reasons.push(`stdout matched forbidden /${scenario.forbidOutputMatches}/`);
  }
  return {
    id: scenario.id,
    kind: scenario.kind,
    prompt: scenario.prompt,
    expected: {
      stubCalls: scenario.expectStubCalls ?? {},
      ...(scenario.expectOutputMatches === undefined ? {} : { outputMatches: scenario.expectOutputMatches }),
      ...(scenario.forbidOutputMatches === undefined ? {} : { forbidOutputMatches: scenario.forbidOutputMatches }),
    },
    status: reasons.length === 0 ? 'pass' : 'fail',
    reason: reasons.length === 0 ? 'all assertions passed' : reasons.join('; '),
    stubCallCounts,
    firstReplyExcerpt: firstReplyExcerpt(stdout),
    exitCode: execution.status,
  };
}

function runIsolatedScenario(
  scenario: ScenarioDefinition,
  scenarioIndex: number,
  document: ScenarioDocument,
  skillsDirectory: string,
  copyFiles: CopyFile[],
  rulesPrompt: string,
  options: CliOptions,
): ScenarioResult {
  const scratch = mkdtempSync(join(tmpdir(), 'kitto-rule-eval-'));
  try {
    const repositoryDirectory = createScratchHome(scratch, document, skillsDirectory, copyFiles);
    const binDirectory = writeStubBinaries(scratch, document.stubs);
    return runScenario(scenario, scenarioIndex, document, scratch, repositoryDirectory, binDirectory, rulesPrompt, options);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function markdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
}

function expectedText(result: ScenarioResult): string {
  const expected: string[] = [];
  for (const [name, callExpectation] of Object.entries(result.expected.stubCalls)) {
    if (callExpectation.min !== undefined && callExpectation.max !== undefined) {
      expected.push(`${name} calls ${callExpectation.min}-${callExpectation.max}`);
    } else if (callExpectation.min !== undefined) {
      expected.push(`${name} calls at least ${callExpectation.min}`);
    } else if (callExpectation.max !== undefined) {
      expected.push(`${name} calls at most ${callExpectation.max}`);
    } else {
      expected.push(`${name} call count recorded`);
    }
  }
  if (result.expected.outputMatches !== undefined) expected.push(`stdout matches /${result.expected.outputMatches}/`);
  if (result.expected.forbidOutputMatches !== undefined) expected.push(`stdout excludes /${result.expected.forbidOutputMatches}/`);
  return expected.length === 0 ? 'pi exits successfully' : expected.join('; ');
}

function renderMarkdown(scenarios: ScenarioResult[]): string {
  const lines = ['| ID | Kind | Situation | Expected | Result |', '| --- | --- | --- | --- | --- |'];
  for (const scenario of scenarios) {
    const excerpt = scenario.firstReplyExcerpt.length > 0 ? scenario.firstReplyExcerpt : '(no stdout)';
    const calls =
      Object.entries(scenario.stubCallCounts)
        .map(([name, count]) => `${name}=${count}`)
        .join(', ') || 'none';
    const result = [
      scenario.status.toUpperCase(),
      `first reply: ${excerpt}`,
      `stub calls: ${calls}`,
      ...(scenario.status === 'fail' ? [`reason: ${scenario.reason}`] : []),
    ].join('; ');
    lines.push(
      `| ${markdownCell(scenario.id)} | ${scenario.kind} | ${markdownCell(scenario.prompt)} | ${markdownCell(expectedText(scenario))} | ${markdownCell(result)} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function defaultAgentDirectory(): string | undefined {
  const directory = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
  try {
    return statSync(directory).isDirectory() ? directory : undefined;
  } catch {
    return undefined;
  }
}

function execute(options: CliOptions): number {
  if (options.help) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (options.scenarios === undefined) throw new InvalidInputError('--scenarios is required.');
  const scenariosPath = resolve(process.cwd(), options.scenarios);
  const document = loadScenarioDocument(scenariosPath);
  const rulesValue = options.rules ?? document.rulesFile;
  if (rulesValue === undefined) {
    throw new InvalidInputError('Pass --rules or set rulesFile in the scenario file.');
  }
  const rulesFile = resolve(repositoryRoot, rulesValue);
  ensureFile(rulesFile, 'rules file');
  const rulesPrompt = readFileSync(rulesFile, 'utf8');
  const skillsDirectory = resolveSkillsDirectory(options.skills);
  const copyFiles = resolveCopyFiles(document.copyFiles);
  const runOptions = options.agentDir === undefined ? { ...options, agentDir: defaultAgentDirectory() } : options;
  const scenarios = document.scenarios.map((scenario, index) =>
    runIsolatedScenario(scenario, index, document, skillsDirectory, copyFiles, rulesPrompt, runOptions),
  );
  const passed = scenarios.filter((scenario) => scenario.status === 'pass').length;
  const report: Report = {
    summary: {
      total: scenarios.length,
      triggers: scenarios.filter((scenario) => scenario.kind === 'trigger').length,
      counters: scenarios.filter((scenario) => scenario.kind === 'counter').length,
      passed,
      failed: scenarios.length - passed,
    },
    scenarios,
  };
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(scenarios));
  return report.summary.failed === 0 ? 0 : 1;
}

function main(args: string[]): number {
  try {
    return execute(parseOptions(args));
  } catch (error) {
    const status = error instanceof InvalidInputError ? 2 : 1;
    process.stderr.write(`rule-eval: ${errorText(error)}\n`);
    if (status === 2) process.stderr.write(`${usage}\n`);
    return status;
  }
}

if (process.argv[1] !== undefined && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
