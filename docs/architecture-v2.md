# 三初校园墙（Rippling）v2.0 新架构设计文档

> **文档状态**：设计定稿（v2.0 架构蓝图）  
> **目标部署栈**：EdgeOne Pages 专业版 + Vite / Vue 3 + Hono / Zod / Drizzle（Node Functions）+ Supabase（PostgreSQL + Realtime）+ EdgeOne KV + Cloudflare R2（套 EdgeOne 私有回源加速）  
> **核心目标**：**安全、简洁、强兼容、极速、零服务器运维、账单可控**

---

## 1. 背景与重构目标

### 1.1 现有 v1.x 架构痛点复盘

基于现有代码与 [CODE-REVIEW.md](../CODE-REVIEW.md) 全量审查结论，v1.x 架构的核心瓶颈集中在以下 5 点：

| 问题域 | v1.x 现状痛点 | v2.0 根治方案 |
| :--- | :--- | :--- |
| **数据库与方言** | 业务写 MySQL SQL，运行时由 `src/db/sql-compat.js` 正则转译成 SQLite，导致登录 500、搜索转义失效、等级经验双倍累加等 P0/P1 缺陷 | 彻底统一为**单一 PostgreSQL 方言** + **Drizzle ORM** 类型安全查询与事务化迁移 |
| **前端包体与维护** | 零构建巨型单 HTML（`index.html` 4,341 行、`admin.html` 2,524 行），全站硬加载 442 KB `tdesign.min.css`、后台加载 1.35 MB `tdesign.min.js` | **Vite + Vue 3** 模块化开发与前后台路由分包；前台零后台组件库，后台按需 Tree-shaking 引入 TDesign |
| **安全与前后端契约** | 路由、CSRF、参数解析、限流全手搓；前后端权限位判断脱节（如后台按钮 403）、草稿退出泄露、账号锁定易被定向打死 | **Hono + Zod + Hono RPC** 同仓共享类型与权限位；同域名 100% 同源免 CORS；修复全部 P0/P1 安全项 |
| **实时性与图床** | 聊天室依赖高频轮询浪费流量与算力；缺正规安全图片存储与审核链路 | 聊天室升级 **Supabase Realtime**；图片走 **R2 私有桶 + EdgeOne 加速 + 四层内容审查** |
| **运维与带宽** | 2C2G / 3Mbps 香港轻量云出口带宽窄（375 KB/s），46 KB Shell 部署脚本运维风险高 | 全托管至 **EdgeOne Pages 专业版**，Git 推送自动部署，告别服务器与 OS 维护 |

### 1.2 核心设计原则

1. **安全优先，默认收敛（Fail-Closed）**：同源 Cookie、最小权限、可信代理头唯一来源、上传先隔离后放行、绝不向普通用户暴露敏感词库。
2. **零厂商业务锁定**：仅使用 Supabase 的标准 **PostgreSQL + Realtime**（**不使用其 Auth**），认证与 38 位权限体系完全掌握在自有 Hono 后端；随时可迁移至任意 PostgreSQL 实例。
3. **算力与账单可控**：静态资源边缘直出零函数消耗、热数据走 KV、图片前端压 WebP + SHA-256 审核去重、聊天不轮询，叠加 EdgeOne 四道账单保险。
4. **国内与移动端强兼容**：微信 / QQ 内置 WebView、iOS Safari 100% 稳定登录不掉态；静态与图片走 EdgeOne 边缘节点加速。

---

## 2. 总体架构与技术选型

### 2.1 技术栈定型总表

| 层级 | 选型 | 职责与选型理由 |
| :--- | :--- | :--- |
| **边缘托管与加速** | **EdgeOne Pages 专业版** | 静态资源直出、Node Functions 托管、`edgeone.json` 安全响应头、WAF / 限流 / 防盗刷 |
| **前端框架** | **Vite 6 + Vue 3 + TypeScript** | 兼容微信/QQ WebView 与老旧安卓机；无缝承接 `--td-*` 设计令牌与 TDesign 规范 |
| **前端 UI 策略** | 前台：**精简 CSS / Tailwind CSS v4**<br>后台：**TDesign Vue Next（按需自动导入）** | 前台首屏 Brotli 压至 **40~60 KB**；后台仅管理员访问时按需分包加载 |
| **后端框架** | **Hono + Zod**（运行于 EdgeOne **Node Functions**） | 极简轻量、内置 CSRF/安全头中间件、完整 Node 生态支持 `scrypt`/`argon2` 与标准 PG 驱动 |
| **ORM 与迁移** | **Drizzle ORM + drizzle-kit** | Serverless 零冷启动开销、类 SQL 强类型防注入、事务化 DDL 版本迁移 |
| **主数据库** | **Supabase PostgreSQL（亚太区）** | 原生 `BIGINT`/`TIMESTAMPTZ`/`JSONB`、`pg_trgm` 中文模糊搜索、行级锁无写锁焦虑 |
| **实时聊天通道** | **Supabase Realtime** | 替代轮询实现毫秒级推送，极大节省 EdgeOne 函数请求数与 MU 算力 |
| **边缘缓存与限流** | **EdgeOne Pages KV** | 缓存配置/置顶/违禁词自动机/推荐流热桶；持久化「账号 + IP」限流与锁定 |
| **对象存储与图床** | **Cloudflare R2（亚太 APAC 私有桶）+ EdgeOne S3 回源加速** | 10 GB 免费 + 永久 0 元回源流量费；EdgeOne 边缘缓存解决 R2 晚高峰慢的问题 |
| **内容安全审查** | **自有 AC 自动机 + 腾讯云 TMS/IMS + 轻量 LLM** | 毫秒级本地拦截 + 图片/OCR/涉黄违规审 + 语义判校园霸凌与隐私开盒 |

