import type { PdfOutlineItem, PdfSearchMatch, SearchProgress } from '../lib/document-features';
import type { PdfLinkTarget } from '../lib/pdf-links';
import type {
  DocumentContent,
  DocumentContentMetadata,
  ResolvedDocumentLinkTarget,
} from './document-content';
import { savedFileVersion } from './markdown-actions';
import {
  EMPTY_MARKDOWN_RENDITION,
  type MarkdownConverter,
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
      return isCurrent() ? savedFileVersion(runtime) : null;
    },
    async missingMarkdownPages(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return null;
      const missing = await markdownConverter.missingPages(sourceToken);
      return cancelled(options)
        ? null
        : { pageCount: missing.pageCount, missingPages: [...missing.missingPages] };
    },
    async rememberedRecognizeAll(options = {}) {
      const sourceToken = runtime.saveSource;
      if (cancelled(options) || !markdownConverter || !sourceToken) return null;
      const remembered = await markdownConverter.recognizeAll(sourceToken);
      return cancelled(options) ? null : remembered;
    },
  };
}
