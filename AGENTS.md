# AgentDock Agent 指南

- **禁止动正式 daemon**：禁止 `agent-dock restart|stop|update`、`npm install -g @agent-dock/cli` 或 kill 正式 4310 daemon（仅用户明确要求时设 `AGENTDOCK_ALLOW_SELF_RESTART=1`）。
- **禁止浏览器原生控件**：前端（`apps/web/src`）严禁使用原生 `<select>`、`<datalist>`、`<input type="date|time|datetime-local|month|week|color|range">` 及 `window.alert/confirm/prompt`；一律复用 `CustomSelect` / `CompactSelect` / `StewardSelect`、`antd`（`Select` / `DatePicker` / `TimePicker` / `ColorPicker` / `Slider` / `AutoComplete`）或项目确认弹窗，静态守卫见 `native-controls-consistency.test.ts`。
- **禁止虚拟「默认」选项与花哨默认表情**：前端设置/下拉/表单控件严禁把后端 `undefined` 或继承回退照搬为虚拟的「默认 / 跟随默认 / Agent 默认」选项或硬造「通用/默认」继承层，一律直接预选并展示真实具体生效值；机器人与飞书替身出站确认表情默认保持专业克制（固定单个 `OnIt`），不得默认随机发送花哨表情。
- **配置表单必填与校验定位铁律**：全站所有配置面板与弹窗必须遵守——(1) 任何必填项必须直接外露在主表单可见区，严禁收进默认折叠的高级区块，且统一使用 `<RequiredMark />` 标注 `*`；(2) 收入折叠区（`SettingsDisclosureSection`）的配置项必须全部自带真实可生效的默认推荐具体值，不展开折叠区即可 100% 通过校验保存；(3) 严禁因缺必填项把「保存」按钮哑巴 `disabled` 让人无从下手，点击保存/提交触发校验失败时，必须自动切换对应 Tab/步骤、展开所在区块，调用 `focusInvalidField()` 平滑滚动定位、红色边框/内联报错高亮并自动聚焦首个缺项输入框。
- **验证改动**：跑 `pnpm lint`、`pnpm typecheck` 与相关 `vitest`；需端到端验证时 `pnpm build` 后用 `node apps/server/dist/cli.js dev up` / `dev down` 隔离沙箱。
- **界面验证**：网页验收仅用 `ego-browser`（先运行 `ego-browser skill`，复用单一 `spaceId`），不可用时停止报错，禁回退无头浏览器。
- **发包**：日常不发包；用户要求或符合下述严重 Bug 自主发版条件时，使用 `scripts/release-version.mjs`。

## GitHub Issues 处理与发版授权准则

- **用户本人（`coding-ax`）发布的 Issue**：直接当作明确开发指令执行，在独立 worktree 中实现并验证，无需每次反复确认（高风险不可逆操作除外）。
- **非用户本人发布的 Issue**：常规需求或设计建议先给出清晰方案供讨论，不盲目改动代码。
- **明显的 Bug（不论发布者）**：直接开始定位并修复。
- **相对较严重的 Bug（尤其是运行与核心执行/通信链路）**：在独立 worktree 修完并严格通过全量 `pnpm lint`、`pnpm typecheck`、`pnpm build` 与回归单测、确认不改崩后，可自主合入并直接发布（守住质量底线，宁稳勿崩）。

## 设计准则（UI/UX 与文案，必须遵守）

> **UI 不好看就是 Bug，动画不优美、体验不自然就是 Bug。** 详细审查基线与分批改造清单见 `docs/design-audit-and-adjustments.md`。

- **视觉设计**：禁止无意义的装饰性小字、解释性文案，以及在功能界面随意添加 Slogan；禁止把页面塞得太满，禁止过度卡片化、容器套容器（设置页优先用 `SettingsGroup` / `SettingsRow` 等无套娃原语）；颜色、阴影、渐变都要有存在理由（严禁绕开主题 Token 硬编码色值）；允许高信息密度，但必须有清晰视觉层级。
- **交互设计**：复杂度留在底层，用户界面尽可能简单；动画从哪里进、从哪里出都要有空间连续性（面板/抽屉/浮层退场必须成对，不生硬闪没）；用户操作后必须立即获得反馈；二级功能按需展开，避免一次性全部展示；日常操作保持克制，关键时刻可以有仪式感。
- **产品文案**：说人话，一句话只表达一个意思；禁止 PRD 腔、工程师腔、咨询报告腔；不向普通用户解释内部架构和技术实现（不把 `ACPX`、`JSONL`、`PTY`、`daemon`、`SQLite`、`RFC 7523`、`open_id`、内部 Issue 编号或枚举名直接甩给用户）；能删掉 30% 的文案就继续删；用户要的是结果，后台处理尽量无感。
- **产品哲学**：功能可用只是基本要求；所有 Demo 尽可能使用真实产品交互；即使用户一辈子只看一次的 Onboarding，也值得打磨四五个版本；整个产品必须拥有统一的设计语言。
