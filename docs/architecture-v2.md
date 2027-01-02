# Cardien 核心与 GXSC 扩展架构

> **文档状态**：实现现状说明（以当前代码为准，非设计蓝图）
> **部署栈**：单机部署 — Nginx（TLS / 静态资源 / `/api` 反代）+ Node.js 22 常驻进程（Hono）+ 自建 PostgreSQL + Cloudflare R2；前端 Vite 6 / Vue 3，ORM 为 Drizzle
> **代码入口**：`server/prod-server.ts`（生产常驻入口）、`server/app.ts`（Hono 应用工厂）、`web/src/api/client.ts`（前端请求客户端）
> **可选扩展**：物理安装、模块开关和兼容策略见 [docs/plugins.md](plugins.md)

---

## 组件边界与站点模式

Cardien 核心独立提供校园墙、内容存储、评论、账号及审核。GXSC-plugin 是编译时可选的本地源码组件。主工作区包含两者，`npm run components:pack` 产出独立的 `dist/Cardien` 和 `dist/GXSC-plugin`。核心通过共享、服务端、前端的 installed 入口接入扩展，无扩展时由空实现接替。新能力不应从核心直接静态导入扩展目录。

校园墙使用 `posts.post_kind` 区分说说（`moment`）和长文（`article`）。迁移 `0026_post_kind.sql` 将历史帖子归为长文。创建说说时，服务端从正文生成兼容标题。长文需要用户填写标题。编辑沿用原类型。列表、搜索和推荐接口按可选的 `postKind` 参数在分页前筛选内容。

配置接口为旧客户端固定返回 `siteMode: "forum"`。权限由全站发帖权限与板块权限共同决定。公开页面、RSS 和站点地图按原有登录墙与可见范围收录各成员的内容。详情页结构化数据使用 `DiscussionForumPosting`。

## 1. 总体架构

```mermaid
flowchart TB
    User["用户 / 管理员（微信 / QQ WebView / 手机 / PC）"]

    subgraph Server["单台服务器"]
        Nginx["Nginx：TLS 终止 / 静态资源 / 安全响应头 / /api 反代"]
        Node["Node.js 22 常驻进程：Hono API（127.0.0.1:8788，systemd 守护）"]
        MemKV["进程内内存 KV（配置 / 词库 / 限流计数，单实例）"]
        PG["自建 PostgreSQL（33 张业务表）"]
    end

    subgraph External["外部服务"]
        R2["Cloudflare R2 私有桶（quarantine/ + approved/）"]
    end

    subgraph Mod["内容安全与告警"]
        AC["本地 AC 自动机 + 隐私/引流正则"]
        TMS["腾讯云 TMS / IMS（文本 + 图片 OCR）"]
        LLM["轻量 LLM（霸凌 / 开盒 / 自伤语义复核）"]
        Hook["管理员 Webhook（企微 / 飞书 / 钉钉）"]
    end

    User -->|"同源 HTTPS"| Nginx
    Nginx -->|"静态文件"| Nginx
    Nginx -->|"/api/*（注入 EO-Connecting-IP）"| Node
    User -->|"预签名直传"| R2

    Node <--> MemKV
    Node <-->|"Drizzle ORM"| PG
    Node -->|"签发上传/查看 URL、隔离区转正"| R2
    Node --> AC
    Node --> TMS
    Node --> LLM
    Node --> Hook
```

- 页面与 `/api/*` 共用同一主域名（同一 Nginx `server` 块），属 **100% 同源**：无需 CORS，`HttpOnly; Secure; SameSite=Lax` 会话 Cookie 在 iOS Safari 与微信/QQ 内置浏览器中稳定。
- Node 进程**只监听回环地址**，不直接暴露公网；TLS、静态资源与安全响应头全部由 Nginx 承担（配置见 `deploy/nginx.conf`）。
- 客户端真实 IP 由 Nginx 以 `proxy_set_header EO-Connecting-IP $remote_addr` **强制覆写**传入；应用侧生产环境只信任该头，忽略其他可伪造的转发头。
- 前端**不使用 Hono RPC**：`web/src/api/client.ts` 是手写 `fetch` 封装（统一信封解析、401 会话过期处理、CSRF 同源头），`server/app.ts` 仍导出 `AppType` 供类型参考，但未被 `hono/client` 消费。

---

