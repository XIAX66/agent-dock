import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, LoaderCircle, RotateCcw, Trash2, Upload } from 'lucide-react';
import { api, type AssistantCompanionPet } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import { Kitten } from './Kitten';
import { BUILTIN_COMPANION_PET } from './companion-pet';
import { useCompanionStore } from './companion-store';
import { useBi } from '../i18n';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const MAX_ZIP_BYTES = 24 * 1024 * 1024;

/**
 * 主会话形象设置：内置小猫 + 从 codexpets.net 下载的 Codex Pets ZIP 包。
 * 导入后素材落在 ~/.agentdock/companion-pets/<id>/，DB 只存选中的 id；
 * 预览卡片和欢迎页/标题栏/侧栏共用 Kitten，选中后所有位置立即一致。
 */
export function CompanionPetPicker({ activeFallback }: { activeFallback?: AssistantCompanionPet | null }) {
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
      return { ...imported, active: applied.active };
    },
    onSuccess: result => {
      setError(undefined);
      setNotice([
        L(`已导入并换成「${result.pet.name}」。`, `Imported and switched to "${result.pet.name}".`),
        ...result.warnings
      ].join(' '));
      refresh();
      useCompanionStore.getState().celebrate();
    },
    onError: fail
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.assistantRemoveCompanionPet(id),
    onSuccess: result => {
      setConfirmRemove(undefined);
      setError(undefined);
      setNotice(L('已删除这个形象；如果它正在使用，已自动回到内置小猫。', 'Removed the pet; if it was active, the built-in kitten is back.'));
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
        return <div
          key={pet.id}
          onMouseEnter={() => setHoveredPetId(pet.id)}
          onMouseLeave={() => setHoveredPetId(current => current === pet.id ? undefined : current)}
          className={`group/pet relative overflow-hidden rounded-xl border ${selected ? 'border-zinc-900 bg-zinc-50' : 'border-zinc-200 bg-white hover:border-zinc-300'}`}
        >
          <button
            type="button"
            disabled={activate.isPending || selected}
            onClick={() => activate.mutate(pet.id === 'builtin' ? null : pet.id)}
            onFocus={() => setHoveredPetId(pet.id)}
            onBlur={() => setHoveredPetId(current => current === pet.id ? undefined : current)}
            aria-pressed={selected}
            className="flex w-full items-center gap-2 px-2 py-2 text-left disabled:cursor-default"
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

    {notice && <p role="status" className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1.5 text-[11.5px] leading-5 text-emerald-800">{notice}</p>}
    {error && <p role="alert" className="mt-2 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-[11.5px] leading-5 text-red-700">{error}</p>}
  </section>;
}
