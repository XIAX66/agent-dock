#!/usr/bin/env node
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULT_BOT_NAME = 'GitHub 大管家';
const DEFAULT_BODY_LIMIT = 700;
const AGENTDOCK_ECHO_RE = /<!--\s*agentdock:/i;

/**
 * 按飞书自定义机器人签名规范生成 Base64 HMAC-SHA256 签名。
 * key 为 `${timestampSeconds}\n${secret}`，对空串做摘要。
 */
export function signLarkWebhook(secret, timestampSeconds) {
  const stringToSign = `${timestampSeconds}\n${secret}`;
  return createHmac('sha256', stringToSign).digest('base64');
}

/**
 * 安全截断外部不可信正文，避免飞书消息过长被拒。
 */
export function truncateBody(text, maxLength = DEFAULT_BODY_LIMIT) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '(无正文)';
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength).trimEnd()}\n…（已截断，完整内容请查看 GitHub）`;
}

function isBotAccount(login, type) {
  if (type === 'Bot') return true;
  return Boolean(login && /\[bot\]$/i.test(login.trim()));
}

/**
 * 过滤自我循环、Bot 账号与 PR 评论。
 * workflow_dispatch 手动测试不受 actor/bot 过滤限制。
 */
export function shouldIgnoreEvent({ eventName, event, actor }) {
  if (eventName === 'workflow_dispatch') {
    return { ignore: false };
  }

  if (eventName === 'issue_comment') {
    if (event?.issue?.pull_request) {
      return { ignore: true, reason: 'PR 评论已忽略（仅处理纯 Issue 评论）' };
    }
    if (AGENTDOCK_ECHO_RE.test(String(event?.comment?.body ?? ''))) {
      return { ignore: true, reason: '检测到 AgentDock 回声标记，已忽略' };
    }
  }

  const sender = eventName === 'issue_comment'
    ? (event?.comment?.user ?? event?.sender)
    : (event?.issue?.user ?? event?.sender);
  const senderLogin = String(sender?.login ?? '').trim();
  const senderType = String(sender?.type ?? event?.sender?.type ?? '').trim();
  const actorLogin = String(actor ?? '').trim();

  if (isBotAccount(senderLogin, senderType) || isBotAccount(actorLogin, '')) {
    return { ignore: true, reason: `Bot 事件已忽略（actor=${actorLogin || senderLogin}）` };
  }

  const repoOwner = String(event?.repository?.owner?.login ?? 'coding-ax').trim().toLowerCase();
  if (
    (actorLogin && actorLogin.toLowerCase() === repoOwner)
    || (senderLogin && senderLogin.toLowerCase() === repoOwner)
  ) {
    return { ignore: true, reason: `仓库 owner（${repoOwner}）事件已忽略（防自我循环）` };
  }

  return { ignore: false };
}

/**
 * 构造飞书自定义机器人 post 富文本消息体，首行 @ 指定机器人以命中长连接托管主会话。
 */
export function buildLarkPostPayload({
  eventKind,
  issueNumber,
  issueTitle,
  issueUrl,
  commentUrl,
  author,
  body,
  botOpenId,
  botName = DEFAULT_BOT_NAME,
  secret,
  timestampSeconds
}) {
  const trimmedOpenId = String(botOpenId ?? '').trim();
  const resolvedBotName = String(botName ?? '').trim() || DEFAULT_BOT_NAME;
  const firstLine = trimmedOpenId
    ? [
        { tag: 'at', user_id: trimmedOpenId, user_name: resolvedBotName },
        { tag: 'text', text: ` 收到 GitHub ${eventKind}通知，请分析并跟进处理：` }
      ]
    : [{ tag: 'text', text: `收到 GitHub ${eventKind}通知，请分析并跟进处理：` }];

  const linkHref = String(commentUrl || issueUrl || '').trim();
  const content = [
    firstLine,
    [{ tag: 'text', text: `Issue #${issueNumber}：${String(issueTitle ?? '').trim() || '(无标题)'}` }],
    [{ tag: 'text', text: `作者：${String(author ?? '').trim() || 'unknown'}` }],
    ...(linkHref ? [[{ tag: 'a', text: '查看 GitHub 链接', href: linkHref }]] : []),
    [{ tag: 'text', text: `摘要：\n${truncateBody(body)}` }],
    [{
      tag: 'text',
      text: '处理要求：请查看完整上下文，按需派发侧边会话排查并在 GitHub Issue 下友好回复（回复末尾附 <!-- agentdock:reply --> 防循环）；涉及高风险操作或关闭争议请先请示。'
    }]
  ];

  const payload = {
    msg_type: 'post',
    content: {
      post: {
        zh_cn: {
          title: `GitHub Issue #${issueNumber} · ${eventKind}`,
          content
        }
      }
    }
  };

  const trimmedSecret = String(secret ?? '').trim();
  if (trimmedSecret) {
    const ts = String(timestampSeconds ?? Math.floor(Date.now() / 1000));
    payload.timestamp = ts;
    payload.sign = signLarkWebhook(trimmedSecret, ts);
  }

  return payload;
}

