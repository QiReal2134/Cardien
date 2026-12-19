import { readFileSync } from 'node:fs';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { marked } from 'marked';
import { isValidPostId, type SiteConfig } from '../../shared/constants';
import { escapeHtml as esc } from '../../shared/excerpt';
import { isPluginEnabled, type PluginFlags } from '../../shared/plugins';
import {
  boardPath, pageMetadata, postHeading, postText, publicAuthor, publicPages, siteDescription, type PublicPost,
} from '../../shared/seo';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { blocks, posts, users } from '../db/schema';
import { isNotEffectivelyBannedSql } from './ban-filter';
import type { AppDeps, AppHonoEnv } from './context';

function parseHttpOrigin(raw?: string): string | null {
  try {
    const url = new URL(raw || '');
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch { /* local development */ }
  return null;
}

function siteOrigin(configured?: string, requestUrl?: string) {
  return parseHttpOrigin(configured) ?? parseHttpOrigin(requestUrl) ?? 'http://localhost';
}

// The same guest-only predicate applies to HTML, discovery and the detail DTO.
// It must never inherit a logged-in visitor's privileges.
export function publicPostCondition(now: Date) {
  return and(
    isNull(posts.parentId), eq(posts.isDeleted, false), eq(posts.isArchived, false),
    eq(posts.status, 'published'), eq(posts.visibility, 'public'),
    or(isNull(posts.blockId), eq(blocks.isPrivate, false)),
    isNotEffectivelyBannedSql(now),
  )!;
}

async function readPublicPost(deps: AppDeps, id: string): Promise<PublicPost | undefined> {
  const [row] = await deps.db.select({
    id: posts.id, title: posts.title, content: posts.content,
    authorName: sql<string>`case when ${posts.isAnonymous} then '匿名用户' else ${users.name} end`,
    createdAt: posts.createdAt, updatedAt: posts.updatedAt,
  }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(and(eq(posts.id, id), publicPostCondition(new Date(deps.now?.() ?? Date.now()))))
    .limit(1);
  if (!row) return;
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

function publicBoards(deps: AppDeps, slug?: string) {
  return deps.db.select({
    name: blocks.name, description: blocks.description, slug: blocks.slug, isPrivate: blocks.isPrivate,
  }).from(blocks)
    .where(and(eq(blocks.isPrivate, false), slug ? eq(blocks.slug, slug) : undefined))
    .orderBy(blocks.sortOrder);
}

async function listHtml(deps: AppDeps, path: string, slug?: string, blog = false) {
  if (path === '/boards') {
    const rows = await publicBoards(deps);
    return `<ul>${rows.map(b =>
      `<li><a href="${esc(boardPath(b.slug))}">${esc(b.name)}</a> ${esc(b.description)}</li>`
    ).join('')}</ul>`;
  }
  if (path !== '/' && path !== '/articles') return '';
  const rows = await deps.db.select({
    id: posts.id, title: posts.title, content: sql<string>`left(${posts.content}, 160)`,
  }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(and(publicPostCondition(new Date(deps.now?.() ?? Date.now())), blog ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
      slug ? eq(blocks.slug, slug) : undefined))
    .orderBy(desc(posts.createdAt), desc(posts.id)).limit(20);
  const items = rows.filter(p => isValidPostId(p.id)).map(p =>
    `<li><a href="/post/${esc(p.id)}">${esc(postHeading(p))}</a></li>`);
  return items.length ? `<h2>${blog ? '最新文章' : '最新帖子'}</h2><ul>${items.join('')}</ul>` : '';
}

// Only checked-in documents are passed to marked. User content is always text.
const legalHtml = new Map<string, string>();
function legalPage(path: string) {
  const file = path === '/privacy' ? 'privacy-policy.md' : 'community-guidelines.md';
  if (!legalHtml.has(file)) {
    const markdown = readFileSync(new URL(`../../docs/${file}`, import.meta.url), 'utf8');
    legalHtml.set(file, marked.parse(markdown, { async: false, breaks: true }));
  }
  return legalHtml.get(file)!;
}

const CORE_APP_ROUTE = /^\/(?:saved|me|compose|messages|credits|setup|admin(?:\/[^/]+)?)$/;
const CHAT_APP_ROUTE = /^\/chat$/;
const TOYS_APP_ROUTE = /^\/toys\/(?:transfer|quiz|ama|christmas)(?:\/[^/]+)?$/;
const SITEMAP_CACHE_TTL_MS = 60_000;

export function createSeoRoutes(deps: AppDeps, template?: string) {
  const { db, kv } = deps;
  const configuredOrigin = parseHttpOrigin(deps.env.SITE_ORIGIN) ?? undefined;
  const discoveryHeaders = { 'Cache-Control': 'public, max-age=3600' };
  const sitemapCache = new Map<string, { xml: string; expiresAt: number }>();
  const app = new Hono<AppHonoEnv>()
    .get('/robots.txt', c => {
      const origin = siteOrigin(configuredOrigin, c.req.url);
      return c.text(
        `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${origin}/sitemap.xml\n`,
        200, discoveryHeaders,
      );
    })
    .get('/llms.txt', async c => {
      const origin = siteOrigin(configuredOrigin, c.req.url);
      const { config, initialized } = await getCachedSiteConfigRow(db, kv);
      const pages = publicPages(config, initialized ? config.loginWall : 'none');
      const links = pages.map(p => `- [${p.title}](${origin}${p.path}): ${p.description}`);
      return c.text(`# ${config.siteName}\n\n> ${siteDescription(config)}\n\n## 公开页面\n\n${links.join('\n')}\n`,
        200, discoveryHeaders);
    })
    .get('/sitemap.xml', async c => {
      const origin = siteOrigin(configuredOrigin, c.req.url);
      const { config, initialized } = await getCachedSiteConfigRow(db, kv);
      const wall = initialized ? config.loginWall : 'none';
      const nowMs = deps.now?.() ?? Date.now();
      const cacheKey = `${origin}|${config.siteMode}|${wall}|${initialized ? 1 : 0}|${JSON.stringify(config.plugins)}`;
      const cached = sitemapCache.get(cacheKey);
      if (cached && cached.expiresAt > nowMs) {
        return c.body(cached.xml, 200, { ...discoveryHeaders, 'Content-Type': 'application/xml; charset=utf-8' });
      }
      const pages = publicPages(config, wall);
      const nodes = pages.map(p => `<url><loc>${esc(origin + p.path)}</loc></url>`);
      if (initialized && config.loginWall === 'none') {
        for (const board of config.siteMode === 'blog' ? [] : await publicBoards(deps)) {
          if (board.slug !== 'all') nodes.push(`<url><loc>${esc(origin + boardPath(board.slug))}</loc></url>`);
        }
        const rows = await db.select({ id: posts.id, updatedAt: posts.updatedAt })
          .from(posts)
          .innerJoin(users, eq(users.id, posts.authorId))
          .leftJoin(blocks, eq(blocks.id, posts.blockId))
          .where(and(publicPostCondition(new Date(nowMs)),
            config.siteMode === 'blog' ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined))
          .orderBy(desc(posts.createdAt), desc(posts.id))
          .limit(50_000 - nodes.length);
        for (const p of rows) {
          if (!isValidPostId(p.id)) continue;
          nodes.push(`<url><loc>${esc(origin)}/post/${esc(p.id)}</loc><lastmod>${p.updatedAt.toISOString()}</lastmod></url>`);
        }
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${nodes.join('\n')}\n</urlset>\n`;
      if (sitemapCache.size >= 16) sitemapCache.clear();
      sitemapCache.set(cacheKey, { xml, expiresAt: nowMs + SITEMAP_CACHE_TTL_MS });
      return c.body(xml, 200, { ...discoveryHeaders, 'Content-Type': 'application/xml; charset=utf-8' });
    });

  if (!template) return app;
  if (!template.includes('<!--seo-head-->') || !template.includes('<!--seo-body-->')) {
    throw new Error('请同步更新 web/dist/index.html 与服务端版本');
  }
  return app.get('*', async (c, next) => {
    if (c.req.path.startsWith('/api/') || c.req.path === '/api') return next();
    const request = new URL(c.req.url);
    const origin = siteOrigin(configuredOrigin, c.req.url);
    const url = new URL(origin);
    url.pathname = request.pathname;
    url.search = request.search;
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const { config, initialized } = await getCachedSiteConfigRow(db, kv);
    const site: SiteConfig & { plugins?: Partial<PluginFlags> } = initialized
      ? config
      : { ...config, loginWall: 'none' as const };
    const open = initialized && site.loginWall === 'none';
    if (site.siteMode === 'blog' && (path === '/boards' || path === '/articles')) {
      const query = url.searchParams.get('q');
      c.header('Cache-Control', 'private, no-store');
      return c.redirect(query ? '/?q=' + encodeURIComponent(query) : '/', 302);
    }
    const id = path.match(/^\/post\/([1-9]\d{0,23})$/)?.[1];
    const post = open && id ? await readPublicPost(deps, id) : undefined;
    const slug = url.searchParams.get('block');
    const board = open && path === '/articles' && slug ? (await publicBoards(deps, slug))[0] : undefined;
    const routes = publicPages(site, 'none');
    const route = routes.find(p => p.path === path);
    const meta = pageMetadata(site, url, post, route?.title || (id ? '帖子详情' : ''), board);
    const legal = path === '/privacy' || path === '/guidelines';
    const knownAppRoute =
      CORE_APP_ROUTE.test(path) ||
      (isPluginEnabled(site, 'chat') && CHAT_APP_ROUTE.test(path)) ||
      (isPluginEnabled(site, 'toys') && TOYS_APP_ROUTE.test(path));
    const known = Boolean(route || knownAppRoute || id);
    let body = '';
    if (legal) {
      body = legalPage(path);
    } else if (post) {
      body = `<article><h1>${esc(meta.heading)}</h1><p>${esc(publicAuthor(post))} · <time datetime="${post.createdAt}">${post.createdAt.slice(0, 10)}</time></p><p>${esc(postText(post))}</p></article>`;
    } else if (meta.indexable) {
      body = `<h1>${esc(meta.heading)}</h1><p>${esc(meta.description)}</p>`;
      if (open) body += await listHtml(deps, path, board?.slug, site.siteMode === 'blog');
    }
    if (body) {
      // Registration documents remain readable from the login wall, but are
      // not advertised as indexable community pages in hard mode.
      const navigation = site.loginWall === 'hard'
        ? routes.filter(p => ['/', '/privacy', '/guidelines'].includes(p.path)) : meta.pages;
      const links = navigation.filter(p => p.path !== path)
        .map(p => `<a href="${p.path}">${esc(p.title)}</a>`);
      if (links.length) body += `<nav>${links.join(' · ')}</nav>`;
    }
    const head = `<title>${esc(meta.title)}</title><meta name="site-origin" content="${esc(origin)}">${meta.tags}`;
    // One pass: no user string can be interpreted as a replacement token or template marker.
    const html = template.replace(/<!--seo-(head|body)-->[\s\S]*?<!--\/seo-\1-->/g,
      (_, slot) => slot === 'head' ? head : body);
    c.header('Cache-Control', 'private, no-store');
    if (!meta.indexable) c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.html(html, known ? 200 : 404);
  });
}
