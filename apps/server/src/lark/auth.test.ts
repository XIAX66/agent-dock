import { generateKeyPairSync, verify } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildProxyUrl,
  CLIENT_ASSERTION_TYPE_JWT_BEARER,
  createClientAssertionProvider,
  exchangeClientAssertionForTenantToken,
  GRANT_TYPE_JWT_BEARER,
  larkCredentialFingerprint,
  normalizeLarkClientAssertionConfig,
  publicLarkClientAssertion,
  redactLarkCredentials,
  resolveOauthAud,
  resolveOauthBaseUrl,
  signClientAssertionJwt,
  toLarkBotAuthInput
} from './auth.js';
import type { StoredLarkConfig } from './config.js';
import { LarkLongConnectionListener } from './listener.js';
import { createLarkCardService } from './service.js';

const rsaPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const ecP256Pair = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const ecP384Pair = generateKeyPairSync('ec', {
  namedCurve: 'secp384r1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function decodeJwt(jwt: string) {
  const parts = jwt.split('.');
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  return {
    header: JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>,
    signingInput: `${headerB64}.${payloadB64}`,
    signature: Buffer.from(signatureB64, 'base64url')
  };
}

describe('RFC 7523 ClientAssertion JWT signing (node:crypto)', () => {
  it('signs and verifies RS256 assertions with auto-detected algorithm, kid, and unique jti', () => {
    const nowMs = 1_750_000_000_000;
    const jwt1 = signClientAssertionJwt({
      appId: 'cli_rsa_app',
      aud: 'accounts.feishu.cn',
      privateKeyPem: rsaPair.privateKey,
      keyId: 'kid_rsa_1',
      ttlSeconds: 120,
      nowMs
    });
    const jwt2 = signClientAssertionJwt({
      appId: 'cli_rsa_app',
      aud: 'accounts.feishu.cn',
      privateKeyPem: rsaPair.privateKey,
      keyId: 'kid_rsa_1',
      ttlSeconds: 120,
      nowMs
    });

    const decoded1 = decodeJwt(jwt1);
    const decoded2 = decodeJwt(jwt2);
    expect(decoded1.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid_rsa_1' });
    expect(decoded1.payload).toMatchObject({
      iss: 'cli_rsa_app',
      sub: 'cli_rsa_app',
      aud: 'accounts.feishu.cn',
      iat: 1_750_000_000,
      exp: 1_750_000_120
    });
    expect(typeof decoded1.payload.jti).toBe('string');
    expect(decoded1.payload.jti).not.toBe(decoded2.payload.jti);

    const valid = verify('sha256', Buffer.from(decoded1.signingInput, 'utf8'), rsaPair.publicKey, decoded1.signature);
    expect(valid).toBe(true);
  });

  it('signs and verifies ES256 (P-256) assertions with IEEE P1363 64-byte raw signature', () => {
    const jwt = signClientAssertionJwt({
      appId: 'cli_ec_app',
      aud: 'open.feishu.cn',
      privateKeyPem: ecP256Pair.privateKey,
      ttlSeconds: 90,
      nowMs: 1_750_000_000_000
    });
    const decoded = decodeJwt(jwt);
    expect(decoded.header).toEqual({ alg: 'ES256', typ: 'JWT' });
    expect(decoded.signature.byteLength).toBe(64);
    expect(decoded.payload).toMatchObject({
      iss: 'cli_ec_app',
      sub: 'cli_ec_app',
      aud: 'open.feishu.cn',
      iat: 1_750_000_000,
      exp: 1_750_000_090
    });

    const valid = verify(
      'sha256',
      Buffer.from(decoded.signingInput, 'utf8'),
      { key: ecP256Pair.publicKey, dsaEncoding: 'ieee-p1363' },
      decoded.signature
    );
    expect(valid).toBe(true);
  });

  it('rejects mismatched key/algorithm combinations and unsupported EC curves', () => {
    expect(() => signClientAssertionJwt({
      appId: 'cli_bad',
      aud: 'accounts.feishu.cn',
      privateKeyPem: rsaPair.privateKey,
      algorithm: 'ES256'
    })).toThrow(/incompatible/i);

    expect(() => signClientAssertionJwt({
      appId: 'cli_bad',
      aud: 'accounts.feishu.cn',
      privateKeyPem: ecP256Pair.privateKey,
      algorithm: 'RS256'
    })).toThrow(/incompatible/i);

    expect(() => signClientAssertionJwt({
      appId: 'cli_bad',
      aud: 'accounts.feishu.cn',
      privateKeyPem: ecP384Pair.privateKey
    })).toThrow(/prime256v1|P-256/i);
  });
});

describe('private_key & exec ClientAssertionProvider', () => {
  it('reads PEM from file path, warns on permissive permissions, and signs dynamically per aud', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lark-auth-test-'));
    tempDirs.push(dir);
    const keyPath = join(dir, 'key.pem');
    await writeFile(keyPath, ecP256Pair.privateKey, { mode: 0o644 });
    await chmod(keyPath, 0o644);

    const warnings: string[] = [];
    const provider = createClientAssertionProvider(
      'cli_file_key',
      { type: 'private_key', privateKeyPath: keyPath, keyId: 'k-file' },
      { onWarning: message => warnings.push(message) }
    );

    const tokenOauth = await provider.retrieveToken('accounts.feishu.cn');
    const tokenWs = await provider.retrieveToken('open.feishu.cn');
    expect(decodeJwt(tokenOauth.value).payload.aud).toBe('accounts.feishu.cn');
    expect(decodeJwt(tokenWs.value).payload.aud).toBe('open.feishu.cn');
    if (process.platform !== 'win32') {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('chmod 600');
    }
  });

  it('runs exec provider via execFile without shell expansion, passes LARK_ASSERTION_AUD/LARK_APP_ID, and parses JSON with targetInfo', async () => {
    const provider = createClientAssertionProvider('cli_exec_app', {
      type: 'exec',
      command: process.execPath,
      args: [
        '-e',
        'const arg = process.argv[1]; process.stdout.write(JSON.stringify({ value: "hdr.pay." + process.env.LARK_ASSERTION_AUD + "_" + process.env.LARK_APP_ID + "_" + arg, targetInfo: { targetService: "https://proxy.example.com", targetPrefix: "/gdpr" } }));',
        '$(echo_not_executed)'
      ],
      timeoutMs: 5_000
    });

    const result = await provider.retrieveToken('accounts.feishu.cn');
    expect(result.value).toBe('hdr.pay.accounts.feishu.cn_cli_exec_app_$(echo_not_executed)');
    expect(result.targetInfo).toEqual({ targetService: 'https://proxy.example.com', targetPrefix: '/gdpr' });
  });

  it('supports raw 3-part JWT stdout from exec provider', async () => {
    const sampleJwt = signClientAssertionJwt({
      appId: 'cli_raw_jwt',
      aud: 'open.feishu.cn',
      privateKeyPem: ecP256Pair.privateKey
    });
    const provider = createClientAssertionProvider('cli_raw_jwt', {
      type: 'exec',
      command: process.execPath,
      args: ['-e', `process.stdout.write(${JSON.stringify(sampleJwt)} + "\\n")`]
    });
    const result = await provider.retrieveToken('open.feishu.cn');
    expect(result).toEqual({ value: sampleJwt });
  });

  it('fails cleanly on exec timeout, non-zero exit, invalid JSON, and unsafe targetInfo', async () => {
    const slow = createClientAssertionProvider('cli_slow', {
      type: 'exec',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 500
    });
    await expect(slow.retrieveToken('accounts.feishu.cn')).rejects.toMatchObject({
      code: 'LARK_ASSERTION_FAILED',
      statusCode: 502
    });

    const failing = createClientAssertionProvider('cli_fail', {
      type: 'exec',
      command: process.execPath,
      args: ['-e', 'process.stderr.write("client_assertion=secret_val boom"); process.exit(2)']
    });
    await expect(failing.retrieveToken('accounts.feishu.cn')).rejects.toThrow(/\[redacted\]/);

    const badProxy = createClientAssertionProvider('cli_bad_proxy', {
      type: 'exec',
      command: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify({ value: "a.b.c", targetInfo: { targetService: "http://insecure.example.com" } }))']
    });
    await expect(badProxy.retrieveToken('accounts.feishu.cn')).rejects.toThrow(/must use https/i);
  });
});

