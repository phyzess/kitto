import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { applyDotfiles, describeDotfilesPlan, planDotfiles, resolveDotfileTarget } from '../lib/dotfiles-sync.ts';
import { parseOptions } from '../lib/kitto.ts';
import { platformOverlay } from '../lib/platform.ts';
import type { State } from '../types/kitto.d.ts';

async function withTempDirs(fn: (dirs: { root: string; source: string; home: string; linkedHome: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'kitto-dotfiles-test-'));
  const source = join(root, 'source');
  const home = join(root, 'home');
  const linkedHome = join(root, 'home-link');
  await mkdir(source, { recursive: true });
  await mkdir(home, { recursive: true });
  await symlink(home, linkedHome);
  try {
    await fn({ root, source, home, linkedHome });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seedSource(source: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const filePath = join(source, 'config', 'dotfiles', rel);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, 'utf8');
  }
}

function makeState(source: string): State {
  return {
    schema: 2,
    source,
    agents: ['agy'],
    dotfiles: true,
  };
}

test('platformOverlay maps macOS, Linux, and Windows', () => {
  assert.equal(platformOverlay('darwin'), 'macos');
  assert.equal(platformOverlay('linux'), 'linux');
  assert.equal(platformOverlay('win32'), 'windows');
  assert.equal(platformOverlay('windows'), 'windows');
  assert.equal(platformOverlay('freebsd'), null);
});

test('resolveDotfileTarget maps paths across macOS, Linux, and Windows', () => {
  assert.equal(
    resolveDotfileTarget('nushell/config.nu', { platform: 'darwin', home: '/Users/dev', env: {} }),
    '/Users/dev/Library/Application Support/nushell/config.nu',
  );
  assert.equal(
    resolveDotfileTarget('nushell/config.nu', {
      platform: 'darwin',
      home: '/Users/dev',
      env: { XDG_CONFIG_HOME: '/Users/dev/.xdg' },
    }),
    '/Users/dev/.xdg/nushell/config.nu',
  );
  assert.equal(
    resolveDotfileTarget('nushell/config.nu', { platform: 'linux', home: '/home/dev', env: {} }),
    '/home/dev/.config/nushell/config.nu',
  );
  assert.equal(
    resolveDotfileTarget('nushell/config.nu', {
      platform: 'win32',
      home: '/win/Users/dev',
      env: { APPDATA: '/win/Users/dev/AppData/Roaming', LOCALAPPDATA: '/win/Users/dev/AppData/Local' },
    }),
    '/win/Users/dev/AppData/Roaming/nushell/config.nu',
  );
  assert.equal(
    resolveDotfileTarget('lazygit/config.yml', { platform: 'darwin', home: '/Users/dev', env: {} }),
    '/Users/dev/Library/Application Support/lazygit/config.yml',
  );
  assert.equal(
    resolveDotfileTarget('lazygit/config.yml', {
      platform: 'win32',
      env: {
        USERPROFILE: '/win/Users/dev',
        HOME: '/c/Users/dev',
        APPDATA: '/win/Users/dev/AppData/Roaming',
        LOCALAPPDATA: '/win/Users/dev/AppData/Local',
      },
    }),
    '/win/Users/dev/AppData/Local/lazygit/config.yml',
  );
  assert.equal(
    resolveDotfileTarget('git/gitconfig', {
      platform: 'win32',
      env: { USERPROFILE: '/win/Users/dev', HOME: '/c/Users/dev' },
    }),
    '/win/Users/dev/.config/kitto/gitconfig',
  );
  assert.equal(resolveDotfileTarget('shell/zshrc', { platform: 'win32', home: '/win/Users/dev', env: {} }), null);
  assert.equal(resolveDotfileTarget('shell/zshrc', { platform: 'linux', home: '/home/dev', env: {} }), '/home/dev/.config/kitto/zshrc');
});

