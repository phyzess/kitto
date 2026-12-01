import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@ast-grep/napi';
import type { SgNode } from '@ast-grep/napi';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

type ExtractedImport = {
  kind: 'import' | 'export' | 'dynamic-import';
  specifier: string;
  line: number;
};

type Violation = {
  file: string;
  skill: string;
  kind: ExtractedImport['kind'];
  specifier: string;
  line: number;
};

const SCRIPT_EXTENSIONS = new Set(['.ts', '.mjs', '.js']);
const TYPE_ONLY_PARENTS = new Set([
  'type_query',
  'type_annotation',
  'type_alias_declaration',
  'interface_declaration',
  'type_arguments',
  'type_parameter',
  'type_assertion',
]);

const skillsRoot = fileURLToPath(new URL('../skills', import.meta.url));

function collectSkillFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSkillFiles(fullPath));
    } else if (entry.isFile() && SCRIPT_EXTENSIONS.has(extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function unescapeStringBody(inner: string): string {
  if (!inner.includes('\\')) return inner;
  return inner.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/gu,
    (_match: string, cp: string, u4: string, x2: string, single: string): string => {
      if (cp) return String.fromCodePoint(Number.parseInt(cp, 16));
      if (u4) return String.fromCodePoint(Number.parseInt(u4, 16));
      if (x2) return String.fromCodePoint(Number.parseInt(x2, 16));
      const escaped: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
      return escaped[single] ?? single;
    },
  );
}

function decodeLiteral(node: SgNode): string | undefined {
  const kind = node.kind();
  if (kind === 'string') {
    const raw = node.text();
    if (raw.startsWith('"')) {
      try {
        return JSON.parse(raw) as string;
      } catch {
        return unescapeStringBody(raw.slice(1, -1));
      }
    }
    return unescapeStringBody(raw.slice(1, -1));
  }
  if (kind === 'template_string') {
    if (node.children().some((child) => child.kind() === 'template_substitution')) return undefined;
    return unescapeStringBody(node.text().slice(1, -1));
  }
  return undefined;
}

function unwrapParens(node: SgNode): SgNode {
  let current = node;
  while (current.kind() === 'parenthesized_expression') {
    const inner = current.children().find((child) => child.kind() !== '(' && child.kind() !== ')');
    if (!inner) break;
    current = inner;
  }
  return current;
}

function isTypeOnlyImport(node: SgNode): boolean {
  for (let current: SgNode | null = node, parent = current.parent(); parent; current = parent, parent = current.parent()) {
    const kind = String(parent.kind());
    if (TYPE_ONLY_PARENTS.has(kind)) return true;
    if (kind === 'as_expression' || kind === 'satisfies_expression') {
      return parent.children()[0]?.id() !== current.id();
    }
    if (kind === 'statement_block' || kind === 'program') return false;
  }
  return false;
}

function extractImports(filePath: string, source: string): ExtractedImport[] {
  const language = extname(filePath) === '.ts' ? 'TypeScript' : 'JavaScript';
  const root = parse(language, source).root();
  const syntaxErrors = root.findAll({ rule: { kind: 'ERROR' } });
  assert.equal(syntaxErrors.length, 0, `syntax error while parsing ${filePath}`);

  const extracted: ExtractedImport[] = [];
  for (const node of root.findAll({ rule: { kind: 'import_statement' } })) {
    const sourceNode = node.field('source');
    const specifier = sourceNode ? decodeLiteral(sourceNode) : undefined;
    if (specifier !== undefined) {
      extracted.push({ kind: 'import', specifier, line: node.range().start.line + 1 });
    }
  }
  for (const node of root.findAll({ rule: { kind: 'export_statement' } })) {
    const sourceNode = node.field('source');
    const specifier = sourceNode ? decodeLiteral(sourceNode) : undefined;
    if (specifier !== undefined) {
      extracted.push({ kind: 'export', specifier, line: node.range().start.line + 1 });
    }
  }
  for (const node of root.findAll({ rule: { kind: 'call_expression' } })) {
    if (node.field('function')?.kind() !== 'import') continue;
    if (language === 'TypeScript' && isTypeOnlyImport(node)) continue;
    const args = node.field('arguments');
    const argNodes = args?.children().filter((child) => child.kind() !== '(' && child.kind() !== ')' && child.kind() !== ',') ?? [];
    const firstArg = argNodes[0] ? unwrapParens(argNodes[0]) : undefined;
    const specifier = firstArg ? decodeLiteral(firstArg) : undefined;
    if (specifier !== undefined) {
      extracted.push({ kind: 'dynamic-import', specifier, line: node.range().start.line + 1 });
    }
  }
  return extracted;
}

function canonicalLocation(target: string): string {
  const segments: string[] = [];
  let current = resolve(target);
  while (true) {
    try {
      const resolved = realpathSync(current);
      return segments.length === 0 ? resolved : join(resolved, ...segments.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      segments.push(basename(current));
      current = parent;
    }
  }
}

function isStrictlyInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isAllowedSpecifier(skillDir: string, filePath: string, specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return false;
  const pathPart = specifier.split(/[?#]/u, 1)[0];
  const lexicalTarget = resolve(dirname(filePath), pathPart);
  if (!isStrictlyInside(resolve(skillDir), lexicalTarget)) return false;
  return isStrictlyInside(canonicalLocation(skillDir), canonicalLocation(lexicalTarget));
}

function scanSkillsDirectory(rootDir: string): { checkedFiles: string[]; violations: Violation[] } {
  const checkedFiles: string[] = [];
  const violations: Violation[] = [];
  const skillEntries = readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const skillEntry of skillEntries) {
    const skillDir = join(rootDir, skillEntry.name);
    for (const filePath of collectSkillFiles(skillDir)) {
      checkedFiles.push(relative(rootDir, filePath));
      const source = readFileSync(filePath, 'utf8');
      for (const entry of extractImports(filePath, source)) {
        if (!isAllowedSpecifier(skillDir, filePath, entry.specifier)) {
          violations.push({
            file: relative(rootDir, filePath),
            skill: skillEntry.name,
            kind: entry.kind,
            specifier: entry.specifier,
            line: entry.line,
          });
        }
      }
    }
  }
  return { checkedFiles, violations };
}

function tempSkillsFixture(t: TestContext): { skillsDir: string; outsideDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'kitto-skills-guard-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const skillsDir = join(root, 'skills');
  const outsideDir = join(root, 'outside');
  mkdirSync(skillsDir);
  mkdirSync(outsideDir);
  return { skillsDir, outsideDir };
}

test('all skill scripts only import node builtins or files inside their own skill directory', () => {
  const { checkedFiles, violations } = scanSkillsDirectory(skillsRoot);
  assert.ok(checkedFiles.length > 0, 'expected at least one skill script under skills/');
  assert.ok(checkedFiles.includes(join('hindsight', 'scripts', 'hindsight.ts')));
  assert.deepEqual(violations, []);
});

test('skill self-containment check flags escaping imports and allows intra-skill or node: imports', (t) => {
  const { skillsDir, outsideDir } = tempSkillsFixture(t);
  const alphaScripts = join(skillsDir, 'alpha', 'scripts');
  const alphaLib = join(skillsDir, 'alpha', 'lib');
  const betaScripts = join(skillsDir, 'beta', 'scripts');
  mkdirSync(alphaScripts, { recursive: true });
  mkdirSync(alphaLib, { recursive: true });
  mkdirSync(betaScripts, { recursive: true });

  writeFileSync(join(outsideDir, 'secret.ts'), 'export const secret = 1;\n');
  symlinkSync(join(outsideDir, 'secret.ts'), join(alphaScripts, 'escaped-link.ts'));

  writeFileSync(
    join(alphaLib, 'helper.mjs'),
    ["import { readFileSync } from 'node:fs';", "export * from './sub.mjs';", "export const ok = typeof readFileSync === 'function';"].join(
      '\n',
    ),
  );
  writeFileSync(join(alphaLib, 'sub.mjs'), 'export const sub = 1;\n');

  writeFileSync(
    join(alphaScripts, 'valid.ts'),
    [
      "import { join } from 'node:path';",
      "import { ok } from '../lib/helper.mjs';",
      "import { pathToFileURL } from 'node:url';",
      'type YamlDoc = typeof import("yaml");',
      "const fake = \"import '../../../lib/paths.ts'; import('yaml');\";",
      'export async function load(entry: string): Promise<unknown> {',
      '  void (null as YamlDoc | null);',
      '  void fake;',
      '  void ok;',
      '  void join;',
      "  const mod = await import('./local.mjs');",
      '  return [mod, await import(pathToFileURL(entry).href)];',
      '}',
    ].join('\n'),
  );
  writeFileSync(join(alphaScripts, 'local.mjs'), 'export const local = true;\n');

  writeFileSync(
    join(betaScripts, 'bad.ts'),
    [
      "import { sameLocation } from '../../../lib/paths.ts';",
      "import type { Foo } from '../../alpha/scripts/valid.ts';",
      "import fs from 'fs';",
      "export { helper } from '../../alpha/lib/helper.mjs';",
      "export const dyn = () => import('../../../lib/paths.ts');",
      'export const tmpl = () => import(`../../alpha/scripts/valid.ts`);',
      'export const use = [sameLocation, fs];',
      'export type { Foo };',
    ].join('\n'),
  );
  writeFileSync(join(alphaScripts, 'symlink-bad.js'), "import './escaped-link.ts';\n");

  const { violations } = scanSkillsDirectory(skillsDir);
  assert.deepEqual(
    violations.map(({ file, kind, specifier }) => ({ file, kind, specifier })),
    [
      { file: join('alpha', 'scripts', 'symlink-bad.js'), kind: 'import', specifier: './escaped-link.ts' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'import', specifier: '../../../lib/paths.ts' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'import', specifier: '../../alpha/scripts/valid.ts' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'import', specifier: 'fs' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'export', specifier: '../../alpha/lib/helper.mjs' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'dynamic-import', specifier: '../../../lib/paths.ts' },
      { file: join('beta', 'scripts', 'bad.ts'), kind: 'dynamic-import', specifier: '../../alpha/scripts/valid.ts' },
    ],
  );
});
