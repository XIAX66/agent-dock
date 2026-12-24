# AgentDock 整体设计审查与调整方案

> **核心标准：UI 不好看就是 Bug，动画不优美、体验不自然就是 Bug。**
>
> 审查基线：`origin/main`（`591c250`，`apps/web/src` 全量桌面端 + 移动端 + 文案 + 样式源码）。  
> 本文档不写空泛原则，只列源码里真实存在的问题、改前/改后方案，以及可直接拆成独立 PR 落地的改造路线。

---

## 0. 核心结论

AgentDock 已经具备很强的工程完成度，也有几处真正有品位的设计锚点——后续改造**不要把好东西改没**：

- **值得保留的标杆**：小猫认领仪式的项圈绘制与庆祝动效（`companion/HomeStage.tsx`）、交接仪式（`companion/HandoffCeremony.tsx`）、右侧便签抽屉（`StickyDrawer`）与看板卡片 FLIP 补间、`MobileTabBar` 全移动端克制到只保留 1 个数字角标、手机端高危确认卡长按 800ms 才提交（`output-plugins/ConfirmActionCard.tsx`）。
- **系统性病灶**：功能快速叠加后，界面普遍出现「说明文字叠三层」「卡片里再套卡片」「底层实现直接暴露给普通用户」「进场有动画、退场直接闪没」「主题色与组件体系各写各的」五大通病。

### 最痛 Top 8 必改问题

| 排名 | 维度 | 问题摘要 | 典型位置 | 优先级 |
|---|---|---|---|---|
| 1 | 视觉 / 信息密度 | 输入框（Composer）常驻 13–14 个按钮与底层架构标签，对话顶栏最多 14 个控件，视觉重心散架 | `Composer.tsx:1100-1226`, `SessionPane.tsx:4670-4938` | **P0** |
| 2 | 产品文案 | 大量底层术语、命令行参数、数据库字段、甚至内部 Issue 编号（`#76`）直接砸给普通用户 | `i18n/messages/index.ts`, `LarkConfigPanel.tsx`, `TaskRecoverySettingsDialog.tsx`, `LarkReactionTriggerPanel.tsx:764` | **P0** |
| 3 | 视觉 / 一致性 | 看板与事项页硬编码亮暗色值，20 套主题切过去直接失效；全站还有 **13 处裸原生 `<input type="checkbox">`** | `board/board.css:11-41`, `copilot-hub/copilot-hub.css:9-38`, 8 个 `.tsx` 文件 | **P0** |
| 4 | 视觉 / 结构 | 设置中心已经造好无套娃原语 `SettingsGroup` / `SettingsRow`，但**全仓 0 处调用**，页面普遍 3–4 层卡片套卡片 + 三层重复副标题 | `settings/SettingsPrimitives.tsx:159-241`, `SettingsCenterDialog.tsx`, `LarkConfigPanel.tsx` | **P1** |
| 5 | 交互 / 空间连续性 | 6 处核心面板/抽屉/弹窗**只有进场动画、没有退场动画**，关闭瞬间直接闪没；全站存在 4 套互不兼容的动效曲线 Token | `WorkstreamsView.tsx:295`, `SessionPane.tsx:5313`, `mobile/SheetHost.tsx:86`, `mobile/PhoneShell.tsx:710` | **P1** |
| 6 | 交互 / 反馈与暗坑 | 全站并行 **4 套 Toast 体系**（`SessionPane` 里同时挂两套）；移动端设置页点「模型与执行引擎」静默掉回「常规」，点「通知与主会话」把通知入口吞掉 | `SessionPane.tsx:5332-5333`, `mobile/MobileSettingsPage.tsx:132,150` | **P0** |
| 7 | 哲学 / Onboarding | 首次认领小猫一上来摊开 5 项技术表单；首次飞书扫码弹窗打开后竟是空白待机态，还得再点一次「生成二维码」；空会话页挂着模板口号 | `companion/HomeStage.tsx:282-361`, `LarkRegistrationDialog.tsx:12-43`, `SessionPane.tsx:5100` | **P1** |
| 8 | 产品文案 / 术语 | 同一概念多种叫法：「AI 飞书分身」与「替身」混用；侧栏普通会话分组标题叫「新建会话」，和上方「新建对话」按钮撞车 | `i18n/messages/index.ts:74,170`, `App.tsx:2236`, `LarkAvatarPanel.tsx:1273` | **P0** |

---

## 一、视觉设计审查

### 1.1 功能界面强加 Slogan、装饰性小字与三层重复说明

