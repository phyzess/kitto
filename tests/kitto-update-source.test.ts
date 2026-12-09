import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  command,
  fixture,
  good,
  readJson,
  snapshot,
  bootstrapMarkerFor,
  withRemote,
  commitAll,
  mirrorOf,
} from './helpers/kitto-fixture.ts';
import { requireEnv } from './helpers/kitto-suite.ts';

test('update preview handles app-managed DSH desktop and writes nothing', (t) => {
  const f = fixture(t);
  rmSync(join(f.temp, 'bin/dsh'));
  mkdirSync(join(f.source, 'config/dsh'), { recursive: true });
  writeFileSync(join(f.source, 'config/dsh/AGENTS.md'), 'Desktop portable rules');
  commitAll(f, 'desktop rules');
  good(f.cli('setup', '--agents', 'dsh', '--dsh-profile', 'desktop', '--source', f.source));
  withRemote(f);
  const home = requireEnv(f.env, 'KITTO_HOME'),
    before = snapshot(home);
  const preview = f.cli('update', '--check');
  good(preview);
  assert.match(preview.stdout, /dsh: app-managed .*upgrade through DeepSeek Harness Desktop/);
  assert.match(preview.stdout, /Preview only/);
  assert.deepEqual(snapshot(home), before);
});

test('kitto update restores lost checkouts on main/non-default branches, backfills markers, and follows origin changes', (t) => {
  const f = fixture(t),
    { url } = mirrorOf(f);
  good(f.cli('setup', '--agents', 'codex', '--source', url, '--ref', 'main'));
  const home = requireEnv(f.env, 'KITTO_HOME'),
    managed = join(home, 'config'),
    statePath = join(home, 'state.json');
  writeFileSync(join(f.source, 'skills/example/SKILL.md'), 'restored from source URL');
  commitAll(f, 'remote update');
  good(command('git', ['push', join(f.temp, 'remote.git'), 'main'], f.env, f.source));
  rmSync(managed, { recursive: true });
  assert(f.cli('update', '--check').stdout.includes(`Restore configuration checkout from ${url} (main): ${managed}`));
  assert.equal(existsSync(managed), false);
  good(f.cli('update', '--apply'));
  assert.equal(readFileSync(join(requireEnv(f.env, 'PI_AGENTS_DIR'), 'skills/example/SKILL.md'), 'utf8'), 'restored from source URL');

  const legacy = readJson(statePath);
  delete legacy.sourceUrl;
  delete legacy.sourceRef;
  writeFileSync(statePath, JSON.stringify(legacy, null, 2) + '\n');
  assert.match(f.cli('update', '--check').stdout, /Recovered the configuration source from the bootstrap marker/);
  good(f.cli('update', '--apply'));
  assert.equal(readJson(statePath).sourceUrl, url);

  const fAlt = fixture(t);
  good(command('git', ['checkout', '-b', 'alt'], fAlt.env, fAlt.source));
  writeFileSync(join(fAlt.source, 'skills/example/SKILL.md'), 'alt branch content');
  commitAll(fAlt, 'alt config');
  good(command('git', ['checkout', 'main'], fAlt.env, fAlt.source));
  const { mirror: altMirror, url: altUrl } = mirrorOf(fAlt);
  good(fAlt.cli('setup', '--agents', 'codex', '--source', altUrl, '--ref', 'alt'));
  const altManaged = join(requireEnv(fAlt.env, 'KITTO_HOME'), 'config');
  rmSync(altManaged, { recursive: true });
  good(fAlt.cli('update', '--apply'));
  assert.equal(command('git', ['symbolic-ref', '--short', 'HEAD'], fAlt.env, altManaged).stdout.trim(), 'alt');
  assert.equal(
    command('git', ['rev-parse', 'HEAD'], fAlt.env, altManaged).stdout.trim(),
    command('git', ['rev-parse', 'alt'], fAlt.env, altMirror).stdout.trim(),
  );

  const fChg = fixture(t),
    first = 'https://kitto.invalid/config.git',
    second = 'https://user:secret@kitto.invalid/config2.git';
  mirrorOf(fChg, first, second);
  good(fChg.cli('setup', '--agents', 'codex', '--source', first, '--ref', 'main'));
  const chgManaged = join(requireEnv(fChg.env, 'KITTO_HOME'), 'config'),
    chgState = join(requireEnv(fChg.env, 'KITTO_HOME'), 'state.json');
  good(command('git', ['remote', 'set-url', 'origin', second], fChg.env, chgManaged));
  const chgPrev = fChg.cli('update', '--check');
  assert.match(
    chgPrev.stdout,
    /source URL changed: https:\/\/kitto\.invalid\/config\.git -> https:\/\/\*\*\*@kitto\.invalid\/config2\.git/,
  );
  assert.doesNotMatch(chgPrev.stdout, /secret/);
  good(fChg.cli('update', '--apply'));
  assert.equal(readJson(chgState).sourceUrl, second);
  assert.equal(readJson(bootstrapMarkerFor(chgManaged)).url, second);
  rmSync(chgManaged, { recursive: true });
  good(fChg.cli('update', '--apply'));
  assert.equal(existsSync(join(chgManaged, '.git')), true);
});

