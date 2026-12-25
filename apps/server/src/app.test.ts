import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    // 默认仍指向真实家目录，仅个别用例改到临时目录，避免 buildApp 启动时扫真实 ~/.agentdock/uploads。
    homedir: vi.fn(() => actual.homedir())
  };
});
import { setWebPassword } from './web-password.js';
import { verifyWebToken, webAccessCookieName, webAccessCookieNameFor } from './web-access.js';
import { buildApp, RECORD_EVENT_LIMIT, TURN_EVENT_BYTE_LIMIT, TURN_EVENT_ROW_LIMIT } from './app.js';
import { ShareLinkService } from './share-link.js';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { larkBotsConfigKey, larkCredentialsConfigKey } from './lark/config.js';
import { AssistantService } from './assistant/service.js';

const apps: any[] = [];
const tempDirectories: string[] = [];
const repositories: Array<ReturnType<typeof createRepositories>> = [];
function listenerPool() {
  let activeAppIds: string[] = [];
  return {
    get listening() { return activeAppIds.length > 0; },
    get activeAppIds() { return activeAppIds; },
    sync: vi.fn(async (configs: Array<{ appId: string; listening: boolean }>) => { activeAppIds = configs.filter(config => config.listening).map(config => config.appId); }),
    stop: vi.fn(() => { activeAppIds = []; })
  };
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repository of repositories.splice(0)) repository.close();
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('HTTP API boundary', () => {
  it('only forwards whitelisted fields when creating a session', async () => {
    const start = vi.fn(async (input: unknown) => ({ id: 'ses_new', input }));
    const app = await buildApp({ start } as any); apps.push(app);

    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'codex', source: 'side-chat', sourceId: 'ses_parent', resumeSessionId: 'ext-1', importTurns: [{ prompt: 'forged', events: [] }] } });
    expect(created.statusCode).toBe(200);
    expect(start).toHaveBeenCalledWith({ agentId: 'codex', cwd: undefined, model: undefined, reasoningEffort: undefined, systemPrompt: undefined, source: 'side-chat', sourceId: 'ses_parent' });

    for (const source of ['import', 'lark']) {
      const forged = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'codex', source, sourceId: 'ext-1' } });
      expect(forged.statusCode).toBe(400);
      expect(forged.json().error.code).toBe('INVALID_SOURCE');
    }
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('refuses to hand over Lark-originated sessions and only binds a session to one group', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_bot', appSecret: 'secret_bot' }]));
    const sessions: Record<string, any> = { ses_lark: { id: 'ses_lark', agentId: 'codex', source: 'lark', sourceId: 'cli_bot:oc_origin:group:chat' }, ses_web: { id: 'ses_web', agentId: 'codex', title: 'Web' } };
    const runtime = { getSession: vi.fn(async (id: string) => sessions[id]) };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { image_key: 'img_v3_handover_avatar' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_handover' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, cardMappings: repos.channelMappings, fetcher: fetcher as typeof fetch, listener: listenerPool(), runtime: runtime as any } }); apps.push(app);

    const lark = await app.inject({ method: 'POST', url: '/api/sessions/ses_lark/handover', payload: { appId: 'cli_bot' } });
    expect(lark.statusCode).toBe(409);
    expect(lark.json().error.code).toBe('LARK_SESSION_NOT_HANDOVERABLE');

    const created = await app.inject({ method: 'POST', url: '/api/sessions/ses_web/handover', payload: { appId: 'cli_bot' } });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ sessionId: 'ses_web', chatId: 'oc_handover' });

    const duplicate = await app.inject({ method: 'POST', url: '/api/sessions/ses_web/handover', payload: { appId: 'cli_bot' } });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('SESSION_ALREADY_HANDED_OVER');
    // 只建了一次群：token + 上传默认群头像 + createChat 各一次，重复提交没有触发飞书调用。
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String((fetcher.mock.calls[2] as unknown as [string, RequestInit])[1].body))).toMatchObject({ avatar: 'img_v3_handover_avatar' });
  });

  it('rejects invalid handover member ids before creating another chat', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_bot', appSecret: 'secret_bot' }]));
    const runtime = { getSession: vi.fn(async () => ({ id: 'ses_web', agentId: 'codex', title: 'Web' })) };
    const fetcher = vi.fn();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, cardMappings: repos.channelMappings, fetcher: fetcher as typeof fetch, listener: listenerPool(), runtime: runtime as any } }); apps.push(app);

    const invalid = await app.inject({ method: 'POST', url: '/api/sessions/ses_web/handover', payload: { appId: 'cli_bot', memberOpenIds: ['ou_valid', 'not-an-open-id'] } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_HANDOVER_MEMBER');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('names a main-session handover after the current kitten and syncs the bot profile', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_bot', appSecret: 'secret_bot', webBaseUrl: 'https://dock.example.com' }]));
    const cats = [
      { id: 'acat_old', familyId: 'fam_main', generation: 1, sessionId: 'ses_old', name: '小A同学', state: 'retired' },
      { id: 'acat_new', familyId: 'fam_main', generation: 2, sessionId: 'ses_new', name: '小B同学', state: 'active' }
    ];
    const assistant = { lifecycle: { lineage: () => cats }, mainSessionId: 'ses_new' } as any;
    const runtime = { getSession: vi.fn(async (id: string) => id === 'ses_new' ? { id, agentId: 'codex', source: 'assistant-main', title: '主会话' } : undefined) };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { image_key: 'img_v3_kitten' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_kitten' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, cardMappings: repos.channelMappings, fetcher: fetcher as typeof fetch, listener: listenerPool(), runtime: runtime as any, assistant } }); apps.push(app);

    const created = await app.inject({ method: 'POST', url: '/api/sessions/ses_new/handover', payload: { appId: 'cli_bot' } });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      sessionId: 'ses_new', chatId: 'oc_kitten', name: '小B同学 · AgentDock',
      kitten: { name: '小B同学', generation: 2 },
      botProfile: { ok: true, supported: true, updated: true, name: '小B同学', generation: 2, avatarUpdated: true }
    });
    const [patchUrl, patchInit] = fetcher.mock.calls[3] as unknown as [string, RequestInit];
    expect(String(patchUrl)).toContain('/open-apis/application/v7/applications/cli_bot/base');
    expect(patchInit.method).toBe('PATCH');
    expect(JSON.parse(String(patchInit.body))).toMatchObject({
      avatar_url: 'https://dock.example.com/api/lark/kitten-avatar.png',
      i18ns: [{ i18n_key: 'zh_cn', name: '小B同学' }, { i18n_key: 'en_us', name: '小B同学' }]
    });

    const info = await app.inject({ method: 'GET', url: '/api/sessions/ses_new/handover' });
    expect(info.json().kitten).toMatchObject({ name: '小B同学', generation: 2 });

    const avatar = await app.inject({ method: 'GET', url: '/api/lark/kitten-avatar.png' });
    expect(avatar.statusCode).toBe(200);
    expect(avatar.headers['content-type']).toContain('image/png');
    expect(String(avatar.headers['cache-control'])).toContain('max-age=86400');
    expect(avatar.rawPayload.byteLength).toBeGreaterThan(1_000);
  });

  it('mounts optional Lark status, send, and update routes', async () => {
    const lark: any = { send: vi.fn(async () => ({ messageId: 'om_sent', chatId: 'oc_chat' })), update: vi.fn(async () => ({ messageId: 'om_sent' })) };
    const app = await buildApp({} as any, { lark: { env: { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'secret_test', LARK_AGENT_NAME: 'My Agent' }, service: lark } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: true, listening: false, defaultAgentName: 'My Agent' });
    expect((await app.inject({ method: 'POST', url: '/api/lark/send', payload: { receiveId: 'user@example.com', markdown: 'done' } })).json()).toEqual({ messageId: 'om_sent', chatId: 'oc_chat' });
    expect((await app.inject({ method: 'POST', url: '/api/lark/update', payload: { messageId: 'om_sent', markdown: 'updated' } })).json()).toEqual({ messageId: 'om_sent' });
    expect(lark.send).toHaveBeenCalledWith(expect.objectContaining({ markdown: 'done' }));
    expect(lark.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_sent', markdown: 'updated' }));
  });

  it('keeps AgentDock available when Lark is not configured', async () => {
    const app = await buildApp({} as any, { lark: { env: {} } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: false, missing: ['LARK_APP_ID', 'LARK_APP_SECRET'] });
    const response = await app.inject({ method: 'POST', url: '/api/lark/send', payload: { receiveId: 'user@example.com', markdown: 'done' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('LARK_NOT_CONFIGURED');
  });

  it('persists Lark credentials in SQLite without returning the secret', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true, version: 'codex-cli test' });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { message_id: 'om_saved', chat_id: 'oc_group' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, fetcher: fetcher as typeof fetch } }); apps.push(app);
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', defaultModel: 'model-a', defaultReasoningEffort: 'high' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ configured: true, bots: [{ configured: true, appId: 'cli_saved', name: 'cli_saved', tabLabel: 'cli_saved', setupComplete: true, defaultAgentId: 'codex', defaultModel: 'model-a', defaultReasoningEffort: 'high', listening: false, activeListening: false, groupToolsEnabled: true, groupToolsAllowSend: true, pushIntervalMs: 1000, traceLimit: 50, hideTraceOnComplete: true, allowedEmails: [], highRiskAllowedEmails: [], gateEnabled: false, softGateEnabled: false, hardGateEnabled: false, hookTrustConfirmed: false }], listeningDisabled: false });
    expect(saved.body).not.toContain('secret_saved');
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', defaultModel: 'model-a', defaultReasoningEffort: 'high', listening: false, groupToolsEnabled: true, groupToolsAllowSend: true, pushIntervalMs: 1000, traceLimit: 50, hideTraceOnComplete: true, allowedEmails: [], highRiskAllowedEmails: [], gateEnabled: false, softGateEnabled: false, hardGateEnabled: false, hookTrustConfirmed: false });
    const loaded = await app.inject({ method: 'GET', url: '/api/lark/config' });
    expect(loaded.json()).toEqual(saved.json());
    expect(loaded.body).not.toContain('secret_saved');
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: true });
    expect((await app.inject({ method: 'POST', url: '/api/lark/send', payload: { chatId: 'oc_group', markdown: 'hello', state: 'completed' } })).json()).toEqual({ messageId: 'om_saved', chatId: 'oc_group' });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ app_id: 'cli_saved', app_secret: 'secret_saved' });
  });

  it('supports keyless client_assertion inspect, save, redaction, and clearAppSecret via HTTP routes', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith('/oauth/v3/token')) {
        return new Response(JSON.stringify({ access_token: 'eyJ_keyless_route_token', expires_in: 7200 }), { status: 200 });
      }
      if (target.endsWith('/open-apis/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { app_name: '无密钥验收机器人', open_id: 'ou_keyless_route' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_keyless', chat_id: 'oc_group' } }), { status: 200 });
    });
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch, listener: listenerPool() } }); apps.push(app);

    // 1. Inspect keyless config before saving
    const inspected = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/inspect',
      payload: {
        appId: 'cli_keyless_http',
        authMode: 'client_assertion',
        clientAssertion: { type: 'private_key', privateKeyPem: privateKey, keyId: 'kid_http' }
      }
    });
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json()).toEqual({ appName: '无密钥验收机器人', openId: 'ou_keyless_route' });

    // 2. Save keyless bot (no appSecret) and verify strict redaction on PUT/GET
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark/config',
      payload: {
        stage: 'lark',
        appId: 'cli_keyless_http',
        authMode: 'client_assertion',
        clientAssertion: { type: 'private_key', privateKeyPem: privateKey, keyId: 'kid_http' }
      }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain('BEGIN PRIVATE KEY');
    expect(saved.json().bots[0]).toMatchObject({
      appId: 'cli_keyless_http',
      name: '无密钥验收机器人',
      authMode: 'client_assertion',
      hasAppSecret: false,
      clientAssertion: { type: 'private_key', hasPrivateKeyPem: true, keyId: 'kid_http', ttlSeconds: 120 }
    });

    const loaded = await app.inject({ method: 'GET', url: '/api/lark/config' });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.body).not.toContain('BEGIN PRIVATE KEY');
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: true, configuredBots: 1 });

    // 3. Inspect existing bot with blank privateKeyPem reuses saved inline PEM
    const reInspect = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/inspect',
      payload: {
        originalAppId: 'cli_keyless_http',
        appId: 'cli_keyless_http',
        authMode: 'client_assertion',
        clientAssertion: { type: 'private_key', privateKeyPath: '', privateKeyPem: '' }
      }
    });
    expect(reInspect.statusCode).toBe(200);
    expect(reInspect.json().appName).toBe('无密钥验收机器人');

    // 4. Send message via keyless bot uses OAuth jwt-bearer token
    const sent = await app.inject({
      method: 'POST',
      url: '/api/lark/send',
      payload: { botAppId: 'cli_keyless_http', chatId: 'oc_group', markdown: 'hello keyless', state: 'completed' }
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ messageId: 'om_keyless', chatId: 'oc_group' });
  });

  it('syncs bot profile (name and avatarUrl) for both app_secret and client_assertion bots without resending credentials', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    let secretBotName = '旧密钥机器人';
    let secretBotAvatar = 'https://example.com/old-secret.png';
    let keylessBotName = '旧无密钥机器人';
    let keylessBotAvatar = 'https://example.com/old-keyless.png';
    let failSecretSync = false;

    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_secret_sync', expire: 7200 }), { status: 200 });
      }
      if (target.endsWith('/oauth/v3/token')) {
        return new Response(JSON.stringify({ access_token: 't_keyless_sync', expires_in: 7200 }), { status: 200 });
      }
      if (target.endsWith('/open-apis/bot/v3/info')) {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        if (auth.includes('t_secret_sync')) {
          if (failSecretSync) {
            return new Response(JSON.stringify({ code: 99991663, msg: 'invalid token' }), { status: 400 });
          }
          return new Response(JSON.stringify({ code: 0, bot: { app_name: secretBotName, open_id: 'ou_secret_bot', avatar_url: secretBotAvatar } }), { status: 200 });
        }
        if (auth.includes('t_keyless_sync')) {
          return new Response(JSON.stringify({ code: 0, bot: { app_name: keylessBotName, open_id: 'ou_keyless_bot', avatar_url: keylessBotAvatar } }), { status: 200 });
        }
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    });

    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch, listener: listenerPool() } }); apps.push(app);

    const putSecret = await app.inject({
      method: 'PUT',
      url: '/api/lark/config',
      payload: { stage: 'lark', appId: 'cli_secret_sync', appSecret: 'secret_sync_val' }
    });
    expect(putSecret.statusCode).toBe(200);
    const putKeyless = await app.inject({
      method: 'PUT',
      url: '/api/lark/config',
      payload: {
        stage: 'lark',
        appId: 'cli_keyless_sync',
        authMode: 'client_assertion',
        clientAssertion: { type: 'private_key', privateKeyPem: privateKey, keyId: 'kid_sync' }
      }
    });
    expect(putKeyless.statusCode).toBe(200);

    secretBotName = '新密钥机器人';
    secretBotAvatar = 'https://example.com/new-secret.png';
    keylessBotName = '新无密钥机器人';
    keylessBotAvatar = 'https://example.com/new-keyless.png';

    const syncSecret = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/sync',
      payload: { appId: 'cli_secret_sync' }
    });
    expect(syncSecret.statusCode).toBe(200);
    expect(syncSecret.body).not.toContain('secret_sync_val');
    expect(syncSecret.json().botInfo).toEqual({
      appName: '新密钥机器人',
      openId: 'ou_secret_bot',
      avatarUrl: 'https://example.com/new-secret.png'
    });
    expect(syncSecret.json().config.bots.find((b: { appId: string }) => b.appId === 'cli_secret_sync')).toMatchObject({
      name: '新密钥机器人',
      avatarUrl: 'https://example.com/new-secret.png'
    });

    const syncKeyless = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/sync',
      payload: { appId: 'cli_keyless_sync' }
    });
    expect(syncKeyless.statusCode).toBe(200);
    expect(syncKeyless.body).not.toContain('BEGIN PRIVATE KEY');
    expect(syncKeyless.json().botInfo).toEqual({
      appName: '新无密钥机器人',
      openId: 'ou_keyless_bot',
      avatarUrl: 'https://example.com/new-keyless.png'
    });
    expect(syncKeyless.json().config.bots.find((b: { appId: string }) => b.appId === 'cli_keyless_sync')).toMatchObject({
      name: '新无密钥机器人',
      avatarUrl: 'https://example.com/new-keyless.png',
      authMode: 'client_assertion'
    });

    // Unknown bot returns 404
    const missing = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/sync',
      payload: { appId: 'cli_nonexistent' }
    });
    expect(missing.statusCode).toBe(404);

    // Lark API error returns readable error
    failSecretSync = true;
    const failed = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/sync',
      payload: { appId: 'cli_secret_sync' }
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error?.message).toBeTruthy();

    // Batch sync without appId reports synced and failed bots
    const batch = await app.inject({
      method: 'POST',
      url: '/api/lark/bot/sync',
      payload: {}
    });
    expect(batch.statusCode).toBe(200);
    expect(batch.json().synced).toHaveLength(1);
    expect(batch.json().synced[0].appId).toBe('cli_keyless_sync');
    expect(batch.json().failed).toHaveLength(1);
    expect(batch.json().failed[0].appId).toBe('cli_secret_sync');
  });

  it('persists names without querying group membership while saving', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_group', name: '研发群', external: false }], has_more: false } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { users: [{ member_id: 'ou_user', member_id_type: 'open_id', open_id: 'ou_user', name: '涂泽国' }], has_more: false, user_total: 1 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '真实姓名机器人', open_id: 'ou_bot' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_group', name: '研发群', external: false }], has_more: false } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { users: [{ member_id: 'ou_user', member_id_type: 'open_id', open_id: 'ou_user', name: '涂泽国' }], has_more: false, user_total: 1 } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch, listener: listenerPool() } }); apps.push(app);
    await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_named', appSecret: 'secret_named' } });

    const chats = await app.inject({ method: 'GET', url: '/api/lark/bots/cli_named/chats' });
    expect(chats.json()).toEqual({ items: [{ chatId: 'oc_group', name: '研发群', external: false }], hasMore: false });
    const members = await app.inject({ method: 'GET', url: '/api/lark/bots/cli_named/chats/oc_group/members' });
    expect(members.json()).toMatchObject({ items: [{ memberId: 'ou_user', openId: 'ou_user', memberType: 'user', name: '涂泽国' }], hasMore: false, memberTotal: 1 });

    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'lark', originalAppId: 'cli_named', allowedUserNames: ['涂泽国'], allowedEmails: [] } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().bots[0]).toMatchObject({ allowedUsers: [], allowedUserNames: ['涂泽国'], allowedEmails: [] });
    expect(fetcher).toHaveBeenCalledTimes(6);
    const loaded = await app.inject({ method: 'GET', url: '/api/lark/config' });
    expect(loaded.json().bots[0].allowedUserNames).toEqual(['涂泽国']);
  });

  it('keeps existing open_id bindings when the form resubmits unchanged names', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, listener: listenerPool() } }); apps.push(app);
    await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_bound', appSecret: 'secret', allowedUsers: [{ openId: 'ou_member', name: '成员' }] } });
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_bound', allowedUserNames: ['成员'], traceLimit: 60 } });
    expect(saved.json().bots[0]).toMatchObject({ allowedUsers: [{ openId: 'ou_member', name: '成员' }], allowedUserNames: [], traceLimit: 60 });
    const cleared = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_bound', allowedUserNames: [] } });
    expect(cleared.json().bots[0]).toMatchObject({ allowedUsers: [], allowedUserNames: [] });
  });

  it('preserves deferred lists on partial updates and clears them explicitly', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, listener: listenerPool() } }); apps.push(app);
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_deferred', appSecret: 'secret', allowedUserNames: [' 成员 ', '成员'], allowedBotNames: ['机器人'], highRiskAllowedUserNames: ['管理员'], gateEnabled: false } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().bots[0]).toMatchObject({ allowedUserNames: ['成员'], allowedBotNames: ['机器人'], highRiskAllowedUserNames: ['管理员'], traceLimit: 50 });
    expect(saved.json().bots[0].webBaseUrl).toBeUndefined();
    const updated = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_deferred', webBaseUrl: 'https://example.com' } });
    expect(updated.json().bots[0]).toMatchObject({ allowedUserNames: ['成员'], allowedBotNames: ['机器人'], highRiskAllowedUserNames: ['管理员'] });
    const cleared = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_deferred', allowedUserNames: [], allowedBotNames: [], highRiskAllowedUserNames: [], webBaseUrl: '' } });
    expect(cleared.json().bots[0]).toMatchObject({ allowedUsers: [], allowedUserNames: [], allowedBots: [], allowedBotNames: [], highRiskAllowedUsers: [], highRiskAllowedUserNames: [] });
    expect(cleared.json().bots[0].webBaseUrl).toBeUndefined();
  });

  it('validates allowlist formats on save, promotes direct ou_* open_ids, and exposes pre-check & visible member picker APIs (#190)', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('/auth/v3/tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }), { status: 200 });
      }
      if (target.includes('/open-apis/im/v1/chats?')) {
        return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_dev', name: '研发群', external: false }, { chat_id: 'oc_ops', name: '运维群', external: false }], has_more: false } }), { status: 200 });
      }
      if (target.includes('/chats/oc_dev/members/list')) {
        return new Response(JSON.stringify({ code: 0, data: { users: [{ member_id: 'ou_zs', open_id: 'ou_zs', name: '张三' }, { member_id: 'ou_zw1', open_id: 'ou_zw1', name: '张伟' }], has_more: false } }), { status: 200 });
      }
      if (target.includes('/chats/oc_ops/members/list')) {
        return new Response(JSON.stringify({ code: 0, data: { users: [{ member_id: 'ou_zw2', open_id: 'ou_zw2', name: '张伟' }], has_more: false } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, bot: { app_name: '白名单测试机器人', open_id: 'ou_bot' } }), { status: 200 });
    });
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch, listener: listenerPool() } }); apps.push(app);

    // 1. 明显非法格式（邮箱）在保存阶段立即返回 400
    const badEmail = await app.inject({
      method: 'PUT',
      url: '/api/lark/config',
      payload: { appId: 'cli_allowlist', appSecret: 'secret', allowedUserNames: ['张三', 'alice@company.com'] }
    });
    expect(badEmail.statusCode).toBe(400);
    expect(badEmail.json()).toMatchObject({ error: { code: 'INVALID_LARK_ALLOWLIST_ENTRY' } });

    // 2. 直填 ou_* 立即落盘到 allowedUsers，姓名留在 allowedUserNames
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark/config',
      payload: { appId: 'cli_allowlist', appSecret: 'secret', allowedUserNames: ['ou_direct_1', '张三'] }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().bots[0]).toMatchObject({
      allowedUsers: [{ openId: 'ou_direct_1', name: 'ou_direct_1' }],
      allowedUserNames: ['张三']
    });

    // 3. POST /api/lark/allowlist/validate 逐条回报状态及重名候选
    const validated = await app.inject({
      method: 'POST',
      url: '/api/lark/allowlist/validate',
      payload: { appId: 'cli_allowlist', entries: ['张三', 'ou_direct_1', 'alice.smith', '张伟', 'bad@example.com'] }
    });
    expect(validated.statusCode).toBe(200);
    expect(validated.json()).toMatchObject({
      ok: true,
      scannedChats: 2,
      scannedMembers: 3,
      entries: [
        { input: '张三', status: 'matched', user: { openId: 'ou_zs', name: '张三' }, chatNames: ['研发群'] },
        { input: 'ou_direct_1', status: 'direct_open_id', user: { openId: 'ou_direct_1', name: 'ou_direct_1' } },
        { input: 'alice.smith', status: 'not_found' },
        {
          input: '张伟',
          status: 'ambiguous',
          candidates: [
            { openId: 'ou_zw1', name: '张伟', chatNames: ['研发群'] },
            { openId: 'ou_zw2', name: '张伟', chatNames: ['运维群'] }
          ]
        },
        { input: 'bad@example.com', status: 'invalid' }
      ]
    });

    // 4. GET /api/lark/member-search?mode=contains 返回可见群成员及所属群
    const picker = await app.inject({
      method: 'GET',
      url: '/api/lark/member-search?appId=cli_allowlist&mode=contains&q=%E5%BC%A0'
    });
    expect(picker.statusCode).toBe(200);
    expect(picker.json()).toMatchObject({
      scannedChats: 2,
      scannedMembers: 3,
      users: [
        { openId: 'ou_zs', name: '张三', chatNames: ['研发群'] },
        { openId: 'ou_zw1', name: '张伟', chatNames: ['研发群'] },
        { openId: 'ou_zw2', name: '张伟', chatNames: ['运维群'] }
      ]
    });

    // 5. 缺少 OpenAPI 权限时返回 isPermissionError=true 与权限直达链接
    const permFetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/auth/v3/tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 99991672, msg: 'Access denied. One of the following scopes is required: im:chat:read' }), { status: 403 });
    });
    const permApp = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: permFetcher as typeof fetch, listener: listenerPool() } }); apps.push(permApp);
    const permRes = await permApp.inject({
      method: 'POST',
      url: '/api/lark/allowlist/validate',
      payload: { appId: 'cli_allowlist', entries: ['张三'] }
    });
    expect(permRes.statusCode).toBe(200);
    expect(permRes.json()).toMatchObject({
      ok: false,
      isPermissionError: true,
      permissionUrl: 'https://open.larkoffice.com/app/cli_allowlist/auth'
    });
  });

  it('starts and stops the optional Lark listener from persisted config', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const listener = listenerPool();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener } }); apps.push(app);
    await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', listening: false } });
    listener.sync.mockClear();
    const enabled = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', listening: true } });
    expect(enabled.json().bots[0]).toMatchObject({ appId: 'cli_saved', listening: true, activeListening: true });
    expect(listener.sync).toHaveBeenCalledOnce();
    const disabled = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', listening: false } });
    expect(disabled.json().bots[0]).toMatchObject({ appId: 'cli_saved', listening: false, activeListening: false });
  });

  it('persists the listener switch and retries a transient first connection failure within one save', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    let activeAppIds: string[] = []; let failedOnce = false;
    const listener = {
      get listening() { return activeAppIds.length > 0; },
      get activeAppIds() { return activeAppIds; },
      sync: vi.fn(async (configs: Array<{ appId: string; listening: boolean }>) => {
        if (configs.some(config => config.listening) && !failedOnce) { failedOnce = true; throw new Error('transient websocket failure'); }
        activeAppIds = configs.filter(config => config.listening).map(config => config.appId);
      }),
      stop: vi.fn()
    };
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener } }); apps.push(app);
    await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', listening: false } });
    listener.sync.mockClear();
    const response = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', listening: true } });
    expect(response.statusCode).toBe(200);
    expect(response.json().bots[0]).toMatchObject({ listening: true, activeListening: true });
    expect(listener.sync).toHaveBeenCalledTimes(2);
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].listening).toBe(true);
  });

  it('allows listening with valid Lark credentials before an Agent is configured', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const listener = listenerPool();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: 'Listener only', open_id: 'ou_bot' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener, fetcher: fetcher as typeof fetch } }); apps.push(app);
    const response = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'lark', appId: 'cli_saved', appSecret: 'secret_saved', listening: true } });
    expect(response.statusCode).toBe(200);
    expect(response.json().bots[0]).toMatchObject({ appId: 'cli_saved', setupComplete: false, listening: true, activeListening: true });
    expect(listener.sync).toHaveBeenLastCalledWith([expect.objectContaining({ appId: 'cli_saved', listening: true })]);
    expect(listener.sync.mock.calls.at(-1)?.[0]?.[0]).not.toHaveProperty('defaultAgentId');
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ appId: 'cli_saved', listening: true });
  });

  it('keeps the persisted listener switch unchanged when startup disables listening', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    await repos.config.set(larkCredentialsConfigKey, JSON.stringify({ appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', listening: true, pushIntervalMs: 1200, hideTraceOnComplete: false }));
    const listener = listenerPool();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener, listeningDisabled: true } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/lark/config' })).json()).toMatchObject({ listeningDisabled: true, bots: [expect.objectContaining({ listening: true, activeListening: false, pushIntervalMs: 1200 })] });
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', listening: false, pushIntervalMs: 1500 } });
    expect(saved.json()).toMatchObject({ listeningDisabled: true, bots: [expect.objectContaining({ listening: true, activeListening: false, pushIntervalMs: 1500 })] });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].listening).toBe(true);
    expect(listener.sync).not.toHaveBeenCalled();
  });

  it('propagates listeningDisabledSource and formats bot listener recover 409 copy accurately across env, cli, both, and unspecified (#173)', async () => {
    const cases: Array<{
      label: string;
      env: NodeJS.ProcessEnv;
      source?: 'cli' | 'env' | 'both';
      expectedSource?: 'cli' | 'env' | 'both';
      mustContain: string[];
      mustNotContain: string[];
    }> = [
      {
        label: 'env only',
        env: { AGENTDOCK_DISABLE_LARK_LISTENER: 'true' },
        expectedSource: 'env',
        mustContain: ['AGENTDOCK_DISABLE_LARK_LISTENER=true', '无法恢复机器人监听'],
        mustNotContain: ['--no-lark-listen']
      },
      {
        label: 'cli only',
        env: {},
        source: 'cli',
        expectedSource: 'cli',
        mustContain: ['--no-lark-listen', '无法恢复机器人监听'],
        mustNotContain: ['AGENTDOCK_DISABLE_LARK_LISTENER']
      },
      {
        label: 'both',
        env: { AGENTDOCK_DISABLE_LARK_LISTENER: 'true' },
        source: 'both',
        expectedSource: 'both',
        mustContain: ['--no-lark-listen', 'AGENTDOCK_DISABLE_LARK_LISTENER=true', '无法恢复机器人监听'],
        mustNotContain: []
      },
      {
        label: 'unspecified fallback',
        env: {},
        expectedSource: undefined,
        mustContain: ['--no-lark-listen', 'AGENTDOCK_DISABLE_LARK_LISTENER=true', '无法恢复机器人监听'],
        mustNotContain: []
      }
    ];

    for (const item of cases) {
      const repos = createRepositories(':memory:'); repositories.push(repos);
      await repos.config.set(larkCredentialsConfigKey, JSON.stringify({ appId: 'cli_saved', appSecret: 'secret_saved', listening: true }));
      const app = await buildApp({} as any, {
        lark: {
          env: item.env,
          config: repos.config,
          agents: repos.agents,
          listener: listenerPool(),
          listeningDisabled: true,
          ...(item.source ? { listeningDisabledSource: item.source } : {})
        }
      });
      apps.push(app);

      const cfg = (await app.inject({ method: 'GET', url: '/api/lark/config' })).json();
      expect(cfg.listeningDisabled, item.label).toBe(true);
      expect(cfg.listeningDisabledSource, item.label).toBe(item.expectedSource);

      const status = (await app.inject({ method: 'GET', url: '/api/lark/status' })).json();
      expect(status.listeningDisabled, item.label).toBe(true);
      expect(status.listeningDisabledSource, item.label).toBe(item.expectedSource);

      const recover = await app.inject({ method: 'POST', url: '/api/lark/bots/cli_saved/listener/recover', payload: { enableListening: true } });
      expect(recover.statusCode, item.label).toBe(409);
      const errMsg = recover.json()?.error?.message ?? '';
      for (const token of item.mustContain) expect(errMsg, `${item.label} must contain ${token}`).toContain(token);
      for (const token of item.mustNotContain) expect(errMsg, `${item.label} must not contain ${token}`).not.toContain(token);
    }
  });

  it('restores an enabled listener from SQLite on startup', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkCredentialsConfigKey, JSON.stringify({ appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', listening: true, pushIntervalMs: 1000, hideTraceOnComplete: false }));
    const listener = listenerPool();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, listener } }); apps.push(app);
    expect(listener.sync).toHaveBeenCalledWith([expect.objectContaining({ listening: true, pushIntervalMs: 1000, traceLimit: 50 })]);
    expect((await app.inject({ method: 'GET', url: '/api/lark/config' })).json()).toMatchObject({
      bots: [expect.objectContaining({ listening: true, activeListening: true, groupToolsEnabled: true, groupToolsAllowSend: true, traceLimit: 50 })],
      groupToolsMigrationNotice: expect.objectContaining({ migratedAppIds: ['cli_saved'] })
    });
  });

  it('validates and persists Lark delivery policy', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents } }); apps.push(app);
    const invalid = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', pushIntervalMs: 499 } });
    expect(invalid.statusCode).toBe(400);
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex', pushIntervalMs: 20000, traceLimit: 8, hideTraceOnComplete: true } });
    expect(saved.json().bots[0]).toMatchObject({ pushIntervalMs: 20000, traceLimit: 8, hideTraceOnComplete: true });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ pushIntervalMs: 20000, traceLimit: 8, hideTraceOnComplete: true });
    const reset = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', traceLimit: null } });
    expect(reset.json().bots[0]).toMatchObject({ traceLimit: 50, mentionOnProgressCard: false });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ traceLimit: 50, mentionOnProgressCard: false });

    const enabledMention = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', mentionOnProgressCard: true } });
    expect(enabledMention.json().bots[0]).toMatchObject({ mentionOnProgressCard: true });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ mentionOnProgressCard: true });

    const afterAgentSave = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_saved', defaultAgentId: 'codex' } });
    expect(afterAgentSave.json().bots[0]).toMatchObject({ mentionOnProgressCard: true });

    const disabledMention = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', mentionOnProgressCard: false } });
    expect(disabledMention.json().bots[0]).toMatchObject({ mentionOnProgressCard: false, reactionResponseEnabled: true, ackReactionEnabled: true, ackReactionEmoji: 'OnIt', showQueuedCard: true });

    const mutedNoise = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', reactionResponseEnabled: false, ackReactionEnabled: false, ackReactionEmoji: 'Typing', showQueuedCard: false, groupMainReplyMode: 'thread' } });
    expect(mutedNoise.json().bots[0]).toMatchObject({ reactionResponseEnabled: false, ackReactionEnabled: false, ackReactionEmoji: 'Typing', showQueuedCard: false, groupMainReplyMode: 'thread' });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ reactionResponseEnabled: false, ackReactionEnabled: false, ackReactionEmoji: 'Typing', showQueuedCard: false, groupMainReplyMode: 'thread' });

    const fetched = await app.inject({ method: 'GET', url: '/api/lark/config' });
    expect(fetched.json().bots[0]).toMatchObject({ reactionResponseEnabled: false, ackReactionEnabled: false, ackReactionEmoji: 'Typing', showQueuedCard: false, groupMainReplyMode: 'thread' });

    const invalidReplyMode = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', groupMainReplyMode: 'invalid' as any } });
    expect(invalidReplyMode.statusCode).toBe(400);

    const invalidAckEmoji = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { originalAppId: 'cli_saved', ackReactionEmoji: '两个表情' } });
    expect(invalidAckEmoji.statusCode).toBe(400);
  });

  it('persists independent group-tool discovery and send policies', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents } }); apps.push(app);
    const created = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_saved', appSecret: 'secret_saved', defaultAgentId: 'codex' } });
    expect(created.json().bots[0]).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: true });
    const saved = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_saved', groupToolsEnabled: true, groupToolsAllowSend: false } });
    expect(saved.json().bots[0]).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });
    // Unrelated save preserves explicit read-only allowSend=false
    const afterPrompt = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_saved', preInjectPrompt: 'hi' } });
    expect(afterPrompt.json().bots[0]).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });
    // Explicit disable stays disabled across unrelated saves
    const disabled = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_saved', groupToolsEnabled: false } });
    expect(disabled.json().bots[0]).toMatchObject({ groupToolsEnabled: false, groupToolsAllowSend: false });
    const afterDisabledPrompt = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_saved', preInjectPrompt: 'still off' } });
    expect(afterDisabledPrompt.json().bots[0]).toMatchObject({ groupToolsEnabled: false, groupToolsAllowSend: false });
  });

  it('acks the one-time group-tools migration notice via HTTP route', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_old', appSecret: 'secret_old', name: '旧机器人', groupToolsEnabled: false, groupToolsAllowSend: false }]));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config } }); apps.push(app);
    const loaded = (await app.inject({ method: 'GET', url: '/api/lark/config' })).json();
    expect(loaded.bots[0]).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: true });
    expect(loaded.groupToolsMigrationNotice).toMatchObject({ migratedAppIds: ['cli_old'], migratedNames: ['旧机器人'] });
    const bad = await app.inject({ method: 'POST', url: '/api/lark/config/group-tools-migration-notice/ack', payload: {} });
    expect(bad.statusCode).toBe(400);
    const acked = await app.inject({ method: 'POST', url: '/api/lark/config/group-tools-migration-notice/ack', payload: { id: loaded.groupToolsMigrationNotice.id } });
    expect(acked.statusCode).toBe(200);
    expect(acked.json()).toEqual({ ok: true });
    const afterAck = (await app.inject({ method: 'GET', url: '/api/lark/config' })).json();
    expect(afterAck.groupToolsMigrationNotice).toBeUndefined();
  });

  it('keeps one unique panel per bot and persists each workspace independently', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const listener = listenerPool();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener } }); apps.push(app);
    const first = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { name: '超级智慧大脑', appId: 'cli_one', appSecret: 'secret_one', workspace: '/work/one', defaultAgentId: 'codex' } });
    expect(first.statusCode).toBe(200);
    const duplicate = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { name: '重复机器人', appId: 'cli_one', appSecret: 'secret_other', workspace: '/work/duplicate', defaultAgentId: 'codex' } });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('LARK_BOT_ALREADY_CONFIGURED');
    const relative = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { name: '机器人二号', appId: 'cli_two', appSecret: 'secret_two', workspace: 'relative/path', defaultAgentId: 'codex' } });
    expect(relative.statusCode).toBe(400);
    const second = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { name: '机器人二号', appId: 'cli_two', appSecret: 'secret_two', workspace: '/work/two', defaultAgentId: 'codex' } });
    expect(second.json().bots).toEqual([
      expect.objectContaining({ appId: 'cli_one', name: '超级智慧大脑', workspace: '/work/one' }),
      expect.objectContaining({ appId: 'cli_two', name: '机器人二号', workspace: '/work/two' })
    ]);
  });

  it('creates a bot in two stages, auto-resolves its name, and disambiguates duplicate tab labels', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token-one', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '同名机器人', open_id: 'ou_one' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { user_ids: ['ou_visible'] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { user: { name: '可见用户', email: 'user@example.com' } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token-listen', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '同名机器人', open_id: 'ou_one' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token-two', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '同名机器人', open_id: 'ou_two' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, fetcher: fetcher as typeof fetch, listener: listenerPool() } }); apps.push(app);

    const first = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'lark', appId: 'cli_one', appSecret: 'secret_one', name: '伪造名称', workspace: '/work/one', allowedEmails: ['USER@EXAMPLE.COM'] } });
    expect(first.statusCode).toBe(200);
    expect(first.json().bots[0]).toMatchObject({ appId: 'cli_one', name: '同名机器人', setupComplete: false, allowedEmails: ['user@example.com'], listening: false });
    const firstAgent = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_one', defaultAgentId: 'codex' } });
    expect(firstAgent.json().bots[0]).toMatchObject({ setupComplete: true, defaultAgentId: 'codex' });
    const listeningFromFirstStep = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'lark', originalAppId: 'cli_one', listening: true, allowedEmails: [] } });
    expect(listeningFromFirstStep.json().bots[0]).toMatchObject({ setupComplete: true, listening: true, activeListening: true });

    const second = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'lark', appId: 'cli_two', appSecret: 'secret_two', workspace: '/work/two' } });
    expect(second.json().bots).toEqual([
      expect.objectContaining({ appId: 'cli_one', tabLabel: '同名机器人 · cli_one' }),
      expect.objectContaining({ appId: 'cli_two', tabLabel: '同名机器人 · cli_two', setupComplete: false })
    ]);
  });

  it('requires an installed hook, then locks the Agent while allowing model changes', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const workspace = await mkdtemp(join(tmpdir(), 'agentdock-hard-gate-')); tempDirectories.push(workspace);
    for (const id of ['codex', 'claude']) await repos.agents.save({ id, name: id, command: id, args: [], protocol: 'acp', cwd: workspace, env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true });
    const listener = listenerPool();
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, agents: repos.agents, listener } }); apps.push(app);
    await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { appId: 'cli_guard', appSecret: 'secret', workspace, defaultAgentId: 'codex' } });

    const invalidSyntax = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', gateEnabled: true, highRiskPattern: '(unclosed' } });
    expect(invalidSyntax.statusCode).toBe(400);
    expect(invalidSyntax.json().error).toMatchObject({ code: 'INVALID_HIGH_RISK_PATTERN', message: expect.stringContaining('语法错误') });
    const catastrophic = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', gateEnabled: true, highRiskPattern: '^(a+)+$' } });
    expect(catastrophic.statusCode).toBe(400);
    expect(catastrophic.json().error).toMatchObject({ code: 'INVALID_HIGH_RISK_PATTERN', message: expect.stringContaining('灾难性回溯') });
    const unsafeInstall = await app.inject({ method: 'POST', url: '/api/lark/hooks/install', payload: { appId: 'cli_guard', highRiskPattern: '^(a+)+$' } });
    expect(unsafeInstall.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/lark/hooks/status?appId=cli_guard' })).json()).toMatchObject({ installed: false });

    const beforeInstall = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', gateEnabled: true, hardGateEnabled: true } });
    expect(beforeInstall.statusCode).toBe(409);
    expect(beforeInstall.json().error.code).toBe('HARD_GATE_NOT_READY');

    const installed = await app.inject({ method: 'POST', url: '/api/lark/hooks/install', payload: { appId: 'cli_guard', highRiskPattern: 'rm\\b|examplecli\\b' } });
    expect(installed.statusCode).toBe(200);
    expect(installed.json()).toMatchObject({ supported: true, installed: true, writable: true, trustRequired: true });
    expect((await app.inject({ method: 'GET', url: '/api/lark/config' })).json().bots[0]).toMatchObject({ highRiskPattern: 'rm\\b|examplecli\\b', gateEnabled: true, softGateEnabled: true, hardGateEnabled: false, hookTrustConfirmed: true });

    const enabled = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', hardGateEnabled: true } });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().bots[0]).toMatchObject({ gateEnabled: true, softGateEnabled: true, hardGateEnabled: true });

    const modelChanged = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', defaultModel: 'model-b', defaultReasoningEffort: 'high' } });
    expect(modelChanged.statusCode).toBe(200);
    expect(modelChanged.json().bots[0]).toMatchObject({ defaultAgentId: 'codex', defaultModel: 'model-b', defaultReasoningEffort: 'high', hardGateEnabled: true });

    const locked = await app.inject({ method: 'PUT', url: '/api/lark/config', payload: { stage: 'agent', originalAppId: 'cli_guard', defaultAgentId: 'claude' } });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe('HARD_GATE_AGENT_LOCKED');
  });

  it('selects the requested persisted bot for service card calls', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_one', appSecret: 'secret_one', defaultAgentId: 'codex', listening: false, pushIntervalMs: 1000, hideTraceOnComplete: false },
      { appId: 'cli_two', appSecret: 'secret_two', defaultAgentId: 'codex', listening: false, pushIntervalMs: 1000, hideTraceOnComplete: false }
    ]));
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token_two', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { message_id: 'om_two', chat_id: 'oc_group' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch } }); apps.push(app);
    expect((await app.inject({ method: 'POST', url: '/api/lark/send', payload: { botAppId: 'cli_two', chatId: 'oc_group', markdown: 'hello', state: 'completed' } })).json()).toMatchObject({ messageId: 'om_two' });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ app_id: 'cli_two', app_secret: 'secret_two' });
    const missing = await app.inject({ method: 'POST', url: '/api/lark/send', payload: { botAppId: 'cli_missing', chatId: 'oc_group', markdown: 'hello' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('LARK_BOT_NOT_FOUND');
  });

  it('exposes the real macOS directory picker through a guarded system API', async () => {
    const selectDirectory = vi.fn(async () => '/Users/test/project');
    const selectFile = vi.fn(async () => '/Users/test/project/App.tsx');
    const discoverSkills = vi.fn(async () => [{ name: 'review', description: 'Review code', path: '/Users/test/.codex/skills/review/SKILL.md', source: 'user' as const }]);
    const app = await buildApp({} as any, { system: { platform: 'darwin', selectDirectory, selectFile, discoverSkills } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/system/capabilities' })).json()).toEqual({
      platform: 'darwin',
      directoryPicker: true,
      filePicker: true,
      workingDirectory: process.cwd(),
      homeDirectory: homedir(),
      accessKind: 'master',
      paperReading: true
    });
    expect((await app.inject({ method: 'POST', url: '/api/system/select-directory' })).json()).toEqual({ path: '/Users/test/project' });
    expect((await app.inject({ method: 'POST', url: '/api/system/select-file' })).json()).toEqual({ path: '/Users/test/project/App.tsx' });
    expect((await app.inject({ method: 'GET', url: '/api/system/skills?cwd=%2Frepo' })).json()).toEqual([{ name: 'review', description: 'Review code', path: '/Users/test/.codex/skills/review/SKILL.md', source: 'user' }]);
    expect(selectDirectory).toHaveBeenCalledOnce();
    expect(selectFile).toHaveBeenCalledOnce();
    expect(discoverSkills).toHaveBeenCalledWith('/repo');
  });

  it('routes lifecycle actions exclusively through Runtime', async () => {
    const session = { id: 's1', agentId: 'mock', state: 'idle', cwd: '/tmp', permissionMode: 'full-trust', runId: 'r1', createdAt: '', updatedAt: '' };
    const task = { id: 't1', sessionId: 's1', prompt: 'hello', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { listAgents: vi.fn(async () => []), listSessions: vi.fn(async () => [session]), start: vi.fn(async () => session), getSession: vi.fn(async () => session), getEvents: vi.fn(async () => []), subscribe: vi.fn(() => () => {}), dispatch: vi.fn(async () => task), setModel: vi.fn(async () => ({ ...session, model: 'model-b' })), setReasoningEffort: vi.fn(async () => ({ ...session, reasoningEffort: 'high' })), cancelQueued: vi.fn(async () => ({ ...task, status: 'cancelled' })), steerQueued: vi.fn(async () => task), updateQueued: vi.fn(async () => ({ ...task, prompt: 'edited' })), interrupt: vi.fn(async () => {}), pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}), restart: vi.fn(async () => session), archive: vi.fn(async () => ({ ...session, archivedAt: 'now' })), resolvePermission: vi.fn() };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'mock', model: 'model-selected-in-web', reasoningEffort: 'high' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello' } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/config', payload: { model: 'model-b' } })).json()).toMatchObject({ model: 'model-b' });
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/config', payload: { reasoningEffort: 'high' } })).json()).toMatchObject({ reasoningEffort: 'high' });
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/s1/queue/t1' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/queue/t1', payload: { prompt: 'edited' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/queue/t1/steer' })).statusCode).toBe(200);
    for (const action of ['interrupt', 'pause', 'resume', 'stop', 'restart']) expect((await app.inject({ method: 'POST', url: `/api/sessions/s1/${action}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/archive' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/sessions/s1/permission-mode', payload: { mode: 'ask' } })).statusCode).toBe(404);
    expect(runtime.start).toHaveBeenCalledWith({ agentId: 'mock', model: 'model-selected-in-web', reasoningEffort: 'high' }); expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'hello', 'queue'); expect(runtime.setModel).toHaveBeenCalledWith('s1', 'model-b'); expect(runtime.setReasoningEffort).toHaveBeenCalledWith('s1', 'high'); expect(runtime.cancelQueued).toHaveBeenCalledWith('s1', 't1'); expect(runtime.updateQueued).toHaveBeenCalledWith('s1', 't1', 'edited'); expect(runtime.steerQueued).toHaveBeenCalledWith('s1', 't1'); expect(runtime.stop).toHaveBeenCalledOnce();
  });

  it('forwards mid-turn steer options and validates steer mode on POST /api/sessions/:id/queue/:taskId/steer', async () => {
    const task = { id: 't2', sessionId: 's1', prompt: 'hint', status: 'steered', steerOutcome: 'injected', createdAt: '', updatedAt: '' };
    const runtime: any = {
      steerQueued: vi.fn(async () => task)
    };
    const app = await buildApp(runtime); apps.push(app);
    const midRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/queue/t2/steer',
      payload: { mode: 'mid-turn', fallbackToInterrupt: false }
    });
    expect(midRes.statusCode).toBe(200);
    expect(midRes.json()).toMatchObject({ id: 't2', status: 'steered', steerOutcome: 'injected' });
    expect(runtime.steerQueued).toHaveBeenCalledWith('s1', 't2', { mode: 'mid-turn', fallbackToInterrupt: false });

    const invalidRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/queue/t2/steer',
      payload: { mode: 'unsupported-mode' }
    });
    expect(invalidRes.statusCode).toBe(400);
    expect(invalidRes.json()).toMatchObject({ error: { code: 'INVALID_STEER_MODE' } });
  });

  it('returns inline discoveredModels from active ACP configOptions on PATCH /api/sessions/:id/config', async () => {
    const agent = { id: 'mock', name: 'Mock', command: '/nonexistent', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const session = { id: 's_live', agentId: 'mock', state: 'idle', cwd: '/tmp', model: 'model-a', permissionMode: 'full-trust', runId: 'r1', createdAt: '', updatedAt: '' };
    const liveConfigOptions = [
      { id: 'model', category: 'model', currentValue: 'model-b', options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },
      { id: 'effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: '低' }, { value: 'high', name: '高' }] }
    ];
    const runtime: any = {
      listAgents: vi.fn(async () => [agent]),
      setModel: vi.fn(async () => ({ ...session, model: 'model-b' })),
      setReasoningEffort: vi.fn(async () => ({ ...session, model: 'model-b', reasoningEffort: 'high' })),
      getSessionConfigOptions: vi.fn((id: string) => id === 's_live' ? liveConfigOptions : undefined)
    };
    const app = await buildApp(runtime); apps.push(app);
    const res = await app.inject({ method: 'PATCH', url: '/api/sessions/s_live/config', payload: { model: 'model-b' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: 's_live',
      model: 'model-b',
      discoveredModels: {
        defaultModel: 'model-b',
        defaultReasoningEffort: 'high',
        source: 'acp',
        models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
        reasoningEfforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }]
      }
    });
  });

  it('blocks archiving the active main session before touching Runtime, but leaves normal sessions alone', async () => {
    const session = { id: 'ses_main', agentId: 'mock', state: 'idle', cwd: '/tmp', runId: 'r1', createdAt: '', updatedAt: '' };
    const runtime: any = { archive: vi.fn(async () => ({ ...session, archivedAt: 'now' })) };
    const assistant: any = {
      assertSessionArchivable: vi.fn(async (id: string) => {
        if (id === 'ses_main') throw new RuntimeError('MAIN_SESSION_NEEDS_HANDOFF', '先交接再归档', 409);
      })
    };
    const app = await buildApp(runtime, { assistant }); apps.push(app);

    const blocked = await app.inject({ method: 'POST', url: '/api/sessions/ses_main/archive' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toEqual({ code: 'MAIN_SESSION_NEEDS_HANDOFF', message: '先交接再归档' });
    expect(runtime.archive).not.toHaveBeenCalled();

    const allowed = await app.inject({ method: 'POST', url: '/api/sessions/ses_side/archive' });
    expect(allowed.statusCode).toBe(200);
    expect(assistant.assertSessionArchivable).toHaveBeenCalledWith('ses_side');
    expect(runtime.archive).toHaveBeenCalledWith('ses_side', expect.objectContaining({ assertArchivable: expect.any(Function) }));
  });

  it('passes clientMessageId through so replayed sends can be deduped', async () => {
    const task = { id: 't1', sessionId: 's1', prompt: 'hello', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { dispatch: vi.fn(async () => task) };
    const app = await buildApp(runtime); apps.push(app);
    const response = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', clientMessageId: 'send-a' } });
    expect(response.statusCode).toBe(202);
    expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'hello', 'queue', 'hello', undefined, undefined, 'send-a');
  });

  it('exports the complete saved session record, including its initial prompt', async () => {
    const session = { id: 's1', agentId: 'mock', systemPrompt: 'initial instructions' };
    const tasks = [{ id: 't1', sessionId: 's1', prompt: 'hello', sentPrompt: '[bot context]\nhello' }];
    const events = [{ id: 'e1', sessionId: 's1', sequence: 1, type: 'thinking', data: { text: 'reasoning' } }];
    const runtime: any = {
      getSession: vi.fn(async (id: string) => id === 's1' ? session : undefined),
      getTasks: vi.fn(async () => tasks),
      getRecentEvents: vi.fn(async () => events),
      countEvents: vi.fn(async () => 1),
    };
    const app = await buildApp(runtime); apps.push(app);
    const result = await app.inject({ method: 'GET', url: '/api/sessions/s1/record' });
    expect(result.json()).toEqual({ session, tasks, events, eventTotal: 1, eventsTruncated: false });
    expect((await app.inject({ method: 'GET', url: '/api/sessions/missing/record' })).statusCode).toBe(404);
    expect(runtime.getTasks).toHaveBeenCalledOnce();
    // 事件必须有界：全量读在百万行的会话上会把 daemon 拖进 OOM。
    expect(runtime.getRecentEvents).toHaveBeenCalledWith('s1', RECORD_EVENT_LIMIT);
    expect(runtime.countEvents).toHaveBeenCalledOnce();
  });

  it('tells the caller when the record event page is a truncation', async () => {
    const runtime: any = {
      getSession: vi.fn(async () => ({ id: 's1', agentId: 'mock' })),
      getTasks: vi.fn(async () => []),
      getRecentEvents: vi.fn(async () => [{ id: 'e1', sessionId: 's1', sequence: 9000, type: 'text', data: {} }]),
      countEvents: vi.fn(async () => 1450713),
    };
    const app = await buildApp(runtime); apps.push(app);
    const result = await app.inject({ method: 'GET', url: '/api/sessions/s1/record' });
    // 「完整记录」档不能静默少给事件：总数与截断标记必须回给前端，否则用户会拿这份记录对账。
    expect(result.json()).toMatchObject({ eventTotal: 1450713, eventsTruncated: true });
  });

  it('serves the turn map without any event bodies', async () => {
    const turns = [
      { taskId: 'task_1', startSequence: 1, endSequence: 4, segments: 2 },
      { taskId: 'task_2', startSequence: 4, endSequence: 8, segments: 0 }
    ];
    const runtime: any = { getSession: vi.fn(async (id: string) => id === 's1' ? { id: 's1', agentId: 'mock' } : undefined), getTurns: vi.fn(async () => turns) };
    const app = await buildApp(runtime); apps.push(app);
    const result = await app.inject({ method: 'GET', url: '/api/sessions/s1/turns' });
    expect(result.json()).toEqual({ turns });
    expect((await app.inject({ method: 'GET', url: '/api/sessions/missing/turns' })).statusCode).toBe(404);
  });

  it('reads one turn of events with the caller-supplied bounds', async () => {
    const events = [{ id: 'e2', sessionId: 's1', sequence: 2, type: 'thinking', data: { text: '想' } }];
    const runtime: any = {
      getSession: vi.fn(async () => ({ id: 's1', agentId: 'mock' })),
      getTurns: vi.fn(async () => [{ taskId: 'task_1', startSequence: 1, endSequence: 4, segments: 2 }]),
      getTurnEvents: vi.fn(async () => events),
    };
    const app = await buildApp(runtime); apps.push(app);
    const result = await app.inject({ method: 'GET', url: '/api/sessions/s1/turns/task_1/events?after=1&before=4' });
    expect(result.json()).toEqual({ taskId: 'task_1', after: 1, before: 4, events, nextAfter: 2, truncated: true });
    // 客户端带着边界时要跳过一次锚点扫描（重会话上那是一次 184 ms 的全会话读）。
    expect(runtime.getTurns).not.toHaveBeenCalled();
    expect(runtime.getTurnEvents).toHaveBeenCalledWith('s1', { after: 1, before: 4, limit: TURN_EVENT_ROW_LIMIT, maxBytes: TURN_EVENT_BYTE_LIMIT });
  });

  it('derives the turn bounds on the server when the caller has none', async () => {
    const runtime: any = {
      getSession: vi.fn(async () => ({ id: 's1', agentId: 'mock' })),
      getTurns: vi.fn(async () => [{ taskId: 'task_1', startSequence: 1, endSequence: 4, segments: 2 }]),
      getTurnEvents: vi.fn(async () => [{ id: 'e3', sessionId: 's1', sequence: 3, type: 'thinking', data: {} }]),
    };
    const app = await buildApp(runtime); apps.push(app);
    const result = await app.inject({ method: 'GET', url: '/api/sessions/s1/turns/task_1/events' });
    // 取到 before-1 就是整轮都拿到了，不能再报「还有更多」。
    expect(result.json()).toMatchObject({ after: 1, before: 4, nextAfter: 3, truncated: false });
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/turns/task_missing/events' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/turns/task_1/events?limit=0' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/s1/turns/task_1/events?limit=${TURN_EVENT_ROW_LIMIT + 1}` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/turns/task_1/events?after=-1' })).statusCode).toBe(400);
  });

  it('validates queued send input before handing it to Runtime', async () => {
    const runtime: any = { dispatch: vi.fn() };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: '   ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', mode: 'later' } })).statusCode).toBe(400);
    expect(runtime.dispatch).not.toHaveBeenCalled();
  });

  it('validates queued task edit input before handing it to Runtime', async () => {
    const runtime: any = { updateQueued: vi.fn() };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/queue/t1', payload: { prompt: '   ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/queue/t1', payload: {} })).statusCode).toBe(400);
    expect(runtime.updateQueued).not.toHaveBeenCalled();
  });

  it('does not rewrite Lark bot defaults when a session model changes', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_one', appSecret: 'secret', defaultAgentId: 'codex', defaultModel: 'model-a', defaultReasoningEffort: 'low', listening: false, pushIntervalMs: 1000, hideTraceOnComplete: false }]));
    const runtime: any = { setModel: vi.fn(async () => ({ id: 's1', model: 'model-b' })) };
    const app = await buildApp(runtime, { lark: { env: {}, config: repos.config, fetcher: vi.fn() as any } }); apps.push(app);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/config', payload: { model: 'model-b' } })).statusCode).toBe(200);
    expect(runtime.setModel).toHaveBeenCalledWith('s1', 'model-b');
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).toMatchObject({ defaultModel: 'model-a', defaultReasoningEffort: 'low' });
  });

  it('replays missed SSE events after Last-Event-ID reconnect', async () => {
    const missed = { id: 'e2', sessionId: 's1', sequence: 2, type: 'text', timestamp: new Date().toISOString(), data: { text: 'replayed' } };
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEventPage: vi.fn(async (_id: string, after: number) => after === 1 ? [missed] : []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController(); const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream`, { headers: { 'Last-Event-ID': '1' }, signal: controller.signal });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let chunk = '';
    while (!chunk.includes('id: 2')) { const next = await reader.read(); if (next.done) break; chunk += decoder.decode(next.value); }
    controller.abort();
    expect(chunk).toContain('id: 2'); expect(chunk).toContain('replayed'); expect(runtime.getEventPage).toHaveBeenCalledWith('s1', 1, expect.any(Number));
  });

  it('continues after the newest SSE cursor without replaying acknowledged events', async () => {
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEventPage: vi.fn(async () => []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController(); await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=4`, { headers: { 'Last-Event-ID': '9' }, signal: controller.signal }); controller.abort();
    expect(runtime.getEventPage).toHaveBeenCalledWith('s1', 9, expect.any(Number));
  });

  it('buffers live task events emitted during SSE replay without dropping or duplicating them', async () => {
    let listener: ((event: any) => void) | undefined;
    const replayed = { id: 'e2', sessionId: 's1', sequence: 2, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: 't1', status: 'queued' } } };
    const live = { id: 'e3', sessionId: 's1', sequence: 3, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: 't1', status: 'running' } } };
    const runtime: any = {
      listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined,
      subscribe: vi.fn((_id: string, cb: (event: any) => void) => { listener = cb; return () => {}; }),
      getEventPage: vi.fn(async (_id: string, after: number) => {
        if (after === 1) {
          // 模拟回放进行中同时发来重复的 seq=2 和新的 seq=3。
          listener?.(replayed);
          listener?.(live);
          return [replayed];
        }
        return [];
      })
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=1`, { signal: controller.signal });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let chunk = '';
    while (!chunk.includes('id: 3')) { const next = await reader.read(); if (next.done) break; chunk += decoder.decode(next.value); }
    controller.abort();
    expect(chunk.match(/id: 2\n/g)).toHaveLength(1);
    expect(chunk.match(/id: 3\n/g)).toHaveLength(1);
    expect(chunk).toContain('"status":"running"');
  });

  it('falls back safely when SSE after or Last-Event-ID cursors are NaN, negative, or non-numeric (Issue #172)', async () => {
    const events = [
      { id: 'e1', sessionId: 's1', sequence: 1, type: 'thinking', timestamp: new Date().toISOString(), data: { text: 'step-1' } },
      { id: 'e2', sessionId: 's1', sequence: 2, type: 'tool_call', timestamp: new Date().toISOString(), data: { id: 'tc_1', name: 'read_file' } },
      { id: 'e3', sessionId: 's1', sequence: 3, type: 'tool_result', timestamp: new Date().toISOString(), data: { id: 'tc_1', status: 'completed' } }
    ];
    const runtime: any = {
      listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined,
      subscribe: vi.fn(() => () => {}),
      getEventPage: vi.fn(async (_id: string, after: number) => events.filter(event => event.sequence > after))
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');

    const readUntil = async (url: string, headers: Record<string, string>, marker: string) => {
      const controller = new AbortController();
      const response = await fetch(url, { headers, signal: controller.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let chunk = '';
      while (!chunk.includes(marker)) {
        const next = await reader.read();
        if (next.done) break;
        chunk += decoder.decode(next.value);
      }
      controller.abort();
      return chunk;
    };

    // 1. after=NaN + 合法 Last-Event-ID=2 -> 不得被 Math.max(NaN, 2) 污染成 NaN，应从 2 之后回放 seq=3
    const c1 = await readUntil(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=NaN`, { 'Last-Event-ID': '2' }, 'id: 3');
    expect(runtime.getEventPage).toHaveBeenLastCalledWith('s1', 2, expect.any(Number));
    expect(c1).not.toContain('id: 2\n');
    expect(c1).toContain('id: 3\n');

    // 2. 合法 after=2 + 非数字 Last-Event-ID=abc -> 应从 2 之后回放 seq=3
    const c2 = await readUntil(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=2`, { 'Last-Event-ID': 'abc' }, 'id: 3');
    expect(runtime.getEventPage).toHaveBeenLastCalledWith('s1', 2, expect.any(Number));
    expect(c2).not.toContain('id: 2\n');
    expect(c2).toContain('id: 3\n');

    // 3. after=-5 + Last-Event-ID=not-a-number -> 安全兜底为 0，完整回放 seq=1..3
    const c3 = await readUntil(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=-5`, { 'Last-Event-ID': 'not-a-number' }, 'id: 3');
    expect(runtime.getEventPage).toHaveBeenLastCalledWith('s1', 0, expect.any(Number));
    expect(c3).toContain('id: 1\n');
    expect(c3).toContain('id: 2\n');
    expect(c3).toContain('id: 3\n');
  });

  it('delivers all thinking/tool_call/tool_result events in strict order over real HTTP SSE under slow-consumer backpressure (Issue #172)', async () => {
    let listener: ((event: any) => void) | undefined;
    const pad = 'x'.repeat(24 * 1024);
    const makeEvt = (sequence: number, type: 'thinking' | 'tool_call' | 'tool_result' | 'text') => ({
      id: `e_${sequence}`,
      sessionId: 's_bp',
      sequence,
      type,
      timestamp: '2026-12-24T00:00:00.000Z',
      data: { text: `${type}-${sequence}-${pad}` }
    });
    const replayEvents = [makeEvt(1, 'thinking'), makeEvt(2, 'tool_call')];
    const liveDuringReplay = [
      makeEvt(3, 'tool_result'),
      makeEvt(4, 'thinking'),
      makeEvt(5, 'tool_call'),
      makeEvt(6, 'tool_result'),
      makeEvt(7, 'thinking'),
      makeEvt(8, 'tool_call')
    ];
    const runtime: any = {
      listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined,
      subscribe: vi.fn((_id: string, cb: (event: any) => void) => { listener = cb; return () => {}; }),
      getEventPage: vi.fn(async (_id: string, after: number) => {
        if (after === 0) {
          for (const evt of liveDuringReplay) listener?.(evt);
          return replayEvents;
        }
        return [];
      })
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s_bp/stream?after=0`, { signal: controller.signal });
    // 客户端暂缓读取制造背压，并在期间继续推送实时事件 seq=9..12
    await new Promise(r => setTimeout(r, 30));
    listener?.(makeEvt(9, 'tool_result'));
    listener?.(makeEvt(10, 'thinking'));
    listener?.(makeEvt(11, 'tool_call'));
    listener?.(makeEvt(12, 'text'));

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let payload = '';
    while (!payload.includes('id: 12\n')) {
      const next = await reader.read();
      if (next.done) break;
      payload += decoder.decode(next.value, { stream: true });
    }
    controller.abort();

    const seqs = Array.from(payload.matchAll(/^id: (\d+)$/gm)).map(m => Number(m[1]));
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  // 无 limit 的 /events 改成流式输出后，响应体必须还是原来那个 JSON 数组：客户端拿它直接
  // 当数组用，形状变了就是静默的契约破坏。这里连空数组（[] 而不是空响应体）一起守住。
  it('streams the unbounded events route as a JSON array', async () => {
    const events = [
      { id: 'e1', sessionId: 's1', sequence: 1, type: 'text', timestamp: '2026-09-24T00:00:01.000Z', data: { text: '一' } },
      { id: 'e2', sessionId: 's1', sequence: 2, type: 'thinking', timestamp: '2026-09-24T00:00:02.000Z', data: { text: '二', role: 'assistant' } }
    ];
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), subscribe: vi.fn(() => () => {}), maxEventSequence: vi.fn(async () => 2), getEventPage: vi.fn(async (_id: string, after: number, limit: number) => events.filter(event => event.sequence > after).slice(0, limit)) };
    const app = await buildApp(runtime); apps.push(app);
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s1/events' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual(events);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events?after=2' })).json()).toEqual([]);
    expect(runtime.getEventPage).toHaveBeenCalledWith('s1', 0, expect.any(Number));
  });

  // 分页回放每次都是新查询：活跃会话上新行不断，不钉上界就永远收不了尾。
  // 这里让取页永远返回「满一页」，只有快照上界能让它停。
  it('bounded replay stops at the snapshot max even while new rows keep arriving', async () => {
    const runtime: any = {
      listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), subscribe: vi.fn(() => () => {}),
      maxEventSequence: vi.fn(async () => 3),
      getEventPage: vi.fn(async (_id: string, after: number, limit: number) => Array.from({ length: limit }, (_, index) => ({
        id: `e${after + 1 + index}`, sessionId: 's1', sequence: after + 1 + index, type: 'text', timestamp: '2026-09-24T00:00:01.000Z', data: { text: 'x' }
      })))
    };
    const app = await buildApp(runtime); apps.push(app);
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s1/events' });
    expect(response.statusCode).toBe(200);
    expect(response.json().map((event: { sequence: number }) => event.sequence)).toEqual([1, 2, 3]);
    expect(runtime.maxEventSequence).toHaveBeenCalledWith('s1');
  });

  it('serves the bundled Web UI while preserving API 404 responses', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'agent-dock-web-')); tempDirectories.push(webRoot);
    await mkdir(join(webRoot, 'assets'));
    await writeFile(join(webRoot, 'index.html'), '<main>AgentDock UI</main>');
    await writeFile(join(webRoot, 'assets', 'app.js'), 'globalThis.agentDock = true;');
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEvents: vi.fn(async () => []), getTasks: vi.fn(async () => []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime, { webRoot }); apps.push(app);

    const index = await app.inject({ method: 'GET', url: '/' });
    expect(index.statusCode).toBe(200); expect(index.headers['content-type']).toContain('text/html'); expect(index.body).toContain('AgentDock UI');
    expect(index.headers['cache-control']).toContain('must-revalidate');
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200); expect(asset.headers['cache-control']).toContain('immutable');
    const sessionPage = await app.inject({ method: 'GET', url: '/sessions/s1' });
    expect(sessionPage.body).toContain('AgentDock UI');
    expect(sessionPage.headers['cache-control']).toContain('must-revalidate');
    for (const spaPath of ['/main', '/main/', '/new', '/boards/default', '/sessions/ses_retired_gen1']) {
      const page = await app.inject({ method: 'GET', url: spaPath });
      expect(page.statusCode).toBe(200);
      expect(page.headers['content-type']).toContain('text/html');
      expect(page.body).toContain('AgentDock UI');
      expect(page.headers['cache-control']).toContain('must-revalidate');
    }
    const api = await app.inject({ method: 'GET', url: '/api/not-real' });
    expect(api.statusCode).toBe(404); expect(api.json().error.code).toBe('NOT_FOUND');
  });

  describe('session file uploads', () => {
    const uploadRuntime = () => ({
      listAgents: async () => [], listSessions: async () => [], getSession: async (id: string) => ({ id, agentId: 'mock', state: 'idle', cwd: '/tmp', runId: 'run', createdAt: '', updatedAt: '' }),
      start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(),
      getEvents: vi.fn(async () => []), getTasks: vi.fn(async () => []), subscribe: vi.fn(() => () => {})
    } as any);

    // 浏览器对 .md / .heic / .zip 等的 content-type 上报很不一致；固定白名单会以
    // 一个无法读懂的 415 FST_ERR_CTP_INVALID_MEDIA_TYPE 拒绝这些合法文件。
    for (const [contentType, filename, expectedExt] of [
      ['text/markdown', 'notes.md', '.md'],
      ['image/heic', 'IMG_0001.heic', '.heic'],
      ['application/x-zip-compressed', 'bundle.zip', '.zip'],
      ['image/png', 'shot.png', '.png']
    ] as const) {
      it(`accepts a ${contentType} upload and keeps a sensible extension`, async () => {
        const app = await buildApp(uploadRuntime()); apps.push(app);
        const response = await app.inject({
          method: 'POST', url: '/api/sessions/ses_up/uploads',
          headers: { 'content-type': contentType, 'x-upload-filename': encodeURIComponent(filename) },
          payload: Buffer.from('binary-body')
        });
        expect(response.statusCode).toBe(201);
        expect(response.json().filename.endsWith(expectedExt)).toBe(true);
        tempDirectories.push(join(homedir(), '.agentdock', 'uploads', 'ses_up'));
      });
    }

    it('stores a JSON upload as raw bytes instead of a parsed object', async () => {
      // application/json 若走 JSON parser，writeFile 会收到已解析对象并抛 ERR_INVALID_ARG_TYPE（500）。
      const app = await buildApp(uploadRuntime()); apps.push(app);
      const body = JSON.stringify({ hello: 'world' });
      const response = await app.inject({
        method: 'POST', url: '/api/sessions/ses_json/uploads',
        headers: { 'content-type': 'application/json', 'x-upload-filename': 'data.json' },
        payload: body
      });
      expect(response.statusCode).toBe(201);
      const saved = response.json();
      expect(saved.filename.endsWith('.json')).toBe(true);
      expect(await readFile(saved.path, 'utf8')).toBe(body);
      tempDirectories.push(join(homedir(), '.agentdock', 'uploads', 'ses_json'));
    });

    it('still parses application/json for ordinary API routes', async () => {
      const runtime = uploadRuntime();
      runtime.dispatch = vi.fn(async () => ({ id: 'task_1', status: 'queued' }));
      const app = await buildApp(runtime); apps.push(app);
      const response = await app.inject({ method: 'POST', url: '/api/sessions/ses_1/send', payload: { prompt: 'hello' } });
      expect(response.statusCode).toBe(202);
      expect(runtime.dispatch).toHaveBeenCalledWith('ses_1', 'hello', 'queue');
    });

    // 上传文件此前只写不删，磁盘会被无声占满（截图/视频尤其明显）。
    it('garbage-collects uploads past the TTL and keeps recent ones', async () => {
      const sessionDir = join(homedir(), '.agentdock', 'uploads', 'ses_gc');
      await mkdir(sessionDir, { recursive: true });
      const stale = join(sessionDir, 'stale.png');
      const fresh = join(sessionDir, 'fresh.png');
      await writeFile(stale, 'old'); await writeFile(fresh, 'new');
      // 把一个文件的 mtime 推到 8 天前（TTL 为 7 天）。
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000);
      await utimes(stale, eightDaysAgo, eightDaysAgo);
      // buildApp 启动时会跑一次回收。
      const app = await buildApp(uploadRuntime()); apps.push(app);
      await vi.waitFor(async () => expect(existsSync(stale)).toBe(false));
      expect(existsSync(fresh)).toBe(true);
      tempDirectories.push(sessionDir);
    });

    it('rejects an empty upload with a readable error rather than a 415', async () => {
      const app = await buildApp(uploadRuntime()); apps.push(app);
      const response = await app.inject({
        method: 'POST', url: '/api/sessions/ses_empty/uploads',
        headers: { 'content-type': 'text/markdown' }, payload: Buffer.alloc(0)
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject({ code: 'INVALID_UPLOAD', message: expect.stringContaining('空') });
    });

    it('returns 404 instead of 500 when fetching a missing upload file', async () => {
      const app = await buildApp(uploadRuntime()); apps.push(app);
      const response = await app.inject({
        method: 'GET', url: '/api/sessions/ses_missing_file/uploads/does-not-exist.png'
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
    });
  });

});

describe('agent enable/disable route', () => {
  const mount = async () => {
    const runtime = {
      listAgents: vi.fn(async () => [{ id: 'claude', name: 'Claude Code', builtin: true, disabled: true }]),
      setAgentDisabled: vi.fn(async (id: string, disabled: boolean) => ({ id, name: 'Claude Code', builtin: true, disabled }))
    };
    const app = await buildApp(runtime as any, {});
    apps.push(app);
    return { app, runtime };
  };

  it('re-enables through the dedicated route', async () => {
    const { app, runtime } = await mount();
    const response = await app.inject({ method: 'POST', url: '/api/agents/claude/disabled', payload: { disabled: false } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: 'claude', disabled: false });
    expect(runtime.setAgentDisabled).toHaveBeenCalledWith('claude', false);
  });

  it('rejects a non-boolean so it cannot be used to smuggle other fields', async () => {
    const { app, runtime } = await mount();
    for (const payload of [{}, { disabled: 'false' }, { disabled: 1 }, { disabled: null }]) {
      const response = await app.inject({ method: 'POST', url: '/api/agents/claude/disabled', payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('INVALID_DISABLED');
    }
    expect(runtime.setAgentDisabled).not.toHaveBeenCalled();
  });

  it('rescans newly installed built-in CLIs via POST /api/agents/rescan and restricts it to master tokens (#33)', async () => {
    const discovered = [{
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp' as const,
      env: {},
      permissionMode: 'full-trust' as const,
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      version: '1.5.17'
    }];
    const rescanBuiltinAgents = vi.fn(async (items: typeof discovered) => ({
      agents: items,
      added: items,
      updated: [],
      conflicts: []
    }));
    const secret = 'rescan-gate-secret-0123456789abcdef';
    const app = await buildApp(
      { listAgents: vi.fn(async () => []), rescanBuiltinAgents } as any,
      {
        discoverBuiltinAgents: () => discovered,
        webAuth: { enabled: true, secret }
      }
    );
    apps.push(app);

    const { issueMasterToken, issueSessionToken } = await import('./web-access.js');
    const remote = { remoteAddress: '192.168.1.9', headers: { host: '192.168.1.9:4310' } };

    // 会话级 token 无权触发热重扫
    const sessionToken = issueSessionToken('ses_x', secret);
    const forbidden = await app.inject({ method: 'POST', url: `/api/agents/rescan?t=${sessionToken}`, ...remote });
    expect(forbidden.statusCode).toBe(403);
    expect(rescanBuiltinAgents).not.toHaveBeenCalled();

    // master token 允许触发热重扫并返回扫描摘要
    const masterToken = issueMasterToken(secret);
    const ok = await app.inject({ method: 'POST', url: `/api/agents/rescan?t=${masterToken}`, ...remote });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      added: [{ id: 'antigravity', command: '/opt/homebrew/bin/agy', args: ['acp'] }],
      updated: [],
      conflicts: []
    });
    expect(rescanBuiltinAgents).toHaveBeenCalledWith(discovered);
  });

  it('redacts agent env for session share tokens while exposing layered env to master tokens and returning 400 on invalid env (#70)', async () => {
    const secret = 'agent-env-test-secret-0123456789abcdef';
    const remote = { remoteAddress: '192.168.1.9', headers: { host: '192.168.1.9:4310' } };
    const { issueMasterToken, issueSessionToken } = await import('./web-access.js');
    const masterToken = issueMasterToken(secret);
    const sessionToken = issueSessionToken('ses_env_1', secret);
    const repos = createRepositories(':memory:');
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({ start: async () => {}, send: async () => {}, interrupt: async () => {}, resume: async () => {}, stop: async () => {} })
    });
    await runtime.initialize([{
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp',
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    }]);

    const app = await buildApp(runtime, { webAuth: { enabled: true, secret }, lark: { env: {} } });
    apps.push(app);
    try {
      // Master 保存额外环境变量（含敏感 key）
      const savedRes = await app.inject({
        method: 'PUT',
        url: `/api/agents/antigravity?t=${masterToken}`,
        ...remote,
        payload: {
          id: 'antigravity',
          name: 'Google Antigravity',
          command: '/opt/homebrew/bin/agy',
          args: ['acp'],
          protocol: 'acp',
          userEnv: {
            HTTP_PROXY: 'http://127.0.0.1:7890',
            API_TOKEN: 'secret-token-value'
          }
        }
      });
      expect(savedRes.statusCode).toBe(200);
      expect(savedRes.json()).toMatchObject({
        defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
        userEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', API_TOKEN: 'secret-token-value' },
        env: {
          AGY_CLI_AUTO_COMPACT_OVERRIDE: '1',
          HTTP_PROXY: 'http://127.0.0.1:7890',
          API_TOKEN: 'secret-token-value'
        }
      });

      // Master 拉取可见完整 env 分层
      const masterList = await app.inject({ method: 'GET', url: `/api/agents?includeDisabled=1&t=${masterToken}`, ...remote });
      expect(masterList.statusCode).toBe(200);
      expect(masterList.json()[0]).toMatchObject({
        defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
        userEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', API_TOKEN: 'secret-token-value' }
      });

      // 会话分享令牌拉取必须剥离 env / defaultEnv / userEnv，防止泄露敏感凭据
      const sessionList = await app.inject({ method: 'GET', url: `/api/agents?t=${sessionToken}`, ...remote });
      expect(sessionList.statusCode).toBe(200);
      expect(sessionList.json()[0].env).toEqual({});
      expect(sessionList.json()[0].defaultEnv).toBeUndefined();
      expect(sessionList.json()[0].userEnv).toBeUndefined();

      // 非法环境变量名返回 400 INVALID_AGENT_CONFIG
      const invalidRes = await app.inject({
        method: 'PUT',
        url: `/api/agents/antigravity?t=${masterToken}`,
        ...remote,
        payload: {
          id: 'antigravity',
          name: 'Google Antigravity',
          command: '/opt/homebrew/bin/agy',
          args: ['acp'],
          userEnv: { '123_BAD': 'oops' }
        }
      });
      expect(invalidRes.statusCode).toBe(400);
      expect(invalidRes.json().error.code).toBe('INVALID_AGENT_CONFIG');
    } finally {
      repos.close();
    }
  });

  it('persists extraModels via PUT /api/agents/:id and POST /api/agents/:id/extra-models with master-only gate (#73)', async () => {
    const { createRepositories } = await import('@agent-dock/agent-dock-storage');
    const { AgentDockRuntime } = await import('@agent-dock/agent-dock-runtime');
    const { issueMasterToken, issueSessionToken } = await import('./web-access.js');
    const repos = createRepositories(':memory:');
    try {
      const runtime = new AgentDockRuntime(repos, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
        driverFactory: () => ({ start: async () => {}, send: async () => {}, interrupt: async () => {}, resume: async () => {}, stop: async () => {} })
      });
      await runtime.initialize([{
        id: 'claude',
        name: 'Claude Code',
        command: '/usr/local/bin/claude',
        args: [],
        protocol: 'acp',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' },
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true,
        version: '1.0.0'
      }]);
      const secret = 'extra-models-test-secret-0123456789abcdef';
      const app = await buildApp(runtime, { webAuth: { enabled: true, secret }, lark: { env: {} } });
      apps.push(app);
      const masterToken = issueMasterToken(secret);
      const sessionToken = issueSessionToken('ses_demo', secret);
      const remote = { remoteAddress: '192.168.1.90', headers: { host: '192.168.1.10:4310' } };

      // 1. Session 令牌禁止写入 extraModels
      const forbidden = await app.inject({
        method: 'POST',
        url: `/api/agents/claude/extra-models?t=${sessionToken}`,
        ...remote,
        payload: { model: 'provider-a/model-x' }
      });
      expect(forbidden.statusCode).toBe(403);

      // 2. Master 通过 POST /api/agents/:id/extra-models 幂等追加
      const added1 = await app.inject({
        method: 'POST',
        url: `/api/agents/claude/extra-models?t=${masterToken}`,
        ...remote,
        payload: { model: '  provider-a/model-x  ' }
      });
      expect(added1.statusCode).toBe(200);
      expect(added1.json().extraModels).toEqual(['provider-a/model-x']);
      // 原有 env 不受影响
      expect(added1.json().env).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' });

      const added2 = await app.inject({
        method: 'POST',
        url: `/api/agents/claude/extra-models?t=${masterToken}`,
        ...remote,
        payload: { model: 'provider-b/model-y' }
      });
      expect(added2.statusCode).toBe(200);
      expect(added2.json().extraModels).toEqual(['provider-a/model-x', 'provider-b/model-y']);

      // 3. 非法模型 ID 返回 400
      const bad = await app.inject({
        method: 'POST',
        url: `/api/agents/claude/extra-models?t=${masterToken}`,
        ...remote,
        payload: { model: '   ' }
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('INVALID_MODEL');

      // 4. PUT /api/agents/:id 可全量更新并清空 extraModels
      const cleared = await app.inject({
        method: 'PUT',
        url: `/api/agents/claude?t=${masterToken}`,
        ...remote,
        payload: {
          id: 'claude',
          name: 'Claude Code',
          command: '/usr/local/bin/claude',
          args: [],
          extraModels: []
        }
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().extraModels).toBeUndefined();
    } finally {
      repos.close();
    }
  });

  it('persists, clears, and validates modelTimeout & toolTimeout via POST /api/agents and PUT /api/agents/:id (Issue #193)', async () => {
    const repos = createRepositories(':memory:');
    try {
      const runtime = new AgentDockRuntime(repos, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
      });
      await runtime.initialize([{
        id: 'claude',
        name: 'Claude Code',
        command: '/usr/local/bin/claude',
        args: [],
        protocol: 'acp',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true
      }]);
      const app = await buildApp(runtime, { lark: { env: {} } });
      apps.push(app);

      // 1. 内置 Agent 通过 PUT 持久化 modelTimeout / toolTimeout
      const updated = await app.inject({
        method: 'PUT',
        url: '/api/agents/claude',
        payload: {
          id: 'claude',
          name: 'Claude Code',
          command: '/usr/local/bin/claude',
          args: [],
          modelTimeout: 1200,
          toolTimeout: 3600
        }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ modelTimeout: 1200, toolTimeout: 3600 });

      const listed = await app.inject({ method: 'GET', url: '/api/agents?includeDisabled=1' });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().find((a: { id: string }) => a.id === 'claude')).toMatchObject({
        modelTimeout: 1200,
        toolTimeout: 3600
      });

      // 2. 省略或传 null 可清除自定义超时并恢复自动策略
      const cleared = await app.inject({
        method: 'PUT',
        url: '/api/agents/claude',
        payload: {
          id: 'claude',
          name: 'Claude Code',
          command: '/usr/local/bin/claude',
          args: [],
          modelTimeout: null
        }
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().modelTimeout).toBeUndefined();
      expect(cleared.json().toolTimeout).toBeUndefined();

      // 3. 超出上下界或非整数返回 400
      const tooLow = await app.inject({
        method: 'PUT',
        url: '/api/agents/claude',
        payload: {
          id: 'claude',
          name: 'Claude Code',
          command: '/usr/local/bin/claude',
          args: [],
          modelTimeout: 15
        }
      });
      expect(tooLow.statusCode).toBe(400);
      expect(tooLow.json().error.code).toBe('INVALID_AGENT_CONFIG');

      const tooHigh = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          id: 'custom-slow',
          name: 'Custom Slow',
          command: '/bin/echo',
          toolTimeout: 99_999
        }
      });
      expect(tooHigh.statusCode).toBe(400);
      expect(tooHigh.json().error.code).toBe('INVALID_AGENT_CONFIG');

      // 4. 自定义 Agent 创建时透传持久化
      const created = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          id: 'custom-slow',
          name: 'Custom Slow',
          command: '/bin/echo',
          modelTimeout: 1800,
          toolTimeout: 7200
        }
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({ id: 'custom-slow', modelTimeout: 1800, toolTimeout: 7200 });
    } finally {
      repos.close();
    }
  });
});

describe('web access gate', () => {
  const secret = 'gate-test-secret-0123456789abcdef';
  // 访问门新增「本机直连即机器所有者」：inject 默认源地址就是 127.0.0.1、Host 是 localhost，
  // 恰好等价于本机，所以模拟外部访问必须显式给出局域网源地址与 Host。
  const remote = { remoteAddress: '192.168.1.9', headers: { host: '192.168.1.9:4310' } };
  const build = async () => {
    const app = await buildApp({ listAgents: vi.fn(async () => []), listSessions: vi.fn(async () => []), getEventPage: vi.fn(async () => []), maxEventSequence: vi.fn(async () => 0) } as any, { webAuth: { enabled: true, secret }, lark: { env: {} } });
    apps.push(app);
    return app;
  };

  it('访问密码：未设置时不可登录；设置后输对密码发放全权 cookie，输错被拒并限流', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-login-')); tempDirectories.push(dir);
    const passwordFile = join(dir, 'web-password');
    const app = await buildApp({ listAgents: vi.fn(async () => []), listSessions: vi.fn(async () => []), getEventPage: vi.fn(async () => []), maxEventSequence: vi.fn(async () => 0) } as any, { webAuth: { enabled: true, secret, passwordFile }, lark: { env: {} } });
    apps.push(app);
    const login = (password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { password }, ...remote });

    expect((await app.inject({ method: 'GET', url: '/api/auth/status', ...remote })).json()).toEqual({ passwordEnabled: false });
    expect((await login('anything')).statusCode).toBe(404);

    setWebPassword('open-sesame', passwordFile);
    expect((await app.inject({ method: 'GET', url: '/api/auth/status', ...remote })).json()).toEqual({ passwordEnabled: true });
    const wrong = await login('nope');
    expect(wrong.statusCode).toBe(400);
    expect(wrong.headers['set-cookie']).toBeUndefined();

    const ok = await login('open-sesame');
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!;
    expect(cookie.startsWith(`${webAccessCookieNameFor('master', secret)}=`)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/agents', ...remote, headers: { ...remote.headers, cookie } })).statusCode).toBe(200);

    for (let i = 0; i < 10; i += 1) await login('nope');
    expect((await login('open-sesame')).statusCode).toBe(429);
  });

  it('blocks APIs without a token while leaving the SPA shell public', async () => {
    const app = await build();
    expect((await app.inject({ method: 'GET', url: '/api/agents', ...remote })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/health', ...remote })).statusCode).toBe(200);
    // 非 /api 的壳页面不经门（无 webRoot 时走 notFound，重点是不返 401）。
    expect((await app.inject({ method: 'GET', url: '/', ...remote })).statusCode).not.toBe(401);
  });

  it('keeps host account quotas out of session links', async () => {
    const app = await build();
    const { issueSessionToken } = await import('./web-access.js');
    const token = issueSessionToken('ses_x', secret);
    for (const provider of ['codex', 'claude', 'cursor']) {
      const response = await app.inject({ method: 'GET', url: `/api/${provider}/usage?t=${token}`, ...remote });
      expect(response.statusCode).toBe(403);
    }
  });

  it('tells session share viewers that paper reading is off and blocks /papers APIs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentdock-share-paper-'));
    tempDirectories.push(home);
    const osActual = await vi.importActual<typeof import('node:os')>('node:os');
    vi.mocked(homedir).mockReturnValue(home);
    try {
      const app = await build();
      const { issueSessionToken } = await import('./web-access.js');
      const token = issueSessionToken('ses_x', secret);
      const capabilities = await app.inject({ method: 'GET', url: `/api/system/capabilities?t=${token}`, ...remote });
      expect(capabilities.statusCode).toBe(200);
      expect(capabilities.json()).toMatchObject({ accessKind: 'session', paperReading: false });
      expect((await app.inject({ method: 'GET', url: `/api/sessions/ses_x/papers?t=${token}`, ...remote })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: `/api/sessions/ses_x/papers/open?t=${token}`, payload: { path: 'a.pdf' }, ...remote })).statusCode).toBe(403);
    } finally {
      vi.mocked(homedir).mockImplementation(() => osActual.homedir());
    }
  });

  it('trusts a bare local visit as the machine owner and plants a long-lived master cookie', async () => {
    const app = await build();
    // 不带任何凭证、不带 ?t=，只是本机打开控制台——这正是用户「cookie 有效期很短」的真身：
    // 凭证是 cookie，cookie 按源隔离，localhost / 127.0.0.1 / [::1] 三个源互不相通，
    // 而启动只打印其中一个的带凭证链接。本机直连必须自己就能拿到全权凭证。
    const response = await app.inject({ method: 'GET', url: '/api/sessions' });
    expect(response.statusCode).not.toBe(401);
    const cookie = (response.headers['set-cookie'] ?? '') as string;
    expect(cookie).toContain(`${webAccessCookieNameFor('master', secret)}=`);
    expect(cookie).toContain('HttpOnly');
    // master 一年有效，对齐 defaultMasterTokenTtlMs。
    const maxAge = Number(cookie.match(/Max-Age=(\d+)/)?.[1]);
    expect(maxAge).toBeGreaterThan(360 * 24 * 60 * 60);
    // 管理面同样放行：本机主人不应被自己机器的门挡住。
    expect((await app.inject({ method: 'PUT', url: '/api/lark/config', payload: {} })).statusCode).not.toBe(401);
  });

  it('does not let a cross-site page ride the loopback free pass', async () => {
    const app = await build();
    // Sec-Fetch-Site 由浏览器自己填写，页面改不了。任意网页都能借本机回环直连 daemon，
    // 没有这一条就等于给所有网页开了本机写权限（含终端 pty）。
    const csrf = await app.inject({ method: 'GET', url: '/api/sessions', headers: { 'sec-fetch-site': 'cross-site' } });
    expect(csrf.statusCode).toBe(401);
    // same-site（同站不同端口，如另一个本地 dev server）同样不放行。
    const sameSite = await app.inject({ method: 'GET', url: '/api/sessions', headers: { 'sec-fetch-site': 'same-site' } });
    expect(sameSite.statusCode).toBe(401);
    // 显式同源与直接导航（地址栏输入）才认。
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { 'sec-fetch-site': 'same-origin' } })).statusCode).not.toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { 'sec-fetch-site': 'none' } })).statusCode).not.toBe(401);
  });

  it('rejects a rebound host header even when the source address is loopback', async () => {
    const app = await build();
    // DNS rebinding：攻击者把域名解析到 127.0.0.1，浏览器发来的请求源地址也是回环。
    // 只信源地址会把本机控制台交给任意网页，Host 头必须也是回环名。
    const rebound = await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: 'evil.example.com:4310' } });
    expect(rebound.statusCode).toBe(401);
  });

  it('keeps a session card link from overwriting the console master cookie', async () => {
    const app = await build();
    const { issueSessionToken } = await import('./web-access.js');
    const token = issueSessionToken('ses_x', secret);
    const probe = await app.inject({ method: 'GET', url: `/sessions/ses_x?t=${token}` });
    const cookie = (probe.headers['set-cookie'] ?? '') as string;
    // 会话凭证写进独立 cookie 名：两者同名时，打开一张卡片链接会把控制台的全权 cookie
    // 覆盖成会话级，之后管理面全部 403，用户看到的是「鉴权自己坏了」。
    expect(cookie).toContain(`${webAccessCookieNameFor('session', secret)}=`);
    expect(cookie).not.toContain(`${webAccessCookieNameFor('master', secret)}=`);
    expect(cookie).not.toContain('agentdock_web=');
  });

  it('exchanges a valid ?t= visit for a cookie and strips the token from the URL', async () => {
    const app = await build();
    const { issueSessionToken } = await import('./web-access.js');
    const token = issueSessionToken('ses_x', secret);
    const probe = await app.inject({ method: 'GET', url: `/sessions/ses_x?t=${token}` });
    expect([302, 301]).toContain(probe.statusCode);
    expect(probe.headers.location).toBe('/sessions/ses_x');
    const cookie = probe.headers['set-cookie'] as string;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    // cookie 必须带 Max-Age 且对齐 token TTL（30 天），否则退化为会话 cookie，关浏览器就没权限。
    expect(cookie).toContain('Max-Age=');
    const maxAge = Number(cookie.match(/Max-Age=(\d+)/)?.[1]);
    expect(maxAge).toBeGreaterThan(29 * 24 * 60 * 60);
    expect(maxAge).toBeLessThanOrEqual(30 * 24 * 60 * 60);
    // 带 cookie 访问本会话 API 放行；带 token 直接访问 API 也认。
    expect((await app.inject({ method: 'GET', url: '/api/sessions/ses_x/events', headers: { cookie } })).statusCode).not.toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/ses_x/events?t=${token}` })).statusCode).not.toBe(401);
  });

  it('exchanges a master ?t= visit on /main while preserving query params and stripping the token', async () => {
    const app = await build();
    const { issueMasterToken } = await import('./web-access.js');
    const masterToken = issueMasterToken(secret);

    const plainMain = await app.inject({ method: 'GET', url: `/main?t=${masterToken}` });
    expect([302, 301]).toContain(plainMain.statusCode);
    expect(plainMain.headers.location).toBe('/main');
    const cookie = plainMain.headers['set-cookie'] as string;
    expect(cookie).toContain(`${webAccessCookieNameFor('master', secret)}=`);
    expect(cookie).toContain('HttpOnly');

    const withRightPane = await app.inject({ method: 'GET', url: `/main?right=terminal&t=${masterToken}` });
    expect([302, 301]).toContain(withRightPane.statusCode);
    expect(withRightPane.headers.location).toBe('/main?right=terminal');
  });

  it('isolates auth cookies across multiple instances on the same host while keeping legacy cookie fallback (#78)', async () => {
    const secretA = 'multi-instance-secret-A-0123456789';
    const secretB = 'multi-instance-secret-B-9876543210';
    const runtimeStub = { listAgents: vi.fn(async () => []), listSessions: vi.fn(async () => []), getEventPage: vi.fn(async () => []), maxEventSequence: vi.fn(async () => 0) } as any;
    const appA = await buildApp(runtimeStub, { webAuth: { enabled: true, secret: secretA }, lark: { env: {} } });
    const appB = await buildApp(runtimeStub, { webAuth: { enabled: true, secret: secretB }, lark: { env: {} } });
    apps.push(appA, appB);

    const { issueMasterToken, issueSessionToken } = await import('./web-access.js');
    const tokenA = issueMasterToken(secretA);
    const tokenB = issueMasterToken(secretB);

    const remoteA = { remoteAddress: '192.168.1.20', headers: { host: '192.168.1.9:4310' } };
    const remoteB = { remoteAddress: '192.168.1.20', headers: { host: '192.168.1.9:4311' } };

    // Simulate a single browser cookie jar shared across ports on the same host (RFC 6265)
    const jar = new Map<string, string>();
    const absorbSetCookie = (setCookieHeader: string | string[] | undefined) => {
      const entries = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
      for (const entry of entries) {
        const pair = entry.split(';')[0] ?? '';
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    };
    const jarHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    const loginA = await appA.inject({ method: 'GET', url: `/?t=${tokenA}`, ...remoteA });
    expect(loginA.statusCode).toBe(302);
    absorbSetCookie(loginA.headers['set-cookie']);

    const loginB = await appB.inject({ method: 'GET', url: `/?t=${tokenB}`, ...remoteB });
    expect(loginB.statusCode).toBe(302);
    absorbSetCookie(loginB.headers['set-cookie']);

    expect(jar.has(webAccessCookieNameFor('master', secretA))).toBe(true);
    expect(jar.has(webAccessCookieNameFor('master', secretB))).toBe(true);
    expect(jar.size).toBe(2);

    // Both instances stay authenticated when the browser sends the shared host cookie jar
    expect((await appA.inject({ method: 'GET', url: '/api/agents', ...remoteA, headers: { ...remoteA.headers, cookie: jarHeader() } })).statusCode).toBe(200);
    expect((await appB.inject({ method: 'GET', url: '/api/agents', ...remoteB, headers: { ...remoteB.headers, cookie: jarHeader() } })).statusCode).toBe(200);

    // Session card links on both instances also stay isolated
    const sessA = await appA.inject({ method: 'GET', url: `/sessions/ses_a?t=${issueSessionToken('ses_a', secretA)}`, ...remoteA });
    const sessB = await appB.inject({ method: 'GET', url: `/sessions/ses_b?t=${issueSessionToken('ses_b', secretB)}`, ...remoteB });
    absorbSetCookie(sessA.headers['set-cookie']);
    absorbSetCookie(sessB.headers['set-cookie']);
    expect(jar.has(webAccessCookieNameFor('session', secretA))).toBe(true);
    expect(jar.has(webAccessCookieNameFor('session', secretB))).toBe(true);

    // Legacy unscoped cookie still works for CLI and pre-upgrade sessions
    const legacy = await appA.inject({
      method: 'GET',
      url: '/api/agents',
      ...remoteA,
      headers: { ...remoteA.headers, cookie: `${webAccessCookieName}=${encodeURIComponent(tokenA)}` }
    });
    expect(legacy.statusCode).toBe(200);
  });

  it('scopes a session token to its own session and keeps management routes closed', async () => {
    const app = await build();
    const { issueSessionToken } = await import('./web-access.js');
    const token = issueSessionToken('ses_x', secret);
    const other = await app.inject({ method: 'GET', url: `/api/sessions/ses_y/events?t=${token}` });
    expect(other.statusCode).toBe(403);
    const management = await app.inject({ method: 'PUT', url: `/api/lark/config?t=${token}`, payload: {} });
    expect(management.statusCode).toBe(403);
    // 打开会话页时 SPA 无条件拉这几个全局只读接口：任何一个 403 都会把整页打成「访问被拒」，
    // 让持有效卡片链接的用户被再要一次密码。这里断言它们确实过门；fake runtime 下路由可能没注册，
    // 所以只要不是 401/403 即算过门（404 = 路由缺失，500 = fake 缺方法）。
    for (const url of ['/api/system/skills', '/api/system/update', '/api/schedules?sessionId=ses_x']) {
      const response = await app.inject({ method: 'GET', url: `${url}${url.includes('?') ? '&' : '?'}t=${token}` });
      expect([401, 403]).not.toContain(response.statusCode);
    }
    const foreignSchedules = await app.inject({ method: 'GET', url: `/api/schedules?sessionId=ses_y&t=${token}` });
    expect(foreignSchedules.statusCode).toBe(403);
    const updateTrigger = await app.inject({ method: 'POST', url: `/api/system/update?t=${token}` });
    expect(updateTrigger.statusCode).toBe(403);
  });

  it('issues app-level QR links only to the master credential', async () => {
    const shareConfig = new Map<string, string>();
    const shareLinks = new ShareLinkService({
      host: '0.0.0.0', port: 4310, secret,
      interfaces: { en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null }] } as any,
      hostname: 'MacBook-Pro.local',
      config: { get: async (key: string) => shareConfig.get(key), set: async (key: string, value: string) => { shareConfig.set(key, value); } } as any
    });
    const app = await buildApp({ getSession: vi.fn(async (id: string) => id === 'ses_share' ? { id } : undefined) } as any, { webAuth: { enabled: true, secret }, shareLinks });
    apps.push(app);

    // 本机直连按 master 处理：可以生成二维码链接。
    const local = await app.inject({ method: 'GET', url: '/api/system/share-link?sessionId=ses_share' });
    expect(local.statusCode).toBe(200);
    const body = local.json();
    expect(body.lanEnabled).toBe(true);
    expect(body.urls.some((entry: any) => entry.kind === 'lan-v4')).toBe(true);
    expect(body.urls.every((entry: any) => entry.url.includes('/sessions/ses_share?t='))).toBe(true);
    // 二维码里放的是控制台级（master）令牌：扫码后可以操作整个应用，而不是只看这一个会话。
    const qrToken = new URL(body.urls[0].url).searchParams.get('t')!;
    expect(verifyWebToken(qrToken, secret)).toMatchObject({ kind: 'master' });

    // 侧栏底部的应用级入口不传 sessionId，链接落到首页。
    const root = await app.inject({ method: 'GET', url: '/api/system/share-link' });
    expect(root.statusCode).toBe(200);
    expect(root.json().urls.every((entry: any) => entry.url.includes('/?t='))).toBe(true);

    // 扫码接口本身仍只接受 master 凭证；飞书卡片那种会话令牌不能升级成控制台凭证。
    const { issueSessionToken } = await import('./web-access.js');
    const sessionToken = issueSessionToken('ses_share', secret);
    expect((await app.inject({ method: 'GET', url: `/api/system/share-link?sessionId=ses_share&t=${sessionToken}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/system/share-link?sessionId=ses_share', ...remote })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/system/share-link?sessionId=ses_nope' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/system/share-settings?t=${sessionToken}`, payload: { publicUrl: 'https://dock.example.com' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/system/share-settings', payload: { publicUrl: 'http://dock.example.com' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/system/share-settings', payload: { publicUrl: 'https://dock.example.com' } })).json()).toMatchObject({ publicUrl: 'https://dock.example.com' });
  });

  it('lets a master token through everywhere', async () => {
    const app = await build();
    const { issueMasterToken } = await import('./web-access.js');
    const token = issueMasterToken(secret);
    const response = await app.inject({ method: 'GET', url: `/api/lark/config?t=${token}` });
    expect([200, 500]).toContain(response.statusCode); // 非 401/403 即过门（500 只是 fake runtime 缺方法）
  });

  it('does not gate the in-agent group tools API: it has its own per-session bearer auth', async () => {
    const app = await build();
    // 未注册 group tools service 时路由不存在 → 404；关键是不能被访问门拦成 401。
    // 带 Bearer 也一样：路由自身鉴权 fail-closed，由 agent-tools 的测试覆盖。
    const response = await app.inject({ method: 'GET', url: '/api/lark/agent-tools/self' });
    expect(response.statusCode).not.toBe(401);
  });
});

describe('keep awake routes', () => {
  const status = { supported: true, enabled: false, keepDisplay: false };
  const make = async () => {
    const keepAwake = {
      status: vi.fn(() => status),
      set: vi.fn(async (input: { enabled?: boolean; keepDisplay?: boolean }) => ({ ...status, enabled: input.enabled ?? status.enabled, keepDisplay: input.keepDisplay ?? status.keepDisplay }))
    };
    const app = await buildApp({} as any, { system: { platform: 'darwin', keepAwake: keepAwake as any } });
    return { app, keepAwake };
  };

  it('reports and toggles the sleep assertion', async () => {
    const { app, keepAwake } = await make();
    expect((await app.inject({ method: 'GET', url: '/api/system/keep-awake' })).json()).toEqual(status);
    expect((await app.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: { enabled: true } })).json()).toMatchObject({ enabled: true });
    expect((await app.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: { keepDisplay: true } })).json()).toMatchObject({ keepDisplay: true });
    expect(keepAwake.set.mock.calls.map(call => call[0])).toEqual([{ enabled: true }, { keepDisplay: true }]);
    await app.close();
  });

  it('validates the body, surfaces failures and degrades without a service', async () => {
    const { app, keepAwake } = await make();
    expect((await app.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: { enabled: 'yes' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: {} })).statusCode).toBe(400);
    keepAwake.set.mockRejectedValueOnce(new Error('caffeinate 失败'));
    const failed = await app.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: { enabled: true } });
    expect(failed.statusCode).toBe(409);
    expect(failed.json().error).toMatchObject({ code: 'KEEP_AWAKE_FAILED', message: 'caffeinate 失败' });
    await app.close();
    const bare = await buildApp({} as any, { system: { platform: 'darwin' } });
    expect((await bare.inject({ method: 'GET', url: '/api/system/keep-awake' })).json()).toMatchObject({ supported: false, enabled: false });
    expect((await bare.inject({ method: 'PUT', url: '/api/system/keep-awake', payload: { enabled: true } })).statusCode).toBe(501);
    await bare.close();
  });
});

