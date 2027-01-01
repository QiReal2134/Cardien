/* ==========================================================================
   Shared Domain Constants · 登录墙、审核档位、举报编码、聊天室、媒体白名单与错误码
   ========================================================================== */

import { FORUM_PLUGINS, type PluginFlags } from './plugins';

/* ---------- 登录墙、主题与注册模式 ---------- */

export const LOGIN_WALL_MODES = ['none', 'soft', 'hard'] as const;
export type LoginWallMode = (typeof LOGIN_WALL_MODES)[number];

export const REGISTRATION_MODES = ['account', 'sms', 'email'] as const;
export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

export const SETUP_PRESETS = ['forum', 'legacy'] as const;
export type SetupPreset = (typeof SETUP_PRESETS)[number];
export const SITE_MODES = ['forum', 'blog'] as const;
export type SiteMode = (typeof SITE_MODES)[number];

export const SITE_THEMES = ['light', 'dark'] as const;
export type SiteTheme = (typeof SITE_THEMES)[number];

export const THEME_PRESETS = ['default', 'editorial', 'midnight', 'forest', 'sunset'] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];

export interface CustomNavLink {
  id: string;
  label: string;
  url: string;
  newTab?: boolean;
}

export const MAX_CUSTOM_NAV_LINKS = 10;
export const MAX_CUSTOM_CSS_LENGTH = 16_000;

export const ALLOWED_PER_PAGE = [10, 20, 30, 50] as const;

/* ---------- 四档审核策略与四层内容审查 ---------- */

export const MODERATION_MODES = ['normal', 'strict_anon', 'night_guard', 'lockdown'] as const;
export type ModerationMode = (typeof MODERATION_MODES)[number];

export const DEFAULT_MODERATION_MODE: ModerationMode = 'strict_anon';
export const DEFAULT_NIGHT_GUARD_WINDOW = '23:00-07:00';
export const STRICT_ANON_NEW_USER_POST_THRESHOLD = 3;

export const MODERATION_DECISIONS = ['pass', 'replace', 'review', 'block'] as const;
export type ModerationDecision = (typeof MODERATION_DECISIONS)[number];

export const MODERATION_STAGES = [
  'local_ac',
  'tms',
  'ims',
  'aliyun_text',
  'aliyun_image',
  'llm',
  'human',
  'report_fold',
] as const;
export type ModerationStage = (typeof MODERATION_STAGES)[number];

export const MODERATION_RISK_TAGS = [
  'bullying',
  'doxxing',
  'self_harm',
  'spam',
  'nsfw',
  'privacy',
  'forbidden_word',
  'none',
] as const;
export type ModerationRiskTag = (typeof MODERATION_RISK_TAGS)[number];

export const FORBIDDEN_WORD_CATEGORIES = ['general', 'spam', 'abuse', 'sensitive'] as const;
export type ForbiddenWordCategory = (typeof FORBIDDEN_WORD_CATEGORIES)[number];

export const FORBIDDEN_WORD_ACTIONS = ['block', 'review', 'replace'] as const;
export type ForbiddenWordAction = (typeof FORBIDDEN_WORD_ACTIONS)[number];

/* ---------- 帖子与板块 ---------- */

export const POST_VISIBILITIES = ['public', 'private', 'selected'] as const;
export type PostVisibility = (typeof POST_VISIBILITIES)[number];

export const POST_STATUSES = ['published', 'pending', 'rejected', 'folded', 'draft', 'scheduled'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export const MAX_TAGS_PER_POST = 8;
export const MAX_TAG_NAME_LENGTH = 24;
export const MAX_SERIES_NAME_LENGTH = 60;
export const POST_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,118}[a-z0-9]$|^[a-z0-9]$/;

export interface PostCustomSeo {
  metaTitle?: string;
  metaDescription?: string;
  keywords?: string;
  canonicalUrl?: string;
}

export const ADMIN_POST_ACTIONS = ['approve', 'reject', 'archive', 'delete', 'hide'] as const;
export type AdminPostAction = (typeof ADMIN_POST_ACTIONS)[number];

export const PIN_TARGET_TYPES = ['post', 'timeline', 'vote'] as const;
export type PinTargetType = (typeof PIN_TARGET_TYPES)[number];

/* 板块不再预设：站点初始化后由站长在后台自行新建 */

