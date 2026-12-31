//! Wire format between the app and the converter helper (`monight-md-helper`).
//!
//! Shared by path with the helper binary, so it depends on serde only. The app sends one
//! JSON line (a [`Request`]) followed by exactly `pdf_length` bytes of PDF on stdin. The
//! helper answers with one JSON line per [`Event`] on stdout. Nothing secret or
//! document-specific goes on the command line or in the environment.

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

/// The converter the helper reports, unless a test hook renames it. The app needs it too, to
/// remember a PDF that stopped the converter before it could report anything. Names the
/// version pinned in Cargo.toml; a test keeps the two in step. The number after it is raised
/// when Monight changes what a Text Layer page's result is, so stored pages are converted again.
pub const CONVERTER: &str = "pdf-inspector 1.27.2 (Monight 2)";

/// Mean confidence below which a recognized page is worth checking by the reader. From the
/// OCR quality trial (#203): every upright page with text scored 0.910 or more, and every
/// unusable one 0.711 or less.
pub const LOW_CONFIDENCE: f32 = 0.9;

/// Limits are values in the request so later modes (OCR needs far more memory and time)
/// can ask for a different profile.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// Address-space / commit ceiling for the helper process.
    pub memory_bytes: u64,
    /// CPU seconds the helper may use.
    pub cpu_seconds: u64,
    /// Wall-clock seconds before the app kills the helper. Enforced by the app.
    pub wall_seconds: u64,
    /// Wall-clock seconds each page may take, from the moment the helper announces it
    /// (`Event::Starting`). A page that runs past it is stopped and comes back failed, and the
    /// rest continue. With no allowance (0) `wall_seconds` is one limit for the whole run, as
    /// for text extraction. With one, `wall_seconds` covers only opening the PDF and reading
    /// its text, and each page gets its own allowance.
    #[serde(default)]
    pub per_page_seconds: u64,
    /// CPU seconds each announced page may use. The helper raises its own CPU limit to what it
    /// has used plus this as each page starts, so a long Document is never ended by the limit
    /// meant for a runaway. 0 keeps `cpu_seconds` as the one limit for the whole process.
    #[serde(default)]
    pub per_page_cpu_seconds: u64,
}

impl Limits {
    pub const TEXT_LAYER: Limits = Limits {
        memory_bytes: 2 * 1024 * 1024 * 1024,
        cpu_seconds: 120,
        wall_seconds: 180,
        per_page_seconds: 0,
        per_page_cpu_seconds: 0,
    };

    /// Pages that may need OCR. Measured peak with the 2 million pixel render budget: 0.75 GB on
    /// a 14-page public book, 0.4 GB on 17 real scans, flat over 34 pages; 2.5 GiB leaves room for
    /// the second engine worker that machines with 8 or more cores start. A page of small print
    /// is read a second time at up to 3 million pixels, which peaked at 0.75 GB on A4 scans.
    /// The engine's models and a rendered page take memory the text path never does.
    ///
    /// Time: a dense A4 scan took 25 s to read once and 46 s with the second reading, and a doubtful page
    /// is read up to five times (the other three orientations and the closer look), so about 2 minutes
    /// of engine time on the machine measured. A page gets 10 minutes, a margin of 5 for machines several
    /// times slower; one that stalls is failed and the rest go on. Opening the PDF and reading its text
    /// gets 5 minutes. CPU is limited the same way, per page, because the whole-process figure that
    /// used to stand here (6 hours) would end an honest run of about a thousand dense pages.
    pub const OCR: Limits = Limits {
        memory_bytes: 2560 * 1024 * 1024,
        cpu_seconds: 30 * 60,
        wall_seconds: 300,
        per_page_seconds: 600,
        per_page_cpu_seconds: 6000,
    };

