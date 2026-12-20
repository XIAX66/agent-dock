import { useBi } from '../i18n';
import { SlidingSegmented } from '../ui-controls';
import { useHubStore, type BoardView } from './hub-store';

/** 看板区顶级视图切换：「事项（默认，面向主会话用户）| 执行看板（经典规则列 + 自由拖拽）」。 */
export function BoardViewTabs({ className = '' }: { className?: string }) {
  const L = useBi();
  const view = useHubStore(state => state.boardView);
  const setView = useHubStore(state => state.setBoardView);
  return (
    <SlidingSegmented<BoardView>
      ariaLabel={L('看板视图', 'Board view')}
      role="tablist"
      size="sm"
      value={view}
      onChange={setView}
      className={`shrink-0 ${className}`}
      itemClassName="px-3"
      options={[
        { value: 'workstreams', label: L('事项', 'Workstreams'), tooltip: L('事项总览：按「球在谁脚下」分组', 'Workstreams grouped by whose turn it is') },
        { value: 'lanes', label: L('执行看板', 'Lanes'), tooltip: L('执行看板：便签与会话的规则列', 'Execution lanes for tasks and sessions') }
      ]}
    />
  );
}
