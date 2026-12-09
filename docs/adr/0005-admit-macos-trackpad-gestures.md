---
status: accepted
---

# Admit macOS trackpad gestures

ADR 0003 admits new Preview features one decision at a time, and ADR 0004 matched Preview's menus and shortcuts on macOS. This decision does the same for trackpad gestures. On macOS they follow Preview where that is safe for a reader's files. Windows and Linux are unchanged.

## Admitted

- **Smart Zoom** (two-finger double tap) toggles the active Document between the fit width Zoom Intent and the last other Zoom Intent the reader chose for it during the current app run, whatever chose it. With no such intent, it goes to Actual Size. The content under the pointer stays in view. It works only over the document viewport, not over chrome or in Slideshow. Like any zoom the reader chooses, it plays a Zoom Animation (ADR 0006), pivoting on the tapped content. One-finger double tap stays a double-click and selects a word.
- Smart Zoom is a Reader Action input, not a Reader Command. It has no menu item, keybind or Monight setting. The reader turns it on or off with the macOS "Smart zoom" trackpad setting. The remembered intent is not part of Visual State and does not persist across launches.
- **Swipe page turn**: in Single and Spread view modes, a two-finger horizontal swipe does what Go ▸ Next Page / Previous Page does. Its direction follows the system scroll direction, so Natural Scrolling is respected. When the page is wider than the viewport, the swipe scrolls sideways first. A new swipe at the edge turns the page, and one swipe turns at most one page. In Continuous mode, a horizontal swipe only scrolls. Swipes add nothing to Navigation History.
- **Pinch zoom** stays as it is, set by EmbedPDF's gesture handling as a manual-scale Zoom Intent.

## Not admitted

- **Rotate gesture.** In Preview it rotates pages. In Monight, Page Rotation is an edit of the PDF (ADR 0003), and a stray twist should not create an unsaved edit of the reader's file.
- **Swipe for Navigation History** (Safari-style back/forward). Rejected in favour of Preview's page turning. In the webview, a back/forward swipe cannot be reliably told apart from horizontal scrolling. Back and Forward stay on ⌘[ / ⌘].
- **Force click / Look Up.** Deferred.

## Consequences

WKWebView does not expose the two-finger double tap to page scripts. It reaches the native view as a smart-magnify event, so Smart Zoom needs a native macOS hook on the webview that forwards the tap's location to the reader. Swipe page turns are recognised from wheel events in the page, which carry no gesture phases. A quiet gap between wheel events therefore marks the end of one swipe.
