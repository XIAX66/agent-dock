import { RuntimeError, type TaskSupersession } from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from './types.js';

export interface ClosureSupersessionInput {
  /** 可传结构化对象，或快捷字符串（`atask_*` 内部事项 ID 或 `http(s)://` 外部链接）。 */
  supersededBy?: TaskSupersession | string;
  /** 扁平字段别名：指向取代它的内部事项 ID。 */
  supersededByTaskId?: string;
  /** 外部系统参考标识（工单/Issue/PR 编号或 `http(s)://` 链接）。 */
  externalRef?: string;
}

export interface ResolvedClosureSupersession {
  supersededBy?: TaskSupersession;
  externalRef?: string;
}

const MAX_REF_LENGTH = 500;
const MAX_NOTE_LENGTH = 300;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const URL_LIKE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FORBIDDEN_SCHEME = /^(javascript|data|vbscript|file):/i;

const invalid = (message: string) => new RuntimeError('INVALID_ASSISTANT_INPUT', message, 400);

export function hasClosureSupersessionInput(input?: ClosureSupersessionInput): boolean {
  if (!input) return false;
  return input.supersededBy !== undefined || input.supersededByTaskId !== undefined || input.externalRef !== undefined;
}

/**
 * 严格校验外部链接：仅允许合法的 `http:` / `https:` URL，拒绝空主机与内嵌凭据。
 */
export function validateExternalHttpUrl(raw: string, fieldName = 'supersededBy'): string {
  const trimmed = raw.trim();
  if (!trimmed) throw invalid(`${fieldName} 链接不能为空`);
  if (trimmed.length > MAX_REF_LENGTH) throw invalid(`${fieldName} 链接过长（最多 ${MAX_REF_LENGTH} 字符）`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalid(`${fieldName} 不是合法的 URL：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(`${fieldName} 仅支持 http:// 或 https:// 链接，收到：${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw invalid(`${fieldName} 缺少有效主机名：${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw invalid(`${fieldName} 不允许包含 URL 用户名或密码`);
  }
  return trimmed;
}

function isUrlCandidate(value: string): boolean {
  return URL_LIKE.test(value) || FORBIDDEN_SCHEME.test(value);
}

function validateTaskRef(
  rawId: string,
  selfTaskId: string,
  lookupTask: (id: string) => AssistantTask | undefined,
  fieldName = 'supersededBy'
): string {
  const id = rawId.trim();
  if (!id) throw invalid(`${fieldName} 事项 ID 不能为空`);
  if (id === selfTaskId) throw invalid('事项不能标记为被自己取代');
  const target = lookupTask(id);
  if (!target) throw invalid(`取代目标事项不存在：${id}`);
  return target.id;
}

function normalizeNote(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw invalid('supersededBy.note 必须是字符串');
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, MAX_NOTE_LENGTH) : undefined;
}

function normalizeExternalRef(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw invalid('externalRef 必须是字符串');
  const trimmed = raw.trim();
  if (!trimmed) throw invalid('externalRef 不能为空');
  if (trimmed.length > MAX_REF_LENGTH) throw invalid(`externalRef 过长（最多 ${MAX_REF_LENGTH} 字符）`);
  if (isUrlCandidate(trimmed)) {
    return validateExternalHttpUrl(trimmed, 'externalRef');
  }
  if (FORBIDDEN_SCHEME.test(trimmed)) {
    throw invalid(`externalRef 不允许危险协议：${trimmed}`);
  }
  return trimmed;
}

/**
 * 校验并规范化关闭时的取代/外部交接元数据。
 * - 内部事项引用必须存在且不能指向自身；
 * - 外部 URL 必须是合法的 http(s):// 链接；
 * - 同时提供 `supersededBy` 与 `externalRef` 时两者互补保存。
 */
