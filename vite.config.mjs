import { availableParallelism } from 'node:os';
import { defineConfig } from 'vite-plus';
import { stableNodeImports } from './scripts/stable-node-imports.ts';
import oxlint from './.oxlintrc.json' with { type: 'json' };

const { $schema: _schema, ...lintRules } = oxlint;

const availableWorkers = availableParallelism();
const configuredWorkers = process.env.KITTO_TEST_WORKERS?.trim();
const testWorkers = configuredWorkers === undefined ? undefined : Number(configuredWorkers);
if (configuredWorkers !== undefined && (!/^[1-9]\d*$/u.test(configuredWorkers) || !Number.isSafeInteger(testWorkers)))
  throw new Error('KITTO_TEST_WORKERS must be a positive integer');
const defaultTestWorkers = process.env.CI ? availableWorkers : Math.max(1, availableWorkers - 1);
export default defineConfig({
  lint: { ...lintRules, options: { typeAware: true, typeCheck: true } },
  fmt: {
    singleQuote: true,
    printWidth: 140,
    ignorePatterns: ['dist/**', 'package-lock.json', '**/*.md', '**/*.yml', '**/*.yaml', 'config/pi/extensions/herdr-agent-state.ts'],
  },
  pack: {
    entry: ['bin/*.ts', 'lib/**/*.ts', 'integration/**/*.ts'],
    unbundle: true,
    root: '.',
    format: 'esm',
    platform: 'node',
    target: 'node26',
    outDir: 'dist',
    sourcemap: true,
    clean: true,
    dts: false,
    plugins: [stableNodeImports],
    outExtensions: () => ({ js: '.mjs' }),
    deps: { neverBundle: [/^node:/, '@clack/prompts'] },
    hooks: {
      'build:done': async () => {
        const { assembleDist } = await import('./scripts/build-dist.ts');
        assembleDist();
      },
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    pool: 'forks',
    isolate: false,
    maxWorkers: testWorkers ?? defaultTestWorkers,
    testTimeout: 240_000,
    hookTimeout: 60_000,
  },
});
