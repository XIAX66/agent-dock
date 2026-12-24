import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ShareLinkResult, StartupFlagSource } from './api';
import { I18nProvider } from './i18n';

let activeShareLinkResult: ShareLinkResult = {
  expiresAt: Date.now() + 86_400_000,
  urls: [],
  lanEnabled: false
};

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: { queryKey: unknown[] }) => {
      if (options.queryKey[0] === 'share-link') {
        return { data: activeShareLinkResult, isLoading: false, isError: false, error: null, refetch: vi.fn() };
      }
      return { data: undefined, isLoading: false, isError: false, error: null, refetch: vi.fn() };
    }
  };
});

import { ShareAppDialog } from './ShareAppDialog';

const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  activeShareLinkResult = {
    expiresAt: Date.now() + 86_400_000,
    urls: [],
    lanEnabled: false
  };
});

describe('ShareAppDialog local-only copy (#173)', () => {
  it('renders accurate zh-CN and en-US guidance for env, cli, both, and unspecified loopback restrictions with zero CJK leaks', () => {
    const sources: Array<StartupFlagSource | undefined> = ['env', 'cli', 'both', undefined];

    for (const source of sources) {
      activeShareLinkResult = {
        expiresAt: Date.now() + 86_400_000,
        urls: [],
        lanEnabled: false,
        ...(source ? { localOnlySource: source } : {})
      };

      for (const locale of ['zh-CN', 'en-US'] as const) {
        const queryClient = new QueryClient();
        const html = renderToStaticMarkup(
          <QueryClientProvider client={queryClient}>
            <I18nProvider locale={locale}>
              <ShareAppDialog onClose={() => undefined}/>
            </I18nProvider>
          </QueryClientProvider>
        );

        expect(html).not.toContain('<select');
        expect(html).toContain('agent-dock --host 0.0.0.0');

        if (locale === 'en-US') {
          expect(CJK_RE.test(html), `Unexpected CJK leak in en-US (${String(source)}): ${html}`).toBe(false);
        }

        if (source === 'env') {
          expect(html).toContain('AGENTDOCK_LOCAL_ONLY=true');
          expect(html).not.toContain('--local-only');
        } else if (source === 'cli') {
          expect(html).toContain('--local-only');
          expect(html).not.toContain('AGENTDOCK_LOCAL_ONLY');
        } else {
          expect(html).toContain('--local-only');
          expect(html).toContain('AGENTDOCK_LOCAL_ONLY=true');
        }
      }
    }
  });
});
