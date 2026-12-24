import {
  isValidElement,
  useEffect,
  useState,
  type ComponentType,
  type HTMLAttributes,
  type ReactNode
} from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  Inbox,
  Layers,
  RotateCcw,
  Save
} from 'lucide-react';
import { Disclosure } from '../Disclosure';
import { useBi } from '../i18n';
import { Spinner } from '../Loaders';
import { useSettingsDeepLink } from './settings-context';
import type { SettingsSectionId } from './settings-registry';

type IconProp = ComponentType<{ size?: number; className?: string }> | ReactNode;

function renderIcon(icon: IconProp | undefined, size: number, className = ''): ReactNode {
  if (!icon) return null;
  if (isValidElement(icon)) return icon;
  if (typeof icon === 'function' || (typeof icon === 'object' && icon !== null && '$$typeof' in icon)) {
    const Comp = icon as ComponentType<{ size?: number; className?: string }>;
    return <Comp size={size} className={className}/>;
  }
  return icon;
}

/* ============================================================================
 * 1B. RequiredMark & InlineFieldError — 统一必填标记与内联校验提示
 * ============================================================================ */

export interface RequiredMarkProps {
  /** 为 true 时在红色星号旁补充紧凑「必填 / Required」标签，适合分区标题或重点必填项 */
  showBadge?: boolean;
  className?: string;
}

export function RequiredMark({ showBadge = false, className = '' }: RequiredMarkProps) {
  const L = useBi();
  const label = L('必填', 'Required');
  return (
    <span
      data-testid="required-mark"
      title={label}
      className={`ml-0.5 inline-flex items-center gap-1 align-middle ${className}`}
    >
      <span aria-hidden="true" className="font-semibold text-red-600">*</span>
      {showBadge ? (
        <span className="rounded bg-red-50 px-1 py-px text-[10px] font-medium leading-4 text-red-700 ring-1 ring-red-200/80">
          {label}
        </span>
      ) : (
        <span className="sr-only">{L('（必填）', ' (required)')}</span>
      )}
    </span>
  );
}

export interface InlineFieldErrorProps {
  message?: string;
  testId?: string;
  className?: string;
}

export function InlineFieldError({ message, testId, className = '' }: InlineFieldErrorProps) {
  if (!message) return null;
  return (
    <p
      role="alert"
      data-testid={testId}
      className={`mt-1.5 flex items-start gap-1 text-[11.5px] leading-4 text-red-600 ${className}`}
    >
      <AlertCircle size={12} className="mt-0.5 shrink-0"/>
      <span className="min-w-0 break-words">{message}</span>
    </p>
  );
}

/* ============================================================================
 * 1. SettingsStatusPill — 语义状态胶囊（全站暗色/自定义主题严格合规）
 * ============================================================================ */

export type SettingsStatusTone = 'ok' | 'warn' | 'error' | 'info' | 'accent' | 'neutral';

export interface SettingsStatusPillProps {
  tone?: SettingsStatusTone;
  dot?: boolean;
  pulse?: boolean;
  size?: 'xs' | 'sm';
  className?: string;
  children?: ReactNode;
}

const STATUS_PILL_STYLES: Record<SettingsStatusTone, { pill: string; dot: string }> = {
  ok: {
    pill: 'border-emerald-200/80 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500'
  },
  warn: {
    pill: 'border-amber-200/85 bg-amber-50 text-amber-800',
    dot: 'bg-amber-500'
  },
  error: {
    pill: 'border-red-200/85 bg-red-50 text-red-700',
    dot: 'bg-red-500'
  },
  info: {
    pill: 'border-blue-200/80 bg-blue-50 text-blue-700',
    dot: 'bg-blue-500'
  },
  accent: {
    pill: 'border-accent/25 bg-accent-soft text-accent',
    dot: 'bg-accent'
  },
  neutral: {
    pill: 'border-zinc-200/85 bg-zinc-50 text-zinc-600',
    dot: 'bg-zinc-400'
  }
};

