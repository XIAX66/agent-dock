import { describe, expect, it } from 'vitest';
import { placeContextMenu } from './session-context-menu';
import { TIMELINE_PATH_MENU_HEIGHT, TIMELINE_PATH_MENU_WIDTH } from './TimelinePathContextMenu';
import {
  extractPathAtOffset,
  extractPrimaryToolPath,
  inferIsLikelyDirectory,
  parseTimelineCandidatePath,
  resolvePathForCopy,
  shouldPreserveNativeMenuForSelection
} from './timeline-path-context';

describe('timeline-path-context: path extraction & false-positive rejection', () => {
  it('parses file:// URLs, POSIX/home/Windows absolute paths, and workspace relative paths with line anchors', () => {
    expect(parseTimelineCandidatePath('file:///Users/codeax/%E6%B5%8B%E8%AF%95/app.ts#L12-L20')).toEqual({
      path: '/Users/codeax/测试/app.ts',
      line: 12,
      endLine: 20,
      isDirectory: false,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('file:///C:/Users/dev/project/index.ts#L9')).toEqual({
      path: 'C:/Users/dev/project/index.ts',
      line: 9,
      isDirectory: false,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('/Users/codeax/workspace/agent-dock/apps/server/src/app.ts:42:5')).toEqual({
      path: '/Users/codeax/workspace/agent-dock/apps/server/src/app.ts',
      line: 42,
      column: 5,
      isDirectory: false,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('~/workspace/agent-dock')).toEqual({
      path: '~/workspace/agent-dock',
      isDirectory: true,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('C:\\Users\\dev\\repo\\src\\main.ts:15')).toEqual({
      path: 'C:\\Users\\dev\\repo\\src\\main.ts',
      line: 15,
      isDirectory: false,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('apps/server/src/index.ts')).toEqual({
      path: 'apps/server/src/index.ts',
      isDirectory: false,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('packages/shared')).toEqual({
      path: 'packages/shared',
      isDirectory: true,
      source: 'text'
    });

    expect(parseTimelineCandidatePath('./README.md')).toEqual({
      path: './README.md',
      isDirectory: false,
      source: 'text'
    });
  });

  it('accepts single-segment filenames only inside inline code, while blocking JS member expressions', () => {
    expect(parseTimelineCandidatePath('package.json', { allowSingleSegment: false })).toBeUndefined();
    expect(parseTimelineCandidatePath('package.json', { allowSingleSegment: true })).toEqual({
      path: 'package.json',
      isDirectory: false,
      source: 'inline-code'
    });
    expect(parseTimelineCandidatePath('Dockerfile', { allowSingleSegment: true })).toEqual({
      path: 'Dockerfile',
      isDirectory: false,
      source: 'inline-code'
    });
    expect(parseTimelineCandidatePath('.gitignore', { allowSingleSegment: true })).toEqual({
      path: '.gitignore',
      isDirectory: false,
      source: 'inline-code'
    });
    expect(parseTimelineCandidatePath('SessionPane.tsx:120', { allowSingleSegment: true })).toEqual({
      path: 'SessionPane.tsx',
      line: 120,
      isDirectory: false,
      source: 'inline-code'
    });

    // Must NOT treat JS expressions as files
    expect(parseTimelineCandidatePath('console.log', { allowSingleSegment: true })).toBeUndefined();
    expect(parseTimelineCandidatePath('process.env', { allowSingleSegment: true })).toBeUndefined();
    expect(parseTimelineCandidatePath('window.location', { allowSingleSegment: true })).toBeUndefined();
  });

  it('rejects normal prose, URLs, slash word pairs, MIME types, dates, npm scopes, and shell commands', () => {
    const rejected = [
      'https://example.com/apps/server/src/app.ts',
      'http://localhost:4310/api/sessions',
      'mailto:test@example.com',
      'macOS/Windows',
      'read/write',
      'GET/POST',
      'light/dark',
      '2026/12/19',
      '1/2',
      'application/json',
      'text/plain',
      '@agent-dock/cli',
      '/api/system/openers',
      '/sessions/ses_123',
      '/plan',
      'github.com/coding-ax/agent-dock',
      'cat apps/server/src/app.ts',
      'git checkout -b feat/timeline',
      'node apps/server/dist/cli.js --port 4401',
      'cd /Users/codeax && ls',
      '~',
      '普通中文正文',
      'hello world'
    ];
    for (const sample of rejected) {
      expect(parseTimelineCandidatePath(sample, { allowSingleSegment: false }), `should reject "${sample}"`).toBeUndefined();
    }
    expect(parseTimelineCandidatePath('cat apps/server/src/app.ts', { allowSingleSegment: true })).toBeUndefined();
    expect(parseTimelineCandidatePath('git diff packages/shared', { allowSingleSegment: true })).toBeUndefined();
  });

  it('extracts path tokens accurately at text cursor offsets and ignores non-path words', () => {
    const line = '请检查「apps/server/src/app.ts:48」以及 /Users/codeax/workspace/agent-dock 目录，然后重试。';
    const relIdx = line.indexOf('apps/server');
    const absIdx = line.indexOf('/Users/codeax');
    const proseIdx = line.indexOf('然后重试');

    expect(extractPathAtOffset(line, relIdx + 5)).toEqual({
      path: 'apps/server/src/app.ts',
      line: 48,
      isDirectory: false,
      source: 'text'
    });
    expect(extractPathAtOffset(line, absIdx + 6)).toEqual({
      path: '/Users/codeax/workspace/agent-dock',
      isDirectory: true,
      source: 'text'
    });
    expect(extractPathAtOffset(line, proseIdx + 1)).toBeUndefined();

    // Quoted path containing spaces
    const quoted = '打开 "/Users/codeax/My Docs/spec.md" 查看详情';
    expect(extractPathAtOffset(quoted, quoted.indexOf('My Docs') + 2)).toEqual({
      path: '/Users/codeax/My Docs/spec.md',
      isDirectory: false,
      source: 'text'
    });
  });

  it('preserves browser native context menu when user drags normal paragraph text selection', () => {
    expect(shouldPreserveNativeMenuForSelection('', 'apps/web/src/App.tsx')).toBe(false);
    expect(shouldPreserveNativeMenuForSelection('apps/web/src/App.tsx', 'apps/web/src/App.tsx')).toBe(false);
    expect(shouldPreserveNativeMenuForSelection('`apps/web/src/App.tsx:12`', 'apps/web/src/App.tsx')).toBe(false);
    expect(shouldPreserveNativeMenuForSelection('请检查 apps/web/src/App.tsx 和其他文件', 'apps/web/src/App.tsx')).toBe(true);
    expect(shouldPreserveNativeMenuForSelection('第一行\n第二行', 'apps/web/src/App.tsx')).toBe(true);
  });

  it('infers directory vs file accurately and resolves paths for copy', () => {
    expect(inferIsLikelyDirectory('packages/shared')).toBe(true);
    expect(inferIsLikelyDirectory('apps/web/src/')).toBe(true);
    expect(inferIsLikelyDirectory('.github')).toBe(true);
    expect(inferIsLikelyDirectory('apps/web/src/App.tsx')).toBe(false);
    expect(inferIsLikelyDirectory('Dockerfile')).toBe(false);
    expect(inferIsLikelyDirectory('custom', 'directory')).toBe(true);
    expect(inferIsLikelyDirectory('custom', 'file')).toBe(false);

    expect(resolvePathForCopy('apps/server/src/app.ts', '/Users/codeax/workspace/agent-dock'))
      .toBe('/Users/codeax/workspace/agent-dock/apps/server/src/app.ts');
    expect(resolvePathForCopy('../other/file.ts', '/Users/codeax/workspace/agent-dock'))
      .toBe('/Users/codeax/workspace/other/file.ts');
    expect(resolvePathForCopy('src/index.ts', 'C:\\Users\\dev\\repo'))
      .toBe('C:\\Users\\dev\\repo\\src\\index.ts');
    expect(resolvePathForCopy('/abs/path/a.ts', '/Users/codeax/workspace/agent-dock'))
      .toBe('/abs/path/a.ts');
    expect(resolvePathForCopy('~/notes/a.md', '/Users/codeax/workspace/agent-dock'))
      .toBe('~/notes/a.md');
  });

  it('extracts primary paths from tool call payloads', () => {
    expect(extractPrimaryToolPath({ name: 'read_file', input: { Path: '/Users/codeax/repo/README.md' } }))
      .toEqual({ path: '/Users/codeax/repo/README.md', kind: 'file' });
    expect(extractPrimaryToolPath({ name: 'list_dir', input: { DirectoryPath: 'packages/shared' } }))
      .toEqual({ path: 'packages/shared', kind: 'directory' });
    expect(extractPrimaryToolPath({ name: 'run_command', input: { CommandLine: 'pnpm test' } }))
      .toBeUndefined();
  });

  it('clamps timeline context menu inside viewport near bottom-right corner', () => {
    const placed = placeContextMenu(
      { x: 380, y: 830 },
      { width: TIMELINE_PATH_MENU_WIDTH, height: TIMELINE_PATH_MENU_HEIGHT },
      { width: 390, height: 844 }
    );
    expect(placed.flippedHorizontally).toBe(true);
    expect(placed.flippedVertically).toBe(true);
    expect(placed.left).toBeGreaterThanOrEqual(8);
    expect(placed.left + TIMELINE_PATH_MENU_WIDTH).toBeLessThanOrEqual(390 - 8);
    expect(placed.top).toBeGreaterThanOrEqual(8);
    expect(placed.top + TIMELINE_PATH_MENU_HEIGHT).toBeLessThanOrEqual(844 - 8);
  });
});
