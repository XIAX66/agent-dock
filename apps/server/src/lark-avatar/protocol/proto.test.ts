import { readFileSync } from 'node:fs';
import protobuf from 'protobufjs';
import { describe, expect, it } from 'vitest';
import {
  decodeCompleteFileUploadRequest,
  decodeCompleteFileUploadResponse,
  decodeCreateFileUploadRequest,
  decodeCreateFileUploadResponse,
  decodeFrame,
  decodeChatsResponse,
  decodeChattersResponse,
  decodeMessageContent,
  decodePacket,
  decodePushMessages,
  extractMessageImages,
  decodePutFileResponse,
  decodePutMessageResponse,
  decodePutTransmitMessageRequest,
  decodePutTransmitMessageResponse,
  decodeUploadFilePartResponse,
  encodeCompleteFileUploadRequest,
  encodeCompleteFileUploadResponse,
  encodeCreateFileUploadRequest,
  encodeCreateFileUploadResponse,
  encodeFrame,
  encodePacket,
  encodePutFileMessageRequest,
  encodePutFileResponse,
  encodePutImageMessageRequest,
  encodePutMessageRequest,
  encodePutTransmitMessageRequest,
  encodePutTransmitMessageResponse,
  encodeUploadFilePartResponse
} from './proto.js';

const root = protobuf.parse(
  readFileSync(new URL('./lark.proto', import.meta.url), 'utf8'),
  { keepCase: true }
).root;

const encode = (name: string, value: Record<string, unknown>): Buffer =>
  Buffer.from(root.lookupType(`lark.${name}`).encode(root.lookupType(`lark.${name}`).fromObject(value)).finish());