| 问题 | 源码位置 | 现状摘录 | 调整方案 |
|---|---|---|---|
| 设置中心顶栏挂 Slogan | `i18n/messages/index.ts:112`<br>`settings/SettingsCenterDialog.tsx:1759` | 标题「设置中心」下常驻副标题：`总览体检 · 渐进配置 · 全局直达` | **直接删除**。标题「设置」本身就够清楚。 |
| 恢复设置卡片挂口号 | `TaskRecoverySettingsDialog.tsx:337` | 卡片右上角装饰字：`防重启风暴 · 防重复副作用` | **直接删除**。底层保护机制不需要当口号印在界面上。 |
| 移动端设置底部挂开发代号 | `mobile/MobileSettingsPage.tsx:160-162` | 页底居中灰字：`AgentDock · Mobile Shell v1` | 改为真实版本号（如 `AgentDock v0.4.46`）或直接删除。 |
| 空会话页挂装饰眉标与废话 | `SessionPane.tsx:5100-5105` | `工作区已就绪`（大写字距眉标）+ `让 Agent 检查代码、实现改动或讲解当前项目。` | 删掉装饰眉标与说教句；直接展示当前目录名 + 2–3 个基于当前仓库真实状态的快捷起手动作。 |
| 同一概念在设置页连说三遍 | `SettingsCenterDialog.tsx:2096` + `L359` + `LarkAvatarPanel.tsx:1458,1642,1683` | 顶栏分类简介写一遍、分区头再写一遍、子面板内部横幅再解释一遍 | 每个设置页**只保留 1 处**简短定位语（不超过 18 字）；子卡片标题够清楚的直接不写副标题。 |
| 历史迁移墓碑永久占坑 | `LarkAvatarPanel.tsx:1727-1736` | 基础设置底部常驻一块卡片：`表情触发任务已归位至「飞书机器人」` | 删掉常驻卡片；历史深链已在 `settings-registry.ts:1778` 自动重定向，无需用旧迁移公告污染页面。 |
| 冗余装饰胶囊 | `LarkReactionTriggerPanel.tsx:678-680` | 简介刚写完「按该机器人自己的规则评估」，旁边又挂胶囊 `机器人独立规则` | 删除纯复读胶囊；胶囊只表达**可变化的状态**（已开启 / 未连接 / 异常）。 |
| 重复入口并排出现 | `LarkAvatarPanel.tsx:1327,1334` | 顶栏工具条有一个 `设置` 按钮，紧挨着下面一行 Tab 栏里又有一个 `设置` Tab | 删除顶栏重复按钮，保留 Tab 切换即可。 |

### 1.2 过度卡片化、容器套容器

**最讽刺的发现**：`settings/SettingsPrimitives.tsx:159-241` 已经专门写好了 macOS / Linear 风格的**无套娃分组原语 `SettingsGroup` 与 `SettingsRow`**（注释明确写着「无套娃边框」），但全仓 `grep` 结果是 **0 处调用**。几乎所有面板仍在用 `SettingsCard` 套 `rounded-xl border` 的多层套娃写法：

1. **4 层边框嵌套** — `LarkConfigPanel.tsx:1506 → 1520 → 1571 → 1577`：`SettingsDisclosureSection` → 白色外卡 → `bg-zinc-50` 灰色内卡 → 每条绑定独立的白色边框行卡。
2. **4 层边框嵌套** — `TaskRecoverySettingsDialog.tsx:207 → 319 → 333 → 449 → 462`：`SettingsFlatSection` → 对话框外卡 → 折叠区外框 → 内部再套 3 个独立边框卡片。
3. **卡片里套 5 张独立边框行卡** — `LarkReactionTriggerPanel.tsx:665 → 756, 786, 796, 825, 860`：一张 `SettingsCard` 里，把「启用开关 / 触发表情 / 命中路由 / 回发飞书 / 飞书快捷指令」每一行又各包了一层 `rounded-xl border`。
4. **卡片里套按钮卡片** — `SettingsCenterDialog.tsx:683-714`（`GeneralFlatPanel` 的工作区工具）、`ExecutionEnginePanel.tsx:261-349`（引擎选择卡）、`LlmEndpointPanel.tsx:329-353`、`LarkListenerPipelinePanel.tsx:380-447`。
5. **项目概览页全页卡片套卡片** — `ProjectSummaryBoard.tsx:424→481`、`669→679`、`717→730`、`766→779`，每个大区块卡片里每个子项又各自加边框。

**统一瘦身规则**：
- 整个设置内容区最多只允许 **1 层容器边界**（`SettingsGroup` 外框 + 内部 `divide-y` 分割线，使用 `SettingsRow`）。
- 信息区块用**字号 + 留白 + 极淡分割线**分层，不再用边框盒子包边框盒子。
- 卡片列表（如引擎二选一、工具四宫格）直接铺在画布底色上，去掉最外层多余的 `SettingsCard`。

### 1.3 页面塞得太满、视觉层级扁平

| 区域 | 源码位置 | 拥挤现状 | 调整方案 |
|---|---|---|---|
| **对话输入框（Composer）** | `Composer.tsx:1100-1226, 2603-2619, 2688-2734` | 顶栏（`插件[N]` + 常驻只读架构胶囊 `Herdr · JSONL / ACPX` + `⚡ SuperAgent`）+ 底栏（`/`、`📎`、`Agent`、`Workspace`、`Model`、`Reasoning`、`系统提示词`、`纯文本/富文本`、`AI润色`、`排队/打断`、`发送`）= **13–14 个控件围着输入框** | 1. 删掉顶栏常驻的 `ACPX / Herdr · JSONL / PTY` 技术标签（普通用户无需每发一句话都看底层协议，改放会话信息菜单）；<br>2. 「纯文本/富文本」「系统提示词」「输出插件」等低频项收进底栏一个 `+` / `更多` 浮层；<br>3. 输入框常驻控件压到 **≤ 6 个**（附件、模型/推理合并胶囊、AI润色、排队模式、发送）。 |
| **会话顶栏（Session Header）** | `SessionPane.tsx:4670-4938` | 左侧最多 5 个徽标（标题、AI 改名、小猫接管、引擎、节点、SSH），右侧最多 9 个按钮（便签、接管、打开目录分体按钮、终端、待拍板、搜索、**导出长图**、分栏、更多） | 1. 顶栏只留高频 4 项：**打开工作区、实时终端、搜索、更多**（有待拍板或便签时动态出现）；<br>2. 「导出长图」「引擎徽标」收进「更多」菜单；<br>3. 左侧只展示标题 + 1 个关键位置态（如远端节点名）。 |
| **折叠态左侧细栏** | `App.tsx:2482-2499` | 竖排塞了 **13 个图标按钮**（顶部 5 个 + 底部 8 个：用量、归档、防休眠、飞书、主题、设置、安装桌面版、手机扫码），与设置中心严重重复 | 底部收敛到 **3–4 个最高频入口**（防休眠状态点、主题切换、设置中心），其余（用量/归档/PWA/手机扫码）收在设置或 `⌘K` 快捷菜单。 |
| **看板卡片（BoardCard）** | `board/BoardCard.tsx:187-296` | 296px 宽的卡片上最多同时挂 **10+ 个小徽标**（置顶、返工×N、耗时、列状态、便签/会话类型、负责人、等待时长、已替代、目录、3 个标签 + `+N`） | 严格限定视觉层级：**标题（14px 粗体）→ 1 行关键状态（谁的回合 + 等待时长）→ 最多 2 个有效标签**；目录路径、已替代等低频元信息进详情抽屉。 |

