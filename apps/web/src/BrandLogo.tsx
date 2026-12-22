import { useState } from 'react';
import type { AssistantCompanionPet } from './api';
import { Kitten } from './companion/Kitten';
import { useBrandLogoPet } from './companion/companion-pet';

/**
 * AgentDock 品牌图形：与官网（agent-dock-site）及 README 保持一致的像素风小猫图标 + 像素字标。
 * 字标按 html[data-theme="dark"] 自动切换亮/暗配色，两张图同步加载避免切换主题时闪烁。
 */
export function KittenMark({ size = 28, className = '' }: { size?: number; className?: string }) {
  return (
    <img
      src="/brand/kitten-mark.svg"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`ui-pixelated shrink-0 object-contain select-none ${className}`}
      style={{ width: size, height: size }}
    />
  );
}

export function BrandWordmark({ height = 14, className = '' }: { height?: number; className?: string }) {
  const width = Math.round((height * 234) / 32);
  return (
    <span
      className={`relative inline-block shrink-0 select-none ${className}`}
      style={{ height, width }}
      role="img"
      aria-label="AgentDock"
    >
      <img
        src="/brand/wordmark-light.svg"
        alt=""
        aria-hidden="true"
        draggable={false}
        className="ui-pixelated ui-wordmark-light absolute inset-0 h-full w-full object-contain"
        style={{ objectPosition: 'left center' }}
      />
      <img
        src="/brand/wordmark-dark.svg"
        alt=""
        aria-hidden="true"
        draggable={false}
        className="ui-pixelated ui-wordmark-dark absolute inset-0 h-full w-full object-contain"
        style={{ objectPosition: 'left center' }}
      />
    </span>
  );
}

export function BrandLogo({
  iconSize = 28,
  wordmarkHeight = 14,
  className = '',
  officialOnly = false,
  pet,
  animate = true,
}: {
  iconSize?: number;
  wordmarkHeight?: number;
  className?: string;
  /** 访问受限页、消息源控制台等对外/系统场景固定使用官方 KittenMark，不跟随个人自定义宠物。 */
  officialOnly?: boolean;
  /** 显式覆盖要展示的自定义形象（例如设置页实时预览）；未传时读取侧栏 Brand Logo 配置。 */
  pet?: AssistantCompanionPet | null;
  /** 自定义 Codex Pet 是否播放 idle 精灵帧动画（自动尊重 prefers-reduced-motion）。 */
  animate?: boolean;
}) {
  const storePet = useBrandLogoPet();
  const [failedSpriteUrl, setFailedSpriteUrl] = useState<string | null>(null);
  const candidate = officialOnly ? null : (pet !== undefined ? pet : storePet);
  const customPet = candidate?.source === 'custom' && candidate.spriteUrl && candidate.spriteUrl !== failedSpriteUrl
    ? candidate
    : null;

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-2.5 ${className}`}
      data-brand-mark={customPet ? 'custom-pet' : 'official'}
      data-brand-pet-id={customPet?.id}
    >
      {customPet
        ? <Kitten
            pet={customPet}
            variant="face"
            size={iconSize}
            mood="idle"
            interactive={false}
            animate={animate}
            className="ui-brand-pet-mark"
            onSpriteError={() => {
              if (customPet.spriteUrl) setFailedSpriteUrl(customPet.spriteUrl);
            }}
          />
        : <KittenMark size={iconSize}/>}
      <BrandWordmark height={wordmarkHeight}/>
    </span>
  );
}
