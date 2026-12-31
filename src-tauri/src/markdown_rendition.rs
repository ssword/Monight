//! Markdown Rendition: Monight's Markdown version of a Document, derived page by page.
//!
//! One module owns conversion (in the separate `monight-md-helper` process, with memory and
//! time limits), OCR routing, the page store, automatic conversion's rules, the exported `.md`
//! file, and the refusals a reader must be told about. Callers pass the saved PDF's bytes and
//! ask for a rendition, an export, what is missing, or for pages to be stored. The helper
//! protocol and the platform limits stay in here; the store's file format is in
//! `markdown_store`.

use crate::markdown_protocol::{
    wipe, Event, Limits, Mode, OcrIdentity, PageFingerprint, PageStatus, Refusal, Request,
    CONVERTER, LOW_CONFIDENCE, PROTOCOL_VERSION,
};
pub use crate::markdown_protocol::{PageSource, Password, RenditionPage};
use crate::markdown_store::Fresh;
pub use crate::markdown_store::Store;
use crate::power::PowerSource;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const HELPER_NAME: &str = if cfg!(windows) {
    "monight-md-helper.exe"
} else {
    "monight-md-helper"
};

/// Why a conversion did not produce a rendition. `code` is stable for the frontend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConvertError {
    /// The PDF prohibits copying; Monight does not convert it.
    CopyProhibited,
    /// The PDF needs a password and none was given.
    PasswordRequired,
    /// A password was given and it is wrong.
    IncorrectPassword,
    /// The converter could not read the PDF.
    Unreadable,
    /// The helper stopped abnormally: a crash, or memory or CPU past its limit.
    Crashed,
    /// The helper ran past its wall-clock limit and was stopped.
    TimedOut,
    /// The helper could not be started or talked to.
    Unavailable(String),
    /// The `.md` file could not be written.
    Write(String),
    /// The reader cancelled before anything was written.
    Cancelled,
}

impl ConvertError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::CopyProhibited => "copyProhibited",
            Self::PasswordRequired => "passwordRequired",
            Self::IncorrectPassword => "incorrectPassword",
            Self::Unreadable => "unreadable",
            Self::Crashed => "crashed",
            Self::TimedOut => "timedOut",
            Self::Unavailable(_) => "unavailable",
            Self::Write(_) => "writeFailed",
            Self::Cancelled => "cancelled",
        }
    }
}

impl std::fmt::Display for ConvertError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CopyProhibited => f.write_str("This PDF prohibits copying its text, so it can't be converted to Markdown."),
            Self::PasswordRequired => f.write_str("This PDF is password-protected. Enter its password to export it."),
            Self::IncorrectPassword => f.write_str("That password was incorrect."),
            Self::Unreadable => f.write_str("Monight couldn't read this PDF's text."),
            Self::Crashed => f.write_str("The converter stopped unexpectedly or used too much memory. This PDF could not be converted."),
            Self::TimedOut => f.write_str("Converting this PDF took too long and was stopped."),
            Self::Unavailable(detail) => write!(f, "The converter could not be started: {detail}"),
            Self::Write(detail) => write!(f, "The Markdown file could not be saved: {detail}"),
            Self::Cancelled => f.write_str("The export was cancelled."),
        }
    }
}

impl Serialize for ConvertError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("ConvertError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Running,
    Cancelled,
    Committed,
}

/// Lets a caller stop a conversion, and settles the race at the very end. The write takes
/// the same gate as cancel: whichever comes first wins, so a cancel either stops the export
/// before anything is published or learns it came too late and finds a whole file.
#[derive(Clone)]
pub struct CancelToken {
    phase: std::sync::Arc<std::sync::Mutex<Phase>>,
    after_page: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self {
            phase: std::sync::Arc::new(std::sync::Mutex::new(Phase::Running)),
            after_page: Default::default(),
        }
    }
}

impl CancelToken {
    fn phase(&self) -> std::sync::MutexGuard<'_, Phase> {
        self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Asks the conversion to stop once the page being recognized is done and kept. It then
    /// reports [`ConvertError::Cancelled`], as for [`cancel`](Self::cancel).
    pub fn stop_after_page(&self) {
        self.after_page
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn stops_after_page(&self) -> bool {
        self.after_page.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// True when the work will stop (or already was stopped); false when it already
    /// finished publishing its result.
    pub fn cancel(&self) -> bool {
        let mut phase = self.phase();
        if *phase != Phase::Committed {
            *phase = Phase::Cancelled;
        }
        *phase == Phase::Cancelled
    }

    pub fn is_cancelled(&self) -> bool {
        *self.phase() == Phase::Cancelled
    }

    /// Called just before publishing. False when cancelled first: do not write.
    pub fn commit(&self) -> bool {
        let mut phase = self.phase();
        if *phase == Phase::Cancelled {
            return false;
        }
        *phase = Phase::Committed;
        true
    }
}

/// Cancellation, page progress and the PDF's password for one conversion.
pub struct Control<'a> {
    token: CancelToken,
    progress: Option<Box<dyn Fn(u32) + 'a>>,
    password: Option<Password>,
}

impl<'a> Control<'a> {
    pub fn new(token: CancelToken) -> Self {
        Self {
            token,
            progress: None,
            password: None,
        }
    }

    /// The password the reader entered. It goes to the helper's stdin and nowhere else, and
    /// is wiped when this control is dropped.
    pub fn with_password(mut self, password: Password) -> Self {
        self.password = Some(password);
        self
    }

    /// Called with the number of pages received so far, as each page arrives.
    pub fn on_progress(mut self, progress: impl Fn(u32) + 'a) -> Self {
        self.progress = Some(Box::new(progress));
        self
    }
}

/// A Document's rendition: every requested page, in order.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rendition {
    pub page_count: u32,
    pub converter: String,
    /// The OCR model and Monight's OCR page handling, when this conversion could recognize
    /// pages. Stored pages are refreshed when it changes.
    pub ocr: Option<OcrIdentity>,
    /// The Document needed a password to open. Nothing derived from such a Document may be
    /// stored (ADR 0007). An owner-only PDF that opens without a password is not this.
    pub password_protected: bool,
    /// The Document is encrypted, whether or not it needed a password to open.
    pub encrypted: bool,
    pub pages: Vec<RenditionPage>,
    /// How many of `pages` came from the store, and how many were converted for this request.
    pub stored_pages: u32,
    pub converted_pages: u32,
    /// Identifies the Document, not the file, so it is the same after the file is moved,
    /// renamed or annotated. `None` without a store, for a password-protected Document, or
    /// when its first page could not be fingerprinted.
    pub document: Option<String>,
    /// Only a fingerprint request carries these.
    #[serde(skip)]
    pub fingerprints: Option<Vec<PageFingerprint>>,
}