## 2. 目录结构（实际）

```text
.
├── drizzle.config.ts                # Drizzle Kit（PostgreSQL）配置
├── tsconfig.json                    # 严格模式 + @shared / @server / @web 别名 + typeRoots
├── vitest.config.ts                 # node 环境 + 别名
├── .env.example                     # 环境变量模板
│
├── shared/                          # 前后端单一数据源
│   ├── permissions.ts               # 38 位 BigInt 权限位、ADMIN_CAPS、canAdminCap（owner-only fail-closed）
│   ├── plugins.ts                   # 可选 GXSC 注册表接口、默认开关与 API 前缀 / 精确路径匹配
│   ├── levels.ts                    # 等级阈值、称号、昵称色、签到经验
│   ├── constants.ts                 # 错误码、板块/聊天常量、默认站点配置、文件白名单
│   └── schemas/                     # Zod 入参 Schema（auth / post / chat / upload / admin / …）
│
├── server/
│   ├── app.ts                       # 中间件管线（含插件门禁）+ 16 组路由挂载 + notFound / onError
│   ├── env.ts                       # 环境变量 Zod 校验、resolveTrustedOrigins、启动校验
│   ├── local-dev.ts                 # 本地 Node 开发服务器（可回退 PGlite）
│   ├── prod-server.ts               # 生产常驻入口（强制 DATABASE_URL、严格启动校验、优雅关闭）
│   ├── db/
│   │   ├── client.ts                # postgres.js / PGlite 双驱动 Drizzle 客户端、迁移 SQL 读取与幂等应用
│   │   ├── schema.ts                # 33 张表定义（含 CHECK 约束与索引声明）
│   │   ├── escape.ts                # LIKE/ILIKE 单源转义（拒绝 % _ ' \ 作转义符）
│   │   ├── seed.ts                  # 开发态演示数据（生产禁用）
│   │   └── queries/                 # config / exp / pinned / recommend 事务封装
│   ├── middleware/                  # security / rate-limit / csrf / auth / login-wall / body-limit / etag
│   ├── routes/                      # 16 组业务与 SEO 路由模块（见 §4）
│   └── services/
│       ├── password.ts              # scrypt 新哈希 + pbkdf2 旧哈希兼容与升级
│       ├── storage-r2.ts            # R2 预签名直传、隔离区转正、私密图读取
│       ├── cache-kv.ts              # KV 封装（外部绑定可选，单机默认进程内内存 LRU）
│       ├── sms.ts                   # 短信 Webhook 发送
│       ├── notify.ts                # 管理员 Webhook 告警
│       └── moderation/              # ac-filter / tencent-cms / llm-judge / pipeline
│
├── deploy/                           # 单机部署产物
│   ├── nginx.conf                   # TLS、静态资源、安全响应头、/api 反代与 EO-Connecting-IP 覆写
│   ├── cardien-api.service          # systemd 服务单元（含安全加固与资源限制）
│   └── update.sh                    # 一键更新：拉取代码 → --omit=dev 装依赖 → 下载预编译前端 → 运行时迁移 → 重启
├── drizzle/                          # 版本化幂等迁移 SQL + meta/_journal.json
├── scripts/                         # migrate-runtime.ts / migrate-from-v1.ts / release.mjs / verify-article.ts
├── web/                              # Vite 6 + Vue 3 前端
│   └── src/
│       ├── api/client.ts             # 手写 fetch 客户端
│       ├── stores/                   # auth / prefs / site（Pinia）
│       ├── utils/                    # markdown / text / format / image-compress / device-perf
│       ├── composables/              # useConfirm / useModalA11y
│       ├── components/               # ImageLightbox / PosterCarousel / 弹窗等 16 个组件
│       ├── layouts/AppShell.vue
│       └── views/                    # feed / post / compose / chat / messages / articles / setup / admin
└── test/                             # Vitest：单元 + PGlite 全栈集成 + 安全回归
```

---

## 3. 前端

