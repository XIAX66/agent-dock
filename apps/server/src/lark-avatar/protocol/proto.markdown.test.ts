import { readFileSync } from 'node:fs';
import protobuf from 'protobufjs';
import { describe, expect, it } from 'vitest';
import {
  decodeDeleteReactionRequest,
  decodeDeleteReactionResponse,
  decodeMessageContent,
  encodeDeleteReactionRequest,
  encodeDeleteReactionResponse,
  encodePutMessageRequest
} from './proto.js';

const root = protobuf.parse(
  readFileSync(new URL('./lark.proto', import.meta.url), 'utf8'),
  { keepCase: true }
).root;

interface DecodedElement {
  tag?: number;
  style?: Record<string, string>;
  property?: Buffer;
  childIds?: string[];
}

interface DecodedPutRequest {
  type?: number;
  chatId?: string;
  rootId?: string;
  parentId?: string;
  isReplyInThread?: boolean;
  atUserIdList?: string[];
  content?: {
    richText?: {
      elementIds?: string[];
      innerText?: string;
      version?: number;
      atIds?: string[];
      anchorIds?: string[];
      markdownIds?: string[];
      elements?: {
        dictionary?: Record<string, DecodedElement>;
        styleRefs?: Record<string, { styleIds?: number[] }>;
        styles?: Array<{ name?: string; value?: string }>;
      };
    };
  };
}

const decodePutRequest = (bytes: Buffer): DecodedPutRequest => {
  const messageType = root.lookupType('lark.messages.PutMessageRequest');
  return messageType.toObject(messageType.decode(bytes), {
    longs: String,
    enums: Number,
    bytes: Buffer,
    defaults: false,
    arrays: true,
    objects: true
  }) as DecodedPutRequest;
};

const decodeProp = (name: string, bytes?: Buffer): Record<string, unknown> => {
  const messageType = root.lookupType(`lark.${name}`);
  return messageType.toObject(messageType.decode(bytes ?? Buffer.alloc(0)), {
    enums: Number,
    defaults: false
  }) as Record<string, unknown>;
};

const encodePostContent = (richText: Record<string, unknown>): Buffer => {
  const postType = root.lookupType('lark.messages.PostContent');
  return Buffer.from(postType.encode(postType.fromObject({ richText })).finish());
};

