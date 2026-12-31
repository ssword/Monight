// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';
import type { DocumentContent } from '../reader/document-content';
import type { DocumentRuntime } from '../reader/document-queries';
import type { MarkdownExportRequest } from '../reader/markdown-actions';
import {
  MarkdownConversionError,
  type MarkdownConversionOptions,
  type MarkdownConversionOutcome,
  type MarkdownConverter,
  type MarkdownExportOutcome,
  type MarkdownRendition,
} from '../reader/markdown-rendition';
import { createReaderActions } from '../reader/reader-actions';

const DOCUMENT = {
  filePath: '/docs/report.pdf',
  title: 'report.pdf',
  readingPosition: { page: 1, location: 0 },
} as const;

const RENDITION: MarkdownRendition = {
  pageCount: 2,
  pages: [
    { page: 1, status: 'converted', markdown: '# Title', source: 'textLayer', confidence: null },
    { page: 2, status: 'notConverted', markdown: '', source: null, confidence: null },
  ],
};

function fakeConverter(overrides: Partial<MarkdownConverter> = {}): MarkdownConverter {
  return {
    rendition: vi.fn(async () => RENDITION),
    chooseDestination: vi.fn(async () => null),
    releaseDestination: vi.fn(async () => undefined),
    checkSource: vi.fn(async () => ({ pageCount: 2, passwordProtected: false })),
    missingPages: vi.fn(async () => ({ pageCount: 2, missingPages: [2] })),
    recognizeAll: vi.fn(async () => false),
    convertPages: vi.fn(async () => ({
      pageCount: 2,
      convertedPages: 1,
      notConverted: [],
      notStored: [2],
      lowConfidence: [],
    })),
    convertAutomatically: vi.fn(async () => ({ waitingForPower: false })),
    onBattery: vi.fn(async () => false),
    exportMarkdown: vi.fn(async () => ({
      passwordProtected: false,
      pageCount: 2,
      notConverted: [2],
      lowConfidence: [],
    })),
    ...overrides,
  };
}

function runtime(saveSource: string | null = 'source-1'): DocumentRuntime {
  const content = {
    pageCount: 2,
    destroy: vi.fn(async () => undefined),
  } as unknown as DocumentContent;
  return {
    content,
    ...(saveSource ? { saveSource } : {}),
    destroy: vi.fn(async () => undefined),
    renderThumbnail: vi.fn(async () => document.createElement('canvas')),
  };
}

async function openReader(converter: MarkdownConverter | undefined, documentRuntime = runtime()) {
  const reader = createReaderActions({
    initialSession: {
      schemaVersion: 3,
      activeDocumentPath: DOCUMENT.filePath,
      documents: [DOCUMENT],
    },
    projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn(), closeDocument: vi.fn() },
    persist: vi.fn(),
    markdownConverter: converter,
  });
  await reader.dispatch({ type: 'registerDocument', document: DOCUMENT, runtime: documentRuntime });
  return reader;
}

/** Dispatches the export and answers with what was written, or null when nothing was. */
async function exportMarkdown(
  reader: Awaited<ReturnType<typeof openReader>>,
  request: MarkdownExportRequest,
): Promise<MarkdownExportOutcome | null> {
  let exported: MarkdownExportOutcome | null = null;
  const outcome = await reader.dispatch({
    ...request,
    type: 'exportMarkdown',
    filePath: DOCUMENT.filePath,
    onExported: (written) => {
      exported = written;
    },
  });
  if (outcome.status === 'failure') throw outcome.error;
  return exported;
}

async function convertMarkdown(
  reader: Awaited<ReturnType<typeof openReader>>,
  options: MarkdownConversionOptions = {},
): Promise<MarkdownConversionOutcome | null> {
  let converted: MarkdownConversionOutcome | null = null;
  const outcome = await reader.dispatch({
    ...options,
    type: 'convertMarkdown',
    filePath: DOCUMENT.filePath,
    onConverted: (stored) => {
      converted = stored;
    },
  });
  if (outcome.status === 'failure') throw outcome.error;
  return converted;
}

