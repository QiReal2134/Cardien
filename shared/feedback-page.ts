// Only static page names may leave the feedback form or enter messages and audit records.
// Unknown routes are omitted, including those added by future plugins.
const pages = new Set([
  '/', '/articles', '/boards', '/saved', '/me', '/post', '/compose', '/tags',
  '/archives', '/series', '/page', '/privacy', '/guidelines', '/credits',
  '/messages', '/setup', '/admin', '/chat', '/game', '/toys',
  '/toys/transfer', '/toys/quiz', '/toys/christmas', '/toys/ama',
]);

export function feedbackPage(path?: string): string | undefined {
  if (!path?.startsWith('/') || path.startsWith('//')) return;
  const [root, section] = path.slice(1).split(/[/?#]/, 2);
  const page = root === 'toys' && section ? `/toys/${section}` : `/${root}`;
  return pages.has(page) ? page : undefined;
}