### 2.2 系统全景拓扑

```mermaid
flowchart TB
    User["同学 / 管理员（微信 / QQ WebView / 手机 / PC）"]

    subgraph EdgeOne["EdgeOne 边缘层（自定义域名 wall.yourdomain.com / img.yourdomain.com）"]
        WAF["WAF + 流量防盗刷 + 速率限制 + 用量封顶"]
        Static["EdgeOne Pages 静态资源（Vite 分包 HTML/JS/CSS）"]
        ImgCDN["EdgeOne 图片加速节点（S3 私有回源 + 30天强缓存 + 防盗链）"]
        NodeFn["EdgeOne Node Functions（Hono API：/api/*）"]
        KV["EdgeOne Pages KV（热缓存 / 词库 / 限流计数）"]
    end

    subgraph Data["持久化与实时服务"]
        PG["Supabase PostgreSQL（业务表 / pg_trgm 搜索 / 审计日志）"]
        RT["Supabase Realtime（聊天室实时消息推送）"]
        R2["Cloudflare R2 私有桶（quarantine/ 隔离区 + approved/ 正式区）"]
    end

    subgraph Mod["内容安全与告警"]
        TMS["腾讯云 TMS / IMS（文本 + 图片/OCR 机审）"]
        LLM["轻量 LLM API（语义判霸凌 / 开盒 / 自伤倾向）"]
        Hook["管理员手机 Webhook（企业微信 / 飞书 / 钉钉）"]
    end

    User -->|"同源 HTTPS（Same-Origin）"| WAF
    WAF --> Static
    WAF -->|"/api/*"| NodeFn
    User -->|"读图（img.yourdomain.com）"| ImgCDN
    User -->|"前端预签名直传（压 WebP + 去 EXIF）"| R2
    User <-->|"WebSocket 订阅新消息"| RT

    ImgCDN -->|"S3 V4 私有鉴权回源（0 出站费）"| R2
    NodeFn <--> KV
    NodeFn <-->|"Drizzle ORM"| PG
    NodeFn -->|"签发上传/查看 URL & 移出隔离区"| R2
    NodeFn -->|"同步/异步机审"| TMS
    NodeFn -->|"高风险语义复核"| LLM
    NodeFn -->|"高危/熔断告警"| Hook
    PG -.->|"消息落库触发广播"| RT
```

> **架构红利**：页面与 `/api/*` 共用同一个主域名 `wall.yourdomain.com`，属于 **100% 同源（Same-Origin）**。无需开启跨域 CORS，`HttpOnly; Secure; SameSite=Lax` Cookie 在 iOS Safari 和微信/QQ 内置浏览器中 100% 稳定，彻底杜绝第三方 Cookie 被拦截导致的掉登录问题。

---

## 3. 项目目录结构设计

采用清晰的单仓库（Monorepo / 扁平模块化）结构，实现**前后端权限位、校验规则与 API 类型单一数据源（Single Source of Truth）**：

