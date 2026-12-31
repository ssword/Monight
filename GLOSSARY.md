# Monight

Monight is a PDF reader focused on keeping a reader's documents and visual reading preferences available across app launches.

## Language

**Document**:
An opened PDF identified by its canonical absolute file path; opening that path again refers to the same Document.
_Avoid_: Tab, viewer

**Document Content**:
The PDF-authored pages, text, outline, metadata, and link targets of a Document. It excludes Annotations and transient rendering details.
_Avoid_: PDF.js document, document feature

**Text Layer**:
The text a PDF itself carries for a page. It is part of Document Content; a scanned page may have none, or an unreliable one.
_Avoid_: Embedded text, native text, selectable text

**Recognized Text**:
Text Monight derives from the image of a page. It is Monight's reading of the page and may contain errors, so it is never part of Document Content.
_Avoid_: OCR layer, OCR content, scanned text

**Markdown Rendition**:
Monight's Markdown version of a Document, derived page by page from each page's Text Layer or Recognized Text. It is derived from the Document and never changes it.
_Avoid_: Converted text, extracted text, export

**Document Query**:
A read-only request for information derived from a Document, such as search results, outline entries, thumbnails, metadata, or Annotation snapshots. It never changes settled state.
_Avoid_: Viewer lookup, document action

**Reading Session**:
The ordered set of Documents a reader has open, including which Document is active and each Document's settled Reading Position and Visual State. It is authoritative for settled state across app launches.
_Avoid_: Last file, startup files, window state

**Reading Position**:
A page and normalized location within that page where the reader has settled. It is independent of viewport pixels.
_Avoid_: Scroll position, current page

**Navigation History**:
The jumps a reader has made within one Document during the current app run, through links, outline entries, search results, or Go to Page, which Back and Forward retrace. Ordinary scrolling does not add to it, and it is not part of the Reading Session.
_Avoid_: Back stack, scroll history

**Bookmark**:
A page of a Document the reader has marked to return to; a page has at most one. Bookmarks belong to the reader, not the PDF: they persist across app launches, are never written into the file, and do not travel with it to other readers.
_Avoid_: Outline entry, favorite, saved position

**Visual State**:
A Document's settled view mode, Zoom Intent, and visual filters. It excludes Page Rotation and transient presentation, search, sidebar, selection, and hover state.
_Avoid_: Viewer state, UI state

**Page Rotation**:
The rotation a page carries in the PDF file itself. Changing it is an edit of the Document, saved and shared with other readers like an Annotation, not a reading preference.
_Avoid_: View rotation, rotate view

**Zoom Intent**:
The reader's choice of a manual scale, Actual Size, fit width, or fit page. Actual Size follows the current display. Fit choices follow the current viewport.
_Avoid_: Zoom level, scale

**Smart Zoom**:
The macOS two-finger double tap on the trackpad, which toggles a Document between the fit width Zoom Intent and the last other Zoom Intent the reader chose for it during the current app run, keeping the content under the pointer in view. It is a Reader Action input, not a Reader Command, and follows the reader's system trackpad setting.
_Avoid_: Double tap, double-click zoom, touchpad action

**Zoom Animation**:
The short eased transition from the old zoom to the new one when the reader chooses a Zoom Intent, pivoting on the content that stays in place. Zoom changes the reader did not choose, such as opening or restoring a Document, Slideshow's fit, or re-fitting after a resize, are instant, and so is every zoom when the system asks for reduced motion.
_Avoid_: Smooth zoom, zoom transition, zoom effect

**Reader Action**:
A reader's semantic intent to change the active Document or its settled state, or to perform a Document-scoped effect such as link activation or printing. It is independent of whether it came from the toolbar, a keybind, a menu, search, or another input.
_Avoid_: UI event, shortcut handler, menu command

**Reader Command**:
A named reader operation, such as Zoom In, Go to Page or Undo, offered alike by the native menu, the toolbar and keyboard shortcuts. It dispatches a Reader Action, changes a chrome preference, or opens the reader control that does; its id (for example `view.zoom.in`) is also its native menu item's id.
_Avoid_: Menu command, menu item id, shortcut action

**Document Intake**:
The process by which one or more PDF paths become active Documents in the Reading Session. Each path has its own outcome, and an already-open path refers to the existing Document.
_Avoid_: File-open flow, PDF intake, open handler

**Annotation**:
A comment or markup attached to a Document, including text markups, notes, free text, drawings, shapes, and stamps. Saved Annotations belong to the PDF file and travel with it between readers, independently of the Reading Session.
_Avoid_: Session note, viewer-only annotation

**Recovery Draft**:
A local recoverable copy of a Document's unsaved annotation edits, kept separately from the original PDF in case Monight terminates unexpectedly. Restoring it requires the reader's choice and does not itself save changes to the original PDF.
_Avoid_: Autosaved PDF, annotation store

**Recent Document**:
A Document explicitly opened or reactivated by the reader. Automatic Reading Session restoration does not make a Document recent.
_Avoid_: Recent file, restored document

**Recently Closed Document**:
A Document path retained temporarily so the reader can reopen it during the current app run. It is not part of the durable Reading Session.
_Avoid_: Closed tab, recent document
