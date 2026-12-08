import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hosts, pnpmVersion, routingHostVersion } from '../lib/host-pins.ts';
import { sameLocation } from '../lib/paths.ts';

const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const ignoredDirs = new Set(['.git', 'node_modules', 'dist']);
const repoDevLeakTerms = ['lib/host-pins.ts', 'vite.config.mjs', 'npm run lint:invariants'];
const bash4Patterns: Array<{ label: string; regex: RegExp }> = [
  { label: 'declare -A (bash 4+)', regex: /\bdeclare\s+-[A-Za-z]*A/ },
  { label: 'mapfile/readarray (bash 4+)', regex: /\b(mapfile|readarray)\b/ },
  { label: '|& pipe (bash 4+)', regex: /\|&/ },
  { label: 'case-modification expansion (bash 4+)', regex: /\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,|\^\^)\}/ },
  { label: 'unbraced $var before non-ASCII', regex: /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/ },
];

function walkFiles(dir: string, predicate: (rel: string) => boolean, rootDir = dir, skip = ignoredDirs): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) results.push(...walkFiles(full, predicate, rootDir, skip));
      continue;
    }
    const rel = relative(rootDir, full).split('\\').join('/');
    if (predicate(rel)) results.push(rel);
  }
  return results;
}

function stripCodeFences(markdown: string): string {
  let inFence = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return '';
      }
      return inFence ? '' : line;
    })
    .join('\n');
}