export const MAX_POST_TITLE_LENGTH = 80;
export const MAX_POST_CONTENT_LENGTH = 20_000;
export const MAX_COMMENT_LENGTH = 1_000;
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 6;
export const MAX_POLL_OPTION_LENGTH = 60;

export function isValidPostId(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return /^[1-9][0-9]{0,23}$/.test(raw.trim());
}

/* ---------- 认证与会话常量 ---------- */

export const SESSION_COOKIE_NAME = 'cardien_session';
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
/** 登录与「当前密码」校验的宽松上限：兼容历史长密码，仅用于防滥用 */
export const MAX_PASSWORD_INPUT_LENGTH = 128;
export const MAX_SESSIONS_PER_USER = 5;
export const SESSION_REMEMBER_MAX_AGE_SEC = 14 * 86400;
export const SESSION_SHORT_MAX_AGE_SEC = 86400;
export const MAX_JSON_BODY_BYTES = 256 * 1024; // 256 KB
export const PHONE_VERIFICATION_CODE_TTL_SEC = 5 * 60;
export const PHONE_VERIFICATION_RESEND_COOLDOWN_SEC = 60;
export const PHONE_VERIFICATION_MAX_ATTEMPTS = 5;

export const RESERVED_NICKNAMES: readonly string[] = [
  '站长',
  '管理员',
  '超级管理员',
  '系统',
  '官方',
  '匿名',
  '匿名用户',
  '官方公告',
  'admin',
  'administrator',
  'ownner',
  'owner',
  'banned',
  'root',
  'system',
] as const;

export const RESERVED_NICKNAME_SET: ReadonlySet<string> = new Set<string>(RESERVED_NICKNAMES);

/* ---------- 昵称与 @handle（username） ---------- */

/**
 * @handle 改名冷却：两次改名之间至少间隔这么多天。
 * 昵称（name）不受限，可随时修改。
 */
export const USERNAME_CHANGE_COOLDOWN_DAYS = 30;

/** @handle 允许的字符：字母 / 数字 / 下划线 / 中文（1–32 位，不含空白） */
export const USERNAME_PATTERN = /^[\p{L}\p{N}_]{1,32}$/u;

/* ---------- 自定义称号库（管理员创建 → 批量授予） ---------- */

export const MAX_CUSTOM_TITLES_PER_USER = 6;
export const CUSTOM_TITLE_NAME_MAX_LENGTH = 12;
export const CUSTOM_TITLE_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** 称号预设色板（与 TDesign 色板对齐，兼顾亮/暗模式对比度） */
export const CUSTOM_TITLE_COLOR_PRESETS: readonly string[] = [
  '#0052D9',
  '#366EF4',
  '#008858',
  '#BE5A00',
  '#D54941',
  '#946600',
  '#8E56DD',
  '#0594FA',
] as const;

/* ---------- 举报与社区自动熔断 ---------- */

export const REPORT_TARGET_TYPES = ['post', 'comment', 'chat_message'] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_REASON_CODES = [
  'spam',
  'abuse',
  'bullying',
  'doxxing',
  'nsfw',
  'illegal',
  'misinformation',
  'other',
] as const;
export type ReportReasonCode = (typeof REPORT_REASON_CODES)[number];

export const REPORT_REASON_LABELS: Readonly<Record<ReportReasonCode, string>> = {
  spam: '广告刷屏 / 引流推广',
  abuse: '人身攻击 / 辱骂引战',
  bullying: '霸凌骚扰 / 造谣挂人',
  doxxing: '隐私泄露 / 开盒曝光',
  nsfw: '色情低俗 / 不适内容',
  illegal: '违法违规 / 违禁交易',
  misinformation: '不实信息 / 虚假谣言',
  other: '其他不当内容',
};

export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** 收到 >= 3 个不同实名正常用户举报时自动折叠并推送管理员 Webhook */
export const REPORT_AUTO_FOLD_THRESHOLD = 3;

/* ---------- 问题反馈系统（快捷 Issue 反馈 -> dev 私信统一接收） ---------- */

