import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type LockOwner = {
  pid: number;
  createdAt: string;
  token?: string;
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
const MAX_GUARD_STALE_MS = 5_000;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const ownedLocks = new Set<string>();
let signalsBound = false;

function handleCleanupSignal(code: number): void {
  for (const lockDir of ownedLocks) {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
  ownedLocks.clear();
  unbindCleanupSignals();
  process.exit(code);
}

const SIGNAL_HANDLERS: ReadonlyArray<readonly [NodeJS.Signals, () => void]> = [
  ['SIGINT', () => handleCleanupSignal(130)],
  ['SIGTERM', () => handleCleanupSignal(143)],
];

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

function writeOwner(lockDir: string, owner: LockOwner): void {
  const tmpFile = join(lockDir, `owner.json.tmp-${process.pid}-${randomUUID()}`);
  writeFileSync(tmpFile, `${JSON.stringify(owner)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpFile, join(lockDir, 'owner.json'));
}

function readOwner(lockDir: string): LockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.pid === 'number' && typeof record.createdAt === 'string') {
        const token = typeof record.token === 'string' ? record.token : undefined;
        return token !== undefined
          ? { pid: record.pid, createdAt: record.createdAt, token }
          : { pid: record.pid, createdAt: record.createdAt };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function sameOwner(a: LockOwner | null, b: LockOwner | null): boolean {
  if (a === null || b === null) return a === b;
  return a.pid === b.pid && a.createdAt === b.createdAt && a.token === b.token;
}

function readDirIno(dir: string): number | null {
  try {
    return statSync(dir).ino;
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

function reclaimStaleLock(lockDir: string, snapshotOwner: LockOwner | null, snapshotIno: number | null, staleMs: number): boolean {
  const guardDir = `${lockDir}.reclaim`;
  try {
    mkdirSync(guardDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    const guardStaleMs = Math.min(staleMs, MAX_GUARD_STALE_MS);
    const guardOwner = readOwner(guardDir);
    if (isStaleLock(guardDir, guardOwner, guardStaleMs, Date.now())) {
      const guardStaging = `${guardDir}.stale-${process.pid}-${randomUUID()}`;
      try {
        renameSync(guardDir, guardStaging);
        rmSync(guardStaging, { recursive: true, force: true });
      } catch {}
    }
    return false;
  }

  try {
    try {
      writeOwner(guardDir, { pid: process.pid, createdAt: new Date().toISOString(), token: randomUUID() });
    } catch {
      return false;
    }

    const currentIno = readDirIno(lockDir);
    if (currentIno === null) return true;
    const currentOwner = readOwner(lockDir);
    if (!sameOwner(currentOwner, snapshotOwner)) return false;
    if (snapshotOwner === null && snapshotIno !== null && currentIno !== snapshotIno) return false;
    if (!isStaleLock(lockDir, currentOwner, staleMs, Date.now())) return false;

    const staging = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
    try {
      renameSync(lockDir, staging);
    } catch {
      return false;
    }

    const stagedOwner = readOwner(staging);
    if (!sameOwner(stagedOwner, snapshotOwner)) {
      try {
        renameSync(staging, lockDir);
      } catch {}
      return false;
    }
    rmSync(staging, { recursive: true, force: true });
    return true;
  } finally {
    try {
      rmSync(guardDir, { recursive: true, force: true });
    } catch {}
  }
}

function bindCleanupSignals(): void {
  if (signalsBound) return;
  signalsBound = true;
  for (const [signal, handler] of SIGNAL_HANDLERS) {
    process.once(signal, handler);
  }
}

function unbindCleanupSignals(): void {
  if (!signalsBound) return;
  signalsBound = false;
  for (const [signal, handler] of SIGNAL_HANDLERS) {
    process.off(signal, handler);
  }
}

export function withDirLock<T>(lockDir: string, fn: () => T, options: DirLockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

  const deadline = Date.now() + timeoutMs;
  let backoffMs = initialBackoffMs;
  let acquired = false;
  const myOwner: LockOwner = { pid: process.pid, createdAt: '', token: randomUUID() };

  while (!acquired) {
    mkdirSync(dirname(lockDir), { recursive: true });
    try {
      mkdirSync(lockDir);
      try {
        myOwner.createdAt = new Date().toISOString();
        writeOwner(lockDir, myOwner);
      } catch (writeError) {
        rmSync(lockDir, { recursive: true, force: true });
        throw writeError;
      }
      ownedLocks.add(lockDir);
      bindCleanupSignals();
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      const now = Date.now();
      const snapshotIno = readDirIno(lockDir);
      const owner = readOwner(lockDir);
      if (isStaleLock(lockDir, owner, staleMs, now) && reclaimStaleLock(lockDir, owner, snapshotIno, staleMs)) {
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
    if (ownedLocks.size === 0) unbindCleanupSignals();
    try {
      const currentOwner = readOwner(lockDir);
      if (currentOwner === null || currentOwner.token === myOwner.token) {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  }
}