```text
rippling-v2/
├── edgeone.json                     # EdgeOne Pages 路由重写、安全响应头与缓存规则
├── package.json                     # 统一脚本（dev / build / db:migrate / check / test）
├── tsconfig.json
├── drizzle.config.ts                # Drizzle Kit 迁移配置
│
├── shared/                          # 【前后端共享】单一数据源，根除前后端脱节
│   ├── permissions.ts               # 38 位 BigInt 权限位 + 后台菜单/按钮权限映射表
│   ├── levels.ts                    # 等级阈值、称号与 TDesign 对齐昵称色计算
│   ├── constants.ts                 # 板块常量、登录墙枚举、举报类型、文件白名单
│   └── schemas/                     # Zod 入参/出参 Schema（前后端表单与接口共用）
│       ├── auth.ts
│       ├── post.ts
│       ├── chat.ts
│       ├── upload.ts
│       └── admin.ts
│
├── web/                             # 【前端】Vite + Vue 3 + TypeScript
│   ├── index.html
│   ├── vite.config.ts               # 多chunk分包 + TDesign 按需自动导入 + 预压缩
│   └── src/
│       ├── styles/
│       │   ├── tokens.css           # 精简保留现有 ds.css 的 --td-* / --ds-* 令牌
│       │   └── base.css             # 轻量基础样式（不引入全量 tdesign.min.css）
│       ├── api/
│       │   └── client.ts            # 基于 Hono RPC (hc<AppType>) 的强类型请求客户端
│       ├── stores/
│       │   ├── auth.ts              # 登录态、权限判断 can()、区分过期与主动退出
│       │   ├── prefs.ts             # 主题/偏好与按 uid 严格隔离的带过期草稿存储
│       │   └── site.ts              # 站点配置、登录墙模式
│       ├── utils/
│       │   ├── markdown.ts          # Markdown 解析 + DOMPurify 白名单消毒
│       │   └── image-compress.ts    # Canvas 压 WebP（80~150KB）+ 强制剥离 EXIF
│       ├── layouts/                 # 前台 Rail 壳层 / 后台侧栏壳层
│       ├── views/
│       │   ├── feed/                # 首页推荐流、置顶区、板块切换、搜索
│       │   ├── post/                # 帖子详情、评论树、投票、举报弹窗
│       │   ├── compose/             # 发帖页、草稿恢复、预签名图片上传
│       │   ├── chat/                # Supabase Realtime 实时聊天室（带降级兜底）
│       │   └── admin/               # 【独立懒加载分包】按需引入 TDesign Vue Next
│       │       ├── OverviewView.vue # KPI、趋势、IP 日志归纳
│       │       ├── ReviewQueue.vue  # 快审工作台（快捷键 A/R/D + 机审命中高亮）
│       │       ├── WordsView.vue    # 违禁词库管理与在线测试
│       │       ├── UsersView.vue    # 用户、权限位、称号、封禁管理
│       │       └── ConfigView.vue   # 站点配置、登录墙、4 档审核开关
│       └── router/index.ts          # 路由守卫（基于 shared/permissions.ts 统一判定）
│
├── server/                          # 【后端核心】纯标准 Hono 应用（可本地独立跑，不绑定平台）
│   ├── app.ts                       # 导出 Hono app 与 AppType（供前端 Hono RPC 使用）
│   ├── env.ts                       # 环境变量 Zod 启动期强校验（Fail-Fast）
│   ├── db/
│   │   ├── client.ts                # Supabase PG 连接（Transaction Pooler + Drizzle）
│   │   ├── schema.ts                # PostgreSQL 完整表结构定义
│   │   └── queries/                 # 推荐流、置顶、经验原子更新等事务封装
│   ├── middleware/
│   │   ├── security.ts              # 安全响应头、Body 大小限制、真实 IP 提取
│   │   ├── rate-limit.ts            # EdgeOne KV 滑动窗口限流 + 账号+IP 防锁死
│   │   ├── csrf.ts                  # 同源 Sec-Fetch-Site / Origin + JSON 门禁
│   │   ├── auth.ts                  # HttpOnly Cookie 解析、封禁检查、会话续期
│   │   └── login-wall.ts            # 三档登录墙（none / soft / hard）
│   ├── services/
│   │   ├── password.ts              # scrypt/Argon2id + 老账号 PBKDF2 无感迁移升级
│   │   ├── moderation/              # 四层内容审查引擎
│   │   │   ├── ac-filter.ts         # AC 自动机 + 繁简/零宽/同形字 + 隐私正则
│   │   │   ├── tencent-cms.ts       # 腾讯云 TMS 文本 / IMS 图片机审适配器
│   │   │   ├── llm-judge.ts         # 轻量 LLM 霸凌/开盒/自伤语义复核
│   │   │   └── pipeline.ts          # 审核决策编排、4 档策略与脱敏提示输出
│   │   ├── storage-r2.ts            # R2 预签名直传、隔离区转正、EdgeOne 签名链接
│   │   ├── cache-kv.ts              # EdgeOne KV 封装（带本地内存降级便于 dev/test）
│   │   └── notify.ts                # 管理员手机 Webhook 告警推送
│   └── routes/                      # 业务路由模块
│       ├── system.ts                # health / setup / config / bootstrap / permissions
│       ├── auth.ts                  # login / register / password / logout / session
│       ├── blocks.ts                # 板块列表与私密板块权限
│       ├── recommend.ts             # 推荐流与置顶
│       ├── posts.ts                 # 帖子、评论、点赞、收藏、投票、搜索、用户资料
│       ├── chat.ts                  # 房间、历史分页、发消息（含审核）、撤回
│       ├── checkin.ts               # 每日签到、连签、幸运值与每日一言
│       ├── upload.ts                # 预签名上传、完成回调触发机审、私密图鉴权
│       ├── report.ts                # 内容举报与多人举报自动熔断
│       └── admin.ts                 # 管理后台全部受控接口
│
├── node-functions/                  # 【EdgeOne 部署入口】极薄适配层
│   └── api/
│       └── [[default]].ts           # 将全部 /api/* 请求桥接至 server/app.ts
│
├── drizzle/                         # 版本化 PostgreSQL 迁移 SQL（带事务与哈希校验）
└── test/                            # Vitest 单元测试 + 安全回归测试 + 契约测试
```

---

## 4. 前端架构与体验优化设计

### 4.1 前后台彻底分包（首屏提速 80%+）

- **前台页面（信息流 / 帖子 / 发帖 / 聊天）**：
  - 仅依赖 Vue 3 核心 + 精简后的 `tokens.css`（提取自现有 `ds.css` 的设计变量与基础组件样式，剔除冗余样式）+ 按需图标（SVG Sprite / `lucide-vue-next`）。
  - **严格禁止在前台入口导入 `tdesign-vue-next` 全量包或 `tdesign.min.css`**，前台首屏 JS+CSS 经 Brotli 压缩控制在 **40~60 KB**。
- **管理后台（`/admin/*`）**：
  - 通过 Vue Router 动态 `import()` 拆为独立异步 Chunk，使用 `unplugin-vue-components` + `TDesignResolver` 仅按需打包后台真正用到的组件（Table、Pagination、Form、Dialog、Tag、Switch 等）。
  - 普通同学浏览前台时 **0 字节** 下载后台资源。

### 4.2 关键前端缺陷根治

