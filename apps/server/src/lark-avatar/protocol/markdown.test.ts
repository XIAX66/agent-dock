import { describe, expect, it } from 'vitest';
import {
  cleanMarkdownReply,
  markdownTableRows,
  parseMarkdown,
  readyMarkdownPrefix,
  splitMarkdownReply
} from './markdown.js';
import type { Table } from 'mdast';

describe('cleanMarkdownReply', () => {
  it('strips an outer markdown/md fence wrapping the entire reply', () => {
    expect(cleanMarkdownReply('```markdown\n# 标题\n\n正文内容\n```')).toBe('# 标题\n\n正文内容');
    expect(cleanMarkdownReply('  ```MD\n**加粗** 与 `code`\n```  ')).toBe('**加粗** 与 `code`');
    expect(cleanMarkdownReply('~~~md\n- 第一项\n- 第二项\n~~~')).toBe('- 第一项\n- 第二项');
    expect(cleanMarkdownReply('````markdown\n示例：\n```ts\nconst x = 1;\n```\n````')).toBe(
      '示例：\n```ts\nconst x = 1;\n```'
    );
  });

  it('preserves real code blocks, language tags, and trailing code blocks', () => {
    const tsBlock = '```ts\nconst answer = 42;\n```';
    expect(cleanMarkdownReply(tsBlock)).toBe(tsBlock);

    const unlabeled = '```\nraw output\n```';
    expect(cleanMarkdownReply(unlabeled)).toBe(unlabeled);

    const textPlusCode = '排查步骤如下：\n\n```bash\npnpm test\n```';
    expect(cleanMarkdownReply(textPlusCode)).toBe(textPlusCode);

    const unclosedMd = '```markdown\n还没闭合';
    expect(cleanMarkdownReply(unclosedMd)).toBe(unclosedMd);

    const multiBlock = '```markdown\n片段一\n```\n\n补充说明';
    expect(cleanMarkdownReply(multiBlock)).toBe(multiBlock);
  });

  it('returns empty string for blank inputs', () => {
    expect(cleanMarkdownReply('   \n\t  ')).toBe('');
  });
});

describe('markdownTableRows', () => {
  it('expands GFM table rows preserving headers, cell text and inline AST children', () => {
    const md = [
      '| 模块 | 状态 | 文档 |',
      '| --- | --- | --- |',
      '| **proto** | `完成` | [查看](https://example.com/proto) |',
      '| service | 进行中 |  |'
    ].join('\n');
    const tree = parseMarkdown(md);
    const table = tree.children[0] as Table;
    expect(table.type).toBe('table');

    const rows = markdownTableRows(table);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text).toBe('模块: proto | 状态: 完成 | 文档: 查看');
    expect(rows[0]?.cells.map(cell => cell.header)).toEqual(['模块', '状态', '文档']);
    expect(rows[0]?.cells[0]?.children[0]?.type).toBe('strong');
    expect(rows[0]?.cells[1]?.children[0]?.type).toBe('inlineCode');
    expect(rows[0]?.cells[2]?.children[0]?.type).toBe('link');
    expect(rows[1]?.text).toBe('模块: service | 状态: 进行中');
  });

  it('handles header-only tables gracefully', () => {
    const tree = parseMarkdown('| 列A | 列B |\n| --- | --- |');
    const rows = markdownTableRows(tree.children[0] as Table);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe('列A | 列B');
  });
});