export const FEEDBACK_CATEGORIES = [
  'bug',
  'ux',
  'feature',
  'security',
  'other',
] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export const FEEDBACK_CATEGORY_LABELS: Readonly<Record<FeedbackCategory, string>> = {
  bug: '功能异常 / Bug',
  ux: '界面体验 / 建议',
  feature: '新功能需求',
  security: '安全漏洞',
  other: '其他问题',
};

export const FEEDBACK_LIMITS = {
  TITLE_MIN: 2,
  TITLE_MAX: 80,
  CONTENT_MIN: 5,
  CONTENT_MAX: 1000,
  PAGE_URL_MAX: 200,
  CONTACT_MAX: 100,
  USER_COOLDOWN_MS: 60_000,
  USER_DAILY_MAX: 5,
  IP_10M_MAX: 3,
  IP_DAILY_MAX: 10,
  DUPLICATE_WINDOW_SEC: 600,
  MAX_DEV_RECIPIENTS: 20,
} as const;

/* ---------- 聊天室常量（唯一公共聊天室） ---------- */

export const DEFAULT_CHAT_ROOM_ID = 'public' as const;
export const CHAT_ROOM_IDS = [DEFAULT_CHAT_ROOM_ID] as const;
export type ChatRoomId = (typeof CHAT_ROOM_IDS)[number];

export interface ChatRoomMeta {
  readonly id: ChatRoomId;
  readonly name: string;
}

export const CHAT_ROOMS: readonly ChatRoomMeta[] = [
  {
    id: DEFAULT_CHAT_ROOM_ID,
    name: '公共聊天室',
  },
] as const;

export const CHAT_ROOM_SET: ReadonlySet<string> = new Set<string>(CHAT_ROOM_IDS);
export const CHAT_MAX_MESSAGE_LENGTH = 500;
export const CHAT_MODERATION_STATUSES = ['approved', 'pending', 'recalled', 'blocked'] as const;
export type ChatModerationStatus = (typeof CHAT_MODERATION_STATUSES)[number];

/* ---------- 图片上传与 R2 媒体白名单（严禁 SVG） ---------- */

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/webp',
  'image/jpeg',
  'image/png',
  'image/gif',
] as const;
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);

/** 显式拒绝的危险 MIME（特别是 SVG 可携带内联 XSS 脚本） */
export const FORBIDDEN_IMAGE_MIME_TYPES = [
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
] as const;

export const IMAGE_MIME_TO_EXT: Readonly<Record<AllowedImageMimeType, string>> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
};

/* ---------- 富媒体扩展白名单（音频 / 视频 / 通用文档附件，严禁 SVG/HTML/可执行脚本） ---------- */

export const ALLOWED_AUDIO_MIME_TYPES = [
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/mp4',
] as const;

export const ALLOWED_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
] as const;

export const ALLOWED_FILE_MIME_TYPES = [
  'application/pdf',
  'application/zip',
  'text/plain',
  'text/markdown',
] as const;

export const ALLOWED_UPLOAD_MIME_TYPES = [
  ...ALLOWED_IMAGE_MIME_TYPES,
  ...ALLOWED_AUDIO_MIME_TYPES,
  ...ALLOWED_VIDEO_MIME_TYPES,
  ...ALLOWED_FILE_MIME_TYPES,
] as const;
export type AllowedUploadMimeType = (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];
export const ALLOWED_UPLOAD_MIME_SET: ReadonlySet<string> = new Set<string>(ALLOWED_UPLOAD_MIME_TYPES);

export const UPLOAD_MIME_TO_EXT: Readonly<Record<AllowedUploadMimeType, string>> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/webm': 'weba',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

/** 存储与传输的硬上限。用户实际可上传的音视频和附件大小由 getAttachmentSizeLimit 决定。 */
export const MAX_ATTACHMENT_SIZE_BYTES = 1024 ** 3;
/** 大于该阈值且客户端声明支持分片时，自动切换为分片直传，绕开 CDN/ESA/Nginx 单请求体上限（如 100–500 MB）。 */
export const MULTIPART_UPLOAD_THRESHOLD_BYTES = 20 * 1024 * 1024;
/** 单分片大小（16 MiB，满足 S3 >= 5 MiB 规范；1 GiB 共 64 片）。 */
export const MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024;
export const MULTIPART_MAX_PARTS = 200;
export const PRESIGN_MULTIPART_PART_EXPIRES_SEC = 300;
/** 签名只限制开始上传的时间。大文件的传输与完成校验分别计时。 */
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60 * 60_000;
export const ATTACHMENT_VERIFY_TIMEOUT_MS = 5 * 60_000;

