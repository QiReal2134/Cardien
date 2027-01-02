import type { LoginWallMode, PostCustomSeo, SiteConfig } from './constants';
import type { PostKind } from './post-kind';
import { escapeHtml, extractPlainExcerpt } from './excerpt';
import { isPluginEnabled, type PluginFlags } from './plugins';

type Brand = Pick<SiteConfig, 'siteName' | 'siteIntro'>;
type SeoSite = Brand & { plugins?: Partial<PluginFlags> };

export interface PublicPost {
  id: string;
  postKind?: PostKind;
  slug?: string | null;
  seriesName?: string | null;
  tags?: Array<{ slug: string; name: string }>;
  customSeo?: PostCustomSeo | null;
  title?: string | null;
  content: string;
  authorName?: string | null;
  isAnonymous?: boolean;
  publishedAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface PublicBoard {
  slug: string;
  name: string;
  description?: string | null;
  isPrivate: boolean;
}

export function boardPath(slug: string) {
  return '/articles?block=' + encodeURIComponent(slug);
}

export function siteDescription(site: Brand): string {
  return site.siteIntro.trim() || `${site.siteName} · 校园墙`;
}

// These are the only static routes eligible for discovery. A soft wall allows
// individual shares, not a browsable index of the community's post history.
export function publicPages(site: SeoSite, wall: LoginWallMode) {
  const pages = [{ path: '/', title: site.siteName, description: siteDescription(site) }];
  if (wall === 'hard') return pages;
  if (wall === 'none') {
    pages.push(
      { path: '/articles', title: '全部帖子', description: `${site.siteName}的说说、长文与热门讨论。` },
      { path: '/boards', title: '板块', description: `${site.siteName}的公开板块、板块简介与帖子数量。` },
      { path: '/tags', title: '标签', description: `${site.siteName}的话题标签索引。` },
      { path: '/archives', title: '归档', description: `${site.siteName}的时间归档目录。` },
      { path: '/series', title: '专题', description: `${site.siteName}的系列专题合集。` },
    );
  }
  if (isPluginEnabled(site, 'toys')) {
    pages.push({ path: '/toys', title: '小工具', description: '文件快传、默契考验与匿名提问箱。' });
  }
  if (isPluginEnabled(site, 'game')) {
    pages.push({ path: '/game', title: '游戏', description: '平台跳跃游戏，支持单人闯关、本地双人和在线双人竞速。' });
  }
  pages.push(
    { path: '/privacy', title: '隐私政策', description: '个人信息的收集、使用与保护，匿名功能、账号权利及未成年人保护。' },
    { path: '/guidelines', title: '社区规则', description: '社区发帖、评论、匿名发布、互动与举报申诉规则。' },
  );
  return pages;
}

export function sanitizeCanonicalUrl(raw?: string | null): string | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 500 || /[\x00-\x1f\x7f\s\\]/.test(s)) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    return null;
  }
  return null;
}

export function postHeading(post: Pick<PublicPost, 'title' | 'content'>) {
  return post.title?.trim() || extractPlainExcerpt(post.content, 42) || '无标题';
}

