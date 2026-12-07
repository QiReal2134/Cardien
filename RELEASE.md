# 发布流程（Agent 必读）

> **核心铁律：编译在本地完成，服务器只解压产物。**
> 服务器上**禁止**执行任何编译、装依赖、跑测试的命令。违反此规则的发布视为失败。

## 为什么

实测数据（本仓库，2026-12-06）：

| 项目 | 体积 / 开销 |
| :--- | :--- |
| `node_modules`（全量） | **548 MB** |
| `web/dist`（构建产物） | **1.6 MB / 48 文件** |
| 编译所需工具 | `vite`、`tsc`、`vitest`、`drizzle-kit` —— **全部是 devDependencies** |

服务端运行时真正需要的只有 `tsx`、`@hono/node-server`、`hono`、`drizzle-orm`、`postgres`、`zod`、`@aws-sdk/*`——这些都在 `dependencies` 里（前端框架与 UI 依赖已全部归入 `devDependencies`）。**编译产物比依赖小 340 倍**，把 548 MB 依赖和编译开销搬到服务器纯属浪费。

服务器侧还有两道硬约束（见 `deploy/cardien-api.service`）：

- `MemoryMax=1G` —— Vite 编译峰值内存远超此值，服务进程内触发会 OOM
- `ProtectSystem=strict` 且不放开 `web/dist` 与代码目录写权限（仅放开 `StateDirectory=cardien`）—— 服务进程内**无法**写 `node_modules`，也**无法**篡改前端产物 `web/dist`

结论：**"后台一键更新"不可能在服务进程内完成编译**。更新动作必须由外部脚本（`deploy/update.sh`）以 `sudo -u cardien` 身份执行，且只做解压 + 重启。

---

## 一、发布前：本地必须完成的全部工作

以下每一步都在**本地或 CI** 执行，全部通过才允许发布。

```bash
# 1. 类型检查（必须 0 error）
npx tsc --noEmit

# 2. 全量测试（必须全绿）
npx vitest run

# 3. 编译前端（产物输出到 web/dist）
npm run build

# 4. 打包产物并生成 SHA-256 校验文件 —— 必须用 tar，禁止用 zip（原因见「坑」）
tar -czf cardien-web-dist-v<版本号>.tar.gz -C web dist
sha256sum cardien-web-dist-v<版本号>.tar.gz > cardien-web-dist-v<版本号>.tar.gz.sha256
# （Windows PowerShell 可用：
#  (Get-FileHash cardien-web-dist-v<版本号>.tar.gz -Algorithm SHA256).Hash.ToLower() + "  cardien-web-dist-v<版本号>.tar.gz" | Set-Content -Encoding ascii cardien-web-dist-v<版本号>.tar.gz.sha256）
```

### 打包后必须自检

```bash
# a) 条目路径必须是正斜杠，且顶层为 dist/
tar -tzf cardien-web-dist-v<版本号>.tar.gz | head -5
# 期望输出：
#   dist/
#   dist/index.html
#   dist/assets/...

# b) 必须包含入口与 assets 目录
tar -tzf cardien-web-dist-v<版本号>.tar.gz | grep -c '^dist/index\.html$'   # 期望 1
tar -tzf cardien-web-dist-v<版本号>.tar.gz | grep -c '^dist/assets/'        # 期望 > 0

# c) 体积应在 1~3 MB 量级（明显偏大说明把 node_modules 打进去了）
ls -la cardien-web-dist-v<版本号>.tar.gz
```

### 提交与推送

```bash
git add -A && git commit -m "<提交信息>"
git push origin main
```

### 创建 Release 并上传产物

```bash
gh release create v<版本号> \
  --title "Cardien v<版本号>" \
  --notes-file /tmp/release-notes.md \
  --target main \
  cardien-web-dist-v<版本号>.tar.gz \
  cardien-web-dist-v<版本号>.tar.gz.sha256
```

版本号取自 `package.json` 的 `version` 字段（当前 `2.6.0`，对应 tag `v2.6.0`）。

---

## 二、发布后：服务器只做这四件事

服务器**只允许**执行以下动作，顺序不可调换：

```bash
# 1. 拉取代码（不触发编译）
git fetch --prune origin main && git reset --hard origin/main

# 2. 装运行时依赖（跳过 devDependencies，省掉 vite/tsc/vitest）
npm ci --omit=dev --no-audit --no-fund

# 3. 校验 SHA-256 并原子替换前端产物
sha256sum -c cardien-web-dist-v<版本号>.tar.gz.sha256
mkdir -p /tmp/dist-new
tar --no-same-owner --no-same-permissions -xzf cardien-web-dist-v<版本号>.tar.gz -C /tmp/dist-new
rm -rf /var/www/cardien/web/dist
mv /tmp/dist-new/dist /var/www/cardien/web/dist

# 4. 应用运行时迁移 + 重启（绝不 shell source api.env）
npx --no-install tsx scripts/migrate-runtime.ts --env-file /etc/cardien/api.env
sudo systemctl restart cardien-api
```

