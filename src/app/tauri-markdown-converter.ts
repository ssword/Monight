import { Channel, invoke } from '@tauri-apps/api/core';
import type { AutomaticOutcome } from '../reader/automatic-conversion';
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
  /** Runs a native conversion under an id that lets an abort reach it, and nothing else. */
  const identified = async <T>(
    signal: AbortSignal | undefined,
    run: (conversionId: string) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw new MarkdownConversionError('cancelled', CANCELLED);
    started += 1;
    const conversionId = `conversion-${started}`;
    // A cancel is kept by native even if it arrives before the conversion does.
    const cancel = () => {
      void invokeCommand('cancel_markdown_conversion', { conversionId }).catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await run(conversionId);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };
  /** An identified conversion that also reports its progress. */
  const cancellable = <T>(
    {
      signal,
      onProgress,
    }: { readonly signal?: AbortSignal; readonly onProgress?: (done: number) => void },
    run: (running: { conversionId: string; onProgress: ProgressChannel }) => Promise<T>,
  ): Promise<T> =>
    identified(signal, async (conversionId) => {
      const channel = createChannel();
      channel.onmessage = (message) => onProgress?.(message.done);
      try {
        return await run({ conversionId, onProgress: channel });
      } finally {
        channel.onmessage = () => undefined;
      }
    });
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
    convertAutomatically: (sourceToken, { firstPages, signal, pause }) =>
      identified(signal, async (conversionId) => {
        const stopAfterPage = () => {
          void invokeCommand('pause_markdown_conversion', { conversionId }).catch(() => undefined);
        };
        pause.addEventListener('abort', stopAfterPage, { once: true });
        // Paused before it began: native keeps that for this id.
        if (pause.aborted) stopAfterPage();
        try {
          return await call<AutomaticOutcome>('convert_markdown_automatically', {
            sourceToken,
            firstPages,
            conversionId,
          });
        } finally {
          pause.removeEventListener('abort', stopAfterPage);
        }
      }),
    onBattery: () => call<boolean>('computer_on_battery', {}),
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
