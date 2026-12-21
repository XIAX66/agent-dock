import { Spinner } from './Loaders';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { ClipboardPaste, Copy, CornerDownRight, Eraser, RefreshCw, Terminal as TerminalIcon } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import type { ExecutionEngineId } from './api';
import {
  desktopClipboardApi,
  findSessionContextMenuScope,
  useContextMenuTrigger,
  type ContextMenuEntry
} from './context-menu';
import { getActiveAppDialog } from './dialog-store';
import { HoverTooltip } from './HoverTooltip';
import { bi, useBi, useLocale } from './i18n';
import { buildSessionTerminalWsUrl, isRemoteNodeId } from './nodes/node-routing';
import { copyText } from './session-context-menu';
import { useDockStore, type TerminalTargetMode } from './store';
import { attachTerminalTouchScroll } from './terminal-touch-scroll';
import { shortcutLabel } from './useShortcuts';

type ConnState = 'connecting' | 'open' | 'closed' | 'denied';

/**
 * 会话内可交互终端（右侧 tab 面板；移动端全屏覆盖）：连接 /api/sessions/:id/terminal，
 * 同一会话的多个客户端共享服务端同一个 pty。Herdr 会话且存在运行中 paneId 时，
 * 默认直接附着到 Herdr Agent 实时 PTY，并支持一键切回普通工作区 Shell。
 */