async function fetchIssueForDispatch({ repo, issueNumber, token, fetcher }) {
  const url = `https://api.github.com/repos/${repo}/issues/${issueNumber}`;
  const response = await fetcher(url, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'agent-dock-issue-to-lark',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    }
  });
  if (!response.ok) {
    throw new Error(`拉取 GitHub Issue #${issueNumber} 失败：HTTP ${response.status}`);
  }
  return response.json();
}

function extractMessageFields(eventName, event) {
  if (eventName === 'issue_comment') {
    const issue = event?.issue ?? {};
    const comment = event?.comment ?? {};
    return {
      eventKind: '新评论',
      issueNumber: issue.number ?? '',
      issueTitle: issue.title ?? '',
      issueUrl: issue.html_url ?? '',
      commentUrl: comment.html_url ?? '',
      author: comment?.user?.login ?? event?.sender?.login ?? 'unknown',
      body: comment.body ?? ''
    };
  }
  const issue = event?.issue ?? {};
  const actionLabel = event?.action === 'reopened' ? 'Issue 重开' : '新 Issue';
  return {
    eventKind: eventName === 'workflow_dispatch' ? '手动测试 Issue' : actionLabel,
    issueNumber: issue.number ?? '',
    issueTitle: issue.title ?? '',
    issueUrl: issue.html_url ?? '',
    commentUrl: '',
    author: issue?.user?.login ?? event?.sender?.login ?? 'unknown',
    body: issue.body ?? ''
  };
}

/**
 * 主执行入口，支持依赖注入以便单元测试。
 */
export async function runIssueToLark(options = {}) {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? (filePath => readFileSync(filePath, 'utf8'));
  const fetcher = options.fetcher ?? fetch;
  const log = options.log ?? console;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  const webhookUrl = String(env.LARK_ISSUE_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) {
    log.info('未配置 LARK_ISSUE_WEBHOOK_URL，优雅跳过飞书通知。');
    return { skipped: true, reason: 'missing_webhook_url' };
  }

  const eventName = String(env.GITHUB_EVENT_NAME ?? '').trim();
  const eventPath = String(env.GITHUB_EVENT_PATH ?? '').trim();
  const event = eventPath ? JSON.parse(readFile(eventPath)) : {};

  const filterResult = shouldIgnoreEvent({
    eventName,
    event,
    actor: env.GITHUB_ACTOR
  });
  if (filterResult.ignore) {
    log.info(filterResult.reason);
    return { skipped: true, reason: filterResult.reason };
  }

  let resolvedEvent = event;
  if (eventName === 'workflow_dispatch' && !event?.issue) {
    const issueNumber = String(env.INPUT_ISSUE_NUMBER ?? event?.inputs?.issue_number ?? '').trim();
    const repo = String(env.GITHUB_REPOSITORY ?? event?.repository?.full_name ?? '').trim();
    if (!issueNumber || !repo) {
      throw new Error('workflow_dispatch 缺少 issue_number 或 GITHUB_REPOSITORY');
    }
    const issue = await fetchIssueForDispatch({
      repo,
      issueNumber,
      token: String(env.GITHUB_TOKEN ?? '').trim(),
      fetcher
    });
    if (issue?.pull_request) {
      log.info(`#${issueNumber} 是 Pull Request，已跳过。`);
      return { skipped: true, reason: 'workflow_dispatch_pr_skipped' };
    }
    resolvedEvent = { ...event, issue };
  }

  const fields = extractMessageFields(eventName, resolvedEvent);
  if (!fields.issueNumber) {
    throw new Error('事件缺少 Issue 编号');
  }

  const payload = buildLarkPostPayload({
    ...fields,
    botOpenId: env.LARK_BOT_OPEN_ID,
    botName: env.LARK_BOT_NAME,
    secret: env.LARK_ISSUE_WEBHOOK_SECRET,
    timestampSeconds: nowSeconds()
  });

  const response = await fetcher(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(`飞书 Webhook 请求失败：HTTP ${response.status} ${responseText}`);
  }

  let parsedBody = {};
  try {
    parsedBody = responseText ? JSON.parse(responseText) : {};
  } catch {
    throw new Error(`飞书 Webhook 返回非 JSON 响应：${responseText}`);
  }

  const larkCode = parsedBody.code ?? parsedBody.StatusCode ?? 0;
  if (larkCode !== 0) {
    throw new Error(`飞书 Webhook 返回错误码 ${larkCode}：${parsedBody.msg ?? parsedBody.StatusMessage ?? responseText}`);
  }

  log.info(`已成功推送 GitHub Issue #${fields.issueNumber}（${fields.eventKind}）到飞书群。`);
  return { skipped: false, issueNumber: fields.issueNumber, payload };
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  runIssueToLark().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