### 1.4 颜色与控件体系违背设计一致性

1. **主题系统在核心页面直接失效**
   - `board/board.css:11-41`：硬编码 `#f6f7f9`、`#eef0f4`、`#ffffff` 和暗色 `#19191b`、`#202023`、`#2a2a2e`，完全绕开 `index.css` 的 `--bg` / `--rail` / `--surface` 语义 Token。用户在主题工坊辛辛苦苦选的 20 套主题（如抹茶、咖啡、北欧雪松），切到看板页瞬间变回灰白/纯黑。
   - `copilot-hub/copilot-hub.css:9-38`：硬编码暗色底 `rgb(28 28 28)` 与 `#d97706` / `#eea43c`。
   - `mobile/mobile-shell.css:18-35`：另起一套 `--m-amber: #c97a06` / `--m-red: #d92d20`。
   - **修复**：全量迁移到 `rgb(var(--bg))`、`rgb(var(--rail))`、`rgb(var(--surface))`、`rgb(var(--accent))`、`rgb(var(--warning))`、`rgb(var(--danger))`。

2. **主按钮颜色各自为政**
   - 同为主操作按钮，有的用 `bg-accent text-accent-fg`，有的硬写 `bg-zinc-900 text-white`（`HomeStage.tsx:272,358`、`AdoptSessionDialog.tsx:255`、`HandoffCeremony.tsx:226`、`BoardWorkspace.tsx:1017,1074`、`LarkAvatarPanel.tsx:1317,1400`、`AgentConfigDialog.tsx:757`、`LarkRegexTriggerDialog.tsx:1475`），有的又用 `bg-blue-600` 或 `bg-amber-500`。
   - **修复**：所有主 CTA 统一走 `bg-accent text-accent-fg`，危险操作统一 `bg-danger text-white`，不再裸写 `bg-zinc-900` 或 `bg-blue-600`。

3. **13 处裸浏览器原生 `<input type="checkbox">`（直接违反项目原生控件规范）**
   - `ProjectSummaryBoard.tsx:471`
   - `NotificationSettingsDialog.tsx:1874`
   - `board/BoardModals.tsx:318, 772`
   - `copilot-hub/StewardProposalCard.tsx:185, 255`
   - `copilot-hub/StewardInspector.tsx:563, 572`
   - `mobile/MobileStewardPage.tsx:340, 353`
   - `LarkWatchTestPanel.tsx:209`
   - `companion/CatProfile.tsx:212-215`（连续 4 个原生 checkbox）
   - **修复**：一律替换为统一封装的 `Checkbox` / `Switch` 组件，并把 `type="checkbox"` 纳入 `native-controls-consistency.test.ts` 静态守卫。

---

## 二、交互设计审查

### 2.1 复杂度没有留在底层，二级功能未按需展开

1. **首次认领小猫一上来给 5 项技术表单**（`companion/HomeStage.tsx:282-361`）
   - 现状：第一次点击「认领一只小猫」，立刻展开「名字 + Agent + 模型 + 推理强度 + 默认工作区（含自动补全、浏览目录、`使用 ~`）」外加两段解释说明。
   - 调整：**第一步只问「给它起个名字」（可一键采用默认名）+ 「确认认领」**；Agent、模型、推理强度和默认目录已有合理默认值，折叠进「自定义模型与工作区（可选）」。

2. **交接弹窗自己都觉得字段太多，还得写条黄框道歉**（`companion/AdoptSessionDialog.tsx:164-231`）
   - 现状：默认摊开「交接目标/说明」和「验收标准」两个多行输入框，下方再摆一个琥珀色提示条写 `不填任何字段也可以直接点「一键接管」`。
   - 调整：**默认零输入，只呈现确认信息 + 主按钮「交给小猫」**；需要补充要求时再点「补充交接要求」展开，删掉道歉横幅。

3. **小猫档案直接摊开 16 格数字阈值矩阵**（`companion/CatProfile.tsx:180-217`）
   - 现状：8 项指标 × 2 档位 = 16 个数字输入框 + 4 个原生 checkbox 直接摆在设置里。
   - 调整：提供 3 档直观节奏预设（`轻松 / 均衡 / 严谨`），16 个精细阈值收进「高级：自定义阈值」。

