// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const main = readFileSync('src/styles/main.css', 'utf8');
const dialogs = readFileSync('src/styles/dialogs.css', 'utf8');

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const value = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

/** The value a custom property has in the dark (default) or light appearance. */
function colour(property: string, appearance: 'dark' | 'light'): string {
  const lightBlock = main.slice(main.indexOf('prefers-color-scheme: light'));
  const source = appearance === 'light' ? lightBlock : main.slice(0, main.indexOf('@media'));
  const found = new RegExp(`${property}:\\s*(#[0-9a-fA-F]{6})`).exec(source)?.[1];
  if (!found) throw new Error(`${property} not set for ${appearance}`);
  return found;
}

describe('error text in dialogs', () => {
  it('uses the shared error colour, not a fixed pink', () => {
    expect(dialogs).toMatch(/\.app-dialog \.dialog-error\s*{\s*color: var\(--error-ink/);
  });

  it.each([
    ['dark', colour('--brand-blue', 'dark')],
    ['light', colour('--brand-paper', 'dark')],
  ] as const)('is readable on the %s theme dialog background (WCAG AA, 4.5:1)', (appearance, background) => {
    expect(contrast(colour('--error-ink', appearance), background)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the error outline visible against the dialog (3:1)', () => {
    expect(
      contrast(colour('--error-line', 'light'), colour('--brand-paper', 'dark')),
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrast(colour('--error-line', 'dark'), colour('--brand-blue', 'dark')),
    ).toBeGreaterThanOrEqual(3);
  });
});
