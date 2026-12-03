import { describe, expect, it, vi } from 'vitest';
import { READER_ACTION_COMMANDS } from '../app/reader-commands';
import {
  createReaderActions,
  type ZoomIntent,
  type ZoomIntentOptions,
} from '../reader/reader-actions';

const visualStateWith = (zoomIntent: ZoomIntent) => ({
  filterSettings: {
    brightness: 0,
    grayscale: 0,
    invert: 0,
    sepia: 0,
    hue: 0,
    extraBrightness: 0,
  },
  zoomIntent,
  viewMode: 'single' as const,
});

describe('smartZoom Reader Action', () => {
  it.each([
    ['a manual scale', { kind: 'manual', scale: 1.7 }],
    ['fit page', { kind: 'fit-page' }],
    ['Actual Size', { kind: 'actual-size' }],
  ] as const)('sets fit width from %s and settles it into Visual State', async (_name, from) => {
    const applyZoomIntent = vi.fn(async (_filePath: string, zoomIntent: ZoomIntent) => zoomIntent);
    const reader = createReaderActions({
      initialSession: {
        schemaVersion: 3,
        activeDocumentPath: '/docs/first.pdf',
        documents: [
          {
            filePath: '/docs/first.pdf',
            title: 'first.pdf',
            readingPosition: { page: 2, location: 0.25 },
            visualState: visualStateWith(from),
          },
        ],
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn(), applyZoomIntent },
      persist: vi.fn(),
    });

    const outcome = await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 10, y: 20 } });

    expect(outcome.status).toBe('committed');
    expect(applyZoomIntent.mock.calls[0]?.[0]).toBe('/docs/first.pdf');
    expect(applyZoomIntent.mock.calls[0]?.[1]).toEqual({ kind: 'fit-width' });
    expect(reader.snapshot().documents[0].visualState?.zoomIntent).toEqual({ kind: 'fit-width' });
  });

  describe('toggle memory', () => {
    const doc = (filePath: string, zoomIntent: ZoomIntent) => ({
      filePath,
      title: filePath,
      readingPosition: { page: 1, location: 0 },
      visualState: visualStateWith(zoomIntent),
    });
    const setup = (docs: ReturnType<typeof doc>[], persist = vi.fn()) => {
      const reader = createReaderActions({
        initialSession: {
          schemaVersion: 3,
          activeDocumentPath: docs[0].filePath,
          documents: docs,
        },
        projection: {
          activateDocument: vi.fn(),
          goToReadingPosition: vi.fn(),
          applyZoomIntent: vi.fn(async (_f: string, z: ZoomIntent) => z),
          applyRelativeZoom: vi.fn(async (): Promise<ZoomIntent> => ({ kind: 'manual', scale: 2 })),
        },
        persist,
      });
      const zoom = (filePath = docs[0].filePath) =>
        reader.snapshot().documents.find((d) => d.filePath === filePath)?.visualState?.zoomIntent;
      const tap = () => reader.dispatch({ type: 'smartZoom', focalPoint: { x: 1, y: 1 } });
      return { reader, zoom, tap };
    };

    it('returns to the earlier manual scale', async () => {
      const { zoom, tap } = setup([doc('/a.pdf', { kind: 'manual', scale: 1.7 })]);
      await tap();
      expect(zoom()).toEqual({ kind: 'fit-width' });
      await tap();
      expect(zoom()).toEqual({ kind: 'manual', scale: 1.7 });
    });

    it('returns to fit page set before Zoom to Width', async () => {
      const { reader, zoom, tap } = setup([doc('/a.pdf', { kind: 'manual', scale: 1 })]);
      await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-page' } });
      await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-width' } });
      await tap();
      expect(zoom()).toEqual({ kind: 'fit-page' });
    });

    it('returns to the result of zoomIn', async () => {
      const { reader, zoom, tap } = setup([doc('/a.pdf', { kind: 'fit-width' })]);
      await reader.dispatch({ type: 'zoomIn' });
      await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-width' } });
      await tap();
      expect(zoom()).toEqual({ kind: 'manual', scale: 2 });
    });

    it('returns to the result of zoomOut', async () => {
      const { reader, zoom, tap } = setup([doc('/a.pdf', { kind: 'fit-width' })]);
      await reader.dispatch({ type: 'zoomOut' });
      await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-width' } });
      await tap();
      expect(zoom()).toEqual({ kind: 'manual', scale: 2 });
    });

    it('returns to a manual scale reported by a pinch zoom-change', async () => {
      const { reader, zoom, tap } = setup([doc('/a.pdf', { kind: 'fit-width' })]);
      await reader.dispatch({
        type: 'setZoomIntent',
        filePath: '/a.pdf',
        zoomIntent: { kind: 'manual', scale: 3.25 },
      });
      await reader.dispatch({
        type: 'setZoomIntent',
        filePath: '/a.pdf',
        zoomIntent: { kind: 'fit-width' },
      });
      await tap();
      expect(zoom()).toEqual({ kind: 'manual', scale: 3.25 });
    });

    it.each([
      ['Zoom to Fit', READER_ACTION_COMMANDS.zoomToFit, { kind: 'fit-page' }],
      ['Actual Size', READER_ACTION_COMMANDS.actualSize, { kind: 'actual-size' }],
      ['Zoom In', READER_ACTION_COMMANDS.zoomIn, { kind: 'manual', scale: 2 }],
    ] as const)('returns to what the %s command set', async (_name, command, expected) => {
      const { reader, zoom, tap } = setup([doc('/a.pdf', { kind: 'manual', scale: 1.7 })]);
      await reader.dispatch(command());
      await reader.dispatch(READER_ACTION_COMMANDS.zoomToWidth());
      await tap();
      expect(zoom()).toEqual(expected);
    });

    it('goes to Actual Size with no recorded intent', async () => {
      const { zoom, tap } = setup([doc('/a.pdf', { kind: 'fit-width' })]);
      await tap();
      expect(zoom()).toEqual({ kind: 'actual-size' });
    });

    it('remembers each Document independently', async () => {
      const { reader, zoom, tap } = setup([
        doc('/a.pdf', { kind: 'manual', scale: 1.5 }),
        doc('/b.pdf', { kind: 'fit-page' }),
      ]);
      await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 1, y: 1 }, filePath: '/b.pdf' });
      await tap();
      await reader.dispatch({ type: 'activateDocument', filePath: '/b.pdf' } as never);
      await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 1, y: 1 }, filePath: '/b.pdf' });
      expect(zoom('/b.pdf')).toEqual({ kind: 'fit-page' });
      await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 1, y: 1 }, filePath: '/a.pdf' });
      expect(zoom('/a.pdf')).toEqual({ kind: 'manual', scale: 1.5 });
    });

    it('never persists the memory', async () => {
      const persist = vi.fn();
      const { reader, tap } = setup([doc('/a.pdf', { kind: 'manual', scale: 1.7 })], persist);
      await tap();
      await reader.flush();
      const written = JSON.stringify(persist.mock.calls);
      expect(written).not.toContain('1.7');
      expect(Object.keys(reader.snapshot().documents[0])).not.toContain('lastZoomIntent');
    });
  });

  it('passes its focal point to the projection and other zoom actions pass none', async () => {
    const applyZoomIntent = vi.fn(
      async (_filePath: string, zoomIntent: ZoomIntent, _options?: ZoomIntentOptions) => zoomIntent,
    );
    const reader = createReaderActions({
      initialSession: {
        schemaVersion: 3,
        activeDocumentPath: '/docs/first.pdf',
        documents: [
          {
            filePath: '/docs/first.pdf',
            title: 'first.pdf',
            readingPosition: { page: 2, location: 0.25 },
            visualState: visualStateWith({ kind: 'manual', scale: 1.7 }),
          },
        ],
      },
      projection: { activateDocument: vi.fn(), goToReadingPosition: vi.fn(), applyZoomIntent },
      persist: vi.fn(),
    });

    await reader.dispatch({ type: 'smartZoom', focalPoint: { x: 10, y: 20 } });
    await reader.dispatch({ type: 'setZoomIntent', zoomIntent: { kind: 'fit-page' } });

    expect(applyZoomIntent.mock.calls[0]?.[2]?.focalPoint).toEqual({ x: 10, y: 20 });
    expect(applyZoomIntent.mock.calls[1]?.[2]?.focalPoint).toBeUndefined();
  });
});
