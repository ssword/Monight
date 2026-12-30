import { Channel, invoke } from '@tauri-apps/api/core';
import {
  MarkdownConversionError,
  type MarkdownConversionErrorCode,
  type MarkdownConverter,
  type MarkdownExportDestination,
  type MarkdownExportOutcome,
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

const CANCELLED = 'The export was cancelled.';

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
  let exports = 0;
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
    checkSource: (sourceToken, options = {}) =>
      call<MarkdownSourceCheck>('check_markdown_source', {
        sourceToken,
        password: options.password ?? null,
      }),
    chooseDestination: (fileName) =>
      call<MarkdownExportDestination | null>('choose_markdown_destination', { fileName }),
    releaseDestination: (token) => call<void>('release_markdown_destination', { token }),
    exportMarkdown: async (sourceToken, destinationToken, options = {}) => {
      const { signal, onProgress } = options;
      if (signal?.aborted) throw new MarkdownConversionError('cancelled', CANCELLED);
      // The id lets a cancel reach this export, and nothing else, even if it arrives first.
      exports += 1;
      const exportId = `export-${exports}`;
      const channel = createChannel();
      channel.onmessage = (message) => onProgress?.(message.done);
      const cancel = () => {
        void invokeCommand('cancel_markdown_export', { exportId }).catch(() => undefined);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        return await call<MarkdownExportOutcome>('export_markdown', {
          sourceToken,
          destinationToken,
          pages: options.pages ?? null,
          exportId,
          password: options.password ?? null,
          onProgress: channel,
        });
      } finally {
        signal?.removeEventListener('abort', cancel);
        channel.onmessage = () => undefined;
      }
    },
  };
}

export const tauriMarkdownConverter = createTauriMarkdownConverter();
