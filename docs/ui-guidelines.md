# Cardien 界面规范

适用于校园墙前台、管理后台和登录注册弹窗。新页面先选择布局，再复用组件和颜色。不要为了填满屏幕增加虚假统计、重复卡片或介绍文案。

## 1. 宽度与信息层级

前台工作区上限取 `web/src/styles/tokens.css` 的 `--ds-workspace-width`（1440px），顶栏与工作区对齐。1920px 下工作区两侧各留约 240px，留给正文的宽度约 816px。不要直接把段落拉到 1440px。

| 场景 | 宽屏 | 窄屏 |
| --- | --- | --- |
| 首页、帖子、详情、收藏、鸣谢 | ≥1280px 使用 `CommunityLayout`，左侧板块与收藏，中间正文，右侧打卡、游戏与玩具快捷入口，首页海报放在右栏顶部，校园热榜按点赞数显示至多五条可见公开动态 | 1024–1279px 保留右侧。低于 1024px 时，首页海报放在第二篇帖子后，帖子不足两篇时放在末尾，打卡保留在列表后 |
| 板块目录 | 内容区按两列列出板块，不再复制左栏 | 手机一行一个板块 |
| 发帖 | ≥1024px 正文与发布设置并排；分栏预览只在正文区域展开 | 标题、正文、工具和设置按阅读顺序排列，发布按钮在顶部 |
| 私信、个人页 | 会话列表与对话、主要内容与个人工具分区 | 会话与聊天分屏，个人页按内容顺序排列 |
| 游戏、玩具 | 游戏区和排行并排；快传收发、答题与排行优先并列 | 游戏保留比例，快传切换收发，答题优先 |
| 政策、规则 | ≥1024px 使用 264px 目录 + 32px 间距 + 阅读栏，总宽不超过 1180px | 目录折为章节选择；表格只在自身区域横滑 |

- 手机小于 768px，列表使用 `ds-mobile-flat`，配合外层 12px 页边距和内容 16px 内边距。不在平铺列表中重新叠加卡片。
- 桌面“游戏”“玩具”在主导航分隔线之后，字号和颜色略弱于帖子。手机首页和板块标题行直接显示两个入口，其余有顶栏的页面保留更多菜单入口。底部主导航不超过五项。
- 说说直接显示正文，长文显示标题和摘要，支持在列表内展开。帖子可用宽度不超过 30rem 时，正文和操作行与头像左侧对齐。个人页、资料弹窗和标签页用 `compactPostTitle` 展示简短预览。
- 首页和板块信息流共用连续列表，帖子之间用细线分隔。板块入口和作者同排，点赞与评论靠左，展开与收藏靠右。单图长文在可用宽度达到 17rem 时显示右侧缩略图，展开后恢复正文下方的配图。搜索结果和收藏保留原有卡片和摘要长度。
- 手机信息流可从吸顶栏的板块按钮展开筛选。首页的今日一问可直接参与，投稿模板从“快速投稿”展开。两处都支持 Esc 收起并回到触发按钮。
- 动态类型和板块筛选吸顶，滑到列表底部自动加载下一页。当前类型用字重与短下划线标出，切换时保持字号和位置稳定。列表控件为筛选栏预留实际高度，正向和反向键盘导航时焦点都应可见。
- 切换板块保留内容类型、搜索和排序；有左侧目录时隐藏重复的横向筛选。当前板块必须由查询参数判断，不能只比较路径。
- 没有海报或数据时去掉空占位。登录、初始化、阅读等窄任务可以有意留白。

## 2. 颜色、排版与交互

