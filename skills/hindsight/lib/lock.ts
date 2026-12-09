import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type LockOwner = {
  pid: number;
  createdAt: string;
};

export type DirLockOptions = {
  timeoutMs?: number;
  staleMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_INITIAL_BACKOFF_MS = 15;
const DEFAULT_MAX_BACKOFF_MS = 150;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const ownedLocks = new Set<string>();
let signalsBound = false;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function isPidAlive(pid: number): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return undefined;
  }
}

function readOwner(lockDir: string): LockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.pid === 'number' && typeof record.createdAt === 'string') {
        return { pid: record.pid, createdAt: record.createdAt };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function lockAgeMs(lockDir: string, owner: LockOwner | null, now: number): number | null {
  if (owner !== null) {
    const createdMs = Date.parse(owner.createdAt);
    if (Number.isFinite(createdMs)) return now - createdMs;
  }
  try {
    return now - statSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

function isStaleLock(lockDir: string, owner: LockOwner | null, staleMs: number, now: number): boolean {
  if (owner !== null) {
    if (isPidAlive(owner.pid) === false) return true;
  }
  const age = lockAgeMs(lockDir, owner, now);
  return age !== null && age > staleMs;
}

function reclaimStaleLock(lockDir: string): void {
  const staging = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockDir, staging);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    rmSync(lockDir, { recursive: true, force: true });
    return;
  }
  rmSync(staging, { recursive: true, force: true });
}

function bindCleanupSignals(): void {
  if (signalsBound) return;
  signalsBound = true;
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      for (const lockDir of ownedLocks) {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {}
      }
      process.exit(code);
    });
  }
}

export function withDirLock<T>(lockDir: string, fn: () => T, options: DirLockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

  bindCleanupSignals();
  const deadline = Date.now() + timeoutMs;
  let backoffMs = initialBackoffMs;
  let acquired = false;

  while (!acquired) {
    mkdirSync(dirname(lockDir), { recursive: true });
    try {
      mkdirSync(lockDir);
      try {
        const owner: LockOwner = { pid: process.pid, createdAt: new Date().toISOString() };
        writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch (writeError) {
        rmSync(lockDir, { recursive: true, force: true });
        throw writeError;
      }
      ownedLocks.add(lockDir);
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      const now = Date.now();
      const owner = readOwner(lockDir);
      if (isStaleLock(lockDir, owner, staleMs, now)) {
        reclaimStaleLock(lockDir);
        continue;
      }

      if (now >= deadline) {
        const holder = owner ? `pid ${owner.pid} (created ${owner.createdAt})` : 'unknown owner';
        throw new Error(`timed out waiting for lock ${lockDir} held by ${holder}`);
      }

      const waitMs = Math.min(backoffMs, Math.max(1, deadline - now));
      sleepSync(waitMs);
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    }
  }

  try {
    return fn();
  } finally {
    ownedLocks.delete(lockDir);
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
}
