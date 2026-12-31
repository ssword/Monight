// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountPagesToCheck } from '../app/pages-to-check';

const markup = (): string => {
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
  const card = /<section\s+id="pages-to-check"[\s\S]*?<\/section>/.exec(html);
  if (!card) throw new Error('index.html has no pages-to-check card');
  return `<button id="reader">reader</button>${card[0]}`;
};

const root = () => document.getElementById('pages-to-check') as HTMLElement;
const buttons = () =>
  [...root().querySelectorAll<HTMLButtonElement>('ul button')].map((b) => b.textContent);
const group = (name: RegExp) =>
  [...root().querySelectorAll<HTMLElement>('section.pages-to-check-group')].find((g) =>
    name.test(g.querySelector('h3')?.textContent ?? ''),
  );

function setup() {
  document.body.innerHTML = markup();
  const goTo = vi.fn();
  const restoreFocus = vi.fn(() => (document.getElementById('reader') as HTMLElement).focus());
  const view = mountPagesToCheck({ goTo, restoreFocus });
  if (!view) throw new Error('not mounted');
  return { view, goTo, restoreFocus };
}

const list = (failed: number[], lowConfidence: number[]) => ({
  filePath: '/docs/scan.pdf',
  title: 'scan.pdf',
  failed,
  lowConfidence,
});

describe('Pages to check', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('is hidden until an export leaves pages to check', () => {
    setup();
    expect(root().hidden).toBe(true);
  });

  it('shows nothing when there is nothing to check', () => {
    const { view } = setup();
    view.show(list([], []));
    expect(root().hidden).toBe(true);
  });

  it('tells pages that could not be converted apart from pages that may hold errors', () => {
    const { view } = setup();
    view.show(list([7], [2, 3, 9]));
    expect(root().hidden).toBe(false);
    expect(root().querySelector('h2')?.textContent).toBe('Pages to check in scan.pdf');
    const failed = group(/could not be converted/i);
    const doubtful = group(/may contain errors/i);
    expect(failed?.querySelector('h3')?.textContent).toContain('1 page');
    expect([...(failed?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Page 7',
    ]);
    expect(doubtful?.querySelector('h3')?.textContent).toContain('3 pages');
    expect([...(doubtful?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Pages 2–3',
      'Page 9',
    ]);
  });

  it('leaves out a group that is empty', () => {
    const { view } = setup();
    view.show(list([], [4]));
    expect(group(/could not be converted/i)).toBeUndefined();
    expect(group(/may contain errors/i)).toBeDefined();
  });

  it('groups hundreds of pages into ranges', () => {
    const { view } = setup();
    const many = Array.from({ length: 400 }, (_, index) => index + 10);
    view.show(list([], [...many, 500, 502, 503]));
    expect(buttons()).toEqual(['Pages 10–409', 'Page 500', 'Pages 502–503']);
    expect(group(/may contain errors/i)?.querySelector('h3')?.textContent).toContain('403 pages');
  });

  it('goes to the first page of a range with its button, by mouse or keyboard', () => {
    const { view, goTo } = setup();
    view.show(list([], [12, 13, 14, 30]));
    const [range, single] = [...root().querySelectorAll<HTMLButtonElement>('ul button')];
    range?.click();
    expect(goTo).toHaveBeenLastCalledWith('/docs/scan.pdf', 12);
    single?.click();
    expect(goTo).toHaveBeenLastCalledWith('/docs/scan.pdf', 30);
    // Plain buttons: Enter and Space activate them, and Tab reaches them in order.
    expect(range?.tagName).toBe('BUTTON');
    expect(range?.type).toBe('button');
  });

  it('gives every button a name that says where it goes', () => {
    const { view } = setup();
    view.show(list([5], [8, 9]));
    const names = [...root().querySelectorAll<HTMLButtonElement>('ul button')].map((b) =>
      b.getAttribute('aria-label'),
    );
    expect(names).toEqual(['Go to page 5', 'Go to pages 8 to 9']);
  });

  it('is a labelled region that stays until it is dismissed', () => {
    const { view } = setup();
    view.show(list([1], []));
    expect(root().getAttribute('aria-labelledby')).toBe('pages-to-check-title');
    expect(root().querySelector('#pages-to-check-title')).not.toBeNull();
    view.show(list([1], [])); // another export finishing does not close it either
    expect(root().hidden).toBe(false);
  });

  it('is dismissed with its button, and focus goes back to the reader', () => {
    const { view, restoreFocus } = setup();
    view.show(list([1], []));
    const close = root().querySelector<HTMLButtonElement>('[data-pages-to-check-close]');
    close?.focus();
    close?.click();
    expect(root().hidden).toBe(true);
    expect(restoreFocus).toHaveBeenCalled();
  });

  it('is dismissed with Escape while focus is inside it', () => {
    const { view, restoreFocus } = setup();
    view.show(list([], [3]));
    const button = root().querySelector<HTMLButtonElement>('ul button');
    button?.focus();
    button?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(root().hidden).toBe(true);
    expect(restoreFocus).toHaveBeenCalled();
  });

  it('does not take focus when it appears', () => {
    const { view } = setup();
    (document.getElementById('reader') as HTMLElement).focus();
    view.show(list([], [3]));
    expect(document.activeElement).toBe(document.getElementById('reader'));
  });

  it('replaces its list when another export finishes with a different result', () => {
    const { view } = setup();
    view.show(list([], [3]));
    view.show(list([8], []));
    expect(buttons()).toEqual(['Page 8']);
  });

  it('keeps the list of another Document when an export has nothing to check', () => {
    const { view } = setup();
    view.show(list([], [3]));
    view.show({ ...list([], []), filePath: '/docs/other.pdf', title: 'other.pdf' });
    expect(root().hidden).toBe(false);
    expect(buttons()).toEqual(['Page 3']);
  });

  it('takes down the list of a Document whose new export has nothing to check', () => {
    const { view, restoreFocus } = setup();
    view.show(list([], [3]));
    view.show(list([], []));
    expect(root().hidden).toBe(true);
    expect(root().querySelector('ul')).toBeNull();
    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('puts focus back to the reader when the list it held is taken down', () => {
    const { view, restoreFocus } = setup();
    view.show(list([], [3]));
    root().querySelector<HTMLButtonElement>('ul button')?.focus();
    view.show(list([], []));
    expect(root().hidden).toBe(true);
    expect(restoreFocus).toHaveBeenCalled();
  });
});
