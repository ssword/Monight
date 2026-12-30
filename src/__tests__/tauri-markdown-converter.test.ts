import { describe, expect, it, vi } from 'vitest';
import { createTauriMarkdownConverter } from '../app/tauri-markdown-converter';
import { MarkdownConversionError } from '../reader/markdown-rendition';

describe('Tauri Markdown converter', () => {
  it('turns a native failure into an error with a code to branch on', async () => {
    const converter = createTauriMarkdownConverter(async () => {
      throw { code: 'copyProhibited', message: 'This PDF prohibits copying.' };
    });
    await expect(converter.rendition('token')).rejects.toEqual(
      new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying.'),
    );
  });

  it('treats an unrecognised failure as the converter being unavailable', async () => {
    const converter = createTauriMarkdownConverter(
      async () => {
        throw 'Source Document is no longer authorized';
      },
      () => ({ onmessage: () => undefined }),
    );
    await expect(converter.exportMarkdown('token', 'dest')).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Source Document is no longer authorized',
    });
  });

  it('sends the source token and page list to the native commands', async () => {
    const invokeCommand = vi.fn(async () => ({ pageCount: 1, pages: [] }));
    await createTauriMarkdownConverter(invokeCommand as never).rendition('token', { pages: [2] });
    expect(invokeCommand).toHaveBeenCalledWith('markdown_rendition', {
      sourceToken: 'token',
      pages: [2],
    });
  });

  it('converts pages with progress, and cancels by the same id', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const channel = { onmessage: (_message: { done: number }) => undefined };
    let finish: () => void = () => undefined;
    const converter = createTauriMarkdownConverter(
      async (command, args) => {
        calls.push([command, args ?? {}]);
        if (command !== 'convert_markdown_pages') return true as never;
        channel.onmessage({ done: 1 });
        return new Promise((resolve) => {
          finish = () => resolve({ pageCount: 1 } as never);
        }) as never;
      },
      () => channel,
    );
    const seen: number[] = [];
    const controller = new AbortController();
    const pending = converter.convertPages('s', {
      pages: [1],
      signal: controller.signal,
      onProgress: (done) => seen.push(done),
    });
    controller.abort();
    finish();
    await pending;
    expect(seen).toEqual([1]);
    expect(calls[0]?.[1]).toMatchObject({ sourceToken: 's', pages: [1] });
    expect(calls[1]).toEqual([
      'cancel_markdown_conversion',
      { conversionId: calls[0]?.[1].conversionId },
    ]);
  });

  describe('exporting with progress and cancel', () => {
    const channelFactory = () => {
      const channels: { onmessage: (message: { done: number }) => void }[] = [];
      return {
        channels,
        create: () => {
          const channel = { onmessage: (_message: { done: number }) => undefined };
          channels.push(channel);
          return channel;
        },
      };
    };

    it('hands each page the native side reports to the caller', async () => {
      const { channels, create } = channelFactory();
      const seen: number[] = [];
      const converter = createTauriMarkdownConverter(async (command, args) => {
        if (command === 'export_markdown') {
          const channel = (args as { onProgress: (typeof channels)[number] }).onProgress;
          channel.onmessage({ done: 1 });
          channel.onmessage({ done: 2 });
        }
        return { pageCount: 2, notConverted: [], lowConfidence: [] } as never;
      }, create);
      await converter.exportMarkdown('s', 'd', { onProgress: (done) => seen.push(done) });
      expect(seen).toEqual([1, 2]);
    });

    it('tells the native side to stop the export it is running when the signal aborts', async () => {
      const { create } = channelFactory();
      const calls: [string, Record<string, unknown>][] = [];
      let finish: (value: unknown) => void = () => undefined;
      const converter = createTauriMarkdownConverter(async (command, args) => {
        calls.push([command, args ?? {}]);
        if (command === 'export_markdown') {
          return new Promise((_resolve, reject) => {
            finish = () => reject({ code: 'cancelled', message: 'The export was cancelled.' });
          }) as never;
        }
        finish(undefined);
        return true as never;
      }, create);
      const controller = new AbortController();
      const pending = converter.exportMarkdown('s', 'd', { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
      const started = calls.find(([command]) => command === 'export_markdown');
      const stopped = calls.find(([command]) => command === 'cancel_markdown_conversion');
      expect(stopped?.[1].conversionId).toBeDefined();
      expect(stopped?.[1].conversionId).toBe(started?.[1].conversionId);
    });

    it('tells an export the reader’s choice about recognizing every page, or that they made none', async () => {
      const { create } = channelFactory();
      const calls: Record<string, unknown>[] = [];
      const converter = createTauriMarkdownConverter(async (command, args) => {
        calls.push({ command, ...args });
        return { pageCount: 1, notConverted: [], lowConfidence: [] } as never;
      }, create);
      await converter.exportMarkdown('s', 'd', { recognizeAll: false });
      await converter.exportMarkdown('s', 'd');
      await converter.recognizeAll('s');
      expect(calls.map((call) => call['recognizeAll'])).toEqual([false, null, undefined]);
      expect(calls[2]).toEqual({ command: 'markdown_recognize_all', sourceToken: 's' });
    });

    it('does not start native work for a signal that is already aborted', async () => {
      const { create } = channelFactory();
      const invokeCommand = vi.fn();
      const converter = createTauriMarkdownConverter(invokeCommand as never, create);
      const controller = new AbortController();
      controller.abort();
      await expect(
        converter.exportMarkdown('s', 'd', { signal: controller.signal }),
      ).rejects.toMatchObject({ code: 'cancelled' });
      expect(invokeCommand).not.toHaveBeenCalled();
    });

    it('gives each export its own id, so a stale cancel cannot stop a later export', async () => {
      const { create } = channelFactory();
      const ids: unknown[] = [];
      const converter = createTauriMarkdownConverter(async (_command, args) => {
        ids.push(args?.conversionId);
        return { pageCount: 1, notConverted: [], lowConfidence: [] } as never;
      }, create);
      await converter.exportMarkdown('s', 'd');
      await converter.exportMarkdown('s', 'd');
      expect(ids[0]).not.toBe(ids[1]);
    });
  });

  it('sends the password in the body of the native call, only when there is one', async () => {
    const invokeCommand = vi.fn(async () => ({ pageCount: 1, passwordProtected: true }));
    const converter = createTauriMarkdownConverter(invokeCommand as never);
    await converter.checkSource('token', { password: 'pw' });
    await converter.checkSource('token');
    expect(invokeCommand).toHaveBeenNthCalledWith(1, 'check_markdown_source', {
      sourceToken: 'token',
      password: 'pw',
    });
    expect(invokeCommand).toHaveBeenNthCalledWith(2, 'check_markdown_source', {
      sourceToken: 'token',
      password: null,
    });
  });

  it('tells a wrong password from a missing one', async () => {
    const converter = createTauriMarkdownConverter(async () => {
      throw { code: 'incorrectPassword', message: 'That password was incorrect.' };
    });
    await expect(converter.checkSource('token', { password: 'x' })).rejects.toMatchObject({
      code: 'incorrectPassword',
    });
  });

  it('converts automatically by id, stopping after the page or at once', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    let finish: () => void = () => undefined;
    const converter = createTauriMarkdownConverter(async (command, args) => {
      calls.push([command, args ?? {}]);
      if (command !== 'convert_markdown_automatically') return true as never;
      return new Promise<void>((resolve) => {
        finish = resolve;
      }).then(() => ({ waitingForPower: true })) as never;
    });
    const stop = new AbortController();
    const pause = new AbortController();
    const running = converter.convertAutomatically('s', {
      firstPages: 50,
      signal: stop.signal,
      pause: pause.signal,
    });
    pause.abort();
    stop.abort();
    finish();
    expect(await running).toEqual({ waitingForPower: true });
    const conversionId = calls[0]?.[1].conversionId;
    expect(calls).toEqual([
      ['convert_markdown_automatically', { sourceToken: 's', firstPages: 50, conversionId }],
      ['pause_markdown_conversion', { conversionId }],
      ['cancel_markdown_conversion', { conversionId }],
    ]);
  });

  it('asks native about the power', async () => {
    const invokeCommand = vi.fn(async () => true as never);
    expect(await createTauriMarkdownConverter(invokeCommand).onBattery()).toBe(true);
    expect(invokeCommand).toHaveBeenCalledWith('computer_on_battery', {});
  });
});
