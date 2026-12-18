import { describe, expect, it, vi } from 'vitest';
import { isCard2DowngradedShell, parseLarkMessageContent } from './message-content.js';

describe('parseLarkMessageContent', () => {
  it('converts a Feishu post into readable text without leaking protocol JSON', async () => {
    const content = JSON.stringify({
      title: '',
      content: [[{ tag: 'text', text: '旧格式内容' }]],
      content_v2: [[
        { tag: 'text', text: '切到 ' },
        { tag: 'text', text: 'feat/agent-dock-migration' },
        { tag: 'text', text: ' 并 push 当前代码' }
      ]]
    });
    expect(await parseLarkMessageContent('post', content)).toEqual({
      text: '切到 feat/agent-dock-migration 并 push 当前代码',
      resources: []
    });
  });

  it('supports localized posts, links, images, and files', async () => {
    const content = JSON.stringify({ zh_cn: { title: '需求', content: [
      [{ tag: 'text', text: '参考 ' }, { tag: 'a', text: '说明', href: 'https://example.com' }],
      [{ tag: 'img', image_key: 'img_1' }, { tag: 'file', file_key: 'file_1', file_name: 'spec.pdf' }]
    ] } });
    expect(await parseLarkMessageContent('post', content)).toEqual({
      text: '需求\n\n参考 说明 (https://example.com)\n\n[图片][文件「spec.pdf」]',
      resources: [
        { key: 'img_1', type: 'image', label: '图片' },
        { key: 'file_1', type: 'file', label: '文件「spec.pdf」', fileName: 'spec.pdf' }
      ]
    });
  });

  it('extracts standalone image and file resources without exposing JSON', async () => {
    expect((await parseLarkMessageContent('image', '{"image_key":"img_1"}')).text).toBe('[图片]');
    expect(await parseLarkMessageContent('file', '{"file_key":"file_1","file_name":"brief.docx"}')).toMatchObject({
      text: '[文件「brief.docx」]', resources: [{ key: 'file_1', type: 'file', fileName: 'brief.docx' }]
    });
  });

  it('extracts readable Agent output from Card JSON 2.0 messages', async () => {
    const content = JSON.stringify({
      schema: '2.0', header: { title: { tag: 'plain_text', content: '✅ Peer Agent 已完成' }, subtitle: { tag: 'plain_text', content: '接口检查' } },
      body: { elements: [{ tag: 'markdown', content: '**结论：** 接口正常。' }] }
    });
    expect(await parseLarkMessageContent('interactive', content)).toEqual({
      text: '✅ Peer Agent 已完成\n\n接口检查\n\n**结论：** 接口正常。', resources: []
    });
  });

  it('extracts readable text from the raw_card_content wrapper returned by the message list API', async () => {
    const jsonCard = JSON.stringify({
      schema: '2.0',
      header: { property: {
        title: { tag: 'plain_text', property: { content: '✅ Peer Agent 已完成' } },
        subtitle: { tag: 'plain_text', property: { content: '协作回复' } }
      } },
      body: { property: { elements: [
        { tag: 'markdown', property: { elements: [
          { tag: 'plain_text', property: { content: 'pong' } },
          { tag: 'br', property: {} },
          { tag: 'link', property: { content: '详情', url: { url: 'https://example.com/task' } } }
        ] } }
      ] } }
    });
    const content = JSON.stringify({ json_card: jsonCard, card_schema: 2 });

    expect(await parseLarkMessageContent('interactive', content)).toEqual({
      text: '✅ Peer Agent 已完成\n\n协作回复\n\npong\n详情 (https://example.com/task)',
      resources: []
    });
  });

  it('expands merge_forward messages by fetching and parsing forwarded children', async () => {
    const fetchMessageItems = vi.fn(async () => [
      { messageId: 'om_parent', messageType: 'merge_forward', content: '"Merged and Forwarded Message"' },
      { messageId: 'om_child1', messageType: 'text', content: JSON.stringify({ text: '第一条转发内容' }), sender: { name: '张三' } },
      { messageId: 'om_child2', messageType: 'text', content: JSON.stringify({ text: '第二条转发内容' }), sender: { name: '李四' } }
    ]);
    const result = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"', {
      messageId: 'om_parent',
      fetchMessageItems
    });
    expect(fetchMessageItems).toHaveBeenCalledWith('om_parent');
    expect(result.text).toBe('张三: 第一条转发内容\n\n李四: 第二条转发内容');
    expect(result.resources).toEqual([]);
  });

  it('falls back gracefully when merge_forward has no fetcher or messageId', async () => {
    const withoutFetcher = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"');
    expect(withoutFetcher.text).toContain('合并转发');
    const withoutMessageId = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"', { fetchMessageItems: async () => [] });
    expect(withoutMessageId.text).toContain('合并转发');
  });

  it('extracts progress overview, stage/tool headers, code blocks, lists, and redacted footer links from Trace Card 2.0 raw_card_content', async () => {
    const jsonCard = JSON.stringify({
      schema: '2.0',
      body: {
        property: {
          elements: [
            {
              tag: 'column_set',
              property: {
                columns: [
                  {
                    tag: 'column',
                    property: {
                      elements: [
                        { tag: 'div', property: { text: { tag: 'plain_text', property: { content: '暮雪离歌: 这个卡片也没进度' } } } }
                      ]
                    }
                  },
                  {
                    tag: 'column',
                    property: {
                      elements: [
                        { tag: 'button', property: { text: { tag: 'plain_text', property: { content: '中断' } } } }
                      ]
                    }
                  }
                ]
              }
            },
            {
              tag: 'collapsible_panel',
              property: {
                header: {
                  title: {
                    tag: 'markdown',
                    property: {
                      elements: [
                        { tag: 'plain_text', property: { content: '耗时 24s　● 已完成　2 个阶段' } }
                      ]
                    }
                  }
                },
                elements: [
                  {
                    tag: 'collapsible_panel',
                    property: {
                      header: {
                        title: {
                          tag: 'markdown',
                          property: {
                            elements: [
                              { tag: 'plain_text', property: { content: '执行命令 git status　3s　● 已完成' } }
                            ]
                          }
                        }
                      },
                      elements: [
                        {
                          tag: 'collapsible_panel',
                          property: {
                            header: {
                              title: { tag: 'markdown', property: { content: 'git status' } }
                            },
                            elements: [
                              {
                                tag: 'markdown',
                                property: {
                                  elements: [
                                    { tag: 'bold', property: { content: '输入' } },
                                    { tag: 'code_block', property: { code: 'git status -sb' } },
                                    { tag: 'bold', property: { content: '结果' } },
                                    { tag: 'code_block', property: { contents: [{ tag: 'plain_text', property: { content: '## main' } }] } }
                                  ]
                                }
                              }
                            ]
                          }
                        }
                      ]
                    }
                  }
                ]
              }
            },
            {
              tag: 'markdown',
              property: {
                elements: [
                  { tag: 'p', property: { elements: [{ tag: 'plain_text', property: { content: '排查结论如下：' } }] } },
                  {
                    tag: 'ul',
                    property: {
                      elements: [
                        { tag: 'li', property: { elements: [{ tag: 'plain_text', property: { content: '进度条头部正常保留' } }] } },
                        { tag: 'li', property: { elements: [{ tag: 'plain_text', property: { content: '工具标题与代码块完整可读' } }] } }
                      ]
                    }
                  }
                ]
              }
            },
            {
              tag: 'column_set',
              property: {
                columns: [
                  {
                    tag: 'column',
                    property: {
                      elements: [
                        { tag: 'markdown', property: { content: '任务 task_1 · 耗时 24s' } }
                      ]
                    }
                  },
                  {
                    tag: 'column',
                    property: {
                      elements: [
                        {
                          tag: 'markdown',
                          property: {
                            elements: [
                              { tag: 'link', property: { content: '查看详情', url: { url: 'http://127.0.0.1:4310/sessions/ses_1?t=secret_token_should_not_leak' } } }
                            ]
                          }
                        }
                      ]
                    }
                  }
                ]
              }
            }
          ]
        }
      }
    });
    const content = JSON.stringify({ json_card: jsonCard, card_schema: 2 });
    const parsed = await parseLarkMessageContent('interactive', content);
    expect(parsed.text).toContain('暮雪离歌: 这个卡片也没进度');
    expect(parsed.text).toContain('耗时 24s　● 已完成　2 个阶段');
    expect(parsed.text).toContain('执行命令 git status　3s　● 已完成');
    expect(parsed.text).toContain('git status');
    expect(parsed.text).toContain('git status -sb');
    expect(parsed.text).toContain('## main');
    expect(parsed.text).toContain('进度条头部正常保留');
    expect(parsed.text).toContain('工具标题与代码块完整可读');
    expect(parsed.text).not.toContain('中断');
    expect(parsed.text).not.toContain('secret_token_should_not_leak');
    expect(parsed.text).toContain('http://127.0.0.1:4310/sessions/ses_1');
  });

  it('detects Card 2.0 downgraded shells and avoids false positives on Card 1.0 or raw Card 2.0 (#120)', () => {
    const downgradedShell = JSON.stringify({
      title: '线上服务告警',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_placeholder' },
        { tag: 'text', text: '请升级至最新版本客户端，以查看内容' },
        { tag: 'text', text: '' }
      ]]
    });
    expect(isCard2DowngradedShell(downgradedShell)).toBe(true);

    const card1 = JSON.stringify({
      header: { title: { tag: 'plain_text', content: 'Card 1.0 标题' } },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: '普通卡片正文' } }]
    });
    expect(isCard2DowngradedShell(card1)).toBe(false);

    const rawCard2 = JSON.stringify({
      json_card: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
      card_schema: 2
    });
    expect(isCard2DowngradedShell(rawCard2)).toBe(false);

    const directCard2 = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: 'hello' }] }
    });
    expect(isCard2DowngradedShell(directCard2)).toBe(false);
  });

  it('preserves top-level title, strips placeholder rocket image, and appends downgraded shell hint (#120, #129)', async () => {
    const downgradedShell = JSON.stringify({
      title: 'P0 告警：支付回调超时',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_placeholder' },
        { tag: 'text', text: '请升级至最新版本客户端，以查看内容' },
        { tag: 'text', text: '' }
      ]]
    });
    const parsed = await parseLarkMessageContent('interactive', downgradedShell);
    expect(parsed.text).toContain('P0 告警：支付回调超时\n\n请升级至最新版本客户端，以查看内容');
    expect(parsed.text).toContain('飞书 Card 2.0 降级壳提示');
    expect(parsed.text).toContain('卡片正文实际缺失');
    expect(parsed.text).toContain('严禁解读占位图');
    expect(parsed.text).not.toContain('group message');
    expect(parsed.text).not.toContain('[图片]');
    expect(parsed.resources).toEqual([]);

    const withoutHint = await parseLarkMessageContent('interactive', downgradedShell, {
      omitDowngradedCardHint: true
    });
    expect(withoutHint.text).toBe('P0 告警：支付回调超时\n\n请升级至最新版本客户端，以查看内容');
  });

  it('tailors Card 2.0 downgraded shell hint by messageId, rawFetchFailed, canUseGroupMessage, and language (#129)', async () => {
    const zhShell = JSON.stringify({
      title: '服务告警',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_zh' },
        { tag: 'text', text: '请升级至最新版本客户端，以查看内容' }
      ]]
    });
    const enShell = JSON.stringify({
      title: '[warning] router error > 5%',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_en' },
        { tag: 'text', text: 'Upgrade to the latest app version to view the content' },
        { tag: 'text', text: '' }
      ]]
    });

    expect(isCard2DowngradedShell(enShell)).toBe(true);

    const zhUnfetchedWithGroup = await parseLarkMessageContent('interactive', zhShell, {
      messageId: 'om_zh_1',
      canUseGroupMessage: true
    });
    expect(zhUnfetchedWithGroup.text).toContain('请优先调用 group message om_zh_1 尝试回拉完整卡片正文');

    const zhFailedWithGroup = await parseLarkMessageContent('interactive', zhShell, {
      messageId: 'om_zh_2',
      rawFetchFailed: true,
      canUseGroupMessage: true
    });
    expect(zhFailedWithGroup.text).toContain('自动回拉完整卡片失败');
    expect(zhFailedWithGroup.text).toContain('group message om_zh_2');

    const zhNoGroupTools = await parseLarkMessageContent('interactive', zhShell, {
      messageId: 'om_zh_3',
      rawFetchFailed: true,
      canUseGroupMessage: false
    });
    expect(zhNoGroupTools.text).toContain('自动回拉完整卡片失败');
    expect(zhNoGroupTools.text).not.toContain('group message');

    const enParsed = await parseLarkMessageContent('interactive', enShell, {
      messageId: 'om_en_1',
      canUseGroupMessage: true
    });
    expect(enParsed.text).toContain('[warning] router error > 5%');
    expect(enParsed.text).toContain('Feishu Card 2.0 Downgraded Shell');
    expect(enParsed.text).toContain('actual card content is missing');
    expect(enParsed.text).toContain('Do NOT interpret the placeholder text or placeholder image');
    expect(enParsed.text).toContain('group message om_en_1');
    expect(enParsed.resources).toEqual([]);

    const enFailed = await parseLarkMessageContent('interactive', enShell, {
      messageId: 'om_en_2',
      rawFetchFailed: true,
      canUseGroupMessage: false
    });
    expect(enFailed.text).toContain('Automatic raw card fetch failed');
    expect(enFailed.text).not.toContain('group message');
  });

  it('never injects downgraded shell hint for normal Card 1.0 or raw_card_content (#129)', async () => {
    const card1 = JSON.stringify({
      header: { title: { tag: 'plain_text', content: '普通卡片' } },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: '请升级至最新版本客户端，以查看内容（业务文案测试）' } }]
    });
    const parsedCard1 = await parseLarkMessageContent('interactive', card1, { messageId: 'om_card1' });
    expect(parsedCard1.text).not.toContain('飞书 Card 2.0 降级壳提示');

    const rawCard2 = JSON.stringify({
      card_schema: 2,
      json_card: JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '完整卡片' } },
        body: { elements: [{ tag: 'markdown', content: '真实正文' }] }
      })
    });
    const parsedCard2 = await parseLarkMessageContent('interactive', rawCard2, { messageId: 'om_card2_ok', rawFetchFailed: true });
    expect(parsedCard2.text).not.toContain('飞书 Card 2.0 降级壳提示');
  });

  it('injects unfetched downgraded shell hint for merge_forward children with child messageId (#129)', async () => {
    const downgradedChild = JSON.stringify({
      title: '子卡片告警',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_child' },
        { tag: 'text', text: '请升级至最新版本客户端，以查看内容' }
      ]]
    });
    const parsed = await parseLarkMessageContent('merge_forward', '"Merged and Forwarded Message"', {
      messageId: 'om_mf_parent',
      rawFetchFailed: true,
      canUseGroupMessage: true,
      fetchMessageItems: async () => [
        { messageId: 'om_mf_parent', messageType: 'merge_forward', content: '"Merged and Forwarded Message"' },
        { messageId: 'om_mf_child_card', messageType: 'interactive', content: downgradedChild, upperMessageId: 'om_mf_parent', sender: { name: '监控' } }
      ]
    });
    expect(parsed.text).toContain('监控: 子卡片告警');
    expect(parsed.text).toContain('请优先调用 group message om_mf_child_card 尝试回拉完整卡片正文');
    expect(parsed.text).not.toContain('自动回拉完整卡片失败');
  });

  it('detects English and multilingual Card 2.0 downgraded shells plus structural fallback without Card 1.0 false positives (#128)', async () => {
    // 1. 英文租户官方降级壳（无 please，使用 app version）
    const enOfficialShell = JSON.stringify({
      title: '[持续中][warning][已确认]【直播涉政】router 强依赖服务报错>5%',
      elements: [[
        { tag: 'img', image_key: 'img_v3_02abc_rocket' },
        { tag: 'text', text: 'Upgrade to the latest app version to view the content' },
        { tag: 'text', text: '' }
      ]]
    });
    expect(isCard2DowngradedShell(enOfficialShell)).toBe(true);
    const parsedEn = await parseLarkMessageContent('interactive', enOfficialShell);
    expect(parsedEn.text).toContain(
      '[持续中][warning][已确认]【直播涉政】router 强依赖服务报错>5%\n\nUpgrade to the latest app version to view the content'
    );
    expect(parsedEn.text).toContain('Feishu Card 2.0 Downgraded Shell');
    expect(parsedEn.text).not.toContain('[图片]');
    expect(parsedEn.resources).toEqual([]);
    const parsedEnWithoutHint = await parseLarkMessageContent('interactive', enOfficialShell, {
      omitDowngradedCardHint: true
    });
    expect(parsedEnWithoutHint.text).toBe(
      '[持续中][warning][已确认]【直播涉政】router 强依赖服务报错>5%\n\nUpgrade to the latest app version to view the content'
    );

    // 2. 常见中/英/日/韩降级文案变体
    const variants = [
      'Please upgrade to the latest client to view the content',
      'Update to the latest version to view this content',
      'Upgrade your app to a newer version',
      '请升级客户端',
      '請升級至最新版本客戶端，以查看內容',
      '最新バージョンにアップグレードしてコンテンツを表示してください',
      'アプリを最新バージョンにアップデートしてください',
      '최신 버전으로 업그레이드하여 콘텐츠를 확인하세요'
    ];
    for (const text of variants) {
      const shell = JSON.stringify({
        title: 'Alert',
        elements: [[
          { tag: 'img', image_key: 'img_v3_rocket' },
          { tag: 'text', text }
        ]]
      });
      expect(isCard2DowngradedShell(shell)).toBe(true);
    }

    // 3. 未知语言降级壳：依靠嵌套二维数组 + img + 简短 text 的结构信号兜底
    const unknownLangShell = JSON.stringify({
      title: 'Service Alert',
      elements: [[
        { tag: 'img', image_key: 'img_v3_rocket_placeholder' },
        { tag: 'text', text: "Veuillez mettre à jour l'application vers la dernière version" },
        { tag: 'text', text: '' }
      ]]
    });
    expect(isCard2DowngradedShell(unknownLangShell)).toBe(true);
    const parsedUnknown = await parseLarkMessageContent('interactive', unknownLangShell);
    expect(parsedUnknown.resources).toEqual([]);
    expect(parsedUnknown.text).not.toContain('[图片]');
    expect(parsedUnknown.text).toContain('飞书 Card 2.0 降级壳提示');

    // 4. 负样本：普通 Card 1.0（即使无 header 且正文包含 upgrade 文案）不应误判
    const card1DivWithoutHeader = JSON.stringify({
      elements: [
        { tag: 'img', img_key: 'img_v3_real_chart' },
        { tag: 'div', text: { tag: 'plain_text', content: 'Upgrade to the latest app version to view the content' } }
      ]
    });
    expect(isCard2DowngradedShell(card1DivWithoutHeader)).toBe(false);

    const card1MarkdownWithoutHeader = JSON.stringify({
      elements: [
        { tag: 'markdown', content: 'Please upgrade to the latest app version' }
      ]
    });
    expect(isCard2DowngradedShell(card1MarkdownWithoutHeader)).toBe(false);

    const card1WithConfig = JSON.stringify({
      config: { wide_screen_mode: true },
      elements: [[
        { tag: 'img', image_key: 'img_v3_chart' },
        { tag: 'text', text: 'Upgrade to the latest app version to view the content' }
      ]]
    });
    expect(isCard2DowngradedShell(card1WithConfig)).toBe(false);

    // 5. 负样本：非降级壳的嵌套结构（无 img、含链接/交互标签、或超长文本）不应误判
    expect(isCard2DowngradedShell(JSON.stringify({
      elements: [[{ tag: 'text', text: '只是一行普通文本' }]]
    }))).toBe(false);

    expect(isCard2DowngradedShell(JSON.stringify({
      elements: [[
        { tag: 'img', image_key: 'img_v3_pic' },
        { tag: 'a', text: '查看详情', href: 'https://example.com' }
      ]]
    }))).toBe(false);

    expect(isCard2DowngradedShell(JSON.stringify({
      elements: [[
        { tag: 'img', image_key: 'img_v3_pic' },
        { tag: 'text', text: 'A'.repeat(250) }
      ]]
    }))).toBe(false);
  });
});