export function SettingsStatusPill({
  tone = 'neutral',
  dot = false,
  pulse = false,
  size = 'sm',
  className = '',
  children
}: SettingsStatusPillProps) {
  const palette = STATUS_PILL_STYLES[tone];
  const sizeClass = size === 'xs'
    ? 'px-1.5 py-px text-[10.5px] leading-4'
    : 'px-2 py-0.5 text-[11px] leading-4';

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border font-medium tabular-nums ${palette.pill} ${sizeClass} ${className}`}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${palette.dot} ${pulse ? 'ui-status-pulse' : ''}`}
        />
      )}
      {children}
    </span>
  );
}

/* ============================================================================
 * 2. SettingsCard — 统一配置容器原语（带深链锚点与视觉层级变体）
 * ============================================================================ */

export type SettingsCardVariant = 'default' | 'subtle' | 'warning' | 'danger';

export interface SettingsCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  variant?: SettingsCardVariant;
  padding?: 'none' | 'sm' | 'md';
  /** 控件/卡片深链锚点（输出 data-settings-field） */
  fieldId?: string;
  /** 区块深链锚点（输出 data-settings-section） */
  sectionId?: SettingsSectionId | string;
  children?: ReactNode;
}

const CARD_VARIANT_STYLES: Record<SettingsCardVariant, string> = {
  default: 'border-zinc-200/80 bg-white',
  subtle: 'border-zinc-200/70 bg-zinc-50/60',
  warning: 'border-amber-200/85 bg-amber-50/45',
  danger: 'border-red-200/85 bg-red-50/45'
};

const CARD_PADDING_STYLES: Record<'none' | 'sm' | 'md', string> = {
  none: '',
  sm: 'p-3 sm:p-3.5',
  md: 'p-4'
};

export function SettingsCard({
  variant = 'default',
  padding = 'md',
  fieldId,
  sectionId,
  className = '',
  children,
  ...rest
}: SettingsCardProps) {
  return (
    <div
      {...rest}
      {...(fieldId ? { 'data-settings-field': fieldId } : {})}
      {...(sectionId ? { 'data-settings-section': sectionId } : {})}
      className={`relative min-w-0 scroll-mt-4 rounded-xl border transition-colors ${CARD_VARIANT_STYLES[variant]} ${CARD_PADDING_STYLES[padding]} ${className}`}
    >
      {children}
    </div>
  );
}

/* ============================================================================
 * 2b. SettingsGroup & SettingsRow — macOS / Linear 极简分组列表原语（无套娃边框）
 * ============================================================================ */

export interface SettingsGroupProps {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  sectionId?: SettingsSectionId | string;
  fieldId?: string;
  className?: string;
  children?: ReactNode;
}

export function SettingsGroup({
  title,
  description,
  actions,
  sectionId,
  fieldId,
  className = '',
  children
}: SettingsGroupProps) {
  return (
    <section
      {...(sectionId ? { 'data-settings-section': sectionId } : {})}
      {...(fieldId ? { 'data-settings-field': fieldId } : {})}
      className={`min-w-0 scroll-mt-4 space-y-2 ${className}`}
    >
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="min-w-0">
            {title && (
              <h3 className="text-[12.5px] font-semibold tracking-[-.01em] text-zinc-700">{title}</h3>
            )}
            {description && (
              <p className="mt-0.5 text-[11.5px] leading-[1.45] text-zinc-500">{description}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </div>
      )}
      <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-200/80 bg-white divide-y divide-zinc-100">
        {children}
      </div>
    </section>
  );
}

export interface SettingsRowProps {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  fieldId?: string;
  className?: string;
  children?: ReactNode;
}

export function SettingsRow({
  title,
  description,
  control,
  fieldId,
  className = '',
  children
}: SettingsRowProps) {
  return (
    <div
      {...(fieldId ? { 'data-settings-field': fieldId } : {})}
      className={`min-w-0 scroll-mt-4 px-4 py-3 ${className}`}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium leading-[1.35] text-zinc-900">{title}</div>
          {description && (
            <p className="mt-0.5 text-[11.5px] leading-[1.45] text-zinc-500">{description}</p>
          )}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children && <div className="mt-2.5 min-w-0">{children}</div>}
    </div>
  );
}