export function resolveClosureSupersession(
  selfTaskId: string,
  input: ClosureSupersessionInput | undefined,
  lookupTask: (id: string) => AssistantTask | undefined
): ResolvedClosureSupersession {
  if (!hasClosureSupersessionInput(input)) return {};
  const externalRef = input!.externalRef !== undefined ? normalizeExternalRef(input!.externalRef) : undefined;
  const externalRefIsUrl = Boolean(externalRef && isUrlCandidate(externalRef));

  let supersededBy: TaskSupersession | undefined;

  if (input!.supersededBy !== undefined) {
    if (typeof input!.supersededBy === 'string') {
      const value = input!.supersededBy.trim();
      if (!value) throw invalid('supersededBy 不能为空');
      if (isUrlCandidate(value)) {
        const url = validateExternalHttpUrl(value, 'supersededBy');
        supersededBy = {
          kind: 'external',
          url,
          ...(externalRef && !externalRefIsUrl ? { id: externalRef } : {})
        };
      } else if (value.startsWith('atask_') || Boolean(lookupTask(value))) {
        const id = validateTaskRef(value, selfTaskId, lookupTask, 'supersededBy');
        supersededBy = {
          kind: 'task',
          id,
          ...(externalRef && externalRefIsUrl ? { url: externalRef } : {})
        };
      } else if (SCHEME_PREFIX.test(value)) {
        throw invalid(`supersededBy 仅支持 http:// 或 https:// 链接，或已存在的事项 ID（atask_*），收到：${value}`);
      } else {
        throw invalid(`supersededBy 必须是已存在的事项 ID（atask_*）或合法的 http(s):// 链接，收到：${value}`);
      }
    } else if (input!.supersededBy && typeof input!.supersededBy === 'object' && !Array.isArray(input!.supersededBy)) {
      const raw = input!.supersededBy as Partial<TaskSupersession>;
      const note = normalizeNote(raw.note);
      if (raw.kind === 'task') {
        if (typeof raw.id !== 'string' || !raw.id.trim()) {
          throw invalid('supersededBy.kind 为 task 时必须提供 id');
        }
        const id = validateTaskRef(raw.id, selfTaskId, lookupTask, 'supersededBy.id');
        const url = typeof raw.url === 'string' && raw.url.trim()
          ? validateExternalHttpUrl(raw.url, 'supersededBy.url')
          : (externalRefIsUrl ? externalRef : undefined);
        supersededBy = {
          kind: 'task',
          id,
          ...(url ? { url } : {}),
          ...(note ? { note } : {})
        };
      } else if (raw.kind === 'external') {
        const url = typeof raw.url === 'string' && raw.url.trim()
          ? validateExternalHttpUrl(raw.url, 'supersededBy.url')
          : (externalRefIsUrl ? externalRef : undefined);
        const rawId = typeof raw.id === 'string' ? raw.id.trim() : undefined;
        let id: string | undefined;
        if (rawId) {
          if (rawId.length > MAX_REF_LENGTH) throw invalid(`supersededBy.id 过长（最多 ${MAX_REF_LENGTH} 字符）`);
          if (isUrlCandidate(rawId)) {
            validateExternalHttpUrl(rawId, 'supersededBy.id');
          }
          id = rawId;
        } else if (externalRef && !externalRefIsUrl) {
          id = externalRef;
        }
        if (!url && !id) {
          throw invalid('supersededBy.kind 为 external 时必须提供 url 或 id');
        }
        supersededBy = {
          kind: 'external',
          ...(id ? { id } : {}),
          ...(url ? { url } : {}),
          ...(note ? { note } : {})
        };
      } else {
        throw invalid('supersededBy.kind 必须是 task 或 external');
      }
    } else {
      throw invalid('supersededBy 参数格式不合法');
    }
  }

  if (input!.supersededByTaskId !== undefined) {
    if (typeof input!.supersededByTaskId !== 'string') {
      throw invalid('supersededByTaskId 必须是字符串');
    }
    const id = validateTaskRef(input!.supersededByTaskId, selfTaskId, lookupTask, 'supersededByTaskId');
    if (supersededBy) {
      if (supersededBy.kind !== 'task') {
        throw invalid(`supersededBy（${supersededBy.kind}）与 supersededByTaskId（${id}）冲突`);
      }
      if (supersededBy.id !== id) {
        throw invalid(`supersededBy（${supersededBy.id}）与 supersededByTaskId（${id}）冲突`);
      }
    } else {
      supersededBy = {
        kind: 'task',
        id,
        ...(externalRefIsUrl ? { url: externalRef } : {})
      };
    }
  }

  if (!supersededBy && externalRef) {
    supersededBy = externalRefIsUrl
      ? { kind: 'external', url: externalRef }
      : { kind: 'external', id: externalRef };
  }

  return {
    ...(supersededBy ? { supersededBy } : {}),
    ...(externalRef ? { externalRef } : {})
  };
}
