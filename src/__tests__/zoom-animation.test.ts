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
});
