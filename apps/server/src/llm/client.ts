/**
 * 一次模型调用的 HTTP 与流式编排。
 *
 * 约定照搬 apps/server/src/lark/service.ts 的 LarkCardService.request：fetcher 从构造
 * 函数注入（测试才能替换）、AbortController + setTimeout 组合超时、AbortSignal.any 合并
 * 调用方信号、clearTimeout 放 finally、超时与网络错误分开报码。
 *
 * 对流式做了一层「透明化」：无论上游是否真的支持 SSE，对外都只回累积好的完整正文。
 * 增量通过 onDelta 回调出去——它是旁路，永远不是返回值。这条不变式让「只要最终字符串」
 * 的调用方（自动写描述）和「要看字一个个蹦出来」的调用方（试跑）共用同一条代码路径。
 */
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { abortable } from '../abortable.js';
import { readSseEvents } from './sse.js';
import { llmAdapter } from './adapters.js';
import { llmErrorCodes, resolveRequestUrl, type LlmEndpoint, type LlmRequest, type LlmResult, type ResolvedRequest } from './types.js';

export type Fetch = typeof globalThis.fetch;

/** 一次文本调用最多等多久。比这更慢的文本请求已经不正常了。 */
export const defaultLlmTimeoutMs = 30_000;

/** 空流式响应（且尚未输出任何正文增量）的默认自动重试次数（最多共 2 次尝试）。 */
export const defaultEmptyStreamRetries = 1;

/** 空流重试前的退避毫秒数。 */
export const defaultEmptyStreamRetryDelayMs = 200;

/** 上游没给用法说明时，错误信息里展示多少字节的原始响应。 */
const rawBodyPreviewLimit = 300;

export type LlmEmptyStreamReason =
  | 'reasoning_truncated'
  | 'reasoning_only'
  | 'stream_interrupted'
  | 'empty_stream';

export interface LlmEmptyStreamDiagnostics {
  reason: LlmEmptyStreamReason;
  format: LlmEndpoint['format'];
  model: string;
  url: string;
  status: number;
  attempt: number;
  maxAttempts: number;
  eventCount: number;
  parsedEventCount: number;
  sawDone: boolean;
  sawTerminal: boolean;
  sawReasoning: boolean;
  reasoningChars: number;
  finishReason?: string;
  truncated: boolean;
  requestId?: string;
}

export interface LlmClientOptions {
  fetcher?: Fetch;
  /** 空流式响应且未向 onDelta 输出任何正文时的最大自动重试次数，默认 1。 */
  maxEmptyStreamRetries?: number;
  /** 重试退避延迟毫秒数，默认 200ms。 */
  retryDelayMs?: number;
  /** 空流脱敏诊断回调（绝不含密钥或提示词原文）。 */
  onDiagnostic?: (diagnostics: LlmEmptyStreamDiagnostics) => void;
}

interface DrainStreamResult {
  text: string;
  payload: unknown;
  raw: string;
  eventCount: number;
  parsedEventCount: number;
  sawDone: boolean;
  sawTerminal: boolean;
  sawReasoning: boolean;
  reasoningChars: number;
  finishReason?: string;
  truncated: boolean;
  emittedTextChars: number;
  payloadId?: string;
}

class RetryableEmptyStreamError extends Error {
  constructor(
    readonly runtimeError: RuntimeError,
    readonly diagnostics: LlmEmptyStreamDiagnostics,
    readonly retryable: boolean
  ) {
    super(runtimeError.message);
  }
}

const REQUEST_ID_HEADERS = [
  'x-request-id',
  'request-id',
  'x-tt-logid',
  'anthropic-request-id',
  'x-amzn-requestid'
] as const;

function extractRequestId(headers: Headers, fallbackId?: string): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const raw = headers.get(name)?.trim();
    if (raw) return raw.replace(/[\r\n]+/g, ' ').slice(0, 80);
  }
  const fallback = fallbackId?.trim();
  return fallback ? fallback.replace(/[\r\n]+/g, ' ').slice(0, 80) : undefined;
}

function isLengthFinishReason(reason?: string): boolean {
  if (!reason) return false;
  const normalized = reason.trim().toLowerCase();
  return normalized === 'length' || normalized === 'max_tokens' || normalized === 'max_output_tokens';
}

