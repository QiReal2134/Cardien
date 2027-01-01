# 独立组件发布

核心仓库跟踪纯核心入口，不提交安装后的三个 `installed.ts`。三个仓库分别使用 `vX.Y.Z` 标签。站长一次只更新一个组件，三个组件共享执行锁。检查和下载均以**本次更新的组件**为准。

| 更新目标 | 发布附件所在仓库 | 构建时固定的版本 |
| --- | --- | --- |
| Cardien | `QiReal2134/Cardien` | 新核心 + 站点已安装的各插件当前版本 |
| GXSC-plugin | `QiReal2134/GXSC-plugin` | 当前核心 + 新 GXSC + 已安装的 Game 当前版本 |
| Game-plugin | `QiReal2134/Game-plugin` | 当前核心 + 已安装的 GXSC 当前版本 + 新 Game |

`C`、`X`、`G` 分别代表去掉 `v` 前缀的核心、GXSC 和 Game 版本号。按实际安装情况选择文件名，关闭插件开关仍按已安装处理。

| 已安装插件 | 前端附件 |
| --- | --- |
| 无 | `cardien-core-web-dist-vC.tar.gz` |
| GXSC | `cardien-web-dist-vC-gxsc-vX.tar.gz` |
| Game | `cardien-web-dist-vC-game-vG.tar.gz` |
| GXSC 和 Game | `cardien-web-dist-vC-gxsc-vX-game-vG.tar.gz` |

每个 `.tar.gz` 必须附同名 `.tar.gz.sha256`。要支持从多个组件的更新入口到达同一组合，在对应仓库的目标 Release 上传相同的一对文件。先核对现有附件，禁止覆盖已发布组合。同时升版时，还要为先更新的组件构建保留其他旧版本的中间组合。只上传最终组合会使旧站无法逐项到达目标版本。

核心更新重新连接已安装且校验通过的插件。插件更新只替换目标插件和匹配的前端，保留核心提交、其余插件、运行时依赖和数据库。

## 首次升级与更新服务

旧后台提示「Game 需手动更新组合包」、从内置游戏的 GXSC v1.3.x 拆分插件，或各候选版本均缺少可用中间组合时，第一次需手动部署。例如从 Cardien 2.23.0、GXSC 1.4.0、Game 1.0.0 一起升级到 2.24.0、1.5.0、1.0.0，使用 Cardien v2.24.0 里的 `cardien-web-dist-v2.24.0-gxsc-v1.5.0-game-v1.0.0.tar.gz` 和同名校验文件。

**原版 v2.24.0 的标签和发布附件尚未包含 Game 更新按钮。** 要在此版本启用按钮，请在独立构建目录使用已支持 Game 更新的核心源码，按相同版本安装两个插件并重新构建前端，部署配套的 API、前端、`deploy/update.sh` 和独立安装的 `update-runner.sh`。后续更新任一组件时，也要确认所选前端包保留该功能。

1. 备份并验证 PostgreSQL 可恢复，保存媒体、旧程序、环境及服务配置。在独立目录检出目标核心，保留 `.git` 和 `origin`。用 `npm run gxsc:install -- ../GXSC-plugin` 和 `npm run game:install -- ../Game-plugin` 按需安装指定标签，保留回执，用 `npm run gxsc:status` 和 `npm run game:status` 核对安装状态。不要在旧目录叠加覆盖。
2. 安装运行时依赖，校验目标组合的 SHA-256、归档路径和文件类型后将 `dist/` 部署到新目录的 `web/`。暂停写入并保留最终备份，按下文执行运行时迁移，切换到新目录。禁止对生产库执行 seed/reset。
3. 人工核验 `deploy/install-update-units.sh`、`deploy/update-runner.sh` 和两个更新单元。安装器默认要求 runner 与单元模板由 root 所有，组和其他用户不可写。按实际目录与账号运行安装器。该操作会重启 API。非默认健康检查地址在 `cardien-update.service` 的 systemd 覆盖配置中设置 `HEALTH_URL`。

```bash
# 默认部署目录与服务名
sudo bash /var/www/cardien/deploy/install-update-units.sh
sudo systemctl is-active cardien-update.path cardien-api.service
sudo cmp /var/www/cardien/deploy/update-runner.sh /usr/local/libexec/cardien-update-runner.sh
```

安装器将 runner 复制到 root 独占路径。以后修改 runner 仍需重新审阅、同步。重启后核对 `/api/health`、业务行数、媒体引用、游戏静态资源和后台各组件版本。异常时核对数据库兼容性，再恢复旧程序及单元。不要自动覆盖数据库。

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

API 只提交更新请求。systemd runner 降权执行 `deploy/update.sh`，负责重启 API 和确认健康状态。

---

## 一、发布前：本地必须完成的全部工作

以下每一步都在**本地或 CI** 执行，全部通过才允许发布。每组版本使用独立的干净核心检出，固定各仓库的标签和提交，运行 `npm ci` 并按需安装插件。下方示例为纯核心，含插件时按上表替换文件名并逐组验证。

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

# c) 与同类组合比较体积，核对仅含 Game 的构建及双插件构建均带有 dist/game/，其他包不带
ls -la cardien-core-web-dist-v<版本号>.tar.gz
```

### 提交与推送

```bash
git add -A && git commit -m "<提交信息>"
git push origin main
```

### 创建 Release 并上传产物（纯核心示例）

```bash
gh release create v<版本号> \
  --title "Cardien v<版本号>" \
  --notes-file /tmp/release-notes.md \
  --target main \
  cardien-core-web-dist-v<版本号>.tar.gz \
  cardien-core-web-dist-v<版本号>.tar.gz.sha256
```

版本号取自 `package.json` 的 `version` 字段（例如 `2.12.0` 对应 tag `v2.12.0`）。

### 纯核心与 GXSC 双包发布脚本

`scripts/release.mjs` 支持纯核心和 `--with-gxsc` 配对包。含 Game 的两种组合及额外的过渡组合需另行构建、校验并上传，发布前逐一核对目标仓库及附件。

```bash
# 纯核心发布，包含类型检查、全量测试、构建、打包、校验和发布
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

## 二、发布后：服务器核心更新

下面以纯核心为例。装有插件时使用匹配当前安装组合的更新器，首次手动升级使用独立目录，见[首次升级与更新服务](#首次升级与更新服务)。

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
- [ ] `tar -tzf` 与 `tar -tvzf` 自检 → 正斜杠、含 `dist/index.html`、无链接或路径穿越，插件资源与组合一致
- [ ] `git push origin main` → 成功
- [ ] 逐项核对目标仓库的 Release 附件，确认每个支持的安装组合及过渡版本都已上传 `.tar.gz` 和 `.tar.gz.sha256`，包括仅装 Game 和同时安装两个插件的站点
- [ ] 确认服务器端流程**不含** `npm run build` 与全量 `npm ci`
- [ ] 本次是否需要新增 `deploy/update-steps.json` 步骤（见第六节）

> 使用 `npm run release` 时仍需检查所有支持的更新路径，尤其是含 Game 的组合和各中间版本。用发布后的附件清单验证每条路径都能选到目标包，去掉其 `.sha256` 时应拒绝选包。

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
