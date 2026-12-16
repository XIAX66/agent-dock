import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Code2, Eye, EyeOff, Globe, KeyRound, List, Lock, Plus, Trash2 } from 'lucide-react';
import {
  createEnvEntry,
  formatDotenvText,
  isSensitiveAgentEnvKey,
  parseDotenvText,
  validateEnvEntries,
  type DotenvParseError,
  type EnvEntryDraft
} from './agent-config-form';
import { useBi } from './i18n';
import { HoverTooltip } from './HoverTooltip';

export interface AgentEnvEditorProps {
  entries: EnvEntryDraft[];
  defaultEnv?: Record<string, string>;
  showValidation?: boolean;
  resetKey: string;
  onChange(entries: EnvEntryDraft[]): void;
  onDotenvErrorsChange?(errors: DotenvParseError[]): void;
}

const PROXY_PRESET_ENTRIES: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'HTTP_PROXY', value: '' },
  { key: 'HTTPS_PROXY', value: '' },
  { key: 'NO_PROXY', value: 'localhost,127.0.0.1' }
];

export function AgentEnvEditor({
  entries,
  defaultEnv,
  showValidation = false,
  resetKey,
  onChange,
  onDotenvErrorsChange
}: AgentEnvEditorProps) {
  const L = useBi();
  const [mode, setMode] = useState<'kv' | 'dotenv'>('kv');
  const [dotenvText, setDotenvText] = useState('');
  const [dotenvErrors, setDotenvErrors] = useState<DotenvParseError[]>([]);
  const [dotenvSecretsUnlocked, setDotenvSecretsUnlocked] = useState(false);
  const [revealedUids, setRevealedUids] = useState<Record<string, boolean>>({});
  const [revealedDefaultKeys, setRevealedDefaultKeys] = useState<Record<string, boolean>>({});

  // 切换 Agent 或保存回填后重置显隐与 .env 编辑缓冲，避免串号或残留报错。
  useEffect(() => {
    setMode('kv');
    setDotenvText('');
    setDotenvErrors([]);
    setDotenvSecretsUnlocked(false);
    setRevealedUids({});
    setRevealedDefaultKeys({});
    onDotenvErrorsChange?.([]);
  }, [resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const defaultEnvEntries = useMemo(
    () => Object.entries(defaultEnv ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    [defaultEnv]
  );

  const activeUserKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of entries) {
      const key = entry.key.trim();
      if (key) keys.add(key);
    }
    return keys;
  }, [entries]);

  const rowErrors = useMemo(() => {
    const list = validateEnvEntries(entries);
    const byUid = new Map<string, { key?: string; value?: string }>();
    for (const err of list) {
      const current = byUid.get(err.uid) ?? {};
      if (!current[err.field]) current[err.field] = err.message;
      byUid.set(err.uid, current);
    }
    return byUid;
  }, [entries]);

  const activeCount = useMemo(
    () => entries.filter(entry => entry.key.trim() || entry.value !== '').length,
    [entries]
  );

  const hasHiddenSensitiveEntries = useMemo(
    () => entries.some(entry => isSensitiveAgentEnvKey(entry.key.trim()) && entry.value.length > 0),
    [entries]
  );

  const missingProxyKeys = useMemo(
    () => PROXY_PRESET_ENTRIES.filter(preset => !activeUserKeys.has(preset.key)),
    [activeUserKeys]
  );

  const switchToDotenv = () => {
    if (mode === 'dotenv') return;
    setDotenvText(formatDotenvText(entries));
    setDotenvErrors([]);
    onDotenvErrorsChange?.([]);
    setDotenvSecretsUnlocked(!hasHiddenSensitiveEntries);
    setMode('dotenv');
  };

  const switchToKv = () => {
    if (mode === 'kv') return;
    if (dotenvErrors.length > 0) return;
    setMode('kv');
  };

  const handleDotenvChange = (nextText: string) => {
    setDotenvText(nextText);
    const parsed = parseDotenvText(nextText);
    setDotenvErrors(parsed.errors);
    onDotenvErrorsChange?.(parsed.errors);
    if (parsed.errors.length === 0) {
      onChange(parsed.entries);
    }
  };

  const updateRow = (uid: string, patch: Partial<Pick<EnvEntryDraft, 'key' | 'value'>>) => {
    onChange(entries.map(entry => (entry.uid === uid ? { ...entry, ...patch } : entry)));
  };

  const removeRow = (uid: string) => {
    onChange(entries.filter(entry => entry.uid !== uid));
    setRevealedUids(prev => {
      if (!(uid in prev)) return prev;
      const next = { ...prev };
      delete next[uid];
      return next;
    });
  };

  const addBlankRow = () => {
    const next = [...entries, createEnvEntry('', '')];
    onChange(next);
    if (mode === 'dotenv' && dotenvErrors.length === 0) {
      setMode('kv');
    }
  };

  const addProxyPreset = () => {
    if (!missingProxyKeys.length) return;
    const additions = missingProxyKeys.map(item => createEnvEntry(item.key, item.value));
    const cleaned = entries.filter(entry => entry.key.trim() || entry.value !== '');
    const next = [...cleaned, ...additions];
    onChange(next);
    if (mode === 'dotenv') {
      setDotenvText(formatDotenvText(next));
      setDotenvErrors([]);
      onDotenvErrorsChange?.([]);
    }
  };

  const overrideBuiltinDefault = (key: string, defaultValue: string) => {
    if (activeUserKeys.has(key)) return;
    const cleaned = entries.filter(entry => entry.key.trim() || entry.value !== '');
    const next = [...cleaned, createEnvEntry(key, defaultValue)];
    onChange(next);
    if (mode === 'dotenv' && dotenvErrors.length === 0) {
      setDotenvText(formatDotenvText(next));
    }
  };

  const toggleRevealUid = (uid: string) => {
    setRevealedUids(prev => ({ ...prev, [uid]: !prev[uid] }));
  };

  const toggleRevealDefaultKey = (key: string) => {
    setRevealedDefaultKeys(prev => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <section
      data-testid="agent-env-editor"
      className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/40 p-3 sm:p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[12.5px] font-semibold text-zinc-800">
            {L('额外环境变量', 'Extra Environment Variables')}
          </span>
          {activeCount > 0 && (
            <span
              data-testid="agent-env-count-badge"
              className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-[11px] font-medium text-zinc-700"
            >
              {L(`${activeCount} 项`, `${activeCount}`)}
            </span>
          )}
        </div>
        <div
          role="tablist"
          aria-label={L('环境变量编辑模式', 'Environment variable editor mode')}
          className="inline-flex shrink-0 rounded-lg border border-zinc-200 bg-white p-0.5"
        >
          <HoverTooltip
            content={mode === 'dotenv' && dotenvErrors.length > 0
              ? L('请先修复 .env 语法错误后再切换', 'Fix .env syntax errors before switching')
              : undefined}
          >
            <span className="inline-flex">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'kv'}
                disabled={mode === 'dotenv' && dotenvErrors.length > 0}
                onClick={switchToKv}
                data-testid="agent-env-mode-kv"
                className={`inline-flex h-10 items-center gap-1 rounded-md px-3 text-[12px] font-medium transition-colors disabled:opacity-45 sm:h-7 sm:px-2.5 sm:text-[11.5px] ${
                  mode === 'kv'
                    ? 'bg-zinc-900 text-white'
                    : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
                }`}
              >
                <List size={12} />
                <span>Key-Value</span>
              </button>
            </span>
          </HoverTooltip>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'dotenv'}
            onClick={switchToDotenv}
            data-testid="agent-env-mode-dotenv"
            className={`inline-flex h-10 items-center gap-1 rounded-md px-3 text-[12px] font-medium transition-colors sm:h-7 sm:px-2.5 sm:text-[11.5px] ${
              mode === 'dotenv'
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
            }`}
          >
            <Code2 size={12} />
            <span>.env</span>
          </button>
        </div>
      </div>

      {defaultEnvEntries.length > 0 && (
        <div
          data-testid="agent-builtin-default-env"
          className="space-y-2 rounded-lg border border-zinc-200/90 bg-white p-2.5"
        >
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-600">
            <Lock size={11.5} className="shrink-0 text-zinc-400" />
            <span>
              {L(
                '内置默认环境变量（只读，可用下方同名变量覆盖）',
                'Built-in Defaults (read-only; override below using the same key)'
              )}
            </span>
          </div>
          <div className="space-y-1.5">
            {defaultEnvEntries.map(([key, value]) => {
              const overridden = activeUserKeys.has(key);
              const sensitive = isSensitiveAgentEnvKey(key);
              const revealed = Boolean(revealedDefaultKeys[key]);
              const shownValue = sensitive && !revealed
                ? (value ? '••••••••' : '')
                : value;
              return (
                <div
                  key={key}
                  data-testid={`agent-default-env-row-${key}`}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-zinc-100 bg-zinc-50/70 px-2.5 py-1.5 text-[12px]"
                >
                  <span className="font-mono font-medium text-zinc-700 break-all">{key}</span>
                  <span className="text-zinc-400">=</span>
                  <span
                    className={`min-w-0 flex-1 truncate font-mono ${
                      overridden ? 'text-zinc-400 line-through' : 'text-zinc-600'
                    }`}
                    title={sensitive && !revealed ? L('敏感值已脱敏', 'Masked secret value') : value}
                  >
                    {shownValue || <span className="italic text-zinc-400">{L('(空)', '(empty)')}</span>}
                  </span>
                  {sensitive && value && (
                    <button
                      type="button"
                      onClick={() => toggleRevealDefaultKey(key)}
                      aria-label={revealed ? L('隐藏默认值', 'Hide default value') : L('显示默认值', 'Reveal default value')}
                      className="grid h-9 w-9 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 sm:h-6 sm:w-6"
                    >
                      {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  )}
                  {overridden ? (
                    <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800">
                      {L('已覆盖', 'Overridden')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => overrideBuiltinDefault(key, value)}
                      data-testid={`agent-env-override-${key}`}
                      className="h-9 shrink-0 rounded border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:h-auto sm:px-2 sm:py-0.5 sm:text-[11px]"
                    >
                      {L('覆盖', 'Override')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {mode === 'kv' ? (
        <div className="space-y-2">
          {entries.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-200 bg-white/70 px-3 py-3 text-[12px] text-zinc-500">
              <p className="leading-5">
                {L(
                  '暂未配置额外环境变量。可按需为该 Agent 单独注入网络代理（如 HTTP_PROXY / HTTPS_PROXY / NO_PROXY）或专属参数。',
                  'No extra environment variables yet. Add per-Agent proxy isolation (HTTP_PROXY / HTTPS_PROXY / NO_PROXY) or custom parameters here.'
                )}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="hidden text-[11px] font-medium text-zinc-500 sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_36px] sm:gap-2 sm:px-0.5">
                <span>{L('变量名 (KEY)', 'Variable Name (KEY)')}</span>
                <span>{L('变量值 (VALUE)', 'Value')}</span>
                <span className="sr-only">{L('操作', 'Actions')}</span>
              </div>
              {entries.map((entry, idx) => {
                const trimmedKey = entry.key.trim();
                const sensitive = isSensitiveAgentEnvKey(trimmedKey);
                const revealed = Boolean(revealedUids[entry.uid]);
                const overridesDefault = Boolean(defaultEnv && trimmedKey && trimmedKey in defaultEnv);
                const err = showValidation ? rowErrors.get(entry.uid) : undefined;
                return (
                  <div
                    key={entry.uid}
                    data-testid="agent-env-row"
                    className="space-y-1.5 rounded-lg border border-zinc-200/80 bg-white p-2 sm:space-y-0 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"
                  >
                    <div className="flex flex-col gap-1.5 sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_36px] sm:items-start sm:gap-2">
                      <div className="flex items-start gap-1.5 sm:block">
                        <div className="min-w-0 flex-1">
                          <input
                            type="text"
                            value={entry.key}
                            onChange={event => updateRow(entry.uid, { key: event.target.value })}
                            placeholder={idx === 0 ? 'HTTP_PROXY' : 'ENV_NAME'}
                            aria-label={L(`第 ${idx + 1} 行变量名`, `Row ${idx + 1} variable name`)}
                            aria-invalid={Boolean(err?.key) || undefined}
                            spellCheck={false}
                            autoComplete="off"
                            data-testid="agent-env-key-input"
                            className="ui-field h-11 w-full rounded-md border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[12px]"
                          />
                          {overridesDefault && !err?.key && (
                            <span className="mt-1 inline-block rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800">
                              {L('覆盖内置默认', 'Overrides default')}
                            </span>
                          )}
                          {err?.key && (
                            <p data-testid="agent-env-key-error" className="mt-1 text-[11.5px] leading-4 text-red-600">
                              {err.key}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeRow(entry.uid)}
                          aria-label={L('删除此环境变量', 'Remove variable')}
                          data-testid="agent-env-remove-row-mobile"
                          className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-400 hover:border-red-200 hover:bg-red-50 hover:text-red-600 sm:hidden"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>

                      <div className="min-w-0">
                        <div className="relative">
                          <input
                            type={sensitive && !revealed ? 'password' : 'text'}
                            value={entry.value}
                            onChange={event => updateRow(entry.uid, { value: event.target.value })}
                            placeholder={
                              sensitive
                                ? L('敏感值（默认脱敏）', 'Secret value (masked)')
                                : L('变量值（留空可清空继承值）', 'Value (blank clears inherited)')
                            }
                            aria-label={L(`第 ${idx + 1} 行变量值`, `Row ${idx + 1} value`)}
                            aria-invalid={Boolean(err?.value) || undefined}
                            spellCheck={false}
                            autoComplete="off"
                            data-testid="agent-env-value-input"
                            className={`ui-field h-11 w-full rounded-md border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[12px] ${
                              sensitive ? 'pr-11 sm:pr-9' : ''
                            }`}
                          />
                          {sensitive && (
                            <button
                              type="button"
                              onClick={() => toggleRevealUid(entry.uid)}
                              aria-label={revealed ? L('隐藏敏感值', 'Hide secret value') : L('显示敏感值', 'Reveal secret value')}
                              data-testid="agent-env-toggle-secret"
                              className="absolute right-1 top-1 grid h-9 w-9 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 sm:h-7 sm:w-7"
                            >
                              {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          )}
                        </div>
                        {sensitive && !err?.value && (
                          <span className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-zinc-500">
                            <KeyRound size={10} />
                            {revealed ? L('当前已显示明文', 'Showing plaintext') : L('敏感字样已默认脱敏', 'Masked by default')}
                          </span>
                        )}
                        {err?.value && (
                          <p data-testid="agent-env-value-error" className="mt-1 text-[11.5px] leading-4 text-red-600">
                            {err.value}
                          </p>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => removeRow(entry.uid)}
                        aria-label={L('删除此环境变量', 'Remove variable')}
                        data-testid="agent-env-remove-row"
                        className="hidden h-9 w-9 shrink-0 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-400 hover:border-red-200 hover:bg-red-50 hover:text-red-600 sm:grid"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={addBlankRow}
              data-testid="agent-env-add-btn"
              className="inline-flex h-11 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:h-8 sm:px-2.5 sm:text-[12px]"
            >
              <Plus size={13} />
              <span>{L('添加环境变量', 'Add Variable')}</span>
            </button>
            {missingProxyKeys.length > 0 && (
              <button
                type="button"
                onClick={addProxyPreset}
                data-testid="agent-env-add-proxy-preset"
                className="inline-flex h-11 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-800 sm:h-8 sm:px-2.5 sm:text-[11.5px]"
              >
                <Globe size={12} />
                <span>{L('填入代理模板 (HTTP / HTTPS / NO_PROXY)', 'Add Proxy Template')}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {!dotenvSecretsUnlocked ? (
            <div
              data-testid="agent-env-dotenv-locked"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-[12px] text-amber-900"
            >
              <div className="flex min-w-0 items-center gap-2">
                <KeyRound size={14} className="shrink-0 text-amber-600" />
                <span>
                  {L(
                    '包含敏感变量（KEY / TOKEN / SECRET / PASSWORD），.env 文本模式将以明文展示，请确认周围环境安全。',
                    'Contains sensitive keys (KEY / TOKEN / SECRET / PASSWORD). .env text mode displays values in plaintext.'
                  )}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setDotenvSecretsUnlocked(true)}
                data-testid="agent-env-dotenv-unlock-btn"
                className="inline-flex h-10 shrink-0 items-center gap-1 rounded-md border border-amber-300 bg-white px-3 text-[12px] font-medium text-amber-900 hover:bg-amber-50 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
              >
                <Eye size={12} />
                <span>{L('显示明文并编辑', 'Reveal & Edit')}</span>
              </button>
            </div>
          ) : (
            <>
              <textarea
                rows={6}
                value={dotenvText}
                onChange={event => handleDotenvChange(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                aria-label={L('.env 文本编辑器', '.env text editor')}
                aria-invalid={dotenvErrors.length > 0 || undefined}
                data-testid="agent-env-dotenv-textarea"
                placeholder={L(
                  '# 每行一条 KEY=VALUE（支持 # 注释与 export 前缀）\nHTTP_PROXY=http://127.0.0.1:7890\nHTTPS_PROXY=http://127.0.0.1:7890\nNO_PROXY=localhost,127.0.0.1',
                  '# One KEY=VALUE per line (# comments and export prefix supported)\nHTTP_PROXY=http://127.0.0.1:7890\nHTTPS_PROXY=http://127.0.0.1:7890\nNO_PROXY=localhost,127.0.0.1'
                )}
                className="ui-field w-full resize-y rounded-lg border border-zinc-200 bg-white p-2.5 font-mono text-[16px] leading-5 text-zinc-900 placeholder:text-zinc-400 sm:text-[12px]"
              />
              {dotenvErrors.length > 0 && (
                <div
                  data-testid="agent-env-dotenv-errors"
                  className="space-y-1 rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-[11.5px] leading-4 text-red-700"
                >
                  {dotenvErrors.map(err => (
                    <div key={`${err.line}-${err.message}`} className="flex items-start gap-1.5">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      <span>{err.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <p className="text-[11.5px] leading-5 text-zinc-500">
        {L(
          '保存后会持久化，且在「重新扫描本机 CLI」或重启 AgentDock 后保留；变更会立即失效模型缓存，并对该 Agent 的下一次模型拉取、新轮次与新会话生效（无需重启守护进程）。',
          'Persisted across restarts and local CLI rescans. Saving immediately refreshes model cache and applies to the next model probe, turn, or session without restarting the daemon.'
        )}
      </p>
    </section>
  );
}
