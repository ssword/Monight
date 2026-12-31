import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMarkdownConversionStatus } from '../app/markdown-conversion-status';
import { MarkdownConversionError, type MarkdownMissingPages } from '../reader/markdown-rendition';
import { createRenditionCoordinator } from '../reader/rendition-coordinator';

function setup() {
  const coordinator = createRenditionCoordinator();
  const documents = new Map<string, { version: string; missing: number[] | Error }>([
    ['/a.pdf', { version: '1:0', missing: [1, 2, 3] }],
    ['/b.pdf', { version: '2:0', missing: [] }],
  ]);
  let active: string | null = '/a.pdf';
  const asked: string[] = [];
  const changes = vi.fn();
  const status = createMarkdownConversionStatus({
    coordinator,
    activeDocument: () => {
      if (!active) return null;
      const filePath = active;
      const document = documents.get(filePath);
      if (!document) return null;
      return {
        filePath,
        version: document.version,
        missingPages: async (): Promise<MarkdownMissingPages> => {
          asked.push(filePath);
          if (document.missing instanceof Error) throw document.missing;
          return { pageCount: 3, missingPages: [...document.missing] };
        },
      };
    },
    onChange: changes,
    settleMs: 1000,
  });
  const show = (filePath: string | null) => {
    active = filePath;
    status.update();
  };
  const settle = () => vi.advanceTimersByTimeAsync(1000);
  /** Runs a job for the Document, as an export or a conversion would. */
  const job = async (documentPath: string) => {
    const started = coordinator.start({
      kind: 'export',
      label: 'Exporting',
      documentPath,
      run: async () => undefined,
    });
    if (started.accepted) await started.result;
  };
  return { status, coordinator, documents, asked, changes, show, settle, job };
}

