# Cardien v2（三初校园墙）

> 单机部署的校园墙：**Nginx（TLS / 静态资源 / 反代）+ Node.js 22 常驻进程（Hono / Zod / Drizzle ORM）+ 自建 PostgreSQL + Cloudflare R2**，前端为 Vite 6 / Vue 3。架构说明见 [docs/architecture-v2.md](docs/architecture-v2.md)。

## 目录结构

```text
.
├── package.json          # 统一脚本与依赖
├── tsconfig.json         # 严格 TypeScript 与路径别名（@shared / @server / @web）
├── drizzle.config.ts     # Drizzle Kit PostgreSQL 迁移配置
├── vitest.config.ts      # Vitest 单元测试与 PGlite 集成测试配置
├── .env.example          # 环境变量模板（复制为 .env 后填写）
├── shared/               # 前后端单一数据源（38 位权限、等级/称号、常量、Zod Schema）
├── server/               # Hono 后端应用、Drizzle 数据层与四层内容审查服务
│   ├── app.ts            # 7 层中间件 + 13 组路由挂载
│   ├── env.ts            # 环境变量 Zod 启动期校验
│   ├── prod-server.ts    # 生产常驻入口（systemd 守护，只监听回环）
│   ├── local-dev.ts      # 本地开发入口（可回退 PGlite）
│   ├── db/               # client.ts / schema.ts（33 张表）/ queries/
│   ├── middleware/       # security / rate-limit / csrf / auth / login-wall / etag
│   ├── routes/           # 13 组业务路由模块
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
├── docs/                 # 架构文档
└── test/                 # Vitest 单元、安全回归与 PGlite 全栈集成测试
```

## 部署架构

```text
客户端 ──HTTPS──> Nginx（443）
                    ├─ /assets/*、根级静态文件 ──> web/dist（直接返回）
                    ├─ /api/*  ──反代──> Node 127.0.0.1:8788（Hono）
                    └─ 其余路径 ──> index.html（SPA 回退）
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

```bash
sudo git clone https://github.com/QiReal2134/Cardien.git /var/www/cardien
cd /var/www/cardien
sudo npm ci --omit=dev      # 仅运行时依赖，不需要 vite / tsc / vitest

# 前端产物不在服务器编译：按最新 Release tag 下载预编译包并校验 SHA-256
TAG="$(curl -fsSL https://api.github.com/repos/QiReal2134/Cardien/releases/latest \
  | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.tag_name)')"
VER="${TAG#v}"
ASSET="cardien-web-dist-v${VER}.tar.gz"
sudo mkdir -p /tmp/dist-new
sudo curl -fsSL -o "/tmp/dist-new/${ASSET}" \
  "https://github.com/QiReal2134/Cardien/releases/download/${TAG}/${ASSET}"
sudo curl -fsSL -o "/tmp/dist-new/${ASSET}.sha256" \
  "https://github.com/QiReal2134/Cardien/releases/download/${TAG}/${ASSET}.sha256"
(cd /tmp/dist-new && sha256sum -c "${ASSET}.sha256")
sudo tar --no-same-owner --no-same-permissions -xzf "/tmp/dist-new/${ASSET}" -C /tmp/dist-new
sudo rm -rf web/dist && sudo mv /tmp/dist-new/dist web/dist
sudo rm -rf /tmp/dist-new

