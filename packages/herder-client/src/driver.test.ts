import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_HERDR_ENGINE_SETTINGS, extractTrailingAskUserQuestion, type AgentConfig } from '@agent-dock/agent-dock-shared';
import { detectPaneShellBlockedReason, HerdrAgentDriver, userTurnMatchesPrompt, type HerdrDriverEvent } from './driver.js';
import { MockHerdrServer } from './mock-server.js';

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: id,
    command: id,
    args: [],
    protocol: 'pty',
    cwd: '/tmp/work',
    env: { agentdock_database: '/tmp/ad.db', agentdock_group_tools_url: 'http://127.0.0.1:4437' },
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: true,
    ...overrides
  };
}

describe('HerdrAgentDriver end-to-end against real UDS mock server', () => {
  let server: MockHerdrServer | undefined;
  let tempHome: string | undefined;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = undefined;
    }
  });

  it('runs generic PTY fallback for non-sidecar CLIs (e.g. muse), injects env, handles blocked -> approve, and extracts final XML text', async () => {
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, 'Running analysis...');
          helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Confirm tool execution?' } });
        }, 20);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('enter')) {
          helpers.appendOutput(pane.pane.pane_id, [
            'Analysis complete!',
            '<agentdock-ask-user-question id="muse_q" title="Next step">',
            '  <question id="q1" multi="false">',
            '    <prompt>Proceed?</prompt>',
            '    <option value="yes" recommended="true">Yes</option>',
            '    <option value="no">No</option>',
            '  </question>',
            '</agentdock-ask-user-question>'
          ].join('\n'));
          helpers.setStatus(pane.pane.pane_id, 'done');
        }
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];

    let driver!: HerdrAgentDriver;
    driver = new HerdrAgentDriver(makeAgent('muse'), {
      sessionId: 'ses_muse_1',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false },
      pollIntervalMs: 30,
      onEvent: evt => {
        events.push(evt);
        if (evt.type === 'permission_request' && evt.data?.source === 'herder_blocked') {
          void driver.resolvePermission(evt.data.id, true);
        }
      }
    });

    await driver.start();
    const pane = server.listPanes()[0]!;
    expect(pane.env.agentdock_session_id).toBe('ses_muse_1');
    expect(pane.env.agentdock_database).toBe('/tmp/ad.db');
    expect(pane.env.agentdock_group_tools_url).toBe('http://127.0.0.1:4437');
    expect(pane.env.COLUMNS).toBe('200');

    await driver.send('analyze repo');

    expect(events.some(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked')).toBe(true);
    expect(events.some(e => e.type === 'raw_terminal')).toBe(true);
    const textEvents = events.filter(e => e.type === 'text');
    expect(textEvents.length).toBeGreaterThan(0);
    const finalText = textEvents.map(e => String(e.data.text)).join('\n');
    expect(finalText).toContain('Analysis complete!');
    expect(extractTrailingAskUserQuestion(finalText).spec?.id).toBe('muse_q');
    expect(driver.getEngineMeta().transcriptSource).toBe('pty');

    await driver.stop({ discardSession: true });
  });

  it('upgrades Claude Code session with JSONL transcript sidecar for structured thinking/tools/usage', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-claude-'));
    const projectDir = join(tempHome, '.claude', 'projects', '-tmp-work');
    mkdirSync(projectDir, { recursive: true });
    const jsonlFile = join(projectDir, 'native-claude-99.jsonl');
    writeFileSync(jsonlFile, '');

    server = new MockHerdrServer({
      initialNativeSessionId: 'native-claude-99',
      onPrompt: (pane, _text, helpers) => {
        setTimeout(() => {
          appendFileSync(jsonlFile, [
            JSON.stringify({
              type: 'assistant',
              uuid: 'a1',
              message: {
                id: 'm1',
                content: [
                  { type: 'thinking', thinking: 'Checking git diff' },
                  { type: 'tool_use', id: 'tc1', name: 'Bash', input: { command: 'git status' } }
                ],
                usage: { input_tokens: 800, output_tokens: 120 }
              }
            }),
            JSON.stringify({
              type: 'user',
              message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'clean' }] }
            }),
            JSON.stringify({
              type: 'assistant',
              uuid: 'a2',
              message: { id: 'm2', content: [{ type: 'text', text: 'Structured Claude reply via JSONL sidecar.' }] }
            }),
            ''
          ].join('\n'));
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 30);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];

    const driver = new HerdrAgentDriver(makeAgent('claude'), {
      sessionId: 'ses_claude_h1',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    expect(driver.getEngineMeta().transcriptSource).toBe('claude-jsonl');

    await driver.send('check repo');
    expect(events.some(e => e.type === 'thinking' && e.data.text === 'Checking git diff')).toBe(true);
    expect(events.some(e => e.type === 'tool_call' && e.data.name === 'Bash')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.status === 'completed')).toBe(true);
    expect(events.some(e => e.type === 'turn_usage' && e.data.totalTokens === 920)).toBe(true);
    expect(events.some(e => e.type === 'text' && e.data.text === 'Structured Claude reply via JSONL sidecar.')).toBe(true);

    // Stop without discardSession preserves pane for re-attach after daemon restart!
    const savedMeta = driver.getEngineMeta();
    await driver.stop({ discardSession: false });
    expect(server.listPanes()).toHaveLength(1);

    const reattached = new HerdrAgentDriver(makeAgent('claude'), {
      sessionId: 'ses_claude_h1',
      initialMeta: savedMeta,
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: () => undefined
    });
    await reattached.start();
    // Must re-attach to the exact existing pane instead of creating a second one
    expect(server.listPanes()).toHaveLength(1);
    expect(reattached.getEngineMeta().paneId).toBe(savedMeta.paneId);
    await reattached.stop({ discardSession: true });
  });

  it('retries agent_pane_busy during shell init, waits for launch_pending -> interactive_ready, sanitizes agent names, and handles underscore pane_exited events', async () => {
    server = new MockHerdrServer({
      busyStartAttempts: 2,
      launchPendingMs: 350
    });
    const socketPath = await server.listen();
    let exitedCode: number | null | undefined;
    const driver = new HerdrAgentDriver(makeAgent('kimi'), {
      sessionId: 'SES_Upper#Case!99',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      onEvent: () => undefined,
      onExit: code => { exitedCode = code; }
    });

    await driver.start();
    const meta = driver.getEngineMeta();
    expect(meta.agentName).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
    expect(meta.paneId).toBeDefined();

    await driver.send('hello after launch_pending');
    server.helpers.emitPaneExited(meta.paneId!);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(exitedCode).toBe(1);

    await driver.stop({ discardSession: true });
  });

  it('does not duplicate PTY text when final JSONL sidecar text arrives only during finishActiveTurn drain', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-drain-'));
    const projectDir = join(tempHome, '.claude', 'projects', '-tmp-work');
    mkdirSync(projectDir, { recursive: true });
    const jsonlFile = join(projectDir, 'native-drain-1.jsonl');
    writeFileSync(jsonlFile, '');

    server = new MockHerdrServer({
      initialNativeSessionId: 'native-drain-1',
      onPrompt: (pane, _text, helpers) => {
        // Append noisy PTY banner AND JSONL text synchronously right as `done` fires (before any poll tick!)
        helpers.appendOutput(pane.pane.pane_id, 'NOISY_PTY_BANNER_SHOULD_NOT_DUPLICATE');
        appendFileSync(jsonlFile, JSON.stringify({
          type: 'assistant',
          uuid: 'drain_1',
          message: { id: 'm_drain', content: [{ type: 'text', text: 'CLEAN_SIDECAR_ONLY' }] }
        }) + '\n');
        helpers.setStatus(pane.pane.pane_id, 'done');
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('claude'), {
      sessionId: 'ses_drain_race',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 5_000, // ensure no mid-turn poll fires; only finishActiveTurn drains sidecar
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    await driver.send('check drain race');
    const textEvents = events.filter(e => e.type === 'text');
    expect(textEvents).toHaveLength(1);
    expect(textEvents[0]?.data.text).toBe('CLEAN_SIDECAR_ONLY');
    await driver.stop({ discardSession: true });
  });

  it('passes multiline Claude systemPrompt via --append-system-prompt-file instead of raw newline CLI arg and cleans up temp file', async () => {
    server = new MockHerdrServer();
    const socketPath = await server.listen();
    const multilinePrompt = 'Line 1: Output plugin protocol\nLine 2: <agentdock-ask-user-question>\n' + 'x'.repeat(500);
    const driver = new HerdrAgentDriver(makeAgent('claude', { systemPrompt: multilinePrompt }), {
      sessionId: 'ses_multiline_sp',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      onEvent: () => undefined
    });

    await driver.start();
    const pane = server.listPanes()[0]!;
    const flagIdx = pane.args.indexOf('--append-system-prompt-file');
    expect(flagIdx).toBeGreaterThanOrEqual(0);
    expect(pane.args).not.toContain('--append-system-prompt');
    expect(pane.args.every(arg => !/[\r\n]/.test(arg))).toBe(true);
    const spFile = pane.args[flagIdx + 1]!;
    expect(existsSync(spFile)).toBe(true);
    expect(readFileSync(spFile, 'utf8')).toBe(multilinePrompt);

    await driver.stop({ discardSession: true });
    expect(existsSync(spFile)).toBe(false);
  });

  it('waits cleanly when CLI starts blocked (e.g. Codex update / Agy trust dialog) and submits prompt after user unblocks (BUG-12)', async () => {
    server = new MockHerdrServer({
      startBlocked: true,
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('enter') || keys.includes('esc')) {
          if (pane.agent) {
            pane.agent.launch_pending = false;
            pane.agent.interactive_ready = true;
          }
          helpers.setStatus(pane.pane.pane_id, 'idle');
        }
      },
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `Clean answer to: ${text}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 25);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('antigravity'), {
      sessionId: 'ses_agy_blocked_start',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    expect(driver.getEngineMeta().blocked).toBe(true);
    expect(events.some(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked')).toBe(true);

    // Send prompt while still blocked — driver must wait cleanly instead of rejecting with agent_blocked!
    const sendPromise = driver.send('check package.json');
    await new Promise(resolve => setTimeout(resolve, 120));
    await driver.sendKeys(['enter']);
    await sendPromise;

    const textEvents = events.filter(e => e.type === 'text');
    expect(textEvents.map(e => String(e.data.text)).join('\n')).toContain('Clean answer to: check package.json');
    expect(driver.getEngineMeta().blocked).toBe(false);

    await driver.stop({ discardSession: true });
  });

  it('excludes pre-existing concurrent JSONL transcripts on fresh launch and attaches to newly created session file (BUG-14)', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-exclude-'));
    const projectDir = join(tempHome, '.claude', 'projects', '-tmp-work');
    mkdirSync(projectDir, { recursive: true });
    // Pre-existing recent transcript from another Claude session in the same cwd
    const oldFile = join(projectDir, 'old-other-session.jsonl');
    writeFileSync(oldFile, JSON.stringify({
      type: 'assistant',
      uuid: 'old_1',
      message: { id: 'm_old', content: [{ type: 'text', text: 'WRONG_OLD_SESSION_TEXT' }] }
    }) + '\n');

    const newFile = join(projectDir, 'fresh-new-session.jsonl');
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        setTimeout(() => {
          writeFileSync(newFile, JSON.stringify({
            type: 'assistant',
            uuid: 'new_1',
            message: { id: 'm_new', content: [{ type: 'text', text: 'EXACT_NEW_SESSION_TEXT' }] }
          }) + '\n');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 30);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('claude'), {
      sessionId: 'ses_claude_fresh_exclude',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    // Must NOT hijack oldFile during fresh start
    expect(driver.getEngineMeta().transcriptPath).toBeUndefined();

    await driver.send('hello fresh session');
    expect(driver.getEngineMeta().transcriptSource).toBe('claude-jsonl');
    expect(driver.getEngineMeta().transcriptPath).toBe(newFile);
    const texts = events.filter(e => e.type === 'text').map(e => String(e.data.text));
    expect(texts).toEqual(['EXACT_NEW_SESSION_TEXT']);

    await driver.stop({ discardSession: true });
  });

  it('ignores transient mid-turn idle flickers while CLI is still Generating/Working and waits for true done + JSONL reply (BUG-17)', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-flicker-'));
    const dayDir = join(tempHome, '.codex', 'sessions', '2026', '11', '28');
    mkdirSync(dayDir, { recursive: true });
    const rolloutFile = join(dayDir, 'rollout-flicker-test.jsonl');

    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        // Step 1: CLI starts working and shows spinner, then briefly flickers to `idle` mid-turn!
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, '• Working (1s • esc to interrupt)');
          writeFileSync(rolloutFile, [
            JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'fc_1', name: 'exec_command', arguments: '{"cmd":"cat package.json"}' } }),
            ''
          ].join('\n'));
          helpers.setStatus(pane.pane.pane_id, 'idle');
        }, 20);
        // Step 2: 200ms later, tool completes and real assistant answer arrives, then `done`
        setTimeout(() => {
          helpers.setStatus(pane.pane.pane_id, 'working');
          appendFileSync(rolloutFile, [
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc_1', output: '{"name":"demo"}' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FINAL_CLEAN_CODEX_ANSWER' }] } }),
            ''
          ].join('\n'));
          helpers.appendOutput(pane.pane.pane_id, 'FINAL_CLEAN_CODEX_ANSWER');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 220);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('codex'), {
      sessionId: 'ses_codex_flicker',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    await driver.send('check package.json');

    expect(driver.getEngineMeta().transcriptSource).toBe('codex-jsonl');
    const texts = events.filter(e => e.type === 'text').map(e => String(e.data.text));
    expect(texts).toEqual(['FINAL_CLEAN_CODEX_ANSWER']);
    expect(events.some(e => e.type === 'tool_call' && e.data.name === 'exec_command')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.status === 'completed')).toBe(true);
    // BUG-19: JSONL sidecar mode must not pollute the timeline with redundant raw_terminal snapshots
    expect(events.some(e => e.type === 'raw_terminal')).toBe(false);

    await driver.stop({ discardSession: true });
  });

  it('strips pure TUI status-bar chrome in PTY-only fallback mode while keeping real terminal output (BUG-19)', async () => {
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        setTimeout(() => {
          // Pure footer/status chrome redraw — must be filtered out completely
          helpers.appendOutput(pane.pane.pane_id, [
            '────────────────────────',
            '▸▸ bypass permissions on (shift+tab to cycle) · esc to interrupt',
            '← for agents · ? for shortcuts ⚠ 1 warning · f2 to view',
            '~/workspace/agent-dock-herder · feat/herder-engine'
          ].join('\n'));
        }, 15);
        setTimeout(() => {
          // Real meaningful terminal output + trailing TUI footer chrome
          helpers.appendOutput(pane.pane.pane_id, [
            'Running repository audit...',
            'All 3 checks passed.',
            '▸▸ bypass permissions on (shift+tab to cycle)'
          ].join('\n'));
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 70);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('kimi'), {
      sessionId: 'ses_kimi_clean_pty',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 25,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    await driver.send('audit repo');

    const rawEvents = events.filter(e => e.type === 'raw_terminal');
    expect(rawEvents.length).toBeGreaterThanOrEqual(1);
    const combinedRaw = rawEvents.map(e => String(e.data.text)).join('\n');
    expect(combinedRaw).toContain('Running repository audit...');
    expect(combinedRaw).toContain('All 3 checks passed.');
    expect(combinedRaw).not.toContain('bypass permissions on');
    expect(combinedRaw).not.toContain('for shortcuts');
    expect(combinedRaw).not.toContain('feat/herder-engine');

    await driver.stop({ discardSession: true });
  });

  it('runs Trae CLI (traecli) end-to-end in Herdr pane-shell mode with traecli-jsonl sidecar, zero raw_terminal noise, and re-attach support', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-trae-'));
    const rolloutDir = join(tempHome, '.trae', 'cli', 'sessions', '2026', '11', '29');
    mkdirSync(rolloutDir, { recursive: true });
    // Pre-existing rollout from another session must be excluded
    const staleRollout = join(rolloutDir, 'rollout-2026-11-29-stale.jsonl');
    writeFileSync(staleRollout, JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }) + '\n');

    const freshRollout = join(rolloutDir, 'rollout-2026-11-29-fresh.jsonl');
    server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI v0.217.0 ready\n› ');
          return;
        }
        // User prompt submitted into Trae CLI shell pane
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `› ${input.text}\n• Working (1s • esc to interrupt)`);
          writeFileSync(freshRollout, [
            JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Reading package.json via Trae CLI' }] } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'trae_fc_1', name: 'Read', arguments: '{"path":"package.json"}' } }),
            ''
          ].join('\n'));
        }, 15);
        setTimeout(() => {
          appendFileSync(freshRollout, [
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'trae_fc_1', output: '{"name":"agent-dock"}' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'trae_m1', content: [{ type: 'output_text', text: 'Trae CLI verified package.json cleanly.' }] } }),
            JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'trae_r1', turn_token_usage: { input_tokens: 600, output_tokens: 90, cached_input_tokens: 200, total_tokens: 690 } } }),
            ''
          ].join('\n'));
          pane.buffer = 'TRAE CLI v0.217.0 ready\nTrae CLI verified package.json cleanly.\n› ';
          pane.revision += 1;
        }, 70);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];

    const driver = new HerdrAgentDriver(
      makeAgent('trae', { command: 'traecli', args: ['acp', 'serve'], model: 'doubao-seed' }),
      {
        sessionId: 'ses_trae_herdr_1',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tempHome,
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        onEvent: evt => events.push(evt)
      }
    );

    await driver.start();
    const pane = server.listPanes()[0]!;
    expect(pane.agent).toBeUndefined(); // Launched via pane-shell, NOT native agent.start
    expect(pane.receivedInputs[0]?.text).toContain('exec traecli --dangerously-bypass-approvals-and-sandbox --model doubao-seed');
    expect(pane.receivedInputs[0]?.text).not.toContain('acp serve');
    expect(driver.getEngineMeta().launchMode).toBe('pane-shell');
    expect(driver.getEngineMeta().agentKind).toBe('traecli');

    await driver.send('check package.json');

    expect(driver.getEngineMeta().transcriptSource).toBe('traecli-jsonl');
    expect(driver.getEngineMeta().transcriptPath).toBe(freshRollout);
    expect(events.some(e => e.type === 'thinking' && e.data.text === 'Reading package.json via Trae CLI')).toBe(true);
    expect(events.some(e => e.type === 'tool_call' && e.data.name === 'Read')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.status === 'completed')).toBe(true);
    expect(events.some(e => e.type === 'turn_usage' && e.data.source === 'herder-sidecar:traecli-jsonl' && e.data.totalTokens === 690)).toBe(true);
    expect(events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['Trae CLI verified package.json cleanly.']);
    expect(events.some(e => e.type === 'raw_terminal')).toBe(false);

    // Re-attach after daemon restart must reuse existing shell pane via pane.get
    const savedMeta = driver.getEngineMeta();
    await driver.stop({ discardSession: false });
    expect(server.listPanes()).toHaveLength(1);

    const reattached = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
      sessionId: 'ses_trae_herdr_1',
      initialMeta: savedMeta,
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      paneShellSettleMs: 10,
      paneShellStartupTimeoutMs: 400,
      onEvent: () => undefined
    });
    await reattached.start();
    expect(server.listPanes()).toHaveLength(1);
    expect(reattached.getEngineMeta().paneId).toBe(savedMeta.paneId);
    expect(reattached.getEngineMeta().launchMode).toBe('pane-shell');
    await reattached.stop({ discardSession: true });
  });

  it('handles pane-shell startup blocked prompt (e.g. Trae folder trust / login) and unblocks via pane.send_keys', async () => {
    server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'Do you trust this workspace?\n[Enter] Trust and continue');
          return;
        }
        setTimeout(() => {
          pane.buffer = `› ${input.text}\nTrae PTY answer after trust.`;
          pane.revision += 1;
        }, 25);
      },
      onSendKeys: (pane, keys) => {
        if (keys.includes('enter')) {
          pane.buffer = 'TRAE CLI ready\n› ';
          pane.revision += 1;
        }
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
      sessionId: 'ses_trae_blocked',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      paneShellSettleMs: 10,
      paneShellStartupTimeoutMs: 400,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    expect(driver.getEngineMeta().blocked).toBe(true);
    expect(events.some(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked')).toBe(true);

    const sendPromise = driver.send('hello trae');
    await new Promise(resolve => setTimeout(resolve, 90));
    await driver.sendKeys(['enter']);
    await sendPromise;

    const pane = server.listPanes()[0]!;
    expect(pane.receivedKeys).toContainEqual(['enter']);
    expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('Trae PTY answer after trust.');
    expect(driver.getEngineMeta().blocked).toBe(false);
    await driver.stop({ discardSession: true });
  });

  it('unblocks pane-shell startup blocked prompt automatically when user clears it directly in Live Terminal without sendKeys', async () => {
    server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'Login to TRAE CLI\nPress Enter to sign in');
          return;
        }
        setTimeout(() => {
          pane.buffer = `› ${input.text}\nTrae answered after Live Terminal sign-in.`;
          pane.revision += 1;
        }, 25);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
      sessionId: 'ses_trae_live_unblock',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      paneShellSettleMs: 10,
      paneShellStartupTimeoutMs: 400,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    expect(driver.getEngineMeta().blocked).toBe(true);

    const sendPromise = driver.send('check repo');
    await new Promise(resolve => setTimeout(resolve, 160));
    // Staying blocked before prompt submission must NOT flood engine_meta events on every poll
    expect(events.filter(e => e.type === 'engine_meta' && e.data?.blocked === true).length).toBeLessThanOrEqual(3);
    // Simulate real keyboard interaction in Live Terminal PTY clearing the login prompt directly
    const pane = server.listPanes()[0]!;
    pane.buffer = 'TRAE CLI signed in\n› ';
    pane.revision += 1;

    await sendPromise;
    expect(driver.getEngineMeta().blocked).toBe(false);
    expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('Trae answered after Live Terminal sign-in.');
    await driver.stop({ discardSession: true });
  });

  it('completes turns cleanly for Herdr-native CLIs whose status stays idle (e.g. omp) when JSONL sidecar emits text + usage', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-omp-idle-'));
    const ompDir = join(tempHome, '.omp', 'agent', 'sessions', '-tmp-work');
    mkdirSync(ompDir, { recursive: true });
    const ompFile = join(ompDir, '2026-11-29T01-33-00Z_omp-live.jsonl');

    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        // Simulate Herdr without an omp.toml rule: agent_status immediately stays `idle` without `done`!
        helpers.setStatus(pane.pane.pane_id, 'idle');
        setTimeout(() => {
          writeFileSync(ompFile, [
            JSON.stringify({ type: 'session', version: 3, id: 'omp-live', cwd: '/tmp/work' }),
            JSON.stringify({
              type: 'message',
              id: 'm_omp_1',
              message: {
                role: 'assistant',
                responseId: 'resp_omp_1',
                content: [
                  { type: 'thinking', thinking: 'Reading root package.json' },
                  { type: 'text', text: 'OMP replied cleanly via omp-jsonl!' }
                ],
                usage: { input: 500, output: 40, cacheRead: 200, cacheWrite: 0, totalTokens: 740, reasoningTokens: 12 }
              }
            }),
            ''
          ].join('\n'));
        }, 25);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('omp'), {
      sessionId: 'ses_omp_idle_sidecar',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      turnTimeoutMs: 4_000,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    await driver.send('check package.json');

    expect(driver.getEngineMeta().transcriptSource).toBe('omp-jsonl');
    expect(events.some(e => e.type === 'thinking' && e.data.text === 'Reading root package.json')).toBe(true);
    expect(events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['OMP replied cleanly via omp-jsonl!']);
    expect(events.some(e => e.type === 'turn_usage' && e.data.source === 'herder-sidecar:omp-jsonl' && e.data.totalTokens === 740)).toBe(true);
    await driver.stop({ discardSession: true });
  });

  it('keeps a long turn alive while it keeps producing output past the configured timeout', async () => {
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'working');
        for (let index = 0; index < 8; index++) {
          setTimeout(() => helpers.appendOutput(pane.pane.pane_id, `progress ${index}\n`), 120 * (index + 1));
        }
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, 'LONG_TASK_DONE\n');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 1_150);
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('muse'), {
      sessionId: 'ses_long_activity',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 40,
      turnTimeoutMs: 700,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    await expect(driver.send('keep making progress')).resolves.toBeUndefined();
    expect(events.some(event => String(event.data?.text ?? '').includes('LONG_TASK_DONE'))).toBe(true);
    await driver.stop({ discardSession: true });
  });

  it('reports an idle timeout only after the configured window without activity', async () => {
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'working');
      }
    });
    const socketPath = await server.listen();
    const driver = new HerdrAgentDriver(makeAgent('muse'), {
      sessionId: 'ses_idle_timeout',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 40,
      turnTimeoutMs: 300,
      onEvent: () => {}
    });

    await driver.start();
    await expect(driver.send('never answer')).rejects.toThrow(/idle timed out: no output or tool activity for 300ms/);
    await driver.stop({ discardSession: true });
  });

  it('interrupts with Esc first and clears restored TUI prompt line via Ctrl+E/Ctrl+U before the next turn (BUG-23)', async () => {
    const promptsReceived: string[] = [];
    let inputLineBuffer = '';
    server = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        const effective = inputLineBuffer ? `${inputLineBuffer}${text}` : text;
        inputLineBuffer = '';
        promptsReceived.push(effective);
        if (effective.includes('sleep 25')) {
          helpers.setStatus(pane.pane.pane_id, 'working');
          // Simulate Claude Code restoring the cancelled prompt into its input box when interrupted
          return;
        }
        helpers.setStatus(pane.pane.pane_id, 'working');
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `CLEAN_FOLLOWUP: ${effective}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 20);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('esc')) {
          helpers.setStatus(pane.pane.pane_id, 'idle');
          // Simulate Claude Code putting the cancelled prompt back into `❯` input box 10ms after Esc
          setTimeout(() => { inputLineBuffer = 'sleep 25 leftover '; }, 10);
        }
        if (keys.includes('ctrl+u')) {
          inputLineBuffer = '';
        }
      }
    });

    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('claude'), {
      sessionId: 'ses_bug23_interrupt',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    const firstTurn = driver.send('sleep 25');
    await new Promise(resolve => setTimeout(resolve, 40));
    await driver.interrupt();
    await firstTurn;

    const pane = server.listPanes()[0]!;
    expect(pane.receivedKeys[0]).toEqual(['esc']);
    expect(pane.receivedKeys).toContainEqual(['ctrl+e', 'ctrl+u']);
    expect(pane.receivedKeys.some(seq => seq.includes('ctrl+c'))).toBe(false);

    // Follow-up turn must NOT concatenate leftover Turn 1 text!
    await driver.send('STOP_RECOVER_OK');
    expect(promptsReceived).toEqual(['sleep 25', 'STOP_RECOVER_OK']);
    expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('CLEAN_FOLLOWUP: STOP_RECOVER_OK');
    await driver.stop({ discardSession: true });
  });

  it('derives nativeSessionId from discovered JSONL transcript filename and passes --resume when pane is recreated (BUG-24)', async () => {
    tempHome = mkdtempSync(join(tmpdir(), 'herdr-driver-bug24-'));
    const cwd = '/tmp/work';
    const realSanitized = '/private/tmp/work'.replace(/[^A-Za-z0-9]/g, '-');
    const claudeDir = join(tempHome, '.claude', 'projects', realSanitized);
    mkdirSync(claudeDir, { recursive: true });
    const nativeUuid = '37b06f82-4369-4d98-beac-764ca3b33473';
    const transcriptFile = join(claudeDir, `${nativeUuid}.jsonl`);

    const startArgvs: string[][] = [];
    server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'working');
        setTimeout(() => {
          writeFileSync(transcriptFile, `${JSON.stringify({
            type: 'assistant',
            message: { id: 'm1', content: [{ type: 'text', text: 'BUG-24 tracked!' }] }
          })}\n`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 25);
      }
    });
    const socketPath = await server.listen();

    const driver1 = new HerdrAgentDriver(makeAgent('claude', { cwd }), {
      sessionId: 'ses_bug24_resume',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: () => undefined
    });
    await driver1.start();
    await driver1.send('hello bug24');
    const savedMeta = driver1.getEngineMeta();
    expect(savedMeta.transcriptSource).toBe('claude-jsonl');
    expect(savedMeta.nativeSessionId).toBe(nativeUuid);
    // Simulate pane lost (e.g. Herdr server/machine restart)
    await driver1.stop({ discardSession: true });
    expect(server.listPanes()).toHaveLength(0);

    // Tier-2 resume: new driver initialized with savedMeta must recreate pane with `--resume <nativeUuid>`
    const driver2 = new HerdrAgentDriver(makeAgent('claude', { cwd }), {
      sessionId: 'ses_bug24_resume',
      initialMeta: savedMeta,
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
      homeDir: tempHome,
      pollIntervalMs: 30,
      onEvent: () => undefined
    });
    await driver2.start();
    const recreatedPane = server.listPanes()[0]!;
    startArgvs.push(recreatedPane.args);
    expect(startArgvs[0]).toContain('--resume');
    expect(startArgvs[0]).toContain(nativeUuid);
    await driver2.stop({ discardSession: true });
  });

  it('resolves Tier A trust_folder semantically by reading live pane cursor and navigating up from "2. No, exit" before Enter (BUG-22)', async () => {
    let selectedIdx = 1; // Starts on `2. No, exit`!
    server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, [
            'Do you trust the files in this folder?',
            '/tmp/bug22-workspace',
            '  1. Yes, proceed',
            '❯ 2. No, exit'
          ].join('\n'));
          return;
        }
        setTimeout(() => {
          pane.buffer = `› ${input.text}\nSemantic trust succeeded!`;
          pane.revision += 1;
        }, 25);
      },
      onSendKeys: (pane, keys) => {
        if (keys.includes('up')) {
          selectedIdx = 0;
          pane.buffer = [
            'Do you trust the files in this folder?',
            '/tmp/bug22-workspace',
            '❯ 1. Yes, proceed',
            '  2. No, exit'
          ].join('\n');
          pane.revision += 1;
        } else if (keys.includes('enter') && selectedIdx === 0) {
          pane.buffer = 'CLI ready\n› ';
          pane.revision += 1;
        }
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
      sessionId: 'ses_bug22_semantic_trust',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      paneShellSettleMs: 10,
      paneShellStartupTimeoutMs: 400,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    const blockedEvt = events.find(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked');
    expect(blockedEvt?.data.blockedKind).toBe('trust_folder');
    expect(blockedEvt?.data.blockedTier).toBe('semantic');
    expect(blockedEvt?.data.previewReady).toBe(true);

    const sendPromise = driver.send('check files');
    await new Promise(resolve => setTimeout(resolve, 60));
    const ok = await driver.resolvePermission(String(blockedEvt!.data.id), true);
    expect(ok).toBe(true);
    await sendPromise;

    const pane = server.listPanes()[0]!;
    const upIdx = pane.receivedKeys.findIndex(k => k.includes('up'));
    const enterIdx = pane.receivedKeys.findIndex(k => k.includes('enter'));
    expect(upIdx).toBeGreaterThanOrEqual(0);
    expect(enterIdx).toBeGreaterThan(upIdx);
    expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('Semantic trust succeeded!');
    await driver.stop({ discardSession: true });
  });

  it('detects pane-shell "Update available! 0.117.0 -> 0.118.0" prompt and semantically navigates down to Skip before Enter', async () => {
    let selectedIdx = 0; // Starts on `1. Update now`
    server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, [
            '✨ Update available! 0.117.0 -> 0.118.0',
            '› 1. Update now',
            '  2. Skip',
            '  3. Skip until next version'
          ].join('\n'));
          return;
        }
        setTimeout(() => {
          pane.buffer = `› ${input.text}\nSkipped update and answered!`;
          pane.revision += 1;
        }, 25);
      },
      onSendKeys: (pane, keys) => {
        if (keys.includes('down')) {
          selectedIdx = Math.min(2, selectedIdx + 1);
        } else if (keys.includes('enter') && selectedIdx === 1) {
          pane.buffer = 'CLI ready\n› ';
          pane.revision += 1;
        }
      }
    });
    const socketPath = await server.listen();
    const events: HerdrDriverEvent[] = [];
    const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
      sessionId: 'ses_cli_update_semantic',
      settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
      pollIntervalMs: 30,
      paneShellSettleMs: 10,
      paneShellStartupTimeoutMs: 400,
      onEvent: evt => events.push(evt)
    });

    await driver.start();
    const blockedEvt = events.find(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked');
    expect(blockedEvt?.data.blockedKind).toBe('cli_update');
    expect(blockedEvt?.data.blockedTier).toBe('semantic');

    const sendPromise = driver.send('check branch');
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(await driver.resolvePermission(String(blockedEvt!.data.id), true)).toBe(true);
    await sendPromise;

    const pane = server.listPanes()[0]!;
    const downIdx = pane.receivedKeys.findIndex(k => k.includes('down'));
    const enterIdx = pane.receivedKeys.findIndex(k => k.includes('enter'));
    expect(downIdx).toBeGreaterThanOrEqual(0);
    expect(enterIdx).toBeGreaterThan(downIdx);
    expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('Skipped update and answered!');
    await driver.stop({ discardSession: true });
  });
});