export const MEDIA_VISIBILITIES = ['public', 'private'] as const;
export type MediaVisibility = (typeof MEDIA_VISIBILITIES)[number];

export const MEDIA_STATUSES = ['quarantine', 'approved', 'review', 'blocked'] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB 硬上限
export const RECOMMENDED_COMPRESSED_IMAGE_BYTES = 150 * 1024; // 前端 WebP 压缩目标 150 KB
export const MAX_IMAGES_PER_POST = 9;
export const MAX_UPLOADS_PER_DAY = 30;
export const DEFAULT_MEDIA_MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB 软熔断
export const PRESIGN_UPLOAD_EXPIRES_SEC = 60;
export const PRESIGN_READ_EXPIRES_SEC = 300;

/* ---------- 站点默认配置与推荐权重 ---------- */

export interface RecommendWeights {
  like: number;
  comment: number;
  follow: number;
  block: number;
  time: number;
  random: number;
}

export interface RecommendTypeBonus {
  post: number;
  confession: number;
  timeline: number;
  vote: number;
}

export interface PosterSlide {
  url: string;
  link: string;
}

/* ---------- 鸣谢（站长在后台自行填写） ---------- */

export interface CreditEntry {
  /** 姓名 / 昵称 */
  name: string;
  /** 说明文字，支持多行 */
  description: string;
  /** 头像地址（https:// 或站内相对路径，留空则显示占位头像） */
  avatarUrl: string;
}

export const MAX_CREDIT_ENTRIES = 20;
export const MAX_CREDIT_NAME_LENGTH = 24;
export const MAX_CREDIT_DESCRIPTION_LENGTH = 300;

export interface SiteConfig {
  siteMode: SiteMode;
  siteName: string;
  siteIntro: string;
  siteTheme: SiteTheme;
  loginWall: LoginWallMode;
  allowAnonymous: boolean;
  campusTopicsEnabled: boolean;
  perPage: number;
  posterEnabled: boolean;
  posterSlides: PosterSlide[];
  archiveDays: number;
  moderationMode: ModerationMode;
  nightGuardWindow: string;
  recommendWeights: RecommendWeights;
  recommendTypeBonus: RecommendTypeBonus;
  /** 聊天室显示名称（站长可改） */
  chatRoomName: string;
  /** 举报理由文案（键为固定理由码，文案由站长维护） */
  reportReasonLabels: Record<ReportReasonCode, string>;
  /** 反馈分类文案（键为固定分类码，文案由站长维护） */
  feedbackCategoryLabels: Record<FeedbackCategory, string>;
  /** 鸣谢开关（关闭后前台不展示） */
  creditsEnabled: boolean;
  /** 鸣谢标题 */
  creditsTitle: string;
  /** 鸣谢名单（站长在后台自行填写） */
  credits: CreditEntry[];
  /** 注册是否必须填写邀请码（关闭后邀请码为选填） */
  requireInviteCode: boolean;
  /** 注册模式（账号密码 / 手机短信验证码 / 邮箱验证码） */
  registrationMode: RegistrationMode;
  /** 主题皮肤预设 */
  themePreset?: ThemePreset;
  /** 自定义主题 CSS */
  customCss?: string;
  /** 自定义顶部/侧边导航链接 */
  customNavLinks?: CustomNavLink[];
  /** 内置功能模块开关 */
  plugins: PluginFlags;
}

export const LEGACY_POSTER_SLIDES: readonly PosterSlide[] = [{ url: '/poster-default.png', link: '' }];

export const DEFAULT_RECOMMEND_WEIGHTS: Readonly<RecommendWeights> = {
  like: 2,
  comment: 3,
  follow: 4,
  block: 2,
  time: 5,
  random: 1,
};

export const DEFAULT_RECOMMEND_TYPE_BONUS: Readonly<RecommendTypeBonus> = {
  post: 0,
  confession: 5,
  timeline: 8,
  vote: 6,
};