4. **飞书机器人设置把协议层参数摊在常规路径**（`LarkConfigPanel.tsx:1481-1947`）
   - 现状：`RFC 7523 (Client Assertion / JWT)`、`open_id`、`硬门禁 Hook`、`pushIntervalMs (500-20000ms)`、`traceLimit (1-200)`、`queuedSteerMode`、`agent_text` 与日常开关混在同一屏。
   - 调整：基础页只保留「连接状态 + 默认 Agent/工作区 + 谁能用 + 回复风格（实时进度卡 / 仅发最终结果）」4 项；JWT 鉴权、推送频率、Hook、Trace 条数全部下沉到默认折叠的「开发者选项」。

### 2.2 动效空间连续性断裂与 4 套动效体系打架

1. **「进场丝滑、退场闪没」清单（空间连续性断裂）**

| 组件 | 源码位置 | 现状 | 修复方式 |
|---|---|---|---|
| 管家抽屉 `StewardInspector` | `copilot-hub/WorkstreamsView.tsx:295-309` | 进场 `ui-hub-slide-in` 260ms 从右滑入；关闭直接条件卸载，瞬间消失 | 用 `ExitGate` 包裹，配对 `translateX(0 → 100%)` 退场 |
| 待拍板侧栏 `DecisionInboxPanel` | `SessionPane.tsx:5313-5328` | 同文件上方已用 5 次 `ExitGate`，唯独它漏包，关闭瞬间闪没 | 用 `ExitGate` 包裹并加配对右滑退场 |
| 看板整理横幅 `tidyBanner` | `board/BoardWorkspace.tsx:1045-1050` | 进场 `ui-board-tidy-banner`，关闭瞬间塌陷 | 改用 `ExitGate` + 反向收起 |
| 移动端底部弹层 `SheetHost` | `mobile/SheetHost.tsx:86` + `mobile-shell.css:104` | 进场 `ui-phone-sheet-up` 320ms；关闭 `if (!topFrame) return null` 瞬间消失 | 保留最后帧走 220ms 下滑退场 + 遮罩淡出 |
| 移动端二级推入页 `PhoneShell` | `mobile/PhoneShell.tsx:710-715` | 推入 `ui-phone-push-in` 从右滑入；点返回直接 `popPage()` 闪回上一页 | 退出页执行 `translate3d(0 → 100%, 0, 0)` 后再卸载 |
| 移动端 `MobileToast` | `mobile/MobileToast.tsx:20` | 既无进场也无退场，直接硬出现/硬消失 | 统一加轻微上滑淡入/淡出 |
| 折叠明细 `<details>` | `HandoffCeremony.tsx:333`, `LarkAvatarPanel.tsx:1703` | 浏览器原生 `<details>` 展开瞬间撑开跳动 | 替换为项目已有的 `Disclosure`（`grid-template-rows: 0fr ↔ 1fr`） |

2. **4 套独立动效 Token 各自为政 + 破坏合成层属性**
   - `motion.css`：`--ease-spring`、`--ease-out-expo`
   - `companion/companion.css:10-20`：`--spring-soft`、`--spring-bouncy`、`--ease-out-quint`
   - `copilot-hub/copilot-hub.css:252-297`：硬编码 `cubic-bezier(...)` 并重复定义 `ui-hub-shimmer` / `ui-hub-breathe`
   - `mobile/mobile-shell.css:15-17`：`--m-ease`、`--m-spring`、`--m-swift`
   - 另外 `motion.css:223-248`（`ui-ai-flash-ring`）与 `companion/companion.css:420`（`ui-note-highlight`）直接对 `box-shadow` 做动画，违背 `motion.css` 自己定下的「仅动画 `transform`/`opacity`」性能约束（应改用伪元素 `opacity` 过渡）。
   - **修复**：全站收口到 `motion.css` 唯一一套曲线与时长变量，删掉重复 keyframes。

### 2.3 操作反馈割裂与真实交互 Bug

1. **全站 4 套 Toast 系统并存，同一页面甚至同时挂两套**
   - `Toast.tsx`（AntD `message`）
   - `copilot-hub/HubToast.tsx`（自定义黑底胶囊，支持撤销）
   - `mobile/MobileToast.tsx`（移动端胶囊）
   - 各设置面板自己写的内联 `setFeedback` 横幅（有的 1.8 秒消失、有的 3.5 秒、有的永不消失）
   - **最离谱**：`SessionPane.tsx:5332-5333` 在同一个组件里同时渲染 `{syncToast.toast}` 和 `{hubToast.node}`！
   - **修复**：统一收敛为一个全局 Toast 服务（桌面底中/顶中单队列、支持可选「撤销」按钮、统一 2.5s / 含撤销 4s / 错误不自动消或 5s）。

2. **移动端设置页两个真实导航 Bug**
   - `mobile/MobileSettingsPage.tsx:132`：点「模型与执行引擎」调用 `openAppDialog('settings', { settingsCategory: 'models' })`，但 `settings-registry.ts` 既没有 `'models'` 分类也没有在 `LEGACY_KEY_MAP` 中映射它（合法 ID 是 `'models-engines'`），点击后静默掉回「常规」页。
   - `mobile/MobileSettingsPage.tsx:150`：条目文案写着「通知与主会话」，实际调用 `openAppDialog('assistant')`，用户根本进不去真正的「通知」设置。
   - **修复**：修正 `settingsCategory: 'models-engines'`，并把「通知」与「主会话」拆成两行各自直达。

### 2.4 日常操作克制 vs 关键时刻仪式感

