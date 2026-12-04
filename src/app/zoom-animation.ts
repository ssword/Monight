import type { ViewportPoint } from '../reader/reader-actions';

export interface ZoomAnimationTransform {
  readonly scale: number;
  readonly translateX: number;
  readonly translateY: number;
}

export interface ZoomAnimationTransformInput {
  /** What the reader saw when the zoom was requested (or retargeted): scale and pivot position. */
  readonly from: { readonly scale: number; readonly position: ViewportPoint };
  /** The live layout's scale and where the pivot content sits in it (no transform applied). */
  readonly liveScale: number;
  readonly livePosition: ViewportPoint;
  /** 0 shows `from`; 1 shows the live layout as it is. */
  readonly progress: number;
}

/**
 * The transform that makes the live layout look like it is part-way from what the reader saw to
 * where the layout is. Apply it with `transform-origin` at `livePosition`:
 * `translate(translateX, translateY) scale(scale)`. The pivot content appears at a position and
 * scale eased between `from` and the live layout, however the live layout moves meanwhile.
 */
export function zoomAnimationTransform({
  from,
  liveScale,
  livePosition,
  progress,
}: ZoomAnimationTransformInput): ZoomAnimationTransform {
  if (progress >= 1) return { scale: 1, translateX: 0, translateY: 0 };
  const remaining = 1 - progress;
  const shownScale = from.scale + (liveScale - from.scale) * progress;
  return {
    scale: shownScale / liveScale,
    translateX: (from.position.x - livePosition.x) * remaining,
    translateY: (from.position.y - livePosition.y) * remaining,
  };
}

export interface LayoutBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** A place in the document that stays put as the layout is zoomed: a page and a point on it. */
export interface ContentPoint {
  readonly pageIndex: number;
  /** Position within the page's bounds, 0 to 1 (or outside, for the margin around it). */
  readonly fractionX: number;
  readonly fractionY: number;
}

/** The live layout, as the page container shows it with no transform applied. */
export interface ZoomGeometry {
  /** The scale the layout is at now. */
  scale(): number;
  pageCount(): number;
  /** Where a page sits on screen; null when it is not laid out. */
  pageBounds(pageIndex: number): LayoutBounds | null;
}

/** The content at a screen point of the live layout: the nearest page, and the point on it. */
export function contentPointAt(geometry: ZoomGeometry, point: ViewportPoint): ContentPoint | null {
  let nearest: { pageIndex: number; bounds: LayoutBounds; distance: number } | null = null;
  for (let pageIndex = 0; pageIndex < geometry.pageCount(); pageIndex += 1) {
    const bounds = geometry.pageBounds(pageIndex);
    if (!bounds || bounds.width === 0 || bounds.height === 0) continue;
    const distance =
      Math.max(bounds.top - point.y, 0, point.y - (bounds.top + bounds.height)) +
      Math.max(bounds.left - point.x, 0, point.x - (bounds.left + bounds.width));
    if (!nearest || distance < nearest.distance) nearest = { pageIndex, bounds, distance };
    if (distance === 0) break;
  }
  if (!nearest) return null;
  const { bounds, pageIndex } = nearest;
  return {
    pageIndex,
    fractionX: (point.x - bounds.left) / bounds.width,
    fractionY: (point.y - bounds.top) / bounds.height,
  };
}

/** Where a content point sits on screen in the live layout. */
export function contentPointPosition(
  geometry: ZoomGeometry,
  content: ContentPoint,
): ViewportPoint | null {
  const bounds = geometry.pageBounds(content.pageIndex);
  if (!bounds) return null;
  return {
    x: bounds.left + content.fractionX * bounds.width,
    y: bounds.top + content.fractionY * bounds.height,
  };
}

export const ZOOM_ANIMATION_DURATION_MS = 200;

/**
 * The page container that holds the laid-out pages and gets the transform: the scrolling
 * viewport's only child.
 */
