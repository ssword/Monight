import { describe, expect, it, vi } from 'vitest';
import { createDocumentIntake, createDocumentIntakeCoordinator } from '../reader/document-intake';
import { createInMemoryPdfSource, type PdfRead } from '../reader/pdf-source';

describe('Document Intake', () => {
  it('activates an existing canonical Document without rereading bytes', async () => {
    const source = {
      describe: vi.fn(async () => ({ canonicalPath: '/docs/report.pdf', title: 'report.pdf' })),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) })),
    };
    const runtime = {
      isOpen: vi.fn(() => true),
      activate: vi.fn(async () => undefined),
      open: vi.fn(async () => undefined),
      goToPage: vi.fn(async () => undefined),
    };
    const intake = createDocumentIntake({ source, runtime });

    const result = await intake.open(['/alias/report.pdf'], { page: 8 });

    expect(result.outcomes).toEqual([
      { status: 'activated', requestedPath: '/alias/report.pdf', filePath: '/docs/report.pdf' },
    ]);
    expect(source.read).not.toHaveBeenCalled();
    expect(runtime.open).not.toHaveBeenCalled();
    expect(runtime.activate).toHaveBeenCalledWith('/docs/report.pdf', {
      signal: expect.any(AbortSignal),
    });
    expect(runtime.goToPage).toHaveBeenCalledWith('/docs/report.pdf', 8, {
      signal: expect.any(AbortSignal),
    });
  });

  it('reports independent outcomes for every requested path', async () => {
    const source = {
      describe: vi.fn(async (path: string) => {
        if (path.includes('bad')) throw new Error('invalid PDF');
        return { canonicalPath: path, title: path.split('/').pop() ?? path };
      }),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) })),
    };
    const runtime = {
      isOpen: vi.fn(() => false),
      activate: vi.fn(),
      open: vi.fn(async (_request: { activate: boolean }) => undefined),
      goToPage: vi.fn(),
    };
    const intake = createDocumentIntake({ source, runtime });

    const result = await intake.open(['/docs/one.pdf', '/docs/bad.pdf', '/docs/two.pdf']);

    expect(result.outcomes.map(({ status }) => status)).toEqual(['opened', 'failed', 'opened']);
    expect(runtime.open).toHaveBeenCalledTimes(2);
    expect(runtime.open.mock.calls.map(([request]) => request.activate)).toEqual([true, false]);
  });

  it('does not transfer the first explicit page when the first Document fails', async () => {
    const source = {
      describe: vi.fn(async (path: string) => {
        if (path.endsWith('first.pdf')) throw new Error('missing');
        return { canonicalPath: path, title: 'second.pdf' };
      }),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1]) })),
    };
    const runtime = {
      isOpen: vi.fn(() => false),
      activate: vi.fn(),
      open: vi.fn(async () => undefined),
      goToPage: vi.fn(async () => undefined),
    };
    const intake = createDocumentIntake({ source, runtime });

    await intake.open(['/docs/first.pdf', '/docs/second.pdf'], { page: 12 });

    expect(runtime.goToPage).not.toHaveBeenCalled();
    expect(runtime.open).toHaveBeenCalledWith({
      document: { canonicalPath: '/docs/second.pdf', title: 'second.pdf' },
      bytes: expect.any(Uint8Array),
      activate: true,
      notifyOpened: true,
      signal: expect.any(AbortSignal),
    });
  });

  it('keeps the first successful explicit Document active for a multi-path request', async () => {
    const runtime = {
      isOpen: vi.fn((path: string) => path.endsWith('first.pdf')),
      activate: vi.fn(async () => undefined),
      open: vi.fn(async () => undefined),
      goToPage: vi.fn(async () => undefined),
    };
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: path.split('/').pop() ?? path }),
        read: async () => ({ bytes: new Uint8Array([1]) }),
      },
      runtime,
    });

    await intake.open(['/docs/first.pdf', '/docs/second.pdf']);

    expect(runtime.activate).toHaveBeenCalledTimes(1);
    expect(runtime.activate).toHaveBeenCalledWith('/docs/first.pdf', {
      signal: expect.any(AbortSignal),
    });
    expect(runtime.open).toHaveBeenCalledWith(
      expect.objectContaining({
        document: expect.objectContaining({ canonicalPath: '/docs/second.pdf' }),
        activate: false,
      }),
    );
  });

  it('passes the first explicit page into new-Document preparation', async () => {
    const runtime = {
      isOpen: vi.fn(() => false),
      activate: vi.fn(),
      open: vi.fn(async () => undefined),
      goToPage: vi.fn(),
    };
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: 'report.pdf' }),
        read: async () => ({ bytes: new Uint8Array([1]) }),
      },
      runtime,
    });

    await intake.open(['/docs/report.pdf'], { page: 12 });

    expect(runtime.open).toHaveBeenCalledWith({
      document: { canonicalPath: '/docs/report.pdf', title: 'report.pdf' },
      bytes: expect.any(Uint8Array),
      activate: true,
      initialPage: 12,
      notifyOpened: true,
      signal: expect.any(AbortSignal),
    });
    expect(runtime.goToPage).not.toHaveBeenCalled();
  });

  it('notifies observers only after a new Document is fully open', async () => {
    const events: string[] = [];
    const intake = createDocumentIntake({
      source: {
        describe: async () => {
          events.push('describe');
          return { canonicalPath: '/docs/report.pdf', title: 'report.pdf' };
        },
        read: async () => {
          events.push('read');
          return { bytes: new Uint8Array([1]) };
        },
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(),
        open: async () => {
          events.push('open');
        },
        goToPage: vi.fn(),
      },
      onSucceeded: () => {
        events.push('observe');
        throw new Error('history unavailable');
      },
      onObserverError: () => events.push('observer-error'),
    });

    const result = await intake.open(['/docs/report.pdf']);

    expect(result.outcomes[0].status).toBe('opened');
    expect(events).toEqual(['describe', 'read', 'open', 'observe', 'observer-error']);
  });

  it('notifies history for successful explicit opens and duplicate reactivation only', async () => {
    let open = false;
    const onSucceeded = vi.fn();
    const intake = createDocumentIntake({
      source: {
        describe: async () => ({ canonicalPath: '/docs/report.pdf', title: 'report.pdf' }),
        read: async () => ({ bytes: new Uint8Array([1]) }),
      },
      runtime: {
        isOpen: () => open,
        activate: vi.fn(async () => undefined),
        open: vi.fn(async () => {
          open = true;
        }),
        goToPage: vi.fn(),
      },
      onSucceeded,
    });

    await intake.open(['/docs/report.pdf']);
    await intake.open(['/docs/report.pdf']);

    expect(onSucceeded.mock.calls.map(([outcome]) => outcome.status)).toEqual([
      'opened',
      'activated',
    ]);
  });

  it('does not notify history for failed or cancelled intake', async () => {
    const onSucceeded = vi.fn();
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: 'report.pdf' }),
        read: async (path) => {
          throw new Error(path.includes('cancelled') ? 'Password entry cancelled' : 'read failed');
        },
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(),
        open: vi.fn(),
        goToPage: vi.fn(),
      },
      onSucceeded,
    });

    const result = await intake.open(['/docs/failed.pdf', '/docs/cancelled.pdf']);

    expect(result).toMatchObject({ opened: 0, activated: 0, failed: 2 });
    expect(onSucceeded).not.toHaveBeenCalled();
  });

  it('reports foreground readiness before remaining intake completes', async () => {
    let releaseSecond: (() => void) | undefined;
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: path }),
        read: async (path) => {
          if (path.endsWith('second.pdf')) {
            await new Promise<void>((resolve) => {
              releaseSecond = resolve;
            });
          }
          return { bytes: new Uint8Array([1]) };
        },
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(),
        open: vi.fn(async () => undefined),
        goToPage: vi.fn(),
      },
    });

    const operation = intake.begin(['/docs/first.pdf', '/docs/second.pdf']);

    await expect(operation.foreground).resolves.toMatchObject({
      status: 'opened',
      filePath: '/docs/first.pdf',
    });
    await vi.waitFor(() => expect(releaseSecond).toBeTypeOf('function'));
    releaseSecond?.();
    await expect(operation.completion).resolves.toMatchObject({ opened: 2, failed: 0 });
  });

  it('deduplicates concurrent aliases while the canonical Document is opening', async () => {
    let releaseRead: (() => void) | undefined;
    let opened = false;
    const source = {
      describe: vi.fn(async (requestedPath: string) => ({
        canonicalPath: '/docs/report.pdf',
        title: requestedPath.split('/').pop() ?? requestedPath,
      })),
      read: vi.fn(async () => {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        return { bytes: new Uint8Array([1]) };
      }),
    };
    const runtime = {
      isOpen: vi.fn(() => opened),
      activate: vi.fn(async () => undefined),
      open: vi.fn(async () => {
        opened = true;
      }),
      goToPage: vi.fn(async () => undefined),
    };
    const coordinator = createDocumentIntakeCoordinator();
    const first = createDocumentIntake({ source, runtime, coordinator });
    const second = createDocumentIntake({ source, runtime, coordinator });

    const firstResult = first.open(['/alias/report.pdf']);
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const secondResult = second.open(['/other-alias/report.pdf'], { page: 9 });
    await vi.waitFor(() => expect(source.describe).toHaveBeenCalledTimes(2));
    releaseRead?.();

    await expect(firstResult).resolves.toMatchObject({ opened: 1, activated: 0, failed: 0 });
    await expect(secondResult).resolves.toMatchObject({ opened: 0, activated: 1, failed: 0 });
    expect(source.read).toHaveBeenCalledOnce();
    expect(runtime.open).toHaveBeenCalledOnce();
    expect(runtime.activate).toHaveBeenCalledWith('/docs/report.pdf', {
      signal: expect.any(AbortSignal),
    });
    expect(runtime.goToPage).toHaveBeenCalledWith('/docs/report.pdf', 9, {
      signal: expect.any(AbortSignal),
    });
  });

  it('shares a failed preparation outcome but permits a later retry', async () => {
    const preparationError = new Error('first render failed');
    let attempt = 0;
    let releaseOpen: (() => void) | undefined;
    const source = {
      describe: vi.fn(async () => ({ canonicalPath: '/docs/report.pdf', title: 'report.pdf' })),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1]) })),
    };
    const runtime = {
      isOpen: vi.fn(() => false),
      activate: vi.fn(async () => undefined),
      open: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            releaseOpen = resolve;
          });
          throw preparationError;
        }
      }),
      goToPage: vi.fn(async () => undefined),
    };
    const coordinator = createDocumentIntakeCoordinator();
    const first = createDocumentIntake({ source, runtime, coordinator });
    const second = createDocumentIntake({ source, runtime, coordinator });

    const firstResult = first.open(['/alias/report.pdf']);
    await vi.waitFor(() => expect(releaseOpen).toBeTypeOf('function'));
    const secondResult = second.open(['/other-alias/report.pdf']);
    await vi.waitFor(() => expect(source.describe).toHaveBeenCalledTimes(2));
    releaseOpen?.();

    await expect(firstResult).resolves.toMatchObject({ opened: 0, activated: 0, failed: 1 });
    await expect(secondResult).resolves.toMatchObject({ opened: 0, activated: 0, failed: 1 });
    const retry = await first.open(['/alias/report.pdf']);

    expect(retry).toMatchObject({ opened: 1, activated: 0, failed: 0 });
    expect(source.read).toHaveBeenCalledTimes(2);
    expect(runtime.open).toHaveBeenCalledTimes(2);
  });

  it('keeps the in-memory source contract stable at the Document Intake seam', async () => {
    const sourceDocument = {
      requestedPaths: ['/alias/report.pdf'],
      canonicalPath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1, 2, 3]),
    };
    const runtime = {
      isOpen: vi.fn(() => false),
      activate: vi.fn(),
      open: vi.fn(async ({ bytes }: { bytes: Uint8Array }) => {
        sourceDocument.bytes[0] = 9;
        expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
      }),
      goToPage: vi.fn(),
    };
    const intake = createDocumentIntake({
      source: createInMemoryPdfSource([sourceDocument]),
      runtime,
    });

    await expect(intake.open(['/alias/report.pdf'])).resolves.toMatchObject({
      opened: 1,
      failed: 0,
    });
  });

  it('stops accepting new intake while allowing accepted intake to quiesce', async () => {
    let finishRead: (() => void) | undefined;
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: 'accepted.pdf' }),
        read: async () =>
          new Promise<PdfRead>((resolve) => {
            finishRead = () => resolve({ bytes: new Uint8Array([1]) });
          }),
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(async () => undefined),
        open: vi.fn(async () => undefined),
        goToPage: vi.fn(async () => undefined),
      },
    });

    const accepted = intake.begin(['/docs/accepted.pdf']);
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    intake.stopAccepting();
    const rejected = intake.begin(['/docs/rejected.pdf']);
    let quiesced = false;
    const quiescence = intake.quiesce().then(() => {
      quiesced = true;
    });
    await Promise.resolve();

    expect(quiesced).toBe(false);
    await expect(rejected.completion).resolves.toMatchObject({
      opened: 0,
      activated: 0,
      failed: 1,
    });

    finishRead?.();
    await Promise.all([accepted.completion, quiescence]);

    expect(quiesced).toBe(true);
  });

  it('releases a native read that finishes after intake was interrupted', async () => {
    let finishRead: (() => void) | undefined;
    const release = vi.fn(async () => undefined);
    const open = vi.fn(async () => undefined);
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: 'late.pdf' }),
        read: async () =>
          new Promise<PdfRead>((resolve) => {
            finishRead = () => resolve({ bytes: new Uint8Array([1]), sourceToken: 'read-1' });
          }),
        release,
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(async () => undefined),
        open,
        goToPage: vi.fn(async () => undefined),
      },
    });

    const operation = intake.begin(['/docs/late.pdf']);
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    intake.interrupt();
    finishRead?.();
    await operation.completion;

    await vi.waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith('read-1'));
    expect(open).not.toHaveBeenCalled();
  });

  it('interrupts accepted explicit intake so shutdown can quiesce', async () => {
    let openSignal: AbortSignal | undefined;
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({ canonicalPath: path, title: 'stalled.pdf' }),
        read: async () => ({ bytes: new Uint8Array([1]) }),
      },
      runtime: {
        isOpen: () => false,
        activate: vi.fn(async () => undefined),
        open: vi.fn(
          async ({ signal }) =>
            new Promise<void>(() => {
              openSignal = signal;
            }),
        ),
        goToPage: vi.fn(async () => undefined),
      },
    });

    const accepted = intake.begin(['/docs/stalled.pdf']);
    await vi.waitFor(() => expect(openSignal).toBeInstanceOf(AbortSignal));
    intake.stopAccepting();
    intake.interrupt();

    await expect(accepted.completion).resolves.toMatchObject({ opened: 0, failed: 1 });
    await expect(intake.quiesce()).resolves.toBeUndefined();
    expect(openSignal?.aborted).toBe(true);
  });
});
