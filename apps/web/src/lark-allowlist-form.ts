import {
  isValidLarkOpenId,
  normalizeLarkAllowlistEntryKey,
  normalizeLarkAllowlistNameKey
} from '@agent-dock/agent-dock-shared';
import type { LarkAllowedUser, LarkAllowlistValidateEntry } from './api';

export interface HydratedLarkAllowlistField {
  entries: string[];
  boundByEntry: Record<string, LarkAllowedUser>;
}

/**
 * 合并后端的已绑定 `users`（open_id）与待解析 `pendingNames`：
 * - 修复旧实现仅在 `pendingNames` 为空时才读取 `users` 导致已绑定成员在部分未解析时被隐藏的问题；
 * - 若已绑定成员中有重名或裸 `open_id`（`name === openId`），直接以 `openId` 作为条目标识防冲突；
 * - 随后追加未重复的待解析姓名条目。
 */
export function hydrateLarkAllowlistField(
  users: readonly LarkAllowedUser[] | undefined,
  pendingNames: readonly string[] | undefined
): HydratedLarkAllowlistField {
  const entries: string[] = [];
  const boundByEntry: Record<string, LarkAllowedUser> = {};
  const seenKeys = new Set<string>();
  const validUsers = (users ?? []).filter(user => user && isValidLarkOpenId(user.openId));

  const nameCounts = new Map<string, number>();
  for (const user of validUsers) {
    const cleanName = user.name?.trim();
    if (!cleanName || cleanName === user.openId) continue;
    const key = normalizeLarkAllowlistNameKey(cleanName);
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  for (const user of validUsers) {
    const cleanOpenId = user.openId.trim();
    const cleanName = user.name?.trim() || cleanOpenId;
    const nameKey = normalizeLarkAllowlistNameKey(cleanName);
    const useOpenIdAsEntry = cleanName === cleanOpenId || (nameCounts.get(nameKey) ?? 0) > 1;
    const entry = useOpenIdAsEntry ? cleanOpenId : cleanName;
    const entryKey = normalizeLarkAllowlistEntryKey(entry);
    if (seenKeys.has(entryKey)) continue;
    seenKeys.add(entryKey);
    entries.push(entry);
    boundByEntry[entry] = { openId: cleanOpenId, name: cleanName };
  }

  for (const raw of pendingNames ?? []) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const entryKey = normalizeLarkAllowlistEntryKey(trimmed);
    if (seenKeys.has(entryKey)) continue;
    seenKeys.add(entryKey);
    entries.push(trimmed);
  }

  return { entries, boundByEntry };
}

/**
 * 将表单白名单条目拆分为后端保存格式 `{ users, names }`：
 * - 已绑定成员（或直填 `ou_*`）写入 `users` 立即生效；
 * - 其余待解析姓名写入 `names`。
 */
export function buildLarkAllowlistSavePayload(
  entries: readonly string[],
  boundByEntry: Readonly<Record<string, LarkAllowedUser>>
): { users: LarkAllowedUser[]; names: string[] } {
  const usersMap = new Map<string, LarkAllowedUser>();
  const namesMap = new Map<string, string>();

  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const bound = boundByEntry[entry];
    if (bound && isValidLarkOpenId(bound.openId)) {
      const openId = bound.openId.trim();
      usersMap.set(openId, { openId, name: bound.name?.trim() || openId });
      continue;
    }
    if (isValidLarkOpenId(entry)) {
      if (!usersMap.has(entry)) {
        usersMap.set(entry, { openId: entry, name: entry });
      }
      continue;
    }
    const nameKey = normalizeLarkAllowlistNameKey(entry);
    if (!namesMap.has(nameKey)) {
      namesMap.set(nameKey, entry);
    }
  }

  return {
    users: [...usersMap.values()],
    names: [...namesMap.values()]
  };
}

/**
 * 清理已被移除条目对应的绑定元数据，避免残留无用映射影响脏检测。
 */
export function pruneAllowlistBindings(
  entries: readonly string[],
  boundByEntry: Readonly<Record<string, LarkAllowedUser>>
): Record<string, LarkAllowedUser> {
  const entrySet = new Set(entries);
  const next: Record<string, LarkAllowedUser> = {};
  for (const [entry, user] of Object.entries(boundByEntry)) {
    if (entrySet.has(entry)) next[entry] = user;
  }
  return next;
}

