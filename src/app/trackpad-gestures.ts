import type { DispatchReaderAction } from '../reader/reader-actions';

export interface ViewportPoint {
  /** Viewport CSS pixels, top-left origin. */
  x: number;
  y: number;
}

export interface TrackpadGesturesOptions {
  /** The document viewport host. Only gestures landing inside it are admitted. */
  host: HTMLElement;
  /** Trackpad gestures are admitted on macOS only (ADR 0005). */
  isMac: () => boolean;
  isSlideshow: () => boolean;
  dispatch: DispatchReaderAction;
  /** Topmost element at a viewport point; defaults to `document.elementFromPoint`. */
  elementAtPoint?: (point: ViewportPoint) => Element | null;
}

export interface TrackpadGestures {
  /** Handle a native Smart Zoom (two-finger double tap) at the tap location. */
  smartZoom(point: ViewportPoint): void;
  destroy(): void;
}

/**
 * Input adapter that turns macOS trackpad gestures into Reader Actions.
 * Swipe page turns are added here as another gesture handler.
 */
export function createTrackpadGestures(options: TrackpadGesturesOptions): TrackpadGestures {
  const { host, isMac, isSlideshow, dispatch } = options;
  const elementAtPoint =
    options.elementAtPoint ?? ((point) => document.elementFromPoint(point.x, point.y));
  let destroyed = false;

  const admitted = (): boolean => !destroyed && isMac() && !isSlideshow();

  // Chrome and popovers sit outside the host, so the topmost element decides.
  const overViewport = (point: ViewportPoint): boolean => {
    const target = elementAtPoint(point);
    return target !== null && host.contains(target);
  };

  return {
    smartZoom(point) {
      if (!admitted() || !overViewport(point)) {
        return;
      }
      void dispatch({ type: 'smartZoom', focalPoint: { x: point.x, y: point.y } }).catch(
        (error: unknown) => {
          console.error('Smart Zoom failed:', error);
        },
      );
    },
    destroy() {
      destroyed = true;
    },
  };
}
