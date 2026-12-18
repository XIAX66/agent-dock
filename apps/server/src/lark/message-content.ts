export type LarkResourceType = 'image' | 'file';

export interface LarkMessageResource {
  /** 引用附件必须从原始消息下载，而非当前回复。 */
  messageId?: string;
  key: string;
  type: LarkResourceType;
  label: string;
  fileName?: string;
}

export interface ParsedLarkMessage {
  text: string;
  resources: LarkMessageResource[];
}

/**
 * 合并转发（merge_forward）消息需要通过 message_id 拉取被转发的子消息列表。
 * 该回调由调用方注入，返回该消息 API 响应中的全部 items（首条为合并转发消息本身，其余为被转发的子消息）。
 */
export interface LarkMessageItemsFetcher {
  (messageId: string): Promise<Array<{ messageId: string; messageType: string; content: string; sender?: { name?: string }; upperMessageId?: string }>>;
}

export interface ParseLarkMessageOptions {
  messageId?: string;
  fetchMessageItems?: LarkMessageItemsFetcher;
  /** 是否已尝试通过 raw_card_content 回拉但仍失败/降级回壳，用于区分警示措辞。 */
  rawFetchFailed?: boolean;
  /** 当前会话是否具备 group message <message_id> 能力（默认 true；仅明确关闭时省略该命令指引）。 */
  canUseGroupMessage?: boolean;
  /** 正则 / Watch / /btw 预解析等规则匹配场景跳过追加降级提示，避免关键词误命中。 */
  omitDowngradedCardHint?: boolean;
}

const asRecord = (value: unknown): Record<string, any> | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, any>
  : undefined;

const parseJson = (content: string): Record<string, any> | undefined => {
  try { return asRecord(JSON.parse(content)); }
  catch { return undefined; }
};

const CARD2_UPGRADE_PLACEHOLDER_ZH_RE = /(?:请|請)?(?:升级|升級)(?:至|到)?(?:最新|新)?版本(?:客户端|客戶端|应用|應用)?|(?:请|請)(?:升级|升級)(?:客户端|客戶端|应用|應用)/i;
const CARD2_UPGRADE_PLACEHOLDER_EN_RE = /(?:upgrade|update)[^.\n]{0,40}(?:latest|new(?:er)?\s+version|app\s+version|client)/i;
const CARD2_UPGRADE_PLACEHOLDER_RE = new RegExp(
  [
    // 简体 / 繁体中文：请升级（至/到）最新版本客户端 / 请升级客户端 / 升级至最新版本
    '(?:请|請)?(?:升级|升級)(?:至|到)?(?:最新|新)?版本(?:客户端|客戶端|应用|應用)?',
    '(?:请|請)(?:升级|升級)(?:客户端|客戶端|应用|應用)',
    // 英文：Upgrade/Update to the latest app version / client / newer version（有无 please 均可）
    '(?:upgrade|update)[^.\\n]{0,40}(?:latest|new(?:er)?\\s+version|app\\s+version|client)',
    // 日文：最新バージョンにアップグレード / アップデート / 更新
    '最新バージョン[^。\\n]{0,30}(?:アップグレード|アップデート|更新)',
    '(?:アップグレード|アップデート)[^。\\n]{0,30}(?:最新|コンテンツ)',
    // 韩文：최신 버전으로 업그레이드 / 업데이트
    '최신\\s*버전[^.\\n]{0,30}(?:업그레이드|업데이트)'
  ].join('|'),
  'i'
);

function detectCard2UpgradePlaceholderLang(elements: unknown): 'zh' | 'en' | undefined {
  if (!Array.isArray(elements)) return undefined;
  let detected: 'zh' | 'en' | undefined;
  for (const item of elements) {
    if (Array.isArray(item)) {
      const nested = detectCard2UpgradePlaceholderLang(item);
      if (nested === 'zh') return 'zh';
      if (nested === 'en') detected = 'en';
      continue;
    }
    const node = asRecord(item);
    if (!node) continue;
    const tag = String(node.tag ?? '');
    if (tag === 'text' || tag === 'plain_text') {
      const text = String(node.text ?? node.content ?? '');
      if (CARD2_UPGRADE_PLACEHOLDER_ZH_RE.test(text)) return 'zh';
      if (CARD2_UPGRADE_PLACEHOLDER_EN_RE.test(text)) {
        detected = 'en';
      }
    }
    if (Array.isArray(node.elements)) {
      const nested = detectCard2UpgradePlaceholderLang(node.elements);
      if (nested === 'zh') return 'zh';
      if (nested === 'en') detected = 'en';
    }
  }
  return detected;
}

