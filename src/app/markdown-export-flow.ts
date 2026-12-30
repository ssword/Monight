/**
 * File ▸ Export as Markdown…, as a job for the Rendition coordinator: choose pages, choose
 * where to save, convert with progress, say how it went. The coordinator owns the one slot
 * and the cancelling; this only says what an export does with them.
 */
import type { DocumentQuery } from '../reader/document-queries';
import type { MarkdownConversionError, MarkdownExportOutcome } from '../reader/markdown-rendition';
import type { PageRangeResult } from '../reader/page-range';
import type { RenditionCoordinator } from '../reader/rendition-coordinator';
import type { PagesToCheck } from './pages-to-check';

export interface RangeRequest {
  readonly pageCount: number;
  readonly fileName: string;
  readonly signal: AbortSignal;
}

/** The pages to convert (null: every page) and how many that is; null when dismissed. */
export type RangeChoice = Extract<PageRangeResult, { ok: true }> | null;

export interface PasswordRequest {
  readonly fileName: string;
  readonly reason: 'required' | 'incorrect';
  readonly signal: AbortSignal;
}

export interface MarkdownExportFlowOptions {
  readonly coordinator: RenditionCoordinator;
  readonly activeDocument: () => {
    readonly filePath: string;
    readonly title: string;
    readonly pageCount: number;
  } | null;
  readonly query: (filePath: string) => Pick<DocumentQuery, 'exportMarkdown'> | null | undefined;
  readonly requestRange: (request: RangeRequest) => Promise<RangeChoice>;
  /** Asks for the Document's password; null when the reader cancels. */
  readonly requestPassword: (request: PasswordRequest) => Promise<string | null>;
  readonly notify: (message: string, kind: 'info' | 'error') => void;
  /** Shows the pages worth checking after an export; an empty list takes down the Document's old one. */
  readonly showPagesToCheck: (list: PagesToCheck) => void;
}

const pagesLabel = (count: number): string => `${count} ${count === 1 ? 'page' : 'pages'}`;

function summary(outcome: MarkdownExportOutcome): string {
  let text = `Exported ${pagesLabel(outcome.pageCount)} as Markdown.`;
  const missing = outcome.notConverted;
  if (missing.length > 0) {
    const shown = missing.slice(0, 5).join(', ');
    const more = missing.length > 5 ? ', …' : '';
    text += ` ${pagesLabel(missing.length)} could not be converted (${missing.length === 1 ? 'page' : 'pages'} ${shown}${more}).`;
  }
  const doubtful = outcome.lowConfidence;
  if (doubtful.length > 0) {
    text += ` ${pagesLabel(doubtful.length)} may contain errors.`;
  }
  if (missing.length > 0 || doubtful.length > 0) text += ' See the list of pages to check.';
  return text;
}

export function createMarkdownExportFlow({
  coordinator,
  activeDocument,
  query,
  requestRange,
  requestPassword,
  notify,
  showPagesToCheck,
}: MarkdownExportFlowOptions): { start(): Promise<void> } {
  return {
    async start() {
      const target = activeDocument();
      if (!target) return;
      const baseName = target.title.replace(/\.pdf$/i, '');
      const started = coordinator.start<MarkdownExportOutcome | null>({
        kind: 'export',
        label: `Exporting ${target.title} as Markdown`,
        documentPath: target.filePath,
        run: async ({ signal, begin, report }) => {
          const choice = await requestRange({
            pageCount: target.pageCount,
            fileName: target.title,
            signal,
          });
          const documentQuery = query(target.filePath);
          if (!choice || signal.aborted || !documentQuery) return null;
          let counting = false;
          return documentQuery.exportMarkdown({
            fileName: `${baseName}.md`,
            ...(choice.pages ? { pages: choice.pages } : {}),
            signal,
            requestPassword: (reason) =>
              requestPassword({ fileName: target.title, reason, signal }),
            // Progress starts after the save dialog; counts appear once conversion has begun.
            onProgress: (done) => {
              if (!counting) {
                counting = true;
                begin(choice.count);
              }
              report(done);
            },
          });
        },
      });
      if (!started.accepted) {
        notify('An export is already running. Wait for it or cancel it first.', 'info');
        return;
      }
      const result = await started.result;
      if (result.status === 'completed') {
        if (result.value) {
          notify(summary(result.value), 'info');
          // Also when empty: it takes down this Document's older list, which is no longer true.
          showPagesToCheck({
            filePath: target.filePath,
            title: target.title,
            failed: result.value.notConverted,
            lowConfidence: result.value.lowConfidence,
          });
        }
      } else if (result.status === 'cancelled') {
        notify('Export cancelled. No file was saved.', 'info');
      } else {
        const error = result.error as Partial<MarkdownConversionError> | undefined;
        if (error?.code === 'cancelled') return;
        notify(error instanceof Error ? error.message : 'The export failed.', 'error');
      }
    },
  };
}
