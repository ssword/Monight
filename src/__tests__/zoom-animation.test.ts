// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createZoomAnimation, type ZoomGeometry } from '../app/zoom-animation';

type Point = { x: number; y: number };

/**
 * A viewer with three 100x80 pages 10px apart: the live layout is a function of `scale` and the
 * scroll offset, and the page container's transform is read back from its style.
 */
const setup = (options: { reducedMotion?: boolean } = {}) => {
  const viewport = document.createElement('div');
  const pages = document.createElement('div');
  viewport.append(pages);
  document.body.append(viewport);
  const layout = { scale: 1, scroll: 0, viewportTop: 0 };
  const geometry: ZoomGeometry = {
    scale: () => layout.scale,
    pageCount: () => 3,
    pageBounds: (index) => ({
      left: 20,
      top: layout.viewportTop - layout.scroll + index * (100 * layout.scale + 10),
      width: 80 * layout.scale,
      height: 100 * layout.scale,
    }),
  };
  let time = 0;
  let pending: (() => void) | null = null;
  let layoutChanged = () => {};
  const afterFrame = vi.fn();
  const animation = createZoomAnimation({
    viewport: () => viewport,
    geometry,
    now: () => time,
    requestFrame: (callback) => {
      pending = callback;
      return 1;
    },
    cancelFrame: () => {
      pending = null;
    },
    prefersReducedMotion: () => options.reducedMotion ?? false,
    observeLayout: (_element, callback) => {
      layoutChanged = callback;
      return { stop: () => {}, afterFrame };
    },
  });
  const frame = (at: number) => {
    time = at;
    const callback = pending;
    pending = null;
    callback?.();
  };
  /** Where a point of the live layout is painted, under the page container's transform. */
  const painted = (point: Point): Point => {
    const origin = pages.style.transformOrigin.split(' ').map(parseFloat);
    const match = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(
      pages.style.transform,
    );
    if (!match) return point;
    const [tx, ty, s] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const [ox, oy] = origin;
    return { x: ox + tx + s * (point.x - ox), y: oy + ty + s * (point.y - oy) };
  };
  /** Where the top of the first page is painted. */
  const pageTop = (): number => painted({ x: 20, y: geometry.pageBounds(0)?.top ?? 0 }).y;
  /** How tall the first page is painted. */
  const pageHeight = (): number => {
    const bounds = geometry.pageBounds(0);
    if (!bounds) return 0;
    return (
      painted({ x: 20, y: bounds.top + bounds.height }).y - painted({ x: 20, y: bounds.top }).y
    );
  };
  /** The viewer applies a zoom: the layout is at `scale` and `scroll` from now on. */
  const relayout = (scale: number, scroll = layout.scroll) => {
    layout.scale = scale;
    layout.scroll = scroll;
    layoutChanged();
  };
  return {
    animation,
    viewport,
    pages,
    layout,
    frame,
    painted,
    pageTop,
    pageHeight,
    relayout,
    afterFrame,
    hasFrame: () => pending !== null,
  };
};

