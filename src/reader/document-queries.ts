import { awaitAbortableWork } from '../lib/abortable-work';
import type { PdfOutlineItem, PdfSearchMatch, SearchProgress } from '../lib/document-features';
import type { PdfLinkTarget } from '../lib/pdf-links';
import type { AutomaticOutcome, AutomaticRequest } from './automatic-conversion';
import type {
  DocumentContent,
  DocumentContentMetadata,
  ResolvedDocumentLinkTarget,
} from './document-content';
import {
  EMPTY_MARKDOWN_RENDITION,
  MarkdownConversionError,
  type MarkdownConversionOptions,
  type MarkdownConversionOutcome,
  type MarkdownConverter,
  type MarkdownExportDestination,
  type MarkdownExportOptions,
  type MarkdownExportOutcome,
  type MarkdownMissingPages,
  type MarkdownRendition,
  type MarkdownRenditionOptions,
} from './markdown-rendition';
import type { NativePdfEditing } from './native-pdf-editing';

export interface DocumentThumbnailOptions {
  readonly maxWidth?: number;
}

/** The Annotation kinds the Highlights and Notes sidebar lists. */
export type DocumentAnnotationKind = 'highlight' | 'underline' | 'strikeout' | 'squiggly' | 'note';

/** A read-only snapshot of one text-markup or note Annotation, by any author. */
export interface DocumentAnnotationSnapshot {
  readonly id: string;
  readonly kind: DocumentAnnotationKind;
  readonly pageNumber: number;
  /** Where the Annotation's top edge sits on its page. */
  readonly readingPosition: { readonly page: number; readonly location: number };
  readonly author: string;
  readonly contents: string;
  readonly color: string | null;
  /** ISO 8601 modification (or creation) time, when the PDF records one. */
  readonly modified: string | null;
}

export interface DocumentRuntime {
  editing?: NativePdfEditing;
  preparePrintDocument?: () => Promise<Uint8Array>;
  saveSource?: string;
  /** How many times the saved file has been written over under the same source token. */
  savedRevision?: number;
  recovery?: { sourceVersion: string };
  readonly content: DocumentContent;
  destroy(): Promise<void>;
  renderThumbnail(
    pageNumber: number,
    options?: DocumentThumbnailOptions,
  ): Promise<HTMLCanvasElement>;
  /** Live text-markup and note Annotations, ordered by page and position. */
  annotations?(): readonly DocumentAnnotationSnapshot[];
}

export interface DocumentQueryOptions {
  readonly isCancelled?: () => boolean;
}

export interface DocumentSearchQueryOptions extends DocumentQueryOptions {
  readonly onProgress?: (progress: SearchProgress) => void;
}

export interface DocumentQuery {
  readonly filePath: string;
  readonly generation: number;
  isCurrent(): boolean;
  search(query: string, options?: DocumentSearchQueryOptions): Promise<readonly PdfSearchMatch[]>;
  outline(options?: DocumentQueryOptions): Promise<readonly PdfOutlineItem[]>;
  metadata(options?: DocumentQueryOptions): Promise<DocumentContentMetadata | null>;
  resolveLinkTarget(
    target: PdfLinkTarget,
    options?: DocumentQueryOptions,
  ): Promise<ResolvedDocumentLinkTarget | null>;
  thumbnail(
    pageNumber: number,
    options?: DocumentThumbnailOptions & DocumentQueryOptions,
  ): Promise<HTMLCanvasElement>;
  annotations(options?: DocumentQueryOptions): Promise<readonly DocumentAnnotationSnapshot[]>;
  /**
   * The Document's Markdown Rendition, converted from its saved file, so unsaved edits and
   * page rotations have no effect. Empty when the query is no longer current or the
   * Document has no saved file to convert; rejects with a MarkdownConversionError when
   * conversion fails.
   */
  markdownRendition(
    options?: MarkdownRenditionOptions & DocumentQueryOptions,
  ): Promise<MarkdownRendition>;
  /**
   * Identifies the saved file's content, for remembering answers about it; it changes when
   * the Document is saved. Null when there is no saved file or the query is not current.
   */
  savedVersion(): string | null;
  /** The pages not converted and stored yet; null when there is nothing to ask about. */
  missingMarkdownPages(options?: DocumentQueryOptions): Promise<MarkdownMissingPages | null>;
  /**
   * Whether the Document remembers that every page is to be recognized with OCR. Null when
   * there is nothing to convert from.
   */
  rememberedRecognizeAll(options?: DocumentQueryOptions): Promise<boolean | null>;
  /**
   * Converts and stores what remains of the saved Document, writing no file and returning no
   * text. Null when there is nothing to convert from; rejects with a MarkdownConversionError,
   * with code 'cancelled' when `signal` aborts.
   */
  convertMarkdown(
    options?: MarkdownConversionOptions & DocumentQueryOptions,
  ): Promise<MarkdownConversionOutcome | null>;
  /** The Rendition coordinator's unasked conversion of the saved file. Returns no text. */
  convertMarkdownAutomatically(request: AutomaticRequest): Promise<AutomaticOutcome>;
  /** Whether the computer is on battery, which automatic OCR waits out. */
  onBattery(): Promise<boolean>;
  /**
   * Asks where to save, then writes the saved Document's Markdown Rendition there. A
   * Document-scoped effect like printing: it never changes settled state or the PDF.
   * Null when the reader cancels the save dialog or the query is no longer current (a
   * destination chosen just before that is released); rejects with a MarkdownConversionError
   * when conversion or the write fails, or with code 'cancelled' when `signal` aborts
   * during conversion. `onProgress` is first called with 0 once conversion starts, after the
   * save dialog.
   */
  exportMarkdown(
    options: MarkdownExportOptions &
      DocumentQueryOptions & {
        readonly fileName: string;
        /**
         * Asked for a password-protected Document's password before anything else (and again
         * after a wrong one). Resolving null cancels the export quietly.
         */
        readonly requestPassword?: (reason: 'required' | 'incorrect') => Promise<string | null>;
      },
  ): Promise<MarkdownExportOutcome | null>;
}