`deploy/update.sh` 封装了上述流程。**若修改该脚本，禁止加入 `npm run build` 或全量 `npm ci`。**

### 数据安全（不受更新影响）

- 迁移全部幂等（`IF NOT EXISTS` / `ON CONFLICT` / `DO $$ ... EXCEPTION`），只增结构与索引，不删数据
- 站点自定义内容（板块、聊天室名、举报理由、违禁词、轮播图）在数据库 `site_config`，更新不触碰
- 图片对象在 R2，更新不触碰
- `/etc/cardien/api.env` 不在仓库内，不会被覆盖

---

## 三、服务器禁止执行的命令

| 禁止 | 原因 |
| :--- | :--- |
| `npm run build` / `vite build` | 编译开销；`MemoryMax=1G` 下 OOM |
| `npm ci`（不带 `--omit=dev`） | 拉 548 MB 依赖，其中编译工具占绝大部分 |
| `npx tsc` / `npx vitest` | 纯开发期动作，服务器无 devDependencies |
| `npm install` 任意形式 | 依赖版本漂移风险，必须用 `npm ci` 锁定 `package-lock.json` |

---

## 四、已知的坑

### 1. zip 打包在 Linux 上会解压失败（已踩过）

Windows PowerShell 的 `Compress-Archive` 生成的 zip，条目名用**反斜杠**：

```
dist\index.html          ← 错误
dist\assets\app-abc.js   ← 错误
```

Linux `unzip` 会把 `dist\index.html` 当成**含反斜杠的单个文件名**创建在当前目录，解压不出目录树，Nginx 直接 404。

**已发布的 `v2.0.0` 资产 `cardien-web-dist-v2.0.0.zip` 就是这个问题**（实测 0 个正斜杠条目）。发布新版本请一律用 `tar -czf`，或至少确保 zip 条目为正斜杠。

### 2. 生产迁移已改用运行时脚本（无需 drizzle-kit）✅ 已解决

**历史问题**：`db:migrate` 走 `drizzle-kit migrate`，而 `drizzle-kit` 在 `devDependencies`。执行 `npm ci --omit=dev` 后该命令**不可用**，更新会在迁移步骤失败，留下「代码已换新、依赖已换新、前端已换新，但 DB 未迁移、API 未重启」的半更新状态。

**现方案**：`deploy/update.sh` 改为执行 `npx --no-install tsx scripts/migrate-runtime.ts --env-file /etc/cardien/api.env`（安全键值解析，不经过 shell `source`）。该脚本用 drizzle-orm 运行时自带的 `migrate()`（`drizzle-orm` / `postgres` / `tsx` 均在 `dependencies`）：

- 严格按 `drizzle/meta/_journal.json` 顺序执行；
- 执行前自动探测并校准存量库的 `drizzle.__drizzle_migrations` 基线，避免未建表存量库重放 `0001`/`0007`；
- 以 `drizzle.__drizzle_migrations`（`id` / `hash` / `created_at`）记录已应用项，与 `drizzle-kit migrate` 写入格式**完全一致**，可无缝接管既有生产库，不会重放历史迁移。

> ⚠️ **不要**改用 `applyInitialSchemaToPg()` 做增量更新：它会**全量重放**全部迁移 SQL，
> 而 `0007_custom_titles_and_handle.sql` 的存量 @handle 回填循环**不可重入**——
> 重跑会把用户已改过的 @handle 覆盖回昵称衍生值。`applyInitialSchemaToPg()` 仅用于全新库初始化
> 与 `scripts/migrate-from-v1.ts`。

`npm run db:migrate` 仍保留给本地开发使用。

### 3. `--omit=dev` 的安全性已验证

`server/db/client.ts` 对 `@electric-sql/pglite` 只有 `import type`（编译期擦除）和 `createPgliteDb()` 内的动态 `import()`——生产入口 `server/prod-server.ts` 走 `createPgDb`，不会触发。生产运行时**不引用任何 devDependency**，`--omit=dev` 安全。

### 4. 产物替换必须原子化

Nginx 的 `root` 直接指向 `web/dist`，`/assets/` 配了 `Cache-Control: immutable`。若边解压边服务，用户会拿到半成品。必须先解压到临时目录，再整体 `mv` 替换。

---

## 五、发布检查清单

发布前逐项打勾，缺一不可：

- [ ] `npx tsc --noEmit` → 0 error
- [ ] `npx vitest run` → 全绿
- [ ] `npm run build` → 成功
- [ ] `tar -czf ... -C web dist` 与 `.sha256` → 已打包并生成校验文件
- [ ] `tar -tzf` 自检 → 正斜杠、含 `dist/index.html`、无符号链接/路径穿越、体积 1~3 MB
- [ ] `git push origin main` → 成功
- [ ] `gh release create` → `.tar.gz` 与 `.tar.gz.sha256` 均已上传
- [ ] 确认服务器端流程**不含** `npm run build` 与全量 `npm ci`
