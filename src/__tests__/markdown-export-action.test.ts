import { describe, expect, it, vi } from 'vitest';
import type { DocumentRuntime } from '../reader/document-queries';
import { exportSavedDocument } from '../reader/markdown-actions';
import {
  MarkdownConversionError,
  type MarkdownConverter,
  type MarkdownSourceCheck,
} from '../reader/markdown-rendition';

/** An export whose look at the saved file is still under way. */
function inspecting() {
  let allow = () => {};
  let refuse = (_error: unknown) => {};
  const checkSource = vi.fn(
    () =>
      new Promise<MarkdownSourceCheck>((resolve, reject) => {
        allow = () => resolve({} as MarkdownSourceCheck);
        refuse = reject;
      }),
  );
  const chooseDestination = vi.fn(async () => ({ token: 'destination' }));
  const exportMarkdown = vi.fn();
  const requestPassword = vi.fn(async () => 'invented');
  const abort = new AbortController();
  let closed = false;
  const running = exportSavedDocument(
    {
      runtime: { saveSource: 'source' } as DocumentRuntime,
      converter: {
        checkSource,
        chooseDestination,
        exportMarkdown,
      } as unknown as MarkdownConverter,
      cancelled: () => closed,
    },
    { fileName: 'report.md', signal: abort.signal, requestPassword },
  );
  return {
    running,
    allow: () => allow(),
    refuse: (error: unknown) => refuse(error),
    stop: {
      'the export is cancelled': () => abort.abort(),
      'the Document closes': () => {
        closed = true;
      },
    },
    checkSource,
    chooseDestination,
    exportMarkdown,
    requestPassword,
  };
}

describe.each([
  'the export is cancelled',
  'the Document closes',
] as const)('when %s while the saved file is being inspected', (how) => {
  it('asks for no destination and exports nothing', async () => {
    const { running, allow, stop, chooseDestination, exportMarkdown } = inspecting();
    stop[how]();
    allow();
    await expect(running).resolves.toBeNull();
    expect(chooseDestination).not.toHaveBeenCalled();
    expect(exportMarkdown).not.toHaveBeenCalled();
  });

  it.each([
    'passwordRequired',
    'copyProhibited',
  ] as const)('raises nothing new if the inspection then refuses: %s', async (code) => {
    const { running, refuse, stop, chooseDestination, requestPassword } = inspecting();
    stop[how]();
    refuse(new MarkdownConversionError(code, 'refused'));
    await expect(running).resolves.toBeNull();
    expect(requestPassword).not.toHaveBeenCalled();
    expect(chooseDestination).not.toHaveBeenCalled();
  });
});
