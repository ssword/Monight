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
    const converter = createTauriMarkdownConverter(async () => {
      throw 'Source Document is no longer authorized';
    });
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
});
