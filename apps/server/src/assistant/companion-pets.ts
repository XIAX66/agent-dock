import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { BrandLogoPetConfig, CompanionPet } from './types.js';
import { CodexPetPackageError, parseCodexPetPackage, type CodexPetPackage } from './codex-pet-package.js';

export const ACTIVE_COMPANION_PET_KEY = 'assistant.companion.pet';
export const BRAND_LOGO_PET_KEY = 'assistant.companion.brand_logo_pet';
export const BUILTIN_COMPANION_PET_ID = 'builtin';

export type CompanionSettingStore = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  deleteSetting(key: string): void;
};

type PetMeta = {
  id: string;
  name: string;
  description?: string;
  importedAt: string;
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  frameCounts: number[];
  originalFilename?: string;
  hasPreview?: boolean;
  spritesheetFile?: string;
  spritesheetMime?: string;
  previewFile?: string;
  previewMime?: string;
};

export const BUILTIN_COMPANION_PET: CompanionPet = {
  id: BUILTIN_COMPANION_PET_ID,
  name: '内置小猫',
  source: 'builtin',
  columns: 8,
  rows: 9,
  frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6],
};

export const DEFAULT_BRAND_LOGO_PET: BrandLogoPetConfig = {
  mode: 'default',
  pet: null,
};

export type CompanionPetImport = {
  pet: CompanionPet;
  warnings: string[];
};

const toPet = (meta: PetMeta): CompanionPet => {
  const version = encodeURIComponent(meta.importedAt);
  return {
    id: meta.id,
    name: meta.name,
    source: 'custom',
    ...(meta.description ? { description: meta.description } : {}),
    spriteUrl: `/api/assistant/companion/pets/${encodeURIComponent(meta.id)}/spritesheet?v=${version}`,
    ...(meta.hasPreview ? { previewUrl: `/api/assistant/companion/pets/${encodeURIComponent(meta.id)}/preview?v=${version}` } : {}),
    columns: meta.columns,
    rows: meta.rows,
    ...(Number.isFinite(meta.cellWidth) && meta.cellWidth > 0 ? { cellWidth: meta.cellWidth } : {}),
    ...(Number.isFinite(meta.cellHeight) && meta.cellHeight > 0 ? { cellHeight: meta.cellHeight } : {}),
    frameCounts: meta.frameCounts,
    importedAt: meta.importedAt,
  };
};

type StoredMeta = PetMeta;

/**
 * 自定义形象存本地目录，DB 只存一个 active id：
 *   ~/.agentdock/companion-pets/<id>/{pet.json,spritesheet.png,preview.png,meta.json}
 * 不把几 MB 的 PNG 塞进 assistant_settings，避免数据库膨胀和轮询变大。
 */
export class CompanionPetStore {
  constructor(private readonly root = join(homedir(), '.agentdock', 'companion-pets'), private readonly settings: CompanionSettingStore) {}

  private dir(id: string) {
    if (!/^[a-z0-9._-]{1,64}$/.test(id) || id === 'builtin' || id === '.' || id === '..') throw new CodexPetPackageError('形象 id 不合法');
    return join(this.root, id);
  }

  private async readMeta(id: string): Promise<StoredMeta | undefined> {
    try {
      const raw = await readFile(join(this.dir(id), 'meta.json'), 'utf8');
      const parsed = JSON.parse(raw) as StoredMeta;
      if (!parsed || parsed.id !== id || typeof parsed.name !== 'string') return undefined;
      return parsed;
    } catch { return undefined; }
  }

  async list(): Promise<CompanionPet[]> {
    let names: string[];
    try { names = await readdir(this.root); }
    catch { return []; }
    const pets: CompanionPet[] = [];
    for (const id of names) {
      if (id.startsWith('.')) continue;
      const meta = await this.readMeta(id);
      if (meta) pets.push(toPet(meta));
    }
    pets.sort((a, b) => (b.importedAt ?? '').localeCompare(a.importedAt ?? '') || a.name.localeCompare(b.name));
    return pets;
  }

