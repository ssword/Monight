// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { embedPdfCanScrollSideways, viewportCenterFor } from '../app/embedpdf-navigation-geometry';

/**
 * A fake scroller with the same zoom-about-a-point contract as EmbedPDF's zoom
 * plugin: `requestZoom(level, {vx, vy})` scrolls so the content that was under
 * viewport-relative (vx, vy) stays there, as far as the content size allows.
 */
function fakeViewer(origin: { left: number; top: number }) {
  const state = { zoom: 1, scrollLeft: 0, scrollTop: 0 };
  const element = document.createElement('div');
  element.getBoundingClientRect = () =>
    ({ left: origin.left, top: origin.top, width: 800, height: 600 }) as DOMRect;
  const requestZoom = (level: number, center: { vx: number; vy: number }) => {
    const contentX = (state.scrollLeft + center.vx) / state.zoom;
    const contentY = (state.scrollTop + center.vy) / state.zoom;
    state.zoom = level;
    state.scrollLeft = Math.max(0, contentX * level - center.vx);
    state.scrollTop = Math.max(0, contentY * level - center.vy);
  };
  /** Window position of a content point at the current zoom and scroll. */
  const windowPositionOf = (content: { x: number; y: number }) => ({
    x: origin.left + content.x * state.zoom - state.scrollLeft,
    y: origin.top + content.y * state.zoom - state.scrollTop,
  });
  return { state, element, requestZoom, windowPositionOf };
}

describe('Smart Zoom focal point on the EmbedPDF viewport', () => {
  it('converts window coordinates to the scroller viewport', () => {
    const viewer = fakeViewer({ left: 40, top: 90 });
    expect(viewportCenterFor(viewer.element, { x: 340, y: 290 })).toEqual({ vx: 300, vy: 200 });
  });

  it('keeps the tapped content at the same window position when the viewport is offset', () => {
    const viewer = fakeViewer({ left: 40, top: 90 });
    viewer.state.scrollTop = 500;
    const tap = { x: 340, y: 290 };
    // The content under the tap before zooming.
    const content = {
      x: (tap.x - 40 + viewer.state.scrollLeft) / viewer.state.zoom,
      y: (tap.y - 90 + viewer.state.scrollTop) / viewer.state.zoom,
    };
    const center = viewportCenterFor(viewer.element, tap);
    expect(center).toBeDefined();
    viewer.requestZoom(2.5, center as { vx: number; vy: number });
    expect(viewer.windowPositionOf(content)).toEqual(tap);
  });

  it('has no focal centre without a focal point or a viewport, so the zoom re-anchors', () => {
    const viewer = fakeViewer({ left: 0, top: 0 });
    expect(viewportCenterFor(viewer.element, undefined)).toBeUndefined();
    expect(viewportCenterFor(null, { x: 1, y: 2 })).toBeUndefined();
  });
});

describe('sideways scroll room of the EmbedPDF viewport', () => {
  const scroller = (metrics: { scrollLeft: number; clientWidth: number; scrollWidth: number }) => {
    const element = document.createElement('div');
    element.className = 'bg-bg-app';
    element.setAttribute('style', 'overflow: auto');
    for (const [key, value] of Object.entries(metrics)) {
      Object.defineProperty(element, key, { value });
    }
    return element;
  };

  it('has room both ways in the middle of a wide page', () => {
    const path = [scroller({ scrollLeft: 100, clientWidth: 500, scrollWidth: 900 })];
    expect(embedPdfCanScrollSideways(path, 1)).toBe(true);
    expect(embedPdfCanScrollSideways(path, -1)).toBe(true);
  });

  it('has no room past the edges', () => {
    const left = [scroller({ scrollLeft: 0, clientWidth: 500, scrollWidth: 900 })];
    const right = [scroller({ scrollLeft: 400, clientWidth: 500, scrollWidth: 900 })];
    expect(embedPdfCanScrollSideways(left, -1)).toBe(false);
    expect(embedPdfCanScrollSideways(right, 1)).toBe(false);
  });

  it('has no room when the page fits the viewport', () => {
    const path = [scroller({ scrollLeft: 0, clientWidth: 500, scrollWidth: 500 })];
    expect(embedPdfCanScrollSideways(path, 1)).toBe(false);
    expect(embedPdfCanScrollSideways(path, -1)).toBe(false);
  });

  it('ignores other scrollable elements in the path', () => {
    const other = document.createElement('div');
    Object.defineProperty(other, 'scrollWidth', { value: 2000 });
    Object.defineProperty(other, 'clientWidth', { value: 100 });
    expect(embedPdfCanScrollSideways([other], 1)).toBe(false);
  });
});