describe('Lark protocol protobuf', () => {
  it('round-trips WS frames and packets', () => {
    const packet = encodePacket({ payloadType: 1, cmd: 4, cid: 'request-1', payload: Buffer.from([1, 2, 3]) });
    expect(decodePacket(packet)).toMatchObject({ payloadType: 1, cmd: 4, cid: 'request-1' });

    const frame = encodeFrame({ payloadType: 1, cmd: 4, payload: Buffer.from([4, 5]) });
    expect(decodeFrame(frame)).toMatchObject({
      packet: { payloadType: 1, cmd: 4, payload: Buffer.from([4, 5]) }
    });
  });

  it('decodes rich text from a message push', () => {
    const richText = {
      elementIds: ['root'],
      innerText: '你好，世界',
      elements: {
        dictionary: {
          root: {
            tag: 22,
            childIds: ['paragraph']
          },
          paragraph: {
            tag: 3,
            childIds: ['text-1']
          },
          'text-1': {
            tag: 1,
            property: encode('entities.RichTextElement.TextProperty', { content: '你好，世界' })
          }
        }
      }
    };
    const textContent = encode('messages.TextContent', { richText });
    const push = encode('messages.PushMessagesRequest', {
      messages: {
        om_1: {
          id: 'om_1',
          type: 4,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 1,
          createTime: 1767225600000,
          position: 3,
          content: textContent
        }
      }
    });
    expect(decodePushMessages(push)).toMatchObject([{
      messageId: 'om_1',
      fromId: '100',
      chatId: 'oc_1',
      chatType: 1,
      content: '你好，世界'
    }]);
    expect(decodeMessageContent(4, textContent)).toBe('你好，世界');
  });

  it('builds a text message request and reads the response id', () => {
    const request = encodePutMessageRequest({ chatId: 'oc_1', text: '回复内容' });
    expect(request.length).toBeGreaterThan(20);

    const response = encode('messages.PutMessageResponse', {
      message: { id: 'om_sent', type: 4, chatId: 'oc_1' }
    });
    expect(decodePutMessageResponse(response)).toBe('om_sent');
  });

  it('distinguishes topic, quote and direct message targets', () => {
    const decode = (value: Buffer) =>
      root.lookupType('lark.messages.PutMessageRequest').decode(value) as unknown as Record<string, unknown>;

    expect(decode(encodePutMessageRequest({ chatId: 'oc_1', text: '直接发送' }))).toMatchObject({
      rootId: '',
      isReplyInThread: false
    });
    expect(decode(encodePutMessageRequest({ chatId: 'oc_1', text: '新话题', rootId: 'om_1' }))).toMatchObject({
      rootId: 'om_1',
      isReplyInThread: true
    });
    expect(decode(encodePutMessageRequest({ chatId: 'oc_1', text: '引用', rootId: 'om_1', quote: true }))).toMatchObject({
      rootId: 'om_1',
      isReplyInThread: false
    });
    expect(decode(encodePutMessageRequest({ chatId: 'oc_1', text: '话题内', rootId: 'om_1', threadChat: true }))).toMatchObject({
      rootId: 'om_1',
      isReplyInThread: false
    });
  });

  it('reads chat and chatter avatars from lookup responses', () => {
    const chats = encode('chats.PullChatsByIdsResponse', {
      chats: {
        oc_1: {
          id: 'oc_1',
          name: '测试群',
          type: 2,
          lastMessagePosition: 10,
          openChatId: 'oc_open_1',
          avatar: { urls: ['https://example.com/chat.png'] }
        },
        oc_2: {
          id: 'oc_2',
          name: '海外群',
          type: 2,
          avatar: { secureUrls: ['https://p1.pstatp.com/origin/v3_0016s_group_avatar'] }
        }
      }
    });
    const decodedChats = decodeChatsResponse(chats);
    expect(decodedChats.find(chat => chat.id === 'oc_1')).toMatchObject({
      name: '测试群',
      openChatId: 'oc_open_1',
      avatarUrl: 'https://example.com/chat.png'
    });
    expect(decodedChats.find(chat => chat.id === 'oc_2')).toMatchObject({
      avatarUrl: 'https://s1-imfile.feishucdn.com/static-resource/v1/v3_0016s_group_avatar~?image_size=noop&cut_type=&quality=&format=image&sticker_format=.webp'
    });

    const chatters = encode('chatters.PullChattersByIdsResponse', {
      chatters: {
        '42': {
          id: '42',
          name: '张三',
          avatarImage: { urls: ['https://example.com/user.png'] }
        }
      }
    });
    expect(decodeChattersResponse(chatters)[0]).toMatchObject({
      id: '42',
      name: '张三',
      avatarUrl: 'https://example.com/user.png'
    });
  });

  it('encodes IMAGE and FILE PutMessageRequest payloads with required media fields and reply semantics', () => {
    const decodeReq = (bytes: Buffer) => {
      const msgType = root.lookupType('lark.messages.PutMessageRequest');
      return msgType.toObject(msgType.decode(bytes), {
        longs: String,
        enums: Number,
        defaults: false
      }) as Record<string, unknown>;
    };

    const imageReq = decodeReq(encodePutImageMessageRequest({
      chatId: '7246718914305097756',
      imageKey: 'img_v3_02abc',
      rootId: '7246718914305097758',
      quote: true
    }));
    expect(imageReq).toMatchObject({
      type: 5,
      chatId: '7246718914305097756',
      rootId: '7246718914305097758',
      parentId: '7246718914305097758',
      isNotified: true,
      version: 1,
      content: {
        imageKey: 'img_v3_02abc',
        cryptoToken: 'img_v3_02abc'
      }
    });
    expect(imageReq.isReplyInThread ?? false).toBe(false);

    const fileReq = decodeReq(encodePutFileMessageRequest({
      chatId: '7246718914305097756',
      fileKey: 'file_v3_02xyz',
      fileName: 'report.pdf',
      fileSize: 4096,
      fileMime: 'application/pdf',
      rootId: '7246718914305097758'
    }));
    expect(fileReq).toMatchObject({
      type: 3,
      chatId: '7246718914305097756',
      rootId: '7246718914305097758',
      parentId: '7246718914305097758',
      isReplyInThread: true,
      content: {
        fileKey: 'file_v3_02xyz',
        fileName: 'report.pdf',
        fileSize: '4096',
        fileMime: 'application/pdf'
      }
    });
  });

  it('round-trips pan media upload protobuf requests and responses including unsigned crc32 values', () => {
    expect(decodePutFileResponse(encodePutFileResponse('img_v3_uploaded'))).toEqual({ key: 'img_v3_uploaded' });

    const createdReq = decodeCreateFileUploadRequest(encodeCreateFileUploadRequest({
      fileName: 'archive.zip',
      fileSize: 1234567
    }));
    expect(createdReq).toEqual({ fileType: 1, fileName: 'archive.zip', fileSize: '1234567' });

    expect(decodeCreateFileUploadResponse(encodeCreateFileUploadResponse({
      uploadId: 'file_v3_upload_1',
      isSwifted: true
    }))).toEqual({ uploadId: 'file_v3_upload_1', isSwifted: true });

    // 0xCBF43926 = 3421780262 (> 2^31 - 1)，验证无符号 uint32 不溢出成负数。
    expect(decodeUploadFilePartResponse(encodeUploadFilePartResponse({ partId: 2, crc32: 0xcbf43926 })))
      .toEqual({ partId: 2, crc32: 0xcbf43926 });

    const completeReq = decodeCompleteFileUploadRequest(encodeCompleteFileUploadRequest({
      uploadId: 'file_v3_upload_1',
      fileName: 'archive.zip',
      mime: 'application/zip',
      partToCrc32: { 1: 0xcbf43926, 2: 0x12345678 }
    }));
    expect(completeReq).toEqual({
      uploadId: 'file_v3_upload_1',
      fileType: 1,
      fileName: 'archive.zip',
      mime: 'application/zip',
      partToCrc32: { '1': 0xcbf43926, '2': 0x12345678 }
    });

    expect(decodeCompleteFileUploadResponse(encodeCompleteFileUploadResponse({ code: 0, cryptoToken: 'tok_1' })))
      .toEqual({ code: 0, cryptoToken: 'tok_1' });
    expect(decodeCompleteFileUploadResponse(encodeCompleteFileUploadResponse({ code: 2 })))
      .toEqual({ code: 2, cryptoToken: '' });
  });

  it('round-trips PutTransmitMessageRequest/Response for normal chats and topic threads and decodes chat lastMessageId / enterpriseEmail', () => {
    const directReq = decodePutTransmitMessageRequest(encodePutTransmitMessageRequest({
      chatId: '7246718914305097756',
      messageId: '7246718914305097799',
      cid: 'cid-fixed-1'
    }));
    expect(directReq).toEqual({
      chatIds: ['7246718914305097756'],
      messageId: '7246718914305097799',
      cids: { '7246718914305097756': 'cid-fixed-1' },
      targets: {}
    });

    const threadReq = decodePutTransmitMessageRequest(encodePutTransmitMessageRequest({
      chatId: '7246718914305097756',
      messageId: '7246718914305097799',
      threadId: '7246718914305097800',
      cid: 'cid-thread-1'
    }));
    expect(threadReq).toEqual({
      chatIds: ['7246718914305097756'],
      messageId: '7246718914305097799',
      cids: { '7246718914305097756': 'cid-thread-1' },
      targets: {
        '7246718914305097756': {
          targetType: 2,
          threadIdsCidsMap: { '7246718914305097800': 'cid-thread-1' }
        }
      }
    });

    const decodedResp = decodePutTransmitMessageResponse(encodePutTransmitMessageResponse({
      messages: { '7246718914305097756': { id: '7246718914305097901', chatId: '7246718914305097756' } },
      threadMessages: {
        '7246718914305097800': {
          chatId: '7246718914305097756',
          message: { id: '7246718914305097902' },
          failed: false,
          cid: 'cid-thread-1'
        }
      }
    }));
    expect(decodedResp).toEqual({
      messages: { '7246718914305097756': { id: '7246718914305097901', chatId: '7246718914305097756' } },
      threadMessages: {
        '7246718914305097800': {
          chatId: '7246718914305097756',
          messageId: '7246718914305097902',
          failed: false,
          cid: 'cid-thread-1'
        }
      }
    });

    const chatsPayload = encode('chats.PullChatsByIdsResponse', {
      chats: {
        '9001': { id: '9001', name: '机器人私聊', type: 1, lastMessageId: '7900012', openChatId: 'oc_dm_1' }
      }
    });
    expect(decodeChatsResponse(chatsPayload)[0]).toMatchObject({
      id: '9001',
      lastMessageId: '7900012',
      openChatId: 'oc_dm_1'
    });

    const chattersPayload = encode('chatters.PullChattersByIdsResponse', {
      chatters: {
        '42': { id: '42', name: '张三', enterpriseEmail: 'zhangsan@corp.com' }
      }
    });
    expect(decodeChattersResponse(chattersPayload)[0]).toMatchObject({
      id: '42',
      email: 'zhangsan@corp.com'
    });
  });

  it('extracts image metadata from standalone IMAGE (type 5) and rich-text POST/TEXT embedded images', () => {
    const standaloneV1 = encode('messages.ImageContent', {
      image: {
        key: 'img_v2_fallback',
        origin: {
          key: 'img_v3_origin_1',
          width: 1280,
          height: 720,
          secureUrls: ['https://p1.pstatp.com/origin/v3_img_origin_1']
        }
      }
    });
    const standaloneV2 = encode('messages.ImageContent', {
      imageV2: { imageKey: 'img_v3_v2_only' }
    });
    const postContent = encode('messages.PostContent', {
      title: '周报截图',
      richText: {
        elementIds: ['p1', 'p2'],
        imageIds: ['img1', 'img2', 'img_dup'],
        elements: {
          dictionary: {
            p1: { tag: 3, childIds: ['t1', 'img1'] },
            p2: { tag: 3, childIds: ['img2', 'img_dup'] },
            t1: { tag: 1, property: encode('entities.RichTextElement.TextProperty', { content: '请看下面两张图' }) },
            img1: {
              tag: 2,
              property: encode('entities.RichTextElement.ImageProperty', {
                originKey: 'img_v3_post_1',
                token: 'img_v3_post_1_tok',
                originWidth: 800,
                originHeight: 600,
                alt: '架构图'
              })
            },
            img2: {
              tag: 2,
              property: encode('entities.RichTextElement.ImageProperty', {
                token: 'img_v3_post_2',
                originWidth: 640,
                originHeight: 480
              })
            },
            img_dup: {
              tag: 2,
              property: encode('entities.RichTextElement.ImageProperty', {
                originKey: 'img_v3_post_1'
              })
            }
          }
        }
      }
    });

    const push = encode('messages.PushMessagesRequest', {
      messages: {
        om_img_1: {
          id: 'om_img_1',
          type: 5,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225600000,
          position: 1,
          content: standaloneV1
        },
        om_img_2: {
          id: 'om_img_2',
          type: 5,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225601000,
          position: 2,
          content: standaloneV2
        },
        om_post_1: {
          id: 'om_post_1',
          type: 2,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225602000,
          position: 3,
          content: postContent
        }
      }
    });

    const decoded = decodePushMessages(push);
    const byId = new Map(decoded.map(item => [item.messageId, item]));
    expect(byId.get('om_img_1')).toMatchObject({
      type: 5,
      content: '[图片]',
      images: [{
        imageKey: 'img_v3_origin_1',
        source: 'standalone',
        width: 1280,
        height: 720,
        urls: ['https://s1-imfile.feishucdn.com/static-resource/v1/v3_img_origin_1~?image_size=noop&cut_type=&quality=&format=image&sticker_format=.webp']
      }]
    });
    expect(byId.get('om_img_2')).toMatchObject({
      type: 5,
      content: '[图片]',
      images: [{
        imageKey: 'img_v3_v2_only',
        source: 'standalone'
      }]
    });
    expect(byId.get('om_post_1')).toMatchObject({
      type: 2,
      images: [
        { imageKey: 'img_v3_post_1', source: 'inline', width: 800, height: 600, alt: '架构图' },
        { imageKey: 'img_v3_post_2', source: 'inline', width: 640, height: 480 }
      ]
    });
    expect(byId.get('om_post_1')?.content).toContain('周报截图');
    expect(byId.get('om_post_1')?.content).toContain('[图片]');
    expect(extractMessageImages(5, Buffer.alloc(0))).toEqual([]);
    expect(extractMessageImages(5, Buffer.from([0xff, 0xff, 0xff]))).toEqual([]);
  });

  it('encodes distinct rootId and parentId across text, image and file PutMessageRequest (#96)', () => {
    const putType = root.lookupType('lark.messages.PutMessageRequest');
    const decodePut = (buf: Buffer) => putType.toObject(putType.decode(buf), { longs: String, defaults: false }) as {
      rootId?: string;
      parentId?: string;
      isReplyInThread?: boolean;
    };

    // 1) 深层引用链：rootId=M0, parentId=M2
    const deepText = decodePut(encodePutMessageRequest({
      chatId: '900001',
      text: '回复 M2',
      rootId: '700000',
      parentId: '700002'
    }));
    expect(deepText).toMatchObject({ rootId: '700000', parentId: '700002', isReplyInThread: true });

    const deepImage = decodePut(encodePutImageMessageRequest({
      chatId: '900001',
      imageKey: 'img_v3_deep',
      rootId: '700000',
      parentId: '700002',
      quote: true
    }));
    expect(deepImage).toMatchObject({ rootId: '700000', parentId: '700002' });
    expect(deepImage.isReplyInThread ?? false).toBe(false);

    const deepFile = decodePut(encodePutFileMessageRequest({
      chatId: '900001',
      fileKey: 'file_v3_deep',
      fileName: 'report.pdf',
      fileSize: 128,
      rootId: '700000',
      parentId: '700002',
      threadChat: true
    }));
    expect(deepFile).toMatchObject({ rootId: '700000', parentId: '700002' });
    expect(deepFile.isReplyInThread ?? false).toBe(false);

    // 2) 单边回落：只给 rootId 时 parent 回落 root；只给 parentId 时 root 回落 parent
    expect(decodePut(encodePutMessageRequest({ chatId: '900001', text: '仅 root', rootId: '700000' })))
      .toMatchObject({ rootId: '700000', parentId: '700000', isReplyInThread: true });
    expect(decodePut(encodePutMessageRequest({ chatId: '900001', text: '仅 parent', parentId: '700002' })))
      .toMatchObject({ rootId: '700002', parentId: '700002', isReplyInThread: true });
  });

  it('extracts sticker file_key from protobuf StickerContent and JSON bodies (#99)', () => {
    const stickerProtoContent = encode('messages.StickerContent', {
      key: 'v3_0037_sticker_pb',
      stickerSetId: 'set_1',
      stickerId: 'stk_1',
      width: 330,
      height: 330
    });
    const stickerJsonContent = Buffer.from(JSON.stringify({ file_key: 'v3_0037_sticker_json' }), 'utf8');

    const push = encode('messages.PushMessagesRequest', {
      messages: {
        om_stk_1: {
          id: 'om_stk_1',
          type: 10,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225600000,
          position: 1,
          content: stickerProtoContent
        },
        om_stk_2: {
          id: 'om_stk_2',
          type: 10,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225601000,
          position: 2,
          content: stickerJsonContent
        },
        om_stk_empty: {
          id: 'om_stk_empty',
          type: 10,
          fromId: '100',
          chatId: 'oc_1',
          chatType: 2,
          createTime: 1767225602000,
          position: 3,
          content: Buffer.alloc(0)
        }
      }
    });

    const decoded = decodePushMessages(push);
    const byId = new Map(decoded.map(item => [item.messageId, item]));
    expect(byId.get('om_stk_1')).toMatchObject({
      type: 10,
      content: '[表情包]',
      images: [{ imageKey: 'v3_0037_sticker_pb', source: 'sticker', width: 330, height: 330 }]
    });
    expect(byId.get('om_stk_2')).toMatchObject({
      type: 10,
      content: '[表情包]',
      images: [{ imageKey: 'v3_0037_sticker_json', source: 'sticker' }]
    });
    expect(byId.get('om_stk_empty')?.images ?? []).toEqual([]);
    expect(extractMessageImages(10, Buffer.from('{"other":1}'))).toEqual([]);
  });
});
