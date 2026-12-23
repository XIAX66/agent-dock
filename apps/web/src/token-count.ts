import { useDeferredValue, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, useLocale } from './i18n';
import { estimateTokensFromText } from './live-tps';

/** 权威开源分词器标识：OpenAI o200k_base BPE（由纯 JS 库 gpt-tokenizer 提供，零 WASM 依赖）。 */
export const TOKENIZER_ENCODING_NAME = 'o200k_base';
export const TOKENIZER_LIBRARY_NAME = 'gpt-tokenizer';
export const TOKENIZER_TOOLTIP_ZH = `基于 OpenAI ${TOKENIZER_ENCODING_NAME} 分词器估算（${TOKENIZER_LIBRARY_NAME}）`;
export const TOKENIZER_TOOLTIP_EN = `Estimated via OpenAI ${TOKENIZER_ENCODING_NAME} tokenizer (${TOKENIZER_LIBRARY_NAME})`;

/** 安全统计选项：将字面量控制符（如 <|endoftext|> / <|im_end|>）当作普通文本计数，避免抛出异常。 */
const SAFE_COUNT_OPTIONS = { disallowedSpecial: new Set<string>() };
const MAX_CACHE_ENTRIES = 512;

type TokenCounter = (text: string) => number;

let loadedCounter: TokenCounter | null = null;
let loadPromise: Promise<TokenCounter> | null = null;
let versionSnapshot = 0;

const listeners = new Set<() => void>();
const exactCache = new Map<string, number>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersionSnapshot(): number {
  return versionSnapshot;
}

function getServerVersionSnapshot(): number {
  return 0;
}

function notifyLoaded(): void {
  versionSnapshot += 1;
  for (const listener of listeners) listener();
}

function cacheGet(text: string): number | undefined {
  const hit = exactCache.get(text);
  if (hit === undefined) return undefined;
  // 简易 LRU：命中后移到末尾
  exactCache.delete(text);
  exactCache.set(text, hit);
  return hit;
}

function cacheSet(text: string, count: number): void {
  if (exactCache.has(text)) {
    exactCache.delete(text);
  } else if (exactCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = exactCache.keys().next().value;
    if (oldest !== undefined) exactCache.delete(oldest);
  }
  exactCache.set(text, count);
}