/* ============================================================================
 * 3. SettingsSectionHeader — 统一分区/面板头部（消除嵌入式重复顶栏）
 * ============================================================================ */

export interface SettingsSectionHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: IconProp;
  badge?: ReactNode;
  actions?: ReactNode;
  bordered?: boolean;
  className?: string;
}

export function SettingsSectionHeader({
  title,
  description,
  icon,
  badge,
  actions,
  bordered = false,
  className = ''
}: SettingsSectionHeaderProps) {
  return (
    <div
      className={`flex flex-wrap items-start justify-between gap-2.5 ${bordered ? 'border-b border-zinc-200/75 pb-3' : 'pb-3'} ${className}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {icon && (
            <span className="inline-flex shrink-0 items-center justify-center text-accent" aria-hidden="true">
              {renderIcon(icon, 16)}
            </span>
          )}
          <h4 className="text-[13.5px] font-semibold tracking-[-.01em] text-zinc-900">{title}</h4>
          {badge}
        </div>
        {description && (
          <p className="mt-1 text-[12px] leading-[1.5] text-zinc-500">{description}</p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}

/* ============================================================================
 * 4. SettingsDisclosureSection — 渐进式披露高级折叠区（自动响应深链展开）
 * ============================================================================ */

export interface SettingsDisclosureSectionProps {
  /** 稳定折叠区 ID，供全局搜索与体检项 expandAdvancedGroup 自动展开 */
  groupId: string;
  title: ReactNode;
  description?: ReactNode;
  /** 偏离默认值的已自定义项数；>0 时头部展示徽标 */
  customizedCount?: number;
  /** 自定义计数文案覆写 */
  customizedLabel?: string;
  /** 折叠态下在头部展示的当前生效摘要芯片 */
  summaryChips?: readonly string[];
  icon?: IconProp;
  defaultOpen?: boolean;
  /** 可选受控状态 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 可选额外深链锚点 */
  fieldId?: string;
  className?: string;
  children?: ReactNode;
}

export function SettingsDisclosureSection({
  groupId,
  title,
  description,
  customizedCount = 0,
  customizedLabel,
  summaryChips,
  icon,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  fieldId,
  className = '',
  children
}: SettingsDisclosureSectionProps) {
  const L = useBi();
  const { deepLink } = useSettingsDeepLink();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  // 搜索或体检项深链指向该折叠区时自动展开
  useEffect(() => {
    if (deepLink?.expandAdvancedGroup === groupId) {
      setOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLink?.expandAdvancedGroup, deepLink?.nonce, groupId]);

  const badgeText = customizedLabel ?? L(`已自定义 ${customizedCount} 项`, `${customizedCount} customized`);
  const visibleChips = !isOpen && summaryChips?.length ? summaryChips.filter(Boolean).slice(0, 3) : [];
  const summaryLine = visibleChips.join(' · ');

  return (
    <div
      data-settings-disclosure={groupId}
      data-settings-field={fieldId ?? groupId}
      data-open={isOpen ? 'true' : 'false'}
      className={`relative min-w-0 scroll-mt-4 overflow-hidden rounded-xl border border-zinc-200/75 bg-white transition-colors ${isOpen ? 'border-zinc-200' : 'hover:border-zinc-300/80'} ${className}`}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        data-testid={`settings-disclosure-trigger-${groupId}`}
        onClick={() => setOpen(!isOpen)}
        className="flex min-h-[44px] w-full min-w-0 items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-zinc-50/75 sm:min-h-[40px]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={`shrink-0 text-zinc-400 transition-transform duration-200 ${isOpen ? 'rotate-90 text-zinc-700' : ''}`}
          />
          {icon && (
            <span className="inline-flex shrink-0 text-zinc-400" aria-hidden="true">
              {renderIcon(icon, 14)}
            </span>
          )}
          <span className="truncate text-[13px] font-medium text-zinc-800">{title}</span>
          {customizedCount > 0 && (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-blue-50 px-1.5 py-px text-[10.5px] font-medium tabular-nums text-blue-700">
              {badgeText}
            </span>
          )}
        </div>
        <div className="flex min-w-0 shrink-0 items-center gap-2.5">
          {summaryLine && (
            <span className="hidden max-w-[240px] truncate text-[11.5px] text-zinc-400 sm:inline">
              {summaryLine}
            </span>
          )}
          <span className="shrink-0 whitespace-nowrap text-[11.5px] text-zinc-400">
            {isOpen ? L('收起', 'Hide') : L('展开', 'Show')}
          </span>
        </div>
      </button>

      <Disclosure open={isOpen}>
        <div className="border-t border-zinc-100 bg-white px-4 py-3.5">
          {description && (
            <p className="mb-3 text-[12px] leading-[1.5] text-zinc-500">{description}</p>
          )}
          {children}
        </div>
      </Disclosure>
    </div>
  );
}

/* ============================================================================
 * 5. SettingsPipelineStrip — 极简 3 节点单行链路条（无套娃卡片，谁来收 → 进哪聊 → 谁来回）
 * ============================================================================ */

export type SettingsPipelineRole = 'receive' | 'route' | 'reply';
export type SettingsPipelineStatus = 'ok' | 'warn' | 'blocker' | 'muted';

export interface SettingsPipelineStep {
  id?: string;
  role: SettingsPipelineRole;
  label: string;
  value: string;
  status: SettingsPipelineStatus;
  hint?: string;
  onClick?: () => void;
}

export interface SettingsPipelineStripProps {
  title?: string;
  steps: readonly SettingsPipelineStep[];
  className?: string;
}

const PIPELINE_STATUS_STYLES: Record<SettingsPipelineStatus, { row: string; dot: string; label: string }> = {
  ok: {
    row: 'hover:bg-zinc-100/70',
    dot: 'bg-emerald-500',
    label: 'text-zinc-500'
  },
  warn: {
    row: 'bg-amber-50/45 hover:bg-amber-50/80',
    dot: 'bg-amber-500',
    label: 'text-amber-800'
  },
  blocker: {
    row: 'bg-red-50/45 hover:bg-red-50/80',
    dot: 'bg-red-500',
    label: 'text-red-700'
  },
  muted: {
    row: 'hover:bg-zinc-100/60',
    dot: 'bg-zinc-400',
    label: 'text-zinc-500'
  }
};

export function SettingsPipelineStrip({ steps, className = '' }: SettingsPipelineStripProps) {
  if (steps.length === 0) return null;

  return (
    <div
      data-testid="settings-pipeline-strip"
      className={`min-w-0 overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-50/55 ${className}`}
    >
      {/* 桌面端单条三段无内边框；移动端（<640px）自动纵向紧凑分栏零横向溢出 */}
      <div className="flex flex-col divide-y divide-zinc-200/70 sm:flex-row sm:items-stretch sm:divide-x sm:divide-y-0">
        {steps.map((step, index) => {
          const tone = PIPELINE_STATUS_STYLES[step.status];
          const clickable = typeof step.onClick === 'function';
          const content = (
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`}/>
                <span className={`shrink-0 text-[11px] font-medium ${tone.label}`}>{step.label}</span>
                {index < steps.length - 1 && (
                  <ArrowRight size={11} aria-hidden="true" className="ml-auto hidden shrink-0 text-zinc-300 sm:block"/>
                )}
              </div>
              <div className="mt-0.5 flex items-baseline gap-1.5 min-w-0">
                <span className="truncate text-[12.5px] font-medium text-zinc-900">{step.value}</span>
                {step.hint && (
                  <span className="hidden min-w-0 truncate text-[11px] text-zinc-400 md:inline">· {step.hint}</span>
                )}
              </div>
              {step.hint && (
                <div className="mt-0.5 min-w-0 truncate text-[11px] text-zinc-400 md:hidden">{step.hint}</div>
              )}
            </div>
          );

          const nodeClass = `group flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left transition-colors ${tone.row} ${
            clickable ? 'ui-press min-h-[44px] cursor-pointer sm:min-h-0' : ''
          }`;

          return clickable ? (
            <button
              key={step.id ?? `${step.role}-${index}`}
              type="button"
              data-pipeline-role={step.role}
              onClick={step.onClick}
              className={nodeClass}
            >
              {content}
            </button>
          ) : (
            <div key={step.id ?? `${step.role}-${index}`} data-pipeline-role={step.role} className={nodeClass}>
              {content}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================================
 * 6. SettingsScopeBanner — 全局默认 → 局部覆写继承关系提示条（克制单行）
 * ============================================================================ */

export type SettingsScopeKind = 'inherited' | 'overridden' | 'global';

export interface SettingsScopeBannerProps {
  scope: SettingsScopeKind;
  globalSummary: ReactNode;
  overrideSummary?: ReactNode;
  onResetToGlobal?: () => void;
  resetLabel?: string;
  resetting?: boolean;
  onJumpToGlobal?: () => void;
  jumpLabel?: string;
  className?: string;
}

export function SettingsScopeBanner({
  scope,
  globalSummary,
  overrideSummary,
  onResetToGlobal,
  resetLabel,
  resetting = false,
  onJumpToGlobal,
  jumpLabel,
  className = ''
}: SettingsScopeBannerProps) {
  const L = useBi();

  const containerStyle =
    scope === 'overridden'
      ? 'border-blue-200/75 bg-blue-50/40 text-blue-800'
      : 'border-zinc-200/75 bg-zinc-50/50 text-zinc-600';

  const labelText =
    scope === 'overridden'
      ? L('已局部覆写', 'Overridden')
      : scope === 'global'
        ? L('全局默认', 'Global default')
        : L('沿用全局', 'Inherits global');

  return (
    <div
      data-settings-scope={scope}
      className={`flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-[12px] leading-[1.45] ${containerStyle} ${className}`}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-zinc-700">
          <Layers size={13} className="shrink-0 text-zinc-400" aria-hidden="true"/>
          <span>{labelText}</span>
        </span>
        <span className="min-w-0 break-words text-zinc-500">
          {scope === 'overridden' && overrideSummary ? overrideSummary : globalSummary}
        </span>
      </div>

      {(onJumpToGlobal || (scope === 'overridden' && onResetToGlobal)) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {onJumpToGlobal && (
            <button
              type="button"
              onClick={onJumpToGlobal}
              className="ui-press inline-flex min-h-[34px] items-center gap-0.5 text-[12px] font-medium text-zinc-600 hover:text-zinc-900 sm:min-h-[24px]"
            >
              <span>{jumpLabel ?? L('查看全局', 'View global')}</span>
              <ChevronRight size={13}/>
            </button>
          )}
          {scope === 'overridden' && onResetToGlobal && (
            <button
              type="button"
              disabled={resetting}
              onClick={onResetToGlobal}
              className="ui-press inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 text-[11.5px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 sm:min-h-[26px]"
            >
              {resetting ? <Spinner size={11}/> : <RotateCcw size={12}/>}
              <span>{resetLabel ?? L('恢复沿用全局', 'Reset to global')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 7. SettingsDirtyBar — 统一粘底未保存操作条（带显式置灰原因与修复跳转）
 * ============================================================================ */

export interface SettingsDirtyBarProps {
  dirty: boolean;
  saving?: boolean;
  saveDisabled?: boolean;
  /** 保存按钮禁用时的显式原因，杜绝静默置灰 */
  disabledReason?: string;
  /** 修复禁用原因的快捷跳转按钮（如「去第 2 步查看错误」） */
  disabledAction?: {
    label: string;
    onClick: () => void;
  };
  /** 保存成功后的短暂确认反馈 */
  savedMessage?: string;
  /** 保存失败错误文案 */
  errorMessage?: string;
  /** 自定义提示文案（默认「有未保存的改动」） */
  summary?: string;
  saveLabel?: string;
  discardLabel?: string;
  extraActions?: ReactNode;
  /** 存在校验失败时，点击保存按钮自动触发定位（切 Tab / 滚动 / 高亮 / 聚焦），不再哑巴置灰 */
  onInvalidSave?: () => void;
  onSave: () => void;
  onDiscard?: () => void;
  sticky?: boolean;
  className?: string;
}

export function SettingsDirtyBar({
  dirty,
  saving = false,
  saveDisabled = false,
  disabledReason,
  disabledAction,
  savedMessage,
  errorMessage,
  summary,
  saveLabel,
  discardLabel,
  extraActions,
  onInvalidSave,
  onSave,
  onDiscard,
  sticky = true,
  className = ''
}: SettingsDirtyBarProps) {
  const L = useBi();

  if (!dirty && !saving && !savedMessage && !errorMessage) {
    return null;
  }

  // 无未保存改动时，仅展示轻量的保存成功/失败状态条
  if (!dirty && !saving) {
    if (errorMessage) {
      return (
        <div
          role="alert"
          data-testid="settings-dirty-bar-error"
          className={`flex min-w-0 items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[12px] font-medium text-red-700 ${className}`}
        >
          <AlertCircle size={14} className="shrink-0"/>
          <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
        </div>
      );
    }
    return (
      <div
        role="status"
        data-testid="settings-dirty-bar-saved"
        className={`ui-status-banner-in flex min-w-0 items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-[12px] font-medium text-emerald-700 ${className}`}
      >
        <Check size={14} className="shrink-0"/>
        <span className="min-w-0 flex-1 break-words">{savedMessage}</span>
      </div>
    );
  }

  const showReason = saveDisabled && Boolean(disabledReason);
  const canClickToLocate = saveDisabled && Boolean(onInvalidSave);

  return (
    <div
      data-testid="settings-dirty-bar"
      className={`${sticky ? 'sticky bottom-0 z-20' : ''} min-w-0 rounded-xl border border-zinc-200/90 bg-white/95 px-3.5 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] shadow-[0_-4px_20px_rgba(0,0,0,.06)] backdrop-blur-sm sm:px-4 sm:pb-2.5 ${className}`}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-zinc-900">
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-amber-500"/>
            <span className="truncate">{summary ?? L('有未保存的改动', 'Unsaved changes')}</span>
          </div>

          {showReason && (
            <div
              role="alert"
              data-testid="settings-dirty-bar-disabled-reason"
              className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-[1.45] text-amber-800"
            >
              <span className="inline-flex items-center gap-1">
                <AlertTriangle size={12} className="shrink-0 text-amber-600"/>
                <span>{disabledReason}</span>
              </span>
              {disabledAction && (
                <button
                  type="button"
                  onClick={disabledAction.onClick}
                  className="inline-flex items-center gap-0.5 font-semibold text-accent underline-offset-2 hover:underline"
                >
                  <span>{disabledAction.label}</span>
                  <ChevronRight size={12}/>
                </button>
              )}
            </div>
          )}

          {errorMessage && !showReason && (
            <div role="alert" className="mt-1 flex items-center gap-1.5 text-[11.5px] text-red-700">
              <AlertCircle size={12} className="shrink-0"/>
              <span className="min-w-0 break-words">{errorMessage}</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {extraActions}
          {onDiscard && (
            <button
              type="button"
              data-testid="settings-dirty-bar-discard"
              disabled={saving}
              onClick={onDiscard}
              className="ui-press inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px] sm:flex-initial sm:rounded-lg sm:text-[12.5px]"
            >
              {discardLabel ?? L('放弃改动', 'Discard')}
            </button>
          )}
          <button
            type="button"
            data-testid="settings-dirty-bar-save"
            disabled={saving || (saveDisabled && !canClickToLocate)}
            aria-disabled={saving || (saveDisabled && !canClickToLocate) || undefined}
            onClick={() => {
              if (saveDisabled) {
                onInvalidSave?.();
                return;
              }
              onSave();
            }}
            className="ui-press inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[34px] sm:flex-initial sm:rounded-lg sm:text-[12.5px]"
          >
            {saving ? <Spinner size={13}/> : <Save size={13}/>}
            <span>{saveLabel ?? L('保存更改', 'Save changes')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 8. SettingsEmptyOrErrorCard — 统一空态 / 加载失败 / 错误恢复卡片
 * ============================================================================ */

export interface SettingsEmptyOrErrorCardProps {
  kind?: 'empty' | 'error' | 'warning';
  title: ReactNode;
  description?: ReactNode;
  icon?: IconProp;
  actionLabel?: string;
  onAction?: () => void;
  actionBusy?: boolean;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  technicalDetails?: string;
  compact?: boolean;
  className?: string;
}

export function SettingsEmptyOrErrorCard({
  kind = 'empty',
  title,
  description,
  icon,
  actionLabel,
  onAction,
  actionBusy = false,
  secondaryActionLabel,
  onSecondaryAction,
  technicalDetails,
  compact = false,
  className = ''
}: SettingsEmptyOrErrorCardProps) {
  const L = useBi();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const shellStyle =
    kind === 'error'
      ? 'border-red-200/90 bg-red-50/55'
      : kind === 'warning'
        ? 'border-amber-200/90 bg-amber-50/55'
        : 'border-dashed border-zinc-200 bg-zinc-50/60';

  const iconWrapStyle =
    kind === 'error'
      ? 'border-red-200 bg-white text-red-600'
      : kind === 'warning'
        ? 'border-amber-200 bg-white text-amber-600'
        : 'border-zinc-200/80 bg-white text-zinc-500';

  const defaultIcon =
    kind === 'error' ? AlertCircle : kind === 'warning' ? AlertTriangle : Inbox;

  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      className={`min-w-0 rounded-xl border ${shellStyle} ${compact ? 'p-3.5' : 'p-5'} ${className}`}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl border ${iconWrapStyle}`}>
            {renderIcon(icon ?? defaultIcon, 16)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-zinc-900">{title}</div>
            {description && (
              <p className="mt-1 text-[12px] leading-[1.55] text-zinc-600">{description}</p>
            )}
          </div>
        </div>

        {(onAction || onSecondaryAction) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pl-2">
            {onSecondaryAction && secondaryActionLabel && (
              <button
                type="button"
                onClick={onSecondaryAction}
                className="ui-press inline-flex min-h-[44px] items-center justify-center rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[32px] sm:rounded-lg sm:text-[12px]"
              >
                {secondaryActionLabel}
              </button>
            )}
            {onAction && actionLabel && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={onAction}
                className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50 sm:min-h-[32px] sm:rounded-lg sm:text-[12px]"
              >
                {actionBusy && <Spinner size={12}/>}
                <span>{actionLabel}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {technicalDetails && (
        <div className="mt-3 border-t border-zinc-200/70 pt-2">
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(prev => !prev)}
            className="inline-flex items-center gap-1 text-[11.5px] font-medium text-zinc-500 hover:text-zinc-800"
          >
            <ChevronRight
              size={12}
              className={`transition-transform duration-150 ${detailsOpen ? 'rotate-90' : ''}`}
            />
            <span>{detailsOpen ? L('收起技术详情', 'Hide technical details') : L('查看技术详情', 'Show technical details')}</span>
          </button>
          <Disclosure open={detailsOpen}>
            <pre className="mt-2 max-h-40 overflow-auto rounded-lg border border-zinc-200/80 bg-white p-2.5 font-mono text-[11px] leading-[1.45] text-zinc-600">
              {technicalDetails}
            </pre>
          </Disclosure>
        </div>
      )}
    </div>
  );
}