describe('autostart routes', () => {
  const status = { supported: true, enabled: false, plistPath: '/p.plist' };
  const make = async () => {
    const autostart = { status: vi.fn(() => status), enable: vi.fn(async () => ({ ...status, enabled: true })), disable: vi.fn(async () => status) };
    const app = await buildApp({} as any, { system: { platform: 'darwin', autostart: autostart as any } });
    return { app, autostart };
  };

  it('reports and toggles the login item', async () => {
    const { app, autostart } = await make();
    expect((await app.inject({ method: 'GET', url: '/api/system/autostart' })).json()).toEqual(status);
    expect((await app.inject({ method: 'PUT', url: '/api/system/autostart', payload: { enabled: true } })).json()).toMatchObject({ enabled: true });
    await app.inject({ method: 'PUT', url: '/api/system/autostart', payload: { enabled: false } });
    expect(autostart.enable).toHaveBeenCalledTimes(1);
    expect(autostart.disable).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('validates the body, surfaces failures and degrades without a service', async () => {
    const { app, autostart } = await make();
    expect((await app.inject({ method: 'PUT', url: '/api/system/autostart', payload: { enabled: 'yes' } })).statusCode).toBe(400);
    autostart.enable.mockRejectedValueOnce(new Error('launchctl 失败'));
    const failed = await app.inject({ method: 'PUT', url: '/api/system/autostart', payload: { enabled: true } });
    expect(failed.statusCode).toBe(409);
    expect(failed.json().error).toMatchObject({ code: 'AUTOSTART_FAILED', message: 'launchctl 失败' });
    await app.close();
    const bare = await buildApp({} as any, { system: { platform: 'darwin' } });
    expect((await bare.inject({ method: 'GET', url: '/api/system/autostart' })).json()).toMatchObject({ supported: false, enabled: false });
    expect((await bare.inject({ method: 'PUT', url: '/api/system/autostart', payload: { enabled: true } })).statusCode).toBe(501);
    await bare.close();
  });
});

describe('PWA static assets', () => {
  it('serves manifest.webmanifest and sw.js with proper MIME types and no-cache headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-dock-pwa-'));
    try {
      await writeFile(join(dir, 'index.html'), '<!doctype html><title>AgentDock</title>');
      await writeFile(join(dir, 'manifest.webmanifest'), JSON.stringify({ name: 'AgentDock', display: 'standalone' }));
      await writeFile(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
      const app = await buildApp({} as any, { webRoot: dir });
      const manifestRes = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
      expect(manifestRes.statusCode).toBe(200);
      expect(manifestRes.headers['content-type']).toContain('application/manifest+json');
      expect(manifestRes.headers['cache-control']).toBe('no-cache, must-revalidate');

      const swRes = await app.inject({ method: 'GET', url: '/sw.js' });
      expect(swRes.statusCode).toBe(200);
      expect(swRes.headers['content-type']).toContain('text/javascript');
      expect(swRes.headers['cache-control']).toBe('no-cache, must-revalidate');

      await mkdir(join(dir, 'pdfjs', 'wasm'), { recursive: true });
      await writeFile(join(dir, 'pdfjs', 'wasm', 'openjpeg.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      const wasmRes = await app.inject({ method: 'GET', url: '/pdfjs/wasm/openjpeg.wasm' });
      expect(wasmRes.statusCode).toBe(200);
      expect(wasmRes.headers['content-type']).toBe('application/wasm');
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Queued message edit with paper-reading references', () => {
  it('expands [paper:<id>] into agentPrompt on PATCH /api/sessions/:id/queue/:taskId and rejects SSH sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-dock-queue-paper-'));
    const home = join(dir, 'home');
    const ws = join(dir, 'ws');
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    const pdfPath = join(ws, 'ref.pdf');
    await writeFile(pdfPath, Buffer.from('%PDF-1.4\nqueue-edit-ref-pdf\n%%EOF\n', 'latin1'));
    const osActual = await vi.importActual<typeof import('node:os')>('node:os');
    vi.mocked(homedir).mockReturnValue(home);
    try {
      const updateQueued = vi.fn(async (_id: string, taskId: string, prompt: string) => ({
        id: taskId,
        sessionId: _id,
        prompt,
        status: 'queued',
        createdAt: '',
        updatedAt: ''
      }));
      const runtime = {
        getSession: vi.fn(async (id: string) => (
          id === 'ses-ssh'
            ? { id, cwd: ws, sshHost: 'gpu-box', state: 'idle' }
            : { id, cwd: ws, state: 'idle' }
        )),
        updateQueued
      } as any;
      const app = await buildApp(runtime);
      const opened = await app.inject({
        method: 'POST',
        url: '/api/sessions/ses-local/papers/open',
        payload: { path: 'ref.pdf' }
      });
      expect(opened.statusCode).toBe(200);
      const paperId = opened.json().paper.paperId as string;

      const edited = await app.inject({
        method: 'PATCH',
        url: '/api/sessions/ses-local/queue/t-1',
        payload: { prompt: `补充问题 [paper:${paperId}]` }
      });
      expect(edited.statusCode).toBe(200);
      expect(updateQueued).toHaveBeenCalledTimes(1);
      const [calledSessionId, calledTaskId, calledPrompt, calledAgentPrompt] = updateQueued.mock.calls[0]!;
      expect(calledSessionId).toBe('ses-local');
      expect(calledTaskId).toBe('t-1');
      expect(calledPrompt).toBe(`补充问题 [paper:${paperId}]`);
      expect(calledAgentPrompt).toContain('[文件] ');
      expect(calledAgentPrompt).toContain(`${paperId}.pdf`);

      const sshEdited = await app.inject({
        method: 'PATCH',
        url: '/api/sessions/ses-ssh/queue/t-2',
        payload: { prompt: `远端引用 [paper:${paperId}]` }
      });
      expect(sshEdited.statusCode).toBe(400);
      expect(sshEdited.json().error.code).toBe('REMOTE_SESSION_UNSUPPORTED');
      await app.close();
    } finally {
      vi.mocked(homedir).mockImplementation(() => osActual.homedir());
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/sessions orchestratorMode (Issue #178)', () => {
  it('validates and forwards orchestratorMode (off/on/once), rejects invalid values with 400 and internal sources with 409', async () => {
    const start = vi.fn(async (input: Record<string, unknown>) => ({
      id: `ses_${start.mock.calls.length}`,
      agentId: String(input.agentId ?? 'codex'),
      state: 'idle',
      cwd: '/tmp',
      runId: 'run_1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(input.orchestratorMode ? { orchestratorMode: input.orchestratorMode } : {})
    }));
    const app = await buildApp({ start } as any);
    apps.push(app);

    // Omitted: stays absent from startInput for backward compatibility
    const omitted = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'codex' } });
    expect(omitted.statusCode).toBe(200);
    expect(start).toHaveBeenLastCalledWith(expect.not.objectContaining({ orchestratorMode: expect.anything() }));

    // Valid values: off / on / once
    for (const mode of ['off', 'on', 'once'] as const) {
      const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'codex', orchestratorMode: mode } });
      expect(res.statusCode).toBe(200);
      expect(res.json().orchestratorMode).toBe(mode);
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'codex', orchestratorMode: mode }));
    }

    const callsAfterValid = start.mock.calls.length;

    // Invalid values return 400 INVALID_ORCHESTRATOR_MODE without calling start
    for (const bad of ['auto', 'default', '', null, true, 123, ['on']]) {
      const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'codex', orchestratorMode: bad } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_ORCHESTRATOR_MODE');
    }

    // Internal sources cannot enable on/once (409 CANNOT_ENABLE_ORCHESTRATOR_INTERNAL)
    for (const internalSource of ['router', 'lark-avatar', 'delegated-worker']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'codex', source: internalSource, orchestratorMode: 'on' }
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('CANNOT_ENABLE_ORCHESTRATOR_INTERNAL');
    }

    expect(start).toHaveBeenCalledTimes(callsAfterValid);
  });

  it('persists orchestratorMode on creation and activates SuperAgent prompt on the very first turn (on & once)', async () => {
    const repos = createRepositories(':memory:');
    repositories.push(repos);
    const dir = await mkdtemp(join(tmpdir(), 'agent-dock-create-superagent-'));
    tempDirectories.push(dir);
    await repos.agents.save({
      id: 'mock',
      name: 'Mock',
      command: 'mock',
      args: [],
      protocol: 'acp',
      cwd: dir,
      env: {},
      permissionMode: 'full-trust',
      timeout: 30_000,
      capabilities: { pause: false, resume: true },
      builtin: true
    });

    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    let assistant!: AssistantService;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => undefined,
        send: async (prompt: string) => {
          const activeSessions = await repos.sessions.list();
          const running = activeSessions.find(s => s.state === 'thinking') ?? activeSessions.at(-1)!;
          deliveredPrompts.push({ sessionId: running.id, prompt });
          onEvent({ type: 'text', data: { text: 'ok' } });
          return { text: 'ok' };
        },
        pause: async () => undefined,
        resume: async () => undefined,
        interrupt: async () => undefined,
        stop: async () => undefined
      }),
      sessionPrompt: async (session, prompt, origin, context) => assistant.composePrompt(session, prompt, origin, context)
    });
    assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime,
      repos,
      notify: async () => true
    });
    await assistant.initialize();
    const app = await buildApp(runtime, { assistant });
    apps.push(app);

    try {
      // 1. Create with orchestratorMode='on' + initialPrompt -> persisted & active on Turn 1
      const onRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'mock', cwd: dir, orchestratorMode: 'on', initialPrompt: '帮我并行检查三个模块' }
      });
      expect(onRes.statusCode).toBe(200);
      const onBody = onRes.json();
      expect(onBody.orchestratorMode).toBe('on');
      await vi.waitFor(() => {
        expect(deliveredPrompts.some(p => p.sessionId === onBody.id)).toBe(true);
      });
      const onFirstPrompt = deliveredPrompts.find(p => p.sessionId === onBody.id)!.prompt;
      expect(onFirstPrompt).toContain('<agentdock-superagent-role version="v1">');
      expect(onFirstPrompt).toContain('常开编排（on）');
      expect(onFirstPrompt).toContain('<agentdock-superagent>');
      expect((await repos.sessions.get(onBody.id))?.orchestratorMode).toBe('on');

      // 2. Create with orchestratorMode='once' + initialPrompt -> active on Turn 1, auto-reverts to 'off'
      const onceRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'mock', cwd: dir, orchestratorMode: 'once', initialPrompt: '帮我拆活查日志' }
      });
      expect(onceRes.statusCode).toBe(200);
      const onceBody = onceRes.json();
      await vi.waitFor(() => {
        expect(deliveredPrompts.some(p => p.sessionId === onceBody.id)).toBe(true);
      });
      const onceFirstPrompt = deliveredPrompts.find(p => p.sessionId === onceBody.id)!.prompt;
      expect(onceFirstPrompt).toContain('<agentdock-superagent-role version="v1">');
      expect(onceFirstPrompt).toContain('单轮编排（once');
      expect(onceFirstPrompt).toContain('<agentdock-superagent>');
      await vi.waitFor(async () => {
        expect((await repos.sessions.get(onceBody.id))?.orchestratorMode).toBe('off');
      });

      // 3. Ordinary creation without orchestratorMode -> zero SuperAgent injection
      const plainRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'mock', cwd: dir, initialPrompt: '帮我并行检查三个模块' }
      });
      expect(plainRes.statusCode).toBe(200);
      const plainBody = plainRes.json();
      expect(plainBody.orchestratorMode).toBeUndefined();
      await vi.waitFor(() => {
        expect(deliveredPrompts.some(p => p.sessionId === plainBody.id)).toBe(true);
      });
      const plainFirstPrompt = deliveredPrompts.find(p => p.sessionId === plainBody.id)!.prompt;
      expect(plainFirstPrompt).toBe('帮我并行检查三个模块');
    } finally {
      await assistant.close();
      await runtime.shutdown();
    }
  });
});