test('single plan preview matches apply, preserves local user config, and detects conflicts', async () => {
  await withTempDirs(async ({ source, linkedHome }) => {
    await seedSource(source, {
      'git/gitconfig': '[init]\n\tdefaultBranch = main\n',
      'starship/starship.toml': 'add_newline = true\n',
      'shell/zshrc': 'alias lg="lazygit"\n',
    });

    // Pre-populate user-owned ~/.gitconfig and ~/.zshrc
    const gitconfigPath = join(linkedHome, '.gitconfig');
    const zshrcPath = join(linkedHome, '.zshrc');
    await writeFile(gitconfigPath, '[user]\n\tname = Local User\n', 'utf8');
    await writeFile(zshrcPath, '# my local zshrc\nexport FOO=bar\n', 'utf8');

    const state = makeState(source);
    const plan = await planDotfiles(state, { platform: 'darwin', home: linkedHome, env: {} });

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      describeDotfilesPlan(plan);
    } finally {
      console.log = originalLog;
    }

    assert.equal(plan.files.length, 3);
    assert.ok(plan.files.every((item) => item.action === 'create'));
    assert.equal(plan.blocks.length, 2);
    assert.ok(plan.blocks.every((item) => item.action === 'sync'));
    assert.equal(lines.length, 5);
    assert.ok(lines.some((line) => line.startsWith('dotfile create: git/gitconfig -> ')));
    assert.ok(lines.some((line) => line.startsWith('dotfile-block sync: gitconfig-include -> ')));

    // Apply the exact same plan object (R1)
    await applyDotfiles(state, plan);

    assert.equal(await readFile(join(linkedHome, '.config', 'kitto', 'gitconfig'), 'utf8'), '[init]\n\tdefaultBranch = main\n');
    assert.equal(await readFile(join(linkedHome, '.config', 'starship.toml'), 'utf8'), 'add_newline = true\n');
    const syncedGitconfig = await readFile(gitconfigPath, 'utf8');
    assert.ok(syncedGitconfig.includes('[user]\n\tname = Local User\n'));
    assert.ok(syncedGitconfig.includes('# kitto:begin\n[include]\n\tpath = ~/.config/kitto/gitconfig\n# kitto:end\n'));
    const syncedZshrc = await readFile(zshrcPath, 'utf8');
    assert.ok(syncedZshrc.includes('# my local zshrc\nexport FOO=bar\n'));
    assert.ok(syncedZshrc.includes('source "$HOME/.config/kitto/zshrc"'));

    // Second plan is completely idempotent ('same')
    const secondPlan = await planDotfiles(state, { platform: 'darwin', home: linkedHome, env: {} });
    assert.ok(secondPlan.files.every((item) => item.action === 'same'));
    assert.ok(secondPlan.blocks.every((item) => item.action === 'same'));

    // Updating source produces 'update' for owned file
    await seedSource(source, { 'starship/starship.toml': 'add_newline = false\n' });
    const updatePlan = await planDotfiles(state, { platform: 'darwin', home: linkedHome, env: {} });
    assert.equal(updatePlan.files.find((item) => item.id === 'starship/starship.toml')?.action, 'update');
    await applyDotfiles(state, updatePlan);
    assert.equal(await readFile(join(linkedHome, '.config', 'starship.toml'), 'utf8'), 'add_newline = false\n');

    // Local user edit to a managed file is preserved as 'conflict' (ADR 007)
    const starshipTarget = join(linkedHome, '.config', 'starship.toml');
    await writeFile(starshipTarget, 'add_newline = true # local edit\n', 'utf8');
    const conflictPlan = await planDotfiles(state, { platform: 'darwin', home: linkedHome, env: {} });
    assert.equal(conflictPlan.files.find((item) => item.id === 'starship/starship.toml')?.action, 'conflict');
    await applyDotfiles(state, conflictPlan);
    assert.equal(await readFile(starshipTarget, 'utf8'), 'add_newline = true # local edit\n');
  });
});

