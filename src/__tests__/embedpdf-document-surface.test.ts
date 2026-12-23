// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocumentWorkspace, type DocumentSurfaceCallbacks } from '../app/document-workspace';
import { createEmbedPdfDocumentSurfaceFactory } from '../app/embedpdf-document-surface';
import {
  captureEmbedPdfReadingPosition,
  embedPdfDestinationReadingPosition,
  embedPdfLayoutForViewMode,
  embedPdfLinkTarget,
  embedPdfLinkTargetAtGeometry,
  embedPdfPageNumberForEventPath,
  embedPdfSearchHitLocation,
  restoreEmbedPdfReadingPositionCoordinates,
} from '../app/embedpdf-navigation-geometry';
import { createEmbedPdfViewerConfig } from '../app/embedpdf-offline-configuration';
import {
  monightOwnsEmbedPdfCommand,
  removeEmbedPdfCommandShortcuts,
} from '../app/embedpdf-shortcuts';
import type { EmbedPdfViewerRuntime } from '../app/embedpdf-viewer-runtime';
import { VERIFIED_MARKUP_TOOLS } from '../app/markup-tools';
import { createDocumentIntake } from '../reader/document-intake';
import { normalizeAnnotationDisplayName } from '../reader/native-pdf-editing';
import { createReaderActions, type ReaderActions } from '../reader/reader-actions';
import { PRESETS } from '../scripts/filters';

const createViewerRuntime = (
  overrides: Partial<EmbedPdfViewerRuntime> = {},
): EmbedPdfViewerRuntime => ({
  preparePrintDocument: vi.fn(async () => new Uint8Array([1, 2, 3])),
  open: vi.fn(async () => undefined),
  pageCount: () => 2,
  pageRotations: () => [0, 0],
  currentPage: () => 1,
  currentZoom: () => 1,
  zoomIntent: () => ({ kind: 'manual', scale: 1 }),
  viewMode: () => 'single',
  readingPosition: () => ({ page: 1, location: 0 }),
  goToPage: vi.fn(async () => undefined),
  goToReadingPosition: vi.fn(async () => undefined),
  setZoomIntent: vi.fn(async () => undefined),
  zoomIn: vi.fn(async () => undefined),
  zoomOut: vi.fn(async () => undefined),
  setViewMode: vi.fn(async () => undefined),
  fitToPage: vi.fn(async () => undefined),
  applyFilter: vi.fn(),
  setVisible: vi.fn(),
  search: vi.fn(async () => []),
  interactiveSearch: { find: vi.fn(async () => []), select: vi.fn(), end: vi.fn() },
  outline: vi.fn(async () => []),
  metadata: vi.fn(async () => null),
  resolveLinkTarget: vi.fn(async () => null),
  renderThumbnail: vi.fn(async () => document.createElement('canvas')),
  activeAnnotationTool: () => null,
  setActiveAnnotationTool: vi.fn(),
  hasTextSelection: vi.fn(() => false),
  selectedText: vi.fn(async () => ''),
  markupSelection: vi.fn(() => false),
  annotations: () => [],
  revealAnnotation: vi.fn(),
  selectedAnnotation: () => null,
  destroy: vi.fn(async () => undefined),
  ...overrides,
});

describe('EmbedPDF shortcuts', () => {
  it('leaves Undo, Redo, zoom, scrolling and search to Monight, which owns those commands', () => {
    for (const id of [
      'history:undo',
      'history:redo',
      'zoom:in',
      'rotate:clockwise',
      'scroll:next-page',
      'document:print',
      'panel:toggle-search',
    ]) {
      expect(monightOwnsEmbedPdfCommand(id), id).toBe(true);
    }
    for (const id of ['selection:copy', 'mode:pan', 'panel:toggle-sidebar']) {
      expect(monightOwnsEmbedPdfCommand(id), id).toBe(false);
    }
  });
});