describe('detectPaneShellBlockedReason', () => {
  it('recognizes Claude Code login method selector as a sign-in block', () => {
    const screen = [
      'Welcome to Claude Code v2.1.332',
      'Claude Code can be used with your Claude subscription or billed based on API usage.',
      'Select login method:',
      '❯ 1. Claude account with subscription · Individual, Team, or Enterprise',
      '  2. Anthropic Console account · API usage billing',
      '  3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI'
    ].join('\n');
    expect(detectPaneShellBlockedReason(screen)).toBe('CLI requires sign-in in Live Terminal');
  });

  it('recognizes Claude Code bypass-permissions warning as a confirmation block', () => {
    const screen = [
      ' WARNING: Claude Code running in Bypass Permissions mode',
      ' By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.',
      ' ❯ No, exit',
      '   Yes, I accept',
      ' Enter to confirm · Esc to cancel'
    ].join('\n');
    expect(detectPaneShellBlockedReason(screen)).toBe('Permission confirmation required');
  });

  it('ignores a stale bypass screen once the CLI has exited back to the shell prompt', () => {
    const screen = [
      '  WARNING: Claude Code running in Bypass Permissions mode',
      '  In Bypass Permissions mode, Claude Code will not ask for your approval before running commands.',
      '  By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.',
      '  ❯ No, exit',
      '    Yes, I accept',
      '  Enter to confirm · Esc to cancel',
      'codeax@codeaxdeAir trust-test-5 %'
    ].join('\n');
    expect(detectPaneShellBlockedReason(screen)).toBeUndefined();
  });

  it('ignores passive OMP startup Update Available banners, active OMP spinners, and stale scrollback above completed turns', () => {
    const ompPassiveBanner = [
      'Tip: Press ⌃R to search your prompt history and reuse a past message',
      ' What\'s New',
      ' Updated to v19.8.6 · 34 changes across 3 releases',
      ' 6 added · 4 changed · 1 removed · 23 fixed · +16 earlier releases · Use /changelog full for history.',
      ' Update Available',
      ' New version 19.8.14 is available. Run: omp update',
      ' π > ⬢ Coze-2.2-Turbo (Max) > 📁 ~/workspace/agent-dock > ⑂ main ?1 ▶─2%──┃──1M─',
      '╰─                                                                 ⇧⇥ to change thinking effort'
    ].join('\n');
    expect(detectPaneShellBlockedReason(ompPassiveBanner)).toBeUndefined();

    const ompWorkingScreen = [
      ' Update Available',
      ' New version 19.8.14 is available. Run: omp update',
      ' hello',
      '  ⎋ Working…',
      ' ⠋ 0s > ⬢ Coze-2.2-Turbo (Max) > 📁 ~/workspace/agent-dock'
    ].join('\n');
    expect(detectPaneShellBlockedReason(ompWorkingScreen)).toBeUndefined();

    const ompReadingSkillSpinner = [
      ' Update Available',
      ' New version 19.8.14 is available. Run: omp update',
      ' ◔ Reading self-update skill',
      ' ⠇ 7s ● Coze-2.2-Turbo (Max) ~/workspace/agent-dock'
    ].join('\n');
    expect(detectPaneShellBlockedReason(ompReadingSkillSpinner)).toBeUndefined();

    const ompStaleAfterTurn = [
      ' Update Available',
      ' New version 19.8.14 is available. Run: omp update',
      ' Hello. What would you like to work on in AgentDock?',
      ' ⏱ 4.8s · 23K tok this turn',
      ' π > ⬢ Coze-2.2-Turbo (Max) > 📁 ~/workspace/agent-dock'
    ].join('\n');
    expect(detectPaneShellBlockedReason(ompStaleAfterTurn)).toBeUndefined();

    // Real interactive update modal must STILL be detected
    const realCodexUpdateModal = [
      '✨ Update available! 0.117.0 -> 0.118.0',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version'
    ].join('\n');
    expect(detectPaneShellBlockedReason(realCodexUpdateModal)).toBe('CLI update prompt');
  });
});

