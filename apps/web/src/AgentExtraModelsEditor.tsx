import { useEffect, useMemo, useState, type ClipboardEvent } from 'react';
import { Code2, List, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { formatModelDisplayId } from '@agent-dock/agent-dock-shared';
import {
  formatExtraModelsText,
  mergeExtraModelsInput,
  normalizeAgentExtraModels,
  parseAgentExtraModelsInput
} from './agent-config-form';
import { useBi } from './i18n';

export interface AgentExtraModelsEditorProps {
  models: string[];
  resetKey: string;
  onChange(models: string[]): void;
}

const MULTI_PASTE_DELIMITER_RE = /[\r\n,，;；]/;

export function AgentExtraModelsEditor({
  models,
  resetKey,
  onChange
}: AgentExtraModelsEditorProps) {
  const L = useBi();
  const [mode, setMode] = useState<'list' | 'bulk'>('list');
  const [inputValue, setInputValue] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn'; text: string } | undefined>();

  useEffect(() => {
    setMode('list');
    setInputValue('');
    setBulkText('');
    setFeedback(undefined);
  }, [resetKey]);

  const normalizedModels = useMemo(() => normalizeAgentExtraModels(models), [models]);

  const bulkStats = useMemo(() => {
    if (mode !== 'bulk') return { totalTokens: 0, uniqueCount: normalizedModels.length, duplicateCount: 0 };
    const rawTokens = bulkText
      .split(/[\r\n,，;；]+/)
      .map(item => item.trim())
      .filter(Boolean);
    const unique = parseAgentExtraModelsInput(bulkText);
    return {
      totalTokens: rawTokens.length,
      uniqueCount: unique.length,
      duplicateCount: Math.max(0, rawTokens.length - unique.length)
    };
  }, [bulkText, mode, normalizedModels.length]);

  const commitInput = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const { models: next, added, duplicates } = mergeExtraModelsInput(normalizedModels, trimmed);
    if (added.length > 0) {
      onChange(next);
      setInputValue('');
      if (duplicates.length > 0) {
        setFeedback({
          tone: 'info',
          text: L(
            `已添加 ${added.length} 个模型，已跳过 ${duplicates.length} 个重复项。`,
            `Added ${added.length} model(s); skipped ${duplicates.length} duplicate(s).`
          )
        });
      } else if (added.length > 1) {
        setFeedback({
          tone: 'info',
          text: L(`已批量添加 ${added.length} 个模型。`, `Added ${added.length} model(s).`)
        });
      } else {
        setFeedback(undefined);
      }
      return;
    }
    if (duplicates.length > 0) {
      const duplicateLabel = duplicates[0] ? formatModelDisplayId(duplicates[0]) : '';
      setFeedback({
        tone: 'warn',
        text: duplicates.length === 1
          ? L(`模型「${duplicateLabel}」已在列表中。`, `Model "${duplicateLabel}" is already in the list.`)
          : L(`输入的 ${duplicates.length} 个模型均已在列表中。`, `All ${duplicates.length} model(s) are already in the list.`)
      });
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted || !MULTI_PASTE_DELIMITER_RE.test(pasted)) return;
    event.preventDefault();
    const combined = inputValue.trim() ? `${inputValue}\n${pasted}` : pasted;
    commitInput(combined);
  };

  const removeModel = (id: string) => {
    onChange(normalizedModels.filter(item => item !== id));
    setFeedback(undefined);
  };

  const clearAll = () => {
    onChange([]);
    setInputValue('');
    setBulkText('');
    setFeedback(undefined);
  };

  const switchToBulk = () => {
    if (mode === 'bulk') return;
    const pending = inputValue.trim();
    const base = pending ? mergeExtraModelsInput(normalizedModels, pending).models : normalizedModels;
    if (pending && base.length !== normalizedModels.length) {
      onChange(base);
    }
    setInputValue('');
    setFeedback(undefined);
    setBulkText(formatExtraModelsText(base));
    setMode('bulk');
  };

  const switchToList = () => {
    if (mode === 'list') return;
    setFeedback(undefined);
    setMode('list');
  };

  const handleBulkChange = (nextText: string) => {
    setBulkText(nextText);
    onChange(parseAgentExtraModelsInput(nextText));
  };

  return (
    <section
      data-testid="agent-extra-models-editor"
      className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/40 p-3 sm:p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[12.5px] font-semibold text-zinc-800">
            {L('额外模型', 'Extra Models')}
          </span>
          {normalizedModels.length > 0 && (
            <span
              data-testid="agent-extra-models-count-badge"
              className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-[11px] font-medium text-zinc-700"
            >
              {L(`${normalizedModels.length} 个`, `${normalizedModels.length}`)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {normalizedModels.length > 0 && (
            <button
              type="button"
              onClick={clearAll}
              data-testid="agent-extra-models-clear-btn"
              className="inline-flex h-10 items-center gap-1 rounded-md px-2.5 text-[12px] font-medium text-zinc-500 hover:bg-zinc-200/60 hover:text-red-600 sm:h-7 sm:px-2 sm:text-[11.5px]"
            >
              <Trash2 size={12} />
              <span>{L('清空', 'Clear')}</span>
            </button>
          )}
          <div
            role="tablist"
            aria-label={L('额外模型编辑模式', 'Extra models editor mode')}
            className="inline-flex shrink-0 rounded-lg border border-zinc-200 bg-white p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'list'}
              onClick={switchToList}
              data-testid="agent-extra-models-mode-list"
              className={`inline-flex h-10 items-center gap-1 rounded-md px-3 text-[12px] font-medium transition-colors sm:h-7 sm:px-2.5 sm:text-[11.5px] ${
                mode === 'list'
                  ? 'bg-zinc-900 text-white'
                  : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              <List size={12} />
              <span>{L('标签', 'Tags')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'bulk'}
              onClick={switchToBulk}
              data-testid="agent-extra-models-mode-bulk"
              className={`inline-flex h-10 items-center gap-1 rounded-md px-3 text-[12px] font-medium transition-colors sm:h-7 sm:px-2.5 sm:text-[11.5px] ${
                mode === 'bulk'
                  ? 'bg-zinc-900 text-white'
                  : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              <Code2 size={12} />
              <span>{L('批量文本', 'Bulk')}</span>
            </button>
          </div>
        </div>
      </div>

      {mode === 'list' ? (
        <div className="space-y-2.5">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={inputValue}
              onChange={event => {
                setInputValue(event.target.value);
                if (feedback) setFeedback(undefined);
              }}
              onPaste={handlePaste}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitInput(inputValue);
                }
              }}
              placeholder={L(
                '输入模型 ID 后回车，或直接粘贴逗号/换行分隔的列表',
                'Enter model ID + Enter, or paste comma/newline list'
              )}
              aria-label={L('添加额外模型 ID', 'Add extra model ID')}
              spellCheck={false}
              autoComplete="off"
              data-testid="agent-extra-models-input"
              className="ui-field h-11 min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[12px]"
            />
            <button
              type="button"
              disabled={!inputValue.trim()}
              onClick={() => commitInput(inputValue)}
              data-testid="agent-extra-models-add-btn"
              className="inline-flex h-11 shrink-0 items-center gap-1 rounded-md border border-zinc-300 bg-white px-3.5 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-45 sm:h-9 sm:px-3 sm:text-[12px]"
            >
              <Plus size={13} />
              <span>{L('添加', 'Add')}</span>
            </button>
          </div>

          {feedback && (
            <p
              data-testid="agent-extra-models-feedback"
              className={`text-[11.5px] leading-4 ${feedback.tone === 'warn' ? 'text-amber-700' : 'text-emerald-700'}`}
            >
              {feedback.text}
            </p>
          )}

          {normalizedModels.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-200 bg-white/70 px-3 py-3 text-[12px] text-zinc-500">
              <p className="leading-5">
                {L(
                  '暂未配置额外模型。若该 Agent 接入了第三方多模型网关（如 Anthropic 兼容中转站），可在此补充网关提供的模型 ID（如 provider-a/model-x），将自动合并进输入框模型选择器并支持搜索切换。',
                  'No extra models yet. If this Agent uses a multi-model gateway, add gateway model IDs here (e.g. provider-a/model-x) to merge them into the composer model picker with search.'
                )}
              </p>
            </div>
          ) : (
            <div
              data-testid="agent-extra-models-list"
              className="flex flex-wrap gap-1.5"
            >
              {normalizedModels.map(id => {
                const displayId = formatModelDisplayId(id);
                return (
                  <span
                    key={id}
                    data-testid="agent-extra-model-item"
                    data-model-id={id}
                    title={displayId}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-zinc-200 bg-white py-1 pl-2.5 pr-1.5 text-[12px] text-zinc-800"
                  >
                    <Sparkles size={11} className="shrink-0 text-zinc-400" />
                    <span className="min-w-0 truncate font-mono">{displayId}</span>
                    <button
                      type="button"
                      onClick={() => removeModel(id)}
                      aria-label={L(`移除额外模型 ${displayId}`, `Remove extra model ${displayId}`)}
                      data-testid="agent-extra-model-remove"
                      className="grid h-8 w-8 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 sm:h-5 sm:w-5"
                    >
                      <X size={13} className="sm:h-3 sm:w-3" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          <textarea
            rows={5}
            value={bulkText}
            onChange={event => handleBulkChange(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            aria-label={L('额外模型批量文本编辑器', 'Extra models bulk text editor')}
            data-testid="agent-extra-models-bulk-textarea"
            placeholder={L(
              '每行一个模型 ID，或用逗号/分号分隔，自动去重：\nprovider-a/claude-opus-4-6\nprovider-b/deepseek-v4',
              'One model ID per line (or comma/semicolon separated; auto-deduplicated):\nprovider-a/claude-opus-4-6\nprovider-b/deepseek-v4'
            )}
            className="ui-field w-full resize-y rounded-lg border border-zinc-200 bg-white p-2.5 font-mono text-[16px] leading-5 text-zinc-900 placeholder:text-zinc-400 sm:text-[12px]"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
            <span>
              {L(
                `已解析 ${bulkStats.uniqueCount} 个唯一模型 ID`,
                `Parsed ${bulkStats.uniqueCount} unique model ID(s)`
              )}
              {bulkStats.duplicateCount > 0 && (
                <span className="ml-1.5 text-amber-700">
                  {L(`（自动去重 ${bulkStats.duplicateCount} 项）`, `(${bulkStats.duplicateCount} duplicate(s) deduplicated)`)}
                </span>
              )}
            </span>
          </div>
        </div>
      )}

      <p className="text-[11.5px] leading-5 text-zinc-500">
        {L(
          '额外模型会与 CLI 自动发现的模型合并（已有发现项保留原展示名），重扫本机 CLI 与重启后均保留；保存后立即刷新模型缓存。',
          'Merged with CLI-discovered models (discovered display names take precedence). Preserved across CLI rescans and restarts; saving immediately refreshes model cache.'
        )}
      </p>
    </section>
  );
}
