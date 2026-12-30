// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountRenditionProgress } from '../app/rendition-progress';
import {
  createRenditionCoordinator,
  type RenditionJobContext,
} from '../reader/rendition-coordinator';

const markup = (): string => {
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
  const progress =
    /<div\s+id="rendition-progress"[\s\S]*?<\/div>\s*<div id="rendition-progress-announcer"[\s\S]*?<\/div>/.exec(
      html,
    );
  if (!progress) throw new Error('index.html has no rendition progress');
  return `<button id="reader">reader</button>${progress[0]}`;
};

function setup() {
  document.body.innerHTML = markup();
  const coordinator = createRenditionCoordinator();
  const restoreFocus = vi.fn(() => (document.getElementById('reader') as HTMLElement).focus());
  const view = mountRenditionProgress({ coordinator, restoreFocus });
  let context!: RenditionJobContext;
  let finish: () => void = () => undefined;
  const started = coordinator.start({
    kind: 'export',
    label: 'Exporting report.pdf as Markdown',
    documentPath: '/a.pdf',
    run: (c) =>
      new Promise<void>((done, fail) => {
        context = c;
        finish = done;
        c.signal.addEventListener('abort', () => fail(new Error('stopped')));
      }),
  });
  return { coordinator, view, context: () => context, finish: () => finish(), started };
}

const root = () => document.getElementById('rendition-progress') as HTMLElement;
const bar = () => root().querySelector('progress') as HTMLProgressElement;
const detail = () =>
  (root().querySelector('.rendition-progress-detail') as HTMLElement).textContent;
const cancel = () => root().querySelector('[data-rendition-cancel]') as HTMLButtonElement;
const announcements = () =>
  (document.getElementById('rendition-progress-announcer') as HTMLElement).textContent;

describe('conversion progress card', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('stays hidden while the job is still asking the reader things, then shows what it is doing', () => {
    const { context } = setup();
    expect(root().hidden).toBe(true);
    context().begin(40);
    expect(root().hidden).toBe(false);
    expect(root().textContent).toContain('Exporting report.pdf as Markdown');
  });

  it('does not pretend to count while the text is read in one pass', () => {
    const { context } = setup();
    context().begin(40);
    expect(bar().hasAttribute('value')).toBe(false);
    expect(detail()).toMatch(/reading the text of 40 pages/i);
    expect(detail()).not.toMatch(/\b0 of 40/);
  });

  it('shows pages done of the total once pages arrive', () => {
    const { context } = setup();
    context().begin(40);
    context().report(12);
    expect(bar().max).toBe(40);
    expect(bar().value).toBe(12);
    expect(detail()).toBe('12 of 40 pages');
    expect(bar().getAttribute('aria-valuetext')).toBe('12 of 40 pages');
  });

  it('is a non-modal group that never takes focus, and is labelled', () => {
    const { context } = setup();
    (document.getElementById('reader') as HTMLElement).focus();
    context().begin(10);
    context().report(3);
    expect(document.activeElement?.id).toBe('reader');
    expect(root().getAttribute('role')).toBe('group');
    expect(
      document.getElementById(root().getAttribute('aria-labelledby') ?? '')?.textContent,
    ).toContain('report.pdf');
    expect(bar().getAttribute('aria-labelledby')).toBe('rendition-progress-label');
    expect(root().closest('dialog')).toBeNull();
  });

  it('announces the start and each quarter, not every page', async () => {
    const { context, finish, started } = setup();
    const heard: string[] = [];
    const announcer = document.getElementById('rendition-progress-announcer') as HTMLElement;
    new MutationObserver(() => heard.push(announcer.textContent ?? '')).observe(announcer, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    context().begin(40);
    await Promise.resolve();
    for (let page = 1; page <= 40; page += 1) {
      context().report(page);
      await Promise.resolve();
    }
    finish();
    if (started.accepted) await started.result;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard.length).toBeLessThanOrEqual(5);
    expect(heard[0]).toMatch(/exporting report\.pdf as markdown.*40 pages/i);
    expect(heard.some((text) => /50%/.test(text))).toBe(true);
  });

  it('Cancel stops the job and says it is cancelling', async () => {
    const { context, coordinator, started } = setup();
    context().begin(40);
    context().report(5);
    cancel().click();
    expect(coordinator.activity()).toMatchObject({ cancelling: true });
    expect(cancel().getAttribute('aria-disabled')).toBe('true');
    expect(cancel().textContent).toBe('Cancelling…');
    expect(announcements()).toMatch(/cancelling/i);
    if (started.accepted) await started.result;
    expect(root().hidden).toBe(true);
  });

  it('Escape inside the card cancels too, for keyboard readers', () => {
    const { context, coordinator } = setup();
    context().begin(40);
    cancel().focus();
    cancel().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(coordinator.activity()).toMatchObject({ cancelling: true });
  });

  it('hands focus back to the reader when it disappears under the reader’s focus', async () => {
    const { context, finish, started } = setup();
    context().begin(40);
    cancel().focus();
    finish();
    if (started.accepted) await started.result;
    expect(document.activeElement?.id).toBe('reader');
  });

  it('leaves focus alone when it was never on the card', async () => {
    const { context, finish, started } = setup();
    (document.getElementById('reader') as HTMLElement).focus();
    context().begin(40);
    finish();
    if (started.accepted) await started.result;
    expect(document.activeElement?.id).toBe('reader');
  });
});
