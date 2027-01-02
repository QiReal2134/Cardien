export const POST_KINDS = ['moment', 'article'] as const;
export type PostKind = (typeof POST_KINDS)[number];

export const POST_KIND_LABELS: Record<PostKind, string> = {
  moment: '说说',
  article: '长文',
};
