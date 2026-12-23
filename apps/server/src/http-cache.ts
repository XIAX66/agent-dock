import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 计算弱 ETag（RFC 9110 §8.8.3）。
 * 选 SHA-1 截取 22 位 base64url（132 bit）：纯碰撞规避非安全用途，OpenSSL C++ 实测 200KB < 0.2ms。
 */
export function computeWeakEtag(payload: string | Buffer): string {
  const hash = createHash('sha1').update(payload).digest('base64url').slice(0, 22);
  return `W/"${hash}"`;
}

const stripWeakPrefix = (tag: string) => (tag.startsWith('W/') || tag.startsWith('w/') ? tag.slice(2) : tag);

/**
 * 按 RFC 9110 §13.1.2 弱比较规则匹配 `If-None-Match`：
 * 支持 `*`、逗号分隔多个标签，以及客户端把 `W/"..."` 去掉前缀再发回的场景。
 */
export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const target = stripWeakPrefix(etag.trim());
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === '*') return true;
    if (stripWeakPrefix(candidate) === target) return true;
  }
  return false;
}

/**
 * 发送带弱 ETag 的预序列化 JSON：命中 `If-None-Match` 直接返回 `304 Not Modified`（0 字节、跳过压缩）；
 * 未命中则原样返回预序列化字符串，并继续走全局大 JSON 压缩钩子（br/gzip）。
 */
export function sendCachedJson(
  request: FastifyRequest,
  reply: FastifyReply,
  serializedJson: string,
  etag: string
): FastifyReply | string {
  reply.header('etag', etag);
  reply.header('cache-control', 'no-cache');
  if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    return reply.code(304).send();
  }
  reply.type('application/json; charset=utf-8');
  return serializedJson;
}
