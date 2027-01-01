import {
  ATTACHMENT_VERIFY_TIMEOUT_MS,
  DEFAULT_CHAT_ROOM_ID,
  ERROR_CODE_MESSAGES,
  type ChatRoomId,
  type ErrorCode,
  type FeedbackCategory,
  type ForbiddenWordAction,
  type ForbiddenWordCategory,
  type MediaVisibility,
  type PostStatus,
  type PostVisibility,
  type RegistrationMode,
  type ReportReasonCode,
  type ReportTargetType,
  type SetupPreset,
  type SiteConfig,
  type SiteTheme,
} from '@shared/constants';
import type { PluginFlags } from '@shared/plugins';
import type { AdminCapKey, UserRole } from '@shared/permissions';
import type { CustomTitleBadge } from '@shared/levels';

export type { PluginFlags, RegistrationMode, SetupPreset };

export type SiteConfigUpdatePayload = Partial<Omit<SiteConfig, 'plugins'>> & {
  plugins?: Partial<PluginFlags>;
};

export interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;
  readonly details?: unknown;

  constructor(
    message: string,
    opts: { status: number; code?: string; retryAfterSec?: number; details?: unknown }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status;
    this.code = opts.code || 'INTERNAL_ERROR';
    this.retryAfterSec = opts.retryAfterSec;
    this.details = opts.details;
  }
}

export interface SessionUser {
  id: string;
  name: string;
  username?: string | null;
  phone?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  emailNotifyReply?: boolean;
  role: UserRole;
  permissions: string;
  exp: number;
  level: number;
  nameColor?: string | null;
  avatarUrl?: string | null;
  specialTitle?: string | null;
  /** 管理员授予的自定义称号（名称 + 颜色） */
  customTitles?: CustomTitleBadge[];
  usernameChangedAt?: string | null;
  isVerified?: boolean;
  isBanned?: boolean;
  bannedUntil?: string | null;
  checkedInToday?: boolean;
  lastCheckinDate?: string | null;
  checkinStreak?: number;
  totalCheckins?: number;
  todayLuck?: number | null;
  todayLuckTier?: string;
  dailyQuote?: string | null;
  createdAt?: string;
}

export interface BlockItem {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  isAnonymous?: boolean;
  isPrivate?: boolean;
  sortOrder?: number;
  postCount?: number;
  canPost?: boolean;
}

export interface PollOption {
  id?: string;
  index?: number;
  text?: string;
  label?: string;
  votes?: number;
  count?: number;
}

export interface PollData {
  id?: string;
  question?: string;
  title?: string;
  options: PollOption[];
  totalVotes?: number;
  userVote?: number | null;
  myVote?: number | null;
  /** Server-side vote state (top-level on post payloads, mirrored here when present) */
  hasVoted?: boolean;
  votedIndex?: number | null;
  votedIndices?: number[] | null;
  multiple?: boolean;
  expiresAt?: string | null;
  expired?: boolean;
}

export interface PostMediaItem {
  id: string;
  url?: string | null;
  visibility?: MediaVisibility;
  status?: string;
  mimeType?: string;
  mediaKind?: 'image' | 'audio' | 'video' | 'file';
  originalName?: string | null;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

export interface TagItem {
  id: string;
  slug: string;
  name: string;
  description?: string;
  color: string;
  postCount?: number;
}

export interface PostRevisionItem {
  id: string;
  version: number;
  title: string;
  content: string;
  summary: string;
  editorId?: string | null;
  editorName?: string | null;
  createdAt: string;
}

export interface CustomPageItem {
  id: string;
  slug: string;
  title: string;
  content?: string;
  summary?: string;
  isPublished?: boolean;
  showInNav?: boolean;
  sortOrder?: number;
  updatedAt?: string;
}

export interface RuntimeExtensionItem {
  id: string;
  name: string;
  kind: 'webhook' | 'widget';
  enabled: boolean;
  configJson: Record<string, unknown>;
  lastStatus?: string | null;
  lastError?: string | null;
  lastTriggeredAt?: string | null;
}

export interface PostCustomSeoMeta {
  metaTitle?: string;
  metaDescription?: string;
  keywords?: string;
  canonicalUrl?: string;
}

export interface PostItem {
  id: string;
  slug?: string | null;
  seriesName?: string | null;
  tags?: TagItem[];
  tocEnabled?: boolean;
  customSeo?: PostCustomSeoMeta | null;
  scheduledAt?: string | null;
  publishedAt?: string | null;
  publiclyVisible?: boolean;
  title?: string | null;
  content: string;
  blockId?: string | null;
  blockSlug?: string | null;
  blockName?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  authorRole?: UserRole | null;
  authorLevel?: number | null;
  authorNameColor?: string | null;
  authorAvatarUrl?: string | null;
  authorSpecialTitle?: string | null;
  authorCustomTitles?: CustomTitleBadge[];
  authorIsVerified?: boolean;
  isAnonymous?: boolean;
  /** 仅站长（super_admin）下发：匿名帖真实作者昵称 */
  authorRealName?: string | null;
  visibility?: PostVisibility;
  allowedUserIds?: string[];
  status?: PostStatus;
  isPinned?: boolean;
  likeCount?: number;
  commentCount?: number;
  viewCount?: number;
  liked?: boolean;
  bookmarked?: boolean;
  media?: PostMediaItem[];
  mediaIds?: string[];
  poll?: PollData | null;
  /** Vote state is returned top-level by the server, never inside `poll` */
  hasVoted?: boolean;
  votedIndex?: number | null;
  votedIndices?: number[] | null;
  canPin?: boolean;
  reviewReason?: string | null;
  reportCount?: number;
  createdAt: string;
  updatedAt?: string;
}

export interface CommentItem {
  id: string;
  postId: string;
  content: string;
  authorId?: string | null;
  authorName?: string | null;
  authorRole?: UserRole | null;
  authorLevel?: number | null;
  authorNameColor?: string | null;
  authorAvatarUrl?: string | null;
  authorSpecialTitle?: string | null;
  authorCustomTitles?: CustomTitleBadge[];
  authorIsVerified?: boolean;
  isAnonymous?: boolean;
  /** 仅站长（super_admin）下发：匿名评论真实作者昵称 */
  authorRealName?: string | null;
  status?: PostStatus;
  /** 回复目标评论 ID（根评论为 null） */
  replyToId?: string | null;
  /** 被回复者显示名（服务端脱敏后给出） */
  replyToName?: string | null;
  /** 仅根评论携带：其下的回复列表 */
  replies?: CommentItem[];
  nextReplyOffset?: number | null;
  createdAt: string;
}

export interface PinnedItem {
  id: string;
  targetType: string;
  targetId: string;
  title?: string;
  summary?: string;
  blockSlug?: string | null;
  expiresAt?: string | null;
  createdAt?: string;
}

export interface ChatRoomInfo {
  id: ChatRoomId;
  name: string;
  activeCount?: number;
  messageCount?: number;
}

export interface ChatMessageItem {
  id: string;
  roomId: ChatRoomId;
  content: string;
  authorId?: string | null;
  authorName?: string | null;
  authorRole?: UserRole | null;
  authorLevel?: number | null;
  authorNameColor?: string | null;
  authorAvatarUrl?: string | null;
  authorSpecialTitle?: string | null;
  authorCustomTitles?: CustomTitleBadge[];
  authorIsVerified?: boolean;
  replyToId?: string | null;
  replyPreview?: {
    id: string;
    authorName?: string | null;
    content: string;
  } | null;
  moderationStatus?: string;
  isDeleted?: boolean;
  createdAt: string;
}

export interface CheckinStatusData {
  lastCheckinDate?: string | null;
  checkedInToday: boolean;
  streak: number;
  totalCheckins: number;
  todayRecord?: {
    checkinDate: string;
    expAwarded?: number;
    luckValue?: number;
    luckTier?: string;
    dailyQuote?: string;
  } | null;
  recent?: Array<{
    checkinDate: string;
    luckValue?: number;
    expAwarded?: number;
  }>;
}

export interface BootstrapResponse {
  config?: Partial<SiteConfig>;
  user?: SessionUser | null;
  permissions?: string;
  blocks?: BlockItem[];
  pinned?: PinnedItem[];
  unreadMessages?: number;
  unreadNotifications?: number;
  setupRequired?: boolean;
  setupTokenConfigured?: boolean;
  wallBlocked?: boolean;
}

export interface UploadPresignMultipartInfo {
  partSize: number;
  partCount: number;
}

export interface UploadPresignResult {
  deduplicated?: boolean;
  mediaId: string;
  status: string;
  url?: string | null;
  uploadUrl?: string;
  r2Key?: string;
  expiresIn?: number;
  requiredHeaders?: Record<string, string>;
  multipart?: UploadPresignMultipartInfo;
}

export interface UploadMultipartPartUrlItem {
  partNumber: number;
  uploadUrl: string;
  headers?: Record<string, string>;
  expiresIn?: number;
}

export interface UploadMultipartPartUrlsResult {
  mediaId: string;
  parts: UploadMultipartPartUrlItem[];
}

export interface UploadCompletedPart {
  partNumber: number;
  etag: string;
}

export interface UploadCompleteResult {
  mediaId: string;
  status: 'approved' | 'review' | 'blocked' | 'quarantine';
  url?: string | null;
  visibility?: MediaVisibility;
  mediaKind?: 'image' | 'audio' | 'video' | 'file';
  mimeType?: string;
  originalName?: string | null;
  message?: string;
}

export interface AdminOverviewData {
  weekly?: {
    startDate: string;
    endDate: string;
    newUsers: number;
    invitedUsers: number;
    postingUsers: number;
    returningUsers: number;
  };
  kpi?: {
    totalUsers?: number;
    totalPosts?: number;
    postsToday?: number;
    pendingReviews?: number;
    blockedRequests?: number;
    activeBlocks?: number;
  };
  trend?: Array<{ date: string; count: number }>;
  dailyTrend?: Array<{ date: string; count: number }>;
  auditLogs?: Array<{
    id: string;
    action: string;
    operatorName?: string | null;
    targetType?: string | null;
    targetId?: string | null;
    detail?: unknown;
    createdAt: string;
  }>;
  ipSummary?: {
    totalRequests?: number;
    blockedRequests?: number;
    uniqueIps?: number;
  };
  caps?: Partial<Record<AdminCapKey, boolean>>;
}

export type { UpdateComponent } from '@shared/updates';
import type { UpdateComponent } from '@shared/updates';

export interface UpdateCheckResult {
  component: UpdateComponent;
  repo: string;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  reachable: boolean;
  error: string | null;
  checkedAt: string;
  releaseUrl: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  notes: string | null;
  assetUrl: string | null;
}

export type UpdateState = 'idle' | 'queued' | 'running' | 'success' | 'failed';

export interface UpdateStatusPayload {
  component: UpdateComponent;
  state: UpdateState;
  step: string | null;
  message: string | null;
  requestId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  logTail: string | null;
  stale: boolean;
}

export interface UpdateStatusResponse {
  /** 状态目录可写＝自动更新单元已部署 */
  configured: boolean;
  status: UpdateStatusPayload;
}

export interface ReviewQueueItem {
  id: string;
  targetType?: 'post' | 'comment';
  parentId?: string | null;
  title?: string | null;
  content: string;
  blockName?: string | null;
  blockSlug?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  authorNickname?: string | null;
  authorUsername?: string | null;
  isAnonymous?: boolean;
  status: PostStatus;
  reportCount?: number;
  reviewReason?: string | null;
  matchedWords?: string[];
  riskTags?: string[];
  aiSummary?: string | null;
  media?: PostMediaItem[];
  createdAt: string;
}

export interface ForbiddenWordItem {
  id: string;
  word: string;
  category: ForbiddenWordCategory;
  action: ForbiddenWordAction;
  isEnabled: boolean;
  createdAt?: string;
}

export interface AdminUserInviter {
  id: string;
  name: string;
  username?: string | null;
}

export interface AdminUserItem {
  id: string;
  name: string;
  username?: string | null;
  phone?: string | null;
  role: UserRole;
  permissions: string;
  exp: number;
  level: number;
  specialTitle?: string | null;
  avatarUrl?: string | null;
  customTitles?: CustomTitleBadge[];
  isVerified?: boolean;
  isBanned: boolean;
  bannedUntil?: string | null;
  isMuted?: boolean;
  hasAdminAccess?: boolean;
  canEdit?: boolean;
  canBan?: boolean;
  canMute?: boolean;
  /** 是否可向该用户授予 / 收回自定义称号（manageTitles 能力 + op 低于自己） */
  canGrantTitle?: boolean;
  /** 注册时填写的邀请码归属者（邀请人） */
  invitedBy?: string | null;
  inviter?: AdminUserInviter | null;
  /** 注册时实际使用的邀请码 */
  inviteCode?: string | null;
  createdAt?: string;
}

export interface CustomTitleItem {
  id: string;
  name: string;
  color: string;
  holderCount?: number;
  createdAt?: string;
}

export interface IpAccessLogItem {
  id: string;
  ip: string;
  method?: string;
  path?: string;
  status?: number;
  blocked?: boolean;
  count?: number;
  lastSeenAt?: string;
  createdAt?: string;
}

type SessionExpiredHandler = (info: { path: string; code?: string; message?: string }) => void;
let sessionExpiredHandler: SessionExpiredHandler | null = null;

export function registerSessionExpiredHandler(handler: SessionExpiredHandler): void {
  sessionExpiredHandler = handler;
}

function resolveFriendlyMessage(code?: string, serverMsg?: string): string {
  if (serverMsg && /[\u4e00-\u9fa5]/.test(serverMsg)) {
    return serverMsg;
  }
  if (code && code in ERROR_CODE_MESSAGES) {
    return ERROR_CODE_MESSAGES[code as ErrorCode];
  }
  return serverMsg || '请求失败，请稍后重试';
}

export interface RequestOptions {
  referrerPolicy?: ReferrerPolicy;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  /** Suppress triggering global 401 session-expired handler (e.g. initial session probe) */
  silentAuth?: boolean;
  /** 强制取最新数据：跳过短缓存、ETag 复用与同 URL 并发合并（手动刷新类操作） */
  fresh?: boolean;
  /** 短生命周期内存缓存 TTL（毫秒），仅对 GET 请求生效 */
  cacheTtlMs?: number;
  /** 请求超时时间（毫秒，默认 15000；设为 0 禁用超时） */
  timeoutMs?: number;
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const normalizedPath = path.startsWith('/api/') ? path : `/api/${path.replace(/^\/+/, '')}`;
  if (!query) return normalizedPath;
  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null || val === '') continue;
    params.set(key, String(val));
  }
  const qs = params.toString();
  return qs ? `${normalizedPath}?${qs}` : normalizedPath;
}

