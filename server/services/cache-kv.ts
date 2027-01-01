/**
 * Key-Value Cache & Counter Store (Cardien v2.0)
 *
 * Provides a unified `KvStore` interface supporting:
 * - 外部 KV 命名空间绑定（由宿主运行时注入，可选）
 * - A bounded in-memory LRU fallback (`MemoryKvStore`) for local dev & tests (prevents OOM)
 */

export interface KvPutOptions {
  /** Time-to-live in seconds (optional; omit for no automatic expiration). */
  expirationTtl?: number;
}

import type { DbClient } from '../db/client.js';
import { RedisKvStore } from './redis-kv.js';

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
 * 外部 KV 命名空间绑定的最小运行时契约（Workers 兼容 KV）。
 */
export interface ExternalKvBinding {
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

function normalizeTtlSeconds(ttlSeconds: number, fallback = 60): number {
  return Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? Math.max(1, Math.ceil(ttlSeconds))
    : fallback;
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

/** Security-sensitive prefixes protected from eviction by high-volume IP/view keys in MemoryKvStore. */
const PROTECTED_EVICTION_PREFIXES = ['sms:', 'lockout:', 'feedback:', 'mod:dup:', 'wh:cd:', 'moderation:aliyun:'];

function isProtectedEvictionKey(key: string): boolean {
  for (const prefix of PROTECTED_EVICTION_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Bounded O(1) LRU in-memory `KvStore` implementation for local dev and hermetic tests.
 */
export class MemoryKvStore implements KvStore {
  private readonly store = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly now: () => number;
  private lastPruneAt = 0;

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
    this.lastPruneAt = nowMs;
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
    const nowMs = this.now();
    if (nowMs - this.lastPruneAt >= 5_000 || nowMs < this.lastPruneAt) {
      this.pruneExpired();
    }
    while (this.store.size >= this.maxEntries) {
      let evictKey: string | undefined;
      /* Prefer evicting non-security keys (e.g. rl:ip:*, view:*) so floods cannot evict sms:cooldown:* / lockout:* */
      for (const k of this.store.keys()) {
        if (!isProtectedEvictionKey(k)) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = this.store.keys().next().value;
      }
      if (evictKey === undefined) break;
      this.store.delete(evictKey);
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
    if (ttl !== undefined) {
      if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
        this.store.delete(key);
        return;
      }
    }
    const expiresAt = ttl !== undefined ? this.now() + Math.ceil(ttl * 1000) : null;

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
    const safeTtlSec = normalizeTtlSeconds(ttlSeconds);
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
 * Adapter wrapping an external KV namespace binding behind `KvStore`.
 * Includes a bounded L1 micro-cache for read-heavy cache keys (excluding rate-limit/lockout/sms keys)
 * to minimize KV network round-trips under high concurrency.
 */
const NO_L1_CACHE_PREFIXES = [
  'rl:',
  'lockout:',
  'sms:',
  'ipflood:',
  'ippending:',
  'mod:dup:',
  'view:',
  'wh:cd:',
  'moderation:aliyun:',
  'toy_transfer_ip_bytes:',
  'toy_transfer_user_bytes:',
  'feedback:',
];

function isL1CacheableKey(key: string): boolean {
  for (const prefix of NO_L1_CACHE_PREFIXES) {
    if (key.startsWith(prefix)) return false;
  }
  return true;
}

export class ExternalKvStore implements KvStore {
  private readonly binding: ExternalKvBinding;
  private readonly now: () => number;
  private readonly pendingIncr = new Map<string, Promise<unknown>>();
  private readonly l1 = new Map<string, { value: string | null; expiresAt: number }>();
  private readonly l1TtlMs: number;
  private readonly l1MaxEntries: number;

  constructor(
    binding: ExternalKvBinding,
    now: () => number = Date.now,
    opts: { l1TtlMs?: number; l1MaxEntries?: number } = {}
  ) {
    this.binding = binding;
    this.now = now;
    this.l1TtlMs = Math.max(0, opts.l1TtlMs ?? 5_000);
    this.l1MaxEntries = Math.max(32, opts.l1MaxEntries ?? 512);
  }

  private setL1(key: string, value: string | null, ttlMs: number): void {
    if (ttlMs <= 0 || !isL1CacheableKey(key)) return;
    if (this.l1.has(key)) {
      this.l1.delete(key);
    } else if (this.l1.size >= this.l1MaxEntries) {
      const oldest = this.l1.keys().next().value;
      if (oldest !== undefined) this.l1.delete(oldest);
    }
    this.l1.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  async get(key: string): Promise<string | null> {
    if (this.l1TtlMs > 0 && isL1CacheableKey(key)) {
      const cached = this.l1.get(key);
      if (cached) {
        if (cached.expiresAt > this.now()) {
          return cached.value;
        }
        this.l1.delete(key);
      }
    }
    const val = await this.binding.get(key);
    const resolved = typeof val === 'string' ? val : null;
    this.setL1(key, resolved, this.l1TtlMs);
    return resolved;
  }

  async put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    const strVal = String(value);
    const ttl = options?.expirationTtl;
    if (ttl !== undefined) {
      if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
        await this.delete(key);
        return;
      }
      const safeTtl = Math.max(1, Math.ceil(ttl));
      await this.binding.put(key, strVal, {
        expirationTtl: safeTtl,
      });
      this.setL1(key, strVal, Math.min(this.l1TtlMs, safeTtl * 1000));
    } else {
      await this.binding.put(key, strVal);
      this.setL1(key, strVal, this.l1TtlMs);
    }
  }

  async delete(key: string): Promise<void> {
    this.l1.delete(key);
    await this.binding.delete(key);
  }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    /* 同实例内按 key 串行化递增，消除单实例并发 get→put 丢失更新 */
    const prev = this.pendingIncr.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const safeTtlSec = normalizeTtlSeconds(ttlSeconds);
        const safeDelta = Number.isFinite(delta) ? delta : 1;
        const nowMs = this.now();
        /* Always bypass and invalidate L1 on counter mutations to prevent stale null/counter reads */
        this.l1.delete(key);
        const rawVal = await this.binding.get(key);
        const raw = typeof rawVal === 'string' ? rawVal : null;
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
        this.l1.delete(key);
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

const counterMutexesByStore = new WeakMap<KvStore, Map<string, Promise<unknown>>>();

function getCounterMutexMap(store: KvStore): Map<string, Promise<unknown>> {
  let map = counterMutexesByStore.get(store);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    counterMutexesByStore.set(store, map);
  }
  return map;
}

/**
 * Serializes counter updates per `(base, key)` using an in-process async mutex so
 * remote KV round-trips never hold PostgreSQL transactions or pool connections.
 */
export class AtomicCounterKvStore implements KvStore {
  constructor(
    private readonly base: KvStore,
    _db?: DbClient,
    private readonly now: () => number = Date.now
  ) {}

  get(key: string): Promise<string | null> { return this.base.get(key); }
  put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    return this.base.put(key, value, options);
  }
  delete(key: string): Promise<void> { return this.base.delete(key); }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    /* Delegate directly when wrapping stores that already provide native atomic
       or per-key serialized incrWithTtl (RedisKvStore Lua INCRBY, MemoryKvStore
       in-memory Map, ExternalKvStore per-key mutex + L1 bypass). */
    if (
      this.base instanceof ExternalKvStore ||
      this.base instanceof RedisKvStore ||
      this.base instanceof MemoryKvStore
    ) {
      return this.base.incrWithTtl(key, ttlSeconds, delta);
    }
    const mutexMap = getCounterMutexMap(this.base);
    const prev = mutexMap.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const safeTtlSec = normalizeTtlSeconds(ttlSeconds);
        const safeDelta = Number.isFinite(delta) ? delta : 1;
        const raw = await this.base.get(key);
        const nowMs = this.now();
        const current = parseCounterEnvelope(raw, nowMs);
        const nextCount = current ? current.count + safeDelta : safeDelta;
        const expiresAt =
          current && current.expiresAt > nowMs ? current.expiresAt : nowMs + safeTtlSec * 1000;
        const envelope: CounterEnvelope = { __kvCounter: 1, count: nextCount, expiresAt };
        await this.base.put(key, JSON.stringify(envelope), {
          expirationTtl: Math.max(1, Math.ceil((expiresAt - nowMs) / 1000)),
        });
        return nextCount;
      });
    mutexMap.set(key, next);
    try {
      return await next;
    } finally {
      if (mutexMap.get(key) === next) {
        mutexMap.delete(key);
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

function isExternalKvBinding(candidate: unknown): candidate is ExternalKvBinding {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.get === 'function' &&
    typeof obj.put === 'function' &&
    typeof obj.delete === 'function'
  );
}

let warnedProdMemoryKv = false;

/**
 * Creates a `KvStore` from an 外部 KV 命名空间绑定 (if provided) or falls back to
 * a bounded in-memory LRU store for local development and tests.
 */
export function createKvStore(
  binding?: ExternalKvBinding | KvStore | null,
  memoryOptions?: MemoryKvOptions,
  db?: DbClient,
): KvStore {
  if (isKvStore(binding)) {
    /* RedisKvStore (Lua INCRBY) and MemoryKvStore already have atomic incrWithTtl;
       only wrap non-native KvStore implementations in AtomicCounterKvStore. */
    if (binding instanceof RedisKvStore || binding instanceof MemoryKvStore) {
      return binding;
    }
    return db ? new AtomicCounterKvStore(binding, db, memoryOptions?.now) : binding;
  }
  if (isExternalKvBinding(binding)) {
    const store = new ExternalKvStore(binding, memoryOptions?.now);
    return db ? new AtomicCounterKvStore(store, db, memoryOptions?.now) : store;
  }
  if (!warnedProdMemoryKv && typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') {
    warnedProdMemoryKv = true;
    console.warn(
      '[cache-kv] No 外部 KV 命名空间绑定 provided in production; falling back to per-instance MemoryKvStore.',
    );
  }
  return new MemoryKvStore(memoryOptions);
}

export { RedisKvStore };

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
