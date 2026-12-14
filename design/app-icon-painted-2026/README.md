# Painted Monight app icon

The active icon is `monight-painted-1024.png`, adapted from
`monight-brand_assets/a3509517-miora_edit_image-1789473560137-0-f8d2aad4dd52.jpg`.
It preserves the painted M and crescent moon, removes the wordmark and tagline,
and enlarges the mark for use at app-icon sizes.

Created with the built-in image generation tool; normalized to 1024 × 1024 with
macOS `sips`. Run `npm run icons:generate` to regenerate all platform assets in
`src-tauri/icons`. The generator adds rounded corners and a transparent inset
for macOS ICNS using the native default preview. The old Icon Composer source
remains archived but is not bundled.

## Native macOS 27 icon

`Monight.icon` is the native Icon Composer source document. Its transparent
painted M and crescent foreground sits above an automatic midnight-blue gradient.
The moon stays embedded in the painted foreground to preserve its brushwork;
it is not a separate glass layer. The foreground group uses subtle translucency
(0.08) and a neutral shadow (0.25).

`previews/` contains all six appearances rendered by Apple's Icon Composer with
`--platform macOS --design-generation 27`: Default, Dark, ClearLight, ClearDark,
TintedLight, and TintedDark. Clear and tinted variants are system-generated from
the same artwork; actual tint and background depend on the user's appearance.

Run `npm run icons:macos` with a current full Xcode installation selected through
`xcode-select` to refresh these previews and the platform icons. Ordinary
`npm run icons:generate` reuses the saved previews and works without Icon Composer.
The macOS Tauri configuration currently uses the generated ICNS. Passing the
`.icon` source to Tauri is disabled because Xcode 27's `actool` can fail while
compiling a valid Icon Composer document (tauri-apps/tauri#15315). Re-enable it
after that upstream toolchain path is fixed; the ICNS preserves the static
default appearance in the meantime.

Verified on macOS 27.0 with Xcode 27.0: Icon Composer renders the document and
all six previews. Tauri packaging uses the ICNS fallback until `actool` can
reliably compile the native icon into `Assets.car`. This verification builds a
local app bundle; it does not replace `/Applications/Monight.app`.

The transparent foreground was created with the built-in image generation tool
using this prompt:

> Use case: background-extraction. Edit target: supplied Monight painted M app icon. Remove ONLY the midnight navy background and its glow to make a genuinely transparent PNG. Preserve the entire painted M and embedded ivory crescent moon, their exact positioning, silhouette, brush textures, silver blue, pink and golden colors. Keep 1024x1024 square canvas and identical centered composition and margins. All negative space outside and inside the M must be truly transparent, including below the diagonals and above the center valley. No opaque background, no checkerboard baked into image, no new shadow, no outline, no text. This is a foreground layer for Apple Icon Composer; keep the moon and M together as the original painted artwork.

## Generation prompt

Use case: logo-brand. Asset type: production app icon for Monight, square 1024 x 1024. Input image: edit target and authoritative brand artwork. Adapt this supplied image into an app icon: preserve the recognizable painted metallic pale blue/silver M, warm ivory crescent moon embedded on its right diagonal, impasto brushwork, subtle pink and gold accents, and very dark midnight navy backdrop. Remove all text below the M, including Monight and READ BY MOONLIGHT. Enlarge and optically center the M alone so it occupies approximately 74% of the canvas width and 60% of its height. Use a full bleed square opaque midnight navy background with subtle central glow, no rounded outer corners or transparent padding (platform packaging will handle the mask). Keep the exact character and silhouette of the supplied M and crescent, refine edge clarity for small sizes. No new symbols, no words, no border, no mockup, no extra objects. Deliver only the square icon artwork.

## Loading screen art

`src/assets/painted-m-moon-440.png` is the transparent foreground downscaled for
the loading screen, which shows it at 220 CSS px. Regenerate it with
`npx tauri icon design/app-icon-painted-2026/Monight.icon/Assets/painted-m-moon.png --png 440 --output <dir>`
and copy `<dir>/440x440.png` over it.

## Launch screen mark

`src/assets/painted-m-mark.png` is the same transparent foreground cropped to
the paint, so the M fills the launch screen's 75 × 64 CSS px icon slot. It is
192 px tall, 3x that slot. Regenerate it with `node scripts/generate-launch-mark.mjs`.
