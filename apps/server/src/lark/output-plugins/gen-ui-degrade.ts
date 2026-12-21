import { degradeRichMarkdownForLark, type Locale } from '@agent-dock/agent-dock-shared';
import {
  degradeGenUiBlocksInMarkdown,
  degradeGenUiSourceToLark,
  degradeGenUiSurfaceToLark
} from '@agent-dock/agent-dock-shared/genui';

export {
  degradeGenUiBlocksInMarkdown,
  degradeGenUiSourceToLark,
  degradeGenUiSurfaceToLark
};

/**
 * 飞书端统一 Markdown 优雅降级管线：
 * 1) 先将 ```openui / ```a2ui / `<a2ui>` 生成式交互视图块编译为清晰可读的飞书 Markdown 摘要，
 *    绝不把裸 OpenUI / A2UI DSL 源码倾倒到飞书群聊；
 * 2) 再将 ```metrics / ```steps / ```svg / Callout / `==高亮==` / `<kbd>` 降级为飞书原生可读格式；
 * 3) 普通代码块与常规文本字节级保留，且严格满足幂等性 `f(f(x)) === f(x)`。
 */
export function degradeMarkdownForLark(markdown: string, locale: Locale = 'zh-CN'): string {
  if (!markdown) return markdown;
  const afterGenUi = degradeGenUiBlocksInMarkdown(markdown, locale);
  return degradeRichMarkdownForLark(afterGenUi, locale);
}