/// The pages of a Document that a request would have to convert.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Missing {
    pub page_count: u32,
    /// Pages with no usable stored result, in the order asked. A page that failed or needs OCR
    /// stays here until a conversion that can do it succeeds.
    pub pages: Vec<u32>,
    pub document: Option<String>,
    /// Nothing of this Document is ever stored, so every page counts as missing.
    pub password_protected: bool,
}

impl Rendition {
    /// The exported file's text: one hidden marker per page, then the page's Markdown.
    pub fn markdown_file(&self) -> String {
        let mut out = String::new();
        for page in &self.pages {
            let marker = match (page.status, page.source) {
                (PageStatus::Converted, Some(PageSource::RecognizedText)) => {
                    format!("<!-- Page {} (OCR) -->", page.page)
                }
                (PageStatus::Converted, _) => format!("<!-- Page {} -->", page.page),
                _ => format!("<!-- Page {} (could not be converted) -->", page.page),
            };
            out.push_str(&marker);
            out.push_str("\n\n");
            if page.status == PageStatus::Converted && !page.markdown.is_empty() {
                out.push_str(&page.markdown);
                out.push_str("\n\n");
            }
        }
        out
    }

    /// Recognized pages whose text may hold errors: read, but below the confidence cutoff.
    /// A blank page or a picture has no confidence and is not listed.
    pub fn low_confidence_pages(&self) -> Vec<u32> {
        self.pages
            .iter()
            .filter(|p| p.status == PageStatus::Converted)
            .filter(|p| p.confidence.is_some_and(|c| c < LOW_CONFIDENCE))
            .map(|p| p.page)
            .collect()
    }

    pub fn not_converted_pages(&self) -> Vec<u32> {
        self.pages
            .iter()
            .filter(|p| p.status != PageStatus::Converted)
            .map(|p| p.page)
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutcome {
    /// See [`Rendition::password_protected`]: never stored, and each export converts again.
    pub password_protected: bool,
    pub page_count: u32,
    pub not_converted: Vec<u32>,
    /// Pages the file includes whose recognized text is below the confidence cutoff.
    pub low_confidence: Vec<u32>,
}

/// What converting pages into the store did: counts and page numbers, never text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPages {
    pub page_count: u32,
    /// Pages converted by this request; the rest of those asked for were stored already.
    pub converted_pages: u32,
    pub not_converted: Vec<u32>,
    /// Pages of those asked for that converted but are still missing from the store: they
    /// could not be written, or cannot be matched to their content.
    pub not_stored: Vec<u32>,
    pub low_confidence: Vec<u32>,
    /// An automatic run on battery left pages that need OCR for when power returns.
    #[serde(skip)]
    pub waiting_for_power: bool,
}

/// What opening and fingerprinting a PDF found, remembered while Monight runs so that the
/// same file is not fingerprinted again for the next question about it. Holds no text, and
/// nothing of a password-protected Document.
#[derive(Debug, Clone, Default)]
pub struct FingerprintCache(std::sync::Arc<std::sync::Mutex<Vec<CachedFile>>>);

/// One file's answer, locked while it is being found so that two askers open the PDF once.
type CachedFile = (String, std::sync::Arc<std::sync::Mutex<Option<Rendition>>>);

/// Files remembered: the Documents a reader moves between.
const CACHED_FILES: usize = 8;

impl FingerprintCache {
    fn slot(&self, key: String) -> std::sync::Arc<std::sync::Mutex<Option<Rendition>>> {
        let mut files = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let entry = match files.iter().position(|(k, _)| *k == key) {
            Some(at) => files.remove(at),
            None => (key, Default::default()),
        };
        let slot = entry.1.clone();
        files.push(entry);
        if files.len() > CACHED_FILES {
            files.remove(0);
        }
        slot
    }
}

fn digest(parts: &[&[u8]]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The content digests of the pages that have one, in page order.
fn contents_of(prints: &HashMap<u32, PageFingerprint>) -> Vec<&str> {
    let mut contents: Vec<(u32, &str)> = prints
        .values()
        .filter_map(|p| Some((p.page, p.content.as_deref()?)))
        .collect();
    contents.sort_unstable();
    contents.into_iter().map(|(_, c)| c).collect()
}

/// What a failure was found with, as one name: the converter, the recognition, and whether
/// every page was to be recognized. A change to any of them is worth another try.
fn identity(converter: &str, ocr: Option<&OcrIdentity>, recognize_all: bool) -> String {
    let (model, handling) = ocr.map_or(("", 0), |o| (o.model.as_str(), o.handling));
    digest(&[
        converter.as_bytes(),
        model.as_bytes(),
        &handling.to_le_bytes(),
        &[u8::from(recognize_all)],
    ])
}

/// The pages' content, as one name: it changes when any page's does, and not when the PDF is
/// only annotated.
fn content_of(prints: &HashMap<u32, PageFingerprint>) -> String {
    let mut pages: Vec<(u32, &str)> = prints
        .values()
        .map(|p| (p.page, p.content.as_deref().unwrap_or_default()))
        .collect();
    pages.sort_unstable();
    let parts: Vec<&[u8]> = pages.iter().map(|(_, c)| c.as_bytes()).collect();
    digest(&parts)
}

#[derive(Debug, Clone)]
pub struct Converter {
    cache: FingerprintCache,
    helper: PathBuf,
    mode: Mode,
    store: Option<Store>,
    /// What the reader just did with "Recognize all pages with OCR". `None`: nothing, so
    /// what the Document has remembered applies.
    choice: Option<bool>,
    /// Debug builds only: a hook sent with every request, to test refreshing stored pages.
    #[cfg(debug_assertions)]
    hook: Option<String>,
    /// Replaces the caller's limits when the converter may recognize pages: OCR needs a
    /// much larger profile than text extraction, whatever the caller asked for.
    limits: Option<Limits>,
    /// Unasked work: the helper runs at low priority, with time limits to match.
    background: bool,
}

impl Converter {
    /// A converter that reads Text Layers only; pages that need OCR come back not converted.
    pub fn new(helper: PathBuf) -> Self {
        Self {
            cache: FingerprintCache::default(),
            helper,
            mode: Mode::TextLayer,
            store: None,
            choice: None,
            #[cfg(debug_assertions)]
            hook: None,
            limits: None,
            background: false,
        }
    }

    /// Keeps each converted page in the store as it arrives, and uses what the store holds
    /// instead of converting a page again. Nothing of a password-protected Document is kept.
    pub fn storing_in(mut self, store: Store) -> Self {
        self.store = Some(store);
        self
    }

    /// Shares what is learnt about each file with other converters.
    pub fn sharing(mut self, cache: FingerprintCache) -> Self {
        self.cache = cache;
        self
    }

    /// Carries the reader's answer to "Recognize all pages with OCR", given by confirming a
    /// request. It is remembered for the Document, unless that needed a password. `None`
    /// leaves what is remembered, which every request follows.
    pub fn choosing_recognize_all(mut self, choice: Option<bool>) -> Self {
        self.choice = choice;
        self
    }

    /// Chooses per page between the Text Layer and OCR, with the OCR limit profile.
    pub fn recognizing(self) -> Self {
        self.with_mode(Mode::Auto)
    }

    /// Recognizes every page with OCR, whatever its Text Layer holds.
    pub fn recognizing_every_page(self) -> Self {
        self.with_mode(Mode::RecognizeAll)
    }

    fn with_mode(mut self, mode: Mode) -> Self {
        self.mode = mode;
        self.limits = Some(Limits::OCR);
        self
    }

    /// Debug builds only: runs recognition under other limits, to test them.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = Some(limits);
        self
    }

    /// The helper bundled next to the app's executable.
    pub fn beside_executable() -> Result<Self, ConvertError> {
        let exe = std::env::current_exe().map_err(|e| ConvertError::Unavailable(e.to_string()))?;
        let helper = exe.with_file_name(HELPER_NAME);
        if helper.is_file() {
            Ok(Self::new(helper).recognizing())
        } else {
            Err(ConvertError::Unavailable(
                "the converter is missing from this installation".into(),
            ))
        }
    }

    /// Debug builds only: every request carries this hook (`converter=NAME`, `ocrhandling=N`).
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn with_helper_hook(mut self, hook: &str) -> Self {
        self.hook = Some(hook.to_owned());
        self
    }

    /// Debug builds only: ask the helper to misbehave, to test crash and limit handling.
    /// Release builds have neither this method nor the helper code behind it.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn convert_with_test_hook(
        &self,
        pdf: &[u8],
        limits: Limits,
        hook: &str,
    ) -> Result<Rendition, ConvertError> {
        self.run(
            pdf,
            Mode::TextLayer,
            None,
            limits,
            Some(hook),
            &Control::new(CancelToken::default()),
        )
    }

    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn convert_with_test_hook_controlled(
        &self,
        pdf: &[u8],
        limits: Limits,
        hook: &str,
        control: &Control<'_>,
    ) -> Result<Rendition, ConvertError> {
        self.run(pdf, Mode::TextLayer, None, limits, Some(hook), control)
    }

