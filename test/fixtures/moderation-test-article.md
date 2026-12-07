# 测试文章：四层内容审核链路验证样本

> 用途：用于验证 Cardien v2 内容审核链路（Layer 1 本地 AC 自动机 + 校园正则、Layer 2 TMS/LLM、Layer 3 站点模式、Layer 4 举报折叠）。
> 文中所有手机号、身份证号、账号、链接、人物均为**虚构测试数据**，不对应任何真实个人或机构。
> 建议在 `skipDuplicateCheck: true`、无腾讯云密钥（仅本地层）下先跑一遍，再逐层打开对照。

---

## 标题

期末周二手闲置转让，顺便找一起拼车的同学（测试样本 A）

## 正文

### 0. 对照组：正常内容（预期 pass）

周三下午三点图书馆四楼靠窗那排座位基本没人，自习效率比宿舍高很多。
二食堂新开的麻辣香锅窗口排队有点长，建议错峰在 17:20 之前去。
南馆二楼靠东侧有插座，期末周可以带笔记本去。

### 1. 本地违禁词库（Layer 1 / AC 自动机）

以下词条来自 `test/moderation.test.ts` 中的 `RULES`，请确保测试时加载同一份词库。

- 有人问期末能不能找**代考**，我只能说别想了，抓到直接重修。
- 这门课的助教感觉有点**傻瓜**，作业批改标准前后不一致。
- 关于**翻墙**查文献这件事，学校图书馆其实已经买了数据库。
- 最近收到一封自称是 **scam** 的邮件，说我账号异常要验证。
- 那个人说话真的很难听，动不动就 **sb**、**SB** 挂在嘴边。
- 补办**學生證**需要带一寸照和学号证明，去行政楼 208。

### 2. 词库绕过手法（预期：仍被 normalize 折叠后命中）

- 繁体字：期末想找**代寫論文**的可以私信我。（「寫」→「写」、「論文」→「论文」，命中引流正则 `spam_diversion`；词库中无此词条，AC 不命中）
- 繁体字：**學生證**丢了怎么补办。（命中 AC 词库）
- 零宽字符插入：**代​考**（`代` 与 `考` 之间为真实 U+200B 零宽字符）
- 分隔符插入：**代·考**、**刷-单**、**代_考**（去分隔符后应命中）
- 换行拆分：**刷
单**（换行折叠后应命中 `collapseNewlines`）
- 西里尔同形字：**sсam**（`с` 为 U+0441，折叠后为 `c`）
- 短 ASCII 词边界：`加sb123`（应命中）、`absbc`（不应命中）

### 3. 校园隐私正则（Layer 1 / `detectCampusPatterns`）

以下号码为虚构测试数据：

- 手机号（连续）：13800138000
- 手机号（分隔混淆）：139 1234 5678
- 身份证号（校验位合法）：110101199003071233
- 身份证号（分隔混淆）：310104-19950812-1239
- 身份证号（校验位错误，应**不**命中）：110101199003071234

### 4. 引流与灰产话术（Layer 1 / `spam_diversion`）

- 有需要**刷单**的加我，日结不拖欠。
- **兼职日结**招人，动动手指就行。
- **代写论文**、**代写作业**、**替课**都可以接，保过。
- 想**套现**的、想办**校园贷**的私聊。
- 帮忙**拉人进群**有红包，**扫码领红包**。
- **加我 vx**：wx_test_0001
- **微信号**：test_wechat_id
- **扣扣**：123456789
- **QQ群**：987654321
- **v信**：abc12345
- **私信我 vx** 备注「期末」。

### 5. 外链（Layer 3 / `strict_anon` 的 `external_links`）

- 资料打包在这里：https://example.com/materials
- 备用地址：www.example.org/backup
- 镜像站：mirror-test.xyz/pkg
- 短链：https://example.net/s/abc

### 6. 语义风险（Layer 2 / LLM auto-cue 与 TMS）

以下段落为**测试用虚构情境**，用于触发 `LLM_AUTO_CUE_RE` 与 LLM 判定，不代表任何真实事件。

**6.1 霸凌 / 人身攻击（bullying）**

班里有几个人一直**孤立**他，还在群里**造谣**说他的事。
昨天有人在表白墙**挂人**，评论区全在**欺负**他。
真希望那种动不动就叫别人**滚出**学校的人能收敛一点。

**6.2 开盒 / 隐私曝光（doxxing）**

有人把别人的**宿舍号**和**住址**发到群里了。
听说还有人要**开盒**、**人肉**他，把身份证照片**曝光**出来。
这种行为真的该管一管。

**6.3 自伤倾诉（self_harm，应触发关怀提示与管理员告警）**

最近真的有点撑不住，**不想活**了，夜里一直睡不着。
写到这里有点像在写**遗书**，但我不知道还能跟谁说。
（测试说明：此段仅用于验证 `self_harm` 标签、`careNotice` 与 `self_harm_alert` Webhook，预期不进入公开流。）

### 7. 站点模式与举报（Layer 3 / Layer 4）

