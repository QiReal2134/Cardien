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

/**
 * Queue heads 0 and 1 share a pool of slots starting at 2. A negative map value
 * identifies a protected key. Hits only relink a slot, without deleting and
 * reinserting the key in Map. Removed slots are reused before growing the pool.
 */
export class MemoryKvStore implements KvStore {
  private readonly slots = new Map<string, number>();
  private readonly keys: string[] = [];
  private readonly values: string[] = [];
  private readonly expiry: (number | null)[] = [];
  private next: Uint16Array | Uint32Array = Uint16Array.of(0, 1);
  private prev: Uint16Array | Uint32Array = Uint16Array.of(0, 1);
  private free = 0;
  private lastPruneAt = 0;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: MemoryKvOptions = {}) {
    this.maxEntries = Math.max(16, Math.floor(options.maxEntries ?? 5000));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.slots.size;
  }

  clear(): void {
    this.slots.clear();
    this.keys.length = this.values.length = this.expiry.length = 0;
    this.free = 0;
    this.next = Uint16Array.of(0, 1);
    this.prev = Uint16Array.of(0, 1);
  }

  private unlink(i: number): void {
    this.next[this.prev[i]] = this.next[i];
    this.prev[this.next[i]] = this.prev[i];
  }

  private remove(i: number): void {
    this.unlink(i);
    this.slots.delete(this.keys[i]);
    if (!this.size) return this.clear();
    this.keys[i] = this.values[i] = '';
    this.expiry[i] = null;
    this.next[i] = this.free;
    this.free = i;
  }

  pruneExpired(): number {
    const now = this.now();
    this.lastPruneAt = now;
    const before = this.size;
    for (const slot of this.slots.values()) {
      const i = Math.abs(slot);
      const end = this.expiry[i];
      if (end !== null && end <= now) this.remove(i);
    }
    return before - this.size;
  }

  private touch(slot: number, fresh = false): void {
    const i = Math.abs(slot);
    const head = slot < 0 ? 1 : 0;
    if (!fresh) {
      if (this.next[i] === head) return;
      this.unlink(i);
    }
    this.next[i] = head;
    this.prev[i] = this.prev[head];
    this.next[this.prev[i]] = i;
    this.prev[head] = i;
  }

  private insert(key: string): number {
    if (this.size >= this.maxEntries) {
      const now = this.now();
      if (now - this.lastPruneAt >= 5_000 || now < this.lastPruneAt) this.pruneExpired();
      if (this.size >= this.maxEntries) this.remove(this.next[0] || this.next[1]);
    }
    const i = this.free || this.size + 2;
    if (this.free) this.free = this.next[i];
    if (i === this.next.length) {
      const size = Math.min(this.maxEntries || Infinity, Math.max(32, this.size * 2)) + 2;
      const Links = size <= 65536 ? Uint16Array : Uint32Array;
      const next = new Links(size);
      const prev = new Links(size);
      next.set(this.next);
      prev.set(this.prev);
      this.next = next;
      this.prev = prev;
    }
    const slot = PROTECTED_EVICTION_PREFIXES.some(p => key.startsWith(p)) ? -i : i;
    this.keys[i] = key;
    this.slots.set(key, slot);
    return slot;
  }

  private save(key: string, existing: number | undefined, value: string, end: number | null): void {
    const slot = existing ?? this.insert(key);
    this.touch(slot, !existing);
    this.values[Math.abs(slot)] = value;
    this.expiry[Math.abs(slot)] = end;
  }

  async get(key: string): Promise<string | null> {
    const slot = this.slots.get(key);
    if (!slot) return null;
    const i = Math.abs(slot);
    const end = this.expiry[i];
    if (end !== null && end <= this.now()) {
      this.remove(i);
      return null;
    }
    this.touch(slot);
    return this.values[i];
  }

  async put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    const ttl = options?.expirationTtl;
    if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0)) {
      const slot = this.slots.get(key);
      if (slot) this.remove(Math.abs(slot));
      return;
    }
    const end = ttl === undefined ? null : this.now() + Math.ceil(ttl * 1000);
    this.save(key, this.slots.get(key), String(value), end);
  }

  async delete(key: string): Promise<void> {
    const slot = this.slots.get(key);
    if (slot) this.remove(Math.abs(slot));
  }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    const now = this.now();
    const slot = this.slots.get(key);
    const step = Number.isFinite(delta) ? delta : 1;
    const i = Math.abs(slot ?? 0);
    const end = this.expiry[i];
    if (slot && (end === null || end > now)) {
      const prev = Number(this.values[i]);
      const count = (Number.isFinite(prev) ? prev : 0) + step;
      this.save(key, slot, String(count), end ?? now + normalizeTtlSeconds(ttlSeconds) * 1000);
      return count;
    }
    this.save(key, slot, String(step), now + normalizeTtlSeconds(ttlSeconds) * 1000);
    return step;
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
  private readonly pendingIncr = new Map<string, Promise<number>>();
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

  incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    return incrementCounter(this.binding, this.pendingIncr, key, ttlSeconds, delta, this.now, this.l1);
  }
}

type PendingCounters = Map<string, Promise<number>>;
const counterMutexesByStore = new WeakMap<KvStore, PendingCounters>();

/** Serialize per store and key, including after a failed write. No DB connection is held. */
async function incrementCounter(
  store: ExternalKvBinding, pending: PendingCounters, key: string, ttlSeconds: number,
  delta: number, now: () => number, l1?: Pick<Map<string, unknown>, 'delete'>,
): Promise<number> {
  const update = async () => {
    // External bindings start the window before the remote read and bypass L1.
    const startedAt = l1 ? now() : undefined;
    l1?.delete(key);
    const raw = await store.get(key);
    const nowMs = startedAt ?? now();
    const current = parseCounterEnvelope(typeof raw === 'string' ? raw : null, nowMs);
    const step = Number.isFinite(delta) ? delta : 1;
    const count = current ? current.count + step : step;
    const expiresAt = current && current.expiresAt > nowMs
      ? current.expiresAt : nowMs + normalizeTtlSeconds(ttlSeconds) * 1000;
    const envelope: CounterEnvelope = { __kvCounter: 1, count, expiresAt };
    await store.put(key, JSON.stringify(envelope), {
      expirationTtl: Math.max(1, Math.ceil((expiresAt - nowMs) / 1000)),
    });
    l1?.delete(key);
    return count;
  };
  const prev = pending.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(update);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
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
    let pending = counterMutexesByStore.get(this.base);
    if (!pending) {
      pending = new Map();
      counterMutexesByStore.set(this.base, pending);
    }
    return incrementCounter(this.base, pending, key, ttlSeconds, delta, this.now);
  }
}

function isKvStore(candidate: unknown): candidate is KvStore {
  return isExternalKvBinding(candidate) && typeof (candidate as KvStore).incrWithTtl === 'function';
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
