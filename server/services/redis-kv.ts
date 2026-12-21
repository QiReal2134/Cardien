/**
 * Zero-dependency RESP2 Redis KV Store (`REDIS_URL=redis://...` or `rediss://...`)
 * Enables multi-instance shared rate-limiting, config cache, auth lockout, and view dedup.
 */

import net from 'node:net';
import tls from 'node:tls';
import type { KvPutOptions, KvStore } from './cache-kv.js';

interface ParsedRedisUrl {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db: number;
  useTls: boolean;
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  const u = new URL(rawUrl);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new Error(`Unsupported REDIS_URL protocol: ${u.protocol}`);
  }
  const dbPath = u.pathname.replace(/^\//, '').trim();
  const db = dbPath ? Math.max(0, Math.floor(Number(dbPath) || 0)) : 0;
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    db,
    useTls: u.protocol === 'rediss:',
  };
}

function encodeRespCommand(args: Array<string | number>): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    const len = Buffer.byteLength(str, 'utf8');
    parts.push(`$${len}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

interface RespParseResult {
  value: unknown;
  nextOffset: number;
}

function tryParseResp(buf: Buffer, offset = 0): RespParseResult | null {
  if (offset >= buf.length) return null;
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  const prefix = String.fromCharCode(buf[offset]!);
  const header = buf.subarray(offset + 1, lineEnd).toString('utf8');
  const next = lineEnd + 2;

  if (prefix === '+') return { value: header, nextOffset: next };
  if (prefix === '-') return { value: new Error(header), nextOffset: next };
  if (prefix === ':') return { value: Number(header), nextOffset: next };
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: next };
    if (buf.length < next + len + 2) return null;
    const val = buf.subarray(next, next + len).toString('utf8');
    return { value: val, nextOffset: next + len + 2 };
  }
  if (prefix === '*') {
    const count = Number(header);
    if (count === -1) return { value: null, nextOffset: next };
    const items: unknown[] = [];
    let cursor = next;
    for (let i = 0; i < count; i += 1) {
      const item = tryParseResp(buf, cursor);
      if (!item) return null;
      items.push(item.value);
      cursor = item.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error(`Unexpected RESP prefix: ${prefix}`);
}

export class RedisKvStore implements KvStore {
  private readonly cfg: ParsedRedisUrl;
  private readonly keyPrefix: string;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private connectPromise: Promise<net.Socket | tls.TLSSocket> | null = null;
  private recvBuffer = Buffer.alloc(0);
  private pending: Array<{
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(redisUrl: string, opts: { keyPrefix?: string } = {}) {
    this.cfg = parseRedisUrl(redisUrl);
    this.keyPrefix = opts.keyPrefix ?? 'cardien:';
  }

  private k(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  private failAllPending(err: Error): void {
    while (this.pending.length > 0) {
      const p = this.pending.shift()!;
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  private async ensureSocket(): Promise<net.Socket | tls.TLSSocket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<net.Socket | tls.TLSSocket>((resolveConn, rejectConn) => {
      const sock = this.cfg.useTls
        ? tls.connect({ host: this.cfg.host, port: this.cfg.port, servername: this.cfg.host })
        : net.createConnection({ host: this.cfg.host, port: this.cfg.port });

      const onError = (err: Error) => {
        sock.destroy();
        if (this.socket === sock) this.socket = null;
        this.connectPromise = null;
        this.failAllPending(err);
        rejectConn(err);
      };

      sock.setTimeout(5000, () => {
        onError(new Error('Redis socket timeout'));
      });

      sock.once('error', onError);
      sock.on('close', () => {
        if (this.socket === sock) this.socket = null;
        this.failAllPending(new Error('Redis connection closed'));
      });

      sock.on('data', (chunk: Buffer) => {
        this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
        while (this.pending.length > 0) {
          let parsed: RespParseResult | null;
          try {
            parsed = tryParseResp(this.recvBuffer, 0);
          } catch (err) {
            this.recvBuffer = Buffer.alloc(0);
            this.failAllPending(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          if (!parsed) break;
          this.recvBuffer = this.recvBuffer.subarray(parsed.nextOffset);
          const waiter = this.pending.shift()!;
          clearTimeout(waiter.timer);
          if (parsed.value instanceof Error) waiter.reject(parsed.value);
          else waiter.resolve(parsed.value);
        }
      });

      const onReady = async () => {
        sock.removeListener('error', onError);
        sock.setTimeout(0);
        this.socket = sock;
        this.connectPromise = null;
        try {
          if (this.cfg.password) {
            const authArgs = this.cfg.username
              ? ['AUTH', this.cfg.username, this.cfg.password]
              : ['AUTH', this.cfg.password];
            await this.sendRaw(sock, authArgs);
          }
          if (this.cfg.db > 0) {
            await this.sendRaw(sock, ['SELECT', this.cfg.db]);
          }
          resolveConn(sock);
        } catch (err) {
          sock.destroy();
          this.socket = null;
          rejectConn(err instanceof Error ? err : new Error(String(err)));
        }
      };

      if (this.cfg.useTls) {
        (sock as tls.TLSSocket).once('secureConnect', () => void onReady());
      } else {
        sock.once('connect', () => void onReady());
      }
    });

    return this.connectPromise;
  }

  private sendRaw(sock: net.Socket | tls.TLSSocket, args: Array<string | number>): Promise<unknown> {
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        rejectCmd(new Error('Redis command timeout'));
      }, 3000);
      this.pending.push({ resolve: resolveCmd, reject: rejectCmd, timer });
      sock.write(encodeRespCommand(args));
    });
  }

  private async exec(args: Array<string | number>): Promise<unknown> {
    const sock = await this.ensureSocket();
    return this.sendRaw(sock, args);
  }

  async get(key: string): Promise<string | null> {
    const val = await this.exec(['GET', this.k(key)]);
    return typeof val === 'string' ? val : null;
  }

  async put(key: string, value: string, options?: KvPutOptions): Promise<void> {
    const ttl = options?.expirationTtl;
    if (ttl !== undefined) {
      if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
        await this.delete(key);
        return;
      }
      await this.exec(['SET', this.k(key), String(value), 'EX', Math.max(1, Math.ceil(ttl))]);
    } else {
      await this.exec(['SET', this.k(key), String(value)]);
    }
  }

  async delete(key: string): Promise<void> {
    await this.exec(['DEL', this.k(key)]);
  }

  async incrWithTtl(key: string, ttlSeconds: number, delta = 1): Promise<number> {
    const safeTtl = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? Math.max(1, Math.ceil(ttlSeconds)) : 60;
    const safeDelta = Number.isFinite(delta) ? Math.trunc(delta) : 1;
    const rk = this.k(key);
    const lua = `local v = redis.call('INCRBY', KEYS[1], ARGV[1]); if tonumber(redis.call('TTL', KEYS[1])) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]); end; return v;`;
    const res = await this.exec(['EVAL', lua, 1, rk, safeDelta, safeTtl]);
    return Number(res) || safeDelta;
  }

  async close(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }
}
