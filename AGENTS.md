# AgentDock Agent 指南

- **禁止动正式 daemon**：禁止 `agent-dock restart|stop|update`、`npm install -g @agent-dock/cli` 或 kill 正式 4310 daemon（仅用户明确要求时设 `AGENTDOCK_ALLOW_SELF_RESTART=1`）。
- **禁止浏览器原生控件**：前端（`apps/web/src`）严禁使用原生 `<select>`、`<datalist>`、`<input type="date|time|datetime-local|month|week|color|range">` 及 `window.alert/confirm/prompt`；一律复用 `CustomSelect` / `CompactSelect` / `StewardSelect`、`antd`（`Select` / `DatePicker` / `TimePicker` / `ColorPicker` / `Slider` / `AutoComplete`）或项目确认弹窗，静态守卫见 `native-controls-consistency.test.ts`。
- **禁止虚拟「默认」选项与花哨默认表情**：前端设置/下拉/表单控件严禁把后端 `undefined` 或继承回退照搬为虚拟的「默认 / 跟随默认 / Agent 默认」选项或硬造「通用/默认」继承层，一律直接预选并展示真实具体生效值；机器人与飞书替身出站确认表情默认保持专业克制（固定单个 `OnIt`），不得默认随机发送花哨表情。
- **配置表单必填与校验定位铁律**：全站所有配置面板与弹窗必须遵守——(1) 任何必填项必须直接外露在主表单可见区，严禁收进默认折叠的高级区块，且统一使用 `<RequiredMark />` 标注 `*`；(2) 收入折叠区（`SettingsDisclosureSection`）的配置项必须全部自带真实可生效的默认推荐具体值，不展开折叠区即可 100% 通过校验保存；(3) 严禁因缺必填项把「保存」按钮哑巴 `disabled` 让人无从下手，点击保存/提交触发校验失败时，必须自动切换对应 Tab/步骤、展开所在区块，调用 `focusInvalidField()` 平滑滚动定位、红色边框/内联报错高亮并自动聚焦首个缺项输入框。
- **验证改动**：跑 `pnpm lint`、`pnpm typecheck` 与相关 `vitest`；需端到端验证时 `pnpm build` 后用 `node apps/server/dist/cli.js dev up` / `dev down` 隔离沙箱。
- **界面验证**：网页验收仅用 `ego-browser`（先运行 `ego-browser skill`，复用单一 `spaceId`），不可用时停止报错，禁回退无头浏览器。
- **发包**：日常不发包；用户要求时使用 `scripts/release-version.mjs`。