function hasCard2UpgradePlaceholder(elements: unknown): boolean {
  if (!Array.isArray(elements)) return false;
  for (const item of elements) {
    if (Array.isArray(item)) {
      if (hasCard2UpgradePlaceholder(item)) return true;
      continue;
    }
    const node = asRecord(item);
    if (!node) continue;
    const tag = String(node.tag ?? '');
    if (tag === 'text' || tag === 'plain_text') {
      const text = String(node.text ?? node.content ?? '');
      if (CARD2_UPGRADE_PLACEHOLDER_RE.test(text)) return true;
    }
    if (Array.isArray(node.elements) && hasCard2UpgradePlaceholder(node.elements)) return true;
  }
  return false;
}

function formatDowngradedCard2Hint(options: {
  messageId?: string;
  rawFetchFailed?: boolean;
  canUseGroupMessage?: boolean;
  lang: 'zh' | 'en';
}): string {
  const messageId = options.messageId?.trim();
  const canUseGroupMessage = options.canUseGroupMessage !== false;

  if (options.lang === 'en') {
    const warning = '⚠️ Feishu Card 2.0 Downgraded Shell: The placeholder text above ("Upgrade to the latest app version to view the content") is a Feishu downgrade notice, NOT the card body—the actual card content is missing. Do NOT interpret the placeholder text or placeholder image as card content, and do NOT fabricate missing details.';
    if (options.rawFetchFailed) {
      const retryNote = messageId && canUseGroupMessage
        ? ` (you may still try \`group message ${messageId}\` if needed)`
        : '';
      return `${warning} Automatic raw card fetch failed (permission denied, timeout, or recalled). Clearly inform the user that this card cannot be read and ask them to provide a screenshot or the original text/link${retryNote}.`;
    }
    if (messageId && canUseGroupMessage) {
      return `${warning} Try calling \`group message ${messageId}\` first to fetch the raw card content; if it still fails, clearly inform the user that this card cannot be read and ask them to provide a screenshot or the original text/link.`;
    }
    if (messageId && !canUseGroupMessage) {
      return `${warning} Group message read tools are disabled, so the raw card cannot be fetched by message_id. Clearly inform the user that this card cannot be read and ask them to provide a screenshot or the original text/link.`;
    }
    return `${warning} No message_id is available to fetch the raw card. Clearly inform the user that this card cannot be read and ask them to provide a screenshot or the original text/link.`;
  }

  const warning = '⚠️ 飞书 Card 2.0 降级壳提示：上方「请升级至最新版本客户端，以查看内容」仅为飞书降级占位文案，卡片正文实际缺失；其中的占位图并非用户发送内容，严禁解读占位图/占位文案或编造缺失字段与结论。';
  if (options.rawFetchFailed) {
    const retryNote = messageId && canUseGroupMessage
      ? `（如需再核对可尝试 group message ${messageId}）`
      : '';
    return `${warning} 自动回拉完整卡片失败（可能无权限、超时或已撤回）。请明确告知用户该卡片当前无法读取，并请其补发截图或原文/链接${retryNote}。`;
  }
  if (messageId && canUseGroupMessage) {
    return `${warning} 请优先调用 group message ${messageId} 尝试回拉完整卡片正文；若仍无法获取，请明确告知用户该卡片当前无法读取，并请其补发截图或原文/链接。`;
  }
  if (messageId && !canUseGroupMessage) {
    return `${warning} 当前未启用群消息读取工具，无法按 message_id 回拉完整卡片。请明确告知用户该卡片当前无法读取，并请其补发截图或原文/链接。`;
  }
  return `${warning} 当前缺少 message_id，无法自动回拉完整卡片。请明确告知用户该卡片当前无法读取，并请其补发截图或原文/链接。`;
}

/**
 * 结构信号兜底：飞书 Card 2.0 降级壳通常表现为顶层无 schema/header/body/config，
 * 且 elements 为嵌套二维数组（[[ { tag: 'img', image_key }, { tag: 'text', text }, ... ]]），
 * 仅包含占位图节点与简短文本节点（不含 Card 1.0 的 div/markdown/button 等组件）。
 * 这样即便飞书新增未收录语言的占位文案，也能稳定识别降级壳并触发 raw 回拉。
 */
