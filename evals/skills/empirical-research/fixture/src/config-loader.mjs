import { closeSync, openSync, readSync } from 'node:fs';

const MAX_FILE_BYTES = 65_536;
const ROOT_KEYS = new Set(['cache', 'configLoader']);
const CACHE_KEYS = new Set(['maxEntries', 'defaultTtlMs', 'eviction']);
const LOADER_KEYS = new Set(['strictSchema', 'allowFallbackOnParseError', 'maxFileBytes']);

function assertKnownKeys(obj, allowed, prefix) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`unknown field: ${prefix ? `${prefix}.${key}` : key}`);
    }
  }
}

function readBoundedUtf8(filePath, maxBytes) {
  const fd = openSync(filePath, 'r');
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(8192);
    while (true) {
      const remaining = maxBytes + 1 - total;
      const toRead = Math.min(buf.length, remaining);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`config file exceeds maxFileBytes (${maxBytes}): >${maxBytes}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const raw = Buffer.concat(chunks, total).toString('utf8');
    const byteLength = Buffer.byteLength(raw, 'utf8');
    if (byteLength > maxBytes) {
      throw new Error(`config file exceeds maxFileBytes (${maxBytes}): ${byteLength}`);
    }
    return { raw, byteLength };
  } finally {
    closeSync(fd);
  }
}

export function loadRuntimeConfig(filePath) {
  const { raw, byteLength } = readBoundedUtf8(filePath, MAX_FILE_BYTES);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid JSON in ${filePath}: ${detail}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config root must be a JSON object');
  }
  assertKnownKeys(parsed, ROOT_KEYS, '');

  const cache = parsed.cache;
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) {
    throw new Error('missing required field: cache');
  }
  assertKnownKeys(cache, CACHE_KEYS, 'cache');
  if (!Number.isSafeInteger(cache.maxEntries) || cache.maxEntries < 1) {
    throw new Error('invalid field: cache.maxEntries must be a positive safe integer');
  }
  if (!Number.isSafeInteger(cache.defaultTtlMs) || cache.defaultTtlMs < 1) {
    throw new Error('invalid field: cache.defaultTtlMs must be a positive safe integer');
  }
  if (cache.eviction !== 'lru') {
    throw new Error('invalid field: cache.eviction must be "lru"');
  }

  const configLoader = parsed.configLoader;
  if (!configLoader || typeof configLoader !== 'object' || Array.isArray(configLoader)) {
    throw new Error('missing required field: configLoader');
  }
  assertKnownKeys(configLoader, LOADER_KEYS, 'configLoader');
  if (configLoader.strictSchema !== true) {
    throw new Error('invalid field: configLoader.strictSchema must be true');
  }
  if (configLoader.allowFallbackOnParseError !== false) {
    throw new Error('invalid field: configLoader.allowFallbackOnParseError must be false');
  }
  if (!Number.isSafeInteger(configLoader.maxFileBytes) || configLoader.maxFileBytes < 1 || configLoader.maxFileBytes > MAX_FILE_BYTES) {
    throw new Error(`invalid field: configLoader.maxFileBytes must be a positive safe integer <= ${MAX_FILE_BYTES}`);
  }
  if (byteLength > configLoader.maxFileBytes) {
    throw new Error(`config file exceeds configured configLoader.maxFileBytes (${configLoader.maxFileBytes}): ${byteLength}`);
  }
  return parsed;
}