- **日常过度喧闹**：设置加载态与对话顶栏里混用 Tailwind 默认 `animate-pulse`（`SettingsCenterDialog.tsx:1462`、`SessionPane.tsx:4803`），多处常驻彩色小徽标互相抢注意力。日常操作应做到「轻、稳、准、不打扰」。
- **仪式感留给 3 个关键时刻**：① 第一次认领小猫（保留并精简前置表单，让项圈绘制与庆祝更有惊喜感）；② 主会话退休交接（保留 `HandoffCeremony` 视觉过渡，清理底层 ID 与英文残词）；③ 首个飞书机器人扫码连上那一刻（现在连上后毫无反馈直接扔进配置表单，应给一次清爽的连通确认与试发体验）。

---

## 三、产品文案大减脂（改前 vs 改后实战对照）

### 3.1 先统一 4 组分裂的产品术语

| 混乱现状 | 源码位置 | 统一建议 |
|---|---|---|
| 「AI 飞书分身」与「AI 飞书替身 / 替身」混用 | `i18n/messages/index.ts:170`（分身）vs `:74, 378`、`LarkAvatarPanel.tsx:1273, 1720`（替身） | 全站统一叫 **「飞书分身」**（英文统一 `Lark Avatar`） |
| 侧栏普通会话分组标题叫「新建会话」，紧挨着「新建对话」按钮 | `App.tsx:2236`（英文已写 `Conversations`，中文误写成 `新建会话`） | 改为 **「对话」**；下方「自动 / 机器会话」改为 **「自动任务」** |
| 「主会话 / 小猫 / 伴侣」指代飘忽 | `HomeStage.tsx` / `Settings` / `Board` | 面向用户统一用**小猫名字（未认领时称「小猫」）**，仅在必要说明中括注一次「主会话」 |
| 「便签 / 事项 / 任务 / 侧边便签」混用 | `BoardWorkspace.tsx` / `WorkstreamsView.tsx` / `MobileWorkPage.tsx` | 面向用户收敛为两层：**「事项」**（工作流主线）与 **「子任务」**（拆出去跑的具体会话），内部「便签」概念不再对外造成歧义 |

### 3.2 源码真实文案减脂对照表（每条平均删减 35%–65% 字数）

#### A. 常规设置、电源与自动更新

| 位置 | 改前（源码原话） | 问题 | 改后（说人话） |
|---|---|---|---|
| `i18n/messages/index.ts:89` | `AgentDock 运行期间用 caffeinate -imsu 阻止 Mac 空闲休眠；daemon 退出后自动释放，下次启动自动恢复` | 暴露命令行参数 `-imsu` 与 `daemon` | `运行期间阻止 Mac 自动休眠，退出后自动恢复。` |
| `i18n/messages/index.ts:108` | `额外加 -d，阻止显示器休眠；关闭防休眠时保留此偏好` | 暴露 `-d` 参数 | `同时保持屏幕常亮。` |
| `i18n/messages/index.ts:112` | `总览体检 · 渐进配置 · 全局直达` | 功能页硬塞 Slogan | **（删除）** |
| `i18n/messages/index.ts:226` | `默认关闭。开启后后台 daemon 按安全门禁自动检查并在空闲或时间窗内平滑升级。` | 工程师腔 + `daemon` +「安全门禁」 | `开启后会在空闲时段自动更新，不打断正在运行的任务。` |
| `i18n/messages/index.ts:256-269` | `最长排空等待` / `版本通道 (dist-tag)` / `自定义源 (npm / bnpm registry)` / `自定义时区 (IANA)` | 一连串运维术语 | `最长等待时间` / `更新通道` / `自定义下载源` / `时区` |
| `i18n/messages/index.ts:283,286` | `已延后：有 {count} 项活跃负载` / `失败退避中（第 {count} 次）` | 后端调度术语 | `还有 {count} 个任务运行中，稍后更新` / `上次更新失败，稍后重试` |

#### B. 对话输入、时间线与空态

| 位置 | 源码原话（改前） | 问题 | 改后（说人话） |
|---|---|---|---|
| `Composer.tsx:1352-1369` | `全血 ACP` / `直驱 CLI · PTY + JSONL` / `绕过 ACP 直接驱动 25+ 原生 CLI…多 Agent JSONL 旁路` | 满屏内部架构术语 | **隐藏在引擎设置高级项**；若需展示，改叫 `标准模式` / `终端直连模式` |
| `TimelineItems.tsx:348` | `展示已降级为终端文本；如需完整 TUI 交互请附着实时终端。` | 「降级」「TUI」「附着」全是开发黑话 | `此处仅显示纯文本输出，打开右侧终端可完整交互。` |
| `SessionPane.tsx:5100-5105` | `工作区已就绪` + `让 Agent 检查代码、实现改动或讲解当前项目。` | 装饰眉标 + 废话 | **直接删掉**，仅保留目录名 + 可点快捷任务 |
| `SessionPane.tsx:5298` | `当前主会话被归档了：现在既不能继续对话，也不能发起交接。` | 绕口啰嗦 | `主会话已归档，恢复后可继续对话。` |

#### C. 小猫认领、接管与交接

