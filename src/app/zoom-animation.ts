export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface ZoomAnimationTransform {
  readonly scale: number;
  readonly translateX: number;
  readonly translateY: number;
}

export interface ZoomAnimationTransformInput {
  /** Scale shown before the zoom, and the one the viewer has committed to. */
  readonly fromScale: number;
  readonly toScale: number;
  /** Where the pivot content sat on screen before and after the committed zoom. */
  readonly pivotBefore: ScreenPoint;
  readonly pivotAfter: ScreenPoint;
  /** 0 shows the old on-screen size and position; 1 is the identity. */
  readonly progress: number;
}

/**
 * The transform that makes the committed layout look like an earlier on-screen size.
 * Apply it with `transform-origin` at the pivot's new position:
 * `translate(translateX, translateY) scale(scale)`.
 */
export function zoomAnimationTransform({
  fromScale,
  toScale,
  pivotBefore,
  pivotAfter,
  progress,
}: ZoomAnimationTransformInput): ZoomAnimationTransform {
  if (progress >= 1) return { scale: 1, translateX: 0, translateY: 0 };
  const remaining = 1 - progress;
  return {
    scale: 1 + (fromScale / toScale - 1) * remaining,
    translateX: (pivotBefore.x - pivotAfter.x) * remaining,
    translateY: (pivotBefore.y - pivotAfter.y) * remaining,
  };
}

interface LayoutBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Where the content that sat at `point` in the `before` layout sits in the `after` layout,
 * assuming the layout scaled uniformly. This is the pivot's new position for a focal-point zoom.
 */
export function contentPointAfter(
  point: ScreenPoint,
  before: LayoutBounds,
  after: LayoutBounds,
): ScreenPoint {
  if (before.width === 0 || before.height === 0) return point;
  return {
    x: after.left + ((point.x - before.left) / before.width) * after.width,
    y: after.top + ((point.y - before.top) / before.height) * after.height,
  };
}

export const ZOOM_ANIMATION_DURATION_MS = 200;

/** Where the reader's place sits in the viewport: horizontally centred, at the top. */
export function readingPositionPivot(viewport: Element): ScreenPoint {
  const bounds = viewport.getBoundingClientRect();
  return { x: bounds.left + bounds.width / 2, y: bounds.top };
}

export interface ZoomAnimationOptions {
  /** The scrolling viewport; its first child is the page container that gets the transform. */
  readonly viewport: () => Element | null;
  readonly now?: () => number;
  readonly requestFrame?: (callback: () => void) => number;
  readonly cancelFrame?: (handle: number) => void;
  /** Read at the start of each play. */
  readonly prefersReducedMotion?: () => boolean;
  readonly durationMs?: number;
}

export interface ZoomAnimationPlay {
  readonly fromScale: number;
  readonly toScale: number;
  /** Screen position of the content that stays still, before the committed zoom. */
  readonly pivot: ScreenPoint;
  /** Where that content sits after the committed zoom; defaults to `pivot`. */
  readonly pivotAfter?: ScreenPoint;
}

export interface ZoomAnimation {
  /**
   * Plays after the zoom is committed: the layout is already at `toScale`, and a transform
   * eases it from the old on-screen size to none.
   */
  play(zoom: ZoomAnimationPlay): void;
  /** Ends a running animation at once, leaving no transform. */
  finish(): void;
  /**
   * Call just before committing a zoom that may retarget a running animation: the animation
   * stops advancing but keeps showing what is on screen, and the next `play` continues from
   * there instead of from the old size. `finish` (or a reader input) still ends it.
   */
  hold(): void;
  /**
   * While held, maps a point as the reader sees it on screen to where that content sits in the
   * committed layout (the held transform is not applied, so layout can be measured).
   */
  layoutPoint(point: ScreenPoint): ScreenPoint;
}

const easeOut = (t: number): number => 1 - (1 - t) ** 3;

const INTERRUPTING_INPUTS = ['wheel', 'pointerdown', 'touchstart'] as const;

