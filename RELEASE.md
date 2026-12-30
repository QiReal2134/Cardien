# 从 v2.19.0 起：独立组件发布

- 主仓库跟踪纯核心入口，不提交安装后的三个 installed.ts。GXSC-plugin 使用独立仓库和 vX.Y.Z 标签。纯核心使用 cardien-core-web-dist-vX.Y.Z.tar.gz，刻意不复用旧版产物名。
- 本地在干净的核心检出运行 npm ci、npm run check，打包 web/dist。再安装指定标签的插件，重新运行 npm run check，打包为 cardien-web-dist-vX.Y.Z-gxsc-vA.B.C.tar.gz。两个包都要附同名 .sha256；组合包上传至对应的两个 Release。后续单独更新时，将支持的组合包及校验上传至待更新组件的 Release。不要覆盖已发布组合。
- 核心更新重新连接已安装且校验通过的插件；插件更新只替换插件和匹配的前端，不切换核心提交、不装依赖、不迁移数据库。无匹配包时不能更新。两者共享执行锁。非默认端口须在 cardien-update.service 指定 HEALTH_URL。
- **旧站首次拆分**：先备份并恢复验证 PostgreSQL，保存原代码、前端、服务和环境配置。在独立目录检出核心标签、安装原站所需的插件标签，使用组合包、npm ci --omit=dev、运行时迁移。部署后重新安装经核验的 root runner 与 systemd 单元，再启用两个按钮。旧版一键更新不能代替首次迁移。禁止 seed/reset。重启后核对 /api/health、业务行数和媒体引用；异常时切回旧目录和旧单元，勿自动覆盖数据库。

# 发布流程（Agent 必读）

> **核心铁律：编译在本地完成，服务器只解压产物。**
> 服务器上**禁止**执行编译、安装开发依赖、跑测试的命令。违反此规则的发布视为失败。

## 为什么

实测数据（本仓库，2026-12-06）：

| 项目 | 体积 / 开销 |
| :--- | :--- |
| `node_modules`（全量） | **548 MB** |
| `web/dist`（构建产物） | **1.6 MB / 48 文件** |
| 编译所需工具 | `vite`、`vue-tsc`、`vitest`、`drizzle-kit` —— **全部是 devDependencies** |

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
npm run typecheck

# 2. 全量测试（必须全绿）
npx vitest run

# 3. 编译前端（产物输出到 web/dist）
npm run build

# 4. 打包产物并生成 SHA-256 校验文件 —— 必须用 tar，禁止用 zip（原因见「坑」）
tar -czf cardien-core-web-dist-v<版本号>.tar.gz -C web dist
sha256sum cardien-core-web-dist-v<版本号>.tar.gz > cardien-core-web-dist-v<版本号>.tar.gz.sha256
# （Windows PowerShell 可用：
#  (Get-FileHash cardien-core-web-dist-v<版本号>.tar.gz -Algorithm SHA256).Hash.ToLower() + "  cardien-core-web-dist-v<版本号>.tar.gz" | Set-Content -Encoding ascii cardien-core-web-dist-v<版本号>.tar.gz.sha256）
```

### 打包后必须自检

```bash
# a) 条目路径必须是正斜杠，且顶层为 dist/
tar -tzf cardien-core-web-dist-v<版本号>.tar.gz | head -5
# 期望输出：
#   dist/
#   dist/index.html
#   dist/assets/...

# b) 必须包含入口与 assets 目录
tar -tzf cardien-core-web-dist-v<版本号>.tar.gz | grep -c '^dist/index\.html$'   # 期望 1
tar -tzf cardien-core-web-dist-v<版本号>.tar.gz | grep -c '^dist/assets/'        # 期望 > 0

# c) 体积应在 1~3 MB 量级（明显偏大说明把 node_modules 打进去了）
ls -la cardien-core-web-dist-v<版本号>.tar.gz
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
  cardien-core-web-dist-v<版本号>.tar.gz \
  cardien-core-web-dist-v<版本号>.tar.gz.sha256
```

版本号取自 `package.json` 的 `version` 字段（例如 `2.12.0` 对应 tag `v2.12.0`）。

### 推荐：改用一键发布脚本

上面的手工步骤已由 `scripts/release.mjs` 封装，**优先使用脚本**（它把易错点都做成了硬校验）：

```bash
# 完整发布：类型检查 + 全量测试 + 构建 → 打包 + sha256 → 产物自检 → 提交版本号 → tag → 推送 → 创建 Release
npm run release -- --version 2.10.0

# 只验证不发布（不提交、不打 tag、不创建 Release）
npm run release -- --version 2.10.0 --dry-run

# 从 HEAD 的干净工作树构建，未提交的改动不会进入产物
npm run release -- --version 2.10.0 --clean-build

# 一键双包发布，去掉 --dry-run 即可正式发布
npm run release -- --version 2.22.5 --clean-build --with-gxsc ../GXSC-plugin --dry-run