test('Windows plan skips zshrc and writes to APPDATA / LOCALAPPDATA', async () => {
  await withTempDirs(async ({ source, home }) => {
    await seedSource(source, {
      'git/gitconfig': '[init]\n\tdefaultBranch = main\n',
      'nushell/config.nu': '$env.config = { show_banner: false }\n',
      'shell/zshrc': 'alias lg="lazygit"\n',
    });
    const appData = join(home, 'AppData', 'Roaming');
    const localAppData = join(home, 'AppData', 'Local');
    const state = makeState(source);
    const plan = await planDotfiles(state, {
      platform: 'win32',
      home,
      env: { APPDATA: appData, LOCALAPPDATA: localAppData },
    });

    assert.equal(
      plan.files.some((item) => item.id === 'shell/zshrc'),
      false,
    );
    assert.equal(
      plan.blocks.some((item) => item.id === 'zshrc-source'),
      false,
    );
    assert.equal(plan.files.find((item) => item.id === 'nushell/config.nu')?.target, join(appData, 'nushell', 'config.nu'));

    await applyDotfiles(state, plan);
    assert.equal(existsSync(join(appData, 'nushell', 'config.nu')), true);
    assert.equal(existsSync(join(home, '.zshrc')), false);
    assert.equal(existsSync(join(home, '.gitconfig')), true);
  });
});

test('secret gate refuses to sync dotfile containing literal credentials', async () => {
  await withTempDirs(async ({ source, home }) => {
    await seedSource(source, {
      'nushell/env.nu': '$env.GEMINI_API_KEY = "AIzaSyExampleKeyValue123456789012345"\n',
    });
    const state = makeState(source);
    await assert.rejects(
      () => planDotfiles(state, { platform: 'darwin', home, env: {} }),
      /Refusing to sync dotfile with potential secret \(Google API key\)/,
    );

    await seedSource(source, {
      'nushell/env.nu': '$env.AWS_KEY = "AKIAIOSFODNN7EXAMPLE"\n',
    });
    await assert.rejects(
      () => planDotfiles(state, { platform: 'darwin', home, env: {} }),
      /Refusing to sync dotfile with potential secret \(AWS access key\)/,
    );

    await seedSource(source, {
      'nushell/env.nu': '$env.PROXY = "https://alice:supersecret@proxy.example.com"\n',
    });
    await assert.rejects(
      () => planDotfiles(state, { platform: 'darwin', home, env: {} }),
      /Refusing to sync dotfile with potential secret \(URL with embedded credentials\)/,
    );
  });
});

test('managed block conflicts on unowned local edits inside Kitto markers', async () => {
  await withTempDirs(async ({ source, home }) => {
    await seedSource(source, { 'git/gitconfig': '[init]\n\tdefaultBranch = main\n' });
    const gitconfigPath = join(home, '.gitconfig');
    await writeFile(gitconfigPath, '# kitto:begin\n[include]\n\tpath = ~/.custom\n# kitto:end\n', 'utf8');
    const state = makeState(source);
    const plan = await planDotfiles(state, { platform: 'darwin', home, env: {} });
    const block = plan.blocks.find((item) => item.id === 'gitconfig-include');
    assert.equal(block?.action, 'conflict');
    await applyDotfiles(state, plan);
    assert.equal(await readFile(gitconfigPath, 'utf8'), '# kitto:begin\n[include]\n\tpath = ~/.custom\n# kitto:end\n');
  });
});

test('parseOptions supports --dotfiles and --no-dotfiles and rejects both', () => {
  assert.equal(parseOptions(['--dotfiles']).dotfiles, true);
  assert.equal(parseOptions(['--no-dotfiles'])['no-dotfiles'], true);
  assert.throws(() => parseOptions(['--dotfiles', '--no-dotfiles']), /--dotfiles/);
});
