import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CustomSelect } from './CustomSelect';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';

/**
 * 全仓零浏览器原生控件静态防回归守卫（Issue #153）。
 *
 * 强制约束 apps/web/src 全范围禁止使用浏览器/操作系统原生弹出与表单控件：
 * - 原生 `<select>` / `<datalist>`（含 createElement('select'|'datalist')）
 * - 原生日期 / 时间 / 颜色 / 滑块输入：`<input type="date|time|datetime-local|month|week|color|range">`
 * - 原生阻塞弹窗：`window.alert` / `window.confirm` / `window.prompt`（含 globalThis / self 及裸调用）
 *
 * 统一复用项目自定义组件（CustomSelect / CompactSelect / StewardSelect / ConfirmDialog）
 * 或 antd 组件（Select / DatePicker / TimePicker / ColorPicker / Slider / AutoComplete）。
 */
const sourceDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(sourceDir, '../../..');

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts'))
      && !entry.name.includes('.test.')
      && !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

/**
 * 剥离单行/块注释但保留换行结构，避免注释内提及 `<select>` 或 `type="datetime-local"` 时误报，
 * 同时保持准确行号定位。
 */
function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_match, prefix: string) => prefix);
}

function lineNumberAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

const FORBIDDEN_INPUT_TYPES = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'] as const;
// JSX 区分大小写：小写 <select / <datalist / <input 才是浏览器原生 HTML 控件，大写 <Select / <Input 是 antd 组件。
const FORBIDDEN_INPUT_TYPE_RE = new RegExp(
  `<input\\b[^>]*\\btype\\s*=\\s*(?:["'](${FORBIDDEN_INPUT_TYPES.join('|')})["']|\\{\\s*["'](${FORBIDDEN_INPUT_TYPES.join('|')})["']\\s*\\})`,
  'g'
);
const NATIVE_SELECT_TAG_RE = /<select(?:\s|>|\/)/g;
const NATIVE_DATALIST_TAG_RE = /<datalist(?:\s|>|\/)/g;
const CREATE_NATIVE_CONTROL_RE = /\bcreateElement\s*\(\s*["'](select|datalist)["']/gi;
const GLOBAL_NATIVE_DIALOG_RE = /\b(?:window|globalThis|self)\.(alert|confirm|prompt)\s*\(/g;
// 匹配非成员方法调用的独立 alert(...) / confirm(...) / prompt(...)，排除 `.confirm(`、方法声明 `confirm(` 与类型签名 `confirm():`
const BARE_NATIVE_DIALOG_RE = /(^|[;{}()=,\s!?:&|])(alert|confirm|prompt)\s*\(/gm;

describe('全仓零浏览器原生控件静态守卫', () => {
  const cleanedSources = collectSourceFiles(sourceDir).map(file => ({
    rel: relative(sourceDir, file),
    cleaned: stripCommentsPreserveLines(readFileSync(file, 'utf8'))
  }));

  it('apps/web/src 全范围零原生 <select> 与 <datalist>', () => {
    const offenders: string[] = [];
    for (const { rel, cleaned } of cleanedSources) {
      for (const m of cleaned.matchAll(NATIVE_SELECT_TAG_RE)) {
        offenders.push(`${rel}:${lineNumberAt(cleaned, m.index!)} (<select>)`);
      }
      for (const m of cleaned.matchAll(NATIVE_DATALIST_TAG_RE)) {
        offenders.push(`${rel}:${lineNumberAt(cleaned, m.index!)} (<datalist>)`);
      }
      for (const m of cleaned.matchAll(CREATE_NATIVE_CONTROL_RE)) {
        offenders.push(`${rel}:${lineNumberAt(cleaned, m.index!)} (createElement("${m[1]}"))`);
      }
    }
    expect(
      offenders,
      `禁止使用浏览器原生 <select>/<datalist>，请改用 CustomSelect / CompactSelect / antd Select / AutoComplete：${offenders.join(', ')}`
    ).toEqual([]);
  });

  it('apps/web/src 全范围零原生 date/time/datetime-local/month/week/color/range 输入控件', () => {
    const offenders: string[] = [];
    for (const { rel, cleaned } of cleanedSources) {
      for (const m of cleaned.matchAll(FORBIDDEN_INPUT_TYPE_RE)) {
        const typeName = m[1] ?? m[2] ?? 'unknown';
        offenders.push(`${rel}:${lineNumberAt(cleaned, m.index!)} (<input type="${typeName}">)`);
      }
    }
    expect(
      offenders,
      `禁止使用浏览器原生日期/时间/取色/滑块 <input>，请改用 antd DatePicker / TimePicker / ColorPicker / Slider：${offenders.join(', ')}`
    ).toEqual([]);
  });

  it('apps/web/src 全范围零 window.alert / window.confirm / window.prompt 原生阻塞弹窗', () => {
    const offenders: string[] = [];
    for (const { rel, cleaned } of cleanedSources) {
      for (const m of cleaned.matchAll(GLOBAL_NATIVE_DIALOG_RE)) {
        offenders.push(`${rel}:${lineNumberAt(cleaned, m.index!)} (${m[0].trim()})`);
      }
      for (const m of cleaned.matchAll(BARE_NATIVE_DIALOG_RE)) {
        const matchStart = m.index! + m[1]!.length;
        const lineStart = cleaned.lastIndexOf('\n', matchStart) + 1;
        const lineEnd = cleaned.indexOf('\n', matchStart);
        const lineText = cleaned.slice(lineStart, lineEnd === -1 ? cleaned.length : lineEnd);
        const beforeInLine = cleaned.slice(lineStart, matchStart).trimEnd();
        // 排除方法声明（async confirm() / confirm(): Promise / prompt(cards: ...)）
        if (/(?:^|\s)(?:async|public|private|protected|static|readonly)$/.test(beforeInLine)) continue;
        if (new RegExp(`^\\s*${m[2]}\\s*\\([^)]*\\)\\s*(?::|\\{)`).test(lineText)) continue;
        if (beforeInLine.endsWith('.')) continue;
        offenders.push(`${rel}:${lineNumberAt(cleaned, matchStart)} (${m[2]}())`);
      }
    }
    expect(
      offenders,
      `禁止使用原生阻塞弹窗 alert/confirm/prompt，请改用 ConfirmDialog 或项目内弹窗组件：${offenders.join(', ')}`
    ).toEqual([]);
  });

  it('仓库根目录 AGENTS.md 已声明禁止浏览器原生控件规范', () => {
    const agentsDoc = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8');
    expect(agentsDoc).toContain('禁止浏览器原生控件');
    expect(agentsDoc).toContain('<select>');
    expect(agentsDoc).toContain('native-controls-consistency.test.ts');
  });

  it('CustomSelect 在中英双语下无原生 <select> 渲染且 en-US 零中文泄漏', () => {
    const options = [
      { value: 'oc_1', label: '新加坡研发核心值守群（超长名称验证截断与搜索过滤）', sublabel: 'oc_1' },
      { value: 'oc_2', label: 'Production Alert On-Call', sublabel: 'oc_2' }
    ];
    const render = (locale: 'zh-CN' | 'en-US', value: string) => renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(CustomSelect, {
            testId: 'demo-select',
            ariaLabel: locale === 'en-US' ? 'Target Group' : '目标群聊',
            placeholder: locale === 'en-US' ? 'Select group' : '请选择群聊',
            searchable: true,
            value,
            options,
            onChange: () => undefined
          })
        )
      )
    );

    const zhHtml = render('zh-CN', 'oc_1');
    expect(zhHtml).toContain('role="combobox"');
    expect(zhHtml).toContain('data-testid="demo-select"');
    expect(zhHtml).toContain('新加坡研发核心值守群');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = render('en-US', '');
    expect(enHtml).toContain('role="combobox"');
    expect(enHtml).toContain('Select group');
    expect(enHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(/[\u4e00-\u9fff]/.test(enHtml), `CustomSelect en-US leaked CJK: ${enHtml}`).toBe(false);
  });
});
