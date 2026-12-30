import { describe, expect, it, vi } from 'vitest';
import { createMarkdownExportFlow } from '../app/markdown-export-flow';
import { MarkdownConversionError, type MarkdownExportOutcome } from '../reader/markdown-rendition';
import { createRenditionCoordinator } from '../reader/rendition-coordinator';
import { dispatching } from './markdown-dispatch';

interface ExportCall {
  options: {
    fileName: string;
    pages?: readonly number[];
    recognizeAll?: boolean;
    signal?: AbortSignal;
    onProgress?: (done: number) => void;
  };
  resolve(outcome: MarkdownExportOutcome | null): void;
  reject(error: unknown): void;
}

function setup({
  range = { ok: true as const, pages: null, count: 12 } as unknown,
  honourAbort = true,
  remembered = false as boolean | null,
} = {}) {
  const coordinator = createRenditionCoordinator();
  const exportCalls: ExportCall[] = [];
  const notices: [string, string][] = [];
  const checks: unknown[] = [];
  const requestRange = vi.fn(
    async (_request: {
      pageCount: number;
      signal: AbortSignal;
      recognizeAll: Promise<boolean | null>;
    }) => range,
  );
  const flow = createMarkdownExportFlow({
    coordinator,
    activeDocument: () => ({ filePath: '/docs/report.pdf', title: 'report.pdf', pageCount: 12 }),
    query: () => ({ rememberedRecognizeAll: async () => remembered }),
    dispatch: dispatching(
      'exportMarkdown',
      (options: ExportCall['options']) =>
        new Promise<MarkdownExportOutcome | null>((resolve, reject) => {
          if (honourAbort) {
            options.signal?.addEventListener('abort', () =>
              reject(new MarkdownConversionError('cancelled', 'The export was cancelled.')),
            );
          }
          exportCalls.push({ options, resolve, reject });
        }),
    ),
    requestRange: requestRange as never,
    requestPassword: async () => null,
    notify: (message, kind) => notices.push([message, kind]),
    showPagesToCheck: (list) => checks.push(list),
  });
  return { coordinator, flow, exportCalls, notices, requestRange, checks };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Export as Markdown flow', () => {
  it('exports every page by default, named after the Document, and says what it wrote', async () => {
    const { flow, exportCalls, notices, requestRange } = setup();
    const running = flow.start();
    await settle();
    expect(requestRange).toHaveBeenCalledWith(expect.objectContaining({ pageCount: 12 }));
    expect(exportCalls[0]?.options.fileName).toBe('report.md');
    expect(exportCalls[0]?.options.pages).toBeUndefined();
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [],
      lowConfidence: [],
    });
    await running;
    expect(notices).toEqual([['Exported 12 pages as Markdown.', 'info']]);
  });

  it('converts only the chosen range and mentions pages that could not be converted', async () => {
    const { flow, exportCalls, notices } = setup({
      range: { ok: true, pages: [3, 4, 5], count: 3 },
    });
    const running = flow.start();
    await settle();
    expect(exportCalls[0]?.options.pages).toEqual([3, 4, 5]);
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 3,
      notConverted: [4],
      lowConfidence: [],
    });
    await running;
    expect(notices[0]?.[0]).toBe(
      'Exported 3 pages as Markdown. 1 page could not be converted (page 4). See the list of pages to check.',
    );
  });

  it('shows no counts while the text is being read, then pages done of the range', async () => {
    const { flow, exportCalls, coordinator } = setup({
      range: { ok: true, pages: [3, 4, 5], count: 3 },
    });
    void flow.start();
    await settle();
    expect(coordinator.activity()).toMatchObject({ status: 'running', total: null });
    exportCalls[0]?.options.onProgress?.(0);
    expect(coordinator.activity()).toMatchObject({ total: 3, done: 0 });
    exportCalls[0]?.options.onProgress?.(2);
    expect(coordinator.activity()).toMatchObject({ total: 3, done: 2 });
  });

  it('does nothing visible when the reader dismisses the dialog or the save dialog', async () => {
    const dismissed = setup({ range: null });
    await dismissed.flow.start();
    expect(dismissed.exportCalls).toHaveLength(0);
    expect(dismissed.notices).toEqual([]);
    expect(dismissed.coordinator.activity()).toEqual({ status: 'idle' });

    const { flow, exportCalls, notices, coordinator } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.resolve(null);
    await running;
    expect(notices).toEqual([]);
    expect(coordinator.activity()).toEqual({ status: 'idle' });
  });

  it('refuses a second export while one runs, and says so', async () => {
    const { flow, exportCalls, notices } = setup();
    const first = flow.start();
    await settle();
    await flow.start();
    expect(notices).toEqual([
      ['An export is already running. Wait for it or cancel it first.', 'info'],
    ]);
    expect(exportCalls).toHaveLength(1);
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [],
      lowConfidence: [],
    });
    await first;
  });

  it('cancel stops the conversion and says nothing was saved', async () => {
    const { flow, exportCalls, notices, coordinator } = setup();
    const running = flow.start();
    await settle();
    await coordinator.cancel();
    await running;
    expect(exportCalls[0]?.options.signal?.aborted).toBe(true);
    expect(notices).toEqual([['Export cancelled. No file was saved.', 'info']]);
  });

  it('closing the Document stops the export; switching to another Document does not', async () => {
    const { flow, exportCalls, coordinator, notices } = setup();
    const running = flow.start();
    await settle();
    coordinator.documentsChanged(['/docs/report.pdf', '/docs/other.pdf']);
    expect(exportCalls[0]?.options.signal?.aborted).toBe(false);
    coordinator.documentsChanged(['/docs/other.pdf']);
    await running;
    expect(exportCalls[0]?.options.signal?.aborted).toBe(true);
    expect(notices[0]?.[0]).toMatch(/cancelled/i);
  });

  it('quitting stops an export that is still choosing pages', async () => {
    const coordinator = createRenditionCoordinator();
    let seen: AbortSignal | undefined;
    const flow = createMarkdownExportFlow({
      coordinator,
      activeDocument: () => ({ filePath: '/a.pdf', title: 'a.pdf', pageCount: 3 }),
      query: () => ({}),
      dispatch: vi.fn(),
      requestPassword: async () => null,
      requestRange: (request) =>
        new Promise((resolve) => {
          seen = request.signal;
          request.signal.addEventListener('abort', () => resolve(null));
        }),
      notify: () => undefined,
      showPagesToCheck: () => undefined,
    });
    const running = flow.start();
    await settle();
    await coordinator.cancelAll();
    await running;
    expect(seen?.aborted).toBe(true);
  });

  it('hands the password prompt the document name and the signal, so quitting closes it', async () => {
    const coordinator = createRenditionCoordinator();
    const prompts: { fileName: string; reason: string; signal: AbortSignal }[] = [];
    const flow = createMarkdownExportFlow({
      coordinator,
      activeDocument: () => ({ filePath: '/a.pdf', title: 'a.pdf', pageCount: 3 }),
      query: () => ({}),
      dispatch: dispatching(
        'exportMarkdown',
        async (
          options: ExportCall['options'] & {
            requestPassword?: (reason: 'incorrect') => Promise<string | null>;
          },
        ) => {
          await options.requestPassword?.('incorrect');
          return null;
        },
      ),
      requestPassword: (request) =>
        new Promise((resolve) => {
          prompts.push(request);
          request.signal.addEventListener('abort', () => resolve(null));
        }),
      requestRange: async () => ({ ok: true, pages: null, count: 3 }),
      notify: () => undefined,
      showPagesToCheck: () => undefined,
    });
    const running = flow.start();
    await settle();
    expect(prompts).toMatchObject([{ fileName: 'a.pdf', reason: 'incorrect' }]);
    await coordinator.cancelAll();
    await running;
    expect(prompts[0]?.signal.aborted).toBe(true);
  });

  it('explains a conversion failure instead of staying silent', async () => {
    const { flow, exportCalls, notices } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.reject(
      new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying.'),
    );
    await running;
    expect(notices).toEqual([['This PDF prohibits copying.', 'error']]);
  });

  it('reports an export that finished just as the cancel arrived as exported', async () => {
    const { flow, exportCalls, notices, coordinator } = setup({ honourAbort: false });
    const running = flow.start();
    await settle();
    const cancelling = coordinator.cancel();
    // The native side had already published the file, so the call resolves normally.
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [],
      lowConfidence: [],
    });
    await Promise.all([running, cancelling]);
    expect(notices[notices.length - 1]).toEqual(['Exported 12 pages as Markdown.', 'info']);
  });

  it('lists pages to check after an export, failed pages apart from doubtful ones', async () => {
    const { flow, exportCalls, notices, checks } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [4],
      lowConfidence: [2, 3, 9],
    });
    await running;
    expect(checks).toEqual([
      {
        filePath: '/docs/report.pdf',
        title: 'report.pdf',
        failed: [4],
        lowConfidence: [2, 3, 9],
      },
    ]);
    expect(notices[0]?.[0]).toBe(
      'Exported 12 pages as Markdown. 1 page could not be converted (page 4). 3 pages may contain errors. See the list of pages to check.',
    );
  });

  it('reports an empty result when nothing needs checking', async () => {
    const { flow, exportCalls, notices } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [],
      lowConfidence: [],
    });
    await running;
    expect(notices).toEqual([['Exported 12 pages as Markdown.', 'info']]);
  });

  it('tells the list that an export of this Document has nothing to check, so an old list goes', async () => {
    const { flow, exportCalls, checks } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.resolve({
      passwordProtected: false,
      pageCount: 12,
      notConverted: [],
      lowConfidence: [],
    });
    await running;
    expect(checks).toEqual([
      { filePath: '/docs/report.pdf', title: 'report.pdf', failed: [], lowConfidence: [] },
    ]);
  });

  it('shows no list for a cancelled or failed export', async () => {
    const { flow, exportCalls, checks } = setup();
    const running = flow.start();
    await settle();
    exportCalls[0]?.reject(new MarkdownConversionError('crashed', 'The converter stopped.'));
    await running;
    expect(checks).toEqual([]);
  });

  it('asks the dialog with the Document’s remembered choice and exports what the reader chose', async () => {
    const { flow, exportCalls, requestRange } = setup({
      range: { ok: true, pages: null, count: 12, recognizeAll: true },
      remembered: false,
    });
    const running = flow.start();
    await settle();
    const request = requestRange.mock.calls[0]?.[0];
    expect(await request?.recognizeAll).toBe(false);
    expect(exportCalls[0]?.options.recognizeAll).toBe(true);
    exportCalls[0]?.reject(new Error('stop'));
    await running;
  });

  it('says nothing about the option when the reader left it alone', async () => {
    const { flow, exportCalls } = setup();
    const running = flow.start();
    await settle();
    expect(exportCalls[0]?.options).not.toHaveProperty('recognizeAll');
    exportCalls[0]?.reject(new Error('stop'));
    await running;
  });
});