sudo chown -R cardien:cardien /var/www/cardien
```

> 首次部署同样**不在服务器编译前端**：产物由发布方在本地/CI 编译后随 Release 上传。
> 完整发布流程与打包规范见 [`RELEASE.md`](./RELEASE.md)。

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
| `R2_ENDPOINT` / `R2_BUCKET` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | 图片对象存储，四项必须齐全（生产缺失会启动失败） |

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

### 7. 完成站点初始化

浏览器访问站点，按引导创建站长账号（需提供 `SETUP_TOKEN`）。初始化完成后可从环境变量中移除 `SETUP_TOKEN` 并重启服务。

## 更新

```bash
sudo -u cardien /var/www/cardien/deploy/update.sh
```

脚本依次执行：拉取 `origin/main` → `npm ci --omit=dev` → 从 GitHub Release 下载**预编译**前端产物并校验 `.sha256` 与归档条目 → 原子替换 `web/dist` → 应用数据库迁移（`scripts/migrate-runtime.ts --env-file /etc/cardien/api.env`）→ 清理旧产物并重启 `cardien-api`（任意步骤失败自动回滚代码与前端产物）。

**服务器不编译前端**：产物由发布方在本地/CI 编译后随 Release 上传（`cardien-web-dist-v<版本>.tar.gz` 及配套 `.sha256`，顶层目录 `dist/`）。
前端构建依赖（`vue` / `tdesign-vue-next` / `vite` / `tsc` / `vitest`）均位于 `devDependencies`，`--omit=dev` 后服务器仅保留最小后端运行时依赖；且 `cardien-api.service` 的 `MemoryMax=1G` 撑不住 Vite 编译峰值。

> 迁移使用 `scripts/migrate-runtime.ts`（`npm run db:migrate-runtime`，drizzle-orm 运行时 `migrate()`），**不依赖** devDependency 的 `drizzle-kit`，
> 因此 `--omit=dev` 下可用；它会先为存量库自动校准 `drizzle.__drizzle_migrations` 基线，再按 `_journal.json` 顺序仅应用未迁移项。
> 详见 [`RELEASE.md`](./RELEASE.md)「已知的坑」。

**数据安全**：迁移全部幂等，只新增结构与索引，不删除既有数据；站点自定义内容（板块、聊天室名、举报理由、违禁词、轮播图）存于数据库 `site_config`，图片存于 R2，环境变量文件不在仓库内——更新过程均不触碰。

### 后台一键更新（可选，需一次性安装触发单元）

管理后台 → 概览 → 「系统更新」卡片：点「检查更新」比对版本，有新版本时点「立即更新」即可自动完成上面的整套流程，并在卡片上展示进度与日志。

API 进程运行在 `NoNewPrivileges=true` + `ProtectSystem=strict` 下，**不能**自己 git / 装依赖 / 重启，所以采用「触发文件 + systemd path 单元」：

```
后台点「立即更新」→ API 原子写 /var/lib/cardien/update/request.json
  → cardien-update.path（PathChanged）命中
  → cardien-update.service（root）→ 以 cardien 身份跑 deploy/update.sh
  → root 重启 cardien-api → 进度全程写回 status.json 供后台轮询
```

首次安装（只需一次，需 root）：

```bash
sudo bash /var/www/cardien/deploy/install-update-units.sh
```

脚本会创建状态目录、将 `update-runner.sh` 安装至 root 独占的 `/usr/local/libexec/cardien-update-runner.sh`（`0750`）、模板化安装 `cardien-update.service` / `cardien-update.path`、给 `cardien-api.service` 追加 `StateDirectory=cardien`（备份放 `/var/backups/cardien`）、`daemon-reload` 并启用 path 单元。

未安装时后台会显示「自动更新未部署」，此时「立即更新」按钮禁用，仍可手动执行 `deploy/update.sh`。若仓库更新了 `deploy/update-runner.sh`，需人工审阅后重新执行 `install-update-units.sh` 同步至 `/usr/local/libexec/`。

自定义状态目录：传入 `UPDATE_STATE_DIR=/your/path sudo -E bash /var/www/cardien/deploy/install-update-units.sh`，安装脚本会自动模板化更新单元中的 `PathChanged` 与 `Environment=UPDATE_STATE_DIR=…`。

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
| `npm run typecheck` | 全仓执行 `tsc --noEmit` 类型检查（不含 `.vue`；仅本地） |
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
- **对象存储**：R2 为生产必需依赖。图片走预签名直传，不经过应用服务器，因此不占用服务器带宽。