describe('splitMarkdownReply', () => {
  it('keeps short replies untouched as a single chunk', () => {
    const reply = '第一段\n\n**第二段**';
    expect(splitMarkdownReply(reply, 200)).toEqual([reply]);
    expect(splitMarkdownReply('   ', 200)).toEqual([]);
  });

  it('splits oversized fenced code blocks while preserving language and closed fences on every chunk', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `const line_${i} = "value_${i}_abcdef";`);
    const md = `\`\`\`typescript\n${lines.join('\n')}\n\`\`\``;
    const chunks = splitMarkdownReply(md, 140);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(140);
      expect(chunk.startsWith('```typescript\n')).toBe(true);
      expect(chunk.endsWith('\n```')).toBe(true);
      const parsed = parseMarkdown(chunk);
      expect(parsed.children).toHaveLength(1);
      expect(parsed.children[0]).toMatchObject({ type: 'code', lang: 'typescript' });
    }
    const mergedCode = chunks
      .map(chunk => (parseMarkdown(chunk).children[0] as { value: string }).value)
      .join('\n');
    expect(mergedCode).toBe(lines.join('\n'));
  });

  it('splits a single ultra-long code line by binary search without breaking fences', () => {
    const longLine = 'a'.repeat(180);
    const md = `\`\`\`txt\n${longLine}\n\`\`\``;
    const chunks = splitMarkdownReply(md, 60);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      const parsed = parseMarkdown(chunk);
      expect(parsed.children[0]).toMatchObject({ type: 'code', lang: 'txt' });
    }
    const rebuilt = chunks.map(chunk => (parseMarkdown(chunk).children[0] as { value: string }).value).join('');
    expect(rebuilt).toBe(longLine);
  });

  it('keeps emphasis, strong, strikethrough, inline code and links balanced across split chunks', () => {
    const md = [
      `**${'加粗长文本片段'.repeat(12)}**`,
      `~~${'删除线内容'.repeat(12)}~~`,
      `\`${'inline_token_'.repeat(10)}\``,
      `[${'超长链接文字描述'.repeat(8)}](https://example.com/docs)`
    ].join(' ');

    const chunks = splitMarkdownReply(md, 90);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(90);
      // 每一片都能解析回合法 AST，且普通 text 节点里不会残留被截断的 ** / ~~ / ` 标记
      const parsed = parseMarkdown(chunk);
      expect(parsed.children.length).toBeGreaterThan(0);
      const plainTexts = parsed.children.flatMap(n =>
        n.type === 'paragraph'
          ? n.children.filter((c): c is { type: 'text'; value: string } => c.type === 'text').map(c => c.value)
          : []
      );
      for (const plain of plainTexts) {
        expect(plain).not.toContain('**');
        expect(plain).not.toContain('~~');
        expect(plain).not.toContain('`');
      }
    }
    const links = chunks.flatMap(chunk => {
      const nodes = parseMarkdown(chunk).children;
      return nodes.flatMap(n => (n.type === 'paragraph' ? n.children.filter(c => c.type === 'link') : []));
    });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect((link as { url: string }).url).toBe('https://example.com/docs');
    }
  });

  it('preserves ordered list numbering and repeats GFM table headers across split chunks', () => {
    const listMd = Array.from({ length: 12 }, (_, i) => `${i + 1}. 列表条目内容编号_${i + 1}_详细说明`).join('\n');
    const listChunks = splitMarkdownReply(listMd, 110);
    expect(listChunks.length).toBeGreaterThan(2);
    const starts = listChunks.map(chunk => {
      const first = parseMarkdown(chunk).children[0];
      return first?.type === 'list' ? first.start : null;
    });
    expect(starts[0]).toBe(1);
    expect(starts.some(start => typeof start === 'number' && start > 1)).toBe(true);

    const tableMd = [
      '| 服务名 | 延迟 |',
      '| --- | --- |',
      ...Array.from({ length: 10 }, (_, i) => `| service-${i} | ${10 + i}ms |`)
    ].join('\n');
    const tableChunks = splitMarkdownReply(tableMd, 140);
    expect(tableChunks.length).toBeGreaterThan(1);
    for (const chunk of tableChunks) {
      expect(chunk.length).toBeLessThanOrEqual(140);
      const parsed = parseMarkdown(chunk);
      expect(parsed.children[0]?.type).toBe('table');
      const rows = markdownTableRows(parsed.children[0] as Table);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0]?.cells.map(c => c.header)).toEqual(['服务名', '延迟']);
    }
  });

  it('never splits UTF-16 surrogate pairs when binary-splitting emoji-heavy text', () => {
    const text = '🚀'.repeat(40);
    const chunks = splitMarkdownReply(text, 25);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(25);
      // 没有孤立的高/低代理码元
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(chunks.join('')).toBe(text);
  });
});

describe('readyMarkdownPrefix', () => {
  it('holds back incomplete trailing paragraphs and flushes completed preceding blocks', () => {
    expect(readyMarkdownPrefix('正在流式输出 **还没写完')).toEqual({
      ready: '',
      rest: '正在流式输出 **还没写完'
    });

    expect(readyMarkdownPrefix('第一段已完成。\n\n')).toEqual({
      ready: '第一段已完成。',
      rest: ''
    });

    expect(readyMarkdownPrefix('第一段已完成。\n\n第二段还在写 **加粗')).toEqual({
      ready: '第一段已完成。',
      rest: '第二段还在写 **加粗'
    });
  });

  it('holds back unclosed fenced code blocks even with blank lines inside, and flushes once closed', () => {
    const unclosedOnly = '```ts\nconst a = 1;\n\nconst b = 2;\n';
    expect(readyMarkdownPrefix(unclosedOnly)).toEqual({
      ready: '',
      rest: unclosedOnly
    });

    const paraThenUnclosed = '先看代码：\n\n```ts\nconst a = 1;\n\n';
    expect(readyMarkdownPrefix(paraThenUnclosed)).toEqual({
      ready: '先看代码：',
      rest: '```ts\nconst a = 1;\n\n'
    });

    const closed = '```ts\nconst a = 1;\n```\n';
    expect(readyMarkdownPrefix(closed)).toEqual({
      ready: '```ts\nconst a = 1;\n```',
      rest: ''
    });
  });

  it('holds back streaming lists/tables until terminated by a blank line or subsequent block', () => {
    const openList = '- 条目一\n- 条目二还在写';
    expect(readyMarkdownPrefix(openList)).toEqual({ ready: '', rest: openList });

    const listThenPara = '- 条目一\n- 条目二\n\n接下来说明';
    expect(readyMarkdownPrefix(listThenPara)).toEqual({
      ready: '- 条目一\n- 条目二',
      rest: '接下来说明'
    });

    const openTable = '| A | B |\n| - | - |\n| 1 | 2 |';
    expect(readyMarkdownPrefix(openTable)).toEqual({ ready: '', rest: openTable });
    expect(readyMarkdownPrefix(`${openTable}\n\n`)).toEqual({ ready: openTable, rest: '' });
  });

  it('flushes completed headings and thematic breaks once newline-terminated', () => {
    expect(readyMarkdownPrefix('# 标题还没换')).toEqual({ ready: '', rest: '# 标题还没换' });
    expect(readyMarkdownPrefix('# 标题完成\n')).toEqual({ ready: '# 标题完成', rest: '' });
    expect(readyMarkdownPrefix('---\n')).toEqual({ ready: '---', rest: '' });
  });
});
