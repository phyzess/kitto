import assert from 'node:assert/strict';
import { callsOf } from './kitto-fixture.ts';
import type { Fixture } from './kitto-fixture.ts';

export interface ComponentRow {
  owner: string;
  channel?: string;
  installed?: string | null;
  upstream?: unknown;
  kind?: string;
  contentSha256?: string;
  profile?: string;
  name?: string;
}

export interface HostCall {
  command: string;
  args: string[];
}

export function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  assert.ok(value, `${name} must be set`);
  return value;
}

export interface NpmPackEntry {
  filename: string;
  files: Array<{ path: string }>;
}

export function parseNpmPackJson(stdout: string): NpmPackEntry {
  const parsed: unknown = JSON.parse(stdout);
  const candidate = Array.isArray(parsed)
    ? parsed.length === 1
      ? parsed[0]
      : undefined
    : parsed && typeof parsed === 'object' && 'files' in parsed
      ? parsed
      : parsed && typeof parsed === 'object'
        ? Object.values(parsed).length === 1
          ? Object.values(parsed)[0]
          : undefined
        : undefined;
  assert.ok(
    candidate &&
      typeof candidate === 'object' &&
      'filename' in candidate &&
      typeof candidate.filename === 'string' &&
      'files' in candidate &&
      Array.isArray(candidate.files),
    `Unexpected npm pack --json output: ${stdout}`,
  );
  return candidate as NpmPackEntry;
}

export const hostCallsOf = (f: Fixture) => callsOf(f) as HostCall[];