# 正式发布纯核心与 GXSC-plugin 组合包
npm run release -- --version 2.22.5 --clean-build --with-gxsc ../GXSC-plugin

# 强制在干净 worktree 重装依赖 / 核心阶段也跑全量测试 / 显式指定代理
npm run release -- --version 2.22.5 --clean-build --with-gxsc ../GXSC-plugin --fresh-install --full-core-tests --proxy http://127.0.0.1:7890

# 资源紧张时，强制串行执行检查与构建
npm run release -- --version 2.10.0 --serial
```

`npm run release` 与 `npm run check` 共用本地检查流程，发布前无需再单独跑一遍 `check`。
可用逻辑核数至少 4、可用内存至少 5 GiB 时，默认并行执行类型检查、全量测试和前端构建，否则自动串行。
Vitest 使用线程池，线程上限随可用资源调整。日志分别显示 `core`、`gxsc` 各阶段耗时和发布总耗时。任一检查失败都不会进入打包或推送。

### 双包构建与缓存

- 两个核心工作树检出同一提交，插件从本地版本标签单独检出。正式发布前并行检查核心和插件远端标签。插件清单、标签版本和远端提交必须匹配。
- 可用逻辑核数至少 6 且可用内存至少 8 GiB 时，两个工作树共享测试线程预算。资源不足时按包依次执行。`--serial` 还会串行执行各包的类型检查、测试、构建及打包。
- 默认纯核心包运行核心生命周期和插件装卸边界测试，组合包运行全量测试。`--full-core-tests` 会让两个包都跑全量测试。只发布核心时也会跑全量测试。
- `npm run typecheck` 和 `npm run check` 共用 TypeScript 增量信息。发布时纯核心与组合包分别保存增量信息，Vitest 也分别保存用例耗时。缓存位于 `node_modules/.cache/cardien/`。CI 按组件、锁文件和类型配置分开恢复缓存。每次仍执行类型检查、所选测试、Vite 构建和产物自检。
- 本机安装记录缺失、与锁文件不符或指定 `--fresh-install` 时，干净核心工作树执行一次 `npm ci --prefer-offline --no-audit --no-fund`。两个包共享这次安装，清理时先解除组合包的联接。需要排除本机依赖和增量缓存的影响时可使用 `--clean-build --fresh-install`。

正式发布使用一次 `git push --atomic` 同时推送 `main` 和版本标签，远端不支持原子推送时会中止。

脚本会比手工流程多做的校验：

| 校验 | 失败后果 |
| :--- | :--- |
| 必须在 `main` 分支 | 直接退出 |
| 工作区脏（未加 `--clean-build` / `--allow-dirty`） | 直接退出，避免把 WIP 卷进产物 |
| 目标版本不得低于当前版本、tag 不得已存在 | 正式发布无法确认远端 tag 状态时也会退出 |
| `npm run typecheck` 0 error、全量 `vitest run` 全绿 | 直接退出 |
| tar 条目必须正斜杠、全部在 `dist/` 下、无符号链接/硬链接/路径穿越 | 直接退出 |
| 必须恰好 1 个 `dist/index.html`、至少 1 个 `dist/assets/` 条目 | 直接退出 |
| 产物体积 200 KB ~ 12 MB（防把 `node_modules` 打进去） | 直接退出 |
| Release 创建后回读资产列表，`.tar.gz` 与 `.sha256` 必须都在 | 报错提示 |

`--clean-build` 在临时 `git worktree`（`HEAD` 的干净检出）中构建。工作区锁文件与检出版本一致，且本机安装记录匹配时，用目录联接复用本机依赖。升版提交只包含 `package.json` 和 `package-lock.json`。这两个文件若有本地改动，脚本会停止，其他暂存内容不会进入升版提交。
这样即使你正在工作区写未完成的功能，产物也不会被污染，且**产物与 tag 指向的提交严格一致**。


---

## 二、发布后：服务器只做这四件事

服务器**只允许**执行以下动作，顺序不可调换：

```bash
# 1. 按与前端产物相同的 Release 标签拉取代码（不触发编译）
git fetch --no-tags origin "refs/tags/v<版本号>" && git switch --detach 'FETCH_HEAD^{commit}'

# 2. 装运行时依赖（跳过 devDependencies，省掉 vite/tsc/vitest）
npm ci --omit=dev --no-audit --no-fund

# 3. 校验 SHA-256 并原子替换前端产物
sha256sum -c cardien-core-web-dist-v<版本号>.tar.gz.sha256
mkdir -p /tmp/dist-new
tar --no-same-owner --no-same-permissions -xzf cardien-core-web-dist-v<版本号>.tar.gz -C /tmp/dist-new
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