interface EtagCacheEntry {
  etag: string;
  data: unknown;
}

interface ShortCacheEntry {
  expiresAt: number;
  data: unknown;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ETAG_CACHE_ENTRIES = 64;
const MAX_SHORT_CACHE_ENTRIES = 64;
const etagCache = new Map<string, EtagCacheEntry>();
const shortCache = new Map<string, ShortCacheEntry>();
const inFlightGets = new Map<string, Promise<unknown>>();
let cacheEpoch = 0;
// A forced refresh can overtake an older GET for the same URL. Only the newest
// request may populate either cache, even after its response has been consumed.
const latestGet = new Map<string, symbol>();

function cloneCacheData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall back to JSON clone for non-cloneable reactive proxies
    }
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

export function clearApiCache(): void {
  cacheEpoch += 1;
  etagCache.clear();
  shortCache.clear();
  inFlightGets.clear();
  latestGet.clear();
}

const MUTATION_INVALIDATION_RULES: Array<[prefix: string, targets: string[]]> = [
  ['/api/like', ['/api/post', '/api/recommend', '/api/search', '/api/user/profile']],
  ['/api/bookmark', ['/api/post', '/api/recommend', '/api/search', '/api/user/profile']],
  ['/api/vote/cast', ['/api/post', '/api/recommend']],
  ['/api/post/pin', ['/api/bootstrap', '/api/post', '/api/recommend', '/api/search']],
  ['/api/post', ['/api/post', '/api/recommend', '/api/search', '/api/user/profile', '/api/admin/overview', '/api/admin/review-queue']],
  ['/api/report', ['/api/post', '/api/recommend', '/api/admin/review-queue']],
  ['/api/notifications', ['/api/notifications', '/api/messages/unread', '/api/bootstrap']],
  ['/api/messages', ['/api/messages', '/api/notifications', '/api/bootstrap']],
  ['/api/chat', ['/api/chat']],
  ['/api/follow', ['/api/user/profile', '/api/follows']],
  ['/api/checkin', ['/api/checkin', '/api/bootstrap', '/api/auth/get-session']],
  ['/api/admin/config', ['/api/config', '/api/bootstrap', '/api/block', '/api/post', '/api/recommend', '/api/admin/']],
  ['/api/admin/blocks', ['/api/block', '/api/bootstrap', '/api/post', '/api/recommend', '/api/admin/']],
  ['/api/admin/', ['/api/admin/', '/api/post', '/api/recommend', '/api/user/', '/api/block', '/api/config', '/api/bootstrap', '/api/pages', '/api/extensions/widgets']],
  ['/api/toys/', ['/api/toys/']],
];

function invalidateCachesForMutation(url: string): void {
  const path = url.split('?')[0] || url;
  if (path === '/api/auth/invites/check') return;
  if (path.startsWith('/api/auth/') || path.startsWith('/api/setup/')) {
    clearApiCache();
    return;
  }

  cacheEpoch += 1;

  let prefixes: string[] | null = null;
  for (const [prefix, targets] of MUTATION_INVALIDATION_RULES) {
    if (path.startsWith(prefix)) {
      prefixes = targets;
      break;
    }
  }

  if (!prefixes) {
    etagCache.clear();
    shortCache.clear();
    inFlightGets.clear();
    return;
  }

  for (const key of [...etagCache.keys()]) {
    if (prefixes.some((p) => key.startsWith(p))) {
      etagCache.delete(key);
    }
  }
  for (const key of [...shortCache.keys()]) {
    if (prefixes.some((p) => key.startsWith(p))) {
      shortCache.delete(key);
    }
  }
  for (const key of [...inFlightGets.keys()]) {
    const keyPath = key.slice(key.indexOf(':') + 1);
    if (prefixes.some((p) => keyPath.startsWith(p))) {
      inFlightGets.delete(key);
    }
  }
}

