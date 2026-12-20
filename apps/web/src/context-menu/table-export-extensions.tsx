import type { ContextMenuEntry, ContextMenuEnvironment } from './types';
import type { ExtractedTableData } from './table-export';

/**
 * 飞书电子表格（Sheets）极简线性图标：
 * 沿用 LarkIcon 的 14×14、`strokeWidth="1.8"` 视觉风格，仅图标轻着色（emerald 已映射暗色变量）。
 */
export function LarkSheetsIcon({
  size = 14,
  className = '',
  strokeWidth = 1.8
}: {
  size?: number;
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-lark-sheets-icon=""
      className={`shrink-0 text-emerald-600 dark:text-emerald-400 ${className}`}
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9.5h18" />
      <path d="M9.5 9.5V20" />
      <path d="M15.5 9.5v4.5" />
      <path d="M15.5 14.5 21 14.5" />
      <path d="M15.5 18.2 19.8 16.4" />
    </svg>
  );
}

/**
 * 飞书多维表格（Bitable）极简线性图标：
 * 顶栏 + 错落多维块结构化线框，着色使用已映射暗色变量的 blue 色系，严守 dark-mode-consistency。
 */
export function LarkBitableIcon({
  size = 14,
  className = '',
  strokeWidth = 1.8
}: {
  size?: number;
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-lark-bitable-icon=""
      className={`shrink-0 text-blue-600 dark:text-blue-400 ${className}`}
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9h18" />
      <rect x="6" y="12" width="5" height="5" rx="1" />
      <path d="M14 12.5h4" />
      <path d="M14 16.5h3" />
    </svg>
  );
}

/**
 * 表格「导出表格 ▸」二级子菜单扩展插槽：
 * 预留给 P2a（飞书电子表格 Sheets）与 P2b（飞书多维表格 Bitable）等云端协作导出器接入。
 * 未注册扩展或未配置飞书机器人（`!env.larkConfigured || env.isRestricted`）时零展示、零多余分割线。
 */
export interface TableExportExtensionProvider {
  id: string;
  groupId: 'lark-cloud' | 'custom';
  isAvailable(env: ContextMenuEnvironment): boolean;
  buildEntries(data: ExtractedTableData, env: ContextMenuEnvironment): ContextMenuEntry[];
}

const extensionProviders: TableExportExtensionProvider[] = [];

export function registerTableExportExtension(provider: TableExportExtensionProvider): () => void {
  const existingIdx = extensionProviders.findIndex(item => item.id === provider.id);
  if (existingIdx >= 0) {
    extensionProviders[existingIdx] = provider;
  } else {
    extensionProviders.push(provider);
  }
  return () => {
    const idx = extensionProviders.indexOf(provider);
    if (idx >= 0) extensionProviders.splice(idx, 1);
  };
}

export function resolveTableExportExtensionEntries(
  data: ExtractedTableData,
  env: ContextMenuEnvironment
): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  for (const provider of extensionProviders) {
    if (provider.groupId === 'lark-cloud' && (!env.larkConfigured || env.isRestricted)) {
      continue;
    }
    if (!provider.isAvailable(env)) continue;
    const built = provider.buildEntries(data, env);
    if (built.length > 0) {
      entries.push(...built);
    }
  }
  return entries;
}
