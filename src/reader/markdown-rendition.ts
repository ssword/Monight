/**
 * Markdown Rendition (GLOSSARY.md): the Document's Markdown, derived page by page from the
 * saved file by the native converter. These are the types a Document Query returns and the
 * seam tests replace with a fake converter.
 */

export type MarkdownPageStatus = 'converted' | 'notConverted' | 'failed';
export type MarkdownPageSource = 'textLayer' | 'recognizedText';

export interface MarkdownRenditionPage {
  /** 1-based page number in the Document. */
  readonly page: number;
  readonly status: MarkdownPageStatus;
  readonly markdown: string;
  /** Where the page's text came from; null when it was not converted. */
  readonly source: MarkdownPageSource | null;
  /** Recognition confidence for Recognized Text; null for a Text Layer. */
  readonly confidence: number | null;
}

export interface MarkdownRendition {
  readonly pageCount: number;
  readonly pages: readonly MarkdownRenditionPage[];
}

export const EMPTY_MARKDOWN_RENDITION: MarkdownRendition = { pageCount: 0, pages: [] };

export interface MarkdownRenditionOptions {
  /** 1-based pages to convert; all pages when absent. */
  readonly pages?: readonly number[];
}

export interface MarkdownExportOptions extends MarkdownRenditionOptions {
  /** Aborting stops the conversion and leaves no file; a cancelled export rejects with code 'cancelled'. */
  readonly signal?: AbortSignal;
  /**
   * Pages converted so far, called with 0 when conversion starts and then as each page
   * arrives. The text of a Document is read in one pass, so pages may arrive together
   * after a quiet stretch with no calls.
   */
  readonly onProgress?: (pagesDone: number) => void;
}

export interface MarkdownExportDestination {
  readonly token: string;
  readonly fileName: string;
}

export interface MarkdownExportOutcome {
  readonly pageCount: number;
  /** Pages the file marks as not converted. */
  readonly notConverted: readonly number[];
}

export type MarkdownConversionErrorCode =
  | 'copyProhibited'
  | 'passwordRequired'
  | 'unreadable'
  | 'crashed'
  | 'timedOut'
  | 'unavailable'
  | 'writeFailed'
  | 'cancelled';

/** A conversion that failed, with a code to branch on and a message fit for the reader. */
export class MarkdownConversionError extends Error {
  constructor(
    readonly code: MarkdownConversionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MarkdownConversionError';
  }
}

/** The native converter, as the reader sees it. Every call names the saved file by its source token. */
export interface MarkdownConverter {
  rendition(sourceToken: string, options?: MarkdownRenditionOptions): Promise<MarkdownRendition>;
  /** Asks where to save; null when the reader cancels. */
  chooseDestination(fileName: string): Promise<MarkdownExportDestination | null>;
  releaseDestination(token: string): Promise<void>;
  exportMarkdown(
    sourceToken: string,
    destinationToken: string,
    options?: MarkdownExportOptions,
  ): Promise<MarkdownExportOutcome>;
}
