/**
 * The page range a reader types when exporting: one place parses it, validates it against the
 * Document, and returns real page numbers (1-based) for the converter.
 */

export type PageRangeResult =
  | {
      readonly ok: true;
      /** Ascending, de-duplicated 1-based pages; null when the range is every page. */
      readonly pages: readonly number[] | null;
      readonly count: number;
    }
  | { readonly ok: false; readonly message: string };

const fail = (message: string): PageRangeResult => ({ ok: false, message });
const HELP = 'Enter pages like 3, 5-8 or 1-3, 9.';

export function parsePageRange(text: string, pageCount: number): PageRangeResult {
  if (text.trim() === '') return fail(`Enter the pages to export. ${HELP}`);
  const selected = new Set<number>();
  for (const part of text.split(',')) {
    const item = part.trim();
    if (item === '') return fail(`Enter a page or range between the commas. ${HELP}`);
    const match = /^(\d+)\s*(?:[-–—]\s*(\d+))?$/.exec(item);
    if (!match) return fail(`“${item}” is not a page or range. ${HELP}`);
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (first < 1 || last < 1) {
      return fail(`“${item}” is not a page: numbering starts at 1.`);
    }
    if (last < first) {
      return fail(`“${item}” runs backwards. Put the lower page first, as in ${last}-${first}.`);
    }
    if (last > pageCount) {
      return fail(
        `“${item}” goes past the end: this Document has ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}.`,
      );
    }
    for (let page = first; page <= last; page += 1) selected.add(page);
  }
  const pages = [...selected].sort((a, b) => a - b);
  return { ok: true, pages: pages.length === pageCount ? null : pages, count: pages.length };
}
