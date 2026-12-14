import { describe, expect, it } from 'vitest';
import { createCompanionNameResolver, listenOptions } from './service.js';

describe('server listen options', () => {
  it('turns the default IPv4 wildcard into an exclusive dual-stack socket', () => {
    expect(listenOptions({ host: '0.0.0.0', port: 4310 })).toEqual({
      host: '::',
      port: 4310,
      ipv6Only: false,
      exclusive: true
    });
  });

  it('keeps an explicitly selected host unchanged with exclusive enabled', () => {
    expect(listenOptions({ host: '127.0.0.1', port: 4310 })).toEqual({
      host: '127.0.0.1',
      port: 4310,
      exclusive: true
    });
  });
});

describe('createCompanionNameResolver', () => {
  it('reads companion name from assistant.getCompanion() and trims whitespace', async () => {
    expect(await createCompanionNameResolver(undefined)()).toBeUndefined();
    expect(await createCompanionNameResolver({ getCompanion: async () => undefined })()).toBeUndefined();
    expect(await createCompanionNameResolver({ getCompanion: async () => ({ name: '   ' }) })()).toBeUndefined();
    expect(await createCompanionNameResolver({ getCompanion: async () => ({ name: '  年糕  ' }) })()).toBe('年糕');
  });
});
