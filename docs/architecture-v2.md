# 三初校园墙（Rippling）v2.0 架构说明

> **文档状态**：实现现状说明（以当前代码为准，非设计蓝图）
> **部署栈**：EdgeOne Pages（Node Functions）+ Vite 6 / Vue 3 + Hono / Zod / Drizzle ORM + Supabase（PostgreSQL + Realtime）+ EdgeOne KV + Cloudflare R2
> **代码入口**：`server/app.ts`（Hono 应用工厂）、`node-functions/api/[[default]].ts`（EdgeOne 适配层）、`web/src/api/client.ts`（前端请求客户端）

---

## 1. 总体架构

```mermaid
flowchart TB
    User["同学 / 管理员（微信 / QQ WebView / 手机 / PC）"]

    subgraph EdgeOne["EdgeOne 边缘层"]
        WAF["WAF + 防盗刷 + 速率限制"]
        Static["Pages 静态资源（web/dist，Vite 分包）"]
        NodeFn["Node Functions：Hono API（/api/*）"]
        KV["EdgeOne Pages KV（配置 / 词库 / 限流计数）"]
    end

    subgraph Data["持久化与实时服务"]
        PG["Supabase PostgreSQL（26 张业务表）"]
        RT["Supabase Realtime（聊天室广播）"]
        R2["Cloudflare R2 私有桶（quarantine/ + approved/）"]
    end

    subgraph Mod["内容安全与告警"]
        AC["本地 AC 自动机 + 隐私/引流正则"]
        TMS["腾讯云 TMS / IMS（文本 + 图片 OCR）"]
        LLM["轻量 LLM（霸凌 / 开盒 / 自伤语义复核）"]
        Hook["管理员 Webhook（企微 / 飞书 / 钉钉）"]
    end

    User -->|"同源 HTTPS"| WAF
    WAF --> Static
    WAF -->|"/api/*"| NodeFn
    User -->|"预签名直传"| R2
    User <-->|"Realtime 订阅"| RT

    NodeFn <--> KV
    NodeFn <-->|"Drizzle ORM"| PG
    NodeFn -->|"签发上传/查看 URL、隔离区转正"| R2
    NodeFn --> AC
    NodeFn --> TMS
    NodeFn --> LLM
    NodeFn --> Hook
    NodeFn -->|"realtimeBroadcast"| RT
```

- 页面与 `/api/*` 共用同一主域名，属 **100% 同源**：无需 CORS，`HttpOnly; Secure; SameSite=Lax` 会话 Cookie 在 iOS Safari 与微信/QQ 内置浏览器中稳定。
- 前端**不使用 Hono RPC**：`web/src/api/client.ts` 是手写 `fetch` 封装（统一信封解析、401 会话过期处理、CSRF 同源头），`server/app.ts` 仍导出 `AppType` 供类型参考，但未被 `hono/client` 消费。

---

## 2. 目录结构（实际）

