import { describe, expect, it } from 'vitest';
import { contentPointAfter, zoomAnimationTransform } from '../app/zoom-animation';

const pivot = { x: 400, y: 100 };
const zoom = { fromScale: 1, toScale: 2, pivotBefore: pivot, pivotAfter: pivot };

// The transform's origin is the pivot's new position; a point p of the new layout lands at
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
  it('shows the old size around the pivot at progress 0', () => {
    const t = zoomAnimationTransform({ ...zoom, progress: 0 });
    expect(t.scale).toBe(0.5);
    // A point 200px right of the pivot in the new layout was 100px right of it in the old one.
    expect(place(t, pivot, { x: 600, y: 100 })).toEqual({ x: 500, y: 100 });
  });

  it('is the identity at progress 1', () => {
    expect(zoomAnimationTransform({ ...zoom, progress: 1 })).toEqual({
      scale: 1,
      translateX: 0,
      translateY: 0,
    });
  });

  it('keeps the pivot fixed on every frame', () => {
    for (const progress of [0, 0.25, 0.5, 0.9, 1]) {
      const t = zoomAnimationTransform({ ...zoom, progress });
      expect(place(t, pivot, pivot)).toEqual(pivot);
    }
  });

  it('moves the pivot from its old to its new position when the layout moved it', () => {
    const moved = { ...zoom, pivotBefore: { x: 400, y: 160 } };
    const at = (progress: number) =>
      place(zoomAnimationTransform({ ...moved, progress }), pivot, pivot);
    expect(at(0)).toEqual({ x: 400, y: 160 });
    expect(at(1)).toEqual({ x: 400, y: 100 });
  });
});

describe('contentPointAfter', () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
  });

  it('keeps the tapped content under the pointer at the start, wherever the fit put it', () => {
    const focal = { x: 300, y: 500 };
    // The pages doubled in size and the fit re-centred them horizontally.
    const pivotAfter = contentPointAfter(
      focal,
      rect(100, -200, 400, 1200),
      rect(0, -900, 800, 2400),
    );
    expect(pivotAfter.x).toBeCloseTo(400);
    expect(pivotAfter.y).toBeCloseTo(500);

    const t = zoomAnimationTransform({
      fromScale: 1,
      toScale: 2,
      pivotBefore: focal,
      pivotAfter,
      progress: 0,
    });
    const shown = place(t, pivotAfter, pivotAfter);
    expect(shown.x).toBeCloseTo(focal.x);
    expect(shown.y).toBeCloseTo(focal.y);
  });

  it('follows the content when the layout moved it vertically', () => {
    const pivotAfter = contentPointAfter(
      { x: 250, y: 100 },
      rect(0, 0, 500, 1000),
      rect(0, -300, 1000, 2000),
    );
    expect(pivotAfter).toEqual({ x: 500, y: -100 });
  });
});
