import { KeyboardEvent, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Input } from 'antd';
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  Search,
  Users,
  X
} from 'lucide-react';
import {
  classifyLarkAllowlistEntry,
  formatLarkAllowlistInvalidReason,
  normalizeLarkAllowlistEntryKey,
  parseLarkAllowlistInput,
  validateLarkAllowlistEntries,
  type LarkAllowlistTarget
} from '@agent-dock/agent-dock-shared';
import {
  api,
  type LarkAllowedUser,
  type LarkAllowlistValidateEntry,
  type LarkAllowlistValidateResult,
  type LarkVisibleMemberSearchResult
} from './api';
import { Disclosure } from './Disclosure';
import { useBi, useLocale } from './i18n';
import {
  abbreviateLarkOpenId,
  applyAllowlistMemberSelection,
  applyAllowlistValidationBindings,
  pruneAllowlistBindings
} from './lark-allowlist-form';
import { Spinner } from './Loaders';
import { InlineFieldError, RequiredMark, SettingsStatusPill } from './settings/SettingsPrimitives';

export interface LarkAllowlistEditorProps {
  fieldTestId: string;
  label: string;
  required?: boolean;
  optionalHint?: string;
  placeholder: string;
  helperText: string;
  target: LarkAllowlistTarget;
  /** 已保存的机器人 App ID；有值时才展示「选群成员」与「校验名单」。 */
  botAppId?: string;
  entries: string[];
  boundByEntry: Record<string, LarkAllowedUser>;
  onChange: (nextEntries: string[], nextBoundByEntry: Record<string, LarkAllowedUser>) => void;
  /** 外部必填错误（例如已启用限制且列表为空并点击了保存）。 */
  requiredError?: string;
  /** 可选：位于输入框上方的兼容/迁移提示。 */
  banner?: ReactNode;
}