function hasCard2DowngradedShellStructure(elements: unknown): boolean {
  if (!Array.isArray(elements) || elements.length === 0 || elements.length > 3) return false;
  if (!elements.every(Array.isArray)) return false;

  let hasImageNode = false;
  let totalTextLength = 0;
  let hasNonEmptyTextNode = false;

  for (const row of elements) {
    for (const item of row) {
      const node = asRecord(item);
      if (!node) return false;
      const tag = String(node.tag ?? '');
      if (tag === 'img') {
        const key = String(node.image_key ?? node.file_key ?? '').trim();
        if (!key) return false;
        hasImageNode = true;
        continue;
      }
      if (tag === 'text' || tag === 'plain_text') {
        const text = String(node.text ?? node.content ?? '').trim();
        if (text) {
          hasNonEmptyTextNode = true;
          totalTextLength += text.length;
        }
        continue;
      }
      return false;
    }
  }

  return hasImageNode && hasNonEmptyTextNode && totalTextLength <= 200;
}

/**
 * 检测飞书 interactive 消息内容是否为 Card 2.0 降级壳（如入站事件里的「请升级至最新版本客户端」或英文
 * `"Upgrade to the latest app version to view the content"` 等占位结构）。
 * 已包含 json_card / card_schema / schema 2.0 或 Card 1.0 header/body/config 的卡片返回 false，避免触发多余回拉。
 */
export function isCard2DowngradedShell(contentOrParsed: string | Record<string, any> | undefined): boolean {
  const parsed = typeof contentOrParsed === 'string' ? parseJson(contentOrParsed) : asRecord(contentOrParsed);
  if (!parsed) return false;
  if (
    typeof parsed.json_card === 'string'
    || parsed.card_schema !== undefined
    || parsed.schema === '2.0'
    || parsed.schema === 2
    || parsed.header !== undefined
    || parsed.body !== undefined
    || parsed.config !== undefined
    || parsed.i18n_elements !== undefined
    || parsed.card_link !== undefined
  ) {
    return false;
  }
  return hasCard2UpgradePlaceholder(parsed.elements) || hasCard2DowngradedShellStructure(parsed.elements);
}

function resourceLabel(type: LarkResourceType, fileName?: string) {
  if (fileName?.trim()) return `${type === 'image' ? '图片' : '文件'}「${fileName.trim()}」`;
  return type === 'image' ? '图片' : '文件';
}

const BLOCK_TAGS = new Set([
  'p', 'paragraph', 'div', 'collapsible_panel', 'column_set',
  'ul', 'ol', 'list', 'li', 'blockquote', 'code_block',
  'heading', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
]);

const SKIP_TAGS = new Set(['button', 'hr', 'standard_icon', 'custom_icon', 'icon']);

const sanitizeTraceUrl = (value: string): string =>
  value.replace(/(https?:\/\/[^\s)]*\/sessions\/[^\s)?#]*\?[^\s)#]*)/gi, rawUrl => {
    try {
      const parsedUrl = new URL(rawUrl);
      if (!parsedUrl.searchParams.has('t')) return rawUrl;
      parsedUrl.searchParams.delete('t');
      return parsedUrl.toString();
    } catch {
      return rawUrl;
    }
  });

