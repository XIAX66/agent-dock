import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../i18n';
import { InlineFieldError, RequiredMark, SettingsDirtyBar } from './SettingsPrimitives';
import { focusInvalidFieldNow, resolveInvalidFieldElement } from './form-validation';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '..');
const repoRoot = resolve(here, '../../../..');

function readWebSrc(relPath: string): string {
  return readFileSync(resolve(webSrcDir, relPath), 'utf8');
}

describe('form-validation helper & primitives', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves data-validation-field, scrolls smoothly, flashes red ring, and focuses nested input', () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    const focus = vi.fn();
    const attrs = new Map<string, string>();
    const input = {
      matches: () => true,
      focus
    } as unknown as HTMLElement;
    const container = {
      matches: () => false,
      querySelector: () => input,
      scrollIntoView,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      offsetWidth: 100
    } as unknown as HTMLElement;
    const fakeRoot = {
      querySelector: (selector: string) => (selector === '[data-validation-field="demo-field"]' ? container : null)
    } as unknown as ParentNode;

    expect(resolveInvalidFieldElement({ fieldId: 'demo-field', root: fakeRoot })).toBe(container);
    const located = focusInvalidFieldNow({ fieldId: 'demo-field', root: fakeRoot, flashMs: 1200 });
    expect(located).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    expect(attrs.get('data-validation-flash')).toBe('true');
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    vi.advanceTimersByTime(1200);
    expect(attrs.has('data-validation-flash')).toBe(false);
  });

  it('prefers focusing nested input/textarea/combobox before action buttons inside a validation container', () => {
    const focusInput = vi.fn();
    const focusButton = vi.fn();
    const input = { matches: () => true, focus: focusInput } as unknown as HTMLElement;
    const button = { matches: () => true, focus: focusButton } as unknown as HTMLElement;
    const container = {
      matches: () => false,
      querySelector: (selector: string) => (selector.includes('input:not([disabled])') ? input : button),
      scrollIntoView: vi.fn(),
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      offsetWidth: 100
    } as unknown as HTMLElement;
    const fakeRoot = {
      querySelector: (selector: string) => (selector === '[data-validation-field="allowlist-field"]' ? container : null)
    } as unknown as ParentNode;

    expect(focusInvalidFieldNow({ fieldId: 'allowlist-field', root: fakeRoot })).toBe(true);
    expect(focusInput).toHaveBeenCalledOnce();
    expect(focusButton).not.toHaveBeenCalled();
  });

  it('renders RequiredMark and InlineFieldError cleanly in both zh-CN and en-US without CJK leakage', () => {
    const zhMark = renderToStaticMarkup(
      <I18nProvider locale="zh-CN">
        <RequiredMark showBadge/>
      </I18nProvider>
    );
    expect(zhMark).toContain('data-testid="required-mark"');
    expect(zhMark).toContain('*');
    expect(zhMark).toContain('必填');

    const enMark = renderToStaticMarkup(
      <I18nProvider locale="en-US">
        <RequiredMark showBadge/>
      </I18nProvider>
    );
    expect(enMark).toContain('Required');
    expect(enMark).not.toMatch(/[\u4e00-\u9fff]/);

    const emptyErr = renderToStaticMarkup(<InlineFieldError message={undefined}/>);
    expect(emptyErr).toBe('');
    const errHtml = renderToStaticMarkup(<InlineFieldError message="Enter a valid value" testId="err-msg"/>);
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Enter a valid value');
  });

  it('keeps SettingsDirtyBar save button clickable when saveDisabled + onInvalidSave are both provided', () => {
    const clickableHtml = renderToStaticMarkup(
      <I18nProvider locale="zh-CN">
        <SettingsDirtyBar
          dirty
          saveDisabled
          disabledReason="请填写触发前缀"
          onSave={() => undefined}
          onInvalidSave={() => undefined}
        />
      </I18nProvider>
    );
    expect(clickableHtml).toContain('data-testid="settings-dirty-bar-disabled-reason"');
    expect(clickableHtml).toContain('请填写触发前缀');
    const saveBtnMatch = clickableHtml.match(/<button[^>]*data-testid="settings-dirty-bar-save"[^>]*>/);
    expect(saveBtnMatch).toBeTruthy();
    expect(saveBtnMatch?.[0]).not.toMatch(/\sdisabled(?:=|\s|>)/);

    const lockedHtml = renderToStaticMarkup(
      <I18nProvider locale="zh-CN">
        <SettingsDirtyBar
          dirty
          saveDisabled
          onSave={() => undefined}
        />
      </I18nProvider>
    );
    const lockedBtnMatch = lockedHtml.match(/<button[^>]*data-testid="settings-dirty-bar-save"[^>]*>/);
    expect(lockedBtnMatch?.[0]).toMatch(/\sdisabled(?:=|\s|>)/);
  });
});