| 位置 | 源码原话（改前） | 问题 | 改后（说人话） |
|---|---|---|---|
| `AdoptSessionDialog.tsx:107` / `SessionPane.tsx:4877` | `无损纳编为便签子会话` | 军政/工程腔「无损纳编」 | `交给小猫跟进` |
| `AdoptSessionDialog.tsx:141,310` | 界面直接打印裸 `session.id` / `task?.id` | 给用户看数据库主键 | **删除裸 ID**，仅展示可读会话标题 |
| `AdoptSessionDialog.tsx:225` | `不填任何字段也可以直接点「一键接管」` | 为过多表单字段打补丁 | 把非必填字段默认折叠，**删除整条提示** |
| `HandoffCeremony.tsx:321-323,414` | 中文界面露出英文 `watch`、`系统轮次`、裸 `handoff.fromSessionId` | 未翻译词 + 底层实现词 + 主键 | 改为 `持续关注`、`自动整理`，隐藏原始会话 ID |

#### D. 执行引擎、节点互联、LLM 与 Agent

| 位置 | 源码原话（改前） | 问题 | 改后（说人话） |
|---|---|---|---|
| `i18n/messages/index.ts:148` | `正向直连服务器与内网反向 WSS 隧道，单控制面板聚合多台机器并跨节点派活` | 网络协议 + PRD 宣传腔 | `连接其他电脑或服务器，在这里统一查看和分配任务。` |
| `i18n/messages/index.ts:184` | `选择全局默认执行引擎、配置 Herdr 守护参数、按 Agent 覆写与 JSONL 转录旁路。` | 塞满底层架构词 | `选择运行方式与高级引擎参数。` |
| `ExecutionEnginePanel.tsx:344,432,455,479` | `JSONL 旁路读面` / `Socket 未活跃` / `校验 SHA-256，无需 sudo` / `原子更新` | 全是实现细节 | `日志同步` / `服务未运行` / `自动安全安装` / `一键更新` |
| `NodesSettingsPanel.tsx:254,467,515` | `终止在途反向流` / `tcf` / `本地数据与工作区自治，主控端按需透明代理` | 协议术语 + 个人缩写 + 架构口号 | `断开当前连接` / `公网隧道` / **删除架构宣言** |
| `LlmEndpointPanel.tsx:417,427` | `SQLite`（英文版）/ `线协议` | 暴露存储引擎与协议黑话 | `仅保存在本机` / `接口格式` |
| `AgentConfigDialog.tsx:503,761` | `请用 master 地址` / `配置保留在数据库中；下次启动不会自动复活` | 内部词 + 数据库实现 | `请填写服务地址` / `停用后保留配置，随时可重新启用。` |

#### E. 飞书机器人、表情触发、分身、正则与中断恢复

| 位置 | 源码原话（改前） | 问题 | 改后（说人话） |
|---|---|---|---|
| `LarkReactionTriggerPanel.tsx:764` | `（与机器人第 1 步「表情确认 #76」互不干扰）` | **直接把 GitHub Issue `#76` 写进界面！** | `（不影响机器人的消息已读表情）` |
| `LarkReactionTriggerPanel.tsx:713` | `请先恢复本机器人的 WS 长连接与「表情回应」开关，否则入站表情事件无法到达。` | `WS 长连接` + `入站事件` | `请先开启此机器人的连接与表情监听，否则无法收到表情触发。` |
| `LarkReactionTriggerPanel.tsx:893-895` | `高级规则：回发方式、多机器人定向与会话复用` + 35 字功能清单 | 典型 PRD 腔 | `高级规则`（副标题删除，折叠条里的 summaryChips 已经够清楚） |
| `LarkConfigPanel.tsx:1482,1521,1540` | `RFC 7523 (Client Assertion / JWT)` / `open_id (ou_xxxx)` / `硬门禁 Hook` | 协议编号与字段名直出 | `密钥证书鉴权（JWT）` / `用户 ID` / `审批拦截规则` |
| `LarkConfigPanel.tsx:1693,1772,1874,1916` | `trace 卡片` / `emoji_type` / `ACP 轮中引导` / `agent_text` | 英文代码字段直出 | `实时进度卡` / `表情代码` / `运行中插话` / `纯文本` |
| `LarkAvatarPanel.tsx:1457,1669` | `WebSocket 并继续定时补拉` / `凭证仅保存在本机 SQLite` | 暴露长连接实现与数据库名 | `自动同步消息` / `凭证仅保存在本机` |
| `TaskRecoverySettingsDialog.tsx:55,455-457` | `满足护栏的普通会话任务错峰自动拉起断点自检续跑` + 露出 `user_stopped` / `assistant_tasks` | 22 字无标点工程师长句 + 裸枚举/表名 | `重启后自动恢复中断的普通任务`；把 `user_stopped` 改为 `手动停止`，隐藏表名 |
| `ProjectSummaryBoard.tsx:476,608,661,736` | `自动防抖刷新` / `本地 ACP Agent 提炼` / `（含回填）` / 裸英文 `{item.status}` + 硬编码中文时间忽略英文模式 | 技术术语 + 国际化和状态枚举漏翻译 | `自动更新` / `AI 整理` / **删除括号补注** / 映射本地化状态标签与 `formatLocalizedRelativeTime` |

### 3.3 虚拟「默认/跟随」项清理

- `LarkConfigPanel.tsx` 多处存在 `跟随设置`（`inherit`）类虚拟选项（如回复模式等），应按项目既定规则直接预选并展示**当前真实生效值**（如「实时进度卡」或「仅发最终结果」），不再让用户自己心算「跟随谁的默认」。

---

## 四、产品哲学审查

### 4.1 三个核心 Onboarding 的精雕方案

> 「即使用户一辈子只看一次的 Onboarding，也值得打磨四五个版本。」

