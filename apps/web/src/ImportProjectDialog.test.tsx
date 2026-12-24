import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, NodeDescriptor } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { LOCAL_NODE_ID } from './nodes/node-routing';

let mockHasMacPicker = true;

vi.mock('./desktop-projects', () => ({
  hasMacDirectoryPicker: () => mockHasMacPicker,
  desktopProjectPicker: () => ({ pickDirectory: vi.fn() })
}));

import {
  buildImportNodeOptions,
  ImportProjectDialog,
  resolveImportPathPlaceholder,
  resolveInitialImportTargetNodeId
} from './ImportProjectDialog';

const nowIso = '2026-12-24T10:00:00.000Z';
const CJK_RE = /[\u4e00-\u9fff]/;

const localAgent: Agent = {
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  args: [],
  protocol: 'acp',
  env: {},
  permissionMode: 'ask',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: true
};

const sampleNodes: NodeDescriptor[] = [
  {
    id: LOCAL_NODE_ID,
    name: 'hub-mac',
    isLocal: true,
    transport: 'local',
    status: 'online',
    capabilities: { platform: 'darwin', arch: 'arm64', hostname: 'hub-mac.local', agents: [] },
    cachedSessionCount: 1,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  },
  {
    id: 'node_win',
    name: 'Win GPU Box',
    isLocal: false,
    transport: 'tunnel',
    status: 'online',
    capabilities: {
      platform: 'win32',
      arch: 'x64',
      hostname: 'DESKTOP-WIN',
      agents: [{ id: 'claude', name: 'Claude Remote' }]
    },
    cachedSessionCount: 2,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  },
  {
    id: 'node_nas',
    name: 'NAS Offline',
    isLocal: false,
    transport: 'direct',
    status: 'offline',
    capabilities: { platform: 'linux', arch: 'x64', hostname: 'nas-q4', agents: [] },
    cachedSessionCount: 0,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  }
];

afterEach(() => {
  mockHasMacPicker = true;
});

describe('ImportProjectDialog node-aware behavior (#183)', () => {
  it('resolves concrete initial target nodes and platform-aware path placeholders without virtual defaults', () => {
    expect(resolveInitialImportTargetNodeId(undefined, 'node_win')).toBe(LOCAL_NODE_ID);
    expect(resolveInitialImportTargetNodeId(sampleNodes, 'all')).toBe(LOCAL_NODE_ID);
    expect(resolveInitialImportTargetNodeId(sampleNodes, 'node_win')).toBe('node_win');
    expect(resolveInitialImportTargetNodeId(sampleNodes, 'node_nas')).toBe(LOCAL_NODE_ID);

    expect(resolveImportPathPlaceholder('win32')).toBe('C:\\Users\\dev\\workspace\\my-project');
    expect(resolveImportPathPlaceholder('darwin')).toBe('/Users/dev/workspace/my-project');
    expect(resolveImportPathPlaceholder('linux')).toBe('/home/user/workspace/my-project');

    const zhOptions = buildImportNodeOptions(sampleNodes, 'zh-CN');
    expect(zhOptions.map(opt => [opt.value, opt.label, opt.disabled ?? false, opt.badge])).toEqual([
      [LOCAL_NODE_ID, '本机', false, 'macOS'],
      ['node_win', 'Win GPU Box', false, 'Windows'],
      ['node_nas', 'NAS Offline', true, '离线']
    ]);

    const enOptions = buildImportNodeOptions(sampleNodes, 'en-US');
    expect(enOptions.map(opt => [opt.value, opt.label, opt.disabled ?? false, opt.badge])).toEqual([
      [LOCAL_NODE_ID, 'Local', false, 'macOS'],
      ['node_win', 'Win GPU Box', false, 'Windows'],
      ['node_nas', 'NAS Offline', true, 'Offline']
    ]);
    expect(CJK_RE.test(enOptions.map(o => `${o.label}${o.badge ?? ''}`).join(''))).toBe(false);
  });

  it('keeps single-node UI clean (no node switcher, shows macOS native picker when available)', () => {
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider locale="zh-CN">
          <TooltipProvider>
            <ImportProjectDialog
              agents={[localAgent]}
              onClose={() => undefined}
              onImported={() => undefined}
            />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    expect(html).not.toContain('import-project-node-select');
    expect(html).not.toContain('import-project-target-badge');
    expect(html).toContain('import-project-native-picker');
    expect(html).toContain('选择或粘贴本机代码目录');
    expect(html).not.toContain('<select');
  });

  it('targets remote Windows node: shows node switcher & badge, hides macOS picker, expands dir browser, uses Windows placeholder, zero CJK leak in en-US', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const qc = new QueryClient();
      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <ImportProjectDialog
                agents={[localAgent]}
                nodes={sampleNodes}
                defaultNodeId="node_win"
                onClose={() => undefined}
                onImported={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

      expect(html).toContain('import-project-node-select');
      expect(html).toContain('import-project-target-badge');
      expect(html).toContain('Win GPU Box');
      // Native macOS picker MUST NOT render when importing on a remote node
      expect(html).not.toContain('import-project-native-picker');
      // Directory browser MUST expand by default for remote nodes
      expect(html).toContain('import-project-dir-browser');
      // Windows placeholder
      expect(html).toContain('C:\\Users\\dev\\workspace\\my-project');
      // Zero native <select>
      expect(html).not.toContain('<select');

      if (locale === 'zh-CN') {
        expect(html).toContain('远端节点「Win GPU Box」');
        expect(html).not.toContain('选择或粘贴本机代码目录');
      } else {
        expect(html).toContain('remote node &quot;Win GPU Box&quot;');
        expect(CJK_RE.test(html), `Unexpected CJK leak in en-US ImportProjectDialog: ${html}`).toBe(false);
      }
    }
  });
});
