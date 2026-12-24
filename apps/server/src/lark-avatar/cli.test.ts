import { describe, expect, it, vi } from 'vitest';
import { DaemonCallError } from '../session-cli.js';
import {
  buildLarkAvatarDownloadImageInput,
  buildLarkAvatarReactionInput,
  buildLarkAvatarSendInput,
  formatLarkAvatarConfigSummary,
  formatLarkAvatarDiagnostics,
  formatLarkAvatarDownloadImageResult,
  formatLarkAvatarSendResult,
  formatLarkAvatarStatus,
  LarkAvatarCliError,
  parseReactionEmojiCliOption,
  reactionDiagnosticsLimit,
  runLarkAvatarDownloadImage
} from './cli.js';

describe('lark avatar send CLI', () => {
  it('builds a request with reply target, thread flags and repeated at targets', () => {
    expect(buildLarkAvatarSendInput({
      chat: '  发布群  ',
      text: '@张三 已更到预发',
      replyTo: 'om_parent',
      inThread: true,
      at: [' 张三 ', 'ou_abc', '张三', ''],
      match: 'fuzzy'
    })).toEqual({
      chat: '发布群',
      text: '@张三 已更到预发',
      replyTo: 'om_parent',
      inThread: true,
      at: ['张三', 'ou_abc'],
      match: 'fuzzy'
    });
  });

  it('reads text from a file and permits stdin', () => {
    const readFile = vi.fn(() => '文件正文\n');
    expect(buildLarkAvatarSendInput({ chat: 'oc_1', textFile: '-' }, readFile))
      .toEqual({ chat: 'oc_1', text: '文件正文\n' });
    expect(readFile).toHaveBeenCalledWith('-');
  });

  it('keeps the reported 19-digit group id and ou_ mention untouched', () => {
    expect(buildLarkAvatarSendInput({
      chat: '[TikTok Search] Code Review Group (Search Cloud)',
      text: '@ou_3658a80b8ff9251eee1c2b0f36d1a 请看',
      at: ['ou_3658a80b8ff9251eee1c2b0f36d1a']
    })).toEqual({
      chat: '[TikTok Search] Code Review Group (Search Cloud)',
      text: '@ou_3658a80b8ff9251eee1c2b0f36d1a 请看',
      at: ['ou_3658a80b8ff9251eee1c2b0f36d1a']
    });
    const request = buildLarkAvatarSendInput({
      chat: '7246718914305097756',
      text: 'hi',
      replyTo: '7246718914305097758'
    });
    expect(request.chat).toBe('7246718914305097756');
    expect(request.replyTo).toBe('7246718914305097758');
  });

  it('fails with actionable messages for missing or conflicting input', () => {
    expect(() => buildLarkAvatarSendInput({ text: 'hi' })).toThrow(/--chat 必填/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1' })).toThrow(/消息正文不能为空/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', text: 'hi', textFile: 'a.txt' })).toThrow(/只能用一个/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', text: '  ' })).toThrow(/消息正文不能为空/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', text: 'hi', match: 'prefix' })).toThrow(/exact 或 fuzzy/);
  });

  it('formats a human-readable send result', () => {
    expect(formatLarkAvatarSendResult({
      messageId: 'om_sent',
      chatId: '900001',
      rootId: 555,
      mentions: [{ userId: 42, name: '张三' }]
    })).toBe('已发送 om_sent\n群：900001\n回复：555\n提及：@张三（42）\n');

    expect(formatLarkAvatarSendResult({
      messageId: 'om_img_1',
      chatId: '900001',
      rootId: null,
      mentions: [],
      attachments: [
        { kind: 'image', fileName: 'chart.png', key: 'img_v3_1', messageId: 'om_img_1' },
        { kind: 'file', fileName: 'report.pdf', key: 'file_v3_1', messageId: 'om_file_1' }
      ]
    })).toBe('已发送 om_img_1\n群：900001\n附件：图片 chart.png（key=img_v3_1，msg=om_img_1）、文件 report.pdf（key=file_v3_1，msg=om_file_1）\n');
  });

  it('builds image-only, file-only and mixed media requests while resolving relative local paths', () => {
    expect(buildLarkAvatarSendInput({
      chat: '发布群',
      image: ['./chart.png', 'https://example.com/a.png', 'data:image/png;base64,iVBORw==', 'img_v3_existing_key'],
      file: ['./report.pdf', 'https://example.com/logs.zip']
    }, undefined, '/work/repo')).toEqual({
      chat: '发布群',
      images: [
        '/work/repo/chart.png',
        'https://example.com/a.png',
        'data:image/png;base64,iVBORw==',
        'img_v3_existing_key'
      ],
      files: [
        '/work/repo/report.pdf',
        'https://example.com/logs.zip'
      ]
    });

    expect(buildLarkAvatarSendInput({
      chat: '900001',
      text: '结果如下：<img src="./chart.png"/>',
      replyTo: 'om_1',
      inThread: true
    }, undefined, '/work/repo')).toEqual({
      chat: '900001',
      text: '结果如下：<img src="./chart.png"/>',
      cwd: '/work/repo',
      replyTo: 'om_1',
      inThread: true
    });

    expect(() => buildLarkAvatarSendInput({ chat: '900001', image: ['   '] })).toThrow(/--image 不能为空/);
    expect(() => buildLarkAvatarSendInput({ chat: '900001', file: [''] })).toThrow(/--file 不能为空/);
    expect(() => buildLarkAvatarSendInput({ chat: '900001', image: ['./a.png'], at: ['张三'] })).toThrow(/--at 需要同时提供/);
  });

  it('builds interactive card requests from --card, --card-file (including stdin -) and --staged-message-id', () => {
    const cardJson = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '**发布完成**' }] }
    });
    expect(buildLarkAvatarSendInput({
      chat: 'Project Updates',
      card: cardJson,
      idempotencyKey: 'rel-100',
      bot: 'cli_bot_1',
      match: 'exact'
    })).toEqual({
      chat: 'Project Updates',
      card: {
        schema: '2.0',
        body: { elements: [{ tag: 'markdown', content: '**发布完成**' }] }
      },
      idempotencyKey: 'rel-100',
      bot: 'cli_bot_1',
      match: 'exact'
    });

    const readFile = vi.fn(() => cardJson);
    expect(buildLarkAvatarSendInput({
      chat: 'oc_1',
      cardFile: '-',
      replyTo: '7900555',
      inThread: true
    }, readFile)).toEqual({
      chat: 'oc_1',
      card: {
        schema: '2.0',
        body: { elements: [{ tag: 'markdown', content: '**发布完成**' }] }
      },
      replyTo: '7900555',
      inThread: true
    });
    expect(readFile).toHaveBeenCalledWith('-');

    expect(buildLarkAvatarSendInput({
      chat: '900001',
      stagedMessageId: '7900101',
      idempotencyKey: 'retry-1'
    })).toEqual({
      chat: '900001',
      stagedMessageId: '7900101',
      idempotencyKey: 'retry-1'
    });
  });

  it('rejects incompatible card flag combinations and invalid card JSON loudly', () => {
    const validCard = '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"ok"}]}}';
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, cardFile: './card.json' })).toThrow(/只能用一个/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, text: 'hello' })).toThrow(/不能与/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, image: ['./a.png'] })).toThrow(/不能与/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, file: ['./a.pdf'] })).toThrow(/不能与/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, at: ['张三'] })).toThrow(/不支持 --at/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, replyTo: 'om_1' })).toThrow(/不支持引用回复/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: validCard, inThread: true })).toThrow(/需要同时提供 --reply-to/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', text: 'hi', bot: 'cli_1' })).toThrow(/仅支持在发送交互卡片/);
    expect(() => buildLarkAvatarSendInput({ chat: 'oc_1', card: '{broken' })).toThrow(/语法无效/);
    expect(() => buildLarkAvatarSendInput({
      chat: 'oc_1',
      card: '{"schema":"2.0","config":{"enable_forward":false},"body":{"elements":[{"tag":"markdown","content":"x"}]}}'
    })).toThrow(/enable_forward/);
  });

  it('formats card send results with staged message metadata and callback guidance', () => {
    expect(formatLarkAvatarSendResult({
      messageId: '7400001',
      chatId: '900001',
      rootId: '7900777',
      stagedMessageId: '7900101',
      card: {
        delivery: 'bridge_forward',
        stagedMessageId: '7900101',
        botName: '发布助手',
        reusedStaged: true,
        idempotentReplay: false,
        hasInteractiveCallbacks: true
      }
    })).toBe(
      '已发送 7400001\n'
      + '群：900001\n'
      + '话题：7900777\n'
      + '卡片暂存：7900101（复用已暂存，桥接机器人=发布助手）\n'
      + '提示：卡片含交互回调/表单组件，按钮回调仍需由原机器人服务端处理；URL 跳转按钮开箱即用。\n'
    );
  });

  it('builds fake reaction input and validates the operator type', () => {
    expect(buildLarkAvatarReactionInput({
      message: ' om_fake ',
      emoji: ' THUMBSUP ',
      operator: 'ou_me',
      operatorType: 'user',
      actionTime: '1000',
      chat: 'oc_test',
      chatName: '测试群',
      sender: '张三',
      content: '整理发布说明'
    })).toEqual({
      messageId: 'om_fake',
      emojiType: 'THUMBSUP',
      operatorId: 'ou_me',
      operatorType: 'user',
      actionTime: '1000',
      chatId: 'oc_test',
      chatName: '测试群',
      senderName: '张三',
      content: '整理发布说明'
    });
    expect(() => buildLarkAvatarReactionInput({ message: '', emoji: 'DONE' })).toThrow(/--message 必填/);
    expect(() => buildLarkAvatarReactionInput({ message: 'om_1', emoji: '' })).toThrow(/--emoji 必填/);
    expect(() => buildLarkAvatarReactionInput({ message: 'om_1', emoji: 'DONE', operatorType: 'human' })).toThrow(/user、bot 或 app/);
  });

  it('formats diagnostics with skip reasons instead of hiding them', () => {
    const text = formatLarkAvatarDiagnostics({
      lastEvent: {
        at: '2026-01-01T00:00:00.000Z', messageId: 'om_1', emojiType: 'THUMBSUP',
        operatorType: 'user', operatorId: 'ou_me', outcome: 'ignored:emoji_mismatch', detail: 'DONE'
      },
      triggers: [{
        createdAt: '2026-01-01T00:00:00.000Z', emoji: 'THUMBSUP', state: 'ignored', reason: 'bot_reaction'
      }]
    });
    expect(text).toContain('ignored:emoji_mismatch：DONE');
    expect(text).toContain('THUMBSUP ignored（bot_reaction）');
    expect(reactionDiagnosticsLimit('0')).toBe(1);
    expect(reactionDiagnosticsLimit('500')).toBe(100);
    expect(reactionDiagnosticsLimit(undefined)).toBe(10);

    const rich = formatLarkAvatarDiagnostics({
      source: {
        boundBotAppIds: ['cli_bound'],
        bindingState: 'bound_ready',
        bots: [
          { appId: 'cli_bound', name: '主力 Bot', bound: true, activeListening: true, listening: true, reactionResponseEnabled: true, chatCount: 5 },
          { appId: 'cli_other', name: '备用 Bot', bound: false, activeListening: false, listening: false, reactionResponseEnabled: false }
        ],
        uncoveredListenChats: [{ chatId: 'oc_missing', name: '项目群' }]
      },
      lastEvent: {
        at: '2026-01-01T00:00:00.000Z',
        messageId: 'om_multi',
        emojiType: 'THUMBSUP',
        operatorType: 'user',
        operatorId: 'ou_me',
        appId: 'cli_bound',
        botName: '主力 Bot',
        outcome: 'triggered:main',
        appAttempts: [
          { appId: 'cli_bound', botName: '主力 Bot', outcome: 'triggered:main' },
          { appId: 'cli_other', botName: '备用 Bot', outcome: 'ignored:bot_not_bound' }
        ]
      },
      triggers: []
    });
    expect(rich).toContain('绑定=cli_bound');
    expect(rich).toContain('已入群 5 个');
    expect(rich).toContain('项目群');
    expect(rich).toContain('ignored:bot_not_bound');
  });

  it('builds and validates on-demand download-image input and blocks path traversal keys', () => {
    expect(buildLarkAvatarDownloadImageInput({
      chat: ' 7246718914305097756 ',
      message: ' 7300010 ',
      imageKey: ' img_v3_chart_1 ',
      out: './saved/chart.png'
    }, '/tmp/work')).toEqual({
      chat: '7246718914305097756',
      messageId: '7300010',
      imageKey: 'img_v3_chart_1',
      out: '/tmp/work/saved/chart.png',
      cwd: '/tmp/work'
    });

    expect(() => buildLarkAvatarDownloadImageInput({ chat: '', message: 'om_1', imageKey: 'img_v3_1' }))
      .toThrow(/--chat 必填/);
    expect(() => buildLarkAvatarDownloadImageInput({ chat: 'oc_1', message: '', imageKey: 'img_v3_1' }))
      .toThrow(/--message 必填/);
    expect(() => buildLarkAvatarDownloadImageInput({ chat: 'oc_1', message: 'om_1', imageKey: '' }))
      .toThrow(/--image-key 必填/);
    expect(() => buildLarkAvatarDownloadImageInput({ chat: 'oc_1', message: 'om_1', imageKey: '../etc/passwd' }))
      .toThrow(/--image-key 格式无效/);
    expect(() => buildLarkAvatarDownloadImageInput({ chat: 'oc_1', message: 'om_1', imageKey: 'img_v3_1', out: '  ' }))
      .toThrow(/--out 不能为空/);
  });

  it('calls daemon /api/lark-avatar/download-image, formats text/json output, and throws structured LarkAvatarCliError on failure', async () => {
    const fakeDaemon = { url: 'http://127.0.0.1:4310', token: 'tok', pid: 1 };
    const requireDaemon = vi.fn(() => fakeDaemon);
    const callDaemon = vi.fn(async () => ({
      ok: true,
      path: '/tmp/agent-dock/lark-avatar-resources/om_1/img-1-abc.png',
      chatId: '7246718914305097756',
      messageId: 'om_1',
      imageKey: 'img_v3_1',
      contentType: 'image/png',
      extension: 'png',
      size: 1024
    }));

    const textOut = await runLarkAvatarDownloadImage(
      { chat: '7246718914305097756', message: 'om_1', imageKey: 'img_v3_1', cwd: '/tmp/work' },
      { requireDaemon, callDaemon: callDaemon as unknown as typeof import('../session-cli.js').callDaemon }
    );
    expect(callDaemon).toHaveBeenCalledWith(
      fakeDaemon,
      '/api/lark-avatar/download-image',
      'POST',
      { chat: '7246718914305097756', messageId: 'om_1', imageKey: 'img_v3_1', cwd: '/tmp/work' },
      { timeoutMs: 60_000 }
    );
    expect(textOut).toContain('已下载图片到本地：/tmp/agent-dock/lark-avatar-resources/om_1/img-1-abc.png');
    expect(formatLarkAvatarDownloadImageResult({ path: '/tmp/a.png', chatId: '1', messageId: '2', imageKey: 'k' }))
      .toContain('/tmp/a.png');

    const jsonOut = await runLarkAvatarDownloadImage(
      { chat: '7246718914305097756', message: 'om_1', imageKey: 'img_v3_1', json: true, cwd: '/tmp/work' },
      { requireDaemon, callDaemon: callDaemon as unknown as typeof import('../session-cli.js').callDaemon }
    );
    expect(JSON.parse(jsonOut)).toMatchObject({
      ok: true,
      path: '/tmp/agent-dock/lark-avatar-resources/om_1/img-1-abc.png'
    });

    const failingCall = vi.fn(async () => {
      throw new DaemonCallError('图片下载鉴权失败', 401, {
        code: 'LARK_MEDIA_DOWNLOAD_AUTH',
        message: '图片下载鉴权失败'
      });
    });
    await expect(runLarkAvatarDownloadImage(
      { chat: '7246718914305097756', message: 'om_1', imageKey: 'img_v3_1', json: true },
      { requireDaemon, callDaemon: failingCall as unknown as typeof import('../session-cli.js').callDaemon }
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof LarkAvatarCliError
      && error.json === true
      && error.error.code === 'LARK_MEDIA_DOWNLOAD_AUTH'
      && error.error.message.includes('鉴权失败')
    );
  });

  it('parses comma-separated and repeated --reaction-emoji CLI flags and prints all configured emojis (#148)', () => {
    expect(parseReactionEmojiCliOption('OK,DONE')).toEqual(['OK', 'DONE']);
    expect(parseReactionEmojiCliOption('OK，DONE')).toEqual(['OK', 'DONE']);
    expect(parseReactionEmojiCliOption(['OK', 'DONE,Fire'])).toEqual(['OK', 'DONE', 'Fire']);
    expect(parseReactionEmojiCliOption('')).toEqual([]);
    expect(parseReactionEmojiCliOption(['  '])).toEqual([]);

    const multiSummary = formatLarkAvatarConfigSummary({
      state: 'connected',
      config: {
        region: 'feishu',
        listening: true,
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: 'OK',
        reactionTriggerEmojis: ['OK', 'DONE'],
        reactionTriggerRoute: 'main'
      }
    });
    expect(multiSummary).toContain('emoji=OK, DONE');

    const legacySummary = formatLarkAvatarConfigSummary({
      state: 'connected',
      config: {
        region: 'feishu',
        listening: true,
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: 'THUMBSUP',
        reactionTriggerRoute: 'main'
      }
    });
    expect(legacySummary).toContain('emoji=THUMBSUP');

    const emptySummary = formatLarkAvatarConfigSummary({
      state: 'connected',
      config: {
        region: 'feishu',
        listening: true,
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: '',
        reactionTriggerEmojis: [],
        reactionTriggerRoute: 'main'
      }
    });
    expect(emptySummary).toContain('emoji=未设置');
  });

  it('formats real live link and sync loop states in lark avatar status output (#156)', () => {
    const unconnected = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      account: { name: 'AX' }
    });
    expect(unconnected).toContain('连接状态：disconnected（AX）');
    expect(unconnected).toContain('实时长连接：未建立');
    expect(unconnected).toContain('定时补收：未启动');

    const running = formatLarkAvatarStatus({
      configured: true,
      connected: true,
      live: true,
      listening: true,
      state: 'connected',
      connectionState: 'connected',
      syncLoopActive: true,
      account: { name: 'AX' }
    });
    expect(running).toContain('实时长连接：在线');
    expect(running).toContain('定时补收：运行中');

    const disabledFallback = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false
    });
    expect(disabledFallback).toContain('实时长连接：已禁听 (--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true)');

    const disabledEnv = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'env',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false
    });
    expect(disabledEnv).toContain('实时长连接：已禁听 (AGENTDOCK_DISABLE_LARK_LISTENER=true)');
    expect(disabledEnv).not.toContain('--no-lark-listen');

    const disabledCli = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'cli',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false
    });
    expect(disabledCli).toContain('实时长连接：已禁听 (--no-lark-listen)');
    expect(disabledCli).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');

    const disabledBoth = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'both',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false
    });
    expect(disabledBoth).toContain('实时长连接：已禁听 (--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true)');

    const reconnecting = formatLarkAvatarStatus({
      configured: true,
      connected: false,
      live: true,
      listening: true,
      listeningDisabled: true,
      state: 'connecting',
      connectionState: 'reconnecting',
      syncLoopActive: false
    });
    expect(reconnecting).toContain('实时长连接：重连中');
  });
});
