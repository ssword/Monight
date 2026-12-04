// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { createZoomAnimation } from '../app/zoom-animation';

const setup = (options: { reducedMotion?: boolean } = {}) => {
  const viewport = document.createElement('div');
  const pages = document.createElement('div');
  viewport.append(pages);
  document.body.append(viewport);
  let time = 0;
  let pending: (() => void) | null = null;
  const animation = createZoomAnimation({
    viewport: () => viewport,
    now: () => time,
    requestFrame: (callback) => {
      pending = callback;
      return 1;
    },
    cancelFrame: () => {
      pending = null;
    },
    prefersReducedMotion: () => options.reducedMotion ?? false,
  });
  const frame = (at: number) => {
    time = at;
    const callback = pending;
    pending = null;
    callback?.();
  };
  const play = () =>
    animation.play({
      fromScale: 1,
      toScale: 2,
      pivot: { x: 100, y: 0 },
    });
  return { animation, viewport, pages, frame, play, hasFrame: () => pending !== null };
};

describe('Zoom Animation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('starts at the old on-screen size and eases the page container to no transform', () => {
    const { pages, frame, play } = setup();
    play();
    expect(pages.style.transform).toBe('translate(0px, 0px) scale(0.5)');
    frame(100);
    const mid = Number(/scale\(([\d.]+)\)/.exec(pages.style.transform)?.[1]);
    expect(mid).toBeGreaterThan(0.5);
    expect(mid).toBeLessThan(1);
    // Easing out: past halfway in half the time.
    expect(mid).toBeGreaterThan(0.75);
    frame(200);
    expect(pages.style.transform).toBe('');
    expect(pages.style.transformOrigin).toBe('');
  });

  it('never applies a transform under reduced motion', () => {
    const { pages, frame, play, hasFrame } = setup({ reducedMotion: true });
    play();
    expect(pages.style.transform).toBe('');
    expect(hasFrame()).toBe(false);
    frame(100);
    expect(pages.style.transform).toBe('');
  });

  it('ends at once on finish()', () => {
    const { animation, pages, hasFrame, play } = setup();
    play();
    animation.finish();
    expect(pages.style.transform).toBe('');
    expect(hasFrame()).toBe(false);
  });

  it.each(['wheel', 'pointerdown', 'touchstart'])('ends at once on %s in the viewport', (type) => {
    const { viewport, pages, play } = setup();
    play();
    viewport.dispatchEvent(new Event(type, { bubbles: true }));
    expect(pages.style.transform).toBe('');
  });

  it('ends at once when the viewport scrolls from where the animation began', () => {
    const { viewport, pages, play } = setup();
    play();
    // The commit's own re-anchor scroll event may arrive after play; it moves nothing.
    viewport.dispatchEvent(new Event('scroll'));
    expect(pages.style.transform).not.toBe('');
    viewport.scrollTop = 40;
    viewport.dispatchEvent(new Event('scroll'));
    expect(pages.style.transform).toBe('');
  });

  it('stops listening once it has ended', () => {
    const { animation, viewport, pages, play } = setup();
    play();
    animation.finish();
    pages.style.transform = 'translate(1px, 1px)';
    viewport.dispatchEvent(new Event('wheel'));
    expect(pages.style.transform).toBe('translate(1px, 1px)');
  });

  describe('retargeting', () => {
    type Pt = { x: number; y: number };
    // Where layout content at `point` shows on screen under the page container's transform.
    const onScreen = (pages: HTMLElement, point: Pt): Pt => {
      const [ox, oy] = pages.style.transformOrigin.split(' ').map(parseFloat);
      const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(
        pages.style.transform,
      );
      if (!m) return point;
      const [tx, ty, s] = [Number(m[1]), Number(m[2]), Number(m[3])];
      return { x: ox + tx + s * (point.x - ox), y: oy + ty + s * (point.y - oy) };
    };
    // Where a layout point moves to when the layout zooms about the pivot by `ratio`.
    const relayout = (point: Pt, pivot: Pt, ratio: number): Pt => ({
      x: pivot.x + ratio * (point.x - pivot.x),
      y: pivot.y + ratio * (point.y - pivot.y),
    });
    const pivot = { x: 100, y: 20 };
    const edges = [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 300, y: 500 },
      { x: 100, y: 20 },
    ];

    it.each([
      { name: 'zooming further in', frames: [60], to: 3 },
      { name: 'between several frames', frames: [30, 90], to: 3 },
      { name: 'zooming back out', frames: [60], to: 1 },
    ])('shows the same geometry just before and after a retarget ($name)', ({ frames, to }) => {
      const { animation, pages, frame } = setup();
      animation.play({ fromScale: 1, toScale: 2, pivot });
      for (const at of frames) frame(at);
      const before = edges.map((p) => onScreen(pages, p));
      animation.hold();
      animation.play({ fromScale: 2, toScale: to, pivot });
      edges.forEach((p, i) => {
        const after = onScreen(pages, relayout(p, pivot, to / 2));
        expect(after.x).toBeCloseTo(before[i].x, 6);
        expect(after.y).toBeCloseTo(before[i].y, 6);
      });
    });

    it('reaches no transform about 200 ms after the last retarget', () => {
      const { animation, pages, frame } = setup();
      animation.play({ fromScale: 1, toScale: 2, pivot });
      frame(100);
      animation.hold();
      animation.play({ fromScale: 2, toScale: 3, pivot });
      frame(250);
      expect(pages.style.transform).not.toBe('');
      frame(300);
      expect(pages.style.transform).toBe('');
      expect(pages.style.transformOrigin).toBe('');
    });

    it('ends at the identity after several quick retargets', () => {
      const { animation, pages, frame, hasFrame } = setup();
      animation.play({ fromScale: 1, toScale: 1.25, pivot });
      for (const [at, from, to] of [
        [50, 1.25, 1.5],
        [100, 1.5, 1.75],
        [150, 1.75, 2],
      ] as const) {
        frame(at);
        animation.hold();
        animation.play({ fromScale: from, toScale: to, pivot });
      }
      frame(250);
      expect(pages.style.transform).not.toBe('');
      frame(350);
      expect(pages.style.transform).toBe('');
      expect(hasFrame()).toBe(false);
    });

    it('survives the commit scrolling the viewport while held, then ends on later scrolls', () => {
      const { animation, viewport, pages, play } = setup();
      play();
      animation.hold();
      viewport.scrollTop = 40;
      viewport.dispatchEvent(new Event('scroll'));
      animation.play({ fromScale: 2, toScale: 3, pivot });
      expect(pages.style.transform).not.toBe('');
      viewport.scrollTop = 80;
      viewport.dispatchEvent(new Event('scroll'));
      expect(pages.style.transform).toBe('');
    });

    it('measures untransformed geometry while held, and maps screen points to layout points', () => {
      const { animation, pages, frame } = setup();
      animation.play({ fromScale: 1, toScale: 2, pivot });
      frame(60);
      const shown = onScreen(pages, { x: 300, y: 500 });
      expect(animation.layoutPoint(shown).x).toBe(shown.x); // running, not held: unchanged
      animation.hold();
      expect(pages.style.transform).toBe('');
      const layout = animation.layoutPoint(shown);
      expect(layout.x).toBeCloseTo(300, 6);
      expect(layout.y).toBeCloseTo(500, 6);
    });

    it('finish() after hold() leaves no transform', () => {
      const { animation, pages, play } = setup();
      play();
      animation.hold();
      animation.finish();
      expect(pages.style.transform).toBe('');
    });
  });
});
