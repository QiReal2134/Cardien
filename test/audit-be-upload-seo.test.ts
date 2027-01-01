import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopyObjectCommand, GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { customPages, posts, tags, users } from '@server/db/schema';
import { renderServerSafeMarkdown } from '@server/routes/seo';
import { MemoryKvStore } from '@server/services/cache-kv';
import { createModerationService } from '@server/services/moderation';
import { randomId } from '@server/services/password';
import { LocalDiskStorageService } from '@server/services/storage-local';
import {
  MemoryStorageService,
  R2StorageService,
  UploadPreconditionError,
  buildAttachmentContentDisposition,
  detectUploadMagicBytes,
  type StorageService,
} from '@server/services/storage-r2';
import { inspectUploadContent } from '@server/services/upload-content';
import { DEFAULT_SITE_CONFIG } from '@shared/constants';
import { postCustomSeoSchema } from '@shared/schemas/post';
import { pageMetadata } from '@shared/seo';

const ORIGIN = 'https://audit-seo-upload.example.test';
const SETUP_TOKEN = 'audit-setup-token-0123456789abcdef0123456789abcdef';
const PAGE_TEMPLATE = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

// Valid 1x1 PNG (>12 bytes)
const VALID_PNG_A = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cf' +
    'c000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

// Different same-length valid PNG (flip one pixel byte + keep identical length)
const VALID_PNG_B = Buffer.from(VALID_PNG_A);
VALID_PNG_B[VALID_PNG_B.length - 17] ^= 0xff;

// Minimal valid MP4 header (ftyp box)
const SAMPLE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isommp41', 'ascii'),
  Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'ascii'),
]);

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function createHarness(opts: {
  storage?: StorageService;
  moderation?: ReturnType<typeof createModerationService>;
  nowRef?: { value: number };
  envOverrides?: Record<string, string | number | boolean>;
} = {}) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  cleanups.push(() => dbHandle.close());
  const kv = new MemoryKvStore({ now: () => opts.nowRef?.value ?? Date.now() });
  const storage = opts.storage ?? new MemoryStorageService({ publicCdnOrigin: 'https://cdn.example.test' });
  const background: Promise<unknown>[] = [];
  cleanups.push(async () => {
    while (background.length > 0) {
      await Promise.allSettled(background.splice(0));
    }
  });

  const app = createApp({
    db: dbHandle.db,
    kv,
    storage,
    moderation: opts.moderation,
    pageTemplate: PAGE_TEMPLATE,
    now: opts.nowRef ? () => opts.nowRef!.value : undefined,
    waitUntil: (p) => background.push(p),
    env: {
      NODE_ENV: 'production',
      SITE_ORIGIN: ORIGIN,
      SETUP_TOKEN,
      IP_RATE_LIMIT: 500,
      ...opts.envOverrides,
    },
  });

  async function req(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit | null;
      cookie?: string;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    const method = init.method ?? (init.body !== undefined || init.rawBody !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = {
      'EO-Connecting-IP': init.ip ?? '203.0.113.77',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Origin'] = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      if (init.rawBody === undefined) headers['Content-Type'] = 'application/json';
    }
    if (init.cookie) headers['Cookie'] = init.cookie;
    Object.assign(headers, init.headers ?? {});
    const body =
      init.rawBody !== undefined
        ? (init.rawBody ?? undefined)
        : init.body !== undefined
          ? JSON.stringify(init.body)
          : undefined;
    const reqInit: RequestInit & { duplex?: 'half' } = { method, headers, body };
    if (body instanceof ReadableStream) reqInit.duplex = 'half';
    return app.request(`${ORIGIN}${path}`, reqInit);
  }

  async function json<T = Record<string, unknown>>(path: string, init?: Parameters<typeof req>[1]) {
    const res = await req(path, init);
    const body = (await res.json()) as { success: boolean; data?: T; error?: { code: string; message: string } };
    const cookie = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '')?.[0] ?? '';
    return { status: res.status, res, body, cookie };
  }

  async function initSite() {
    const setup = await json('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteName: 'Audit Community',
        siteMode: 'forum',
        adminUsername: 'owner01',
        adminPassword: 'OwnerPassword123!',
        loginWall: 'none',
      },
    });
    expect(setup.status).toBe(200);
    const login = await json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: 'owner01', password: 'OwnerPassword123!' },
    });
    expect(login.status).toBe(200);
    await json('/api/admin/config', {
      method: 'PUT',
      cookie: login.cookie,
      body: { moderationMode: 'normal' },
    });
    const blk = await json<{ id: string }>('/api/admin/blocks', {
      cookie: login.cookie,
      body: { slug: 'audit-board', name: '审计测试板块' },
    });
    expect(blk.status).toBe(200);
    return { ownerCookie: login.cookie, ownerId: login.body.data!.user.id, blockId: blk.body.data!.id };
  }

  async function register(username: string) {
    const reg = await json<{ user: { id: string } }>('/api/auth/register', {
      body: { username, nickname: username, password: 'UserPassword123!' },
    });
    expect(reg.status).toBe(200);
    return { id: reg.body.data!.user.id, cookie: reg.cookie };
  }

  return { db: dbHandle.db, kv, storage, app, req, json, initSite, register };
}

/* ==========================================================================
   1. BCT-1 (P0): Server-Side Markdown XSS & SSR Security Headers
   ========================================================================== */