颜色参考[学校官网](https://www.gxyzh.com/)，业务组件使用语义变量，不在页面复制十六进制色值。

| 用途 | 变量 | 浅色基准 |
| --- | --- | --- |
| 主按钮 | `--ds-color-brand` | #376BB3 |
| 链接 | `--ds-color-brand-text` | #275B9F |
| 当前导航文字 | `--ds-color-brand-strong` | #184881 |
| 导航指示线 | `--ds-color-indicator` | #0093D6 |
| 选中背景 | `--ds-color-brand-soft` | #EDF4FF |
| 帖子背景、悬停 | `--ds-color-post`、`--ds-color-post-hover` | #F3F3F3、#ECECEC |
| 少量强调 | `--ds-color-accent` | #FFC82D，不作白底小字 |

- 正文 15–16px，行高 1.65–1.85；辅助信息 12–14px，页面标题通常 18–20px。标题用 600 字重，正文常规。数字对齐用等宽数字。
- 以间距、字重和表面色区分层级。卡片用 `--ds-radius-md`（10px），常规控件用 `--ds-radius-control`（8px），紧凑控件用 `--ds-radius-sm`（6px）。阴影留给浮层。
- 每个任务区只强调一个主操作。危险操作与正常动作分开，保留确认。不能只靠颜色表达当前状态。
- 手机主要交互目标至少 44px。图标按钮提供明确名称，键盘焦点可见；弹层按 Esc 仅关闭最上层，关闭后回到触发控件。
- 列表空态和加载失败复用 `ds-state`。无内容时提供创建或浏览入口，搜索无结果时可清除关键词，加载失败时保留筛选并重试。
- 表单使用 `useFieldError` 定位首个错误，`ds-field-error` 紧邻对应控件，`ds-form-error` 展示整次提交失败的原因。输入提示只保留必要约束，如“6 位取件码”。
- 前台长表单弹窗使用 `ds-modal--form` 和 `ds-modal-header`。用 `div.ds-modal-fields` 包住字段组，提交和取消按钮放在滚动区外。极矮窗口允许整个弹窗滚动。

## 3. 后台

- `AdminLayout` 独立加载 TDesign；基础变量放低优先级样式层，组件覆盖限定在后台或专属弹窗类。切回前台不得改变主题。
- 侧栏桌面为 204px，宽屏为 224px。主区占剩余宽度，随窗口调整内边距，不再统一套窄版最大宽度。手机菜单支持键盘、点外部关闭及焦点恢复。
- 概览优先指标、趋势和审计；审核优先待审列表和当前正文；词库与测试区、设置中的相关表单在空间足够时并列。权限决定可见操作，布局不能改变权限判断。
- 列表复用 `ResponsiveTable`，依据**容器可用宽度与列宽之和**切换表格或键值行。窄屏保留身份、状态、操作和字段名称。工具栏允许换行，长名称不能挤掉操作。
- 表单弹窗复用 `AdminDialog`，弹窗居中、正文可滚动、底部操作可见。开关复用 `AdminSwitch`，状态与标签必须能被读屏识别。

## 4. 隐私政策与社区规则

- 唯一正文来源是 [privacy-policy.md](./privacy-policy.md) 与 [community-guidelines.md](./community-guidelines.md)。独立页和认证弹窗复用 `LegalReader`，不要在模板手抄条款或日期。
- Markdown 结构：一级标题、空行、版本及日期信息、空行、引言、二级章节标题；三级标题属于当前章节。目录从二级标题生成，不另维护一套章节编号。
- UI 改动不得修改条款、勾选状态或同意逻辑。打开文档不能触发同意；关闭回到原来的链接。弹窗标题、目录和关闭操作在正文滚动时保持可见。
- 变更文档结构后比较两种入口的完整正文、章节数量、首尾定位和表格。阅读区不要加入游戏、宣传或打卡侧栏。

## 5. 合并前检查

1. 320×568、360×640、390×844：检查手机首屏入口、导航安全区、长标题、键盘和弹窗底部按钮。
2. 768、1024、1280、1440、1920px：检查导航换挡、分栏和表格；页面本身不得横向滚动。
3. 浅色与深色、游客与登录、普通用户与不同权限管理员；检查空态、加载、失败重试和长内容。确认弹窗焦点、目录跳转、板块筛选和浏览器返回。
4. 运行以下检查。涉及后端、发布或权限逻辑时另跑项目完整检查。

```sh
npm run typecheck
npm run build
npm run test -- test/legal-reader.test.ts test/post-list-row.test.ts test/post-stream.test.ts test/site-refresh.test.ts test/workspace-interactions.test.ts test/wall-tabs.test.ts test/wall-interactions.test.ts test/post-kind.integration.test.ts
npm run test -- test/visual-accessibility.test.ts test/home-accessibility.test.ts test/ui-review-regression.test.ts test/admin-navigation.test.ts test/audit-fe-core.test.ts test/audit-fe-editor-admin.test.ts
# 已安装 GXSC 扩展时追加：
npm run test -- GXSC-plugin/test/community-layout.test.ts GXSC-plugin/test/views-regression.test.ts GXSC-plugin/test/invite-panel.test.ts test/web-stores.test.ts test/review-fixes.integration.test.ts
git diff --check
```
