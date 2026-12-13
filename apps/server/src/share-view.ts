/**
 * 会话分享链接能读到任务和事件。Agent 实际收到的 sentPrompt 会带宿主机绝对路径
 * （例如阅读模式的 `[文件] D:\...`），气泡里的 prompt 本身没有这段。
 * 只把 sentPrompt 换成气泡原文不够：task 事件和 detail 里仍是完整内部提示。
 * 这里只裁掉内部文件路径，其余注入说明保留，dispatch 仍把完整提示交给 Agent。
 */

const FILE_LINE = /^\[文件\][ \t]+.+$/gm;

export function redactInternalAgentText(text: string): string {
  return text.replace(FILE_LINE, '[文件] [redacted]');
}

export function redactTaskForShare<T extends { prompt?: string; sentPrompt?: string | null }>(task: T): T {
  if (!task?.sentPrompt) return task;
  const sentPrompt = redactInternalAgentText(task.sentPrompt);
  if (sentPrompt === task.sentPrompt) return task;
  return { ...task, sentPrompt };
}

export function redactEventForShare<T extends { data?: unknown }>(event: T): T {
  const data = event?.data;
  if (!data || typeof data !== 'object') return event;
  const record = data as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  if (typeof record.detail === 'string') {
    const detail = redactInternalAgentText(record.detail);
    if (detail !== record.detail) {
      next.detail = detail;
      changed = true;
    }
  }
  if (typeof record.text === 'string' && record.text.includes('[文件]')) {
    const text = redactInternalAgentText(record.text);
    if (text !== record.text) {
      next.text = text;
      changed = true;
    }
  }
  if (record.task && typeof record.task === 'object') {
    const task = redactTaskForShare(record.task as { prompt?: string; sentPrompt?: string | null });
    if (task !== record.task) {
      next.task = task;
      changed = true;
    }
  }
  if (!changed) return event;
  return { ...event, data: next };
}

export function isSessionShareRequest(request: { webClaim?: { kind?: string } | null }): boolean {
  return request.webClaim?.kind === 'session';
}
