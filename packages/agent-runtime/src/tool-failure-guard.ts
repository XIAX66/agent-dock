export type ToolFailureLoopKind = 'tool_not_found' | 'repeated_failure';

export interface ToolFailureLoopAlert {
  failureKind: ToolFailureLoopKind;
  consecutiveCount: number;
  sampleError: string;
  toolName?: string;
}

const TOOL_NOT_FOUND_RE = /\b(?:tool\s+["'`]?[\w.:/-]+["'`]?\s+not\s+found|unknown\s+tool\b|no\s+such\s+tool\b|unrecognized\s+tool\b|invalid\s+tool\s+name\b)/i;

/** Milestones for non-destructive warning emission (never spams every single failure). */
export const TOOL_NOT_FOUND_WARN_MILESTONES = new Set([8, 25, 60, 150]);
export const REPEATED_TOOL_FAILURE_WARN_MILESTONES = new Set([15, 40, 100]);

function extractOutputText(output: unknown): string {
  if (typeof output === 'string') return output.trim();
  if (output && typeof output === 'object') {
    const rec = output as Record<string, unknown>;
    for (const key of ['error', 'message', 'text', 'output']) {
      if (typeof rec[key] === 'string' && rec[key]!.trim()) return rec[key]!.trim();
    }
    try {
      return JSON.stringify(output);
    } catch {
      return '';
    }
  }
  return '';
}

function summarizeSampleError(raw: string): string {
  const firstLine = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';
  if (!firstLine) return 'Tool execution failed';
  return firstLine.length > 180 ? `${firstLine.slice(0, 179)}…` : firstLine;
}

export function isToolNotFoundErrorText(text: string): boolean {
  return Boolean(text && TOOL_NOT_FOUND_RE.test(text));
}

/**
 * Restrained per-turn tracker for consecutive failed tool calls (e.g. external model/gateway
 * tool-name mismatch loops like `Tool client_read not found` repeating hundreds of times).
 *
 * Design boundary:
 * - Resets immediately upon ANY successful (`completed`) tool call or new turn.
 * - Emits non-destructive milestone alerts only (never forcibly kills external CLI processes,
 *   avoiding false-positive interruption of legitimate iterative debugging loops).
 */
export class ConsecutiveToolFailureTracker {
  private consecutiveFailures = 0;
  private consecutiveToolNotFound = 0;
  private lastAlertedToolNotFound = 0;
  private lastAlertedRepeated = 0;

  reset(): void {
    this.consecutiveFailures = 0;
    this.consecutiveToolNotFound = 0;
    this.lastAlertedToolNotFound = 0;
    this.lastAlertedRepeated = 0;
  }

  recordToolResult(input: { status?: unknown; name?: unknown; output?: unknown }): ToolFailureLoopAlert | undefined {
    const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
    if (status === 'completed') {
      this.reset();
      return undefined;
    }
    if (status !== 'failed') {
      return undefined;
    }

    this.consecutiveFailures += 1;
    const outputText = extractOutputText(input.output);
    const sampleError = summarizeSampleError(outputText);
    const rawName = typeof input.name === 'string' ? input.name.trim() : '';
    const toolName = rawName && !/^(?:tool|tool call)$/i.test(rawName) ? rawName : undefined;

    if (isToolNotFoundErrorText(outputText)) {
      this.consecutiveToolNotFound += 1;
      if (
        TOOL_NOT_FOUND_WARN_MILESTONES.has(this.consecutiveToolNotFound)
        && this.consecutiveToolNotFound > this.lastAlertedToolNotFound
      ) {
        this.lastAlertedToolNotFound = this.consecutiveToolNotFound;
        return {
          failureKind: 'tool_not_found',
          consecutiveCount: this.consecutiveToolNotFound,
          sampleError,
          ...(toolName ? { toolName } : {})
        };
      }
      return undefined;
    }

    this.consecutiveToolNotFound = 0;
    if (
      REPEATED_TOOL_FAILURE_WARN_MILESTONES.has(this.consecutiveFailures)
      && this.consecutiveFailures > this.lastAlertedRepeated
    ) {
      this.lastAlertedRepeated = this.consecutiveFailures;
      return {
        failureKind: 'repeated_failure',
        consecutiveCount: this.consecutiveFailures,
        sampleError,
        ...(toolName ? { toolName } : {})
      };
    }
    return undefined;
  }
}