describe('OAuth URL resolution, GDPR proxy validation, and token exchange', () => {
  it('maps official domains and requires explicit oauthBaseUrl for custom domains', () => {
    expect(resolveOauthBaseUrl({ domain: 'https://open.feishu.cn' })).toBe('https://accounts.feishu.cn');
    expect(resolveOauthAud({ domain: 'https://open.feishu.cn' })).toBe('accounts.feishu.cn');
    expect(resolveOauthBaseUrl({ domain: 'https://open.larksuite.com' })).toBe('https://accounts.larksuite.com');
    expect(resolveOauthAud({ domain: 'https://open.larksuite.com' })).toBe('accounts.larksuite.com');
    expect(() => resolveOauthBaseUrl({ domain: 'https://open.custom.internal' })).toThrow(/oauthBaseUrl is required/i);
    expect(resolveOauthBaseUrl({
      domain: 'https://open.custom.internal',
      oauthBaseUrl: 'https://accounts.custom.internal/'
    })).toBe('https://accounts.custom.internal');
  });

  it('rejects unsafe proxy URLs in buildProxyUrl', () => {
    expect(buildProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/v1' }, '/oauth/v3/token'))
      .toBe('https://proxy.example.com/v1/oauth/v3/token');
    expect(() => buildProxyUrl({ targetService: 'http://proxy.example.com' }, '/oauth/v3/token')).toThrow(/https/i);
    expect(() => buildProxyUrl({ targetService: 'https://user:pass@proxy.example.com' }, '/oauth/v3/token')).toThrow(/userinfo/i);
    expect(() => buildProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/a/../b' }, '/oauth/v3/token')).toThrow(/path traversal/i);
  });

  it('exchanges assertion at /oauth/v3/token using jwt-bearer grant and parses top-level access_token (~4KB JWT, no code:0)', async () => {
    const bigJwtToken = `eyJhbGciOiJSUzI1NiJ9.${'a'.repeat(3500)}.sig_part`;
    const fetcher = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: bigJwtToken, expires_in: 7200, token_type: 'Bearer' }), { status: 200 })
    );
    const provider = createClientAssertionProvider('cli_oauth_app', {
      type: 'private_key',
      privateKeyPem: rsaPair.privateKey,
      keyId: 'kid-1'
    });

    const exchanged = await exchangeClientAssertionForTenantToken({
      appId: 'cli_oauth_app',
      domain: 'https://open.feishu.cn',
      provider,
      fetcher: fetcher as typeof fetch
    });

    expect(exchanged.accessToken).toBe(bigJwtToken);
    expect(exchanged.expiresAt).toBeGreaterThan(Date.now() + 6_000_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://accounts.feishu.cn/oauth/v3/token');
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    expect(body.grant_type).toBe(GRANT_TYPE_JWT_BEARER);
    expect(body.client_assertion_type).toBe(CLIENT_ASSERTION_TYPE_JWT_BEARER);
    expect(body.client_id).toBe('cli_oauth_app');
    const assertion = decodeJwt(body.client_assertion!);
    expect(assertion.payload.aud).toBe('accounts.feishu.cn');
    expect(verify('sha256', Buffer.from(assertion.signingInput, 'utf8'), rsaPair.publicKey, assertion.signature)).toBe(true);
  });

  it('routes OAuth token exchange via targetInfo proxy with X-Target-Service header', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: 'jwt_access_token_value', expires_in: 3600 }), { status: 200 })
    );
    await exchangeClientAssertionForTenantToken({
      appId: 'cli_proxy_app',
      domain: 'https://open.larksuite.com',
      provider: {
        retrieveToken: async aud => ({
          value: `assertion_for_${aud}`,
          targetInfo: { targetService: 'https://gdpr-proxy.example.com', targetPrefix: '/lark' }
        })
      },
      fetcher: fetcher as typeof fetch
    });

    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gdpr-proxy.example.com/lark/oauth/v3/token');
    expect((init.headers as Record<string, string>)['X-Target-Service']).toBe('accounts.larksuite.com');
  });

  it('integrates with LarkCardService end-to-end without appSecret and caches the JWT bearer token', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'eyJ_tenant_jwt_token', expires_in: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '无密钥机器人', open_id: 'ou_keyless_bot' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, bot: { app_name: '无密钥机器人', open_id: 'ou_keyless_bot' } }), { status: 200 }));

    const service = createLarkCardService({}, fetcher as typeof fetch, {
      appId: 'cli_keyless_service',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPem: ecP256Pair.privateKey }
    });

    const info1 = await service.getBotInfo();
    const info2 = await service.getBotInfo();
    expect(info1).toEqual({ appName: '无密钥机器人', openId: 'ou_keyless_bot' });
    expect(info2).toEqual(info1);
    // 1 OAuth token call + 2 OpenAPI calls (token cached)
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://accounts.feishu.cn/oauth/v3/token');
    expect(fetcher.mock.calls[1]?.[0]).toBe('https://open.feishu.cn/open-apis/bot/v3/info');
    expect((fetcher.mock.calls[1]?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer eyJ_tenant_jwt_token');
  });
});

