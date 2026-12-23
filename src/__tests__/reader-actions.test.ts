import { describe, expect, it, vi } from 'vitest';
import { navigationPdf } from '../__fixtures__/navigation-pdf';
import type { DocumentContent } from '../reader/document-content';
import { createDocumentIntake } from '../reader/document-intake';
import type { DocumentRuntime } from '../reader/document-queries';
import {
  createReaderActions,
  type ReaderProjection,
  type ReadingSessionSnapshot,
  type ZoomIntent,
} from '../reader/reader-actions';

const INITIAL_SESSION = {
  schemaVersion: 3 as const,
  activeDocumentPath: '/docs/first.pdf',
  documents: [
    {
      filePath: '/docs/first.pdf',
      title: 'first.pdf',
      readingPosition: { page: 2, location: 0.25 },
    },
    {
      filePath: '/docs/second.pdf',
      title: 'second.pdf',
      readingPosition: { page: 7, location: 0.5 },
    },
  ],
};

function createDocumentRuntime(): DocumentRuntime {
  const content: DocumentContent = {
    pageCount: 0,
    getPage: vi.fn(async () => {
      throw new Error('Page unavailable in Reader Actions test');
    }),
    getData: vi.fn(async () => new Uint8Array()),
    search: vi.fn(async () => []),
    getOutline: vi.fn(async () => []),
    getMetadata: vi.fn(async () => null),
    resolveLinkTarget: vi.fn(async () => null),
    destroy: vi.fn(async () => undefined),
  };
  return {
    saveSource: 'loaded-source',
    content,
    destroy: vi.fn(async () => content.destroy()),
    renderThumbnail: vi.fn(async () => {
      throw new Error('Thumbnail unavailable in Reader Actions test');
    }),
  };
}

