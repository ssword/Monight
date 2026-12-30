//! Wire format between the app and the converter helper (`monight-md-helper`).
//!
//! Shared by path with the helper binary, so it depends on serde only. The app sends one
//! JSON line (a [`Request`]) followed by exactly `pdf_length` bytes of PDF on stdin. The
//! helper answers with one JSON line per [`Event`] on stdout. Nothing secret or
//! document-specific goes on the command line or in the environment.

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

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
}

impl Limits {
    pub const TEXT_LAYER: Limits = Limits {
        memory_bytes: 2 * 1024 * 1024 * 1024,
        cpu_seconds: 120,
        wall_seconds: 180,
    };
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// Text Layer only. Pages that need OCR come back not converted.
    TextLayer,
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
    /// The PDF's password, when the reader gave one. Never anywhere but this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<Password>,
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
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Refusal {
    CopyProhibited,
    PasswordRequired,
    IncorrectPassword,
    Unreadable,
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
        /// The PDF needed a password to open (an owner-only PDF that opens without one is not).
        #[serde(default)]
        password_protected: bool,
        /// The PDF is encrypted at all, with or without a password to open it.
        #[serde(default)]
        encrypted: bool,
    },
    Page(RenditionPage),
    Refused {
        reason: Refusal,
    },
    Done,
}
