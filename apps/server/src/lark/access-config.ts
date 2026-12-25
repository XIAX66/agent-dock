import { isValidLarkOpenId, type ConfigRepository } from '@agent-dock/agent-dock-shared';
import { larkBotsConfigKey, readLarkConfigState, type LarkAllowedUser, type StoredLarkConfig } from './config.js';
import { LarkServiceError, type LarkCardService, type LarkChatMemberType } from './service.js';

type Actor = 'user' | 'bot' | 'operator';
type UsersKey = 'allowedUsers' | 'allowedBots' | 'highRiskAllowedUsers';
type NamesKey = 'allowedUserNames' | 'allowedBotNames' | 'highRiskAllowedUserNames';
type PendingList = { usersKey: UsersKey; namesKey: NamesKey; names: string[] };
type AccessLog = { warn(details: unknown, message?: string): void };

export type LarkAccessResolveService = Pick<LarkCardService, 'resolveChatUsersByNames'>
  & Partial<Pick<LarkCardService, 'resolveChatUsersByNamesDetailed'>>;

export interface ResolveLarkAccessConfigOptions {
  /** 可选：当前触发者 open_id；若已存在于已绑定集合中，可跳过对残余未命中姓名的重复扫群。 */
  actorOpenId?: string;
  log?: AccessLog;
}

function mergeAllowedUsers(existing: readonly LarkAllowedUser[], additions: readonly LarkAllowedUser[]): LarkAllowedUser[] {
  const map = new Map<string, LarkAllowedUser>();
  for (const user of existing) {
    const openId = user.openId?.trim();
    if (!openId || !isValidLarkOpenId(openId)) continue;
    map.set(openId, { openId, name: user.name?.trim() || openId });
  }
  for (const user of additions) {
    const openId = user.openId?.trim();
    if (!openId || !isValidLarkOpenId(openId)) continue;
    const prev = map.get(openId);
    const nextName = user.name?.trim() || openId;
    if (!prev || (prev.name === prev.openId && nextName !== openId)) {
      map.set(openId, { openId, name: nextName });
    }
  }
  return [...map.values()];
}

function pendingLists(config: StoredLarkConfig, actor: Actor, actorOpenId?: string): PendingList[] {
  const lists: PendingList[] = [];
  const cleanActor = actorOpenId?.trim();
  const restricted = Boolean(config.allowedUsers?.length || config.allowedEmails?.length || config.allowedUserNames?.length);
  if (
    actor !== 'bot'
    && config.allowedUserNames?.length
    && !(cleanActor && config.allowedUsers?.some(user => user.openId === cleanActor))
  ) {
    lists.push({ usersKey: 'allowedUsers', namesKey: 'allowedUserNames', names: config.allowedUserNames });
  }
  // 卡片操作人尚未确认类型，先独立判断成员名单，不能被无关机器人配置阻断。
  if (
    actor === 'bot'
    && restricted
    && config.peerBotsAllowed === false
    && config.allowedBotNames?.length
    && !(cleanActor && config.allowedBots?.some(bot => bot.openId === cleanActor))
  ) {
    lists.push({ usersKey: 'allowedBots', namesKey: 'allowedBotNames', names: config.allowedBotNames });
  }
  if (
    actor === 'user'
    && config.gateEnabled
    && config.highRiskAllowedUserNames?.length
    && !(cleanActor && config.highRiskAllowedUsers?.some(user => user.openId === cleanActor))
  ) {
    lists.push({ usersKey: 'highRiskAllowedUsers', namesKey: 'highRiskAllowedUserNames', names: config.highRiskAllowedUserNames });
  }
  return lists;
}

function currentConfig(configs: StoredLarkConfig[], snapshot: StoredLarkConfig) {
  const current = configs.find(config => config.appId === snapshot.appId);
  if (!current || current.appSecret !== snapshot.appSecret) throw new LarkServiceError('LARK_ACCESS_CONFIG_CHANGED', '机器人配置已删除或凭证已更新，请重新发起操作', 409);
  return current;
}

export async function readLarkAccessConfig(config: StoredLarkConfig, repository?: ConfigRepository) {
  return repository ? currentConfig((await readLarkConfigState(repository)).configs, config) : config;
}

