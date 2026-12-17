import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildLarkPostPayload,
  runIssueToLark,
  shouldIgnoreEvent,
  signLarkWebhook,
  truncateBody
} from '../scripts/issue-to-lark.mjs';

describe('issue-to-lark', () => {
  it('allows repo owner issue/comment events and ignores echo-marked replies and bots', () => {
    expect(shouldIgnoreEvent({
      eventName: 'issues',
      actor: 'coding-ax',
      event: {
        action: 'opened',
        repository: { owner: { login: 'coding-ax' } },
        issue: { user: { login: 'coding-ax', type: 'User' } }
      }
    }).ignore).toBe(false);

    expect(shouldIgnoreEvent({
      eventName: 'issues',
      actor: 'coding-ax',
      event: {
        action: 'reopened',
        repository: { owner: { login: 'coding-ax' } },
        issue: { user: { login: 'coding-ax', type: 'User' } }
      }
    }).ignore).toBe(false);

    expect(shouldIgnoreEvent({
      eventName: 'issue_comment',
      actor: 'coding-ax',
      event: {
        repository: { owner: { login: 'coding-ax' } },
        issue: { number: 121 },
        comment: { body: '补充复现截图和期望行为', user: { login: 'coding-ax', type: 'User' } }
      }
    }).ignore).toBe(false);

    expect(shouldIgnoreEvent({
      eventName: 'issue_comment',
      actor: 'coding-ax',
      event: {
        repository: { owner: { login: 'coding-ax' } },
        issue: { number: 121 },
        comment: { body: '自动回复\n<!-- agentdock:reply -->', user: { login: 'coding-ax', type: 'User' } }
      }
    }).ignore).toBe(true);

    expect(shouldIgnoreEvent({
      eventName: 'issue_comment',
      actor: 'dependabot[bot]',
      event: {
        repository: { owner: { login: 'coding-ax' } },
        issue: { number: 1 },
        comment: { body: 'bump', user: { login: 'dependabot[bot]', type: 'Bot' } }
      }
    }).ignore).toBe(true);

    expect(shouldIgnoreEvent({
      eventName: 'issue_comment',
      actor: 'someone',
      event: {
        repository: { owner: { login: 'coding-ax' } },
        issue: { number: 1 },
        comment: { body: '自动回复\n<!-- agentdock:reply -->', user: { login: 'someone', type: 'User' } }
      }
    }).ignore).toBe(true);

    expect(shouldIgnoreEvent({
      eventName: 'workflow_dispatch',
      actor: 'coding-ax',
      event: { repository: { owner: { login: 'coding-ax' } } }
    }).ignore).toBe(false);
  });

  it('ignores PR comments on issue_comment events', () => {
    const result = shouldIgnoreEvent({
      eventName: 'issue_comment',
      actor: 'contributor',
      event: {
        repository: { owner: { login: 'coding-ax' } },
        issue: { number: 12, pull_request: { url: 'https://api.github.com/repos/coding-ax/agent-dock/pulls/12' } },
        comment: { body: 'LGTM', user: { login: 'contributor', type: 'User' } }
      }
    });
    expect(result.ignore).toBe(true);
    expect(result.reason).toContain('PR');
  });

  it('computes Feishu webhook HMAC-SHA256 base64 signature', () => {
    const secret = 'my-secret';
    const ts = '1700000000';
    const expected = createHmac('sha256', `${ts}\n${secret}`).digest('base64');
    expect(signLarkWebhook(secret, ts)).toBe(expected);
  });

  it('builds post payload with @at element, escaped text, and truncated body', () => {
    const longBody = 'a'.repeat(900);
    expect(truncateBody(longBody, 700).length).toBeLessThan(760);
    expect(truncateBody(longBody, 700)).toContain('已截断');

    const payload = buildLarkPostPayload({
      eventKind: '新 Issue',
      issueNumber: 42,
      issueTitle: 'Title with "quotes" & $(shell)',
      issueUrl: 'https://github.com/coding-ax/agent-dock/issues/42',
      author: 'alice',
      body: longBody,
      botOpenId: 'ou_945626f8cea11617b5d2de7ebf564437',
      botName: 'GitHub 大管家',
      secret: 'sec',
      timestampSeconds: 1700000000
    });

    expect(payload.msg_type).toBe('post');
    expect(payload.timestamp).toBe('1700000000');
    expect(payload.sign).toBe(signLarkWebhook('sec', '1700000000'));
    const zh = payload.content.post.zh_cn;
    expect(zh.content[0][0]).toEqual({
      tag: 'at',
      user_id: 'ou_945626f8cea11617b5d2de7ebf564437',
      user_name: 'GitHub 大管家'
    });
    expect(zh.content[1][0].text).toContain('Title with "quotes" & $(shell)');
  });

  it('skips gracefully when LARK_ISSUE_WEBHOOK_URL is missing', async () => {
    const fetcher = vi.fn();
    const result = await runIssueToLark({
      env: { GITHUB_EVENT_NAME: 'issues' },
      fetcher,
      log: { info: vi.fn() }
    });
    expect(result).toEqual({ skipped: true, reason: 'missing_webhook_url' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('posts payload and throws on HTTP or Feishu error responses', async () => {
    const eventJson = JSON.stringify({
      action: 'opened',
      repository: { owner: { login: 'coding-ax' } },
      issue: {
        number: 77,
        title: 'Bug report',
        html_url: 'https://github.com/coding-ax/agent-dock/issues/77',
        body: 'Steps to reproduce',
        user: { login: 'alice', type: 'User' }
      }
    });

    const okFetcher = vi.fn(async () => new Response(JSON.stringify({ code: 0, msg: 'success' }), { status: 200 }));
    const okResult = await runIssueToLark({
      env: {
        LARK_ISSUE_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        LARK_BOT_OPEN_ID: 'ou_945626f8cea11617b5d2de7ebf564437',
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_EVENT_PATH: '/tmp/event.json',
        GITHUB_ACTOR: 'alice'
      },
      readFile: () => eventJson,
      fetcher: okFetcher,
      log: { info: vi.fn() },
      nowSeconds: () => 1700000000
    });
    expect(okResult.skipped).toBe(false);
    expect(okFetcher).toHaveBeenCalledTimes(1);

    const httpErrFetcher = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    await expect(runIssueToLark({
      env: {
        LARK_ISSUE_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_EVENT_PATH: '/tmp/event.json',
        GITHUB_ACTOR: 'alice'
      },
      readFile: () => eventJson,
      fetcher: httpErrFetcher,
      log: { info: vi.fn() }
    })).rejects.toThrow(/HTTP 502/);

    const larkErrFetcher = vi.fn(async () => new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }), { status: 200 }));
    await expect(runIssueToLark({
      env: {
        LARK_ISSUE_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_EVENT_PATH: '/tmp/event.json',
        GITHUB_ACTOR: 'alice'
      },
      readFile: () => eventJson,
      fetcher: larkErrFetcher,
      log: { info: vi.fn() }
    })).rejects.toThrow(/19021/);
  });
});