describe('EmbedPDF Document surface', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="pdf-container"></div>';
  });

  it('preserves normalized within-page Reading Position through EmbedPDF scroll geometry', () => {
    const metrics = {
      pageVisibilityMetrics: [
        {
          pageNumber: 2,
          original: { pageY: 150 },
        },
      ],
    };
    const layout = {
      virtualItems: [
        {
          pageLayouts: [{ pageNumber: 2, rotatedHeight: 600 }],
        },
      ],
    };

    expect(captureEmbedPdfReadingPosition(2, metrics, layout)).toEqual({
      page: 2,
      location: 0.25,
    });
    expect(
      restoreEmbedPdfReadingPositionCoordinates({ width: 400, height: 600 }, 0, {
        page: 2,
        location: 0.25,
      }),
    ).toEqual({ x: 0, y: 150 });
    expect(
      restoreEmbedPdfReadingPositionCoordinates({ width: 400, height: 600 }, 1, {
        page: 2,
        location: 0.25,
      }),
    ).toEqual({ x: 100, y: 600 });
  });

  it('locates a search hit at the top of its first highlight rect in reading order', () => {
    const size = { width: 400, height: 600 };
    const rects = [
      { origin: { x: 100, y: 300 }, size: { width: 50, height: 12 } },
      { origin: { x: 40, y: 150 }, size: { width: 80, height: 12 } },
    ];
    expect(embedPdfSearchHitLocation(size, 0, rects)).toBe(0.25);
    expect(embedPdfSearchHitLocation(size, 1, rects)).toBe(0.1);
    expect(embedPdfSearchHitLocation(size, 2, rects)).toBe(0.48);
    expect(embedPdfSearchHitLocation(size, 3, rects)).toBe(0.625);
    expect(embedPdfSearchHitLocation(size, 0, [])).toBe(0);
  });

  it('maps every retained View Mode to a distinct EmbedPDF layout', () => {
    expect(embedPdfLayoutForViewMode('single')).toEqual({
      scrollStrategy: 'horizontal',
      spreadMode: 'none',
    });
    expect(embedPdfLayoutForViewMode('continuous')).toEqual({
      scrollStrategy: 'vertical',
      spreadMode: 'none',
    });
    expect(embedPdfLayoutForViewMode('spread')).toEqual({
      scrollStrategy: 'horizontal',
      spreadMode: 'odd',
    });
  });

  it('removes EmbedPDF Find shortcuts while preserving the search command', () => {
    const action = vi.fn();
    const command = {
      id: 'panel:toggle-search',
      action,
      shortcuts: ['Ctrl+F', 'Meta+F'],
      categories: ['panel', 'panel-search'],
    };
    const unregisterCommand = vi.fn();
    const registerCommand = vi.fn();

    removeEmbedPdfCommandShortcuts(
      {
        getCommandByShortcut: vi.fn(() => command),
        unregisterCommand,
        registerCommand,
      },
      'panel:toggle-search',
      ['Ctrl+F', 'Meta+F'],
    );

    expect(unregisterCommand).toHaveBeenCalledWith('panel:toggle-search');
    expect(registerCommand).toHaveBeenCalledWith({
      ...command,
      shortcuts: undefined,
    });
    expect(registerCommand.mock.calls[0]?.[0].action).toBe(action);
  });

  it('translates EmbedPDF navigation events into Monight link targets', () => {
    const destination = { pageIndex: 4, zoom: { mode: 0 }, view: [] };

    expect(
      embedPdfLinkTarget(
        {
          type: 'action',
          action: { type: 3, uri: 'https://example.com/report' },
        } as never,
        vi.fn(),
      ),
    ).toEqual({ url: 'https://example.com/report' });
    expect(
      embedPdfLinkTarget({ type: 'destination', destination } as never, () => ({
        page: 5,
        location: 0.25,
      })),
    ).toEqual({ readingPosition: { page: 5, location: 0.25 } });
    expect(
      embedPdfLinkTarget({ type: 'action', action: { type: 0 } } as never, vi.fn()),
    ).toBeNull();
  });

  it('matches an EmbedPDF link hit area within the page that was clicked', () => {
    const firstPageTarget = { type: 'destination', destination: { pageIndex: 2 } };
    const secondPageTarget = { type: 'destination', destination: { pageIndex: 3 } };
    const annotation = (pageIndex: number, target: typeof firstPageTarget) =>
      ({
        object: {
          type: 2,
          pageIndex,
          flags: [],
          rect: { origin: { x: 72, y: 62 }, size: { width: 108, height: 50 } },
          target: target as never,
        },
      }) as never;
    const pagesContainer = document.createElement('div');
    pagesContainer.style.position = 'relative';
    const firstSpread = document.createElement('div');
    firstSpread.style.display = 'flex';
    firstSpread.style.justifyContent = 'center';
    const firstPage = document.createElement('div');
    firstPage.style.position = 'relative';
    const secondSpread = firstSpread.cloneNode() as HTMLDivElement;
    const secondPage = firstPage.cloneNode() as HTMLDivElement;
    const linkHitArea = document.createElement('rect');
    firstSpread.append(firstPage);
    secondSpread.append(secondPage);
    secondPage.append(linkHitArea);
    pagesContainer.append(firstSpread, secondSpread);
    const layout = {
      virtualItems: [
        { pageLayouts: [{ pageNumber: 1 }] },
        { pageLayouts: [{ pageNumber: 3 }] },
        { pageLayouts: [{ pageNumber: 4 }] },
      ],
    };
    const clickedPage = embedPdfPageNumberForEventPath(
      [linkHitArea, secondPage, secondSpread, pagesContainer],
      layout,
      [1, 2],
    );

    expect(clickedPage).toBe(4);
    expect(
      embedPdfLinkTargetAtGeometry(
        [annotation(2, firstPageTarget), annotation(3, secondPageTarget)],
        [{ left: 108, top: 93, width: 162, height: 75 }],
        1.5,
        clickedPage ?? 0,
      ),
    ).toBe(secondPageTarget);
    expect(
      embedPdfLinkTargetAtGeometry(
        [annotation(0, firstPageTarget)],
        [{ left: 0, top: 0, width: 108, height: 50 }],
        1,
        1,
      ),
    ).toBeNull();
  });

  it('preserves an EmbedPDF XYZ destination as normalized Reading Position', () => {
    expect(
      embedPdfDestinationReadingPosition(
        { pageIndex: 4, zoom: { mode: 1, params: { x: 20, y: 600, zoom: 1 } }, view: [] },
        10,
        800,
      ),
    ).toEqual({ page: 5, location: 0.25 });
  });

  it('opens intake bytes before exposing page navigation and zoom through Document Rendering', async () => {
    let currentPage = 1;
    let zoom = 1;
    let callbacks: DocumentSurfaceCallbacks | undefined;
    const runtime = createViewerRuntime({
      pageCount: () => 2,
      pageRotations: () => [0, 1],
      currentPage: () => currentPage,
      currentZoom: () => zoom,
      zoomIntent: () => ({ kind: 'manual', scale: zoom }),
      viewMode: () => 'single',
      readingPosition: () => ({ page: currentPage, location: 0 }),
      goToPage: vi.fn(async (page) => {
        currentPage = page;
      }),
      goToReadingPosition: vi.fn(async (position) => {
        currentPage = position.page;
      }),
      setZoomIntent: vi.fn(async (intent) => {
        if (intent.kind === 'manual') zoom = intent.scale;
      }),
      zoomIn: vi.fn(async () => {
        zoom += 0.25;
      }),
      zoomOut: vi.fn(async () => {
        zoom -= 0.25;
      }),
      metadata: vi.fn(async () => ({
        title: 'Report',
        author: null,
        subject: null,
        keywords: [],
        pageCount: 2,
      })),
    });
    const createViewer = vi.fn(async (request) => {
      callbacks = request.callbacks;
      return runtime;
    });
    const factory = createEmbedPdfDocumentSurfaceFactory({
      createViewer,
      getAnnotationDisplayName: () => normalizeAnnotationDisplayName('Ada Lovelace'),
    });
    const bytes = new Uint8Array([1, 2, 3]);

    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes,
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    expect(runtime.open).toHaveBeenCalledWith({
      bytes,
      title: 'report.pdf',
      filePath: '/docs/report.pdf',
      signal: undefined,
    });
    expect(createViewer).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.any(HTMLElement),
        callbacks: expect.any(Object),
        annotationDisplayName: 'Ada Lovelace',
      }),
    );
    await surface.rendering.goToPage(2);
    await surface.rendering.setZoomIntent({ kind: 'manual', scale: 1.5 });

    expect(surface.rendering.getState()).toMatchObject({
      currentPage: 2,
      totalPages: 2,
      zoom: 1.5,
      fileName: 'report.pdf',
      filePath: '/docs/report.pdf',
      pageRotations: [0, 1],
    });
    expect(surface.rendering.getReadingPosition()).toEqual({ page: 2, location: 0 });
    expect(callbacks).toBeDefined();
    await expect(
      surface.runtime.content.getMetadata({ isCancelled: () => false }),
    ).resolves.toMatchObject({ title: 'Report', pageCount: 2 });
  });

  it('exposes annotated print bytes without applying viewing transforms', async () => {
    const printBytes = new Uint8Array([7, 6, 5]);
    const preparePrintDocument = vi.fn(async () => printBytes);
    const runtime = createViewerRuntime({
      preparePrintDocument,
      currentZoom: () => 1.75,
    });
    const factory = createEmbedPdfDocumentSurfaceFactory({
      createViewer: vi.fn(async () => runtime),
    });
    const surface = await factory({
      filePath: '/docs/annotated.pdf',
      title: 'annotated.pdf',
      bytes: new Uint8Array([1, 2, 3]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    await expect(surface.runtime.preparePrintDocument?.()).resolves.toEqual(printBytes);
    expect(preparePrintDocument).toHaveBeenCalledOnce();
    expect(runtime.applyFilter).not.toHaveBeenCalled();
    expect(runtime.setZoomIntent).not.toHaveBeenCalled();
  });

  it('renders none of the ready-made viewer interface; Monight chrome replaces all of it', () => {
    for (const editable of [true, false]) {
      const schema = createEmbedPdfViewerConfig(undefined, editable).ui?.schema;

      // No toolbar, page controls overlay, sidebar or panel, menu, modal, or
      // text/annotation selection menu: only the pages and their annotation layer remain.
      expect(schema).toBeDefined();
      for (const part of [
        'toolbars',
        'menus',
        'sidebars',
        'modals',
        'overlays',
        'selectionMenus',
      ] as const) {
        expect(Object.keys(schema?.[part] ?? {}), part).toEqual([]);
      }
    }
  });

  it('configures the viewer engine as a local, read-only surface', () => {
    const config = createEmbedPdfViewerConfig();

    expect(config.worker).toBe(false);
    expect(config.wasmUrl).toMatch(/^\/embedpdf\/pdfium\.wasm$/);
    expect(config.fonts).toMatchObject({
      ui: { family: 'system-ui, sans-serif', stylesheetUrl: null },
      signature: null,
    });
    expect(config.fontFallback).toMatchObject({ baseUrl: '/embedpdf/fonts' });
    expect(config.annotations).toMatchObject({ autoOpenLinks: false });
    expect(config.stamp).toEqual({ manifests: [], defaultLibrary: false });
    expect(config.disabledCategories).toEqual(
      expect.arrayContaining([
        'annotation',
        'redaction',
        'insert',
        'document-open',
        'document-close',
        'document-print',
        'document-export',
        'document-protect',
        // Monight's zoom group and View ▸ zoom commands own zooming.
        'zoom',
        // View rotation is gone; rotation is a Page Rotation edit of the PDF.
        'rotate',
        // Monight's sidebar owns thumbnails and the outline.
        'panel-sidebar',
        // Monight's toolbar Search field and sidebar own search.
        'panel-search',
      ]),
    );
    // The engine commands Monight still relies on (layout, history, ⌘C) stay enabled.
    for (const retained of [
      'panel',
      'page',
      'spread',
      'history',
      'selection-copy',
      'document-fullscreen',
    ]) {
      expect(config.disabledCategories).not.toContain(retained);
    }
    expect(config.permissions).toEqual({
      enforceDocumentPermissions: true,
      overrides: {
        modifyContents: false,
        modifyAnnotations: false,
        fillForms: false,
        assembleDocument: false,
      },
    });
    expect(JSON.stringify(config)).not.toMatch(/https?:\/\//);

    const fontLoader = vi.fn(() => null);
    expect(createEmbedPdfViewerConfig(fontLoader).fontFallback).toMatchObject({ fontLoader });
  });

  it('opens a protected Document for reading and exposes its read-only explanation', async () => {
    const reason =
      'Encrypted PDFs are read-only because Save, Save As, and Recovery Drafts cannot preserve their protection';
    const exportPdf = vi.fn(async () => {
      throw new Error(reason);
    });
    const createViewer = vi.fn(async ({ readOnlyReason }) =>
      createViewerRuntime({
        editing: {
          state: () => ({ revision: 0, dirty: false, readOnlyReason: readOnlyReason ?? null }),
          exportPdf,
          markSaved: vi.fn(),
        },
      }),
    );
    const assessEditing = vi.fn(async () => reason);
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer, assessEditing });

    const surface = await factory({
      filePath: '/docs/protected.pdf',
      title: 'protected.pdf',
      bytes: new Uint8Array([1, 2, 3]),
      sourceToken: 'source-1',
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    expect(assessEditing).toHaveBeenCalledWith('source-1');
    expect(createViewer).toHaveBeenCalledWith(expect.objectContaining({ readOnlyReason: reason }));
    expect(document.querySelector('[role="status"]')?.textContent).toBe(reason);
    expect(surface.runtime.editing?.state()).toEqual({
      revision: 0,
      dirty: false,
      readOnlyReason: reason,
    });
    await expect(surface.runtime.editing?.exportPdf()).rejects.toThrow(reason);
    expect(exportPdf).toHaveBeenCalledOnce();
  });

  it('enables exactly the verified markup tools and never the Annotate mode', () => {
    for (const editable of [true, false]) {
      const config = createEmbedPdfViewerConfig(undefined, editable);

      expect(config.annotations?.tools?.map(({ id }) => id)).toEqual(
        VERIFIED_MARKUP_TOOLS.map(({ id }) => id),
      );
      // Monight's markup toolbar and Highlight split button own the annotation tools.
      expect(config.disabledCategories).toContain('mode-annotate');
    }
  });

  it('selects markup tools only on editable Documents', async () => {
    const callbacks = {
      readingPositionObserved: vi.fn(),
      readingPositionSettled: vi.fn(),
      stateChanged: vi.fn(),
      pageNavigationRequested: vi.fn(async () => undefined),
      zoomIntentRequested: vi.fn(async () => undefined),
    };
    const open = async (readOnlyReason: string | null) => {
      let activeTool: string | null = null;
      const viewer = createViewerRuntime({
        editing: {
          state: () => ({ revision: 0, dirty: false, readOnlyReason }),
          exportPdf: vi.fn(async () => new Uint8Array()),
          markSaved: vi.fn(),
        },
        activeAnnotationTool: () => activeTool,
        setActiveAnnotationTool: vi.fn((toolId: string | null) => {
          activeTool = toolId;
        }),
      });
      const surface = await createEmbedPdfDocumentSurfaceFactory({
        createViewer: async () => viewer,
        assessEditing: async () => readOnlyReason,
      })({ filePath: '/docs/a.pdf', title: 'a.pdf', bytes: new Uint8Array([1]), callbacks });
      return { viewer, surface };
    };

    const editable = await open(null);
    editable.surface.rendering.setActiveAnnotationTool?.('textComment');
    expect(editable.surface.rendering.activeAnnotationTool?.()).toBe('textComment');
    editable.surface.rendering.setActiveAnnotationTool?.(null);
    expect(editable.surface.rendering.activeAnnotationTool?.()).toBeNull();

    const reason = 'PDF permissions prohibit annotation editing; this Document is read-only';
    const protectedDocument = await open(reason);
    protectedDocument.surface.rendering.setActiveAnnotationTool?.('textComment');
    expect(protectedDocument.viewer.setActiveAnnotationTool).not.toHaveBeenCalled();
    expect(protectedDocument.surface.rendering.activeAnnotationTool?.()).toBeNull();
  });

  it('offers the selected Annotation for editing only on an editable Document', async () => {
    const callbacks = {
      readingPositionObserved: vi.fn(),
      readingPositionSettled: vi.fn(),
      stateChanged: vi.fn(),
      pageNavigationRequested: vi.fn(async () => undefined),
      zoomIntentRequested: vi.fn(async () => undefined),
    };
    const selection = {
      id: 'note-1',
      kind: 'note' as const,
      contents: 'Moon',
      color: '#FFCD45',
      anchor: { left: 10, top: 20, width: 24, height: 24 },
    };
    const open = async (readOnlyReason: string | null) => {
      const viewer = createViewerRuntime({
        editing: {
          state: () => ({ revision: 0, dirty: false, readOnlyReason }),
          exportPdf: vi.fn(async () => new Uint8Array()),
          markSaved: vi.fn(),
        },
        selectedAnnotation: () => selection,
      });
      const surface = await createEmbedPdfDocumentSurfaceFactory({
        createViewer: async () => viewer,
        assessEditing: async () => readOnlyReason,
      })({ filePath: '/docs/a.pdf', title: 'a.pdf', bytes: new Uint8Array([1]), callbacks });
      return { viewer, surface };
    };

    const editable = await open(null);
    expect(editable.surface.rendering.selectedAnnotation?.()).toEqual(selection);

    const protectedDocument = await open('Digitally signed PDFs are read-only');
    expect(protectedDocument.surface.rendering.selectedAnnotation?.()).toBeNull();
  });

  it('marks the text selection in a colour only on an editable Document', async () => {
    const callbacks = {
      readingPositionObserved: vi.fn(),
      readingPositionSettled: vi.fn(),
      stateChanged: vi.fn(),
      pageNavigationRequested: vi.fn(async () => undefined),
      zoomIntentRequested: vi.fn(async () => undefined),
    };
    const open = async (readOnlyReason: string | null) => {
      const viewer = createViewerRuntime({
        editing: {
          state: () => ({ revision: 0, dirty: false, readOnlyReason }),
          exportPdf: vi.fn(async () => new Uint8Array()),
          markSaved: vi.fn(),
        },
        markupSelection: vi.fn(() => true),
      });
      const surface = await createEmbedPdfDocumentSurfaceFactory({
        createViewer: async () => viewer,
        assessEditing: async () => readOnlyReason,
      })({ filePath: '/docs/a.pdf', title: 'a.pdf', bytes: new Uint8Array([1]), callbacks });
      return { viewer, surface };
    };
    const green = { strokeColor: '#7ED957' };

    const editable = await open(null);
    expect(editable.surface.rendering.markupSelection?.('highlight', green)).toBe(true);
    expect(editable.viewer.markupSelection).toHaveBeenCalledWith('highlight', green);
    editable.surface.rendering.setActiveAnnotationTool?.('highlight', green);
    expect(editable.viewer.setActiveAnnotationTool).toHaveBeenCalledWith('highlight', green);

    const protectedDocument = await open('PDF permissions prohibit annotation editing');
    expect(protectedDocument.surface.rendering.markupSelection?.('highlight', green)).toBe(false);
    expect(protectedDocument.viewer.markupSelection).not.toHaveBeenCalled();
  });

  it('configures newly authored annotations with the selected display name', () => {
    const config = createEmbedPdfViewerConfig(
      undefined,
      true,
      normalizeAnnotationDisplayName('Ada Lovelace'),
    );

    expect(config.annotations).toMatchObject({ annotationAuthor: 'Ada Lovelace' });
  });

  it('keeps Document Intake provisional until the EmbedPDF surface opens', async () => {
    let finishOpen: (() => void) | undefined;
    let surfaceCallbacks: DocumentSurfaceCallbacks | undefined;
    const runtime = createViewerRuntime({
      open: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishOpen = resolve;
          }),
      ),
    });
    const createSurface = createEmbedPdfDocumentSurfaceFactory({
      createViewer: async ({ callbacks }) => {
        surfaceCallbacks = callbacks;
        return runtime;
      },
    });
    const initialSession = {
      schemaVersion: 3 as const,
      activeDocumentPath: null,
      documents: [],
    };
    let reader: ReaderActions;
    const workspace = createDocumentWorkspace({
      dispatchReaderAction: (action) => reader.dispatch(action),
      snapshot: () => reader?.snapshot() ?? { ...initialSession, revision: 0 },
      isDocumentOpen: (filePath) => reader?.isDocumentOpen(filePath) ?? false,
      defaultVisualState: () => ({
        filterSettings: PRESETS.slate,
        zoomIntent: { kind: 'manual', scale: 1 },
        viewMode: 'single',
      }),
      createSurface,
    });
    reader = createReaderActions({
      initialSession,
      projection: workspace.projection,
      persist: vi.fn(async () => undefined),
    });
    const intake = createDocumentIntake({
      source: {
        describe: async () => ({ canonicalPath: '/docs/report.pdf', title: 'report.pdf' }),
        read: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      },
      runtime: workspace.intakeRuntime,
    });

    const opening = intake.open(['/docs/report.pdf']);
    await vi.waitFor(() => expect(finishOpen).toBeTypeOf('function'));

    expect(reader.snapshot().documents).toEqual([]);
    expect(reader.query('/docs/report.pdf')).toBeNull();

    finishOpen?.();
    await expect(opening).resolves.toMatchObject({ opened: 1, failed: 0 });

    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/report.pdf',
      documents: [{ filePath: '/docs/report.pdf', title: 'report.pdf' }],
    });
    expect(reader.query('/docs/report.pdf')).not.toBeNull();
    expect(document.querySelectorAll('.embedpdf-document-surface')).toHaveLength(1);

    await surfaceCallbacks?.viewModeRequested?.('spread');

    expect(reader.snapshot().documents[0]?.visualState).toMatchObject({ viewMode: 'spread' });
  });

  it('keeps independent Intake outcomes and removes a failed provisional surface', async () => {
    const failedDestroy = vi.fn(async () => undefined);
    const createSurface = createEmbedPdfDocumentSurfaceFactory({
      createViewer: async () =>
        createViewerRuntime({
          open: vi.fn(async ({ title }) => {
            if (title === 'invalid.pdf') throw new Error('invalid PDF');
          }),
          destroy: vi.fn(async () => {
            failedDestroy();
          }),
        }),
    });
    const initialSession = {
      schemaVersion: 3 as const,
      activeDocumentPath: null,
      documents: [],
    };
    let reader: ReaderActions;
    const workspace = createDocumentWorkspace({
      dispatchReaderAction: (action) => reader.dispatch(action),
      snapshot: () => reader?.snapshot() ?? { ...initialSession, revision: 0 },
      isDocumentOpen: (filePath) => reader?.isDocumentOpen(filePath) ?? false,
      defaultVisualState: () => ({
        filterSettings: PRESETS.slate,
        zoomIntent: { kind: 'manual', scale: 1 },
        viewMode: 'single',
      }),
      createSurface,
    });
    reader = createReaderActions({
      initialSession,
      projection: workspace.projection,
      persist: vi.fn(async () => undefined),
    });
    const intake = createDocumentIntake({
      source: {
        describe: async (path) => ({
          canonicalPath: path,
          title: path.endsWith('invalid.pdf') ? 'invalid.pdf' : 'report.pdf',
        }),
        read: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      },
      runtime: workspace.intakeRuntime,
    });

    const result = await intake.open(['/docs/invalid.pdf', '/docs/report.pdf']);

    expect(result).toMatchObject({ opened: 1, failed: 1 });
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/report.pdf',
      documents: [{ filePath: '/docs/report.pdf', title: 'report.pdf' }],
    });
    expect(document.querySelectorAll('.embedpdf-document-surface')).toHaveLength(1);
    expect(failedDestroy).toHaveBeenCalledOnce();
  });

  it('shares one asynchronous teardown across rendering, runtime, and content owners', async () => {
    let finishDestroy: (() => void) | undefined;
    const destroyViewer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDestroy = resolve;
        }),
    );
    const runtime = createViewerRuntime({ destroy: destroyViewer });
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    surface.rendering.destroy();
    const destruction = surface.runtime.destroy();
    let settled = false;
    void destruction.then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(destroyViewer).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    finishDestroy?.();
    await destruction;
    await surface.runtime.content.destroy();

    expect(destroyViewer).toHaveBeenCalledOnce();
    expect(document.querySelector('.embedpdf-document-surface')).toBeNull();
  });

  it("leaves a closed Document's interactive search alone", async () => {
    const runtime = createViewerRuntime();
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });
    const search = surface.rendering.interactiveSearch;

    surface.rendering.destroy();

    await expect(search?.find('moon', { isCancelled: () => false })).resolves.toEqual([]);
    search?.select(0);
    search?.end();
    expect(runtime.interactiveSearch.find).not.toHaveBeenCalled();
    expect(runtime.interactiveSearch.select).not.toHaveBeenCalled();
    expect(runtime.interactiveSearch.end).not.toHaveBeenCalled();
  });

  it('captures originating Documents and rejects callbacks and Queries from a closed generation', async () => {
    const callbacks: DocumentSurfaceCallbacks[] = [];
    let finishSearch!: (
      matches: { pageNumber: number; pageOccurrence: number; index: number; excerpt: string }[],
    ) => void;
    const initialSession = { schemaVersion: 3 as const, activeDocumentPath: null, documents: [] };
    let reader: ReaderActions;
    const workspace = createDocumentWorkspace({
      dispatchReaderAction: (action, options) => reader.dispatch(action, options),
      snapshot: () => reader?.snapshot() ?? { ...initialSession, revision: 0 },
      isDocumentOpen: (path) => reader?.isDocumentOpen(path) ?? false,
      defaultVisualState: () => ({
        filterSettings: PRESETS.slate,
        zoomIntent: { kind: 'manual', scale: 1 },
        viewMode: 'continuous',
      }),
      createSurface: createEmbedPdfDocumentSurfaceFactory({
        createViewer: async (request) => {
          callbacks.push(request.callbacks);
          return createViewerRuntime({
            search: async () =>
              new Promise((resolve) => {
                finishSearch = resolve;
              }),
            resolveLinkTarget: async (target) =>
              target.readingPosition
                ? {
                    kind: 'page',
                    pageNumber: target.readingPosition.page,
                    location: target.readingPosition.location,
                  }
                : null,
          });
        },
      }),
    });
    reader = createReaderActions({
      initialSession,
      projection: workspace.projection,
      persist: async () => undefined,
    });
    const open = (path: string) =>
      workspace.intakeRuntime.open({
        document: { canonicalPath: path, title: path },
        bytes: new Uint8Array([1]),
        activate: true,
      });
    await open('/docs/first.pdf');
    const query = reader.query('/docs/first.pdf');
    const pendingSearch = query?.search('moon');
    await open('/docs/second.pdf');
    await callbacks[0].linkTargetRequested?.({ readingPosition: { page: 2, location: 0.5 } });
    expect(reader.snapshot()).toMatchObject({
      activeDocumentPath: '/docs/second.pdf',
      documents: [
        { filePath: '/docs/first.pdf', readingPosition: { page: 2, location: 0.5 } },
        { filePath: '/docs/second.pdf', readingPosition: { page: 1, location: 0 } },
      ],
    });

    await reader.dispatch({ type: 'closeDocument', filePath: '/docs/first.pdf' });
    await open('/docs/first.pdf');
    const reopened = reader.snapshot();
    await callbacks[0].linkTargetRequested?.({ readingPosition: { page: 2, location: 0.5 } });
    await callbacks[0].pageNavigationRequested(2);
    callbacks[0].readingPositionSettled({ page: 2, location: 0.8 });
    await callbacks[0].zoomIntentRequested({ kind: 'manual', scale: 4 });
    await callbacks[0].viewModeRequested?.('spread');
    finishSearch([{ pageNumber: 2, pageOccurrence: 0, index: 0, excerpt: 'moon' }]);
    await expect(pendingSearch).resolves.toEqual([]);
    expect(query?.isCurrent()).toBe(false);
    expect(reader.snapshot()).toEqual(reopened);
  });

  it('disposes a provisional viewer when opening the PDF fails', async () => {
    const openError = new Error('invalid PDF');
    const runtime = createViewerRuntime({
      open: vi.fn(async () => {
        throw openError;
      }),
    });
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });

    await expect(
      factory({
        filePath: '/docs/invalid.pdf',
        title: 'invalid.pdf',
        bytes: new Uint8Array([1]),
        callbacks: {
          readingPositionObserved: vi.fn(),
          readingPositionSettled: vi.fn(),
          stateChanged: vi.fn(),
          pageNavigationRequested: vi.fn(async () => undefined),
          zoomIntentRequested: vi.fn(async () => undefined),
        },
      }),
    ).rejects.toBe(openError);

    expect(runtime.destroy).toHaveBeenCalledOnce();
    expect(document.querySelector('.embedpdf-document-surface')).toBeNull();
  });

  it('disposes a provisional viewer when preparation is cancelled', async () => {
    let finishOpen: (() => void) | undefined;
    const runtime = createViewerRuntime({
      open: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishOpen = resolve;
          }),
      ),
    });
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const cancellation = new AbortController();
    const opening = factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      signal: cancellation.signal,
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });
    await vi.waitFor(() => expect(finishOpen).toBeTypeOf('function'));

    cancellation.abort();
    finishOpen?.();

    await expect(opening).rejects.toThrow('Document Intake interrupted');
    expect(runtime.destroy).toHaveBeenCalledOnce();
    expect(document.querySelector('.embedpdf-document-surface')).toBeNull();
  });

  it('keeps Monight Visual State projection available without making the viewer editable', async () => {
    const runtime = createViewerRuntime({ pageCount: () => 1 });
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    surface.rendering.applyFilter('brightness(0.8)');
    await surface.rendering.setViewMode('continuous');
    await surface.rendering.setZoomIntent({ kind: 'fit-width' });

    expect(runtime.applyFilter).toHaveBeenCalledWith('brightness(0.8)');
    expect(runtime.setViewMode).toHaveBeenCalledWith('continuous');
    expect(runtime.setZoomIntent).toHaveBeenCalledWith({ kind: 'fit-width' }, undefined);
    expect(PRESETS.slate).toBeDefined();
    expect('openSearch' in surface.rendering).toBe(false);
  });

  it('ignores cancelled and disposed visual projections through the rendering contract', async () => {
    let scale = 1;
    const runtime = createViewerRuntime({
      currentZoom: () => scale,
      zoomIntent: () => ({ kind: 'manual', scale }),
      setZoomIntent: async (intent) => {
        if (intent.kind === 'manual') scale = intent.scale;
      },
    });
    const surface = await createEmbedPdfDocumentSurfaceFactory({
      createViewer: async () => runtime,
    })({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: async () => {},
        zoomIntentRequested: async () => {},
      },
    });
    await surface.rendering.setZoomIntent(
      { kind: 'manual', scale: 2 },
      { isCancelled: () => true },
    );
    expect(surface.rendering.getState().zoom).toBe(1);
    await surface.runtime.destroy();
    await surface.rendering.setZoomIntent({ kind: 'manual', scale: 3 });
    expect(surface.rendering.getState().zoom).toBe(1);
  });
  it('passes a Smart Zoom focal point to the viewer with a Zoom Intent change', async () => {
    const runtime = createViewerRuntime();
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    await surface.rendering.setZoomIntent({ kind: 'fit-width' }, { focalPoint: { x: 40, y: 900 } });
    await surface.rendering.setZoomIntent({ kind: 'fit-page' });

    expect(runtime.setZoomIntent).toHaveBeenNthCalledWith(
      1,
      { kind: 'fit-width' },
      { focalPoint: { x: 40, y: 900 } },
    );
    expect(runtime.setZoomIntent).toHaveBeenNthCalledWith(2, { kind: 'fit-page' }, undefined);
  });

  it('forwards the Zoom Animation option to the viewer without waiting for the animation', async () => {
    const runtime = createViewerRuntime();
    const factory = createEmbedPdfDocumentSurfaceFactory({ createViewer: async () => runtime });
    const surface = await factory({
      filePath: '/docs/report.pdf',
      title: 'report.pdf',
      bytes: new Uint8Array([1]),
      callbacks: {
        readingPositionObserved: vi.fn(),
        readingPositionSettled: vi.fn(),
        stateChanged: vi.fn(),
        pageNavigationRequested: vi.fn(async () => undefined),
        zoomIntentRequested: vi.fn(async () => undefined),
      },
    });

    await surface.rendering.zoomIn({ animate: true });
    await surface.rendering.zoomOut({ animate: true });
    await surface.rendering.setZoomIntent({ kind: 'fit-width' }, { animate: true });
    await surface.rendering.setZoomIntent({ kind: 'actual-size' }, { animate: true });
    await surface.rendering.fitToPage();
    await surface.rendering.zoomIn();

    expect(runtime.setZoomIntent).toHaveBeenCalledWith({ kind: 'actual-size' }, { animate: true });
    // Only Slideshow fits to the page, and it stays instant: no presentation reaches the viewer.
    expect(runtime.fitToPage).toHaveBeenCalledWith();
    expect(runtime.zoomIn).toHaveBeenNthCalledWith(1, { animate: true });
    expect(runtime.zoomOut).toHaveBeenCalledWith({ animate: true });
    expect(runtime.setZoomIntent).toHaveBeenCalledWith({ kind: 'fit-width' }, { animate: true });
    expect(runtime.zoomIn).toHaveBeenNthCalledWith(2, undefined);
  });
});