- **分包**：`/admin/*` 通过路由级 `import()` 懒加载并按需引入 TDesign Vue Next；前台仅使用 `web/src/styles/tokens.css` + `base.css`（Tailwind CSS v4）。
- **请求层**：`web/src/api/client.ts` 统一处理 `{ success, data }` / `{ success: false, error }` 信封、401 会话过期回调、静默鉴权（`silentAuth`）与查询参数序列化。
- **权限门禁**：前端 `canAdmin()` 与后端 `canAdminCap()` 共用 `shared/permissions.ts` 的 `ADMIN_CAPS`；站长专属能力（`manageBlocks` / `manageConfig`）在**未显式传入 `role === 'super_admin'` 时一律拒绝**（fail-closed）。
- **Markdown 渲染**：`marked` → `DOMPurify` 白名单（`web/src/utils/markdown.ts`）；钩子会剥离所有非 `<code>` 元素的 `class`（`<code>` 仅保留 `language-*`），并清洗 `href`/`src` 协议，阻断 CSS 类注入与钓鱼浮层。
- **图片**：`utils/image-compress.ts` 在浏览器端压 WebP 并剥离 EXIF；上传走 R2 预签名直传，不经过应用服务器。
- **聊天室**：增量轮询（`GET /api/chat/messages?after=…`）为默认通道；Supabase Realtime 广播仅在配置了 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` 时启用，单机自建 PostgreSQL 场景下通常不配置。

---

## 4. 后端：中间件管线与路由

### 4.1 请求生命周期（`server/app.ts`）

| 顺序 | 中间件 | 职责 |
| :---: | :--- | :--- |
| 1 | `createSecurityMiddleware` | 安全响应头、可信 IP 提取（`EO-Connecting-IP` / socket，不预读请求体） |
| 2 | `createIpRateLimitMiddleware` | KV 滑动窗口限流（`IP_RATE_LIMIT` / `IP_RATE_WINDOW_MS`）；IP 访问计数内存聚合后批量落库 |
| 3 | `createCsrfMiddleware` | 同源校验（`Sec-Fetch-Site` / `Origin` / `Referer`）+ 严格 JSON Content-Type |
| 4 | 开发态自动播种 | 仅 `AUTO_SEED=true` 且 `NODE_ENV !== 'production'` 时执行 `ensureSeeded` |
| 5 | `createAuthMiddleware` | HttpOnly Cookie 会话解析、封禁校验、会话续期 |
| 6 | `createLoginWallMiddleware` | 三档登录墙（`none` / `soft` / `hard`；新建站点初始化默认 `none` 公开浏览，存量站点保留既有 `loginWall`） |
| 7 | `createPluginGateMiddleware` | 内置插件开关门禁：按 `shared/plugins.ts` 与缓存站点配置拦截已关闭模块，返回 `404` 且保留数据 |
| 8 | `createBodyLimitMiddleware` | 普通 JSON 请求体上限 256 KB，限流、CSRF 和登录墙之后预读。签名的本地 PUT 经存储层流式校验长度。 |
| 9 | `compress()` + `createEtagMiddleware` | gzip/deflate 压缩（跳过认证 / 管理 / 私密 / 私信 / SSE 接口防 BREACH）、弱 ETag 与 `If-None-Match` → 304 |

### 4.2 16 组路由模块

| 模块 | 挂载前缀 | 主要接口 |
| :--- | :--- | :--- |
| `system` | `/api` | `health`、`setup/status`、`setup/initialize`、`config`、`permissions/me`、`bootstrap` |
| `auth` | `/api/auth` | `login`、`register`、`sms/send`、`password`、`logout`、`get-session`、`invites` |
| `blocks` | `/api` | `block/list`、`block` |
| `follows` | `/api` | 关注/取消关注、粉丝与关注列表 |
| `recommend` | `/api/recommend` | 仅 `GET /` 由推荐开关控制；`/pin` 按目标类型处理，投票置顶受投票开关控制 |
| `posts` | `/api` | `post`、`post/pin`、`post/comments`、`like`、`bookmark`、`vote/cast`、`search`、`user/profile` |
| `chat` | `/api/chat` | 公共聊天室（内置插件 `chat`）：`rooms`、`messages`（GET/POST/DELETE 撤回） |
| `checkin` | `/api` | 每日签到（内置插件 `checkin`）：`checkin/status`、`checkin` |
| `upload` | `/api/upload` | `presign`、`complete`、`private/:id` |
| `report` | `/api` | `report`（去重举报与自动折叠） |
| `feedback` | `/api` | `feedback` |
| `messages` | `/api` | 私信与系统通知（核心功能，不受 `chat` 开关影响）：`messages/unread`、`messages/conversations`、`messages/with/:peerId`、`POST messages`、`notifications`、`notifications/read` |
| `toys` | `/api/toys` | 小工具（内置插件 `toys`）：转账、问答、挑战等接口 |
| `game` | `/api/game` | 游戏（内置插件 `game`）：匹配、对战与 SSE 中继 |
| `admin` | `/api/admin` | `overview`、`review-queue`、`ip-logs`、`post-status`、`config`（含插件开关）、`forbidden-words`（含 `test`）、`users`（GET/PATCH/PUT）、`blocks`（POST/PATCH/DELETE） |
| `seo` | `/` | 访客首屏 HTML、`/robots.txt`、`/sitemap.xml`、`/llms.txt` |

### 4.3 站点默认配置、注册模式与扩展

- **校园墙预设**默认公开浏览（`loginWall: "none"`），使用昵称与密码注册（`registrationMode: "account"`），关闭匿名发帖与轮播海报。初始化时若没有公开板块，会创建「综合讨论」。已安装 GXSC 时，8 个开关中，`game`、`toys`、`chat`、`checkin` 关闭，`levels`、`invites`、`polls`、`recommend` 开启。可切换为短信验证码注册，仅绑定手机号的账号可通过手机号找回密码。
- **存量站点**安装 GXSC 后，无 `plugins` 字段的老站点及显式选择 legacy 预设的站点，8 个插件默认全开。已有开关对象保留显式值，缺失键按校园墙预设补齐。无 `registrationMode` 字段时保持短信注册（`sms`），不改变已有 `loginWall`。
- **内置插件管理**：`/admin/plugins`（`manageConfig`）保存局部开关。插件专属 API 由统一中间件返回 `404`；混合路由仅禁止插件操作，不阻断普通发帖、搜索、置顶或私信。注册强制邀请码与停用邀请码插件不可并存。暂停等级奖励、投票交互或推荐排序均不删除历史数据。详见 [内置插件说明](plugins.md)。
- 生产环境通过 `STORAGE_DRIVER` 选择 R2、兼容 S3 的对象存储或本地磁盘。插件开关不改变存储后端。

统一响应信封：`{ success: true, data }` / `{ success: false, error: { code, message, details? } }`。

---

## 5. 数据库（PostgreSQL + Drizzle ORM）

### 5.1 33 张表

`site_config`、`users`、`sessions`、`auth_lockout`、`phone_verification_codes`、`blocks`、`block_members`、`posts`、`post_visibility_allow`、`post_likes`、`bookmarks`、`follows`、`votes`、`vote_records`、`pinned_items`、`chat_messages`、`user_checkins`、`forbidden_words`、`ip_access_logs`、`audit_logs`、`media_assets`、`content_reports`、`moderation_logs`、`direct_messages`、`notifications`、`invite_codes`、`custom_titles`、`user_custom_titles`、`toy_transfers`、`toy_quizzes`、`toy_quiz_attempts`、`toy_challenges`、`toy_challenge_questions`。

要点：

- 原生类型：`TIMESTAMPTZ`、`BOOLEAN`、`JSONB`、38 位权限位用 `BIGINT`（支持 SQL 位运算）。
- `posts` 同时承载根帖与评论（`parent_id IS NULL` 为根帖），带 `media_ids JSONB`（GIN 索引）、`poll_json JSONB`、`visibility`（`public`/`private`/`selected`）、`status`（`published`/`pending`/`rejected`/`folded`）。
- 完整性约束（迁移 `0004_review_hardening.sql` + schema）：`chk_posts_counts_nonneg`、`chk_posts_view_count_nonneg`、`chk_invite_codes_used_lte_max`、`chk_follows_not_self`、`chk_users_role_valid`、`chk_chat_messages_mod_status`（含 `blocked`）等。
- 唯一性：`users.phone` 为部分唯一索引 `uq_users_phone … WHERE phone IS NOT NULL`；`user_checkins` 仅保留 `uq_user_checkins_user_date`（冗余索引已 `DROP`）。
- 搜索：`pg_trgm` 可用时创建 `posts(title/content)` 与 `users(name/student_id)` 的 `gin_trgm_ops` 索引；查询侧统一使用 `server/db/escape.ts` 的 `escapeLike` + `ILIKE … ESCAPE '!'`。

### 5.2 迁移机制

- `drizzle/*.sql` 全部幂等；`drizzle/meta/_journal.json` 声明唯一权威的执行顺序（当前已至 `0013_user_avatar`）。
- 本地开发与测试由 `server/db/client.ts` 的 `readAllMigrationSql()` 按 `_journal.json` 的 `entries[].idx` 顺序拼接，`applyInitialSchemaToPglite()` / `applyInitialSchemaToPg()` 在单事务中执行（失败 `ROLLBACK`）。
- 生产增量更新使用 `scripts/migrate-runtime.ts`（`npm run db:migrate-runtime`，不依赖 `drizzle-kit`），自动校准基线并记录哈希到 `drizzle.__drizzle_migrations`；本地开发亦可使用 `npm run db:migrate`。
- 新增索引/约束：追加新的 `0014_*.sql` 并在 journal 追加条目，**不要修改历史迁移文件**。

---

## 6. 安全基线

| 领域 | 实际实现 |
| :--- | :--- |
| 密码哈希 | 新哈希 `crypto.scrypt`（`N=16384, r=8, p=1, keylen=32`，16B 随机盐，格式 `scrypt$16384$8$1$salt$hash`）；兼容 v1.x `pbkdf2$`（≥100,000 次）并在登录成功后无感升级；恒定时间 `timingSafeEqual`。**未使用 Argon2id**。 |
| 会话 | Cookie `cardien_session`（`HttpOnly` + `Secure` + `SameSite=Lax`），服务端仅存 `SHA-256(token)`；单用户最多保留 `MAX_SESSIONS_PER_USER = 5` 个会话；改密/封禁立即清空该用户全部会话。 |
| 权限 | 38 位 BigInt 掩码；`canAdminCap(perm, cap, role)` 对 `OWNER_ONLY_CAPS`（`manageBlocks`、`manageConfig`）**无条件要求 `role === 'super_admin'`**。 |
| 登录锁定 | `auth_lockout` 以 `account_hash:ip_hash` 为键，记录 `failures` / `lock_until` / `reset_at`。 |
| 限流 | IP 级 KV 滑动窗口 + 路由级 `checkRouteRateLimit`（投票、搜索、私信、置顶、短信等）。单机部署无外部 KV 绑定时使用进程内内存 LRU，计数在进程重启后重置。 |
| IP 访问日志 | 请求路径只做**内存聚合**，达到阈值或时间间隔后通过 `waitUntil` 批量 `INSERT … ON CONFLICT` 写入 `ip_access_logs`（不是每请求同步写 PG，也不是 KV 聚合）。 |
| CSRF | 写请求要求正向同源信号（`Sec-Fetch-Site: same-origin` 或合法 `Origin`/`Referer`）与 JSON Content-Type；可信来源来自 `SITE_ORIGIN` + `TRUSTED_ORIGINS`（生产仅接受 `https://`）。 |
| 上传 | R2 预签名直传 `quarantine/` → `complete` 校验 Magic Bytes（禁 SVG）与 SHA-256 去重 → 机审 → 转正 `approved/` 或转 `review`/`blocked`；私密图通过 `GET /api/upload/private/:id` 鉴权读取。 |
| 安全响应头 | 由 Nginx（`deploy/nginx.conf`）下发 HSTS、`X-Content-Type-Options`、`X-Frame-Options: DENY`、`Referrer-Policy`、`Permissions-Policy` 与 CSP（`script-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`）；`/assets/*` 走 `immutable` 长缓存，`index.html` 走 `must-revalidate`。 |

---

## 7. 四层内容审查

1. **第 1 层 · 本地同步（毫秒级）**：`forbidden_words` 编译为 AC 自动机；归一化（NFKC/繁简/同形字/零宽字符）+ 隐私号码、身份证、引流/刷单正则；命中 `block` 直接拦截，命中 `review` 转人工，命中 `replace` 写回脱敏文本。
2. **第 2 层 · AI 机审**：阿里云绿网（`aliyun-green.ts`）、腾讯云 TMS/IMS（`tencent-cms.ts`）以及轻量 LLM 结构化复核（`bullying` / `doxxing` / `self_harm` / `spam`）；未配置凭据时自动跳过对应引擎。
3. **第 3 层 · 站点 4 档策略**（后台可切换）：`normal`、`strict_anon`（默认）、`night_guard`、`lockdown`。**夜间托管仅作用于匿名帖与敏感板块（匿名板块 / `confession`）的帖子与评论**（`nightGuardOnlyAnonAndSensitive: true`）；聊天室不参与档位（`targetType === 'chat'` 直接跳过），仅做第 1 层同步拦截。
4. **第 4 层 · 社区共治**：`POST /api/report` 去重计数，达到阈值自动折叠并推送管理员 Webhook。

拦截理由对普通用户脱敏（仅返回大类），具体命中词与 AI 摘要仅在后台审核队列可见。

---

## 8. 环境变量

### 8.1 服务端（`server/env.ts`，共 37 项）

```bash
# 运行与初始化
NODE_ENV=production            # development | production | test
PORT=8788
HOST=127.0.0.1
SETUP_TOKEN=                   # 生产未初始化前必填
ALLOW_LOCAL_SETUP=false
AUTO_SEED=false                # 仅非生产生效
FORCE_SECURE_COOKIE=false
SITE_ORIGIN=https://wall.example.com
IMG_CDN_ORIGIN=https://img.example.com
TRUSTED_ORIGINS=               # 逗号分隔的额外可信来源

# 注册与限流
REGISTER_INVITE_CODE=          # 已声明但当前未被任何代码读取（死配置）
IP_RATE_LIMIT=10
IP_RATE_WINDOW_MS=1000

# 短信验证码
SMS_WEBHOOK_URL=
SMS_WEBHOOK_TOKEN=
SMS_CODE_TTL_SEC=300
SMS_RESEND_COOLDOWN_SEC=60
SMS_DEV_ECHO=                  # 已声明但当前未被读取；开发态验证码回显由 NODE_ENV !== 'production' 决定

# 数据库（本机自建 PostgreSQL）
DATABASE_URL=postgresql://cardien:<密码>@127.0.0.1:5432/cardien
DB_POOL_MAX=10
SUPABASE_URL=                  # 可选：仅用于聊天室 Realtime 广播，单机自建场景通常留空
SUPABASE_SERVICE_ROLE_KEY=

# 对象存储（R2）
R2_ENDPOINT=
R2_BUCKET=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
MEDIA_MAX_TOTAL_BYTES=8589934592

# 内容审查与告警
TENCENT_SECRET_ID=
TENCENT_SECRET_KEY=
TENCENT_CMS_REGION=
TENCENT_TMS_BIZ_TYPE=
TENCENT_IMS_BIZ_TYPE=
LLM_MOD_API_URL=
LLM_MOD_API_KEY=
LLM_MOD_MODEL=qwen-turbo
ADMIN_WEBHOOK_URL=
```

### 8.2 前端（Vite 构建期注入）

```bash
VITE_SUPABASE_URL=https://<ref>.supabase.co
VITE_SUPABASE_ANON_KEY=        # 仅用于订阅公开聊天频道
```

### 8.3 仅开发态播种（`process.env`，非生产）

```bash
SEED_ADMIN_PASSWORD=
SEED_USER_PASSWORD=
```

---

## 9. 测试

- `npm test`（Vitest，node 环境）：`test/` 下包含权限/等级、密码与存储、审核管线、中间件、前端 store，以及基于 PGlite 的全栈集成与安全回归套件（`api-security`、`owner-only-caps`、`review-fixes`、`security-regression` 等）。
- 集成测试通过 `createApp({ db, kv, storage, env, … })` 依赖注入，使用内存 KV / 存储与 PGlite 数据库，不触达任何外部服务。
- `npm run typecheck` 仅执行 `tsc --noEmit`（不覆盖 `.vue` 文件）。

---

## 10. 单机部署

### 10.1 请求链路

```text
客户端 ──HTTPS──> Nginx（443）
                    ├─ /assets/*、根级静态文件 ──> web/dist（直接返回，不进 Node）
                    ├─ /api/*  ──反代──> Node 127.0.0.1:8788（Hono）
                    └─ 页面、robots.txt、sitemap.xml、llms.txt ──> Hono（访客首屏与发现文件）
```

Node 进程只监听 `127.0.0.1`，公网无法直连；`systemd` 负责守护与开机自启。

### 10.2 部署产物

| 文件 | 作用 |
| :--- | :--- |
| `deploy/nginx.conf` | TLS 1.2/1.3、HTTP→HTTPS 跳转、安全响应头与 CSP、`/assets` immutable 缓存、`index.html` 协商缓存、`/api` 反代与 `EO-Connecting-IP` 覆写 |
| `deploy/cardien-api.service` | systemd 单元：`NoNewPrivileges`、`ProtectSystem=strict`、系统调用白名单、1G 内存上限、优雅关闭（`SIGTERM` 30s） |
| `deploy/update.sh` | 一键更新：拉取代码 → `npm ci --omit=dev` → 下载并校验预编译前端产物 → `scripts/migrate-runtime.ts` → 重启服务 |

### 10.3 关键安全约束

1. **`EO-Connecting-IP` 必须由 Nginx 覆写**。应用在生产环境只信任该头获取客户端 IP；若反代未覆写，客户端可伪造 IP 绕过限流，或使全部流量落入 `unknown` 桶。
2. **`.env` / `/etc/cardien/api.env` 权限设为 `0640`，属主 `root:cardien`**（仅允许服务组只读，防止应用账号篡改自身环境文件；若启用独立部署账号 `RUN_AS=cardien-deploy`，需将其加入 `cardien` 组以便迁移脚本只读该文件），且不在版本控制内。
3. **生产必须配置 `SITE_ORIGIN`（`https://`）**，否则启动 Fail-Fast（CSRF 同源判定依赖它）。
4. **未初始化前必须配置 `SETUP_TOKEN`**（建议 `openssl rand -hex 24`），初始化完成后可移除。
5. **PostgreSQL 只监听回环**（`listen_addresses = 'localhost'`），不暴露公网。
6. **生产存储**可用 R2 或兼容 S3 的对象存储直传，也可设置 `STORAGE_DRIVER=local`。本地模式下，`LOCAL_STORAGE_DIR` 应位于服务可写的持久目录（使用仓库的 systemd 单元时可用 `/var/lib/cardien/uploads`），为上传临时文件和转正副本预留空间。

### 10.4 更新与数据安全

**已有站点升级附件功能时需同步 Nginx 配置。** 更新脚本保留系统站点配置。将 `deploy/nginx.conf` 的以下五个子块合并到现有 `location /api/` 内，保留站点域名、证书和上游配置。执行 `sudo nginx -t && sudo systemctl reload nginx`。

- `/api/upload/local-put/` 仅供本地签名上传使用，关闭请求缓冲并允许最大 1 GiB，上传超时对齐 Node 的 3600 秒，实际限额由账户等级和签名决定。如果另有前置代理，也要检查这条路径的请求体上限。R2 和 S3 直传不经过这条路径。
- `/api/upload/local-private/` 与 `/api/upload/local-public/` 均关闭代理响应缓冲（`proxy_buffering off`），避免大附件下载在 Nginx 临时目录落盘；其中 `/api/upload/local-private/` 和本地上传路径同时关闭访问日志，以免记录签名。
- `/api/upload/complete` 与 `/api/admin/post-status` 保留 JSON 请求体上限，等待响应的超时延长至 300 秒，以便完成大附件校验或人工复审。

上传签名在 60 秒内使用。启用本地磁盘时，Node 的请求接收时限为 1 小时。未完成的音视频及附件预留 66 分钟的空间，包含签名、传输和校验时间。图片仍预留 5 分钟。下一次签发上传地址时清理过期记录，仍在校验的文件继续占用配额。

按 [README 的更新步骤](../README.md#更新与回滚) 备份。无 Git 检出的分发目录及无法逐项升级的组合走手动部署。

- 站长可检查 Cardien 和已安装的 GXSC-plugin、Game-plugin。目标仓库的发布附件须覆盖更新后的完整版本组合，包含前端包与同名 `.sha256`。
- API 写入更新请求，`cardien-update.path` 触发独立 runner。三个组件共用执行锁。runner 降权执行 `deploy/update.sh`，随后重启 API 并检查健康状态。
- 核心更新切换提交、重新接入已安装插件、安装运行时依赖、替换前端并执行数据库迁移。插件更新只替换目标插件及组合前端，保留核心和其他插件的版本。
- 健康检查失败时尝试回滚程序及前端。数据库迁移不会自动撤销，恢复旧核心前须确认兼容性。部署目录之外的环境变量文件和媒体存储单独备份。
