import { test } from 'vitest';
import assert from 'node:assert/strict';
import { newestStableTag, releaseDrift } from '../scripts/check-release-drift.ts';

test('the newest stable tag ignores prereleases and orders numerically', () => {
  assert.equal(newestStableTag(['v0.9.0', 'v0.10.0', 'v0.10.0-rc.1', 'nightly']), 'v0.10.0');
  assert.equal(newestStableTag(['v0.9.0', 'v1.0.0-rc.1']), 'v0.9.0', 'a prerelease tag is not a release candidate for this check');
  assert.equal(newestStableTag(['v0.09.0', 'v0.9.0']), 'v0.9.0', 'a tag with a leading zero is not a release version');
  assert.equal(newestStableTag(['v0.09.0']), undefined, 'a leading-zero tag alone leaves nothing to compare');
  assert.equal(newestStableTag([]), undefined, 'a repository without tags has nothing to compare');
});

test('a newest tag that is not the latest GitHub release reports drift', () => {
  assert.equal(releaseDrift('v0.9.0', 'v0.9.0'), undefined);
  assert.match(releaseDrift('v0.9.0', 'v0.1.1') ?? '', /newest tag v0\.9\.0 is not the latest GitHub release \(v0\.1\.1\)/);
  assert.match(releaseDrift('v0.9.0', undefined) ?? '', /release \(none\)/);
  assert.match(releaseDrift('v0.9.0', 'v0.8.0') ?? '', /npm run release -- 0\.9\.0 --publish/);
  assert.match(
    releaseDrift('v0.8.0', 'v0.9.0') ?? '',
    /newer than the newest local tag v0\.8\.0.*Fetch the tags/,
    'a checkout without the newest tag asks for the tags instead of a release',
  );
});