    /// Opens the PDF without converting a page: its page count and protection, or why it
    /// is refused. The password, if any, comes from the control.
    pub fn inspect(
        &self,
        pdf: &[u8],
        limits: Limits,
        control: &Control<'_>,
    ) -> Result<Rendition, ConvertError> {
        self.run(pdf, Mode::Inspect, None, limits, None, control)
    }

    /// Whether every page of this Document is to be recognized, as last chosen. Off for one
    /// that needs a password: nothing is remembered of it.
    pub fn remembered_recognize_all(
        &self,
        pdf: &[u8],
        control: &Control<'_>,
    ) -> Result<bool, ConvertError> {
        let Some(store) = &self.store else {
            return Ok(false);
        };
        match self.plan(store, pdf, Some(&[]), control) {
            Ok(plan) => Ok(plan.choice == Some(true)),
            Err(ConvertError::PasswordRequired) => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// The mode for a Document whose pages are all to be recognized, or not.
    fn mode_for(&self, recognize_all: bool) -> Mode {
        if recognize_all && self.mode == Mode::Auto {
            Mode::RecognizeAll
        } else {
            self.mode
        }
    }

    /// Converts the given 1-based pages (`None`: all) of a saved PDF.
    pub fn convert(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
    ) -> Result<Rendition, ConvertError> {
        self.convert_controlled(pdf, pages, limits, &Control::new(CancelToken::default()))
    }

    /// Like [`convert`](Self::convert), stoppable and reporting each page as it arrives.
    /// With a store, pages it holds are not converted again (and count as arrived at once),
    /// and every page converted is kept when it arrives, so a cancel or crash loses none.
    pub fn convert_controlled(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        control: &Control<'_>,
    ) -> Result<Rendition, ConvertError> {
        self.convert_until(pdf, pages, limits, control, &|| false)
    }

    /// [`convert_controlled`](Self::convert_controlled), stopped as cancelled when `interrupt`
    /// says so as a page is about to be recognized. Only with a store.
    fn convert_until(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        control: &Control<'_>,
        interrupt: &dyn Fn() -> bool,
    ) -> Result<Rendition, ConvertError> {
        let Some(store) = &self.store else {
            let mode = self.mode_for(self.choice == Some(true));
            return self.run(pdf, mode, pages, limits, None, control);
        };
        let plan = self.plan(store, pdf, pages, control)?;
        let Some(prints) = plan
            .prints
            .as_ref()
            .filter(|_| !plan.found.password_protected)
        else {
            // Nothing is kept of a Document that needed a password, the choice included.
            let mode = self.mode_for(plan.recognize_all);
            return self.run(pdf, mode, pages, limits, None, control);
        };
        let found = &plan.found;
        if let Some(document) = &found.document {
            // Kept before the work, so that cancelling it keeps what the reader confirmed.
            // One carried over from an earlier version becomes this Document's own.
            if let Some(choice) = plan.choice {
                let _ = store.set_recognize_all(document, choice);
            }
            store.remember_document(document, found.page_count, &contents_of(prints));
        }
        let stored_pages = plan.have.len() as u32;
        if stored_pages > 0 {
            if let Some(progress) = &control.progress {
                progress(stored_pages);
            }
        }
        let mut converted = HashMap::new();
        let mut ocr = found.ocr.clone();
        let tried_with = identity(&found.converter, found.ocr.as_ref(), plan.recognize_all);
        if plan.recognize_all && self.mode == Mode::TextLayer {
            // Only Recognized Text will do, and this converter makes none. Reading the Text
            // Layer instead would replace a page's recognized result.
            converted = plan
                .missing
                .iter()
                .map(|&number| (number, unconverted(number, PageStatus::NotConverted)))
                .collect();
        } else if !plan.missing.is_empty() {
            let mut keep = |page: &RenditionPage| {
                if let Some(print) = prints.get(&page.page) {
                    if let Some(content) = &print.content {
                        if page.status == PageStatus::Failed {
                            if let Some(document) = &found.document {
                                store.note_failed_page(document, &tried_with, content);
                            }
                        }
                        let _ = store.save(
                            page,
                            content,
                            print.rotation,
                            print.form.as_deref(),
                            &found.converter,
                            found.ocr.as_ref(),
                        );
                    }
                }
            };
            // Noted as soon as it happens, so that it is kept however the run then ends.
            let mut give_up = || {
                if let Some(document) = &found.document {
                    store.note_gave_up(document, &tried_with, &content_of(prints));
                }
            };
            let run = self.run_with(
                pdf,
                self.mode_for(plan.recognize_all),
                Some(&plan.missing),
                limits,
                None,
                control,
                Run {
                    fingerprint: false,
                    base: stored_pages,
                    on_page: &mut keep,
                    on_stop: &mut give_up,
                    interrupt,
                },
            );
            if run.as_ref().is_err_and(gives_up) {
                give_up();
            }
            let run = run?;
            ocr = run.ocr.clone();
            converted = run.pages.into_iter().map(|p| (p.page, p)).collect();
        }
        let mut have = plan.have;
        let mut result = Vec::new();
        let mut converted_pages = 0;
        for number in &plan.wanted {
            if let Some(page) = have.remove(number) {
                result.push(page);
            } else if let Some(page) = converted.remove(number) {
                converted_pages += u32::from(page.status == PageStatus::Converted);
                result.push(page);
            }
        }
        Ok(Rendition {
            page_count: found.page_count,
            converter: found.converter.clone(),
            ocr: if self.mode == Mode::TextLayer {
                None
            } else {
                ocr
            },
            password_protected: false,
            encrypted: found.encrypted,
            pages: result,
            stored_pages,
            converted_pages,
            document: found.document.clone(),
            fingerprints: None,
        })
    }

    /// Converts and stores whichever of the requested pages (`None`: all) are not stored yet,
    /// writing no file. A PDF that needs a password fails unless the control holds one, and
    /// then nothing is kept.
    pub fn store_pages(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        control: &Control<'_>,
    ) -> Result<StoredPages, ConvertError> {
        self.store_until(pdf, pages, limits, control, &|| false)
    }

    fn store_until(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        control: &Control<'_>,
        interrupt: &dyn Fn() -> bool,
    ) -> Result<StoredPages, ConvertError> {
        let rendition = self.convert_until(pdf, pages, limits, control, interrupt)?;
        // Writing to the store never fails a conversion, so what it holds is asked for afresh.
        // When even that fails, nothing is claimed to be stored.
        let converted: Vec<u32> = rendition
            .pages
            .iter()
            .filter(|p| p.status == PageStatus::Converted)
            .map(|p| p.page)
            .collect();
        let not_stored = self
            .missing_pages(pdf, Some(&converted), control)
            .map_or(converted, |missing| missing.pages);
        Ok(StoredPages {
            not_stored,
            page_count: rendition.page_count,
            converted_pages: rendition.converted_pages,
            not_converted: rendition.not_converted_pages(),
            low_confidence: rendition.low_confidence_pages(),
            waiting_for_power: false,
        })
    }

    /// Converts and stores what is missing of the first `first_pages` pages, unasked: the
    /// pages that already failed with this converter are left alone, and so is a Document
    /// whose conversion crashed or exceeded a limit, until its content changes. A PDF that
    /// needs a password or prohibits copying is refused and nothing about it is written.
    ///
    /// It runs at low priority. On battery only Text Layer pages are converted; losing power
    /// during a run lets the page being recognized finish. Either way the result says whether
    /// pages are waiting for power, which is held against neither them nor the Document.
    pub fn store_automatically(
        &self,
        pdf: &[u8],
        first_pages: u32,
        power: &dyn PowerSource,
        control: &Control<'_>,
    ) -> Result<StoredPages, ConvertError> {
        let mut unasked = self.clone();
        unasked.background = true;
        if !power.on_battery() {
            let lost = std::cell::Cell::new(false);
            let interrupt = || {
                lost.set(power.on_battery());
                lost.get()
            };
            match unasked.store_missing(pdf, first_pages, control, &interrupt) {
                Err(ConvertError::Cancelled) if lost.get() => {}
                done => return done,
            }
        }
        // Reading Text Layers only: what comes back not converted needs OCR.
        unasked.mode = Mode::TextLayer;
        let mut done = unasked.store_missing(pdf, first_pages, control, &|| false)?;
        done.waiting_for_power = !done.not_converted.is_empty();
        Ok(done)
    }

    fn store_missing(
        &self,
        pdf: &[u8],
        first_pages: u32,
        control: &Control<'_>,
        interrupt: &dyn Fn() -> bool,
    ) -> Result<StoredPages, ConvertError> {
        let nothing = |page_count| StoredPages {
            page_count,
            converted_pages: 0,
            not_converted: Vec::new(),
            not_stored: Vec::new(),
            low_confidence: Vec::new(),
            waiting_for_power: false,
        };
        let Some(store) = &self.store else {
            return Ok(nothing(0));
        };
        let Some(plan) = self.unasked_plan(store, pdf, control)? else {
            return Ok(nothing(0));
        };
        let found = &plan.found;
        if found.password_protected {
            return Err(ConvertError::PasswordRequired);
        }
        // Without an identity a failure could not be remembered.
        let (Some(document), Some(prints)) = (&found.document, &plan.prints) else {
            return Ok(nothing(found.page_count));
        };
        let tried_with = identity(&found.converter, found.ocr.as_ref(), plan.recognize_all);
        let skips = store.skips(document, &tried_with, &content_of(prints));
        let pages: Vec<u32> = plan
            .missing
            .iter()
            .copied()
            .filter(|page| *page <= first_pages && !skips.everything)
            // A page too large to fingerprint would be converted and dropped every time.
            .filter(|page| {
                let content = prints.get(page).and_then(|p| p.content.as_deref());
                content.is_some_and(|c| !skips.pages.contains(c))
            })
            .collect();
        if pages.is_empty() {
            return Ok(nothing(found.page_count));
        }
        self.store_until(pdf, Some(&pages), Limits::TEXT_LAYER, control, interrupt)
    }

    /// [`plan`](Self::plan) of the whole Document for work nobody asked for. `None` for a file
    /// that stopped the converter on opening before, which is not opened again; a file that
    /// does so now is noted. Nothing is noted of an encrypted one.
    fn unasked_plan(
        &self,
        store: &Store,
        pdf: &[u8],
        control: &Control<'_>,
    ) -> Result<Option<Plan>, ConvertError> {
        // A PDF that cannot be opened has no Document identity, so the file stands for it.
        let file = digest(&[b"file", pdf]);
        if store.skips(&file, CONVERTER, &file).everything {
            return Ok(None);
        }
        match self.plan(store, pdf, None, control) {
            Ok(plan) => Ok(Some(plan)),
            Err(error) => {
                // Unopened, its protection is unknown: an encrypted file is never noted.
                let encrypted = pdf.windows(8).any(|w| w == b"/Encrypt");
                if gives_up(&error) && !encrypted {
                    store.note_gave_up(&file, CONVERTER, &file);
                }
                Err(error)
            }
        }
    }

    /// [`missing_pages`](Self::missing_pages) of the whole Document, asked by Monight itself:
    /// at low priority, and `None` without an answer for a Document that automatic conversion
    /// has given up on.
    pub fn check_missing_pages(
        &self,
        pdf: &[u8],
        control: &Control<'_>,
    ) -> Result<Option<Missing>, ConvertError> {
        let mut unasked = self.clone();
        unasked.background = true;
        let Some(store) = &self.store else {
            return unasked.missing_pages(pdf, None, control).map(Some);
        };
        let Some(plan) = unasked.unasked_plan(store, pdf, control)? else {
            return Ok(None);
        };
        if let (Some(document), Some(prints)) = (&plan.found.document, &plan.prints) {
            let tried_with = identity(
                &plan.found.converter,
                plan.found.ocr.as_ref(),
                plan.recognize_all,
            );
            if store
                .skips(document, &tried_with, &content_of(prints))
                .everything
            {
                return Ok(None);
            }
        }
        Ok(Some(plan.into_missing()))
    }

    /// Which of the requested pages (`None`: all) have no usable stored result, without
    /// converting anything: cheap enough to ask before offering to convert the rest.
    pub fn missing_pages(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        control: &Control<'_>,
    ) -> Result<Missing, ConvertError> {
        let Some(store) = &self.store else {
            let opened = self.inspect(pdf, Limits::TEXT_LAYER, control)?;
            let wanted = wanted_pages(pages, opened.page_count);
            return Ok(Missing {
                page_count: opened.page_count,
                pages: wanted,
                document: None,
                password_protected: opened.password_protected,
            });
        };
        let plan = self.plan(store, pdf, pages, control)?;
        Ok(plan.into_missing())
    }

    /// Opens the PDF, fingerprints its pages and looks each requested page up in the store.
    fn plan(
        &self,
        store: &Store,
        pdf: &[u8],
        pages: Option<&[u32]>,
        control: &Control<'_>,
    ) -> Result<Plan, ConvertError> {
        let mut found = self.fingerprinted(pdf, control)?;
        let wanted = wanted_pages(pages, found.page_count);
        if found.password_protected {
            // Nothing derived from it is kept, not even its identity.
            found.fingerprints = None;
            found.document = None;
        }
        let prints: Option<HashMap<u32, PageFingerprint>> = found
            .fingerprints
            .take()
            .map(|all| all.into_iter().map(|p| (p.page, p)).collect());
        let mut have = HashMap::new();
        let mut missing = Vec::new();
        // The one place the Document's remembered choice is applied: everything that reads or
        // fills its rendition plans here first.
        let choice = self.choice.or_else(|| {
            let document = found.document.as_deref()?;
            store.choice(document, &contents_of(prints.as_ref()?))
        });
        let recognize_all = self.mode == Mode::RecognizeAll || choice == Some(true);
        let fresh = Fresh {
            converter: &found.converter,
            ocr: found.ocr.as_ref(),
            recognize_all,
        };
        for &number in &wanted {
            let stored = match (&prints, found.password_protected) {
                (Some(prints), false) => prints
                    .get(&number)
                    .and_then(|p| Some((p.content.as_deref()?, p.rotation, p.form.as_deref())))
                    .and_then(|(content, rotation, form)| {
                        store.load(number, content, rotation, form, &fresh)
                    }),
                _ => None,
            };
            match stored {
                Some(page) => {
                    have.insert(number, page);
                }
                None => missing.push(number),
            }
        }
        Ok(Plan {
            found,
            wanted,
            prints,
            have,
            missing,
            choice,
            recognize_all,
        })
    }

    /// Opens the PDF and fingerprints its pages, once for each file.
    fn fingerprinted(&self, pdf: &[u8], control: &Control<'_>) -> Result<Rendition, ConvertError> {
        let open = || {
            self.run_with(
                pdf,
                Mode::Inspect,
                None,
                Limits::TEXT_LAYER,
                None,
                control,
                Run {
                    fingerprint: true,
                    base: 0,
                    on_page: &mut |_| {},
                    on_stop: &mut || {},
                    interrupt: &|| false,
                },
            )
        };
        // Nothing opened with a password is remembered.
        if control.password.is_some() {
            return open();
        }
        #[cfg(debug_assertions)]
        let hook = self.hook.as_deref().unwrap_or_default();
        #[cfg(not(debug_assertions))]
        let hook = "";
        let slot = self.cache.slot(digest(&[hook.as_bytes(), pdf]));
        let lock = || slot.lock().unwrap_or_else(|e| e.into_inner());
        // A reader's question must not wait behind a low priority run, so unasked work does
        // not hold the file while it opens it.
        if self.background {
            let known = lock().clone();
            if let Some(found) = known {
                return Ok(found);
            }
            let found = open()?;
            if !found.password_protected {
                *lock() = Some(found.clone());
            }
            return Ok(found);
        }
        let mut known = lock();
        if let Some(found) = known.as_ref() {
            return Ok(found.clone());
        }
        let found = open()?;
        if !found.password_protected {
            *known = Some(found.clone());
        }
        Ok(found)
    }

    /// Converts the PDF and writes the `.md` file. Nothing is written unless every
    /// page converted without error, and an existing file is replaced only at the end.
    pub fn export(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        destination: &Destination,
    ) -> Result<ExportOutcome, ConvertError> {
        self.export_controlled(
            pdf,
            pages,
            limits,
            destination,
            &Control::new(CancelToken::default()),
        )
    }

    /// Like [`export`](Self::export), stoppable until the file is published.
    pub fn export_controlled(
        &self,
        pdf: &[u8],
        pages: Option<&[u32]>,
        limits: Limits,
        destination: &Destination,
        control: &Control<'_>,
    ) -> Result<ExportOutcome, ConvertError> {
        let rendition = self.convert_controlled(pdf, pages, limits, control)?;
        write_atomic(
            destination,
            rendition.markdown_file().as_bytes(),
            &control.token,
        )?;
        Ok(ExportOutcome {
            password_protected: rendition.password_protected,
            page_count: rendition.pages.len() as u32,
            not_converted: rendition.not_converted_pages(),
            low_confidence: rendition.low_confidence_pages(),
        })
    }

    fn run(
        &self,
        pdf: &[u8],
        mode: Mode,
        pages: Option<&[u32]>,
        limits: Limits,
        test_hook: Option<&str>,
        control: &Control<'_>,
    ) -> Result<Rendition, ConvertError> {
        self.run_with(
            pdf,
            mode,
            pages,
            limits,
            test_hook,
            control,
            Run {
                fingerprint: false,
                base: 0,
                on_page: &mut |_| {},
                on_stop: &mut || {},
                interrupt: &|| false,
            },
        )
    }

    /// Runs the helper, and runs it again for the pages after one that made it stop. A page
    /// that crashes the engine or exceeds a limit comes back failed; the others still convert.
    fn run_with(
        &self,
        pdf: &[u8],
        mode: Mode,
        pages: Option<&[u32]>,
        limits: Limits,
        test_hook: Option<&str>,
        control: &Control<'_>,
        run: Run<'_>,
    ) -> Result<Rendition, ConvertError> {
        let Run {
            fingerprint,
            base,
            on_page,
            on_stop,
            interrupt,
        } = run;
        // The limits `run_once` will use: a converter that recognizes pages has its own profile.
        let effective = if mode == Mode::Inspect {
            limits
        } else {
            self.limits.unwrap_or(limits)
        };
        let mut earlier: Vec<RenditionPage> = Vec::new();
        let mut pending: Option<Vec<u32>> = pages.map(<[u32]>::to_vec);
        let mut crashes = 0;
        loop {
            let (collected, verdict) = self.run_once(
                pdf,
                mode,
                pending.as_deref(),
                limits,
                test_hook,
                control,
                Run {
                    fingerprint,
                    base: base + earlier.len() as u32,
                    on_page: &mut *on_page,
                    on_stop: &mut *on_stop,
                    interrupt,
                },
            )?;
            // A crash, a limit, or a page that outran its own time, after the helper named the
            // page it was working on, fails that page alone. Anything else fails the request.
            let stopped = match &verdict {
                Some(ConvertError::Crashed) => true,
                // Only with a per-page allowance is the time a page's own.
                Some(ConvertError::TimedOut) => {
                    effective.per_page_seconds > 0 && collected.current.is_some()
                }
                Some(_) => false,
                None => !collected.done && collected.refused.is_none(),
            };
            if !stopped {
                if let Some(error) = verdict {
                    return Err(error);
                }
                let mut collected = collected.complete()?;
                earlier.append(&mut collected.pages);
                return Ok(collected.into_rendition(earlier));
            }
            on_stop();
            let failure = verdict.unwrap_or(ConvertError::Crashed);
            let (Some(page_count), Some(culprit), mut collected) =
                (collected.page_count, collected.current, collected)
            else {
                return Err(failure);
            };
            crashes += 1;
            let order: Vec<u32> = pending
                .clone()
                .unwrap_or_else(|| (1..=page_count).collect());
            let Some(position) = order.iter().position(|page| *page == culprit) else {
                return Err(failure);
            };
            earlier.append(&mut collected.pages);
            // No more runs: what is left is not tried, so the whole request stays bounded. With
            // nothing converted there is no rendition to give, only the failure.
            let given_up = crashes > MAX_CRASHES;
            if given_up && base == 0 && earlier.iter().all(|p| p.status != PageStatus::Converted) {
                return Err(failure);
            }
            let failed = unconverted(culprit, PageStatus::Failed);
            // Never stored as a result, only noted as having failed.
            on_page(&failed);
            earlier.push(failed);
            let rest = order[position + 1..].to_vec();
            if given_up {
                earlier.extend(
                    rest.iter()
                        .map(|&page| unconverted(page, PageStatus::Failed)),
                );
                return Ok(collected.into_rendition(earlier));
            }
            if rest.is_empty() {
                return Ok(collected.into_rendition(earlier));
            }
            if control.token.stops_after_page() {
                return Err(ConvertError::Cancelled);
            }
            pending = Some(rest);
        }
    }

    fn run_once(
        &self,
        pdf: &[u8],
        mode: Mode,
        pages: Option<&[u32]>,
        limits: Limits,
        test_hook: Option<&str>,
        control: &Control<'_>,
        run: Run<'_>,
    ) -> Result<(Collected, Option<ConvertError>), ConvertError> {
        if control.token.is_cancelled()
            || (mode != Mode::Inspect && control.token.stops_after_page())
        {
            return Err(ConvertError::Cancelled);
        }
        #[cfg(not(debug_assertions))]
        let test_hook: Option<&str> = {
            let _ = test_hook;
            None
        };
        #[cfg(debug_assertions)]
        let test_hook = test_hook.or(self.hook.as_deref());
        // Inspecting never recognizes anything, so it keeps the light limits and the plain mode.
        let (mode, limits) = if mode == Mode::Inspect {
            (mode, limits)
        } else {
            (
                if mode == Mode::TextLayer {
                    self.mode
                } else {
                    mode
                },
                self.limits.unwrap_or(limits),
            )
        };
        let limits = if self.background {
            limits.in_background()
        } else {
            limits
        };
        let request = Request {
            version: PROTOCOL_VERSION,
            mode,
            pages: pages.map(<[u32]>::to_vec),
            limits,
            pdf_length: pdf.len() as u64,
            background: self.background,
            fingerprint: run.fingerprint,
            password: control.password.clone(),
            test_hook: test_hook.map(str::to_owned),
        };
        let workdir = tempfile::tempdir().map_err(|e| ConvertError::Unavailable(e.to_string()))?;
        // The PDF is hostile: no path, password or content on the command line, and the
        // environment holds only what bounds the helper's thread and arena counts.
        let mut command = Command::new(&self.helper);
        command
            .env_clear()
            .env("RAYON_NUM_THREADS", "2")
            .env("MALLOC_ARENA_MAX", "2")
            .current_dir(workdir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .map_err(|e| ConvertError::Unavailable(e.to_string()))?;
        let guard = platform::contain(&child, &limits);
        if guard.is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ConvertError::Unavailable(
                "memory limits could not be applied".into(),
            ));
        }
        let outcome = self.exchange(&mut child, pdf, &request, &limits, control, run);
        let _ = child.kill();
        let _ = child.wait();
        drop(guard);
        Ok(outcome)
    }

    fn exchange(
        &self,
        child: &mut Child,
        pdf: &[u8],
        request: &Request,
        limits: &Limits,
        control: &Control<'_>,
        run: Run<'_>,
    ) -> (Collected, Option<ConvertError>) {
        let Run {
            base,
            on_page,
            interrupt,
            ..
        } = run;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return (
                Collected::default(),
                Some(ConvertError::Unavailable("no pipe to the converter".into())),
            );
        };
        let mut header = match serde_json::to_string(request) {
            Ok(header) => header,
            Err(e) => {
                return (
                    Collected::default(),
                    Some(ConvertError::Unavailable(e.to_string())),
                )
            }
        };
        let started = Instant::now();
        let mut deadline = started + Duration::from_secs(limits.wall_seconds);
        let (events, incoming) = mpsc::channel::<Event>();
        let mut collected = Collected::default();
        let mut verdict: Option<ConvertError> = None;
        std::thread::scope(|scope| {
            // Writing and reading run apart so a full pipe in either direction cannot deadlock.
            scope.spawn(move || {
                let _ = stdin
                    .write_all(header.as_bytes())
                    .and_then(|()| stdin.write_all(b"\n"))
                    .and_then(|()| stdin.write_all(pdf));
                // The header line holds the password.
                wipe(&mut header);
            });
            scope.spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Ok(event) = serde_json::from_str::<Event>(&line) {
                        if events.send(event).is_err() {
                            break;
                        }
                    }
                }
            });
            loop {
                let slice = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(100));
                if control.token.is_cancelled() {
                    verdict = Some(ConvertError::Cancelled);
                    let _ = child.kill();
                    break;
                }
                match incoming.recv_timeout(slice) {
                    Ok(event) => {
                        if limits.per_page_seconds > 0
                            && matches!(event, Event::Starting { .. } | Event::Page(_))
                        {
                            // Each page has its own allowance, counted from when it was announced
                            // (and again from when it arrived, for whatever comes next).
                            deadline =
                                Instant::now() + Duration::from_secs(limits.per_page_seconds);
                        }
                        if let Event::Page(page) = &event {
                            // Kept before anything else, so a cancel right after loses nothing.
                            on_page(page);
                        }
                        let is_page = matches!(event, Event::Page(_));
                        let is_starting = matches!(event, Event::Starting { .. });
                        // The page being recognized is done, or another is about to start.
                        let between_pages = matches!(event, Event::Starting { .. })
                            || matches!(&event, Event::Page(p) if collected.current == Some(p.page));
                        collected.accept(event);
                        if is_page {
                            if let Some(progress) = &control.progress {
                                progress(base + collected.pages.len() as u32);
                            }
                        }
                        if between_pages
                            && (control.token.stops_after_page() || (is_starting && interrupt()))
                        {
                            verdict = Some(ConvertError::Cancelled);
                            let _ = child.kill();
                            break;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if Instant::now() >= deadline {
                            verdict = Some(ConvertError::TimedOut);
                        } else if platform::over_limit(child, limits) {
                            verdict = Some(ConvertError::Crashed);
                        }
                        if verdict.is_some() {
                            let _ = child.kill();
                            break;
                        }
                    }
                }
            }
            let _ = child.kill();
        });
        (collected, verdict)
    }
}