describe('BCT-1: renderServerSafeMarkdown XSS neutralization & SSR CSP headers', () => {
  it('neutralizes all 3 P0 regex-bypass XSS payloads plus raw style/iframe/form/base/markdown-url attacks', () => {
    // 1. Tag reconstruction via stripped event handler
    const p1 = '<div>\n<scr onclick="x"ipt>alert(1)</scr onclick="x"ipt>\n</div>';
    const r1 = renderServerSafeMarkdown(p1);
    expect(r1).not.toMatch(/<script\b/i);
    expect(r1).not.toMatch(/<div\b/i);
    expect(r1).not.toMatch(/<scr\b/i);
    expect(r1).toContain('&lt;scr onclick=&quot;x&quot;ipt&gt;');

    // 2. Slash-delimited event handlers
    const p2 = '<div>\n<details/open/ontoggle=alert(1)>x</details>\n<video/src=x/onerror=alert(1)>\n</div>';
    const r2 = renderServerSafeMarkdown(p2);
    expect(r2).not.toMatch(/<details\b/i);
    expect(r2).not.toMatch(/<video\b/i);
    expect(r2).toContain('&lt;details/open/ontoggle=alert(1)&gt;');

    // 3. Attribute-embedded '>' hiding javascript: href
    const p3 = '<a title=">" href="javascript:alert(1)">click</a>';
    const r3 = renderServerSafeMarkdown(p3);
    expect(r3).not.toMatch(/<a\b/i);
    expect(r3).toContain('&lt;a title=&quot;&gt;&quot; href=&quot;javascript:alert(1)&quot;&gt;');

    // 4. Raw style, iframe, form, base
    const p4 = '<style>body{display:none}</style>\n<iframe src="/admin"></iframe>\n<form action="/api/post"><button>go</button></form>\n<base href="https://evil.test/">';
    const r4 = renderServerSafeMarkdown(p4);
    expect(r4).not.toMatch(/<(?:style|iframe|form|button|base)\b/i);

    // 5. Markdown links/images with unsafe schemes & attribute breakout attempts
    const p5 = [
      '[bad1](javascript:alert(1))',
      '[bad2](data:text/html,<script>alert(1)</script>)',
      '![x" onload="alert(1)](https://img.example.test/a.png)',
      '![evil](javascript:alert(1))',
      '```js" onmouseover="alert(1)\nconst x = "<script>";\n```',
    ].join('\n\n');
    const r5 = renderServerSafeMarkdown(p5);
    expect(r5).not.toMatch(/href="javascript:/i);
    expect(r5).not.toMatch(/href="data:/i);
    expect(r5).not.toMatch(/src="javascript:/i);
    expect(r5).not.toContain('" onload="');
    expect(r5).not.toMatch(/onmouseover=/i);
    expect(r5).toContain('alt="x&quot; onload=&quot;alert(1)"');
    expect(r5).not.toContain('<script>');

    // 6. Valid Markdown renders properly
    const valid = renderServerSafeMarkdown('**粗体** [站内](/post/1) [外链](https://example.com/a?x=1&y=2 "标题") ![图](https://img.example.test/ok.png)');
    expect(valid).toContain('<strong>粗体</strong>');
    expect(valid).toContain('<a href="/post/1">站内</a>');
    expect(valid).toContain('<a href="https://example.com/a?x=1&amp;y=2" title="标题" target="_blank" rel="noopener noreferrer">外链</a>');
    expect(valid).toContain('<img src="https://img.example.test/ok.png" alt="图" loading="lazy" decoding="async" referrerpolicy="no-referrer">');
  });

  it('neutralizes XSS in SSR /post/:id, /page/:slug, /rss.xml, /atom.xml and sets CSP + nosniff headers', async () => {
    const h = await createHarness({
      envOverrides: { IMG_CDN_ORIGIN: 'https://cdn.example.test' },
    });
    const { ownerCookie, blockId } = await h.initSite();
    const attacker = await h.register('xssuser');

    const payload = [
      '<div>\n<scr onclick="x"ipt>alert(1)</scr onclick="x"ipt>\n</div>',
      '<details/open/ontoggle=alert(2)>boom</details>',
      '<a title=">" href="javascript:alert(3)">click</a>',
    ].join('\n\n');

    const postRes = await h.json<{ id: string }>('/api/post', {
      cookie: ownerCookie,
      body: { blockId, title: 'XSS 回归测试帖', content: payload },
    });
    expect(postRes.status).toBe(200);
    const postId = postRes.body.data!.id;

    // Attacker posts a comment with XSS payload
    const cmRes = await h.json('/api/post/comments', {
      cookie: attacker.cookie,
      body: { postId, content: '<details/open/ontoggle=alert(9)>c</details>\n<scr onclick="x"ipt>alert(8)</scr onclick="x"ipt>' },
    });
    expect(cmRes.status).toBe(200);

    // Custom page with XSS payload
    await h.db.insert(customPages).values({
      id: randomId('pg'),
      slug: 'xss-page',
      title: 'XSS Page',
      summary: 'summary',
      content: payload,
      isPublished: true,
    });

    // Check SSR /post/:id
    const ssrPost = await h.req(`/post/${postId}`);
    expect(ssrPost.status).toBe(200);
    const csp = ssrPost.headers.get('content-security-policy') || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://cdn.example.test');
    expect(ssrPost.headers.get('x-content-type-options')).toBe('nosniff');
    const postHtml = await ssrPost.text();
    // Only the legitimate <script src="/theme-init.js">, <script type="module" src="/src/main.ts">, and JSON-LD should appear
    expect(postHtml).not.toContain('<script>alert(');
    expect(postHtml).not.toMatch(/<details\b/i);
    expect(postHtml).not.toMatch(/href="javascript:/i);
    // SPA bootstrap scripts in web/index.html remain external 'self' scripts compatible with script-src 'self'
    expect(postHtml).toContain('<script src="/theme-init.js"></script>');
    expect(postHtml).toContain('<script type="module" src="/src/main.ts"></script>');

    // Check SSR /page/xss-page
    const ssrPage = await h.req('/page/xss-page');
    expect(ssrPage.status).toBe(200);
    expect(ssrPage.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(ssrPage.headers.get('x-content-type-options')).toBe('nosniff');
    const pageHtml = await ssrPage.text();
    expect(pageHtml).not.toContain('<script>alert(');
    expect(pageHtml).not.toMatch(/<details\b/i);

    // Check /rss.xml and /atom.xml
    const rssRes = await h.req('/rss.xml');
    expect(rssRes.status).toBe(200);
    expect(rssRes.headers.get('x-content-type-options')).toBe('nosniff');
    const rssText = await rssRes.text();
    expect(rssText).not.toContain('<script>alert(');
    expect(rssText).not.toMatch(/<details\b/i);
    expect(rssText).not.toMatch(/href="javascript:/i);

    const atomRes = await h.req('/atom.xml');
    expect(atomRes.status).toBe(200);
    expect(atomRes.headers.get('x-content-type-options')).toBe('nosniff');
    const atomText = await atomRes.text();
    expect(atomText).not.toContain('&lt;script&gt;alert(');
  });
});

/* ==========================================================================
   2. BCT-2 (P1) + BCT-7 interface: Quarantine TOCTOU & Local Single-Use PUT
   ========================================================================== */
describe('BCT-2: Quarantine TOCTOU ETag/hash preconditions & LocalDisk anti-replay', () => {
  it('R2StorageService captures ETag, sends CopySourceIfMatch, maps 412 to UploadPreconditionError, and preserves non-image MIME on moveApprovedObject', async () => {
    const sentCommands: unknown[] = [];
    const send = vi.fn(async (cmd: unknown) => {
      sentCommands.push(cmd);
      if (cmd instanceof GetObjectCommand) {
        return { Body: VALID_PNG_A, ETag: '"etag-alpha-1"', ContentLength: VALID_PNG_A.byteLength };
      }
      if (cmd instanceof CopyObjectCommand) {
        if (cmd.input.CopySourceIfMatch === '"etag-stale"') {
          const err = Object.assign(new Error('PreconditionFailed'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
          throw err;
        }
        return {};
      }
      return {};
    });

    const r2 = new R2StorageService({
      endpoint: 'https://r2.example.test',
      bucket: 'cardien-bucket',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      publicCdnOrigin: 'https://cdn.example.test',
      s3Client: { send } as unknown as S3Client,
    });

    const inspected = await inspectUploadContent(r2, 'quarantine/2026/05/demo.png', VALID_PNG_A.byteLength, true);
    expect(inspected?.etag).toBe('"etag-alpha-1"');

    // Happy-path promotion passes CopySourceIfMatch
    await r2.promoteFromQuarantine('quarantine/2026/05/demo.png', 'public', 'image/png', {
      deferDelete: true,
      expectedEtag: inspected!.etag,
    });
    const copyCmd = sentCommands.find((c) => c instanceof CopyObjectCommand) as CopyObjectCommand;
    expect(copyCmd.input.CopySourceIfMatch).toBe('"etag-alpha-1"');
    expect(copyCmd.input.ContentDisposition).toBeUndefined();

    // Stale ETag (412) throws UploadPreconditionError
    await expect(
      r2.promoteFromQuarantine('quarantine/2026/05/demo.png', 'public', 'image/png', {
        deferDelete: true,
        expectedEtag: '"etag-stale"',
      }),
    ).rejects.toBeInstanceOf(UploadPreconditionError);

    // BCT-7 + BCT-12: moveApprovedObject preserves non-image AllowedUploadMime and sets Content-Disposition for files
    sentCommands.length = 0;
    await r2.moveApprovedObject('approved/public/2026/05/clip.mp4', 'private', 'video/mp4');
    const mp4Move = sentCommands.find((c) => c instanceof CopyObjectCommand) as CopyObjectCommand;
    expect(mp4Move.input.ContentType).toBe('video/mp4');
    expect(mp4Move.input.ContentDisposition).toBeUndefined();

    sentCommands.length = 0;
    await r2.moveApprovedObject('approved/public/2026/05/report.pdf', 'private', 'application/pdf');
    const pdfMove = sentCommands.find((c) => c instanceof CopyObjectCommand) as CopyObjectCommand;
    expect(pdfMove.input.ContentType).toBe('application/pdf');
    expect(pdfMove.input.ContentDisposition).toMatch(/^attachment; filename="report\.pdf"/);
  });

  it('rejects /api/upload/complete with 409 CONFLICT when quarantine object is overwritten mid-moderation (TOCTOU)', async () => {
    const storage = new MemoryStorageService({ publicCdnOrigin: 'https://cdn.example.test' });
    let quarantinedKey = '';
    const baseModeration = createModerationService({ kv: new MemoryKvStore() });
    const racingModeration = {
      ...baseModeration,
      async moderateImage(params: Parameters<typeof baseModeration.moderateImage>[0]) {
        // Simulate attacker overwriting the quarantine key with a different same-length payload during external IMS RTT
        storage.putTestObject(quarantinedKey, VALID_PNG_B, 'image/png');
        return baseModeration.moderateImage(params);
      },
    };

    const h = await createHarness({ storage, moderation: racingModeration });
    const { ownerCookie } = await h.initSite();

    const sha256 = createHash('sha256').update(VALID_PNG_A).digest('hex');
    const presign = await h.json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256,
        mimeType: 'image/png',
        sizeBytes: VALID_PNG_A.byteLength,
        visibility: 'public',
      },
    });
    expect(presign.status).toBe(200);
    quarantinedKey = presign.body.data!.r2Key;
    storage.putTestObject(quarantinedKey, VALID_PNG_A, 'image/png');

    const complete = await h.json('/api/upload/complete', {
      cookie: ownerCookie,
      body: { mediaId: presign.body.data!.mediaId },
    });
    expect(complete.status).toBe(409);
    expect(complete.body.error?.code).toBe('CONFLICT');
    // Neither quarantine nor approved copy should remain
    expect(storage.hasObject(quarantinedKey)).toBe(false);
    expect(storage.listKeys().some((k) => k.startsWith('approved/'))).toBe(false);
  });

  it('LocalDisk enforces single-use put, per-key concurrency lock, route rate limit, orphan *.tmp cleanup, and promote hash check', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-bct2-local-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));

    // Plant an orphan .tmp file before constructing LocalDiskStorageService to verify startup cleanup
    const orphanDir = join(rootDir, 'quarantine', '2026', '05');
    await mkdir(orphanDir, { recursive: true });
    const orphanTmp = join(orphanDir, 'abandoned.pdf.0123456789abcdef01234567.tmp');
    await writeFile(orphanTmp, 'partial garbage');

    const localStorage = new LocalDiskStorageService({
      rootDir,
      secret: 'local-audit-secret-0123456789abcdef',
    });

    // Explicit cleanup check (also triggered automatically on startup)
    await localStorage.cleanupOrphanTempFiles(0);
    expect(await readdir(orphanDir)).toEqual([]);

    // Concurrent same-key PUT lock test
    const concurrentKey = 'quarantine/2026/05/race.txt';
    const signed = await localStorage.createPresignedUploadUrl({
      key: concurrentKey,
      contentType: 'text/plain',
      contentLength: 5,
    });
    const rawToken = decodeURIComponent(signed.uploadUrl.split('/').at(-1)!);
    let releaseStream!: () => void;
    const blockingStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(Buffer.from('he'));
        await new Promise<void>((r) => { releaseStream = r; });
        controller.enqueue(Buffer.from('llo'));
        controller.close();
      },
    });
    const firstPut = localStorage.handleSignedPut(rawToken, blockingStream, 'text/plain', '5');
    // Wait a tick for firstPut to enter inflight lock
    await new Promise((r) => setTimeout(r, 15));
    await expect(
      localStorage.handleSignedPut(rawToken, Buffer.from('world'), 'text/plain', '5'),
    ).rejects.toThrow('UPLOAD_IN_PROGRESS');
    releaseStream();
    await expect(firstPut).resolves.toBe(concurrentKey);
    expect(await localStorage.getObjectBytes(concurrentKey)).toEqual(Buffer.from('hello'));

    // HTTP route tests: single-use 409 + rate limit 429
    const h = await createHarness({ storage: localStorage });
    const { ownerCookie } = await h.initSite();

    const pdfSha = createHash('sha256').update(SAMPLE_PDF).digest('hex');
    const pre = await h.json<{ mediaId: string; uploadUrl: string; r2Key: string }>('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256: pdfSha,
        mimeType: 'application/pdf',
        sizeBytes: SAMPLE_PDF.byteLength,
        visibility: 'public',
        purpose: 'attachment',
        filename: 'guide.pdf',
      },
    });
    expect(pre.status).toBe(200);
    const putUrl = pre.body.data!.uploadUrl;

    const put1 = await h.req(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      rawBody: SAMPLE_PDF,
    });
    expect(put1.status).toBe(200);

    // Replaying the same PUT token is rejected with 409 CONFLICT
    const put2 = await h.req(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      rawBody: SAMPLE_PDF,
    });
    expect(put2.status).toBe(409);

    // Repeated token replay hits per-token rate limit (429)
    let hit429 = false;
    for (let i = 0; i < 6; i += 1) {
      const r = await h.req(putUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        rawBody: SAMPLE_PDF,
      });
      if (r.status === 429) {
        hit429 = true;
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        break;
      }
    }
    expect(hit429).toBe(true);

    // Complete upload then replay token on a fresh LocalDiskStorageService instance (simulating restart) -> still 409 via DB quarantine check
    const comp = await h.json('/api/upload/complete', {
      cookie: ownerCookie,
      body: { mediaId: pre.body.data!.mediaId },
    });
    expect(comp.status).toBe(200);
    const restartedStorage = new LocalDiskStorageService({
      rootDir,
      secret: 'local-audit-secret-0123456789abcdef',
    });
    const appAfterRestart = createApp({
      db: h.db,
      kv: new MemoryKvStore(),
      storage: restartedStorage,
      env: { NODE_ENV: 'production', SITE_ORIGIN: ORIGIN, SETUP_TOKEN, IP_RATE_LIMIT: 500 },
    });
    const replayAfterRestart = await appAfterRestart.request(ORIGIN + putUrl, {
      method: 'PUT',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.78',
        'Content-Type': 'application/pdf',
      },
      body: SAMPLE_PDF,
    });
    expect(replayAfterRestart.status).toBe(409);

    // Tamper on disk before promote -> LocalDisk promoteFromQuarantine detects hash/stat mismatch
    const tamperKey = 'quarantine/2026/05/tamper.pdf';
    await localStorage.putObjectBytes(tamperKey, SAMPLE_PDF);
    const metaBefore = await inspectUploadContent(localStorage, tamperKey, SAMPLE_PDF.byteLength, false);
    expect(metaBefore?.fingerprint).toBeTruthy();
    const tamperedBytes = Buffer.from(SAMPLE_PDF);
    tamperedBytes[tamperedBytes.length - 2] = 0x58;
    await localStorage.putObjectBytes(tamperKey, tamperedBytes);
    await expect(
      localStorage.promoteFromQuarantine(tamperKey, 'public', 'application/pdf', {
        deferDelete: true,
        expectedFingerprint: metaBefore!.fingerprint,
        expectedSha256: metaBefore!.sha256,
      }),
    ).rejects.toBeInstanceOf(UploadPreconditionError);
  });
});

