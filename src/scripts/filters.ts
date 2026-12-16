/**
 * Filter settings for PDF dark mode
 */
export interface FilterSettings {
  brightness: number; // 0-100
  grayscale: number; // 0-100
  invert: number; // 0-100
  sepia: number; // 0-100
  hue: number; // 0-360
  extraBrightness: number; // -100 to 200
}

/**
 * Preset filter configurations
 */
export const PRESETS: Record<string, FilterSettings> = {
  slate: {
    brightness: 7,
    grayscale: 95,
    invert: 95,
    sepia: 55,
    hue: 180,
    extraBrightness: 0,
  },
  original: {
    brightness: 0,
    grayscale: 0,
    invert: 0,
    sepia: 0,
    hue: 0,
    extraBrightness: 0,
  },
  redeye: {
    brightness: 8,
    grayscale: 100,
    invert: 92,
    sepia: 100,
    hue: 295,
    extraBrightness: -6,
  },
  sepia: {
    brightness: 0,
    grayscale: 0,
    invert: 25,
    sepia: 100,
    hue: 0,
    extraBrightness: -30,
  },
};

export type AppearancePresetId = 'original' | 'slate' | 'redeye' | 'sepia' | 'custom';

export const DEFAULT_APPEARANCE_PRESET = 'original';

/**
 * The single ordered list of Appearance choices shown by every input adapter
 * (the Appearance popover, and the View menu). Custom has no fixed settings:
 * it opens the filter sliders instead.
 */
export const APPEARANCE_PRESETS: readonly { id: AppearancePresetId; label: string }[] = [
  { id: DEFAULT_APPEARANCE_PRESET, label: 'Original' },
  { id: 'slate', label: 'Slate' },
  { id: 'redeye', label: 'Redeye' },
  { id: 'sepia', label: 'Sepia' },
  { id: 'custom', label: 'Custom' },
];

const sameFilterSettings = (a: FilterSettings, b: FilterSettings): boolean =>
  a.brightness === b.brightness &&
  a.grayscale === b.grayscale &&
  a.invert === b.invert &&
  a.sepia === b.sepia &&
  a.hue === b.hue &&
  a.extraBrightness === b.extraBrightness;

/** The preset a Document's filter settings correspond to, or Custom when none match. */
export function presetForFilterSettings(settings: FilterSettings): AppearancePresetId {
  for (const { id } of APPEARANCE_PRESETS) {
    const preset = PRESETS[id];
    if (preset && sameFilterSettings(preset, settings)) return id;
  }
  return 'custom';
}

/**
 * Build CSS filter string from filter settings
 *
 * The filter formula applies two brightness transforms:
 * 1. First brightness: reduces brightness based on brightness parameter
 * 2. Second brightness: adjusts brightness based on extraBrightness parameter
 */
export function buildFilterCSS(settings: FilterSettings): string {
  const parts: string[] = [];

  // First brightness adjustment
  const firstBrightness = (100 - settings.brightness) / 100;
  parts.push(`brightness(${firstBrightness})`);

  // Grayscale
  if (settings.grayscale > 0) {
    parts.push(`grayscale(${settings.grayscale / 100})`);
  }

  // Invert
  if (settings.invert > 0) {
    parts.push(`invert(${settings.invert / 100})`);
  }

  // Sepia
  if (settings.sepia > 0) {
    parts.push(`sepia(${settings.sepia / 100})`);
  }

  // Hue rotation
  if (settings.hue !== 0) {
    parts.push(`hue-rotate(${settings.hue}deg)`);
  }

  // Extra brightness adjustment
  const secondBrightness = (settings.extraBrightness + 100) / 100;
  parts.push(`brightness(${secondBrightness})`);

  return parts.join(' ');
}

/** An feColorMatrix's 20 values: the R, G, B and A rows, each [r, g, b, a, offset]. */
export type ColorMatrix = readonly number[];

/** The R, G and B rows of an affine colour map, each [r, g, b, offset]. */
type ColorMap = readonly (readonly number[])[];

const IDENTITY: ColorMap = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
];