export function pageContainerOf(viewport: Element | null): HTMLElement | null {
  const container = viewport?.firstElementChild;
  return container instanceof HTMLElement ? container : null;
}

/** Where the reader's place sits in the viewport: horizontally centred, at the top. */
export function readingPositionPivot(viewport: Element): ViewportPoint {
  const bounds = viewport.getBoundingClientRect();
  return { x: bounds.left + bounds.width / 2, y: bounds.top };
}

export interface ZoomAnimationOptions {
  /** The scrolling viewport; its first child is the page container that gets the transform. */
  readonly viewport: () => Element | null;
  readonly geometry: ZoomGeometry;
  readonly now?: () => number;
  readonly requestFrame?: (callback: () => void) => number;
  readonly cancelFrame?: (handle: number) => void;
  /** Read at the start of each zoom. */
  readonly prefersReducedMotion?: () => boolean;
  readonly durationMs?: number;
  /** Watches the page container for layout changes; see `LayoutObserver`. */
  readonly observeLayout?: (element: HTMLElement, callback: () => void) => LayoutObserver;
}

/** One zoom's hold on the animation; it does nothing once the animation was retargeted or ended. */
export interface ZoomAnimationRun {
  /** The zoom has been applied to the layout; the animation may now end when its time is up. */
  committed(): void;
  /** The zoom failed or was dropped: end the animation. */
  cancel(): void;
}

export interface ZoomAnimation {
  /**
   * Call when a zoom is requested, before it is applied. From here until it ends, every frame
   * shows the pivot content eased between what the reader sees now (a running animation's
   * transform included) and where the layout puts it, however the layout moves meanwhile.
   * `pivot` is a position as the reader sees it on screen.
   */
  begin(pivot: ViewportPoint): ZoomAnimationRun;
  /** Ends a running animation at once, leaving no transform. */
  finish(): void;
}

const easeOut = (t: number): number => 1 - (1 - t) ** 3;

