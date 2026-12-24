import { afterEach, describe, expect, it } from 'vitest';
import type { DockEvent } from './api';
import { api } from './api';
import {
  clearSessionFileMutationListenersForTest,
  createToolCallTracker,
  detectFileMutationFromToolEvent,
  doesMutationAffectTarget,
  isLikelyFileMutatingShellCommand,
  normalizePathForMatch,
  notifySessionFileMutation,
  shouldAutoApplyFileRefresh,
  subscribeSessionFileMutation
} from './file-preview-refresh';
import { clearSessionNodeRegistry, registerSessionNode } from './nodes/node-routing';

const evt = (sequence: number, type: string, data: Record<string, unknown>): DockEvent => ({
  id: `e_${sequence}`,
  sequence,
  type,
  timestamp: '2026-12-24T08:00:00.000Z',
  data
});

afterEach(() => {
  clearSessionFileMutationListenersForTest();
  clearSessionNodeRegistry();
});

describe('file-preview-refresh tool mutation detection (#174)', () => {
  it('correlates tool_call + tool_result for Edit/Write/Patch/Antigravity File edits and extracts target paths', () => {
    const tracker = createToolCallTracker();

    // 1. Claude / ACP Edit tool: tool_result omits name & input, relies on correlated tool_call
    tracker.recordCall(evt(1, 'tool_call', {
      id: 'tc_edit_1',
      name: 'Edit',
      input: { file_path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' }
    }));
    const editResult = evt(2, 'tool_result', { id: 'tc_edit_1', status: 'completed', output: 'ok' });
    const editMutation = detectFileMutationFromToolEvent(editResult, tracker.consumeForResult(editResult));
    expect(editMutation).toEqual({
      paths: ['/repo/src/app.ts'],
      wildcard: false,
      toolName: 'Edit'
    });

    // 2. Antigravity File <path> write_file tool
    tracker.recordCall(evt(3, 'tool_call', {
      id: 'tc_agy_1',
      name: 'File /repo/README.md',
      kind: 'edit',
      input: { Path: '/repo/README.md', Content: '# Updated' }
    }));
    const agyResult = evt(4, 'tool_result', { id: 'tc_agy_1', status: 'completed' });
    expect(detectFileMutationFromToolEvent(agyResult, tracker.consumeForResult(agyResult))).toEqual({
      paths: ['/repo/README.md'],
      wildcard: false,
      toolName: 'File /repo/README.md'
    });

    // 3. Codex apply_patch extracts multiple patched paths
    tracker.recordCall(evt(5, 'tool_call', {
      id: 'tc_patch_1',
      name: 'apply_patch',
      input: {
        patch: '*** Begin Patch\n*** Update File: apps/web/src/a.ts\n*** Add File: apps/web/src/b.ts\n*** End Patch'
      }
    }));
    const patchResult = evt(6, 'tool_result', { id: 'tc_patch_1', status: 'completed' });
    expect(detectFileMutationFromToolEvent(patchResult, tracker.consumeForResult(patchResult))).toEqual({
      paths: ['apps/web/src/a.ts', 'apps/web/src/b.ts'],
      wildcard: false,
      toolName: 'apply_patch'
    });

    // 4. Image generator triggers refresh while read-only view_image does not
    tracker.recordCall(evt(7, 'tool_call', {
      id: 'tc_img_gen',
      name: 'generate_image',
      input: { Prompt: 'draw icon', output_path: 'assets/icon.png' }
    }));
    const imgGenResult = evt(8, 'tool_result', { id: 'tc_img_gen', status: 'completed' });
    expect(detectFileMutationFromToolEvent(imgGenResult, tracker.consumeForResult(imgGenResult))).toEqual({
      paths: ['assets/icon.png'],
      wildcard: false,
      toolName: 'generate_image'
    });

    tracker.recordCall(evt(9, 'tool_call', {
      id: 'tc_img_view',
      name: 'view_image',
      input: { path: 'assets/icon.png' }
    }));
    const imgViewResult = evt(10, 'tool_result', { id: 'tc_img_view', status: 'completed' });
    expect(detectFileMutationFromToolEvent(imgViewResult, tracker.consumeForResult(imgViewResult))).toBeNull();
  });

  it('ignores read-only, search, dialog, and failed/cancelled tools to prevent wasteful refetches', () => {
    const readResult = evt(1, 'tool_result', { id: 'r1', name: 'Read', input: { file_path: 'README.md' }, status: 'completed' });
    expect(detectFileMutationFromToolEvent(readResult)).toBeNull();

    const grepResult = evt(2, 'tool_result', { id: 'g1', name: 'grep', input: { pattern: 'foo' }, status: 'completed' });
    expect(detectFileMutationFromToolEvent(grepResult)).toBeNull();

    const askResult = evt(3, 'tool_result', { id: 'q1', name: 'ask_question', input: { questions: [] }, status: 'completed' });
    expect(detectFileMutationFromToolEvent(askResult)).toBeNull();

    const failedEdit = evt(4, 'tool_result', { id: 'f1', name: 'edit_file', input: { Path: 'a.ts' }, status: 'failed' });
    expect(detectFileMutationFromToolEvent(failedEdit)).toBeNull();

    const cancelledWrite = evt(5, 'tool_result', { id: 'c1', name: 'write_file', input: { Path: 'a.ts' }, status: 'cancelled' });
    expect(detectFileMutationFromToolEvent(cancelledWrite)).toBeNull();
  });

  it('distinguishes file-mutating shell commands from read-only / diagnostic commands', () => {
    expect(isLikelyFileMutatingShellCommand('echo "v2" > notes.md')).toBe(true);
    expect(isLikelyFileMutatingShellCommand('sed -i "" "s/old/new/g" app.ts')).toBe(true);
    expect(isLikelyFileMutatingShellCommand('cp src/a.png dist/a.png')).toBe(true);
    expect(isLikelyFileMutatingShellCommand('git checkout -- README.md')).toBe(true);
    expect(isLikelyFileMutatingShellCommand('node -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"')).toBe(true);

    expect(isLikelyFileMutatingShellCommand('ls -la apps/web')).toBe(false);
    expect(isLikelyFileMutatingShellCommand('cat README.md')).toBe(false);
    expect(isLikelyFileMutatingShellCommand('rg -n "openFilePreview" apps/web/src 2>/dev/null')).toBe(false);
    expect(isLikelyFileMutatingShellCommand('git status && git diff --stat')).toBe(false);
    expect(isLikelyFileMutatingShellCommand('pnpm test 2>&1')).toBe(false);
    expect(isLikelyFileMutatingShellCommand('agent-dock task report --kind done --text "ok"')).toBe(false);

    const mutatingCmd = evt(11, 'tool_result', {
      id: 'sh_1',
      name: 'run_command',
      input: { CommandLine: 'echo "hello" > docs/guide.md' },
      status: 'completed'
    });
    expect(detectFileMutationFromToolEvent(mutatingCmd)).toEqual({
      paths: [],
      wildcard: true,
      toolName: 'run_command'
    });

    const readCmd = evt(12, 'tool_result', {
      id: 'sh_2',
      name: 'run_command',
      input: { CommandLine: 'git status' },
      status: 'completed'
    });
    expect(detectFileMutationFromToolEvent(readCmd)).toBeNull();
  });
});

describe('file-preview-refresh path matching, dirty guard, and remote URL versioning (#174)', () => {
  it('matches relative, absolute, tilde, directory, and cross-session paths accurately', () => {
    expect(normalizePathForMatch('./src/../src/app.ts', '/repo')).toBe('/repo/src/app.ts');
    expect(normalizePathForMatch('src\\app.ts', '/repo')).toBe('/repo/src/app.ts');

    // Relative selected vs absolute mutated path
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_1', paths: ['/repo/src/app.ts'], wildcard: false, timestamp: 1 },
      { sessionId: 'ses_1', cwd: '/repo', selectedPath: 'src/app.ts', listingDir: 'src', treeOpen: true }
    )).toEqual({ refreshSelected: true, refreshListing: true });

    // Unrelated file does not refresh selected file
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_1', paths: ['/repo/other/file.ts'], wildcard: false, timestamp: 1 },
      { sessionId: 'ses_1', cwd: '/repo', selectedPath: 'src/app.ts', listingDir: 'src', treeOpen: true }
    )).toEqual({ refreshSelected: false, refreshListing: false });

    // Tilde selected vs home absolute mutated path
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_1', paths: ['/Users/codeax/.gemini/brain/notes.md'], wildcard: false, timestamp: 1 },
      { sessionId: 'ses_1', cwd: '/repo', selectedPath: '~/.gemini/brain/notes.md' }
    )).toEqual({ refreshSelected: true, refreshListing: false });

    // Directory preview refreshes when child file changes
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_1', paths: ['/repo/docs/new-file.md'], wildcard: false, timestamp: 1 },
      { sessionId: 'ses_1', cwd: '/repo', selectedPath: 'docs', selectedIsDirectory: true }
    )).toEqual({ refreshSelected: true, refreshListing: false });

    // Cross-session exact file match refreshes, but cross-session wildcard is ignored
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_side', paths: ['/repo/README.md'], wildcard: false, timestamp: 1 },
      { sessionId: 'ses_main', cwd: '/repo', selectedPath: 'README.md' }
    )).toEqual({ refreshSelected: true, refreshListing: false });
    expect(doesMutationAffectTarget(
      { sessionId: 'ses_side', paths: [], wildcard: true, timestamp: 1 },
      { sessionId: 'ses_main', cwd: '/repo', selectedPath: 'README.md', treeOpen: true }
    )).toEqual({ refreshSelected: false, refreshListing: false });
  });

  it('enforces dirty-edit protection and inactive deferral decisions', () => {
    expect(shouldAutoApplyFileRefresh({ isDirty: true, active: true, hidden: false })).toBe('defer_dirty');
    expect(shouldAutoApplyFileRefresh({ isDirty: false, active: false, hidden: false })).toBe('defer_inactive');
    expect(shouldAutoApplyFileRefresh({ isDirty: false, active: true, hidden: true })).toBe('defer_inactive');
    expect(shouldAutoApplyFileRefresh({ isDirty: false, active: true, hidden: false })).toBe('apply');
  });

  it('preserves multi-node proxy prefix when appending cache-busting version to fsReadUrl', () => {
    expect(api.fsReadUrl('ses_local', 'assets/logo.png')).toBe('/api/sessions/ses_local/fs/read?path=assets%2Flogo.png');
    expect(api.fsReadUrl('ses_local', 'assets/logo.png', 0)).toBe('/api/sessions/ses_local/fs/read?path=assets%2Flogo.png');
    expect(api.fsReadUrl('ses_local', 'assets/logo.png', 3)).toBe('/api/sessions/ses_local/fs/read?path=assets%2Flogo.png&v=3');

    registerSessionNode('ses_remote_1', { nodeId: 'node_sg', nodeName: 'SG Mac', nodeStatus: 'online' });
    expect(api.fsReadUrl('ses_remote_1', 'assets/logo.png', 2))
      .toBe('/api/nodes/node_sg/proxy/api/sessions/ses_remote_1/fs/read?path=assets%2Flogo.png&v=2');
  });

  it('delivers pub/sub notifications cleanly and unsubscribes without leaks', () => {
    const received: string[] = [];
    const unsubscribe = subscribeSessionFileMutation(event => {
      received.push(`${event.sessionId}:${event.paths.join(',')}`);
    });
    notifySessionFileMutation({ sessionId: 'ses_1', paths: ['a.ts'], wildcard: false, timestamp: 1 });
    unsubscribe();
    notifySessionFileMutation({ sessionId: 'ses_1', paths: ['b.ts'], wildcard: false, timestamp: 2 });
    expect(received).toEqual(['ses_1:a.ts']);
  });
});