function getShortCache(url: string): unknown | undefined {
  const entry = shortCache.get(url);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    shortCache.delete(url);
    return undefined;
  }
  shortCache.delete(url);
  shortCache.set(url, entry);
  return entry.data;
}

function setShortCache(url: string, data: unknown, ttlMs: number): void {
  if (ttlMs <= 0) return;
  if (shortCache.has(url)) {
    shortCache.delete(url);
  } else if (shortCache.size >= MAX_SHORT_CACHE_ENTRIES) {
    const oldest = shortCache.keys().next().value;
    if (oldest !== undefined) shortCache.delete(oldest);
  }
  shortCache.set(url, { expiresAt: Date.now() + ttlMs, data });
}

function setEtagCache(url: string, etag: string, data: unknown): void {
  if (etagCache.has(url)) {
    etagCache.delete(url);
  } else if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldest = etagCache.keys().next().value;
    if (oldest !== undefined) etagCache.delete(oldest);
  }
  etagCache.set(url, { etag, data });
}

async function performApiRequest<T>(
  method: NonNullable<RequestOptions['method']>,
  url: string,
  opts: RequestOptions,
  requestId?: symbol
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  let serializedBody: BodyInit | undefined;
  if (typeof FormData !== 'undefined' && opts.body instanceof FormData) {
    serializedBody = opts.body;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(opts.body);
  } else if (method !== 'GET' && method !== 'DELETE') {
    headers['Content-Type'] = 'application/json';
    serializedBody = '{}';
  }

  const reqEpoch = cacheEpoch;
  const canCache = () => reqEpoch === cacheEpoch && latestGet.get(url) === requestId;
  const cachedEntry = method === 'GET' && !opts.fresh ? etagCache.get(url) : undefined;
  if (cachedEntry) {
    headers['If-None-Match'] = cachedEntry.etag;
  }

  if (opts.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = () => controller?.abort();
  if (controller) {
    if (opts.signal) {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      referrerPolicy: opts.referrerPolicy,
      credentials: 'same-origin',
      headers,
      body: serializedBody,
      signal: controller ? controller.signal : opts.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError('请求超时，请检查网络后重试', {
        status: 408,
        code: 'TIMEOUT',
      });
    }
    if (opts.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err;
    }
    throw new ApiError('网络连接异常，请检查网络后重试', {
      status: 0,
      code: 'NETWORK_ERROR',
    });
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (opts.signal && controller) {
      opts.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  /* 304 Not Modified -> 0 字节响应体，直接复用本地缓存数据（深拷贝隔离调用方变更） */
  if (response.status === 304 && cachedEntry) {
    const nextEtag = response.headers.get('ETag');
    if (nextEtag && canCache()) setEtagCache(url, nextEtag, cachedEntry.data);
    if (canCache() && (opts.cacheTtlMs ?? 0) > 0) {
      setShortCache(url, cachedEntry.data, opts.cacheTtlMs!);
    }
    return cloneCacheData(cachedEntry.data as T);
  }

  const retryHeader = response.headers.get('Retry-After');
  const retryAfterSec = retryHeader && /^\d+$/.test(retryHeader.trim())
    ? Number(retryHeader.trim())
    : undefined;

  const contentType = response.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    if (response.status === 401 && !opts.silentAuth) {
      sessionExpiredHandler?.({ path: url, code: 'UNAUTHORIZED' });
    }
    throw new ApiError(
      response.status === 429
        ? '操作过于频繁，请稍后再试'
        : `服务返回异常响应（HTTP ${response.status}）`,
      {
        status: response.status,
        code: response.status === 429 ? 'RATE_LIMITED' : 'INTERNAL_ERROR',
        retryAfterSec,
      }
    );
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new ApiError('服务端响应解析失败', {
      status: response.status,
      code: 'INTERNAL_ERROR',
    });
  }

  // Handle wrapped envelope { success, data, error } and bare bootstrap payload
  const isEnvelope =
    json !== null &&
    typeof json === 'object' &&
    'success' in json &&
    typeof (json as ApiEnvelope<T>).success === 'boolean';

  if (isEnvelope) {
    const env = json as ApiEnvelope<T>;
    if (!response.ok || !env.success) {
      const code = env.error?.code || (response.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR');
      const message = resolveFriendlyMessage(code, env.error?.message);
      if (
        response.status === 401 &&
        !opts.silentAuth &&
        code !== 'LOGIN_WALL_REQUIRED' &&
        code !== 'INVALID_PASSWORD' &&
        code !== 'INVALID_CREDENTIALS'
      ) {
        // CRITICAL (P1-6): Notify auth store session expired — NEVER clear compose drafts!
        sessionExpiredHandler?.({ path: url, code, message });
      }
      throw new ApiError(message, {
        status: response.status,
        code,
        retryAfterSec,
        details: env.error?.details,
      });
    }
    const result = env.data as T;
    if (method === 'GET') {
      const etag = response.headers.get('ETag');
      if (etag && canCache()) setEtagCache(url, etag, cloneCacheData(result));
      if (canCache() && (opts.cacheTtlMs ?? 0) > 0) {
        setShortCache(url, cloneCacheData(result), opts.cacheTtlMs!);
      }
    } else {
      invalidateCachesForMutation(url);
    }
    return result;
  }

  if (!response.ok) {
    const code = response.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR';
    if (response.status === 401 && !opts.silentAuth) {
      sessionExpiredHandler?.({ path: url, code });
    }
    throw new ApiError(resolveFriendlyMessage(code), {
      status: response.status,
      code,
      retryAfterSec,
    });
  }

  if (method === 'GET') {
    const etag = response.headers.get('ETag');
    if (etag && canCache()) setEtagCache(url, etag, cloneCacheData(json));
    if (canCache() && (opts.cacheTtlMs ?? 0) > 0) {
      setShortCache(url, cloneCacheData(json), opts.cacheTtlMs!);
    }
  } else {
    clearApiCache();
  }
  return json as T;
}

export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const url = buildUrl(path, opts.query);

  if (opts.fresh) {
    etagCache.delete(url);
    shortCache.delete(url);
  } else if (method === 'GET' && (opts.cacheTtlMs ?? 0) > 0) {
    const cached = getShortCache(url);
    if (cached !== undefined) {
      return cloneCacheData(cached as T);
    }
  }

  /* 同 URL 并发 GET 请求去重合并（按 silentAuth 隔离，避免静默探测与普通请求互相污染；按调用方克隆防共享变更） */
  if (method !== 'GET') return performApiRequest<T>(method, url, opts);
  const inFlightKey = `${opts.silentAuth ? '1' : '0'}:${url}`;
  if (opts.fresh) {
    inFlightGets.delete(`0:${url}`);
    inFlightGets.delete(`1:${url}`);
  }
  const existing = !opts.signal && inFlightGets.get(inFlightKey);
  if (existing) {
    const reqEpoch = cacheEpoch;
    return existing.then((data) => {
      if (reqEpoch === cacheEpoch && (opts.cacheTtlMs ?? 0) > 0) {
        setShortCache(url, cloneCacheData(data), opts.cacheTtlMs!);
      }
      return cloneCacheData(data as T);
    });
  }

  const requestId = Symbol();
  latestGet.set(url, requestId);
  const promise = performApiRequest<T>(method, url, opts, requestId).finally(() => {
    if (latestGet.get(url) === requestId) latestGet.delete(url);
    if (inFlightGets.get(inFlightKey) === promise) inFlightGets.delete(inFlightKey);
  });
  if (!opts.signal) inFlightGets.set(inFlightKey, promise);
  return promise.then((data) => cloneCacheData(data));
}

function sanitizeDownloadFilename(raw: string, fallback: string): string {
  const base = raw
    .replace(/[\x00-\x1F\x7F]/g, '')
    .split(/[\\/]/)
    .pop()
    ?.trim() || '';
  if (!base || base === '.' || base === '..') return fallback;
  return base;
}

function parseFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim());
      if (decoded) return sanitizeDownloadFilename(decoded, fallback);
    } catch {
      // ignore malformed encoding
    }
  }
  const plainMatch = header.match(/filename="?([^";]+)"?/i);
  if (plainMatch?.[1]?.trim()) {
    return sanitizeDownloadFilename(plainMatch[1].trim(), fallback);
  }
  return fallback;
}

interface DownloadOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (receivedBytes: number) => void;
}