function classifyEmptyStream(stream: DrainStreamResult): LlmEmptyStreamReason {
  if (stream.sawReasoning && (stream.truncated || isLengthFinishReason(stream.finishReason))) {
    return 'reasoning_truncated';
  }
  if (stream.sawReasoning) return 'reasoning_only';
  if (!stream.sawDone && !stream.sawTerminal) return 'stream_interrupted';
  return 'empty_stream';
}

function formatEmptyStreamMessage(diagnostics: LlmEmptyStreamDiagnostics): string {
  const reqSuffix = diagnostics.requestId ? `，requestId: ${diagnostics.requestId}` : '';
  switch (diagnostics.reason) {
    case 'reasoning_truncated':
      return `模型仅输出了思考过程并触发长度上限（${diagnostics.finishReason ?? 'length'}），未返回最终正文（${diagnostics.url}${reqSuffix}）。请适当调大 maxTokens 或更换非思考模型。`;
    case 'reasoning_only':
      return `模型仅输出了思考过程，未返回最终正文（${diagnostics.url}${reqSuffix}）。`;
    case 'stream_interrupted':
      return `模型流式响应在结束前中断，未返回正文（${diagnostics.url}，收到 ${diagnostics.eventCount} 条事件${reqSuffix}）。`;
    case 'empty_stream':
      return `模型端点返回了空的流式响应（${diagnostics.url}，收到 ${diagnostics.eventCount} 条事件${reqSuffix}）。`;
  }
}

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class LlmClient {
  private readonly fetcher: Fetch;
  private readonly maxEmptyStreamRetries: number;
  private readonly retryDelayMs: number;
  private readonly onDiagnostic?: (diagnostics: LlmEmptyStreamDiagnostics) => void;

  constructor(options: LlmClientOptions = {}) {
    this.fetcher = options.fetcher ?? globalThis.fetch;
    this.maxEmptyStreamRetries = Math.max(0, options.maxEmptyStreamRetries ?? defaultEmptyStreamRetries);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? defaultEmptyStreamRetryDelayMs);
    this.onDiagnostic = options.onDiagnostic;
  }

  /** 拿一段文本。流式与否对调用方透明，见文件头注释。 */
  async complete(endpoint: LlmEndpoint, request: LlmRequest): Promise<LlmResult> {
    const adapter = llmAdapter(endpoint.format);
    const resolved: ResolvedRequest = {
      prompt: request.prompt,
      systemPrompt: request.systemPrompt ?? endpoint.systemPrompt,
      maxTokens: request.maxTokens ?? endpoint.maxTokens,
      temperature: request.temperature ?? endpoint.temperature
    };
    const url = resolveRequestUrl(endpoint.baseUrl, adapter);
    const timeoutMs = request.timeoutMs ?? endpoint.timeoutMs ?? defaultLlmTimeoutMs;
    const maxAttempts = 1 + this.maxEmptyStreamRetries;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new RuntimeError(llmErrorCodes.timeout, `模型调用超过 ${timeoutMs}ms 未返回，已中断`, 504)), timeoutMs);
    const onExternalAbort = () => controller.abort(new RuntimeError('LLM_ABORTED', '模型调用已被调用方取消', 499));
    if (request.signal) {
      if (request.signal.aborted) onExternalAbort();
      else request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      return await abortable((async () => {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            const response = await this.fetcher(url, {
              method: 'POST',
              headers: adapter.headers(endpoint),
              body: JSON.stringify(adapter.body(endpoint, resolved, true)),
              signal: controller.signal,
              // 不跟随重定向：301/302 对 POST 会被改写成不带 body 的 GET，
              // 于是拿到一个和成因完全看不出关系的 404/405。直接报出来让用户换成最终地址。
              redirect: 'manual'
            });
            controller.signal.throwIfAborted();
            return await this.consume(response, adapter, url, endpoint, request.onDelta, attempt, maxAttempts);
          } catch (error) {
            if (error instanceof RetryableEmptyStreamError) {
              if (error.retryable && attempt < maxAttempts && !controller.signal.aborted) {
                await waitWithAbort(this.retryDelayMs, controller.signal);
                continue;
              }
              throw error.runtimeError;
            }
            throw error;
          }
        }
        throw new RuntimeError(llmErrorCodes.empty, `模型端点返回了空的流式响应（${url}）。`, 502);
      })(), controller.signal);
    } catch (error) {
      // 已经是我们自己造的错（超时/HTTP/上游）就原样抛，别包成「网络错误」。
      if (error instanceof RuntimeError) throw error;
      if (controller.signal.aborted) throw controller.signal.reason;
      throw new RuntimeError(llmErrorCodes.network, `无法连接模型端点 ${url}：${error instanceof Error ? error.message : String(error)}`, 502);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 把响应体变成正文。SSE 与整包 JSON 两条路，由 content-type 决定。 */
  private async consume(
    response: Response,
    adapter: ReturnType<typeof llmAdapter>,
    url: string,
    endpoint: LlmEndpoint,
    onDelta: ((text: string) => void) | undefined,
    attempt: number,
    maxAttempts: number
  ): Promise<LlmResult> {
    const contentType = response.headers.get('content-type') ?? '';
    const isStream = contentType.includes('text/event-stream') && response.body;

    // 3xx 必须最先判：redirect:'manual' 下它的 ok 是 false，交给下面的 !ok 分支会被
    // mapError 当成「接口不存在」，报出来的东西和成因（地址被重定向了）毫无关系。
    if (response.status >= 300 && response.status < 400) {
      throw new RuntimeError(llmErrorCodes.redirect, `模型端点返回了重定向（HTTP ${response.status}）到 ${response.headers.get('location') ?? '未知地址'}。请把 Base URL 直接填成最终地址。`, 502);
    }

    if (!response.ok) {
      // 失败时也按 SSE 走一遍：上游常在流里发一条错误事件再断，那条比状态码有用。
      const { payload, raw } = isStream ? await this.drainStream(response.body!, adapter, undefined, false) : await this.readJson(response);
      const mapped = adapter.mapError(response.status, payload, url, raw);
      throw new RuntimeError(mapped.code, mapped.message, response.status >= 500 ? 502 : 400);
    }

    if (isStream) {
      const stream = await this.drainStream(response.body!, adapter, onDelta, true);
      if (stream.text) {
        const truncated = stream.truncated || adapter.readTruncated(stream.payload);
        return { text: stream.text, model: endpoint.model, ...(truncated ? { truncated: true } : {}) };
      }
      // 流里一条正文都没有：可能是上游只发了错误事件，也可能推理耗尽预算或流中途断开。
      const streamError = adapter.readStreamError(stream.payload);
      if (streamError) throw new RuntimeError(llmErrorCodes.upstream, `模型端点返回失败：${streamError}`, 502);
      const mapped = adapter.mapError(response.status, stream.payload, url, stream.raw);
      if (stream.raw.includes('"error"')) throw new RuntimeError(mapped.code, mapped.message, 502);

      const reason = classifyEmptyStream(stream);
      const diagnostics: LlmEmptyStreamDiagnostics = {
        reason,
        format: endpoint.format,
        model: endpoint.model,
        url,
        status: response.status,
        attempt,
        maxAttempts,
        eventCount: stream.eventCount,
        parsedEventCount: stream.parsedEventCount,
        sawDone: stream.sawDone,
        sawTerminal: stream.sawTerminal,
        sawReasoning: stream.sawReasoning,
        reasoningChars: stream.reasoningChars,
        ...(stream.finishReason ? { finishReason: stream.finishReason } : {}),
        truncated: stream.truncated,
        ...(extractRequestId(response.headers, stream.payloadId) ? { requestId: extractRequestId(response.headers, stream.payloadId) } : {})
      };
      this.reportEmptyStream(diagnostics);

      const runtimeError = new RuntimeError(llmErrorCodes.empty, formatEmptyStreamMessage(diagnostics), 502);
      // 仅在 0 正文增量且并非 max_tokens 耗尽截断时允许安全重试（避免重复扣费或污染流式输出）。
      const retryable = stream.emittedTextChars === 0 && reason !== 'reasoning_truncated';
      throw new RetryableEmptyStreamError(runtimeError, diagnostics, retryable);
    }

    const { payload, raw } = await this.readJson(response);
    // 有些网关回 200 却在 body 里放错误对象。先认这个，再谈正文。
    const text = adapter.readText(payload);
    if (text === undefined) {
      const errorMessage = this.payloadErrorMessage(payload);
      if (errorMessage) throw new RuntimeError(llmErrorCodes.upstream, `模型端点返回失败：${errorMessage}`, 502);
      throw new RuntimeError(llmErrorCodes.empty, `模型端点没有返回正文（${url}）。返回内容：${raw.slice(0, rawBodyPreviewLimit)}`, 502);
    }
    return { text, model: endpoint.model, ...(adapter.readTruncated(payload) ? { truncated: true } : {}) };
  }

  private reportEmptyStream(diagnostics: LlmEmptyStreamDiagnostics): void {
    this.onDiagnostic?.(diagnostics);
    console.warn(
      `[llm] empty stream (${diagnostics.reason}) model=${diagnostics.model} format=${diagnostics.format} ` +
      `attempt=${diagnostics.attempt}/${diagnostics.maxAttempts} events=${diagnostics.eventCount} ` +
      `done=${diagnostics.sawDone} terminal=${diagnostics.sawTerminal} reasoning=${diagnostics.sawReasoning}` +
      `${diagnostics.finishReason ? ` finish=${diagnostics.finishReason}` : ''}` +
      `${diagnostics.requestId ? ` reqId=${diagnostics.requestId}` : ''}`
    );
  }

  /** 读流。返回累积文本、最后一条事件负载及结构化诊断元数据。 */
  private async drainStream(
    body: ReadableStream<Uint8Array>,
    adapter: ReturnType<typeof llmAdapter>,
    onDelta: ((text: string) => void) | undefined,
    collect: boolean
  ): Promise<DrainStreamResult> {
    let text = '';
    let payload: unknown;
    const snippets: string[] = [];
    let eventCount = 0;
    let parsedEventCount = 0;
    let sawDone = false;
    let sawTerminal = false;
    let sawReasoning = false;
    let reasoningChars = 0;
    let finishReason: string | undefined;
    let truncated = false;
    let emittedTextChars = 0;
    let payloadId: string | undefined;

    await readSseEvents(body, event => {
      eventCount += 1;
      const data = event.data;
      // OpenAI 用哨兵字符串结束，它不是 JSON，必须在解析之前认出来。
      if (data.trim() === '[DONE]') { sawDone = true; return false; }
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch {
        // 解析不了就跳过这一条，不要让一条坏事件毁掉整段回答。
        if (snippets.length < 3) snippets.push(data);
        return;
      }
      parsedEventCount += 1;
      payload = parsed;

      if (!payloadId && typeof parsed === 'object' && parsed !== null) {
        const maybeId = (parsed as Record<string, unknown>).id;
        if (typeof maybeId === 'string' && maybeId.trim()) payloadId = maybeId.trim();
      }
      if (adapter.readTruncated(parsed)) truncated = true;
      const chunkFinish = adapter.readFinishReason?.(parsed);
      if (chunkFinish) {
        finishReason = chunkFinish;
        if (isLengthFinishReason(chunkFinish)) truncated = true;
      }
      const reasoningDelta = adapter.readReasoningDelta?.(parsed);
      if (reasoningDelta && reasoningDelta.length > 0) {
        sawReasoning = true;
        reasoningChars += reasoningDelta.length;
      }
      if (adapter.isTerminal(parsed)) {
        sawTerminal = true;
        return false;
      }
      const delta = adapter.readDelta(parsed);
      if (delta === undefined || delta.length === 0) return;
      if (collect) text += delta;
      emittedTextChars += delta.length;
      onDelta?.(delta);
    });

    return {
      text,
      payload,
      raw: snippets.join('\n'),
      eventCount,
      parsedEventCount,
      sawDone,
      sawTerminal,
      sawReasoning,
      reasoningChars,
      ...(finishReason ? { finishReason } : {}),
      truncated,
      emittedTextChars,
      ...(payloadId ? { payloadId } : {})
    };
  }

  /** 读整包 JSON（以及拿不到 JSON 时的原始文本，错误提示要用）。 */
  private async readJson(response: Response): Promise<{ payload: unknown; raw: string }> {
    const raw = await response.text().catch(() => '');
    try { return { payload: raw ? JSON.parse(raw) : undefined, raw }; } catch { return { payload: undefined, raw }; }
  }

  private payloadErrorMessage(payload: unknown): string | undefined {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const record = payload as Record<string, unknown>;
    const error = record.error;
    if (typeof error === 'string') return error;
    if (typeof error === 'object' && error !== null) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string') return message;
    }
    return typeof record.message === 'string' ? record.message : undefined;
  }
}
