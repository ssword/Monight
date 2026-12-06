// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTrackpadGestures } from '../app/trackpad-gestures';

describe('trackpad gestures: Smart Zoom', () => {
  let slideshow = false;
  let mac = true;
  let topmost: Element | null = null;
  const dispatch = vi.fn(async () => undefined);

  const create = () =>
    createTrackpadGestures({
      host: document.getElementById('pdf-container') as HTMLElement,
      isMac: () => mac,
      isSlideshow: () => slideshow,
      dispatch,
      viewMode: () => null,
      elementAtPoint: () => topmost,
    });

  beforeEach(() => {
    slideshow = false;
    mac = true;
    dispatch.mockClear();
    document.body.innerHTML = `
      <aside id="reader-sidebar"></aside>
      <div id="annotation-menu"></div>
      <div id="pdf-container"><div id="page"></div></div>`;
  });

  afterEach(() => {
    topmost = null;
  });

  it('dispatches smartZoom with its focal point for a tap over a page', () => {
    topmost = document.getElementById('page');
    create().smartZoom({ x: 120, y: 80 });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'smartZoom',
      focalPoint: { x: 120, y: 80 },
    });
  });

  it('dispatches for a tap on the gap between pages (the viewport host itself)', () => {
    topmost = document.getElementById('pdf-container');
    create().smartZoom({ x: 5, y: 6 });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(['reader-sidebar', 'annotation-menu'])('ignores a tap over %s', (id) => {
    topmost = document.getElementById(id);
    create().smartZoom({ x: 5, y: 6 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('ignores a tap that hits nothing', () => {
    topmost = null;
    create().smartZoom({ x: 5, y: 6 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('ignores taps during Slideshow', () => {
    topmost = document.getElementById('page');
    slideshow = true;
    create().smartZoom({ x: 5, y: 6 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does nothing on platforms other than macOS', () => {
    topmost = document.getElementById('page');
    mac = false;
    create().smartZoom({ x: 5, y: 6 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does nothing after destroy', () => {
    topmost = document.getElementById('page');
    const gestures = create();
    gestures.destroy();
    gestures.smartZoom({ x: 5, y: 6 });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('trackpad gestures: swipe page turns', () => {
  let mac = true;
  let slideshow = false;
  let viewMode: 'single' | 'continuous' | 'spread' | null = 'single';
  let room = { left: false, right: false };
  let adapter: ReturnType<typeof createTrackpadGestures>;
  const dispatch = vi.fn(async () => undefined);

  const wheel = (init: WheelEventInit) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    // happy-dom drops modifier keys from WheelEvent init.
    Object.defineProperty(event, 'ctrlKey', { value: init.ctrlKey ?? false });
    (document.getElementById('pdf-container') as HTMLElement).dispatchEvent(event);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mac = true;
    slideshow = false;
    viewMode = 'single';
    room = { left: false, right: false };
    dispatch.mockClear();
    document.body.innerHTML = '<div id="pdf-container"></div>';
    adapter = createTrackpadGestures({
      host: document.getElementById('pdf-container') as HTMLElement,
      isMac: () => mac,
      isSlideshow: () => slideshow,
      dispatch,
      viewMode: () => viewMode,
      canScrollSideways: (_event, direction) => (direction > 0 ? room.right : room.left),
    });
  });

  afterEach(() => {
    adapter.destroy();
    vi.useRealTimers();
  });

  it.each([
    'single',
    'spread',
  ] as const)('turns to the next page on a rightward swipe in %s view with no scroll room, once per swipe', (mode) => {
    viewMode = mode;
    for (const deltaX of [10, 40, 90, 60, 20]) {
      wheel({ deltaX, deltaY: 1 });
      vi.advanceTimersByTime(16);
    }
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'goToNextPage' });
  });

  it('turns to the previous page on a leftward swipe', () => {
    wheel({ deltaX: -30, deltaY: 0 });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'goToPreviousPage' });
  });

  it('does not turn pages in continuous view', () => {
    viewMode = 'continuous';
    wheel({ deltaX: 50, deltaY: 0 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('scrolls, and ignores momentum after reaching the edge, when the swipe started with room', () => {
    room = { left: false, right: true };
    wheel({ deltaX: 40, deltaY: 0 });
    room = { left: false, right: false };
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(16);
      wheel({ deltaX: 30, deltaY: 0 });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('turns exactly one page for a new swipe after a quiet gap at the edge', () => {
    room = { left: false, right: true };
    wheel({ deltaX: 40, deltaY: 0 });
    room = { left: false, right: false };
    wheel({ deltaX: 30, deltaY: 0 });
    vi.advanceTimersByTime(300);
    wheel({ deltaX: 40, deltaY: 0 });
    wheel({ deltaX: 40, deltaY: 0 });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'goToNextPage' });
  });

  it('ignores ctrl+wheel and mostly vertical input', () => {
    wheel({ deltaX: 50, deltaY: 0, ctrlKey: true });
    wheel({ deltaX: 20, deltaY: 60 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does nothing off macOS, in slideshow, or after destroy', () => {
    mac = false;
    wheel({ deltaX: 50, deltaY: 0 });
    mac = true;
    slideshow = true;
    vi.advanceTimersByTime(300);
    wheel({ deltaX: 50, deltaY: 0 });
    slideshow = false;
    adapter.destroy();
    vi.advanceTimersByTime(300);
    wheel({ deltaX: 50, deltaY: 0 });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