describe('Document Query: Markdown Rendition', () => {
  it('asks what the saved file remembers about recognizing every page, and passes on a new choice', async () => {
    const converter = fakeConverter({
      recognizeAll: vi.fn(async () => true),
      chooseDestination: vi.fn(async () => ({ token: 'dest-1', fileName: 'report.md' })),
    });
    const reader = await openReader(converter, runtime('saved-file-token'));
    const query = reader.query(DOCUMENT.filePath);

    expect(await query?.rememberedRecognizeAll()).toBe(true);
    expect(converter.recognizeAll).toHaveBeenCalledWith('saved-file-token');

    await exportMarkdown(reader, { fileName: 'report.md', recognizeAll: false });
    expect(converter.exportMarkdown).toHaveBeenCalledWith('saved-file-token', 'dest-1', {
      recognizeAll: false,
    });
  });

  it('returns each page with its number, status, Markdown, source and confidence, and changes no state', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter);
    const before = reader.snapshot();

    const rendition = await reader.query(DOCUMENT.filePath)?.markdownRendition();

    expect(rendition).toEqual(RENDITION);
    expect(reader.snapshot()).toEqual(before);
  });

  it('converts the saved file the source token names, not the live Document', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter, runtime('saved-file-token'));

    await reader.query(DOCUMENT.filePath)?.markdownRendition({ pages: [2] });

    expect(converter.rendition).toHaveBeenCalledWith('saved-file-token', { pages: [2] });
  });

  it('returns a copy the caller may change', async () => {
    const reader = await openReader(fakeConverter());
    const first = await reader.query(DOCUMENT.filePath)?.markdownRendition();
    (first?.pages[0] as { markdown: string }).markdown = 'changed';

    const second = await reader.query(DOCUMENT.filePath)?.markdownRendition();
    expect(second?.pages[0]?.markdown).toBe('# Title');
  });

  it('is empty without asking the converter when the Document has no saved file', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter, runtime(null));

    await expect(reader.query(DOCUMENT.filePath)?.markdownRendition()).resolves.toEqual({
      pageCount: 0,
      pages: [],
    });
    expect(converter.rendition).not.toHaveBeenCalled();
  });

  it('is empty when no converter is installed', async () => {
    const reader = await openReader(undefined);
    const rendition = await reader.query(DOCUMENT.filePath)?.markdownRendition();
    expect(rendition?.pages).toEqual([]);
  });

  it('returns nothing once the Document closes while converting', async () => {
    let finish: (value: MarkdownRendition) => void = () => undefined;
    const converter = fakeConverter({
      rendition: vi.fn(
        () =>
          new Promise<MarkdownRendition>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const reader = await openReader(converter);
    const pending = reader.query(DOCUMENT.filePath)?.markdownRendition();
    await reader.dispatch({ type: 'removeDocument', filePath: DOCUMENT.filePath });
    finish(RENDITION);

    await expect(pending).resolves.toEqual({ pageCount: 0, pages: [] });
  });

  it('rejects with the converter error when conversion fails', async () => {
    const converter = fakeConverter({
      rendition: vi.fn(async () => {
        throw new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying.');
      }),
    });
    const reader = await openReader(converter);

    await expect(reader.query(DOCUMENT.filePath)?.markdownRendition()).rejects.toMatchObject({
      code: 'copyProhibited',
    });
  });
});

describe('Reader Actions: exporting the Markdown Rendition', () => {
  const destination = { token: 'dest-1', fileName: 'report.md' };

  it('writes the saved file to the chosen destination and reports the pages not converted', async () => {
    const converter = fakeConverter({ chooseDestination: vi.fn(async () => destination) });
    const reader = await openReader(converter, runtime('saved-file-token'));
    const before = reader.snapshot();

    const outcome = await exportMarkdown(reader, { fileName: 'report.md' });

    expect(converter.chooseDestination).toHaveBeenCalledWith('report.md');
    expect(converter.exportMarkdown).toHaveBeenCalledWith('saved-file-token', 'dest-1', {});
    expect(outcome).toEqual({
      passwordProtected: false,
      pageCount: 2,
      notConverted: [2],
      lowConfidence: [],
    });
    expect(reader.snapshot()).toEqual(before);
  });

  it('does nothing when the reader cancels the save dialog', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter);

    await expect(exportMarkdown(reader, { fileName: 'report.md' })).resolves.toBeNull();
    expect(converter.exportMarkdown).not.toHaveBeenCalled();
  });

  it('releases the destination and writes nothing when the Document closes during the dialog', async () => {
    let choose: (value: typeof destination) => void = () => undefined;
    const converter = fakeConverter({
      chooseDestination: vi.fn(
        () =>
          new Promise<typeof destination>((resolve) => {
            choose = resolve;
          }),
      ),
    });
    const reader = await openReader(converter);
    const pending = exportMarkdown(reader, { fileName: 'report.md' });
    await vi.waitFor(() => expect(converter.chooseDestination).toHaveBeenCalled());
    await reader.dispatch({ type: 'removeDocument', filePath: DOCUMENT.filePath });
    choose(destination);

    await expect(pending).resolves.toBeNull();
    expect(converter.releaseDestination).toHaveBeenCalledWith('dest-1');
    expect(converter.exportMarkdown).not.toHaveBeenCalled();
  });

  it('rejects with the converter error, such as a PDF that prohibits copying', async () => {
    const converter = fakeConverter({
      chooseDestination: vi.fn(async () => destination),
      exportMarkdown: vi.fn(async () => {
        throw new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying.');
      }),
    });
    const reader = await openReader(converter);

    await expect(exportMarkdown(reader, { fileName: 'report.md' })).rejects.toMatchObject({
      code: 'copyProhibited',
      message: 'This PDF prohibits copying.',
    });
  });

  it('converts only the chosen pages and reports progress starting at zero', async () => {
    const converter = fakeConverter({ chooseDestination: vi.fn(async () => destination) });
    const reader = await openReader(converter);
    const progress: number[] = [];
    const controller = new AbortController();

    await exportMarkdown(reader, {
      fileName: 'report.md',
      pages: [2, 3],
      signal: controller.signal,
      onProgress: (done) => progress.push(done),
    });

    expect(progress).toEqual([0]);
    expect(converter.exportMarkdown).toHaveBeenCalledWith(
      'source-1',
      'dest-1',
      expect.objectContaining({ pages: [2, 3], signal: controller.signal }),
    );
  });

  it('releases the destination and converts nothing when the export is cancelled during the save dialog', async () => {
    let choose: (value: typeof destination) => void = () => undefined;
    const converter = fakeConverter({
      chooseDestination: vi.fn(
        () =>
          new Promise<typeof destination>((resolve) => {
            choose = resolve;
          }),
      ),
    });
    const reader = await openReader(converter);
    const controller = new AbortController();
    const pending = exportMarkdown(reader, { fileName: 'report.md', signal: controller.signal });
    await vi.waitFor(() => expect(converter.chooseDestination).toHaveBeenCalled());
    controller.abort();
    choose(destination);

    await expect(pending).resolves.toBeNull();
    await vi.waitFor(() => expect(converter.releaseDestination).toHaveBeenCalledWith('dest-1'));
    expect(converter.releaseDestination).toHaveBeenCalledWith('dest-1');
    expect(converter.exportMarkdown).not.toHaveBeenCalled();
  });

  describe('password-protected Documents', () => {
    const needsPassword = (right: string, copyProhibited = false) =>
      vi.fn(async (_token: string, options: { password?: string } = {}) => {
        if (options.password === undefined) {
          throw new MarkdownConversionError('passwordRequired', 'Password needed.');
        }
        if (options.password !== right) {
          throw new MarkdownConversionError('incorrectPassword', 'Wrong password.');
        }
        if (copyProhibited) {
          throw new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying.');
        }
        return { pageCount: 2, passwordProtected: true };
      });

    it('asks for the password before the save dialog and exports with it', async () => {
      const order: string[] = [];
      const converter = fakeConverter({
        checkSource: needsPassword('s3cret'),
        chooseDestination: vi.fn(async () => {
          order.push('save dialog');
          return destination;
        }),
        exportMarkdown: vi.fn(async () => ({
          passwordProtected: true,
          pageCount: 2,
          notConverted: [],
          lowConfidence: [],
        })),
      });
      const requestPassword = vi.fn(async () => {
        order.push('password');
        return 's3cret';
      });
      const reader = await openReader(converter);

      const outcome = await exportMarkdown(reader, { fileName: 'report.md', requestPassword });

      expect(order).toEqual(['password', 'save dialog']);
      expect(requestPassword).toHaveBeenCalledWith('required');
      expect(converter.exportMarkdown).toHaveBeenCalledWith('source-1', 'dest-1', {
        password: 's3cret',
      });
      expect(outcome?.passwordProtected).toBe(true);
    });

    it('allows another try after a wrong password', async () => {
      const converter = fakeConverter({
        checkSource: needsPassword('s3cret'),
        chooseDestination: vi.fn(async () => destination),
      });
      const answers = ['wrong', 's3cret'];
      const requestPassword = vi.fn(async () => answers.shift() ?? null);
      const reader = await openReader(converter);

      await exportMarkdown(reader, { fileName: 'r.md', requestPassword });

      expect(requestPassword.mock.calls).toEqual([['required'], ['incorrect']]);
      expect(converter.exportMarkdown).toHaveBeenCalledTimes(1);
    });

    it('ends quietly, with no dialog and no export, when the reader cancels the password', async () => {
      const converter = fakeConverter({ checkSource: needsPassword('s3cret') });
      const reader = await openReader(converter);

      await expect(
        exportMarkdown(reader, { fileName: 'r.md', requestPassword: async () => null }),
      ).resolves.toBeNull();
      expect(converter.chooseDestination).not.toHaveBeenCalled();
      expect(converter.exportMarkdown).not.toHaveBeenCalled();
    });

    it('refuses a protected Document that prohibits copying once it is opened', async () => {
      const converter = fakeConverter({ checkSource: needsPassword('s3cret', true) });
      const reader = await openReader(converter);

      await expect(
        exportMarkdown(reader, { fileName: 'r.md', requestPassword: async () => 's3cret' }),
      ).rejects.toMatchObject({ code: 'copyProhibited' });
      expect(converter.chooseDestination).not.toHaveBeenCalled();
    });

    it('does not keep the password: each export asks again', async () => {
      const converter = fakeConverter({
        checkSource: needsPassword('s3cret'),
        chooseDestination: vi.fn(async () => destination),
      });
      const requestPassword = vi.fn(async () => 's3cret');
      const reader = await openReader(converter);

      await exportMarkdown(reader, { fileName: 'r.md', requestPassword });
      await exportMarkdown(reader, { fileName: 'r.md', requestPassword });

      expect(requestPassword).toHaveBeenCalledTimes(2);
    });
  });

  describe('stopping while the save dialog is open', () => {
    it('settles at once and releases the destination if the dialog is answered later', async () => {
      let answer: (value: typeof destination) => void = () => undefined;
      const converter = fakeConverter({
        chooseDestination: vi.fn(
          () =>
            new Promise<typeof destination>((resolve) => {
              answer = resolve;
            }),
        ),
      });
      const reader = await openReader(converter);
      const controller = new AbortController();
      const pending = exportMarkdown(reader, { fileName: 'r.md', signal: controller.signal });
      await vi.waitFor(() => expect(converter.chooseDestination).toHaveBeenCalled());

      controller.abort();
      await expect(pending).resolves.toBeNull();

      answer(destination);
      await Promise.resolve();
      await Promise.resolve();
      expect(converter.releaseDestination).toHaveBeenCalledWith('dest-1');
      expect(converter.exportMarkdown).not.toHaveBeenCalled();
    });
  });
});