test('kitto update refuses pinned tags, unknown refs, bad URL schemes, missing upstream, diverged/dirty worktrees, and allows ahead branches', (t) => {
  const fTag = fixture(t);
  good(command('git', ['tag', 'v1'], fTag.env, fTag.source));
  const { url: tagUrl } = mirrorOf(fTag);
  good(fTag.cli('setup', '--agents', 'codex', '--source', tagUrl, '--ref', 'v1'));
  const tagManaged = join(requireEnv(fTag.env, 'KITTO_HOME'), 'config'),
    tagState = join(requireEnv(fTag.env, 'KITTO_HOME'), 'state.json');
  rmSync(tagManaged, { recursive: true });
  assert.match(fTag.cli('update', '--apply').stderr, /pinned to a detached revision \(v1\)/);
  const st = readJson(tagState);
  delete st.deployed;
  writeFileSync(tagState, JSON.stringify(st, null, 2) + '\n');
  assert.match(fTag.cli('update', '--check').stderr, /pinned to tag v1/);
  delete st.sourceRef;
  writeFileSync(tagState, JSON.stringify(st, null, 2) + '\n');
  assert.match(fTag.cli('update', '--apply').stderr, /does not record its branch or tag/);
  st.sourceRef = 'main';
  st.sourceUrl = '/tmp/local-config';
  writeFileSync(tagState, JSON.stringify(st, null, 2) + '\n');
  assert.match(fTag.cli('update', '--apply').stderr, /not an HTTPS\/SSH Git URL/);

  const f = fixture(t);
  good(f.cli('setup', '--agents', 'codex', '--source', f.source));
  const home = requireEnv(f.env, 'KITTO_HOME'),
    statePath = join(home, 'state.json');
  assert.match(f.cli('update').stderr, /has no upstream/);

  withRemote(f);
  writeFileSync(join(f.source, 'local-note.txt'), 'local work');
  commitAll(f, 'local ahead');
  const aheadHead = command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim();
  const aheadRes = f.cli('update', '--apply');
  good(aheadRes);
  assert.match(aheadRes.stdout, /is already at/);
  assert.equal(readJson(statePath).deployed.commit, aheadHead);

  const other = join(f.temp, 'other');
  good(command('git', ['clone', join(f.temp, 'remote.git'), other], f.env));
  for (const args of [
    ['config', 'user.email', 't@e.invalid'],
    ['config', 'user.name', 'T'],
  ])
    good(command('git', args, f.env, other));
  writeFileSync(join(other, 'remote-only.txt'), 'remote');
  for (const args of [
    ['add', '.'],
    ['commit', '-m', 'remote'],
    ['push', 'origin', 'main'],
  ])
    good(command('git', args, f.env, other));
  assert.match(f.cli('update', '--apply').stderr, /have diverged/);

  const f2 = fixture(t);
  good(f2.cli('setup', '--agents', 'codex', '--source', f2.source));
  withRemote(f2);
  writeFileSync(join(f2.source, 'skills/example/SKILL.md'), 'new remote skill');
  commitAll(f2, 'remote update');
  good(command('git', ['push', 'origin', 'main'], f2.env, f2.source));
  const h2 = requireEnv(f2.env, 'KITTO_HOME'),
    snap2 = snapshot(h2);
  assert.match(f2.cli('update').stdout, /Preview only/);
  assert.deepEqual(snapshot(h2), snap2);

  writeFileSync(join(f2.source, 'uncommitted.txt'), 'work');
  assert.match(f2.cli('update', '--apply').stderr, /local changes/);
  rmSync(join(f2.source, 'uncommitted.txt'));
  good(command('git', ['tag', 'v1'], f2.env, f2.source));
  good(command('git', ['checkout', '--detach', 'v1'], f2.env, f2.source));
  assert.match(f2.cli('update', '--apply').stderr, /pinned to a detached revision/);
  good(command('git', ['checkout', 'main'], f2.env, f2.source));

  const leg = readJson(join(h2, 'state.json'));
  delete leg.sourceUrl;
  delete leg.sourceRef;
  delete leg.pendingRuntime;
  writeFileSync(join(h2, 'state.json'), JSON.stringify(leg, null, 2) + '\n');
  good(f2.cli('update', '--apply'));
  rmSync(f2.source, { recursive: true });
  assert.match(f2.cli('update', '--apply').stderr, /no source URL was recorded/);
});
