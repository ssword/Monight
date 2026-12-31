/**
 * What Reader Actions does with a live Document's saved file and the native converter: the
 * two effects a reader asks for (export, and converting all pages), and the source automatic
 * conversion works from, which is no reader's intent. Read-only questions about the Markdown
 * Rendition are Document Queries instead.
 */
import { awaitAbortableWork } from '../lib/abortable-work';
import type { AutomaticDocument } from './automatic-conversion';
import type { DocumentRuntime } from './document-queries';
import {
  MarkdownConversionError,
  type MarkdownConversionOptions,
  type MarkdownConversionOutcome,
  type MarkdownConverter,
  type MarkdownExportDestination,
  type MarkdownExportOptions,
  type MarkdownExportOutcome,
} from './markdown-rendition';

export interface MarkdownExportRequest extends MarkdownExportOptions {
  /** The name the save dialog suggests. */
  readonly fileName: string;
  /**
   * Asked for a password-protected Document's password before anything else (and again
   * after a wrong one). Resolving null cancels the export quietly.
   */
  readonly requestPassword?: (reason: 'required' | 'incorrect') => Promise<string | null>;
}

/** The live Document an effect is for. */
export interface MarkdownTarget {
  readonly runtime: DocumentRuntime;
  readonly converter: MarkdownConverter | undefined;
  /** True once the Document has closed or been reloaded, or the caller gave up. */
  readonly cancelled: () => boolean;
}

/** Identifies the saved file's content; it changes when the Document is saved. */
export function savedFileVersion(runtime: DocumentRuntime): string | null {
  return runtime.saveSource ? `${runtime.saveSource}:${runtime.savedRevision ?? 0}` : null;
}

/**
 * Converts and stores what remains of the saved Document, writing no file and returning no
 * text. Null when there is nothing to convert from; rejects with a MarkdownConversionError,
 * with code 'cancelled' when `signal` aborts.
 */
export async function convertSavedDocument(
  { runtime, converter, cancelled }: MarkdownTarget,
  { pages, signal, onProgress }: MarkdownConversionOptions,
): Promise<MarkdownConversionOutcome | null> {
  const sourceToken = runtime.saveSource;
  if (cancelled() || !converter || !sourceToken) return null;
  const outcome = await converter.convertPages(sourceToken, {
    ...(pages ? { pages } : {}),
    ...(signal ? { signal } : {}),
    ...(onProgress ? { onProgress } : {}),
  });
  return {
    ...outcome,
    notConverted: [...outcome.notConverted],
    notStored: [...outcome.notStored],
    lowConfidence: [...outcome.lowConfidence],
  };
}

/**
 * Asks where to save, then writes the saved Document's Markdown Rendition there. It never
 * changes settled state or the PDF. Null when the reader cancels the save dialog, or when
 * `signal` aborts or the Document is no longer current before conversion starts (no new
 * dialog then opens, and a destination chosen just before that is released); rejects with a
 * MarkdownConversionError when conversion or the write fails, or with code 'cancelled' when
 * `signal` aborts during conversion. `onProgress` is first called with 0 once conversion
 * starts, after the save dialog.
 */
export async function exportSavedDocument(
  { runtime, converter, cancelled }: MarkdownTarget,
  request: MarkdownExportRequest,
): Promise<MarkdownExportOutcome | null> {
  const sourceToken = runtime.saveSource;
  const stopped = () => cancelled() || Boolean(request.signal?.aborted);
  if (stopped() || !converter || !sourceToken) return null;
  // Ask for the password first, so the reader isn't made to choose a file and wait only to
  // be refused. It lives in this call and nowhere else.
  let password: string | undefined;
  try {
    for (;;) {
      try {
        await converter.checkSource(sourceToken, password ? { password } : {});
        break;
      } catch (error) {
        // Stopped meanwhile: there is nothing left to ask for or to report.
        if (stopped()) return null;
        const code = error instanceof MarkdownConversionError ? error.code : null;
        if (
          !request.requestPassword ||
          (code !== 'passwordRequired' && code !== 'incorrectPassword')
        ) {
          throw error;
        }
        password = undefined;
        const entered = await request.requestPassword(
          code === 'incorrectPassword' ? 'incorrect' : 'required',
        );
        if (entered === null || stopped()) return null;
        password = entered;
      }
    }
    if (stopped()) return null;
    // Stopping (or quitting) must not wait for a dialog the reader has left open.
    const stoppedByDialog = Symbol('stopped');
    const destination = await awaitAbortableWork<MarkdownExportDestination | null | symbol>(
      converter.chooseDestination(request.fileName),
      {
        ...(request.signal ? { signal: request.signal } : {}),
        abortError: () => stoppedByDialog,
        // A dialog answered after the export was stopped has nothing to authorize.
        onLateSuccess: (late) =>
          late && typeof late === 'object' ? converter.releaseDestination(late.token) : undefined,
      },
    ).catch((error: unknown) => {
      if (error === stoppedByDialog) return null;
      throw error;
    });
    if (!destination || typeof destination === 'symbol') return null;
    if (stopped()) {
      await converter.releaseDestination(destination.token);
      return null;
    }
    request.onProgress?.(0);
    const outcome = await converter.exportMarkdown(sourceToken, destination.token, {
      ...(request.pages ? { pages: request.pages } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onProgress ? { onProgress: request.onProgress } : {}),
      ...(password ? { password } : {}),
      ...(request.recognizeAll === undefined ? {} : { recognizeAll: request.recognizeAll }),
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
}

/** The saved file as the Rendition coordinator's unasked conversion sees it. */
export function automaticDocument(
  documentPath: string,
  { runtime, converter, cancelled }: MarkdownTarget,
): AutomaticDocument | null {
  const version = savedFileVersion(runtime);
  if (cancelled() || !version) return null;
  return {
    documentPath,
    version,
    async convert(request) {
      const sourceToken = runtime.saveSource;
      if (cancelled() || !converter || !sourceToken) return { waitingForPower: false };
      return converter.convertAutomatically(sourceToken, request);
    },
    async onBattery() {
      return converter ? converter.onBattery() : false;
    },
  };
}
