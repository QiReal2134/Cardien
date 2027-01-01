# Cardien · 论坛与个人博客

> 单机部署的论坛与个人博客：**Nginx（TLS / 静态资源 / 反代）+ Node.js 22 常驻进程（Hono / Zod / Drizzle ORM）+ 自建 PostgreSQL + Cloudflare R2**，前端为 Vite 6 / Vue 3。架构说明见 [docs/architecture-v2.md](docs/architecture-v2.md)，可选扩展说明见 [docs/plugins.md](docs/plugins.md)。

## 选择交付组件

| 组件 | 可独立启动 | 用途 |
| --- | --- | --- |
| Cardien | 是 | 社区论坛或个人博客，含账号、内容、评论、审核、媒体、私信和后台 |
| GXSC-plugin | 否 | 安装到兼容的 Cardien，提供小工具、聊天室、签到、等级称号、邀请码、投票与推荐 |
| Game-plugin | 否 | 可独立安装到 Cardien，提供游戏、云存档、排行榜、好友房、随机匹配与 P2P 联机 |

核心分发包不带扩展。Cardien v2.27.0 配套 [GXSC-plugin v1.5.2](https://github.com/QiReal2134/GXSC-plugin/releases/tag/v1.5.2) 和 [Game-plugin v1.0.2](https://github.com/QiReal2134/Game-plugin/releases/tag/v1.0.2)。按需检出到同级目录，在核心目录执行以下命令。安装插件不会修改数据库。

```bash
cd Cardien
npm run gxsc:status
npm run gxsc:install -- ../GXSC-plugin   # 可选
npm run game:install -- ../Game-plugin   # 可选，可与拆分版 GXSC 共存
# 或：npm run gxsc:uninstall
npm ci
npm run build
```

更换组件后，部署匹配的后端源码与新构建的 `web/dist` 并重启 API。新论坛默认关闭游戏，在后台启用后生效。详见 [组件说明](docs/plugins.md)。

## 目录结构

```text
.
├── package.json          # 统一脚本与依赖
├── tsconfig.json         # 严格 TypeScript 与路径别名（@shared / @server / @web）
├── drizzle.config.ts     # Drizzle Kit PostgreSQL 迁移配置
├── vitest.config.ts      # Vitest 单元测试与 PGlite 集成测试配置
├── .env.example          # 环境变量模板（复制为 .env 后填写）
├── Game-plugin/          # 可选游戏扩展，包含 WebRTC 和 HTTP/SSE 传输
├── GXSC-plugin/          # 可选扩展（独立核心分发包不含此目录）
├── shared/               # 前后端单一数据源（38 位权限、插件注册表、等级/称号、常量、Zod Schema）
├── server/               # Hono 后端应用、Drizzle 数据层与四层内容审查服务
│   ├── app.ts            # 中间件管线（含插件门禁）+ 16 组路由挂载
│   ├── env.ts            # 环境变量 Zod 启动期校验
│   ├── prod-server.ts    # 生产常驻入口（systemd 守护，只监听回环）
│   ├── local-dev.ts      # 本地开发入口（可回退 PGlite）
│   ├── db/               # client.ts / schema.ts（33 张表）/ queries/
│   ├── middleware/       # security / rate-limit / csrf / auth / login-wall / body-limit / etag
│   ├── routes/           # 16 组业务与 SEO 路由模块
│   └── services/         # password / storage-r2 / cache-kv / sms / notify / moderation / update-*
├── deploy/               # 单机部署产物
│   ├── nginx.conf                    # TLS、静态资源、/api 反代
│   ├── nginx-security-headers.conf   # 安全响应头片段（由各静态/HTML location include）
│   ├── cardien-api.service           # systemd API 服务单元（含安全加固）
│   ├── cardien-update.service        # systemd 一键更新执行单元（root 独占 runner）
│   ├── cardien-update.path           # systemd 一键更新路径触发器
│   ├── install-update-units.sh       # 一键更新单元与 root runner 安装脚本
│   ├── update-runner.sh              # 一键更新执行器（降权执行 update.sh + root 重启）
│   └── update.sh                     # 一键更新脚本（校验 .sha256 + 原子替换 + 失败回滚）
├── drizzle/              # 版本化 PostgreSQL DDL 迁移 SQL + meta/_journal.json
├── scripts/              # migrate-runtime.ts（生产运行时迁移）与 migrate-from-v1.ts
├── web/                  # Vite 6 + Vue 3 前端（前台轻量分包，/admin 懒加载 TDesign）
├── docs/                 # 架构与内置插件文档（architecture-v2.md / plugins.md）
└── test/                 # Vitest 单元、安全回归与 PGlite 全栈集成测试
```

## 部署架构

```text
客户端 ──HTTPS──> Nginx（443）
                    ├─ /assets/*、根级静态文件 ──> web/dist（直接返回）
                    ├─ /api/*  ──反代──> Node 127.0.0.1:8788（Hono）
                    └─ 页面、robots.txt、sitemap.xml、llms.txt ──> Hono（访客首屏与发现文件）
```

Node 进程只监听 `127.0.0.1`，不直接暴露公网；TLS、静态资源与安全响应头（含 CSP）全部由 Nginx 承担。

## 快速开始（本地开发）

```bash
npm install
cp .env.example .env

# 一键同时启动后端 API (127.0.0.1:8788) 与前端 Vite (127.0.0.1:5173)
# 会自动加载 .env.local / .env；未配 DATABASE_URL 时自动启用本地 PGlite
npm run dev

# 可选：带示例数据启动，或开启 Node --inspect 调试端口
npm run dev -- --seed
npm run dev:debug
```

如需分终端单独启动：

```bash
npm run dev:api
npm run dev:web
```

## 生产部署

### 1. 准备服务器

```bash
# Node.js 22、PostgreSQL、Nginx、certbot
sudo apt update && sudo apt install -y nginx postgresql certbot python3-certbot-nginx

# 创建运行账号与目录
sudo useradd --system --home /var/www/cardien --shell /usr/sbin/nologin cardien
sudo mkdir -p /var/www/cardien /etc/cardien
```

### 2. 部署代码与依赖

从本仓库对应的 Release 标签检出独立核心；如需扩展，先在构建机按上面的命令安装。用 Node.js 22.22.2+（22.x）或 24.15.0+（24.x）运行 `npm ci && npm run build`，将**同一构建目录的源码、锁文件、部署脚本和 web/dist** 一起放到服务器 `/var/www/cardien`。不要复制开发机的 `.env`、`.pglite-data`、`.workbuddy`（手工 `rsync` / `tar` 同步时务必显式加上 `--exclude=.workbuddy` 等排除参数，避免将本地秘钥与工作区记录带入生产）或 `node_modules`。在部署目录安装运行依赖：

```bash
cd /var/www/cardien
sudo -u cardien npm ci --omit=dev
```

不要用 GitHub 上的旧版本源码、预编译前端或自动更新包覆盖组件分发目录。无网络的服务器需另行准备与目标平台匹配的依赖或 npm 缓存。

### 3. 配置环境变量

```bash
sudo cp .env.example /etc/cardien/api.env
sudo chown root:cardien /etc/cardien/api.env
sudo chmod 640 /etc/cardien/api.env
sudo nano /etc/cardien/api.env
```

生产至少需要填写：

| 变量 | 说明 |
| :--- | :--- |
| `NODE_ENV=production` | 启用生产校验 |
| `DATABASE_URL` | 本机 PostgreSQL 连接串，如 `postgresql://cardien:<密码>@127.0.0.1:5432/cardien` |
| `SITE_ORIGIN` | 完整 `https://` 站点地址（CSRF 同源判定必需，缺失则启动失败） |
| `SETUP_TOKEN` | 首次初始化令牌，建议 `openssl rand -hex 24`；初始化完成后可移除 |
| `STORAGE_DRIVER` | 默认 `r2`，也支持 `s3` 和 `local`。本地磁盘模式应将 `LOCAL_STORAGE_DIR` 指向可写的持久目录 |
| `R2_ENDPOINT` / `R2_BUCKET` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | 生产环境使用 R2 时需配齐四项。兼容 S3 的对象存储可使用对应的 `S3_` 配置 |

安装 Game-plugin 后，在线双人对战默认使用「自动选择」。匹配后先通过 HTTP/SSE 同步，同时尝试 WebRTC 直连或 TURN 中继。持续拥塞或断线时自动回退，重连时保留对局进度。匹配前也可选「P2P 优先」或「服务器中继」。WebRTC 可能向对手暴露网络地址，选择「服务器中继」可关闭 WebRTC。

`GAME_STUN_URLS` 和 `GAME_TURN_URLS` 支持逗号分隔的多个地址。启用 TURN 还需设置 `GAME_TURN_USERNAME` 与 `GAME_TURN_CREDENTIAL`。请使用受限的 TURN 客户端凭据，这些值会下发给参与协商的玩家。详见 Game-plugin 的 README。

### 4. 初始化数据库

```bash
cd /var/www/cardien
# 使用运行时迁移脚本（不依赖 devDependency 的 drizzle-kit，且安全解析 api.env，无需 shell source）
sudo -u cardien npm run db:migrate-runtime -- --env-file /etc/cardien/api.env
```

### 5. 启动 API 服务

```bash
sudo cp deploy/cardien-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cardien-api
sudo systemctl status cardien-api
journalctl -u cardien-api -f      # 查看日志
```

### 6. 配置 Nginx 与证书

```bash
# 安装安全响应头片段，并将 deploy/nginx.conf 中的 your-domain.example 与证书路径替换为实际值
sudo install -m 0644 deploy/nginx-security-headers.conf /etc/nginx/snippets/cardien-security-headers.conf
sudo cp deploy/nginx.conf /etc/nginx/sites-available/cardien.conf
sudo ln -s /etc/nginx/sites-available/cardien.conf /etc/nginx/sites-enabled/
sudo certbot --nginx -d your-domain.example
sudo nginx -t && sudo systemctl reload nginx
```

> **关键安全项**：`deploy/nginx.conf` 中的 `proxy_set_header EO-Connecting-IP $remote_addr` 必须保留。应用在生产环境只信任该头获取客户端 IP，若反代未覆写，客户端可伪造 IP 绕过限流。

已有站点升级时，请同步 [Nginx 的上传与审核配置](docs/architecture-v2.md#104-更新与数据安全)，检查通过后重载。更新脚本会保留系统中的站点配置。

### 7. 完成站点初始化

浏览器访问站点，按引导创建站长账号（需提供 `SETUP_TOKEN`）。初始化完成后可从环境变量中移除 `SETUP_TOKEN` 并重启服务。

**站点模式**：初始化向导或后台「站点配置 → 站点模式」可选社区论坛和个人博客。存量站点缺少 `siteMode` 时保持论坛。博客首页按时间展示站长文章；只有站长（`super_admin`）能写文章，读者按原有权限评论。私密范围、登录墙和原有链接保持不变；切换模式不会搬迁或清空帖子、文章、评论。首次开设博客没有公开板块时会创建「文章」。建议公开博客选择「开放浏览」，并填写站点名称、简介。

**注册与扩展**：新建站点默认账号注册，无需手机号；旧站缺少 `registrationMode` 时维持短信模式。纯核心不需要 GXSC。安装后可在「GXSC 扩展」分别启停八项功能；升级与邀请码强制策略见 [组件说明](docs/plugins.md)。

### 搜索收录与 AI 搜索（SEO / GEO）

- 将 `SITE_ORIGIN` 设为对外的 HTTPS 主域名。首次升级需合并 [Nginx 配置](deploy/nginx.conf) 中的发现文件、`/index.html`、`/` 和 `@cardien_page` 路由，执行 `nginx -t` 后重载。仅替换前端产物不会启用首屏渲染。
- Node 启动时读取同版本的 `web/dist/index.html`。首页与详情页首屏只使用游客可见数据，后续导航由 Vue 接管。不要在 CDN 缓存页面 HTML；切换登录墙后同步刷新站点地图和 `llms.txt` 缓存。
- 开放模式收录公开板块与已发布的公开主帖；软登录墙不列出板块或帖子；硬登录墙只收录首页。私信、后台、搜索结果与分享码页面不收录。`llms.txt` 只列站点级入口，不汇总用户内容。
- 上线后检查页面源代码的标题、canonical 和 JSON-LD，核对 `/robots.txt`、`/sitemap.xml` 与 `/llms.txt` 均使用主域名，再向搜索平台提交 `/sitemap.xml`。单份站点地图最多包含 50,000 个 URL，帖子按新到旧排列。

## 更新与回滚

### 多仓验证

核心和两个插件分开维护。核心 CI 验证纯核心、GXSC、游戏单装和双插件组合，Game CI 同样验证游戏单装和双插件组合。默认取对方 main。发版时用仓库变量 `GXSC_PLUGIN_REF`、`GAME_PLUGIN_REF`、`CARDIEN_CORE_REF` 或手动工作流指定已核对的提交。构建记录需包含各仓提交号。版本字符串和 cardienApi 相同不代表内容相同。

本地安装会接管三个 `installed.ts`。修改插件源码后，在核心目录执行 `node scripts/components.mjs replace ../GXSC-plugin` 更新已安装副本，执行 `npm run gxsc:status` 复核。提交纯核心前先卸载扩展，确保三个入口与 `scripts/cardien-stubs` 的模板一致。需要同时保留组合工作区和纯核心交付物时可运行 `npm run components:pack`。若入口或摘要不符，先保存目录和回执，再从干净核心安装经核对的插件。安装器在回滚不完整时会打印保留的暂存目录。

### 本次迁移及恢复边界

升级前备份 PostgreSQL、媒体文件、部署目录和运行配置。0023 增加首次发布事件表，清理历史已发稿件的排期，并把有未解决审核记录或未获批附件的旧定时稿移入待审。升级后请检查待审队列。生产服务定时处理到期文章、投递重试及过期快传。Webhook 按文章和订阅端标识去重，收件方应识别幂等键。SMTP 接收后、进度写入前若进程中断，可能重复投递。

后台 JSON 仅供业务数据导出。它包含独立页、历史修订、标签、游戏记录和订阅等内容，媒体仅含元数据。密码、会话、验证码、第三方账号绑定、访客标识、订阅令牌、Webhook 地址及密钥、临时快传、访问日志和待发任务不随导出恢复。存放导出文件时请保护其中的个人信息。灾难恢复应使用完整数据库与文件备份。

### 后台更新

站长在「系统更新」可分别检查 Cardien 和已安装的 GXSC-plugin、Game-plugin。一次只更新一项。目标组件的 Release 须提供与其余已安装组件版本完全匹配的前端包和同名 `.sha256`。更新成功后重新检查下一项。旧版后台提示「Game 需手动更新组合包」或没有可用的中间组合时，按下节首次手动升级。

后台更新需要保留核心的 Git 检出和 `origin`，插件由安装器管理并保留回执。运维人员须审阅并同步支持 Game 的 `deploy/update.sh`、独立 runner 和 systemd 单元。仅替换站点源码不会更新已安装的 runner。详见[发布与首次升级](RELEASE.md#首次升级与更新服务)。

更新脚本在健康检查成功前保留上一版本，失败时恢复程序、依赖及前端。数据库迁移不会自动降级。插件回滚后尝试重启旧服务。核心回滚后默认由管理员核对迁移兼容性再重启，已验证兼容时可在更新单元中设置 `RESTART_PREVIOUS_CORE=1`。

### 手动组件交付

无 `.git` 的分发目录、首次安装或卸载插件、缺少升级路径的旧版站点均需手动部署。先备份 PostgreSQL、环境变量和当前部署目录，在独立目录组装目标核心与插件。使用经校验的对应前端包，或在构建机用同一组源码构建并测试。沿用原数据库、媒体存储和 `/etc/cardien/api.env`。切换时暂停写入，执行 `npm run db:migrate-runtime -- --env-file /etc/cardien/api.env`，重启 API 并核验健康状态。保留上一套程序与迁移前备份，分别用于代码回滚与数据恢复。

测试使用临时内存 PGlite。**不要在生产数据库执行 seed、reset 或用测试快照覆盖数据**。旧站保留强制邀请码时，卸载扩展不会自动放开注册；如需普通注册，须由管理员显式关闭强制邀请码。

## 常用脚本

| 命令 | 说明 |
| :--- | :--- |
| `npm start` | 启动生产 API 服务（`server/prod-server.ts`） |
| `npm run dev` | 一键并行启动本地 API 与前端 Vite（支持 `--seed` / `--debug`） |
| `npm run dev:debug` | 以 Node `--inspect` 调试模式启动全栈服务 |
| `npm run dev:api` | 启动本地 Hono API 开发服务（`server/local-dev.ts`） |
| `npm run dev:api:debug` | 以 `--inspect` 模式启动本地 API 服务 |
| `npm run dev:web` | 启动 Vite 前端开发服务器 |
| `npm run build` | 构建前端产物至 `web/dist`（**仅本地/CI，服务器禁止执行**） |
| `npm run typecheck` | 全仓执行 `vue-tsc --noEmit` 类型检查（含 `.vue` 和已安装的 GXSC；仅本地） |
| `npm test` | 运行全部 Vitest 单元与 PGlite 集成测试（仅本地） |
| `npm run check` | 一键执行 `typecheck` + `test` + `build`（支持 `--quick` 跳过 build） |
| `npm run db:generate` | 根据 `server/db/schema.ts` 生成 Drizzle 迁移 |
| `npm run db:migrate` | 本地开发用：按 `drizzle/meta/_journal.json` 顺序执行 `drizzle/*.sql`（需 devDependency 的 drizzle-kit） |
| `npm run db:migrate-runtime` | 生产用：同效果但不依赖 drizzle-kit，`--omit=dev` 后可用（支持 `--env-file`） |
| `npm run db:migrate-v1` | 从 v1.x 迁移历史数据至 v2 PostgreSQL |
| `npm run db:seed` | 为本地开发库填充演示数据（幂等） |
| `npm run db:reset` | 清空本地 `.pglite-data` 并重建 schema（加 `-- --seed` 可同时填充演示数据） |

## 数据库迁移说明

- `drizzle/` 下的 SQL 全部**幂等**（`IF NOT EXISTS` / `ON CONFLICT` / `DO $$ ... EXCEPTION`），可重复执行。
- **执行顺序的唯一权威是 `drizzle/meta/_journal.json`**（`server/db/client.ts` 的 `readAllMigrationSql()` 按 `entries[].idx` 拼接），
  不是文件名排序——新增迁移必须同时在 `_journal.json` 追加条目，否则会被漏掉。
- 本地开发与测试使用 `server/db/client.ts` 的 `applyInitialSchemaToPglite()` / `applyInitialSchemaToPg()`，在单事务内执行全部迁移；
  生产增量更新使用 `scripts/migrate-runtime.ts`（drizzle-orm 运行时 `migrate()`，按 journal 顺序只应用未迁移项，
  记录哈希到 `drizzle.__drizzle_migrations`，与 `drizzle-kit migrate` 兼容）。
- 生产环境**不会在启动时自动应用迁移**，必须显式执行 `npm run db:migrate-runtime -- --env-file /etc/cardien/api.env`（`deploy/update.sh` 已内置该步骤）。
- 新增索引/约束请**追加新的迁移文件**（如 `0014_xxx.sql`）并在 `meta/_journal.json` 追加对应条目，不要修改历史迁移文件内容。

## 运行时说明

- **KV**：单机部署不注入外部 KV 绑定，`server/services/cache-kv.ts` 使用进程内内存 LRU；限流与锁定计数在进程重启后重置。如需多实例部署，需自行接入外部 KV 或改为 PostgreSQL 计数表。
- **聊天室实时性**：默认通过增量轮询同步消息；仅在配置了 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` 时才启用 Realtime 广播，自建 PostgreSQL 场景通常不配置。
- **附件和音视频**按上传者等级限制单个文件。LV1 至 LV6 分别为 50、100、150、200、300、400 MB，普通管理员按等级计算，站长为 1 GB（1024 MB）。图片仍限每张 5 MB。每日上传次数和全站存储配额仍然有效。
- **媒体存储**支持 R2、兼容 S3 的对象存储和本地磁盘。对象存储模式下，浏览器直接上传到存储端。本地模式通过 Nginx 和应用服务器写入磁盘。
