---
status: accepted
---

# Derive stored Markdown Renditions on the device

Planned features such as AI search, summaries and translation need a Document's text in a structured form, and scanned pages carry no text at all. Monight will derive a Markdown Rendition of each Document on the reader's own device, using `pdf-inspector` to choose between a page's Text Layer and OCR. It stores the result privately, and never changes the PDF.

## Decision

- **One conversion, many users.** A Markdown Rendition holds each page's Markdown, page number, source (Text Layer or Recognized Text) and confidence. Exporting a `.md` file is its first user. Later features read the same rendition rather than extracting text again.
- **On the device only.** There is no cloud OCR. The OCR runtime and models ship in the installer, so conversion works offline, as ADR 0002 requires of reading and annotation.
- **`pdf-inspector` in a separate process.** It is pinned to an exact version and runs in a helper process with memory and time limits. Malformed PDFs can make it exhaust memory and abort, which cannot be caught in-process and would take Monight and any unsaved edits with it.
- **OCR pages are treated more cautiously than text-layer pages.** Text-layer pages use `pdf-inspector`'s full Markdown. OCR pages keep the lines seen on the page, without guessed headings, lists or tables.
- **The first 50 pages are converted automatically** for the Document being read. The rest wait for the reader to ask, by exporting or through the Tools menu. Automatic conversion can be turned off.
- **Stored pages are matched by page content, not by file.** Monight saves annotation edits into the PDF automatically, so matching the whole file would discard a scan's OCR after every highlight.
- **Protection is respected.** PDFs that prohibit copying are never converted. Password-protected PDFs are converted only on export and never stored, because the stored text would be unencrypted.
- **Stored text expires** after 90 days without use. Settings shows the space it takes and can clear it.
- **Intel Macs are no longer supported, and macOS 14 becomes the minimum.** The recommended ONNX Runtime build supports neither Intel Macs nor older macOS versions. Dropping them lets one OCR engine serve every platform.

## Considered options

- **EmbedPDF's own text extraction** needs no new dependency, but returns plain strings, with no page routing, reading order, tables or OCR.
- **The operating system's OCR** (Apple Vision, Windows OCR) adds nothing to the installer, but Linux has none, and results would differ by platform.
- **Downloading the OCR models on first use** keeps the installer small, but OCR would fail offline the first time it is needed.
- **Full Markdown for OCR pages** was rejected after a trial of `pdf-inspector` 1.27.2 on synthetic pages. It turned table rows into headings, and at 300 dpi moved an amount out of its row. A later feature could then attach that amount to the wrong item.
- **Writing Recognized Text into the PDF** would make scans searchable in every reader, but it edits the reader's file and would need its own verification under ADR 0002.
- **Saving a `.md` file beside each PDF** would let other tools read it, but it clutters folders and can be shared or synced by accident.

## Consequences

- Installers grow by roughly 60 MB. The Windows installer was 24 MB at v0.8.1.
- Document text is written to disk without the reader asking for each Document. The setting, the expiry, the Clear button and the exclusion of password-protected PDFs exist because of this.
- `pdf-inspector`'s known conversion flaws are accepted and fixed by updating it, not worked around in Monight. This includes PDFs from CNKI, which may fail to load. An update refreshes stored text-layer pages, but OCR pages only when the OCR model or Monight's handling of OCR pages changes.
- `pdf-inspector` does not enforce a PDF's copy permission, so Monight must check it before converting.
- The trial covered clean synthetic pages on Linux only. OCR must pass on real scans on macOS and Windows before it ships.
