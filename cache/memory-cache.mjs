// Stage 2 foundation module: bounded TTL/LRU memory cache.
import { metrics } from '../observability/metrics.mjs';

export class MemoryCache {
  constructor({ limit = 400, defaultTtlMs = 60000, namespace = 'generic' } = {}) {
    this.limit = limit;
    this.defaultTtlMs = defaultTtlMs;
    this.namespace = namespace;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      metrics.increment('cache_misses_total', { namespace: this.namespace });
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      metrics.increment('cache_misses_total', { namespace: this.namespace });
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    metrics.increment('cache_hits_total', { namespace: this.namespace });
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.limit && this.limit > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    if (this.limit > 0) {
      this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    }
    metrics.setGauge('cache_entries', this.entries.size, { namespace: this.namespace });
  }

  delete(key) {
    return this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
    metrics.setGauge('cache_entries', 0, { namespace: this.namespace });
  }

  size() {
    return this.entries.size;
  }
}

export default MemoryCache;
