import type { ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';
import { resolveEditableContextMenu } from './editable';
import { resolveFileAndCodeContextMenu } from './file-and-code';
import { resolveLinkContextMenu } from './link';
import { resolveMediaContextMenu } from './media';
import { resolveMessageTurnContextMenu } from './message-turn';
import { resolvePageBlankContextMenu } from './page-blank';
import { resolveSelectionContextMenu } from './selection';
import { resolveTableContextMenu } from './table';

/**
 * 全局右键上下文解析优先级链（由最具体到最宽泛，命中即收敛）：
 * 2. 可编辑输入框（editable）
 * 3a. 图片 / Mermaid / SVG（media）
 * 3b. Markdown 表格（table — 独立一等场景）
 * 3c. 链接与论文引文（link）
 * 3d. 文件/目录路径、PDF 附件、代码块（file-and-code）
 * 4. 全局已选中文本（selection）
 * 5. 对话消息 / 轮次（message-turn）
 * 6. 页面空白区（page-blank）
 */
export function resolveGlobalContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
  selection: Selection | null;
}): ContextMenuSpec {
  const { target, point, env, selection } = params;

  const editable = resolveEditableContextMenu({ target, point, env });
  if (editable) return editable;

  const media = resolveMediaContextMenu({ target, point, env });
  if (media) return media;

  const table = resolveTableContextMenu({ target, point, env, selection });
  if (table) return table;

  const link = resolveLinkContextMenu({ target, point, env });
  if (link) return link;

  const fileOrCode = resolveFileAndCodeContextMenu({ target, point, env, selection });
  if (fileOrCode) return fileOrCode;

  const sel = resolveSelectionContextMenu({ target, point, env, selection });
  if (sel) return sel;

  const msg = resolveMessageTurnContextMenu({ target, point, env });
  if (msg) return msg;

  return resolvePageBlankContextMenu({ point, env });
}