describe('Reader Actions', () => {
  it.each([
    'success',
    'prepare failure',
    'write mismatch',
  ])('prepares native bytes before exact-byte verification: %s', async (scenario) => {
    let saved = false;
    const runtime = createDocumentRuntime();
    const raw = new Uint8Array([1]);
    const prepared = new Uint8Array([2, 3]);
    runtime.editing = {
      state: () => ({ revision: 1, dirty: !saved, readOnlyReason: null }),
      exportPdf: async () => raw,
      markSaved: () => {
        saved = true;
      },
    };
    const writeOriginal = vi.fn(async (_token: string, bytes: Uint8Array) =>
      scenario === 'write mismatch' ? raw : bytes,
    );
    const verifySavedDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument,
      },
      pdfSaveAdapter: {
        prepareBytes: async () => {
          if (scenario === 'prepare failure') throw new Error('Popup preparation failed');
          return prepared;
        },
        writeOriginal,
        chooseDestination: async () => null,
        writeDestination: vi.fn(),
        releaseDestination: async () => undefined,
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const result = await reader.dispatch({ type: 'saveDocument' });
    expect(result.status).toBe(scenario === 'success' ? 'performed' : 'failure');
    expect(saved).toBe(scenario === 'success');
    expect(raw).toEqual(new Uint8Array([1]));
    if (scenario === 'prepare failure') expect(writeOriginal).not.toHaveBeenCalled();
    else expect(writeOriginal).toHaveBeenCalledExactlyOnceWith('loaded-source', prepared);
    if (scenario === 'success') expect(verifySavedDocument).toHaveBeenCalled();
    else expect(verifySavedDocument).not.toHaveBeenCalled();
  });

  it('Quit saves one Document, retains a staged Discard when another cancels, and permits retry', async () => {
    const choices: Array<'save' | 'discard' | 'cancel'> = ['discard', 'cancel', 'save', 'discard'];
    const prompts: string[] = [];
    const writes: string[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      chooseUnsavedDocument: async ({ filePath }) => {
        prompts.push(filePath);
        return choices.shift() ?? 'cancel';
      },
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        writeOriginal: async (token, bytes) => {
          writes.push(token);
          return bytes;
        },
        chooseDestination: async () => null,
        writeDestination: async () => {
          throw new Error('Unexpected Save As');
        },
        releaseDestination: async () => undefined,
      },
      persist: async () => undefined,
    });
    for (const document of INITIAL_SESSION.documents) {
      const runtime = createDocumentRuntime();
      runtime.saveSource = document.filePath;
      let saved = false;
      runtime.editing = {
        state: () => ({ revision: 1, dirty: !saved, readOnlyReason: null }),
        exportPdf: async () => new Uint8Array([1]),
        markSaved: () => {
          saved = true;
        },
      };
      await reader.dispatch({ type: 'registerDocument', document, runtime });
    }
    expect(await reader.prepareShutdown()).toBe(false);
    expect(reader.snapshot().documents).toHaveLength(2);
    expect(reader.hasUnsavedPdfWork()).toBe(true);
    expect(writes).toEqual([]);
    await reader.dispatch({ type: 'goToNextPage' });
    expect(reader.snapshot().documents[0].readingPosition.page).toBe(3);
    expect(await reader.prepareShutdown()).toBe(true);
    expect(reader.isShutdownPrepared()).toBe(true);
    expect(reader.snapshot().documents).toHaveLength(2);
    expect(writes).toEqual(['/docs/first.pdf']);
    expect(prompts).toEqual([
      '/docs/first.pdf',
      '/docs/second.pdf',
      '/docs/first.pdf',
      '/docs/second.pdf',
    ]);
    await reader.flush();
    expect(writes).toEqual(['/docs/first.pdf']);
    reader.cancelShutdown();
    expect(reader.isShutdownPrepared()).toBe(false);
  });

  it('Cancel keeps edited Documents usable and a later Discard closes without writing', async () => {
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({ revision: 1, dirty: true, readOnlyReason: null }),
      exportPdf: async () => {
        throw new Error('Discard must not export');
      },
      markSaved: () => {
        throw new Error('Discard is not Save');
      },
    };
    let choice: 'cancel' | 'discard' = 'cancel';
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        closeDocument: async () => undefined,
      },
      chooseUnsavedDocument: async () => choice,
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    expect(
      (await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' })).status,
    ).toBe('no-op');
    expect(reader.isDocumentOpen('/docs/first.pdf')).toBe(true);
    await reader.dispatch({ type: 'goToNextPage' });
    expect(reader.snapshot().documents[0].readingPosition.page).toBe(3);
    choice = 'discard';
    expect(
      (await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' })).status,
    ).toBe('committed');
    expect(reader.isDocumentOpen('/docs/first.pdf')).toBe(false);
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/second.pdf');
  });

  it('Save writes the originating revision and keeps edits arriving during the write dirty', async () => {
    let revision = 1;
    let saved = 0;
    let finish!: (bytes: Uint8Array) => void;
    const runtime = createDocumentRuntime();
    runtime.saveSource = 'source-1';
    runtime.editing = {
      state: () => ({ revision, dirty: revision !== saved, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([1]),
      markSaved: (value) => {
        saved = value;
      },
    };
    const persisted: Uint8Array[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        chooseDestination: async () => {
          throw new Error('Save must not open a destination dialog');
        },
        writeDestination: async () => {
          throw new Error('Save must not create a copy');
        },
        writeOriginal: async (_token, bytes) => {
          persisted.push(bytes);
          return new Promise<Uint8Array>((resolve) => {
            finish = resolve;
          });
        },
        releaseDestination: async () => undefined,
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const saving = reader.dispatch({ type: 'saveDocument' });
    await vi.waitFor(() => expect(persisted).toHaveLength(1));
    const repeated = reader.dispatch({ type: 'saveDocument' });
    expect(
      (await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' })).status,
    ).toBe('failure');
    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });
    revision = 2;
    finish(new Uint8Array([1]));
    expect((await saving).status).toBe('performed');
    expect(await repeated).toEqual(await saving);
    expect(persisted).toHaveLength(1);
    expect(saved).toBe(1);
    expect(runtime.editing.state().dirty).toBe(true);
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/second.pdf');
    expect(reader.snapshot().documents[0].filePath).toBe('/docs/first.pdf');
  });

  it('captures overlapping Recovery Draft revisions and reports persistence failures', async () => {
    let revision = 1;
    let releaseFirstWrite!: () => void;
    const runtime = createDocumentRuntime();
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.editing = {
      state: () => ({ revision, dirty: true, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([revision]),
      markSaved: vi.fn(),
    };
    const writes: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(async (draft) => {
          writes.push(draft.editedRevision);
          if (draft.editedRevision === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstWrite = resolve;
            });
          }
        }),
        reconcile: vi.fn(),
        remove: vi.fn(),
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    const first = reader.captureRecoveryDraft('/docs/first.pdf');
    await vi.waitFor(() => expect(writes).toEqual([1]));
    revision = 2;
    const second = reader.captureRecoveryDraft('/docs/first.pdf');
    releaseFirstWrite();

    await expect(first).resolves.toMatchObject({ status: 'performed' });
    await expect(second).resolves.toMatchObject({ status: 'performed' });
    expect(writes).toEqual([1, 2]);
    // Scrolling and zooming request captures without new edits; those skip the export.
    await expect(reader.captureRecoveryDraft('/docs/first.pdf')).resolves.toMatchObject({
      status: 'no-op',
    });
    runtime.recovery = { sourceVersion: 'source-v2' };
    await expect(reader.captureRecoveryDraft('/docs/first.pdf')).resolves.toMatchObject({
      status: 'performed',
    });
    expect(writes).toEqual([1, 2, 2]);

    const failing = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(async () => {
          throw new Error('draft disk full');
        }),
        reconcile: vi.fn(),
        remove: vi.fn(),
      },
      persist: async () => undefined,
    });
    await failing.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    await expect(failing.captureRecoveryDraft('/docs/first.pdf')).resolves.toMatchObject({
      status: 'failure',
      error: expect.objectContaining({ message: 'draft disk full' }),
    });
    expect(runtime.editing.state().dirty).toBe(true);
  });

  it('reconciles only the saved Recovery Draft revision and rebases newer work', async () => {
    let revision = 1;
    let saved = 0;
    let finishWrite!: (bytes: Uint8Array) => void;
    const runtime = createDocumentRuntime();
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.editing = {
      state: () => ({ revision, dirty: revision !== saved, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([revision]),
      markSaved: (value) => {
        saved = value;
      },
    };
    const reconcile = vi.fn(async () => ({ sourceVersion: 'source-v2' }));
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        writeOriginal: async () =>
          new Promise<Uint8Array>((resolve) => {
            finishWrite = resolve;
          }),
        chooseDestination: vi.fn(),
        writeDestination: vi.fn(),
        releaseDestination: vi.fn(),
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(),
        reconcile,
        remove: vi.fn(),
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    const saving = reader.dispatch({ type: 'saveDocument', filePath: '/docs/first.pdf' });
    await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
    revision = 2;
    finishWrite(new Uint8Array([1]));

    await expect(saving).resolves.toMatchObject({ status: 'performed' });
    expect(reconcile).toHaveBeenCalledWith({
      previousDocumentPath: '/docs/first.pdf',
      documentPath: '/docs/first.pdf',
      persistedRevision: 1,
      sourceBytes: new Uint8Array([1]),
    });
    expect(runtime.recovery).toEqual({ sourceVersion: 'source-v2' });
    expect(runtime.editing.state().dirty).toBe(true);
  });

  it('refreshes the newest Recovery Draft when reconciliation fails after writing', async () => {
    let revision = 1;
    const runtime = createDocumentRuntime();
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.editing = {
      state: () => ({ revision, dirty: true, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([revision]),
      markSaved: vi.fn(),
    };
    const repairAfterWrite = vi.fn(async () => ({ sourceVersion: 'source-v2' }));
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        writeOriginal: async (_source, bytes) => {
          revision = 2;
          return bytes;
        },
        chooseDestination: vi.fn(),
        writeDestination: vi.fn(),
        releaseDestination: vi.fn(),
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(),
        repairAfterWrite,
        reconcile: vi.fn(async () => {
          throw new Error('draft reconciliation failed');
        }),
        remove: vi.fn(),
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    await expect(reader.dispatch({ type: 'saveDocument' })).resolves.toMatchObject({
      status: 'failure',
      error: expect.objectContaining({ message: 'draft reconciliation failed' }),
    });
    expect(repairAfterWrite).toHaveBeenCalledWith({
      documentPath: '/docs/first.pdf',
      sourceBytes: new Uint8Array([1]),
      editedRevision: 2,
      draftBytes: new Uint8Array([2]),
    });
    expect(runtime.recovery).toEqual({ sourceVersion: 'source-v2' });
    expect(runtime.editing.markSaved).not.toHaveBeenCalled();
  });

  it('removes the associated Recovery Draft before accepting explicit Discard', async () => {
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({ revision: 3, dirty: true, readOnlyReason: null }),
      exportPdf: vi.fn(),
      markSaved: vi.fn(),
    };
    const remove = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        closeDocument: async () => undefined,
      },
      chooseUnsavedDocument: async () => 'discard',
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(),
        reconcile: vi.fn(),
        remove,
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    await expect(
      reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' }),
    ).resolves.toMatchObject({ status: 'committed' });
    expect(remove).toHaveBeenCalledWith('/docs/first.pdf');
    expect(runtime.editing.exportPdf).not.toHaveBeenCalled();
  });

  it('retains the persisted Recovery Draft when Save fails', async () => {
    const runtime = createDocumentRuntime();
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.editing = {
      state: () => ({ revision: 2, dirty: true, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([2]),
      markSaved: vi.fn(),
    };
    const reconcile = vi.fn();
    const remove = vi.fn();
    const write = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        writeOriginal: async () => {
          throw new Error('disk full');
        },
        chooseDestination: vi.fn(),
        writeDestination: vi.fn(),
        releaseDestination: vi.fn(),
      },
      recoveryDraftAdapter: { inspect: vi.fn(), write, reconcile, remove },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    await reader.captureRecoveryDraft('/docs/first.pdf');

    await expect(reader.dispatch({ type: 'saveDocument' })).resolves.toMatchObject({
      status: 'failure',
    });
    expect(write).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(runtime.editing.state().dirty).toBe(true);
  });

  it.each([
    'conflict',
    'failure',
    'uncertain',
    'protected',
    'cancelled',
  ] as const)('Save retains unsaved work after %s without changing Document identity', async (stage) => {
    const runtime = createDocumentRuntime();
    let saved = false;
    let cancelled = false;
    let writes = 0;
    runtime.editing = {
      state: () => ({
        revision: 1,
        dirty: !saved,
        readOnlyReason: stage === 'protected' ? 'Signed PDF is read-only' : null,
      }),
      exportPdf: async () => new Uint8Array([1]),
      markSaved: () => {
        saved = true;
      },
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
      },
      pdfSaveAdapter: {
        chooseDestination: async () => null,
        releaseDestination: async () => undefined,
        writeDestination: async () => {
          throw new Error('Unexpected destination write');
        },
        writeOriginal: async () => {
          writes += 1;
          if (stage === 'cancelled') {
            cancelled = true;
            return new Uint8Array([1]);
          }
          if (stage === 'uncertain') return new Uint8Array([9]);
          throw new Error(stage === 'conflict' ? 'File conflict: source replaced' : 'Disk full');
        },
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();
    expect(
      (await reader.dispatch({ type: 'saveDocument' }, { isCancelled: () => cancelled })).status,
    ).toBe(stage === 'cancelled' ? 'superseded' : 'failure');
    expect(reader.snapshot()).toEqual(before);
    expect(reader.hasUnsavedPdfWork()).toBe(true);
    expect(saved).toBe(false);
    expect(writes).toBe(stage === 'protected' ? 0 : 1);
  });

  it('keeps a protected Document read-only across save, close, and recovery actions', async () => {
    const reason = 'Digitally signed PDFs are read-only to preserve their signatures';
    const runtime = createDocumentRuntime();
    runtime.saveSource = 'protected-source';
    runtime.recovery = { sourceVersion: 'protected-version' };
    const exportPdf = vi.fn(async () => new Uint8Array([2]));
    runtime.editing = {
      state: () => ({ revision: 0, dirty: false, readOnlyReason: reason }),
      exportPdf,
      markSaved: vi.fn(),
    };
    const chooseDestination = vi.fn();
    const writeOriginal = vi.fn();
    const writeDestination = vi.fn();
    const writeDraft = vi.fn();
    const chooseUnsavedDocument = vi.fn();
    const closeDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
        reidentifyDocument: vi.fn(),
        closeDocument,
      },
      pdfSaveAdapter: {
        chooseDestination,
        writeOriginal,
        writeDestination,
        releaseDestination: vi.fn(),
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: writeDraft,
        reconcile: vi.fn(),
        remove: vi.fn(),
      },
      chooseUnsavedDocument,
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    for (const type of ['saveDocument', 'saveDocumentAs'] as const) {
      await expect(reader.dispatch({ type })).resolves.toMatchObject({
        status: 'failure',
        error: expect.objectContaining({ message: reason }),
      });
    }
    await expect(reader.captureRecoveryDraft('/docs/first.pdf')).resolves.toMatchObject({
      status: 'no-op',
    });
    await expect(
      reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' }),
    ).resolves.toMatchObject({ status: 'committed' });

    expect(exportPdf).not.toHaveBeenCalled();
    expect(chooseDestination).not.toHaveBeenCalled();
    expect(writeOriginal).not.toHaveBeenCalled();
    expect(writeDestination).not.toHaveBeenCalled();
    expect(writeDraft).not.toHaveBeenCalled();
    expect(chooseUnsavedDocument).not.toHaveBeenCalled();
    expect(closeDocument).toHaveBeenCalledOnce();
  });

  it('falls back from a filesystem-read-only Save to Save As without losing edits', async () => {
    let savedRevision = 0;
    const runtime = createDocumentRuntime();
    runtime.saveSource = 'read-only-source';
    runtime.editing = {
      state: () => ({ revision: 3, dirty: savedRevision !== 3, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([1, 2, 3]),
      markSaved: (revision) => {
        savedRevision = revision;
      },
    };
    const reidentifyDocument = vi.fn();
    const writeDestination = vi.fn(async (_destination, bytes: Uint8Array) => bytes);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
        reidentifyDocument,
      },
      pdfSaveAdapter: {
        captureSource: async () => 'writable-copy-source',
        writeOriginal: async () => {
          throw new Error('File is read-only; choose Save As');
        },
        chooseDestination: async () => ({
          token: 'writable-copy',
          canonicalPath: '/docs/copy.pdf',
          title: 'copy.pdf',
        }),
        writeDestination,
        releaseDestination: async () => undefined,
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    await expect(reader.dispatch({ type: 'saveDocument' })).resolves.toMatchObject({
      status: 'failure',
      error: expect.objectContaining({ message: 'File is read-only; choose Save As' }),
    });
    expect(runtime.editing.state().dirty).toBe(true);

    await expect(reader.dispatch({ type: 'saveDocumentAs' })).resolves.toMatchObject({
      status: 'committed',
    });
    expect(writeDestination).toHaveBeenCalledWith(
      expect.objectContaining({ canonicalPath: '/docs/copy.pdf' }),
      new Uint8Array([1, 2, 3]),
      'read-only-source',
    );
    expect(reidentifyDocument).toHaveBeenCalledWith(
      '/docs/first.pdf',
      expect.objectContaining({ canonicalPath: '/docs/copy.pdf' }),
    );
    expect(reader.snapshot().documents[0].filePath).toBe('/docs/copy.pdf');
    expect(runtime.saveSource).toBe('writable-copy-source');
    expect(runtime.editing.state().dirty).toBe(false);
  });

  it('reload waits for preceding navigation before projecting Reading Session state', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const navigation = new Promise<void>((resolve) => {
      release = resolve;
    });
    const positions: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => {
          entered();
          await navigation;
        },
        prepareReloadDocument: async (document) => {
          positions.push(document.readingPosition.page);
          return {
            runtime: createDocumentRuntime(),
            commit: () => undefined,
            dispose: async () => undefined,
          };
        },
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime: createDocumentRuntime(),
    });
    const navigating = reader.dispatch({ type: 'goToPage', page: 9 });
    await started;
    const reloading = reader.dispatch({ type: 'discardAndReloadDocument' });
    await Promise.resolve();
    release();
    await navigating;
    expect((await reloading).status).toBe('performed');
    expect(positions).toEqual([9]);
    expect(reader.snapshot().documents[0].readingPosition.page).toBe(9);
  });

  it('discard-and-reload replaces the live generation only after fresh preparation succeeds', async () => {
    const oldRuntime = createDocumentRuntime();
    oldRuntime.editing = {
      state: () => ({ revision: 1, dirty: true, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array([1]),
      markSaved: () => undefined,
    };
    const fresh = createDocumentRuntime();
    let fail = true;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        prepareReloadDocument: async () => {
          if (fail) throw new Error('Source disappeared');
          return { runtime: fresh, commit: () => undefined, dispose: async () => undefined };
        },
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime: oldRuntime,
    });
    const oldQuery = reader.query();
    expect((await reader.dispatch({ type: 'discardAndReloadDocument' })).status).toBe('failure');
    expect(oldQuery?.isCurrent()).toBe(true);
    expect(reader.hasUnsavedPdfWork()).toBe(true);
    fail = false;
    expect((await reader.dispatch({ type: 'discardAndReloadDocument' })).status).toBe('performed');
    expect(oldQuery?.isCurrent()).toBe(false);
    expect(reader.query()?.isCurrent()).toBe(true);
    expect(reader.hasUnsavedPdfWork()).toBe(false);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 2, location: 0.25 });
  });

  it('Save As follows its originating Document across a tab switch and preserves newer edits', async () => {
    let releaseDialog!: () => void;
    const dialog = new Promise<void>((resolve) => {
      releaseDialog = resolve;
    });
    let editedRevision = 1;
    let savedRevision = 0;
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({
        revision: editedRevision,
        dirty: editedRevision > savedRevision,
        readOnlyReason: null,
      }),
      exportPdf: async () => new Uint8Array([37, 80, 68, 70]),
      markSaved: (revision) => {
        savedRevision = revision;
      },
    };
    runtime.recovery = { sourceVersion: 'source-v1' };
    const reconcile = vi.fn(async () => ({ sourceVersion: 'copy-source-v1' }));
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
        reidentifyDocument: () => undefined,
      },
      pdfSaveAdapter: {
        captureSource: async () => 'copy-source-token',
        chooseDestination: async () => {
          await dialog;
          return { token: 'selected', canonicalPath: '/docs/copy.pdf', title: 'copy.pdf' };
        },
        writeDestination: async (_destination, bytes) => {
          editedRevision = 2;
          return bytes;
        },
        releaseDestination: async () => undefined,
      },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(),
        reconcile,
        remove: vi.fn(),
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const saving = reader.dispatch({ type: 'saveDocumentAs' });
    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });
    releaseDialog();
    expect(await saving).toMatchObject({ status: 'committed' });
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/second.pdf');
    expect(reader.snapshot().documents[0]).toMatchObject({
      filePath: '/docs/copy.pdf',
      title: 'copy.pdf',
      readingPosition: { page: 2, location: 0.25 },
    });
    expect(runtime.editing.state().dirty).toBe(true);
    expect(reader.query('/docs/first.pdf')).toBeNull();
    expect(reader.query('/docs/copy.pdf')?.isCurrent()).toBe(true);
    expect(reconcile).toHaveBeenCalledWith({
      previousDocumentPath: '/docs/first.pdf',
      documentPath: '/docs/copy.pdf',
      persistedRevision: 1,
      sourceBytes: new Uint8Array([37, 80, 68, 70]),
    });
    expect(runtime.recovery).toEqual({ sourceVersion: 'copy-source-v1' });
  });

  it('Save As after an external conflict reports a post-write failure, then rebases on retry', async () => {
    let editedRevision = 1;
    let savedRevision = 0;
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({
        revision: editedRevision,
        dirty: editedRevision > savedRevision,
        readOnlyReason: null,
      }),
      exportPdf: async () => new Uint8Array([37, 80, 68, 70, editedRevision]),
      markSaved: (revision) => {
        savedRevision = revision;
      },
    };
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.saveSource = 'source-token';
    const write = vi.fn(async (draft: { documentPath: string }) => {
      if (draft.documentPath === '/docs/first.pdf')
        throw new Error('Recovery Draft source changed since inspection; reopen the Document');
    });
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new Error('Recovery Draft source is not authorized'))
      .mockResolvedValue({ sourceVersion: 'copy-source-v1' });
    const writeDestination = vi.fn(async (_destination: unknown, bytes: Uint8Array) => bytes);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => undefined,
        reidentifyDocument: () => undefined,
      },
      pdfSaveAdapter: {
        captureSource: async () => 'copy-source-token',
        chooseDestination: async () => ({
          token: 'selected',
          canonicalPath: '/docs/copy.pdf',
          title: 'copy.pdf',
        }),
        writeDestination,
        releaseDestination: async () => undefined,
        releaseSource: async () => undefined,
      },
      recoveryDraftAdapter: { inspect: vi.fn(), write, reconcile, remove: vi.fn() },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    await expect(reader.captureRecoveryDraft('/docs/first.pdf')).resolves.toMatchObject({
      status: 'failure',
    });
    const before = reader.snapshot();

    const failed = await reader.dispatch({ type: 'saveDocumentAs' });
    expect(failed).toMatchObject({ status: 'failure' });
    expect(String(failed.status === 'failure' && failed.error)).toMatch(
      /copy\.pdf was written, but this tab could not switch to it \(Recovery Draft source is not authorized\)/,
    );
    expect(writeDestination).toHaveBeenCalledOnce();
    expect(reader.snapshot()).toEqual(before);
    expect(runtime.saveSource).toBe('source-token');
    expect(runtime.editing.state().dirty).toBe(true);

    await expect(reader.dispatch({ type: 'saveDocumentAs' })).resolves.toMatchObject({
      status: 'committed',
    });
    expect(reader.snapshot().documents[0]).toMatchObject({
      filePath: '/docs/copy.pdf',
      title: 'copy.pdf',
    });
    expect(runtime.saveSource).toBe('copy-source-token');
    expect(runtime.recovery).toEqual({ sourceVersion: 'copy-source-v1' });
    expect(runtime.editing.state().dirty).toBe(false);

    editedRevision = 2;
    await expect(reader.captureRecoveryDraft('/docs/copy.pdf')).resolves.toMatchObject({
      status: 'performed',
    });
    expect(write).toHaveBeenLastCalledWith({
      documentPath: '/docs/copy.pdf',
      sourceVersion: 'copy-source-v1',
      editedRevision: 2,
      bytes: new Uint8Array([37, 80, 68, 70, 2]),
    });
  });

  it.each([
    'dialog',
    'export',
    'write',
    'verify',
    'cancel-preparation',
    'changed-bytes',
    'already-open',
  ] as const)('Save As retains the original identity and unsaved work after %s', async (stage) => {
    let saved = false;
    let cancelled = false;
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({ revision: 1, dirty: !saved, readOnlyReason: null }),
      exportPdf: async () => {
        if (stage === 'export') throw new Error('export failed');
        return new Uint8Array([1, 2]);
      },
      markSaved: () => {
        saved = true;
      },
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        verifySavedDocument: async () => {
          if (stage === 'verify') throw new Error('reopen failed');
          if (stage === 'cancel-preparation') cancelled = true;
        },
        reidentifyDocument: () => undefined,
      },
      pdfSaveAdapter: {
        chooseDestination: async () =>
          stage === 'dialog'
            ? null
            : {
                token: 'one',
                canonicalPath: stage === 'already-open' ? '/docs/second.pdf' : '/docs/copy.pdf',
                title: 'copy.pdf',
              },
        writeDestination: async (_destination, bytes) => {
          if (stage === 'write') throw new Error('disk full');
          return stage === 'changed-bytes' ? new Uint8Array([9]) : bytes;
        },
        releaseDestination: async () => undefined,
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();
    const query = reader.query();
    const result = await reader.dispatch(
      { type: 'saveDocumentAs' },
      { isCancelled: () => cancelled },
    );
    expect(result.status).toBe(
      ['dialog', 'cancel-preparation'].includes(stage) ? 'superseded' : 'failure',
    );
    expect(reader.snapshot()).toEqual(before);
    expect(query?.isCurrent()).toBe(true);
    expect(reader.hasUnsavedPdfWork()).toBe(true);
    expect(
      (await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' })).status,
    ).toBe('failure');
    expect(reader.snapshot()).toEqual(before);
  });

  it('keeps a Document open when it becomes dirty while presentation exit delays its close', async () => {
    let dirty = false;
    const runtime = createDocumentRuntime();
    runtime.editing = {
      state: () => ({ revision: dirty ? 1 : 0, dirty, readOnlyReason: null }),
      exportPdf: async () => new Uint8Array(),
      markSaved: () => undefined,
    };
    const close = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: async () => undefined,
        goToReadingPosition: async () => undefined,
        closeDocument: close,
        exitPresentation: async () => {
          dirty = true;
          return undefined;
        },
      },
      persist: async () => undefined,
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    expect(
      (await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' })).status,
    ).toBe('failure');
    expect(reader.query('/docs/first.pdf')?.isCurrent()).toBe(true);
    expect(reader.hasUnsavedPdfWork()).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it('persists a changed Document order immediately', async () => {
    const persist = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist,
    });

    const outcome = await reader.dispatch({
      type: 'reorderDocuments',
      filePaths: ['/docs/second.pdf', '/docs/first.pdf'],
    });

    expect(outcome).toMatchObject({ status: 'committed', revision: 1 });
    expect(reader.snapshot().documents.map((document) => document.filePath)).toEqual([
      '/docs/second.pdf',
      '/docs/first.pdf',
    ]);
    expect(persist).toHaveBeenCalledOnce();
  });

  it('activates an internal PDF target against its originating Document after activation changes', async () => {
    let finishResolution:
      | ((target: { kind: 'page'; pageNumber: number; location?: number }) => void)
      | undefined;
    const firstRuntime = createDocumentRuntime();
    vi.mocked(firstRuntime.content.resolveLinkTarget).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishResolution = resolve;
        }),
    );
    const projection: ReaderProjection = {
      activateDocument: vi.fn(async () => undefined),
      goToReadingPosition: vi.fn(async () => undefined),
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection,
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime: firstRuntime,
    });

    const activation = reader.dispatch({
      type: 'activateDocumentTarget',
      filePath: '/docs/first.pdf',
      target: { dest: 'chapter-9' },
    });
    await vi.waitFor(() => expect(finishResolution).toBeTypeOf('function'));
    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });
    finishResolution?.({ kind: 'page', pageNumber: 9, location: 0.4 });

    await expect(activation).resolves.toMatchObject({ status: 'committed' });
    expect(firstRuntime.content.resolveLinkTarget).toHaveBeenCalledWith(
      { dest: 'chapter-9' },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(projection.goToReadingPosition).toHaveBeenCalledWith(
      '/docs/first.pdf',
      { page: 9, location: 0.4 },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/first.pdf', readingPosition: { page: 9, location: 0.4 } },
        { filePath: '/docs/second.pdf', readingPosition: { page: 7, location: 0.5 } },
      ],
    });
  });

  it('delegates an external PDF target without changing settled Reading Session state', async () => {
    const runtime = createDocumentRuntime();
    vi.mocked(runtime.content.resolveLinkTarget).mockResolvedValue({
      kind: 'external',
      url: 'https://example.com/report',
    });
    const open = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      externalLinkAdapter: { open },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();

    const outcome = await reader.dispatch({
      type: 'activateDocumentTarget',
      filePath: '/docs/first.pdf',
      target: { url: 'https://example.com/report' },
    });

    expect(outcome).toEqual({ status: 'performed', revision: 0 });
    expect(open).toHaveBeenCalledWith('https://example.com/report');
    expect(reader.snapshot()).toEqual(before);
  });

  it('returns a typed failure when the external-link adapter rejects a scheme', async () => {
    const runtime = createDocumentRuntime();
    vi.mocked(runtime.content.resolveLinkTarget).mockResolvedValue({
      kind: 'external',
      url: 'javascript:alert(1)',
    });
    const error = new Error('Blocked unsupported PDF link scheme');
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      externalLinkAdapter: { open: vi.fn(async () => Promise.reject(error)) },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();

    const outcome = await reader.dispatch({
      type: 'activateDocumentTarget',
      filePath: '/docs/first.pdf',
      target: { url: 'javascript:alert(1)' },
    });

    expect(outcome).toEqual({ status: 'failure', error, revision: 0 });
    expect(reader.snapshot()).toEqual(before);
  });

  it('prints bytes from the captured Document after the active Document changes', async () => {
    let finishData: ((bytes: Uint8Array) => void) | undefined;
    const runtime = createDocumentRuntime();
    vi.mocked(runtime.content.getData).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishData = resolve;
        }),
    );
    const print = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      printAdapter: { print },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    const printing = reader.dispatch({ type: 'printDocument' });
    await vi.waitFor(() => expect(finishData).toBeTypeOf('function'));
    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });
    finishData?.(new Uint8Array([4, 5, 6]));

    await expect(printing).resolves.toMatchObject({ status: 'performed' });
    expect(runtime.content.getData).toHaveBeenCalledOnce();
    expect(print).toHaveBeenCalledWith({
      filePath: '/docs/first.pdf',
      title: 'first.pdf',
      bytes: new Uint8Array([4, 5, 6]),
    });
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/second.pdf');
  });

  it('prints current native annotations without saving or reading stale source bytes', async () => {
    let savedRevision = 0;
    const runtime = createDocumentRuntime();
    runtime.preparePrintDocument = vi.fn(async () => new Uint8Array([9, 8, 7]));
    runtime.editing = {
      state: () => ({ revision: 2, dirty: savedRevision !== 2, readOnlyReason: null }),
      exportPdf: vi.fn(),
      markSaved: (revision) => {
        savedRevision = revision;
      },
    };
    const print = vi.fn(async () => undefined);
    const writeOriginal = vi.fn();
    const writeDestination = vi.fn();
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      printAdapter: { print },
      pdfSaveAdapter: {
        chooseDestination: vi.fn(),
        writeDestination,
        writeOriginal,
        releaseDestination: vi.fn(),
      },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();

    const outcome = await reader.dispatch({ type: 'printDocument' });

    expect(outcome).toEqual({ status: 'performed', revision: 0 });
    expect(runtime.preparePrintDocument).toHaveBeenCalledOnce();
    expect(runtime.content.getData).not.toHaveBeenCalled();
    expect(print).toHaveBeenCalledWith({
      filePath: '/docs/first.pdf',
      title: 'first.pdf',
      bytes: new Uint8Array([9, 8, 7]),
    });
    expect(runtime.editing.state()).toEqual({
      revision: 2,
      dirty: true,
      readOnlyReason: null,
    });
    expect(writeOriginal).not.toHaveBeenCalled();
    expect(writeDestination).not.toHaveBeenCalled();
    expect(reader.snapshot()).toEqual(before);
  });

  it("prints the PDF's own Page Rotation without applying a viewing transform", async () => {
    const rotatedPdf = navigationPdf('Rotated', 90);
    const runtime = createDocumentRuntime();
    runtime.preparePrintDocument = vi.fn(async () => rotatedPdf.slice());
    const print = vi.fn(async (_request: { bytes: Uint8Array }) => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      printAdapter: { print },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    await expect(reader.dispatch({ type: 'printDocument' })).resolves.toMatchObject({
      status: 'performed',
    });

    const printed = print.mock.calls[0]?.[0].bytes;
    expect(printed).toEqual(rotatedPdf);
    expect(new TextDecoder().decode(printed)).toContain('/Rotate 90');
  });

  it('serializes print preparation with Recovery Draft PDF export', async () => {
    let finishDraftExport: ((bytes: Uint8Array) => void) | undefined;
    const events: string[] = [];
    const runtime = createDocumentRuntime();
    runtime.recovery = { sourceVersion: 'source-v1' };
    runtime.preparePrintDocument = vi.fn(async () => {
      events.push('print:prepare');
      return new Uint8Array([9, 8, 7]);
    });
    runtime.editing = {
      state: () => ({ revision: 1, dirty: true, readOnlyReason: null }),
      exportPdf: vi.fn(
        () =>
          new Promise<Uint8Array>((resolve) => {
            events.push('draft:export');
            finishDraftExport = resolve;
          }),
      ),
      markSaved: vi.fn(),
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      printAdapter: { print: vi.fn(async () => undefined) },
      recoveryDraftAdapter: {
        inspect: vi.fn(),
        write: vi.fn(async () => undefined),
        reconcile: vi.fn(),
        remove: vi.fn(),
      },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    const drafting = reader.captureRecoveryDraft('/docs/first.pdf');
    await vi.waitFor(() => expect(finishDraftExport).toBeTypeOf('function'));
    const printing = reader.dispatch({ type: 'printDocument' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtime.preparePrintDocument).not.toHaveBeenCalled();
    finishDraftExport?.(new Uint8Array([1, 2, 3]));
    await expect(drafting).resolves.toMatchObject({ status: 'performed' });
    await expect(printing).resolves.toMatchObject({ status: 'performed' });
    expect(events).toEqual(['draft:export', 'print:prepare']);
  });

  it('does not print bytes from a closed Document generation', async () => {
    let finishPrintPreparation: ((bytes: Uint8Array) => void) | undefined;
    const runtime = createDocumentRuntime();
    runtime.preparePrintDocument = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          finishPrintPreparation = resolve;
        }),
    );
    const print = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(async () => undefined),
      },
      printAdapter: { print },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });

    const printing = reader.dispatch({ type: 'printDocument' });
    await vi.waitFor(() => expect(finishPrintPreparation).toBeTypeOf('function'));
    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    finishPrintPreparation?.(new Uint8Array([4, 5, 6]));

    await expect(printing).resolves.toMatchObject({ status: 'no-op' });
    expect(print).not.toHaveBeenCalled();
  });

  it('returns a typed failure when the print adapter fails without changing settled state', async () => {
    const runtime = createDocumentRuntime();
    vi.mocked(runtime.content.getData).mockResolvedValue(new Uint8Array([7, 8, 9]));
    const error = new Error('print dialog unavailable');
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      printAdapter: { print: vi.fn(async () => Promise.reject(error)) },
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({
      type: 'registerDocument',
      document: INITIAL_SESSION.documents[0],
      runtime,
    });
    const before = reader.snapshot();

    const outcome = await reader.dispatch({
      type: 'printDocument',
      filePath: '/docs/first.pdf',
    });

    expect(outcome).toEqual({ status: 'failure', error, revision: 0 });
    expect(reader.snapshot()).toEqual(before);
  });

  it('initializes missing Visual State from configured reader defaults', () => {
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      defaultVisualState: {
        filterSettings: {
          brightness: 8,
          grayscale: 100,
          invert: 92,
          sepia: 100,
          hue: 295,
          extraBrightness: -6,
        },
        zoomIntent: { kind: 'manual', scale: 1 },
        viewMode: 'continuous',
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist: vi.fn(),
    });

    expect(reader.snapshot().documents).toEqual([
      expect.objectContaining({
        filePath: '/docs/first.pdf',
        visualState: expect.objectContaining({ viewMode: 'continuous' }),
      }),
      expect.objectContaining({
        filePath: '/docs/second.pdf',
        visualState: expect.objectContaining({ viewMode: 'continuous' }),
      }),
    ]);
  });

  it('activates an existing Document before committing and persisting the Reading Session', async () => {
    const events: string[] = [];
    const projection: ReaderProjection = {
      activateDocument: vi.fn(async (filePath) => {
        events.push(`render:${filePath}`);
      }),
      goToReadingPosition: vi.fn(),
    };
    const persisted: ReadingSessionSnapshot[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection,
      persist: async (snapshot) => {
        events.push(`persist:${snapshot.activeDocumentPath}`);
        persisted.push(snapshot);
      },
    });

    reader.observe((snapshot) => {
      events.push(`observe:${snapshot.activeDocumentPath}`);
    });

    const outcome = await reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });

    expect(outcome).toMatchObject({ status: 'committed', revision: 1 });
    expect(events).toEqual([
      'render:/docs/second.pdf',
      'observe:/docs/second.pdf',
      'persist:/docs/second.pdf',
    ]);
    expect(reader.snapshot()).toMatchObject({
      revision: 1,
      activeDocumentPath: '/docs/second.pdf',
    });
    expect(persisted).toHaveLength(1);
    expect(Object.isFrozen(persisted[0])).toBe(true);
    expect(Object.isFrozen(persisted[0].documents)).toBe(true);
  });

  it('commits an explicit Reading Position supplied with Document activation', async () => {
    const projection: ReaderProjection = {
      activateDocument: vi.fn(async () => undefined),
      goToReadingPosition: vi.fn(),
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection,
      persist: vi.fn(async () => undefined),
    });

    const outcome = await reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
      readingPosition: { page: 7, location: 0 },
    });

    expect(outcome.status).toBe('committed');
    expect(projection.activateDocument).toHaveBeenCalledWith(
      '/docs/second.pdf',
      { page: 7, location: 0 },
      expect.anything(),
    );
    expect(
      reader.snapshot().documents.find(({ filePath }) => filePath === '/docs/second.pdf')
        ?.readingPosition,
    ).toEqual({ page: 7, location: 0 });
  });

  it('canonicalizes Document identities and removes alias duplicates', async () => {
    const reader = createReaderActions({
      initialSession: {
        schemaVersion: 3,
        activeDocumentPath: '/alias/report.pdf',
        documents: [
          {
            ...INITIAL_SESSION.documents[0],
            filePath: '/alias/report.pdf',
            title: 'report.pdf',
          },
          {
            ...INITIAL_SESSION.documents[1],
            filePath: '/other-alias/report.pdf',
            title: 'report.pdf',
          },
          {
            ...INITIAL_SESSION.documents[1],
            filePath: '/docs/extra.pdf',
            title: 'extra.pdf',
          },
        ],
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist: vi.fn(async () => undefined),
    });

    const outcome = await reader.canonicalizeDocumentPaths([
      {
        requestedPath: '/alias/report.pdf',
        canonicalPath: '/docs/report.pdf',
        runtimeStateSource: 'requested',
      },
      {
        requestedPath: '/other-alias/report.pdf',
        canonicalPath: '/docs/report.pdf',
        runtimeStateSource: 'canonical',
      },
    ]);

    expect(outcome.status).toBe('committed');
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/report.pdf',
      documents: [
        { filePath: '/docs/report.pdf', title: 'report.pdf' },
        { filePath: '/docs/extra.pdf', title: 'extra.pdf' },
      ],
    });
  });

  it('prefers the registered canonical runtime state when aliases collapse', async () => {
    const reader = createReaderActions({
      initialSession: {
        schemaVersion: 3,
        activeDocumentPath: '/alias/saved-active.pdf',
        documents: [
          {
            ...INITIAL_SESSION.documents[0],
            filePath: '/alias/other.pdf',
            readingPosition: { page: 2, location: 0.2 },
          },
          {
            ...INITIAL_SESSION.documents[1],
            filePath: '/alias/saved-active.pdf',
            readingPosition: { page: 8, location: 0.8 },
          },
          {
            ...INITIAL_SESSION.documents[1],
            filePath: '/docs/report.pdf',
            readingPosition: { page: 2, location: 0.2 },
          },
        ],
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist: vi.fn(async () => undefined),
    });

    await reader.canonicalizeDocumentPaths([
      {
        requestedPath: '/alias/saved-active.pdf',
        canonicalPath: '/docs/report.pdf',
        runtimeStateSource: 'requested',
      },
      {
        requestedPath: '/alias/other.pdf',
        canonicalPath: '/docs/report.pdf',
        runtimeStateSource: 'canonical',
      },
    ]);

    expect(reader.snapshot().documents).toEqual([
      expect.objectContaining({
        filePath: '/docs/report.pdf',
        readingPosition: { page: 8, location: 0.8 },
      }),
    ]);
  });

  it('uses a restored runtime Document supplied during canonical reconciliation', async () => {
    const restoredRuntimeDocument = {
      ...INITIAL_SESSION.documents[0],
      filePath: '/docs/report.pdf',
      readingPosition: { page: 9, location: 0 } as const,
    };
    const reader = createReaderActions({
      initialSession: {
        schemaVersion: 3,
        activeDocumentPath: '/alias/report.pdf',
        documents: [
          {
            ...INITIAL_SESSION.documents[0],
            filePath: '/alias/report.pdf',
            readingPosition: { page: 3, location: 0.3 },
          },
          {
            ...INITIAL_SESSION.documents[1],
            filePath: '/docs/report.pdf',
            readingPosition: { page: 2, location: 0.2 },
          },
        ],
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist: vi.fn(async () => undefined),
    });

    await reader.canonicalizeDocumentPaths([
      {
        requestedPath: '/alias/report.pdf',
        canonicalPath: '/docs/report.pdf',
        runtimeStateSource: 'canonical',
        document: restoredRuntimeDocument,
      },
    ]);

    expect(reader.snapshot().documents).toEqual([restoredRuntimeDocument]);
  });

  it('captures the active Document when explicit page navigation is dispatched', async () => {
    let finishNavigation: (() => void) | undefined;
    const projection: ReaderProjection = {
      activateDocument: vi.fn(async () => undefined),
      goToReadingPosition: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishNavigation = resolve;
          }),
      ),
    };
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection,
      persist: vi.fn(async () => undefined),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 9 });
    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });
    finishNavigation?.();
    const outcome = await navigation;

    expect(projection.goToReadingPosition).toHaveBeenCalledWith(
      '/docs/first.pdf',
      {
        page: 9,
        location: 0,
      },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(outcome.status).toBe('committed');
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/first.pdf', readingPosition: { page: 9, location: 0 } },
        { filePath: '/docs/second.pdf', readingPosition: { page: 7, location: 0.5 } },
      ],
    });
  });

  it('keeps implicit relative navigation on the Document active at dispatch', async () => {
    let releaseActivation: (() => void) | undefined;
    const pages: Array<{ filePath: string; page: number }> = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        getPageCount: vi.fn(() => 20),
        goToReadingPosition: vi.fn(async (filePath, position) => {
          pages.push({ filePath, page: position.page });
        }),
      },
      persist: vi.fn(),
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const navigation = reader.dispatch({ type: 'goToNextPage' });

    await Promise.resolve();
    expect(pages).toEqual([]);
    releaseActivation?.();
    await expect(activation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(navigation).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(pages).toEqual([{ filePath: '/docs/first.pdf', page: 3 }]);
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/first.pdf', readingPosition: { page: 3, location: 0 } },
        { filePath: '/docs/second.pdf', readingPosition: { page: 7, location: 0.5 } },
      ],
    });
  });

  it('keeps an explicit target unchanged while another Document activates', async () => {
    let releaseActivation: (() => void) | undefined;
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const navigation = reader.dispatch({
      type: 'goToPage',
      filePath: '/docs/first.pdf',
      page: 10,
    });
    releaseActivation?.();

    await expect(activation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(navigation).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(goToReadingPosition).toHaveBeenCalledWith(
      '/docs/first.pdf',
      { page: 10, location: 0 },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/first.pdf', readingPosition: { page: 10, location: 0 } },
        { filePath: '/docs/second.pdf', readingPosition: { page: 7, location: 0.5 } },
      ],
    });
  });

  it('keeps an absent active target as a no-op after activation completes', async () => {
    let releaseActivation: (() => void) | undefined;
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: { ...INITIAL_SESSION, activeDocumentPath: null },
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const navigation = reader.dispatch({ type: 'goToPage', page: 10 });
    releaseActivation?.();

    await expect(activation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(navigation).resolves.toMatchObject({ status: 'no-op', revision: 0 });
    expect(goToReadingPosition).not.toHaveBeenCalled();
    expect(reader.snapshot().documents).toMatchObject(INITIAL_SESSION.documents);
  });

  it('does not apply a captured target to a reopened Document generation', async () => {
    let releaseActivation: (() => void) | undefined;
    const goToReadingPosition = vi.fn(async () => undefined);
    const closeDocument = vi.fn(async () => undefined);
    let reader!: ReturnType<typeof createReaderActions>;
    reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition,
        closeDocument,
      },
      persist: vi.fn(),
      reopenDocument: async (filePath) => {
        await reader.dispatch({
          type: 'registerDocument',
          document: INITIAL_SESSION.documents[0],
          runtime: createDocumentRuntime(),
        });
        expect(filePath).toBe('/docs/first.pdf');
      },
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const close = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    const reopen = reader.dispatch({ type: 'reopenLastClosedDocument' });
    const navigation = reader.dispatch({ type: 'goToPage', page: 10 });
    releaseActivation?.();

    await expect(activation).resolves.toMatchObject({ status: 'committed' });
    await expect(close).resolves.toMatchObject({ status: 'committed' });
    await expect(reopen).resolves.toMatchObject({ status: 'committed' });
    await expect(navigation).resolves.toMatchObject({ status: 'no-op' });
    expect(closeDocument).toHaveBeenCalledWith('/docs/first.pdf', '/docs/second.pdf');
    expect(goToReadingPosition).not.toHaveBeenCalled();
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/second.pdf', readingPosition: { page: 7, location: 0.5 } },
        { filePath: '/docs/first.pdf', readingPosition: { page: 2, location: 0.25 } },
      ],
    });
  });

  it('coalesces absolute actions waiting behind a global mutation', async () => {
    let releaseActivation: (() => void) | undefined;
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const first = reader.dispatch({ type: 'goToPage', page: 8 });
    const obsolete = reader.dispatch({ type: 'goToPage', page: 9 });
    const newest = reader.dispatch({ type: 'goToPage', page: 10 });
    releaseActivation?.();

    await expect(activation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(first).resolves.toMatchObject({ status: 'superseded' });
    await expect(obsolete).resolves.toMatchObject({ status: 'superseded' });
    await expect(newest).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(goToReadingPosition).toHaveBeenCalledOnce();
    expect(goToReadingPosition).toHaveBeenCalledWith(
      '/docs/first.pdf',
      {
        page: 10,
        location: 0,
      },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
  });

  it('does not commit an explicit page when its rendering operation fails', async () => {
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(async () => {
          throw new Error('render failed');
        }),
      },
      persist: vi.fn(),
    });

    const outcome = await reader.dispatch({ type: 'goToPage', page: 11 });

    expect(outcome.status).toBe('failure');
    expect(reader.snapshot().revision).toBe(0);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 2, location: 0.25 });
  });

  it('does not commit page navigation cancelled while projection is in flight', async () => {
    let finishNavigation: (() => void) | undefined;
    let cancelled = false;
    const persist = vi.fn();
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishNavigation = resolve;
            }),
        ),
        closeDocument: vi.fn(async () => undefined),
      },
      persist,
    });

    const navigation = reader.dispatch(
      { type: 'goToPage', page: 11 },
      { isCancelled: () => cancelled },
    );
    await vi.waitFor(() => expect(finishNavigation).toBeTypeOf('function'));
    cancelled = true;
    finishNavigation?.();

    await expect(navigation).resolves.toMatchObject({ status: 'no-op', revision: 0 });
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 2, location: 0.25 });
    expect(persist).not.toHaveBeenCalled();
  });

  it('treats a cancelled throwing page projection as a no-op', async () => {
    let cancelled = false;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(async () => {
          cancelled = true;
          throw new Error('render aborted');
        }),
      },
      persist: vi.fn(),
    });

    const outcome = await reader.dispatch(
      { type: 'goToPage', page: 11 },
      { isCancelled: () => cancelled },
    );

    expect(outcome).toMatchObject({ status: 'no-op', revision: 0 });
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 2, location: 0.25 });
  });

  it('commits settled scroll positions and isolates failing observers', async () => {
    const observerError = new Error('broken UI observer');
    const observedRevisions: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      persist: vi.fn(),
      onObserverError: vi.fn(),
    });
    reader.observe(() => {
      throw observerError;
    });
    reader.observe((snapshot) => observedRevisions.push(snapshot.revision));

    const first = await reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 3, location: 0.375 },
    });
    const second = await reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 4, location: 0.125 },
    });

    expect(first).toMatchObject({ status: 'committed', revision: 1 });
    expect(second).toMatchObject({ status: 'committed', revision: 2 });
    expect(observedRevisions).toEqual([1, 2]);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 4, location: 0.125 });
  });

  it('registers new Documents through the dispatcher without duplicating existing paths', async () => {
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      persist: vi.fn(),
    });

    await reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/third.pdf',
        title: 'third.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });
    const duplicate = await reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/first.pdf',
        title: 'renamed.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });

    expect(reader.snapshot().documents.map(({ filePath }) => filePath)).toEqual([
      '/docs/first.pdf',
      '/docs/second.pdf',
      '/docs/third.pdf',
    ]);
    expect(duplicate.status).toBe('no-op');
  });

  it('routes an explicit action after a preceding Document registration commits', async () => {
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const registration = reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/third.pdf',
        title: 'third.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });
    const navigation = reader.dispatch({
      type: 'goToPage',
      filePath: '/docs/third.pdf',
      page: 4,
    });

    await expect(registration).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(navigation).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(goToReadingPosition).toHaveBeenCalledWith(
      '/docs/third.pdf',
      {
        page: 4,
        location: 0,
      },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
  });

  it('preserves global dispatch order for Document-set mutations', async () => {
    let releaseClose: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseClose = resolve;
            }),
        ),
      },
      persist: vi.fn(),
    });

    const removal = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await vi.waitFor(() => expect(releaseClose).toBeTypeOf('function'));
    const registration = reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/third.pdf',
        title: 'third.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });

    expect(reader.snapshot().revision).toBe(0);
    releaseClose?.();
    await expect(removal).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(registration).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(reader.snapshot().documents.map(({ filePath }) => filePath)).toEqual([
      '/docs/second.pdf',
      '/docs/third.pdf',
    ]);
  });

  it('closes the active Document after presentation exits and selects the right neighbor', async () => {
    const events: string[] = [];
    const exitPresentation = vi.fn(async () => {
      events.push('presentation:exit');
      return undefined;
    });
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        exitPresentation,
        closeDocument: vi.fn(async (filePath, nextActiveDocumentPath) => {
          events.push(`close:${filePath}:activate:${nextActiveDocumentPath}`);
        }),
      },
      persist: vi.fn(async () => undefined),
    });

    const outcome = await reader.dispatch({
      type: 'closeDocument',
      filePath: '/docs/first.pdf',
    });

    expect(outcome).toMatchObject({ status: 'committed', revision: 1 });
    expect(exitPresentation).toHaveBeenCalledWith({ restoreVisualState: false });
    expect(events).toEqual([
      'presentation:exit',
      'close:/docs/first.pdf:activate:/docs/second.pdf',
    ]);
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [{ filePath: '/docs/second.pdf' }],
    });
  });

  it('selects the left neighbor when closing the rightmost active Document', async () => {
    const closeDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        activeDocumentPath: '/docs/second.pdf',
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument,
      },
      persist: vi.fn(async () => undefined),
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/second.pdf' });

    expect(closeDocument).toHaveBeenCalledWith('/docs/second.pdf', '/docs/first.pdf');
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/first.pdf');
  });

  it('does not exit presentation when closing an inactive Document', async () => {
    const exitPresentation = vi.fn(async () => undefined);
    const closeDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        exitPresentation,
        closeDocument,
      },
      persist: vi.fn(async () => undefined),
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/second.pdf' });

    expect(exitPresentation).not.toHaveBeenCalled();
    expect(closeDocument).toHaveBeenCalledWith('/docs/second.pdf', '/docs/first.pdf');
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/first.pdf');
  });

  it('does not commit semantic close without a runtime-close projection', async () => {
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      persist: vi.fn(async () => undefined),
    });

    await expect(
      reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' }),
    ).resolves.toMatchObject({ status: 'failure', revision: 0 });
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/first.pdf',
      documents: [{ filePath: '/docs/first.pdf' }, { filePath: '/docs/second.pdf' }],
    });
  });

  it('reopens successfully closed Documents in last-in-first-out order', async () => {
    const reopenDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(async () => undefined),
      },
      reopenDocument,
      persist: vi.fn(async () => undefined),
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/second.pdf' });
    const firstReopen = await reader.dispatch({ type: 'reopenLastClosedDocument' });
    const secondReopen = await reader.dispatch({ type: 'reopenLastClosedDocument' });

    expect(firstReopen.status).toBe('committed');
    expect(secondReopen.status).toBe('committed');
    expect(reopenDocument.mock.calls).toEqual([['/docs/second.pdf'], ['/docs/first.pdf']]);
  });

  it('orders later Document-set actions behind a reopen intake', async () => {
    let finishReopen: (() => void) | undefined;
    const closeDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument,
      },
      reopenDocument: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishReopen = resolve;
          }),
      ),
      persist: vi.fn(async () => undefined),
    });
    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    closeDocument.mockClear();

    const reopen = reader.dispatch({ type: 'reopenLastClosedDocument' });
    await vi.waitFor(() => expect(finishReopen).toBeTypeOf('function'));
    const laterClose = reader.dispatch({
      type: 'closeDocument',
      filePath: '/docs/second.pdf',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(closeDocument).not.toHaveBeenCalled();
    finishReopen?.();
    await expect(reopen).resolves.toMatchObject({ status: 'committed' });
    await expect(laterClose).resolves.toMatchObject({ status: 'committed' });
    expect(closeDocument).toHaveBeenCalledWith('/docs/second.pdf', null);
  });

  it('retains the most recently closed Document when reopen fails', async () => {
    const reopenDocument = vi
      .fn<(filePath: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Document Intake failed'))
      .mockResolvedValueOnce(undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(async () => undefined),
      },
      reopenDocument,
      persist: vi.fn(async () => undefined),
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });

    await expect(reader.dispatch({ type: 'reopenLastClosedDocument' })).resolves.toMatchObject({
      status: 'failure',
    });
    await expect(reader.dispatch({ type: 'reopenLastClosedDocument' })).resolves.toMatchObject({
      status: 'committed',
    });
    expect(reopenDocument).toHaveBeenNthCalledWith(1, '/docs/first.pdf');
    expect(reopenDocument).toHaveBeenNthCalledWith(2, '/docs/first.pdf');
  });

  it('starts a new app run with no Recently Closed Documents', async () => {
    const firstRun = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(async () => undefined),
      },
      reopenDocument: vi.fn(async () => undefined),
      persist: vi.fn(async () => undefined),
    });
    await firstRun.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });

    const reopenDocument = vi.fn(async () => undefined);
    const secondRun = createReaderActions({
      initialSession: firstRun.snapshot(),
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      reopenDocument,
      persist: vi.fn(async () => undefined),
    });

    await expect(secondRun.dispatch({ type: 'reopenLastClosedDocument' })).resolves.toMatchObject({
      status: 'no-op',
    });
    expect(reopenDocument).not.toHaveBeenCalled();
    expect(Object.keys(firstRun.snapshot())).not.toContain('recentlyClosedDocumentPaths');
  });

  it('reopens a duplicate path through normal Document Intake semantics', async () => {
    const read = vi.fn(async () => ({ bytes: new Uint8Array([1]) }));
    const open = vi.fn(async () => undefined);
    const onSucceeded = vi.fn();
    let reader!: ReturnType<typeof createReaderActions>;
    const intake = createDocumentIntake({
      source: {
        describe: async (requestedPath) => ({
          canonicalPath: requestedPath,
          title: requestedPath.split('/').pop() ?? requestedPath,
        }),
        read,
      },
      runtime: {
        isOpen: (filePath) =>
          reader.snapshot().documents.some((document) => document.filePath === filePath),
        activate: async (filePath) => {
          const outcome = await reader.dispatch({ type: 'activateDocument', filePath });
          if (outcome.status === 'failure') throw outcome.error;
        },
        open,
        goToPage: vi.fn(async () => undefined),
      },
      onSucceeded,
    });
    reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(async () => undefined),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(async () => undefined),
      },
      reopenDocument: async (filePath) => {
        const result = await intake.open([filePath]);
        const failure = result.outcomes.find((outcome) => outcome.status === 'failed');
        if (failure?.status === 'failed') throw failure.error;
      },
      persist: vi.fn(async () => undefined),
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: INITIAL_SESSION.documents[0],
    });

    await expect(reader.dispatch({ type: 'reopenLastClosedDocument' })).resolves.toMatchObject({
      status: 'committed',
    });
    expect(reader.snapshot().activeDocumentPath).toBe('/docs/first.pdf');
    expect(read).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(onSucceeded).toHaveBeenCalledWith({
      status: 'activated',
      requestedPath: '/docs/first.pdf',
      filePath: '/docs/first.pdf',
    });
  });

  it('orders later Document actions behind earlier global mutations', async () => {
    let releaseActivation: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition: vi.fn(),
      },
      persist: vi.fn(),
    });

    const activation = reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/second.pdf',
    });
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    const registration = reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/third.pdf',
        title: 'third.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });
    const settled = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/third.pdf',
      readingPosition: { page: 4, location: 0.5 },
    });
    releaseActivation?.();

    await expect(activation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(registration).resolves.toMatchObject({ status: 'committed', revision: 2 });
    await expect(settled).resolves.toMatchObject({ status: 'committed', revision: 3 });
    expect(reader.snapshot().documents[2].readingPosition).toEqual({ page: 4, location: 0.5 });
  });

  it('does not register a Document when shutdown cancellation arrives during activation', async () => {
    let releaseActivation: (() => void) | undefined;
    let cancelled = false;
    const persist = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseActivation = resolve;
            }),
        ),
        goToReadingPosition: vi.fn(),
      },
      persist,
    });
    const before = reader.snapshot();

    const registration = reader.dispatch(
      {
        type: 'registerDocument',
        runtime: createDocumentRuntime(),
        document: {
          filePath: '/docs/third.pdf',
          title: 'third.pdf',
          readingPosition: { page: 1, location: 0 },
        },
        activate: true,
      },
      { isCancelled: () => cancelled },
    );
    await vi.waitFor(() => expect(releaseActivation).toBeTypeOf('function'));
    cancelled = true;
    releaseActivation?.();

    await expect(registration).resolves.toMatchObject({ status: 'superseded', revision: 0 });
    expect(reader.snapshot()).toBe(before);
    expect(reader.query('/docs/third.pdf')).toBeNull();
    expect(persist).not.toHaveBeenCalled();
  });

  it('keeps an immediate semantic commit authoritative when persistence fails', async () => {
    const persist = vi.fn(async () => {
      throw new Error('disk full');
    });
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      persist,
    });

    const outcome = await reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: {
        filePath: '/docs/third.pdf',
        title: 'third.pdf',
        readingPosition: { page: 1, location: 0 },
      },
    });

    expect(outcome).toMatchObject({ status: 'committed', revision: 1 });
    expect(reader.snapshot().documents).toHaveLength(3);
    expect(reader.hasDirtySession()).toBe(true);
    await expect(reader.flush()).rejects.toThrow('disk full');
  });

  it('reports the revision committed by each concurrent action', async () => {
    let releaseFirstWrite: (() => void) | undefined;
    let writes = 0;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
      },
      persist: vi.fn(async () => {
        writes += 1;
        if (writes === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
      }),
    });

    const first = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 3, location: 0.1 },
    });
    await vi.waitFor(() => expect(releaseFirstWrite).toBeTypeOf('function'));
    const second = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/second.pdf',
      readingPosition: { page: 8, location: 0.2 },
    });
    releaseFirstWrite?.();

    await expect(first).resolves.toMatchObject({ revision: 1 });
    await expect(second).resolves.toMatchObject({ revision: 2 });
  });

  it('supersedes queued absolute page selections with the newest value', async () => {
    let releaseFirst: (() => void) | undefined;
    const pages: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(async (_filePath, position) => {
          pages.push(position.page);
          if (position.page === 3) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        }),
      },
      persist: vi.fn(),
    });

    const first = reader.dispatch({ type: 'goToPage', page: 3 });
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    const obsolete = reader.dispatch({ type: 'goToPage', page: 4 });
    const newest = reader.dispatch({ type: 'goToPage', page: 5 });
    releaseFirst?.();

    await expect(first).resolves.toMatchObject({ status: 'committed' });
    await expect(obsolete).resolves.toMatchObject({ status: 'superseded' });
    await expect(newest).resolves.toMatchObject({ status: 'committed' });
    expect(pages).toEqual([3, 5]);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 5, location: 0 });
  });

  it('orders and coalesces settled Reading Positions within a Document lane', async () => {
    let releaseNavigation: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseNavigation = resolve;
            }),
        ),
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 3 });
    await vi.waitFor(() => expect(releaseNavigation).toBeTypeOf('function'));
    const obsolete = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 4, location: 0.25 },
    });
    const newest = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 5, location: 0.75 },
    });
    releaseNavigation?.();

    await expect(navigation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(obsolete).resolves.toMatchObject({ status: 'superseded' });
    await expect(newest).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 5, location: 0.75 });
  });

  it('coalesces absolute Reading Position variants by semantic state', async () => {
    let releaseNavigation: (() => void) | undefined;
    const pages: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(async (_filePath, position) => {
          pages.push(position.page);
          if (position.page === 3) {
            await new Promise<void>((resolve) => {
              releaseNavigation = resolve;
            });
          }
        }),
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 3 });
    await vi.waitFor(() => expect(releaseNavigation).toBeTypeOf('function'));
    const obsolete = reader.dispatch({ type: 'goToPage', page: 4 });
    const newest = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 5, location: 0.5 },
    });
    releaseNavigation?.();

    await expect(navigation).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(obsolete).resolves.toMatchObject({ status: 'superseded' });
    await expect(newest).resolves.toMatchObject({ status: 'committed', revision: 2 });
    expect(pages).toEqual([3]);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 5, location: 0.5 });
  });

  it('lets different Documents progress independently', async () => {
    let releaseFirst: (() => void) | undefined;
    const completed: string[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(async (filePath) => {
          if (filePath === '/docs/first.pdf') {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          completed.push(filePath);
        }),
      },
      persist: vi.fn(),
    });

    const slow = reader.dispatch({ type: 'goToPage', filePath: '/docs/first.pdf', page: 3 });
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    const independent = reader.dispatch({
      type: 'goToPage',
      filePath: '/docs/second.pdf',
      page: 8,
    });

    await expect(independent).resolves.toMatchObject({ status: 'committed' });
    expect(completed).toEqual(['/docs/second.pdf']);
    releaseFirst?.();
    await slow;
  });

  it('preserves dispatch order for successive relative page actions', async () => {
    let releaseFirst: (() => void) | undefined;
    const pages: number[] = [];
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        getPageCount: vi.fn(() => 20),
        goToReadingPosition: vi.fn(async (_filePath, position) => {
          pages.push(position.page);
          if (position.page === 3) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        }),
      },
      persist: vi.fn(),
    });

    const first = reader.dispatch({ type: 'goToNextPage' });
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    const second = reader.dispatch({ type: 'goToNextPage' });
    releaseFirst?.();

    await expect(first).resolves.toMatchObject({ status: 'committed' });
    await expect(second).resolves.toMatchObject({ status: 'committed' });
    expect(pages).toEqual([3, 4]);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 4, location: 0 });
  });

  it('continues a Document lane after a failed projection', async () => {
    const goToReadingPosition = vi
      .fn<ReaderProjection['goToReadingPosition']>()
      .mockRejectedValueOnce(new Error('render failed'))
      .mockResolvedValueOnce(undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        getPageCount: vi.fn(() => 20),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const failed = reader.dispatch({ type: 'goToNextPage' });
    const recovered = reader.dispatch({ type: 'goToNextPage' });

    await expect(failed).resolves.toMatchObject({ status: 'failure', revision: 0 });
    await expect(recovered).resolves.toMatchObject({ status: 'committed', revision: 1 });
    expect(goToReadingPosition).toHaveBeenCalledTimes(2);
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 3, location: 0 });
  });

  it('treats a generation-cancelled throwing relative projection as a no-op', async () => {
    let removeDocument: (() => Promise<void>) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        getPageCount: vi.fn(() => 20),
        goToReadingPosition: vi.fn(async () => {
          await removeDocument?.();
          throw new Error('render aborted');
        }),
      },
      persist: vi.fn(),
    });
    removeDocument = async () => {
      await reader.dispatch({ type: 'removeDocument', filePath: '/docs/first.pdf' });
    };

    const outcome = await reader.dispatch({ type: 'goToNextPage' });

    expect(outcome.status).toBe('no-op');
    expect(reader.snapshot().documents).toHaveLength(1);
  });

  it('does not project relative navigation after removal during page-count lookup', async () => {
    let releasePageCount: (() => void) | undefined;
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        getPageCount: vi.fn(
          () =>
            new Promise<number>((resolve) => {
              releasePageCount = () => resolve(20);
            }),
        ),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToNextPage' });
    await vi.waitFor(() => expect(releasePageCount).toBeTypeOf('function'));
    await reader.dispatch({ type: 'removeDocument', filePath: '/docs/first.pdf' });
    await reader.dispatch({
      type: 'registerDocument',
      runtime: createDocumentRuntime(),
      document: INITIAL_SESSION.documents[0],
    });
    releasePageCount?.();

    await expect(navigation).resolves.toMatchObject({ status: 'no-op', revision: 2 });
    expect(goToReadingPosition).not.toHaveBeenCalled();
    expect(reader.snapshot().documents[1].readingPosition).toEqual({ page: 2, location: 0.25 });
  });

  it('never navigates below page one when the projection has no page count yet', async () => {
    const goToReadingPosition = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        getPageCount: vi.fn(() => 0),
        goToReadingPosition,
      },
      persist: vi.fn(),
    });

    const outcome = await reader.dispatch({ type: 'goToPreviousPage' });

    expect(outcome).toMatchObject({ status: 'committed' });
    expect(goToReadingPosition).toHaveBeenCalledWith(
      '/docs/first.pdf',
      { page: 1, location: 0 },
      expect.any(Object),
    );
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 1, location: 0 });
  });

  it('ignores late page completions after a Document is closed', async () => {
    let finishNavigation: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishNavigation = resolve;
            }),
        ),
        closeDocument: vi.fn(async () => undefined),
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 9 });
    await vi.waitFor(() => expect(finishNavigation).toBeTypeOf('function'));
    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    finishNavigation?.();

    await expect(navigation).resolves.toMatchObject({ status: 'no-op' });
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [{ filePath: '/docs/second.pdf' }],
    });
  });

  it('cancels in-flight Document work as soon as semantic close is dispatched', async () => {
    let finishNavigation: (() => void) | undefined;
    let navigationOptions: { isCancelled?: () => boolean } | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn((_filePath, _position, options) => {
          navigationOptions = options;
          return new Promise<void>((resolve) => {
            finishNavigation = resolve;
          });
        }),
        closeDocument: vi.fn(async () => undefined),
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 9 });
    await vi.waitFor(() => expect(finishNavigation).toBeTypeOf('function'));
    const close = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });

    expect(navigationOptions?.isCancelled?.()).toBe(true);
    finishNavigation?.();
    await expect(close).resolves.toMatchObject({ status: 'committed' });
    await expect(navigation).resolves.toMatchObject({ status: 'no-op' });
  });

  it('cancels in-flight visual work as soon as semantic close is dispatched', async () => {
    let finishViewMode: (() => void) | undefined;
    let viewModeOptions: { isCancelled?: () => boolean } | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyViewMode: vi.fn((_filePath, _viewMode, options) => {
          viewModeOptions = options;
          return new Promise<void>((resolve) => {
            finishViewMode = resolve;
          });
        }),
        closeDocument: vi.fn(async () => undefined),
      },
      persist: vi.fn(),
    });

    const viewMode = reader.dispatch({ type: 'cycleViewMode' });
    await vi.waitFor(() => expect(finishViewMode).toBeTypeOf('function'));
    const close = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });

    expect(viewModeOptions?.isCancelled?.()).toBe(true);
    finishViewMode?.();
    await expect(close).resolves.toMatchObject({ status: 'committed' });
    await expect(viewMode).resolves.toMatchObject({ status: 'no-op' });
  });

  it('rejects later settled state while a Document close is in flight', async () => {
    let releaseClose: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseClose = resolve;
            }),
        ),
      },
      persist: vi.fn(),
    });

    const removal = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await vi.waitFor(() => expect(releaseClose).toBeTypeOf('function'));
    const settled = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 10, location: 0.5 },
    });
    let settledResolved = false;
    void settled.then(() => {
      settledResolved = true;
    });
    await Promise.resolve();

    expect(settledResolved).toBe(false);
    releaseClose?.();
    await expect(removal).resolves.toMatchObject({ status: 'committed', revision: 1 });
    await expect(settled).resolves.toMatchObject({ status: 'no-op', revision: 1 });
    expect(reader.snapshot().documents).toEqual([
      expect.objectContaining(INITIAL_SESSION.documents[1]),
    ]);
  });

  it('preserves later actions when a Document close fails', async () => {
    let rejectClose: ((error: Error) => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        closeDocument: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectClose = reject;
            }),
        ),
      },
      persist: vi.fn(),
    });

    const removal = reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await vi.waitFor(() => expect(rejectClose).toBeTypeOf('function'));
    const settled = reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 6, location: 0.5 },
    });
    rejectClose?.(new Error('close failed'));

    await expect(removal).resolves.toMatchObject({ status: 'failure', revision: 0 });
    await expect(settled).resolves.toMatchObject({ status: 'committed', revision: 1 });
    expect(reader.snapshot().documents[0].readingPosition).toEqual({ page: 6, location: 0.5 });
  });

  it('flushes pending Reading Session persistence explicitly', async () => {
    const persist = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn() },
      persist,
    });

    await reader.dispatch({
      type: 'settleReadingPosition',
      filePath: '/docs/first.pdf',
      readingPosition: { page: 3, location: 0.1 },
    });
    await reader.flush();

    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }));
  });

  it('projects manual Zoom Intent before committing and keeps settled state on failure', async () => {
    const events: string[] = [];
    const applyZoomIntent = vi.fn(async (_filePath, zoomIntent) => {
      events.push(`render:${zoomIntent.kind}`);
      if (zoomIntent.kind === 'manual' && zoomIntent.scale === 2) {
        throw new Error('zoom render failed');
      }
      return zoomIntent;
    });
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: 0,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent: { kind: 'manual' as const, scale: 1 },
            viewMode: 'single' as const,
          },
        })),
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyZoomIntent,
      },
      persist: vi.fn(),
    });
    reader.observe((snapshot) => {
      events.push(`commit:${snapshot.revision}`);
    });

    const committed = await reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 1.5 },
    });
    const failed = await reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 2 },
    });

    expect(committed).toMatchObject({ status: 'committed', revision: 1 });
    expect(failed).toMatchObject({ status: 'failure', revision: 1 });
    expect(events).toEqual(['render:manual', 'commit:1', 'render:manual']);
    expect(reader.snapshot().documents[0].visualState?.zoomIntent).toEqual({
      kind: 'manual',
      scale: 1.5,
    });
  });

  it('reprojects an unchanged fit intent so it recalculates for the current viewport', async () => {
    const applyZoomIntent = vi.fn(async (_filePath, zoomIntent) => zoomIntent);
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: 0,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent: { kind: 'fit-width' as const },
            viewMode: 'single' as const,
          },
        })),
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyZoomIntent,
      },
      persist: vi.fn(),
    });

    const outcome = await reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'fit-width' },
    });

    expect(applyZoomIntent).toHaveBeenCalledWith(
      '/docs/first.pdf',
      { kind: 'fit-width' },
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(outcome).toMatchObject({ status: 'no-op', revision: 0 });
  });

  it('orders relative zoom while committing the resolved Visual State', async () => {
    let scale = 1;
    const applyRelativeZoom = vi.fn(async (_filePath, direction: 'in' | 'out') => {
      scale += direction === 'in' ? 0.25 : -0.25;
      return { kind: 'manual' as const, scale };
    });
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: 0,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent: { kind: 'manual' as const, scale: 1 },
            viewMode: 'single' as const,
          },
        })),
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyRelativeZoom,
      },
      persist: vi.fn(),
    });

    await reader.dispatch({ type: 'zoomIn' });
    await reader.dispatch({ type: 'zoomIn' });

    expect(applyRelativeZoom.mock.calls.map((call) => call[1])).toEqual(['in', 'in']);
    expect(reader.snapshot().documents[0].visualState).toMatchObject({
      zoomIntent: { kind: 'manual', scale: 1.5 },
    });
  });

  it('presents the reader’s Zoom In and Zoom Out as a Zoom Animation', async () => {
    const applyRelativeZoom = vi.fn(async () => ({ kind: 'manual' as const, scale: 1.25 }));
    const applyZoomIntent = vi.fn(async (_filePath: string, zoomIntent: ZoomIntent) => zoomIntent);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyRelativeZoom,
        applyZoomIntent,
      },
      persist: vi.fn(),
    });

    await reader.dispatch({ type: 'zoomIn' });
    await reader.dispatch({ type: 'zoomOut' });
    await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-width' } });

    const calls = applyRelativeZoom.mock.calls as unknown as [
      string,
      string,
      { animate?: boolean },
    ][];
    expect(calls.map((call) => [call[1], call[2].animate])).toEqual([
      ['in', true],
      ['out', true],
    ]);
    expect(
      (applyZoomIntent.mock.calls[0] as unknown as [string, ZoomIntent, { animate?: boolean }])[2]
        .animate,
    ).toBe(true);
    expect(reader.snapshot().documents[0].visualState?.zoomIntent).toEqual({ kind: 'fit-width' });
  });

  it('presents every kind of reader-chosen Zoom Intent as a Zoom Animation, but not a pinch notification', async () => {
    const applyZoomIntent = vi.fn(async (_filePath: string, zoomIntent: ZoomIntent) => zoomIntent);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyZoomIntent,
      },
      persist: vi.fn(),
    });
    const intents: ZoomIntent[] = [
      { kind: 'manual', scale: 2 },
      { kind: 'fit-width' },
      { kind: 'fit-page' },
      { kind: 'actual-size' },
    ];

    for (const zoomIntent of intents) {
      await reader.dispatch({ type: 'setZoomIntent', zoomIntent });
    }
    await reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 3 },
      instant: true,
    });

    const calls = applyZoomIntent.mock.calls as unknown as [
      string,
      ZoomIntent,
      { animate?: boolean },
    ][];
    expect(calls.map((call) => call[2].animate)).toEqual([true, true, true, true, undefined]);
  });

  it('presents Smart Zoom as a Zoom Animation around its focal point, in both directions', async () => {
    const applyZoomIntent = vi.fn(async (_filePath: string, zoomIntent: ZoomIntent) => zoomIntent);
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn(), applyZoomIntent },
      persist: vi.fn(),
    });

    await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 30, y: 40 } });
    await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 50, y: 60 } });

    const calls = applyZoomIntent.mock.calls as unknown as [
      string,
      ZoomIntent,
      { animate?: boolean; focalPoint?: unknown },
    ][];
    expect(calls.map((call) => [call[2].animate, call[2].focalPoint])).toEqual([
      [true, { x: 30, y: 40 }],
      [true, { x: 50, y: 60 }],
    ]);
    expect(calls[0]?.[1]).toEqual({ kind: 'fit-width' });
    expect(calls[1]?.[1]).not.toEqual({ kind: 'fit-width' });
  });

  it('routes view mode and visual filters without admitting transient reader state', async () => {
    const applyViewMode = vi.fn(async () => undefined);
    const applyFilterSettings = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: 0,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent: { kind: 'fit-width' as const },
            viewMode: 'single' as const,
          },
        })),
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(),
        applyViewMode,
        applyFilterSettings,
      },
      persist: vi.fn(),
    });
    const filterSettings = {
      brightness: 10,
      grayscale: 20,
      invert: 30,
      sepia: 40,
      hue: 50,
      extraBrightness: 60,
    };

    await reader.dispatch({ type: 'setViewMode', viewMode: 'continuous' });
    await reader.dispatch({ type: 'setFilterSettings', filterSettings });

    expect(applyViewMode).toHaveBeenCalledWith(
      '/docs/first.pdf',
      'continuous',
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(applyFilterSettings).toHaveBeenCalledWith(
      '/docs/first.pdf',
      filterSettings,
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(Object.keys(reader.snapshot().documents[0].visualState ?? {}).sort()).toEqual([
      'filterSettings',
      'viewMode',
      'zoomIntent',
    ]);
  });

  it('restores each Document Visual State independently through activation', async () => {
    const activateDocument = vi.fn(async () => undefined);
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document, index) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: index,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent:
              index === 0
                ? { kind: 'manual' as const, scale: 1.75 }
                : { kind: 'fit-page' as const },
            viewMode: index === 0 ? ('continuous' as const) : ('spread' as const),
          },
        })),
      },
      projection: { activateDocument, goToReadingPosition: vi.fn() },
      persist: vi.fn(),
    });

    await reader.dispatch({ type: 'activateDocument', filePath: '/docs/second.pdf' });

    expect(activateDocument).toHaveBeenCalledWith(
      '/docs/second.pdf',
      { page: 7, location: 0.5 },
      expect.objectContaining({
        zoomIntent: { kind: 'fit-page' },
        viewMode: 'spread',
      }),
    );
    expect(reader.snapshot().documents[0].visualState).toMatchObject({
      zoomIntent: { kind: 'manual', scale: 1.75 },
      viewMode: 'continuous',
    });
  });

  it('coalesces queued absolute Zoom Intent and lets other Documents progress', async () => {
    let releaseNavigation: (() => void) | undefined;
    const applied: string[] = [];
    const reader = createReaderActions({
      initialSession: {
        ...INITIAL_SESSION,
        documents: INITIAL_SESSION.documents.map((document) => ({
          ...document,
          visualState: {
            filterSettings: {
              brightness: 0,
              grayscale: 0,
              invert: 0,
              sepia: 0,
              hue: 0,
              extraBrightness: 0,
            },
            zoomIntent: { kind: 'manual' as const, scale: 1 },
            viewMode: 'single' as const,
          },
        })),
      },
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseNavigation = resolve;
            }),
        ),
        applyZoomIntent: vi.fn(async (filePath, zoomIntent) => {
          applied.push(`${filePath}:${zoomIntent.kind}`);
          return zoomIntent;
        }),
      },
      persist: vi.fn(),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 3 });
    await vi.waitFor(() => expect(releaseNavigation).toBeTypeOf('function'));
    const obsolete = reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 1.25 },
    });
    const newest = reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-width' } });
    const independent = reader.dispatch({
      type: 'setZoomIntent',
      filePath: '/docs/second.pdf',
      zoomIntent: { kind: 'fit-page' },
    });

    await expect(independent).resolves.toMatchObject({ status: 'committed', revision: 1 });
    expect(applied).toEqual(['/docs/second.pdf:fit-page']);
    releaseNavigation?.();
    await expect(navigation).resolves.toMatchObject({ status: 'committed' });
    await expect(obsolete).resolves.toMatchObject({ status: 'superseded' });
    await expect(newest).resolves.toMatchObject({ status: 'committed' });
    expect(applied).toEqual(['/docs/second.pdf:fit-page', '/docs/first.pdf:fit-width']);
  });

  it('quiesces accepted Reader Actions before a final snapshot is taken', async () => {
    let finishNavigation: (() => void) | undefined;
    const reader = createReaderActions({
      initialSession: INITIAL_SESSION,
      projection: {
        activateDocument: vi.fn(),
        goToReadingPosition: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishNavigation = resolve;
            }),
        ),
      },
      persist: vi.fn(async () => undefined),
    });

    const navigation = reader.dispatch({ type: 'goToPage', page: 12 });
    await vi.waitFor(() => expect(finishNavigation).toBeTypeOf('function'));
    let quiesced = false;
    const quiescence = reader.quiesce().then(() => {
      quiesced = true;
    });
    await Promise.resolve();

    expect(quiesced).toBe(false);
    expect(reader.snapshot().documents[0]?.readingPosition).toEqual({ page: 2, location: 0.25 });

    finishNavigation?.();
    await Promise.all([navigation, quiescence]);

    expect(reader.snapshot().documents[0]?.readingPosition).toEqual({ page: 12, location: 0 });
  });
});
