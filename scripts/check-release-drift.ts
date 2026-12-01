import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';
import { newerStable } from '../lib/update-notice.ts';

const repository = process.env.GITHUB_REPOSITORY ?? 'phyzess/kitto';

export function newestStableTag(tags: string[]): string | undefined {
  return tags
    .filter((tag) => /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag))
    .reduce<string | undefined>((best, tag) => (best === undefined || newerStable(tag.slice(1), best.slice(1)) ? tag : best), undefined);
}

export function releaseDrift(newest: string, latestReleaseTag: string | undefined): string | undefined {
  if (latestReleaseTag === newest) return undefined;
  if (latestReleaseTag !== undefined && newerStable(latestReleaseTag.replace(/^v/, ''), newest.replace(/^v/, ''))) {
    return `GitHub reports the release ${latestReleaseTag}, which is newer than the newest local tag ${newest}. Fetch the tags and run the check again.`;
  }
  return (
    `The newest tag ${newest} is not the latest GitHub release (${latestReleaseTag ?? 'none'}). ` +
    `Create it with "npm run release -- ${newest.replace(/^v/, '')} --publish".`
  );
}

function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed (${result.signal ?? result.status}).\n${result.stderr.trim()}`);
  }
  return result.stdout;
}

function latestReleaseTag(): string | undefined {
  const result = spawnSync('gh', ['api', `repos/${repository}/releases/latest`, '--jq', '.tag_name'], {
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.trim() || undefined;
  if (result.stderr.includes('HTTP 404')) return undefined;
  throw new Error(`gh api failed (${result.signal ?? result.status}).\n${result.stderr.trim()}`);
}

function invokedDirectly(): boolean {
  return process.argv[1] !== undefined && sameLocation(process.argv[1], fileURLToPath(import.meta.url));
}

if (invokedDirectly()) {
  try {
    const newest = newestStableTag(
      run('git', ['tag', '--list', 'v*'])
        .split('\n')
        .map((tag) => tag.trim()),
    );
    if (newest === undefined) {
      console.log('No stable release tag yet; skipping the release drift check.');
    } else {
      const drift = releaseDrift(newest, latestReleaseTag());
      if (drift !== undefined) throw new Error(drift);
      console.log(`The newest tag is the latest GitHub release (${newest}).`);
    }
  } catch (error) {
    console.error(`Release drift check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
