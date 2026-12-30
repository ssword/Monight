import { invoke } from '@tauri-apps/api/core';
import {
  MarkdownConversionError,
  type MarkdownConversionErrorCode,
  type MarkdownConverter,
  type MarkdownExportDestination,
  type MarkdownExportOutcome,
  type MarkdownRendition,
} from '../reader/markdown-rendition';

type InvokeCommand = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const CODES: readonly MarkdownConversionErrorCode[] = [
  'copyProhibited',
  'passwordRequired',
  'unreadable',
  'crashed',
  'timedOut',
  'unavailable',
  'writeFailed',
];

/** The native commands answer a failure with `{ code, message }`; anything else is unavailable. */
function conversionError(error: unknown): MarkdownConversionError {
  if (error instanceof MarkdownConversionError) return error;
  if (typeof error === 'object' && error !== null) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (typeof message === 'string' && CODES.includes(code as MarkdownConversionErrorCode)) {
      return new MarkdownConversionError(code as MarkdownConversionErrorCode, message);
    }
  }
  return new MarkdownConversionError(
    'unavailable',
    typeof error === 'string' ? error : 'The Markdown converter is unavailable.',
  );
}

export function createTauriMarkdownConverter(
  invokeCommand: InvokeCommand = invoke,
): MarkdownConverter {
  const call = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    try {
      return await invokeCommand<T>(command, args);
    } catch (error) {
      throw conversionError(error);
    }
  };
  return {
    rendition: async (sourceToken, options = {}) => {
      const rendition = await call<MarkdownRendition>('markdown_rendition', {
        sourceToken,
        pages: options.pages ?? null,
      });
      return {
        pageCount: rendition.pageCount,
        pages: rendition.pages.map((page) => ({ ...page })),
      };
    },
    chooseDestination: (fileName) =>
      call<MarkdownExportDestination | null>('choose_markdown_destination', { fileName }),
    releaseDestination: (token) => call<void>('release_markdown_destination', { token }),
    exportMarkdown: (sourceToken, destinationToken, options = {}) =>
      call<MarkdownExportOutcome>('export_markdown', {
        sourceToken,
        destinationToken,
        pages: options.pages ?? null,
      }),
  };
}

export const tauriMarkdownConverter = createTauriMarkdownConverter();