/**
 * 处理「从群成员直选」或「重名消歧点选候选」：
 * - 指定 `replaceEntry` 时，原地将该重名条目替换为明确 `openId` 并写入绑定信息；
 * - 未指定 `replaceEntry` 时，若该 `openId` 已在名单中则移除（toggle），否则安全加入并绑定 `openId`。
 */
export function applyAllowlistMemberSelection(params: {
  entries: readonly string[];
  boundByEntry: Readonly<Record<string, LarkAllowedUser>>;
  member: LarkAllowedUser;
  replaceEntry?: string;
}): HydratedLarkAllowlistField {
  const openId = params.member.openId.trim();
  const name = params.member.name.trim() || openId;
  const member: LarkAllowedUser = { openId, name };

  if (params.replaceEntry) {
    const nextEntries: string[] = [];
    const nextBound: Record<string, LarkAllowedUser> = { ...params.boundByEntry };
    delete nextBound[params.replaceEntry];
    let inserted = false;
    for (const item of params.entries) {
      if (item === params.replaceEntry) {
        if (!inserted && !nextEntries.includes(openId)) {
          nextEntries.push(openId);
          inserted = true;
        }
        continue;
      }
      // 避免已有同一 open_id 的旧条目重复存在
      const bound = nextBound[item];
      if (item === openId || bound?.openId === openId) {
        delete nextBound[item];
        continue;
      }
      nextEntries.push(item);
    }
    if (!inserted && !nextEntries.includes(openId)) {
      nextEntries.push(openId);
    }
    nextBound[openId] = member;
    return {
      entries: nextEntries,
      boundByEntry: pruneAllowlistBindings(nextEntries, nextBound)
    };
  }

  // Toggle 模式：若该 openId 已存在，则取消选中
  const existingEntry = params.entries.find(item => item === openId || params.boundByEntry[item]?.openId === openId);
  if (existingEntry) {
    const nextEntries = params.entries.filter(item => item !== existingEntry);
    return {
      entries: nextEntries,
      boundByEntry: pruneAllowlistBindings(nextEntries, params.boundByEntry)
    };
  }

  const nameKey = normalizeLarkAllowlistNameKey(name);
  const nameCollision = name === openId || params.entries.some(item => {
    const itemName = params.boundByEntry[item]?.name ?? item;
    return normalizeLarkAllowlistNameKey(itemName) === nameKey;
  });
  const newEntry = nameCollision ? openId : name;
  const nextEntries = [...params.entries, newEntry];
  const nextBound = { ...params.boundByEntry, [newEntry]: member };
  return {
    entries: nextEntries,
    boundByEntry: pruneAllowlistBindings(nextEntries, nextBound)
  };
}

/**
 * 将「校验名单」返回中已确认唯一匹配或补全姓名的 `open_id` 写入绑定映射，保存时可直接持久化。
 */
export function applyAllowlistValidationBindings(params: {
  entries: readonly string[];
  boundByEntry: Readonly<Record<string, LarkAllowedUser>>;
  results: readonly LarkAllowlistValidateEntry[];
}): Record<string, LarkAllowedUser> {
  const nextBound: Record<string, LarkAllowedUser> = { ...params.boundByEntry };
  const entryByKey = new Map<string, string>();
  for (const entry of params.entries) {
    entryByKey.set(normalizeLarkAllowlistEntryKey(entry), entry);
  }
  for (const item of params.results) {
    if ((item.status !== 'matched' && item.status !== 'direct_open_id') || !item.user || !isValidLarkOpenId(item.user.openId)) {
      continue;
    }
    const matchedEntry = entryByKey.get(normalizeLarkAllowlistEntryKey(item.input));
    if (!matchedEntry) continue;
    nextBound[matchedEntry] = {
      openId: item.user.openId.trim(),
      name: item.user.name?.trim() || item.user.openId.trim()
    };
  }
  return pruneAllowlistBindings(params.entries, nextBound);
}

/** 稳定序列化绑定集合用于脏状态对比。 */
export function serializeAllowlistBindings(boundByEntry: Readonly<Record<string, LarkAllowedUser>>): Array<[string, string]> {
  return Object.entries(boundByEntry)
    .map(([entry, user]): [string, string] => [entry, user.openId])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
}

/** 紧凑展示长 `ou_` open_id，完整值通过 title 悬浮查看。 */
export function abbreviateLarkOpenId(openId: string): string {
  const trimmed = openId.trim();
  if (trimmed.length <= 16) return trimmed;
  return `${trimmed.slice(0, 9)}…${trimmed.slice(-4)}`;
}
