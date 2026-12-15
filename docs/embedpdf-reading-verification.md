# EmbedPDF Reading Session verification — issue #58

The EmbedPDF surface retains Reading Session as the authority for ordered Documents, the active
Document, Reading Position, and Visual State. Issue #66 made it the only production viewer; no
build-time engine selection is required.

## Integration contract

- Intake and startup restoration use the existing transactional workspace adapters,
  including canonical-path deduplication and failed-Document pruning.
- The supported layouts are single (horizontal, no spread), continuous (vertical,
  no spread), and spread (horizontal, odd-page spread). Choosing vertical reading
  from a spread returns to continuous mode. The unsupported even-page spread command
  is disabled because Reading Session cannot represent it.
- Manual zoom and fit intentions remain distinct. Semantic visual changes preserve
  the page-relative reading anchor. Fit recalculation restores that anchor after the
  viewer's delayed resize calculation. Viewer gesture zoom retains its focal point
  and commits its resulting manual intention without executing the zoom again.
- Intermediate layout metrics are excluded from settled observations. New projections
  invalidate queued observations; closed/reopened Document generations reject old
  callbacks. Cancelled or disposed rendering projections do nothing.
- Monight owns configurable reader shortcuts. Its capture listener leaves editable
  inputs and tab focus navigation to their controls. Equivalent viewer shortcuts are
  removed; remaining viewer tool shortcuts run only for the visible Document.
- Filters apply once to each page layer inside the pinned viewer's viewport except the
  search highlights, and never to chrome. The selectors are specific to EmbedPDF 2.15.0
  and covered by a browser contract; revalidate them when upgrading the package.

`DocumentWorkspace.viewTransform(filePath)` returns a detached, read-only
`DocumentViewTransform`: actual scale, Zoom Intent, view mode, and filter CSS. It
describes presentation only and has no rotation: Page Rotation belongs to Document
Content (ADR 0003). Save and print must consume Document Content rather than apply this
transform to PDF bytes. Native annotation saving and annotated printing were implemented by later
slices and are composed by default in issue #66.

## Runtime evidence

### Continuous mouse-wheel scrolling regression (2026-09-18)

WebKit reproduced a 902px movement from a 100px wheel event when EmbedPDF evicted
an offscreen page: the extra 802px equals one fixture page plus its gap. Chromium
did not reproduce the jump. Disabling `overflow-anchor` on the PDF viewport fixes
the browser's extra adjustment; EmbedPDF's virtual spacers already preserve offsets.

`scripts/verify-embedpdf-scrolling.mjs` opens a 30-page PDF through Document Intake
and checks each 100px wheel step forward and backward across multiple page evictions.
It fails on the original code in WebKit and passes with the fix in both engines.
The offline test command runs this regression in Chromium and WebKit; install both
with `npx playwright install --with-deps chromium webkit`. For a separately installed
WebKit runtime, `WEBKIT_EXECUTABLE_PATH` can override its executable path. Local
WebKit verification used the installed Playwright WebKit 2311 runtime on macOS.

The wheel check waits for movement followed by 150ms with an unchanged offset,
with a five-second timeout per step, before asserting the original two-pixel
tolerance. A fixed 80ms delay sampled only 89px of a 100px wheel event on Linux
WebKit in CI. Waiting for a quiet interval also avoids accepting an intermediate
expected offset before a later scroll-anchoring adjustment.

### Reading Session contracts

`npm run test:embedpdf-offline` now runs the Reading Session contract as well as the
existing offline rendering and navigation contracts. The existing Linux CI browser
step invokes the same command. All HTTP requests outside the local test origin are
blocked. The new harness uses the actual pinned viewer, WASM, fonts, Reader Actions,
Document workspace, Intake, startup restoration, preset buttons, and keyboard adapters.
Only PDF source/desktop storage are substituted with authored fixture bytes and
browser-local storage.

Verified locally in Chromium on macOS:

- A dark preset filters rendered pages without filtering toolbar buttons.
- Zoom and viewport resize preserve a within-page anchor; fit width remains a fit intent.
- Ctrl+0 runs reset zoom once, custom bindings override conflicting viewer tools, and
  removing a binding does not leave the old viewer shortcut active.
- Ready-made zoom and layout commands reach Reading Session snapshots, and relative
  zoom persists the resulting scale. Ready-made view-rotation commands are unavailable
  and Visual State has no rotation.
- Three Documents retain their order, active identity, different zoom intentions,
  view modes, and filters across duplicate activation, reload, and tab changes.
- Presentation projections do not change settled session state; Ctrl-wheel zoom
  preserves the physical point under the pointer and updates both live rendering
  and the saved manual intent/Reading Position.
- Duplicate saved aliases collapse to one Document; an invalid PDF is pruned and its
  provisional surface is disposed without preventing the other Documents from restoring.
- A PDF with native 90-degree Page Rotation preserves a within-page anchor, and its
  Document Content bytes remain identical through zoom and navigation.
- A schema-two Reading Session with a saved view rotation restores at 0 degrees as
  schema three, without changing the PDF's bytes.

Focused unit contracts additionally verify stale-generation callbacks and cancelled or
disposed projections, plus configured shortcuts while a Document tab has focus.
Existing Reading Session, Reading Position, Zoom Intent, presentation, EmbedPDF surface, and
desktop/menu tests remain in place.

The complete local suite passed: 51 frontend test files / 390 tests and 34 Rust
tests. TypeScript/Vite build and Biome lint passed. Vite retains its existing
large-chunk advisory during the two-engine migration.

This is browser-runtime evidence, not packaged Tauri WebView, native trackpad, or
Windows/Linux desktop interaction evidence. The cross-platform desktop gates remain
required for the final migration. No Preview/Acrobat annotation interoperability or
PDF-write verification is claimed by this reading slice.
