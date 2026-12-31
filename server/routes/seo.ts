import { readFileSync } from 'node:fs';
import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { marked } from 'marked';
import { isValidPostId, type SiteConfig } from '../../shared/constants';
import { escapeHtml as esc, extractPlainExcerpt } from '../../shared/excerpt';
import { isPluginEnabled, type PluginFlags } from '../../shared/plugins';
import {
  boardPath,
  pageMetadata,
  postHeading,
  publicAuthor,
  publicPages,
  siteDescription,
  type PublicPost,
} from '../../shared/seo';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { publicPostCondition, publicationTime } from '../db/queries/public-post';
import { blocks, customPages, posts, postTags, tags, users } from '../db/schema';
import { loadPostTagsMap } from '../services/blog-helpers';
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

function sanitizeServerUrl(raw: string, isMedia = false): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/[\x00-\x1f\x7f\s\\]/.test(s)) return null;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {
    return null;
  }
  return isMedia ? null : null;
}

/**
 * Server-side safe Markdown -> HTML renderer for full SSR without jsdom overhead.
 * Strips script/iframe/svg/math/style/form/event-handlers and unsafe URLs.
 */
export function renderServerSafeMarkdown(markdown: string): string {
  const src = String(markdown || '');
  if (!src.trim()) return '';
  let html = marked.parse(src, { async: false, breaks: true, gfm: true }) as string;

  // Strip dangerous container tags with their bodies
  html = html.replace(/<(script|style|iframe|object|embed|svg|math|form|textarea|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Strip any remaining opening/closing forbidden tags
  html = html.replace(/<\/?(?:script|style|iframe|object|embed|svg|math|form|meta|link|base|textarea|button)\b[^>]*\/?>/gi, '');
  // Strip inline event handlers (on*)
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Strip style attributes
  html = html.replace(/\s+style\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Neutralize img tags unless src is strictly http(s):// or /relative
  html = html.replace(/<img\b([^>]*)>/gi, (_m, attrs: string) => {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawSrc = srcMatch ? (srcMatch[1] || srcMatch[2] || srcMatch[3] || '') : '';
    const safeSrc = sanitizeServerUrl(rawSrc, true);
    if (!safeSrc) return '';
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const alt = altMatch ? esc(altMatch[1] || altMatch[2] || '') : '';
    return `<img src="${esc(safeSrc)}" alt="${alt}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
  });
  // Sanitize anchor hrefs
  html = html.replace(/<a\b([^>]*)>/gi, (m, attrs: string) => {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (!hrefMatch) return m;
    const rawHref = hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '';
    const safeHref = sanitizeServerUrl(rawHref, false);
    if (!safeHref) return '<a>';
    const ext = /^https?:\/\//i.test(safeHref) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${esc(safeHref)}"${ext}>`;
  });
  return html;
}

export { publicPostCondition };

async function readPublicPost(deps: AppDeps, idOrSlug: string): Promise<PublicPost | undefined> {
  const clean = idOrSlug.trim();
  const byId = isValidPostId(clean);
  const [row] = await deps.db.select({
    id: posts.id,
    slug: posts.slug,
    seriesName: posts.seriesName,
    customSeo: posts.customSeo,
    title: posts.title,
    content: posts.content,
    isAnonymous: posts.isAnonymous,
    authorName: sql<string>`case when ${posts.isAnonymous} then '匿名用户' else ${users.name} end`,
    publishedAt: posts.publishedAt,
    createdAt: posts.createdAt,
    updatedAt: posts.updatedAt,
  }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(and(byId ? eq(posts.id, clean) : eq(posts.slug, clean.toLowerCase()), publicPostCondition(new Date(deps.now?.() ?? Date.now()))))
    .limit(1);
  if (!row) return;
  const tagMap = await loadPostTagsMap(deps.db, [row.id]);
  return {
    ...row,
    tags: (tagMap.get(row.id) ?? []).map(t => ({ slug: t.slug, name: t.name })),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function readPublicCommentsForSsr(deps: AppDeps, postId: string) {
  const now = new Date(deps.now?.() ?? Date.now());
  return deps.db.select({
    id: posts.id,
    content: posts.content,
    authorName: sql<string>`case when ${posts.isAnonymous} then '匿名用户' else ${users.name} end`,
    createdAt: posts.createdAt,
  }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .where(and(
      eq(posts.parentId, postId),
      eq(posts.isDeleted, false),
      eq(posts.isArchived, false),
      eq(posts.status, 'published'),
      isNotEffectivelyBannedSql(now),
    ))
    .orderBy(asc(posts.createdAt), asc(posts.id))
    .limit(50);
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
  if (path === '/tags') {
    const rows = await deps.db.select({ slug: tags.slug, name: tags.name, postCount: tags.postCount })
      .from(tags).orderBy(desc(tags.postCount), asc(tags.name)).limit(100);
    return rows.length
      ? `<ul>${rows.map(t => `<li><a href="/tags/${esc(encodeURIComponent(t.slug))}">#${esc(t.name)}</a> (${t.postCount})</li>`).join('')}</ul>`
      : '';
  }
  if (path === '/series') {
    const rows = await deps.db.selectDistinct({ seriesName: posts.seriesName })
      .from(posts)
      .innerJoin(users, eq(users.id, posts.authorId))
      .leftJoin(blocks, eq(blocks.id, posts.blockId))
      .where(and(
        publicPostCondition(new Date(deps.now?.() ?? Date.now())),
        blog ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
        isNotNull(posts.seriesName),
      ))
      .limit(50);
    return rows.length
      ? `<ul>${rows.filter(r => r.seriesName).map(r => `<li><a href="/series?name=${esc(encodeURIComponent(r.seriesName!))}">${esc(r.seriesName!)}</a></li>`).join('')}</ul>`
      : '';
  }
  if (path !== '/' && path !== '/articles' && path !== '/archives') return '';
  const rows = await deps.db.select({
    id: posts.id, slug: posts.slug, title: posts.title, content: sql<string>`left(${posts.content}, 160)`, publishedAt: posts.publishedAt, createdAt: posts.createdAt,
  }).from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(and(publicPostCondition(new Date(deps.now?.() ?? Date.now())), blog ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
      slug ? eq(blocks.slug, slug) : undefined))
    .orderBy(desc(publicationTime), desc(posts.id)).limit(path === '/archives' ? 50 : 20);
  const items = rows.filter(p => isValidPostId(p.id)).map(p =>
    `<li><a href="/post/${esc(p.slug || p.id)}">${esc(postHeading(p))}</a> <time>${(p.publishedAt ?? p.createdAt).toISOString().slice(0, 10)}</time></li>`);
  return items.length ? `<h2>${blog ? '最新文章' : '最新帖子'}</h2><ul>${items.join('')}</ul>` : '';
}

// Only checked-in documents are passed to marked. User content is always sanitized.
const legalHtml = new Map<string, string>();
function legalPage(path: string) {
  const file = path === '/privacy' ? 'privacy-policy.md' : 'community-guidelines.md';
  if (!legalHtml.has(file)) {
    const markdown = readFileSync(new URL(`../../docs/${file}`, import.meta.url), 'utf8');
    legalHtml.set(file, marked.parse(markdown, { async: false, breaks: true }) as string);
  }
  return legalHtml.get(file)!;
}

const CORE_APP_ROUTE = /^\/(?:saved|me|compose|messages|credits|setup|tags|archives|series|admin(?:\/[^/]+)?)$/;
const CHAT_APP_ROUTE = /^\/chat$/;
const TOYS_APP_ROUTE = /^\/toys\/(?:transfer|quiz|ama|christmas)(?:\/[^/]+)?$/;
const SITEMAP_CACHE_TTL_MS = 60_000;

export function createSeoRoutes(deps: AppDeps, template?: string) {
  const { db, kv } = deps;
  const configuredOrigin = parseHttpOrigin(deps.env.SITE_ORIGIN) ?? undefined;
  const discoveryHeaders = { 'Cache-Control': 'public, max-age=3600' };
  const sitemapCache = new Map<string, { xml: string; expiresAt: number }>();

  async function loadFeedPosts(config: SiteConfig, nowMs: number) {
    return db.select({
      id: posts.id,
      slug: posts.slug,
      title: posts.title,
      content: posts.content,
      authorName: sql<string>`case when ${posts.isAnonymous} then '匿名用户' else ${users.name} end`,
      publishedAt: posts.publishedAt,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
    }).from(posts)
      .innerJoin(users, eq(users.id, posts.authorId))
      .leftJoin(blocks, eq(blocks.id, posts.blockId))
      .where(and(
        publicPostCondition(new Date(nowMs)),
        config.siteMode === 'blog' ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
      ))
      .orderBy(desc(publicationTime), desc(posts.id))
      .limit(30);
  }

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
    .get('/rss.xml', async c => {
      const origin = siteOrigin(configuredOrigin, c.req.url);
      const { config, initialized } = await getCachedSiteConfigRow(db, kv);
      const nowMs = deps.now?.() ?? Date.now();
      const rows = initialized && config.loginWall === 'none' ? await loadFeedPosts(config, nowMs) : [];
      const itemsXml = rows.map((p) => {
        const link = `${origin}/post/${esc(p.slug || p.id)}`;
        const pubDate = (p.publishedAt ?? p.createdAt).toUTCString();
        const descText = extractPlainExcerpt(p.content, 240);
        const fullHtml = renderServerSafeMarkdown(p.content).replace(/]]>/g, ']]]]><![CDATA[>');
        return `<item>
<title>${esc(postHeading(p))}</title>
<link>${link}</link>
<guid isPermaLink="true">${link}</guid>
<pubDate>${pubDate}</pubDate>
<author>${esc(p.authorName || '用户')}</author>
<description>${esc(descText)}</description>
<content:encoded><![CDATA[${fullHtml}]]></content:encoded>
</item>`;
      }).join('\n');

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${esc(config.siteName)}</title>
<link>${esc(origin)}/</link>
<description>${esc(siteDescription(config))}</description>
<language>zh-CN</language>
<atom:link href="${esc(origin)}/rss.xml" rel="self" type="application/rss+xml"/>
${itemsXml}
</channel>
</rss>\n`;
      return c.body(xml, 200, { 'Cache-Control': 'public, max-age=1800', 'Content-Type': 'application/rss+xml; charset=utf-8' });
    })
    .get('/feed.xml', c => c.redirect('/rss.xml', 301))
    .get('/atom.xml', async c => {
      const origin = siteOrigin(configuredOrigin, c.req.url);
      const { config, initialized } = await getCachedSiteConfigRow(db, kv);
      const nowMs = deps.now?.() ?? Date.now();
      const rows = initialized && config.loginWall === 'none' ? await loadFeedPosts(config, nowMs) : [];
      const entriesXml = rows.map((p) => {
        const link = `${origin}/post/${esc(p.slug || p.id)}`;
        const updated = (p.updatedAt ?? p.createdAt).toISOString();
        const published = (p.publishedAt ?? p.createdAt).toISOString();
        const summary = extractPlainExcerpt(p.content, 240);
        const fullHtml = renderServerSafeMarkdown(p.content);
        return `<entry>
<id>${link}</id>
<title>${esc(postHeading(p))}</title>
<link href="${link}"/>
<published>${published}</published>
<updated>${updated}</updated>
<author><name>${esc(p.authorName || '用户')}</name></author>
<summary>${esc(summary)}</summary>
<content type="html">${esc(fullHtml)}</content>
</entry>`;
      }).join('\n');

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<id>${esc(origin)}/</id>
<title>${esc(config.siteName)}</title>
<subtitle>${esc(siteDescription(config))}</subtitle>
<link href="${esc(origin)}/atom.xml" rel="self"/>
<link href="${esc(origin)}/"/>
<updated>${new Date(nowMs).toISOString()}</updated>
${entriesXml}
</feed>\n`;
      return c.body(xml, 200, { 'Cache-Control': 'public, max-age=1800', 'Content-Type': 'application/atom+xml; charset=utf-8' });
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
        const [tagRows, customPageRows, postRows] = await Promise.all([
          db.select({ slug: tags.slug }).from(tags).where(sql`${tags.postCount} > 0`).limit(500),
          db.select({ slug: customPages.slug, updatedAt: customPages.updatedAt }).from(customPages).where(eq(customPages.isPublished, true)).limit(200),
          db.select({ id: posts.id, slug: posts.slug, updatedAt: posts.updatedAt })
            .from(posts)
            .innerJoin(users, eq(users.id, posts.authorId))
            .leftJoin(blocks, eq(blocks.id, posts.blockId))
            .where(and(publicPostCondition(new Date(nowMs)),
              config.siteMode === 'blog' ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined))
            .orderBy(desc(publicationTime), desc(posts.id))
            .limit(45_000),
        ]);
        for (const t of tagRows) {
          nodes.push(`<url><loc>${esc(origin)}/tags/${esc(encodeURIComponent(t.slug))}</loc></url>`);
        }
        for (const cp of customPageRows) {
          nodes.push(`<url><loc>${esc(origin)}/page/${esc(encodeURIComponent(cp.slug))}</loc><lastmod>${cp.updatedAt.toISOString()}</lastmod></url>`);
        }
        for (const p of postRows) {
          if (!isValidPostId(p.id)) continue;
          nodes.push(`<url><loc>${esc(origin)}/post/${esc(p.slug || p.id)}</loc><lastmod>${p.updatedAt.toISOString()}</lastmod></url>`);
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

    const postMatch = path.match(/^\/post\/([a-z0-9_-]{1,120})$/i);
    const idOrSlug = postMatch?.[1];
    const post = open && idOrSlug ? await readPublicPost(deps, idOrSlug) : undefined;

    const tagMatch = path.match(/^\/tags\/([^/]+)$/);
    const tagSlugParam = tagMatch ? decodeURIComponent(tagMatch[1]!).toLowerCase() : undefined;
    const tagObj = open && tagSlugParam
      ? (await db.select({ slug: tags.slug, name: tags.name, description: tags.description }).from(tags).where(eq(tags.slug, tagSlugParam)).limit(1))[0]
      : undefined;

    const pageMatch = path.match(/^\/page\/([a-z0-9-]+)$/i);
    const customPageSlug = pageMatch?.[1]?.toLowerCase();
    const customPageObj = open && customPageSlug
      ? (await db.select({ slug: customPages.slug, title: customPages.title, summary: customPages.summary, content: customPages.content })
          .from(customPages).where(and(eq(customPages.slug, customPageSlug), eq(customPages.isPublished, true))).limit(1))[0]
      : undefined;

    const slug = url.searchParams.get('block');
    const board = open && path === '/articles' && slug ? (await publicBoards(deps, slug))[0] : undefined;
    const routes = publicPages(site, 'none');
    const route = routes.find(p => p.path === path);
    const meta = pageMetadata(site, url, post, route?.title || (idOrSlug ? '帖子详情' : ''), board, {
      customPage: customPageObj,
      tag: tagObj,
    });
    const legal = path === '/privacy' || path === '/guidelines';
    const knownAppRoute =
      CORE_APP_ROUTE.test(path) ||
      Boolean(tagMatch) ||
      Boolean(customPageObj) ||
      (path === '/invites' && isPluginEnabled(site, 'invites')) ||
      (isPluginEnabled(site, 'chat') && CHAT_APP_ROUTE.test(path)) ||
      (isPluginEnabled(site, 'toys') && TOYS_APP_ROUTE.test(path));
    const known = Boolean(route || knownAppRoute || idOrSlug);

    let body = '';
    if (legal) {
      body = legalPage(path);
    } else if (customPageObj) {
      body = `<article><h1>${esc(customPageObj.title)}</h1><div class="ssr-prose">${renderServerSafeMarkdown(customPageObj.content)}</div></article>`;
    } else if (post) {
      const ssrComments = await readPublicCommentsForSsr(deps, post.id);
      const renderedContent = renderServerSafeMarkdown(post.content);
      const tagLinks = post.tags?.length
        ? `<p>${post.tags.map(t => `<a href="/tags/${esc(encodeURIComponent(t.slug))}">#${esc(t.name)}</a>`).join(' ')}</p>`
        : '';
      const commentsHtml = ssrComments.length
        ? `<section aria-label="评论列表"><h2>评论 (${ssrComments.length})</h2><ul>${ssrComments.map(cm => `<li><strong>${esc(cm.authorName)}</strong>: ${renderServerSafeMarkdown(cm.content)}</li>`).join('')}</ul></section>`
        : '';
      body = `<article><h1>${esc(meta.heading)}</h1><p>${esc(publicAuthor(post))} · <time datetime="${post.publishedAt ?? post.createdAt}">${(post.publishedAt ?? post.createdAt).slice(0, 10)}</time></p>${tagLinks}<div class="ssr-prose">${renderedContent}</div>${commentsHtml}</article>`;
    } else if (tagObj) {
      const tagPostRows = await db.select({ id: posts.id, slug: posts.slug, title: posts.title, content: sql<string>`left(${posts.content}, 120)` })
        .from(posts)
        .innerJoin(postTags, eq(postTags.postId, posts.id))
        .innerJoin(tags, eq(tags.id, postTags.tagId))
        .innerJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(tags.slug, tagObj.slug), publicPostCondition(new Date(deps.now?.() ?? Date.now()))))
        .orderBy(desc(publicationTime))
        .limit(30);
      body = `<h1>#${esc(tagObj.name)}</h1><p>${esc(tagObj.description)}</p><ul>${tagPostRows.map(p => `<li><a href="/post/${esc(p.slug || p.id)}">${esc(postHeading(p))}</a></li>`).join('')}</ul>`;
    } else if (meta.indexable) {
      body = `<h1>${esc(meta.heading)}</h1><p>${esc(meta.description)}</p>`;
      if (open) body += await listHtml(deps, path, board?.slug, site.siteMode === 'blog');
    }

    if (body) {
      const navigation = site.loginWall === 'hard'
        ? routes.filter(p => ['/', '/privacy', '/guidelines'].includes(p.path)) : meta.pages;
      const links = navigation.filter(p => p.path !== path)
        .map(p => `<a href="${p.path}">${esc(p.title)}</a>`);
      if (links.length) body += `<nav>${links.join(' · ')}</nav>`;
    }
    const head = `<title>${esc(meta.title)}</title><meta name="site-origin" content="${esc(origin)}">${meta.tags}`;
    const html = template.replace(/<!--seo-(head|body)-->[\s\S]*?<!--\/seo-\1-->/g,
      (_, slot) => slot === 'head' ? head : body);
    c.header('Cache-Control', 'private, no-store');
    if (!meta.indexable) c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.html(html, known ? 200 : 404);
  });
}
