import { describe, expect, it, vi } from 'vitest';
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
