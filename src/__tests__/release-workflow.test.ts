import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const projectPath = (path: string) => new URL(`../../${path}`, import.meta.url);

const readProjectFile = (path: string): string => readFileSync(projectPath(path), 'utf8');

describe('tagged release workflow', () => {
  it('publishes every desktop platform to one GitHub release from a version tag', () => {
    const workflowPath = projectPath('.github/workflows/release.yml');

    expect(existsSync(workflowPath)).toBe(true);
    expect(existsSync(projectPath('.github/workflows/release-macos.yml'))).toBe(false);

    const workflow = readProjectFile('.github/workflows/release.yml');

    expect(workflow).toMatch(/push:\s*\n\s+tags:\s*\n\s+- "v\*\.\*\.\*"/);
    expect(workflow).not.toMatch(/^\s+(pull_request|workflow_dispatch|schedule):/m);
    expect(workflow).toContain('Verify tag matches application version');
    expect(workflow).toContain('uses: ./.github/actions/setup-node');
    expect(workflow).toContain('uses: ./.github/actions/setup-rust');
    expect(workflow).toContain('macos-15');
    expect(workflow).toContain('windows-latest');
    expect(workflow).toContain('ubuntu-24.04');
    expect(workflow).toContain('--bundles dmg --target aarch64-apple-darwin');
    expect(workflow).not.toMatch(/universal-apple-darwin|x86_64-apple-darwin/);
    expect(workflow).toContain('--bundles nsis,msi');
    expect(workflow).toContain('--bundles deb,rpm,appimage');
    expect(workflow).toContain('uses: tauri-apps/tauri-action@v1');
    expect(workflow).toContain('node scripts/check-packaged-converter.mjs');
    expect(workflow).toContain(
      ['releaseId: $', '{{ needs.create-release.outputs.release_id }}'].join(''),
    );
  });

  it('keeps the release a draft until every platform has uploaded its bundles', () => {
    const workflow = readProjectFile('.github/workflows/release.yml');

    expect(workflow).toContain('-F draft=true');
    expect(workflow).toContain('needs: [create-release, package]');
    expect(workflow).toContain('-F draft=false');
  });
});