export const DEFAULT_SITE_CONFIG: Readonly<SiteConfig> = {
  siteMode: 'forum',
  siteName: 'Cardien',
  siteIntro: '分享与讨论的社区',
  siteTheme: 'light',
  loginWall: 'none',
  allowAnonymous: false,
  campusTopicsEnabled: true,
  perPage: 20,
  posterEnabled: false,
  posterSlides: [],
  archiveDays: 365,
  moderationMode: DEFAULT_MODERATION_MODE,
  nightGuardWindow: DEFAULT_NIGHT_GUARD_WINDOW,
  recommendWeights: { ...DEFAULT_RECOMMEND_WEIGHTS },
  recommendTypeBonus: { ...DEFAULT_RECOMMEND_TYPE_BONUS },
  chatRoomName: '公共聊天室',
  reportReasonLabels: { ...REPORT_REASON_LABELS },
  feedbackCategoryLabels: { ...FEEDBACK_CATEGORY_LABELS },
  creditsEnabled: false,
  creditsTitle: '鸣谢',
  credits: [],
  requireInviteCode: false,
  registrationMode: 'account',
  themePreset: 'default',
  customCss: '',
  customNavLinks: [],
  plugins: { ...FORUM_PLUGINS },
};

/* ---------- 统一错误码 ---------- */

