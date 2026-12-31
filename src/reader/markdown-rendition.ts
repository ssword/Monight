/**
 * Markdown Rendition (GLOSSARY.md): the Document's Markdown, derived page by page from the
 * saved file by the native converter. These are the types a Document Query returns and the
 * seam tests replace with a fake converter.
 */
import type { AutomaticOutcome, AutomaticRequest } from './automatic-conversion';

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
  /**
   * What the reader just did with "Recognize all pages with OCR", remembered for the Document.
   * Absent: they left it alone, and what it remembers applies.
   */
  readonly recognizeAll?: boolean;
  /** The Document's password, when it needs one. Sent to native code; never kept. */
  readonly password?: string;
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
  /**
   * The Document needed a password to open. Nothing derived from such a Document may be
   * stored (ADR 0007): the page store skips it, and each export converts it again.
   */
  readonly passwordProtected: boolean;
  readonly pageCount: number;
  /** Pages the file marks as not converted. */
  readonly notConverted: readonly number[];
  /** Pages the file includes whose recognized text is below the confidence cutoff (0.9). */
  readonly lowConfidence: readonly number[];
}

/** What opening a Document for export showed, before any page was converted. */
export interface MarkdownSourceCheck {
  readonly pageCount: number;
  readonly passwordProtected: boolean;
}

/** The codes the native commands answer a failure with. */
export const MARKDOWN_CONVERSION_ERROR_CODES = [
  'copyProhibited',
  'passwordRequired',
  'incorrectPassword',
  'unreadable',
  'crashed',
  'timedOut',
  'unavailable',
  'writeFailed',
  'cancelled',
] as const;

export type MarkdownConversionErrorCode = (typeof MARKDOWN_CONVERSION_ERROR_CODES)[number];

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

/** The pages of a Document that are not stored yet, found without converting any. */
export interface MarkdownMissingPages {
  readonly pageCount: number;
  readonly missingPages: readonly number[];
}

export interface MarkdownConversionOptions extends MarkdownRenditionOptions {
  /** Aborting stops the conversion; finished pages stay stored. Rejects with 'cancelled'. */
  readonly signal?: AbortSignal;
  /** Pages done so far, stored ones included. */
  readonly onProgress?: (pagesDone: number) => void;
}

/** What converting into the store did: counts and page numbers, never text. */
export interface MarkdownConversionOutcome {
  readonly pageCount: number;
  /** Pages converted by this request; the rest of those asked for were stored already. */
  readonly convertedPages: number;
  readonly notConverted: readonly number[];
  /** Pages asked for that converted but are still missing from the store. */
  readonly notStored: readonly number[];
  readonly lowConfidence: readonly number[];
}

/** The native converter, as the reader sees it. Every call names the saved file by its source token. */
export interface MarkdownConverter {
  rendition(sourceToken: string, options?: MarkdownRenditionOptions): Promise<MarkdownRendition>;
  /**
   * Rejects with 'copyProhibited', or 'passwordRequired' for a Document whose text is never
   * stored.
   */
  missingPages(sourceToken: string): Promise<MarkdownMissingPages>;
  /** Whether the Document remembers that every page is to be recognized. */
  recognizeAll(sourceToken: string): Promise<boolean>;
  /**
   * Converts and stores what is missing of the first pages, unasked. Pages and Documents that
   * failed before are left alone. Rejects for a protected Document, and when stopped.
   */
  convertAutomatically(sourceToken: string, request: AutomaticRequest): Promise<AutomaticOutcome>;
  /** Asked only while automatic OCR waits for power. Unknown counts as plugged in. */
  onBattery(): Promise<boolean>;
  /** Converts and stores the pages not stored yet, among `pages` or all of them. */
  convertPages(
    sourceToken: string,
    options?: MarkdownConversionOptions,
  ): Promise<MarkdownConversionOutcome>;
  /**
   * Opens the saved file just far enough to say whether it can be exported. Rejects with
   * 'passwordRequired' or 'incorrectPassword' when a password is needed, or 'copyProhibited'
   * when the Document may not be copied once opened.
   */
  checkSource(
    sourceToken: string,
    options?: { readonly password?: string },
  ): Promise<MarkdownSourceCheck>;
  /** Asks where to save; null when the reader cancels. */
  chooseDestination(fileName: string): Promise<MarkdownExportDestination | null>;
  releaseDestination(token: string): Promise<void>;
  exportMarkdown(
    sourceToken: string,
    destinationToken: string,
    options?: MarkdownExportOptions,
  ): Promise<MarkdownExportOutcome>;
}