/// Failures that would happen again on the same content, so automatic conversion does not
/// try it again unasked.
fn gives_up(error: &ConvertError) -> bool {
    matches!(
        error,
        ConvertError::Crashed | ConvertError::TimedOut | ConvertError::Unreadable
    )
}

/// Helper runs that stop on a page and are started again for the pages after it. The page
/// after that many is failed along with every page left.
const MAX_CRASHES: u32 = 3;

/// What one helper run is asked for beyond the request itself.
struct Run<'a> {
    fingerprint: bool,
    /// Pages already counted as done before this run's first page, for progress.
    base: u32,
    /// Called with each page as it arrives, before anything else is done with it.
    on_page: &'a mut dyn FnMut(&RenditionPage),
    /// Called each time the helper crashes or exceeds a limit on a page, the moment it does.
    on_stop: &'a mut dyn FnMut(),
    /// Asked as a page is about to be recognized; true stops the helper before it.
    interrupt: &'a dyn Fn() -> bool,
}

struct Plan {
    /// The Document as opened: counts, versions, protection and fingerprints.
    found: Rendition,
    /// The requested pages in order, without repeats.
    wanted: Vec<u32>,
    prints: Option<HashMap<u32, PageFingerprint>>,
    /// Stored pages that can be used as they are, by page number.
    have: HashMap<u32, RenditionPage>,
    missing: Vec<u32>,
    /// What the reader chose about recognizing every page, now or before.
    choice: Option<bool>,
    /// Every page of the Document is to be recognized.
    recognize_all: bool,
}