describe('Zoom Animation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('shows no transform until the layout changes, so nothing is painted early', () => {
    const { animation, pages, pageHeight } = setup();
    animation.begin({ x: 60, y: 0 });
    expect(pages.style.transform).toBe('');
    expect(pageHeight()).toBe(100);
  });

  it('paints the old on-screen size from the first frame of the new layout, before the commit finishes', () => {
    const { animation, pages, relayout, pageHeight, pageTop } = setup();
    animation.begin({ x: 60, y: 0 });
    // The layout lands at twice the size and the viewer scrolls proportionally; nothing is
    // committed yet, and the frame about to be painted still shows the old size and place.
    relayout(2, 0);
    expect(pages.style.transform).not.toBe('');
    expect(pageHeight()).toBeCloseTo(100, 6);
    expect(pageTop()).toBeCloseTo(0, 6);
    // The commit's own re-anchor scroll is followed, not painted.
    relayout(2, 150);
    expect(pageHeight()).toBeCloseTo(100, 6);
    expect(pageTop()).toBeCloseTo(0, 6);
  });

  it('eases the page between its old and new on-screen size once committed, never going back', () => {
    const { animation, pages, relayout, frame, pageHeight } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    run.committed();
    const heights = [pageHeight()];
    for (let at = 16; at <= 160; at += 16) {
      frame(at);
      heights.push(pageHeight());
    }
    expect(heights[0]).toBeCloseTo(100, 6);
    for (let i = 1; i < heights.length; i += 1) {
      expect(heights[i]).toBeGreaterThanOrEqual(heights[i - 1]);
      expect(heights[i]).toBeLessThan(200);
    }
    // Easing out: past halfway in half the time.
    expect(heights[Math.floor(heights.length / 2)]).toBeGreaterThan(150);
    for (let at = 176; at <= 400; at += 16) frame(at);
    expect(pages.style.transform).toBe('');
    expect(pages.style.transformOrigin).toBe('');
  });

  it('does not start the clock until the zoom is committed', () => {
    const { animation, relayout, frame, pageHeight } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    frame(100);
    frame(300);
    expect(pageHeight()).toBeCloseTo(100, 6);
    run.committed();
    frame(316);
    expect(pageHeight()).toBeCloseTo(100, 6);
  });

  it('a stalled frame advances the easing by about two frames at most', () => {
    const { animation, relayout, frame, pageHeight } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    run.committed();
    frame(0);
    frame(100);
    // 32 ms of a 200 ms ease-out: about half-way at most, not the end.
    expect(pageHeight()).toBeLessThan(190);
    expect(pageHeight()).toBeGreaterThan(100);
  });

  it('keeps the pivot content in place when the commit clamps the re-anchor', () => {
    const { animation, relayout, frame, painted, layout } = setup();
    // The reader's place is the top of the viewport, on content 40px down the first page.
    const run = animation.begin({ x: 60, y: 40 });
    const content = () => ({ x: 60, y: 0.4 * 100 * layout.scale - layout.scroll });
    relayout(2, 80);
    // The viewer could only scroll to 30 (near the end of the document), not 80.
    relayout(2, 30);
    run.committed();
    const seen = [painted(content()).y];
    for (let at = 16; at <= 300; at += 16) {
      frame(at);
      seen.push(painted(content()).y);
    }
    // It started where the reader saw it and ends where the layout puts it, smoothly.
    expect(seen[0]).toBeCloseTo(40, 6);
    expect(seen[seen.length - 1]).toBeCloseTo(0.4 * 200 - 30, 6);
    const end = seen[seen.length - 1];
    for (let i = 1; i < seen.length; i += 1) {
      expect(Math.abs(seen[i] - end)).toBeLessThanOrEqual(Math.abs(seen[i - 1] - end) + 1e-6);
    }
  });

  it('follows scroll that lands after the frame callbacks, before the next paint', () => {
    const { animation, relayout, frame, pageTop, afterFrame } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    run.committed();
    frame(16);
    expect(afterFrame).toHaveBeenCalled();
    // A scroll lands after our frame callback; the after-frame pass corrects it.
    relayout(2, 60);
    expect(pageTop()).toBeCloseTo(0, 1);
  });

  it('never applies a transform under reduced motion', () => {
    const { animation, pages, relayout, hasFrame } = setup({ reducedMotion: true });
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    run.committed();
    expect(pages.style.transform).toBe('');
    expect(hasFrame()).toBe(false);
  });

  it('ends at once when the zoom changed nothing', () => {
    const { animation, pages, hasFrame } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    run.committed();
    expect(pages.style.transform).toBe('');
    expect(hasFrame()).toBe(false);
  });

  it('ends at once on finish() and stops listening', () => {
    const { animation, viewport, pages, relayout, hasFrame } = setup();
    animation.begin({ x: 60, y: 0 });
    relayout(2);
    animation.finish();
    expect(pages.style.transform).toBe('');
    expect(hasFrame()).toBe(false);
    pages.style.transform = 'translate(1px, 1px)';
    viewport.dispatchEvent(new Event('wheel'));
    expect(pages.style.transform).toBe('translate(1px, 1px)');
  });

  it('a failed or dropped zoom cancels its animation', () => {
    const { animation, pages, relayout } = setup();
    const run = animation.begin({ x: 60, y: 0 });
    relayout(2);
    run.cancel();
    expect(pages.style.transform).toBe('');
  });

  describe('reader input', () => {
    // The commit takes a few frames; input during them ends the animation as it does later.
    it.each([
      'wheel',
      'pointerdown',
      'touchstart',
    ])('ends at once on %s in the viewport, even before the zoom is committed', (type) => {
      const { animation, viewport, pages, relayout } = setup();
      animation.begin({ x: 60, y: 0 });
      relayout(2);
      expect(pages.style.transform).not.toBe('');
      viewport.dispatchEvent(new Event(type, { bubbles: true }));
      expect(pages.style.transform).toBe('');
    });

    it.each([
      ' ',
      'PageDown',
      'PageUp',
      'Home',
      'End',
      'ArrowDown',
      'ArrowUp',
    ])('ends at once on the %s key', (key) => {
      const { animation, pages, relayout } = setup();
      animation.begin({ x: 60, y: 0 });
      relayout(2);
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      expect(pages.style.transform).toBe('');
    });

    it('keeps going on other keys and on zoom shortcuts', () => {
      const { animation, pages, relayout } = setup();
      animation.begin({ x: 60, y: 0 });
      relayout(2);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true }),
      );
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true }),
      );
      expect(pages.style.transform).not.toBe('');
    });

    it('is not ended by the scrolling the zoom itself causes', () => {
      const { animation, viewport, pages, layout, relayout, pageHeight } = setup();
      animation.begin({ x: 60, y: 0 });
      relayout(2);
      layout.scroll = 120;
      viewport.dispatchEvent(new Event('scroll'));
      expect(pages.style.transform).not.toBe('');
      expect(pageHeight()).toBeCloseTo(100, 6);
    });
  });

  describe('retargeting', () => {
    // Points of the first page, as fractions of it.
    const spots = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: 0, y: 1 },
    ];

    it.each([
      { name: 'zooming further in', frames: [60], to: 3 },
      { name: 'between several frames', frames: [30, 90], to: 3 },
      { name: 'zooming back out', frames: [60], to: 1 },
    ])('shows the same geometry just before and after a retarget ($name)', ({ frames, to }) => {
      const { animation, relayout, frame, painted, layout } = setup();
      const where = (spot: Point) => ({
        x: 20 + spot.x * 80 * layout.scale,
        y: layout.viewportTop - layout.scroll + spot.y * 100 * layout.scale,
      });
      const first = animation.begin({ x: 60, y: 0 });
      relayout(2);
      first.committed();
      frame(0);
      for (const at of frames) frame(at);
      const before = spots.map((spot) => painted(where(spot)));
      animation.begin({ x: 60, y: 0 });
      spots.forEach((spot, i) => {
        expect(painted(where(spot)).x).toBeCloseTo(before[i].x, 6);
        expect(painted(where(spot)).y).toBeCloseTo(before[i].y, 6);
      });
      // Its layout lands (the pivot content keeps its place, as a zoom about the pivot does).
      relayout(to);
      spots.forEach((spot, i) => {
        expect(painted(where(spot)).x).toBeCloseTo(before[i].x, 6);
        expect(painted(where(spot)).y).toBeCloseTo(before[i].y, 6);
      });
    });

    it('continues from what is on screen: no frame goes back to the old size', () => {
      const { animation, relayout, frame, pageHeight } = setup();
      const first = animation.begin({ x: 60, y: 0 });
      relayout(2);
      first.committed();
      frame(0);
      frame(40);
      const mid = pageHeight();
      expect(mid).toBeGreaterThan(100);
      const second = animation.begin({ x: 60, y: 0 });
      // Requesting the next zoom changes nothing on screen until its layout lands.
      expect(pageHeight()).toBeCloseTo(mid, 6);
      relayout(3);
      expect(pageHeight()).toBeCloseTo(mid, 6);
      second.committed();
      const heights = [pageHeight()];
      for (let at = 56; at <= 400; at += 16) {
        frame(at);
        heights.push(pageHeight());
      }
      for (let i = 1; i < heights.length; i += 1) {
        expect(heights[i]).toBeGreaterThanOrEqual(heights[i - 1] - 1e-6);
      }
      expect(heights[heights.length - 1]).toBeCloseTo(300, 6);
    });

    it('reaches no transform about 200 ms after the last retarget', () => {
      const { animation, pages, relayout, frame } = setup();
      const first = animation.begin({ x: 60, y: 0 });
      relayout(2);
      first.committed();
      frame(0);
      frame(100);
      const second = animation.begin({ x: 60, y: 0 });
      relayout(3);
      second.committed();
      frame(116);
      for (let at = 132; at < 300; at += 16) frame(at);
      expect(pages.style.transform).not.toBe('');
      for (let at = 316; at <= 500; at += 16) frame(at);
      expect(pages.style.transform).toBe('');
      expect(pages.style.transformOrigin).toBe('');
    });

    it('ignores the commit of a zoom that was retargeted', () => {
      const { animation, relayout, frame, pageHeight } = setup();
      const first = animation.begin({ x: 60, y: 0 });
      relayout(2);
      const second = animation.begin({ x: 60, y: 0 });
      relayout(3);
      first.committed();
      frame(0);
      frame(500);
      // The second zoom has not committed, so it has not begun to ease.
      expect(pageHeight()).toBeCloseTo(100, 6);
      second.committed();
      for (let at = 516; at <= 900; at += 16) frame(at);
      expect(pageHeight()).toBeCloseTo(300, 6);
    });

    it('ends at the identity after several quick retargets', () => {
      const { animation, pages, relayout, frame, hasFrame } = setup();
      let at = 0;
      for (const scale of [1.25, 1.5, 1.75, 2]) {
        const run = animation.begin({ x: 60, y: 0 });
        relayout(scale);
        run.committed();
        frame(at);
        at += 50;
        frame(at);
      }
      for (let i = 0; i < 40; i += 1) {
        at += 16;
        frame(at);
      }
      expect(pages.style.transform).toBe('');
      expect(hasFrame()).toBe(false);
    });
  });
});