/** 判断飞书错误是否属于 OpenAPI 权限不足（用于区分「缺权限」与「群成员已成功拉取但名字未命中」）。 */
export function isLarkOpenApiPermissionError(error: unknown): boolean {
  if (!(error instanceof LarkServiceError)) return false;
  if (error.code === 'LARK_USER_NAME_PERMISSION_REQUIRED' || error.code === 'LARK_EMAIL_PERMISSION_REQUIRED') return true;
  if (error.code !== 'LARK_OPENAPI_ERROR') return false;
  const upstreamCode = Number(error.details?.upstreamCode);
  const httpStatus = Number(error.details?.httpStatus);
  const violations = error.details?.permissionViolations;
  if (Array.isArray(violations) && violations.length > 0) return true;
  if (httpStatus === 403 || upstreamCode === 99991672 || upstreamCode === 99991663 || upstreamCode === 99991668) return true;
  return /permission|scope|authority|无权限|权限/i.test(error.message);
}

/**
 * 拆清白名单解析失败的真实原因：
 * 绝不在群成员已成功读取（仅因姓名未找到或重名）时误导用户排查 OpenAPI 权限。
 */
export function formatLarkAllowlistFailureMessage(error: unknown, appId?: string): { title: string; markdown: string } {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const authUrl = appId && /^cli_[\w-]+$/.test(appId.trim())
    ? `https://open.larkoffice.com/app/${encodeURIComponent(appId.trim())}/auth`
    : undefined;

  if (error instanceof LarkServiceError) {
    if (error.code === 'LARK_USER_NAME_NOT_FOUND') {
      const scannedChats = Number(error.details?.scannedChats);
      const scannedMembers = Number(error.details?.scannedMembers);
      if (Number.isFinite(scannedChats) && scannedChats === 0) {
        return {
          title: '白名单成员未找到',
          markdown: [
            '**白名单按姓名查找未命中。**',
            '',
            rawMessage,
            '',
            '机器人当前尚未加入任何群聊，无法按姓名反查成员。请将机器人拉入包含该成员的群，或在机器人设置中直接填写成员的 `ou_` 开头成员 ID（纯私聊场景同样生效）。'
          ].join('\n')
        };
      }
      if (Number.isFinite(scannedChats) && scannedChats > 0) {
        const scannedDetail = Number.isFinite(scannedMembers)
          ? `已成功读取 ${scannedChats} 个群（共 ${scannedMembers} 位成员），并非飞书接口权限问题。`
          : `已成功读取 ${scannedChats} 个群的成员列表，并非飞书接口权限问题。`;
        return {
          title: '白名单成员未找到',
          markdown: [
            '**白名单中的姓名未在群成员中找到。**',
            '',
            rawMessage,
            '',
            `${scannedDetail}请核对是否误填了邮箱/账号前缀而非飞书显示姓名，确认目标成员与机器人至少同在一个群中；也可直接在设置页填写 \`ou_\` 开头成员 ID，并点击「校验名单」确认。`
          ].join('\n')
        };
      }
      return {
        title: '白名单成员未找到',
        markdown: [
          '**白名单中的姓名未在群成员中找到。**',
          '',
          rawMessage,
          '',
          '请核对飞书显示姓名是否准确、确认目标成员与机器人至少同在一个群中，或直接在设置页填写 `ou_` 开头成员 ID。'
        ].join('\n')
      };
    }

    if (error.code === 'LARK_USER_NAME_AMBIGUOUS') {
      return {
        title: '白名单存在重名成员',
        markdown: [
          '**白名单姓名存在重名，已按安全策略拒绝访问。**',
          '',
          rawMessage,
          '',
          '群成员列表已成功读取（并非权限问题），但同名成员无法自动区分。请前往机器人设置页点击「校验名单」一键选择目标成员，或直接改填 `ou_` 开头成员 ID。'
        ].join('\n')
      };
    }

    if (error.code === 'INVALID_LARK_ALLOWLIST_ENTRY') {
      return {
        title: '白名单格式无效',
        markdown: [
          '**白名单包含不支持的条目格式。**',
          '',
          rawMessage,
          '',
          '请前往机器人设置页移除无效条目，改填飞书显示姓名或 `ou_` 开头成员 ID。'
        ].join('\n')
      };
    }

    if (error.code === 'LARK_MEMBER_LIST_TRUNCATED' || error.code === 'LARK_NAME_RESOLUTION_LIMIT') {
      return {
        title: '白名单扫描受限',
        markdown: [
          '**无法通过扫群完整解析白名单姓名。**',
          '',
          rawMessage,
          '',
          '建议在机器人设置页直接填写成员的 `ou_` 开头成员 ID（无需扫描群成员，即配即用）。'
        ].join('\n')
      };
    }

    if (isLarkOpenApiPermissionError(error)) {
      const linkLine = authUrl ? `\n\n[打开当前机器人的权限配置](${authUrl})` : '';
      return {
        title: '白名单读取权限不足',
        markdown: [
          '**机器人缺少读取群成员的飞书权限，暂时无法按姓名校验白名单。**',
          '',
          rawMessage,
          '',
          `请为应用开通 \`im:chat:read\` 与 \`im:chat.members:read\` 权限并发布版本；或者直接在机器人设置页改填 \`ou_\` 开头成员 ID 以跳过群成员扫描。${linkLine}`
        ].join('\n')
      };
    }
  }

  return {
    title: '白名单身份解析失败',
    markdown: [
      '**暂时无法验证白名单身份。**',
      '',
      rawMessage,
      '',
      '请检查机器人白名单设置（或改填 `ou_` 开头成员 ID）后重试。'
    ].join('\n')
  };
}