/** 格式化数字本身（复用与 Usage 面板一致的 k / m 缩写规则）。 */
function formatCompactTokenNumber(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

/**
 * 懒加载 OpenAI `o200k_base` BPE 分词器（`gpt-tokenizer/encoding/o200k_base`）。
 * 单独走异步 dynamic import，确保大词表只打进独立 lazy chunk，不增大首屏主包体积。
 */
export function loadO200kTokenizer(): Promise<TokenCounter> {
  if (loadedCounter) return Promise.resolve(loadedCounter);
  if (!loadPromise) {
    loadPromise = import('gpt-tokenizer/encoding/o200k_base')
      .then(mod => {
        const counter: TokenCounter = text => {
          if (!text || !text.trim()) return 0;
          return mod.countTokens(text, SAFE_COUNT_OPTIONS);
        };
        loadedCounter = counter;
        notifyLoaded();
        return counter;
      })
      .catch(error => {
        // 允许后续重试加载（如网络波动导致 chunk 拉取失败）
        loadPromise = null;
        throw error;
      });
  }
  return loadPromise;
}

/** 当前是否已完成 `o200k_base` 分词器 chunk 加载。 */
export function isO200kTokenizerLoaded(): boolean {
  return loadedCounter !== null;
}

/**
 * 异步使用 `gpt-tokenizer`（OpenAI `o200k_base`）精确计算 token 数，并写入 LRU 缓存。
 * 空白或空字符串返回 0；特殊控制符按普通文本安全计入，不会抛错。
 */
export async function countO200kTokens(text: string): Promise<number> {
  if (!text || !text.trim()) return 0;
  const cached = cacheGet(text);
  if (cached !== undefined) return cached;
  const counter = await loadO200kTokenizer();
  const count = counter(text);
  cacheSet(text, count);
  return count;
}

/**
 * 同步读取精确 `o200k_base` token 数（仅当分词器已加载或命中缓存时返回，否则返回 undefined）。
 */
export function getExactTokenCountSync(text: string): number | undefined {
  if (!text || !text.trim()) return 0;
  const cached = cacheGet(text);
  if (cached !== undefined) return cached;
  if (!loadedCounter) return undefined;
  const count = loadedCounter(text);
  cacheSet(text, count);
  return count;
}

/**
 * 同步估算 token 数：
 * - 若 `o200k_base` 分词器已加载或命中缓存，直接返回权威精确结果；
 * - 否则在首帧 / SSR 回退到 `live-tps.ts` 的分语言启发式粗估，待 lazy chunk 就绪后自动校正。
 */
export function estimateApproxTokenCount(text: string): number {
  if (!text || !text.trim()) return 0;
  const exact = getExactTokenCountSync(text);
  if (exact !== undefined) return exact;
  return Math.max(1, Math.round(estimateTokensFromText(text)));
}

/** 将整数 token 数格式化为展示文案：`约 850 token` / `约 1.2k token` / `~1 token` / `~850 tokens`。 */
export function formatTokenCountLabel(tokens: number, locale?: Locale): string {
  const formatted = formatCompactTokenNumber(tokens);
  return bi(`约 ${formatted} token`, `~${formatted} ${tokens === 1 ? 'token' : 'tokens'}`, locale);
}

/**
 * 格式化 Prompt / 上下文 / 注入文本的估算 token 展示文案（同步优先精确 o200k_base，未加载时首帧兜底）。
 */
export function formatApproxTokens(text: string, locale?: Locale): string {
  return formatTokenCountLabel(estimateApproxTokenCount(text), locale);
}

export interface ApproxTokensResult {
  /** 整数 token 数（加载完成后为 OpenAI o200k_base 精确值）。 */
  tokens: number;
  /** 本地化文案，例如 `约 712 token` / `~712 tokens`。 */
  label: string;
  /** 当前数值是否已由 `o200k_base` 分词器精确算出。 */
  exact: boolean;
  /** 悬停说明文案，便于用户了解估算依据。 */
  title: string;
}

/**
 * React Hook：首帧零闪烁渲染估算 token，浏览器挂载后自动懒加载 `gpt-tokenizer`（`o200k_base`）
 * 并无缝校正为权威精确值；大文本使用 `useDeferredValue` 避免阻塞输入交互。
 */
export function useApproxTokens(
  text: string,
  localeOverride?: Locale,
  options?: { /** 是否主动触发 2MB o200k_base 分词器懒加载（默认 true；折叠态摘要传 false 延后到展开再加载）。 */ loadTokenizer?: boolean }
): ApproxTokensResult {
  const contextLocale = useLocale();
  const locale = localeOverride ?? contextLocale;
  const version = useSyncExternalStore(subscribe, getVersionSnapshot, getServerVersionSnapshot);
  const deferredText = useDeferredValue(text);
  const shouldLoadTokenizer = options?.loadTokenizer ?? true;
  const needsLoad = shouldLoadTokenizer && Boolean(deferredText && deferredText.trim()) && !loadedCounter;

  useEffect(() => {
    if (!needsLoad) return;
    void loadO200kTokenizer().catch(() => {
      // 懒加载失败时保持首帧粗估兜底，不打断界面渲染。
    });
  }, [needsLoad]);

  return useMemo(() => {
    const exactCount = getExactTokenCountSync(deferredText);
    const exact = exactCount !== undefined;
    const tokens = exactCount ?? estimateApproxTokenCount(deferredText);
    return {
      tokens,
      label: formatTokenCountLabel(tokens, locale),
      exact,
      title: bi(TOKENIZER_TOOLTIP_ZH, TOKENIZER_TOOLTIP_EN, locale)
    };
  }, [deferredText, locale, version]);
}