export function checkDocsDrift(rootDir: string): string[] {
  const errors: string[] = [];
  const mdFiles = walkFiles(rootDir, (rel) => rel.endsWith('.md'));
  const linkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  for (const rel of mdFiles) {
    const text = readFileSync(join(rootDir, rel), 'utf8');
    for (const match of stripCodeFences(text).matchAll(linkRegex)) {
      const raw = match[1] ?? '';
      if (!raw || raw.startsWith('#') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('<') || raw.startsWith('/')) {
        continue;
      }
      const target = raw.split('#')[0]?.split('?')[0] ?? '';
      if (target && !existsSync(resolve(dirname(join(rootDir, rel)), target))) {
        errors.push(`${rel}: broken relative link "${raw}"`);
      }
    }

    if (/(^|\/)SKILL\.md$/.test(rel)) {
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
      if (!fm) {
        errors.push(`${rel}: missing YAML frontmatter`);
      } else {
        const dirName = rel.split('/').at(-2) ?? '';
        const name =
          fm
            .match(/^name:\s*(.+)$/m)?.[1]
            ?.trim()
            .replace(/^['"]|['"]$/g, '') ?? '';
        const desc = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? '';
        if (!name) errors.push(`${rel}: missing frontmatter "name"`);
        else if (dirName && name !== dirName) errors.push(`${rel}: frontmatter name "${name}" does not match directory "${dirName}"`);
        if (!desc) errors.push(`${rel}: missing frontmatter "description"`);
      }
    }

    if (rel === 'config/instructions/common.md' || /^config\/[^/]+\/AGENTS\.md$/.test(rel)) {
      for (const term of repoDevLeakTerms) {
        if (text.includes(term)) errors.push(`${rel}: contains repo-development term "${term}"`);
      }
    }
  }

  const shellFiles = walkFiles(
    rootDir,
    (rel) => rel === 'setup.sh' || rel === 'install.sh' || /^\.github\/workflows\/.*\.ya?ml$/.test(rel),
  );
  for (const rel of shellFiles) {
    const lines = readFileSync(join(rootDir, rel), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (/^\s*#/.test(line)) continue;
      for (const { label, regex } of bash4Patterns) {
        if (regex.test(line)) errors.push(`${rel}:${i + 1}: ${label}`);
      }
    }
  }

  return errors;
}

function checkVersions(rootDir: string): void {
  const pinned = new Map<string, string>([
    ...Object.entries(hosts).map(([name, host]): [string, string] => [`hosts.${name}.version`, host.version]),
    ['pnpmVersion', pnpmVersion],
    ['routingHostVersion', routingHostVersion],
  ]);
  const failures: string[] = [];
  for (const dir of ['lib', 'integration', 'bin', 'scripts', '.github']) {
    const base = join(rootDir, dir);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const rel of walkFiles(base, () => true, rootDir)) {
      if (rel === 'lib/host-pins.ts') continue;
      const text = readFileSync(join(rootDir, rel), 'utf8');
      for (const [label, version] of pinned) {
        const pattern = new RegExp(`(?<![\\w.])${version.replace(/[.+]/g, '\\$&')}(?!\\w|\\.\\d)`, 'g');
        for (const match of text.matchAll(pattern)) {
          const line = text.slice(0, match.index).split('\n').length;
          failures.push(`${rel}:${line} repeats ${label} (${version})`);
        }
      }
    }
  }
  const docsDir = join(rootDir, 'docs');
  if (statSync(docsDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(docsDir).filter((f) => f.endsWith('.md'))) {
      const text = readFileSync(join(docsDir, entry), 'utf8');
      for (const version of new Set(text.match(/\d+\.\d+\.\d+-rc\.\d+/g) ?? [])) {
        if (version !== hosts.dsh.version && version !== routingHostVersion) {
          console.warn(`warning: docs/${entry} mentions DSH ${version}, which is neither the baseline nor the routing version.`);
        }
      }
    }
  }
  if (failures.length) {
    console.error(`Version literals must be imported from lib/host-pins.ts:\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log('No pinned host version literals outside lib/host-pins.ts.');
}

async function checkTestWiring(rootDir: string): Promise<void> {
  const { default: config } = await import(new URL('../vite.config.mjs', import.meta.url).href);
  const includes: string[] = config.test?.include ?? [];
  const files = readdirSync(join(rootDir, 'tests')).filter((name) => name.endsWith('.test.ts'));
  const stray = walkFiles(
    rootDir,
    (rel) => /\.test\.(ts|mts|js|mjs|cjs)$/.test(rel),
    rootDir,
    new Set([...ignoredDirs, 'tests', '.agents']),
  );
  if (!includes.includes('tests/**/*.test.ts')) {
    console.error('vite.config.mjs test.include must contain "tests/**/*.test.ts".');
    process.exit(1);
  }
  if (stray.length) {
    console.error(`Test files outside tests/:\n${stray.map((file) => `  ${file}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`All ${files.length} test files are covered by "npm test".`);
}

function checkDistDeterminism(rootDir: string, runs: number): void {
  const dist = join(rootDir, 'dist');
  const buildHash = () => {
    const result = spawnSync('npm', ['run', 'build', '--silent'], { cwd: rootDir, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('npm run build failed.');
    const hash = createHash('sha256');
    for (const rel of walkFiles(dist, () => true, dist, new Set()).sort()) {
      hash
        .update(`${rel}\0`)
        .update(readFileSync(join(dist, rel)))
        .update('\0');
    }
    return hash.digest('hex');
  };
  const hashes = Array.from({ length: runs }, buildHash);
  if (new Set(hashes).size !== 1) {
    console.error(`dist differs between builds:\n${hashes.join('\n')}`);
    process.exit(1);
  }
  console.log(`dist is identical across ${runs} builds (${hashes[0].slice(0, 12)}).`);
}

const isMain = Boolean(process.argv[1]) && sameLocation(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const rootIndex = rest.indexOf('--root');
  const rootDir = rootIndex >= 0 ? resolve(rest[rootIndex + 1] ?? '') : defaultRoot;
  if (cmd === 'docs') {
    const errors = checkDocsDrift(rootDir);
    if (errors.length) {
      console.error(`Docs/rule drift checks failed:\n${errors.map((e) => `  ${e}`).join('\n')}`);
      process.exit(1);
    }
    console.log('Docs, skill frontmatter, product rule boundaries, and shell compatibility passed.');
  } else if (cmd === 'versions') {
    checkVersions(rootDir);
  } else if (cmd === 'test-wiring') {
    await checkTestWiring(rootDir);
  } else if (cmd === 'dist-determinism') {
    checkDistDeterminism(rootDir, Number(rest[0] ?? 2));
  } else {
    console.error('Usage: node scripts/check-repo.ts <docs|versions|test-wiring|dist-determinism> [args]');
    process.exit(2);
  }
}