1. **草稿隔离与防误删（根治 P1-6、P1-7）**：
   - 将 `authStore` 的状态转换明确分为两类：`sessionExpired()`（后台接口偶发 401 时仅弹重新登录框，**绝不清空正在编辑的发帖草稿**）与 `explicitLogout()`（用户主动退出时立即清理草稿与内容快照）。
   - 读取 `localStorage` 草稿时强制严格相等校验：`if (!curUid || parsed.uid !== curUid || Date.now() > parsed.expiresAt)` 一律清理并返回 `null`，杜绝校园公共电脑退出后把草稿泄露给下一位游客。
2. **权限门禁前后端单一映射（根治 P1-8）**：
   - 在 `shared/permissions.ts` 定义统一能力表（如 `ADMIN_CAPS.IP_LOGS`、`ADMIN_CAPS.FORBIDDEN_WORDS`、`ADMIN_CAPS.MODERATE_POST`），后端路由中间件和前端菜单/按钮可见性**调用同一个函数 `canCap(userPerm, cap)`**，杜绝出现“按钮能点但接口必 403”。
3. **Markdown 安全渲染**：
   - 渲染链路固定为：`Markdown AST 解析` → `DOMPurify` 白名单消毒（仅允许安全标签与 `http/https/mailto` 协议，禁止 `javascript:`、内联事件属性与 `<iframe>`）→ 渲染；同时由 `edgeone.json` 的 CSP 策略兜底禁止内联脚本执行。
4. **微信 / QQ 内置 WebView 兼容**：
   - 同源 Cookie 彻底规避 ITP / 第三方 Cookie 限制；
   - 聊天室优先用 Supabase Realtime WebSocket，若校园网防火墙拦截 WS 或 WebView 切后台断连，自动降级为 5~10s 退避短轮询，切回前台自动恢复重连。

---

## 5. 后端 API 与中间件管线设计

### 5.1 请求生命周期管线（`server/app.ts`）

所有 `/api/*` 请求按严格顺序经过 7 层中间件：

```mermaid
flowchart LR
    R["HTTP Request"] --> M1["1. 安全头 & Body上限<br/>(<= 256KB JSON)"]
    M1 --> M2["2. 可信 IP 提取<br/>(EO-Connecting-IP)"]
    M2 --> M3["3. KV 速率限制<br/>(IP/路由级 + 429)"]
    M3 --> M4["4. 同源 CSRF &<br/>JSON Content-Type"]
    M4 --> M5["5. Session 解析<br/>(Cookie + 封禁校验)"]
    M5 --> M6["6. 三档登录墙<br/>(none / soft / hard)"]
    M6 --> M7["7. Zod 校验 + 路由处理<br/>(+ 弱 ETag / 304)"]
```

关键安全约定：
- **可信真实 IP（根治 P1-5）**：线上生产环境**仅读取 EdgeOne 边缘层覆写的 `EO-Connecting-IP`**（不再信任客户端可伪造的自定义头，不以 `127.0.0.1` 兜底；缺失或非法统一标记为 `unknown` 且不享任何回环特权）。
- **开箱初始化 Fail-Fast（根治 P0-4）**：生产环境启动校验若 `SETUP_TOKEN` 缺失且站点未初始化，明确记录错误并在 `/api/setup/status` 清晰提示配置指引，杜绝静默 403 死锁。
- **IP 访问日志异步/聚合落库**：高频 IP 计数先写入 **EdgeOne KV** 内存/键值窗口，避免每次 GET 请求都对 PostgreSQL 产生同步写事务（大幅降低数据库写负载与接口延迟），后台接口实时聚合展示并按策略定期归档清理。

### 5.2 API 路由与聊天室改造

- **完整兼容并演进 v1.x 全部 8 组接口**（见 [docs/api.md](./api.md)）：`system`、`auth`、`blocks`、`recommend`、`posts`、`chat`、`checkin`、`admin`，全部改用 Zod 入参校验并统一返回 `{ success, data }` / `{ success: false, error: { code, message } }` 信封（含 `bootstrap` 聚合接口）。
- **新增 3 组接口**：
  - `POST /api/upload/presign`：校验权限、MIME/扩展名白名单、单图/单日/全站容量上限 → 签发 60s 有效的 R2 `quarantine/` 预签名直传 URL；
  - `POST /api/upload/complete`：前端上传完毕后调用，校验文件头 Magic Bytes 与 SHA-256 去重 → 触发图片机审 → 决定转正 `approved/`、转待审或删除；
  - `POST /api/report`：实名用户举报帖子/评论/聊天消息，触发去重计数与自动熔断逻辑。
- **聊天室实时化（去轮询）**：
  - **写路径**：发消息 `POST /api/chat/messages`、撤回 `DELETE /api/chat/messages` 全部走 Hono API（严格做登录鉴权、封禁拦截、限流、第一层同步审查、入 PostgreSQL 落库，然后触发 Supabase Realtime Broadcast 推送给房间内在线成员）。
  - **读路径**：进房拉最近 50 条历史走 `GET /api/chat/messages`，后续实时增量全部由客户端直连 **Supabase Realtime Channel** 接收（**0 EdgeOne 函数消耗**）。

---

## 6. 数据库设计（PostgreSQL + Drizzle ORM）

### 6.1 核心表结构升级原则（相比 v1.x）

