import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

type Options = {
  dir: string;
  ticket: string | null;
  goal: string;
  verify: string | null;
  out: string | null;
  vault: boolean;
  vaultDir: string | null;
  check: string | null;
  json: boolean;
};

type GitFacts = {
  root: string;
  repo: string;
  branch: string;
  head: string;
  clean: boolean;
  statusShort: string[];
  diffStat: string;
  recentCommits: string[];
};

type Handoff = {
  repo: string;
  path: string;
  generatedAt: string;
  ticket: string | null;
  goal: string;
  verify: string | null;
  git: {
    branch: string;
    head: string;
    clean: boolean;
    statusShort: string[];
    diffStat: string;
    recentCommits: string[];
  };
};

const USAGE = `Usage: handoff.ts [--dir <repo>] [--ticket <id>] [--goal <text>] [--verify <cmd>] [--out <path> | --vault [--vault-dir <dir>] | --check <file>] [--json] [-h|--help]

  --dir <repo>       Repository to inspect (default current directory)
  --ticket <id>      Ticket or work item identifier
  --goal <text>      Handoff goal (default: continue the current work)
  --verify <cmd>     Verification command to record in the handoff
  --out <path>       Write the handoff to this path and print the written path
  --vault            Write the handoff to <vault>/projects/<project-key>/handoffs/<ticket-or-branch>.md
  --vault-dir <dir>  Vault directory override for --vault (default: $KITTO_VAULT_DIR, state.json memory.dir, or $KITTO_HOME/vault)
  --check <file>     Compare a saved handoff file's branch/HEAD against the current repository (exit 0 unchanged, 1 drifted)
  --json             Print structured JSON instead of Markdown
  -h, --help         Show this help

Exit codes: 0 success (or unchanged for --check), 1 drifted (--check), 2 usage or repository error.`;