describe('site-wide config form UX governance guards', () => {
  it('exposes required workspace field outside collapsed advanced section in ScheduleDialog', () => {
    const src = readWebSrc('ScheduleDialog.tsx');
    const cwdFieldIdx = src.indexOf('data-validation-field="schedule-cwd"');
    const modelFieldIdx = src.indexOf('data-settings-field="schedule-model-override"');
    const advSectionIdx = src.indexOf('groupId="schedule-advanced"');
    expect(cwdFieldIdx).toBeGreaterThan(-1);
    expect(modelFieldIdx).toBeGreaterThan(cwdFieldIdx);
    expect(advSectionIdx).toBeGreaterThan(-1);
    expect(cwdFieldIdx).toBeLessThan(advSectionIdx);
    expect(modelFieldIdx).toBeLessThan(advSectionIdx);
    expect(src).toContain('<RequiredMark');
    expect(src).toContain('focusInvalidField');
  });

  it('keeps Watch/Regex/Reaction panels free of bogus empty bot options, wrong LLM fallback, and internal issue numbers', () => {
    const watchSrc = readWebSrc('LarkWatchDialog.tsx');
    expect(watchSrc).toContain('ReactionEmojiPicker');
    expect(watchSrc).not.toContain("{ value: '', label: L('请选择机器人'");

    const regexSrc = readWebSrc('LarkRegexTriggerDialog.tsx');
    expect(regexSrc).toContain("openAppDialog('agent')");

    const reactionSrc = readWebSrc('LarkReactionTriggerPanel.tsx');
    expect(reactionSrc).not.toContain('#76');

    const agentSrc = readWebSrc('AgentConfigDialog.tsx');
    expect(agentSrc).not.toContain('fieldId="agent-system-prompt"');
    expect(agentSrc).toContain('fieldId="agent-basic-info"');
    expect(agentSrc).toContain('groupId="agent-timeouts-advanced"');
    expect(agentSrc).toContain("fieldId: 'agent-model-timeout'");
    expect(agentSrc).toContain("fieldId: 'agent-tool-timeout'");
    expect(agentSrc).toContain('setTimeoutsAdvOpen(true)');
  });

  it('exposes required JWT credential field outside collapsed advanced section in LarkConfigPanel', () => {
    const src = readWebSrc('LarkConfigPanel.tsx');
    const jwtFieldIdx = src.indexOf('data-validation-field="lark-jwt-credential"');
    const advSectionIdx = src.indexOf('groupId="lark-auth-domain-advanced"');
    expect(jwtFieldIdx).toBeGreaterThan(-1);
    expect(advSectionIdx).toBeGreaterThan(-1);
    expect(jwtFieldIdx).toBeLessThan(advSectionIdx);
    expect(src).toContain('<RequiredMark');
    expect(src).toContain('focusInvalidField');
  });

  it('wires RequiredMark and focusInvalidField/onInvalidSave across all core configuration forms', () => {
    const requiredForms = [
      'LarkAvatarPanel.tsx',
      'LarkConfigPanel.tsx',
      'LarkReactionTriggerPanel.tsx',
      'LarkWatchWizard.tsx',
      'LarkWatchDialog.tsx',
      'LarkRegexTriggerDialog.tsx',
      'AgentConfigDialog.tsx',
      'LlmEndpointPanel.tsx',
      'ScheduleDialog.tsx',
      'NodesSettingsPanel.tsx',
      'SideChatConfigPanel.tsx',
      'SideTaskRoutingPolicyPanel.tsx',
      'SideTaskCwdPolicyPanel.tsx',
      'NotificationSettingsDialog.tsx',
      'ThemeStudioDialog.tsx',
      'ProjectSummaryBoard.tsx'
    ];

    for (const file of requiredForms) {
      const src = readWebSrc(file);
      expect(src, `${file} should import/use RequiredMark (directly or via sub-editor)`).toMatch(/RequiredMark|LarkAvatarWakeCommandEditor|ReactionTriggerEmojiCard/);
      expect(src, `${file} should wire focusInvalidField or onInvalidSave`).toMatch(/focusInvalidField|onInvalidSave/);
    }
  });

  it('contains zero legacy random-emoji ack copy and uses concrete OnIt default in LarkAvatarPanel', () => {
    const files = [
      'LarkAvatarPanel.tsx',
      'settings/settings-registry.ts',
      'settings/settings-presets.ts'
    ];
    for (const file of files) {
      const src = readWebSrc(file);
      expect(src, `${file} must not advertise random ack emoji`).not.toMatch(/随机贴表情|随机表情|2[–-]3\s*个随机|random emoji/i);
    }
    const avatarSrc = readWebSrc('LarkAvatarPanel.tsx');
    expect(avatarSrc).toContain('DEFAULT_LARK_ACK_REACTION_EMOJI');
    expect(avatarSrc).toContain('allowEmpty={false}');
    expect(avatarSrc).toContain('testId="avatar-ack-reaction-emoji-picker"');
  });

  it('documents configuration form validation & required-field rules in repo AGENTS.md', () => {
    const agentsMd = readFileSync(resolve(repoRoot, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('RequiredMark');
    expect(agentsMd).toContain('focusInvalidField');
    expect(agentsMd).toContain('OnIt');
  });
});