export async function parseLarkMessageContent(
  messageType: string,
  content: string,
  options: ParseLarkMessageOptions = {}
): Promise<ParsedLarkMessage> {
  const parsed = parseJson(content);
  if (messageType === 'text') return { text: String(parsed?.text ?? content).trim(), resources: [] };

  const isDowngradedCard2Shell = messageType === 'interactive' && isCard2DowngradedShell(parsed);
  const resources: LarkMessageResource[] = [];
  const seenResources = new Set<string>();
  const addResource = (type: LarkResourceType, keyValue: unknown, fileNameValue?: unknown) => {
    if (isDowngradedCard2Shell && type === 'image') return '';
    const key = String(keyValue ?? '').trim();
    if (!key || seenResources.has(`${type}:${key}`)) return '';
    seenResources.add(`${type}:${key}`);
    const fileName = String(fileNameValue ?? '').trim() || undefined;
    const label = resourceLabel(type, fileName);
    resources.push({ key, type, label, ...(fileName ? { fileName } : {}) });
    return `[${label}]`;
  };

  const renderNode = (value: unknown): string => {
    if (typeof value === 'string') return sanitizeTraceUrl(value);
    if (Array.isArray(value)) {
      let out = '';
      for (const item of value) {
        const rendered = renderNode(item);
        if (!rendered) continue;
        const itemTag = String(asRecord(item)?.tag ?? '');
        const isBlock = BLOCK_TAGS.has(itemTag);
        if (out && isBlock && !out.endsWith('\n')) out += '\n';
        out += rendered;
        if (isBlock && !out.endsWith('\n')) out += '\n';
      }
      return out;
    }
    const node = asRecord(value);
    if (!node) return '';
    const tag = String(node.tag ?? '');
    if (SKIP_TAGS.has(tag)) return '';
    const property = asRecord(node.property);
    if (tag === 'collapsible_panel') {
      const header = asRecord(node.header ?? property?.header);
      const headerProperty = asRecord(header?.property);
      const headerTitle = renderNode(headerProperty?.title ?? header?.title).trim();
      const headerSubtitle = renderNode(headerProperty?.subtitle ?? header?.subtitle).trim();
      const panelElements = node.elements ?? property?.elements;
      const body = (Array.isArray(panelElements)
        ? panelElements.map(renderNode).map(item => item.trim()).filter(Boolean).join('\n')
        : renderNode(panelElements)).trim();
      return [headerTitle, headerSubtitle, body].filter(Boolean).join('\n');
    }
    if (tag === 'column_set') {
      const columns = node.columns ?? property?.columns;
      if (Array.isArray(columns)) {
        return columns.map(renderNode).map(item => item.trim()).filter(Boolean).join('  ');
      }
      return renderNode(columns).trim();
    }
    if (tag === 'column') {
      const columnElements = node.elements ?? property?.elements;
      if (Array.isArray(columnElements)) {
        return columnElements.map(renderNode).map(item => item.trim()).filter(Boolean).join('\n');
      }
      return renderNode(columnElements).trim();
    }
    if (tag === 'div') {
      const text = renderNode(node.text ?? property?.text).trim();
      const rawFields = node.fields ?? property?.fields;
      const fields = Array.isArray(rawFields)
        ? rawFields.map(field => renderNode(asRecord(field)?.text ?? field).trim()).filter(Boolean)
        : [];
      return [text, ...fields].filter(Boolean).join('\n');
    }
    if (tag === 'code' || tag === 'code_block') {
      const direct = node.code ?? property?.code ?? node.text ?? node.content ?? property?.content ?? property?.text;
      if (typeof direct === 'string' && direct !== '') return sanitizeTraceUrl(direct);
      if (direct !== undefined && direct !== null) {
        const rendered = renderNode(direct);
        if (rendered) return rendered;
      }
      return renderNode(
        node.contents ?? property?.contents ?? node.elements ?? property?.elements ?? node.children ?? property?.children ?? ''
      );
    }
    if (tag === 'text' || tag === 'plain_text' || tag === 'lark_md' || tag === 'markdown') {
      const direct = node.text ?? node.content ?? property?.content ?? property?.text;
      if (typeof direct === 'string' && direct !== '') return sanitizeTraceUrl(direct);
      if (direct !== undefined && direct !== null) {
        const rendered = renderNode(direct);
        if (rendered) return rendered;
      }
    }
    if (tag === 'text_tag') {
      return renderNode(node.text ?? property?.text ?? node.content ?? property?.content ?? node.elements ?? property?.elements ?? '');
    }
    if (tag === 'ul' || tag === 'ol' || tag === 'list') {
      const items = node.items ?? property?.items ?? node.elements ?? property?.elements ?? node.children ?? property?.children;
      if (Array.isArray(items)) {
        return items.map(renderNode).map(item => item.trim()).filter(Boolean).join('\n');
      }
      return renderNode(items).trim();
    }
    if (tag === 'br') return '\n';
    if (tag === 'a') {
      const text = String(node.text ?? node.href ?? node.url ?? '');
      const href = sanitizeTraceUrl(String(node.href ?? node.url ?? ''));
      return href && href !== text ? `${text} (${href})` : text;
    }
    if (tag === 'link') {
      const text = String(node.text ?? node.content ?? property?.content ?? '');
      const url = asRecord(property?.url);
      const href = sanitizeTraceUrl(String(node.href ?? node.url ?? url?.url ?? ''));
      return href && href !== text ? `${text} (${href})` : text;
    }
    if (tag === 'at') return `@${String(node.user_name ?? node.name ?? node.text ?? '')}`;
    if (tag === 'img' || tag === 'image') return addResource('image', node.image_key ?? node.file_key, node.file_name);
    if (tag === 'file' || tag === 'media' || tag === 'audio' || tag === 'video') {
      return addResource('file', node.file_key, node.file_name ?? node.name);
    }
    if (tag === 'emotion') return String(node.emoji_type ?? node.text ?? '[表情]');
    return renderNode(
      node.children ?? node.elements ?? property?.children ?? property?.elements ?? node.content ?? node.text ?? property?.content ?? property?.text ?? ''
    );
  };

  if (messageType === 'post' || messageType === 'rich_text') {
    const localized = parsed && !Array.isArray(parsed.content) && !Array.isArray(parsed.content_v2)
      ? asRecord(parsed.zh_cn) ?? asRecord(parsed.en_us) ?? Object.values(parsed).map(asRecord).find(Boolean)
      : undefined;
    const body = localized ?? parsed;
    const title = String(body?.title ?? '').trim();
    const rows = Array.isArray(body?.content_v2) ? body.content_v2 : Array.isArray(body?.content) ? body.content : [];
    const paragraphs = rows.map((row: unknown) => renderNode(row).trim()).filter(Boolean);
    return { text: [title, ...paragraphs].filter(Boolean).join('\n\n'), resources };
  }

  if (messageType === 'interactive') {
    const rawCard = typeof parsed?.json_card === 'string' ? parseJson(parsed.json_card) : undefined;
    const card = rawCard ?? parsed;
    const headerProperty = asRecord(card?.header?.property);
    const bodyProperty = asRecord(card?.body?.property);
    const title = renderNode(headerProperty?.title ?? card?.header?.title ?? (!rawCard ? card?.title : undefined)).trim();
    const subtitle = renderNode(headerProperty?.subtitle ?? card?.header?.subtitle).trim();
    const bodyElements = bodyProperty?.elements ?? card?.body?.elements ?? card?.elements;
    const body = (Array.isArray(bodyElements)
      ? bodyElements.map(renderNode).map(value => value.trim()).filter(Boolean).join('\n\n')
      : renderNode(bodyElements)).trim();
    const sections = [title, subtitle, body].filter(Boolean);
    const baseText = sections.join('\n\n') || '收到一张没有可读文本的飞书卡片。';
    if (isDowngradedCard2Shell && !options.omitDowngradedCardHint) {
      const lang = detectCard2UpgradePlaceholderLang(parsed?.elements) ?? 'zh';
      const hint = formatDowngradedCard2Hint({
        messageId: options.messageId,
        rawFetchFailed: options.rawFetchFailed,
        canUseGroupMessage: options.canUseGroupMessage,
        lang
      });
      return { text: `${baseText}\n\n${hint}`, resources };
    }
    return { text: baseText, resources };
  }

  if (messageType === 'image') {
    const marker = addResource('image', parsed?.image_key, parsed?.file_name);
    return { text: marker || '收到一张飞书图片，但消息中没有可读取的图片标识。', resources };
  }
  if (['file', 'audio', 'media', 'video'].includes(messageType)) {
    const marker = addResource('file', parsed?.file_key, parsed?.file_name ?? parsed?.name);
    return { text: marker || `收到一条飞书${messageType}消息，但消息中没有可读取的资源标识。`, resources };
  }

  if (messageType === 'merge_forward') {
    const fetchItems = options.fetchMessageItems;
    const messageId = options.messageId;
    if (!fetchItems || !messageId) {
      const idHint = messageId ? `（message_id: ${messageId}）` : '';
      return { text: `收到一条合并转发消息${idHint}。如需查看转发的具体内容，请使用获取消息详情工具按 message_id 拉取。`, resources };
    }
    try {
      const items = await fetchItems(messageId);
      // 合并转发消息的响应中，items 包含合并转发消息本身及其被转发的子消息。
      // 子消息的 upper_message_id 指向合并转发消息的 message_id；若 API 未返回该字段，
      // 则退化为取除首条（合并转发消息本身）之外的所有 items。
      const children = items.some(item => item.upperMessageId)
        ? items.filter(item => item.upperMessageId === messageId)
        : items.slice(1);
      const parts: string[] = [];
      for (const child of children) {
        const childParsed = await parseLarkMessageContent(child.messageType, child.content, {
          ...options,
          messageId: child.messageId,
          rawFetchFailed: false
        });
        const senderName = child.sender?.name?.trim();
        parts.push(senderName ? `${senderName}: ${childParsed.text}` : childParsed.text);
        resources.push(...childParsed.resources);
      }
      const text = parts.filter(Boolean).join('\n\n');
      return { text: text || '收到一条合并转发消息，但其中没有可读取的内容。', resources };
    } catch {
      return { text: '收到一条合并转发消息，但拉取其中内容失败。', resources };
    }
  }

  const fallbackText = String(parsed?.text ?? parsed?.content ?? '').trim();
  return { text: fallbackText || `收到一条暂不支持的飞书消息（类型：${messageType || 'unknown'}）。`, resources };
}
