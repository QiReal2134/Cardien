/**
 * Key-Value Cache & Counter Store (Rippling v2.0)
 *
 * Provides a unified `KvStore` interface supporting:
 * - EdgeOne Pages KV bindings injected from Node Functions runtime context
 * - A bounded in-memory LRU fallback (`MemoryKvStore`) for local dev & tests (prevents OOM)
 */

export interface KvPutOptions {
  /** Time-to-live in seconds (optional; omit for no automatic expiration). */
  expirationTtl?: number;
}

export interface KvStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: KvPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Increments a numeric counter under `key` with a fixed-window TTL in seconds.
   * Returns the updated counter value.
   */
  incrWithTtl(key: string, ttlSeconds: number, delta?: number): Promise<number>;
}

/**
 * Minimal runtime contract for an EdgeOne Pages KV (or Workers-compatible KV) namespace binding.
 */
export interface EdgeOneKvBinding {
  get(key: string): Promise<string | null | undefined>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface MemoryKvOptions {
  /** Maximum number of keys retained in memory before LRU eviction (default 5000). */
  maxEntries?: number;
  /** Clock provider for deterministic testing (default `Date.now`). */
  now?: () => number;
}

interface MemoryEntry {
  value: string;
  /** Epoch milliseconds when entry expires, or `null` for persistent entries. */
  expiresAt: number | null;
}

interface CounterEnvelope {
  __kvCounter: 1;
  count: number;
  expiresAt: number;
}

function parseCounterEnvelope(raw: string | null, nowMs: number): { count: number; expiresAt: number } | null {
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Partial<CounterEnvelope>;
      if (
        parsed &&
        parsed.__kvCounter === 1 &&
        typeof parsed.count === 'number' &&
        Number.isFinite(parsed.count) &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > nowMs
      ) {
        return { count: parsed.count, expiresAt: parsed.expiresAt };
      }
      return null;
    } catch {
      return null;
    }
  }
  const num = Number(raw);
  if (Number.isFinite(num)) {
    return { count: num, expiresAt: 0 };
  }
  return null;
}

/**
 * Bounded O(1) LRU in-memory `KvStore` implementation for local dev and hermetic tests.
 */
export class MemoryKvStore implements KvStore {
  private readonly store = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: MemoryKvOptions = {}) {
    this.maxEntries = Math.max(16, Math.floor(options.maxEntries ?? 5000));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  pruneExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [k, entry] of this.store.entries()) {
      if (entry.expiresAt !== null && entry.expiresAt <= nowMs) {
        this.store.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  private evictIfNeeded(): void {
    if (this.store.size < this.maxEntries) return;
    this.pruneExpired();
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  private touch(key: string, entry: MemoryEntry): void {
    this.store.delete(key);
    this.store.set(key, entry);
  }

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return null;
    }
    this.touch(key, entry);
    return entry.value;
  }

  async put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    const ttl = options?.expirationTtl;
    const expiresAt =
      typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0
        ? this.now() + Math.ceil(ttl * 1000)
        : null;

    if (this.store.has(key)) {
      this.store.delete(key);
    } else {
      this.evictIfNeeded();
    }
    this.store.set(key, { value: String(value), expiresAt });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    const safeTtlSec = Math.max(1, Math.ceil(ttlSeconds));
    const safeDelta = Number.isFinite(delta) ? delta : 1;
    const nowMs = this.now();
    const existing = this.store.get(key);

    if (existing && (existing.expiresAt === null || existing.expiresAt > nowMs)) {
      const prevNum = Number(existing.value);
      const nextCount = (Number.isFinite(prevNum) ? prevNum : 0) + safeDelta;
      const updated: MemoryEntry = {
        value: String(nextCount),
        expiresAt: existing.expiresAt ?? nowMs + safeTtlSec * 1000,
      };
      this.touch(key, updated);
      return nextCount;
    }

    if (existing) {
      this.store.delete(key);
    } else {
      this.evictIfNeeded();
    }
    const expiresAt = nowMs + safeTtlSec * 1000;
    this.store.set(key, { value: String(safeDelta), expiresAt });
    return safeDelta;
  }
}

/**
 * Adapter wrapping an EdgeOne Pages KV namespace binding behind `KvStore`.
 */
export class EdgeOneKvStore implements KvStore {
  private readonly binding: EdgeOneKvBinding;
  private readonly now: () => number;
  private readonly pendingIncr = new Map<string, Promise<unknown>>();

  constructor(binding: EdgeOneKvBinding, now: () => number = Date.now) {
    this.binding = binding;
    this.now = now;
  }

  async get(key: string): Promise<string | null> {
    const val = await this.binding.get(key);
    return typeof val === 'string' ? val : null;
  }

  async put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    const ttl = options?.expirationTtl;
    if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
      await this.binding.put(key, String(value), {
        expirationTtl: Math.max(1, Math.ceil(ttl)),
      });
    } else {
      await this.binding.put(key, String(value));
    }
  }

  async delete(key: string): Promise<void> {
    await this.binding.delete(key);
  }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    /* 同实例内按 key 串行化递增，消除单实例并发 get→put 丢失更新 */
    const prev = this.pendingIncr.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const safeTtlSec = Math.max(1, Math.ceil(ttlSeconds));
        const safeDelta = Number.isFinite(delta) ? delta : 1;
        const nowMs = this.now();
        const raw = await this.get(key);
        const parsed = parseCounterEnvelope(raw, nowMs);

        const nextCount = parsed ? parsed.count + safeDelta : safeDelta;
        const expiresAt =
          parsed && parsed.expiresAt > nowMs ? parsed.expiresAt : nowMs + safeTtlSec * 1000;
        const remainingSec = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));

        const envelope: CounterEnvelope = {
          __kvCounter: 1,
          count: nextCount,
          expiresAt,
        };
        await this.binding.put(key, JSON.stringify(envelope), {
          expirationTtl: remainingSec,
        });
        return nextCount;
      });
    this.pendingIncr.set(key, next);
    try {
      return await next;
    } finally {
      if (this.pendingIncr.get(key) === next) {
        this.pendingIncr.delete(key);
      }
    }
  }
}

function isKvStore(candidate: unknown): candidate is KvStore {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.get === 'function' &&
    typeof obj.put === 'function' &&
    typeof obj.delete === 'function' &&
    typeof obj.incrWithTtl === 'function'
  );
}

function isEdgeOneKvBinding(candidate: unknown): candidate is EdgeOneKvBinding {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.get === 'function' &&
    typeof obj.put === 'function' &&
    typeof obj.delete === 'function'
  );
}

/**
 * Creates a `KvStore` from an EdgeOne KV binding (if provided) or falls back to
 * a bounded in-memory LRU store for local development and tests.
 */
export function createKvStore(
  binding?: EdgeOneKvBinding | KvStore | null,
  memoryOptions?: MemoryKvOptions,
): KvStore {
  if (isKvStore(binding)) return binding;
  if (isEdgeOneKvBinding(binding)) return new EdgeOneKvStore(binding, memoryOptions?.now);
  return new MemoryKvStore(memoryOptions);
}

export async function kvGetJson<T>(kv: KvStore, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function kvPutJson(
  kv: KvStore,
  key: string,
  value: unknown,
  expirationTtl?: number,
): Promise<void> {
  await kv.put(
    key,
    JSON.stringify(value),
    typeof expirationTtl === 'number' ? { expirationTtl } : undefined,
  );
}