1. **全面拥抱原生 PostgreSQL 类型**：
   - 时间戳 `VARCHAR(64)` → `TIMESTAMPTZ NOT NULL DEFAULT NOW()`；
   - 布尔标志 `TINYINT(1)` → `BOOLEAN NOT NULL DEFAULT FALSE`；
   - 38 位权限位 `VARCHAR(64)` → 原生 `BIGINT NOT NULL DEFAULT 31`（64 位有符号整数完美覆盖 38 位无符号掩码，支持 SQL 层原生位运算 `(permissions & $1) = $1`！）；
   - `media_json` / `poll_json` / `site_config.value` → 原生 `JSONB`。
2. **原生中文模糊搜索（根治 P1-1、P1-3）**：
   - 启用 `CREATE EXTENSION IF NOT EXISTS pg_trgm;`；
   - 在 `post(title, content)` 和 `users(name, student_id)` 上建立 **GIN `gin_trgm_ops` 索引**，统一封装单源 `escapeLike(q, '!')` + `ILIKE $1 ESCAPE '!'`，中文子串搜索毫秒级返回。
3. **原子事务与无副作用计算（根治 P1-2、P1-9、P1-10）**：
   - 发帖/评论/签到与 `bumpUserExp(tx, userId, delta)` 放入同一个 Drizzle `db.transaction(async (tx) => ...)`；经验与等级先在事务中算出目标值再单次 `UPDATE`，彻底消除列赋值求值顺序差异；
   - `drizzle-kit` 迁移默认在 PostgreSQL 事务中执行 DDL，失败自动完整回滚，绝不残留半成品表结构。

### 6.2 数据表清单（20 张表）

#### A. 延续与升级的业务核心表（17 张）

| 表名 | 关键升级要点 |
| :--- | :--- |
| `site_config` | `value JSONB`；新增 `moderation_mode`（4 档审核策略）、`night_guard_window`、`webhook_url`（加密或放环境变量） |
| `users`（原 `user`，避开 PG 保留字） | `permissions BIGINT`、`exp INT`、`level SMALLINT`、`password_hash TEXT`（支持 `scrypt$`/`argon2id$`/`pbkdf2$` 平滑升级）、`is_banned BOOLEAN`、`special_title`、`checkin_streak`、`total_checkins` |
| `sessions` | `token_hash CHAR(64) UNIQUE`（仅存 SHA-256 哈希，不存明文 Token）、`expires_at TIMESTAMPTZ`；清理旧会话使用 PG 原生 CTE 原子删除（根治 P0-2） |
| `auth_lockout` | 主键 `lock_key` 改为 `account_hash:ip_hash`，记录 `failures`、`lock_until TIMESTAMPTZ`、`reset_at TIMESTAMPTZ` |
| `blocks` & `block_members` | 板块配置与私密板块成员 `permissions BIGINT` |
| `posts` | `media_ids JSONB`（关联 `media_asset.id`）、`poll_json JSONB`、`visibility`（`public`/`private`/`selected`）、`status`（`published`/`pending`/`rejected`/`folded`）、`review_reason`（仅后台可见）、`report_count INT` |
| `post_visibility_allow` | 仅部分人可见白名单 `(post_id, user_id)` |
| `post_likes` / `bookmarks` / `follows` | 复合主键防重复，外键级联删除 |
| `votes` & `vote_records` | 投票选项 `options_json JSONB`、`expires_at TIMESTAMPTZ` |
| `pinned_items` | 置顶条目与 `expires_at TIMESTAMPTZ` |
| `chat_messages` | 房间消息与引用回复，新增 `moderation_status` 供异步复核自动撤回 |
| `user_checkins` | 唯一约束 `(user_id, checkin_date)`、`luck_value`、`daily_quote` |
| `forbidden_words` | `word UNIQUE`、`category`、`action`（`block`/`review`/`replace`）、`is_enabled BOOLEAN` |
| `ip_access_logs` & `audit_logs` | 定期清理策略（默认保留 90 天）；`audit_logs` 存结构化 `detail JSONB` |

> *说明：v1.x 中 `timeline` / `confession` 表若已收敛进 `posts` 板块体系，v2.0 可直接淘汰，避免冗余表维护；若需保留历史数据则作为只读归档表迁移。*

#### B. 新增的媒体与内容治理表（3 张）

| 表名 | 核心字段 | 用途 |
| :--- | :--- | :--- |
| `media_assets` | `id`, `uploader_id`, `r2_key`, `sha256`, `mime_type`, `size_bytes`, `visibility`（`public`/`private`）, `status`（`quarantine`/`approved`/`review`/`blocked`）, `mod_provider`, `mod_detail JSONB`, `created_at` | 管理直传图片生命周期、**SHA-256 机审去重**、防止未审先露与孤儿文件定期清理 |
| `content_reports` | `id`, `target_type`, `target_id`, `reporter_id`, `reason_code`, `detail`, `status`（`open`/`resolved`/`dismissed`）, `created_at`；唯一索引 `(target_type, target_id, reporter_id)` | 去重记录社区举报，达到阈值（如 3 个不同实名用户）自动触发折叠熔断 |
| `moderation_logs` | `id`, `target_type`, `target_id`, `stage`（`local_ac`/`tms`/`ims`/`llm`/`human`）, `decision`, `risk_tags JSONB`, `raw_snapshot TEXT`, `operator_id`, `created_at` | 全链路审核审计追踪与申诉溯源 |

---

## 7. 安全体系与防刷账单架构

### 7.1 历史高危漏洞闭环对照（对齐 `CODE-REVIEW.md`）

