# Cardien、GXSC 与 Game 扩展

论坛和个人博客都属于 Cardien 核心；GXSC-plugin 和 Game-plugin 是本地可选组件，不是独立服务，不支持在网页上传、下载或运行任意第三方代码。

## 1. 核心与扩展的组装

Cardien v2.24.0、[GXSC-plugin v1.5.0](https://github.com/QiReal2134/GXSC-plugin/releases/tag/v1.5.0) 和 [Game-plugin v1.0.0](https://github.com/QiReal2134/Game-plugin/releases/tag/v1.0.0) 分仓发布。按需将仓库并排检出，纯核心可跳过插件安装。

首次部署这组版本时，从 [Cardien v2.24.0 发布页](https://github.com/QiReal2134/Cardien/releases/tag/v2.24.0) 选择与已安装组件及版本完全匹配的包，校验同名 `.sha256`。从 v2.23.0 升级且装有 Game 的站点需手动切换整组版本。升级前备份数据库和配置，启动新版 API 前运行 `npm run db:migrate-runtime` 应用 `0025_user_return_date`。

原版 v2.24.0 的发布附件不含 Game 更新按钮。要在该版本启用按钮，请按[首次升级与更新服务](../RELEASE.md#首次升级与更新服务)部署配套的核心、前端和更新脚本。

```bash
cd Cardien
npm run gxsc:status
npm run gxsc:install -- ../GXSC-plugin
npm run game:install -- ../Game-plugin
npm ci
npm run build
```

两个插件可以任意顺序安装，也可以只安装其中一个。从内置游戏的 GXSC v1.3.x 升级时，请备份数据库和站点配置，在新目录检出配套版本并一起部署。旧版后台无法跨这次拆分逐个更新组件。若新版核心目录中已有受安装器管理的旧版 GXSC，先执行 `npm run gxsc:replace -- ../GXSC-plugin` 再安装 Game。

使用 `npm run game:status` 查看状态，`npm run game:replace -- ../Game-plugin` 更新游戏。用 `npm run gxsc:uninstall` 或 `npm run game:uninstall` 分别卸载，再重新构建。

运行 `npm run components:pack` 将纯核心和已安装插件分别输出到 `dist/`。分发时只取本次命令列出的目录。游戏的匹配服务、信令、WebRTC、HTTP/SSE 中继、客户端接口、协议和 94 个静态文件均在 Game-plugin。数据库迁移与全站配置留在核心，卸载后保留历史数据。

安装和卸载后必须同时部署新后端源码与 `web/dist` 并重启 API。安装器操作源码入口和扩展目录，不修改数据库。纯核心不会暴露 GXSC 管理入口或运行扩展路由。

### 扩展包含的模块

| 插件 ID | 显示名称 | 受控 API 或操作 | 说明 |
| :--- | :--- | :--- | :--- |
| `game` | 游戏 | `/api/game` | 在线小游戏与对战 |
| `toys` | 小工具 | `/api/toys` | 社区互动小工具 |
| `checkin` | 每日签到 | `/api/checkin` | 每日签到与状态查询 |
| `chat` | 公共聊天室 | `/api/chat` | 公共频道聊天室（**私信与系统通知属于核心功能，不受 `chat` 开关控制**） |
| `levels` | 等级称号 | `/api/admin/titles`、经验奖励与等级展示 | 停用后暂停经验奖励，保留原等级、经验及称号；签到和发帖等操作不因此停用 |
| `invites` | 邀请码 | `/api/auth/invites`、注册时消费邀请码 | 停用后不能生成、使用或作废邀请码，仍可正常无邀请码注册 |
| `polls` | 投票 | `/api/vote`、随帖建投票、投票置顶 | 停用后历史投票帖保留正文，隐藏选项与已投票状态；恢复后仍保留原票数 |
| `recommend` | 个性化推荐 | 精确匹配 `/api/recommend` | 停用后使用普通时间列表；帖子详情、搜索、普通置顶与取消置顶仍可用 |

## 2. 安装后：后台开关与存量兼容

- **后台管理入口**：具备 `manageConfig` 权限的管理员可在 `/admin/plugins` 管理已安装模块。仅安装 Game 时在「站点配置」切换游戏。未安装模块的开关在运行时关闭，保存配置时保留其原值。
- **禁用行为**：专属 API 返回 `404`（`NOT_FOUND`）；兼有核心功能的路由仅禁止对应插件操作。停用不清空数据库：经验、称号分配、邀请码及用量、投票选项与投票记录等均保留，重新启用可继续使用。
- **邀请码联动**：物理卸载前也建议先关闭强制邀请码。若保留该设置，纯核心将继续拒绝注册而不是自动放开；管理员仍可显式解除。启用插件不会自动强制注册使用邀请码；若已开启“注册需邀请码”，须先在站点配置中取消该要求才能停用插件。邀请码仍启用、但等级称号停用时，普通用户按基础等级计算邀请配额。
- **新建站点默认（通用论坛预设）**：
  - 公开浏览（`loginWall: "none"`）。
  - 账号注册为昵称 + 密码模式（`registrationMode: "account"`，无需手机号）；不开启匿名发帖与轮播海报。
  - 可按需切换为短信验证码注册（`registrationMode: "sms"`）；通过手机号找回密码仅适用于已绑定手机号的账号。
  - `game`、`toys`、`checkin`、`chat` 关闭；`levels`、`invites`、`polls`、`recommend` 开启（`FORUM_PLUGINS`）。
- **存量站点兼容**：
  - 数据库中若缺少整个 `plugins` 字段，8 个内置插件全部启用（`LEGACY_PLUGINS`），显式选择 legacy 预设时亦如此。
  - 已有插件对象中，显式布尔值保持不变，未设置的键按 `FORUM_PLUGINS` 补齐。因此旧版四项配置升级后新增四项保持开启；非法的非布尔值不视为启用。
  - 若缺少 `registrationMode` 字段，自动保持短信注册模式（`sms`）。
  - 既有的 `loginWall` 设置保持不变。

## 3. 站点模式与部署

设置 `siteMode: "forum" | "blog"` 与安装 GXSC 无关。论坛保留多用户发帖、板块和评论；博客只允许站长发表根文章，原有阅读范围、评论权限和历史内容不变。在初始化向导或后台「站点配置」选择模式即可。升级没有该字段的数据库时默认仍为论坛。

使用支持 Game 的后台与更新服务后，站长可在「系统更新」分别检查并更新 Cardien、GXSC-plugin 和 Game-plugin。只列出实际安装的组件，关闭游戏开关仍需保留游戏资源。每次只更新一项，目标仓库须提供与其他已安装版本匹配的前端包和校验文件。首次安装、卸载或无法逐项升级时，按 [README](../README.md#更新与回滚) 手动部署。保留现有登录墙、媒体存储和迁移历史，不向生产库写入演示或测试数据。

## 4. 尚未实现：可切换的存储后端

生产环境仍需配置 Cloudflare R2。当前不能通过插件切换到本地磁盘或通用 S3 存储。
