import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { useToast } from './Toast';

describe('useToast holder key isolation', () => {
  it('assigns distinct React keys to sibling useToast() holders so multiple toasts in one component never collide on antd message-holder', () => {
    const keys: Array<string | null> = [];
    function DualToastHost() {
      const a = useToast(1_800);
      const b = useToast(2_200);
      keys.push((a.toast as { key?: string | null })?.key ?? null);
      keys.push((b.toast as { key?: string | null })?.key ?? null);
      return createElement('div', null, a.toast, b.toast);
    }
    renderToStaticMarkup(createElement(DualToastHost));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });
});