impl Plan {
    fn into_missing(self) -> Missing {
        Missing {
            page_count: self.found.page_count,
            pages: self.missing,
            document: self.found.document,
            password_protected: self.found.password_protected,
        }
    }
}

/// A page with nothing to show for it.
fn unconverted(page: u32, status: PageStatus) -> RenditionPage {
    RenditionPage {
        page,
        status,
        markdown: String::new(),
        source: None,
        confidence: None,
        forced: false,
    }
}

fn wanted_pages(pages: Option<&[u32]>, page_count: u32) -> Vec<u32> {
    match pages {
        None => (1..=page_count).collect(),
        Some(pages) => {
            let mut seen = std::collections::HashSet::new();
            pages.iter().copied().filter(|p| seen.insert(*p)).collect()
        }
    }
}

#[derive(Default)]
struct Collected {
    password_protected: bool,
    encrypted: bool,
    page_count: Option<u32>,
    converter: String,
    ocr: Option<OcrIdentity>,
    pages: Vec<RenditionPage>,
    /// The page the helper announced and has not yet delivered.
    current: Option<u32>,
    fingerprints: Option<(Option<String>, Vec<PageFingerprint>)>,
    refused: Option<(Refusal, Option<String>)>,
    done: bool,
}

impl Collected {
    fn accept(&mut self, event: Event) {
        match event {
            Event::Document {
                page_count,
                converter,
                ocr,
                password_protected,
                encrypted,
            } => {
                self.password_protected = password_protected;
                self.encrypted = encrypted;
                self.page_count = Some(page_count);
                self.converter = converter;
                self.ocr = ocr;
            }
            Event::Starting { page } => self.current = Some(page),
            Event::Page(page) => {
                if self.current == Some(page.page) {
                    self.current = None;
                }
                self.pages.push(page);
            }
            Event::Fingerprints { document, pages } => self.fingerprints = Some((document, pages)),
            Event::Refused { reason, detail } => self.refused = Some((reason, detail)),
            Event::Done => self.done = true,
        }
    }