| 原问题编号 | 问题摘要 | v2.0 架构级根治方式 |
| :--- | :--- | :--- |
| P0-1 | Shell 部署脚本 `APP_DIR` 无校验风险 | 彻底弃用 Linux 部署脚本，改为 EdgeOne Pages Git 自动部署 |
| P0-2 | MySQL `NOT IN ... LIMIT` 导致登录 500 | 统一 PostgreSQL + Drizzle 类型安全查询 |
| P0-3 | Wrangler 直接执行 MySQL DDL 建表失败 | 统一 `drizzle-kit` 面向 PostgreSQL 迁移 |
| P0-4 | 生产模式缺 `SETUP_TOKEN` 开箱死锁 | `server/env.ts` 启动强校验 + 初始化状态页显式指引 |
| P0-5 | 仓库残留非跟踪的 AI 规则/钩子文件 | 新仓库严格 `.gitignore` 与 CI 检查，不保留无关本地代理文件 |
| P1-1 / P1-3 | 搜索 `ESCAPE` 语法报错与转义不一致 | PG `pg_trgm` + 单源 `escapeLike(q, '!')` |
| P1-2 | MySQL `UPDATE` 赋值顺序致经验双倍累加 | PG 原生快照语义 + 事务内单源 `bumpUserExp` |
| P1-4 | 账号锁定可被他人定向永久锁死 | 锁定键改为「账号 + 真实 IP」、输对密码即清锁、失败计数封顶并硬重置 |
| P1-5 | 自定义 IP 头伪造绕过限流 | 仅信任 EdgeOne 覆写的 `EO-Connecting-IP`，移除回环兜底 |
| P1-6 / P1-7 | 偶发 401 清草稿 / 退出后草稿泄露游客 | 区分会话过期与主动登出；草稿严格比对 `uid` 并带过期时间 |
| P1-8 | 后台前端权限门禁与服务端要求不一致 | `shared/permissions.ts` 前后端共用能力映射表 |
| P1-9 | 发帖/加经验/审计非事务 | 全部合入同一 PostgreSQL 事务 |
| P1-10 | 迁移非幂等、无 checksum 中途卡死 | `drizzle-kit` 事务 DDL + 迁移哈希记录 |

### 7.2 认证、会话与密码学基线

- **密码哈希**：新注册与改密统一使用 Node 原生 `crypto.scrypt`（或 `argon2id`），随机 16 字节盐 + `crypto.timingSafeEqual` 恒定时间比对；保留旧 `pbkdf2$` 验证分支，老用户首次成功登录时**在后台事务中无感重哈希升级**。
- **会话安全**：Cookie `rippling_session` 强制 `HttpOnly; Secure; SameSite=Lax; Path=/`；服务端仅存 `SHA-256(token)`，改密/封禁时立刻清除该用户全部会话；单用户最多保留 5 个活跃会话。
- **注册防枚举**：登录失败统一返回泛化提示（不区分账号是否存在或密码错误），429 限流不暴露账号存在性。

### 7.3 `edgeone.json` 安全响应头模板

```json
{
  "buildCommand": "npm run build",
  "outputDirectory": "./web/dist",
  "rewrites": [
    { "source": "/api/(.*)", "destination": "/api/$1" },
    { "source": "/((?!api/|assets/).*)", "destination": "/index.html" }
  ],
  "headers": [
    {
      "source": "/assets/(.*)",
      "headers": [
        { "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }
      ]
    },
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Strict-Transport-Security", "value": "max-age=31536000; includeSubDomains" },
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "X-Frame-Options", "value": "DENY" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
        { "key": "Permissions-Policy", "value": "camera=(), microphone=(), geolocation=()" },
        {
          "key": "Content-Security-Policy",
          "value": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://img.yourdomain.com blob: data:; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.r2.cloudflarestorage.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
        }
      ]
    }
  ]
}
```

### 7.4 EdgeOne 专业版防刷与账单安全 4 道防线

| 防线 | 具体配置动作 | 解决什么风险 |
| :--- | :--- | :--- |
| **第 1 道：物理资金上限** | 腾讯云账户采用**预充值小额余额（如 50~100 元）**，不绑定自动扣款信用卡 | 极端情况下最多损耗可控余额并自动停服，**绝不产生天价账单** |
| **第 2 道：用量封顶策略** | 在 EdgeOne 控制台开启用量封顶，阈值设为月套餐额度的 **80%~90%** | 给 ~10 分钟统计延迟留缓冲，自动阻断持续盗刷 |
| **第 3 道：边缘主动防刷** | 开启 **流量防盗刷** + **Web 速率限制**（单 IP 分钟级阈值触发 JS 挑战）+ **图片 Referer 防盗链** | 在边缘层直接拦截恶意脚本与外站盗链，不消耗后端函数 MU 算力 |
| **第 4 道：实时突增告警** | 腾讯云费用中心开余额/日消费预警 + 可观测平台开「HTTP 请求突增」短信/微信通知 | 攻击发生几分钟内直达手机，第一时间介入 |

---

## 8. 图片存储与加速架构（R2 + EdgeOne）

### 8.1 存储桶与加速配置

