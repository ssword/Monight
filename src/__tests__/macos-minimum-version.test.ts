import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readJson = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'));

describe('macOS support', () => {
  it('declares macOS 14 as the minimum system version', () => {
    const config = readJson('src-tauri/tauri.macos.conf.json');

    expect(config.bundle.macOS.minimumSystemVersion).toBe('14.0');
  });

  it('documents the supported Macs in the README', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

    expect(readme).toMatch(/Apple Silicon/);
    expect(readme).toMatch(/macOS 14/);
    expect(readme).not.toMatch(/universal DMG/);
  });
});