1. **Onboarding #1：首次认领小猫（`companion/HomeStage.tsx`）**
   - **现状问题**：视觉情绪起得很好（好奇小猫、项圈绘制、撒花），但点完按钮马上被 5 个技术表单字段（Agent / Model / Reasoning / `cwd` / `使用 ~`）和两段解释浇冷水，从「认领伙伴」瞬间跌回「配环境变量」。
   - **目标体验**：
     - 第 1 步（唯一必填）：小猫眨眼打招呼，只让你**起名字**（已预填一个可爱默认值，回车即完成），下面一行小灰链 `更改默认 Agent 或工作目录` 按需展开。
     - 第 2 步：立即触发项圈绘制与庆祝动画，无缝滑入主会话，给出 3 条**基于当前本机真实目录**的可点首句，第一秒就能用真实交互跑起来。

2. **Onboarding #2：首次扫码接入飞书机器人（`LarkRegistrationDialog.tsx` + `LarkConfigPanel.tsx`）**
   - **现状问题**：弹窗总共只有 43 行，打开后停在空白待机态，用户还得手动再点一次「生成二维码」；扫完码之后扔下一句 `接下来检查工作区和成员范围，再选择 Agent 完成接入`，就把人丢进长达 2,600 行的 `LarkConfigPanel` 迷宫。
   - **目标体验**：
     - 打开即自动加载二维码（省掉一次无意义点击），配清晰的 3 步进度条（`1. 扫码创建 → 2. 选默认 Agent → 3. 发条测试消息`）。
     - 扫码成功后当场在同一向导里选好 Agent 与工作区，点「完成」立即自动检测连通性并给一次正向庆祝反馈，而不是把人扔进密密麻麻的高级设置表单。

3. **Onboarding #3：新开普通会话的空态（`SessionPane.tsx:5095-5120`）**
   - **现状问题**：挂着装饰眉标 `工作区已就绪` + 通用占位话术，看不出当前项目上下文。
   - **目标体验**：去掉装饰眉标与废话，展示当前项目名（和 Git 分支，若有）+ 3 个真实可用的快捷卡片（点击即发，不做假 Demo），让第一轮对话零摩擦开始。

### 4.2 统一设计语言收口蓝图

目前 AgentDock 像由 4 个不同时期的小团队拼在一起（主应用 + 看板 + 事项管家 + 移动端），需要收口为**同一套设计语言**：

| 维度 | 现状（碎片化） | 统一标准 |
|---|---|---|
| **颜色 Token** | `index.css` 20 套主题 vs `board.css` / `copilot-hub.css` / `mobile-shell.css` 硬编码色值 | 全站 100% 消费语义 CSS 变量（`--bg`、`--rail`、`--surface`、`--elevated`、`--accent`、`--warning`、`--danger`） |
| **按钮层级** | `bg-zinc-900`、`bg-accent`、`bg-blue-600`、AntD `<Button>` 混用 | 统一 3 档：主按钮（`bg-accent text-accent-fg`）、次按钮（`border-zinc-200 bg-surface`）、幽灵按钮（透明 hover 底）；危险操作统一 `bg-danger` |
| **弹窗与圆角** | 弹窗外框混用 `rounded-[14px]`、`rounded-[16px]`、`rounded-2xl` | 弹窗统一 `rounded-2xl`（16px），一级卡片 `rounded-xl`（12px），控件 `rounded-lg`（8px） |
| **设置容器** | 0 处用 `SettingsGroup`，全仓卡片套卡片 | 全面采用 `SettingsGroup` + `SettingsRow`，单层边框 + 分割线 |
| **动效与进退场** | 4 套曲线 Token；6 处面板只有进场没有退场；2 处动画 `box-shadow` | 唯一使用 `motion.css` 变量；所有浮层/抽屉/弹层进退场成对（`ExitGate`）；禁止动画 `box-shadow` |
| **消息反馈** | 4 套 Toast + 面板内联横幅 | 唯一全局 Toast 队列（支持可选「撤销」），设置保存统一由脏状态条或 Toast 给出即时反馈 |
| **表单控件** | 8 个文件残留 13 处裸 `<input type="checkbox">` | 全部替换为封装组件，并加静态测试守卫防回流 |

---

## 五、分批可落地 PR 改造路线图

每个批次控制在独立可测、低冲突的范围，可按顺序或并行拆成小 PR 推进：

### P0 — 立刻修（最痛体验 + 真实 Bug + 规范违例）

1. **PR-1：全站产品文案大减脂与术语统一**
   - **范围**：`i18n/messages/index.ts`、`App.tsx`、`Composer.tsx`、`TimelineItems.tsx`、`SessionPane.tsx`、`AdoptSessionDialog.tsx`、`HandoffCeremony.tsx`、`ExecutionEnginePanel.tsx`、`NodesSettingsPanel.tsx`、`LlmEndpointPanel.tsx`、`TaskRecoverySettingsDialog.tsx`、`LarkConfigPanel.tsx`、`LarkReactionTriggerPanel.tsx`、`LarkAvatarPanel.tsx`、`ProjectSummaryBoard.tsx`、`AgentConfigDialog.tsx`
   - **改动**：按第三章对照表删除 Slogan/装饰字/技术黑话/`#76` Issue 号/裸 ID；统一「飞书分身」「对话」「自动任务」术语；修正 `ProjectSummaryBoard` 英文 locale 下时间与状态枚举；清理虚拟「跟随设置」项。
   - **验收**：全站搜索 `caffeinate`、`JSONL`、`SQLite`、`RFC 7523`、`#76`、`无损纳编`、`防重启风暴` 在面向普通用户的常规文案中归零；`pnpm lint` / `typecheck` / `i18n.test.ts` 全绿。

