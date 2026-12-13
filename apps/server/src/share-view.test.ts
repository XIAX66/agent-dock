import { describe, expect, it } from 'vitest';
import { redactEventForShare, redactInternalAgentText, redactTaskForShare } from './share-view.js';

const sent = '[文件] D:\\papers\\secret.pdf\n[AgentDock 阅读模式引用规范] 段落末尾引用\n\nhello';

describe('share view redaction', () => {
  it('strips host paths from the internal prompt without replacing it with the bubble text', () => {
    const redacted = redactInternalAgentText(sent);
    expect(redacted).not.toContain('secret.pdf');
    expect(redacted).not.toContain('D:\\papers');
    expect(redacted).toContain('[文件] [redacted]');
    expect(redacted).toContain('[AgentDock 阅读模式引用规范] 段落末尾引用');
    expect(redacted).toContain('hello');
    expect(redactTaskForShare({ prompt: 'hello', sentPrompt: sent }).sentPrompt).toBe(redacted);
    expect(redactTaskForShare({ prompt: 'hello', sentPrompt: 'hello' }).sentPrompt).toBe('hello');
  });

  it('redacts task events and detail payloads that carry the same internal prompt', () => {
    const event = redactEventForShare({
      type: 'task',
      data: {
        text: 'hello',
        detail: sent,
        task: { prompt: 'hello', sentPrompt: sent }
      }
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('secret.pdf');
    expect(serialized).toContain('段落末尾引用');
    expect(serialized).toContain('hello');
  });
});
