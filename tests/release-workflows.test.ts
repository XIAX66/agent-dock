import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_YML = readFileSync(resolve(ROOT, '.github/workflows/publish.yml'), 'utf8');
const DESKTOP_YML = readFileSync(resolve(ROOT, '.github/workflows/desktop.yml'), 'utf8');

function beforeJobs(yaml: string): string {
  const idx = yaml.indexOf('\njobs:\n');
  if (idx === -1) throw new Error('Expected top-level jobs: section');
  return yaml.slice(0, idx);
}

describe('release workflows (publish.yml -> desktop.yml)', () => {
  it('keeps publish.yml free of top-level concurrency so desktop builds never block npm publish', () => {
    expect(beforeJobs(PUBLISH_YML)).not.toMatch(/^concurrency:/m);
    expect(PUBLISH_YML).toMatch(/^permissions:\n(?:  .*\n)*  contents: write/m);
  });

  it('configures publish job with non-cancelling npm-publish concurrency and tag/commit outputs', () => {
    expect(PUBLISH_YML).toMatch(
      /  publish:\n(?:    .*\n)*?    concurrency:\n      group: npm-publish\n      cancel-in-progress: false/
    );
    expect(PUBLISH_YML).toContain('version: ${{ steps.version.outputs.value }}');
    expect(PUBLISH_YML).toContain('tag: ${{ steps.commit.outputs.tag }}');
    expect(PUBLISH_YML).toContain('commit: ${{ steps.commit.outputs.commit }}');
    expect(PUBLISH_YML).toContain('git tag "$TAG"');
    expect(PUBLISH_YML).toContain('git push origin "refs/tags/${TAG}"');
  });

  it('chains desktop.yml via workflow_call with secrets: inherit and tag/ref inputs', () => {
    expect(PUBLISH_YML).toMatch(
      /  desktop:\n(?:    .*\n)*?    needs: publish\n    if: \$\{\{ needs\.publish\.result == 'success' && needs\.publish\.outputs\.tag != '' \}\}\n    uses: \.\/\.github\/workflows\/desktop\.yml\n    with:\n      tag: \$\{\{ needs\.publish\.outputs\.tag \}\}\n      ref: \$\{\{ needs\.publish\.outputs\.commit \}\}\n    secrets: inherit/
    );
  });

  it('preserves desktop.yml standalone triggers alongside workflow_call and desktop-release concurrency', () => {
    const header = beforeJobs(DESKTOP_YML);
    expect(header).toMatch(/^  workflow_dispatch:/m);
    expect(header).toMatch(/^  workflow_call:\n    inputs:\n      tag:/m);
    expect(header).toMatch(/^  push:\n(?:    #.*\n)*    tags:\n      - 'v\*'/m);
    expect(header).toMatch(/^concurrency:\n  group: desktop-release\n  cancel-in-progress: true/m);
  });

  it('checks out the passed ref/tag and resolves tag_name/prerelease in desktop.yml release job', () => {
    expect(DESKTOP_YML).toContain('ref: ${{ inputs.ref || inputs.tag || github.ref }}');
    expect(DESKTOP_YML).toContain(
      "if: ${{ success() && (startsWith(github.ref, 'refs/tags/v') || startsWith(inputs.tag, 'v')) }}"
    );
    expect(DESKTOP_YML).not.toContain("github.event_name == 'workflow_call'");
    expect(DESKTOP_YML).toContain("startsWith(inputs.tag, 'v')");
    expect(DESKTOP_YML).toContain('RELEASE_TAG: ${{ inputs.tag || github.ref_name }}');
    expect(DESKTOP_YML).toContain('tag_name: ${{ steps.version.outputs.tag }}');
    expect(DESKTOP_YML).toContain("prerelease: ${{ contains(steps.version.outputs.tag, '-') }}");
  });

  it('raises the Node V8 heap limit for workspace builds so macOS desktop runners do not OOM in vite build', () => {
    expect(DESKTOP_YML).toMatch(
      /- name: Build workspace\n(?:        .*\n)*?          NODE_OPTIONS: --max-old-space-size=4096\n        run: pnpm build/
    );
    expect(PUBLISH_YML).toMatch(
      /- name: Build workspace\n(?:        .*\n)*?          NODE_OPTIONS: --max-old-space-size=4096\n        run: pnpm build/
    );
  });
});