export const ERROR_CODES = {
  // 认证与权限
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  LOGIN_WALL_REQUIRED: 'LOGIN_WALL_REQUIRED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  USER_BANNED: 'USER_BANNED',
  ACCOUNT_EXISTS: 'ACCOUNT_EXISTS',
  INVALID_PHONE: 'INVALID_PHONE',
  PHONE_ALREADY_REGISTERED: 'PHONE_ALREADY_REGISTERED',
  INVALID_PHONE_CODE: 'INVALID_PHONE_CODE',
  PHONE_CODE_EXPIRED: 'PHONE_CODE_EXPIRED',
  SMS_SEND_FAILED: 'SMS_SEND_FAILED',
  INVALID_INVITE_CODE: 'INVALID_INVITE_CODE',
  INVITE_QUOTA_EXCEEDED: 'INVITE_QUOTA_EXCEEDED',
  INVALID_PASSWORD: 'INVALID_PASSWORD',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  SAME_PASSWORD: 'SAME_PASSWORD',
  RESERVED_NAME: 'RESERVED_NAME',
  USERNAME_CHANGE_COOLDOWN: 'USERNAME_CHANGE_COOLDOWN',
  TITLE_LIMIT_EXCEEDED: 'TITLE_LIMIT_EXCEEDED',

  // 初始化与系统安全
  NOT_INITIALIZED: 'NOT_INITIALIZED',
  ALREADY_INITIALIZED: 'ALREADY_INITIALIZED',
  SETUP_TOKEN_REQUIRED: 'SETUP_TOKEN_REQUIRED',
  CSRF_REJECTED: 'CSRF_REJECTED',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',

  // 校验与资源
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_ID: 'INVALID_ID',
  MISSING_ID: 'MISSING_ID',
  INVALID_BLOCK: 'INVALID_BLOCK',
  INVALID_ROOM: 'INVALID_ROOM',
  INVALID_POLL: 'INVALID_POLL',
  INVALID_OPTION: 'INVALID_OPTION',
  INVALID_ACTION: 'INVALID_ACTION',
  INVALID_OPERATION: 'INVALID_OPERATION',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  ALREADY_VOTED: 'ALREADY_VOTED',
  ALREADY_PINNED: 'ALREADY_PINNED',
  ALREADY_CHECKED_IN: 'ALREADY_CHECKED_IN',
  ALREADY_REPORTED: 'ALREADY_REPORTED',

  // 内容安全与媒体上传
  FORBIDDEN_WORD: 'FORBIDDEN_WORD',
  CONTENT_BLOCKED: 'CONTENT_BLOCKED',
  DUPLICATE_SPAM: 'DUPLICATE_SPAM',
  INVALID_MIME_TYPE: 'INVALID_MIME_TYPE',
  INVALID_MAGIC_BYTES: 'INVALID_MAGIC_BYTES',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  MEDIA_NOT_READY: 'MEDIA_NOT_READY',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  FEEDBACK_UNAVAILABLE: 'FEEDBACK_UNAVAILABLE',

  // 自动更新
  UPDATE_UNAVAILABLE: 'UPDATE_UNAVAILABLE',
  UPDATE_IN_PROGRESS: 'UPDATE_IN_PROGRESS',

  // 服务端内部错误
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ERROR_CODE_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  UNAUTHORIZED: '请先登录',
  FORBIDDEN: '当前账号无权执行该操作',
  LOGIN_WALL_REQUIRED: '请先登录后继续浏览',
  INVALID_CREDENTIALS: '账号或密码不正确，请核对后重试',
  USER_BANNED: '该账号已被限制登录',
  ACCOUNT_EXISTS: '该用户名或手机号已被占用，请更换',
  INVALID_PHONE: '请输入有效的 11 位手机号',
  PHONE_ALREADY_REGISTERED: '该手机号已注册，请直接登录',
  INVALID_PHONE_CODE: '短信验证码不正确或已使用',
  PHONE_CODE_EXPIRED: '短信验证码已过期，请重新获取',
  SMS_SEND_FAILED: '短信发送失败，请稍后重试',
  INVALID_INVITE_CODE: '注册邀请码无效或缺失',
  INVITE_QUOTA_EXCEEDED: '邀请次数已用尽或超出可用额度',
  INVALID_PASSWORD: '当前密码不正确',
  WEAK_PASSWORD: `密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`,
  SAME_PASSWORD: '新密码不能与当前密码相同',
  RESERVED_NAME: '该昵称为系统保留名称，请更换其他昵称',
  USERNAME_CHANGE_COOLDOWN: '@ 名称每 30 天只能修改一次',
  TITLE_LIMIT_EXCEEDED: '该用户持有的称号数量已达上限',

  NOT_INITIALIZED: '站点尚未完成初始化',
  ALREADY_INITIALIZED: '站点已完成初始化',
  SETUP_TOKEN_REQUIRED: '生产模式需要配置并提供有效的初始化令牌',
  CSRF_REJECTED: '请求来源校验未通过，请刷新页面后重试',
  UNSUPPORTED_MEDIA_TYPE: '请求体必须为 application/json 格式',
  PAYLOAD_TOO_LARGE: '请求内容超出大小限制',
  RATE_LIMITED: '操作过于频繁，请稍后再试',

  VALIDATION_ERROR: '提交的数据格式不符合要求',
  INVALID_INPUT: '输入参数无效，请检查后重试',
  INVALID_ID: '无效的资源标识',
  MISSING_ID: '缺少必要的资源标识',
  INVALID_BLOCK: '指定的板块不存在',
  INVALID_ROOM: '聊天室不存在',
  INVALID_POLL: '投票选项配置无效',
  INVALID_OPTION: '无效的投票选项',
  INVALID_ACTION: '未知的操作类型',
  INVALID_OPERATION: '不允许执行该操作',
  NOT_FOUND: '请求的资源不存在或无权查看',
  CONFLICT: '数据状态已变更，请刷新后重试',
  ALREADY_VOTED: '你已经参与过该投票',
  ALREADY_PINNED: '该内容已处于置顶状态',
  ALREADY_CHECKED_IN: '今日已完成签到，明天再来吧',
  ALREADY_REPORTED: '你已经举报过该内容，请等待管理员处理',

  FORBIDDEN_WORD: '内容疑似包含不当或违规信息，请修改后重试',
  CONTENT_BLOCKED: '内容疑似包含不当或隐私信息，暂无法发布',
  DUPLICATE_SPAM: '短时间内请勿重复发送相同内容',
  INVALID_MIME_TYPE: '仅支持 WebP / JPG / PNG / GIF 图片格式',
  INVALID_MAGIC_BYTES: '图片文件校验未通过，请重新选择真实图片文件',
  FILE_TOO_LARGE: '文件大小超出限制',
  QUOTA_EXCEEDED: '上传配额已达上限，请稍后再试',
  MEDIA_NOT_READY: '图片尚未完成上传或安全校验',
  STORAGE_UNAVAILABLE: '图片存储服务暂未配置或不可用',
  FEEDBACK_UNAVAILABLE: '暂无反馈接收人，反馈未送达',

  UPDATE_UNAVAILABLE: '自动更新尚未部署，请先在服务器安装 cardien-update 单元',
  UPDATE_IN_PROGRESS: '已有更新任务正在执行',

  INTERNAL_ERROR: '服务暂时开小差，请稍后再试',
};
