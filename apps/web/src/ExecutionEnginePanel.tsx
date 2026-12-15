import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  Download,
  FileCode2,
  PackageCheck,
  Plug,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Zap
} from 'lucide-react';
import {
  api,
  type Agent,
  type ExecutionEngineId,
  type ExecutionEngineOverview,
  type HerdrCliSupportInfo
} from './api';
import { AgentIcon } from './AgentIcon';
import { Disclosure } from './Disclosure';
import {
  formatDisplayHerdrPath,
  formatHerdrBinarySourceLabel,
  formatHerdrInstallPhaseLabel,
  useHerdrAutoInstall
} from './herder-install';
import { HoverTooltip } from './HoverTooltip';
import { Spinner } from './Loaders';
import { useBi } from './i18n';

export interface ExecutionEnginePanelProps {
  /** Optional static snapshot for tests or SSR rendering. */
  initialOverview?: ExecutionEngineOverview;
  agents?: Agent[];
  /** 嵌入垂直平铺设置页时关闭独立滚动容器，由外层统一滚动。 */
  flat?: boolean;
}

export function ExecutionEnginePanel({ initialOverview, agents: propAgents, flat = false }: ExecutionEnginePanelProps) {
  const L = useBi();
  const qc = useQueryClient();

  const overviewQuery = useQuery({
    queryKey: ['execution-engines'],
    queryFn: () => api.executionEngines(false),
    initialData: initialOverview,
    refetchOnWindowFocus: false,
    staleTime: 15_000
  });

  const agentsQuery = useQuery({
    queryKey: ['agents-admin'],
    queryFn: () => api.agents(true),
    initialData: propAgents,
    enabled: !propAgents,
    refetchOnWindowFocus: false
  });

  const overview = overviewQuery.data;
  const agents = useMemo(() => {
    const list = propAgents ?? agentsQuery.data ?? [];
    return [...list].filter(a => !a.disabled).sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
  }, [propAgents, agentsQuery.data]);

  const [binaryPath, setBinaryPath] = useState(overview?.settings.herder.binaryPath ?? 'herdr');
  const [sessionName, setSessionName] = useState(overview?.settings.herder.sessionName ?? '');
  const [socketPath, setSocketPath] = useState(overview?.settings.herder.socketPath ?? '');
  const [saveFeedback, setSaveFeedback] = useState<string>();
  const [updatingAgentId, setUpdatingAgentId] = useState<string>();
  const [manualInstallOpen, setManualInstallOpen] = useState(false);

  const herderInstall = useHerdrAutoInstall(overview?.herderStatus.installState);

  useEffect(() => {
    if (!overview) return;
    setBinaryPath(overview.settings.herder.binaryPath);
    setSessionName(overview.settings.herder.sessionName);
    setSocketPath(overview.settings.herder.socketPath);
  }, [overview?.settings.herder.binaryPath, overview?.settings.herder.sessionName, overview?.settings.herder.socketPath]);

  const saveSettings = useMutation({
    mutationFn: (patch: Parameters<typeof api.updateExecutionEngines>[0]) => api.updateExecutionEngines(patch),
    onSuccess: updated => {
      qc.setQueryData(['execution-engines'], updated);
      setSaveFeedback(L('已保存执行引擎配置', 'Execution engine settings saved'));
      window.setTimeout(() => setSaveFeedback(undefined), 2400);
    }
  });

  const reProbe = useMutation({
    mutationFn: () => api.probeHerder(),
    onSuccess: ({ herderStatus, supportedClis }) => {
      qc.setQueryData<ExecutionEngineOverview>(['execution-engines'], current =>
        current ? { ...current, herderStatus, supportedClis } : current
      );
    }
  });

  const updateAgentEngine = useMutation({
    mutationFn: async ({ agent, engine }: { agent: Agent; engine: ExecutionEngineId | '' }) => {
      setUpdatingAgentId(agent.id);
      const { engine: _oldEngine, ...rest } = agent;
      const payload = engine ? { ...rest, engine } : rest;
      return api.updateAgent(agent.id, payload);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agents-admin'] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
    },
    onSettled: () => setUpdatingAgentId(undefined)
  });

  const cliByAgentId = useMemo(() => {
    const map = new Map<string, HerdrCliSupportInfo>();
    for (const cli of overview?.supportedClis ?? []) {
      map.set(cli.agentId.toLowerCase(), cli);
      map.set(cli.herdrKind.toLowerCase(), cli);
      for (const cmd of cli.cliCommands) {
        const key = cmd.toLowerCase();
        if (!map.has(key)) map.set(key, cli);
      }
    }
    return map;
  }, [overview?.supportedClis]);

  const adapterByAgentId = useMemo(() => {
    const map = new Map<string, { id: string; displayName: string }>();
    for (const adapter of overview?.transcriptAdapters ?? []) {
      for (const id of adapter.agentIds) {
        map.set(id.toLowerCase(), adapter);
      }
    }
    return map;
  }, [overview?.transcriptAdapters]);

  const defaultEngine = overview?.settings.defaultEngine ?? 'acpx';
  const herderStatus = overview?.herderStatus;
  const herderSettings = overview?.settings.herder;
  const installedCliCount = (overview?.supportedClis ?? []).filter(c => c.installed).length;
  const totalCliCount = overview?.supportedClis.length ?? 25;
  const isolationMode: 'shared' | 'isolated' = sessionName.trim() ? 'isolated' : 'shared';

  const herderConfigDirty = Boolean(
    herderSettings && (
      binaryPath.trim() !== herderSettings.binaryPath
      || sessionName.trim() !== herderSettings.sessionName
      || socketPath.trim() !== herderSettings.socketPath
    )
  );

  if (overviewQuery.isPending && !overview) {
    return (
      <div className={flat ? 'flex items-center justify-center rounded-2xl border border-zinc-200 bg-white p-8 text-[13px] text-zinc-500' : 'flex flex-1 items-center justify-center p-8 text-[13px] text-zinc-500'}>
        <Spinner size={15} className="mr-2 text-zinc-400"/>
        <span>{L('正在加载执行引擎配置…', 'Loading execution engine settings…')}</span>
      </div>
    );
  }

  return (
    <div
      data-testid="execution-engine-panel"
      className={flat ? 'space-y-4' : 'min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-5'}
    >
      <div className={flat ? 'space-y-4' : 'mx-auto max-w-3xl space-y-4'}>
        {/* 1. 全局默认执行引擎 */}
        <section className="overflow-hidden rounded-2xl border border-zinc-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-4 py-3">
            <div className="min-w-0">
              <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-zinc-900">
                <Cpu size={14} className="shrink-0 text-accent"/>
                <span>{L('全局默认执行引擎', 'Default Execution Engine')}</span>
              </h3>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                {L(
                  '三级继承：新建会话选择 → Agent 级覆写 → 全局默认；会话创建后引擎即锁定落库，互不干扰。',
                  '3-level inheritance: per-session choice → per-Agent override → global default. Locked once a session is created.'
                )}
              </p>
            </div>
            {saveFeedback && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                <Check size={11}/>
                {saveFeedback}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
            {/* ACPX Card */}
            <button
              type="button"
              data-testid="engine-card-acpx"
              data-selected={defaultEngine === 'acpx' ? 'true' : 'false'}
              disabled={saveSettings.isPending}
              onClick={() => {
                if (defaultEngine !== 'acpx') saveSettings.mutate({ defaultEngine: 'acpx' });
              }}
              className={`ui-press flex flex-col rounded-xl border p-3.5 text-left transition-colors ${
                defaultEngine === 'acpx'
                  ? 'border-sky-300 bg-sky-50/70 ring-1 ring-sky-200/80'
                  : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-sky-100 text-sky-700">
                    <Zap size={14}/>
                  </span>
                  <div>
                    <div className="text-[13px] font-semibold text-zinc-900">ACPX</div>
                    <div className="text-[11px] text-zinc-500">{L('全血 ACP 协议引擎', 'Full ACP Protocol')}</div>
                  </div>
                </div>
                {defaultEngine === 'acpx' && (
                  <span className="rounded-full bg-sky-600 px-2 py-0.5 text-[10.5px] font-medium text-white">
                    {L('当前默认', 'Default')}
                  </span>
                )}
              </div>
              <p className="mt-2.5 text-[12px] leading-5 text-zinc-600">
                {L(
                  '原生结构化思考流、精细工具卡片、事前正则权限风控、动态模型列表与运行中热切模型。',
                  'Native thinking stream, structured tool cards, pre-tool regex risk policy, dynamic models, and live model switching.'
                )}
              </p>
              <div className="mt-3 flex flex-wrap gap-1">
                <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10.5px] text-zinc-600">{L('结构化事件', 'Structured Events')}</span>
                <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10.5px] text-zinc-600">{L('运行中热切模型', 'Live Switch')}</span>
                <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10.5px] text-zinc-600">{L('事前风控拦截', 'Pre-Tool Gate')}</span>
              </div>
            </button>

            {/* Herdr Card */}
            <button
              type="button"
              data-testid="engine-card-herder"
              data-selected={defaultEngine === 'herder' ? 'true' : 'false'}
              disabled={saveSettings.isPending}
              onClick={() => {
                if (defaultEngine !== 'herder') saveSettings.mutate({ defaultEngine: 'herder' });
              }}
              className={`ui-press flex flex-col rounded-xl border p-3.5 text-left transition-colors ${
                defaultEngine === 'herder'
                  ? 'border-emerald-300 bg-emerald-50/70 ring-1 ring-emerald-200/80'
                  : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-emerald-100 text-emerald-700">
                    <TerminalIcon size={14}/>
                  </span>
                  <div>
                    <div className="text-[13px] font-semibold text-zinc-900">Herdr (Direct CLI)</div>
                    <div className="text-[11px] text-zinc-500">{L(`直驱 ${totalCliCount}+ 原生 CLI（含 Trae CLI）· PTY + JSONL 混合读面`, `Direct ${totalCliCount}+ Native CLIs (incl. Trae CLI) · PTY + JSONL Hybrid`)}</div>
                  </div>
                </div>
                {defaultEngine === 'herder' && (
                  <span className="rounded-full bg-emerald-600 px-2 py-0.5 text-[10.5px] font-medium text-white">
                    {L('当前默认', 'Default')}
                  </span>
                )}
              </div>
              <p className="mt-2.5 text-[12px] leading-5 text-zinc-600">
                {L(
                  '绕过 ACP 桥接层，直接托管原生与自定义 CLI，支持 Web 实时接管真实 Agent PTY，并由可插拔 JSONL 旁路无损还原主力 CLI 结构化过程。',
                  'Bypasses ACP bridges to host native and custom CLIs in persistent PTY panes with live Web terminal takeover and pluggable JSONL sidecars.'
                )}
              </p>
              <div className="mt-3 flex flex-wrap gap-1">
                <span className="rounded-md bg-emerald-100/80 px-1.5 py-0.5 text-[10.5px] text-emerald-800">{L('实时 PTY 直连', 'Live PTY Attach')}</span>
                <span className="rounded-md bg-emerald-100/80 px-1.5 py-0.5 text-[10.5px] text-emerald-800">{L(`${totalCliCount}+ 原生 CLI`, `${totalCliCount}+ Native CLIs`)}</span>
                <span className="rounded-md bg-amber-100/80 px-1.5 py-0.5 text-[10.5px] text-amber-800">{L('优雅展示降级', 'Graceful Degradation')}</span>
              </div>
            </button>
          </div>
        </section>

        {/* 2. Herdr 连接状态探测与安装指引 */}
        <section className="overflow-hidden rounded-2xl border border-zinc-200 bg-white" data-testid="herder-status-section">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-4 py-3">
            <div className="min-w-0">
              <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-zinc-900">
                <Plug size={14} className="shrink-0 text-accent"/>
                <span>{L('Herdr 运行时状态与 Socket 配置', 'Herdr Runtime Status & Socket')}</span>
              </h3>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                {L(
                  '对接开源项目 herdrdev/herdr 本地 Unix Socket NDJSON API，默认共享本机 ~/.config/herdr/herdr.sock 方便本地终端旁观与接管。',
                  'Connects to herdrdev/herdr local Unix Socket NDJSON API. Shares ~/.config/herdr/herdr.sock by default for local terminal observation.'
                )}
              </p>
            </div>
            <HoverTooltip content={L('重新探测 herdr 二进制、Socket 连通性与已安装的原生 CLI', 'Re-probe herdr binary, socket connectivity, and installed native CLIs')}>
              <button
                type="button"
                data-testid="herder-reprobe-btn"
                disabled={reProbe.isPending}
                onClick={() => reProbe.mutate()}
                className="ui-press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 sm:h-8 sm:px-2.5 sm:text-[12px]"
              >
                <RefreshCw size={12} className={reProbe.isPending ? 'animate-spin' : ''}/>
                <span>{reProbe.isPending ? L('探测中…', 'Probing…') : L('重新探测', 'Re-probe')}</span>
              </button>
            </HoverTooltip>
          </div>

          <div className="space-y-3.5 p-4">
            {/* Live Health Status Banner */}
            <div
              data-testid="herder-health-banner"
              className={`rounded-xl border px-3.5 py-3 text-[12px] ${
                herderStatus?.reachable
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                  : herderStatus?.binaryFound
                    ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                    : 'border-zinc-200 bg-zinc-50 text-zinc-700'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${
                    herderStatus?.reachable ? 'bg-emerald-500' : herderStatus?.binaryFound ? 'bg-amber-500' : 'bg-zinc-400'
                  }`}/>
                  <span className="font-semibold">
                    {herderStatus?.reachable
                      ? L(`Herdr 已连接（v${herderStatus.serverVersion ?? '0.9.5'}）`, `Herdr Connected (v${herderStatus.serverVersion ?? '0.9.5'})`)
                      : herderStatus?.binaryFound
                        ? L(`已检测到 herdr CLI，但 Socket 未活跃`, `herdr CLI detected, socket not active yet`)
                        : L('尚未检测到 herdr CLI', 'herdr CLI not installed yet')}
                  </span>
                  <span className="rounded-full border border-zinc-200/80 bg-white/80 px-2 py-px text-[11px] font-medium text-zinc-600">
                    {herderStatus?.isolationMode === 'custom'
                      ? L('自定义 Socket', 'Custom Socket')
                      : herderStatus?.isolationMode === 'isolated'
                        ? L(`独立会话：${herderStatus.sessionName}`, `Isolated: ${herderStatus.sessionName}`)
                        : L('共享默认会话', 'Shared Default Socket')}
                  </span>
                  {herderStatus?.binaryFound && herderStatus.binarySource !== 'none' && (
                    <HoverTooltip content={herderStatus.resolvedBinaryPath ?? herderStatus.managedBinaryPath}>
                      <span
                        data-testid="herder-binary-source-badge"
                        data-source={herderStatus.binarySource}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-px text-[11px] font-medium ${
                          herderStatus.binarySource === 'managed'
                            ? 'border-emerald-300/90 bg-emerald-100/80 text-emerald-800'
                            : 'border-zinc-200/80 bg-white/80 text-zinc-700'
                        }`}
                      >
                        {herderStatus.binarySource === 'managed' && <PackageCheck size={11} className="shrink-0"/>}
                        <span>{formatHerdrBinarySourceLabel(herderStatus, L)}</span>
                      </span>
                    </HoverTooltip>
                  )}
                  {herderStatus?.reachable && herderStatus.activeAgentCount !== undefined && (
                    <span className="text-[11.5px] opacity-80">
                      {L(`活跃 Agent Pane：${herderStatus.activeAgentCount}`, `Active Agent Panes: ${herderStatus.activeAgentCount}`)}
                    </span>
                  )}
                </div>

                {herderStatus?.binaryFound && herderStatus.canAutoInstall && (
                  <HoverTooltip content={L('检查官方最新版本并原子更新 AgentDock 托管路径下的 herdr 二进制', 'Check latest official release and atomically update the AgentDock-managed herdr binary')}>
                    <button
                      type="button"
                      data-testid="herder-reinstall-btn"
                      disabled={herderInstall.isInstalling}
                      onClick={() => herderInstall.install({
                        force: true,
                        startDaemon: herderSettings?.autoStartServer ?? true
                      })}
                      className="ui-press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white/90 px-3 text-[12px] font-medium text-zinc-700 hover:bg-white disabled:opacity-50 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
                    >
                      {herderInstall.isInstalling
                        ? <Spinner size={11} className="text-emerald-600"/>
                        : <Download size={11} className="shrink-0"/>}
                      <span>{herderInstall.isInstalling ? L('更新中…', 'Updating…') : L('重新安装 / 检查更新', 'Reinstall / Check Update')}</span>
                    </button>
                  </HoverTooltip>
                )}
              </div>

              <div className="mt-1.5 space-y-0.5 break-all font-mono text-[11.5px] opacity-80">
                {herderStatus?.binaryFound && (herderStatus.resolvedBinaryPath || herderStatus.binaryVersion) && (
                  <div>
                    Binary: {herderStatus.resolvedBinaryPath ?? herderStatus.binaryPath}
                    {herderStatus.binaryVersion ? ` (${herderStatus.binaryVersion})` : ''}
                  </div>
                )}
                <div>Socket: {herderStatus?.socketPath ?? '~/.config/herdr/herdr.sock'}</div>
              </div>

              {/* One-Click Auto-Install Primary Card when herdr is missing */}
              {!herderStatus?.binaryFound && !herderStatus?.reachable && (
                <div className="mt-2.5 rounded-xl border border-zinc-200/90 bg-white p-3">
                  {herderStatus?.canAutoInstall !== false ? (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-semibold text-zinc-900">
                          {L('一键自动安装 Herdr（推荐）', 'Auto-Install Herdr (Recommended)')}
                        </div>
                        <p className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
                          {L(
                            `从 herdr.dev 官方发布源下载并校验 SHA-256，原子安装至托管路径 ${formatDisplayHerdrPath(herderStatus?.managedBinaryPath)}，无需 sudo 且不修改系统 PATH。`,
                            `Downloads the official binary with SHA-256 verification and installs atomically to ${formatDisplayHerdrPath(herderStatus?.managedBinaryPath)}. No sudo, no PATH changes.`
                          )}
                        </p>
                      </div>
                      <button
                        type="button"
                        data-testid="herder-auto-install-btn"
                        disabled={herderInstall.isInstalling}
                        onClick={() => herderInstall.install({
                          force: false,
                          startDaemon: herderSettings?.autoStartServer ?? true
                        })}
                        className="ui-press inline-flex h-11 w-full shrink-0 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-[13px] font-medium text-white shadow-sm hover:bg-emerald-700 disabled:cursor-wait disabled:opacity-65 sm:h-9 sm:w-auto sm:text-[12.5px]"
                      >
                        {herderInstall.isInstalling
                          ? <Spinner size={13} className="text-white"/>
                          : <Download size={13} className="shrink-0"/>}
                        <span>
                          {herderInstall.isInstalling
                            ? L('正在安装 Herdr…', 'Installing Herdr…')
                            : herderInstall.errorMessage
                              ? L('重试自动安装 Herdr', 'Retry Auto-Install Herdr')
                              : L('一键自动安装 Herdr', 'Auto-Install Herdr')}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <div
                      data-testid="herder-auto-install-unsupported"
                      className="flex items-start gap-2 text-[12px] text-amber-800"
                    >
                      <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600"/>
                      <div className="min-w-0 leading-5">
                        <div className="font-medium text-amber-900">
                          {L('当前平台暂不支持一键自动安装', 'Automatic installation is not available on this platform')}
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-amber-800/90">
                          {herderStatus.autoInstallReason ?? L(
                            '请使用下方手动安装命令或前往 https://herdr.dev/docs/install/ 下载对应平台二进制。',
                            'Use the manual install commands below or download the binary from https://herdr.dev/docs/install/.'
                          )}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Live Installation Progress */}
              {herderInstall.isInstalling && (
                <div
                  data-testid="herder-install-progress"
                  className="mt-2.5 rounded-lg border border-emerald-200 bg-white px-3 py-2.5 text-[11.5px] text-zinc-700"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-emerald-800">
                      <Spinner size={12} className="shrink-0 text-emerald-600"/>
                      <span className="truncate">{formatHerdrInstallPhaseLabel(herderInstall.liveInstallState, L)}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-emerald-700">
                      {Math.max(5, Math.min(100, herderInstall.liveInstallState?.progress ?? 10))}%
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80">
                    <div
                      className="h-full w-full origin-left rounded-full bg-emerald-600 transition-transform duration-200"
                      style={{
                        transform: `scaleX(${Math.max(0.05, Math.min(1, (herderInstall.liveInstallState?.progress ?? 10) / 100))})`
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Install Success Feedback */}
              {!herderInstall.isInstalling && herderInstall.justInstalledVersion && (
                <div
                  data-testid="herder-install-success"
                  className="mt-2.5 flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-white/95 px-2.5 py-2 text-[11.5px] font-medium text-emerald-800"
                >
                  <Check size={13} className="shrink-0 text-emerald-600"/>
                  <span>
                    {L(
                      `Herdr（${herderInstall.justInstalledVersion}）已自动安装并刷新连接状态。`,
                      `Herdr (${herderInstall.justInstalledVersion}) installed automatically and status refreshed.`
                    )}
                  </span>
                </div>
              )}

              {/* Install Error Alert */}
              {!herderInstall.isInstalling && herderInstall.errorMessage && (
                <div
                  data-testid="herder-install-error"
                  className="mt-2.5 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-[11.5px] text-red-700"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-1.5">
                    <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                    <span className="break-words">{herderInstall.errorMessage}</span>
                  </div>
                  {herderStatus?.canAutoInstall !== false && (
                    <button
                      type="button"
                      onClick={() => herderInstall.install({
                        force: Boolean(herderStatus?.binaryFound),
                        startDaemon: herderSettings?.autoStartServer ?? true
                      })}
                      className="ui-press h-9 shrink-0 rounded-md border border-red-200 bg-white px-3 text-[12px] font-medium text-red-700 hover:bg-red-50 sm:h-auto sm:px-2 sm:py-0.5 sm:text-[11px]"
                    >
                      {L('重试', 'Retry')}
                    </button>
                  )}
                </div>
              )}

              {/* Collapsible Manual Install / Start Commands */}
              {!herderStatus?.reachable && (
                <div className="mt-2.5">
                  <button
                    type="button"
                    data-testid="herder-manual-install-toggle"
                    onClick={() => setManualInstallOpen(open => !open)}
                    className="inline-flex min-h-[44px] items-center gap-1 text-[12px] font-medium text-zinc-600 hover:text-zinc-900 sm:min-h-0 sm:text-[11.5px]"
                  >
                    <ChevronDown
                      size={12}
                      className={`shrink-0 transition-transform duration-150 ${
                        manualInstallOpen || herderStatus?.canAutoInstall === false ? 'rotate-180' : ''
                      }`}
                    />
                    <span>
                      {herderStatus?.binaryFound
                        ? L('查看手动启动 herdr server 命令', 'Show manual herdr server command')
                        : L('手动安装命令（Homebrew / Shell / CLI）', 'Manual install commands (Homebrew / Shell / CLI)')}
                    </span>
                  </button>
                  <Disclosure open={manualInstallOpen || herderStatus?.canAutoInstall === false}>
                    <div className="mt-1.5 rounded-lg border border-zinc-200/80 bg-white/90 px-2.5 py-2 text-[11.5px] text-zinc-600">
                      <div className="font-medium text-zinc-800">
                        {herderStatus?.binaryFound
                          ? L('后台服务未活跃时，创建 Herdr 会话将自动拉起，或手动执行：', 'Auto-start launches herdr server on demand, or run manually:')
                          : L('快速安装与启动指引：', 'Quick Install & Start:')}
                      </div>
                      <div className="mt-1 space-y-0.5 break-all font-mono text-[11px] text-zinc-700">
                        {!herderStatus?.binaryFound && (
                          <>
                            <div>agent-dock herder install</div>
                            <div>brew install herdr</div>
                            <div>curl -fsSL https://herdr.dev/install.sh | sh</div>
                          </>
                        )}
                        <div>{herderStatus?.resolvedBinaryPath ? `${herderStatus.resolvedBinaryPath} server` : 'herdr server'}</div>
                      </div>
                    </div>
                  </Disclosure>
                </div>
              )}
            </div>

            {/* Socket & Isolation Controls */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[12px] font-medium text-zinc-700">
                  {L('Herdr 会话模式（Socket 隔离）', 'Herdr Session Mode (Socket Isolation)')}
                </label>
                <div className="mt-1.5 flex gap-1.5">
                  <button
                    type="button"
                    data-testid="herder-mode-shared"
                    onClick={() => setSessionName('')}
                    className={`ui-press min-h-[44px] flex-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors sm:min-h-0 sm:text-[12px] ${
                      isolationMode === 'shared'
                        ? 'border-zinc-900 bg-zinc-900 text-white'
                        : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
                    }`}
                  >
                    {L('共享默认会话', 'Shared Default')}
                  </button>
                  <button
                    type="button"
                    data-testid="herder-mode-isolated"
                    onClick={() => { if (!sessionName.trim()) setSessionName('agentdock'); }}
                    className={`ui-press min-h-[44px] flex-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors sm:min-h-0 sm:text-[12px] ${
                      isolationMode === 'isolated'
                        ? 'border-zinc-900 bg-zinc-900 text-white'
                        : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
                    }`}
                  >
                    {L('命名会话隔离', 'Named Session')}
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-zinc-400">
                  {isolationMode === 'shared'
                    ? L('连接默认 ~/.config/herdr/herdr.sock，本地运行 herdr 即可随时旁观或接管。', 'Uses default ~/.config/herdr/herdr.sock so you can observe/takeover locally.')
                    : L('通过 --session 使用独立 Socket，与你日常终端里的 Herdr 窗口互不干扰。', 'Uses an isolated --session socket separate from your personal Herdr window.')}
                </p>
              </div>

              <div>
                <label htmlFor="herder-session-name" className="block text-[12px] font-medium text-zinc-700">
                  {L('自定义 herdrSession（留空即共享默认）', 'Custom herdrSession (empty = shared default)')}
                </label>
                <input
                  id="herder-session-name"
                  type="text"
                  value={sessionName}
                  onChange={e => setSessionName(e.target.value)}
                  placeholder={L('留空共享默认，或填如 agentdock', 'Empty for shared default, or e.g. agentdock')}
                  spellCheck={false}
                  className="ui-field mt-1.5 h-11 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-800 placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
                />
              </div>

              <div>
                <label htmlFor="herder-binary-path" className="block text-[12px] font-medium text-zinc-700">
                  {L('herdr 可执行路径', 'herdr Binary Path')}
                </label>
                <input
                  id="herder-binary-path"
                  type="text"
                  value={binaryPath}
                  onChange={e => setBinaryPath(e.target.value)}
                  placeholder="herdr"
                  spellCheck={false}
                  className="ui-field mt-1.5 h-11 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-800 placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
                />
              </div>

              <div>
                <label htmlFor="herder-socket-path" className="block text-[12px] font-medium text-zinc-700">
                  {L('自定义 Socket 路径（可选）', 'Custom Socket Path (Optional)')}
                </label>
                <input
                  id="herder-socket-path"
                  type="text"
                  value={socketPath}
                  onChange={e => setSocketPath(e.target.value)}
                  placeholder="~/.config/herdr/herdr.sock"
                  spellCheck={false}
                  className="ui-field mt-1.5 h-11 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-800 placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
                />
              </div>
            </div>

            {herderConfigDirty && (
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saveSettings.isPending}
                  onClick={() => saveSettings.mutate({
                    herder: {
                      binaryPath: binaryPath.trim() || 'herdr',
                      sessionName: sessionName.trim(),
                      socketPath: socketPath.trim()
                    }
                  })}
                  className="ui-press h-11 w-full rounded-lg bg-zinc-900 px-3.5 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 sm:h-8 sm:w-auto sm:px-3 sm:text-[12px]"
                >
                  {saveSettings.isPending ? L('保存中…', 'Saving…') : L('保存 Socket 配置', 'Save Socket Settings')}
                </button>
              </div>
            )}

            {/* Toggle rows: Transcript Sidecar + Auto-Start */}
            <div className="divide-y divide-zinc-100 rounded-xl border border-zinc-200/80 bg-zinc-50/50">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-zinc-900">
                    <FileCode2 size={13} className="shrink-0 text-emerald-600"/>
                    <span>{L('多 Agent 结构化 JSONL 转录旁路（混合读面）', 'Multi-Agent JSONL Transcript Sidecar (Hybrid Read Plane)')}</span>
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-zinc-500">
                    {L(
                      '自动旁路解析 Claude Code、Codex、Antigravity (agy)、Cursor、Trae CLI、OMP、Pi、Grok、Kimi、Qwen、Copilot、Droid、Qoder、Gemini、OpenCode 等本地 JSONL 日志以恢复思考流、工具卡片与精确 Token 统计；其余 CLI 自动无缝回落到通用 Herdr PTY 读面。',
                      'Automatically tails local JSONL transcripts for Claude Code, Codex, Antigravity (agy), Cursor, Trae CLI, OMP, Pi, Grok, Kimi, Qwen, Copilot, Droid, Qoder, Gemini, OpenCode, and more to restore thinking, tool cards, and usage; all other CLIs fall back to generic Herdr PTY.'
                    )}
                  </p>
                </div>
                <Switch
                  size="small"
                  checked={herderSettings?.enableTranscriptSidecar ?? true}
                  disabled={saveSettings.isPending}
                  aria-label={L('切换多 Agent JSONL 转录旁路', 'Toggle JSONL transcript sidecar')}
                  onChange={checked => saveSettings.mutate({ herder: { enableTranscriptSidecar: checked } })}
                />
              </div>

              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-900">
                    {L('自动拉起后台 herdr server', 'Auto-start background herdr server')}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-zinc-500">
                    {L(
                      '创建 Herdr 会话时若本地 Socket 尚未启动，自动在后台拉起无头 herdr server。',
                      'Automatically launches headless herdr server in background if the socket is not yet running.'
                    )}
                  </p>
                </div>
                <Switch
                  size="small"
                  checked={herderSettings?.autoStartServer ?? true}
                  disabled={saveSettings.isPending}
                  aria-label={L('切换自动拉起 herdr server', 'Toggle auto-start herdr server')}
                  onChange={checked => saveSettings.mutate({ herder: { autoStartServer: checked } })}
                />
              </div>
            </div>

            {/* Built-in JSONL Sidecar Adapters & CLI Coverage Summary */}
            <div className="rounded-xl border border-zinc-200/80 bg-white px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <span className="font-medium text-zinc-800">
                  {L(`已注册结构化旁路适配器（${overview?.transcriptAdapters.length ?? 15} 个）`, `Registered Transcript Sidecar Adapters (${overview?.transcriptAdapters.length ?? 15})`)}
                </span>
                <span className="text-[11.5px] text-zinc-500">
                  {L(`本机已发现 ${installedCliCount} / ${totalCliCount} 个支持 CLI`, `${installedCliCount} / ${totalCliCount} supported CLIs detected locally`)}
                </span>
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {(overview?.transcriptAdapters ?? []).map(adapter => (
                  <span
                    key={adapter.id}
                    className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800"
                  >
                    <Check size={10} className="shrink-0"/>
                    <span>{adapter.displayName}</span>
                  </span>
                ))}
                <span className="inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] text-zinc-600">
                  {L('+ 其余所有 Herdr / 自定义 CLI → 通用 PTY + 实时终端', '+ All other Herdr / Custom CLIs → Generic PTY + Live Terminal')}
                </span>
              </div>
            </div>

            {/* Security / Risk Policy Degradation Disclosure */}
            <div className="flex items-start gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-[12px] text-amber-900">
              <ShieldAlert size={14} className="mt-0.5 shrink-0 text-amber-600"/>
              <div className="min-w-0 leading-5">
                <span className="font-semibold">{L('权限与风控降级说明：', 'Permission & Risk Policy Note: ')}</span>
                {L(
                  'Herdr 模式直接运行原生 CLI，不支持 ACP 协议级工具调用前正则拦截（ToolRiskPolicy）。当原生 CLI 弹出常见确认（目录信任、版本更新、简单操作确认）时，时间线与飞书会直接给出极简语义确认卡片；遇到登录或复杂终端交互时，桌面端才自动展开右侧实时终端供你直接接管。',
                  'Herdr runs native CLIs directly and does not support ACP pre-tool regex interception (ToolRiskPolicy). Common prompts (workspace trust, CLI updates, simple confirmations) appear as clean semantic cards in the timeline and Lark, while login or complex TUI prompts automatically open Live Terminal on desktop.'
                )}
              </div>
            </div>
          </div>
        </section>

        {/* 3. 按 Agent 覆写执行引擎 */}
        <section className="overflow-hidden rounded-2xl border border-zinc-200 bg-white" data-testid="agent-engine-overrides">
          <div className="border-b border-zinc-100 px-4 py-3">
            <h3 className="text-[13.5px] font-semibold text-zinc-900">
              {L('按 Agent 覆写执行引擎', 'Per-Agent Engine Overrides')}
            </h3>
            <p className="mt-0.5 text-[12px] text-zinc-500">
              {L(
                '可单独将特定 Agent（如 Claude Code、Codex、Trae CLI、Antigravity）设为 Herdr，其余继续保留 ACPX。',
                'Override specific Agents (e.g. Claude Code, Codex, Trae CLI, Antigravity) to Herdr while keeping others on ACPX.'
              )}
            </p>
          </div>
          <div className="divide-y divide-zinc-100">
            {agents.length === 0 ? (
              <div className="px-4 py-6 text-center text-[12px] text-zinc-400">
                {L('暂无已启用的 Agent', 'No enabled Agents available')}
              </div>
            ) : agents.map(agent => {
              const cliInfo = cliByAgentId.get(agent.id.toLowerCase()) ?? cliByAgentId.get(agent.command.toLowerCase());
              const adapterInfo = cliInfo?.hasTranscriptSidecar
                ? { displayName: cliInfo.transcriptAdapterName ?? 'JSONL' }
                : adapterByAgentId.get(agent.id.toLowerCase());
              const currentOverride = agent.engine ?? '';
              const effectiveEngine = currentOverride || defaultEngine;
              const isBusy = updatingAgentId === agent.id;
              return (
                <div key={agent.id} className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AgentIcon agentId={agent.id} agentName={agent.name} size={18}/>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-zinc-900">{agent.name}</span>
                        <span className="font-mono text-[11px] text-zinc-400">{agent.id}</span>
                        {cliInfo?.launchMode === 'pane-shell' && (
                          <span className="rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[10px] font-medium text-sky-700">
                            {L('Herdr PTY 托管', 'Herdr PTY Hosted')}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                        <span>
                          {L('当前生效：', 'Active: ')}
                          <strong className="font-medium text-zinc-700">{effectiveEngine === 'herder' ? 'Herdr' : 'ACPX'}</strong>
                        </span>
                        <span className="text-zinc-300">·</span>
                        <span>
                          {adapterInfo
                            ? L(`Herdr 读面：${adapterInfo.displayName}`, `Herdr read: ${adapterInfo.displayName}`)
                            : L('Herdr 读面：通用 PTY + 实时终端', 'Herdr read: Generic PTY + Live Terminal')}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="flex w-full shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 sm:w-auto">
                    {([
                      { value: '', label: L('跟随全局', 'Default') },
                      { value: 'acpx', label: 'ACPX' },
                      { value: 'herder', label: 'Herdr' }
                    ] as const).map(opt => {
                      const selected = currentOverride === opt.value;
                      return (
                        <button
                          key={opt.value || 'inherit'}
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            if (!selected) updateAgentEngine.mutate({ agent, engine: opt.value });
                          }}
                          className={`ui-press min-h-[40px] flex-1 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:flex-none sm:px-2 sm:py-1 sm:text-[11.5px] ${
                            selected
                              ? 'bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200'
                              : 'text-zinc-500 hover:text-zinc-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {saveSettings.error && (
          <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[12px] text-red-700">
            <AlertTriangle size={14} className="shrink-0"/>
            <span>{saveSettings.error instanceof Error ? saveSettings.error.message : String(saveSettings.error)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