/** The Filter Effects matrices of the functions buildFilterCSS emits, in sRGB. */
const FILTER_FUNCTIONS: Record<string, { unit: string; map: (amount: number) => ColorMap }> = {
  brightness: {
    unit: '',
    map: (k) => [
      [k, 0, 0, 0],
      [0, k, 0, 0],
      [0, 0, k, 0],
    ],
  },
  grayscale: {
    unit: '',
    map: (amount) => {
      const s = 1 - amount;
      return [
        [0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s, 0],
        [0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s, 0],
        [0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s, 0],
      ];
    },
  },
  invert: {
    unit: '',
    map: (a) => [
      [1 - 2 * a, 0, 0, a],
      [0, 1 - 2 * a, 0, a],
      [0, 0, 1 - 2 * a, a],
    ],
  },
  sepia: {
    unit: '',
    map: (amount) => {
      const s = 1 - amount;
      return [
        [0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s, 0],
        [0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s, 0],
        [0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s, 0],
      ];
    },
  },
  'hue-rotate': {
    unit: 'deg',
    map: (degrees) => {
      const c = Math.cos((degrees * Math.PI) / 180);
      const s = Math.sin((degrees * Math.PI) / 180);
      return [
        [
          0.213 + 0.787 * c - 0.213 * s,
          0.715 - 0.715 * c - 0.715 * s,
          0.072 - 0.072 * c + 0.928 * s,
          0,
        ],
        [
          0.213 - 0.213 * c + 0.143 * s,
          0.715 + 0.285 * c + 0.14 * s,
          0.072 - 0.072 * c - 0.283 * s,
          0,
        ],
        [
          0.213 - 0.213 * c - 0.787 * s,
          0.715 - 0.715 * c + 0.715 * s,
          0.072 + 0.928 * c + 0.072 * s,
          0,
        ],
      ];
    },
  },
};

const isIdentity = (map: ColorMap): boolean =>
  map.every((row, i) => row.every((value, j) => value === IDENTITY[i][j]));

/** Whether the map keeps every colour in [0, 1], so clamping after it changes nothing. */
const staysInRange = (map: ColorMap): boolean =>
  map.every(([r, g, b, offset]) => {
    const low = offset + Math.min(r, 0) + Math.min(g, 0) + Math.min(b, 0);
    const high = offset + Math.max(r, 0) + Math.max(g, 0) + Math.max(b, 0);
    return low >= -1e-9 && high <= 1 + 1e-9;
  });

const then = (first: ColorMap, second: ColorMap): ColorMap =>
  second.map((row) =>
    [0, 1, 2, 3].map(
      (j) =>
        row[0] * first[0][j] + row[1] * first[1][j] + row[2] * first[2][j] + (j === 3 ? row[3] : 0),
    ),
  );

const toColorMatrix = (map: ColorMap): ColorMatrix => [
  ...map.flatMap(([r, g, b, offset]) => [r, g, b, 0, offset]),
  ...[0, 0, 0, 1, 0],
];

/**
 * The feColorMatrix sequence that renders a buildFilterCSS filter, or null when the filter
 * has a function this does not know. Each CSS filter function clamps its result to [0, 1],
 * so consecutive functions share one matrix only while the earlier ones keep colours in range.
 * An empty sequence is no filter.
 */
export function colorMatricesForFilterCSS(filterCss: string): ColorMatrix[] | null {
  const matrices: ColorMatrix[] = [];
  let pending: ColorMap | null = null;
  for (const token of filterCss.trim().split(/\s+/)) {
    const parsed = /^([a-z-]+)\((-?[\d.]+(?:e-?\d+)?)([a-z]*)\)$/.exec(token);
    const fn = parsed && FILTER_FUNCTIONS[parsed[1]];
    const amount = Number(parsed?.[2]);
    if (!fn || fn.unit !== parsed[3] || !Number.isFinite(amount)) return null;
    const map = fn.map(amount);
    if (isIdentity(map)) continue;
    pending = pending ? then(pending, map) : map;
    if (!staysInRange(map)) {
      matrices.push(toColorMatrix(pending));
      pending = null;
    }
  }
  if (pending) matrices.push(toColorMatrix(pending));
  return matrices;
}