    /// These limits for a run at low priority, which may be given only an efficiency core or
    /// whatever time other programs leave. Every time allowance is six times as long, so that a
    /// slow run is not taken for a stuck one and held against the Document. Memory is the same.
    pub fn in_background(self) -> Limits {
        const SLOWDOWN: u64 = 6;
        Limits {
            memory_bytes: self.memory_bytes,
            cpu_seconds: self.cpu_seconds.saturating_mul(SLOWDOWN),
            wall_seconds: self.wall_seconds.saturating_mul(SLOWDOWN),
            per_page_seconds: self.per_page_seconds.saturating_mul(SLOWDOWN),
            per_page_cpu_seconds: self.per_page_cpu_seconds.saturating_mul(SLOWDOWN),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// Text Layer only. Pages that need OCR come back not converted.
    TextLayer,
    /// The Text Layer where it is usable, OCR for the pages where it is missing, broken or
    /// only a hidden layer over a scan.
    Auto,
    /// OCR for every selected page, whatever its Text Layer holds.
    RecognizeAll,
    /// Open the PDF and say what it is (page count, protection, copy permission) without
    /// converting any page.
    Inspect,
}

/// A PDF's password. It travels only in the request on the helper's stdin: the type has no
/// `Display`, its `Debug` is redacted, and it overwrites its text when dropped, so it cannot
/// reach a log or an error message by accident.
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct Password(String);

impl Password {
    pub fn new(text: impl Into<String>) -> Self {
        Self(text.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Password {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Password(<redacted>)")
    }
}

impl Drop for Password {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Overwrites a string's bytes (best effort: copies made earlier by the allocator or the
/// JSON reader are not reachable from here).
pub fn wipe(text: &mut String) {
    // SAFETY: writing zero bytes keeps the string valid UTF-8.
    for byte in unsafe { text.as_bytes_mut() } {
        // SAFETY: `byte` is a valid, aligned reference.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    text.clear();
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub version: u32,
    pub mode: Mode,
    /// 1-based page numbers; `None` converts every page.
    pub pages: Option<Vec<u32>>,
    pub limits: Limits,
    pub pdf_length: u64,
    /// Nobody asked for this work: the helper lowers its own priority before starting it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
    /// The PDF's password, when the reader gave one. Never anywhere but this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<Password>,
    /// With `Mode::Inspect`: also fingerprint every page (see [`PageFingerprint`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fingerprint: bool,
    /// Present only in debug builds of the helper; release builds never read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_hook: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PageStatus {
    Converted,
    NotConverted,
    Failed,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PageSource {
    TextLayer,
    RecognizedText,
}

/// One page of a Markdown Rendition, as a Document Query returns it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenditionPage {
    pub page: u32,
    pub status: PageStatus,
    pub markdown: String,
    pub source: Option<PageSource>,
    pub confidence: Option<f32>,
    /// Recognized although the page's Text Layer was usable, because the reader asked for every
    /// page to be recognized. Going back to the automatic choice converts such a page again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forced: bool,
}

/// What identifies one page's content, so a stored page can be matched to it later.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageFingerprint {
    pub page: u32,
    /// Hex digest of the page's own content streams and every resource they use, with page
    /// boxes, without Annotations and without rotation. `None` when the page was too large or
    /// too tangled to digest within the helper's budget: such a page is never stored.
    pub content: Option<String>,
    /// The page's rotation in degrees (0, 90, 180 or 270), inherited ones included.
    pub rotation: u16,
    /// Digest of the form field values on the page, which the page's Markdown holds. `None`
    /// when the page has no filled-in field.
    #[serde(default)]
    pub form: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Refusal {
    CopyProhibited,
    PasswordRequired,
    IncorrectPassword,
    Unreadable,
    /// A page needs OCR and the bundled engine files are missing or damaged. `detail` says which.
    OcrUnavailable,
}

/// Which engine produced Recognized Text, so stored pages can be refreshed when it changes.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrIdentity {
    /// Model set and revision, for example `pp-ocrv6-small oar-ocr-v0.7.0`.
    pub model: String,
    /// Monight's own handling of recognized pages: render resolution, line building and
    /// Markdown escaping. Raised whenever a change would alter a page's text.
    pub handling: u32,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Document {
        page_count: u32,
        converter: String,
        #[serde(default)]
        ocr: Option<OcrIdentity>,
        /// The PDF needed a password to open (an owner-only PDF that opens without one is not).
        #[serde(default)]
        password_protected: bool,
        /// The PDF is encrypted at all, with or without a password to open it.
        #[serde(default)]
        encrypted: bool,
    },
    /// The helper is about to recognize this page. A crash or a stall after this names the page;
    /// before the first one there is nothing to blame but opening the PDF or reading its text.
    Starting {
        page: u32,
    },
    Page(RenditionPage),
    /// Answer to an inspect request with `fingerprint` set.
    Fingerprints {
        /// Identifies the Document, not the file: see the helper's `page_fingerprint` module.
        #[serde(default)]
        document: Option<String>,
        pages: Vec<PageFingerprint>,
    },
    Refused {
        reason: Refusal,
        #[serde(default)]
        detail: Option<String>,
    },
    Done,
}
