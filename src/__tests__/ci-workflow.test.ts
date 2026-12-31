import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(
  new URL('../../.github/workflows/ci.yml', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n');

const pathLists = [...workflow.matchAll(/^ {4}paths:\n((?: {6}- '.*'\n)+)/gm)].map(([, list]) =>
  [...(list ?? '').matchAll(/- '(.*)'/g)].map(([, pattern]) => pattern ?? ''),
);

/** GitHub's rules: `**` is any characters, `*` any but a slash, and dotfiles are not special. */
const matches = (file: string, pattern: string): boolean => {
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, (glob) => ({ '**/': '(?:.*/)?', '**': '.*' })[glob] ?? '[^/]*');
  return new RegExp(`^${source}$`).test(file);
};

/** A file counts when the last pattern that matches it is not an exclusion. */
const runsFor = (changed: string[]): boolean =>
  changed.some((file) => {
    const last = (pathLists[0] ?? [])
      .filter((pattern) => matches(file, pattern.replace(/^!/, '')))
      .pop();
    return last !== undefined && !last.startsWith('!');
  });

/** The documents that the frontend tests read. */
const documentsRead = readdirSync(new URL('.', import.meta.url))
  .filter((name) => name.endsWith('.test.ts'))
  .flatMap((name) => {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8');
    const reads = /(?:readProjectFile\(|new URL\()\s*'(?:\.\.\/\.\.\/)?([^']+\.md)'/g;
    return [...source.matchAll(reads)].map(([, path]) => path ?? '');
  });

describe('the CI workflow', () => {
  it('skips the same changes in a pull request and once merged', () => {
    expect(pathLists).toHaveLength(2);
    expect(pathLists[1]).toEqual(pathLists[0]);
  });

  it('runs nothing for documentation alone', () => {
    expect(runsFor(['docs/adr/0007-example.md', 'GLOSSARY.md'])).toBe(false);
    expect(runsFor(['docs/evidence/screenshot.png'])).toBe(false);
    expect(runsFor(['design/brand-2026/BRAND.md', '.out-of-scope/idea.md'])).toBe(false);
  });

  it('runs when anything else changed too', () => {
    expect(runsFor(['docs/adr/0007-example.md', 'src/application.ts'])).toBe(true);
    expect(runsFor(['package-lock.json'])).toBe(true);
    expect(runsFor(['.github/workflows/ci.yml'])).toBe(true);
  });

  it('runs for the documents that the tests read', () => {
    expect(documentsRead).toContain('README.md');
    expect(documentsRead).toContain('docs/release-candidate-test-runbook.md');
    for (const path of documentsRead) expect(runsFor([path]), path).toBe(true);
  });
});
