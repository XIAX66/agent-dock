import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCodexThreadName } from './codex-thread-name.js';

describe('readCodexThreadName', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  writeFileSync(join(home, 'session_index.jsonl'), [
    JSON.stringify({ id: 'a', thread_name: '旧名字', updated_at: '1' }),
    'not json a',
    JSON.stringify({ id: 'b', thread_name: '另一个会话', updated_at: '2' }),
    JSON.stringify({ id: 'a', thread_name: '新名字', updated_at: '3' }),
    JSON.stringify({ id: 'c', thread_name: '  ', updated_at: '4' }),
    JSON.stringify({ id: 'polluted_proto', thread_name: '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…', updated_at: '5' }),
    JSON.stringify({ id: 'polluted_feishu', thread_name: '[当前飞书会话] 名称：张三 类型：私聊 Chat ID：oc_12345', updated_at: '6' }),
    JSON.stringify({ id: 'polluted_after_clean', thread_name: '正常旧标题', updated_at: '7' }),
    JSON.stringify({ id: 'polluted_after_clean', thread_name: '[AgentDock 操作确认卡片协议] 仅在高风险操作前附带', updated_at: '8' }),
    JSON.stringify({ id: 'spaces', thread_name: '  修一下   闪屏  ', updated_at: '9' })
  ].join('\n'));

  it('takes the last rename for the thread id', async () => { expect(await readCodexThreadName('a', home)).toBe('新名字'); });
  it('collapses whitespace for clean names and drops polluted protocol/Feishu thread_name entries (#146)', async () => {
    expect(await readCodexThreadName('spaces', home)).toBe('修一下 闪屏');
    expect(await readCodexThreadName('polluted_proto', home)).toBeUndefined();
    expect(await readCodexThreadName('polluted_feishu', home)).toBeUndefined();
    expect(await readCodexThreadName('polluted_after_clean', home)).toBeUndefined();
  });
  it('returns undefined for unknown ids, blank names, missing ids and missing files', async () => {
    expect(await readCodexThreadName('zzz', home)).toBeUndefined();
    expect(await readCodexThreadName('c', home)).toBeUndefined();
    expect(await readCodexThreadName(undefined, home)).toBeUndefined();
    expect(await readCodexThreadName('a', join(home, 'missing'))).toBeUndefined();
  });
});