  async active(): Promise<CompanionPet> {
    const raw = this.settings.getSetting(ACTIVE_COMPANION_PET_KEY);
    if (!raw) return BUILTIN_COMPANION_PET;
    let id: string | undefined;
    try {
      const parsed = JSON.parse(raw) as { id?: string };
      id = typeof parsed.id === 'string' ? parsed.id : undefined;
    } catch { id = undefined; }
    if (!id || id === BUILTIN_COMPANION_PET_ID) return BUILTIN_COMPANION_PET;
    const meta = await this.readMeta(id).catch(() => undefined);
    if (!meta) {
      // 目录被手动删掉或数据损坏：回到内置小猫，避免界面破图。
      this.settings.deleteSetting(ACTIVE_COMPANION_PET_KEY);
      return BUILTIN_COMPANION_PET;
    }
    return toPet(meta);
  }

  /**
   * 侧栏左上角品牌 Logo 配置。默认使用官方 KittenMark；
   * - mode='follow'：跟随当前激活的自定义 Codex Pet（若当前是内置小猫则回退官方 KittenMark）；
   * - mode='pet'：固定使用某只已导入的自定义 Codex Pet（素材丢失时自动清理并回退官方 KittenMark）。
   */
  async brandLogo(activePet?: CompanionPet): Promise<BrandLogoPetConfig> {
    const raw = this.settings.getSetting(BRAND_LOGO_PET_KEY);
    if (!raw) return DEFAULT_BRAND_LOGO_PET;
    let parsed: { mode?: unknown; id?: unknown };
    try {
      parsed = JSON.parse(raw) as { mode?: unknown; id?: unknown };
    } catch {
      this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
      return DEFAULT_BRAND_LOGO_PET;
    }
    if (!parsed || typeof parsed !== 'object') {
      this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
      return DEFAULT_BRAND_LOGO_PET;
    }
    if (parsed.mode === 'follow') {
      const active = activePet ?? await this.active();
      return {
        mode: 'follow',
        pet: active.source === 'custom' && active.spriteUrl ? active : null,
      };
    }
    if (parsed.mode === 'pet') {
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
      if (!id || id === BUILTIN_COMPANION_PET_ID) {
        this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
        return DEFAULT_BRAND_LOGO_PET;
      }
      const meta = await this.readMeta(id).catch(() => undefined);
      if (!meta) {
        // 指定宠物目录被删掉或损坏：自动清理偏好，平滑回退官方 KittenMark。
        this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
        return DEFAULT_BRAND_LOGO_PET;
      }
      return {
        mode: 'pet',
        petId: id,
        pet: toPet(meta),
      };
    }
    return DEFAULT_BRAND_LOGO_PET;
  }

  async setBrandLogo(input?: { mode?: string | null; id?: string | null }): Promise<BrandLogoPetConfig> {
    const rawMode = typeof input?.mode === 'string' ? input.mode.trim() : undefined;
    const rawId = typeof input?.id === 'string' ? input.id.trim() : undefined;

    if (rawMode === 'default' || (!rawMode && (!rawId || rawId === BUILTIN_COMPANION_PET_ID))) {
      this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
      return DEFAULT_BRAND_LOGO_PET;
    }
    if (rawMode === 'follow' || (!rawMode && rawId === 'active')) {
      this.settings.setSetting(BRAND_LOGO_PET_KEY, JSON.stringify({ mode: 'follow' }));
      return this.brandLogo();
    }
    if (rawMode === 'pet' || (!rawMode && rawId)) {
      if (!rawId || rawId === BUILTIN_COMPANION_PET_ID) {
        throw new CodexPetPackageError('请选择已导入的自定义形象');
      }
      const meta = await this.readMeta(rawId);
      if (!meta) throw new CodexPetPackageError('没有找到这个形象');
      this.settings.setSetting(BRAND_LOGO_PET_KEY, JSON.stringify({ mode: 'pet', id: rawId }));
      return {
        mode: 'pet',
        petId: rawId,
        pet: toPet(meta),
      };
    }
    throw new CodexPetPackageError('侧栏 Logo 配置不合法');
  }

