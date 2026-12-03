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
