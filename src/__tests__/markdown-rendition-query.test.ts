// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';
import type { DocumentContent } from '../reader/document-content';
import type { DocumentRuntime } from '../reader/document-queries';
import {
  MarkdownConversionError,
  type MarkdownConverter,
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
    exportMarkdown: vi.fn(async () => ({ pageCount: 2, notConverted: [2] })),
    ...overrides,
  };
}

function runtime(saveSource: string | null = 'source-1'): DocumentRuntime {
  const content = { pageCount: 2, destroy: vi.fn(async () => undefined) } as unknown as DocumentContent;
  return {
    content,
    ...(saveSource ? { saveSource } : {}),
    destroy: vi.fn(async () => undefined),
    renderThumbnail: vi.fn(async () => document.createElement('canvas')),
  };
}

async function openReader(converter: MarkdownConverter | undefined, documentRuntime = runtime()) {
  const reader = createReaderActions({
    initialSession: { schemaVersion: 3, activeDocumentPath: DOCUMENT.filePath, documents: [DOCUMENT] },
    projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn(), closeDocument: vi.fn() },
    persist: vi.fn(),
    markdownConverter: converter,
  });
  await reader.dispatch({ type: 'registerDocument', document: DOCUMENT, runtime: documentRuntime });
  return reader;
}

describe('Document Query: Markdown Rendition', () => {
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
      rendition: vi.fn(() => new Promise<MarkdownRendition>((resolve) => { finish = resolve; })),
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
