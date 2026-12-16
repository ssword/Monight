import { describe, expect, it } from 'vitest';
import {
  buildFilterCSS,
  type ColorMatrix,
  colorMatricesForFilterCSS,
  PRESETS,
} from '../scripts/filters';

const scale = (k: number): number[] => [k, 0, 0, 0, 0, 0, k, 0, 0, 0, 0, 0, k, 0, 0, 0, 0, 0, 1, 0];

/** An 8-bit colour through each feColorMatrix in turn, each clamping its result to [0, 1]. */
const render = (matrices: ColorMatrix[], colour: number[]): number[] =>
  matrices
    .reduce(
      (rgb, m) =>
        [0, 1, 2].map((row) => {
          const [r, g, b, , offset] = m.slice(row * 5, row * 5 + 5);
          return Math.min(1, Math.max(0, r * rgb[0] + g * rgb[1] + b * rgb[2] + offset));
        }),
      colour.map((channel) => channel / 255),
    )
    .map((channel) => Math.round(channel * 255));

const expectMatrices = (actual: ColorMatrix[] | null, expected: number[][]): void => {
  expect(actual?.length).toBe(expected.length);
  actual?.forEach((matrix, i) => {
    matrix.forEach((value, j) => {
      expect(value).toBeCloseTo(expected[i][j], 6);
    });
  });
};

describe('colorMatricesForFilterCSS', () => {
  it('gives Original no matrix', () => {
    expect(colorMatricesForFilterCSS(buildFilterCSS(PRESETS.original))).toEqual([]);
  });

  it('fuses functions that keep colours in range into one matrix', () => {
    expectMatrices(colorMatricesForFilterCSS('brightness(0.8)'), [scale(0.8)]);
    expectMatrices(colorMatricesForFilterCSS('brightness(0.5) invert(1) grayscale(1)'), [
      [
        -0.1063, -0.3576, -0.0361, 0, 1, -0.1063, -0.3576, -0.0361, 0, 1, -0.1063, -0.3576, -0.0361,
        0, 1, 0, 0, 0, 1, 0,
      ],
    ]);
  });

  it('starts a new matrix after a function that can leave the [0, 1] range', () => {
    expectMatrices(colorMatricesForFilterCSS('brightness(2) brightness(0.5)'), [
      scale(2),
      scale(0.5),
    ]);
    expectMatrices(colorMatricesForFilterCSS('sepia(1) brightness(0.5)'), [
      [
        0.393, 0.769, 0.189, 0, 0, 0.349, 0.686, 0.168, 0, 0, 0.272, 0.534, 0.131, 0, 0, 0, 0, 0, 1,
        0,
      ],
      scale(0.5),
    ]);
  });

  it('renders Slate paper and ink in the colours the CSS filter gives them', () => {
    const matrices = colorMatricesForFilterCSS(buildFilterCSS(PRESETS.slate)) ?? [];
    expect(matrices).toHaveLength(2);
    expect(render(matrices, [255, 255, 255])).toEqual([30, 32, 37]);
    expect(render(matrices, [0, 0, 0])).toEqual([252, 252, 255]);
  });

  it('returns null for a filter it cannot express', () => {
    expect(colorMatricesForFilterCSS('blur(2px)')).toBeNull();
    expect(colorMatricesForFilterCSS('invert(1) drop-shadow(0 0 2px black)')).toBeNull();
    expect(colorMatricesForFilterCSS('hue-rotate(1rad)')).toBeNull();
    expect(colorMatricesForFilterCSS('brightness(50%)')).toBeNull();
  });
});
