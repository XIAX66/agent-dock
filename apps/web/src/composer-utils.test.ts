import { afterEach, describe, expect, it } from 'vitest';
import { resetLocaleForTest, setLocalePreference } from './i18n';
import { buildPrompt, commandsFromEvents, composerSubmitValue, contextStatsFromEvents, estimateApproxTokenCount, filterAgentModels, filterWorkspaceOptions, formatApproxTokens, getModelReadiness, isExplicitWorkspacePath, isHomeDirectory, parsePromptToDraft, queuedImageThumbnailUrl, replaceSlashQuery, resolveTopLeftPopoverPlacement, resolveWorkspaceEnterTarget, shouldDismissComposerPanel, slashQuery, workspaceBasename, workspaceLabel } from './composer-utils';

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('composer submit snapshot', () => {
  it('prefers the live editor value over the debounced controlled state', () => {
    // 打字后 200ms 内按 Enter：state 还停在上一拍，编辑器已经是完整内容。
    expect(composerSubmitValue('第二条完整内容', '第一条')).toBe('第二条完整内容');
    // 第一次发送后 state 已清空，第二次快速输入同样不能被旧 state 覆盖。
    expect(composerSubmitValue('第二条', '')).toBe('第二条');
  });

  it('falls back to state only when the editor is not mounted yet', () => {
    expect(composerSubmitValue(undefined, '草稿恢复内容')).toBe('草稿恢复内容');
    expect(composerSubmitValue(null, '')).toBe('');
    expect(composerSubmitValue('', '旧内容')).toBe('');
  });
});