async function downloadFileRequest(
  path: string,
  fallbackFilename: string,
  { signal, timeoutMs = 60_000, onProgress }: DownloadOptions = {},
): Promise<{ blob: Blob; filename: string }> {
  const url = buildUrl(path);
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = () => controller?.abort();
  if (controller) {
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
  }
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        signal: controller ? controller.signal : signal,
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
        },
      });
    } catch (err) {
      if (timedOut) {
        throw new ApiError('下载超时，请稍后重试', { status: 408, code: 'TIMEOUT' });
      }
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
      throw new ApiError('网络异常，请检查网络连接', { status: 0, code: 'NETWORK_ERROR' });
    }

    if (!response.ok) {
      const retryHeader = response.headers.get('Retry-After');
      const retryAfterSec = retryHeader && /^\d+$/.test(retryHeader.trim())
        ? Number(retryHeader.trim())
        : undefined;
      const contentType = response.headers.get('Content-Type') || '';
      if (contentType.toLowerCase().includes('application/json')) {
        try {
          const json = (await response.json()) as ApiEnvelope<unknown>;
          const code = json?.error?.code || (response.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR');
          const message = resolveFriendlyMessage(code, json?.error?.message);
          if (response.status === 401 && code !== 'LOGIN_WALL_REQUIRED') {
            sessionExpiredHandler?.({ path: url, code, message });
          }
          throw new ApiError(message, {
            status: response.status,
            code,
            retryAfterSec,
            details: json?.error?.details,
          });
        } catch (err) {
          if (err instanceof ApiError) throw err;
        }
      }
      if (response.status === 401) {
        sessionExpiredHandler?.({ path: url, code: 'UNAUTHORIZED' });
      }
      throw new ApiError(
        response.status === 429
          ? '操作过于频繁，请稍后再试'
          : `下载失败（HTTP ${response.status}）`,
        {
          status: response.status,
          code: response.status === 429 ? 'RATE_LIMITED' : 'INTERNAL_ERROR',
          retryAfterSec,
        },
      );
    }

    const filename = parseFilenameFromDisposition(
      response.headers.get('Content-Disposition'),
      fallbackFilename,
    );
    let download = response;
    if (onProgress && response.body && typeof TransformStream !== 'undefined') {
      let received = 0;
      const progress = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, streamController) {
          received += chunk.byteLength;
          onProgress(received);
          streamController.enqueue(chunk);
        },
      });
      download = new Response(response.body.pipeThrough(progress, { signal: controller ? controller.signal : signal }), {
        headers: response.headers,
      });
    }
    const blob = await download.blob();
    if (timedOut) {
      throw new ApiError('下载超时，请稍后重试', { status: 408, code: 'TIMEOUT' });
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return { blob, filename };
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (signal && controller) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Direct PUT upload to a presigned storage URL.
 */
export function uploadFileToPresignedUrl(
  uploadUrl: string,
  blob: Blob,
  contentType: string,
  onProgress?: (percent: number) => void,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const isImage = contentType.startsWith('image/');
    const label = isImage ? '图片' : '附件';
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => xhr.abort();
    const cleanup = () => {
      clearTimeout(idleTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    // A large attachment can take many minutes. Only time out a stalled transfer.
    const resetIdleTimeout = () => {
      if (isImage) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        reject(new Error('附件直传超时，请重试'));
        xhr.abort();
      }, 60_000);
    };
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (k.toLowerCase() !== 'content-type' && k.toLowerCase() !== 'host') {
          xhr.setRequestHeader(k, v);
        }
      }
    }
    xhr.upload.onprogress = (evt) => {
      resetIdleTimeout();
      if (evt.lengthComputable && evt.total > 0) {
        onProgress?.(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
      }
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`${label}直传失败（HTTP ${xhr.status}）`));
      }
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error(`${label}直传网络中断，请重试`));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new Error(`${label}直传超时，请重试`));
    };
    if (isImage) xhr.timeout = 30_000;
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(blob);
    resetIdleTimeout();
  });
}

class PartUploadError extends Error {
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, opts: { status?: number; retryable: boolean }) {
    super(message);
    this.name = 'PartUploadError';
    this.status = opts.status;
    this.retryable = opts.retryable;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Direct PUT upload for a single multipart chunk; returns the server/S3 ETag header.
 */
export function uploadPartToPresignedUrl(
  uploadUrl: string,
  blob: Blob,
  onProgress?: (loadedBytes: number) => void,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ etag: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => xhr.abort();
    const cleanup = () => {
      clearTimeout(idleTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const resetIdleTimeout = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        reject(new PartUploadError('附件分片上传超时，请重试', { retryable: true }));
        xhr.abort();
      }, 60_000);
    };

    xhr.open('PUT', uploadUrl, true);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (k.toLowerCase() !== 'host') {
          xhr.setRequestHeader(k, v);
        }
      }
    }
    xhr.upload.onprogress = (evt) => {
      resetIdleTimeout();
      if (evt.lengthComputable) {
        onProgress?.(Math.min(blob.size, evt.loaded));
      }
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        let etag = (xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || '').trim();
        if (!etag && xhr.responseText) {
          try {
            const parsed = JSON.parse(xhr.responseText) as { data?: { etag?: string } };
            if (typeof parsed?.data?.etag === 'string') {
              etag = parsed.data.etag.trim();
            }
          } catch {
            /* ignore non-JSON S3 empty body */
          }
        }
        if (!etag) {
          reject(
            new PartUploadError('附件分片响应缺少 ETag，请检查对象存储 CORS 配置', {
              status: xhr.status,
              retryable: false,
            }),
          );
          return;
        }
        onProgress?.(blob.size);
        resolve({ etag });
      } else {
        const retryable =
          xhr.status === 403 ||
          xhr.status === 408 ||
          xhr.status === 429 ||
          xhr.status >= 500;
        reject(
          new PartUploadError(`附件分片上传失败（HTTP ${xhr.status}）`, {
            status: xhr.status,
            retryable,
          }),
        );
      }
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new PartUploadError('附件直传网络中断，请重试', { retryable: true }));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new PartUploadError('附件分片上传超时，请重试', { retryable: true }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(blob);
    resetIdleTimeout();
  });
}

export interface UploadMultipartFileOptions {
  mediaId: string;
  blob: Blob;
  partSize: number;
  partCount: number;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
  concurrency?: number;
  maxRetries?: number;
  partBatchSize?: number;
  requestPartUrls?: (
    mediaId: string,
    partNumbers: number[],
    signal?: AbortSignal,
  ) => Promise<UploadMultipartPartUrlsResult>;
}

/**
 * Uploads a large attachment as concurrent presigned chunks with per-part retry and fresh URL refresh.
 */