interface CreateDocumentQueryOptions {
  readonly filePath: string;
  readonly generation: number;
  readonly runtime: DocumentRuntime;
  readonly isCurrent: () => boolean;
  readonly markdownConverter?: MarkdownConverter;
}

const cloneOutline = (items: readonly PdfOutlineItem[]): PdfOutlineItem[] =>
  items.map((item) => ({
    ...item,
    ...(item.target ? { target: structuredClone(item.target) } : {}),
    items: cloneOutline(item.items),
  }));

const cloneSearchProgress = (progress: SearchProgress): SearchProgress => ({
  pageNumber: progress.pageNumber,
  totalPages: progress.totalPages,
  pageMatches: progress.pageMatches.map((match) => ({ ...match })),
  matches: progress.matches.map((match) => ({ ...match })),
});

export function createDocumentQuery({
  filePath,
  generation,
  runtime,
  isCurrent,
  markdownConverter,
}: CreateDocumentQueryOptions): DocumentQuery {
  const cancelled = (options?: DocumentQueryOptions): boolean =>
    !isCurrent() || Boolean(options?.isCancelled?.());

  return {
    filePath,
    generation,
    isCurrent,
    async search(query, options = {}) {
      if (cancelled(options)) return [];
      const matches = await runtime.content.search(query, {
        isCancelled: () => cancelled(options),
        ...(options.onProgress
          ? {
              onProgress: (progress: SearchProgress) => {
                if (!cancelled(options)) options.onProgress?.(cloneSearchProgress(progress));
              },
            }
          : {}),
      });
      return cancelled(options) ? [] : matches.map((match) => ({ ...match }));
    },
    async outline(options = {}) {
      if (cancelled(options)) return [];
      const outline = await runtime.content.getOutline({
        isCancelled: () => cancelled(options),
      });
      return cancelled(options) ? [] : cloneOutline(outline);
    },
    async metadata(options = {}) {
      if (cancelled(options)) return null;
      const metadata = await runtime.content.getMetadata({
        isCancelled: () => cancelled(options),
      });
      return cancelled(options) || !metadata
        ? null
        : { ...metadata, keywords: [...metadata.keywords] };
    },
    async resolveLinkTarget(target, options = {}) {
      if (cancelled(options)) return null;
      const resolved = await runtime.content.resolveLinkTarget(target, {
        isCancelled: () => cancelled(options),
      });
      return cancelled(options) ? null : resolved;
    },
    async thumbnail(pageNumber, options = {}) {
      if (cancelled(options)) throw new Error('Document Query generation is no longer current');
      const canvas = await runtime.renderThumbnail(pageNumber, options);
      if (cancelled(options)) throw new Error('Document Query generation is no longer current');
      return canvas;
    },
    async annotations(options = {}) {
      if (cancelled(options)) return [];
      const annotations = runtime.annotations?.() ?? [];
      return annotations.map((annotation) => ({
        ...annotation,
        readingPosition: { ...annotation.readingPosition },
      }));
    },
    async markdownRendition(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return EMPTY_MARKDOWN_RENDITION;
      const rendition = await markdownConverter.rendition(sourceToken, options);
      if (cancelled(options)) return EMPTY_MARKDOWN_RENDITION;
      return {
        pageCount: rendition.pageCount,
        pages: rendition.pages.map((page) => ({ ...page })),
      };
    },
    savedVersion() {
      return !isCurrent() || !runtime.saveSource
        ? null
        : `${runtime.saveSource}:${runtime.savedRevision ?? 0}`;
    },
    async missingMarkdownPages(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return null;
      const missing = await markdownConverter.missingPages(sourceToken);
      return cancelled(options)
        ? null
        : { pageCount: missing.pageCount, missingPages: [...missing.missingPages] };
    },
    async convertMarkdownAutomatically(request) {
      const sourceToken = runtime.saveSource;
      if (!isCurrent() || !markdownConverter || !sourceToken) return { waitingForPower: false };
      return markdownConverter.convertAutomatically(sourceToken, request);
    },
    async onBattery() {
      return markdownConverter ? markdownConverter.onBattery() : false;
    },
    async rememberedRecognizeAll(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return null;
      const remembered = await markdownConverter.recognizeAll(sourceToken);
      return cancelled(options) ? null : remembered;
    },
    async convertMarkdown(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return null;
      const { pages, signal, onProgress } = options;
      const outcome = await markdownConverter.convertPages(sourceToken, {
        ...(pages ? { pages } : {}),
        ...(signal ? { signal } : {}),
        ...(onProgress ? { onProgress } : {}),
      });
      return {
        ...outcome,
        notConverted: [...outcome.notConverted],
        lowConfidence: [...outcome.lowConfidence],
      };
    },
    async exportMarkdown(options) {
      const sourceToken = runtime.saveSource;
      const stopped = () => cancelled(options) || Boolean(options.signal?.aborted);
      if (stopped() || !markdownConverter || !sourceToken) return null;
      // Ask for the password first, so the reader isn't made to choose a file and wait only to
      // be refused. It lives in this call and nowhere else.
      let password: string | undefined;
      try {
        for (;;) {
          try {
            await markdownConverter.checkSource(sourceToken, password ? { password } : {});
            break;
          } catch (error) {
            const code = error instanceof MarkdownConversionError ? error.code : null;
            if (
              !options.requestPassword ||
              (code !== 'passwordRequired' && code !== 'incorrectPassword')
            ) {
              throw error;
            }
            password = undefined;
            const entered = await options.requestPassword(
              code === 'incorrectPassword' ? 'incorrect' : 'required',
            );
            if (entered === null || stopped()) return null;
            password = entered;
          }
          if (stopped()) return null;
        }
        // Stopping (or quitting) must not wait for a dialog the reader has left open.
        const stoppedByDialog = Symbol('stopped');
        const destination = await awaitAbortableWork<MarkdownExportDestination | null | symbol>(
          markdownConverter.chooseDestination(options.fileName),
          {
            ...(options.signal ? { signal: options.signal } : {}),
            abortError: () => stoppedByDialog,
            // A dialog answered after the export was stopped has nothing to authorize.
            onLateSuccess: (late) =>
              late && typeof late === 'object'
                ? markdownConverter.releaseDestination(late.token)
                : undefined,
          },
        ).catch((error: unknown) => {
          if (error === stoppedByDialog) return null;
          throw error;
        });
        if (!destination || typeof destination === 'symbol') return null;
        if (stopped()) {
          await markdownConverter.releaseDestination(destination.token);
          return null;
        }
        options.onProgress?.(0);
        const outcome = await markdownConverter.exportMarkdown(sourceToken, destination.token, {
          ...(options.pages ? { pages: options.pages } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          ...(password ? { password } : {}),
          ...(options.recognizeAll === undefined ? {} : { recognizeAll: options.recognizeAll }),
        });
        return {
          passwordProtected: outcome.passwordProtected,
          pageCount: outcome.pageCount,
          notConverted: [...outcome.notConverted],
          lowConfidence: [...outcome.lowConfidence],
        };
      } finally {
        password = undefined;
      }
    },
  };
}