describe('composer references', () => {
  it('never emits a leading slash, which the CLI would read as a slash command', () => {
    const prompt = buildPrompt('检查这里', [
      { id: 'f', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' },
      { id: 's', kind: 'skill', label: 'review', value: 'review' }
    ]);
    expect(prompt).toBe('[文件] /repo/App.tsx\n\n[技能] review\n\n检查这里');
    // 以 / 开头会被 Claude Code 当成斜杠命令，回一条 Unknown command: /file 混进会话。
    expect(prompt.startsWith('/')).toBe(false);
  });

  it('writes an image reference as a path line plus the markdown image', () => {
    const prompt = buildPrompt('看图', [{ id: 'i', kind: 'image', label: 'shot.png', value: '/Users/me/.agentdock/uploads/ses1/1700-abc.png' }]);
    expect(prompt).toBe('[图片] /Users/me/.agentdock/uploads/ses1/1700-abc.png\n\n![shot.png](/Users/me/.agentdock/uploads/ses1/1700-abc.png)\n\n看图');
    expect(prompt.startsWith('/')).toBe(false);
  });

  it('writes an advertised skill as a real slash command on the first line', () => {
    // 通告过的技能就是真的斜杠命令，`/名字` 必须独占首行才能被 CLI 执行，
    // 所以它要排在其他引用块前面（引用块本身对 CLI 是惰性文本）。
    const prompt = buildPrompt('看下这个文档', [
      { id: 'f', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' },
      { id: 's', kind: 'skill', label: 'lark-doc', value: 'lark-doc' }
    ], ['lark-doc', 'compact']);
    expect(prompt).toBe('/lark-doc\n\n[文件] /repo/App.tsx\n\n看下这个文档');

    const { text, references } = parsePromptToDraft(prompt, ['lark-doc', 'compact']);
    expect(text).toBe('看下这个文档');
    // 提升会把技能挪到最前面，退回草稿时顺序跟着变，内容不丢。
    expect(references).toEqual([
      { id: 'skill-lark-doc', kind: 'skill', label: 'lark-doc', value: 'lark-doc' },
      { id: 'file-/repo/App.tsx', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' }
    ]);
  });

  it('keeps an advertised /plan first when an uploaded file is attached', () => {
    expect(buildPrompt('/plan review this', [{ id: 'f', kind: 'file', label: 'a.md', value: '/repo/a.md' }], ['plan']))
      .toBe('/plan review this\n\n[文件] /repo/a.md');
  });

  it('prepends quoted text as a markdown blockquote before the user reply', () => {
    expect(buildPrompt('能举个例子吗', [], [], '第一段\n\n第二段'))
      .toBe('> 第一段\n>\n> 第二段\n\n能举个例子吗');
    expect(buildPrompt('结合这个文件看', [{ id: 'f', kind: 'file', label: 'a.ts', value: '/repo/a.ts' }], [], 'Agent 的建议'))
      .toBe('[文件] /repo/a.ts\n\n> Agent 的建议\n\n结合这个文件看');
    expect(buildPrompt('/plan 按这个思路改', [], ['plan'], 'Agent 的建议'))
      .toBe('/plan 按这个思路改\n\n> Agent 的建议');
  });

  it('keeps a leading slash that the Agent never advertised as plain text', () => {
    // 用户手打的未知命令不该被当成技能 chip 退回来，否则编辑排队任务会改写他的输入。
    const { text, references } = parsePromptToDraft('/not-a-real-command\n\n读一下', ['compact']);
    expect(references).toEqual([]);
    expect(text).toBe('/not-a-real-command\n\n读一下');
  });

  it('detects and replaces the slash token at the caret', () => {
    expect(slashQuery('先看一下 /ski')).toBe('ski');
    expect(replaceSlashQuery('先看一下 /ski', '/skills ')).toBe('先看一下 /skills ');
  });

  it('derives context usage, compaction, and advertised commands from ACP status events', () => {
    const events: any[] = [
      { type: 'status', data: { state: 'usage', used: 18_000, size: 200_000 } },
      { type: 'status', data: { state: 'usage', used: 8_000, size: 200_000 } },
      { type: 'status', data: { state: 'usage', used: 11_000, size: 200_000 } },
      { type: 'status', data: { state: 'commands', availableCommands: [{ name: '/compact', description: 'Compact context' }] } }
    ];
    expect(contextStatsFromEvents(events)).toEqual({ used: 11_000, size: 200_000, compacted: 10_000, percentage: 5.5 });
    expect(commandsFromEvents(events)).toEqual([{ name: 'compact', description: 'Compact context' }]);
  });

  it('ignores zero-usage reports from proxied models instead of showing 0/200k', () => {
    // 反代模型（auto_model/seed-*）会吐 used=0 的 usage_update：不能接受，否则上下文显示 0，
    // 且此前的真实用量会被误算进「压缩」。
    expect(contextStatsFromEvents([{ type: 'status', data: { state: 'usage', used: 0, size: 200_000 } } as any])).toEqual({});
    const mixed: any[] = [
      { type: 'status', data: { state: 'usage', used: 30_000, size: 200_000 } },
      { type: 'status', data: { state: 'usage', used: 0, size: 200_000 } }
    ];
    expect(contextStatsFromEvents(mixed)).toMatchObject({ used: 30_000, compacted: 0 });
  });

  it('lets the user keep sending while the model catalog loads or fails', () => {
    // 模型列表只服务于「切换模型」下拉，发消息用会话已有的 model。
    // 探测一次要真起 ACP 会话（实测 codex 首次 9.1s），不该把输入框锁住。
    expect(getModelReadiness({ loaded: false, loading: true, switching: false, failed: false })).toMatchObject({ kind: 'loading' });
    expect(getModelReadiness({ loaded: false, loading: false, switching: false, failed: true })).toMatchObject({ kind: 'loading' });
    expect(getModelReadiness({ loaded: false, loading: false, switching: false, failed: false })).toMatchObject({ kind: 'loading' });
    expect(getModelReadiness({ loaded: true, loading: true, switching: false, failed: false })).toEqual({ kind: 'ready' });
  });

  it('only blocks sending while a model switch is in flight', () => {
    // 切换途中会话 model 处于中间态，这时发出去可能用错模型——这是唯一该拦的情况。
    expect(getModelReadiness({ loaded: true, loading: false, switching: true, failed: false })).toMatchObject({ kind: 'blocked', label: '模型切换中…' });
  });

  it('does not leave the composer stuck on 模型加载中 when a failed probe keeps retrying', () => {
    // react-query 失败后会重试，重试期间 isFetching 仍为 true，调用方算出的
    // loading 与 failed 会同时为真。旧实现在此永远返回「模型加载中」且阻塞发送，
    // 表现为输入框被无限锁死。现在无论落在哪个分支都不再是 blocked。
    const retrying = getModelReadiness({ loaded: false, loading: true, switching: false, failed: true });
    expect(retrying.kind).not.toBe('blocked');
  });

  it('dismisses an open panel only for interactions outside the popover and its triggers', () => {
    expect(shouldDismissComposerPanel({ insidePopover: true, onPanelTrigger: false })).toBe(false);
    expect(shouldDismissComposerPanel({ insidePopover: false, onPanelTrigger: true })).toBe(false);
    expect(shouldDismissComposerPanel({ insidePopover: false, onPanelTrigger: false })).toBe(true);
  });
});

describe('filterAgentModels', () => {
  const models = [
    { id: 'default', name: 'Default (recommended)' },
    { id: 'opus', name: 'workbuddy/deepseek-v4.1-flash[1m]' },
    { id: 'fable', name: 'Fable' },
    { id: 'auto/auto', name: 'Auto · routing group' },
    { id: 'auto/hy3', name: 'Hy3 · routing group' },
    { id: 'auto/glm-5.3[1m]', name: 'GLM-5.3 · routing group' },
    { id: 'auto/glm-5.3-flash[1m]', name: 'GLM-5.3-Flash · routing group' }
  ];

  it('matches visible name, id, and routing-group ids case-insensitively', () => {
    expect(filterAgentModels(models, 'opus').map(m => m.id)).toEqual(['opus']);
    expect(filterAgentModels(models, 'GLM').map(m => m.id)).toEqual(['auto/glm-5.3[1m]', 'auto/glm-5.3-flash[1m]']);
    expect(filterAgentModels(models, 'routing').map(m => m.id)).toEqual(['auto/auto', 'auto/hy3', 'auto/glm-5.3[1m]', 'auto/glm-5.3-flash[1m]']);
    expect(filterAgentModels(models, 'auto/hy3').map(m => m.id)).toEqual(['auto/hy3']);
  });

  it('requires every term to match somewhere in name or id', () => {
    expect(filterAgentModels(models, 'glm flash').map(m => m.id)).toEqual(['auto/glm-5.3-flash[1m]']);
    expect(filterAgentModels(models, 'fable opus')).toEqual([]);
  });

  it('shows the full list for an empty or whitespace-only query, preserving order', () => {
    expect(filterAgentModels(models, '')).toEqual(models);
    expect(filterAgentModels(models, '   ')).toEqual(models);
    expect(filterAgentModels(models, ' FABLE ')).toEqual([{ id: 'fable', name: 'Fable' }]);
  });

  it('matches dsh-acp opaque models by decoded displayId terms', () => {
    const dshModels = [
      { id: '["magpie","workbuddy/deepseek-v4.1-flash"]', name: 'DeepSeek V4.1 Flash · WorkBuddy', displayId: 'magpie/workbuddy/deepseek-v4.1-flash' },
      { id: '["magpie","workbuddy/glm-5.4"]', name: 'GLM-5.4' }
    ];
    expect(filterAgentModels(dshModels, 'magpie/workbuddy/glm-5.4')).toEqual([dshModels[1]]);
    expect(filterAgentModels(dshModels, 'magpie deepseek')).toEqual([dshModels[0]]);
  });
});

describe('composer references (continued)', () => {
  it('parses a queued prompt back into body text and reference chips for editing', () => {
    const prompt = buildPrompt('帮我看看这张图', [
      { id: 'i', kind: 'image', label: 'screenshot.png', value: '/Users/me/.agentdock/uploads/ses1/1700-abc.png' },
      { id: 'f', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' },
      { id: 's', kind: 'skill', label: 'review', value: 'review' }
    ]);
    const { text, references } = parsePromptToDraft(prompt);
    expect(text).toBe('帮我看看这张图');
    expect(references).toEqual([
      { id: 'image-/Users/me/.agentdock/uploads/ses1/1700-abc.png', kind: 'image', label: 'screenshot.png', value: '/Users/me/.agentdock/uploads/ses1/1700-abc.png' },
      { id: 'file-/repo/App.tsx', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' },
      { id: 'skill-review', kind: 'skill', label: 'review', value: 'review' }
    ]);
  });

  it('treats a file line not followed by an image block as a file reference', () => {
    const { text, references } = parsePromptToDraft('[文件] /repo/App.tsx\n\n读一下');
    expect(text).toBe('读一下');
    expect(references).toEqual([{ id: 'file-/repo/App.tsx', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' }]);
  });

  it('still parses the legacy /file and /skills prefixes stored in queued tasks', () => {
    const { text, references } = parsePromptToDraft('/file /repo/App.tsx\n\n/skills review\n\n读一下');
    expect(text).toBe('读一下');
    expect(references).toEqual([
      { id: 'file-/repo/App.tsx', kind: 'file', label: 'App.tsx', value: '/repo/App.tsx' },
      { id: 'skill-review', kind: 'skill', label: 'review', value: 'review' }
    ]);
  });

  it('keeps body content that merely looks like reference syntax as plain text', () => {
    // 正文一旦开始，后续 [文件]、![]() 等都是用户写的内容，不再解析为引用。
    const { text, references } = parsePromptToDraft('先读这个：\n\n[文件] /repo/secret.ts\n\n![不是引用](x.png)');
    expect(references).toEqual([]);
    expect(text).toBe('先读这个：\n\n[文件] /repo/secret.ts\n\n![不是引用](x.png)');
  });
});

describe('queuedImageThumbnailUrl', () => {
  it('把上传路径还原成带 /uploads/ 段的接口 URL', () => {
    expect(queuedImageThumbnailUrl('/Users/x/.agentdock/uploads/ses_abc/shot.png'))
      .toBe('/api/sessions/ses_abc/uploads/shot.png');
  });
  it('支持多级文件名（子目录）', () => {
    expect(queuedImageThumbnailUrl('/data/uploads/ses_1/sub/dir/img.jpg'))
      .toBe('/api/sessions/ses_1/uploads/sub/dir/img.jpg');
  });
  it('缺少 /uploads/ 或只有一段时返回 undefined，回退到原引用', () => {
    expect(queuedImageThumbnailUrl('/tmp/agentdock/shot.png')).toBeUndefined();
    expect(queuedImageThumbnailUrl('/tmp/uploads/ses_abc')).toBeUndefined();
    expect(queuedImageThumbnailUrl('/tmp/uploads//file.png')).toBeUndefined();
  });
});

describe('workspaceBasename', () => {
  it('只取最后一段，chip 上不展示长路径', () => {
    expect(workspaceBasename('/Users/me/Desktop/code/agent-dock')).toBe('agent-dock');
    expect(workspaceBasename('/Users/me/')).toBe('me');
  });

  it('空串与根路径原样返回，不产生越界', () => {
    expect(workspaceBasename('')).toBe('');
    expect(workspaceBasename('/')).toBe('/');
  });
});

describe('workspaceLabel', () => {
  it('主目录不把用户名当工作区名', () => {
    expect(isHomeDirectory('/Users/codeax', '/Users/codeax')).toBe(true);
    expect(isHomeDirectory('/Users/codeax/', '/Users/codeax')).toBe(true);
    expect(workspaceLabel('/Users/codeax', '/Users/codeax')).toBe('主目录');
  });

  it('普通目录仍然显示最后一段', () => {
    expect(workspaceLabel('/Users/codeax/work/agent-dock', '/Users/codeax')).toBe('agent-dock');
    expect(workspaceLabel('/Users/other', '/Users/codeax')).toBe('other');
  });

  it('没有 homeDirectory 时保持原样', () => {
    expect(workspaceLabel('/Users/codeax')).toBe('codeax');
  });
});

describe('filterWorkspaceOptions', () => {
  const home = '/Users/codeax';
  const options = [
    '/Users/codeax/workspace/agent-dock',
    '/Users/codeax/workspace/agent-dock-docs',
    '/Users/codeax/projects/my-repo',
    '/Users/codeax',
    '/Users/codeax2/other-repo',
    '/tmp/sandbox'
  ];

  it('returns the full list in original order for empty or whitespace-only queries', () => {
    expect(filterWorkspaceOptions(options, '', home)).toEqual(options);
    expect(filterWorkspaceOptions(options, '   ', home)).toEqual(options);
  });

  it('matches basename, full path, localized home label, and tilde shorthand case-insensitively', () => {
    expect(filterWorkspaceOptions(options, 'MY-REPO', home)).toEqual(['/Users/codeax/projects/my-repo']);
    expect(filterWorkspaceOptions(options, 'sandbox', home)).toEqual(['/tmp/sandbox']);
    expect(filterWorkspaceOptions(options, 'projects', home)).toEqual(['/Users/codeax/projects/my-repo']);
    expect(filterWorkspaceOptions(options, '主目录', home)).toEqual(['/Users/codeax']);

    setLocalePreference('en-US', { syncServer: false });
    expect(filterWorkspaceOptions(options, 'home', home)).toEqual(['/Users/codeax']);

    // `~` 简写匹配主目录及其子目录，但不误匹配前缀相近的 `/Users/codeax2/...`
    expect(filterWorkspaceOptions(options, '~/workspace', home)).toEqual([
      '/Users/codeax/workspace/agent-dock',
      '/Users/codeax/workspace/agent-dock-docs'
    ]);
    expect(filterWorkspaceOptions(options, '~', home)).toEqual([
      '/Users/codeax/workspace/agent-dock',
      '/Users/codeax/workspace/agent-dock-docs',
      '/Users/codeax/projects/my-repo',
      '/Users/codeax'
    ]);
  });

  it('applies whitespace-tokenized AND matching across label and path', () => {
    expect(filterWorkspaceOptions(options, 'workspace docs', home)).toEqual(['/Users/codeax/workspace/agent-dock-docs']);
    expect(filterWorkspaceOptions(options, 'codeax repo', home)).toEqual([
      '/Users/codeax/projects/my-repo',
      '/Users/codeax2/other-repo'
    ]);
    expect(filterWorkspaceOptions(options, 'workspace sandbox', home)).toEqual([]);
  });

  it('returns an empty list when nothing matches instead of falling back to unfiltered options', () => {
    expect(filterWorkspaceOptions(options, 'does-not-exist', home)).toEqual([]);
  });
});

describe('isExplicitWorkspacePath & resolveWorkspaceEnterTarget', () => {
  it('distinguishes explicit absolute/tilde/Windows paths from bare search keywords', () => {
    expect(isExplicitWorkspacePath('/')).toBe(true);
    expect(isExplicitWorkspacePath('/Users/codeax/new-repo')).toBe(true);
    expect(isExplicitWorkspacePath('  /tmp/work  ')).toBe(true);
    expect(isExplicitWorkspacePath('~')).toBe(true);
    expect(isExplicitWorkspacePath('~/workspace/new-repo')).toBe(true);
    expect(isExplicitWorkspacePath('~\\workspace\\new-repo')).toBe(true);
    expect(isExplicitWorkspacePath('C:\\Projects\\app')).toBe(true);
    expect(isExplicitWorkspacePath('D:/Projects/app')).toBe(true);
    expect(isExplicitWorkspacePath('\\\\server\\share\\repo')).toBe(true);

    expect(isExplicitWorkspacePath('')).toBe(false);
    expect(isExplicitWorkspacePath('   ')).toBe(false);
    expect(isExplicitWorkspacePath('agent-dock')).toBe(false);
    expect(isExplicitWorkspacePath('my repo')).toBe(false);
    expect(isExplicitWorkspacePath('relative/path')).toBe(false);
    expect(isExplicitWorkspacePath('~otheruser')).toBe(false);
  });

  it('applies explicit paths directly on Enter, selects unique keyword matches, and refuses bare relative keywords', () => {
    // 空输入不改动目录
    expect(resolveWorkspaceEnterTarget('', ['/Users/codeax/repo'])).toBeUndefined();
    expect(resolveWorkspaceEnterTarget('   ', ['/Users/codeax/repo'])).toBeUndefined();

    // 手动粘贴或输入的绝对路径 / 波浪线路径：无论列表是否命中，均按原样应用
    expect(resolveWorkspaceEnterTarget('/tmp/brand-new-dir', [])).toBe('/tmp/brand-new-dir');
    expect(resolveWorkspaceEnterTarget(' ~/new-project ', [])).toBe('~/new-project');
    expect(
      resolveWorkspaceEnterTarget('/Users/codeax/workspace/agent', ['/Users/codeax/workspace/agent-dock'])
    ).toBe('/Users/codeax/workspace/agent');

    // 裸关键词仅在唯一命中时选中该候选目录
    expect(
      resolveWorkspaceEnterTarget('my-repo', ['/Users/codeax/projects/my-repo'])
    ).toBe('/Users/codeax/projects/my-repo');

    // 裸关键词零命中或多命中时，绝不把关键词当无效相对路径写入
    expect(resolveWorkspaceEnterTarget('nonexistent', [])).toBeUndefined();
    expect(
      resolveWorkspaceEnterTarget('agent', [
        '/Users/codeax/workspace/agent-dock',
        '/Users/codeax/workspace/agent-dock-docs'
      ])
    ).toBeUndefined();
  });
});

describe('resolveTopLeftPopoverPlacement', () => {
  it('opens upward with capped max-height when composer sits near the bottom of a session view', () => {
    expect(resolveTopLeftPopoverPlacement({ cardTop: 640, viewportHeight: 800 })).toEqual({
      direction: 'up',
      maxHeight: 420
    });
  });

  it('caps upward max-height to viewport space above the composer so tall plugin lists do not clip at the top', () => {
    expect(resolveTopLeftPopoverPlacement({ cardTop: 310, viewportHeight: 800 })).toEqual({
      direction: 'up',
      maxHeight: 290
    });
  });

  it('flips downward below the top bar when upward space is tight and downward space is clearly larger', () => {
    expect(resolveTopLeftPopoverPlacement({ cardTop: 180, viewportHeight: 560 })).toEqual({
      direction: 'down',
      maxHeight: 326
    });
  });

  it('maintains a usable minimum height floor even in ultra-short viewports', () => {
    expect(resolveTopLeftPopoverPlacement({ cardTop: 90, viewportHeight: 220 })).toEqual({
      direction: 'up',
      maxHeight: 160
    });
  });
});

describe('estimateApproxTokenCount & formatApproxTokens', () => {
  it('returns 0 for empty or whitespace-only text and at least 1 for non-empty text', () => {
    expect(estimateApproxTokenCount('')).toBe(0);
    expect(estimateApproxTokenCount('   \n\t  ')).toBe(0);
    expect(estimateApproxTokenCount('a')).toBe(1);
    expect(formatApproxTokens('', 'zh-CN')).toBe('约 0 token');
    expect(formatApproxTokens('', 'en-US')).toBe('~0 tokens');
    expect(formatApproxTokens('a', 'en-US')).toBe('~1 token');
  });

  it('estimates CJK and ASCII/code text using the shared live-tps heuristic', () => {
    // 12 ASCII chars -> 3 tokens
    expect(estimateApproxTokenCount('hello world!')).toBe(3);
    expect(formatApproxTokens('hello world!', 'zh-CN')).toBe('约 3 token');
    expect(formatApproxTokens('hello world!', 'en-US')).toBe('~3 tokens');

    // 6 CJK chars -> 4 tokens
    expect(estimateApproxTokenCount('你好世界测试')).toBe(4);
    expect(formatApproxTokens('你好世界测试', 'zh-CN')).toBe('约 4 token');
    expect(formatApproxTokens('你好世界测试', 'en-US')).toBe('~4 tokens');
  });

  it('formats mixed Chinese and XML prompt injections clearly and scales large counts with k suffix', () => {
    const mixed = '<agentdock-context>\n你的名字：小橘\n</agentdock-context>';
    const mixedCount = estimateApproxTokenCount(mixed);
    expect(mixedCount).toBeGreaterThan(10);
    expect(formatApproxTokens(mixed, 'zh-CN')).toBe(`约 ${mixedCount} token`);
    expect(formatApproxTokens(mixed, 'en-US')).toBe(`~${mixedCount} tokens`);

    // 4800 ASCII chars -> 1200 tokens -> 1.2k
    const largeAscii = 'abcd'.repeat(1200);
    expect(estimateApproxTokenCount(largeAscii)).toBe(1200);
    expect(formatApproxTokens(largeAscii, 'zh-CN')).toBe('约 1.2k token');
    expect(formatApproxTokens(largeAscii, 'en-US')).toBe('~1.2k tokens');

    // Follows global locale preference when locale argument is omitted
    setLocalePreference('en-US');
    expect(formatApproxTokens(largeAscii)).toBe('~1.2k tokens');
  });
});
