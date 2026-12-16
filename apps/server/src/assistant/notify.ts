import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import { toLarkBotAuthInput } from '../lark/auth.js';
import { createLarkCardService } from '../lark/service.js';
import { readLarkConfig } from '../lark/config.js';
import { createHandoverLookup, createLarkSessionBindingLookup } from '../lark/handover-binding.js';
import type { HandoverCatLike } from '../lark/kitten-handover.js';

/**
 * 把编排会话的通知推到飞书群/私聊：优先用托管绑定（channel_mappings，支持主会话血缘继承），
 * 再回落到飞书原生群/私聊会话绑定（`source === 'lark'`），找不到就返回 false。
 */
export function createLarkNotifier(
  repos: RepositoryBundle,
  env: NodeJS.ProcessEnv = process.env,
  getLineage?: () => HandoverCatLike[]
) {
  const handoverLookup = createHandoverLookup(repos.config, repos.channelMappings, getLineage);
  const bindingLookup = createLarkSessionBindingLookup(
    repos.config,
    repos.channelMappings,
    sessionId => repos.sessions.get(sessionId),
    getLineage
  );
  return async (input: { text: string; ask: boolean; urgent: boolean; sessionId?: string }): Promise<boolean> => {
    if (!input.sessionId) return false;
    const handover = await handoverLookup(input.sessionId);
    const binding = handover
      ? { appId: handover.appId, chatId: handover.chatId, receiveIdType: 'chat_id' as const }
      : await bindingLookup(input.sessionId).catch(() => undefined);
    if (!binding) return false;
    const config = await readLarkConfig(repos.config, binding.appId);
    if (!config) return false;
    const service = createLarkCardService(env, globalThis.fetch, toLarkBotAuthInput(config));
    const recipient = binding.receiveIdType === 'open_id'
      ? { receiveId: binding.chatId, receiveIdType: 'open_id' as const }
      : { chatId: binding.chatId };
    await service.sendText({
      ...recipient,
      text: `${input.ask ? '需要你拍板：' : ''}${input.text}`,
      idempotencyKey: `notify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    });
    return true;
  };
}
