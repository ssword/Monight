/**
 * The pages to check after an export (index.html `#pages-to-check`): pages the file marks as
 * not converted, and pages whose recognized text is below the confidence cutoff, kept apart.
 * It is not a dialog: it stays until the reader dismisses it, never takes focus, and groups
 * consecutive pages into ranges so hundreds of pages stay short. Each range is a button that
 * goes to its first page.
 */
import { pagesLabel } from './markdown-notices';

export interface PagesToCheck {
  readonly filePath: string;
  readonly title: string;
  /** Pages the file marks "could not be converted". */
  readonly failed: readonly number[];
  /** Pages converted by OCR below the confidence cutoff. */
  readonly lowConfidence: readonly number[];
  /** False after Convert All Pages, which writes no file; the note says so. */
  readonly madeFile?: boolean;
}

/**
 * What a finished conversion job shows. Show it even when it names no page: that takes down the
 * Document's older list, which is no longer true.
 */
export function pagesToCheckAfter(
  { filePath, title }: Pick<PagesToCheck, 'filePath' | 'title'>,
  outcome: {
    readonly notConverted: readonly number[];
    readonly lowConfidence: readonly number[];
  },
): PagesToCheck {
  return { filePath, title, failed: outcome.notConverted, lowConfidence: outcome.lowConfidence };
}

export interface PagesToCheckOptions {
  readonly goTo: (filePath: string, page: number) => void;
  /** Where focus goes when the card is dismissed while focus is inside it. */
  readonly restoreFocus: () => void;
}

export interface PageRangeSpan {
  readonly first: number;
  readonly last: number;
}

/** Consecutive pages as ranges, from pages in any order. */
export function pageRanges(pages: readonly number[]): PageRangeSpan[] {
  const ranges: PageRangeSpan[] = [];
  for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
    const previous = ranges[ranges.length - 1];
    if (previous && page === previous.last + 1)
      ranges[ranges.length - 1] = { ...previous, last: page };
    else ranges.push({ first: page, last: page });
  }
  return ranges;
}

function groupElement(
  heading: string,
  pages: readonly number[],
  filePath: string,
  goTo: PagesToCheckOptions['goTo'],
) {
  const section = document.createElement('section');
  section.className = 'pages-to-check-group';
  const title = document.createElement('h3');
  title.textContent = `${heading} (${pagesLabel(new Set(pages).size)})`;
  const list = document.createElement('ul');
  for (const { first, last } of pageRanges(pages)) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pages-to-check-range';
    button.textContent = first === last ? `Page ${first}` : `Pages ${first}–${last}`;
    button.setAttribute(
      'aria-label',
      first === last ? `Go to page ${first}` : `Go to pages ${first} to ${last}`,
    );
    button.addEventListener('click', () => goTo(filePath, first));
    item.append(button);
    list.append(item);
  }
  section.append(title, list);
  return section;
}

export function mountPagesToCheck({
  goTo,
  restoreFocus,
}: PagesToCheckOptions): { show(list: PagesToCheck): void; destroy(): void } | null {
  const root = document.getElementById('pages-to-check');
  const heading = root?.querySelector<HTMLElement>('#pages-to-check-title');
  const groups = root?.querySelector<HTMLElement>('.pages-to-check-groups');
  const close = root?.querySelector<HTMLButtonElement>('[data-pages-to-check-close]');
  const note = root?.querySelector<HTMLElement>('.pages-to-check-note');
  if (!root || !heading || !groups || !close) return null;

  let shownFor: string | null = null;
  const dismiss = () => {
    shownFor = null;
    const hadFocus = root.contains(document.activeElement);
    root.hidden = true;
    groups.replaceChildren();
    if (hadFocus) restoreFocus();
  };
  const handleKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    }
  };
  close.addEventListener('click', dismiss);
  root.addEventListener('keydown', handleKey);
  return {
    show(list) {
      if (list.failed.length === 0 && list.lowConfidence.length === 0) {
        // Nothing to check: no card. An export of the Document the card describes makes that
        // list untrue, so it goes; the list of another Document stays until dismissed.
        if (shownFor === list.filePath) dismiss();
        return;
      }
      shownFor = list.filePath;
      heading.textContent = `Pages to check in ${list.title}`;
      if (note) {
        const missing =
          list.madeFile === false ? 'have no stored text' : 'have no text in the file';
        note.textContent = `Pages marked “could not be converted” ${missing}. Pages that may contain errors were read with low confidence.`;
      }
      const next: HTMLElement[] = [];
      if (list.failed.length > 0) {
        next.push(groupElement('Could not be converted', list.failed, list.filePath, goTo));
      }
      if (list.lowConfidence.length > 0) {
        next.push(groupElement('May contain errors', list.lowConfidence, list.filePath, goTo));
      }
      groups.replaceChildren(...next);
      root.hidden = false;
    },
    destroy() {
      close.removeEventListener('click', dismiss);
      root.removeEventListener('keydown', handleKey);
    },
  };
}
