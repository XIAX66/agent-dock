import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import { toLarkBotAuthInput } from '../lark/auth.js';
import { createLarkCardService } from '../lark/service.js';
import { readLarkConfig } from '../lark/config.js';
import { createHandoverLookup } from '../lark/handover-binding.js';
import type { HandoverCatLike } from '../lark/kitten-handover.js';

/**
 * 把主会话的通知推到飞书群：优先用托管绑定（channel_mappings，支持主会话血缘继承）找到主会话对应的 chat，
 * 找不到就返回 false，由调用方把通知标成 failed。桌面通知以后再加，不在这里猜。
 */
export function createLarkNotifier(
  repos: RepositoryBundle,
  env: NodeJS.ProcessEnv = process.env,
  getLineage?: () => HandoverCatLike[]
) {
  const handoverLookup = createHandoverLookup(repos.config, repos.channelMappings, getLineage);
  return async (input: { text: string; ask: boolean; urgent: boolean; sessionId?: string }): Promise<boolean> => {
    if (!input.sessionId) return false;
    const handover = await handoverLookup(input.sessionId);
    if (!handover) return false;
    const config = await readLarkConfig(repos.config, handover.appId);
    if (!config) return false;
    const service = createLarkCardService(env, globalThis.fetch, toLarkBotAuthInput(config));
    await service.sendText({
      chatId: handover.chatId,
      text: `${input.ask ? '需要你拍板：' : ''}${input.text}`,
      idempotencyKey: `notify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    });
    return true;
  };
}