    /// The helper's refusal as an error, or the collected pages when it reported `Done`.
    fn complete(self) -> Result<Collected, ConvertError> {
        if let Some((reason, detail)) = self.refused {
            return Err(match reason {
                Refusal::CopyProhibited => ConvertError::CopyProhibited,
                Refusal::PasswordRequired => ConvertError::PasswordRequired,
                Refusal::IncorrectPassword => ConvertError::IncorrectPassword,
                Refusal::Unreadable => ConvertError::Unreadable,
                Refusal::OcrUnavailable => ConvertError::Unavailable(
                    detail.unwrap_or_else(|| "text recognition is not available".into()),
                ),
            });
        }
        // Without the final marker the helper died mid-run, whatever pages arrived.
        if self.done && self.page_count.is_some() {
            Ok(self)
        } else {
            Err(ConvertError::Crashed)
        }
    }

    fn into_rendition(self, pages: Vec<RenditionPage>) -> Rendition {
        Rendition {
            page_count: self.page_count.unwrap_or_default(),
            converter: self.converter,
            ocr: self.ocr,
            password_protected: self.password_protected,
            encrypted: self.encrypted,
            stored_pages: 0,
            converted_pages: pages
                .iter()
                .filter(|p| p.status == PageStatus::Converted)
                .count() as u32,
            pages,
            document: self.fingerprints.as_ref().and_then(|(d, _)| d.clone()),
            fingerprints: self.fingerprints.map(|(_, pages)| pages),
        }
    }
}

