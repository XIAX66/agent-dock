import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SETTINGS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = dirname(SETTINGS_DIR);

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectTsxFiles(full, out);
    } else if (entry.endsWith('.tsx') && !entry.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

function extractJsxTags(source: string, tagName: string): Array<{ line: number; tag: string }> {
  const results: Array<{ line: number; tag: string }> = [];
  const needle = `<${tagName}`;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const idx = source.indexOf(needle, i);
    if (idx === -1) break;
    const after = idx + needle.length;
    if (after < n && ![' ', '\n', '\r', '\t', '/', '>'].includes(source[after]!)) {
      i = after;
      continue;
    }
    let j = after;
    let depth = 0;
    let inStr: string | null = null;
    while (j < n) {
      const ch = source[j]!;
      if (inStr) {
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inStr = ch;
        j += 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0) {
        const line = source.slice(0, idx).split('\n').length;
        results.push({ line, tag: source.slice(idx, j + 1) });
        j += 1;
        break;
      }
      j += 1;
    }
    i = j;
  }
  return results;
}

describe('Switch anti-squash, Segmented proportions & Sidebar Brand badge layout guards', () => {
  it('enforces global flex-shrink: 0 and locked pill dimensions for AntD Switch and role="switch" in index.css', () => {
    const css = readFileSync(join(SRC_ROOT, 'index.css'), 'utf8');
    expect(css).toMatch(/\.ant-switch,\s*\[role="switch"\]\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(css).toMatch(/\.ant-switch\.ant-switch-small\s*\{[^}]*min-width:\s*28px;[^}]*height:\s*16px;/s);
    expect(css).toMatch(/\.ant-segmented:not\(\.ant-segmented-block\)\s*\{\s*flex-shrink:\s*0;\s*\}/);
  });

  it('requires every AntD <Switch> across apps/web/src to explicitly declare shrink-0', () => {
    const violations: string[] = [];
    let totalSwitches = 0;
    for (const file of collectTsxFiles(SRC_ROOT)) {
      const source = readFileSync(file, 'utf8');
      for (const { line, tag } of extractJsxTags(source, 'Switch')) {
        totalSwitches += 1;
        if (!tag.includes('shrink-0')) {
          violations.push(`${relative(SRC_ROOT, file)}:${line}`);
        }
      }
    }
    expect(totalSwitches).toBeGreaterThan(50);
    expect(violations).toEqual([]);
  });

  it('requires every custom role="switch" button across apps/web/src to prevent flex compression', () => {
    const violations: string[] = [];
    for (const file of collectTsxFiles(SRC_ROOT)) {
      const source = readFileSync(file, 'utf8');
      for (const { line, tag } of extractJsxTags(source, 'button')) {
        if (!tag.includes('role="switch"')) continue;
        if (!tag.includes('shrink-0') && !tag.includes('ui-phone-switch')) {
          violations.push(`${relative(SRC_ROOT, file)}:${line}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('gives SendShortcutSegmented proportional columns and roomy wrappers so Ctrl+Enter never truncates on Pad', () => {
    const shortcutSource = readFileSync(join(SRC_ROOT, 'SendShortcutSegmented.tsx'), 'utf8');
    expect(shortcutSource).toContain('grid-cols-[minmax(0,4fr)_minmax(0,6fr)_minmax(0,5fr)]');
    expect(shortcutSource).not.toContain('grid-cols-3');
    expect(shortcutSource).toContain('shrink-0');

    const centerSource = readFileSync(join(SETTINGS_DIR, 'SettingsCenterDialog.tsx'), 'utf8');
    expect(centerSource).not.toContain('sm:w-[244px]');
    expect(centerSource).toContain('sm:w-[280px]');
  });

  it('keeps sidebar BrandLogo + instance badge spaced cleanly with inner truncate span and shrinkable width', () => {
    const appSource = readFileSync(join(SRC_ROOT, 'App.tsx'), 'utf8');
    const badgeStart = appSource.indexOf('data-testid="sidebar-instance-badge"');
    expect(badgeStart).toBeGreaterThan(-1);
    const badgeBlock = appSource.slice(badgeStart, badgeStart + 900);
    expect(badgeBlock).toContain('min-w-0');
    expect(badgeBlock).toContain('shrink');
    expect(badgeBlock).not.toContain('shrink-0');
    expect(badgeBlock).not.toContain('max-w-[84px]');
    expect(badgeBlock).toContain('<span className="min-w-0 truncate">{instanceBadge.label}</span>');
  });
});