/* ==========================================================================
   3. VBE-2 (P2): LocalDisk HTTP Byte-Range Streaming (206 / 416 / HEAD)
   ========================================================================== */
describe('VBE-2: LocalDisk byte-range streaming for /local-public/* and /local-private/:token', () => {
  it('emits Accept-Ranges, Content-Length, 206 Partial Content, 416 Range Not Satisfiable, and supports HEAD', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-vbe2-range-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
    const localStorage = new LocalDiskStorageService({
      rootDir,
      secret: 'local-range-secret-0123456789abcdef',
    });

    const h = await createHarness({ storage: localStorage });
    const { ownerCookie } = await h.initSite();

    // Upload a public MP4 and a private MP4
    async function uploadMp4(visibility: 'public' | 'private') {
      const sha = createHash('sha256').update(SAMPLE_MP4).digest('hex');
      const pre = await h.json<{ mediaId: string; uploadUrl: string; r2Key: string }>('/api/upload/presign', {
        cookie: ownerCookie,
        body: {
          sha256: sha,
          mimeType: 'video/mp4',
          sizeBytes: SAMPLE_MP4.byteLength,
          visibility,
          purpose: 'attachment',
          filename: 'clip.mp4',
        },
      });
      expect(pre.status).toBe(200);
      const putRes = await h.req(pre.body.data!.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4' },
        rawBody: SAMPLE_MP4,
      });
      expect(putRes.status).toBe(200);
      const comp = await h.json<{ url: string | null; status: string }>('/api/upload/complete', {
        cookie: ownerCookie,
        body: { mediaId: pre.body.data!.mediaId },
      });
      expect(comp.status).toBe(200);
      if (visibility === 'public') return comp.body.data!.url!;
      const priv = await h.json<{ url: string }>(`/api/upload/private/${pre.body.data!.mediaId}`, {
        cookie: ownerCookie,
      });
      expect(priv.status).toBe(200);
      return priv.body.data!.url;
    }

    const publicUrl = await uploadMp4('public');
    const privateUrl = await uploadMp4('private');
    const total = SAMPLE_MP4.byteLength;

    for (const targetUrl of [publicUrl, privateUrl]) {
      // HEAD full
      const headRes = await h.req(targetUrl, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('accept-ranges')).toBe('bytes');
      expect(headRes.headers.get('content-length')).toBe(String(total));
      expect(headRes.headers.get('content-type')).toBe('video/mp4');
      expect(headRes.headers.get('content-disposition')).toBeNull();
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // GET full
      const fullRes = await h.req(targetUrl);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
      expect(fullRes.headers.get('content-length')).toBe(String(total));
      expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(SAMPLE_MP4);

      // GET explicit slice bytes=0-15
      const slice1 = await h.req(targetUrl, { headers: { Range: 'bytes=0-15' } });
      expect(slice1.status).toBe(206);
      expect(slice1.headers.get('accept-ranges')).toBe('bytes');
      expect(slice1.headers.get('content-range')).toBe(`bytes 0-15/${total}`);
      expect(slice1.headers.get('content-length')).toBe('16');
      expect(Buffer.from(await slice1.arrayBuffer())).toEqual(SAMPLE_MP4.subarray(0, 16));

      // HEAD partial range
      const headPartial = await h.req(targetUrl, { method: 'HEAD', headers: { Range: 'bytes=0-15' } });
      expect(headPartial.status).toBe(206);
      expect(headPartial.headers.get('content-range')).toBe(`bytes 0-15/${total}`);
      expect(headPartial.headers.get('content-length')).toBe('16');
      expect((await headPartial.arrayBuffer()).byteLength).toBe(0);

      // GET open-ended range bytes=24-
      const sliceOpen = await h.req(targetUrl, { headers: { Range: 'bytes=24-' } });
      expect(sliceOpen.status).toBe(206);
      expect(sliceOpen.headers.get('content-range')).toBe(`bytes 24-${total - 1}/${total}`);
      expect(Buffer.from(await sliceOpen.arrayBuffer())).toEqual(SAMPLE_MP4.subarray(24));

      // GET suffix range bytes=-10
      const sliceSuffix = await h.req(targetUrl, { headers: { Range: 'bytes=-10' } });
      expect(sliceSuffix.status).toBe(206);
      expect(sliceSuffix.headers.get('content-range')).toBe(`bytes ${total - 10}-${total - 1}/${total}`);
      expect(Buffer.from(await sliceSuffix.arrayBuffer())).toEqual(SAMPLE_MP4.subarray(total - 10));

      // Invalid / out-of-bounds ranges -> 416
      for (const badRange of [`bytes=${total}-`, 'bytes=20-10', 'bytes=-0', 'bytes=abc', 'items=0-5']) {
        const res416 = await h.req(targetUrl, { headers: { Range: badRange } });
        expect(res416.status).toBe(416);
        expect(res416.headers.get('content-range')).toBe(`bytes */${total}`);
      }
    }
  });
});

