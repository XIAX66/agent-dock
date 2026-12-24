import type { SessionOrchestratorMode } from '@agent-dock/agent-dock-shared';
import { useBi } from './i18n';

export type BiFn = (zh: string, en: string) => string;

export interface SuperagentModeOption {
  value: SessionOrchestratorMode;
  title: string;
  desc: string;
}

export function getSuperagentShortStatus(L: BiFn, mode: SessionOrchestratorMode): string {
  if (mode === 'on') return L('常开', 'On');
  if (mode === 'once') return L('仅本轮', 'Once');
  return L('关闭', 'Off');
}

export function getSuperagentTooltip(L: BiFn, mode: SessionOrchestratorMode, draft: boolean): string {
  if (draft) {
    if (mode === 'on') {
      return L(
        'SuperAgent 编排模式（常开）：新会话创建即生效，支持拆活派发子会话与异步督办；点击切换',
        'SuperAgent Mode (Always On): active on creation with task delegation & async supervision; click to change'
      );
    }
    if (mode === 'once') {
      return L(
        'SuperAgent 编排模式（仅首轮）：首条消息自动编排派活后恢复普通直执；点击切换',
        'SuperAgent Mode (First Turn Only): delegates the first message then reverts; click to change'
      );
    }
    return L(
      'SuperAgent 编排模式（关闭）：点击开启，新建会话首轮即可拆活派子会话并异步督办',
      'SuperAgent Mode (Off): click to create this session with task delegation & async supervision'
    );
  }
  if (mode === 'on') {
    return L(
      'SuperAgent 编排模式（常开）：可拆活派发子会话并接收异步督办；点击切换',
      'SuperAgent Mode (Always On): dispatches side tasks & receives async supervision; click to change'
    );
  }
  if (mode === 'once') {
    return L(
      'SuperAgent 编排模式（仅本轮）：下一轮自动编排派活后恢复普通直执；点击切换',
      'SuperAgent Mode (Next Turn Only): delegates next turn then reverts; click to change'
    );
  }
  return L(
    'SuperAgent 编排模式（关闭）：点击按需赋予本会话拆活派子会话与异步督办能力',
    'SuperAgent Mode (Off): click to grant this session task delegation and async supervision'
  );
}

export function getSuperagentModeOptions(L: BiFn, draft: boolean): SuperagentModeOption[] {
  return [
    {
      value: 'off',
      title: L('关闭（直接执行）', 'Off (Direct Execution)'),
      desc: draft
        ? L('以普通会话创建，直接动手处理，不派发子会话', 'Create as a normal session: execute directly without delegating')
        : L('普通会话模式，直接动手处理，不派发子会话', 'Normal session: execute directly without delegating')
    },
    {
      value: 'on',
      title: L('常开（SuperAgent）', 'Always On (SuperAgent)'),
      desc: draft
        ? L('创建即生效，持续拥有拆活派子会话、模型路由与异步督办能力', 'Active from turn 1 with task delegation, routing policy & async supervision')
        : L('持续拥有拆活派子会话、模型路由与异步督办能力', 'Full task delegation, routing policy & async supervision')
    },
    {
      value: 'once',
      title: draft ? L('仅首轮（临时授权）', 'First Turn Only (Once)') : L('仅本轮（临时授权）', 'Next Turn Only (Once)'),
      desc: draft
        ? L('仅对首条消息生效，拆活派发后自动恢复普通模式', 'Applies only to the first message, then auto-reverts to direct mode')
        : L('仅对下一条用户消息生效，发出后自动恢复关闭', 'Applies only to the next user turn, then auto-reverts')
    }
  ];
}

/** 开启 SuperAgent 编排模式的输入框提示占位（新建草稿态与已有会话态共用）。 */
export function SuperagentPlaceholder({ mode, draft = false }: { mode: 'on' | 'once'; draft?: boolean }) {
  const L = useBi();
  const desktopCopy = mode === 'once'
    ? (draft
        ? L(
            '单轮 SuperAgent 编排已就绪：首条消息将自动拆活派发子会话，发完恢复普通直执',
            '1-turn SuperAgent ready: first message will delegate side tasks, then revert to direct mode'
          )
        : L(
            '单轮 SuperAgent 编排已就绪：本条消息将自动拆活派发子会话，发完恢复普通直执',
            '1-turn SuperAgent ready: next message will delegate side tasks, then revert to direct mode'
          ))
    : (draft
        ? L(
            'SuperAgent 模式已开启：发送后直接以编排模式创建会话，自动拆活派发子会话并异步督办验收',
            'SuperAgent active: creates an orchestrator session on send to dispatch side sessions with async supervision'
          )
        : L(
            'SuperAgent 模式已开启：输入复杂任务将自动拆活派发子会话并异步督办验收',
            'SuperAgent active: complex tasks will dispatch side sessions with async supervision'
          ));
  const mobileCopy = mode === 'once'
    ? L('单轮 SuperAgent 已就绪', '1-turn SuperAgent ready')
    : L('SuperAgent 模式已开启', 'SuperAgent mode active');
  return (
    <>
      <span className="hidden sm:inline">{desktopCopy}</span>
      <span className="sm:hidden">{mobileCopy}</span>
    </>
  );
}
