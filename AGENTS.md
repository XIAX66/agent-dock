# AgentDock Agent 指南

- **禁止动正式 daemon**：禁止 `agent-dock restart|stop|update`、`npm install -g @agent-dock/cli` 或 kill 正式 4310 daemon（仅用户明确要求时设 `AGENTDOCK_ALLOW_SELF_RESTART=1`）。
- **禁止浏览器原生控件**：前端（`apps/web/src`）严禁使用原生 `<select>`、`<datalist>`、`<input type="date|time|datetime-local|month|week|color|range">` 及 `window.alert/confirm/prompt`；一律复用 `CustomSelect` / `CompactSelect` / `StewardSelect`、`antd`（`Select` / `DatePicker` / `TimePicker` / `ColorPicker` / `Slider` / `AutoComplete`）或项目确认弹窗，静态守卫见 `native-controls-consistency.test.ts`。
- **验证改动**：跑 `pnpm lint`、`pnpm typecheck` 与相关 `vitest`；需端到端验证时 `pnpm build` 后用 `node apps/server/dist/cli.js dev up` / `dev down` 隔离沙箱。
- **界面验证**：网页验收仅用 `ego-browser`（先运行 `ego-browser skill`，复用单一 `spaceId`），不可用时停止报错，禁回退无头浏览器。
- **发包**：日常不发包；用户要求时使用 `scripts/release-version.mjs`。
