import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { POST_EXP_REWARD } from '../../shared/levels';
import { extractPlainExcerpt } from '../../shared/excerpt';
import type { DbClient, DbTransaction } from '../db/client';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { bumpUserExp } from '../db/queries/exp';
import { blocks, posts, publicationOutbox, users } from '../db/schema';
import { publicPostCondition } from '../db/queries/public-post';
import type { KvStore } from './cache-kv';
import { dispatchRuntimeWebhooks, notifyNewsletterSubscribers, type DeliveryProgress } from './extensions';
import type { MailSender } from './mailer';

export interface PublicationOptions {
  kv?: KvStore | null;
  mailSender?: MailSender;
  siteOrigin?: string;
  fetchFn?: typeof fetch;
  now?: Date;
}

// The caller has already applied the status change in this transaction.
// A non-null publishedAt survives edits, withdrawal and re-approval.
export async function recordFirstPublication(tx: DbTransaction, id: string, now: Date) {
  const [first] = await tx.update(posts)
    .set({ publishedAt: now, scheduledAt: null })
    .where(and(
      eq(posts.id, id), isNull(posts.parentId), isNull(posts.publishedAt),
      eq(posts.status, 'published'), eq(posts.isArchived, false), eq(posts.isDeleted, false),
    ))
    .returning({ authorId: posts.authorId, visibility: posts.visibility, poll: posts.pollJson, createdAt: posts.createdAt });
  if (!first) return null;
  if (first.poll) {
    const { durationMs, ...poll } = first.poll;
    // Older clients stored the selected duration as a deadline at creation.
    // Preserve valid absolute deadlines and rescue expired, never-opened polls.
    const deadline = poll.expiresAt ? Date.parse(poll.expiresAt) : NaN;
    const duration = durationMs ?? (deadline <= now.getTime() ? deadline - first.createdAt.getTime() : 0);
    if (duration > 0) {
      poll.expiresAt = new Date(now.getTime() + duration).toISOString();
      await tx.update(posts).set({ pollJson: poll }).where(eq(posts.id, id));
    }
  }
  const expAwarded = Boolean(await bumpUserExp(tx, first.authorId, POST_EXP_REWARD, { now }));
  await tx.insert(publicationOutbox).values({
    id, expAwarded, createdAt: now, availableAt: now,
    completedAt: first.visibility === 'public' ? null : now,
  });
  return { expAwarded };
}

// No network I/O in a database transaction. A lease survives process failure,
// and the attempt counter fences a delayed worker after another has taken over.
export async function deliverPublication(db: DbClient, id: string, opts: PublicationOptions) {
  const now = opts.now ?? new Date();
  const started = Date.now();
  const current = () => new Date(now.getTime() + Date.now() - started);
  const lease = () => new Date(current().getTime() + 5 * 60_000);
  const [job] = await db.update(publicationOutbox)
    .set({ availableAt: lease(), attempts: sql`${publicationOutbox.attempts} + 1` })
    .where(and(eq(publicationOutbox.id, id), isNull(publicationOutbox.completedAt), lte(publicationOutbox.availableAt, now)))
    .returning();
  if (!job) return;
  const owned = and(eq(publicationOutbox.id, id), eq(publicationOutbox.attempts, job.attempts), isNull(publicationOutbox.completedAt));
  const progress: DeliveryProgress = job.progress;
  const checkpoint = async () => {
    const renewed = await db.update(publicationOutbox).set({ progress, availableAt: lease() })
      .where(owned).returning({ id: publicationOutbox.id });
    if (!renewed.length) throw new Error('Publication lease lost');
  };

  try {
    const [post] = await db.select({
      slug: posts.slug, postKind: posts.postKind, title: posts.title, content: posts.content,
    }).from(posts).innerJoin(users, eq(users.id, posts.authorId)).leftJoin(blocks, eq(blocks.id, posts.blockId))
      .where(and(eq(posts.id, id), publicPostCondition(now))).limit(1);
    if (post) {
      const { config } = await getCachedSiteConfigRow(db, opts.kv);
      const siteOrigin = (opts.siteOrigin ?? '').replace(/\/+$/, '');
      const url = `${siteOrigin}/post/${post.slug || id}`;
      if (!progress.hooksDone) {
        await dispatchRuntimeWebhooks(db, 'post.published', {
          postId: id, postKind: post.postKind, slug: post.slug, title: post.title, url,
        }, { fetchFn: opts.fetchFn, delivery: progress });
        await checkpoint();
      }
      await notifyNewsletterSubscribers(db, opts.mailSender, {
        siteName: config.siteName, siteOrigin, postKind: post.postKind, postTitle: post.title, postUrl: url,
        excerpt: extractPlainExcerpt(post.content, 180), progress, checkpoint,
      });
      if (!progress.hooksDone || !progress.mailDone) throw new Error('Incomplete delivery');
    }
    await db.update(publicationOutbox).set({ completedAt: current(), progress: {} }).where(owned);
  } catch (err) {
    const delay = Math.min(3_600_000, 30_000 * (2 ** Math.min(7, job.attempts - 1)));
    const availableAt = new Date(current().getTime() + delay);
    console.warn('[publication] retry', { id, attempt: job.attempts, availableAt, error: String(err) });
    await db.update(publicationOutbox).set({ progress, availableAt }).where(owned);
  }
}

export async function retryPublications(db: DbClient, opts: PublicationOptions) {
  const now = opts.now ?? new Date();
  const jobs = await db.select({ id: publicationOutbox.id }).from(publicationOutbox)
    .where(and(isNull(publicationOutbox.completedAt), lte(publicationOutbox.availableAt, now)))
    .orderBy(asc(publicationOutbox.availableAt), asc(publicationOutbox.id)).limit(20);
  for (const { id } of jobs) await deliverPublication(db, id, opts);
}
