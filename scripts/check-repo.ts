import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, parseAllDocuments } from 'yaml';
import { validateExternalSkillsManifest } from '../lib/external-skills.ts';
import { HOST_NAMES, HOST_SPECS } from '../lib/hosts/registry.ts';
import { CI_HOST_PINS, CI_PNPM_VERSION } from './ci-install-native.ts';
import { sameLocation } from '../lib/paths.ts';

const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const ignoredDirs = new Set(['.git', 'node_modules', 'dist']);
const repoDevLeakTerms = ['lib/hosts/registry.ts', 'vite.config.mjs', 'npm run lint:invariants'];
export const INSTRUCTION_BUDGETS = {
  commonMaxBytes: 4_500,
  addendumMaxBytes: 1_800,
  totalInstructionsMaxBytes: 10_000,
  skillDescMaxBytes: 350,
  totalSkillDescMaxBytes: 2_600,
  elementalSkillMaxBytes: 1_200,
} as const;
const ELEMENTAL_SKILLS = new Set(['design-principles', 'project-goals', 'empirical-research']);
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
        let parsedFm: Record<string, unknown> | null = null;
        try {
          const doc = parseYaml(fm);
          if (doc && typeof doc === 'object' && !Array.isArray(doc)) parsedFm = doc as Record<string, unknown>;
        } catch {
          errors.push(`${rel}: invalid YAML frontmatter`);
        }
        const name = typeof parsedFm?.name === 'string' ? parsedFm.name.trim() : '';
        const desc = typeof parsedFm?.description === 'string' ? parsedFm.description.trim() : '';
        if (!name) errors.push(`${rel}: missing frontmatter "name"`);
        else if (dirName && name !== dirName) errors.push(`${rel}: frontmatter name "${name}" does not match directory "${dirName}"`);
        if (!desc) errors.push(`${rel}: missing frontmatter "description"`);
        else if (rel.startsWith('skills/') && Buffer.byteLength(desc, 'utf8') > INSTRUCTION_BUDGETS.skillDescMaxBytes) {
          errors.push(
            `${rel}: frontmatter description is ${Buffer.byteLength(desc, 'utf8')} bytes (max ${INSTRUCTION_BUDGETS.skillDescMaxBytes})`,
          );
        }
        if (rel.startsWith('skills/') && ELEMENTAL_SKILLS.has(dirName)) {
          const bodyBytes = Buffer.byteLength(text, 'utf8');
          if (bodyBytes > INSTRUCTION_BUDGETS.elementalSkillMaxBytes) {
            errors.push(`${rel}: elemental skill is ${bodyBytes} bytes (max ${INSTRUCTION_BUDGETS.elementalSkillMaxBytes})`);
          }
        }
      }
    }

    if (rel === 'config/instructions/common.md' || /^config\/[^/]+\/(?:AGENTS|CLAUDE)\.md$/.test(rel)) {
      for (const term of repoDevLeakTerms) {
        if (text.includes(term)) errors.push(`${rel}: contains repo-development term "${term}"`);
      }
    }
  }

  // Instruction & bundled skill description byte budgets
  const commonPath = join(rootDir, 'config/instructions/common.md');
  let totalInstructionBytes = 0;
  if (existsSync(commonPath)) {
    const bytes = statSync(commonPath).size;
    totalInstructionBytes += bytes;
    if (bytes > INSTRUCTION_BUDGETS.commonMaxBytes) {
      errors.push(`config/instructions/common.md: ${bytes} bytes exceeds budget (${INSTRUCTION_BUDGETS.commonMaxBytes})`);
    }
  }
  for (const host of HOST_NAMES) {
    const spec = HOST_SPECS[host];
    const addendumRel = `${spec.configDir}/${spec.instructionsFile}`;
    const addendumPath = join(rootDir, addendumRel);
    if (!existsSync(addendumPath)) continue;
    const bytes = statSync(addendumPath).size;
    totalInstructionBytes += bytes;
    if (bytes > INSTRUCTION_BUDGETS.addendumMaxBytes) {
      errors.push(`${addendumRel}: ${bytes} bytes exceeds budget (${INSTRUCTION_BUDGETS.addendumMaxBytes})`);
    }
  }
  if (totalInstructionBytes > INSTRUCTION_BUDGETS.totalInstructionsMaxBytes) {
    errors.push(`instructions total: ${totalInstructionBytes} bytes exceeds budget (${INSTRUCTION_BUDGETS.totalInstructionsMaxBytes})`);
  }

  const skillsDir = join(rootDir, 'skills');
  if (existsSync(skillsDir)) {
    let totalDescBytes = 0;
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(skillsDir, entry.name, 'SKILL.md');
      if (!existsSync(skillPath)) continue;
      const fm = readFileSync(skillPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
      if (!fm) continue;
      try {
        const doc = parseYaml(fm);
        if (doc && typeof doc === 'object' && !Array.isArray(doc) && typeof (doc as Record<string, unknown>).description === 'string') {
          totalDescBytes += Buffer.byteLength(((doc as Record<string, unknown>).description as string).trim(), 'utf8');
        }
      } catch {}
    }
    if (totalDescBytes > INSTRUCTION_BUDGETS.totalSkillDescMaxBytes) {
      errors.push(
        `skills/*/SKILL.md descriptions total: ${totalDescBytes} bytes exceeds budget (${INSTRUCTION_BUDGETS.totalSkillDescMaxBytes})`,
      );
    }
  }

  // Verify every literal (non-glob) path referenced in rules/*.yml exists
  const rulesDir = join(rootDir, 'rules');
  if (existsSync(rulesDir)) {
    for (const rel of walkFiles(rulesDir, (file) => /\.ya?ml$/.test(file), rootDir)) {
      const docs = parseAllDocuments(readFileSync(join(rootDir, rel), 'utf8'));
      for (const doc of docs) {
        const parsed = doc.toJS() as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object') continue;
        for (const field of ['files', 'ignores'] as const) {
          const entries = parsed[field];
          if (!Array.isArray(entries)) continue;
          for (const pattern of entries) {
            if (typeof pattern !== 'string') continue;
            if (/[*?[\]{}]/u.test(pattern)) continue;
            const target = join(rootDir, pattern);
            if (!existsSync(target)) {
              errors.push(`${rel}: referenced ${field} path "${pattern}" does not exist`);
            }
          }
        }
      }
    }
  }

  // Enforce HOST_NAMES parity in package.json, README.md, and bin/kitto.ts
  const pkgPath = join(rootDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { description?: string };
    if (typeof pkg.description === 'string') {
      const lower = pkg.description.toLowerCase();
      for (const host of HOST_NAMES) {
        const tokens = [host, HOST_SPECS[host].label.toLowerCase().split(' (')[0]];
        if (!tokens.some((token) => lower.includes(token))) {
          errors.push(`package.json: description omits host "${host}" from HOST_NAMES`);
        }
      }
    }
  }
  const readmePath = join(rootDir, 'README.md');
  if (existsSync(readmePath) && existsSync(pkgPath)) {
    const readme = readFileSync(readmePath, 'utf8');
    for (const host of HOST_NAMES) {
      if (!new RegExp(`\\b${host}\\b`, 'i').test(readme)) {
        errors.push(`README.md: omits host "${host}" from HOST_NAMES`);
      }
    }
  }
  const cliPath = join(rootDir, 'bin/kitto.ts');
  if (existsSync(cliPath)) {
    const cliText = readFileSync(cliPath, 'utf8');
    const agentsMatch = cliText.match(/--agents\s+([a-z0-9,]+)/);
    const hostMatch = cliText.match(/--host\s+([a-z0-9|]+)/);
    for (const host of HOST_NAMES) {
      if (agentsMatch && !agentsMatch[1].split(',').includes(host)) {
        errors.push(`bin/kitto.ts: --agents help omits host "${host}" from HOST_NAMES`);
      }
      if (hostMatch && !hostMatch[1].split('|').includes(host)) {
        errors.push(`bin/kitto.ts: --host help omits host "${host}" from HOST_NAMES`);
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

  // Validate config/external-skills.json manifest if present
  const extManifestPath = join(rootDir, 'config/external-skills.json');
  if (existsSync(extManifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(extManifestPath, 'utf8'));
      validateExternalSkillsManifest(parsed, 'config/external-skills.json');
    } catch (error) {
      errors.push((error as Error).message);
    }
  }

  return errors;
}

function checkVersions(rootDir: string): void {
  const pinned = new Map<string, string>([
    ...Object.entries(CI_HOST_PINS).map(([name, host]): [string, string] => [`CI_HOST_PINS.${name}.version`, host.version]),
    ['CI_PNPM_VERSION', CI_PNPM_VERSION],
  ]);
  const failures: string[] = [];
  for (const dir of ['lib', 'integration', 'bin', 'scripts', '.github']) {
    const base = join(rootDir, dir);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const rel of walkFiles(base, () => true, rootDir)) {
      if (rel === 'scripts/ci-install-native.ts') continue;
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
  if (failures.length) {
    console.error(`CI host version literals must stay in scripts/ci-install-native.ts:\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log('No pinned host version literals outside scripts/ci-install-native.ts.');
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