describe('WSClient wiring, dual-aud separation, fingerprint & redaction', () => {
  it('passes clientAssertionProvider (not appSecret) and domain to WSClient, with distinct aud for REST vs WS', async () => {
    const restAuds: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/oauth/v3/token')) {
        const body = JSON.parse(String(init?.body)) as { client_assertion: string };
        restAuds.push(String(decodeJwt(body.client_assertion).payload.aud));
        return new Response(JSON.stringify({ access_token: 'jwt_bearer_token', expires_in: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, bot: { app_name: 'WS Bot', open_id: 'ou_ws_bot' } }), { status: 200 });
    });

    const capturedParams: Array<Record<string, unknown>> = [];
    const closeSpy = vi.fn();
    const listener = new LarkLongConnectionListener(
      { info: () => {}, warn: () => {}, error: () => {} },
      {
        fetcher: fetcher as typeof fetch,
        createWSClient: params => {
          capturedParams.push(params as unknown as Record<string, unknown>);
          return {
            start: async () => {},
            close: closeSpy
          } as any;
        }
      }
    );

    const botConfig = {
      appId: 'cli_ws_keyless',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPem: ecP256Pair.privateKey },
      domain: 'https://open.larksuite.com',
      listening: true
    } as StoredLarkConfig;

    await listener.start(botConfig);
    expect(restAuds).toEqual(['accounts.larksuite.com']);
    expect(capturedParams).toHaveLength(1);
    const wsParams = capturedParams[0]!;
    expect(wsParams.appId).toBe('cli_ws_keyless');
    expect(wsParams.appSecret).toBeUndefined();
    expect(wsParams.domain).toBe('https://open.larksuite.com');
    expect(typeof (wsParams.clientAssertionProvider as { retrieveToken?: unknown }).retrieveToken).toBe('function');

    // Simulate SDK pullConnectConfig passing the OpenAPI domain host as aud
    const wsAssertion = await (wsParams.clientAssertionProvider as { retrieveToken: (aud: string) => Promise<{ value: string }> })
      .retrieveToken('open.larksuite.com');
    expect(decodeJwt(wsAssertion.value).payload.aud).toBe('open.larksuite.com');

    // Same credentials keep existing WS connection alive without reconnecting
    await listener.start({ ...botConfig });
    expect(capturedParams).toHaveLength(1);

    // Changing keyId updates fingerprint and triggers clean reconnect
    await listener.start({
      ...botConfig,
      clientAssertion: { type: 'private_key', privateKeyPem: ecP256Pair.privateKey, keyId: 'rotated-kid' }
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(capturedParams).toHaveLength(2);
    listener.stop();
  });

  it('redacts private key PEM blocks, client_assertion values, app_secret, and JWTs; public projection strips privateKeyPem', () => {
    const normalized = normalizeLarkClientAssertionConfig({
      type: 'private_key',
      privateKeyPem: rsaPair.privateKey,
      keyId: 'k1'
    });
    expect(normalized?.type).toBe('private_key');
    const pub = publicLarkClientAssertion(normalized);
    expect(pub).toEqual({
      type: 'private_key',
      hasPrivateKeyPem: true,
      keyId: 'k1',
      ttlSeconds: 120
    });
    expect(JSON.stringify(pub)).not.toContain('PRIVATE KEY');

    const fp1 = larkCredentialFingerprint({ appId: 'cli_a', authMode: 'client_assertion', clientAssertion: normalized });
    const fp2 = larkCredentialFingerprint({ appId: 'cli_a', authMode: 'client_assertion', clientAssertion: normalized, domain: 'https://open.larksuite.com' });
    expect(fp1).not.toBe(fp2);

    const authInput = toLarkBotAuthInput({
      appId: 'cli_a',
      authMode: 'client_assertion',
      clientAssertion: normalized,
      domain: 'https://open.larksuite.com'
    });
    expect(authInput).toMatchObject({
      appId: 'cli_a',
      authMode: 'client_assertion',
      domain: 'https://open.larksuite.com',
      baseUrl: 'https://open.larksuite.com'
    });

    const overriddenAuthInput = toLarkBotAuthInput(
      {
        appId: 'cli_a',
        authMode: 'client_assertion',
        clientAssertion: normalized,
        domain: 'https://open.feishu.cn'
      },
      'https://open.larksuite.com'
    );
    expect(overriddenAuthInput).toMatchObject({
      appId: 'cli_a',
      authMode: 'client_assertion',
      domain: 'https://open.larksuite.com',
      baseUrl: 'https://open.larksuite.com'
    });

    const jwt = signClientAssertionJwt({ appId: 'cli_a', aud: 'accounts.feishu.cn', privateKeyPem: ecP256Pair.privateKey });
    const raw = `err app_secret=my_sec client_assertion=${jwt} key=${rsaPair.privateKey}`;
    const redacted = redactLarkCredentials(raw, ['my_sec']);
    expect(redacted).not.toContain('my_sec');
    expect(redacted).not.toContain(jwt);
    expect(redacted).not.toContain('BEGIN PRIVATE KEY');
  });

  it('aborts in-flight exec provider and retrieveToken via AbortSignal', async () => {
    const slowProvider = createClientAssertionProvider('cli_abort_exec', {
      type: 'exec',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => console.log("late"), 5000)'],
      timeoutMs: 5000
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const startedAt = Date.now();
    await expect(
      exchangeClientAssertionForTenantToken({
        appId: 'cli_abort_exec',
        domain: 'https://open.feishu.cn',
        provider: slowProvider,
        fetcher: vi.fn() as unknown as typeof fetch,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'LARK_TIMEOUT', statusCode: 504 });
    expect(Date.now() - startedAt).toBeLessThan(2000);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(slowProvider.retrieveToken('accounts.feishu.cn', { signal: preAborted.signal })).rejects.toThrow();
  });
});
