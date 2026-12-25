#!/usr/bin/env node
import { AutostartService } from './daemon/autostart.js';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { configureNativeFallback } from '@agent-dock/agent-dock-storage';
import { buildGenUiL2Guide } from '@agent-dock/agent-dock-shared/genui';
import { createCliProgram, environmentFromCli, startupFlagSourcesFromCli, type CliOptions } from './cli-program.js';
import { packagedNativeFallback } from './native-compat.js';
import { startLocalServer } from './service.js';
import { runLarkSend, runLarkUpdate } from './lark/cli.js';
import { runLarkMessageListen, runLarkMessageRead, runLarkMessageSend } from './lark/message-cli.js';
import { runLarkWatchList, runLarkWatchTest } from './lark/watch/cli.js';
import {
  LarkAvatarCliError,
  runLarkAvatarChats, runLarkAvatarConfigSet, runLarkAvatarConfigShow, runLarkAvatarDiagnostics,
  runLarkAvatarDownloadImage,
  runLarkAvatarDraftCreate, runLarkAvatarDraftDiscard, runLarkAvatarDraftList, runLarkAvatarDraftSend,
  runLarkAvatarDraftUpdate, runLarkAvatarInboxCleanup, runLarkAvatarInboxList, runLarkAvatarListen,
  runLarkAvatarPoll, runLarkAvatarReaction, runLarkAvatarReactionRoute, runLarkAvatarSend, runLarkAvatarStatus
} from './lark-avatar/cli.js';
import {
  runBoardAskKitten, runBoardCardAdd, runBoardCardList, runBoardCardMove, runBoardCardRemove, runBoardCardUpdate,
  runBoardColumnAdd, runBoardColumnDelete, runBoardColumnList, runBoardColumnMove, runBoardColumnUpdate,
  runBoardCreate, runBoardDelete, runBoardExport, runBoardImport, runBoardList, runBoardShow, runBoardUpdate, runBoardUse
} from './boards/cli.js';
import {
  runNotifyChannelCommandSet, runNotifyChannelLarkSet, runNotifyConfigSet, runNotifyStatus,
  runNotifyTest, runNotifyWebhookAdd, runNotifyWebhookList, runNotifyWebhookRemove, runNotifyWebhookUpdate
} from './notifications/cli.js';
import {
  runThemeApply, runThemeCreate, runThemeDelete, runThemeExport, runThemeImportVsCode, runThemeList, runThemeReset
} from './themes/cli.js';
import { runHerderInstall, runHerderStatus } from './herder-cli.js';
import { runApiCommand } from './api-cli.js';
import {
  runNodeAdd, runNodeJoin, runNodeLeave, runNodeList, runNodePair, runNodeRemove, runNodeRevoke,
  runNodeStatus, runNodeTest, runNodeTokenCreate, runNodeTokenList, runNodeTokenRevoke
} from './nodes/cli.js';
import { acpxPassThroughArgs, runAcpx } from './acpx.js';
import { AgentGroupToolCliError, runGroupBots, runGroupMembers, runGroupMessage, runGroupMessages, runGroupPeers, runGroupReplyMode, runGroupSelf, runGroupSend, runGroupWait } from './lark/agent-tools-cli.js';
import { agentDockGroupToolsCommand } from './lark/agent-tools.js';
import { daemonRestart, daemonStart, daemonStatus, daemonStop, type DaemonReadyInfo } from './daemon/command.js';
import { formatAccessUrls, formatDaemonCommandResult, formatDaemonStatus } from './daemon/command-format.js';
import { accessUrls } from './access-urls.js';
import { sleep } from './daemon/time.js';
import { DAEMON_DIR_ENV, daemonPaths, isDaemonChild, isDaemonRunning, readDaemonStatus, resolveDaemonDir } from './daemon/daemon.js';
import { installProcessLogRedirect, parseLogRotationConfig, RotatingLogWriter } from './daemon/log-rotation.js';
import {
  DESKTOP_CLI_COMMAND_ENV,
  DESKTOP_LOG_FILE_ENV,
  DESKTOP_POINTER_ENABLED_ENV,
  DESKTOP_SHIM_DIR_ENV,
  ensureProcessPathEntry,
  isDesktopRuntime,
  isElectronExecutable,
  materializeDesktopCliShim,
  prependPathEntries,
  publishDesktopRuntimeState,
  resolveDesktopDaemonDir,
  resolveDesktopShimDir,
  type DesktopCliBridgePaths
} from './desktop-bridge.js';
import { selfRestartBlockReason, targetDaemonDatabase, type SelfRestartAction } from './daemon/self-guard.js';
import { runUpdatePolicySet, runUpdatePolicyShow, runUpdateStatus } from './update-cli.js';
import { runNpmForAgentDockUpdate, updateAgentDock } from './update.js';
import { runSessionCancel, runSessionInterrupt, runSessionList, runSessionPeers, runSessionSend, runSessionShow, runSessionSuperagent, streamSessionExport, streamSessionShow } from './session-cli.js';
import { devDown, devEnv, devRun, devUp } from './dev-sandbox.js';
import { runPasswordClear, runPasswordSet, runPasswordStatus } from './password-cli.js';
import { webPasswordEnabled } from './web-password.js';
import { runScheduleAdd, runScheduleList, runSchedulePause, runScheduleRemove, runScheduleResume, runScheduleRun, runScheduleShow, runScheduleUpdate } from './schedule-cli.js';
import { runUsageBreakdown, runUsageQuota, runUsageSession, runUsageSummary } from './usage-cli.js';
import {
  runDraftCreate, runDraftDiscard, runDraftList, runDraftSend, runMainClear, runMainGet, runMainRestore, runMainSet,
  runNotify, runRoutingCwd, runRoutingResetBreaker, runRoutingShow, runTaskAdopt, runTaskAnswer, runTaskCancel, runTaskList, runTaskPlan,
  runTaskAppend, runTaskRelease, runTaskReopen, runTaskReport, runTaskReview, runTaskShow, runTaskStart, runTaskUpdate, runWatchAdd, runWatchControl,
  runWatchList, runWatchRemove, runWatchShow
} from './assistant/cli.js';
import {
  runMainHandoff, runMainHandoffCancel, runMainHandoffResend, runMainHandoffShow, runMainLineage,
  runMaintenanceConfig, runMaintenanceRun, runMaintenanceStatus, runNotesArchive, runNotesList, runNotesUnarchive
} from './assistant/lifecycle-cli.js';
import {
  runCaseClose, runCaseEvents, runCaseList, runCaseShow, runRouterDryRun, runRouterOpen, runRouterStatus,
  runSourceAdd, runSourceEnable, runSourceList, runSourceLogs, runSourceShow, runSourceTest, runSourceUpdate
} from './sources-router/cli.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
const interactiveOutput = () => Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb');

