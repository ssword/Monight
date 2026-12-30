import { Channel, invoke } from '@tauri-apps/api/core';
import {
  MarkdownConversionError,
  type MarkdownConversionErrorCode,
  type MarkdownConversionOutcome,
  type MarkdownConverter,
  type MarkdownExportDestination,
  type MarkdownExportOutcome,
  type MarkdownMissingPages,
  type MarkdownRendition,
  type MarkdownSourceCheck,
} from '../reader/markdown-rendition';

interface ProgressChannel {
  onmessage: (message: { done: number }) => void;
}

type InvokeCommand = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const CODES: readonly MarkdownConversionErrorCode[] = [
  'copyProhibited',
  'passwordRequired',
  'incorrectPassword',
  'unreadable',
  'crashed',
  'timedOut',
  'unavailable',
  'writeFailed',
  'cancelled',
];

const CANCELLED = 'The conversion was cancelled.';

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
  createChannel: () => ProgressChannel = () => new Channel<{ done: number }>(),
): MarkdownConverter {
  let started = 0;
  const call = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    try {
      return await invokeCommand<T>(command, args);
    } catch (error) {
      throw conversionError(error);
    }
  };
  /** Runs a native conversion that reports progress and can be cancelled by id. */
  const cancellable = async <T>(
    {
      signal,
      onProgress,
    }: { readonly signal?: AbortSignal; readonly onProgress?: (done: number) => void },
    run: (running: { exportId: string; onProgress: ProgressChannel }) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw new MarkdownConversionError('cancelled', CANCELLED);
    // The id lets a cancel reach this conversion, and nothing else, even if it arrives first.
    started += 1;
    const exportId = `export-${started}`;
    const channel = createChannel();
    channel.onmessage = (message) => onProgress?.(message.done);
    const cancel = () => {
      void invokeCommand('cancel_markdown_export', { exportId }).catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await run({ exportId, onProgress: channel });
    } finally {
      signal?.removeEventListener('abort', cancel);
      channel.onmessage = () => undefined;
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
    checkSource: (sourceToken, options = {}) =>
      call<MarkdownSourceCheck>('check_markdown_source', {
        sourceToken,
        password: options.password ?? null,
      }),
    chooseDestination: (fileName) =>
      call<MarkdownExportDestination | null>('choose_markdown_destination', { fileName }),
    releaseDestination: (token) => call<void>('release_markdown_destination', { token }),
    missingPages: (sourceToken) =>
      call<MarkdownMissingPages>('markdown_missing_pages', { sourceToken }),
    recognizeAll: (sourceToken) => call<boolean>('markdown_recognize_all', { sourceToken }),
    convertPages: (sourceToken, options = {}) =>
      cancellable(options, (running) =>
        call<MarkdownConversionOutcome>('convert_markdown_pages', {
          sourceToken,
          pages: options.pages ?? null,
          ...running,
        }),
      ),
    exportMarkdown: (sourceToken, destinationToken, options = {}) =>
      cancellable(options, (running) =>
        call<MarkdownExportOutcome>('export_markdown', {
          sourceToken,
          destinationToken,
          pages: options.pages ?? null,
          password: options.password ?? null,
          recognizeAll: options.recognizeAll ?? null,
          ...running,
        }),
      ),
  };
}

export const tauriMarkdownConverter = createTauriMarkdownConverter();
