import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';

const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const ignoredDirs = new Set(['.git', 'node_modules', 'dist']);
const repoDevLeakTerms = ['lib/host-pins.ts', 'vite.config.mjs', 'npm run lint:invariants', 'scripts/check-comments.ts'];
const bash4Patterns: Array<{ label: string; regex: RegExp }> = [
  { label: 'declare -A (bash 4+)', regex: /\bdeclare\s+-[A-Za-z]*A/ },
  { label: 'mapfile/readarray (bash 4+)', regex: /\b(mapfile|readarray)\b/ },
  { label: '|& pipe (bash 4+)', regex: /\|&/ },
  { label: 'case-modification expansion (bash 4+)', regex: /\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,|\^\^)\}/ },
  { label: 'unbraced $var before non-ASCII', regex: /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/ },
];

function walkFiles(dir: string, predicate: (rel: string) => boolean, rootDir = dir): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) results.push(...walkFiles(full, predicate, rootDir));
      continue;
    }
    const rel = relative(rootDir, full).split('\\').join('/');
    if (predicate(rel)) results.push(rel);
  }
  return results;
}

function stripCodeFences(markdown: string): string {
  const lines = markdown.split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return '';
      }
      return inFence ? '' : line;
    })
    .join('\n');
}

function checkRelativeLinks(rootDir: string, mdFiles: string[]): string[] {
  const errors: string[] = [];
  const linkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const rel of mdFiles) {
    const content = stripCodeFences(readFileSync(join(rootDir, rel), 'utf8'));
    for (const match of content.matchAll(linkRegex)) {
      const rawTarget = match[1] ?? '';
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget) ||
        rawTarget.startsWith('<') ||
        rawTarget.startsWith('/')
      ) {
        continue;
      }
      const targetPath = rawTarget.split('#')[0]?.split('?')[0] ?? '';
      if (!targetPath) continue;
      const resolved = resolve(dirname(join(rootDir, rel)), targetPath);
      if (!existsSync(resolved)) {
        errors.push(`${rel}: broken relative link "${rawTarget}"`);
      }
    }
  }
  return errors;
}

function checkSkillFrontmatter(rootDir: string, mdFiles: string[]): string[] {
  const errors: string[] = [];
  const skillFiles = mdFiles.filter((rel) => /(^|\/)SKILL\.md$/.test(rel));
  for (const rel of skillFiles) {
    const text = readFileSync(join(rootDir, rel), 'utf8');
    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) {
      errors.push(`${rel}: missing YAML frontmatter`);
      continue;
    }
    const fm = fmMatch[1] ?? '';
    const nameMatch = fm.match(/^name:\s*(.+)$/m);
    const descMatch = fm.match(/^description:\s*(.+)$/m);
    const dirName = rel.split('/').at(-2) ?? '';
    const name = nameMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? '';
    const desc = descMatch?.[1]?.trim() ?? '';
    if (!name) errors.push(`${rel}: missing frontmatter "name"`);
    else if (dirName && name !== dirName) errors.push(`${rel}: frontmatter name "${name}" does not match directory "${dirName}"`);
    if (!desc) errors.push(`${rel}: missing frontmatter "description"`);
  }
  return errors;
}

function checkProductRuleBoundary(rootDir: string, mdFiles: string[]): string[] {
  const errors: string[] = [];
  const productRules = mdFiles.filter((rel) => rel === 'config/instructions/common.md' || /^config\/[^/]+\/AGENTS\.md$/.test(rel));
  for (const rel of productRules) {
    const text = readFileSync(join(rootDir, rel), 'utf8');
    for (const term of repoDevLeakTerms) {
      if (text.includes(term)) {
        errors.push(`${rel}: contains repo-development term "${term}"`);
      }
    }
  }
  return errors;
}

function checkShellCompat(rootDir: string): string[] {
  const errors: string[] = [];
  const shellFiles = walkFiles(
    rootDir,
    (rel) => rel === 'setup.sh' || rel === 'install.sh' || /^\.github\/workflows\/.*\.ya?ml$/.test(rel),
  );
  for (const rel of shellFiles) {
    const lines = readFileSync(join(rootDir, rel), 'utf8').split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? '';
      if (/^\s*#/.test(line)) continue;
      for (const { label, regex } of bash4Patterns) {
        if (regex.test(line)) {
          errors.push(`${rel}:${index + 1}: ${label}`);
        }
      }
    }
  }
  return errors;
}

export function checkDocsDrift(rootDir: string): string[] {
  const mdFiles = walkFiles(rootDir, (rel) => rel.endsWith('.md'));
  return [
    ...checkRelativeLinks(rootDir, mdFiles),
    ...checkSkillFrontmatter(rootDir, mdFiles),
    ...checkProductRuleBoundary(rootDir, mdFiles),
    ...checkShellCompat(rootDir),
  ];
}

const isMain = Boolean(process.argv[1]) && sameLocation(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  const rootIndex = process.argv.indexOf('--root');
  const rootDir = rootIndex > 0 ? resolve(process.argv[rootIndex + 1] ?? '') : defaultRoot;
  const errors = checkDocsDrift(rootDir);
  if (errors.length) {
    console.error(`Docs/rule drift checks failed:\n${errors.map((error) => `  ${error}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Docs, skill frontmatter, product rule boundaries, and shell compatibility passed.');
}