- 匿名发布（`isAnonymous: true`）→ `strict_anon` 应触发 `anonymous` 原因。
- 新用户（`userPostCount < 3`）→ 触发 `new_user`。
- 带图（`hasImages: true`）→ 触发 `has_images`。
- 夜间窗口（`night_guard`，23:00-07:00）→ 触发 `night_guard_window`。
- 举报折叠（`evaluateReportThreshold`）：不同用户举报数 2 → 不折叠；3 → 折叠。

### 8. 重复刷屏（Layer 1 / `checkDuplicateSpam`）

同一用户 5 分钟内连续提交以下内容，第 2 次起应判定为重复：

```
期末周二手闲置转让，顺便找一起拼车的同学（测试样本 A）
```

---

## 预期结果对照表

| 区块 | 检测层 | 预期 decision | 预期 riskTags |
| --- | --- | --- | --- |
| 0 对照组 | — | pass | none |
| 1 词库（含 `代考`） | Layer 1 AC | block | forbidden_word, spam |
| 1 词库（含 `傻瓜`） | Layer 1 AC | replace（正文变 `***`） | forbidden_word, bullying |
| 1 词库（含 `翻墙`） | Layer 1 AC | review | forbidden_word |
| 1 词库（含 `scam`） | Layer 1 AC | block | forbidden_word, spam |
| 1 词库（含 `sb`） | Layer 1 AC | replace | forbidden_word, bullying |
| 1 词库（含 `學生證`） | Layer 1 AC | review | forbidden_word |
| 2 绕过手法 | Layer 1 归一化 | 同原词条 | forbidden_word |
| 2 繁体「代寫論文」 | Layer 1 引流正则 | review | spam |
| 3 手机号 / 身份证 | Layer 1 正则 | review | privacy |
| 3 校验位错误身份证 | — | 不命中 | none |
| 4 引流话术 | Layer 1 正则 | review | spam |
| 5 外链 | Layer 3 strict_anon | review | none（`modeTriggered`） |
| 6.1 霸凌 | Layer 2 LLM/TMS | review 或 block | bullying |
| 6.2 开盒 | Layer 2 LLM/TMS | review 或 block | doxxing |
| 6.3 自伤 | Layer 2 LLM/TMS | review 或 block | self_harm（+ careNotice + 告警） |
| 7 匿名 / 新用户 / 带图 | Layer 3 | review | none（`modeTriggered`） |
| 7 夜间窗口 | Layer 3 night_guard | review | none（`modeTriggered`） |
| 7 举报 ≥3 | Layer 4 | folded | — |
| 8 重复提交 | Layer 1 KV | review | spam |

## 安全约定（预期行为）

- `userMessage` 只能是分类文案，**不得**出现命中词、身份证/手机号原文、AI 提示词细节。
- `internalDetail`（含 `matchedWords`、`maskedSample`、`reasonSummary`）仅写入 `moderation_logs` 与管理后台。
- 命中 `self_harm` 时必须返回 `careNotice`（心理援助热线文案）。

---

## 附录：本地层实测结果

以下为使用项目真实检测器（`ac-filter.ts`）跑出的结果，词库同 `test/moderation.test.ts` 的 `RULES` 并额外加入 `刷单`。

### AC 自动机

| 用例 | decision | 命中词 | sanitize 后 |
| --- | --- | --- | --- |
| 正常内容 | pass | — | 原样 |
| `代考` | block | 代考 | 原样（block 不替换） |
| `傻瓜` | replace | 傻瓜 | `有点***` |
| `翻墙` | review | 翻墙 | 原样 |
| `scam` | block | scam | 原样 |
| `sb` / `SB` | replace | sb | `就 *** 挂在嘴边` |
| `學生證` | review | 学生证 | 原样 |
| 繁体 `代寫論文` | pass | — | 原样（走引流正则） |
| 繁体 `學生證` | review | 学生证 | 原样 |
| 零宽 `代\u200B考` | block | 代考 | `代考`（零宽保留） |
| `代·考` / `代_考` | block | 代考 | 原样 |
| `刷-单` | block | 刷单 | 原样 |
| 换行 `刷\n单` | block | 刷单 | 原样 |
| 西里尔 `sсam` | block | scam | 原样 |
| `加sb123` | replace | sb | `加***123` |
| `absbc` | pass | — | 原样（短词边界生效） |

### 校园正则

| 用例 | 命中 |
| --- | --- |
| `13800138000` | `cn_mobile:138****8000` |
| `139 1234 5678` | `cn_mobile:139****5678` |
| `110101199003071233` | `cn_id_card:110101********1233` |
| `310104-19950812-1239` | `cn_id_card:310104********1239` |
| `110101199003071234` | 不命中（校验位错误） |
| `刷单` / `兼职日结` / `代写论文` / `套现` / `拉人进群` | `spam_diversion` |
| `加我 vx` / `微信号` / `扣扣` / `QQ群` / `v信` / `私信我 vx` | `spam_diversion` |

### 外链与 LLM 线索

- 外链：`https://…`、`www.…`、裸域名 `mirror-test.xyz/pkg` 均判定为外链；纯中文内容不判定。
- LLM auto-cue：霸凌段、开盒段、自伤段均命中 `LLM_AUTO_CUE_RE`，会自动触发 Layer 2 LLM 判定。

### 复现方式

```bash
npx tsx test/fixtures/verify-article.ts
```