export function pageMetadata(
  site: SeoSite & { loginWall: LoginWallMode },
  url: URL,
  post?: PublicPost,
  fallbackTitle = '',
  board?: PublicBoard,
  extra?: { customPage?: { slug: string; title: string; summary?: string }; tag?: { slug: string; name: string; description?: string } },
) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const pages = publicPages(site, site.loginWall);
  const entry = pages.find(p => p.path === path);
  const postMatchesPath = Boolean(post && (path === `/post/${post.id}` || (post.slug && path === `/post/${post.slug}`)));
  const detail = site.loginWall === 'none' && postMatchesPath ? post : undefined;
  const customPage = site.loginWall === 'none' && extra?.customPage && path === `/page/${extra.customPage.slug}` ? extra.customPage : undefined;
  const tagPage = site.loginWall === 'none' && extra?.tag && path === `/tags/${extra.tag.slug}` ? extra.tag : undefined;
  const topic = site.loginWall === 'none' && path === '/articles' && board?.isPrivate === false &&
    board.slug !== 'all' && url.searchParams.getAll('block').length === 1 &&
    url.searchParams.get('block') === board.slug ? board : undefined;
  const filtered = (path === '/' || path === '/articles') &&
    (url.searchParams.has('q') || url.searchParams.has('postKind') || (url.searchParams.has('block') && !topic));
  const indexable = !filtered && Boolean(entry || detail || customPage || tagPage);
  const heading = detail
    ? (detail.customSeo?.metaTitle?.trim() || postHeading(detail))
    : customPage?.title || (tagPage ? `#${tagPage.name}` : '') || topic?.name || entry?.title || fallbackTitle || site.siteName;
  const title = heading === site.siteName ? heading : `${heading} · ${site.siteName}`;
  const description = detail
    ? (detail.customSeo?.metaDescription?.trim() || postExcerpt(detail, 150) || heading)
    : customPage ? (customPage.summary || customPage.title)
    : tagPage ? (tagPage.description || `${site.siteName}标签「${tagPage.name}」下的公开内容。`)
    : topic ? topic.description || `${site.siteName}「${topic.name}」板块的最新帖子。`
    : entry?.description || siteDescription(site);
  const origin = url.origin;
  const safeCustomCanonical = sanitizeCanonicalUrl(detail?.customSeo?.canonicalUrl);
  const canonical =
    safeCustomCanonical ??
    origin + (topic ? boardPath(topic.slug) : detail ? `/post/${detail.slug || detail.id}` : path);
  const image = origin + '/icon-512.png';
  const tags: string[] = [];
  function meta(key: string, value: string) {
    const attr = key.startsWith('og:') || key.startsWith('article:') ? 'property' : 'name';
    tags.push(`<meta data-seo ${attr}="${key}" content="${escapeHtml(value)}">`);
  }
  if (site.loginWall === 'none') {
    tags.push(`<link data-seo rel="alternate" type="application/rss+xml" title="${escapeHtml(site.siteName)} RSS" href="${escapeHtml(origin)}/rss.xml">`);
  }
  meta('robots', indexable ? 'index, follow, max-image-preview:large' : 'noindex, nofollow');
  if (indexable) {
    tags.push(`<link data-seo rel="canonical" href="${escapeHtml(canonical)}">`);
    meta('description', description);
    if (detail?.customSeo?.keywords) {
      meta('keywords', detail.customSeo.keywords);
    } else if (detail?.tags?.length) {
      meta('keywords', detail.tags.map(t => t.name).join(', '));
    }
    meta('og:type', detail ? 'article' : 'website');
    meta('og:locale', 'zh_CN');
    meta('og:site_name', site.siteName);
    meta('og:url', canonical);
    meta('twitter:card', 'summary');
    for (const prefix of ['og', 'twitter']) {
      meta(prefix + ':title', title);
      meta(prefix + ':description', description);
      meta(prefix + ':image', image);
      meta(prefix + ':image:alt', site.siteName);
    }

    const siteId = origin + '/#website';
    const pageId = canonical + '#page';
    const website = {
      '@type': 'WebSite', '@id': siteId, url: origin + '/', name: site.siteName,
      description: siteDescription(site), inLanguage: 'zh-CN', image,
    };
    const page = {
      '@type': path === '/articles' || path === '/boards' ? 'CollectionPage' : 'WebPage',
      '@id': pageId, url: canonical, name: title, description, inLanguage: 'zh-CN',
      isPartOf: { '@id': siteId },
      ...(path !== '/' && { breadcrumb: { '@id': canonical + '#breadcrumb' } }),
      ...(detail && { mainEntity: { '@id': canonical + '#post' } }),
    };
    const graph: object[] = [website, page];
    if (path !== '/') {
      const links = [{ name: site.siteName, item: origin + '/' }];
      if (detail) links.push({ name: '全部帖子', item: origin + '/articles' });
      if (topic) links.push({ name: '板块', item: origin + '/boards' });
      links.push({ name: heading, item: canonical });
      graph.push({
        '@type': 'BreadcrumbList', '@id': canonical + '#breadcrumb',
        itemListElement: links.map((link, i) => ({ '@type': 'ListItem', position: i + 1, ...link })),
      });
    }
    if (detail) {
      meta('article:published_time', detail.publishedAt ?? detail.createdAt);
      if (detail.updatedAt) meta('article:modified_time', detail.updatedAt);
      graph.push({
        '@type': 'DiscussionForumPosting', '@id': canonical + '#post', url: canonical,
        mainEntityOfPage: { '@id': pageId }, headline: heading, inLanguage: 'zh-CN',
        author: { '@type': 'Person', name: publicAuthor(detail) },
        datePublished: detail.publishedAt ?? detail.createdAt, dateModified: detail.updatedAt,
        text: postText(detail),
      });
    }
    const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
    tags.push(`<script data-seo type="application/ld+json">${json}</script>`);
  }
  return { title, heading, description, indexable, pages, tags: tags.join('\n') };
}

export function publicAuthor(post: PublicPost) {
  return post.isAnonymous ? '匿名用户' : post.authorName || '用户';
}

export function postExcerpt(post: Pick<PublicPost, 'postKind' | 'content'>, limit: number) {
  if (post.postKind !== 'moment') return extractPlainExcerpt(post.content, limit);
  const text = post.content.trim().replace(/\s+/g, ' ');
  if (text.length <= limit) return text;
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : text;
}

export function postText(post: PublicPost) {
  return postExcerpt(post, Infinity) || postHeading(post);
}
