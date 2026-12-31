export class BoundedTtlCache {
  constructor({ maxEntries = 1000, defaultTtlMs = 300_000, now = () => Date.now() } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive safe integer');
    }
    if (!Number.isSafeInteger(defaultTtlMs) || defaultTtlMs < 1) {
      throw new RangeError('defaultTtlMs must be a positive safe integer');
    }
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.now = now;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh recency for LRU ordering.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    const expiresAt = this.now() + this.defaultTtlMs;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAt });
  }

  get size() {
    return this.store.size;
  }
}
