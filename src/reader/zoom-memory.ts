// Smart Zoom memory: each Document's last Zoom Intent other than fit width,
// so a second tap can go back. It lives only in memory; it is never part of the
// Reading Session and is discarded when its Document closes.

import type { ZoomIntent } from './reader-actions';

export interface ZoomMemory {
  /** Notes a Document's Zoom Intent; fit width is not remembered. */
  remember(filePath: string, zoomIntent: ZoomIntent): void;
  /** Where a Smart Zoom tap goes from `current`: fit width, or back out of it. */
  smartZoomTarget(filePath: string, current: ZoomIntent): ZoomIntent;
  discard(filePath: string): void;
  /** The Document is now known by another path (Save As, path canonicalization). */
  rename(fromPath: string, toPath: string): void;
}

export function createZoomMemory(): ZoomMemory {
  const lastNonFitWidth = new Map<string, ZoomIntent>();
  return {
    remember(filePath, zoomIntent) {
      if (zoomIntent.kind !== 'fit-width') lastNonFitWidth.set(filePath, { ...zoomIntent });
    },
    smartZoomTarget(filePath, current) {
      if (current.kind !== 'fit-width') return { kind: 'fit-width' };
      return lastNonFitWidth.get(filePath) ?? { kind: 'actual-size' };
    },
    discard(filePath) {
      lastNonFitWidth.delete(filePath);
    },
    rename(fromPath, toPath) {
      const remembered = lastNonFitWidth.get(fromPath);
      if (!remembered) return;
      lastNonFitWidth.delete(fromPath);
      lastNonFitWidth.set(toPath, remembered);
    },
  };
}