/* ==========================================================================
   4. BCT-8 (seo.ts half, P2): SSR excludes replies under inactive root comments
   ========================================================================== */
describe('BCT-8: SSR readPublicCommentsForSsr excludes orphan replies', () => {
  it('omits replies whose root comment is deleted, folded/rejected, or authored by an effectively banned user', async () => {
    const nowRef = { value: Date.UTC(2026, 6, 1, 12, 0, 0) };
    const h = await createHarness({ nowRef });
    const { ownerCookie, ownerId, blockId } = await h.initSite();
    const normalUser = await h.register('alice');
    const bannedUser = await h.register('bannedroot');
    const expiredBanUser = await h.register('expiredban');

    await h.db.update(users).set({ isBanned: true, bannedUntil: null }).where(eq(users.id, bannedUser.id));
    await h.db
      .update(users)
      .set({ isBanned: true, bannedUntil: new Date(nowRef.value - 60_000) })
      .where(eq(users.id, expiredBanUser.id));

    const postRes = await h.json<{ id: string }>('/api/post', {
      cookie: ownerCookie,
      body: { blockId, title: '评论过滤测试', content: '测试根评论级联过滤。' },
    });
    const postId = postRes.body.data!.id;
    const now = new Date(nowRef.value);

    // Insert 5 root comments + 1 reply each
    await h.db.insert(posts).values([
      { id: 'c_root_ok_00000000001', parentId: postId, authorId: normalUser.id, content: 'ROOT_OK_TEXT', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },
      { id: 'c_rep_ok_000000000001', parentId: postId, rootCommentId: 'c_root_ok_00000000001', replyToId: 'c_root_ok_00000000001', authorId: ownerId, content: 'REPLY_UNDER_OK', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },

      { id: 'c_root_del_0000000002', parentId: postId, authorId: normalUser.id, content: 'ROOT_DEL_TEXT', status: 'published', isDeleted: true, createdAt: now, updatedAt: now },
      { id: 'c_rep_del_00000000002', parentId: postId, rootCommentId: 'c_root_del_0000000002', replyToId: 'c_root_del_0000000002', authorId: ownerId, content: 'ORPHAN_UNDER_DELETED', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },

      { id: 'c_root_fold_000000003', parentId: postId, authorId: normalUser.id, content: 'ROOT_FOLD_TEXT', status: 'folded', isDeleted: false, createdAt: now, updatedAt: now },
      { id: 'c_rep_fold_0000000003', parentId: postId, rootCommentId: 'c_root_fold_000000003', replyToId: 'c_root_fold_000000003', authorId: ownerId, content: 'ORPHAN_UNDER_FOLDED', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },

      { id: 'c_root_ban_0000000004', parentId: postId, authorId: bannedUser.id, content: 'ROOT_BAN_TEXT', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },
      { id: 'c_rep_ban_00000000004', parentId: postId, rootCommentId: 'c_root_ban_0000000004', replyToId: 'c_root_ban_0000000004', authorId: ownerId, content: 'ORPHAN_UNDER_BANNED', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },

      { id: 'c_root_exp_0000000005', parentId: postId, authorId: expiredBanUser.id, content: 'ROOT_EXPIRED_BAN_TEXT', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },
      { id: 'c_rep_exp_00000000005', parentId: postId, rootCommentId: 'c_root_exp_0000000005', replyToId: 'c_root_exp_0000000005', authorId: ownerId, content: 'REPLY_UNDER_EXPIRED_BAN', status: 'published', isDeleted: false, createdAt: now, updatedAt: now },
    ]);

    const ssr = await h.req(`/post/${postId}`);
    expect(ssr.status).toBe(200);
    const html = await ssr.text();
    expect(html).toContain('ROOT_OK_TEXT');
    expect(html).toContain('REPLY_UNDER_OK');
    expect(html).toContain('ROOT_EXPIRED_BAN_TEXT');
    expect(html).toContain('REPLY_UNDER_EXPIRED_BAN');
    expect(html).not.toContain('ORPHAN_UNDER_DELETED');
    expect(html).not.toContain('ORPHAN_UNDER_FOLDED');
    expect(html).not.toContain('ORPHAN_UNDER_BANNED');
  });
});

