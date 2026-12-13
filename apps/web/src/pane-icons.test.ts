import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { paneTabIcon } from './PaneHost';

describe('paneTabIcon', () => {
  it('uses the kitten mark for side-chat tabs instead of the message icon', () => {
    const sideChat = renderToStaticMarkup(createElement('span', null, paneTabIcon('side-chat')));
    expect(sideChat).toContain('lucide-cat');
    expect(sideChat).not.toContain('lucide-messages-square');
  });

  it('keeps terminal, files, paper, and raw log icons unchanged', () => {
    expect(renderToStaticMarkup(createElement('span', null, paneTabIcon('terminal')))).toContain('lucide-terminal');
    expect(renderToStaticMarkup(createElement('span', null, paneTabIcon('files')))).toContain('lucide-folder');
    expect(renderToStaticMarkup(createElement('span', null, paneTabIcon('paper')))).toContain('lucide-book-open');
    expect(renderToStaticMarkup(createElement('span', null, paneTabIcon('raw')))).toContain('lucide-scroll-text');
  });
});
