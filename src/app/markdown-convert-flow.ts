/**
 * Tools ▸ Convert All Pages to Markdown, as a job for the Rendition coordinator: convert and
 * store whatever remains of the active Document, with progress, and say how it went. No file
 * is made. Pages are stored as they arrive, so stopping loses none of those stored.
 */
import type { DocumentQuery } from '../reader/document-queries';
import type {
  MarkdownConversionError,
  MarkdownConversionOutcome,
} from '../reader/markdown-rendition';
import type { DispatchReaderActionOutcome } from '../reader/reader-actions';
import type { RenditionCoordinator } from '../reader/rendition-coordinator';
import type { ConversionRecord } from './markdown-conversion-status';
import { busyNotice, pagesLabel, problemsSummary } from './markdown-notices';
import type { PagesToCheck } from './pages-to-check';

export interface MarkdownConvertFlowOptions {
  readonly coordinator: RenditionCoordinator;
  readonly activeDocument: () => {
    readonly filePath: string;
    readonly title: string;
    readonly pageCount: number;
  } | null;
  readonly query: (filePath: string) => Pick<DocumentQuery, 'savedVersion'> | null | undefined;
  readonly dispatch: DispatchReaderActionOutcome;
  readonly notify: (message: string, kind: 'info' | 'error') => void;
  readonly showPagesToCheck: (list: PagesToCheck) => void;
  /** Tells the command's state what the run found. */
  readonly record: (filePath: string, record: ConversionRecord) => void;
  /** The converter crashed or ran too long on what was left. */
  readonly recordStopped: (filePath: string) => void;
}

const KEPT = 'Pages already stored are kept.';

function summary(outcome: MarkdownConversionOutcome): string {
  const { pageCount, convertedPages, notConverted, notStored, lowConfidence } = outcome;
  if (notStored.length > 0) {
    return `Converted ${pagesLabel(convertedPages)} to Markdown, but the text of ${pagesLabel(notStored.length)} couldn’t be stored. You can run Convert All Pages to Markdown again.${problemsSummary(outcome)}`;
  }
  if (convertedPages === 0 && notConverted.length === 0 && lowConfidence.length === 0) {
    return `All ${pagesLabel(pageCount)} are already converted.`;
  }
  return `Converted ${pagesLabel(convertedPages)} to Markdown.${problemsSummary(outcome)}`;
}

function failure(error: unknown): string {
  const known = error as Partial<MarkdownConversionError> | undefined;
  switch (known?.code) {
    case 'passwordRequired':
      return 'This PDF is password-protected, so its text can’t be stored. Use File ▸ Export as Markdown… instead.';
    case 'copyProhibited':
      return known.message ?? 'This PDF prohibits copying its text.';
    default:
      return `${error instanceof Error ? error.message : 'The conversion failed.'} ${KEPT}`;
  }
}

export function createMarkdownConvertFlow({
  coordinator,
  activeDocument,
  query,
  dispatch,
  notify,
  showPagesToCheck,
  record,
  recordStopped,
}: MarkdownConvertFlowOptions): { start(): Promise<void> } {
  return {
    async start() {
      const target = activeDocument();
      if (!target) return;
      let version: string | null = null;
      const started = coordinator.start<MarkdownConversionOutcome | null>({
        kind: 'convert',
        label: `Converting ${target.title} to Markdown`,
        documentPath: target.filePath,
        run: async ({ signal, begin, report }) => {
          const documentQuery = query(target.filePath);
          if (!documentQuery) return null;
          version = documentQuery.savedVersion();
          // Every page counts, with the stored ones done at once, as in an export.
          begin(target.pageCount);
          let converted: MarkdownConversionOutcome | null = null;
          const outcome = await dispatch({
            type: 'convertMarkdown',
            filePath: target.filePath,
            signal,
            onProgress: report,
            onConverted: (stored) => {
              converted = stored;
            },
          });
          if (outcome.status === 'failure') throw outcome.error;
          return converted;
        },
      });
      if (!started.accepted) {
        notify(busyNotice(started.activity), 'info');
        return;
      }
      const result = await started.result;
      if (result.status === 'cancelled') {
        notify(`Conversion cancelled. ${KEPT}`, 'info');
      } else if (result.status === 'failed') {
        const code = (result.error as Partial<MarkdownConversionError> | undefined)?.code;
        if (code === 'crashed' || code === 'timedOut') recordStopped(target.filePath);
        notify(failure(result.error), 'error');
      } else if (result.value) {
        const { notConverted, notStored, lowConfidence } = result.value;
        if (version) {
          record(target.filePath, { version, notConverted, notStored, wholeDocument: true });
        }
        // Storing is all this command is for, so falling short of it is an error.
        notify(summary(result.value), notStored.length > 0 ? 'error' : 'info');
        // Also when empty: it takes down this Document's older list, which is no longer true.
        showPagesToCheck({
          filePath: target.filePath,
          title: target.title,
          failed: notConverted,
          lowConfidence,
          madeFile: false,
        });
      }
    },
  };
}