/**
 * 首次解析必须原子持久化后才能授权；同版本的并发解析采用先写入的绑定。
 *
 * 局部容错与安全底线（Issue #190）：
 * - 单条姓名未命中或重名时，保留已成功解析的成员与既有/直填 `open_id` 集合正常生效，仅对异常条目记结构化告警；
 * - 未命中/重名条目留在 `namesKey` 中以便管理员可见与后续补齐，绝不自动放宽权限；
 * - 若受限名单解析后无任何有效成员（`combinedUsers.length === 0`），严格 fail-closed（主名单抛错拦截，高危名单保留未解析态令 `highRiskAuthorized = false`）。
 */
export async function resolveLarkAccessConfig(
  config: StoredLarkConfig,
  service: LarkAccessResolveService,
  actor: Actor,
  repository?: ConfigRepository,
  options?: ResolveLarkAccessConfigOptions
): Promise<StoredLarkConfig> {
  let state = repository ? await readLarkConfigState(repository) : undefined;
  const initial = state ? currentConfig(state.configs, config) : config;
  const pending = pendingLists(initial, actor, options?.actorOpenId);
  if (!pending.length) return initial;
  if (!repository?.compareAndSet || !state) throw new LarkServiceError('LARK_BINDING_STORAGE_UNAVAILABLE', '当前存储不支持原子保存身份绑定，无法安全授权', 503);

  const updates = new Map<UsersKey, { users: LarkAllowedUser[]; remainingNames: string[] }>();
  for (const list of pending) {
    const existingUsers = initial[list.usersKey] ?? [];
    const memberTypes: LarkChatMemberType[] = list.usersKey === 'allowedBots' ? ['bot'] : ['user'];

    if (typeof service.resolveChatUsersByNamesDetailed === 'function') {
      const detail = await service.resolveChatUsersByNamesDetailed(list.names, memberTypes);
      const validResolved = detail.resolved.filter(user => isValidLarkOpenId(user.openId));
      const combinedUsers = mergeAllowedUsers(existingUsers, validResolved);
      const remainingNames = detail.entries
        .filter(entry => entry.status === 'not_found' || entry.status === 'ambiguous' || entry.status === 'invalid')
        .map(entry => entry.input);
      const invalidEntries = detail.entries
        .filter(entry => entry.status === 'invalid')
        .map(entry => entry.input);

      if (remainingNames.length > 0 || detail.truncatedChats.length > 0) {
        options?.log?.warn(
          {
            event: 'lark_allowlist_partial_unresolved',
            appId: initial.appId,
            listKey: list.namesKey,
            resolvedCount: validResolved.length,
            combinedCount: combinedUsers.length,
            missing: detail.missing,
            ambiguous: detail.ambiguous.map(item => ({ name: item.name, candidateCount: item.candidates.length })),
            invalid: invalidEntries,
            scannedChats: detail.scannedChats,
            scannedMembers: detail.scannedMembers,
            truncatedChats: detail.truncatedChats
          },
          combinedUsers.length > 0
            ? '飞书白名单存在未命中或重名条目，已保留有效成员生效并跳过异常条目'
            : '飞书白名单未能解析出任何有效成员，已按安全策略保持 fail-closed 拦截'
        );
      }

      if (combinedUsers.length === 0) {
        // 高危白名单全未命中时不阻断普通对话，保留 highRiskAllowedUserNames 非空以令高危门禁严格 fail-closed。
        if (list.usersKey === 'highRiskAllowedUsers') {
          continue;
        }
        if (detail.ambiguous.length > 0 && detail.missing.length === 0 && invalidEntries.length === 0) {
          throw new LarkServiceError(
            'LARK_USER_NAME_AMBIGUOUS',
            `以下姓名对应多个不同成员，无法安全选择：${detail.ambiguous.map(item => item.name).join('、')}`,
            409,
            {
              ambiguous: detail.ambiguous,
              scannedChats: detail.scannedChats,
              scannedMembers: detail.scannedMembers,
              truncatedChats: detail.truncatedChats
            }
          );
        }
        if (detail.missing.length > 0) {
          throw new LarkServiceError(
            'LARK_USER_NAME_NOT_FOUND',
            detail.scannedChats === 0
              ? `机器人尚未加入任何群聊，无法按姓名找到成员：${detail.missing.join('、')}`
              : `已在 ${detail.scannedChats} 个群中查找，找不到成员：${detail.missing.join('、')}`,
            409,
            {
              missing: detail.missing,
              ambiguous: detail.ambiguous,
              invalid: invalidEntries,
              scannedChats: detail.scannedChats,
              scannedMembers: detail.scannedMembers,
              truncatedChats: detail.truncatedChats
            }
          );
        }
        if (invalidEntries.length > 0) {
          const firstInvalid = detail.entries.find(entry => entry.status === 'invalid');
          throw new LarkServiceError(
            'INVALID_LARK_ALLOWLIST_ENTRY',
            firstInvalid?.reason ?? `白名单条目格式无效：${invalidEntries.join('、')}`,
            400,
            { invalid: invalidEntries, scannedChats: detail.scannedChats, scannedMembers: detail.scannedMembers }
          );
        }
        if (detail.truncatedChats.length > 0) {
          throw new LarkServiceError(
            'LARK_MEMBER_LIST_TRUNCATED',
            `群“${detail.truncatedChats[0]}”的成员列表被飞书安全策略截断，无法可靠解析姓名`,
            409,
            { truncatedChats: detail.truncatedChats, scannedChats: detail.scannedChats, scannedMembers: detail.scannedMembers }
          );
        }
        throw new LarkServiceError('LARK_BINDING_EMPTY', '姓名解析未返回有效身份，无法安全授权', 409);
      }

      if (validResolved.length > 0 || remainingNames.length !== list.names.length) {
        updates.set(list.usersKey, { users: combinedUsers, remainingNames });
      }
      continue;
    }

    // 兼容仅实现了 resolveChatUsersByNames 的轻量服务/单测桩：同样优先识别 ou_* 直填。
    const directUsers: LarkAllowedUser[] = [];
    const lookupNames: string[] = [];
    for (const raw of list.names) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (isValidLarkOpenId(trimmed)) directUsers.push({ openId: trimmed, name: trimmed });
      else lookupNames.push(trimmed);
    }

    let resolvedFromNames: LarkAllowedUser[] = [];
    let unresolvedLookupNames: string[] = [];
    if (lookupNames.length > 0) {
      try {
        resolvedFromNames = list.usersKey === 'allowedBots'
          ? await service.resolveChatUsersByNames(lookupNames, ['bot'])
          : await service.resolveChatUsersByNames(lookupNames);
        if (resolvedFromNames.some(user => !user.openId)) {
          throw new LarkServiceError('LARK_BINDING_EMPTY', '姓名解析未返回有效身份，无法安全授权', 409);
        }
      } catch (error) {
        const preBound = mergeAllowedUsers(existingUsers, directUsers);
        const partialRecoverable = error instanceof LarkServiceError
          && (error.code === 'LARK_USER_NAME_NOT_FOUND' || error.code === 'LARK_USER_NAME_AMBIGUOUS');
        if (preBound.length > 0 && partialRecoverable) {
          unresolvedLookupNames = lookupNames;
          options?.log?.warn(
            {
              event: 'lark_allowlist_partial_unresolved',
              appId: initial.appId,
              listKey: list.namesKey,
              errorCode: error.code,
              unresolved: lookupNames,
              combinedCount: preBound.length
            },
            '飞书白名单部分姓名解析失败，已保留已绑定/直填 open_id 成员生效'
          );
        } else {
          throw error;
        }
      }
    }

    const combinedUsers = mergeAllowedUsers(existingUsers, [...directUsers, ...resolvedFromNames]);
    if (!combinedUsers.length) throw new LarkServiceError('LARK_BINDING_EMPTY', '姓名解析未返回有效身份，无法安全授权', 409);
    if (directUsers.length > 0 || resolvedFromNames.length > 0 || unresolvedLookupNames.length !== list.names.length) {
      updates.set(list.usersKey, { users: combinedUsers, remainingNames: unresolvedLookupNames });
    }
  }

  if (updates.size === 0) return initial;

  for (let attempt = 0; attempt < 5; attempt++) {
    const current = currentConfig(state.configs, config);
    if (current.revision !== initial.revision) throw new LarkServiceError('LARK_ACCESS_CONFIG_CHANGED', '身份解析期间配置已更新，请重新发起操作', 409);
    const resolved = { ...current };
    let changed = false;
    for (const list of pending) {
      const update = updates.get(list.usersKey);
      if (!update) continue;
      if (!current[list.namesKey]?.length) continue; // 另一实例已经持久化，采用已固定的身份。
      if (JSON.stringify(current[list.namesKey]) !== JSON.stringify(list.names)) {
        // 同一 revision 下只可能是另一并发解析器已写回部分绑定，采用先写入的结果。
        if ((current[list.usersKey]?.length ?? 0) > (initial[list.usersKey]?.length ?? 0)) continue;
        throw new LarkServiceError('LARK_ACCESS_CONFIG_CHANGED', '白名单已更新，请重新发起操作', 409);
      }
      resolved[list.usersKey] = update.users;
      resolved[list.namesKey] = update.remainingNames;
      changed = true;
    }
    if (!changed) return current;
    const configs = state.configs.map(item => item.appId === config.appId ? resolved : item);
    if (await repository.compareAndSet(larkBotsConfigKey, state.raw, JSON.stringify(configs))) return resolved;
    state = await readLarkConfigState(repository);
  }
  throw new LarkServiceError('LARK_BINDING_CONFLICT', '身份绑定正在被并发更新，请重试操作', 409);
}

