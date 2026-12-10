---
status: accepted
---

# Animate reader-chosen zoom changes

Until now every zoom change in Monight has been instant. The pages jump to the new size and then sharpen as they redraw, which reads as a flash. ADR 0005 kept Smart Zoom instant to match Zoom to Width. This decision replaces that: when the reader chooses a Zoom Intent, Monight plays a short Zoom Animation on every platform.

## Decision

- **What animates.** Every zoom change the reader chooses:
  - Zoom In and Zoom Out;
  - Zoom to Width, Zoom to Fit and Actual Size;
  - toolbar zoom choices;
  - Smart Zoom.
- **What stays instant.** Opening or restoring a Document, Slideshow's own fit, re-fitting after a window resize, an Actual Size refresh after a display change, and pinch zoom. Pinch already follows the fingers with EmbedPDF's own live preview.
- **Pivot.** The animation pivots on the content that stays in place: the tapped content for Smart Zoom, and the Reading Position for every other zoom. The animation therefore ends exactly where the instant zoom would have landed.
- **Feel.** About 200 ms, easing out. A new zoom during an animation retargets smoothly from what is on screen, so holding ⌘+ reads as one continuous zoom.
- **Reduced motion.** When the system asks for reduced motion, every zoom stays instant. There is no Monight setting.
- **Commit first, then animate.** The new zoom is applied to the viewer at once, so Visual State, the Reading Position and Reader Action ordering behave exactly as they do today. The animation is a short visual transform that plays back from the old on-screen size to the new one. Scrolling, a pinch, switching Documents or closing one ends a running animation at once.

## Consequences

- Pages already on screen keep their old image, stretched, until the sharper redraw arrives, so zooming in no longer flashes. When zooming out, pages that were off screen can appear blank for a moment until they render.
- The transform is applied to EmbedPDF's page container inside its shadow root, so an EmbedPDF upgrade that changes that structure can break the animation. The browser verification scripts cover it.