- [ ] `npm run typecheck` → 0 error
- [ ] `npx vitest run` → 全绿
- [ ] `npm run build` → 成功
- [ ] `tar -czf ... -C web dist` 与 `.sha256` → 已打包并生成校验文件
- [ ] `tar -tzf` 自检 → 正斜杠、含 `dist/index.html`、无符号链接/路径穿越、体积 1~3 MB
- [ ] `git push origin main` → 成功
- [ ] `gh release create` → `.tar.gz` 与 `.tar.gz.sha256` 均已上传
- [ ] 确认服务器端流程**不含** `npm run build` 与全量 `npm ci`
- [ ] 本次是否需要新增 `deploy/update-steps.json` 步骤（见第六节）

> 用 `npm run release -- --version <v>` 时，前 7 项由脚本自动完成并硬校验。

---

## 六、声明式更新步骤（`deploy/update-steps.json`）

有些发布光靠「拉代码 → 装依赖 → 换产物 → 迁移 → 重启」不够，例如需要修权限位、清理缓存、
重装 systemd 单元。这些**一次性命令**写在仓库内的清单里，由 `deploy/update.sh` 在更新时执行，
不再依赖人工记忆，也不会因为漏做而让后台更新出问题。

### 清单格式

```json
{
  "schemaVersion": 1,
  "steps": [
    {
      "id": "2026-12-08-ensure-deploy-scripts-executable",
      "since": "2.10.0",
      "phase": "pre",
      "description": "确保部署脚本具备可执行位，避免后台一键更新因退出码 126 失败",
      "command": "chmod 0755 deploy/update.sh deploy/update-runner.sh deploy/install-update-units.sh",
      "timeoutSec": 30
    },
    {
      "id": "2026-12-08-reinstall-update-units",
      "since": "2.10.0",
      "phase": "post",
      "requiresRoot": true,
      "description": "runner 改为用 bash 显式调用 update.sh，需重装 systemd 单元",
      "command": "sudo bash /var/www/cardien/deploy/install-update-units.sh"
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `id` | 是 | 唯一标识，`^[a-z0-9][a-z0-9._-]{2,63}$`。**已执行过的 id 不会重跑** |
| `since` | 是 | 引入该步骤的版本号（语义化），仅作记录 |
| `phase` | 否 | `pre`（拉代码后、装依赖前）或 `post`（迁移成功后、重启前），默认 `post` |
| `description` | 是 | 一句话说明，会写进更新日志与后台状态 |
| `command` | 是 | 单行命令，在 `$APP_DIR` 下以 `cardien` 身份执行；可引用 `$APP_DIR` / `$ENV_FILE` |
| `timeoutSec` | 否 | 1–3600，默认 300 |
| `allowFailure` | 否 | `true` 时失败只告警并继续，默认 `false`（失败即中断更新并回滚） |
| `requiresRoot` | 否 | `true` 时 **update.sh 绝不执行**，只在日志打印 `[MANUAL]` 提示人工处理 |

### 关键行为

- **幂等**：每条步骤成功后按 `id` 写入状态文件，重复更新不会重跑。
  状态文件优先 `/var/lib/cardien/update/steps-applied.json`，不可写时回落 `$APP_DIR/.update-steps-applied.json`（已 gitignore）。
- **失败安全**：状态文件损坏、为符号链接或非普通文件时，更新**直接失败**，避免非幂等步骤被静默重跑。
- **清单校验 fail-fast**：未知字段、非法 `id`、重复 `id`、`command` 含换行、`timeoutSec` 越界等都会在拉代码后立刻失败并回滚。
- **安全边界**：步骤命令只以 `cardien` 身份执行；`update-runner.sh`（root）**不会**执行仓库内的任何命令，
  需要 root 的操作一律用 `requiresRoot` 声明后人工执行。
- **人工步骤不会被标记为已完成**，每次更新都会重新提示；执行完请从清单里删掉该步骤。

### 排障

```bash
# 忽略已执行状态，强制重跑全部步骤
sudo -u cardien env UPDATE_STEPS_FORCE=1 /var/www/cardien/deploy/update.sh

# 查看已执行记录
sudo cat /var/lib/cardien/update/steps-applied.json
```

### 什么时候该加步骤

- 修复了某个**会导致更新失败**的环境问题（如脚本可执行位、目录权限）
- 需要重装 systemd 单元 / 重载 Nginx（用 `requiresRoot`）
- 需要做一次性的数据修正（**务必确认命令可重入**，或依赖 `id` 机制保证只跑一次）


## 独立 Game-plugin

Game 是独立的源码组件。运行 `npm run components:pack` 分发核心和已安装插件。需要游戏的站点在构建机安装相应组件后运行 `npm run check`，部署同一次构建的源码、组件回执与 `web/dist`，并重启 API。原有核心和 GXSC 两种预编译产物不包含独立 Game。安装 Game 时，在线更新脚本会在替换文件前停止，以免覆盖游戏入口。
