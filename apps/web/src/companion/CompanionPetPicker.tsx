import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import { Check, LoaderCircle, RotateCcw, Sparkles, Trash2, Upload } from 'lucide-react';
import { api, type AssistantBrandLogoMode, type AssistantBrandLogoPet, type AssistantCompanionPet, type AssistantState } from '../api';
import { BrandLogo } from '../BrandLogo';
import { HoverTooltip } from '../HoverTooltip';
import { Kitten } from './Kitten';
import { BUILTIN_COMPANION_PET, DEFAULT_BRAND_LOGO_PET, normalizeBrandLogoPet, useCompanionPetStore } from './companion-pet';
import { useCompanionStore } from './companion-store';
import { useBi } from '../i18n';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const MAX_ZIP_BYTES = 24 * 1024 * 1024;

/**
 * 主会话形象与侧栏品牌 Logo 设置：内置小猫 + 从 codexpets.net 下载的 Codex Pets ZIP 包。
 * 导入后素材落在 ~/.agentdock/companion-pets/<id>/，DB 只存选中的 id 与侧栏 Logo 偏好；
 * 预览卡片和欢迎页/标题栏/侧栏共用 Kitten，选中后所有位置立即一致。
 */
export function CompanionPetPicker({
  activeFallback,
  brandLogoFallback,
}: {
  activeFallback?: AssistantCompanionPet | null;
  brandLogoFallback?: AssistantBrandLogoPet | null;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState<string>();
  const [hoveredPetId, setHoveredPetId] = useState<string>();
  const [brokenPreviews, setBrokenPreviews] = useState<Record<string, boolean>>({});

  const petsQuery = useQuery({
    queryKey: ['companion-pets'],
    queryFn: api.assistantCompanionPets,
    staleTime: 10_000
  });
  const active = petsQuery.data?.active ?? activeFallback ?? BUILTIN_COMPANION_PET;
  const pets = petsQuery.data?.pets ?? [BUILTIN_COMPANION_PET];
  const brandLogo = normalizeBrandLogoPet(petsQuery.data?.brandLogo ?? brandLogoFallback ?? DEFAULT_BRAND_LOGO_PET);

  const syncStores = (nextActive?: AssistantCompanionPet | null, nextBrandLogo?: AssistantBrandLogoPet | null, nextPets?: AssistantCompanionPet[]) => {
    const store = useCompanionPetStore.getState();
    if (nextActive !== undefined) store.setActive(nextActive);
    if (nextBrandLogo !== undefined) store.setBrandLogo(nextBrandLogo);
    if (nextActive && nextPets) {
      qc.setQueryData<{ active: AssistantCompanionPet; pets: AssistantCompanionPet[]; brandLogo?: AssistantBrandLogoPet | null }>(
        ['companion-pets'],
        prev => ({
          active: nextActive,
          pets: nextPets,
          brandLogo: nextBrandLogo !== undefined ? nextBrandLogo : prev?.brandLogo,
        })
      );
    }
    qc.setQueryData<AssistantState>(['assistant-state'], prev => (prev
      ? {
          ...prev,
          ...(nextActive !== undefined ? { pet: nextActive } : {}),
          ...(nextBrandLogo !== undefined ? { brandLogo: nextBrandLogo } : {}),
        }
      : prev));
  };

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['companion-pets'] });
    void qc.invalidateQueries({ queryKey: ['assistant-state'] });
  };
  const fail = (value: unknown) => { setNotice(undefined); setError(errorText(value)); };

  const activate = useMutation({
    mutationFn: (id: string | null) => api.assistantActivateCompanionPet(id),
    onSuccess: result => {
      setError(undefined);
      setNotice(result.active.source === 'builtin'
        ? L('已恢复内置小猫。', 'Restored the built-in kitten.')
        : L(`已换成「${result.active.name}」。`, `Now using "${result.active.name}".`));
      syncStores(result.active, result.brandLogo, result.pets);
      refresh();
      useCompanionStore.getState().celebrate();
    },
    onError: fail
  });

  // 导入即应用：用户选完 ZIP 就能在欢迎页/标题栏/侧栏同时看到新形象。
  const importPet = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > MAX_ZIP_BYTES) throw new Error(L('宠物包过大（最大 24MB）。', 'Pet package is too large (max 24MB).'));
      const imported = await api.assistantImportCompanionPet(file);
      const applied = await api.assistantActivateCompanionPet(imported.pet.id);
      return { ...imported, active: applied.active, pets: applied.pets, brandLogo: applied.brandLogo };
    },
    onSuccess: result => {
      setError(undefined);
      setNotice([
        L(`已导入并换成「${result.pet.name}」。`, `Imported and switched to "${result.pet.name}".`),
        ...result.warnings
      ].join(' '));
      syncStores(result.active, result.brandLogo, result.pets);
      refresh();
      useCompanionStore.getState().celebrate();
    },
    onError: fail
  });

  const setBrandLogo = useMutation({
    mutationFn: (body: { mode?: AssistantBrandLogoMode; id?: string | null }) => api.assistantSetBrandLogoPet(body),
    onSuccess: result => {
      setError(undefined);
      const next = normalizeBrandLogoPet(result.brandLogo);
      if (next.mode === 'default') {
        setNotice(L('侧栏左上角已恢复官方小猫 Logo。', 'Restored the official kitten sidebar logo.'));
      } else if (next.mode === 'follow') {
        setNotice(next.pet
          ? L(`侧栏左上角 Logo 已跟随当前形象「${next.pet.name}」。`, `Sidebar logo now follows "${next.pet.name}".`)
          : L('已开启侧栏 Logo 跟随当前形象；启用 Codex Pet 后会自动替换。', 'Sidebar logo will follow your active pet once a Codex Pet is enabled.'));
      } else if (next.pet) {
        setNotice(L(`已将「${next.pet.name}」设为侧栏左上角 Logo。`, `Now using "${next.pet.name}" as the sidebar logo.`));
      }
      syncStores(result.active, next, result.pets);
      refresh();
    },
    onError: fail
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.assistantRemoveCompanionPet(id),
    onSuccess: result => {
      setConfirmRemove(undefined);
      setError(undefined);
      setNotice(L('已删除这个形象；如果它正在使用，已自动回到默认外观。', 'Removed the pet; any active companion or sidebar logo using it has returned to default.'));
      syncStores(result.active, result.brandLogo, result.pets);
      refresh();
      if (result.active.id !== active.id) void qc.invalidateQueries({ queryKey: ['assistant-state'] });
    },
    onError: error => { setConfirmRemove(undefined); fail(error); }
  });

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    setNotice(undefined);
    setError(undefined);
    importPet.mutate(file);
  };

  const brandLogoDescription = brandLogo.mode === 'follow'
    ? (brandLogo.pet
      ? L(`正跟随当前形象「${brandLogo.pet.name}」；切换或恢复内置小猫时自动同步。`, `Following active pet "${brandLogo.pet.name}"; updates automatically when switched or restored.`)
      : L('已开启跟随当前形象；当前使用内置小猫，暂显示官方标识，启用 Codex Pet 后自动替换。', 'Following active pet; showing the official mark while built-in kitten is active.'))
    : brandLogo.mode === 'pet' && brandLogo.pet
      ? L(`已指定「${brandLogo.pet.name}」作为侧栏左上角图标，保留 AGENTDOCK 字标与回主页操作。`, `Using "${brandLogo.pet.name}" for the top-left sidebar mark while keeping the AGENTDOCK wordmark.`)
      : L('默认使用官方小猫标识；可开启跟随当前形象，或在上方卡片将任意已导入 Codex Pet 设为侧栏 Logo。', 'Uses the official kitten mark by default. Follow your active pet or pin any imported Codex Pet above.');

  return <section aria-label={L('主会话形象', 'Companion Appearance')} className="border-b border-zinc-100 px-4 py-3.5 sm:px-5">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="text-[13px] font-semibold text-zinc-900">{L('形象', 'Appearance')}</h3>
      <span className="rounded-full bg-zinc-100 px-1.5 text-[10.5px] font-medium leading-[17px] text-zinc-500">Codex Pets</span>
      <span className="min-w-0 truncate text-[12px] text-zinc-500">
        {active.source === 'custom' ? active.name : L('内置小猫（默认）', 'Built-in kitten (default)')}
      </span>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <input
          ref={input}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={event => { pickFile(event.target.files?.[0]); event.target.value = ''; }}
        />
        <button
          type="button"
          disabled={importPet.isPending}
          onClick={() => input.current?.click()}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-zinc-200 px-3 text-[12.5px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-8 sm:px-2.5 sm:text-[12px]"
        >
          {importPet.isPending ? <LoaderCircle size={13} className="animate-spin"/> : <Upload size={13}/>}
          {importPet.isPending ? L('导入中…', 'Importing…') : L('导入 Codex Pets 包', 'Import Codex Pets ZIP')}
        </button>
        {active.source === 'custom' && <button
          type="button"
          disabled={activate.isPending}
          onClick={() => activate.mutate(null)}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg px-3 text-[12.5px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 sm:h-8 sm:px-2.5 sm:text-[12px]"
        >
          <RotateCcw size={13}/>{L('恢复内置小猫', 'Restore Built-in')}
        </button>}
      </div>
    </div>
    <p className="mt-1 text-[11.5px] leading-5 text-zinc-400">
      {L('从 codexpets.net 下载 ZIP 直接导入；会校验 pet.json、8×9 精灵图与 validation.json，失败会给出原因。', 'Import a ZIP from codexpets.net; pet.json, the 8×9 atlas, and validation.json are checked with a clear error on failure.')}
    </p>

    <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
      {pets.map(pet => {
        const selected = pet.id === active.id;
        const hovered = hoveredPetId === pet.id;
        const playPreview = selected || hovered;
        const showStaticPreview = pet.source === 'custom' && Boolean(pet.previewUrl) && !brokenPreviews[pet.id] && !playPreview;
        const isPinnedLogo = pet.source === 'custom' && brandLogo.mode === 'pet' && brandLogo.petId === pet.id;
        const isFollowedLogo = pet.source === 'custom' && brandLogo.mode === 'follow' && brandLogo.pet?.id === pet.id;
        return <div
          key={pet.id}
          onMouseEnter={() => setHoveredPetId(pet.id)}
          onMouseLeave={() => setHoveredPetId(current => current === pet.id ? undefined : current)}
          className={`group/pet relative flex flex-col overflow-hidden rounded-xl border ${selected ? 'border-zinc-900 bg-zinc-50' : 'border-zinc-200 bg-white hover:border-zinc-300'}`}
        >
          <button
            type="button"
            disabled={activate.isPending || selected}
            onClick={() => activate.mutate(pet.id === 'builtin' ? null : pet.id)}
            onFocus={() => setHoveredPetId(pet.id)}
            onBlur={() => setHoveredPetId(current => current === pet.id ? undefined : current)}
            aria-pressed={selected}
            className="flex w-full flex-1 items-center gap-2 px-2 py-2 text-left disabled:cursor-default"
          >
            <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-lg bg-white ring-1 ring-zinc-200/80">
              {showStaticPreview
                ? <img
                    src={pet.previewUrl}
                    alt=""
                    draggable={false}
                    decoding="async"
                    className="h-9 w-9 object-contain"
                    onError={() => setBrokenPreviews(prev => prev[pet.id] ? prev : { ...prev, [pet.id]: true })}
                  />
                : <Kitten pet={pet} variant="face" size={36} mood="idle" interactive={false} animate={playPreview}/>}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span className="truncate text-[12.5px] font-medium text-zinc-800">{pet.source === 'builtin' ? L('内置小猫', 'Built-in kitten') : pet.name}</span>
                {selected && <Check size={12} className="shrink-0 text-emerald-600"/>}
              </span>
              <span className="block truncate text-[10.5px] text-zinc-400">{pet.source === 'builtin' ? L('默认形象', 'Default') : L('Codex Pets', 'Codex Pets')}</span>
            </span>
          </button>
          {pet.source === 'custom' && <div className="border-t border-zinc-100 px-1.5 py-1">
            <HoverTooltip content={isPinnedLogo
              ? L('点击恢复官方小猫侧栏 Logo', 'Click to restore the official sidebar logo')
              : L('仅替换侧栏左上角品牌图标，保留 AGENTDOCK 字标', 'Use this pet for the top-left sidebar logo while keeping the AGENTDOCK wordmark')}
            >
              <button
                type="button"
                data-testid={`pet-brand-logo-btn-${pet.id}`}
                aria-pressed={isPinnedLogo || isFollowedLogo}
                disabled={setBrandLogo.isPending}
                onClick={() => setBrandLogo.mutate(isPinnedLogo ? { mode: 'default' } : { mode: 'pet', id: pet.id })}
                className={`flex min-h-[34px] w-full items-center justify-center gap-1 rounded-lg px-2 text-[11.5px] transition-colors disabled:opacity-40 sm:min-h-[26px] sm:text-[11px] ${
                  isPinnedLogo
                    ? 'bg-zinc-900 font-medium text-white hover:bg-zinc-700'
                    : isFollowedLogo
                      ? 'bg-zinc-100 font-medium text-zinc-800 hover:bg-zinc-200/80'
                      : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                <Sparkles size={11} className="shrink-0"/>
                <span className="truncate">
                  {isPinnedLogo
                    ? L('已设为侧栏 Logo', 'Sidebar Logo')
                    : isFollowedLogo
                      ? L('固定为侧栏 Logo', 'Pin as Logo')
                      : L('设为侧栏 Logo', 'Use as Logo')}
                </span>
              </button>
            </HoverTooltip>
          </div>}
          {pet.source === 'custom' && <HoverTooltip content={L('删除这个形象', 'Remove this pet')}>
            <button
              type="button"
              aria-label={L(`删除${pet.name}`, `Remove ${pet.name}`)}
              disabled={remove.isPending}
              onClick={() => {
                if (confirmRemove === pet.id) remove.mutate(pet.id);
                else { setConfirmRemove(pet.id); window.setTimeout(() => setConfirmRemove(current => current === pet.id ? undefined : current), 4_000); }
              }}
              className={`absolute right-1 top-1 grid h-8 min-w-[32px] place-items-center rounded-md px-2 text-[11px] sm:h-6 sm:min-w-0 sm:px-1.5 sm:text-[10.5px] ${confirmRemove === pet.id ? 'bg-red-50 text-red-700' : 'text-zinc-400 opacity-0 hover:bg-zinc-100 hover:text-zinc-700 focus-visible:opacity-100 group-focus-within/pet:opacity-100 group-hover/pet:opacity-100 max-sm:opacity-100'}`}
            >
              {confirmRemove === pet.id ? L('确认删除', 'Confirm') : <Trash2 size={12}/>}
            </button>
          </HoverTooltip>}
        </div>;
      })}
    </div>

    <div
      data-settings-field="brand-logo-pet"
      data-testid="brand-logo-pet-card"
      className="mt-3 scroll-mt-4 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[12.5px] font-medium text-zinc-900">{L('侧栏左上角 Logo', 'Sidebar Brand Logo')}</span>
          <span
            data-testid="brand-logo-live-preview"
            className="inline-flex items-center rounded-lg border border-zinc-200 bg-rail px-2.5 py-1"
          >
            <BrandLogo iconSize={22} wordmarkHeight={11} pet={brandLogo.pet}/>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[12px] text-zinc-600">{L('跟随当前形象', 'Follow active pet')}</span>
            <Switch
              className="shrink-0"
              size="small"
              data-testid="brand-logo-follow-switch"
              aria-label={L('侧栏 Logo 跟随当前形象', 'Follow active pet for sidebar logo')}
              checked={brandLogo.mode === 'follow'}
              loading={setBrandLogo.isPending}
              onChange={checked => setBrandLogo.mutate({ mode: checked ? 'follow' : 'default' })}
            />
          </div>
          {brandLogo.mode !== 'default' && <button
            type="button"
            data-testid="brand-logo-restore-btn"
            disabled={setBrandLogo.isPending}
            onClick={() => setBrandLogo.mutate({ mode: 'default' })}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 sm:h-7 sm:px-2 sm:text-[11.5px]"
          >
            <RotateCcw size={12}/>{L('恢复默认 Logo', 'Restore Default')}
          </button>}
        </div>
      </div>
      <p className="mt-1.5 text-[11.5px] leading-5 text-zinc-500">
        {brandLogoDescription}
      </p>
    </div>

    {notice && <p role="status" className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1.5 text-[11.5px] leading-5 text-emerald-800">{notice}</p>}
    {error && <p role="alert" className="mt-2 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-[11.5px] leading-5 text-red-700">{error}</p>}
  </section>;
}