const INTERRUPTING_INPUTS = ['wheel', 'pointerdown', 'touchstart'] as const;
const SCROLL_KEYS = new Set([' ', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);
const SCALE_EPSILON = 1e-9;
/** A frame that stalls (a long task) still moves the easing along by about two frames at most. */
const MAX_FRAME_STEP_MS = 32;
const NO_RUN: ZoomAnimationRun = { committed: () => {}, cancel: () => {} };

/** What is on screen: the transform, and the layout position it pivots on. */
interface Shown {
  readonly transform: ZoomAnimationTransform;
  readonly origin: ViewportPoint;
}

interface Run {
  readonly pageContainer: HTMLElement;
  readonly content: ContentPoint;
  /** What the reader saw when this zoom was requested. */
  readonly from: { readonly scale: number; readonly position: ViewportPoint };
  /** The layout scale when requested; a different one means the zoom has reached the layout. */
  readonly requestedAtScale: number;
  /** The layout has reached the new scale (the zoom may still be settling). */
  layoutChanged: boolean;
  /** The zoom has been fully applied, re-anchor included; only now does the easing run. */
  committed: boolean;
  /**
   * How far the easing has run, in frame time. It begins at the first frame after the commit, so
   * the first painted frame is still at the start, and a stalled frame advances it by only
   * `MAX_FRAME_STEP_MS` (though never more than one duration behind the clock).
   */
  elapsedMs: number;
  /** When the easing began (its first frame); null before. */
  startedAt: number | null;
  /** When the last frame advanced `elapsedMs`; null until the easing begins. */
  lastFrameAt: number | null;
  shown: Shown | null;
  frame: number | null;
  detach: () => void;
}

export interface LayoutObserver {
  stop(): void;
  /**
   * Asks for the callback once more after this frame's other work (animation frame callbacks,
   * layout), before it is painted. Programmatic scrolling can land in that other work, and a
   * scroll event only follows in the next frame.
   */
  afterFrame(): void;
}

/**
 * Calls `callback` as soon as the page container's content changes (a DOM mutation, which runs
 * before any other task or frame), and whenever its size changes or a frame asks for it
 * (`afterFrame`), both before the next paint. The container's own style, which the animation
 * writes, is not a change.
 */
function observePageLayout(element: HTMLElement, callback: () => void): LayoutObserver {
  const mutations = new MutationObserver((records) => {
    if (records.some((record) => record.target !== element)) callback();
  });
  mutations.observe(element, { attributes: true, childList: true, subtree: true });
  // A resize observer fires after layout, after every animation frame callback; the probe (a
  // Monight-owned element, outside the viewer's DOM) changes size whenever a frame asks, so
  // that it does.
  const probe = element.ownerDocument.createElement('div');
  probe.style.cssText =
    'position:fixed;top:0;left:0;height:1px;width:0;visibility:hidden;pointer-events:none';
  element.ownerDocument.body.append(probe);
  const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(callback);
  resizes?.observe(element);
  resizes?.observe(probe);
  let wide = false;
  return {
    stop: () => {
      mutations.disconnect();
      resizes?.disconnect();
      probe.remove();
    },
    afterFrame: () => {
      wide = !wide;
      probe.style.width = wide ? '1px' : '0';
    },
  };
}

const isIdentity = ({ scale, translateX, translateY }: ZoomAnimationTransform): boolean =>
  Math.abs(scale - 1) < 1e-6 && Math.abs(translateX) < 1e-3 && Math.abs(translateY) < 1e-3;

/** The layout position of a point the reader sees under `shown`. */
const layoutPointUnder = (shown: Shown, point: ViewportPoint): ViewportPoint => {
  const { transform: t, origin } = shown;
  return {
    x: origin.x + (point.x - origin.x - t.translateX) / t.scale,
    y: origin.y + (point.y - origin.y - t.translateY) / t.scale,
  };
};

export function createZoomAnimation({
  viewport,
  geometry,
  now = () => performance.now(),
  requestFrame = (callback) => requestAnimationFrame(callback),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
  prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  durationMs = ZOOM_ANIMATION_DURATION_MS,
  observeLayout = observePageLayout,
}: ZoomAnimationOptions): ZoomAnimation {
  let current: Run | null = null;

  const clearTransform = (pageContainer: HTMLElement): void => {
    pageContainer.style.transform = '';
    pageContainer.style.transformOrigin = '';
  };

  /** Runs `read` against the live layout: the transform is off while it runs, and not painted off. */
  const measureLive = <T>(pageContainer: HTMLElement, read: () => T): T => {
    const { transform, transformOrigin } = pageContainer.style;
    clearTransform(pageContainer);
    try {
      return read();
    } finally {
      pageContainer.style.transform = transform;
      pageContainer.style.transformOrigin = transformOrigin;
    }
  };

  const finish = (): void => {
    const run = current;
    if (!run) return;
    current = null;
    if (run.frame !== null) cancelFrame(run.frame);
    run.detach();
    clearTransform(run.pageContainer);
  };

  /** Puts on screen what this moment of the animation looks like, from the live layout. */
  const update = (run: Run): void => {
    const live = measureLive(run.pageContainer, () => {
      const position = contentPointPosition(geometry, run.content);
      if (!position) return null;
      const bounds = run.pageContainer.getBoundingClientRect();
      return { scale: geometry.scale(), position, left: bounds.left, top: bounds.top };
    });
    if (!live) return;
    if (Math.abs(live.scale - run.requestedAtScale) > SCALE_EPSILON) run.layoutChanged = true;
    const elapsed = run.elapsedMs / durationMs;
    if (elapsed >= 1 && run.committed) {
      finish();
      return;
    }
    const transform = zoomAnimationTransform({
      from: run.from,
      liveScale: live.scale,
      livePosition: live.position,
      progress: easeOut(Math.min(Math.max(elapsed, 0), 1)),
    });
    run.shown = { transform, origin: live.position };
    if (isIdentity(transform)) {
      clearTransform(run.pageContainer);
      return;
    }
    run.pageContainer.style.transformOrigin = `${live.position.x - live.left}px ${live.position.y - live.top}px`;
    run.pageContainer.style.transform = `translate(${transform.translateX}px, ${transform.translateY}px) scale(${transform.scale})`;
  };

  const begin = (pivot: ViewportPoint): ZoomAnimationRun => {
    const viewportElement = viewport();
    const pageContainer = pageContainerOf(viewportElement);
    if (!(viewportElement instanceof HTMLElement) || !pageContainer || prefersReducedMotion()) {
      finish();
      return NO_RUN;
    }
    // A retarget starts from what is on screen now, transform included.
    const previous = current?.pageContainer === pageContainer ? current : null;
    if (current && !previous) finish();
    const shown = previous?.shown ?? null;
    const layoutPivot = shown ? layoutPointUnder(shown, pivot) : pivot;
    const start = measureLive(pageContainer, () => ({
      content: contentPointAt(geometry, layoutPivot),
      scale: geometry.scale(),
    }));
    if (!start.content) {
      finish();
      return NO_RUN;
    }
    if (previous) {
      current = null;
      if (previous.frame !== null) cancelFrame(previous.frame);
      previous.detach();
    }
    const run: Run = {
      pageContainer,
      content: start.content,
      from: { scale: start.scale * (shown?.transform.scale ?? 1), position: pivot },
      requestedAtScale: start.scale,
      layoutChanged: false,
      committed: false,
      elapsedMs: 0,
      startedAt: null,
      lastFrameAt: null,
      shown: null,
      frame: null,
      detach: () => {},
    };
    current = run;

    const refresh = (): void => {
      if (current === run) update(run);
    };
    const interrupt = (): void => {
      if (current === run) finish();
    };
    const interruptOnScrollKey = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (SCROLL_KEYS.has(event.key)) interrupt();
    };
    const tick = (): void => {
      run.frame = null;
      if (run.committed) {
        const at = now();
        if (run.lastFrameAt !== null && run.startedAt !== null) {
          const stepped = run.elapsedMs + Math.min(at - run.lastFrameAt, MAX_FRAME_STEP_MS);
          // Slow frames stretch the easing, but by one duration at most.
          run.elapsedMs = Math.max(stepped, at - run.startedAt - durationMs);
        } else {
          run.startedAt = at;
        }
        run.lastFrameAt = at;
      }
      refresh();
      if (current === run) {
        layout.afterFrame();
        run.frame = requestFrame(tick);
      }
    };
    // Only reader input ends the animation; the scrolls and resizes the zoom itself causes are
    // followed, so no frame is painted with a stale transform.
    for (const type of INTERRUPTING_INPUTS) {
      viewportElement.addEventListener(type, interrupt, { passive: true });
    }
    viewportElement.ownerDocument.addEventListener('keydown', interruptOnScrollKey, true);
    viewportElement.addEventListener('scroll', refresh, { passive: true });
    const layout = observeLayout(pageContainer, refresh);
    run.detach = () => {
      for (const type of INTERRUPTING_INPUTS) viewportElement.removeEventListener(type, interrupt);
      viewportElement.ownerDocument.removeEventListener('keydown', interruptOnScrollKey, true);
      viewportElement.removeEventListener('scroll', refresh);
      layout.stop();
    };
    update(run);
    if (current === run) run.frame = requestFrame(tick);

    return {
      committed: () => {
        if (current !== run) return;
        run.committed = true;
        update(run);
        if (current !== run) return;
        // The layout did not change: nothing to ease unless a retarget left a transform.
        if (!run.layoutChanged && (!run.shown || isIdentity(run.shown.transform))) finish();
      },
      cancel: () => {
        if (current === run) finish();
      },
    };
  };

  return { begin, finish };
}
