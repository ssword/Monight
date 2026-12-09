import { describe, expect, it } from 'vitest';
import {
  contentPointAt,
  contentPointPosition,
  type ZoomGeometry,
  zoomAnimationTransform,
} from '../app/zoom-animation';

// The transform's origin is the pivot's live position; a point p of the live layout lands at
// origin + translate + scale * (p - origin).
const place = (
  t: ReturnType<typeof zoomAnimationTransform>,
  origin: { x: number; y: number },
  point: { x: number; y: number },
) => ({
  x: origin.x + t.translateX + t.scale * (point.x - origin.x),
  y: origin.y + t.translateY + t.scale * (point.y - origin.y),
});

describe('zoomAnimationTransform', () => {
  const live = { x: 400, y: 100 };
  const from = { scale: 1, position: live };

  it('shows the old size around the pivot at progress 0', () => {
    const t = zoomAnimationTransform({
      from,
      liveScale: 2,
      livePosition: live,
      progress: 0,
    });
    expect(t.scale).toBe(0.5);
    // A point 200px right of the pivot in the live layout was 100px right of it in the old one.
    expect(place(t, live, { x: 600, y: 100 })).toEqual({ x: 500, y: 100 });
  });

  it('is the identity at progress 1', () => {
    expect(zoomAnimationTransform({ from, liveScale: 2, livePosition: live, progress: 1 })).toEqual(
      { scale: 1, translateX: 0, translateY: 0 },
    );
  });

  it('shows the pivot at a position and scale eased between what the reader saw and the live layout', () => {
    const seen = { scale: 1, position: { x: 400, y: 160 } };
    const at = (progress: number) =>
      zoomAnimationTransform({ from: seen, liveScale: 3, livePosition: live, progress });
    // The pivot sits where the reader saw it, then eases to where the layout puts it.
    expect(place(at(0), live, live)).toEqual({ x: 400, y: 160 });
    expect(place(at(0.5), live, live)).toEqual({ x: 400, y: 130 });
    expect(place(at(1), live, live)).toEqual({ x: 400, y: 100 });
    // And the displayed scale eases from 1 to the live 3.
    expect(at(0.5).scale * 3).toBe(2);
  });

  it('follows the live layout: the same progress puts the pivot at the same eased place wherever the layout moved it', () => {
    const seen = { scale: 1, position: { x: 400, y: 160 } };
    const moved = { x: 400, y: 40 };
    const t = zoomAnimationTransform({
      from: seen,
      liveScale: 2,
      livePosition: moved,
      progress: 0.5,
    });
    expect(place(t, moved, moved)).toEqual({ x: 400, y: 100 });
  });
});

describe('content points', () => {
  // Three pages 100 tall and 80 wide at `scale`, 10 apart, the first starting at `top`.
  const pagesAt = (scale: number, top: number): ZoomGeometry => ({
    scale: () => scale,
    pageCount: () => 3,
    pageBounds: (index) =>
      index > 2
        ? null
        : {
            left: 20,
            top: top + index * (100 * scale + 10),
            width: 80 * scale,
            height: 100 * scale,
          },
  });

  it('finds the page under a point and where on it', () => {
    const content = contentPointAt(pagesAt(1, 0), { x: 60, y: 160 });
    expect(content).toEqual({ pageIndex: 1, fractionX: 0.5, fractionY: 0.5 });
  });

  it('takes the nearest page for a point in the gap or the margin', () => {
    expect(contentPointAt(pagesAt(1, 0), { x: 0, y: -30 })?.pageIndex).toBe(0);
    expect(contentPointAt(pagesAt(1, 0), { x: 60, y: 103 })?.pageIndex).toBe(0);
    expect(contentPointAt(pagesAt(1, 0), { x: 60, y: 900 })?.pageIndex).toBe(2);
  });

  it('keeps the point on its page when the layout scales unevenly (page gaps do not scale)', () => {
    const content = contentPointAt(pagesAt(1, 0), { x: 60, y: 245 });
    expect(content?.pageIndex).toBe(2);
    // At 3x the second page's gaps are still 10px, so a uniform scale of the container would
    // miss; the content point follows the page.
    const position = contentPointPosition(pagesAt(3, 0), content as NonNullable<typeof content>);
    expect(position).toEqual({ x: 20 + 0.5 * 240, y: 2 * 310 + 0.25 * 300 });
  });

  it('is unavailable without pages', () => {
    expect(
      contentPointAt(
        { scale: () => 1, pageCount: () => 0, pageBounds: () => null },
        { x: 0, y: 0 },
      ),
    ).toBeNull();
    expect(
      contentPointPosition(pagesAt(1, 0), { pageIndex: 9, fractionX: 0, fractionY: 0 }),
    ).toBeNull();
  });
});
