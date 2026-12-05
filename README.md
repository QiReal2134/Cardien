# Rippling v2.0（三初校园墙）

> 基于 **EdgeOne Pages 专业版 + Vite 6 / Vue 3 + Hono / Zod / Drizzle ORM + Supabase PostgreSQL & Realtime + Cloudflare R2** 重构的新一代校园墙架构。详细设计参见 [docs/architecture-v2.md](docs/architecture-v2.md)。

## 目录结构

```text
v2/
├── edgeone.json          # EdgeOne Pages 构建、SPA 路由重写与安全响应头
├── package.json          # 统一脚本与依赖
├── tsconfig.json         # 严格 TypeScript 与路径别名（@shared / @server / @web）
├── drizzle.config.ts     # Drizzle Kit PostgreSQL 迁移配置
├── vitest.config.ts      # Vitest 单元测试与 PGlite 集成测试配置
├── shared/               # 前后端单一数据源（38 位权限、等级/称号、常量、Zod Schema）
├── server/               # 纯标准 Hono 后端应用、Drizzle 数据层与四层内容审查服务
├── node-functions/       # EdgeOne Pages Node Functions 适配入口
├── drizzle/              # 版本化 PostgreSQL DDL 迁移 SQL
├── scripts/              # v1.x SQLite -> v2.0 PostgreSQL 数据迁移脚本
├── web/                  # Vite 6 + Vue 3 前端（前台轻量分包，/admin 懒加载 TDesign）
└── test/                 # Vitest 单元、安全回归与 PGlite 全栈集成测试
```

## 快速开始

```bash
cd v2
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
| `npm run dev:api` | 启动本地 Hono API 开发服务 |
| `npm run dev:web` | 启动 Vite 前端开发服务器 |
| `npm run build` | 构建前端产物至 `v2/web/dist` |
| `npm run typecheck` | 全仓执行 `tsc --noEmit` 类型检查 |
| `npm test` | 运行全部 Vitest 单元与 PGlite 集成测试 |
| `npm run db:generate` | 根据 `server/db/schema.ts` 生成 Drizzle 迁移 |
| `npm run db:migrate` | 执行 PostgreSQL 迁移 |
| `npm run db:migrate-v1` | 从 v1.x SQLite 迁移历史数据至 v2.0 PostgreSQL |