export async function uploadMultipartFile(
  options: UploadMultipartFileOptions,
): Promise<UploadCompletedPart[]> {
  const {
    mediaId,
    blob,
    partSize,
    partCount,
    onProgress,
    signal,
    concurrency = 3,
    maxRetries = 3,
    partBatchSize = 6,
    requestPartUrls = (id, partNumbers, sig) =>
      api.presignMultipartParts({ mediaId: id, partNumbers }, { signal: sig }),
  } = options;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  if (!Number.isSafeInteger(partCount) || partCount < 1 || !Number.isSafeInteger(partSize) || partSize < 1) {
    throw new Error('无效的分片上传参数');
  }

  const internalController = new AbortController();
  const onExternalAbort = () => internalController.abort();
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });

  const totalBytes = Math.max(1, blob.size);
  const loadedByPart = new Array<number>(partCount).fill(0);
  const completedParts: UploadCompletedPart[] = new Array(partCount);
  const urlCache = new Map<number, { uploadUrl: string; headers?: Record<string, string>; expiresAt: number }>();
  let batchFetchInflight: Promise<void> | null = null;
  let nextPartNumber = 1;

  const emitProgress = () => {
    if (!onProgress) return;
    let sum = 0;
    for (let i = 0; i < loadedByPart.length; i += 1) sum += loadedByPart[i] ?? 0;
    onProgress(Math.min(100, Math.round((sum / totalBytes) * 100)));
  };

  const fetchPartUrl = async (partNumber: number, forceFresh = false): Promise<{ uploadUrl: string; headers?: Record<string, string> }> => {
    const now = Date.now();
    if (!forceFresh) {
      const cached = urlCache.get(partNumber);
      if (cached && cached.expiresAt - now > 30_000) {
        return cached;
      }
    } else {
      urlCache.delete(partNumber);
    }

    if (forceFresh) {
      const res = await requestPartUrls(mediaId, [partNumber], internalController.signal);
      const item = res.parts.find((p) => p.partNumber === partNumber);
      if (!item) throw new Error(`服务端未返回第 ${partNumber} 片的上传地址`);
      const entry = {
        uploadUrl: item.uploadUrl,
        headers: item.headers,
        expiresAt: Date.now() + Math.max(30, item.expiresIn ?? 300) * 1000,
      };
      urlCache.set(partNumber, entry);
      return entry;
    }

    while (true) {
      const cached = urlCache.get(partNumber);
      if (cached && cached.expiresAt - Date.now() > 30_000) {
        return cached;
      }
      if (batchFetchInflight) {
        await batchFetchInflight;
        continue;
      }
      const batch: number[] = [];
      for (let p = partNumber; p <= partCount && batch.length < partBatchSize; p += 1) {
        const existing = urlCache.get(p);
        if (!existing || existing.expiresAt - Date.now() <= 30_000) {
          batch.push(p);
        }
      }
      if (!batch.includes(partNumber)) batch.unshift(partNumber);

      batchFetchInflight = (async () => {
        const res = await requestPartUrls(mediaId, batch, internalController.signal);
        const fetchedAt = Date.now();
        for (const item of res.parts) {
          urlCache.set(item.partNumber, {
            uploadUrl: item.uploadUrl,
            headers: item.headers,
            expiresAt: fetchedAt + Math.max(30, item.expiresIn ?? 300) * 1000,
          });
        }
      })().finally(() => {
        batchFetchInflight = null;
      });
      await batchFetchInflight;
      const populated = urlCache.get(partNumber);
      if (!populated) {
        throw new Error(`服务端未返回第 ${partNumber} 片的上传地址`);
      }
      return populated;
    }
  };

  const uploadSinglePart = async (partNumber: number): Promise<void> => {
    const start = (partNumber - 1) * partSize;
    const end = Math.min(blob.size, start + partSize);
    const chunk = blob.slice(start, end);
    const partIdx = partNumber - 1;

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (internalController.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const target = await fetchPartUrl(partNumber, attempt > 0);
        const { etag } = await uploadPartToPresignedUrl(
          target.uploadUrl,
          chunk,
          (loaded) => {
            loadedByPart[partIdx] = loaded;
            emitProgress();
          },
          target.headers,
          internalController.signal,
        );
        loadedByPart[partIdx] = chunk.size;
        emitProgress();
        completedParts[partIdx] = { partNumber, etag };
        return;
      } catch (err) {
        lastError = err;
        loadedByPart[partIdx] = 0;
        emitProgress();
        urlCache.delete(partNumber);
        if (internalController.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const retryable =
          err instanceof PartUploadError
            ? err.retryable
            : err instanceof ApiError
              ? err.status === 408 || err.status === 429 || err.status >= 500
              : false;
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
        await sleepWithAbort(1000 * 2 ** attempt, internalController.signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('附件分片上传失败，请重试');
  };

  const workerCount = Math.max(1, Math.min(concurrency, partCount));
  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          if (internalController.signal.aborted) return;
          const partNumber = nextPartNumber;
          if (partNumber > partCount) return;
          nextPartNumber += 1;
          await uploadSinglePart(partNumber);
        }
      }),
    );
    onProgress?.(100);
    return completedParts;
  } catch (err) {
    internalController.abort();
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/* ---------- Strongly Typed API Facade ---------- */
export const api = {
  // System & Bootstrap
  health: () => apiRequest<{ ok: boolean }>('/api/health', { silentAuth: true }),
  setupStatus: () =>
    apiRequest<{
      initialized: boolean;
      setupTokenConfigured: boolean;
      setupTokenRequired?: boolean;
      allowLocalSetup?: boolean;
      guidance?: string;
    }>('/api/setup/status', { silentAuth: true }),
  setupInitialize: (payload: {
    setupToken?: string;
    siteName?: string;
    siteMode?: SiteConfig['siteMode'];
    siteIntro?: string;
    siteTheme?: SiteTheme;
    adminUsername: string;
    adminPassword: string;
    loginWall?: 'none' | 'soft' | 'hard';
    preset?: SetupPreset;
  }) =>
    apiRequest<{ initialized: boolean; config?: SiteConfig }>('/api/setup/initialize', {
      method: 'POST',
      body: payload,
      silentAuth: true,
    }),
  bootstrap: () => apiRequest<BootstrapResponse>('/api/bootstrap', { silentAuth: true }),
  getConfig: () => apiRequest<Partial<SiteConfig>>('/api/config', { silentAuth: true, cacheTtlMs: 15_000 }),

  // Auth
  getSession: () => apiRequest<{ user: SessionUser | null; permissions?: string }>('/api/auth/get-session', { silentAuth: true }),
  login: (payload: { account: string; password: string; remember?: boolean }) =>
    apiRequest<{ user: SessionUser; permissions?: string }>('/api/auth/login', {
      method: 'POST',
      body: payload,
      silentAuth: true,
    }),
  sendPhoneCode: (phone: string, purpose?: 'register' | 'reset') =>
    apiRequest<{ sent: boolean; expiresIn: number; resendAfter: number; devCode?: string }>(
      '/api/auth/sms/send',
      {
        method: 'POST',
        body: { phone, ...(purpose ? { purpose } : {}) },
        silentAuth: true,
      },
    ),
  resetPassword: (payload: { phone: string; code: string; newPassword: string }) =>
    apiRequest<{ reset?: boolean; updated?: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: payload,
      silentAuth: true,
    }),
  register: (payload: {
    name: string;
    username?: string;
    phone?: string;
    smsCode?: string;
    email?: string;
    emailCode?: string;
    password: string;
    inviteCode?: string;
    remember?: boolean;
  }) =>
    apiRequest<{ user: SessionUser; permissions?: string }>('/api/auth/register', {
      method: 'POST',
      body: {
        ...(payload.username ? { username: payload.username } : {}),
        nickname: payload.name,
        name: payload.name,
        ...(payload.phone ? { phone: payload.phone } : {}),
        ...(payload.smsCode ? { smsCode: payload.smsCode } : {}),
        ...(payload.email ? { email: payload.email } : {}),
        ...(payload.emailCode ? { emailCode: payload.emailCode } : {}),
        password: payload.password,
        ...(payload.inviteCode ? { inviteCode: payload.inviteCode } : {}),
        remember: payload.remember ?? true,
      },
      silentAuth: true,
    }),
  updateProfile: (payload: { nickname?: string; username?: string; emailNotifyReply?: boolean; avatarMediaId?: string | null }) =>
    apiRequest<{ updated: boolean; user: SessionUser }>('/api/auth/profile', {
      method: 'POST',
      body: payload,
    }),

  /* ── OAuth2 / OIDC ── */
  listOAuthProviders: () =>
    apiRequest<{ providers: Array<{ id: string; label: string }> }>('/api/auth/oauth/providers', { silentAuth: true }),
  listOAuthAccounts: () =>
    apiRequest<{ accounts: Array<{ id: string; provider: string; providerUsername?: string | null; providerEmail?: string | null; createdAt: string }> }>('/api/auth/oauth/accounts'),
  unbindOAuthAccount: (id: string) =>
    apiRequest<{ unbound: boolean }>(`/api/auth/oauth/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /* ── SMTP Email & Newsletter ── */
  sendEmailCode: (email: string, purpose: 'register' | 'reset' | 'bind' = 'register') =>
    apiRequest<{ sent: boolean; expiresIn: number; resendAfter: number; devCode?: string }>('/api/auth/email/send', {
      method: 'POST',
      body: { email, purpose },
      silentAuth: true,
    }),
  bindEmail: (payload: { email: string; code: string }) =>
    apiRequest<{ email: string; emailVerified: boolean }>('/api/auth/email/bind', {
      method: 'POST',
      body: payload,
    }),
  resetPasswordByEmail: (payload: { email: string; code: string; newPassword: string }) =>
    apiRequest<{ reset: boolean }>('/api/auth/email/reset-password', {
      method: 'POST',
      body: payload,
      silentAuth: true,
    }),
  subscribeNewsletter: (email: string) =>
    apiRequest<{ subscribed: boolean; email: string }>('/api/newsletter/subscribe', {
      method: 'POST',
      body: { email },
      silentAuth: true,
    }),
  adminNewsletterStats: () =>
    apiRequest<{ smtpConfigured: boolean; active: number; unsubscribed: number; pending: number }>('/api/admin/newsletter/stats'),
  checkInvite: (code: string) =>
    apiRequest<{ valid: boolean }>('/api/auth/invites/check', {
      method: 'POST', body: { code }, silentAuth: true,
    }),
  listInvites: () =>
    apiRequest<{
      quota: number | null;
      usedCount: number;
      remaining: number | null;
      codes: Array<{
        id: string;
        code: string;
        maxUses: number;
        usedCount: number;
        note: string | null;
        isRevoked: boolean;
        expiresAt: string | null;
        createdAt: string;
      }>;
    }>('/api/auth/invites'),
  createInvite: (payload: { maxUses: number; note?: string; expiresInDays?: number }) =>
    apiRequest<{
      invite: {
        id: string;
        code: string;
        maxUses: number;
        usedCount: number;
        note: string | null;
        isRevoked: boolean;
        expiresAt: string | null;
        createdAt: string;
      };
      quota: number | null;
      usedCount: number;
      remaining: number | null;
    }>('/api/auth/invites', { method: 'POST', body: payload }),
  revokeInvite: (id: string) =>
    apiRequest<{ revoked: boolean; id: string }>(`/api/auth/invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  logout: () => apiRequest<{ loggedOut: boolean }>('/api/auth/logout', { method: 'POST', silentAuth: true }),
  changePassword: (payload: { currentPassword: string; newPassword: string }) =>
    apiRequest<{ updated: boolean }>('/api/auth/password', {
      method: 'POST',
      body: {
        oldPassword: payload.currentPassword,
        currentPassword: payload.currentPassword,
        newPassword: payload.newPassword,
      },
      silentAuth: true,
    }),

  // Blocks & Recommend & Posts
  listBlocks: (opts: Pick<RequestOptions, 'fresh'> = {}) =>
    apiRequest<{ blocks: BlockItem[] }>('/api/block/list', { cacheTtlMs: 15_000, fresh: opts.fresh }),
  getBlock: (params: { id?: string; slug?: string }) =>
    apiRequest<{ block: BlockItem }>('/api/block', { query: params, cacheTtlMs: 15_000 }),
  getRecommend: (params: { cursor?: string; limit?: number; block?: string; includePinned?: 0 | 1 } = {}) =>
    apiRequest<{ items: PostItem[]; nextCursor?: string | null; hasMore?: boolean; pinned?: PinnedItem[] }>(
      '/api/recommend',
      { query: params, cacheTtlMs: 10_000 }
    ),
  listPosts: (params: {
    q?: string;
    sort?: 'latest' | 'likes' | 'views';
    block?: string;
    tag?: string;
    series?: string;
    year?: number;
    month?: number;
    saved?: number;
    mine?: number;
    drafts?: number;
    liked?: number;
    ownerOnly?: 1;
    offset?: number;
    limit?: number;
  } = {}) =>
    apiRequest<{ items: PostItem[]; posts?: PostItem[]; nextOffset?: number | null; hasMore?: boolean }>(
      '/api/post',
      { query: params, cacheTtlMs: 10_000 }
    ),
  getPost: (idOrSlug: string, opts: Pick<RequestOptions, 'fresh'> = {}) => {
    const clean = idOrSlug.trim();
    const isNum = /^[1-9][0-9]{0,23}$/.test(clean);
    return apiRequest<{ post: PostItem; loginWall?: SiteConfig['loginWall']; canPin?: boolean; hasVoted?: boolean; votedIndex?: number | null; votedIndices?: number[] | null; isOwner?: boolean }>(
      '/api/post',
      { query: isNum ? { id: clean } : { slug: clean }, cacheTtlMs: 5_000, fresh: opts.fresh },
    );
  },
  createPost: (payload: {
    blockId?: string;
    block?: string;
    title: string;
    content: string;
    slug?: string | null;
    tags?: string[];
    seriesName?: string | null;
    status?: 'published' | 'draft' | 'scheduled';
    scheduledAt?: string | null;
    tocEnabled?: boolean;
    customSeo?: PostCustomSeoMeta | null;
    isAnonymous?: boolean;
    visibility?: PostVisibility;
    allowedUserIds?: string[];
    mediaIds?: string[];
    pollOptions?: string[];
    pollMultiple?: boolean;
    pollDurationHours?: number;
    pollExpiresAt?: string | null;
  }) =>
    apiRequest<{
      post: PostItem;
      status: PostStatus;
      message?: string;
      careNotice?: string | null;
      expAwarded?: number;
    }>('/api/post', { method: 'POST', body: payload }),
  updatePost: (payload: {
    id: string;
    title?: string;
    content?: string;
    slug?: string | null;
    tags?: string[];
    seriesName?: string | null;
    status?: 'published' | 'draft' | 'scheduled';
    scheduledAt?: string | null;
    tocEnabled?: boolean;
    customSeo?: PostCustomSeoMeta | null;
    revisionSummary?: string;
    mediaIds?: string[];
    visibility?: PostVisibility;
    allowedUserIds?: string[];
  }) =>
    apiRequest<{
      post: PostItem;
      status?: PostStatus;
      message?: string;
      updated?: boolean;
    }>('/api/post', { method: 'PATCH', body: payload }),
  togglePinPost: (payload: { postId: string }) =>
    apiRequest<{ pinned: boolean }>('/api/post/pin', { method: 'POST', body: { id: payload.postId } }),
  getComments: (postId: string, params: { limit?: number; offset?: number; rootId?: string; replyOffset?: number } = {}) =>
    apiRequest<{ items: CommentItem[]; comments?: CommentItem[]; total?: number; hasMore?: boolean; nextOffset?: number | null }>(
      '/api/post/comments',
      { query: { postId, id: postId, ...params }, cacheTtlMs: 10_000 }
    ),
  createComment: (payload: { postId: string; content: string; isAnonymous?: boolean; replyToId?: string }) =>
    apiRequest<{ comment: CommentItem; status?: PostStatus; message?: string; expAwarded?: number }>('/api/post/comments', {
      method: 'POST',
      body: payload,
    }),
  updatePostVisibility: (payload: { postId: string; visibility: PostVisibility; allowedUserIds?: string[] }) =>
    apiRequest<{ id: string; visibility: PostVisibility; allowedCount: number }>('/api/post', {
      method: 'PATCH',
      body: {
        id: payload.postId,
        visibility: payload.visibility,
        ...(payload.allowedUserIds ? { allowedUserIds: payload.allowedUserIds } : {}),
      },
    }),
  deletePost: (postId: string) =>
    apiRequest<{ deleted: boolean; id: string }>('/api/post', {
      method: 'DELETE',
      body: { id: postId },
    }),
  toggleLike: (postId: string) =>
    apiRequest<{ liked: boolean; likeCount: number }>('/api/like', {
      method: 'POST',
      body: { id: postId, targetId: postId },
    }),
  toggleBookmark: (postId: string) =>
    apiRequest<{ bookmarked: boolean }>('/api/bookmark', {
      method: 'POST',
      body: { id: postId, postId },
    }),
  castVote: (payload: { postId: string; optionIndex?: number; optionIndices?: number[] }) =>
    apiRequest<{ poll: PollData; votedIndex?: number; votedIndices?: number[] }>('/api/vote/cast', {
      method: 'POST',
      body: payload,
    }),
  search: (params: { q: string; sort?: 'latest' | 'hot'; block?: string; tag?: string; series?: string; limit?: number; offset?: number }) =>
    apiRequest<{ items: PostItem[]; posts?: PostItem[]; total?: number; hasMore: boolean; nextOffset: number | null }>('/api/search', { query: params }),

  /* ── Blog IA (Tags, Archives, Series, Custom Pages, Revisions, Extensions) ── */
  listTags: () => apiRequest<{ tags: TagItem[] }>('/api/tags', { cacheTtlMs: 20_000 }),
  createTag: (payload: { name: string; slug?: string; description?: string; color?: string }) =>
    apiRequest<{ tag: TagItem }>('/api/tags', { method: 'POST', body: payload }),
  deleteTag: (id: string) => apiRequest<{ deleted: boolean }>(`/api/tags/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listArchives: (cursor?: string) =>
    apiRequest<{
      nextCursor?: string | null;
      totalPosts: number;
      archives: Array<{
        year: number;
        month: number;
        key: string;
        items: Array<{ id: string; slug?: string | null; title: string; seriesName?: string | null; createdAt: string; viewCount?: number; likeCount?: number; commentCount?: number }>;
      }>;
    }>('/api/archives', { query: { cursor, limit: 100 }, cacheTtlMs: 20_000 }),
  listSeries: (cursor?: string) =>
    apiRequest<{
      nextCursor?: string | null;
      series: Array<{
        name: string;
        count: number;
        items: Array<{ id: string; slug?: string | null; title: string; createdAt: string }>;
      }>;
    }>('/api/series', { query: { cursor, limit: 100 }, cacheTtlMs: 20_000 }),
  listPages: () => apiRequest<{ pages: CustomPageItem[] }>('/api/pages', { cacheTtlMs: 30_000 }),
  getPage: (slug: string) => apiRequest<{ page: CustomPageItem }>(`/api/pages/${encodeURIComponent(slug)}`),
  adminListPages: () => apiRequest<{ pages: CustomPageItem[] }>('/api/admin/pages'),
  adminSavePage: (payload: Omit<CustomPageItem, 'id' | 'updatedAt'> & { id?: string }) =>
    apiRequest<{ page: CustomPageItem }>('/api/admin/pages', { method: 'POST', body: payload }),
  adminDeletePage: (id: string) =>
    apiRequest<{ deleted: boolean }>(`/api/admin/pages/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listPostRevisions: (postId: string) =>
    apiRequest<{ revisions: PostRevisionItem[] }>('/api/post/revisions', { query: { postId }, fresh: true }),
  rollbackPostRevision: (postId: string, revisionId: string) =>
    apiRequest<{ rolledBack: boolean; version: number; title: string; content: string }>('/api/post/revisions/rollback', {
      method: 'POST',
      body: { postId, revisionId },
    }),
  listWidgets: () =>
    apiRequest<{ widgets: Array<{ id: string; name: string; slot: string; title: string; content: string }> }>('/api/extensions/widgets', {
      cacheTtlMs: 30_000,
    }),
  adminListExtensions: () => apiRequest<{ extensions: RuntimeExtensionItem[] }>('/api/admin/extensions'),
  adminSaveExtension: (payload: { id?: string; name: string; kind: 'webhook' | 'widget'; enabled: boolean; config: Record<string, unknown> }) =>
    apiRequest<{ extension: RuntimeExtensionItem }>('/api/admin/extensions', { method: 'POST', body: payload }),
  adminDeleteExtension: (id: string) =>
    apiRequest<{ deleted: boolean }>(`/api/admin/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminTestExtension: (id: string) =>
    apiRequest<{ extension: RuntimeExtensionItem }>(`/api/admin/extensions/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  getUserProfile: (userId: string) =>
    apiRequest<{
      user: SessionUser & { bio?: string | null };
      totalViews?: number;
      stats?: {
        posts: number;
        likes: number;
        followerCount?: number;
        followingCount?: number;
      };
      followerCount?: number;
      followingCount?: number;
      isFollowing?: boolean;
      recentPosts?: PostItem[];
      posts?: PostItem[];
    }>('/api/user/profile', {
      query: { id: userId },
      cacheTtlMs: 10_000,
    }),
  followUser: (targetId: string) =>
    apiRequest<{ following: boolean; followerCount?: number }>('/api/follow', {
      method: 'POST',
      body: { targetId },
    }),
  unfollowUser: (targetId: string) =>
    apiRequest<{ following: boolean; followerCount?: number }>('/api/follow', {
      method: 'DELETE',
      query: { targetId },
      body: { targetId },
    }),
  getFollows: (userId?: string) =>
    apiRequest<{
      following: Array<{ id: string; name: string; username?: string | null; level?: number; nameColor?: string | null; avatarUrl?: string | null; role?: UserRole | null }>;
      followers: Array<{ id: string; name: string; username?: string | null; level?: number; nameColor?: string | null; avatarUrl?: string | null; role?: UserRole | null }>;
      followingCount: number;
      followerCount: number;
    }>('/api/follows', { query: userId ? { userId } : undefined }),

  // Upload (R2/S3/Local presign + multipart + complete + private read)
  presignUpload: (
    payload: {
      sha256: string;
      sizeBytes: number;
      mimeType: string;
      visibility: MediaVisibility;
      purpose?: 'post' | 'poster' | 'attachment';
      filename?: string;
      allowMultipart?: boolean;
    },
    options: Pick<RequestOptions, 'signal'> = {}
  ) => apiRequest<UploadPresignResult>('/api/upload/presign', { method: 'POST', body: payload, ...options }),
  presignMultipartParts: (
    payload: { mediaId: string; partNumbers: number[] },
    options: Pick<RequestOptions, 'signal'> = {}
  ) =>
    apiRequest<UploadMultipartPartUrlsResult>('/api/upload/multipart/part-url', {
      method: 'POST',
      body: payload,
      ...options,
    }),
  abortMultipartUpload: (payload: { mediaId: string }) =>
    apiRequest<{ aborted: boolean }>('/api/upload/multipart/abort', {
      method: 'POST',
      body: payload,
      timeoutMs: 10_000,
    }),
  completeUpload: (
    payload: { mediaId: string; parts?: UploadCompletedPart[] },
    options: Pick<RequestOptions, 'timeoutMs' | 'signal'> = {}
  ) =>
    apiRequest<UploadCompleteResult>('/api/upload/complete', { method: 'POST', body: payload, ...options }),
  getPrivateMediaUrl: (mediaId: string) =>
    apiRequest<{ url: string; expiresIn?: number }>(`/api/upload/private/${encodeURIComponent(mediaId)}`),

  // Community Report
  submitReport: (payload: {
    targetType: ReportTargetType;
    targetId: string;
    reasonCode: ReportReasonCode;
    detail?: string;
  }) => apiRequest<{ reported: boolean; autoFolded?: boolean; message?: string }>('/api/report', {
    method: 'POST',
    body: payload,
  }),

  // Quick Feedback (Issue -> dev DMs)
  submitFeedback: (payload: {
    category: FeedbackCategory;
    title: string;
    content: string;
    pageUrl?: string;
    contact?: string;
  }) => apiRequest<{ issueId: string; deliveredCount: number; message: string }>('/api/feedback', {
    method: 'POST',
    referrerPolicy: 'origin',
    body: payload,
  }),

  // Chat (single public room)
  getChatRooms: () => apiRequest<{ rooms: ChatRoomInfo[] }>('/api/chat/rooms', { cacheTtlMs: 5_000 }),
  getChatMessages: (
    params: {
      room?: ChatRoomId;
      before?: string;
      beforeId?: string;
      after?: string;
      afterId?: string;
      recallAfter?: string;
      limit?: number;
    } = {}
  ) =>
    apiRequest<{ items: ChatMessageItem[]; messages?: ChatMessageItem[]; deletedIds?: string[]; hasMore?: boolean }>(
      '/api/chat/messages',
      { query: { room: DEFAULT_CHAT_ROOM_ID, ...params } }
    ),
  sendChatMessage: (payload: { room?: ChatRoomId; content: string; replyToId?: string | null }) =>
    apiRequest<{ message: ChatMessageItem }>('/api/chat/messages', {
      method: 'POST',
      body: {
        room: payload.room ?? DEFAULT_CHAT_ROOM_ID,
        roomId: payload.room ?? DEFAULT_CHAT_ROOM_ID,
        content: payload.content,
        replyToId: payload.replyToId,
      },
    }),
  recallChatMessage: (id: string) =>
    apiRequest<{ recalled: boolean; id: string }>('/api/chat/messages', {
      method: 'DELETE',
      query: { id },
      body: { id },
    }),

  // Check-in
  getCheckinStatus: (opts: Pick<RequestOptions, 'fresh'> = {}) =>
    apiRequest<CheckinStatusData>('/api/checkin/status', { cacheTtlMs: 10_000, fresh: opts.fresh }),
  doCheckin: () =>
    apiRequest<{
      lastCheckinDate?: string;
      streak: number;
      totalCheckins: number;
      expAwarded: number;
      luckValue: number;
      luckTier: string;
      dailyQuote: string;
      level?: number;
      exp?: number;
    }>('/api/checkin', { method: 'POST' }),

  // Admin
  adminOverview: () => apiRequest<AdminOverviewData>('/api/admin/overview'),
  adminDownloadBackup: (options?: DownloadOptions) =>
    downloadFileRequest('/api/admin/backup', 'cardien-backup.json', options),
  adminCheckUpdate: (component: UpdateComponent = 'core') =>
    apiRequest<UpdateCheckResult>('/api/admin/update-check', { query: { component }, fresh: true }),
  adminUpdateStatus: () =>
    apiRequest<UpdateStatusResponse>('/api/admin/update-status', { fresh: true }),
  adminApplyUpdate: (payload: { component?: UpdateComponent; targetTag?: string } = {}) =>
    apiRequest<{
      triggered: boolean;
      request: {
        component: UpdateComponent;
        id: string;
        requestedAt: string;
        requestedBy: string;
        targetTag: string | null;
      };
    }>('/api/admin/update-apply', { method: 'POST', body: payload }),
  adminIpLogs: (params: { limit?: number; blockedOnly?: boolean } = {}) =>
    apiRequest<{ items: IpAccessLogItem[]; logs?: IpAccessLogItem[] }>('/api/admin/ip-logs', { query: params }),
  adminReviewQueue: (params: { status?: PostStatus | 'all'; cursor?: string; limit?: number } = {}) =>
    apiRequest<{ items: ReviewQueueItem[]; nextCursor?: string | null; hasMore?: boolean }>(
      '/api/admin/review-queue',
      { query: params }
    ),
  adminPostStatus: (payload: {
    postId: string;
    action: 'approve' | 'reject' | 'archive' | 'delete' | 'hide';
    reason?: string;
    banAuthor?: boolean;
  }) =>
    apiRequest<{
      updated: boolean;
      status?: PostStatus;
      bannedAuthor?: boolean;
      pendingMediaCount?: number;
    }>('/api/admin/post-status', {
      method: 'POST',
      timeoutMs: payload.action === 'approve' ? ATTACHMENT_VERIFY_TIMEOUT_MS : undefined,
      body: {
        id: payload.postId,
        action: payload.action,
        reason: payload.reason,
        banAuthor: payload.banAuthor,
      },
    }),
  adminListForbiddenWords: (params: { category?: string; q?: string } = {}) =>
    apiRequest<{ items: ForbiddenWordItem[]; words?: ForbiddenWordItem[] }>('/api/admin/forbidden-words', {
      query: params,
    }),
  adminAddForbiddenWords: (payload: {
    words: string[];
    category: ForbiddenWordCategory;
    action: ForbiddenWordAction;
  }) => apiRequest<{ added: number }>('/api/admin/forbidden-words', { method: 'POST', body: payload }),
  adminUpdateForbiddenWord: (payload: {
    id: string;
    category?: ForbiddenWordCategory;
    action?: ForbiddenWordAction;
    isEnabled?: boolean;
  }) => apiRequest<{ updated: boolean }>('/api/admin/forbidden-words', { method: 'PATCH', body: payload }),
  adminDeleteForbiddenWord: (id: string) =>
    apiRequest<{ deleted: boolean }>('/api/admin/forbidden-words', {
      method: 'DELETE',
      query: { id },
      body: { id },
    }),
  adminTestForbiddenWords: (payload: { title?: string; content: string }) =>
    apiRequest<{
      decision: string;
      matchedWords?: string[];
      hits?: Array<{ word: string; category: string; action: string }>;
      sanitizedText?: string;
      privacyHits?: string[];
    }>('/api/admin/forbidden-words/test', { method: 'POST', body: payload }),
  adminListUsers: (params: { q?: string; limit?: number; offset?: number } = {}) =>
    apiRequest<{ items: AdminUserItem[]; users?: AdminUserItem[]; total?: number; hasMore?: boolean; nextOffset?: number | null }>('/api/admin/users', {
      query: params,
    }),
  adminUpdateUser: (payload: {
    userId: string;
    isVerified?: boolean;
    isBanned?: boolean;
    banDurationSeconds?: number;
    bannedUntil?: string | null;
    isMuted?: boolean;
    level?: number;
    exp?: number;
    specialTitle?: string | null;
    name?: string;
    permissions?: string;
    role?: UserRole;
  }) =>
    apiRequest<{ user: AdminUserItem }>('/api/admin/users', {
      method: 'PATCH',
      body: { id: payload.userId, ...payload },
    }),
  adminListTitles: () =>
    apiRequest<{ items: CustomTitleItem[] }>('/api/admin/titles'),
  adminCreateTitle: (payload: { name: string; color: string }) =>
    apiRequest<CustomTitleItem>('/api/admin/titles', { method: 'POST', body: payload }),
  adminUpdateTitle: (payload: { id: string; name?: string; color?: string }) =>
    apiRequest<{ id: string; name: string; color: string; updated: boolean }>('/api/admin/titles', {
      method: 'PATCH',
      body: payload,
    }),
  adminDeleteTitle: (id: string) =>
    apiRequest<{ id: string; deleted: boolean }>('/api/admin/titles', {
      method: 'DELETE',
      body: { id },
    }),
  adminGrantTitle: (payload: { titleId: string; userIds: string[] }) =>
    apiRequest<{ granted: number; skipped: string[]; titleId: string }>('/api/admin/titles/grant', {
      method: 'POST',
      body: payload,
    }),
  adminRevokeTitle: (payload: { titleId: string; userIds: string[] }) =>
    apiRequest<{ revoked: number; titleId: string }>('/api/admin/titles/revoke', {
      method: 'POST',
      body: payload,
    }),
  adminUpdateConfig: (payload: SiteConfigUpdatePayload) =>
    apiRequest<{ config: SiteConfig }>('/api/admin/config', { method: 'PUT', body: payload }),
  adminCreateBlock: (payload: {
    slug: string;
    name: string;
    description?: string;
    isAnonymous?: boolean;
    isPrivate?: boolean;
    sortOrder?: number;
  }) => apiRequest<BlockItem>('/api/admin/blocks', { method: 'POST', body: payload }),
  adminUpdateBlock: (payload: {
    id: string;
    name?: string;
    description?: string;
    isAnonymous?: boolean;
    isPrivate?: boolean;
    sortOrder?: number;
  }) => apiRequest<BlockItem & { updated: boolean }>('/api/admin/blocks', { method: 'PATCH', body: payload }),
  adminDeleteBlock: (id: string) =>
    apiRequest<{ deleted: boolean; id: string }>('/api/admin/blocks', {
      method: 'DELETE',
      query: { id },
      body: { id },
    }),

  // Direct Messages & Notifications
  getUnreadCounts: (opts: Pick<RequestOptions, 'fresh'> = {}) =>
    apiRequest<{ unreadMessages: number; unreadNotifications: number }>('/api/messages/unread', {
      silentAuth: true, fresh: opts.fresh,
    }),
  listConversations: () =>
    apiRequest<{
      items: Array<{
        peerId: string;
        peerName: string;
        peerUsername?: string | null;
        peerRole?: UserRole | null;
        peerLevel: number;
        peerNameColor: string | null;
        peerAvatarUrl?: string | null;
        lastMessage: string;
        lastAt: string;
        unreadCount: number;
      }>;
    }>('/api/messages/conversations'),
  getConversationMessages: (peerId: string, params?: { after?: string; afterId?: string; before?: string; beforeId?: string }) =>
    apiRequest<{
      hasMore: boolean;
      remainingUnread: number;
      peer: {
        id: string;
        name: string;
        username?: string | null;
        role?: UserRole | null;
        level: number;
        nameColor: string | null;
        avatarUrl?: string | null;
      };
      items: Array<{
        id: string;
        senderId: string;
        recipientId: string;
        content: string;
        isRead: boolean;
        createdAt: string;
      }>;
    }>(`/api/messages/with/${encodeURIComponent(peerId)}`, { query: params }),
  sendDirectMessage: (payload: { toUserId?: string; toAccount?: string; content: string }) =>
    apiRequest<{
      message: {
        id: string;
        senderId: string;
        recipientId: string;
        content: string;
        isRead: boolean;
        createdAt: string;
      };
      peerId: string;
    }>('/api/messages', { method: 'POST', body: payload }),
  listNotifications: () =>
    apiRequest<{
      items: Array<{
        id: string;
        type: string;
        title: string;
        body: string;
        link: string | null;
        isRead: boolean;
        createdAt: string;
      }>;
    }>('/api/notifications'),
  markNotificationsRead: (id?: string) =>
    apiRequest<{ ok: boolean }>('/api/notifications/read', {
      method: 'POST',
      body: id ? { id } : {},
    }),

  /* ── 玩具板块：机房极速快传 / 默契考验 / 真心话挑战 ── */
  createTransferText: (payload: { textContent: string; ttlMinutes?: 10 | 60 | 1440 }) =>
    apiRequest<{ code: string; expiresAt: string; hasText: boolean; hasFile: boolean }>('/api/toys/transfer', {
      method: 'POST',
      body: payload,
    }),
  uploadTransferFile: (formData: FormData) =>
    apiRequest<{
      code: string;
      expiresAt: string;
      hasText: boolean;
      hasFile: boolean;
      fileName?: string | null;
      fileSize?: number | null;
    }>('/api/toys/transfer/file', {
      method: 'POST',
      body: formData,
    }),
  getTransfer: (code: string) =>
    apiRequest<{
      code: string;
      textContent: string | null;
      fileName: string | null;
      fileMime: string | null;
      fileSize: number | null;
      expiresAt: string;
      createdAt: string;
    }>('/api/toys/transfer', { query: { code }, fresh: true }),

  listQuizzes: (limit = 20) =>
    apiRequest<{
      quizzes: Array<{
        id: string;
        code: string;
        title: string;
        attemptCount: number;
        createdAt: string;
        authorId: string;
        authorName: string;
        authorAvatarUrl: string | null;
      }>;
      leaderboard: Array<{
        id: string;
        takerName: string;
        score: number;
        correctCount: number;
        createdAt: string;
        quizTitle: string;
        authorName: string;
      }>;
    }>('/api/toys/quizzes', { query: { limit }, fresh: true }),
  createQuiz: (payload: {
    title: string;
    questions: Array<{ prompt: string; options: string[]; correctIndex: number }>;
  }) =>
    apiRequest<{ id: string; code: string; title: string; createdAt: string }>('/api/toys/quiz', {
      method: 'POST',
      body: payload,
    }),
  updateQuizTitle: (id: string, title: string) =>
    apiRequest<{ id: string; code: string; title: string }>(`/api/toys/quiz/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { title },
    }),
  getQuiz: (code: string) =>
    apiRequest<{
      isOwner?: boolean;
      quiz: {
        id: string;
        code: string;
        title: string;
        authorId: string;
        authorName: string;
        authorAvatarUrl: string | null;
        attemptCount: number;
        createdAt: string;
        questions: Array<{ prompt: string; options: string[] }>;
      };
      leaderboard: Array<{
        id: string;
        takerName: string;
        score: number;
        correctCount: number;
        createdAt: string;
      }>;
    }>('/api/toys/quiz', { query: { code }, fresh: true }),
  submitQuiz: (payload: { code: string; takerName?: string; answers: number[] }) =>
    apiRequest<{
      score: number;
      correctCount: number;
      total: number;
      takerName: string;
      results: Array<{
        prompt: string;
        options: string[];
        chosenIndex: number;
        correctIndex: number;
        isCorrect: boolean;
      }>;
    }>('/api/toys/quiz/submit', { method: 'POST', body: payload }),

  listChallenges: (limit = 24) =>
    apiRequest<{
      items: Array<{
        id: string;
        code: string;
        theme: string;
        description: string;
        questionCount: number;
        answeredCount: number;
        createdAt: string;
        authorId: string;
        authorName: string;
        authorAvatarUrl: string | null;
      }>;
    }>('/api/toys/amas', { query: { limit }, fresh: true }),
  createChallenge: (payload: { theme: string; description?: string }) =>
    apiRequest<{ id: string; code: string; theme: string; description: string; createdAt: string }>(
      '/api/toys/ama',
      { method: 'POST', body: payload }
    ),
  getChallenge: (code: string) =>
    apiRequest<{
      challenge: {
        id: string;
        code: string;
        theme: string;
        description: string;
        questionCount: number;
        answeredCount: number;
        createdAt: string;
        authorId: string;
        authorName: string;
        authorAvatarUrl: string | null;
      };
      isOwner: boolean;
      answeredQuestions: Array<{
        id: string;
        content: string;
        answer: string | null;
        answeredAt: string | null;
        createdAt: string;
      }>;
      pendingQuestions: Array<{
        id: string;
        content: string;
        createdAt: string;
      }>;
    }>('/api/toys/ama', { query: { code }, fresh: true }),
  askChallengeQuestion: (payload: { code: string; content: string }) =>
    apiRequest<{ id: string; createdAt: string }>('/api/toys/ama/ask', {
      method: 'POST',
      body: payload,
    }),
  answerChallengeQuestion: (payload: { questionId: string; answer: string }) =>
    apiRequest<{ id: string; answer: string; answeredAt: string }>('/api/toys/ama/answer', {
      method: 'POST',
      body: payload,
    }),
  deleteChallengeQuestion: (id: string) =>
    apiRequest<{ deleted: boolean }>('/api/toys/ama/question', {
      method: 'DELETE',
      query: { id },
    }),
};
