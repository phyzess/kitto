import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

type Options = {
  dir: string;
  ticket: string | null;
  goal: string;
  verify: string | null;
  out: string | null;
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

const USAGE = `Usage: handoff.ts [--dir <repo>] [--ticket <id>] [--goal <text>] [--verify <cmd>] [--out <path>] [--json] [-h|--help]

  --dir <repo>       Repository to inspect (default current directory)
  --ticket <id>      Ticket or work item identifier
  --goal <text>      Handoff goal (default: continue the current work)
  --verify <cmd>     Verification command to record in the handoff
  --out <path>       Write the handoff to this path and print the written path
  --json             Print structured JSON instead of Markdown
  -h, --help         Show this help

Exit codes: 0 success, 2 usage or repository error.`;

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
    } else if (arg === '--json') {
      options.json = true;
    } else {
      fail(`unknown argument ${arg}\n\n${USAGE}`);
    }
  }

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

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const facts = readGitFacts(options.dir);
  const handoff = makeHandoff(options, facts);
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