try { loadEnvFile(); } catch {}

async function serve(options: CliOptions, onReady?: (info?: DaemonReadyInfo) => void) {
  const entrypoint = fileURLToPath(import.meta.url);
  const { listeningDisabledSource, localOnlySource } = startupFlagSourcesFromCli(options, process.env);
  let effectiveEnv = environmentFromCli(options);
  const managedByDesktop = isDesktopRuntime(effectiveEnv) && !onReady;
  let desktopBridge: DesktopCliBridgePaths | undefined;
  if (managedByDesktop) {
    const databasePath = resolve(effectiveEnv.AGENTDOCK_DEFAULT_CWD ?? process.cwd(), effectiveEnv.AGENTDOCK_DATABASE_URL ?? './.agentdock/agentdock.db');
    const desktopDaemonDir = resolveDesktopDaemonDir(databasePath, effectiveEnv);
    const desktopShimDir = resolveDesktopShimDir(databasePath, effectiveEnv);
    const tsxLoader = entrypoint.endsWith('.ts') ? import.meta.resolve('tsx') : undefined;
    desktopBridge = materializeDesktopCliShim({
      shimDir: desktopShimDir,
      daemonDir: desktopDaemonDir,
      nodePath: process.execPath,
      cliPath: entrypoint,
      useElectronRunAsNode: isElectronExecutable(process.execPath),
      ...(tsxLoader ? { tsxLoader } : {}),
      env: effectiveEnv
    });
    process.env[DAEMON_DIR_ENV] = desktopBridge.daemonDir;
    ensureProcessPathEntry(desktopBridge.shimDir);
    effectiveEnv = {
      ...prependPathEntries(effectiveEnv, [desktopBridge.shimDir]),
      [DAEMON_DIR_ENV]: desktopBridge.daemonDir,
      [DESKTOP_SHIM_DIR_ENV]: desktopBridge.shimDir,
      [DESKTOP_CLI_COMMAND_ENV]: desktopBridge.boundCliCommand
    };
  }
  let logWriter: RotatingLogWriter | undefined;
  let restoreProcessLogs: (() => void) | undefined;
  if (isDaemonChild(effectiveEnv) && !managedByDesktop) {
    const daemonDir = effectiveEnv[DAEMON_DIR_ENV]?.trim() || resolveDaemonDir(effectiveEnv.AGENTDOCK_DEFAULT_CWD ?? process.cwd(), effectiveEnv.HOME);
    const rotationConfig = parseLogRotationConfig(effectiveEnv);
    logWriter = new RotatingLogWriter(daemonPaths(daemonDir).logFile, rotationConfig);
    restoreProcessLogs = installProcessLogRedirect(logWriter);
  }
  const groupToolsCommand = agentDockGroupToolsCommand(entrypoint, process.execPath, undefined, {
    env: effectiveEnv,
    ...(desktopBridge ? { shimCommand: desktopBridge.boundCliCommand } : {}),
    useElectronRunAsNode: isElectronExecutable(process.execPath)
  });
  let service: Awaited<ReturnType<typeof startLocalServer>>;
  try {
    service = await startLocalServer({
      env: effectiveEnv,
      groupToolsCommand,
      cliEntrypoint: entrypoint,
      ...(listeningDisabledSource ? { listeningDisabledSource } : {}),
      ...(localOnlySource ? { localOnlySource } : {}),
      ...(logWriter ? { loggerStream: logWriter } : {})
    });
  } catch (error) {
    if (logWriter) {
      await logWriter.flush().catch(() => undefined);
      restoreProcessLogs?.();
      await logWriter.close().catch(() => undefined);
    }
    throw error;
  }
  // 监听行不带凭证（这一行会进日志文件）；凭证只出现在下面分条的控制台块里。
  const bare = accessUrls({ host: service.config.host, port: service.config.port });
  process.stdout.write(`AgentDock UI and API listening on ${bare.map(entry => entry.url).join('  ')}\n`);
  const token = service.webAccess.enabled ? service.webAccess.adminToken : undefined;
  const urls = token ? accessUrls({ host: service.config.host, port: service.config.port, token }) : bare;
  // 绑定局域网时 127.0.0.1 不是唯一入口：本机还有 [::1]，同网络的其他设备要用
  // 局域网 IPv4/IPv6（且必须带凭证，它的源地址不是回环）。
  const webConsoleUrl = urls.find(entry => entry.kind === 'local')?.url;
  const accessLines = formatAccessUrls({ webAccessUrls: urls }, { interactive: interactiveOutput() });
  if (accessLines.length) process.stdout.write(`${accessLines.join('\n')}\n`);
  // 密码是可选的第二条入口：没设时提醒一句，用户换设备 / 链接过期时就不必来回找带凭证地址。
  if (token && !webPasswordEnabled()) process.stdout.write('提示：可运行 agent-dock password set 设置访问密码，之后在登录页输入密码也能进入控制台。\n');
  // 凭证链接只在启动时主动打印；此后可通过 `agent-dock status` / `restart` 输出里的
  // webConsoleUrl / webAccessUrls 随时取回（daemon state 文件按 0600 落盘）。
  const displayHost = service.config.host === '0.0.0.0' || service.config.host === '::' ? '127.0.0.1' : service.config.host;
  const address = `http://${displayHost.includes(':') ? `[${displayHost}]` : displayHost}:${service.config.port}`;
  let cleanupDesktopState: (() => void) | undefined;
  if (managedByDesktop && desktopBridge) {
    const published = publishDesktopRuntimeState({
      daemonDir: desktopBridge.daemonDir,
      cwd: service.config.defaultCwd,
      database: service.config.databaseUrl,
      host: service.config.host,
      port: service.config.port,
      address,
      ...(service.boundAddress ? { boundAddress: service.boundAddress } : {}),
      instanceId: service.instanceId,
      ...(webConsoleUrl ? { webConsoleUrl } : {}),
      webAccessUrls: urls,
      ...(effectiveEnv[DESKTOP_LOG_FILE_ENV]?.trim() ? { logFile: effectiveEnv[DESKTOP_LOG_FILE_ENV].trim() } : {}),
      pointerEnabled: effectiveEnv[DESKTOP_POINTER_ENABLED_ENV] !== '0',
      ...(effectiveEnv.HOME ? { home: effectiveEnv.HOME } : {})
    });
    cleanupDesktopState = published.cleanup;
    process.once('exit', cleanupDesktopState);
  }
  if (logWriter) await logWriter.flush();
  onReady?.({
    host: service.config.host,
    port: service.config.port,
    address,
    ...(service.boundAddress ? { boundAddress: service.boundAddress } : {}),
    instanceId: service.instanceId,
    ...(webConsoleUrl ? { webConsoleUrl } : {}),
    webAccessUrls: urls
  });
  let closing = false;
  let hardStop: NodeJS.Timeout | undefined;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (closing) {
      process.stderr.write(`Received ${signal} again; forcing exit.\n`);
      cleanupDesktopState?.();
      process.exit(130);
    }
    closing = true;
    process.stdout.write('Shutting down AgentDock… Press Ctrl-C again to force exit.\n');
    cleanupDesktopState?.();
    hardStop = setTimeout(() => {
      process.stderr.write('Shutdown exceeded 5 seconds; forcing exit.\n');
      process.exit(1);
    }, 5_000);
    try {
      await service.close();
      if (logWriter) {
        await logWriter.flush();
        restoreProcessLogs?.();
        await logWriter.close();
      }
      clearTimeout(hardStop);
      process.exit(0);
    } catch (error) {
      clearTimeout(hardStop);
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      if (logWriter) {
        await logWriter.flush().catch(() => undefined);
        restoreProcessLogs?.();
        await logWriter.close().catch(() => undefined);
      }
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Observe fatal errors without installing a recovery handler. Continuing
  // after an uncaught exception can leave the DB, PTY, and session queues in an
  // unknown state; Node must retain its default non-zero exit behavior so the
  // runner/daemon supervisor can start a clean process. Unhandled rejections
  // reach this monitor through Node's default `throw` mode as well.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    process.stderr.write(`Fatal ${origin}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  });
}

async function restartWithInstalledCli(entrypoint: string) {
  if (!existsSync(entrypoint)) throw new Error(`Updated AgentDock entrypoint was not found: ${entrypoint}. The service was not restarted.`);
  const previousPid = daemonStatus().pid;
  const child = spawn(process.execPath, [entrypoint, 'daemon', 'restart'], { stdio: 'inherit', env: process.env });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`AgentDock restart exited with code ${code ?? 'unknown'}.`)));
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = daemonStatus();
    if (status.running && status.ready && status.pid && status.pid !== previousPid) return;
    await sleep(200);
  }
  throw new Error('AgentDock was updated, but the restarted service did not become ready within 15 seconds. Run agent-dock status and inspect the daemon log.');
}