export interface OperatorAccessInput {
  config: StoredLarkConfig;
  operatorOpenId?: string;
  /** 飞书事件的 operator_type；未提供时 230001 一律 fail-closed，调用方必须显式声明身份。 */
  operatorType?: 'user' | 'bot' | 'app' | 'unknown';
  /** operatorOpenId 的实际来源字段；白名单只存 open_id。 */
  operatorIdentity?: 'open_id' | 'user_id' | 'union_id' | 'app_id';
  chatId?: string;
  service: Pick<LarkCardService, 'getUserEmails'> & LarkAccessResolveService;
  repository?: ConfigRepository;
  log?: AccessLog;
}

/**
 * 机器人操作人（卡片按钮、reaction 触发）的访问校验。
 *
 * 这是唯一的权限实现：消息入口 `LarkMessageCoordinator`、卡片回调、表情触发都必须走这里，
 * 否则「仅邮箱」「仅姓名」「peer bot」这些配置会在不同入口出现不同结论。
 */
export async function isLarkOperatorAllowed(input: OperatorAccessInput): Promise<boolean> {
  let config = input.config;
  try {
    config = await readLarkAccessConfig(config, input.repository);
  } catch (error) {
    input.log?.warn({ error, operatorOpenId: input.operatorOpenId, chatId: input.chatId }, '读取卡片操作人权限失败，按无权限处理');
    return false;
  }
  const restricted = Boolean(config.allowedUsers?.length || config.allowedEmails?.length || config.allowedUserNames?.length);
  if (!restricted) return true;
  if (!input.operatorOpenId) return false;
  // 白名单只保存 open_id / app 的 open_id。user_id/union_id 无法安全匹配，
  // 受限名单下必须 fail-closed，不能因为“看起来像 open_id”就放行。
  if (input.operatorIdentity && input.operatorIdentity !== 'open_id' && input.operatorIdentity !== 'app_id') return false;
  if (config.allowedUsers?.some(user => user.openId === input.operatorOpenId) || config.allowedBots?.some(bot => bot.openId === input.operatorOpenId)) return true;
  // 两种身份分开解析：一类名单失败不能阻断另一类已经确定的授权。
  try {
    config = await resolveLarkAccessConfig(config, input.service, 'operator', input.repository, {
      actorOpenId: input.operatorOpenId,
      ...(input.log ? { log: input.log } : {})
    });
    if (config.allowedUsers?.some(user => user.openId === input.operatorOpenId)) return true;
  } catch (error) {
    if (error instanceof LarkServiceError && error.code === 'LARK_ACCESS_CONFIG_CHANGED') return false;
    input.log?.warn({ error, operatorOpenId: input.operatorOpenId, chatId: input.chatId }, '卡片成员姓名解析失败，继续独立判断机器人身份');
  }
  try {
    config = await resolveLarkAccessConfig(config, input.service, 'bot', input.repository, {
      actorOpenId: input.operatorOpenId,
      ...(input.log ? { log: input.log } : {})
    });
    if (config.allowedBots?.some(bot => bot.openId === input.operatorOpenId)) return true;
  } catch (error) {
    if (error instanceof LarkServiceError && error.code === 'LARK_ACCESS_CONFIG_CHANGED') return false;
    input.log?.warn({ error, operatorOpenId: input.operatorOpenId, chatId: input.chatId }, '卡片机器人姓名解析失败，继续判断已有邮箱策略');
  }
  const allowedUsers = config.allowedUsers ?? [];
  const allowedEmails = config.allowedEmails ?? [];
  const allowedBots = config.allowedBots ?? [];
  const peerBotsAllowed = config.peerBotsAllowed !== false;
  const accessRestricted = allowedUsers.length > 0 || allowedEmails.length > 0 || Boolean(config.allowedUserNames?.length);
  if (!accessRestricted) return true;
  if (!input.operatorOpenId) return false;
  if (allowedUsers.some(user => user.openId === input.operatorOpenId)) return true;
  if (allowedBots.some(bot => bot.openId === input.operatorOpenId)) return true;
  try {
    const emails = await input.service.getUserEmails(input.operatorOpenId);
    return emails.some(email => allowedEmails.includes(email));
  } catch (error) {
    // 通讯录 API 找不到该 open_id 对应的用户（Feishu 错误码 230001）。
    // 只有明确是 bot/app 才能走 peerBotsAllowed；human/unknown 必须 fail-closed，
    // 否则“不在通讯录可见范围的人类”会被当成 peer bot 放行。
    // 调用方必须显式声明操作人类型（卡片回调固定传 'user'），这里不再有默认放行分支。
    const upstreamCode = error instanceof LarkServiceError ? Number(error.details?.upstreamCode) : undefined;
    if (upstreamCode === 230001) {
      return input.operatorType === 'bot' || input.operatorType === 'app' ? peerBotsAllowed : false;
    }
    input.log?.warn({ error, operatorOpenId: input.operatorOpenId, upstreamCode }, '获取卡片操作人邮箱失败，按无权限处理');
    return false;
  }
}