- **Cloudflare R2**：创建单个私有桶（地区选 **亚太 APAC**），禁止开启 `*.r2.dev` 公开链接；桶内分两个逻辑前缀：
  - `quarantine/{yyyy}/{mm}/{uuid}.webp`：新上传未审核文件的隔离区（对外不可访问）；
  - `approved/public/{yyyy}/{mm}/{uuid}.webp`：公开帖审核通过的图片；
  - `approved/private/{yyyy}/{mm}/{uuid}.webp`：私密板块 / 仅部分人可见帖子的图片。
- **EdgeOne 图片加速域（`img.yourdomain.com`）**：
  - 源站选 **S3 兼容私有对象存储**，指向 R2 Endpoint（`Region: auto`、HTTPS 回源、只读 Access Key），且规则引擎仅允许回源 `approved/public/*` 路径（禁止通过 `img.yourdomain.com` 直接访问 `quarantine/` 和 `approved/private/`）；
  - 缓存 30 天 + 防盗链（仅放行 `wall.yourdomain.com` 及空 Referer 兼容微信预览）；
  - 私密帖子图片由 Hono 校验帖子可见权限后，签发 5 分钟有效期的 **R2 私有预签名读取链接**（或 EdgeOne 鉴权 URL）。

### 8.2 图片上传与先审后露时序

```mermaid
sequenceDiagram
    participant U as 前端浏览器
    participant API as Hono API (Node Functions)
    participant DB as Supabase PG
    participant R2 as Cloudflare R2 私有桶
    participant IMS as 腾讯云 IMS 机审

    U->>U: Canvas 压 WebP (<=150KB) + 剥离 EXIF + 计算 SHA-256
    U->>API: POST /api/upload/presign (含 sha256, size, mime)
    API->>DB: 检查全站总配额 & 查 sha256 是否已审核过
    alt 命中已通过的 SHA-256 缓存
        API-->>U: 直接复用已有 approved mediaId (0 上传 0 机审费)
    else 新图片
        API-->>U: 返回 60s 预签名直传 URL (quarantine/ 前缀)
        U->>R2: PUT 预签名直传 (不经过 EdgeOne 函数)
        U->>API: POST /api/upload/complete (mediaId)
        API->>R2: 读取前 16 字节校验 Magic Bytes (严禁 SVG)
        API->>IMS: 提交图片内容与 OCR 机审
        alt 机审通过 (pass)
            API->>R2: 复制至 approved/ 并删除 quarantine/
            API->>DB: media_assets.status = approved
            API-->>U: 返回可用 mediaId 与加速 URL
        else 疑似违规 (review)
            API->>DB: media_assets.status = review (随帖进人工队列)
            API-->>U: 提示已转入人工审核
        else 明确违规 (block)
            API->>R2: 立即删除 quarantine/ 文件
            API->>DB: 记录 moderation_logs
            API-->>U: 返回脱敏拦截提示
        end
    end
```

---

## 9. 「四层漏斗」内容审查系统

专门针对校园墙（含未成年人保护、反霸凌、防开盒、防夜间炸版）设计，兼顾速度与低成本：

```mermaid
flowchart TD
    In["发帖 / 评论 / 聊天 / 传图"] --> L1["第 1 层：同步毫秒级本地防线（0 成本）<br/>AC 自动机 + 繁简/零宽/同形字 + 隐私/引流正则 + 刷屏去重"]
    L1 -->|"命中 block"| Reject["直接拦截（返回脱敏提示 + 记审计）"]
    L1 -->|"命中 review"| Queue["转人工待审队列（status = pending）"]
    L1 -->|"通过 / replace 脱敏"| Mode{"第 3 层：站点审核档位与用户信任度"}

    Mode -->|"全站紧急先审 / 夜间托管 / 匿名与新号必审"| L2R["第 2 层：AI 机审打标（TMS/IMS + 轻量 LLM）<br/>产出风险标签辅助快审"]
    L2R --> Queue

    Mode -->|"常规放行通道"| L2["第 2 层：AI 语义 + 图片机审<br/>腾讯云 TMS/IMS + 轻量 LLM 判霸凌/开盒/自伤"]
    L2 -->|"明确违规"| Reject
    L2 -->|"疑似风险"| Queue
    L2 -->|"安全放行"| Pub["公开发布（status = published）"]

    Pub --> L4{"第 4 层：社区举报监控"}
    L4 -->|"收到 >= 3 个不同实名用户举报"| Fold["自动折叠转待审（status = folded）"]
    Fold --> Alert["Webhook 秒推管理员手机"]
    Queue -->|"高危标签 / 队列积压"| Alert
```

### 各层核心规则

1. **第 1 层（本地确定性拦截 · < 3ms）**
   - `forbidden_words` 同步至 `EdgeOne KV`，加载时编译为 **AC 自动机**；
   - 归一化链路：`NFKC` → `繁简转换` → `西里尔/希腊同形字折叠` → `零宽/不可见字符清除` → `非换行分隔符去噪`；
   - 结构化规则：大陆手机号、18 位身份证号、常见 `vx/扣扣/刷单` 变体直接转 `review`；`EdgeOne KV` 记录 5 分钟内容指纹防刷屏；
   - 图片严禁 `.svg`，强制 Magic Bytes 校验与前端去 EXIF。