  async importZip(buffer: Buffer, originalFilename?: string): Promise<CompanionPetImport> {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new CodexPetPackageError('上传内容为空');
    const parsed = parseCodexPetPackage(buffer);
    const id = parsed.id;
    const directory = this.dir(id);
    await mkdir(this.root, { recursive: true });
    // 同 id 重新导入时先写到临时目录，再原子替换，避免半包状态被界面读到。
    const temp = join(this.root, `.tmp-${id}-${randomBytes(4).toString('hex')}`);
    await mkdir(temp, { recursive: true });
    try {
      const importedAt = new Date().toISOString();
      const spritesheetFile = `spritesheet.${parsed.spritesheetFormat}`;
      const spritesheetMime = parsed.spritesheetFormat === 'webp' ? 'image/webp' : 'image/png';
      await writeFile(join(temp, spritesheetFile), parsed.spritesheet);
      let previewFile: string | undefined;
      let previewMime: string | undefined;
      if (parsed.preview && parsed.previewFormat) {
        previewFile = `preview.${parsed.previewFormat}`;
        previewMime = parsed.previewFormat === 'webp' ? 'image/webp' : 'image/png';
        await writeFile(join(temp, previewFile), parsed.preview);
      }
      const meta: StoredMeta = {
        id,
        name: parsed.name,
        ...(parsed.description ? { description: parsed.description } : {}),
        importedAt,
        columns: parsed.columns,
        rows: parsed.rows,
        cellWidth: parsed.cellWidth,
        cellHeight: parsed.cellHeight,
        frameCounts: parsed.frameCounts,
        spritesheetFile,
        spritesheetMime,
        ...(previewFile ? { previewFile, previewMime } : {}),
        ...(parsed.preview ? { hasPreview: true } : {}),
        ...(originalFilename ? { originalFilename: originalFilename.slice(0, 200) } : {}),
      };
      await writeFile(join(temp, 'meta.json'), JSON.stringify(meta, null, 2));
      await writeFile(join(temp, 'pet.json'), JSON.stringify({ id: parsed.id, displayName: parsed.name, ...(parsed.description ? { description: parsed.description } : {}), spritesheetPath: spritesheetFile }, null, 2));
      await rm(directory, { recursive: true, force: true });
      await rename(temp, directory);
      return { pet: toPet(meta), warnings: parsed.warnings };
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async activate(id?: string | null): Promise<CompanionPet> {
    if (!id || id === BUILTIN_COMPANION_PET_ID) {
      this.settings.deleteSetting(ACTIVE_COMPANION_PET_KEY);
      return BUILTIN_COMPANION_PET;
    }
    const meta = await this.readMeta(id);
    if (!meta) throw new CodexPetPackageError('没有找到这个形象');
    this.settings.setSetting(ACTIVE_COMPANION_PET_KEY, JSON.stringify({ id }));
    return toPet(meta);
  }

  async remove(id: string): Promise<boolean> {
    if (id === BUILTIN_COMPANION_PET_ID) return false;
    const exists = Boolean(await this.readMeta(id));
    await rm(this.dir(id), { recursive: true, force: true });
    const active = this.settings.getSetting(ACTIVE_COMPANION_PET_KEY);
    if (active) {
      try {
        const parsed = JSON.parse(active) as { id?: string };
        if (parsed.id === id) this.settings.deleteSetting(ACTIVE_COMPANION_PET_KEY);
      } catch { this.settings.deleteSetting(ACTIVE_COMPANION_PET_KEY); }
    }
    const brandLogo = this.settings.getSetting(BRAND_LOGO_PET_KEY);
    if (brandLogo) {
      try {
        const parsed = JSON.parse(brandLogo) as { mode?: string; id?: string };
        if (parsed.mode === 'pet' && parsed.id === id) this.settings.deleteSetting(BRAND_LOGO_PET_KEY);
      } catch { this.settings.deleteSetting(BRAND_LOGO_PET_KEY); }
    }
    return exists;
  }

  async asset(id: string, kind: 'spritesheet' | 'preview'): Promise<{ data: Buffer; mime: string } | undefined> {
    const meta = await this.readMeta(id);
    if (!meta) return undefined;
    if (kind === 'preview' && !meta.hasPreview) return undefined;
    const file = kind === 'preview' ? meta.previewFile ?? 'preview.png' : meta.spritesheetFile ?? 'spritesheet.png';
    const mime = kind === 'preview' ? meta.previewMime ?? 'image/png' : meta.spritesheetMime ?? 'image/png';
    try {
      return { data: await readFile(join(this.dir(id), file)), mime };
    } catch { return undefined; }
  }
}

export { parseCodexPetPackage, CodexPetPackageError };