```text
.
├── edgeone.json                     # 构建命令、SPA 重写、安全响应头与缓存规则
├── drizzle.config.ts                # Drizzle Kit（PostgreSQL）配置
├── tsconfig.json                    # 严格模式 + @shared / @server / @web 别名 + typeRoots
├── vitest.config.ts                 # node 环境 + 别名
├── .env.example                     # 环境变量模板
│
├── shared/                          # 前后端单一数据源
│   ├── permissions.ts               # 38 位 BigInt 权限位、ADMIN_CAPS、canAdminCap（owner-only fail-closed）
│   ├── levels.ts                    # 等级阈值、称号、昵称色、签到经验
│   ├── constants.ts                 # 错误码、板块/聊天常量、默认站点配置、文件白名单
│   └── schemas/                     # Zod 入参 Schema（auth / post / chat / upload / admin / …）
│
├── server/
│   ├── app.ts                       # 7 层中间件 + 12 组路由挂载 + notFound / onError
│   ├── env.ts                       # 环境变量 Zod 校验、resolveTrustedOrigins、启动校验
│   ├── local-dev.ts                 # 本地 Node 开发服务器
│   ├── db/
│   │   ├── client.ts                # postgres.js / PGlite 双驱动 Drizzle 客户端、迁移 SQL 读取与幂等应用
│   │   ├── schema.ts                # 26 张表定义（含 CHECK 约束与索引声明）
│   │   ├── escape.ts                # LIKE/ILIKE 单源转义（拒绝 % _ ' \ 作转义符）
│   │   ├── seed.ts                  # 开发态演示数据（生产禁用）
│   │   └── queries/                 # config / exp / pinned / recommend 事务封装
│   ├── middleware/                  # security / rate-limit / csrf / auth / login-wall / etag
│   ├── routes/                      # 12 组业务路由模块（见 §4）
│   └── services/
│       ├── password.ts              # scrypt 新哈希 + pbkdf2 旧哈希兼容与升级
│       ├── storage-r2.ts            # R2 预签名直传、隔离区转正、私密图读取
│       ├── cache-kv.ts              # KV 封装（内存降级、原子计数）
│       ├── sms.ts                   # 短信 Webhook 发送
│       ├── notify.ts                # 管理员 Webhook 告警
│       └── moderation/              # ac-filter / tencent-cms / llm-judge / pipeline
│
├── node-functions/api/[[default]].ts # EdgeOne Node Functions 桥接入口
├── drizzle/                          # 版本化幂等迁移 SQL + meta/_journal.json
├── scripts/migrate-from-v1.ts        # v1.x 数据迁移脚本
├── web/                              # Vite 6 + Vue 3 前端
│   └── src/
│       ├── api/client.ts             # 手写 fetch 客户端
│       ├── stores/                   # auth / prefs / site（Pinia）
│       ├── utils/                    # markdown / text / format / image-compress / device-perf
│       ├── composables/              # useConfirm / useModalA11y
│       ├── components/               # PostCard / ImageLightbox / 弹窗等 13 个组件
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
- **图片**：`utils/image-compress.ts` 在浏览器端压 WebP 并剥离 EXIF；上传走 R2 预签名直传，不经过 EdgeOne 函数。
- **聊天室**：优先 Supabase Realtime 订阅，失败或被拦截时降级为增量轮询（`GET /api/chat/messages?after=…`）。

---

## 4. 后端：中间件管线与路由

### 4.1 请求生命周期（`server/app.ts`，共 7 层 + 路由）

| 顺序 | 中间件 | 职责 |
| :---: | :--- | :--- |
| 1 | `createSecurityMiddleware` | 安全响应头、Body 256KB 上限、可信 IP 提取（`EO-Connecting-IP` / socket） |
| 2 | `createIpRateLimitMiddleware` | KV 滑动窗口限流（`IP_RATE_LIMIT` / `IP_RATE_WINDOW_MS`）；IP 访问计数内存聚合后批量落库 |
| 3 | `createCsrfMiddleware` | 同源校验（`Sec-Fetch-Site` / `Origin` / `Referer`）+ 严格 JSON Content-Type |
| 4 | 开发态自动播种 | 仅 `AUTO_SEED=true` 且 `NODE_ENV !== 'production'` 时执行 `ensureSeeded` |
| 5 | `createAuthMiddleware` | HttpOnly Cookie 会话解析、封禁校验、会话续期 |
| 6 | `createLoginWallMiddleware` | 三档登录墙（`none` / `soft` / `hard`，默认 `hard` fail-closed） |
| 7 | `compress()` + `createEtagMiddleware` | gzip/deflate 压缩、弱 ETag 与 `If-None-Match` → 304 |

### 4.2 12 组路由模块

| 模块 | 挂载前缀 | 主要接口 |
| :--- | :--- | :--- |
| `system` | `/api` | `health`、`setup/status`、`setup/initialize`、`config`、`permissions/me`、`bootstrap` |
| `auth` | `/api/auth` | `login`、`register`、`sms/send`、`password`、`logout`、`get-session`、`invites` |
| `blocks` | `/api` | `block/list`、`block` |
| `recommend` | `/api/recommend` | 推荐流 `GET /`、`pin`、`DELETE /pin` |
| `posts` | `/api` | `post`、`post/pin`、`post/comments`、`like`、`bookmark`、`vote/cast`、`search`、`user/profile` |
| `chat` | `/api/chat` | `rooms`、`messages`（GET/POST/DELETE 撤回） |
| `checkin` | `/api` | `checkin/status`、`checkin` |
| `upload` | `/api/upload` | `presign`、`complete`、`private/:id` |
| `report` | `/api` | `report`（去重举报与自动折叠） |
| `feedback` | `/api` | `feedback` |
| `messages` | `/api` | `messages/unread`、`messages/conversations`、`messages/with/:peerId`、`POST messages`、`notifications`、`notifications/read` |
| `admin` | `/api/admin` | `overview`、`review-queue`、`ip-logs`、`post-status`、`config`、`forbidden-words`（含 `test`）、`users`（GET/PATCH/PUT）、`blocks`（POST/PATCH/DELETE） |

统一响应信封：`{ success: true, data }` / `{ success: false, error: { code, message, details? } }`。

---

## 5. 数据库（PostgreSQL + Drizzle ORM）

### 5.1 26 张表

`site_config`、`users`、`sessions`、`auth_lockout`、`phone_verification_codes`、`blocks`、`block_members`、`posts`、`post_visibility_allow`、`post_likes`、`bookmarks`、`follows`、`votes`、`vote_records`、`pinned_items`、`chat_messages`、`user_checkins`、`forbidden_words`、`ip_access_logs`、`audit_logs`、`media_assets`、`content_reports`、`moderation_logs`、`direct_messages`、`notifications`、`invite_codes`。

要点：

- 原生类型：`TIMESTAMPTZ`、`BOOLEAN`、`JSONB`、38 位权限位用 `BIGINT`（支持 SQL 位运算）。
- `posts` 同时承载根帖与评论（`parent_id IS NULL` 为根帖），带 `media_ids JSONB`（GIN 索引）、`poll_json JSONB`、`visibility`（`public`/`private`/`selected`）、`status`（`published`/`pending`/`rejected`/`folded`）。
- 完整性约束（迁移 `0004_review_hardening.sql` + schema）：`chk_posts_counts_nonneg`、`chk_posts_view_count_nonneg`、`chk_invite_codes_used_lte_max`、`chk_follows_not_self`、`chk_users_role_valid`、`chk_chat_messages_mod_status`（含 `blocked`）等。
- 唯一性：`users.phone` 为部分唯一索引 `uq_users_phone … WHERE phone IS NOT NULL`；`user_checkins` 仅保留 `uq_user_checkins_user_date`（冗余索引已 `DROP`）。
- 搜索：`pg_trgm` 可用时创建 `posts(title/content)` 与 `users(name/student_id)` 的 `gin_trgm_ops` 索引；查询侧统一使用 `server/db/escape.ts` 的 `escapeLike` + `ILIKE … ESCAPE '!'`。

### 5.2 迁移机制

- `drizzle/*.sql` 全部幂等；`drizzle/meta/_journal.json` 声明执行顺序（`0001_initial_pg` → `0002_phone_verification` → `0003_owner_only_caps` → `0004_perf_indexes` → `0004_review_hardening`）。
- `npm run db:migrate` 由 `drizzle-kit` 读取 journal 逐个执行并把哈希写入 `drizzle.__drizzle_migrations`。
- 应用/测试侧由 `server/db/client.ts` 的 `readAllMigrationSql()` 按文件名排序拼接，`applyInitialSchemaToPglite()` 在单事务中执行（失败 `ROLLBACK`），`applyInitialSchemaToPg()` 通过 `postgres.js` 事务执行。
- 新增索引/约束：追加新的 `000N_*.sql` 并在 journal 追加条目，**不要修改历史迁移文件**。

---

## 6. 安全基线

| 领域 | 实际实现 |
| :--- | :--- |
| 密码哈希 | 新哈希 `crypto.scrypt`（`N=16384, r=8, p=1, keylen=32`，16B 随机盐，格式 `scrypt$16384$8$1$salt$hash`）；兼容 v1.x `pbkdf2$`（≥100,000 次）并在登录成功后无感升级；恒定时间 `timingSafeEqual`。**未使用 Argon2id**。 |
| 会话 | Cookie `rippling_session`（`HttpOnly` + `Secure` + `SameSite=Lax`），服务端仅存 `SHA-256(token)`；单用户最多保留 `MAX_SESSIONS_PER_USER = 5` 个会话；改密/封禁立即清空该用户全部会话。 |
| 权限 | 38 位 BigInt 掩码；`canAdminCap(perm, cap, role)` 对 `OWNER_ONLY_CAPS`（`manageBlocks`、`manageConfig`）**无条件要求 `role === 'super_admin'`**。 |
| 登录锁定 | `auth_lockout` 以 `account_hash:ip_hash` 为键，记录 `failures` / `lock_until` / `reset_at`。 |
| 限流 | IP 级 KV 滑动窗口 + 路由级 `checkRouteRateLimit`（投票、搜索、私信、置顶、短信等）。 |
| IP 访问日志 | 请求路径只做**内存聚合**，达到阈值或时间间隔后通过 `waitUntil` 批量 `INSERT … ON CONFLICT` 写入 `ip_access_logs`（不是每请求同步写 PG，也不是 KV 聚合）。 |
| CSRF | 写请求要求正向同源信号（`Sec-Fetch-Site: same-origin` 或合法 `Origin`/`Referer`）与 JSON Content-Type；可信来源来自 `SITE_ORIGIN` + `TRUSTED_ORIGINS`（生产仅接受 `https://`）。 |
| 上传 | R2 预签名直传 `quarantine/` → `complete` 校验 Magic Bytes（禁 SVG）与 SHA-256 去重 → 机审 → 转正 `approved/` 或转 `review`/`blocked`；私密图通过 `GET /api/upload/private/:id` 鉴权读取。 |
| 安全响应头 | `edgeone.json` 下发 HSTS、`X-Content-Type-Options`、`X-Frame-Options: DENY`、`Referrer-Policy`、`Permissions-Policy` 与 CSP（`script-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`），作用域为 `/((?!api/).*)`。 |

---

## 7. 四层内容审查

1. **第 1 层 · 本地同步（毫秒级）**：`forbidden_words` 编译为 AC 自动机；归一化（NFKC/繁简/同形字/零宽字符）+ 隐私号码、身份证、引流/刷单正则；命中 `block` 直接拦截，命中 `review` 转人工，命中 `replace` 写回脱敏文本。
2. **第 2 层 · AI 机审**：腾讯云 TMS（文本）与 IMS（图片 + OCR），以及轻量 LLM 结构化复核（`bullying` / `doxxing` / `self_harm` / `spam`）；未配置凭据时自动跳过该层。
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
ALLOWED_EMAIL_DOMAINS=
IP_RATE_LIMIT=10
IP_RATE_WINDOW_MS=1000

# 短信验证码
SMS_WEBHOOK_URL=
SMS_WEBHOOK_TOKEN=
SMS_CODE_TTL_SEC=300
SMS_RESEND_COOLDOWN_SEC=60
SMS_DEV_ECHO=                  # 已声明但当前未被读取；开发态验证码回显由 NODE_ENV !== 'production' 决定

# 数据库与实时通道
DATABASE_URL=postgresql://…?pgbouncer=true
DB_POOL_MAX=10
SUPABASE_URL=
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
