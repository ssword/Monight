import { describe, expect, it } from 'vitest';
import { createMarkdownConvertFlow } from '../app/markdown-convert-flow';
import {
  MarkdownConversionError,
  type MarkdownConversionOutcome,
} from '../reader/markdown-rendition';
import { createRenditionCoordinator } from '../reader/rendition-coordinator';
import { dispatching } from './markdown-dispatch';

interface Call {
  options: { signal?: AbortSignal; onProgress?: (done: number) => void };
  resolve(outcome: MarkdownConversionOutcome | null): void;
  reject(error: unknown): void;
}

function setup() {
  const coordinator = createRenditionCoordinator();
  const calls: Call[] = [];
  const notices: [string, string][] = [];
  const checks: unknown[] = [];
  const records: unknown[] = [];
  const stopped: string[] = [];
  const flow = createMarkdownConvertFlow({
    coordinator,
    activeDocument: () => ({ filePath: '/docs/report.pdf', title: 'report.pdf', pageCount: 12 }),
    query: () => ({ savedVersion: () => '1:0' }),
    dispatch: dispatching(
      'convertMarkdown',
      (options: Call['options']) =>
        new Promise<MarkdownConversionOutcome | null>((resolve, reject) => {
          options.signal?.addEventListener('abort', () =>
            reject(new MarkdownConversionError('cancelled', 'cancelled')),
          );
          calls.push({ options, resolve, reject });
        }),
    ),
    notify: (message, kind) => notices.push([message, kind]),
    showPagesToCheck: (list) => checks.push(list),
    record: (filePath, result) => records.push([filePath, result]),
    recordStopped: (filePath) => stopped.push(filePath),
  });
  return { coordinator, flow, calls, notices, checks, records, stopped };
}

const outcome = (
  overrides: Partial<MarkdownConversionOutcome> = {},
): MarkdownConversionOutcome => ({
  pageCount: 12,
  convertedPages: 12,
  notConverted: [],
  notStored: [],
  lowConfidence: [],
  ...overrides,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Convert All Pages to Markdown', () => {
  it('shows progress over every page, stored ones counted, and says when it finishes', async () => {
    const { flow, calls, coordinator, notices, checks, records } = setup();
    const running = flow.start();
    await settle();
    expect(coordinator.activity()).toMatchObject({
      label: 'Converting report.pdf to Markdown',
      documentPath: '/docs/report.pdf',
      total: 12,
      done: 0,
    });
    calls[0]?.options.onProgress?.(7);
    expect(coordinator.activity()).toMatchObject({ done: 7 });
    calls[0]?.resolve(outcome({ convertedPages: 5 }));
    await running;
    expect(notices).toEqual([['Converted 5 pages to Markdown.', 'info']]);
    // An empty list takes down the Document's older one.
    expect(checks).toEqual([
      {
        filePath: '/docs/report.pdf',
        title: 'report.pdf',
        failed: [],
        lowConfidence: [],
        madeFile: false,
      },
    ]);
    expect(records).toEqual([
      [
        '/docs/report.pdf',
        { version: '1:0', notConverted: [], notStored: [], wholeDocument: true },
      ],
    ]);
  });

  it('says so when there was nothing left to convert', async () => {
    const { flow, calls, notices } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.resolve(outcome({ convertedPages: 0 }));
    await running;
    expect(notices).toEqual([['All 12 pages are already converted.', 'info']]);
  });

  it('lists the pages to check, saying no file was made', async () => {
    const { flow, calls, notices, checks } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.resolve(outcome({ convertedPages: 11, notConverted: [4], lowConfidence: [9] }));
    await running;
    expect(notices[0]?.[0]).toBe(
      'Converted 11 pages to Markdown. 1 page could not be converted (page 4). 1 page may contain errors. See the list of pages to check.',
    );
    expect(checks).toEqual([
      {
        filePath: '/docs/report.pdf',
        title: 'report.pdf',
        failed: [4],
        lowConfidence: [9],
        madeFile: false,
      },
    ]);
  });

  it.each([
    [
      [3],
      'Converted 12 pages to Markdown, but the text of 1 page couldn’t be stored. You can run Convert All Pages to Markdown again.',
    ],
    [
      [1, 3],
      'Converted 12 pages to Markdown, but the text of 2 pages couldn’t be stored. You can run Convert All Pages to Markdown again.',
    ],
  ])('says when converted pages were not stored (%#)', async (notStored, message) => {
    const { flow, calls, notices, checks } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.resolve(outcome({ notStored }));
    await running;
    expect(notices).toEqual([[message, 'error']]);
    // They converted, so they are not pages to check.
    expect(checks).toMatchObject([{ failed: [], lowConfidence: [] }]);
  });

  it('records pages that were not stored as missing, apart from those that failed', async () => {
    const { flow, calls, records } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.resolve(outcome({ convertedPages: 11, notConverted: [4], notStored: [9, 2] }));
    await running;
    expect(records).toEqual([
      [
        '/docs/report.pdf',
        { version: '1:0', notConverted: [4], notStored: [9, 2], wholeDocument: true },
      ],
    ]);
  });

  it('says which pages are kept when cancelled', async () => {
    const { flow, coordinator, notices } = setup();
    const running = flow.start();
    await settle();
    await coordinator.cancel();
    await running;
    expect(notices).toEqual([['Conversion cancelled. Pages already stored are kept.', 'info']]);
  });

  it.each([
    [
      new MarkdownConversionError('crashed', 'The converter stopped unexpectedly.'),
      'The converter stopped unexpectedly. Pages already stored are kept.',
    ],
    [
      new MarkdownConversionError('copyProhibited', 'This PDF prohibits copying its text.'),
      'This PDF prohibits copying its text.',
    ],
    [
      new MarkdownConversionError('passwordRequired', 'Enter its password to export it.'),
      'This PDF is password-protected, so its text can’t be stored. Use File ▸ Export as Markdown… instead.',
    ],
  ])('explains a failure (%#)', async (error, message) => {
    const { flow, calls, notices } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.reject(error);
    await running;
    expect(notices).toEqual([[message, 'error']]);
  });

  it.each([
    'crashed',
    'timedOut',
    'unreadable',
  ] as const)('notes a run that the converter could not get through: %s', async (code) => {
    const { flow, calls, stopped } = setup();
    const running = flow.start();
    await settle();
    calls[0]?.reject(new MarkdownConversionError(code, 'no'));
    await running;
    expect(stopped).toEqual(code === 'unreadable' ? [] : ['/docs/report.pdf']);
  });

  it('cannot run at the same time as an export', async () => {
    const { flow, coordinator, calls, notices } = setup();
    coordinator.start({
      kind: 'export',
      label: 'Exporting',
      documentPath: '/docs/other.pdf',
      run: () => new Promise(() => undefined),
    });
    await flow.start();
    expect(calls).toHaveLength(0);
    expect(notices).toEqual([
      ['An export is already running. Wait for it or cancel it first.', 'info'],
    ]);
  });
});