2. **第 2 层（AI 文本与图片机审 · 低成本防绕过）**
   - **腾讯云 TMS / IMS**：识别涉政、涉黄、暴恐、违规广告与**图片截图中的 OCR 违规文字**；
   - **轻量 LLM 结构化复核**（如 Qwen-Turbo / DeepSeek / Flash-Lite，按需仅对长文、匿名帖或疑似文本触发）：输出固定 JSON `{ decision, tags: ["bullying" | "doxxing" | "self_harm" | "spam" | "none"], summary }`，专抓无脏字校园霸凌、造谣挂人与极端自伤倾诉（遇到 `self_harm` 高危标记可额外向发帖者展示温柔关怀与校园心理求助热线提示，并通知管理员关注）。
3. **第 3 层（动态 4 档策略，后台一键切换）**
   - `normal`：机审通过即发，疑似进人工；
   - `strict_anon`（**推荐默认**）：实名老用户机审放行；**匿名帖、注册后前 3 条帖、含图/外链帖**必进人工审核；
   - `night_guard`：每日设定时段（如 `23:00–07:00`）自动对匿名帖与高敏板块切「先审后发」；
   - `lockdown`：紧急全站先审后发开关。
   - *聊天室例外*：第 1 层同步拦截 + 第 2 层异步机审（高危自动撤回并广播撤回事件）+ 限制新号发言频次。
4. **第 4 层（社区共治与防探测）**
   - **举报自动熔断**：同一内容收到 `>= 3` 个不同实名正常用户举报，自动下架折叠并推管理员手机 Webhook；
   - **信息脱敏**：向普通用户返回的拦截理由仅显示大类（如「内容疑似包含不当或隐私信息」），**严禁回显具体命中词**；后台 `ReviewQueue.vue` 展示高亮命中详情、AI 风险摘要并支持键盘快捷键（`A` 通过 / `R` 驳回 / `D` 删帖封禁）。

---

## 10. 分阶段实施路线图与验收标准

为控制复杂度并保证每一步都可独立验证，建议分 **5 个阶段** 推进：

| 阶段 | 核心交付物 | 验收标准（DoD） |
| :--- | :--- | :--- |
| **Phase 0：云基建准备**（0.5 天） | 注册配置 EdgeOne Pages 专业版、Supabase（亚太 PG）、Cloudflare R2（亚太私有桶）与自定义域名；配置好 **4 道账单防线** | 域名 HTTPS 正常；`edgeone.json` 安全响应头生效；R2 通过 EdgeOne `img.` 私有回源读取测试图片成功 |
| **Phase 1：后端底座与数据层**（3~4 天） | 搭建 `shared/`、`server/`、`node-functions/` 与 `drizzle/` PG 迁移；实现认证、38 位权限、三档登录墙、KV 限流与全部核心业务路由 | `vitest` 单元测试与安全回归测试（覆盖原 P0/P1 全部用例）100% 通过；本地与 EdgeOne 预览环境联调无错 |
| **Phase 2：前端重构与分包**（4~5 天） | 搭建 `web/`（Vite + Vue 3 + Hono RPC）；迁移首页推荐流、板块、帖子详情、发帖草稿与独立分包的 `/admin` TDesign 后台 | 前台首屏 Brotli 体积 `< 80 KB`；前台零加载后台 UI Chunk；微信/QQ WebView 与 iOS Safari 登录态稳定、草稿无泄露 |
| **Phase 3：图床、实时聊天与四层审核**（3~4 天） | 上线 R2 预签名直传（WebP + 去 EXIF + SHA-256 去重）、Supabase Realtime 聊天室、AC 自动机 + TMS/IMS + LLM + 举报熔断 + 手机 Webhook | 聊天室无轮询实时收发（断网自动降级）；发图先隔离后放行、SVG 被拒绝；3 人举报自动折叠并触发手机推送 |
| **Phase 4：数据迁移与灰度上线**（1~2 天） | 编写一次性脚本将现有 SQLite/MySQL 存量用户（含旧 PBKDF2 哈希）、板块、帖子、违禁词导入 Supabase PG；完成全链路压测与安全验收 | 老账号无需改密即可登录并自动升级密码哈希；所有帖子/权限/置顶核对一致；旧站只读备份留档 30 天以便回滚 |

---

## 11. 环境变量清单（部署配置参考）

上线前在 EdgeOne Pages 控制台（**环境变量与密钥**）配置，严禁提交进 Git 仓库：

```bash
# 运行环境与初始化
NODE_ENV=production
SETUP_TOKEN=<openssl rand -hex 24 生成>
SITE_ORIGIN=https://wall.yourdomain.com
IMG_CDN_ORIGIN=https://img.yourdomain.com

# 数据库与实时通道（Supabase）
DATABASE_URL=postgresql://postgres.<ref>:<pwd>@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<仅服务端用于 Realtime Broadcast，绝不下发前端>
VITE_SUPABASE_URL=https://<ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<仅用于订阅公开聊天频道>

# 对象存储（Cloudflare R2）
R2_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
R2_BUCKET=rippling-media
R2_ACCESS_KEY_ID=<读写令牌 ID>
R2_SECRET_ACCESS_KEY=<读写令牌 Secret>
MEDIA_MAX_TOTAL_BYTES=8589934592   # 8GB 软熔断，锁死在 R2 10GB 免费档内

# 内容安全与管理员告警（Phase 3 启用）
TENCENT_SECRET_ID=<最小权限子账号，仅授权 TMS/IMS>
TENCENT_SECRET_KEY=<...>
LLM_MOD_API_URL=<轻量模型接口>
LLM_MOD_API_KEY=<...>
ADMIN_WEBHOOK_URL=<企业微信/飞书/钉钉机器人地址>
```