describe('Document Query: converting the remaining pages', () => {
  it('asks about and converts the saved file, changing no state', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter, runtime('saved-file-token'));
    const before = reader.snapshot();
    const query = reader.query(DOCUMENT.filePath);

    await expect(query?.missingMarkdownPages()).resolves.toEqual({
      pageCount: 2,
      missingPages: [2],
    });
    await expect(convertMarkdown(reader, { pages: [2] })).resolves.toMatchObject({
      convertedPages: 1,
      notStored: [2],
    });

    expect(converter.missingPages).toHaveBeenCalledWith('saved-file-token');
    expect(converter.convertPages).toHaveBeenCalledWith('saved-file-token', { pages: [2] });
    expect(query?.savedVersion()).toBe('saved-file-token:0');
    expect(reader.snapshot()).toEqual(before);
  });

  it('converts the saved file automatically without changing state', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter, runtime('saved-file-token'));
    const before = reader.snapshot();
    const request = {
      firstPages: 50,
      signal: new AbortController().signal,
      pause: new AbortController().signal,
    };
    await reader.automaticConversionSource(DOCUMENT.filePath)?.convert(request);
    expect(converter.convertAutomatically).toHaveBeenCalledWith('saved-file-token', request);
    expect(reader.snapshot()).toEqual(before);
  });

  it('asks nothing of a Document with no saved file', async () => {
    const converter = fakeConverter();
    const reader = await openReader(converter, runtime(null));
    const query = reader.query(DOCUMENT.filePath);
    expect(query?.savedVersion()).toBeNull();
    await expect(query?.missingMarkdownPages()).resolves.toBeNull();
    await expect(convertMarkdown(reader)).resolves.toBeNull();
    expect(converter.convertPages).not.toHaveBeenCalled();
  });
});