/// Where an export will be written, decided from the path the save dialog returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
    path: PathBuf,
    replaces: bool,
}

impl Destination {
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// True when the reader confirmed replacing this exact existing file.
    pub fn replaces(&self) -> bool {
        self.replaces
    }
}

/// Turns the dialog's answer into a destination.
///
/// The dialog confirms replacing only the exact path it returns. A name typed without `.md`
/// gets the extension added afterwards, so if that name is already taken the reader never
/// agreed to replace it and the export is refused. A symbolic link the reader chose
/// resolves to its target, as Save As does for PDFs. An export never replaces a PDF, the
/// exported one or any other, however its name leads there.
pub fn markdown_destination(chosen: &Path) -> Result<Destination, String> {
    let name = chosen
        .file_name()
        .ok_or("Choose a file name for the Markdown export")?
        .to_owned();
    let confirmed = chosen
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
    let mut candidate = chosen.to_path_buf();
    if !confirmed {
        let mut named = name.clone();
        named.push(".md");
        candidate.set_file_name(named);
    }
    let shown = candidate
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    match candidate.symlink_metadata() {
        Ok(_) if !confirmed => Err(format!(
            "{shown} already exists. Choose a different name, or type the .md extension yourself to replace it."
        )),
        Ok(_) => {
            let resolved = candidate.canonicalize().map_err(|e| e.to_string())?;
            if !resolved.metadata().map_err(|e| e.to_string())?.is_file() {
                return Err(format!("{shown} is not a file that can be replaced."));
            }
            if is_pdf(&resolved) {
                let target = resolved.file_name().unwrap_or_default().to_string_lossy();
                let what = if candidate.is_symlink() {
                    format!("{shown} is a link to the PDF {target}")
                } else {
                    format!("{shown} is a PDF")
                };
                return Err(format!(
                    "{what}, which the export would replace. Choose a different name."
                ));
            }
            Ok(Destination {
                path: resolved,
                replaces: true,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let parent = candidate
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."))
                .canonicalize()
                .map_err(|e| e.to_string())?;
            Ok(Destination {
                path: parent.join(candidate.file_name().unwrap_or_default()),
                replaces: false,
            })
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Every Document Monight opens is named `.pdf`; one renamed since is known by its first bytes.
fn is_pdf(path: &Path) -> bool {
    const HEADER: &[u8] = b"%PDF-";
    let mut start = [0; HEADER.len()];
    crate::is_supported_extension(path)
        || std::fs::File::open(path)
            .and_then(|mut file| file.read_exact(&mut start))
            .is_ok_and(|()| start == HEADER)
}

/// Stages beside the destination, then publishes. A failure leaves no partial file. A new
/// file is published without clobbering, so one that appeared since the dialog is never
/// lost; a file the reader confirmed replacing is swapped whole and keeps its permissions.
fn write_atomic(
    destination: &Destination,
    bytes: &[u8],
    token: &CancelToken,
) -> Result<(), ConvertError> {
    let fail = |e: &dyn std::fmt::Display| ConvertError::Write(e.to_string());
    let path = destination.path();
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let existing = if destination.replaces() {
        match path.symlink_metadata() {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                return Err(fail(&"the destination is no longer a regular file"));
            }
            Ok(meta) if meta.permissions().readonly() => {
                return Err(fail(&"the file is read-only"));
            }
            // Replaced since the dialog: a conversion can take long.
            Ok(_) if is_pdf(path) => {
                return Err(fail(&"the destination is now a PDF"));
            }
            Ok(meta) => Some(meta.permissions()),
            // Gone since the dialog: create it, never replace something else.
            Err(_) => None,
        }
    } else {
        None
    };
    let mut builder = tempfile::Builder::new();
    builder.prefix(".monight-export-");
    // A new file gets what any new file would get: the staged file's default is 0600.
    #[cfg(unix)]
    if existing.is_none() {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o666));
    }
    let mut staged = builder.tempfile_in(parent).map_err(|e| fail(&e))?;
    staged.write_all(bytes).map_err(|e| fail(&e))?;
    if let Some(permissions) = existing.clone() {
        staged
            .as_file()
            .set_permissions(permissions)
            .map_err(|e| fail(&e))?;
    }
    staged.as_file().sync_all().map_err(|e| fail(&e))?;
    // The last moment a cancel can win; after this the file is published whole.
    // On error or cancel the staged file is removed when `staged` drops.
    if !token.commit() {
        return Err(ConvertError::Cancelled);
    }
    if existing.is_some() {
        staged.persist(path).map_err(|e| fail(&e.error))?;
    } else {
        staged.persist_noclobber(path).map_err(|e| fail(&e.error))?;
    }
    #[cfg(unix)]
    if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[cfg(unix)]
mod platform {
    use super::*;
    pub struct Guard;
    /// Unix limits are applied by the helper itself at start-up (`setrlimit`).
    pub fn contain(_child: &Child, _limits: &Limits) -> Result<Guard, ()> {
        Ok(Guard)
    }
    /// macOS does not enforce `RLIMIT_DATA`, so the app samples the helper's footprint.
    pub fn over_limit(child: &Child, limits: &Limits) -> bool {
        #[cfg(target_os = "macos")]
        {
            let pid = child.id() as i32;
            // SAFETY: proc_pidinfo fills at most `size` bytes of a zeroed plain struct.
            let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of::<libc::proc_taskinfo>() as i32;
            let written = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTASKINFO,
                    0,
                    (&mut info as *mut libc::proc_taskinfo).cast(),
                    size,
                )
            };
            return written == size && info.pti_resident_size > limits.memory_bytes;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (child, limits);
            false
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_PROCESS_MEMORY,
        JOB_OBJECT_LIMIT_PROCESS_TIME,
    };

    pub struct Guard(HANDLE);
    impl Drop for Guard {
        fn drop(&mut self) {
            // SAFETY: the handle came from CreateJobObjectW and is closed once.
            // KILL_ON_JOB_CLOSE ends the helper if it is still running.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Puts the helper in a Job Object with a commit limit and a CPU limit. The helper is
    /// blocked reading stdin, which the app has not written to yet, so it cannot allocate
    /// before the limit applies.
    pub fn contain(child: &Child, limits: &Limits) -> Result<Guard, ()> {
        // SAFETY: plain Win32 calls with a zeroed, fully initialised info struct.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(());
            }
            let guard = Guard(job);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            // With a per-page allowance the app's own per-page deadline is the CPU backstop: a
            // fixed per-process figure would end a long Document.
            info.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if limits.per_page_cpu_seconds == 0 {
                info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PROCESS_TIME;
            }
            info.BasicLimitInformation.PerProcessUserTimeLimit =
                (limits.cpu_seconds as i64).saturating_mul(10_000_000);
            info.ProcessMemoryLimit = limits.memory_bytes as usize;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set == 0 || AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) == 0 {
                return Err(());
            }
            Ok(guard)
        }
    }

    pub fn over_limit(_child: &Child, _limits: &Limits) -> bool {
        false
    }
}