describe('Lark rich text Markdown encoding & decoding (#188)', () => {
  it('encodes Markdown AST blocks into POST (type=2) with DOCS root, version=1, sequential IDs and wire-present empty properties', () => {
    const md = [
      '# 一级标题',
      '',
      '普通 **加粗** *斜体* ~~删除线~~ ***加粗斜体*** `inline()` [文档](https://example.com/doc) https://auto.example.com',
      '',
      '> 引用段落',
      '',
      '- 无序 A',
      '- [x] 已完成任务',
      '',
      '3. 有序三',
      '4. 有序四',
      '',
      '---',
      '',
      '```ts',
      'const ok = true;',
      '```',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| proto | **就绪** |'
    ].join('\n');

    const bytes = encodePutMessageRequest({
      chatId: '900001',
      text: md,
      markdown: true
    });
    const req = decodePutRequest(bytes);
    expect(req.type).toBe(2);

    const rich = req.content?.richText;
    expect(rich?.version).toBe(1);
    expect(rich?.elementIds).toHaveLength(1);
    const dict = rich?.elements?.dictionary ?? {};

    // 所有元素 ID 为顺序数字串
    const ids = Object.keys(dict);
    expect(ids.every(id => /^\d+$/.test(id))).toBe(true);

    // 根节点是 TAG.DOCS (22)，且所有容器节点都显式携带 property 字段（Buffer.alloc(0)）
    const rootNode = dict[rich!.elementIds![0]!];
    expect(rootNode?.tag).toBe(22);
    expect(Buffer.isBuffer(rootNode?.property)).toBe(true);
    for (const el of Object.values(dict)) {
      expect(Buffer.isBuffer(el.property)).toBe(true);
    }

    const elements = Object.values(dict);
    // 标题 H1 (23)
    expect(elements.some(el => el.tag === 23)).toBe(true);
    // 行内代码 TAG.CODE (30) 嵌套 TEXT
    const codeInline = elements.find(el => el.tag === 30);
    expect(codeInline?.childIds).toHaveLength(1);
    expect(decodeProp('entities.RichTextElement.TextProperty', dict[codeInline!.childIds![0]!]?.property)).toEqual({
      content: 'inline()'
    });
    // 粗体/斜体/删除线同时写入 style 与 elements.styles/styleRefs
    const styledTexts = elements.filter(el => el.tag === 1 && el.style && Object.keys(el.style).length > 0);
    expect(styledTexts.some(el => el.style?.fontWeight === 'bold')).toBe(true);
    expect(styledTexts.some(el => el.style?.fontStyle === 'italic')).toBe(true);
    expect(styledTexts.some(el => el.style?.['-lark-textDecoration'] === 'lineThrough')).toBe(true);
    expect(rich?.elements?.styles?.some(s => s.name === 'fontWeight' && s.value === 'bold')).toBe(true);
    expect(rich?.elements?.styles?.some(s => s.name === 'fontStyle' && s.value === 'italic')).toBe(true);
    expect(rich?.elements?.styleRefs?.fontWeight?.styleIds?.length).toBeGreaterThan(0);

    // 链接 TAG.A (6) 与 anchorIds
    const anchors = elements.filter(el => el.tag === 6);
    expect(anchors.length).toBeGreaterThanOrEqual(2);
    expect(rich?.anchorIds?.length).toBe(anchors.length);
    const customLink = anchors.find(el => decodeProp('entities.RichTextElement.AnchorProperty', el.property).content === '文档');
    expect(decodeProp('entities.RichTextElement.AnchorProperty', customLink?.property)).toMatchObject({
      href: 'https://example.com/doc',
      content: '文档',
      isCustom: true,
      scene: 3
    });

    // 无序列表 UL (26) + 有序列表 OL (27, start=3)
    const ul = elements.find(el => el.tag === 26);
    expect(ul?.childIds).toHaveLength(2);
    const ol = elements.find(el => el.tag === 27);
    expect(ol?.childIds).toHaveLength(2);
    expect(decodeProp('entities.RichTextElement.OLProperty', ol?.property)).toMatchObject({ start: 3 });

    // 分隔线 HR (32) + 引用 QUOTE (29)
    expect(elements.some(el => el.tag === 32)).toBe(true);
    expect(elements.some(el => el.tag === 29)).toBe(true);

    // 代码块使用 TAG.MARKDOWN (49) 围栏承载
    const mdBlock = elements.find(el => el.tag === 49);
    expect(mdBlock).toBeDefined();
    expect(rich?.markdownIds).toHaveLength(1);
    expect(decodeProp('entities.RichTextElement.MarkdownProperty', mdBlock?.property)).toEqual({
      content: '```ts\nconst ok = true;\n```'
    });

    // extractRichText 同步支持 TAG.MARKDOWN 与 OLProperty.start，且表格保留列名与单元格内容
    const extracted = decodeMessageContent(2, encodePostContent(rich as unknown as Record<string, unknown>));
    expect(extracted).toContain('一级标题');
    expect(extracted).toContain('inline()');
    expect(extracted).not.toContain('\ninline()\n');
    expect(extracted).toContain('3. 有序三');
    expect(extracted).toContain('4. 有序四');
    expect(extracted).toContain('```ts\nconst ok = true;\n```');
    expect(extracted).toContain('模块: proto | 状态: 就绪');
  });

  it('renders quoteFooter as a trailing TAG.QUOTE block for both markdown and non-markdown messages', () => {
    const mdReq = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: '**结论**：已修复',
      markdown: true,
      quoteFooter: '—— AI 替身'
    }));
    expect(mdReq.type).toBe(2);
    const mdDict = mdReq.content?.richText?.elements?.dictionary ?? {};
    const mdRoot = mdDict[mdReq.content!.richText!.elementIds![0]!]!;
    const lastBlockId = mdRoot.childIds![mdRoot.childIds!.length - 1]!;
    expect(mdDict[lastBlockId]?.tag).toBe(29);
    const extractedMd = decodeMessageContent(2, encodePostContent(mdReq.content!.richText as unknown as Record<string, unknown>));
    expect(extractedMd).toContain('结论：已修复');
    expect(extractedMd).toContain('—— AI 替身');

    // 纯文本正文 + quoteFooter 同样升级为 type=2 POST 富文本并保留末尾引用块
    const plainWithFooter = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: '普通通知内容',
      quoteFooter: '—— 自动署名'
    }));
    expect(plainWithFooter.type).toBe(2);
    const plainDict = plainWithFooter.content?.richText?.elements?.dictionary ?? {};
    const plainRoot = plainDict[plainWithFooter.content!.richText!.elementIds![0]!]!;
    expect(plainDict[plainRoot.childIds![plainRoot.childIds!.length - 1]!]?.tag).toBe(29);
  });

  it('locates @mentions by source offset accurately, handles entity/escape drift uniquely, and ignores code blocks', () => {
    // 1) 正常文本 + 加粗内 @ + 代码块内不误触发
    const text1 = '请 **@张三** 确认，不要通知 `@张三`，再看代码：\n\n```ts\n// @张三\n```';
    const firstOffset = text1.indexOf('@张三');
    const req1 = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: text1,
      mentions: [{ userId: '42', content: '张三', offset: firstOffset }],
      markdown: true
    }));
    expect(req1.atUserIdList).toEqual(['42']);
    const dict1 = req1.content?.richText?.elements?.dictionary ?? {};
    const atNodes1 = Object.values(dict1).filter(el => el.tag === 5);
    expect(atNodes1).toHaveLength(1);
    expect(decodeProp('entities.RichTextElement.AtProperty', atNodes1[0]!.property)).toEqual({
      userId: '42',
      content: '张三'
    });
    expect(req1.content?.richText?.atIds).toHaveLength(1);

    // 2) 转义/HTML 实体导致偏移漂移但节点内唯一匹配 -> 正确生成 AT
    const text2 = 'A &amp; \\* @张三 请处理';
    const req2 = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: text2,
      mentions: [{ userId: '42', content: '张三', offset: text2.indexOf('@张三') }],
      markdown: true
    }));
    expect(req2.atUserIdList).toEqual(['42']);
    const atNodes2 = Object.values(req2.content?.richText?.elements?.dictionary ?? {}).filter(el => el.tag === 5);
    expect(atNodes2).toHaveLength(1);

    // 3) 偏移漂移且同节点内出现多个同名 @ -> 拒绝猜测，保留纯文本防误通知
    const text3 = 'A &amp; @张三 和 @张三';
    const req3 = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: text3,
      mentions: [{ userId: '42', content: '张三', offset: text3.indexOf('@张三') }],
      markdown: true
    }));
    expect(req3.atUserIdList ?? []).toEqual([]);
    const atNodes3 = Object.values(req3.content?.richText?.elements?.dictionary ?? {}).filter(el => el.tag === 5);
    expect(atNodes3).toHaveLength(0);

    // 4) 行内代码中的 @ 不会产生 AT 节点与 atUserIdList
    const text4 = '代码 `ping @张三` 不应通知';
    const req4 = decodePutRequest(encodePutMessageRequest({
      chatId: '900001',
      text: text4,
      mentions: [{ userId: '42', content: '张三', offset: text4.indexOf('@张三') }],
      markdown: true
    }));
    expect(req4.atUserIdList ?? []).toEqual([]);
  });

  it('round-trips DeleteReactionRequest and DeleteReactionResponse protobuf payloads (CMD_DELETE_REACTION = 26)', () => {
    const reqBytes = encodeDeleteReactionRequest('7707449809967303948', 'OnIt');
    expect(decodeDeleteReactionRequest(reqBytes)).toEqual({
      messageId: '7707449809967303948',
      reactionType: 'OnIt'
    });

    expect(decodeDeleteReactionResponse(encodeDeleteReactionResponse(0))).toEqual({});
    expect(decodeDeleteReactionResponse(encodeDeleteReactionResponse(2))).toEqual({ count: 2 });
  });
});