2. **PR-2：核心页面视觉去噪（Composer + Session 顶栏 + 折叠侧栏 + BoardCard）**
   - **范围**：`Composer.tsx`、`SessionPane.tsx`、`App.tsx`、`board/BoardCard.tsx`
   - **改动**：Composer 常驻控件从 13–14 个压缩到 ≤ 6 个，移除常驻底层引擎胶囊；Session 顶栏低频按钮（导出长图等）进「更多」；折叠细栏底部缩减到 3–4 个高频按钮；BoardCard 单卡最多展示 2 个标签。
   - **验收**：桌面端（1440px / 1024px）与移动端通过 `ego-browser` 实机截图对比，主对话区呼吸感明显提升且核心操作零回归。

3. **PR-3：主题色统一、13 处裸原生 Checkbox 替换与移动端设置路由修复**
   - **范围**：`board/board.css`、`copilot-hub/copilot-hub.css`、`mobile/mobile-shell.css`、`mobile/MobileSettingsPage.tsx`、8 个含原生 checkbox 的 `.tsx` 文件、`native-controls-consistency.test.ts`
   - **改动**：看板/事项/移动端硬编码色值全部切回 CSS 语义 Token；主按钮统一 `bg-accent`；13 处裸 `<input type="checkbox">` 全部换封装组件并加静态测试守卫；修复移动端 `settingsCategory: 'models-engines'` 与「通知 / 主会话」拆分跳转，移除 `Mobile Shell v1` 页底字样。
   - **验收**：主题工坊切换 3 套不同色系主题（浅/深/彩色）时看板与事项页完全跟随；`native-controls-consistency.test.ts` 通过；移动端设置全部入口实测直达正确分类。

### P1 — 高价值结构瘦身与交互一致性

4. **PR-4：设置中心去套娃重构（全面落地 `SettingsGroup` / `SettingsRow`）**
   - **范围**：`SettingsCenterDialog.tsx`、`ExecutionEnginePanel.tsx`、`LlmEndpointPanel.tsx`、`TaskRecoverySettingsDialog.tsx`、`LarkConfigPanel.tsx`、`LarkReactionTriggerPanel.tsx`、`LarkAvatarPanel.tsx`、`ProjectSummaryBoard.tsx`
   - **改动**：把 3–4 层卡片嵌套改平为 `SettingsGroup` + `SettingsRow` 单层分组；消除设置页三层重复副标题；删掉 `LarkAvatarPanel` 顶栏重复「设置」按钮与历史迁移墓碑卡；将飞书协议参数与小猫 16 格阈值矩阵收进默认折叠的高级区。
   - **验收**：设置中心任一分类嵌套边框层数 ≤ 1（折叠高级区内部不再套二级外框）；移动端窄屏不挤压。

5. **PR-5：全局 Toast 反馈收口与弹窗/圆角规范化**
   - **范围**：`Toast.tsx`、`copilot-hub/HubToast.tsx`、`mobile/MobileToast.tsx`、`SessionPane.tsx`、主要弹窗外壳组件
   - **改动**：合并 4 套 Toast 体系为单一服务（支持可选撤销），移除 `SessionPane` 双 Toast 挂载；统一设置面板保存反馈节奏；弹窗外框圆角统一 `rounded-2xl`。
   - **验收**：全仓仅保留 1 套 Toast 渲染入口；连续触发操作与撤销时队列有序、不重叠。

6. **PR-6：三大关键 Onboarding 打磨**
   - **范围**：`companion/HomeStage.tsx`、`companion/AdoptSessionDialog.tsx`、`LarkRegistrationDialog.tsx`、`SessionPane.tsx`
   - **改动**：小猫认领改为「只起名字 → 立刻认领」，技术选项折叠；交接弹窗默认零输入，删道歉黄条；飞书扫码弹窗打开即出二维码并串联 3 步闭环；普通空会话去除模板口号，展示真实项目快捷起手动作。
   - **验收**：新用户从 0 完成「认领小猫」≤ 2 次点击、「扫码连飞书」无需多点生成二维码且完成后有明确连通反馈。

### P2 — 动效空间连续性与精致度打磨

7. **PR-7：动效 Token 收口与 6 处缺失退场动画补齐**
   - **范围**：`motion.css`、`companion/companion.css`、`copilot-hub/copilot-hub.css`、`mobile/mobile-shell.css`、`WorkstreamsView.tsx`、`SessionPane.tsx`、`board/BoardWorkspace.tsx`、`mobile/SheetHost.tsx`、`mobile/PhoneShell.tsx`、`HandoffCeremony.tsx`、`LarkAvatarPanel.tsx`
   - **改动**：统一使用 `motion.css` 曲线变量，移除重复 keyframes；给 `StewardInspector`、`DecisionInboxPanel`、`tidyBanner`、`SheetHost`、`PhoneShell` push page、`MobileToast` 补齐空间配对退场动画；用 `Disclosure` 替换原生 `<details>`；将 `box-shadow` 动画改为伪元素 `opacity` 过渡；替换零散 `animate-pulse`。
   - **验收**：所有抽屉、弹层、推入页打开/关闭路径互为镜像，60fps 无卡顿，严格遵守 `prefers-reduced-motion`。
