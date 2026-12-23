import { afterEach, describe, expect, it, vi } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { ACTIVE_COMPANION_PET_KEY, BRAND_LOGO_PET_KEY, CompanionPetStore } from './companion-pets.js';
import { registerAssistantRoutes } from './routes.js';
import { AssistantService } from './service.js';

const png = (width: number, height: number) => {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8;
  buffer[25] = 6;
  return buffer;
};

const webp = (width: number, height: number) => {
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  const chunk = Buffer.alloc(8);
  chunk.write('VP8L', 0, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk, payload, Buffer.alloc(1)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
};

function makeZip(entries: Record<string, Buffer | string>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const nameBuffer = Buffer.from(name);
    const raw = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    chunks.push(Buffer.concat([local, nameBuffer, compressed]));
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBuffer.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([entry, nameBuffer]));
    offset += chunks[chunks.length - 1]!.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

const sampleZip = (id = 'pixel-coder') => makeZip({
  [`${id}/pet.json`]: JSON.stringify({ id, displayName: 'Pixel Coder', spritesheetPath: 'spritesheet.png' }),
  [`${id}/spritesheet.png`]: png(1536, 1872),
  [`${id}/preview.png`]: png(1024, 1024)
});

class MemorySettings {
  values = new Map<string, string>();
  getSetting(key: string) { return this.values.get(key); }
  setSetting(key: string, value: string) { this.values.set(key, value); }
  deleteSetting(key: string) { this.values.delete(key); }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('CompanionPetStore', () => {
  it('imports to a local directory, only stores the active id in settings, and lists the pet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const settings = new MemorySettings();
    const store = new CompanionPetStore(root, settings);

    const imported = await store.importZip(sampleZip());
    expect(imported.pet).toMatchObject({ id: 'pixel-coder', source: 'custom', cellWidth: 192, cellHeight: 208, columns: 8, rows: 9, frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6] });
    expect(imported.pet.spriteUrl).toContain('/api/assistant/companion/pets/pixel-coder/spritesheet');
    expect(settings.values.size).toBe(0);

    await store.activate('pixel-coder');
    expect(JSON.parse(settings.values.get(ACTIVE_COMPANION_PET_KEY)!)).toEqual({ id: 'pixel-coder' });
    expect((await store.active()).id).toBe('pixel-coder');
    expect((await store.list()).map(pet => pet.id)).toEqual(['pixel-coder']);

    const asset = await store.asset('pixel-coder', 'spritesheet');
    expect(asset?.mime).toBe('image/png');
    expect(asset?.data.length).toBe(33);
  });

  it('preserves WebP spritesheets and serves them with the right MIME type', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const store = new CompanionPetStore(root, new MemorySettings());
    const zip = makeZip({
      'dimo/pet.json': JSON.stringify({ id: 'dimo', displayName: 'Dimo', spritesheetPath: 'spritesheet.webp' }),
      'dimo/spritesheet.webp': webp(1536, 1872)
    });

    const imported = await store.importZip(zip);
    expect(imported.pet).toMatchObject({ id: 'dimo', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 });
    const asset = await store.asset('dimo', 'spritesheet');
    expect(asset?.mime).toBe('image/webp');
    expect(asset?.data.subarray(8, 12).toString('ascii')).toBe('WEBP');
  });

  it('falls back to the built-in kitten when the active directory disappears', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const settings = new MemorySettings();
    const store = new CompanionPetStore(root, settings);
    await store.importZip(sampleZip());
    await store.activate('pixel-coder');

    rmSync(join(root, 'pixel-coder'), { recursive: true, force: true });
    const active = await store.active();
    expect(active).toMatchObject({ id: 'builtin', source: 'builtin' });
    expect(settings.values.has(ACTIVE_COMPANION_PET_KEY)).toBe(false);
  });

  it('removing the active pet resets the selection to built-in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const settings = new MemorySettings();
    const store = new CompanionPetStore(root, settings);
    await store.importZip(sampleZip());
    await store.activate('pixel-coder');

    expect(await store.remove('pixel-coder')).toBe(true);
    expect(settings.values.has(ACTIVE_COMPANION_PET_KEY)).toBe(false);
    expect((await store.active()).id).toBe('builtin');
    expect(await store.list()).toEqual([]);
  });

  it('persists brand logo follow/pinned pet modes, follows active switches, and restores official default cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const settings = new MemorySettings();
    const store = new CompanionPetStore(root, settings);
    await store.importZip(sampleZip('pixel-coder'));
    await store.importZip(sampleZip('dimo'));

    // Default uses official KittenMark (pet: null)
    expect(await store.brandLogo()).toEqual({ mode: 'default', pet: null });

    // Follow mode with built-in active resolves pet: null without losing the follow preference
    expect(await store.setBrandLogo({ mode: 'follow' })).toEqual({ mode: 'follow', pet: null });
    expect(JSON.parse(settings.values.get(BRAND_LOGO_PET_KEY)!)).toEqual({ mode: 'follow' });

    // Activating a custom pet automatically surfaces in brandLogo()
    await store.activate('pixel-coder');
    expect(await store.brandLogo()).toMatchObject({
      mode: 'follow',
      pet: { id: 'pixel-coder', source: 'custom' },
    });

    // Switching active companion pet follows immediately
    await store.activate('dimo');
    expect(await store.brandLogo()).toMatchObject({
      mode: 'follow',
      pet: { id: 'dimo', source: 'custom' },
    });

    // Restoring built-in kitten falls back to official KittenMark while preserving follow mode
    await store.activate(null);
    expect(await store.brandLogo()).toEqual({ mode: 'follow', pet: null });

    // Pinning a specific pet stays independent from active companion
    expect(await store.setBrandLogo({ mode: 'pet', id: 'pixel-coder' })).toMatchObject({
      mode: 'pet',
      petId: 'pixel-coder',
      pet: { id: 'pixel-coder', source: 'custom' },
    });
    await store.activate('dimo');
    expect(await store.brandLogo()).toMatchObject({
      mode: 'pet',
      petId: 'pixel-coder',
      pet: { id: 'pixel-coder', source: 'custom' },
    });

    // One-click restore deletes setting and returns default
    expect(await store.setBrandLogo({ mode: 'default' })).toEqual({ mode: 'default', pet: null });
    expect(settings.values.has(BRAND_LOGO_PET_KEY)).toBe(false);

    // Rejects invalid / missing pet targets
    await expect(store.setBrandLogo({ mode: 'pet', id: 'builtin' })).rejects.toThrow('请选择已导入的自定义形象');
    await expect(store.setBrandLogo({ mode: 'pet', id: 'does-not-exist' })).rejects.toThrow('没有找到这个形象');
    await expect(store.setBrandLogo({ mode: 'unknown' })).rejects.toThrow('侧栏 Logo 配置不合法');
  });

  it('auto-heals brand logo preference to official default when the pinned pet is removed, missing on disk, or corrupted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-'));
    dirs.push(root);
    const settings = new MemorySettings();
    const store = new CompanionPetStore(root, settings);
    await store.importZip(sampleZip('pixel-coder'));
    await store.importZip(sampleZip('dimo'));

    // Removing the pinned pet clears BRAND_LOGO_PET_KEY
    await store.setBrandLogo({ mode: 'pet', id: 'pixel-coder' });
    expect(await store.remove('pixel-coder')).toBe(true);
    expect(settings.values.has(BRAND_LOGO_PET_KEY)).toBe(false);
    expect(await store.brandLogo()).toEqual({ mode: 'default', pet: null });

    // Removing the pet folder externally also auto-heals on read
    await store.setBrandLogo({ mode: 'pet', id: 'dimo' });
    rmSync(join(root, 'dimo'), { recursive: true, force: true });
    expect(await store.brandLogo()).toEqual({ mode: 'default', pet: null });
    expect(settings.values.has(BRAND_LOGO_PET_KEY)).toBe(false);

    // Corrupted JSON auto-heals cleanly
    settings.setSetting(BRAND_LOGO_PET_KEY, '{bad-json');
    expect(await store.brandLogo()).toEqual({ mode: 'default', pet: null });
    expect(settings.values.has(BRAND_LOGO_PET_KEY)).toBe(false);
  });

  it('exposes brandLogo via assistant HTTP routes and invalidates cached state on activate/update/remove', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-pets-http-'));
    dirs.push(root);
    const repos = createRepositories(':memory:');
    const runtime = {
      onStatus: () => () => undefined,
      start: vi.fn(),
      sendPrompt: vi.fn(),
      cancel: vi.fn(),
      status: vi.fn(),
      listAgents: vi.fn(async () => [])
    } as never;
    const service = new AssistantService({ repos, runtime, databaseUrl: ':memory:', companionPetsRoot: root });
    const app = Fastify();
    app.addContentTypeParser('application/zip', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    registerAssistantRoutes(app, service);
    try {
      await service.importCompanionPet(sampleZip('pixel-coder'));
      await service.importCompanionPet(sampleZip('dimo'));

      // Initial state: official default
      const initialState = (await app.inject({ method: 'GET', url: '/api/assistant/state' })).json();
      expect(initialState.brandLogo).toEqual({ mode: 'default', pet: null });

      // Enable follow mode and activate pixel-coder -> /state immediately reflects pixel-coder
      const followRes = await app.inject({
        method: 'PUT',
        url: '/api/assistant/companion/pets/brand-logo',
        payload: { mode: 'follow' }
      });
      expect(followRes.statusCode).toBe(200);
      expect(followRes.json().brandLogo).toEqual({ mode: 'follow', pet: null });

      const actRes = await app.inject({
        method: 'PUT',
        url: '/api/assistant/companion/pets/active',
        payload: { id: 'pixel-coder' }
      });
      expect(actRes.statusCode).toBe(200);
      expect(actRes.json().brandLogo).toMatchObject({ mode: 'follow', pet: { id: 'pixel-coder' } });
      expect((await app.inject({ method: 'GET', url: '/api/assistant/state' })).json().brandLogo).toMatchObject({
        mode: 'follow',
        pet: { id: 'pixel-coder' }
      });

      // Pin dimo -> stays dimo independently, then deleting dimo resets to official default
      const pinRes = await app.inject({
        method: 'PUT',
        url: '/api/assistant/companion/pets/brand-logo',
        payload: { mode: 'pet', id: 'dimo' }
      });
      expect(pinRes.statusCode).toBe(200);
      expect(pinRes.json().brandLogo).toMatchObject({ mode: 'pet', petId: 'dimo', pet: { id: 'dimo' } });

      const delRes = await app.inject({ method: 'DELETE', url: '/api/assistant/companion/pets/dimo' });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json().brandLogo).toEqual({ mode: 'default', pet: null });
      expect((await app.inject({ method: 'GET', url: '/api/assistant/state' })).json().brandLogo).toEqual({
        mode: 'default',
        pet: null
      });
    } finally {
      await app.close();
      await service.close();
      repos.close();
    }
  });
});
