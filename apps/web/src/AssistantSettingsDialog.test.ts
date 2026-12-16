import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./DeferredMount', () => ({
  DeferredMount: ({ children }: { children: unknown }) => children,
  DeferredSkeleton: () => null
}));
vi.mock('./useModalFocusTrap', () => ({ useModalFocusTrap: () => undefined }));
vi.mock('./companion/useCompanion', () => ({
  useCompanion: () => ({
    adopted: false,
    name: '小A同学',
    mainSession: null,
    companion: null,
    counts: { needsUser: 0, planned: 0, pendingDrafts: 0, open: 0 },
    status: '',
    mood: 'curious',
    stage: 'kitten'
  }),
  useLifecycleOverview: () => ({ data: undefined })
}));

import { AssistantSettingsDialog } from './AssistantSettingsDialog';

describe('AssistantSettingsDialog', () => {
  it('no longer renders the removed quiet-hours and silent-reaction settings', () => {
    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient },
      createElement(AssistantSettingsDialog, {
        onClose: () => undefined,
        onOpenMain: () => undefined,
        onAdopt: () => undefined
      })
    ));

    expect(html).toContain('小猫与督办');
    expect(html).not.toContain('静默时段');
    expect(html).not.toContain('静默触发表情');
    expect(html).not.toContain('静默开始时间');
  });

  it('closes BUG-08 & BUG-01: CatProfile uses useEffect without render-phase setState, routing/cwd panels drop clipped Toast & forced XML expand, and flat container avoids overflow-hidden', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const catSource = readFileSync(join(dir, 'companion/CatProfile.tsx'), 'utf8');
    const assistantSource = readFileSync(join(dir, 'AssistantSettingsDialog.tsx'), 'utf8');
    const routingSource = readFileSync(join(dir, 'SideTaskRoutingPolicyPanel.tsx'), 'utf8');
    const cwdSource = readFileSync(join(dir, 'SideTaskCwdPolicyPanel.tsx'), 'utf8');

    // CatProfile: no render-phase setSyncedConfig/setDrafts, uses useEffect + disclosures + dirty guard
    expect(catSource).not.toContain('setSyncedConfig(');
    expect(catSource).toContain('useEffect(');
    expect(catSource).toContain('groupId="cat-lifecycle-advanced"');
    expect(catSource).toContain('groupId="cat-history-advanced"');
    expect(catSource).toContain("useSettingsDirtyGuard('cat-lifecycle'");

    // AssistantSettingsDialog: flat container drops overflow-hidden & exposes search field anchors
    expect(assistantSource).toContain("flat ? 'flex flex-col rounded-xl border border-zinc-200/80 bg-white'");
    expect(assistantSource).toContain('data-settings-field="assistant-main-session"');
    expect(assistantSource).toContain('data-settings-field="companion-pet-picker"');

    // Routing & CWD panels: no clipped useToast, no forced setPreviewOpen(true), use SettingsDirtyBar + disclosures
    expect(routingSource).not.toContain('useToast');
    expect(routingSource).not.toContain('setPreviewOpen(true)');
    expect(routingSource).toContain('groupId="routing-advanced"');
    expect(routingSource).toContain("useSettingsDirtyGuard('side-task-routing'");
    expect(routingSource).toContain('<SettingsDirtyBar');

    expect(cwdSource).not.toContain('useToast');
    expect(cwdSource).toContain('groupId="cwd-advanced"');
    expect(cwdSource).toContain("useSettingsDirtyGuard('side-task-cwd'");
    expect(cwdSource).toContain('<SettingsDirtyBar');
    expect(cwdSource).not.toMatch(/<button[^>]*\btitle=/);
  });
});