describe('userTurnMatchesPrompt', () => {
  it('matches exact and prefixed prompts while rejecting foreign or short-substring mismatches', () => {
    expect(userTurnMatchesPrompt('更新下你自己', '更新下你自己')).toBe(true);
    expect(userTurnMatchesPrompt('<system-reminder>cwd</system-reminder>\n更新下你自己', '更新下你自己')).toBe(true);
    expect(userTurnMatchesPrompt('System prompt header\n\nhello', 'hello', 'System prompt header\n\nhello')).toBe(true);
    expect(userTurnMatchesPrompt('hi>', '更新下你自己')).toBe(false);
    expect(userTurnMatchesPrompt('hello', '更新下你自己')).toBe(false);
    expect(userTurnMatchesPrompt('hi>', 'hi')).toBe(false);
    expect(userTurnMatchesPrompt('hi', 'hi')).toBe(true);
  });
});

describe('HerdrAgentDriver herdr-native pane blocking', () => {
  it('upgrades a startup status block to a semantic card from the real pane screen', async () => {
    const server = new MockHerdrServer({
      startBlocked: true,
      initialPaneBuffer: [
        'WARNING: Claude Code running in Bypass Permissions mode',
        'In Bypass Permissions mode, Claude Code will not ask for your approval before running commands.',
        '❯ No, exit',
        '  Yes, I accept',
        'Enter to confirm · Esc to cancel'
      ].join('\n')
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('claude', { command: 'claude' }), {
        sessionId: 'ses_claude_status_block',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        onEvent: evt => events.push(evt)
      });
      await driver.start();
      await new Promise(resolve => setTimeout(resolve, 500));
      const pending = [...events].reverse().find(e => e.type === 'permission_request' && e.data?.status === 'pending');
      expect(pending?.data.blockedKind).not.toBe('unknown');
      expect(pending?.data.blockedTier).toBe('semantic');
      expect(String(pending?.data.preview ?? '')).toContain('Bypass Permissions mode');
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('turns a rejected startup prompt that exits the CLI into a cancelled turn', async () => {
    const server = new MockHerdrServer({
      startBlocked: true,
      onSendKeys: (pane, keys) => {
        if (keys.some(key => key === 'enter' || key === 'esc')) pane.agent = undefined;
      }
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('claude', { command: 'claude' }), {
        sessionId: 'ses_claude_reject_exit',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        onEvent: evt => events.push(evt)
      });
      await driver.start();
      const pane = server.listPanes()[0]!;
      pane.buffer = [
        'Do you trust the files in this folder?',
        '/tmp/reject-exit',
        '❯ No, exit',
        '  Yes, I trust this folder'
      ].join('\n');

      const sendResult = driver.send('hello').catch(error => error as Error);
      await new Promise(resolve => setTimeout(resolve, 300));
      const blocked = events.find(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked');
      expect(blocked).toBeTruthy();
      expect(await driver.resolvePermission(String(blocked!.data.id), false)).toBe(true);

      const error = await sendResult;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('CLI exited after the interactive prompt was cancelled');
      expect(events.some(e => e.type === 'completed' && e.data?.stopReason === 'cancelled')).toBe(true);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('keeps the full Bypass Permissions warning in the confirm card preview', async () => {
    const server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'working');
        helpers.appendOutput(pane.pane.pane_id, [
          '──────────────────────────────',
          '  WARNING: Claude Code running in Bypass Permissions mode',
          '',
          '  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous',
          '  commands.',
          '  This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be',
          '  restored if damaged.',
          '',
          '  By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.',
          '',
          '  ❯ No, exit',
          '    Yes, I accept',
          '',
          '  Enter to confirm · Esc to cancel'
        ].join('\n'));
        helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Permission confirmation required' } });
      }
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('claude', { command: 'claude' }), {
        sessionId: 'ses_claude_bypass',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        onEvent: evt => events.push(evt)
      });
      await driver.start();
      void driver.send('hello').catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 700));

      const blocked = events.find(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked');
      expect(blocked?.data.blockedKind).toBe('confirm');
      const preview = String(blocked?.data.preview ?? '');
      expect(preview).toContain('WARNING: Claude Code running in Bypass Permissions mode');
      expect(preview).toContain('Yes, I accept');
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('surfaces Claude Code login prompt as a login block instead of spinning forever', async () => {
    const server = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'working');
        helpers.appendOutput(pane.pane.pane_id, [
          'Welcome to Claude Code v2.1.332',
          'Select login method:',
          '❯ 1. Claude account with subscription',
          '  2. Anthropic Console account',
          '  3. 3rd-party platform'
        ].join('\n'));
      }
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('claude', { command: 'claude' }), {
        sessionId: 'ses_claude_login',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        onEvent: evt => events.push(evt)
      });
      await driver.start();
      void driver.send('hello').catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 250));

      const blocked = events.find(e => e.type === 'permission_request' && e.data?.source === 'herder_blocked');
      expect(blocked?.data.blockedKind).toBe('login');
      expect(JSON.stringify(blocked?.data)).toContain('Select login method');
      expect(driver.getEngineMeta().blocked).toBe(true);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('isolates multi-turn OMP JSONL sidecar boundaries: drops foreign Live Terminal turns (hi>) and late prior-turn flushes without completing Turn 2 early', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'herdr-omp-turn-sync-'));
    const ompDir = join(tmpHome, '.omp', 'agent', 'sessions', '-tmp-work');
    mkdirSync(ompDir, { recursive: true });
    const ompFile = join(ompDir, '2026-12-24T13-40-26-585Z_01a2a848-1759-75f0-b5d1-c95093f1f380.jsonl');

    let promptCount = 0;
    const server = new MockHerdrServer({
      initialPaneBuffer: [
        ' What\'s New',
        ' Updated to v19.8.6 · 34 changes across 3 releases',
        ' Update Available',
        ' New version 19.8.14 is available. Run: omp update',
        ' π > ⬢ Coze-2.2-Turbo (Max) > 📁 /tmp/work'
      ].join('\n'),
      onPrompt: (pane, text, helpers) => {
        promptCount += 1;
        // OMP has no native Herdr status rule so status stays idle throughout
        helpers.setStatus(pane.pane.pane_id, 'idle');
        if (promptCount === 1) {
          // OMP creates its session JSONL after driver.start() snapshots pre-existing files
          writeFileSync(ompFile, `${JSON.stringify({ type: 'session', version: 3, id: '01a2a848-1759-75f0-b5d1-c95093f1f380', cwd: '/tmp/work' })}\n`);
          setTimeout(() => {
            appendFileSync(ompFile, [
              JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text }] } }),
              JSON.stringify({
                type: 'message',
                id: 'a1',
                message: {
                  role: 'assistant',
                  content: [
                    { type: 'thinking', thinking: 'Respond to hello' },
                    { type: 'text', text: 'Hello. What would you like to work on in AgentDock?' }
                  ]
                }
              }),
              ''
            ].join('\n'));
          }, 20);
          return;
        }
        // Turn 2 ("更新下你自己"):
        // 1) A foreign manual terminal turn ("hi>") flushes right AFTER Turn 2 is submitted!
        setTimeout(() => {
          appendFileSync(ompFile, [
            JSON.stringify({ type: 'message', id: 'u_foreign', message: { role: 'user', content: [{ type: 'text', text: 'hi>' }] } }),
            JSON.stringify({
              type: 'message',
              id: 'a_foreign',
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'We need respond to user "hi>"' },
                  { type: 'text', text: 'Hi. What would you like to do in AgentDock?' }
                ]
              }
            }),
            ''
          ].join('\n'));
          // Stale completion_seq / idle flicker from `hi>` finishing!
          helpers.setStatus(pane.pane.pane_id, 'idle');
        }, 25);
        // 2) Then OMP starts Turn 2 ("更新下你自己"), invokes a tool, displays OMP spinner, and finally replies!
        setTimeout(() => {
          pane.buffer = '更新下你自己\n◔ Reading self-update skill\n⠇ 7s ● Coze-2.2-Turbo (Max)';
          pane.revision += 1;
          appendFileSync(ompFile, [
            JSON.stringify({ type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text }] } }),
            JSON.stringify({
              type: 'message',
              id: 'a2_tool',
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'The user says 更新下你自己' },
                  { type: 'toolCall', id: 'tc_upd', name: 'read', arguments: { path: 'SKILL.md' } }
                ]
              }
            }),
            JSON.stringify({
              type: 'message',
              id: 'tr_upd',
              message: { role: 'toolResult', toolCallId: 'tc_upd', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false }
            }),
            ''
          ].join('\n'));
        }, 180);
        // 3) Final Turn 2 answer arrives after spinner clears
        setTimeout(() => {
          appendFileSync(ompFile, JSON.stringify({
            type: 'message',
            id: 'a2_final',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: '已完成 AgentDock 自更新检查。' }]
            }
          }) + '\n');
          pane.buffer = '更新下你自己\n已完成 AgentDock 自更新检查。\n⏱ 6.2s · 25K tok this turn\nπ > ⬢ Coze-2.2-Turbo (Max)';
          pane.revision += 1;
        }, 360);
      }
    });

    try {
      const socketPath = await server.listen();
      const turn1Events: HerdrDriverEvent[] = [];
      const turn2Events: HerdrDriverEvent[] = [];
      let currentBucket = turn1Events;

      const driver = new HerdrAgentDriver(makeAgent('omp'), {
        sessionId: 'ses_omp_turn_sync',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tmpHome,
        pollIntervalMs: 30,
        turnTimeoutMs: 5_000,
        onEvent: evt => currentBucket.push(evt)
      });

      await driver.start();
      // Passive OMP update banner must NEVER trigger a false blocked card!
      expect(driver.getEngineMeta().blocked).toBe(false);
      expect(turn1Events.some(e => e.type === 'permission_request')).toBe(false);

      await driver.send('hello');
      expect(turn1Events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual([
        'Hello. What would you like to work on in AgentDock?'
      ]);
      expect(turn1Events.some(e => e.type === 'permission_request')).toBe(false);

      // Write a stale late-flushed line from between turns BEFORE Turn 2 starts — must be silently drained!
      appendFileSync(ompFile, JSON.stringify({
        type: 'message',
        id: 'a1_late_stale',
        message: { role: 'assistant', content: [{ type: 'text', text: 'STALE_BETWEEN_TURNS_LEAK' }] }
      }) + '\n');

      currentBucket = turn2Events;
      await driver.send('更新下你自己');

      const turn2Texts = turn2Events.filter(e => e.type === 'text').map(e => String(e.data.text));
      expect(turn2Texts).toEqual(['已完成 AgentDock 自更新检查。']);
      expect(turn2Texts).not.toContain('Hi. What would you like to do in AgentDock?');
      expect(turn2Texts).not.toContain('STALE_BETWEEN_TURNS_LEAK');
      expect(turn2Events.some(e => e.type === 'thinking' && String(e.data.text).includes('hi>'))).toBe(false);
      expect(turn2Events.some(e => e.type === 'tool_call' && e.data.name === 'read')).toBe(true);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('HerdrAgentDriver turn idle-timeout and busy tracking (Issue #185)', () => {
  it('times out a pane-shell turn when a frozen spinner stays visible without output or sidecar progress (Issue #185)', async () => {
    const server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI ready\n› ');
          return;
        }
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `› ${input.text}\n• Working (1s • esc to interrupt)`);
        }, 15);
      }
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
        sessionId: 'ses_frozen_spinner_timeout',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        turnTimeoutMs: 350,
        onEvent: evt => events.push(evt)
      });

      await driver.start();
      await expect(driver.send('hang on spinner')).rejects.toThrow(/Herdr turn idle timed out: no output or tool activity for 350ms/);
      expect(events.some(e => e.type === 'completed')).toBe(false);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('keeps a pane-shell turn alive past turnTimeoutMs while its spinner animates and waits quietMs after busy clears before completing', async () => {
    const server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI ready\n› ');
          return;
        }
        const frames = [20, 150, 280, 410, 540];
        frames.forEach((delay, idx) => {
          setTimeout(() => {
            pane.buffer = `• Working (${idx + 1}s • esc to interrupt)\n› `;
            pane.revision += 1;
          }, delay);
        });
        // Spinner disappears above static prompt line (zero suffix diff) > quietMs after last frame,
        // then final output arrives within quietMs of lastBusyAtMs.
        setTimeout(() => {
          pane.buffer = '› ';
          pane.revision += 1;
        }, 700);
        setTimeout(() => {
          pane.buffer = 'TRAE CLI ready\nANIMATED_SPINNER_DONE\n› ';
          pane.revision += 1;
        }, 760);
      }
    });
    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
        sessionId: 'ses_animated_spinner_alive',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        turnTimeoutMs: 420,
        onEvent: evt => events.push(evt)
      });

      await driver.start();
      await expect(driver.send('run animated spinner task')).resolves.toBeUndefined();
      expect(events.filter(e => e.type === 'text').map(e => String(e.data.text)).join('\n')).toContain('ANIMATED_SPINNER_DONE');
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('times out a pane-shell turn on a stalled unclosed sidecar tool call after toolCallIdleTimeoutMs', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'herdr-stuck-tool-'));
    const rolloutDir = join(tmpHome, '.trae', 'cli', 'sessions', '2026', '12', '25');
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutFile = join(rolloutDir, 'rollout-stuck-tool.jsonl');

    const server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI ready\n› ');
          return;
        }
        setTimeout(() => {
          writeFileSync(rolloutFile, [
            JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'stuck_tc_1', name: 'Bash', arguments: '{"cmd":"sleep 9999"}' } }),
            ''
          ].join('\n'));
        }, 15);
      }
    });

    try {
      const socketPath = await server.listen();
      const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
        sessionId: 'ses_stuck_open_tool',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tmpHome,
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        turnTimeoutMs: 300,
        toolCallIdleTimeoutMs: 450,
        onEvent: () => undefined
      });

      await driver.start();
      await expect(driver.send('run hung tool')).rejects.toThrow(
        /Herdr turn idle timed out: no output or tool activity for 450ms \(waiting on 1 tool call\(s\)\)/
      );
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('keeps a legitimate silent open sidecar tool call alive past turnTimeoutMs while within toolCallIdleTimeoutMs', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'herdr-long-tool-'));
    const rolloutDir = join(tmpHome, '.trae', 'cli', 'sessions', '2026', '12', '25');
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutFile = join(rolloutDir, 'rollout-long-tool.jsonl');

    const server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI ready\n› ');
          return;
        }
        setTimeout(() => {
          writeFileSync(rolloutFile, [
            JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'long_tc_1', name: 'Bash', arguments: '{"cmd":"pnpm build"}' } }),
            ''
          ].join('\n'));
        }, 15);
        setTimeout(() => {
          appendFileSync(rolloutFile, [
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'long_tc_1', output: 'build ok' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'long_m1', content: [{ type: 'output_text', text: 'SILENT_TOOL_COMPLETED' }] } }),
            ''
          ].join('\n'));
        }, 460);
      }
    });

    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
        sessionId: 'ses_long_silent_tool',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tmpHome,
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        turnTimeoutMs: 280,
        toolCallIdleTimeoutMs: 1_500,
        onEvent: evt => events.push(evt)
      });

      await driver.start();
      await expect(driver.send('run slow silent build')).resolves.toBeUndefined();
      expect(events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['SILENT_TOOL_COMPLETED']);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('times out a pane-shell turn stuck behind a foreign sidecar turn without leaking foreign text', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'herdr-foreign-timeout-'));
    const rolloutDir = join(tmpHome, '.trae', 'cli', 'sessions', '2026', '12', '25');
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutFile = join(rolloutDir, 'rollout-foreign-timeout.jsonl');

    let userPromptCount = 0;
    const server = new MockHerdrServer({
      onPaneInput: (pane, input, helpers) => {
        if (input.text.startsWith('exec traecli')) {
          helpers.appendOutput(pane.pane.pane_id, 'TRAE CLI ready\n› ');
          return;
        }
        userPromptCount += 1;
        if (userPromptCount === 1) {
          setTimeout(() => {
            writeFileSync(rolloutFile, [
              JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work' } }),
              JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: input.text } }),
              JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'f_m1', content: [{ type: 'output_text', text: 'TURN_1_OK' }] } }),
              ''
            ].join('\n'));
          }, 15);
          return;
        }
        // Turn 2: only a foreign Live Terminal turn arrives (even with noisy terminal echo); our own prompt never appears
        setTimeout(() => {
          appendFileSync(rolloutFile, [
            JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hi>' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'f_m_foreign', content: [{ type: 'output_text', text: 'FOREIGN_TURN_LEAK' }] } }),
            ''
          ].join('\n'));
          helpers.appendOutput(pane.pane.pane_id, 'hi>\nFOREIGN_TERMINAL_NOISE_1');
        }, 20);
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, 'FOREIGN_TERMINAL_NOISE_2');
        }, 160);
      }
    });

    try {
      const socketPath = await server.listen();
      const turn1Events: HerdrDriverEvent[] = [];
      const turn2Events: HerdrDriverEvent[] = [];
      let bucket = turn1Events;
      const driver = new HerdrAgentDriver(makeAgent('trae', { command: 'traecli' }), {
        sessionId: 'ses_foreign_turn_timeout',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tmpHome,
        pollIntervalMs: 30,
        paneShellSettleMs: 10,
        paneShellStartupTimeoutMs: 400,
        turnTimeoutMs: 350,
        onEvent: evt => bucket.push(evt)
      });

      await driver.start();
      await driver.send('first prompt');
      expect(turn1Events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['TURN_1_OK']);

      bucket = turn2Events;
      await expect(driver.send('second prompt that never arrives')).rejects.toThrow(
        /Herdr turn idle timed out: no output or tool activity for 350ms/
      );
      expect(turn2Events.filter(e => e.type === 'text')).toEqual([]);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('times out a herdr-native idle-status CLI (e.g. omp) when its spinner freezes instead of refreshing lastActivityAtMs in scheduleIdleFinishConfirm', async () => {
    const server = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        // OMP stays `idle` without a native `done` hook, triggering repeated scheduleIdleFinishConfirm checks
        pane.buffer = `${text}\n◔ Reading self-update skill\n⠇ 7s ● Coze-2.2-Turbo (Max)`;
        pane.revision += 1;
        helpers.setStatus(pane.pane.pane_id, 'idle');
      }
    });

    try {
      const socketPath = await server.listen();
      const events: HerdrDriverEvent[] = [];
      const driver = new HerdrAgentDriver(makeAgent('omp'), {
        sessionId: 'ses_omp_frozen_spinner_timeout',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false },
        pollIntervalMs: 30,
        turnTimeoutMs: 350,
        onEvent: evt => events.push(evt)
      });

      await driver.start();
      await expect(driver.send('freeze omp spinner')).rejects.toThrow(
        /Herdr turn idle timed out: no output or tool activity for 350ms/
      );
      expect(events.some(e => e.type === 'completed')).toBe(false);
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
    }
  });

  it('times out a herdr-native idle-status CLI (e.g. omp) on a stalled unclosed sidecar tool call after toolCallIdleTimeoutMs', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'herdr-omp-stuck-tool-'));
    const ompDir = join(tmpHome, '.omp', 'agent', 'sessions', '-tmp-work');
    mkdirSync(ompDir, { recursive: true });
    const ompFile = join(ompDir, '2026-12-25T08-00-00Z_omp-stuck.jsonl');

    const server = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        helpers.setStatus(pane.pane.pane_id, 'idle');
        setTimeout(() => {
          writeFileSync(ompFile, [
            JSON.stringify({ type: 'session', version: 3, id: 'omp-stuck', cwd: '/tmp/work' }),
            JSON.stringify({ type: 'message', id: 'u_stuck', message: { role: 'user', content: [{ type: 'text', text }] } }),
            JSON.stringify({
              type: 'message',
              id: 'a_stuck_tool',
              message: {
                role: 'assistant',
                content: [
                  { type: 'toolCall', id: 'omp_tc_stuck', name: 'bash', arguments: { cmd: 'sleep 9999' } }
                ]
              }
            }),
            ''
          ].join('\n'));
        }, 15);
      }
    });

    try {
      const socketPath = await server.listen();
      const driver = new HerdrAgentDriver(makeAgent('omp'), {
        sessionId: 'ses_omp_stuck_tool_timeout',
        settings: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: true },
        homeDir: tmpHome,
        pollIntervalMs: 30,
        turnTimeoutMs: 300,
        toolCallIdleTimeoutMs: 450,
        onEvent: () => undefined
      });

      await driver.start();
      await expect(driver.send('run hung omp tool')).rejects.toThrow(
        /Herdr turn idle timed out: no output or tool activity for 450ms \(waiting on 1 tool call\(s\)\)/
      );
      await driver.stop({ discardSession: true });
    } finally {
      await server.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
