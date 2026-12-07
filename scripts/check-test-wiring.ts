#!/usr/bin/env node
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const rootPath = fileURLToPath(root);
const { default: config } = await import(new URL('vite.config.mjs', root).href);
const patterns = config.test?.include ?? [];
const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
const toRegExp = (glob: string) =>
  new RegExp(
    `^${glob
      .split('**/')
      .map((part: string) => escape(part).replace(/\*/gu, '[^/]*'))
      .join('(?:.*/)?')}$`,
    'u',
  );
const matchers = patterns.map(toRegExp);
const files = readdirSync(fileURLToPath(new URL('tests/', root)))
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `tests/${name}`);
const missing = files.filter((file) => !matchers.some((matcher: RegExp) => matcher.test(file)));

const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'tests', '.agents']);
function findStrayTests(dir: string): string[] {
  const stray: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) stray.push(...findStrayTests(join(dir, entry.name)));
      continue;
    }
    if (/\.test\.(ts|mts|js|mjs|cjs)$/.test(entry.name)) {
      stray.push(relative(rootPath, join(dir, entry.name)).split('\\').join('/'));
    }
  }
  return stray;
}
const stray = findStrayTests(rootPath);

if (missing.length || stray.length) {
  if (missing.length) console.error(`Test files not run by "npm test":\n${missing.map((file) => `  ${file}`).join('\n')}`);
  if (stray.length) console.error(`Test files outside tests/:\n${stray.map((file) => `  ${file}`).join('\n')}`);
  process.exit(1);
}
console.log(`All ${files.length} test files are covered by "npm test".`);