async function main() {
  // 老 glibc 机器上 better-sqlite3 随包的预编译产物加载不了（见 native-compat.ts）：先把随包兜底登记给
  // storage，默认加载失败时才用它重试。本机没有对应产物就什么都不做，行为与以前一致。
  configureNativeFallback(packagedNativeFallback());
  const acpxArgs = acpxPassThroughArgs(process.argv);
  if (acpxArgs) {
    process.exitCode = await runAcpx(acpxArgs);
    return;
  }
  // AgentDock 会话里的 Agent 重启/停止/升级自己所在的 daemon 会把自己杀掉：在动手前拦下，指向沙箱。
  const guardSelfRestart = (action: SelfRestartAction) => {
    const reason = selfRestartBlockReason(action, { env: process.env, targetDatabase: targetDaemonDatabase(resolveDaemonDir()), ownDatabase: process.env.agentdock_database });
    if (reason) throw new Error(reason);
  };
  const output = (result: unknown) => process.stdout.write(`${JSON.stringify({ ok: true, ...result as object })}\n`);
  const daemonServe: typeof serve = (options, onReady) => serve(options, onReady);
  const program = createCliProgram(packageJson.version, {
    serve,
    daemonStart: async options => {
      const result = await daemonStart(options, { serve: daemonServe });
      process.stdout.write(`${formatDaemonCommandResult(result, { interactive: interactiveOutput() })}\n`);
      if (!result.ok) process.exitCode = 1;
    },
    daemonStop: async () => {
      guardSelfRestart('stop');
      const result = await daemonStop();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
    },
    daemonRestart: async options => {
      guardSelfRestart('restart');
      const result = await daemonRestart(options, { serve: daemonServe });
      process.stdout.write(`${formatDaemonCommandResult(result, { interactive: interactiveOutput() })}\n`);
      if (!result.ok) process.exitCode = 1;
    },
    daemonStatus: options => {
      const status = daemonStatus();
      process.stdout.write(`${options.json ? JSON.stringify({ ok: true, action: 'status', ...status }) : formatDaemonStatus(status, { interactive: interactiveOutput() })}\n`);
    },
    autostart: async (action, options) => {
      const service = new AutostartService({ entrypoint: fileURLToPath(import.meta.url) });
      const status = action === 'enable' ? await service.enable() : action === 'disable' ? await service.disable() : service.status();
      if (options.json) { output({ action, ...status }); return; }
      process.stdout.write(`${!status.supported ? `不支持：${status.reason}` : status.enabled ? `开机自启：已开启\n${status.plistPath}` : '开机自启：未开启'}\n`);
    },
    update: async options => {
      guardSelfRestart('update');
      const targetDir = resolveDaemonDir();
      if (isDesktopRuntime(process.env) || (readDaemonStatus(targetDir)?.managedBy === 'desktop' && isDaemonRunning(targetDir))) {
        throw new Error('当前 AgentDock 服务由桌面客户端托管，请使用桌面客户端内置的「检查更新」升级。');
      }
      output(await updateAgentDock(packageJson.version, options, {
        packageName: packageJson.name,
        runNpm: runNpmForAgentDockUpdate,
        restart: restartWithInstalledCli
      }));
    },
    updateStatus: async options => { process.stdout.write(await runUpdateStatus(options)); },
    updatePolicyShow: async options => { process.stdout.write(await runUpdatePolicyShow(options)); },
    updatePolicySet: async options => { process.stdout.write(await runUpdatePolicySet(options)); },
    larkSend: async (markdown, options) => { output(await runLarkSend(markdown, options)); },
    larkUpdate: async (markdown, options) => { output(await runLarkUpdate(markdown, options)); },
    larkMessageSend: async (text, options) => { process.stdout.write(await runLarkMessageSend(text, options)); },
    larkMessageRead: async options => { process.stdout.write(await runLarkMessageRead(options)); },
    larkMessageListen: async options => { await runLarkMessageListen(options); },
    larkWatchList: async options => { process.stdout.write(await runLarkWatchList(options)); },
    larkWatchTest: async (ruleId, options) => { process.stdout.write(await runLarkWatchTest(ruleId, options)); },
    larkAvatarSend: async options => { process.stdout.write(await runLarkAvatarSend(options)); },
    larkAvatarDownloadImage: async options => { process.stdout.write(await runLarkAvatarDownloadImage(options)); },
    larkAvatarDiagnostics: async options => { process.stdout.write(await runLarkAvatarDiagnostics(options)); },
    larkAvatarReaction: async options => { process.stdout.write(await runLarkAvatarReaction(options)); },
    larkAvatarReactionRoute: async options => { process.stdout.write(await runLarkAvatarReactionRoute(options)); },
    larkAvatarStatus: async options => { process.stdout.write(await runLarkAvatarStatus(options)); },
    larkAvatarConfigShow: async options => { process.stdout.write(await runLarkAvatarConfigShow(options)); },
    larkAvatarConfigSet: async options => { process.stdout.write(await runLarkAvatarConfigSet(options)); },
    larkAvatarListen: async (enabled, options) => { process.stdout.write(await runLarkAvatarListen(enabled, options)); },
    larkAvatarChats: async options => { process.stdout.write(await runLarkAvatarChats(options)); },
    larkAvatarPoll: async options => { process.stdout.write(await runLarkAvatarPoll(options)); },
    larkAvatarInboxList: async options => { process.stdout.write(await runLarkAvatarInboxList(options)); },
    larkAvatarInboxCleanup: async options => { process.stdout.write(await runLarkAvatarInboxCleanup(options)); },
    larkAvatarDraftList: async options => { process.stdout.write(await runLarkAvatarDraftList(options)); },
    larkAvatarDraftCreate: async options => { process.stdout.write(await runLarkAvatarDraftCreate(options)); },
    larkAvatarDraftUpdate: async (id, options) => { process.stdout.write(await runLarkAvatarDraftUpdate(id, options)); },
    larkAvatarDraftSend: async (id, options) => { process.stdout.write(await runLarkAvatarDraftSend(id, options)); },
    larkAvatarDraftDiscard: async (id, options) => { process.stdout.write(await runLarkAvatarDraftDiscard(id, options)); },
    groupSelf: async () => { output(await runGroupSelf()); },
    groupPeers: async () => { output(await runGroupPeers()); },
    groupMembers: async () => { output(await runGroupMembers()); },
    groupBots: async () => { output(await runGroupBots()); },
    groupMessages: async options => { output(await runGroupMessages(options)); },
    groupMessage: async messageId => { output(await runGroupMessage(messageId)); },
    groupSend: async (content, options) => { output(await runGroupSend(content, options)); },
    groupWait: async options => { output(await runGroupWait(options)); },
    groupReplyMode: async mode => { output(await runGroupReplyMode(mode)); },
    sessionList: async options => { process.stdout.write(await runSessionList(options)); },
    // 默认走流式：转录可能百万行，不能先拼成一个字符串。--json 是显式导出，仍取完整一份。
    sessionShow: async (sessionId, options) => {
      if (options.json) { process.stdout.write(await runSessionShow(sessionId, options)); return; }
      await streamSessionShow(sessionId, options, chunk => { process.stdout.write(chunk); });
    },
    sessionExport: async (sessionId, options) => {
      const writeStdout = async (chunk: string) => {
        if (!process.stdout.write(chunk)) {
          await new Promise<void>(resolve => { process.stdout.once('drain', resolve); });
        }
      };
      const notice = await streamSessionExport(sessionId, options, writeStdout);
      if (notice) process.stdout.write(notice);
    },
    sessionPeers: async (sessionId, options) => { process.stdout.write(await runSessionPeers(sessionId, options)); },
    sessionSend: async (targetId, message, options) => { process.stdout.write(await runSessionSend(targetId, message, options)); },
    sessionInterrupt: async (targetId, options) => { process.stdout.write(await runSessionInterrupt(targetId, options)); },
    sessionCancel: async (targetId, taskId, options) => { process.stdout.write(await runSessionCancel(targetId, taskId, options)); },
    sessionSuperagent: async (sessionId, mode, options) => { process.stdout.write(await runSessionSuperagent(sessionId, mode, options)); },
    devUp: async options => { process.stdout.write(await devUp({ ...(options.repo ? { repo: options.repo } : {}), ...(options.port ? { port: Number(options.port) } : {}) })); },
    devRun: args => { process.exitCode = devRun(args); },
    devEnv: options => { process.stdout.write(devEnv(options.repo ? { repo: options.repo } : {})); },
    devDown: options => { process.stdout.write(devDown({ ...(options.repo ? { repo: options.repo } : {}), ...(options.keepData ? { keepData: true } : {}) })); },
    passwordSet: async options => { process.stdout.write(await runPasswordSet(options)); },
    passwordClear: () => { process.stdout.write(runPasswordClear()); },
    passwordStatus: () => { process.stdout.write(runPasswordStatus()); },
    scheduleAdd: async (prompt, options) => { process.stdout.write(await runScheduleAdd(prompt, options)); },
    scheduleUpdate: async (id, options) => { process.stdout.write(await runScheduleUpdate(id, options)); },
    scheduleList: async options => { process.stdout.write(await runScheduleList(options)); },
    scheduleShow: async (id, options) => { process.stdout.write(await runScheduleShow(id, options)); },
    schedulePause: async (id, options) => { process.stdout.write(await runSchedulePause(id, options)); },
    scheduleResume: async (id, options) => { process.stdout.write(await runScheduleResume(id, options)); },
    scheduleRun: async (id, options) => { process.stdout.write(await runScheduleRun(id, options)); },
    scheduleRemove: async (id, options) => { process.stdout.write(await runScheduleRemove(id, options)); },
    sourceAdd: (name, options) => { process.stdout.write(runSourceAdd(name, options)); },
    sourceList: options => { process.stdout.write(runSourceList(options)); },
    sourceShow: (id, options) => { process.stdout.write(runSourceShow(id, options)); },
    sourceEnable: (id, options) => { process.stdout.write(runSourceEnable(id, true, options)); },
    sourceDisable: (id, options) => { process.stdout.write(runSourceEnable(id, false, options)); },
    sourceLogs: (id, options) => { process.stdout.write(runSourceLogs(id, options)); },
    sourceTest: (id, fixture, options) => { process.stdout.write(runSourceTest(id, fixture, options)); },
    sourceUpdate: (id, options) => { process.stdout.write(runSourceUpdate(id, options)); },
    caseList: options => { process.stdout.write(runCaseList(options)); },
    caseShow: (id, options) => { process.stdout.write(runCaseShow(id, options)); },
    caseEvents: (id, options) => { process.stdout.write(runCaseEvents(id, options)); },
    caseClose: (id, options) => { process.stdout.write(runCaseClose(id, options)); },
    routerStatus: options => { process.stdout.write(runRouterStatus(options)); },
    routerOpen: options => { process.stdout.write(runRouterOpen(options)); },
    routerDryRun: (fixture, options) => { process.stdout.write(runRouterDryRun(fixture, options)); },
    taskStart: async (taskId, options) => { process.stdout.write(await runTaskStart(taskId, options)); },
    taskPlan: async options => { process.stdout.write(await runTaskPlan(options)); },
    taskAdopt: async (sessionId, options) => { process.stdout.write(await runTaskAdopt(sessionId, options)); },
    taskReopen: async (id, options) => { process.stdout.write(await runTaskReopen(id, options)); },
    taskRelease: async (id, options) => { process.stdout.write(await runTaskRelease(id, options)); },
    taskList: async options => { process.stdout.write(await runTaskList(options)); },
    taskShow: async (id, options) => { process.stdout.write(await runTaskShow(id, options)); },
    taskUpdate: async (id, options) => { process.stdout.write(await runTaskUpdate(id, options)); },
    taskReview: async (id, options) => { process.stdout.write(await runTaskReview(id, options)); },
    taskAppend: async (id, options) => { process.stdout.write(await runTaskAppend(id, options)); },
    taskAnswer: async (id, options) => { process.stdout.write(await runTaskAnswer(id, options)); },
    taskReport: async options => { process.stdout.write(await runTaskReport(options)); },
    taskCancel: async (id, options) => { process.stdout.write(await runTaskCancel(id, options)); },
    routingShow: async options => { process.stdout.write(await runRoutingShow(options)); },
    routingResetBreaker: async options => { process.stdout.write(await runRoutingResetBreaker(options)); },
    routingCwd: async options => { process.stdout.write(await runRoutingCwd(options)); },
    watchAdd: async options => { process.stdout.write(await runWatchAdd(options)); },
    watchList: async options => { process.stdout.write(await runWatchList(options)); },
    watchShow: async (id, options) => { process.stdout.write(await runWatchShow(id, options)); },
    watchPause: async (id, options) => { process.stdout.write(await runWatchControl(id, 'pause', options)); },
    watchResume: async (id, options) => { process.stdout.write(await runWatchControl(id, 'resume', options)); },
    watchRun: async (id, options) => { process.stdout.write(await runWatchControl(id, 'run', options)); },
    watchRemove: async (id, options) => { process.stdout.write(await runWatchRemove(id, options)); },
    notify: async (text, options) => { process.stdout.write(await runNotify(text, options)); },
    notifyStatus: async options => { process.stdout.write(await runNotifyStatus(options)); },
    notifyConfigSet: async options => { process.stdout.write(await runNotifyConfigSet(options)); },
    notifyChannelLarkSet: async options => { process.stdout.write(await runNotifyChannelLarkSet(options)); },
    notifyWebhookList: async options => { process.stdout.write(await runNotifyWebhookList(options)); },
    notifyWebhookAdd: async options => { process.stdout.write(await runNotifyWebhookAdd(options)); },
    notifyWebhookUpdate: async (id, options) => { process.stdout.write(await runNotifyWebhookUpdate(id, options)); },
    notifyWebhookRemove: async (id, options) => { process.stdout.write(await runNotifyWebhookRemove(id, options)); },
    notifyChannelCommandSet: async options => { process.stdout.write(await runNotifyChannelCommandSet(options)); },
    notifyTest: async (channel, options) => { process.stdout.write(await runNotifyTest(channel, options)); },
    mainGet: async options => { process.stdout.write(await runMainGet(options)); },
    mainSet: async (sessionId, options) => { process.stdout.write(await runMainSet(sessionId, options)); },
    mainClear: async options => { process.stdout.write(await runMainClear(options)); },
    mainRestore: async (sessionId, options) => { process.stdout.write(await runMainRestore(sessionId, options)); },
    mainHandoff: async options => { process.stdout.write(await runMainHandoff(options)); },
    mainHandoffShow: async (id, options) => { process.stdout.write(await runMainHandoffShow(id, options)); },
    mainHandoffCancel: async (id, options) => { process.stdout.write(await runMainHandoffCancel(id, options)); },
    mainHandoffResend: async (id, options) => { process.stdout.write(await runMainHandoffResend(id, options)); },
    mainLineage: async options => { process.stdout.write(await runMainLineage(options)); },
    maintenanceStatus: async options => { process.stdout.write(await runMaintenanceStatus(options)); },
    maintenanceRun: async options => { process.stdout.write(await runMaintenanceRun(options)); },
    maintenanceConfig: async options => { process.stdout.write(await runMaintenanceConfig(options)); },
    notesList: async options => { process.stdout.write(await runNotesList(options)); },
    notesArchive: async options => { process.stdout.write(await runNotesArchive(options)); },
    notesUnarchive: async options => { process.stdout.write(await runNotesUnarchive(options)); },
    draftCreate: async options => { process.stdout.write(await runDraftCreate(options)); },
    draftList: async options => { process.stdout.write(await runDraftList(options)); },
    draftSend: async (id, options) => { process.stdout.write(await runDraftSend(id, options)); },
    draftDiscard: async (id, options) => { process.stdout.write(await runDraftDiscard(id, options)); },
    usageSummary: async options => { process.stdout.write(await runUsageSummary(options)); },
    usageBreakdown: async options => { process.stdout.write(await runUsageBreakdown(options)); },
    usageSession: async (sessionId, options) => { process.stdout.write(await runUsageSession(sessionId, options)); },
    usageQuota: async (agent, options) => { process.stdout.write(await runUsageQuota(agent, options)); },
    boardList: async options => { process.stdout.write(await runBoardList(options)); },
    boardCreate: async (name, options) => { process.stdout.write(await runBoardCreate(name, options)); },
    boardShow: async (boardId, options) => { process.stdout.write(await runBoardShow(boardId, options)); },
    boardUpdate: async (boardId, options) => { process.stdout.write(await runBoardUpdate(boardId, options)); },
    boardUse: async (boardId, options) => { process.stdout.write(await runBoardUse(boardId, options)); },
    boardDelete: async (boardId, options) => { process.stdout.write(await runBoardDelete(boardId, options)); },
    boardExport: async (boardId, options) => { process.stdout.write(await runBoardExport(boardId, options)); },
    boardImport: async (file, options) => { process.stdout.write(await runBoardImport(file, options)); },
    boardAskKitten: async (boardId, options) => { process.stdout.write(await runBoardAskKitten(boardId, options)); },
    boardColumnList: async (boardId, options) => { process.stdout.write(await runBoardColumnList(boardId, options)); },
    boardColumnAdd: async (boardId, options) => { process.stdout.write(await runBoardColumnAdd(boardId, options)); },
    boardColumnUpdate: async (colId, options) => { process.stdout.write(await runBoardColumnUpdate(colId, options)); },
    boardColumnMove: async (colId, options) => { process.stdout.write(await runBoardColumnMove(colId, options)); },
    boardColumnDelete: async (colId, options) => { process.stdout.write(await runBoardColumnDelete(colId, options)); },
    boardCardList: async (boardId, options) => { process.stdout.write(await runBoardCardList(boardId, options)); },
    boardCardAdd: async (boardId, options) => { process.stdout.write(await runBoardCardAdd(boardId, options)); },
    boardCardMove: async (cardIds, options) => { process.stdout.write(await runBoardCardMove(cardIds, options)); },
    boardCardUpdate: async (cardId, options) => { process.stdout.write(await runBoardCardUpdate(cardId, options)); },
    boardCardRemove: async (cardIds, options) => { process.stdout.write(await runBoardCardRemove(cardIds, options)); },
    themeList: async options => { process.stdout.write(await runThemeList(options)); },
    themeCreate: async options => { process.stdout.write(await runThemeCreate(options)); },
    themeImportVsCode: async (source, options) => { process.stdout.write(await runThemeImportVsCode(source, options)); },
    themeApply: async (idOrName, options) => { process.stdout.write(await runThemeApply(idOrName, options)); },
    themeReset: async options => { process.stdout.write(await runThemeReset(options)); },
    themeDelete: async (id, options) => { process.stdout.write(await runThemeDelete(id, options)); },
    themeExport: async (idOrName, options) => { process.stdout.write(await runThemeExport(idOrName, options)); },
    herderInstall: async options => {
      process.stdout.write(await runHerderInstall(options, {
        onProgressLine: line => process.stderr.write(`${line}\n`)
      }));
    },
    herderStatus: async options => { process.stdout.write(await runHerderStatus(options)); },
    api: async (methodOrPath, path, options) => { process.stdout.write(await runApiCommand(methodOrPath, path, options)); },
    nodeList: async options => { process.stdout.write(await runNodeList(options)); },
    nodeStatus: async options => { process.stdout.write(await runNodeStatus(options)); },
    nodePair: async options => { process.stdout.write(await runNodePair(options)); },
    nodeAdd: async (url, options) => { process.stdout.write(await runNodeAdd(url, options)); },
    nodeJoin: async (hubUrl, options) => { process.stdout.write(await runNodeJoin(hubUrl, options)); },
    nodeLeave: async (target, options) => { process.stdout.write(await runNodeLeave(target, options)); },
    nodeTest: async (idOrName, options) => { process.stdout.write(await runNodeTest(idOrName, options)); },
    nodeRevoke: async (idOrName, options) => { process.stdout.write(await runNodeRevoke(idOrName, options)); },
    nodeRemove: async (idOrName, options) => { process.stdout.write(await runNodeRemove(idOrName, options)); },
    nodeTokenCreate: async options => { process.stdout.write(await runNodeTokenCreate(options)); },
    nodeTokenList: async options => { process.stdout.write(await runNodeTokenList(options)); },
    nodeTokenRevoke: async (id, options) => { process.stdout.write(await runNodeTokenRevoke(id, options)); },
    genuiGuide: options => { process.stdout.write(`${buildGenUiL2Guide({ compact: Boolean(options.compact) })}\n`); }
  });
  await program.parseAsync();
}

// 输出被管道截断（`session show | head`、`| grep -q`）时 stdout 会抛 EPIPE。这不是错误，
// 是下游主动不看了——按 node 的默认行为会打一整段堆栈并以非零码退出，让人以为命令失败了。
process.stdout.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  throw error;
});

function formatCliError(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors
      .map(entry => (entry instanceof Error ? entry.message : String(entry)))
      .filter(Boolean);
    if (details.length) {
      const unique = [...new Set(details)];
      return error.message && !unique.some(item => error.message.includes(item))
        ? `${error.message}: ${unique.join('; ')}`
        : unique.join('; ');
    }
  }
  return error instanceof Error ? error.message : String(error);
}

try {
  await main();
} catch (error) {
  if (error instanceof AgentGroupToolCliError) process.stderr.write(`${JSON.stringify({ ok: false, error: error.error })}\n`);
  else if (error instanceof LarkAvatarCliError && error.json) process.stderr.write(`${JSON.stringify({ ok: false, error: error.error })}\n`);
  else process.stderr.write(`${formatCliError(error)}\n`);
  process.exit(1);
}
