import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractTrailingAskUserQuestion } from '@agent-dock/agent-dock-shared';
import {
  antigravityTranscriptAdapter,
  claudeCodeTranscriptAdapter,
  codexTranscriptAdapter,
  copilotTranscriptAdapter,
  cursorTranscriptAdapter,
  defaultTranscriptReaderRegistry,
  droidTranscriptAdapter,
  geminiCliTranscriptAdapter,
  grokTranscriptAdapter,
  kimiTranscriptAdapter,
  ompTranscriptAdapter,
  openCodeTranscriptAdapter,
  piTranscriptAdapter,
  qoderTranscriptAdapter,
  qwenTranscriptAdapter,
  traeCliTranscriptAdapter,
  TranscriptFileTailer
} from './transcript-sidecar.js';
import {
  buildHerdrAgentArgs,
  buildPaneShellLaunchCommand,
  listSupportedHerdrClis,
  lookupHerdrCliDefinition,
  resolveHerdrLaunchMode
} from './catalog.js';
import { extractFinalPtyAnswer } from './pty-extractor.js';

describe('TranscriptReaderRegistry multi-agent JSONL sidecars & PTY fallback', () => {
  it('registers all 15 verified JSONL sidecar adapters while non-JSONL CLIs fall back cleanly to PTY', () => {
    expect(defaultTranscriptReaderRegistry.listAdapters()).toHaveLength(15);
    expect(defaultTranscriptReaderRegistry.getForAgent('claude')?.id).toBe('claude-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('codex')?.id).toBe('codex-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('antigravity')?.id).toBe('antigravity-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('agy')?.id).toBe('antigravity-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('cursor')?.id).toBe('cursor-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('trae')?.id).toBe('traecli-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('traecli')?.id).toBe('traecli-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('omp')?.id).toBe('omp-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('pi')?.id).toBe('pi-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('grok-build')?.id).toBe('grok-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('grok')?.id).toBe('grok-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('kimi')?.id).toBe('kimi-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('qwen')?.id).toBe('qwen-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('copilot')?.id).toBe('copilot-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('droid')?.id).toBe('droid-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('qoder')?.id).toBe('qoder-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('qodercli')?.id).toBe('qoder-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('gemini')?.id).toBe('gemini-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('opencode')?.id).toBe('opencode-jsonl');
    // CLIs without append-only JSONL logs gracefully return undefined -> PTY fallback
    expect(defaultTranscriptReaderRegistry.getForAgent('muse')).toBeUndefined();
    expect(defaultTranscriptReaderRegistry.getForAgent('hermes')).toBeUndefined();
    expect(defaultTranscriptReaderRegistry.getForAgent('devin')).toBeUndefined();
  });

  it('parses Claude Code JSONL (thinking, tool_use/tool_result, usage, title, malformed lines, XML AskUserQuestion)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-claude-sidecar-'));
    try {
      const projectDir = join(dir, '.claude', 'projects', '-tmp-work');
      mkdirSync(projectDir, { recursive: true });
      const file = join(projectDir, 'sess-claude-1.jsonl');
      writeFileSync(file, '');

      const discovered = await claudeCodeTranscriptAdapter.discoverFile({
        agentId: 'claude',
        agentKind: 'claude',
        cwd: '/tmp/work',
        nativeSessionId: 'sess-claude-1',
        startedAtMs: Date.now() - 1000,
        homeDir: dir
      });
      expect(discovered).toBe(file);

      const tailer = new TranscriptFileTailer(file, claudeCodeTranscriptAdapter);
      const xmlAnswer = [
        '请确认以下配置：',
        '<agentdock-ask-user-question id="herdr_q1" title="确认引擎">',
        '  <question id="q1" multi="false" allow-other="false">',
        '    <prompt>是否开启 JSONL 旁路？</prompt>',
        '    <option value="yes" recommended="true">开启</option>',
        '    <option value="no">关闭</option>',
        '  </question>',
        '</agentdock-ask-user-question>'
      ].join('\n');

      appendFileSync(file, [
        '{malformed json line',
        JSON.stringify({ type: 'ai-title', aiTitle: '双引擎升级' }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'u1',
          message: {
            id: 'msg_1',
            content: [
              { type: 'thinking', thinking: 'Let me inspect package.json' },
              { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'package.json' } }
            ],
            usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 }
          }
        }),
        JSON.stringify({
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"demo"}' }]
          }
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'u2',
          message: { id: 'msg_2', content: [{ type: 'text', text: xmlAnswer }] }
        }),
        ''
      ].join('\n'));

      const events = await tailer.poll();
      expect(events.map(e => e.type)).toEqual(['session_title', 'thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(events[0]?.data.title).toBe('双引擎升级');
      expect(events[3]?.data).toMatchObject({ inputTokens: 1200, outputTokens: 340, cacheReadTokens: 500, totalTokens: 2140 });
      expect(events[4]?.data).toMatchObject({ id: 'tu_1', name: 'Read', status: 'completed' });

      const finalText = String(events[5]?.data.text ?? '');
      const extracted = extractTrailingAskUserQuestion(finalText);
      expect(extracted.spec?.id).toBe('herdr_q1');
      expect(extracted.spec?.questions[0]?.options).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Codex JSONL (reasoning, function_call/output, assistant message, token_usage_record)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-codex-sidecar-'));
    try {
      const dayDir = join(dir, '.codex', 'sessions', '2026', '11', '28');
      mkdirSync(dayDir, { recursive: true });
      const file = join(dayDir, 'rollout-2026-11-28-codex-abc.jsonl');
      writeFileSync(file, [
        'not json at all',
        JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Check tests first' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"pnpm test"}' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'All green' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex finished cleanly.' }] } }),
        JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'resp_1', turn_token_usage: { input_tokens: 900, output_tokens: 210, cached_input_tokens: 300, reasoning_output_tokens: 60, total_tokens: 1110 } } }),
        ''
      ].join('\n'));

      const discovered = await codexTranscriptAdapter.discoverFile({
        agentId: 'codex',
        agentKind: 'codex',
        cwd: '/tmp/work',
        nativeSessionId: 'codex-abc',
        startedAtMs: Date.now() - 1000,
        homeDir: dir
      });
      expect(discovered).toBe(file);

      const tailer = new TranscriptFileTailer(file, codexTranscriptAdapter);
      const events = await tailer.poll();
      expect(events.map(e => e.type)).toEqual(['thinking', 'tool_call', 'tool_result', 'text', 'turn_usage']);
      expect(events[1]?.data).toMatchObject({ id: 'call_1', name: 'exec_command', input: { cmd: 'pnpm test' } });
      expect(events[2]?.data).toMatchObject({ id: 'call_1', name: 'exec_command', output: 'All green', status: 'completed' });
      expect(events[3]?.data.text).toBe('Codex finished cleanly.');
      expect(events[4]?.data).toMatchObject({ inputTokens: 900, outputTokens: 210, thoughtTokens: 60, source: 'herder-sidecar:codex-jsonl' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Antigravity (agy) JSONL (PLANNER_RESPONSE thinking/tool_calls/content/tokens + GENERIC tool result)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-agy-sidecar-'));
    try {
      const logsDir = join(dir, '.gemini', 'antigravity-cli', 'brain', 'conv-agy-1', '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const file = join(logsDir, 'transcript_full.jsonl');
      writeFileSync(file, [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'Hello agy' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          thinking: 'Planning edit',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
          input_tokens: 4000,
          output_tokens: 250,
          cache_read_tokens: 1000
        }),
        JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: 'file content here' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, content: 'Done! Everything looks great.', input_tokens: 4500, output_tokens: 80 }),
        ''
      ].join('\n'));

      const discovered = await antigravityTranscriptAdapter.discoverFile({
        agentId: 'antigravity',
        agentKind: 'agy',
        cwd: '/tmp/work',
        nativeSessionId: 'conv-agy-1',
        startedAtMs: Date.now() - 1000,
        homeDir: dir
      });
      expect(discovered).toBe(file);

      const tailer = new TranscriptFileTailer(file, antigravityTranscriptAdapter);
      const events = await tailer.poll();
      expect(events.map(e => e.type)).toEqual(['thinking', 'tool_call', 'turn_usage', 'tool_result', 'text', 'turn_usage']);
      expect(events[1]?.data).toMatchObject({ name: 'read_file', status: 'running' });
      expect(events[3]?.data).toMatchObject({ name: 'read_file', output: 'file content here', status: 'completed' });
      expect(events[4]?.data.text).toBe('Done! Everything looks great.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Gemini CLI and OpenCode sidecars and preserves AskUserQuestion XML in generic PTY fallback', () => {
    const gemEvents = geminiCliTranscriptAdapter.parseLine(
      JSON.stringify({ role: 'model', thought: 'Check config', content: 'Gemini answer' }),
      { toolNames: new Map(), seenKeys: new Set(), extra: {} }
    );
    expect(gemEvents.map(e => e.type)).toEqual(['thinking', 'text']);

    const ocEvents = openCodeTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'tool', callID: 'oc1', tool: 'bash', state: { status: 'completed', input: { cmd: 'ls' }, output: 'ok' } }),
      { toolNames: new Map(), seenKeys: new Set(), extra: {} }
    );
    expect(ocEvents[0]?.type).toBe('tool_result');

    const baseline = 'Welcome to Kimi CLI\n❯ ';
    const finalBuf = [
      'Welcome to Kimi CLI',
      '❯ 帮我选一个方案',
      '────────────────────',
      '\x1b[36m我建议选方案 A。\x1b[0m',
      '<agentdock-ask-user-question id="pty_q1" title="方案选择">',
      '  <question id="q1" multi="false">',
      '    <prompt>要继续吗？</prompt>',
      '    <option value="go" recommended="true">继续</option>',
      '    <option value="stop">暂缓</option>',
      '  </question>',
      '</agentdock-ask-user-question>',
      '❯ '
    ].join('\n');
    const answer = extractFinalPtyAnswer(baseline, finalBuf, '帮我选一个方案');
    expect(answer).toContain('我建议选方案 A。');
    const parsed = extractTrailingAskUserQuestion(answer);
    expect(parsed.spec?.id).toBe('pty_q1');
    expect(parsed.spec?.questions[0]?.options[0]?.value).toBe('go');
  });

  it('parses Cursor Agent JSONL (cursor-jsonl), auto-completes tool_use, passes --trust --force, and strips multiline prompts + TUI chrome (BUG-15 / BUG-16)', async () => {
    expect(defaultTranscriptReaderRegistry.getForAgent('cursor')?.id).toBe('cursor-jsonl');
    expect(defaultTranscriptReaderRegistry.getForAgent('cursor-agent')?.id).toBe('cursor-jsonl');
    expect(buildHerdrAgentArgs({ id: 'cursor', command: 'cursor-agent', permissionMode: 'full-trust' })).toEqual(['--trust', '--force']);

    const dir = mkdtempSync(join(tmpdir(), 'herdr-cursor-sidecar-'));
    try {
      const txDir = join(dir, '.cursor', 'projects', 'tmp-work', 'agent-transcripts', 'cur-1');
      mkdirSync(txDir, { recursive: true });
      const file = join(txDir, 'cur-1.jsonl');
      writeFileSync(file, [
        JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'check package.json' }] } }),
        JSON.stringify({ role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { path: '/tmp/work/package.json' } }] } }),
        JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'Cursor read package.json cleanly.' }] } }),
        JSON.stringify({ type: 'turn_ended', status: 'success' }),
        ''
      ].join('\n'));

      const found = await cursorTranscriptAdapter.discoverFile({
        agentId: 'cursor',
        agentKind: 'cursor',
        cwd: '/tmp/work',
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      });
      expect(found).toBe(file);

      const tailer = new TranscriptFileTailer(file, cursorTranscriptAdapter);
      const events = await tailer.poll();
      expect(events.map(e => e.type)).toEqual(['tool_call', 'tool_result', 'text']);
      expect(events[1]?.data).toMatchObject({ name: 'Read', status: 'completed' });
      expect(events[2]?.data.text).toBe('Cursor read package.json cleanly.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // BUG-15: multiline echoed prompt + Claude/Agy/Cursor TUI footer chrome stripped cleanly
    const multilinePrompt = 'Line one header\nLine two actual question';
    const noisyBuf = [
      '❯ Line one header',
      'Line two actual question',
      'Clean real answer body.',
      '* Crunched for 4s · done 10:33 PM',
      '✔ Update installed · restart to apply',
      '▸▸ bypass permissions on (shift+tab to cycle)',
      '? for shortcuts',
      '→ Add a follow-up',
      'Auto · 6.8%'
    ].join('\n');
    expect(extractFinalPtyAnswer('', noisyBuf, multilinePrompt)).toBe('Clean real answer body.');
  });

  it('supports Trae CLI (traecli) catalog, pane-shell launch command, rollout discovery, snapshot exclusion, and codex_rollout JSONL parsing', async () => {
    expect(lookupHerdrCliDefinition('trae')?.herdrKind).toBe('traecli');
    expect(lookupHerdrCliDefinition('traecli')?.agentId).toBe('trae');
    expect(resolveHerdrLaunchMode({ id: 'trae', command: 'traecli' })).toBe('pane-shell');
    expect(resolveHerdrLaunchMode({ id: 'claude', command: 'claude' })).toBe('herdr-native');
    expect(resolveHerdrLaunchMode({ id: 'my-custom-cli', command: '/usr/local/bin/my-custom-cli' })).toBe('pane-shell');

    const args = buildHerdrAgentArgs(
      { id: 'trae', command: 'traecli', model: 'doubao-seed', reasoningEffort: 'high', permissionMode: 'full-trust' },
      { resumeSessionId: 'thr_123' }
    );
    expect(args).toEqual([
      '--resume', 'thr_123',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model', 'doubao-seed',
      '-c', 'model_reasoning_effort="high"'
    ]);
    const launchCmd = buildPaneShellLaunchCommand({ id: 'trae', command: 'traecli' }, args, () => false);
    expect(launchCmd).toContain('exec traecli --resume thr_123 --dangerously-bypass-approvals-and-sandbox');

    const clis = listSupportedHerdrClis({ commandExists: cmd => cmd === 'traecli' });
    const traeInfo = clis.find(c => c.agentId === 'trae');
    expect(traeInfo).toMatchObject({
      agentId: 'trae',
      herdrKind: 'traecli',
      installed: true,
      launchMode: 'pane-shell',
      hasTranscriptSidecar: true,
      transcriptAdapterId: 'traecli-jsonl',
      transcriptAdapterName: 'Trae CLI JSONL'
    });

    const dir = mkdtempSync(join(tmpdir(), 'herdr-trae-sidecar-'));
    try {
      const dayDir = join(dir, '.trae', 'cli', 'sessions', '2026', '11', '29');
      mkdirSync(dayDir, { recursive: true });
      const oldRollout = join(dayDir, 'rollout-2026-11-29-old.jsonl');
      writeFileSync(oldRollout, JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/trae-proj' } }) + '\n');

      const existing = await traeCliTranscriptAdapter.snapshotExistingFiles!({
        agentId: 'trae',
        agentKind: 'traecli',
        cwd: '/tmp/trae-proj',
        startedAtMs: Date.now(),
        homeDir: dir
      });
      expect(existing).toContain(oldRollout);

      const newRollout = join(dayDir, 'rollout-2026-11-29-new.jsonl');
      writeFileSync(newRollout, [
        '{corrupt json line',
        JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/trae-proj' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Inspect Trae workspace' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'tr_1', name: 'Bash', arguments: '{"command":"ls"}' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'tr_1', output: 'package.json' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'tm_1', content: [{ type: 'output_text', text: 'Trae CLI completed the check.' }] } }),
        JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'tr_resp_1', turn_token_usage: { input_tokens: 1500, output_tokens: 220, cached_input_tokens: 400, reasoning_output_tokens: 80, total_tokens: 1720 } } }),
        ''
      ].join('\n'));

      const discovered = await traeCliTranscriptAdapter.discoverFile({
        agentId: 'trae',
        agentKind: 'traecli',
        cwd: '/tmp/trae-proj',
        startedAtMs: Date.now() - 1_000,
        homeDir: dir,
        excludeFiles: new Set(existing)
      });
      expect(discovered).toBe(newRollout);

      const tailer = new TranscriptFileTailer(newRollout, traeCliTranscriptAdapter);
      const events = await tailer.poll();
      expect(events.map(e => e.type)).toEqual(['thinking', 'tool_call', 'tool_result', 'text', 'turn_usage']);
      expect(events[1]?.data).toMatchObject({ id: 'tr_1', name: 'Bash', input: { command: 'ls' } });
      expect(events[2]?.data).toMatchObject({ id: 'tr_1', name: 'Bash', output: 'package.json', status: 'completed' });
      expect(events[3]?.data.text).toBe('Trae CLI completed the check.');
      expect(events[4]?.data).toMatchObject({ inputTokens: 1500, outputTokens: 220, cacheReadTokens: 400, thoughtTokens: 80, source: 'herder-sidecar:traecli-jsonl' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses OMP and Pi session v3 JSONL (ignoring dot lockfiles, matching cwd header, extracting thinking/toolCall/toolResult/usage)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-omp-pi-sidecar-'));
    try {
      // OMP layout: ~/.omp/agent/sessions/-workspace-demo/*.jsonl
      const ompDir = join(dir, '.omp', 'agent', 'sessions', '-workspace-demo');
      mkdirSync(ompDir, { recursive: true });
      writeFileSync(join(ompDir, '.2026-11-29T00-00-00Z_abc.jsonl.lock.os'), 'lock');
      const ompOld = join(ompDir, '2026-11-28T00-00-00Z_old.jsonl');
      writeFileSync(ompOld, JSON.stringify({ type: 'session', version: 3, id: 'old', cwd: '/Users/dev/workspace/demo' }) + '\n');
      const ompSnapshot = await ompTranscriptAdapter.snapshotExistingFiles!({
        agentId: 'omp', agentKind: 'omp', cwd: '/Users/dev/workspace/demo', startedAtMs: Date.now(), homeDir: dir
      });
      expect(ompSnapshot).toEqual([ompOld]);

      const ompFile = join(ompDir, '2026-11-29T01-00-00Z_omp-new.jsonl');
      writeFileSync(ompFile, [
        '{broken',
        JSON.stringify({ type: 'title', v: 1, title: 'OMP Check' }),
        JSON.stringify({ type: 'session', version: 3, id: 'omp-new', cwd: '/Users/dev/workspace/demo' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          message: {
            role: 'assistant',
            responseId: 'chatcmpl-1',
            content: [
              { type: 'thinking', thinking: 'Let me search docs' },
              { type: 'toolCall', id: 'call_omp_1', name: 'web_search', arguments: { q: 'agentdock' } }
            ],
            usage: { input: 60, output: 30, cacheRead: 9000, cacheWrite: 0, totalTokens: 9090, reasoningTokens: 20 }
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          message: {
            role: 'toolResult',
            toolCallId: 'call_omp_1',
            toolName: 'web_search',
            content: [{ type: 'text', text: 'Found 3 results' }],
            isError: false
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3',
          message: { role: 'assistant', content: [{ type: 'text', text: 'OMP finished!' }] }
        }),
        ''
      ].join('\n'));

      const foundOmp = await ompTranscriptAdapter.discoverFile({
        agentId: 'omp', agentKind: 'omp', cwd: '/Users/dev/workspace/demo',
        startedAtMs: Date.now() - 1_000, homeDir: dir, excludeFiles: new Set(ompSnapshot)
      });
      expect(foundOmp).toBe(ompFile);
      const ompEvents = await new TranscriptFileTailer(ompFile, ompTranscriptAdapter).poll();
      expect(ompEvents.map(e => e.type)).toEqual(['session_title', 'thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(ompEvents[0]?.data.title).toBe('OMP Check');
      expect(ompEvents[3]?.data).toMatchObject({ inputTokens: 60, outputTokens: 30, cacheReadTokens: 9000, thoughtTokens: 20, totalTokens: 9090, source: 'herder-sidecar:omp-jsonl' });
      expect(ompEvents[4]?.data).toMatchObject({ id: 'call_omp_1', name: 'web_search', output: 'Found 3 results', status: 'completed' });

      // Pi layout: ~/.pi/agent/sessions/--Users-dev-workspace-demo--/*.jsonl
      const piDir = join(dir, '.pi', 'agent', 'sessions', '--Users-dev-workspace-demo--');
      mkdirSync(piDir, { recursive: true });
      const piFile = join(piDir, '2026-11-29T01-00-00Z_pi-1.jsonl');
      writeFileSync(piFile, [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-1', cwd: '/Users/dev/workspace/demo' }),
        JSON.stringify({
          type: 'message',
          id: 'p1',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Inspecting files' },
              { type: 'toolCall', id: 'pi_tc_1', name: 'bash', arguments: { cmd: 'pwd' } }
            ],
            usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 10 }
          }
        }),
        JSON.stringify({
          type: 'message',
          id: 'p2',
          message: { role: 'toolResult', toolCallId: 'pi_tc_1', toolName: 'bash', content: [{ type: 'text', text: 'failed' }], isError: true }
        }),
        JSON.stringify({
          type: 'message',
          id: 'p3',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Pi done.' }] }
        }),
        ''
      ].join('\n'));

      const foundPi = await piTranscriptAdapter.discoverFile({
        agentId: 'pi', agentKind: 'pi', cwd: '/Users/dev/workspace/demo',
        startedAtMs: Date.now() - 1_000, homeDir: dir
      });
      expect(foundPi).toBe(piFile);
      const piEvents = await new TranscriptFileTailer(piFile, piTranscriptAdapter).poll();
      expect(piEvents.map(e => e.type)).toEqual(['thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(piEvents[3]?.data).toMatchObject({ id: 'pi_tc_1', name: 'bash', status: 'failed' });
      expect(piEvents[2]?.data).toMatchObject({ source: 'herder-sidecar:pi-jsonl', totalTokens: 360 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Grok Build updates.jsonl (agent_thought_chunk, tool_call, tool_call_update, agent_message_chunk, turn_completed usage)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-grok-sidecar-'));
    try {
      const cwd = '/tmp/grok-work';
      const sessDir = join(dir, '.grok', 'sessions', encodeURIComponent(cwd), 'sess-grok-1');
      mkdirSync(sessDir, { recursive: true });
      const file = join(sessDir, 'updates.jsonl');
      writeFileSync(file, [
        'malformed',
        JSON.stringify({ timestamp: 1793721331, method: 'session/update', params: { sessionId: 'sess-grok-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking repo' } } } }),
        JSON.stringify({ timestamp: 1793721331, method: 'session/update', params: { sessionId: 'sess-grok-1', update: { sessionUpdate: 'tool_call', toolCallId: 'gk_1', title: 'run_terminal_command', rawInput: { command: 'git status' } } } }),
        JSON.stringify({ timestamp: 1793721332, method: 'session/update', params: { sessionId: 'sess-grok-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'gk_1', status: 'completed', rawOutput: 'clean' } } }),
        JSON.stringify({ timestamp: 1793721332, method: 'session/update', params: { sessionId: 'sess-grok-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok says hi!' } } } }),
        JSON.stringify({ timestamp: 1793721332, method: '_x.ai/session/update', params: { sessionId: 'sess-grok-1', update: { sessionUpdate: 'turn_completed', prompt_id: 'p_1', stop_reason: 'end_turn', usage: { inputTokens: 22919, outputTokens: 41, cachedReadTokens: 1664, cacheCreationTokens: 0, reasoningTokens: 31, totalTokens: 22960 } } } }),
        ''
      ].join('\n'));

      const found = await grokTranscriptAdapter.discoverFile({
        agentId: 'grok-build', agentKind: 'grok', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir
      });
      expect(found).toBe(file);

      const events = await new TranscriptFileTailer(file, grokTranscriptAdapter).poll();
      expect(events.map(e => e.type)).toEqual(['thinking', 'tool_call', 'tool_result', 'text', 'turn_usage']);
      expect(events[1]?.data).toMatchObject({ id: 'gk_1', name: 'run_terminal_command', input: { command: 'git status' } });
      expect(events[2]?.data).toMatchObject({ id: 'gk_1', name: 'run_terminal_command', output: 'clean', status: 'completed' });
      expect(events[4]?.data).toMatchObject({ inputTokens: 22919, outputTokens: 41, cacheReadTokens: 1664, thoughtTokens: 31, totalTokens: 22960, source: 'herder-sidecar:grok-jsonl' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Kimi Code v2 wire.jsonl AND legacy kimi-cli wire.jsonl', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-kimi-sidecar-'));
    try {
      const cwd = '/tmp/kimi-proj';
      const v2SessDir = join(dir, '.kimi-code', 'sessions', 'wd_kimi_proj_1234567890ab', 'session_v2_1');
      const v2MainDir = join(v2SessDir, 'agents', 'main');
      mkdirSync(v2MainDir, { recursive: true });
      writeFileSync(join(v2SessDir, 'state.json'), JSON.stringify({ workDir: cwd }));
      const v2File = join(v2MainDir, 'wire.jsonl');
      writeFileSync(v2File, [
        JSON.stringify({ type: 'metadata', protocol_version: '1.5', created_at: 1795000000 }),
        JSON.stringify({
          type: 'context.append_message',
          time: 1795000001,
          agentId: 'main',
          message: {
            role: 'assistant',
            content: [{ type: 'think', think: 'Analyzing codebase' }, { type: 'text', text: 'Let me run ls.' }],
            toolCalls: [{ type: 'function', id: 'km_tc_1', name: 'Shell', arguments: '{"command":"ls"}' }]
          }
        }),
        JSON.stringify({
          type: 'context.append_message',
          time: 1795000002,
          agentId: 'main',
          message: { role: 'tool', toolCallId: 'km_tc_1', content: [{ type: 'text', text: 'README.md' }] }
        }),
        JSON.stringify({
          type: 'usage.record',
          time: 1795000003,
          agentId: 'main',
          model: 'kimi-k2',
          usage: { inputOther: 500, output: 120, inputCacheRead: 300, inputCacheCreation: 50 }
        }),
        ''
      ].join('\n'));

      const foundV2 = await kimiTranscriptAdapter.discoverFile({
        agentId: 'kimi', agentKind: 'kimi', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir
      });
      expect(foundV2).toBe(v2File);
      const v2Events = await new TranscriptFileTailer(v2File, kimiTranscriptAdapter).poll();
      expect(v2Events.map(e => e.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_result', 'turn_usage']);
      expect(v2Events[2]?.data).toMatchObject({ id: 'km_tc_1', name: 'Shell', input: { command: 'ls' } });
      expect(v2Events[4]?.data).toMatchObject({ inputTokens: 500, outputTokens: 120, cacheReadTokens: 300, cacheWriteTokens: 50, totalTokens: 970, source: 'herder-sidecar:kimi-jsonl' });

      // Legacy ~/.kimi/sessions/<md5(cwd)>/<sessionId>/wire.jsonl
      const legacyDir = join(dir, '.kimi', 'sessions', createHash('md5').update('/tmp/legacy-kimi', 'utf8').digest('hex'), 'leg-1');
      mkdirSync(legacyDir, { recursive: true });
      const legacyFile = join(legacyDir, 'wire.jsonl');
      writeFileSync(legacyFile, [
        JSON.stringify({ timestamp: 1795000010, message: { type: 'ContentPart', payload: { type: 'think', think: 'Legacy thought' } } }),
        JSON.stringify({ timestamp: 1795000011, message: { type: 'ToolCall', payload: { id: 'leg_tc', function: { name: 'ReadFile', arguments: '{"path":"a.ts"}' } } } }),
        JSON.stringify({ timestamp: 1795000012, message: { type: 'ToolResult', payload: { tool_call_id: 'leg_tc', return_value: { output: 'ok' } } } }),
        JSON.stringify({ timestamp: 1795000013, message: { type: 'ContentPart', payload: { type: 'text', text: 'Legacy reply' } } }),
        JSON.stringify({ timestamp: 1795000014, message: { type: 'StatusUpdate', payload: { token_usage: { input_other: 400, output: 80, input_cache_read: 100 } } } }),
        ''
      ].join('\n'));
      const legEvents = await new TranscriptFileTailer(legacyFile, kimiTranscriptAdapter).poll();
      expect(legEvents.map(e => e.type)).toEqual(['thinking', 'tool_call', 'tool_result', 'text', 'turn_usage']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Qwen Code, GitHub Copilot, Factory Droid, and Qoder CLI JSONL sidecars with snapshot isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-extra-sidecars-'));
    try {
      const cwd = '/tmp/multi-proj';
      const sanitized = '-tmp-multi-proj';

      // 1. Qwen Code (~/.qwen/projects/<sanitized>/chats/<id>.jsonl)
      const qwenDir = join(dir, '.qwen', 'projects', sanitized, 'chats');
      mkdirSync(qwenDir, { recursive: true });
      const qwenFile = join(qwenDir, 'qw-1.jsonl');
      writeFileSync(qwenFile, [
        JSON.stringify({ uuid: 'q0', type: 'system', subtype: 'custom_title', systemPayload: { title: 'Qwen Title' } }),
        JSON.stringify({
          uuid: 'q1',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { thought: true, text: 'Qwen reasoning' },
              { functionCall: { id: 'q_fc_1', name: 'read_file', args: { path: 'README.md' } } }
            ]
          },
          usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 150, cachedContentTokenCount: 200, thoughtsTokenCount: 40, totalTokenCount: 850 }
        }),
        JSON.stringify({
          uuid: 'q2',
          type: 'tool_result',
          toolCallResult: { callId: 'q_fc_1', status: 'success' },
          message: { role: 'user', parts: [{ functionResponse: { id: 'q_fc_1', name: 'read_file', response: { output: '# Hello' } } }] }
        }),
        JSON.stringify({ uuid: 'q3', type: 'assistant', message: { role: 'model', parts: [{ text: 'Qwen answer!' }] } }),
        ''
      ].join('\n'));
      expect(await qwenTranscriptAdapter.discoverFile({ agentId: 'qwen', agentKind: 'qwen', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir })).toBe(qwenFile);
      const qwenEvents = await new TranscriptFileTailer(qwenFile, qwenTranscriptAdapter).poll();
      expect(qwenEvents.map(e => e.type)).toEqual(['session_title', 'thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(qwenEvents[3]?.data).toMatchObject({ inputTokens: 700, outputTokens: 150, cacheReadTokens: 200, thoughtTokens: 40, source: 'herder-sidecar:qwen-jsonl' });

      // 2. GitHub Copilot (~/.copilot/session-state/<uuid>/events.jsonl + workspace.yaml)
      const cpSessDir = join(dir, '.copilot', 'session-state', 'cp-uuid-1');
      mkdirSync(cpSessDir, { recursive: true });
      writeFileSync(join(cpSessDir, 'workspace.yaml'), `cwd: ${cwd}\n`);
      const cpFile = join(cpSessDir, 'events.jsonl');
      writeFileSync(cpFile, [
        JSON.stringify({ id: 'e0', type: 'session.start', data: { sessionId: 'cp-uuid-1', context: { cwd } } }),
        JSON.stringify({ id: 'e1', type: 'assistant.reasoning', data: { content: 'Checking build' } }),
        JSON.stringify({ id: 'e2', type: 'assistant.message', data: { content: 'Running bash.', toolRequests: [{ toolCallId: 'cp_tc_1', name: 'bash', arguments: '{"cmd":"ls"}' }] } }),
        // Duplicate tool.execution_start for same toolCallId must be deduplicated cleanly
        JSON.stringify({ id: 'e3', type: 'tool.execution_start', data: { toolCallId: 'cp_tc_1', toolName: 'bash', arguments: { cmd: 'ls' } } }),
        JSON.stringify({ id: 'e4', type: 'tool.execution_complete', data: { toolCallId: 'cp_tc_1', success: true, result: { content: 'dist/' } } }),
        JSON.stringify({ id: 'e5', type: 'assistant.usage', data: { inputTokens: 320, outputTokens: 95 } }),
        ''
      ].join('\n'));
      expect(await copilotTranscriptAdapter.discoverFile({ agentId: 'copilot', agentKind: 'copilot', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir })).toBe(cpFile);
      const cpEvents = await new TranscriptFileTailer(cpFile, copilotTranscriptAdapter).poll();
      expect(cpEvents.map(e => e.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_result', 'turn_usage']);
      expect(cpEvents[3]?.data).toMatchObject({ id: 'cp_tc_1', name: 'bash', output: 'dist/', status: 'completed' });
      expect(cpEvents[4]?.data).toMatchObject({ inputTokens: 320, outputTokens: 95, totalTokens: 415, source: 'herder-sidecar:copilot-jsonl' });

      // 3. Factory Droid (~/.factory/sessions/<sanitized>/<id>.jsonl)
      const droidDir = join(dir, '.factory', 'sessions', sanitized);
      mkdirSync(droidDir, { recursive: true });
      const droidFile = join(droidDir, 'dr-1.jsonl');
      writeFileSync(droidFile, [
        JSON.stringify({ type: 'session_start', title: 'Droid Audit', cwd }),
        JSON.stringify({ type: 'message', id: 'd0', message: { role: 'user', visibility: 'llm_only', content: [{ type: 'text', text: 'hidden reminder' }] } }),
        JSON.stringify({
          type: 'message',
          id: 'd1',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking droid files' },
              { type: 'tool_use', id: 'dr_tc_1', name: 'Read', input: { path: 'a.ts' } }
            ]
          },
          tokenUsage: { inputTokens: 450, outputTokens: 60, cacheReadTokens: 100 }
        }),
        JSON.stringify({ type: 'message', id: 'd2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dr_tc_1', content: 'export const x = 1;' }] } }),
        JSON.stringify({ type: 'message', id: 'd3', message: { role: 'assistant', content: [{ type: 'text', text: 'Droid audit done.' }] } }),
        ''
      ].join('\n'));
      expect(await droidTranscriptAdapter.discoverFile({ agentId: 'droid', agentKind: 'droid', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir })).toBe(droidFile);
      const droidEvents = await new TranscriptFileTailer(droidFile, droidTranscriptAdapter).poll();
      expect(droidEvents.map(e => e.type)).toEqual(['session_title', 'thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(droidEvents[3]?.data).toMatchObject({ inputTokens: 450, outputTokens: 60, cacheReadTokens: 100, source: 'herder-sidecar:droid-jsonl' });

      // 4. Qoder CLI (~/.qoder/projects/<sanitized>/<id>.jsonl)
      const qoderDir = join(dir, '.qoder', 'projects', sanitized);
      mkdirSync(qoderDir, { recursive: true });
      const qoderFile = join(qoderDir, 'qd-1.jsonl');
      writeFileSync(qoderFile, [
        JSON.stringify({
          type: 'assistant',
          uuid: 'qd1',
          message: {
            id: 'qm1',
            content: [
              { type: 'thinking', thinking: 'Qoder planning' },
              { type: 'tool_use', id: 'qtc_1', name: 'Read', input: { path: 'index.ts' } }
            ],
            usage: { input_tokens: 300, output_tokens: 75 }
          }
        }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'qtc_1', content: 'ok' }] } }),
        JSON.stringify({ type: 'assistant', uuid: 'qd2', message: { id: 'qm2', content: [{ type: 'text', text: 'Qoder complete.' }] } }),
        ''
      ].join('\n'));
      expect(await qoderTranscriptAdapter.discoverFile({ agentId: 'qoder', agentKind: 'qodercli', cwd, startedAtMs: Date.now() - 1_000, homeDir: dir })).toBe(qoderFile);
      const qoderEvents = await new TranscriptFileTailer(qoderFile, qoderTranscriptAdapter).poll();
      expect(qoderEvents.map(e => e.type)).toEqual(['thinking', 'tool_call', 'turn_usage', 'tool_result', 'text']);
      expect(qoderEvents[2]?.data).toMatchObject({ inputTokens: 300, outputTokens: 75, totalTokens: 375, source: 'herder-sidecar:qoder-jsonl' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers Claude, Cursor, Qwen, Qoder, and Codex JSONL transcripts across macOS /tmp -> /private/tmp and symlinked cwds (BUG-20)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-symlink-sidecar-'));
    try {
      // Simulate macOS: session.cwd is `/tmp/herder-e2e-proj` while real CLI writes under `-private-tmp-herder-e2e-proj`
      const logicalCwd = '/tmp/herder-e2e-proj';
      const realCwd = '/private/tmp/herder-e2e-proj';
      const realSanitized = realCwd.replace(/[^A-Za-z0-9]/g, '-');

      // 1. Claude Code JSONL under /private/tmp encoded folder
      const claudeDir = join(dir, '.claude', 'projects', realSanitized);
      mkdirSync(claudeDir, { recursive: true });
      const claudeFile = join(claudeDir, 'sess-mac-tmp.jsonl');
      writeFileSync(claudeFile, `${JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'text', text: 'Found across /tmp symlink!' }] }
      })}\n`);
      const discoveredClaude = await claudeCodeTranscriptAdapter.discoverFile({
        agentId: 'claude',
        agentKind: 'claude',
        cwd: logicalCwd,
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      });
      expect(discoveredClaude).toBe(claudeFile);
      const existingClaude = await claudeCodeTranscriptAdapter.snapshotExistingFiles?.({
        agentId: 'claude',
        agentKind: 'claude',
        cwd: logicalCwd,
        startedAtMs: Date.now(),
        homeDir: dir
      });
      expect(existingClaude).toContain(claudeFile);

      // 2. Cursor JSONL under private/tmp encoded folder
      const cursorDir = join(dir, '.cursor', 'projects', 'private-tmp-herder-e2e-proj', 'agent-transcripts', 'cur-mac');
      mkdirSync(cursorDir, { recursive: true });
      const cursorFile = join(cursorDir, 'cur-mac.jsonl');
      writeFileSync(cursorFile, `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'Cursor ok' }] } })}\n`);
      expect(await cursorTranscriptAdapter.discoverFile({
        agentId: 'cursor',
        agentKind: 'cursor',
        cwd: logicalCwd,
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      })).toBe(cursorFile);

      // 3. Qwen + Qoder under realSanitized
      const qwenDir = join(dir, '.qwen', 'projects', realSanitized, 'chats');
      mkdirSync(qwenDir, { recursive: true });
      const qwenFile = join(qwenDir, 'q-mac.jsonl');
      writeFileSync(qwenFile, `${JSON.stringify({ type: 'assistant', message: { role: 'model', parts: [{ text: 'Qwen ok' }] } })}\n`);
      expect(await qwenTranscriptAdapter.discoverFile({
        agentId: 'qwen',
        agentKind: 'qwen',
        cwd: logicalCwd,
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      })).toBe(qwenFile);

      const qoderDir = join(dir, '.qoder', 'projects', realSanitized);
      mkdirSync(qoderDir, { recursive: true });
      const qoderFile = join(qoderDir, 'qd-mac.jsonl');
      writeFileSync(qoderFile, `${JSON.stringify({ type: 'assistant', message: { id: 'q1', content: [{ type: 'text', text: 'Qoder ok' }] } })}\n`);
      expect(await qoderTranscriptAdapter.discoverFile({
        agentId: 'qoder',
        agentKind: 'qodercli',
        cwd: logicalCwd,
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      })).toBe(qoderFile);

      // 4. Codex session_meta with `/private/tmp/...` matched against logical `/tmp/...`
      const codexDir = join(dir, '.codex', 'sessions', '2026', '11', '29');
      mkdirSync(codexDir, { recursive: true });
      const codexFile = join(codexDir, 'rollout-mac.jsonl');
      writeFileSync(codexFile, `${JSON.stringify({ type: 'session_meta', payload: { id: 'cx-mac', cwd: realCwd } })}\n`);
      expect(await codexTranscriptAdapter.discoverFile({
        agentId: 'codex',
        agentKind: 'codex',
        cwd: logicalCwd,
        startedAtMs: Date.now() - 1_000,
        homeDir: dir
      })).toBe(codexFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops polluted protocol/Feishu session_title entries from transcript sidecars (#146)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-title-filter-'));
    try {
      const file = join(dir, 'claude.jsonl');
      writeFileSync(file, [
        JSON.stringify({ type: 'ai-title', aiTitle: '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…' }),
        JSON.stringify({ type: 'ai-title', aiTitle: '  排查   登录态超时  ' }),
        ''
      ].join('\n'));
      const claudeEvents = await new TranscriptFileTailer(file, claudeCodeTranscriptAdapter).poll();
      expect(claudeEvents).toEqual([{ type: 'session_title', data: { title: '排查 登录态超时' } }]);

      const qwenFile = join(dir, 'qwen.jsonl');
      writeFileSync(qwenFile, [
        JSON.stringify({ type: 'system', subtype: 'custom_title', systemPayload: { title: '[当前飞书会话] 名称：张三 类型：私聊 Chat ID：oc_12345' } }),
        JSON.stringify({ type: 'system', subtype: 'custom_title', systemPayload: { title: '修复看板排序' } }),
        ''
      ].join('\n'));
      const qwenEvents = await new TranscriptFileTailer(qwenFile, qwenTranscriptAdapter).poll();
      expect(qwenEvents).toEqual([{ type: 'session_title', data: { title: '修复看板排序' } }]);

      const droidFile = join(dir, 'droid.jsonl');
      writeFileSync(droidFile, [
        JSON.stringify({ type: 'session_start', title: '<agentdock-context> 你的名字：小橘' }),
        JSON.stringify({ type: 'session_start', title: '延迟告警归因' }),
        ''
      ].join('\n'));
      const droidEvents = await new TranscriptFileTailer(droidFile, droidTranscriptAdapter).poll();
      expect(droidEvents).toEqual([{ type: 'session_title', data: { title: '延迟告警归因' } }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks structured user_turn boundaries via pollEntries, drainSilently, and seekToEnd without altering poll() output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-turn-cursor-'));
    try {
      const ompFile = join(dir, '2026-12-24_omp.jsonl');
      writeFileSync(ompFile, [
        JSON.stringify({ type: 'session', version: 3, id: 'omp-cursor', cwd: '/tmp/work' }),
        JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
        JSON.stringify({ type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello reply' }] } }),
        ''
      ].join('\n'));

      const tailer = new TranscriptFileTailer(ompFile, ompTranscriptAdapter);
      const entries = await tailer.pollEntries();
      expect(entries.map(e => e.type)).toEqual(['user_turn', 'text']);
      expect(entries[0]).toEqual({ type: 'user_turn', data: { text: 'hello' } });
      expect(tailer.hasObservedUserTurns()).toBe(true);

      // Resumed tailer using seekToEnd() immediately detects observed user turns in existing file
      const resumed = new TranscriptFileTailer(ompFile, ompTranscriptAdapter, { startAtEnd: true });
      await resumed.seekToEnd();
      expect(resumed.hasObservedUserTurns()).toBe(true);
      expect(await resumed.pollEntries()).toEqual([]);

      // drainSilently advances cursor past stale lines without emitting them on subsequent poll
      appendFileSync(ompFile, JSON.stringify({
        type: 'message',
        id: 'a_stale',
        message: { role: 'assistant', content: [{ type: 'text', text: 'STALE' }] }
      }) + '\n');
      await resumed.drainSilently();
      expect(await resumed.pollEntries()).toEqual([]);

      // Claude tool_result user row must NOT be misclassified as a user_turn
      expect(claudeCodeTranscriptAdapter.extractUserPromptLine?.(JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] }
      }))).toBeUndefined();
      expect(claudeCodeTranscriptAdapter.extractUserPromptLine?.(JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: '更新下你自己' }] }
      }))).toBe('更新下你自己');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