describe('whether there are pages left to convert', () => {
  it('asks again after automatic conversion may have stored pages', async () => {
    vi.useFakeTimers();
    const { status, asked, documents, show, settle } = setup();
    show('/a.pdf');
    await settle();
    const document = documents.get('/a.pdf');
    if (document) document.missing = [];
    status.invalidate('/a.pdf');
    expect(status.current()).toEqual({ status: 'remaining' });
    await settle();
    expect(asked).toEqual(['/a.pdf', '/a.pdf']);
    expect(status.current()).toEqual({ status: 'complete' });
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is unknown until the reader has stayed on the Document, then asked once', async () => {
    const { status, asked, changes, show, settle } = setup();
    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(999);
    expect(asked).toEqual([]);
    expect(status.current()).toEqual({ status: 'unknown' });

    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual(['/a.pdf']);
    expect(status.current()).toEqual({ status: 'remaining' });
    expect(changes).toHaveBeenCalled();

    show('/a.pdf');
    await settle();
    expect(asked).toEqual(['/a.pdf']);
  });

  it('never asks about a Document the reader only passed by, and remembers answers', async () => {
    const { status, asked, show, settle } = setup();
    show('/a.pdf');
    show('/b.pdf');
    await settle();
    expect(asked).toEqual(['/b.pdf']);
    expect(status.current()).toEqual({ status: 'complete' });

    show('/a.pdf');
    await settle();
    show('/b.pdf');
    expect(status.current()).toEqual({ status: 'complete' });
    await settle();
    expect(asked).toEqual(['/b.pdf', '/a.pdf']);
  });

  it.each([
    'copyProhibited',
    'passwordRequired',
  ] as const)('reports what the native side refuses: %s', async (code) => {
    const { status, documents, show, settle } = setup();
    documents.set('/a.pdf', { version: '1:0', missing: new MarkdownConversionError(code, 'no') });
    show('/a.pdf');
    await settle();
    expect(status.current()).toEqual({ status: code });
  });

  it('stays unknown after any other failure, without asking again and again', async () => {
    const { status, documents, asked, show, settle } = setup();
    documents.set('/a.pdf', {
      version: '1:0',
      missing: new MarkdownConversionError('crashed', 'stopped'),
    });
    show('/a.pdf');
    await settle();
    show('/a.pdf');
    await settle();
    expect(status.current()).toEqual({ status: 'unknown' });
    expect(asked).toEqual(['/a.pdf']);
  });

  it('asks again after an export, a cancel or any other job on the Document', async () => {
    const { status, documents, asked, show, settle, job } = setup();
    show('/a.pdf');
    await settle();
    documents.set('/a.pdf', { version: '1:0', missing: [] });
    await job('/a.pdf');
    status.update();
    await settle();
    expect(asked).toEqual(['/a.pdf', '/a.pdf']);
    expect(status.current()).toEqual({ status: 'complete' });
  });

  it('asks again once the saved file changes, keeping the last answer until then', async () => {
    const { status, documents, show, settle } = setup();
    show('/b.pdf');
    await settle();
    documents.set('/b.pdf', { version: '2:1', missing: [2] });
    status.update();
    expect(status.current()).toEqual({ status: 'complete' });
    await settle();
    expect(status.current()).toEqual({ status: 'remaining' });
  });

  it('forgets every answer when stored text is cleared', async () => {
    const { status, documents, show, settle } = setup();
    show('/b.pdf');
    await settle();
    documents.set('/b.pdf', { version: '2:0', missing: [1, 2, 3] });
    status.storedTextCleared();
    expect(status.current()).toEqual({ status: 'unknown' });
    await settle();
    expect(status.current()).toEqual({ status: 'remaining' });
  });

  it('says when all that is left are pages that could not be converted before', async () => {
    const { status, documents, show, settle, job } = setup();
    show('/a.pdf');
    await settle();
    status.record('/a.pdf', { version: '1:0', notConverted: [2], wholeDocument: true });
    expect(status.current()).toEqual({ status: 'retry', pages: 1 });

    // Still so after an export reports the same page.
    documents.set('/a.pdf', { version: '1:0', missing: [2] });
    await job('/a.pdf');
    status.record('/a.pdf', { version: '1:0', notConverted: [2], wholeDocument: false });
    status.update();
    await settle();
    expect(status.current()).toEqual({ status: 'retry', pages: 1 });

    // Not so once other pages are missing too.
    documents.set('/a.pdf', { version: '1:1', missing: [1, 2] });
    status.update();
    await settle();
    expect(status.current()).toEqual({ status: 'remaining' });
  });

  it('keeps the command available while converted pages are not stored', async () => {
    const { status, documents, show, settle, job } = setup();
    show('/a.pdf');
    await settle();
    status.record('/a.pdf', {
      version: '1:0',
      notConverted: [],
      notStored: [1, 3],
      wholeDocument: true,
    });
    expect(status.current()).toEqual({ status: 'remaining' });

    // As a fresh question about the same pages finds.
    documents.set('/a.pdf', { version: '1:0', missing: [1, 3] });
    await job('/a.pdf');
    status.update();
    await settle();
    expect(status.current()).toEqual({ status: 'remaining' });
  });

  it('counts pages that were not stored as missing, not as failed', async () => {
    const { status, show, settle } = setup();
    show('/a.pdf');
    await settle();
    status.record('/a.pdf', {
      version: '1:0',
      notConverted: [2],
      notStored: [3],
      wholeDocument: true,
    });
    // Page 3 converted, so a retry of failures alone is not all that is left.
    expect(status.current()).toEqual({ status: 'remaining' });
  });

  it('offers a retry after a run that crashed on what was left', async () => {
    const { status, documents, show, settle, job } = setup();
    show('/a.pdf');
    await settle();
    documents.set('/a.pdf', { version: '1:0', missing: [3] });
    await job('/a.pdf');
    status.recordStopped('/a.pdf');
    await settle();
    expect(status.current()).toEqual({ status: 'retry', pages: 1 });
  });

  it('does not ask while a job is running', async () => {
    const { coordinator, asked, show, settle } = setup();
    coordinator.start({
      kind: 'export',
      label: 'Exporting',
      documentPath: '/b.pdf',
      run: ({ signal }) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined))),
    });
    show('/a.pdf');
    await settle();
    expect(asked).toEqual([]);
    await coordinator.cancel();
    await settle();
    expect(asked).toEqual(['/a.pdf']);
  });

  it('knows a copy restriction only for the saved version it was answered about', async () => {
    const { status, documents, show, settle } = setup();
    documents.set('/a.pdf', {
      version: '1:0',
      missing: new MarkdownConversionError('copyProhibited', 'no'),
    });
    show('/a.pdf');
    expect(status.copyProhibited()).toBe(false);
    await settle();
    expect(status.copyProhibited()).toBe(true);
    show('/b.pdf');
    expect(status.copyProhibited()).toBe(false);
    show(null);
    expect(status.copyProhibited()).toBe(false);

    documents.set('/a.pdf', { version: '1:1', missing: [1] });
    show('/a.pdf');
    expect(status.copyProhibited()).toBe(false);
  });

  /** A check of /a.pdf that answers only when told to, with /b.pdf already converted. */
  function closingMidCheck() {
    const coordinator = createRenditionCoordinator();
    let answer = () => {};
    let active: string | null = '/a.pdf';
    const asked: string[] = [];
    const changes = vi.fn();
    const status = createMarkdownConversionStatus({
      coordinator,
      activeDocument: () => {
        const filePath = active;
        if (!filePath) return null;
        return {
          filePath,
          version: '1:0',
          missingPages: () => {
            asked.push(filePath);
            if (filePath === '/b.pdf') return Promise.resolve({ pageCount: 3, missingPages: [] });
            // Null is what a Document that closed meanwhile answers.
            return new Promise<null>((resolve) => {
              answer = () => resolve(null);
            });
          },
        };
      },
      onChange: changes,
      settleMs: 1000,
    });
    const show = (filePath: string | null) => {
      active = filePath;
      status.update();
    };
    return { status, asked, changes, show, answer: () => answer() };
  }

  it('asks about the Document that became active while a closed one was being asked', async () => {
    const { status, asked, changes, show, answer } = closingMidCheck();
    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(1000);
    status.documentsChanged(['/b.pdf']);
    show('/b.pdf');
    answer();
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toEqual(['/a.pdf', '/b.pdf']);
    expect(status.current()).toEqual({ status: 'complete' });
    expect(changes).toHaveBeenCalled();
  });

  it('asks again about a Document closed and reopened while it was being asked', async () => {
    const { status, asked, show, answer } = closingMidCheck();
    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(1000);
    status.documentsChanged([]);
    show('/a.pdf');
    status.documentsChanged(['/a.pdf']);
    answer();
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toEqual(['/a.pdf', '/a.pdf']);
  });

  it('asks nothing more once the last Document closed mid-check', async () => {
    const { status, asked, show, answer } = closingMidCheck();
    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(1000);
    status.documentsChanged([]);
    show(null);
    answer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toEqual(['/a.pdf']);
  });

  it('does not keep asking a Document that answers null while still active', async () => {
    const { asked, show, answer } = closingMidCheck();
    show('/a.pdf');
    await vi.advanceTimersByTimeAsync(1000);
    answer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toEqual(['/a.pdf']);
  });
});