function fail(message: string): never {
  process.stderr.write(`handoff: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    dir: process.cwd(),
    ticket: null,
    goal: 'continue the current work',
    verify: null,
    out: null,
    vault: false,
    vaultDir: null,
    check: null,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) fail(`${arg} requires a value`);
      index += 1;
      return value;
    };

    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (arg === '--dir') {
      options.dir = next();
    } else if (arg === '--ticket') {
      options.ticket = next();
    } else if (arg === '--goal') {
      options.goal = next();
    } else if (arg === '--verify') {
      options.verify = next();
    } else if (arg === '--out') {
      options.out = next();
    } else if (arg === '--vault') {
      options.vault = true;
    } else if (arg === '--vault-dir') {
      const value = next();
      if (value.trim().length === 0) fail('--vault-dir requires a non-empty value');
      options.vaultDir = resolve(value);
    } else if (arg === '--check') {
      const value = next();
      if (value.trim().length === 0) fail('--check requires a non-empty value');
      options.check = resolve(value);
    } else if (arg === '--json') {
      options.json = true;
    } else {
      fail(`unknown argument ${arg}\n\n${USAGE}`);
    }
  }

  if (options.vault && options.out !== null) fail('--vault and --out cannot be used together');
  if (options.check !== null && (options.vault || options.out !== null)) {
    fail('--check cannot be used with --vault or --out');
  }
  if (options.vaultDir !== null && !options.vault) fail('--vault-dir requires --vault');

  return options;
}

function runGit(directory: string, args: readonly string[]): string {
  try {
    return execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function readGitFacts(directory: string): GitFacts {
  const requested = resolve(directory);
  if (!existsSync(requested) || !statSync(requested).isDirectory()) fail(`--dir is not a directory: ${requested}`);

  let root: string;
  try {
    if (runGit(requested, ['rev-parse', '--is-inside-work-tree']) !== 'true') fail(`--dir is not a Git worktree: ${requested}`);
    root = resolve(runGit(requested, ['rev-parse', '--show-toplevel']));
  } catch (error) {
    fail(`--dir is not a Git repository: ${requested} (${error instanceof Error ? error.message : String(error)})`);
  }

  const branch = runGit(root, ['branch', '--show-current']) || '(detached HEAD)';
  const head = runGit(root, ['rev-parse', 'HEAD']);
  const statusText = runGit(root, ['status', '--short']);
  const diffStat = runGit(root, ['diff', '--stat']);
  const recentText = runGit(root, ['log', '-3', '--pretty=format:%s']);

  return {
    root,
    repo: basename(root),
    branch,
    head,
    clean: statusText.length === 0,
    statusShort: statusText ? statusText.split('\n') : [],
    diffStat,
    recentCommits: recentText ? recentText.split('\n') : [],
  };
}

function makeHandoff(options: Options, facts: GitFacts): Handoff {
  return {
    repo: facts.repo,
    path: facts.root,
    generatedAt: new Date().toISOString(),
    ticket: options.ticket,
    goal: options.goal,
    verify: options.verify,
    git: {
      branch: facts.branch,
      head: facts.head,
      clean: facts.clean,
      statusShort: facts.statusShort,
      diffStat: facts.diffStat,
      recentCommits: facts.recentCommits,
    },
  };
}

function block(value: string, fallback: string): string {
  return ['```text', value || fallback, '```'].join('\n');
}

function markdown(handoff: Handoff): string {
  const status = handoff.git.clean ? 'clean' : 'dirty';
  const ticket = handoff.ticket ?? 'not specified';
  const verify = handoff.verify ? `\`${handoff.verify}\`` : 'not specified';
  const risk = handoff.git.clean
    ? 'No uncommitted worktree changes were detected.'
    : 'The worktree is dirty; preserve the listed uncommitted changes.';
  const recent = handoff.git.recentCommits.length
    ? handoff.git.recentCommits.map((subject) => `- ${subject}`).join('\n')
    : '- (no commits found)';

  return [
    `# ${handoff.repo} 交接：${handoff.goal}`,
    '',
    `**启动指令**：在 \`${handoff.path}\` 打开新会话并读本文件。`,
    '',
    '## 1. 可核对的状态',
    `- 时间：${handoff.generatedAt}`,
    `- 工单：${ticket}`,
    `- 路径：${handoff.path}`,
    `- 分支：${handoff.git.branch}`,
    `- HEAD：${handoff.git.head}`,
    `- 工作树：${status}`,
    '- `git status --short`：',
    block(handoff.git.statusShort.join('\n'), '(clean)'),
    '- `git diff --stat`：',
    block(handoff.git.diffStat, '(no unstaged diff)'),
    '- 最近 3 个提交：',
    recent,
    '- 已完成项与验证命令（附结果）：',
    '  - 已完成项：以上分支、HEAD、工作树、差异和提交事实由本脚本读取。',
    `  - 验证命令：${verify}`,
    '  - 结果：未由本脚本执行；在新会话中运行并记录结果。',
    `- 未决风险：${risk}`,
    '',
    '## 2. 从这里开始',
    `- 第一个具体动作：打开 \`${handoff.path}\`，读取本文件后执行 ${verify}。`,
    `- inScope 路径：\`${handoff.path}\``,
    `- 验收标准：完成“${handoff.goal}”，并记录验证命令结果。`,
    '- 需要先确认的决策：无；若目标或范围已改变，先更新本交接文件。',
    '',
    '## 3. 别踩',
    '- 不要根据文件名或记忆猜测 SHA、分支或变更文件；以本文件列出的 Git 事实为准。',
    '- 不要覆盖工作树中尚未提交的变更。',
    '',
  ].join('\n');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalLocation(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(path);
    throw error;
  }
}

function resolveKittoHome(): string {
  const envHome = process.env.KITTO_HOME;
  if (typeof envHome === 'string' && envHome.trim().length > 0) return resolve(envHome);
  const envXdg = process.env.XDG_DATA_HOME;
  const dataHome = typeof envXdg === 'string' && envXdg.trim().length > 0 ? resolve(envXdg) : join(homedir(), '.local', 'share');
  return resolve(dataHome, 'kitto');
}

function resolveVaultDir(vaultFlag: string | null): string {
  if (vaultFlag !== null) return vaultFlag;
  const envVault = process.env.KITTO_VAULT_DIR;
  if (typeof envVault === 'string' && envVault.trim().length > 0) return resolve(envVault);

  const kittoHome = resolveKittoHome();
  const statePath = join(kittoHome, 'state.json');
  let rawState: string;
  try {
    rawState = readFileSync(statePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return join(kittoHome, 'vault');
    throw error;
  }

  const parsed = JSON.parse(rawState) as unknown;
  if (
    isPlainRecord(parsed) &&
    isPlainRecord(parsed.memory) &&
    typeof parsed.memory.dir === 'string' &&
    parsed.memory.dir.trim().length > 0
  ) {
    return resolve(kittoHome, parsed.memory.dir);
  }
  return join(kittoHome, 'vault');
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_TERMINAL_PROMPT = '0';
  if (process.env.GIT_CONFIG_NOSYSTEM === '1') env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function runGitIdentity(dir: string, args: readonly string[]): string | null {
  const result = spawnSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-C', dir, ...args],
    {
      env: cleanGitEnv(),
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout.replace(/\r?\n$/u, '');
}

function normalizeRemoteUrl(raw: string): string {
  let value = raw.trim();
  const schemeMatch = /^(?:ssh|https?):\/\//iu.exec(value);
  const hadScheme = schemeMatch !== null;
  if (schemeMatch) value = value.slice(schemeMatch[0].length);

  if (!value.startsWith('/') && !value.startsWith('./') && !value.startsWith('../')) {
    const slashIndex = value.indexOf('/');
    const authority = slashIndex === -1 ? value : value.slice(0, slashIndex);
    const atIndex = authority.lastIndexOf('@');
    if (atIndex !== -1) value = value.slice(atIndex + 1);

    if (!hadScheme) {
      const updatedSlash = value.indexOf('/');
      const preSlash = updatedSlash === -1 ? value : value.slice(0, updatedSlash);
      const colonIndex = preSlash.indexOf(':');
      if (colonIndex > 0 && !(colonIndex === 1 && /^[A-Za-z]$/u.test(preSlash[0]) && value[2] === '\\')) {
        const hostPart = value.slice(0, colonIndex);
        const pathPart = value.slice(colonIndex + 1).replace(/^\/+/u, '');
        value = pathPart.length > 0 ? `${hostPart}/${pathPart}` : hostPart;
      }
    }
  }

  const slashAfterHost = value.indexOf('/');
  if (slashAfterHost > 0) {
    value = `${value.slice(0, slashAfterHost).toLowerCase()}${value.slice(slashAfterHost)}`;
  } else if (slashAfterHost === -1 && !value.startsWith('/')) {
    value = value.toLowerCase();
  }

  value = value.replace(/\/+$/u, '');
  if (value.endsWith('.git')) value = value.slice(0, -4);
  value = value.replace(/\/+$/u, '');
  return value;
}

function sanitizeSlug(value: string, fallback: string, maxLength = 64): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '');
  const capped = sanitized.slice(0, maxLength).replace(/[._-]+$/u, '');
  return capped.length > 0 ? capped : fallback;
}

function readGitRemote(dir: string): string | null {
  const origin = runGitIdentity(dir, ['config', '--get', 'remote.origin.url']);
  if (origin && origin.trim().length > 0) return origin.trim();

  const remotesRaw = runGitIdentity(dir, ['remote']);
  if (!remotesRaw) return null;
  for (const remoteName of remotesRaw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)) {
    const candidate = runGitIdentity(dir, ['config', '--get', `remote.${remoteName}.url`]);
    if (candidate && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

function resolveProjectKey(dir: string): string {
  const baseDir = canonicalLocation(resolve(dir));
  const rawCommonDir = runGitIdentity(baseDir, ['rev-parse', '--git-common-dir']);
  if (rawCommonDir === null || rawCommonDir.length === 0) {
    const base = sanitizeSlug(basename(baseDir), 'dir');
    return `dir-${base}-${sha256(baseDir).slice(0, 12)}`;
  }

  const commonDir = canonicalLocation(resolve(baseDir, rawCommonDir));
  const rawToplevel = runGitIdentity(baseDir, ['rev-parse', '--show-toplevel']);
  const toplevel = rawToplevel && rawToplevel.length > 0 ? canonicalLocation(resolve(baseDir, rawToplevel)) : null;
  const repoRoot = basename(commonDir) === '.git' ? canonicalLocation(dirname(commonDir)) : (toplevel ?? commonDir);

  const remote = readGitRemote(baseDir);
  if (remote !== null) {
    const normalized = normalizeRemoteUrl(remote);
    if (normalized.length > 0) {
      const slug = sanitizeSlug(normalized, 'repo');
      return `${slug}-${sha256(normalized).slice(0, 8)}`;
    }
  }

  const base = sanitizeSlug(basename(repoRoot), 'repo');
  return `local-${base}-${sha256(repoRoot).slice(0, 12)}`;
}

function writeOutput(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function parseRecordedGit(filePath: string): { branch: string; head: string } {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) fail(`handoff file does not exist: ${filePath}`);
  const raw = readFileSync(filePath, 'utf8');
  if (raw.trimStart().startsWith('{')) {
    const parsed = JSON.parse(raw) as unknown;
    const candidate = isPlainRecord(parsed) && isPlainRecord(parsed.handoff) ? parsed.handoff : parsed;
    if (isPlainRecord(candidate) && isPlainRecord(candidate.git)) {
      const branch = candidate.git.branch;
      const head = candidate.git.head;
      if (typeof branch === 'string' && typeof head === 'string' && head.length > 0) return { branch, head };
    }
    fail(`cannot extract git branch/head from JSON handoff: ${filePath}`);
  }
  const branchMatch = /^- 分支：(.+)$/mu.exec(raw);
  const headMatch = /^- HEAD：([0-9a-f]{7,64})$/imu.exec(raw);
  if (!branchMatch || !headMatch) fail(`cannot extract recorded branch/HEAD from Markdown handoff: ${filePath}`);
  return { branch: branchMatch[1].trim(), head: headMatch[1].trim() };
}

function checkDrift(filePath: string, facts: GitFacts, asJson: boolean): void {
  const recorded = parseRecordedGit(filePath);
  let drift: 'unchanged' | 'branch_changed' | 'ahead' | 'diverged' = 'unchanged';
  if (recorded.branch !== facts.branch) {
    drift = 'branch_changed';
  } else if (recorded.head !== facts.head) {
    const ancestor = spawnSync('git', ['-C', facts.root, 'merge-base', '--is-ancestor', recorded.head, facts.head], {
      stdio: 'ignore',
    });
    drift = ancestor.status === 0 ? 'ahead' : 'diverged';
  }
  const report = {
    handoffFile: filePath,
    repo: facts.repo,
    drift,
    clean: facts.clean,
    recordedBranch: recorded.branch,
    currentBranch: facts.branch,
    recordedHead: recorded.head,
    currentHead: facts.head,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `Handoff check: ${drift}`,
        `Branch: ${recorded.branch} -> ${facts.branch}`,
        `HEAD: ${recorded.head} -> ${facts.head}`,
        `Worktree: ${facts.clean ? 'clean' : 'dirty'}`,
      ].join('\n') + '\n',
    );
  }
  process.exitCode = drift === 'unchanged' ? 0 : 1;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const facts = readGitFacts(options.dir);
  if (options.check !== null) {
    checkDrift(options.check, facts, options.json);
    return;
  }
  const handoff = makeHandoff(options, facts);

  if (options.vault) {
    const vaultDir = resolveVaultDir(options.vaultDir);
    const projectKey = resolveProjectKey(facts.root);
    const rawName = options.ticket !== null && options.ticket.trim().length > 0 ? options.ticket.trim() : facts.branch;
    const fileName = `${sanitizeSlug(rawName, 'handoff', 80)}.md`;
    const output = join(vaultDir, 'projects', projectKey, 'handoffs', fileName);
    writeOutput(output, markdown(handoff));
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ path: output, projectKey, vault: vaultDir, handoff }, null, 2)}\n`);
    } else {
      process.stdout.write(`Wrote ${output}\n`);
    }
    return;
  }

  const content = options.json ? `${JSON.stringify(handoff, null, 2)}\n` : markdown(handoff);

  if (options.out) {
    const output = resolve(options.out);
    writeOutput(output, content);
    process.stdout.write(`Wrote ${output}\n`);
    return;
  }

  process.stdout.write(content);
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
