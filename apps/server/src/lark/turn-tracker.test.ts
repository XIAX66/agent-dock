import { describe, expect, it } from 'vitest';
import { isFinalGroupSend, LarkTurnTracker, matchesGroupSendScope } from './turn-tracker.js';

const base = {
  sessionId: 'ses_tracker',
  appId: 'cli_bot',
  chatId: 'oc_group',
  messageId: 'om_1',
  timestamp: 1_000
};

describe('LarkTurnTracker final delivery (#42)', () => {
  it('ignores progress messages for final-answer dedup until an explicit final send arrives', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({ ...base, messageId: 'om_progress', timestamp: 1_100 });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000)).toBe(false);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, undefined, { finalOnly: false })).toBe(true);

    tracker.recordGroupSend({ ...base, messageId: 'om_final', timestamp: 1_200, final: true });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000)).toBe(true);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_300)).toBe(false);
  });

  it('never treats a cross-thread final send as delivered to the bound thread', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({
      ...base,
      messageId: 'om_other_thread',
      timestamp: 1_100,
      final: true,
      replyTo: 'om_other_anchor',
      inThread: true,
      threadId: 'omt_other',
      rootId: 'om_other_anchor'
    });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, {
      threadScoped: true,
      threadId: 'omt_bound'
    })).toBe(false);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, {
      threadScoped: true,
      threadId: 'omt_other'
    })).toBe(true);
  });

  it('consumes both progress and final records at turn end so they cannot leak into the next turn', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({ ...base, messageId: 'om_progress', timestamp: 1_100 });
    tracker.recordGroupSend({ ...base, messageId: 'om_final', timestamp: 1_200, final: true });
    tracker.consumeGroupSends('ses_tracker', 'oc_group', 1_300);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, undefined, { finalOnly: false })).toBe(false);
  });

  it('exposes final and scope predicates independently', () => {
    expect(isFinalGroupSend({ final: true })).toBe(true);
    expect(isFinalGroupSend({})).toBe(false);
    expect(matchesGroupSendScope(
      { chatId: 'oc_group', replyTo: 'om_anchor', inThread: true, threadId: 'omt_thread', rootId: 'om_anchor' },
      { chatId: 'oc_group', threadScoped: true, threadId: 'omt_thread' }
    )).toBe(true);
  });

  it('tracks live Lark dispatches, sends, plugin cards, and active reply turns in getActivitySnapshot()', () => {
    const tracker = new LarkTurnTracker();
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 0,
      activeLarkSends: 0,
      inFlightPluginCards: 0,
      activeReplyTurns: 0
    });
    const endDispatch = tracker.beginLarkDispatch('ses_1');
    const endSend = tracker.beginLarkSend('ses_1');
    const claim = tracker.tryClaimOutputPluginCard({ sessionId: 'ses_1', taskId: 't_1', pluginId: 'ask-user-question', widgetId: 'w_1', chatId: 'oc_1' });
    tracker.setActiveSessionReplyContext('ses_1', {
      channel: 'lark',
      appId: 'cli_bot',
      chatId: 'oc_1',
      receiveId: 'oc_1',
      receiveIdType: 'chat_id',
      rootTurnTaskId: 't_1'
    });
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 1,
      activeLarkSends: 1,
      inFlightPluginCards: 1,
      activeReplyTurns: 1
    });

    endDispatch();
    endSend();
    claim.markSent();
    tracker.clearActiveSessionReplyContext('ses_1', 't_1');
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 0,
      activeLarkSends: 0,
      inFlightPluginCards: 0,
      activeReplyTurns: 0
    });
  });
});
