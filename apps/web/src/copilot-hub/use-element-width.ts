import { useEffect, useState, type RefObject } from 'react';

/** 监听元素宽度（ResizeObserver），用于在停靠 / 浮层 / 底部 Sheet 三种面板形态间切换。 */
export function useElementWidth(ref: RefObject<HTMLElement | null>, fallback = 1280): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width || fallback);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width;
      if (next) setWidth(Math.round(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, fallback]);
  return width;
}

/** 视口是否为窄屏（<768px）：窄屏下面板统一退化为底部 Sheet。 */
export function useNarrowViewport(): boolean {
  const query = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(query).matches));
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

export function panelModeFor(width: number, narrow: boolean, dockAt = 960): 'docked' | 'overlay' | 'sheet' {
  if (narrow) return 'sheet';
  return width >= dockAt ? 'docked' : 'overlay';
}