export function TerminalPanel({
  sessionId,
  nodeId,
  nodeName,
  sshHost,
  engine,
  herdrPaneId,
  active = true,
  focusNonce = 0
}: {
  sessionId: string;
  nodeId?: string;
  nodeName?: string;
  sshHost?: string;
  engine?: ExecutionEngineId;
  herdrPaneId?: string;
  active?: boolean;
  focusNonce?: number;
}) {
  const L = useBi();
  const locale = useLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const focusNonceRef = useRef(focusNonce);
  focusNonceRef.current = focusNonce;
  const pendingFocusRef = useRef(focusNonce > 0);
  const supportsHerdrAgentPty = engine === 'herder' && Boolean(herdrPaneId);
  const [mode, setMode] = useState<TerminalTargetMode>(() => (supportsHerdrAgentPty ? 'agent' : 'shell'));
  const [state, setState] = useState<ConnState>('connecting');
  const [attempt, setAttempt] = useState(0);
  // epoch 变化即整体重挂一次连接（点「立即重连」时 +1）。
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    setMode(supportsHerdrAgentPty ? 'agent' : 'shell');
  }, [sessionId, supportsHerdrAgentPty]);

  const effectiveMode: TerminalTargetMode = supportsHerdrAgentPty ? mode : 'shell';

  // 同步当前终端连接模式到 store，供时间轴阻塞卡片感知右侧 Agent PTY 是否已在岗。
  useEffect(() => {
    useDockStore.getState().setTerminalMode(sessionId, effectiveMode);
  }, [sessionId, effectiveMode]);

  // 显式请求接管/聚焦实时终端时：强制切回 Agent PTY（若有）并聚焦 xterm。
  useEffect(() => {
    if (focusNonce <= 0) return;
    if (supportsHerdrAgentPty) setMode('agent');
    pendingFocusRef.current = true;
    const raf = requestAnimationFrame(() => {
      if (!activeRef.current) return;
      try { fitRef.current?.fit(); } catch { /* ignore */ }
      if (!getActiveAppDialog()) {
        termRef.current?.focus();
        pendingFocusRef.current = false;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [focusNonce, supportsHerdrAgentPty]);

  // 面板从隐藏切回可见时重新 fit，并消费挂起的聚焦请求。
  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      try { fitRef.current?.fit(); } catch { /* ignore */ }
      if (pendingFocusRef.current && !getActiveAppDialog()) {
        termRef.current?.focus();
        pendingFocusRef.current = false;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  const wsUrl = effectiveMode === 'agent'
    ? buildSessionTerminalWsUrl(sessionId, 'control', nodeId)
    : engine === 'herder'
      ? buildSessionTerminalWsUrl(sessionId, 'shell', nodeId)
      : buildSessionTerminalWsUrl(sessionId, undefined, nodeId);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontFamily: '"Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#18181b', foreground: '#e4e4e7', cursor: '#e4e4e7', selectionBackground: '#3f3f46' }
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    const detachTouchScroll = attachTerminalTouchScroll(host, term);
    termRef.current = term;
    fitRef.current = fit;
    // 等容器完成布局再 fit；尺寸为 0 时 fitAddon 会抛异常。
    const initialFit = requestAnimationFrame(() => {
      try { fit.fit(); } catch { /* 抽屉动画中尺寸可能为 0，ResizeObserver 会再 fit。 */ }
      if (activeRef.current && (pendingFocusRef.current || focusNonceRef.current > 0) && !getActiveAppDialog()) {
        term.focus();
        pendingFocusRef.current = false;
      }
    });

    let socket: WebSocket | undefined;
    let closedByUser = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    let disposed = false;

    const sendResize = () => {
      if (socket?.readyState === WebSocket.OPEN && term.cols && term.rows) {
        socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };
    const resizeObserver = new ResizeObserver(() => { try { fit.fit(); sendResize(); } catch { /* 容器隐藏时忽略。 */ } });
    resizeObserver.observe(host);

    const onDataDisposable = term.onData(data => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }));
    });

    const stopOnDenied = () => { closedByUser = true; setState('denied'); socket?.close(); };
    window.addEventListener('agentdock:web-access-denied', stopOnDenied);

    const connect = () => {
      setState(retries ? 'closed' : 'connecting');
      const ws = new WebSocket(wsUrl);
      socket = ws;
      ws.onopen = () => {
        retries = 0;
        setState('open');
        setAttempt(0);
        try { fit.fit(); } catch { /* ignore */ }
        sendResize();
        if (activeRef.current && (pendingFocusRef.current || focusNonceRef.current > 0) && !getActiveAppDialog()) {
          term.focus();
          pendingFocusRef.current = false;
        }
      };
      ws.onmessage = event => {
        if (typeof event.data !== 'string') return;
        let frame: { type?: string; data?: string; exitCode?: number };
        try { frame = JSON.parse(event.data); } catch { return; }
        if (frame.type === 'output' && typeof frame.data === 'string') term.write(frame.data);
        else if (frame.type === 'exit') term.write(L(`\r\n\x1b[90m[进程已退出，code=${frame.exitCode ?? 0}；关闭后重开可重新启动 shell]\x1b[0m\r\n`, `\r\n\x1b[90m[Process exited with code=${frame.exitCode ?? 0}; close and reopen to restart shell]\x1b[0m\r\n`));
      };
      ws.onclose = () => {
        if (closedByUser || disposed) return;
        setState('closed');
        // 最多 5 次退避（1/2/4/8/8s）；服务端 pty 有 10 分钟空闲保留，重连不丢现场。
        if (retries >= 5) return;
        const delay = Math.min(1000 * 2 ** retries, 8000);
        retries += 1;
        setAttempt(retries);
        retryTimer = setTimeout(connect, delay);
      };
      ws.onerror = () => { try { ws.close(); } catch { /* already closing */ } };
    };
    connect();

    return () => {
      disposed = true;
      closedByUser = true;
      cancelAnimationFrame(initialFit);
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('agentdock:web-access-denied', stopOnDenied);
      resizeObserver.disconnect();
      detachTouchScroll();
      onDataDisposable.dispose();
      try { socket?.close(); } catch { /* ignore */ }
      if (termRef.current === term) termRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
      term.dispose();
    };
  }, [sessionId, wsUrl, epoch]);

  const remoteNodePrefix = isRemoteNodeId(nodeId) ? `${nodeName || nodeId} · ` : '';
  const subtitle = effectiveMode === 'agent'
    ? `${remoteNodePrefix}Herdr · Agent PTY (${herdrPaneId})`
    : sshHost
      ? L(`${remoteNodePrefix}ssh ${sshHost} · 远端工作目录（支持 tmux 保活）`, `${remoteNodePrefix}ssh ${sshHost} · Remote Workspace (tmux keepalive)`)
      : L(`${remoteNodePrefix}$SHELL -l · 会话工作目录`, `${remoteNodePrefix}$SHELL -l · Session Workspace`);

  const handleTerminalContextMenu = useContextMenuTrigger(useCallback(point => {
    const term = termRef.current;
    if (!term) return null;
    // TUI 鼠标捕获模式（vim / tmux / htop 等）不劫持右键，交还终端应用处理
    if (term.modes?.mouseTrackingMode && term.modes.mouseTrackingMode !== 'none') {
      return null;
    }

    const selection = term.hasSelection() ? term.getSelection() : '';
    const hasSelection = Boolean(selection);
    const scope = findSessionContextMenuScope(document.querySelector(`[data-session-pane="primary"]`));
    const pasteShortcut = shortcutLabel('v');

    const entries: ContextMenuEntry[] = [];
    if (hasSelection) {
      entries.push({
        kind: 'item',
        id: 'term-copy',
        testId: 'cm-term-copy',
        label: bi('复制', 'Copy', locale),
        icon: Copy,
        shortcut: shortcutLabel('c'),
        keepOpen: true,
        onSelect: async ctx => {
          const res = await copyText(selection);
          if (res.ok) {
            ctx.notify(bi('已复制终端选区', 'Copied terminal selection', locale), 'success');
            ctx.close();
            return;
          }
          ctx.showManualCopy(bi('复制', 'Copy', locale), selection);
        }
      });
      if (scope && scope.canQuote && !scope.isArchived) {
        entries.push({
          kind: 'item',
          id: 'term-quote',
          testId: 'cm-term-quote',
          label: bi('引用到输入框', 'Quote to Input', locale),
          icon: CornerDownRight,
          onSelect: () => {
            scope.onQuoteReply(`\`\`\`\n${selection.trim()}\n\`\`\``);
          }
        });
      }
      entries.push({ kind: 'separator' });
    } else {
      entries.push(
        {
          kind: 'item',
          id: 'term-paste',
          testId: 'cm-term-paste',
          label: bi('粘贴', 'Paste', locale),
          icon: ClipboardPaste,
          shortcut: pasteShortcut,
          disabled: state !== 'open',
          onSelect: async ctx => {
            try {
              const desktopClip = desktopClipboardApi();
              const text = desktopClip
                ? await desktopClip.readText()
                : (typeof navigator !== 'undefined' && navigator.clipboard?.readText
                  ? await navigator.clipboard.readText()
                  : null);
              if (text === null) {
                term.focus();
                ctx.notify(
                  bi(
                    `当前环境不支持网页读取剪贴板，请按 ${pasteShortcut} 粘贴`,
                    `Clipboard read unavailable — press ${pasteShortcut} to paste`,
                    locale
                  ),
                  'info'
                );
                return;
              }
              if (text) {
                term.focus();
                term.paste(text);
              }
            } catch {
              term.focus();
              ctx.notify(
                bi(
                  `浏览器限制读取剪贴板，请直接按 ${pasteShortcut} 粘贴`,
                  `Clipboard read blocked — press ${pasteShortcut} to paste`,
                  locale
                ),
                'info'
              );
            }
          }
        },
        { kind: 'separator' }
      );
    }

    entries.push(
      {
        kind: 'item',
        id: 'term-clear',
        testId: 'cm-term-clear',
        label: bi('清屏', 'Clear Terminal', locale),
        icon: Eraser,
        onSelect: () => {
          term.clear();
          term.focus();
        }
      },
      {
        kind: 'item',
        id: 'term-reconnect',
        testId: 'cm-term-reconnect',
        label: bi('重连终端', 'Reconnect Terminal', locale),
        icon: RefreshCw,
        onSelect: () => setEpoch(value => value + 1)
      }
    );

    return {
      id: `terminal-${sessionId}`,
      ariaLabel: bi('终端操作', 'Terminal Actions', locale),
      testId: 'terminal-context-menu',
      point,
      entries
    };
  }, [locale, sessionId, state]));

  return <div data-testid="terminal-panel" data-terminal-mode={effectiveMode} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[#18181b]">
    <div className="flex h-9 shrink-0 items-center gap-2 overflow-hidden border-b border-[#27272a] px-3 text-[12px] text-[#a1a1aa]">
      <TerminalIcon size={13} className="shrink-0 text-[#d4d4d8]"/>
      <span className="shrink-0 font-medium text-[#e4e4e7]">{L("终端", "Terminal")}</span>
      {supportsHerdrAgentPty && (
        <div role="group" aria-label={L("终端连接模式", "Terminal mode")} className="flex shrink-0 items-center rounded-md border border-[#3f3f46] bg-[#09090b] p-0.5 text-[11px]">
          <button
            type="button"
            data-testid="terminal-mode-agent"
            aria-pressed={effectiveMode === 'agent'}
            onClick={() => setMode('agent')}
            className={`rounded px-1.5 py-0.5 font-medium transition-colors ${effectiveMode === 'agent' ? 'bg-emerald-600 text-white' : 'text-[#a1a1aa] hover:text-[#e4e4e7]'}`}
          >
            Agent PTY
          </button>
          <button
            type="button"
            data-testid="terminal-mode-shell"
            aria-pressed={effectiveMode === 'shell'}
            onClick={() => setMode('shell')}
            className={`rounded px-1.5 py-0.5 font-medium transition-colors ${effectiveMode === 'shell' ? 'bg-[#3f3f46] text-[#ffffff]' : 'text-[#a1a1aa] hover:text-[#e4e4e7]'}`}
          >
            Shell
          </button>
        </div>
      )}
      <span className="truncate font-mono text-[12px] text-[#71717a]">{subtitle}</span>
      <span className="ml-2 flex shrink-0 items-center gap-1 text-[12px]">
        {state === 'connecting' && <><Spinner size={11} className="text-blue-400"/>{L("连接中…", "Connecting…")}</>}
        {state === 'open' && <><span className="h-1.5 w-1.5 rounded-full bg-emerald-400"/>{L("已连接", "Connected")}</>}
        {state === 'closed' && <><span className="h-1.5 w-1.5 rounded-full bg-amber-400"/>{L("已断开", "Disconnected")}{attempt > 0 && L(`（第 ${attempt} 次重连）`, ` (reconnect #${attempt})`)}</>}
        {state === 'denied' && <><span className="h-1.5 w-1.5 rounded-full bg-red-400"/>{L("访问凭证失效，不再重连", "Access token expired; reconnection stopped")}</>}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        {state !== 'open' && state !== 'connecting' && state !== 'denied' && (
          <HoverTooltip content={L("立即重连", "Reconnect Now")}>
            <button type="button" onClick={() => setEpoch(value => value + 1)} aria-label={L("立即重连", "Reconnect Now")} className="grid h-7 w-7 place-items-center rounded-md text-[#a1a1aa] transition-colors hover:bg-[#27272a] hover:text-[#f4f4f5]"><RefreshCw size={13}/></button>
          </HoverTooltip>
        )}
      </span>
    </div>
    <div ref={hostRef} onContextMenu={handleTerminalContextMenu} className="min-h-0 flex-1 overflow-hidden overscroll-contain touch-pan-x px-2 py-1 [&_.xterm]:h-full"/>
  </div>;
}