export function createZoomAnimation({
  viewport,
  now = () => performance.now(),
  requestFrame = (callback) => requestAnimationFrame(callback),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
  prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  durationMs = ZOOM_ANIMATION_DURATION_MS,
}: ZoomAnimationOptions): ZoomAnimation {
  let end: (() => void) | null = null;
  // The transform last put on screen, and the origin it was applied with.
  let onScreen: { transform: ZoomAnimationTransform; origin: ScreenPoint } | null = null;
  let held = false;
  let pagesElement: HTMLElement | null = null;
  let stopFrames: (() => void) | null = null;

  const finish = (): void => end?.();

  const hold = (): void => {
    if (!end) return;
    held = true;
    stopFrames?.();
    // Measuring (and the commit) happens against the plain layout; `play` shows the transform again.
    if (pagesElement) {
      pagesElement.style.transform = '';
      pagesElement.style.transformOrigin = '';
    }
  };

  const layoutPoint = (point: ScreenPoint): ScreenPoint => {
    if (!held || !onScreen) return point;
    const { transform: t, origin } = onScreen;
    return {
      x: origin.x + (point.x - origin.x - t.translateX) / t.scale,
      y: origin.y + (point.y - origin.y - t.translateY) / t.scale,
    };
  };

  const play = (requested: ZoomAnimationPlay): void => {
    // A retarget: the transform on screen now becomes the starting point against the new layout.
    const carried = held ? onScreen : null;
    finish();
    let zoom = requested;
    if (carried) {
      const { transform: t, origin } = carried;
      zoom = {
        ...requested,
        fromScale: requested.fromScale * t.scale,
        pivot: {
          x: t.scale * requested.pivot.x + origin.x * (1 - t.scale) + t.translateX,
          y: t.scale * requested.pivot.y + origin.y * (1 - t.scale) + t.translateY,
        },
      };
    }
    const viewportElement = viewport();
    const pages = viewportElement?.firstElementChild;
    if (!viewportElement || !(pages instanceof HTMLElement)) return;
    if (zoom.fromScale === zoom.toScale || prefersReducedMotion()) return;

    const pivotAfter = zoom.pivotAfter ?? zoom.pivot;
    const bounds = pages.getBoundingClientRect();
    pages.style.transformOrigin = `${pivotAfter.x - bounds.left}px ${pivotAfter.y - bounds.top}px`;
    const start = now();
    const origin = pivotAfter;
    pagesElement = pages;
    const scrollOrigin = { top: viewportElement.scrollTop, left: viewportElement.scrollLeft };
    let frame: number | null = null;

    const apply = (progress: number): void => {
      const t = zoomAnimationTransform({
        fromScale: zoom.fromScale,
        toScale: zoom.toScale,
        pivotBefore: zoom.pivot,
        pivotAfter,
        progress,
      });
      onScreen = { transform: t, origin };
      pages.style.transform = `translate(${t.translateX}px, ${t.translateY}px) scale(${t.scale})`;
    };
    const interrupt = (): void => finish();
    // The commit's own re-anchor can still deliver a scroll event; only movement counts.
    const interruptOnScroll = (): void => {
      if (held) return;
      if (
        viewportElement.scrollTop !== scrollOrigin.top ||
        viewportElement.scrollLeft !== scrollOrigin.left
      ) {
        finish();
      }
    };
    const tick = (): void => {
      frame = null;
      const elapsed = (now() - start) / durationMs;
      if (elapsed >= 1) {
        finish();
        return;
      }
      apply(easeOut(Math.max(0, elapsed)));
      frame = requestFrame(tick);
    };

    end = () => {
      end = null;
      held = false;
      onScreen = null;
      pagesElement = null;
      stopFrames = null;
      if (frame !== null) cancelFrame(frame);
      for (const type of INTERRUPTING_INPUTS) viewportElement.removeEventListener(type, interrupt);
      viewportElement.removeEventListener('scroll', interruptOnScroll);
      pages.style.transform = '';
      pages.style.transformOrigin = '';
    };
    for (const type of INTERRUPTING_INPUTS) {
      viewportElement.addEventListener(type, interrupt, { passive: true });
    }
    viewportElement.addEventListener('scroll', interruptOnScroll, { passive: true });
    stopFrames = () => {
      if (frame !== null) cancelFrame(frame);
      frame = null;
    };
    apply(0);
    frame = requestFrame(tick);
  };

  return { play, finish, hold, layoutPoint };
}