/* ==========================================================================
   5. BCT-10 (seo.ts + upload.ts half, P2): 0-count tags & deleted/draft media
   ========================================================================== */
describe('BCT-10: Hide 0-count SSR tags and deleted/draft-only public media on /private/:id', () => {
  it('filters out postCount=0 tags on SSR /tags and /tags/:slug', async () => {
    const h = await createHarness();
    const { ownerCookie, blockId } = await h.initSite();

    const pubPost = await h.json<{ id: string }>('/api/post', {
      cookie: ownerCookie,
      body: { blockId, title: '公开标签帖', content: '内容', tags: ['visible-tag'] },
    });
    expect(pubPost.status).toBe(200);

    // Insert a 0-count tag (e.g. from a draft/private post)
    await h.db.insert(tags).values({
      id: randomId('tag'),
      slug: 'secret-draft-tag',
      name: 'SecretDraftTag',
      description: 'Internal secret draft tag description',
      postCount: 0,
    });

    const tagsIndex = await h.req('/tags');
    expect(tagsIndex.status).toBe(200);
    const indexHtml = await tagsIndex.text();
    expect(indexHtml).toContain('visible-tag');
    expect(indexHtml).not.toContain('SecretDraftTag');
    expect(indexHtml).not.toContain('secret-draft-tag');

    const secretTagPage = await h.req('/tags/secret-draft-tag');
    expect(secretTagPage.status).toBe(404);
    expect(secretTagPage.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const secretHtml = await secretTagPage.text();
    expect(secretHtml).not.toContain('SecretDraftTag');
    expect(secretHtml).not.toContain('Internal secret draft tag description');

    const visibleTagPage = await h.req('/tags/visible-tag');
    expect(visibleTagPage.status).toBe(200);
    expect(await visibleTagPage.text()).toContain('#visible-tag');
  });

  it('blocks /api/upload/private/:id for public assets exclusively referenced by deleted/draft/private posts while preserving public post, avatar, and poster access', async () => {
    const h = await createHarness();
    const { ownerCookie, blockId } = await h.initSite();
    const alice = await h.register('mediaalice');
    const bob = await h.register('mediabob');

    async function uploadPublicImg(cookie: string, salt: number, purpose: 'post' | 'poster' = 'post') {
      const png = Buffer.from(VALID_PNG_A);
      png[png.length - 17] ^= salt;
      const sha256 = createHash('sha256').update(png).digest('hex');
      const pre = await h.json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
        cookie,
        body: { sha256, mimeType: 'image/png', sizeBytes: png.byteLength, visibility: 'public', purpose },
      });
      expect(pre.status).toBe(200);
      await h.storage.putObjectBytes!(pre.body.data!.r2Key, png, 'image/png');
      const comp = await h.json<{ mediaId: string; url: string }>('/api/upload/complete', {
        cookie,
        body: { mediaId: pre.body.data!.mediaId },
      });
      expect(comp.status).toBe(200);
      return { mediaId: comp.body.data!.mediaId, url: comp.body.data!.url };
    }

    const mDeleted = await uploadPublicImg(alice.cookie, 1);
    const mDraft = await uploadPublicImg(alice.cookie, 2);
    const mPublic = await uploadPublicImg(alice.cookie, 3);
    const mAvatar = await uploadPublicImg(alice.cookie, 4);
    const mPoster = await uploadPublicImg(ownerCookie, 5, 'poster');

    // Attach mDeleted to a post then delete it
    const pDel = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: { blockId, title: '将删帖', content: '带图', mediaIds: [mDeleted.mediaId] },
    });
    expect(pDel.status).toBe(200);
    await h.db.update(posts).set({ isDeleted: true }).where(eq(posts.id, pDel.body.data!.id));

    // Attach mDraft to a draft post
    const pDraft = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: { blockId, title: '草稿帖', content: '草稿', status: 'draft', mediaIds: [mDraft.mediaId] },
    });
    expect(pDraft.status).toBe(200);

    // Attach mPublic to a live public post
    const pPub = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: { blockId, title: '公开帖', content: '公开', mediaIds: [mPublic.mediaId] },
    });
    expect(pPub.status).toBe(200);

    // Use mAvatar as Alice's avatar AND also link it to a deleted post to verify avatar access is preserved
    const setAv = await h.json('/api/auth/profile', {
      cookie: alice.cookie,
      body: { avatarMediaId: mAvatar.mediaId },
    });
    expect(setAv.status).toBe(200);
    await h.db.insert(posts).values({
      id: '910000000001',
      authorId: alice.id,
      blockId,
      title: 'deleted ref',
      content: 'deleted',
      mediaIds: [mAvatar.mediaId],
      isDeleted: true,
    });

    // Bob (another user) cannot access deleted-only or draft-only media via /private/:id
    expect((await h.json(`/api/upload/private/${mDeleted.mediaId}`, { cookie: bob.cookie })).status).toBe(404);
    expect((await h.json(`/api/upload/private/${mDraft.mediaId}`, { cookie: bob.cookie })).status).toBe(404);

    // Alice (uploader) retains access to her own media
    expect((await h.json(`/api/upload/private/${mDeleted.mediaId}`, { cookie: alice.cookie })).status).toBe(200);
    expect((await h.json(`/api/upload/private/${mDraft.mediaId}`, { cookie: alice.cookie })).status).toBe(200);

    // Bob retains access to valid public post media, active avatar media, and poster media
    expect((await h.json(`/api/upload/private/${mPublic.mediaId}`, { cookie: bob.cookie })).status).toBe(200);
    expect((await h.json(`/api/upload/private/${mAvatar.mediaId}`, { cookie: bob.cookie })).status).toBe(200);
    expect((await h.json(`/api/upload/private/${mPoster.mediaId}`, { cookie: bob.cookie })).status).toBe(200);
  });
});

