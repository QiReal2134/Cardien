# Rippling v2.0（三初校园墙）

> 基于 **EdgeOne Pages + Vite 6 / Vue 3 + Hono / Zod / Drizzle ORM + Supabase PostgreSQL & Realtime + Cloudflare R2** 的校园墙。架构说明见 [docs/architecture-v2.md](docs/architecture-v2.md)。

## 目录结构

```text
.
├── edgeone.json          # EdgeOne Pages 构建、SPA 路由重写与安全响应头
├── package.json          # 统一脚本与依赖
├── tsconfig.json         # 严格 TypeScript 与路径别名（@shared / @server / @web）
├── drizzle.config.ts     # Drizzle Kit PostgreSQL 迁移配置
├── vitest.config.ts      # Vitest 单元测试与 PGlite 集成测试配置
├── .env.example          # 环境变量模板（复制为 .env 后填写）
├── shared/               # 前后端单一数据源（38 位权限、等级/称号、常量、Zod Schema）
├── server/               # Hono 后端应用、Drizzle 数据层与四层内容审查服务
│   ├── app.ts            # 7 层中间件 + 12 组路由挂载
│   ├── env.ts            # 环境变量 Zod 启动期校验
│   ├── db/               # client.ts / schema.ts（26 张表）/ queries/
│   ├── middleware/       # security / rate-limit / csrf / auth / login-wall / etag
│   ├── routes/           # 12 组业务路由模块
│   └── services/         # password / storage-r2 / cache-kv / sms / notify / moderation
├── node-functions/api/   # EdgeOne Pages Node Functions 适配入口（[[default]].ts）
├── drizzle/              # 版本化 PostgreSQL DDL 迁移 SQL + meta/_journal.json
├── scripts/              # v1.x -> v2.0 数据迁移脚本
├── web/                  # Vite 6 + Vue 3 前端（前台轻量分包，/admin 懒加载 TDesign）
├── docs/                 # 架构文档
└── test/                 # Vitest 单元、安全回归与 PGlite 全栈集成测试
```

## 快速开始

```bash
npm install
cp .env.example .env

# 启动本地后端 API（默认监听 127.0.0.1:8788）
npm run dev:api

# 启动前端开发服务器（代理 /api -> 127.0.0.1:8788）
npm run dev:web
```

## 常用脚本

| 命令 | 说明 |
| :--- | :--- |
| `npm run dev:api` | 启动本地 Hono API 开发服务（`server/local-dev.ts`） |
| `npm run dev:web` | 启动 Vite 前端开发服务器 |
| `npm run build` | 构建前端产物至 `web/dist` |
| `npm run typecheck` | 全仓执行 `tsc --noEmit` 类型检查（不含 `.vue`） |
| `npm test` | 运行全部 Vitest 单元与 PGlite 集成测试 |
| `npm run db:generate` | 根据 `server/db/schema.ts` 生成 Drizzle 迁移 |
| `npm run db:migrate` | 按 `drizzle/meta/_journal.json` 顺序执行 `drizzle/*.sql` |
| `npm run db:migrate-v1` | 从 v1.x 迁移历史数据至 v2.0 PostgreSQL |

## 数据库迁移说明

- `drizzle/` 下的 SQL 全部**幂等**（`IF NOT EXISTS` / `ON CONFLICT` / `DO $$ ... EXCEPTION`），可重复执行。
- 应用启动与测试使用 `server/db/client.ts` 的 `applyInitialSchemaToPglite()` / `applyInitialSchemaToPg()`，按文件名排序拼接全部迁移；
  `npm run db:migrate` 则通过 `drizzle-kit` 读取 `drizzle/meta/_journal.json` 逐个执行并记录哈希到 `drizzle.__drizzle_migrations`。
- 新增索引/约束请**追加新的迁移文件**（如 `0005_xxx.sql`）并在 `meta/_journal.json` 追加对应条目，不要修改历史迁移文件内容。
