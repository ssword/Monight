/**
 * File ▸ Export as Markdown…, as a job for the Rendition coordinator: choose pages, choose
 * where to save, convert with progress, say how it went. The coordinator owns the one slot
 * and the cancelling; this only says what an export does with them.
 */
import type { DocumentQuery } from '../reader/document-queries';
import type { MarkdownConversionError, MarkdownExportOutcome } from '../reader/markdown-rendition';
import type { DispatchReaderActionOutcome } from '../reader/reader-actions';
import type { RenditionCoordinator } from '../reader/rendition-coordinator';
import type { MarkdownExportChoice } from './dialogs';
import type { ConversionRecord } from './markdown-conversion-status';
import {
  busyNotice,
  COPY_PROHIBITED_NOTICE,
  pagesLabel,
  problemsSummary,
} from './markdown-notices';
import type { PagesToCheck } from './pages-to-check';

export interface RangeRequest {
  readonly pageCount: number;
  readonly fileName: string;
  /** Whether the Document remembers recognizing every page; null when that can't be told. */
  readonly recognizeAll: Promise<boolean | null>;
  readonly signal: AbortSignal;
}

/** The pages to convert (null: every page) and how many that is; null when dismissed. */
export type RangeChoice = MarkdownExportChoice | null;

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
  readonly query: (
    filePath: string,
  ) => Partial<Pick<DocumentQuery, 'savedVersion' | 'rememberedRecognizeAll'>> | null | undefined;
  readonly dispatch: DispatchReaderActionOutcome;
  readonly requestRange: (request: RangeRequest) => Promise<RangeChoice>;
  /** Asks for the Document's password; null when the reader cancels. */
  readonly requestPassword: (request: PasswordRequest) => Promise<string | null>;
  readonly notify: (message: string, kind: 'info' | 'error') => void;
  /** Shows the pages worth checking after an export; an empty list takes down the Document's old one. */
  readonly showPagesToCheck: (list: PagesToCheck) => void;
  /** Tells Convert All Pages which pages an export could not convert. */
  readonly record?: (filePath: string, record: ConversionRecord) => void;
  /** True when the active Document is already known to prohibit copying its text. */
  readonly copyProhibited?: () => boolean;
}

const summary = (outcome: MarkdownExportOutcome): string =>
  `Exported ${pagesLabel(outcome.pageCount)} as Markdown.${problemsSummary(outcome)}`;

export function createMarkdownExportFlow({
  coordinator,
  activeDocument,
  query,
  dispatch,
  requestRange,
  requestPassword,
  notify,
  showPagesToCheck,
  record,
  copyProhibited,
}: MarkdownExportFlowOptions): { start(): Promise<void> } {
  return {
    async start() {
      const target = activeDocument();
      if (!target) return;
      // Say so before the reader chooses anything. When it isn't known, the export asks.
      if (copyProhibited?.()) {
        notify(COPY_PROHIBITED_NOTICE, 'error');
        return;
      }
      const baseName = target.title.replace(/\.pdf$/i, '');
      let version: string | null = null;
      const started = coordinator.start<MarkdownExportOutcome | null>({
        kind: 'export',
        label: `Exporting ${target.title} as Markdown`,
        documentPath: target.filePath,
        run: async ({ signal, begin, report }) => {
          const remembered = query(target.filePath)?.rememberedRecognizeAll?.();
          const choice = await requestRange({
            pageCount: target.pageCount,
            fileName: target.title,
            recognizeAll: remembered?.catch(() => null) ?? Promise.resolve(null),
            signal,
          });
          const documentQuery = query(target.filePath);
          if (!choice || signal.aborted || !documentQuery) return null;
          version = documentQuery.savedVersion?.() ?? null;
          let counting = false;
          let exported: MarkdownExportOutcome | null = null;
          const outcome = await dispatch({
            type: 'exportMarkdown',
            filePath: target.filePath,
            onExported: (written) => {
              exported = written;
            },
            fileName: `${baseName}.md`,
            ...(choice.pages ? { pages: choice.pages } : {}),
            ...(choice.recognizeAll === undefined ? {} : { recognizeAll: choice.recognizeAll }),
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
          if (outcome.status === 'failure') throw outcome.error;
          return exported;
        },
      });
      if (!started.accepted) {
        notify(busyNotice(started.activity), 'info');
        return;
      }
      const result = await started.result;
      if (result.status === 'completed') {
        if (result.value) {
          if (version && !result.value.passwordProtected) {
            const { notConverted } = result.value;
            record?.(target.filePath, { version, notConverted, wholeDocument: false });
          }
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