export function LarkAllowlistEditor({
  fieldTestId,
  label,
  required = false,
  optionalHint,
  placeholder,
  helperText,
  target,
  botAppId,
  entries,
  boundByEntry,
  onChange,
  requiredError,
  banner
}: LarkAllowlistEditorProps) {
  const L = useBi();
  const locale = useLocale();
  const [draft, setDraft] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerKeyword, setPickerKeyword] = useState('');
  const [pickerResult, setPickerResult] = useState<LarkVisibleMemberSearchResult | null>(null);
  const [validationResult, setValidationResult] = useState<LarkAllowlistValidateResult | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 切换机器人时重置在线校验与选人面板状态，防止跨机器人残留
  useEffect(() => {
    setValidationResult(null);
    setPickerResult(null);
    setPickerOpen(false);
    setPickerKeyword('');
    setDraft('');
  }, [botAppId]);

  const summary = useMemo(
    () => validateLarkAllowlistEntries(entries, { locale, target }),
    [entries, locale, target]
  );

  // 正在输入但尚未按回车时的即时格式检查（如正在输入包含 @ 的邮箱）
  const liveDraftError = useMemo(() => {
    const trimmed = draft.trim();
    if (!trimmed) return undefined;
    const classified = classifyLarkAllowlistEntry(trimmed);
    if (classified.kind !== 'invalid') return undefined;
    // 用户刚敲出 `ou_` 准备继续粘贴完整 open_id 时不急着打断，仅拦截明显误填（@ / 错误前缀 / 空格）
    if (classified.invalidReason === 'invalid_open_id' && /^ou_$/i.test(trimmed)) return undefined;
    return formatLarkAllowlistInvalidReason(trimmed, classified.invalidReason ?? 'empty', locale, target);
  }, [draft, locale, target]);

  const validationByKey = useMemo(() => {
    const map = new Map<string, LarkAllowlistValidateEntry>();
    if (validationResult?.ok) {
      for (const item of validationResult.entries) {
        map.set(normalizeLarkAllowlistEntryKey(item.input), item);
      }
    }
    return map;
  }, [validationResult]);

  const boundOpenIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      const bound = boundByEntry[entry];
      if (bound?.openId) set.add(bound.openId);
      const classified = classifyLarkAllowlistEntry(entry);
      if (classified.kind === 'open_id') set.add(classified.normalized);
    }
    return set;
  }, [entries, boundByEntry]);

  const commitDraft = (raw = draft) => {
    const additions = parseLarkAllowlistInput(raw);
    if (additions.length) {
      const existingKeys = new Set(entries.map(normalizeLarkAllowlistEntryKey));
      const merged = [...entries];
      for (const item of additions) {
        const key = normalizeLarkAllowlistEntryKey(item);
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          merged.push(item);
        }
      }
      onChange(merged, pruneAllowlistBindings(merged, boundByEntry));
      setValidationResult(null);
    }
    setDraft('');
  };

  const removeEntry = (entryToRemove: string) => {
    const nextEntries = entries.filter(item => item !== entryToRemove);
    onChange(nextEntries, pruneAllowlistBindings(nextEntries, boundByEntry));
    if (validationResult?.ok) {
      setValidationResult({
        ...validationResult,
        entries: validationResult.entries.filter(
          item => normalizeLarkAllowlistEntryKey(item.input) !== normalizeLarkAllowlistEntryKey(entryToRemove)
        )
      });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      commitDraft();
    } else if (event.key === 'Backspace' && !draft && entries.length) {
      removeEntry(entries[entries.length - 1]!);
    }
  };

  const validateMutation = useMutation({
    mutationFn: (targetEntries: string[]) => api.larkAllowlistValidate({
      appId: botAppId!,
      entries: targetEntries,
      memberType: target
    }),
    onSuccess: (result, submittedEntries) => {
      setValidationResult(result);
      if (result.ok) {
        const nextBound = applyAllowlistValidationBindings({
          entries: submittedEntries,
          boundByEntry,
          results: result.entries
        });
        const boundChanged = Object.keys(nextBound).length !== Object.keys(boundByEntry).length
          || Object.entries(nextBound).some(([k, v]) => boundByEntry[k]?.openId !== v.openId || boundByEntry[k]?.name !== v.name);
        if (boundChanged) {
          onChange(submittedEntries, nextBound);
        }
      }
    }
  });

  const loadMembersMutation = useMutation({
    mutationFn: () => api.larkVisibleMembers(botAppId!, { memberType: target }),
    onSuccess: result => setPickerResult(result)
  });

  const handleTogglePicker = () => {
    const nextOpen = !pickerOpen;
    setPickerOpen(nextOpen);
    if (nextOpen && botAppId && !pickerResult && !loadMembersMutation.isPending) {
      loadMembersMutation.mutate();
    }
  };

  const handleValidateClick = () => {
    if (!botAppId) return;
    const additions = parseLarkAllowlistInput(draft);
    let targetEntries = entries;
    if (additions.length) {
      const existingKeys = new Set(entries.map(normalizeLarkAllowlistEntryKey));
      targetEntries = [...entries];
      for (const item of additions) {
        const key = normalizeLarkAllowlistEntryKey(item);
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          targetEntries.push(item);
        }
      }
      onChange(targetEntries, pruneAllowlistBindings(targetEntries, boundByEntry));
      setDraft('');
    }
    if (!targetEntries.length) return;
    validateMutation.mutate(targetEntries);
  };

  const handlePickMember = (member: LarkAllowedUser, replaceEntry?: string) => {
    const next = applyAllowlistMemberSelection({
      entries,
      boundByEntry,
      member,
      replaceEntry
    });
    onChange(next.entries, next.boundByEntry);
    if (replaceEntry && validationResult?.ok) {
      setValidationResult({
        ...validationResult,
        entries: validationResult.entries.map(item =>
          normalizeLarkAllowlistEntryKey(item.input) === normalizeLarkAllowlistEntryKey(replaceEntry)
            ? { input: member.openId, status: 'direct_open_id', user: member }
            : item
        )
      });
    }
  };

  const filteredPickerUsers = useMemo(() => {
    const users = pickerResult?.users ?? [];
    const kw = pickerKeyword.trim().toLowerCase();
    if (!kw) return users;
    return users.filter(user =>
      user.name.toLowerCase().includes(kw)
      || user.openId.toLowerCase().includes(kw)
      || user.chatNames.some(chatName => chatName.toLowerCase().includes(kw))
    );
  }, [pickerResult, pickerKeyword]);

  const primaryFormatError = summary.invalid.length > 0
    ? (summary.invalid.length === 1
      ? summary.invalid[0]!.message
      : L(
          `${summary.invalid[0]!.message}（共 ${summary.invalid.length} 项格式无效）`,
          `${summary.invalid[0]!.message} (${summary.invalid.length} invalid entries)`
        ))
    : liveDraftError;

  const hasErrorBorder = Boolean(primaryFormatError || requiredError);

  // 未执行在线校验时，才展示本地「疑似邮箱前缀」的非阻塞提醒，避免信息重复堆叠
  const unvalidatedPrefixWarnings = useMemo(() => {
    if (validationResult?.ok) return [];
    return summary.warnings;
  }, [summary.warnings, validationResult]);

  const validationIssues = useMemo(() => {
    if (!validationResult?.ok) return [];
    return validationResult.entries.filter(
      item => item.status === 'not_found' || item.status === 'ambiguous' || item.status === 'invalid'
    );
  }, [validationResult]);

  const validationErrorMessage = validateMutation.error
    ? (validateMutation.error instanceof Error ? validateMutation.error.message : String(validateMutation.error))
    : (validationResult && !validationResult.ok ? validationResult.error : undefined);

  const pickerErrorMessage = loadMembersMutation.error
    ? (loadMembersMutation.error instanceof Error ? loadMembersMutation.error.message : String(loadMembersMutation.error))
    : pickerResult?.error;

  const isBotTarget = target === 'bot';

  return (
    <div data-testid={fieldTestId}>
      {banner}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-[12px] font-medium text-zinc-700">
          <span>{label}</span>
          {required && <RequiredMark />}
          {optionalHint && <span className="ml-1 font-normal text-zinc-400">{optionalHint}</span>}
        </div>
        {botAppId && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid={`${fieldTestId}-pick-btn`}
              onClick={handleTogglePicker}
              className={`ui-press inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition-colors ${
                pickerOpen
                  ? 'border-zinc-400 bg-zinc-100 text-zinc-900'
                  : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              {isBotTarget ? <Bot size={12} className="shrink-0"/> : <Users size={12} className="shrink-0"/>}
              <span>{isBotTarget ? L('选群机器人', 'Pick bots') : L('选群成员', 'Pick members')}</span>
            </button>
            {(entries.length > 0 || draft.trim().length > 0) && (
              <button
                type="button"
                data-testid={`${fieldTestId}-validate-btn`}
                disabled={validateMutation.isPending}
                onClick={handleValidateClick}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {validateMutation.isPending
                  ? <Spinner size={11}/>
                  : <CheckCircle2 size={12} className="shrink-0 text-emerald-600"/>}
                <span>{validateMutation.isPending ? L('校验中…', 'Checking…') : L('校验名单', 'Validate')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <div
        role="group"
        aria-label={label}
        onClick={() => inputRef.current?.focus()}
        className={`mt-2 flex min-h-12 cursor-text flex-wrap items-center gap-1.5 rounded-xl border p-2 transition-colors sm:min-h-11 sm:rounded-lg ${
          hasErrorBorder
            ? 'border-red-400 bg-red-50/25 focus-within:border-red-500 focus-within:bg-white'
            : 'border-zinc-300 bg-zinc-50/70 ui-field-within focus-within:bg-white'
        }`}
      >
        {entries.map(item => {
          const classified = classifyLarkAllowlistEntry(item);
          const bound = boundByEntry[item];
          const validated = validationByKey.get(normalizeLarkAllowlistEntryKey(item));
          const isInvalid = classified.kind === 'invalid' || validated?.status === 'invalid';
          const isDirectOpenId = classified.kind === 'open_id';
          const isBound = Boolean(bound?.openId) || isDirectOpenId;
          const isValidatedIssue = validated?.status === 'not_found' || validated?.status === 'ambiguous';
          const isPrefixWarning = !isInvalid && !isBound && !validated && classified.warningReason === 'looks_like_email_prefix';
          const isValidatedOk = validated?.status === 'matched' || validated?.status === 'direct_open_id';

          const displayName = bound && bound.name !== bound.openId
            ? bound.name
            : (isDirectOpenId ? abbreviateLarkOpenId(item) : item);
          const showOpenIdSub = Boolean(bound && bound.name !== bound.openId && item === bound.openId);
          const tooltipTitle = isInvalid
            ? formatLarkAllowlistInvalidReason(item, classified.invalidReason ?? 'empty', locale, target)
            : bound
              ? `${bound.name} (${bound.openId})`
              : item;

          const chipClass = isInvalid
            ? 'border-red-300 bg-red-50 text-red-700'
            : isValidatedIssue || isPrefixWarning
              ? 'border-amber-300 bg-amber-50/80 text-amber-900'
              : isValidatedOk
                ? 'border-emerald-200 bg-emerald-50/60 text-zinc-800'
                : 'border-zinc-200 bg-white text-zinc-700';

          return (
            <span
              key={item}
              title={tooltipTitle}
              data-testid={`${fieldTestId}-tag`}
              data-entry-kind={isInvalid ? 'invalid' : isBound ? 'open_id' : 'name'}
              className={`flex min-h-[34px] max-w-full items-center gap-1 rounded-lg border pl-2.5 pr-1 text-[13px] font-medium shadow-[0_1px_1px_rgba(24,24,27,.04)] sm:min-h-0 sm:h-7 sm:rounded-md sm:pl-2 sm:text-[12px] ${chipClass}`}
            >
              {isInvalid && <AlertCircle size={12} className="shrink-0 text-red-600"/>}
              {!isInvalid && (isValidatedIssue || isPrefixWarning) && <AlertTriangle size={11} className="shrink-0 text-amber-600"/>}
              {!isInvalid && !isValidatedIssue && isValidatedOk && <Check size={11} className="shrink-0 text-emerald-600"/>}
              {!isInvalid && isBound && (
                <span className="shrink-0 rounded border border-blue-200/80 bg-blue-50 px-1 py-px font-mono text-[10px] font-semibold leading-3.5 text-blue-700">
                  ID
                </span>
              )}
              <span className={`min-w-0 truncate ${isDirectOpenId && (!bound?.name?.trim() || bound.name === bound.openId) ? 'font-mono text-[11.5px]' : ''}`}>
                {displayName}
              </span>
              {showOpenIdSub && (
                <span className="hidden shrink-0 font-mono text-[10.5px] font-normal text-zinc-400 sm:inline">
                  {abbreviateLarkOpenId(bound!.openId)}
                </span>
              )}
              <button
                type="button"
                aria-label={L(`移除 ${item}`, `Remove ${item}`)}
                onPointerDown={event => event.preventDefault()}
                onClick={event => {
                  event.stopPropagation();
                  removeEntry(item);
                }}
                className="ml-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 sm:h-5 sm:w-5 sm:rounded"
              >
                <X size={12} className="sm:h-[11px] sm:w-[11px]"/>
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          data-testid={`${fieldTestId}-input`}
          aria-label={label}
          aria-invalid={hasErrorBorder ? 'true' : undefined}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => commitDraft()}
          onPaste={event => {
            const text = event.clipboardData.getData('text');
            if (/[\n,，]/.test(text)) {
              event.preventDefault();
              commitDraft(`${draft}\n${text}`);
            }
          }}
          placeholder={entries.length ? L('继续添加姓名或 ou_ ID…', 'Add name or ou_ ID…') : placeholder}
          className="min-h-[36px] min-w-36 flex-[1_0_9rem] border-0 bg-transparent px-1 text-[16px] text-zinc-800 outline-none placeholder:text-zinc-400 sm:min-h-0 sm:h-7 sm:text-[12px]"
        />
      </div>

      {primaryFormatError && (
        <InlineFieldError testId={`${fieldTestId}-format-error`} message={primaryFormatError}/>
      )}
      {!primaryFormatError && requiredError && (
        <InlineFieldError testId={`${fieldTestId}-required-error`} message={requiredError}/>
      )}

      {!primaryFormatError && unvalidatedPrefixWarnings.length > 0 && (
        <div
          data-testid={`${fieldTestId}-prefix-warning`}
          className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-4 text-amber-700"
        >
          <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-600"/>
          <span className="min-w-0 break-words">{unvalidatedPrefixWarnings[0]!.message}</span>
        </div>
      )}

      {/* 按需展开的「选群成员 / 选群机器人」面板 */}
      {botAppId && (
        <Disclosure open={pickerOpen}>
          <div
            data-testid={`${fieldTestId}-picker`}
            className="mt-2 rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5"
          >
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <Input
                  size="small"
                  prefix={<Search size={12} className="text-zinc-400"/>}
                  allowClear
                  value={pickerKeyword}
                  onChange={event => setPickerKeyword(event.target.value)}
                  placeholder={isBotTarget ? L('搜索群内机器人名称、群名或 ID', 'Filter bots by name, group, or ID') : L('搜索群成员姓名、群名或 ou_ ID', 'Filter members by name, group, or ou_ ID')}
                />
              </div>
              <button
                type="button"
                aria-label={L('刷新成员列表', 'Refresh member list')}
                disabled={loadMembersMutation.isPending}
                onClick={() => loadMembersMutation.mutate()}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-50 hover:text-zinc-800 disabled:opacity-50"
              >
                <RefreshCw size={12} className={loadMembersMutation.isPending ? 'animate-spin' : ''}/>
              </button>
              <button
                type="button"
                aria-label={L('收起成员选择', 'Close member picker')}
                onClick={() => setPickerOpen(false)}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
              >
                <X size={13}/>
              </button>
            </div>

            {loadMembersMutation.isPending && !pickerResult ? (
              <div className="flex items-center gap-1.5 py-4 text-[12px] text-zinc-500">
                <Spinner size={12}/>
                <span>{L('正在读取机器人所在群成员…', 'Loading visible group members…')}</span>
              </div>
            ) : pickerErrorMessage ? (
              <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11.5px] leading-5 text-amber-900">
                <div>
                  {pickerResult?.isPermissionError
                    ? L('缺少读取飞书群成员权限，暂时无法拉取成员列表。', 'Missing Lark group-member permission; cannot load member list.')
                    : pickerErrorMessage}
                </div>
                {pickerResult?.isPermissionError && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-amber-800">
                    <span>{L('缺少读取群成员权限时，仍可直接在上方输入 ou_ 开头 ID。', 'Without group-member scope, you can still enter ou_ IDs directly above.')}</span>
                    {pickerResult.permissionUrl && (
                      <a
                        href={pickerResult.permissionUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-0.5 font-medium text-blue-700 hover:underline"
                      >
                        {L('前往配置权限', 'Open permissions')}
                        <ExternalLink size={11}/>
                      </a>
                    )}
                  </div>
                )}
              </div>
            ) : filteredPickerUsers.length === 0 ? (
              <div className="py-3 text-[12px] leading-5 text-zinc-500">
                {pickerResult?.scannedChats === 0
                  ? L('机器人暂未加入任何群聊。请先拉入群，或直接在上方输入 ou_ 开头 ID。', 'This bot is not in any groups yet. Add it to a group or enter an ou_ ID directly.')
                  : L('未找到匹配的群成员，可直接输入 ou_ 开头 ID。', 'No matching group members found. You can enter an ou_ ID directly.')}
              </div>
            ) : (
              <div className="mt-2 max-h-48 divide-y divide-zinc-200/70 overflow-y-auto rounded-md border border-zinc-200/80 bg-white">
                {filteredPickerUsers.map(member => {
                  const selected = boundOpenIdSet.has(member.openId);
                  return (
                    <button
                      key={member.openId}
                      type="button"
                      onClick={() => handlePickMember({ openId: member.openId, name: member.name })}
                      className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors ${
                        selected ? 'bg-emerald-50/60' : 'hover:bg-zinc-50'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium text-zinc-800">{member.name}</span>
                          <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">
                            {abbreviateLarkOpenId(member.openId)}
                          </span>
                        </div>
                        {member.chatNames.length > 0 && (
                          <div className="truncate text-[11px] text-zinc-400">
                            {member.chatNames.slice(0, 3).join(L('、', ', '))}
                            {member.chatNames.length > 3 ? L(` 等 ${member.chatNames.length} 个群`, ` +${member.chatNames.length - 3}`) : ''}
                          </div>
                        )}
                      </div>
                      <span className={`inline-flex shrink-0 items-center gap-1 text-[11px] font-medium ${
                        selected ? 'text-emerald-700' : 'text-zinc-500'
                      }`}>
                        {selected ? (
                          <>
                            <Check size={12}/>
                            {L('已添加', 'Added')}
                          </>
                        ) : (
                          L('添加', 'Add')
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </Disclosure>
      )}

      {/* 在线预检结果区（按需展示，重名可一键选择候选消歧） */}
      {(validationResult || validationErrorMessage) && (
        <div
          data-testid={`${fieldTestId}-validation-result`}
          className="mt-2 rounded-lg border border-zinc-200/90 bg-zinc-50/70 px-3 py-2 text-[12px]"
        >
          {validationErrorMessage ? (
            <div className="flex items-start justify-between gap-2 text-red-700">
              <div className="min-w-0 space-y-1">
                <div className="flex items-start gap-1.5 font-medium">
                  <AlertCircle size={13} className="mt-0.5 shrink-0"/>
                  <span className="min-w-0 break-words">
                    {validationResult && !validationResult.ok && validationResult.isPermissionError
                      ? L('缺少读取群成员权限，暂时无法按姓名校验。', 'Missing group-member permission; cannot validate display names.')
                      : validationErrorMessage}
                  </span>
                </div>
                {validationResult && !validationResult.ok && validationResult.isPermissionError && (
                  <div className="flex flex-wrap items-center gap-2 pl-4 text-[11.5px] text-zinc-600">
                    <span>{L('直填 ou_ 开头 ID 无需该权限即可生效。', 'Direct ou_ IDs work without this permission.')}</span>
                    {validationResult.permissionUrl && (
                      <a
                        href={validationResult.permissionUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-0.5 font-medium text-blue-700 hover:underline"
                      >
                        {L('前往开通权限', 'Open permissions')}
                        <ExternalLink size={11}/>
                      </a>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label={L('关闭校验结果', 'Dismiss validation result')}
                onClick={() => {
                  setValidationResult(null);
                  validateMutation.reset();
                }}
                className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
              >
                <X size={12}/>
              </button>
            </div>
          ) : validationResult?.ok ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <SettingsStatusPill tone={validationIssues.length === 0 ? 'ok' : 'warn'} size="xs">
                    {validationIssues.length === 0
                      ? L('全部校验通过', 'All entries valid')
                      : L(`${validationIssues.length} 项待处理`, `${validationIssues.length} issue(s)`)}
                  </SettingsStatusPill>
                  {validationResult.scannedChats > 0 && (
                    <span className="text-[11.5px] text-zinc-500">
                      {L(
                        `已扫描 ${validationResult.scannedChats} 个群 · ${validationResult.scannedMembers} 位成员`,
                        `Scanned ${validationResult.scannedChats} group(s) · ${validationResult.scannedMembers} member(s)`
                      )}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={L('关闭校验结果', 'Dismiss validation result')}
                  onClick={() => setValidationResult(null)}
                  className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
                >
                  <X size={12}/>
                </button>
              </div>

              {validationIssues.length > 0 && (
                <div className="divide-y divide-zinc-200/70 border-t border-zinc-200/70 pt-1">
                  {validationIssues.map(issue => (
                    <div key={`${issue.status}:${issue.input}`} className="py-1.5 first:pt-1 last:pb-0">
                      {issue.status === 'ambiguous' && issue.candidates?.length ? (
                        <div className="space-y-1.5">
                          <div className="flex items-start gap-1.5 text-[11.5px] text-amber-800">
                            <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-600"/>
                            <span>
                              {L(
                                `「${issue.input}」匹配到 ${issue.candidates.length} 位同名成员，点击选择以绑定具体 ID：`,
                                `"${issue.input}" matched ${issue.candidates.length} people. Pick the right one to bind its ID:`
                              )}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5 pl-4">
                            {issue.candidates.map(candidate => (
                              <button
                                key={candidate.openId}
                                type="button"
                                onClick={() => handlePickMember({ openId: candidate.openId, name: candidate.name }, issue.input)}
                                className="ui-press inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11.5px] text-zinc-700 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-800"
                              >
                                <span className="truncate font-medium">{candidate.name}</span>
                                {candidate.chatNames.length > 0 && (
                                  <span className="truncate text-zinc-400">· {candidate.chatNames[0]}</span>
                                )}
                                <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">
                                  {abbreviateLarkOpenId(candidate.openId)}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-2 text-[11.5px] text-amber-800">
                          <div className="flex min-w-0 items-start gap-1.5">
                            <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-600"/>
                            <span className="min-w-0 break-words">
                              <strong className="font-medium">{issue.input}</strong>
                              {' — '}
                              {issue.status === 'not_found'
                                ? (validationResult.scannedChats === 0
                                    ? L('机器人尚未加入任何群，请拉入群或改填 ou_ 开头 ID', 'Bot is not in any groups yet; add it to a group or use an ou_ ID')
                                    : L(
                                        `未在 ${validationResult.scannedChats} 个群中找到该显示名（非权限问题），请核对或改填 ou_ ID`,
                                        `Not found in ${validationResult.scannedChats} scanned group(s) (not a permission error). Verify the display name or use an ou_ ID`
                                      ))
                                : formatLarkAllowlistInvalidReason(
                                    issue.input,
                                    classifyLarkAllowlistEntry(issue.input).invalidReason ?? 'empty',
                                    locale,
                                    target
                                  )}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeEntry(issue.input)}
                            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-800"
                          >
                            {L('移除', 'Remove')}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {validationResult.truncatedChats.length > 0 && (
                <p className="border-t border-zinc-200/70 pt-1.5 text-[11px] leading-4 text-zinc-500">
                  {L(
                    `部分大群成员列表受飞书策略限制未完整返回（${validationResult.truncatedChats.slice(0, 2).join('、')}），如有遗漏建议直接填 ou_ ID。`,
                    `Some large groups were truncated by Lark limits (${validationResult.truncatedChats.slice(0, 2).join(', ')}). Use direct ou_ IDs for missing members.`
                  )}
                </p>
              )}
            </div>
          ) : null}
        </div>
      )}

      <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">{helperText}</p>
    </div>
  );
}
