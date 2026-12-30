// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestMarkdownExportRange } from '../app/dialogs';

/** A remembered choice that is never found. */
const never = new Promise<boolean | null>(() => undefined);

const markup = (): string => {
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
  const match = /<dialog\s+id="markdown-export-dialog"[\s\S]*?<\/dialog>/.exec(html);
  if (!match) throw new Error('index.html has no markdown export dialog');
  return match[0];
};

describe('Export as Markdown dialog', () => {
  beforeEach(() => {
    document.body.innerHTML = markup();
  });

  const dialog = () => document.getElementById('markdown-export-dialog') as HTMLDialogElement;
  const field = <T extends HTMLElement>(selector: string) => dialog().querySelector(selector) as T;
  const range = () => field<HTMLInputElement>('input[name="range"]');
  const error = () => field<HTMLElement>('#markdown-export-error');
  const submit = () =>
    field<HTMLFormElement>('form').dispatchEvent(
      new SubmitEvent('submit', { bubbles: true, cancelable: true }),
    );
  const open = (signal?: AbortSignal, recognizeAll: Promise<boolean | null> = never) =>
    requestMarkdownExportRange({
      pageCount: 20,
      fileName: 'report.pdf',
      recognizeAll,
      ...(signal ? { signal } : {}),
    });

  it('defaults to all pages, so one confirmation exports everything', async () => {
    const result = open();
    expect(dialog().open).toBe(true);
    expect(field<HTMLInputElement>('input[value="all"]').checked).toBe(true);
    expect(field('[data-markdown-export-all]').textContent).toBe('All pages (20)');
    submit();
    expect(await result).toEqual({ ok: true, pages: null, count: 20 });
    expect(dialog().open).toBe(false);
  });

  it('resolves the real page numbers of a range', async () => {
    const result = open();
    range().value = '3-5, 9';
    range().dispatchEvent(new Event('input', { bubbles: true }));
    submit();
    expect(await result).toEqual({ ok: true, pages: [3, 4, 5, 9], count: 4 });
  });

  it('explains an invalid range, keeps the dialog open and puts focus where it is fixed', async () => {
    const result = open();
    field<HTMLInputElement>('input[value="range"]').checked = true;
    range().value = '9-3';
    submit();
    expect(dialog().open).toBe(true);
    expect(error().hidden).toBe(false);
    expect(error().getAttribute('role')).toBe('alert');
    expect(error().textContent).toMatch(/9-3/);
    expect(range().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(range());

    range().value = '3-9';
    range().dispatchEvent(new Event('input', { bubbles: true }));
    expect(error().hidden).toBe(true);
    expect(range().hasAttribute('aria-invalid')).toBe(false);
    submit();
    expect((await result)?.count).toBe(7);
  });

  it('refuses an empty range and one past the end without exporting', async () => {
    const result = open();
    field<HTMLInputElement>('input[value="range"]').checked = true;
    submit();
    expect(error().textContent).toMatch(/enter/i);
    range().value = '15-40';
    submit();
    expect(error().textContent).toMatch(/20 pages/);
    expect(dialog().open).toBe(true);
    dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(await result).toBeNull();
  });

  it('typing in the range field selects the range option', async () => {
    const result = open();
    range().value = '2';
    range().dispatchEvent(new Event('input', { bubbles: true }));
    expect(field<HTMLInputElement>('input[value="range"]').checked).toBe(true);
    submit();
    expect(await result).toEqual({ ok: true, pages: [2], count: 1 });
  });

  it('Escape and Cancel dismiss it without a choice', async () => {
    const escaped = open();
    dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(await escaped).toBeNull();

    const cancelled = open();
    field<HTMLButtonElement>('[data-dialog-cancel]').click();
    expect(await cancelled).toBeNull();
  });

  it('starts with focus inside the dialog, on the first option', async () => {
    const result = open();
    expect(document.activeElement).toBe(field('input[value="all"]'));
    field<HTMLButtonElement>('[data-dialog-cancel]').click();
    await result;
  });

  it('closes when the export is cancelled before the reader answers, such as on quit', async () => {
    const controller = new AbortController();
    const result = open(controller.signal);
    controller.abort();
    expect(await result).toBeNull();
    expect(dialog().open).toBe(false);
  });

  it('is labelled for screen readers', () => {
    const labelled = dialog().getAttribute('aria-labelledby') ?? '';
    expect(document.getElementById(labelled)?.textContent).toBe('Export as Markdown');
    const described = dialog().getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(described)).not.toBeNull();
    expect(range().getAttribute('aria-label')).toBe('Page range');
    for (const id of (range().getAttribute('aria-describedby') ?? '').split(' ')) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    expect(field('fieldset legend').textContent).toBe('Pages to export');
  });

  describe('Recognize all pages with OCR', () => {
    const option = () => field<HTMLInputElement>('input[name="recognizeAll"]');
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const shown = async (remembered: boolean | null) => {
      const result = open(undefined, Promise.resolve(remembered));
      await flush();
      const state = { checked: option().checked, unknown: option().indeterminate };
      field<HTMLButtonElement>('[data-dialog-cancel]').click();
      await result;
      return state;
    };

    it('is under the page choice, off by default, and says when to use it and that it is slower', async () => {
      expect(await shown(false)).toEqual({ checked: false, unknown: false });
      expect(
        field('fieldset').compareDocumentPosition(option()) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(option().closest('label')?.textContent?.trim()).toBe('Recognize all pages with OCR');
      const hint = document.getElementById(option().getAttribute('aria-describedby') ?? '');
      expect(hint?.textContent).toMatch(/wrong or garbled.*slower/i);
    });

    it('shows the remembered choice, and leaves it to the Document when untouched', async () => {
      const result = open(undefined, Promise.resolve(true));
      await flush();
      expect(option().checked).toBe(true);
      submit();
      expect(await result).toEqual({ ok: true, pages: null, count: 20 });
    });

    it('shows the option as off when nothing can be remembered, as for a password-protected PDF', async () => {
      expect(await shown(null)).toEqual({ checked: false, unknown: false });
      const result = open(undefined, Promise.reject(new Error('needs a password')));
      await flush();
      expect(option().indeterminate).toBe(false);
      submit();
      expect(await result).toEqual({ ok: true, pages: null, count: 20 });
    });

    it('returns what the reader sets', async () => {
      for (const remembered of [false, true]) {
        const result = open(undefined, Promise.resolve(remembered));
        await flush();
        option().click();
        submit();
        expect((await result)?.recognizeAll).toBe(!remembered);
      }
    });

    it('can be confirmed before the remembered choice is known, and then leaves it as it was', async () => {
      const result = open();
      expect(option().indeterminate).toBe(true);
      submit();
      expect(await result).toEqual({ ok: true, pages: null, count: 20 });
    });

    it('keeps what the reader set when the remembered choice arrives afterwards', async () => {
      let answer: (value: boolean) => void = () => undefined;
      const result = open(
        undefined,
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
      );
      option().click();
      answer(false);
      await flush();
      expect(option().checked).toBe(true);
      expect(option().indeterminate).toBe(false);
      submit();
      expect((await result)?.recognizeAll).toBe(true);
    });

    it('does not carry one Document’s choice over to the next time it opens', async () => {
      expect(await shown(true)).toEqual({ checked: true, unknown: false });
      expect(await shown(null)).toEqual({ checked: false, unknown: false });
    });
  });
});
