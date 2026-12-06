import type { ViewMode } from '../lib/document-features';
import type { DispatchReaderAction, ViewportPoint } from '../reader/reader-actions';
import { embedPdfCanScrollSideways } from './embedpdf-navigation-geometry';

export interface TrackpadGesturesOptions {
  /** The document viewport host. Only gestures landing inside it are admitted. */
  host: HTMLElement;
  /** Trackpad gestures are admitted on macOS only (ADR 0005). */
  isMac: () => boolean;
  isSlideshow: () => boolean;
  dispatch: DispatchReaderAction;
  /** The active document's view mode; swipes turn pages in Single and Spread only. */
  viewMode: () => ViewMode | null;
  /** Topmost element at a viewport point; defaults to `document.elementFromPoint`. */
  elementAtPoint?: (point: ViewportPoint) => Element | null;
  /**
   * Whether the viewport can still scroll sideways in `direction` (1 = right,
   * -1 = left); defaults to the EmbedPDF scroller in the event path.
   */
  canScrollSideways?: (event: WheelEvent, direction: 1 | -1) => boolean;
}

/** A wheel-input silence this long ends a swipe (wheel events carry no phases). */
const SWIPE_QUIET_GAP_MS = 150;

const defaultCanScrollSideways = (event: WheelEvent, direction: 1 | -1): boolean =>
  embedPdfCanScrollSideways(event.composedPath(), direction);

export interface TrackpadGestures {
  /** Handle a native Smart Zoom (two-finger double tap) at the tap location. */
  smartZoom(point: ViewportPoint): void;
  destroy(): void;
}

/**
 * Input adapter that turns macOS trackpad gestures into Reader Actions.
 * Smart Zoom arrives from the native hook; swipes arrive as horizontal wheel input.
 */
export function createTrackpadGestures(options: TrackpadGesturesOptions): TrackpadGestures {
  const { host, isMac, isSlideshow, dispatch, viewMode } = options;
  const elementAtPoint =
    options.elementAtPoint ?? ((point) => document.elementFromPoint(point.x, point.y));
  const canScrollSideways = options.canScrollSideways ?? defaultCanScrollSideways;
  let destroyed = false;
  const admitted = (): boolean => !destroyed && isMac() && !isSlideshow();

  // A swipe is a run of wheel events separated by less than the quiet gap.
  let swipeActive = false;
  let swipeSettled = false; // started with scroll room, or already turned a page
  let quietTimer: ReturnType<typeof setTimeout> | undefined;

  const onWheel = (event: WheelEvent): void => {
    if (!admitted() || event.ctrlKey) return;
    if (event.deltaX === 0 || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      swipeActive = false;
    }, SWIPE_QUIET_GAP_MS);
    const direction = event.deltaX > 0 ? 1 : -1;
    if (!swipeActive) {
      swipeActive = true;
      swipeSettled = canScrollSideways(event, direction);
    }
    const mode = viewMode();
    if (swipeSettled || (mode !== 'single' && mode !== 'spread')) return;
    swipeSettled = true;
    const type = direction > 0 ? 'goToNextPage' : 'goToPreviousPage';
    void dispatch({ type }).catch((error: unknown) => {
      console.error('Swipe page turn failed:', error);
    });
  };
  host.addEventListener('wheel', onWheel, { passive: true });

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
      void dispatch({ type: 'smartZoom', focalPoint: point }).catch((error: unknown) => {
        console.error('Smart Zoom failed:', error);
      });
    },
    destroy() {
      destroyed = true;
      clearTimeout(quietTimer);
      host.removeEventListener('wheel', onWheel);
    },
  };
}
