import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import protobuf from 'protobufjs';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarCredentials } from '../types.js';
import { LarkProtocolClient } from './client.js';
import {
  decodeCompleteFileUploadRequest,
  decodeCreateFileUploadRequest,
  decodeDeleteReactionRequest,
  decodePacket,
  decodePutReactionRequest,
  decodePutTransmitMessageRequest,
  encodeCompleteFileUploadResponse,
  encodeCreateFileUploadResponse,
  encodeDeleteReactionResponse,
  encodePacket,
  encodePutFileResponse,
  encodePutReactionResponse,
  encodePutTransmitMessageResponse,
  encodeUploadFilePartResponse
} from './proto.js';

const protoRoot = protobuf.parse(
  readFileSync(new URL('./lark.proto', import.meta.url), 'utf8'),
  { keepCase: true }
).root;

describe('LarkProtocolClient websocket auth', () => {
  it('uses the device_id returned by the ticket endpoint for device_id and access_key', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const fetcher = (async () => new Response(JSON.stringify({ ticket: 'ticket-1', device_id: 'server-device' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })) as unknown as typeof fetch;
    const client = new LarkProtocolClient({ credentials, fetcher });
    const url = new URL(await (client as unknown as { buildWsUrl(): Promise<string> }).buildWsUrl());
    expect(url.searchParams.get('ticket')).toBe('ticket-1');
    expect(url.searchParams.get('device_id')).toBe('server-device');
    expect(url.searchParams.get('access_key')).toBe(createHash('md5').update('2app-keyserver-devicef8a69f1719916z', 'utf8').digest('hex'));
  });

  it('sends reaction requests with the web client command 25 and reactionType field', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    let captured: { headers: Headers; body: Buffer } | undefined;
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        headers: new Headers(init?.headers as HeadersInit),
        body: Buffer.from(init?.body as Uint8Array)
      };
      return new Response(encodePacket({ payloadType: 1, cmd: 25, payload: encodePutReactionResponse(1) }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new LarkProtocolClient({ credentials, fetcher });

    // Web 网关的 message.id 是数字串（不是 om_*）；reaction 请求要原样带上它。
    await expect(client.react('7707449809967303948', 'THUMBSUP')).resolves.toEqual({ count: 1 });

    expect(captured?.headers.get('x-command')).toBe('25');
    const packet = decodePacket(captured!.body);
    expect(packet.cmd).toBe(25);
    expect(decodePutReactionRequest(packet.payload!)).toMatchObject({
      messageId: '7707449809967303948',
      reactionType: 'THUMBSUP'
    });
  });

  it('surfaces the gateway error reason instead of only the HTTP status', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const fetcher = (async () => new Response(
      encodePacket({ payloadType: 1, cmd: 25, sid: 'message not found' }),
      { status: 400 }
    )) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const client = new LarkProtocolClient({
      credentials,
      fetcher,
      reactionRetry: { delaysMs: [10, 20], maxWaitMs: 100, sleep: async ms => { sleeps.push(ms); } }
    });

    await expect(client.react('0', 'THUMBSUP'))
      .rejects.toThrow('飞书网关请求失败：HTTP 400：message not found');
    expect(sleeps).toEqual([10, 20]);
  });

  it('retries transient HTTP 400 message not found, 5xx, and network errors on PutReaction with bounded backoff (#117)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    // 1. 极速推达触发消息时前两次 HTTP 400: message not found，第 3 次网关索引同步后成功。
    let attempts = 0;
    const sleeps: number[] = [];
    const flakyNotFound = (async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response(encodePacket({ payloadType: 1, cmd: 25, sid: 'message not found' }), { status: 400 });
      }
      return new Response(encodePacket({ payloadType: 1, cmd: 25, payload: encodePutReactionResponse(1) }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new LarkProtocolClient({
      credentials,
      fetcher: flakyNotFound,
      reactionRetry: { delaysMs: [400, 800, 1500], maxWaitMs: 3000, sleep: async ms => { sleeps.push(ms); } }
    });
    await expect(client.react('7707449809967303948', 'OnIt')).resolves.toEqual({ count: 1 });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([400, 800]);

    // 2. 网关 503 与网络抖动同样会按退避重试直至成功。
    let netAttempts = 0;
    const netSleeps: number[] = [];
    const flakyNetwork = (async () => {
      netAttempts += 1;
      if (netAttempts === 1) return new Response('bad gateway', { status: 503 });
      if (netAttempts === 2) throw new TypeError('fetch failed');
      return new Response(encodePacket({ payloadType: 1, cmd: 25, payload: encodePutReactionResponse(1) }), { status: 200 });
    }) as unknown as typeof fetch;
    const netClient = new LarkProtocolClient({
      credentials,
      fetcher: flakyNetwork,
      reactionRetry: { delaysMs: [400, 800, 1500], maxWaitMs: 3000, sleep: async ms => { netSleeps.push(ms); } }
    });
    await expect(netClient.react('7707449809967303948', 'OnIt')).resolves.toEqual({ count: 1 });
    expect(netAttempts).toBe(3);
    expect(netSleeps).toEqual([400, 800]);

    // 3. 永久错误（如非 message-not-found 的 400 / 401）不得浪费时间重试，应立即失败。
    let permAttempts = 0;
    const permSleeps: number[] = [];
    const permanent400 = (async () => {
      permAttempts += 1;
      return new Response(encodePacket({ payloadType: 1, cmd: 25, sid: 'invalid reaction type' }), { status: 400 });
    }) as unknown as typeof fetch;
    const permClient = new LarkProtocolClient({
      credentials,
      fetcher: permanent400,
      reactionRetry: { delaysMs: [400, 800, 1500], maxWaitMs: 3000, sleep: async ms => { permSleeps.push(ms); } }
    });
    await expect(permClient.react('7707449809967303948', 'BAD_EMOJI'))
      .rejects.toThrow('飞书网关请求失败：HTTP 400：invalid reaction type');
    expect(permAttempts).toBe(1);
    expect(permSleeps).toEqual([]);
  });

  it('treats a 200 response with count=0 or an empty payload as a failed reaction', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    // 旧 bug 就是 HTTP 200 但没产生表情；调用方不能把 fulfilled 当成功。
    const zero = (async () => new Response(encodePacket({ payloadType: 1, cmd: 25, payload: encodePutReactionResponse(0) }), { status: 200 })) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: zero }).react('1', 'THUMBSUP'))
      .rejects.toMatchObject({ code: 'LARK_REACTION_NOT_APPLIED' });

    const empty = (async () => new Response(encodePacket({ payloadType: 1, cmd: 25 }), { status: 200 })) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: empty }).react('1', 'THUMBSUP'))
      .rejects.toMatchObject({ code: 'LARK_REACTION_NOT_APPLIED' });
  });

  it('rejects a 200 packet whose business status is non-zero', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const fetcher = (async () => new Response(
      encodePacket({ payloadType: 1, cmd: 25, status: 7, sid: 'stale message' }),
      { status: 200 }
    )) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher }).react('1', 'THUMBSUP'))
      .rejects.toMatchObject({ code: 'LARK_GATEWAY_STATUS' });
  });

  it('uploads images via fileHost /api/image with session cookies and decodes PutFileResponse', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'lark',
      cookies: { session: 'session-secret-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const captured: { url?: string; headers?: Headers; fileName?: string; mime?: string; size?: number } = {};
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.url = String(input);
      captured.headers = new Headers(init?.headers as HeadersInit);
      const form = init?.body as FormData;
      const entry = form.get('image') as File;
      captured.fileName = entry.name;
      captured.mime = entry.type;
      captured.size = entry.size;
      return new Response(encodePutFileResponse('img_v3_02lark_ok'), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    await expect(client.uploadImage({
      bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      fileName: 'chart.png',
      mimeType: 'image/png'
    })).resolves.toEqual({ imageKey: 'img_v3_02lark_ok' });

    expect(captured.url).toBe('https://internal-api-lark-file.larksuite.com/api/image');
    expect(captured.headers?.get('cookie')).toContain('session=session-secret-1');
    expect(captured.headers?.get('origin')).toBe('https://open-dev.larksuite.com');
    expect(captured.fileName).toBe('chart.png');
    expect(captured.mime).toBe('image/png');
    expect(captured.size).toBe(8);
  });

  it('uploads files via /upload/create -> /upload/part (with CRC32) -> /upload/complete', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const bytes = Uint8Array.from(Buffer.from('0123456789', 'utf8'));
    const calls: string[] = [];
    let completedReq: ReturnType<typeof decodeCompleteFileUploadRequest> | undefined;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname}${url.search}`);
      const body = Buffer.from(init?.body as Uint8Array);
      if (url.pathname === '/upload/create') {
        expect(decodeCreateFileUploadRequest(body)).toEqual({
          fileType: 1,
          fileName: 'report.pdf',
          fileSize: '10'
        });
        return new Response(encodeCreateFileUploadResponse({ uploadId: 'file_v3_02report' }), { status: 200 });
      }
      if (url.pathname === '/upload/part') {
        const partId = Number(url.searchParams.get('part_id'));
        expect(url.searchParams.get('upload_id')).toBe('file_v3_02report');
        return new Response(encodeUploadFilePartResponse({ partId, crc32: crc32(body) >>> 0 }), { status: 200 });
      }
      if (url.pathname === '/upload/complete') {
        completedReq = decodeCompleteFileUploadRequest(body);
        return new Response(encodeCompleteFileUploadResponse({ code: 0 }), { status: 200 });
      }
      throw new Error(`unexpected path: ${url.pathname}`);
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    await expect(client.uploadFile({
      bytes,
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      partSize: 4
    })).resolves.toEqual({
      fileKey: 'file_v3_02report',
      fileName: 'report.pdf',
      fileSize: 10,
      fileMime: 'application/pdf'
    });

    expect(calls).toEqual([
      '/upload/create',
      '/upload/part?upload_id=file_v3_02report&part_id=1',
      '/upload/part?upload_id=file_v3_02report&part_id=2',
      '/upload/part?upload_id=file_v3_02report&part_id=3',
      '/upload/complete'
    ]);
    expect(completedReq).toEqual({
      uploadId: 'file_v3_02report',
      fileType: 1,
      fileName: 'report.pdf',
      mime: 'application/pdf',
      partToCrc32: {
        '1': crc32(bytes.subarray(0, 4)) >>> 0,
        '2': crc32(bytes.subarray(4, 8)) >>> 0,
        '3': crc32(bytes.subarray(8, 10)) >>> 0
      }
    });
  });

  it('surfaces typed upload errors on auth failure, CRC32 mismatch and non-zero complete code', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'expired-cookie' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    const authFail = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: authFail }).uploadImage({
      bytes: Uint8Array.from([1, 2, 3]),
      fileName: 'a.png',
      mimeType: 'image/png'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_UPLOAD_AUTH' });

    const badKey = (async () => new Response(encodePutFileResponse(''), { status: 200 })) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: badKey }).uploadImage({
      bytes: Uint8Array.from([1, 2, 3]),
      fileName: 'a.png',
      mimeType: 'image/png'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_UPLOAD_INVALID_RESPONSE' });

    const crcMismatch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/upload/create') {
        return new Response(encodeCreateFileUploadResponse({ uploadId: 'file_v3_crc' }), { status: 200 });
      }
      return new Response(encodeUploadFilePartResponse({ partId: 1, crc32: 12345 }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: crcMismatch }).uploadFile({
      bytes: Uint8Array.from([1, 2, 3, 4]),
      fileName: 'a.txt',
      mimeType: 'text/plain'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_UPLOAD_CHECKSUM_MISMATCH' });

    const completeFail = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/upload/create') {
        return new Response(encodeCreateFileUploadResponse({ uploadId: 'file_v3_swift', isSwifted: true }), { status: 200 });
      }
      return new Response(encodeCompleteFileUploadResponse({ code: 2 }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(new LarkProtocolClient({ credentials, fetcher: completeFail }).uploadFile({
      bytes: Uint8Array.from([1, 2, 3, 4]),
      fileName: 'a.txt',
      mimeType: 'text/plain'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_UPLOAD_COMPLETE_FAILED' });
  });

  it('sends IMAGE and FILE messages via CMD_PUT_MESSAGE and rejects negative/empty message IDs', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const putMsgRespType = protoRoot.lookupType('lark.messages.PutMessageResponse');
    const putMsgReqType = protoRoot.lookupType('lark.messages.PutMessageRequest');
    const capturedReqs: Array<Record<string, unknown>> = [];
    const replyIds = ['7300001', '7300002', '-1'];
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const packet = decodePacket(Buffer.from(init?.body as Uint8Array));
      expect(packet.cmd).toBe(5);
      capturedReqs.push(putMsgReqType.toObject(putMsgReqType.decode(packet.payload!), {
        longs: String,
        enums: Number,
        defaults: false
      }) as Record<string, unknown>);
      const nextId = replyIds.shift() ?? '';
      const payload = Buffer.from(putMsgRespType.encode(putMsgRespType.fromObject({ message: { id: nextId } })).finish());
      return new Response(encodePacket({ payloadType: 1, cmd: 5, payload }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    await expect(client.sendImage({
      chatId: '900001',
      imageKey: 'img_v3_1',
      rootId: '555',
      quote: true
    })).resolves.toEqual({ messageId: '7300001' });

    await expect(client.sendFile({
      chatId: '900001',
      fileKey: 'file_v3_1',
      fileName: 'report.pdf',
      fileSize: 2048,
      fileMime: 'application/pdf',
      rootId: '555'
    })).resolves.toEqual({ messageId: '7300002' });

    await expect(client.sendImage({ chatId: '900001', imageKey: 'img_v3_fail' }))
      .rejects.toMatchObject({ code: 'LARK_SEND_REJECTED' });

    expect(capturedReqs[0]).toMatchObject({
      type: 5,
      chatId: '900001',
      rootId: '555',
      content: { imageKey: 'img_v3_1', cryptoToken: 'img_v3_1' }
    });
    expect(capturedReqs[1]).toMatchObject({
      type: 3,
      chatId: '900001',
      rootId: '555',
      isReplyInThread: true,
      content: { fileKey: 'file_v3_1', fileName: 'report.pdf', fileSize: '2048', fileMime: 'application/pdf' }
    });
  });

  it('forwards messages via CMD_PUT_TRANSMIT_MESSAGE (51) for chats and threads and rejects failed/empty responses', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const captured: Array<{ cmd: number; req: ReturnType<typeof decodePutTransmitMessageRequest> }> = [];
    const responses = [
      encodePutTransmitMessageResponse({ messages: { '900001': { id: '7400001', chatId: '900001' } } }),
      encodePutTransmitMessageResponse({
        threadMessages: {
          '7900777': { chatId: '900001', message: { id: '7400002' }, failed: false, cid: 'cid-thread' }
        }
      }),
      encodePutTransmitMessageResponse({
        threadMessages: {
          '7900777': { chatId: '900001', message: { id: '' }, failed: true, cid: 'cid-fail' }
        }
      }),
      encodePutTransmitMessageResponse({ messages: { '900001': { id: '-1' } } })
    ];
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const packet = decodePacket(Buffer.from(init?.body as Uint8Array));
      captured.push({ cmd: Number(packet.cmd), req: decodePutTransmitMessageRequest(packet.payload!) });
      return new Response(encodePacket({ payloadType: 1, cmd: 51, payload: responses.shift()! }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    await expect(client.forwardMessage({
      chatId: '900001',
      messageId: '7300009',
      cid: 'cid-direct'
    })).resolves.toEqual({ messageId: '7400001' });

    await expect(client.forwardMessage({
      chatId: '900001',
      messageId: '7300009',
      threadId: '7900777',
      cid: 'cid-thread'
    })).resolves.toEqual({ messageId: '7400002', threadId: '7900777' });

    await expect(client.forwardMessage({
      chatId: '900001',
      messageId: '7300009',
      threadId: '7900777',
      cid: 'cid-fail'
    })).rejects.toMatchObject({ code: 'LARK_FORWARD_REJECTED' });

    await expect(client.forwardMessage({
      chatId: '900001',
      messageId: '7300009'
    })).rejects.toMatchObject({ code: 'LARK_FORWARD_REJECTED' });

    expect(captured.every(item => item.cmd === 51)).toBe(true);
    expect(captured[0]!.req).toEqual({
      chatIds: ['900001'],
      messageId: '7300009',
      cids: { '900001': 'cid-direct' },
      targets: {}
    });
    expect(captured[1]!.req).toEqual({
      chatIds: ['900001'],
      messageId: '7300009',
      cids: { '900001': 'cid-thread' },
      targets: {
        '900001': {
          targetType: 2,
          threadIdsCidsMap: { '7900777': 'cid-thread' }
        }
      }
    });
  });

  it('downloads message images via fileHost with cookie auth, falls back to uni_api on 404, and strips cookies on trusted CDN redirects', async () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-secret-dl' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    const calls: Array<{ url: string; cookie: string | null; redirect?: RequestRedirect }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers as HeadersInit);
      calls.push({ url, cookie: headers.get('cookie'), redirect: init?.redirect });
      if (url.includes('/download/messages/7300010/keys/img_v3_direct')) {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'content-disposition': 'attachment; filename="chart.png"' }
        });
      }
      if (url.includes('/download/messages/7300011/keys/img_v3_fallback')) {
        return new Response('not found', { status: 404 });
      }
      if (url.includes('/uni_api/download/file')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://s1-imfile.feishucdn.com/signed/img_v3_fallback.png' }
        });
      }
      if (url === 'https://s1-imfile.feishucdn.com/signed/img_v3_fallback.png') {
        return new Response(pngBytes, { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    const direct = await client.downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_direct'
    });
    expect(direct).toMatchObject({
      contentType: 'image/png',
      extension: 'png',
      fileName: 'chart.png',
      size: pngBytes.byteLength
    });
    expect(Buffer.from(direct.bytes)).toEqual(Buffer.from(pngBytes));

    const fallback = await client.downloadImage({
      chatId: '900001',
      messageId: '7300011',
      imageKey: 'img_v3_fallback'
    });
    expect(fallback).toMatchObject({
      contentType: 'image/png',
      extension: 'png',
      size: pngBytes.byteLength
    });

    expect(calls[0]).toMatchObject({
      url: 'https://internal-api-lark-file.feishu.cn/download/messages/7300010/keys/img_v3_direct?chat_id=900001',
      redirect: 'manual'
    });
    expect(calls[0]!.cookie).toContain('session=session-secret-dl');
    expect(calls[2]!.url).toContain('/uni_api/download/file?data=');
    expect(calls[2]!.cookie).toContain('session=session-secret-dl');
    // 跨源重定向到飞书 CDN 时绝不能携带用户 Cookie
    expect(calls[3]).toEqual({
      url: 'https://s1-imfile.feishucdn.com/signed/img_v3_fallback.png',
      cookie: null,
      redirect: 'manual'
    });
  });

  it('enforces downloadImage security, size, format and typed error boundaries', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    const clientWith = (responseFactory: () => Response | Promise<Response>) =>
      new LarkProtocolClient({
        credentials,
        fetcher: (async () => responseFactory()) as unknown as typeof fetch
      });

    // 非法 key（路径穿越）直接拒绝
    await expect(clientWith(() => new Response('ok')).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: '../etc/passwd'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_INVALID_INPUT' });

    // 403 鉴权失败
    await expect(clientWith(() => new Response('forbidden', { status: 403 })).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_auth_fail'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_AUTH' });

    // 400 invalid token -> 资源过期/不存在
    await expect(clientWith(() => new Response('invalid token', { status: 400 })).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_expired'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_NOT_FOUND' });

    // 非受信任重定向拒绝
    await expect(clientWith(() => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example.com/steal.png' }
    })).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_redirect'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_REDIRECT' });

    // 超大响应拒绝
    const bigPng = new Uint8Array(64);
    bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await expect(clientWith(() => new Response(bigPng, { status: 200 })).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_big',
      maxBytes: 16
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_TOO_LARGE' });

    // HTML 错误页 / 非图片魔数拒绝
    await expect(clientWith(() => new Response('<html>login required</html>', { status: 200 })).downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_html'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_UNSUPPORTED' });
  });

  it('retries transient 311121 security-scan responses and surfaces actionable error when exhausted (#98)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const securityScanResponse = (requestId = 'req-scan-1') => new Response(JSON.stringify({
      code: 900,
      request_id: requestId,
      err: {
        code: 311121,
        type: 3,
        user_err_message: "Download restricted due to sensitive content per your organization's security policy."
      }
    }), { status: 400, headers: { 'content-type': 'application/json' } });

    // 1) 首次返回 311121，退避重试后成功下载
    const delays1: number[] = [];
    let attempts1 = 0;
    const seenUrls1: string[] = [];
    const client1 = new LarkProtocolClient({
      credentials,
      mediaDownloadRetry: {
        sleep: async ms => { delays1.push(ms); }
      },
      fetcher: (async (req: RequestInfo | URL) => {
        seenUrls1.push(String(req));
        attempts1 += 1;
        if (attempts1 === 1) return securityScanResponse();
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }) as unknown as typeof fetch
    });
    const ok = await client1.downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_scan_recover'
    });
    expect(ok.contentType).toBe('image/png');
    expect(attempts1).toBe(2);
    expect(delays1).toEqual([5_000]);
    expect(seenUrls1[0]).toBe(seenUrls1[1]);

    // 2) 持续 311121 直到重试预算耗尽：保留 311121 与 requestId 并说明可能仍在扫描或受策略拦截
    const delays2: number[] = [];
    let attempts2 = 0;
    const client2 = new LarkProtocolClient({
      credentials,
      mediaDownloadRetry: {
        sleep: async ms => { delays2.push(ms); }
      },
      fetcher: (async () => {
        attempts2 += 1;
        return securityScanResponse('req-scan-exhausted');
      }) as unknown as typeof fetch
    });
    let thrown: unknown;
    try {
      await client2.downloadImage({
        chatId: '900001',
        messageId: '7300010',
        imageKey: 'img_v3_scan_blocked'
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_POLICY_BLOCKED' });
    expect((thrown as Error).message).toContain('311121');
    expect((thrown as Error).message).toContain('req-scan-exhausted');
    expect((thrown as Error).message).toContain('安全扫描');
    expect(attempts2).toBe(4);
    expect(delays2).toEqual([5_000, 15_000, 30_000]);

    // 3) 非 311121 的普通策略/HTTP 错误不重试，立即抛出
    const delays3: number[] = [];
    let attempts3 = 0;
    const client3 = new LarkProtocolClient({
      credentials,
      mediaDownloadRetry: {
        sleep: async ms => { delays3.push(ms); }
      },
      fetcher: (async () => {
        attempts3 += 1;
        return new Response(JSON.stringify({
          code: 900,
          err: { code: 311999, user_err_message: 'Permanent organization restriction.' }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch
    });
    await expect(client3.downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_non_retryable'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_HTTP' });
    expect(attempts3).toBe(1);
    expect(delays3).toEqual([]);

    // 4) HTTP 403 携带 311121 时也应进入瞬态重试而非直接当成鉴权失败；普通 403 仍立即报鉴权失败 (#107)
    const delays403Scan: number[] = [];
    let attempts403Scan = 0;
    const client403Scan = new LarkProtocolClient({
      credentials,
      mediaDownloadRetry: {
        sleep: async ms => { delays403Scan.push(ms); }
      },
      fetcher: (async () => {
        attempts403Scan += 1;
        if (attempts403Scan === 1) {
          return new Response(JSON.stringify({
            code: 900,
            request_id: 'req-403-scan',
            err: { code: 311121, user_err_message: 'Scanning in progress' }
          }), { status: 403, headers: { 'content-type': 'application/json' } });
        }
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }) as unknown as typeof fetch
    });
    const ok403 = await client403Scan.downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_403_scan_recover'
    });
    expect(ok403.contentType).toBe('image/png');
    expect(attempts403Scan).toBe(2);
    expect(delays403Scan).toEqual([5_000]);

    let attempts403Auth = 0;
    const client403Auth = new LarkProtocolClient({
      credentials,
      mediaDownloadRetry: { sleep: async () => {} },
      fetcher: (async () => {
        attempts403Auth += 1;
        return new Response(JSON.stringify({ code: 900, msg: 'Forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' }
        });
      }) as unknown as typeof fetch
    });
    await expect(client403Auth.downloadImage({
      chatId: '900001',
      messageId: '7300010',
      imageKey: 'img_v3_403_auth'
    })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_AUTH' });
    expect(attempts403Auth).toBe(1);
  });

  it('downloads animated GIF sticker via v3_ file_key static-resource endpoint (#99)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
    const requestedUrls: string[] = [];
    const client = new LarkProtocolClient({
      credentials,
      fetcher: (async (req: RequestInfo | URL) => {
        requestedUrls.push(String(req));
        return new Response(gifBytes, { status: 200, headers: { 'content-type': 'image/gif' } });
      }) as unknown as typeof fetch
    });

    const result = await client.downloadImage({
      chatId: '900001',
      messageId: '7300099',
      imageKey: 'v3_0037_sticker_gif_key'
    });
    expect(requestedUrls).toEqual([
      'https://internal-api-lark-file.feishu.cn/static-resource/image/v3_0037_sticker_gif_key'
    ]);
    expect(result).toMatchObject({
      contentType: 'image/gif',
      extension: 'gif',
      size: gifBytes.byteLength
    });
  });

  it('reports accurate isRunning() and connectionState() across stopped, connecting, expired, and stop() transitions (#156)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    let resolveTicket!: (res: Response) => void;
    const fetcher = (() => new Promise<Response>(resolve => { resolveTicket = resolve; })) as unknown as typeof fetch;
    const client = new LarkProtocolClient({ credentials, fetcher });

    expect(client.isRunning()).toBe(false);
    expect(client.connectionState()).toBe('stopped');

    const statuses: Array<{ state: string; error?: string }> = [];
    client.start({
      onMessage: () => undefined,
      onStatus: status => statuses.push(status)
    });
    expect(client.isRunning()).toBe(true);
    expect(client.connectionState()).toBe('connecting');

    // stop() 立即退出运行态，connectionState 回到 stopped，且不阻塞退出
    client.stop();
    expect(client.isRunning()).toBe(false);
    expect(client.connectionState()).toBe('stopped');
    resolveTicket(new Response(JSON.stringify({ message: 'expired' }), { status: 401 }));

    // ticket 失效时标记为 expired 且退出 running 循环
    const expiredClient = new LarkProtocolClient({
      credentials,
      fetcher: (async () => new Response(JSON.stringify({ message: 'cookie invalid' }), { status: 401 })) as unknown as typeof fetch
    });
    const expiredStatuses: Array<{ state: string; error?: string }> = [];
    expiredClient.start({
      onMessage: () => undefined,
      onStatus: status => expiredStatuses.push(status)
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(expiredClient.isRunning()).toBe(false);
    expect(expiredClient.connectionState()).toBe('expired');
    expect(expiredStatuses[0]?.state).toBe('expired');
  });

  it('sends deleteReaction with CMD_DELETE_REACTION (26), accepts count=0, and retries transient errors (#188)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };

    // 1) 正常撤回（剩余 count=0 或空 payload 均视为成功）
    let captured: { headers: Headers; body: Buffer } | undefined;
    const okFetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        headers: new Headers(init?.headers as HeadersInit),
        body: Buffer.from(init?.body as Uint8Array)
      };
      return new Response(encodePacket({ payloadType: 1, cmd: 26, payload: encodeDeleteReactionResponse(0) }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new LarkProtocolClient({ credentials, fetcher: okFetcher });
    await expect(client.deleteReaction('7707449809967303948', 'OnIt')).resolves.toEqual({ count: 0 });
    expect(captured?.headers.get('x-command')).toBe('26');
    const packet = decodePacket(captured!.body);
    expect(packet.cmd).toBe(26);
    expect(decodeDeleteReactionRequest(packet.payload!)).toEqual({
      messageId: '7707449809967303948',
      reactionType: 'OnIt'
    });

    // 2) 瞬态 503 重试成功后返回剩余数量
    let attempts = 0;
    const sleeps: number[] = [];
    const flakyFetcher = (async () => {
      attempts += 1;
      if (attempts === 1) return new Response('unavailable', { status: 503 });
      return new Response(encodePacket({ payloadType: 1, cmd: 26, payload: encodeDeleteReactionResponse(2) }), { status: 200 });
    }) as unknown as typeof fetch;
    const retryClient = new LarkProtocolClient({
      credentials,
      fetcher: flakyFetcher,
      reactionRetry: { delaysMs: [10, 20], maxWaitMs: 100, sleep: async ms => { sleeps.push(ms); } }
    });
    await expect(retryClient.deleteReaction('7707449809967303948', 'OnIt')).resolves.toEqual({ count: 2 });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([10]);

    // 3) 永久 400 立即失败不重试
    let permAttempts = 0;
    const permClient = new LarkProtocolClient({
      credentials,
      fetcher: (async () => {
        permAttempts += 1;
        return new Response(encodePacket({ payloadType: 1, cmd: 26, sid: 'reaction not found' }), { status: 400 });
      }) as unknown as typeof fetch,
      reactionRetry: { delaysMs: [10], maxWaitMs: 100, sleep: async () => {} }
    });
    await expect(permClient.deleteReaction('7707449809967303948', 'OnIt'))
      .rejects.toMatchObject({ code: 'LARK_GATEWAY_HTTP', httpStatus: 400 });
    expect(permAttempts).toBe(1);
  });

  it('sends markdown POST rich-text payloads via sendText when markdown or quoteFooter is enabled (#188)', async () => {
    const credentials: LarkAvatarCredentials = {
      region: 'feishu',
      cookies: { session: 'session-1' },
      savedAt: 0,
      deviceId: 'local-device',
      appKey: 'app-key',
      userId: 'user-1',
      csrfToken: 'csrf',
      webAppId: '161471'
    };
    const putReqType = protoRoot.lookupType('lark.messages.PutMessageRequest');
    const putRespType = protoRoot.lookupType('lark.messages.PutMessageResponse');
    let decodedReq: Record<string, unknown> | undefined;
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const packet = decodePacket(Buffer.from(init?.body as Uint8Array));
      expect(packet.cmd).toBe(5);
      decodedReq = putReqType.toObject(putReqType.decode(packet.payload!), {
        longs: String,
        enums: Number,
        defaults: false
      }) as Record<string, unknown>;
      const payload = Buffer.from(putRespType.encode(putRespType.fromObject({ message: { id: '7300099' } })).finish());
      return new Response(encodePacket({ payloadType: 1, cmd: 5, payload }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new LarkProtocolClient({ credentials, fetcher });
    await expect(client.sendText({
      chatId: '900001',
      text: '**结论**：已上线',
      markdown: true,
      quoteFooter: '—— AI 替身'
    })).resolves.toEqual({ messageId: '7300099' });
    expect(decodedReq).toMatchObject({
      type: 2,
      chatId: '900001',
      content: {
        richText: {
          version: 1
        }
      }
    });
  });
});