/* ==========================================================================
   6. BCT-12 (P3): Malformed %, canonicalUrl scheme, text/* prefix & Content-Disposition
   ========================================================================== */
describe('BCT-12: Hardening for malformed %, canonicalUrl scheme, text/* HTML detection & Content-Disposition', () => {
  it('returns 400 (not 500 URIError) for malformed percent-encoding on /tags/:slug and /api/upload/local-public/*', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-bct12-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
    const localStorage = new LocalDiskStorageService({
      rootDir,
      secret: 'local-bct12-secret-0123456789abcdef',
    });
    const h = await createHarness({ storage: localStorage });
    await h.initSite();

    const badTag = await h.req('/tags/%E0%A4%A');
    expect(badTag.status).toBe(400);

    const badLocal = await h.req('/api/upload/local-public/%E0%A4%A');
    expect(badLocal.status).toBe(400);
  });

  it('restricts canonicalUrl strictly to http(s) in Zod schema and pageMetadata', () => {
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: 'data:text/html,<script>alert(1)</script>' }).success).toBe(false);
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: 'ftp://example.com/a' }).success).toBe(false);
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: 'https://example.com/posts/1' }).success).toBe(true);
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: 'http://example.com/posts/1' }).success).toBe(true);
    expect(postCustomSeoSchema.safeParse({ canonicalUrl: '' }).success).toBe(true);

    // Even if legacy DB contains an unsafe canonicalUrl, pageMetadata falls back to safe origin path
    const meta = pageMetadata(
      { ...DEFAULT_SITE_CONFIG, loginWall: 'none' },
      new URL('https://site.example.test/post/101'),
      {
        id: '101',
        title: 'Test',
        content: 'Body',
        createdAt: '2026-06-01T00:00:00.000Z',
        customSeo: { canonicalUrl: 'javascript:alert(1)' },
      },
    );
    expect(meta.tags).not.toContain('javascript:');
    expect(meta.tags).toContain('href="https://site.example.test/post/101"');
  });

  it('detects HTML/SVG/script payloads past 16 bytes in text/plain and text/markdown', () => {
    const paddedHtml = Buffer.from(`${' '.repeat(256)}<html><script>alert(1)</script></html>`, 'utf8');
    expect(detectUploadMagicBytes(paddedHtml, 'text/plain').valid).toBe(false);

    const bomSvg = Buffer.from(`\uFEFF${'\n '.repeat(400)}<svg onload="alert(1)"></svg>`, 'utf8');
    expect(detectUploadMagicBytes(bomSvg, 'text/markdown').valid).toBe(false);

    const inlineEventHtml = Buffer.from(`Note header\n${'a'.repeat(500)}\n<details/open/ontoggle=alert(1)>`, 'utf8');
    expect(detectUploadMagicBytes(inlineEventHtml, 'text/plain').valid).toBe(false);

    const safeTxt = Buffer.from('这是一份普通的学习笔记，没有任何脚本标记。\n第二行内容。', 'utf8');
    expect(detectUploadMagicBytes(safeTxt, 'text/plain')).toMatchObject({ valid: true, detectedMime: 'text/plain' });

    const safeMd = Buffer.from('# 标题\n\n- 列表项 1\n- 列表项 2\n', 'utf8');
    expect(detectUploadMagicBytes(safeMd, 'text/markdown')).toMatchObject({ valid: true, detectedMime: 'text/markdown' });
  });

  it('sets Content-Disposition: attachment with sanitized filename for non-image/non-AV local downloads', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-bct12-cd-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
    const localStorage = new LocalDiskStorageService({
      rootDir,
      secret: 'local-bct12-cd-secret-0123456789abcdef',
    });
    const h = await createHarness({ storage: localStorage });
    const { ownerCookie } = await h.initSite();

    // Unit check header sanitizer
    const sanitized = buildAttachmentContentDisposition('evil"\r\nX-Injected: 1;报告.pdf');
    expect(sanitized).not.toMatch(/[\r\n]/);
    expect(sanitized.startsWith('attachment; filename="')).toBe(true);

    // Upload a PDF and verify Content-Disposition: attachment on local-public download
    const pdfSha = createHash('sha256').update(SAMPLE_PDF).digest('hex');
    const pre = await h.json<{ mediaId: string; uploadUrl: string }>('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256: pdfSha,
        mimeType: 'application/pdf',
        sizeBytes: SAMPLE_PDF.byteLength,
        visibility: 'public',
        purpose: 'attachment',
        filename: 'manual.pdf',
      },
    });
    expect(pre.status).toBe(200);
    expect((await h.req(pre.body.data!.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      rawBody: SAMPLE_PDF,
    })).status).toBe(200);
    const comp = await h.json<{ url: string }>('/api/upload/complete', {
      cookie: ownerCookie,
      body: { mediaId: pre.body.data!.mediaId },
    });
    expect(comp.status).toBe(200);

    const download = await h.req(comp.body.data!.url);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    await download.body?.cancel();

    // Upload a PNG and verify Content-Disposition is NOT attachment (inline display preserved)
    const pngSha = createHash('sha256').update(VALID_PNG_A).digest('hex');
    const preImg = await h.json<{ mediaId: string; uploadUrl: string }>('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256: pngSha,
        mimeType: 'image/png',
        sizeBytes: VALID_PNG_A.byteLength,
        visibility: 'public',
      },
    });
    expect(preImg.status).toBe(200);
    expect((await h.req(preImg.body.data!.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      rawBody: VALID_PNG_A,
    })).status).toBe(200);
    const compImg = await h.json<{ url: string }>('/api/upload/complete', {
      cookie: ownerCookie,
      body: { mediaId: preImg.body.data!.mediaId },
    });
    expect(compImg.status).toBe(200);

    const imgDownload = await h.req(compImg.body.data!.url);
    expect(imgDownload.status).toBe(200);
    expect(imgDownload.headers.get('content-disposition')).toBeNull();
    await imgDownload.body?.cancel();
  });
});
