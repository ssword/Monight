//! Converter helper: reads one PDF from stdin and writes a Markdown Rendition page by
//! page as JSON lines on stdout. It runs in its own process because pdf-inspector can
//! abort on malformed input, which cannot be caught in-process (ADR 0007).
//!
//! Everything arrives on stdin: no path, password or document content is ever on the
//! command line. Output is only protocol events; diagnostics are not written.

#[path = "../ocr_lines.rs"]
mod ocr_lines;
#[allow(dead_code)]
#[path = "../ocr_runtime.rs"]
mod ocr_runtime;
#[path = "../page_fingerprint.rs"]
mod page_fingerprint;
#[allow(dead_code)]
#[path = "../markdown_protocol.rs"]
mod protocol;
#[path = "../scanned_page.rs"]
mod scanned_page;

use protocol::{
    wipe, Event, Mode, OcrIdentity, PageFingerprint, PageSource, PageStatus, Refusal,
    RenditionPage, Request, CONVERTER, PROTOCOL_VERSION,
};
use std::io::{BufRead, Read, Write};

/// Extraction runs on a thread with an explicit stack: the Windows main thread has 1 MiB.
const WORKER_STACK_BYTES: usize = 16 * 1024 * 1024;

fn main() {
    std::process::exit(match run() {
        Ok(()) => 0,
        Err(code) => code,
    });
}

fn emit(event: &Event) {
    let mut out = std::io::stdout().lock();
    let line = serde_json::to_string(event).expect("events serialize");
    if out.write_all(line.as_bytes()).is_err()
        || out.write_all(b"\n").is_err()
        || out.flush().is_err()
    {
        std::process::exit(3);
    }
}

fn run() -> Result<(), i32> {
    let mut stdin = std::io::stdin().lock();
    let mut header = String::new();
    // A header line can't be longer than a few hundred bytes; refuse anything absurd.
    let mut limited = (&mut stdin).take(64 * 1024);
    limited.read_line(&mut header).map_err(|_| 2)?;
    let parsed = serde_json::from_str(header.trim());
    // The header line holds the password; do not keep it around.
    wipe(&mut header);
    let request: Request = parsed.map_err(|_| 2)?;
    if request.version != PROTOCOL_VERSION {
        return Err(2);
    }
    // First, while there is one thread: those started later, the engine's included, inherit it.
    if request.background {
        sandbox::lower_priority();
    }
    sandbox::apply(&request.limits);
    #[cfg(debug_assertions)]
    if let Some(hook) = &request.test_hook {
        for part in hook.split(';') {
            test_hooks::run(part);
        }
    }
    let mut pdf = Vec::new();
    stdin
        .take(request.pdf_length)
        .read_to_end(&mut pdf)
        .map_err(|_| 2)?;
    if pdf.len() as u64 != request.pdf_length {
        return Err(2);
    }
    let worker = std::thread::Builder::new()
        .stack_size(WORKER_STACK_BYTES)
        .spawn(move || convert(&request, &pdf))
        .map_err(|_| 2)?;
    // A panic inside pdf-inspector is a failed conversion, reported by exit status.
    worker.join().map_err(|_| 4)?;
    Ok(())
}

/// Bumped whenever a change to how recognized pages are rendered, laid out in lines or
/// escaped would alter a page's text, so stored Recognized Text is converted again.
const OCR_HANDLING: u32 = 2;

fn converter_name() -> String {
    #[cfg(debug_assertions)]
    if let Some(name) = test_hooks::converter() {
        return name;
    }
    CONVERTER.to_string()
}

fn ocr_identity() -> Option<OcrIdentity> {
    #[cfg(debug_assertions)]
    let handling = test_hooks::handling().unwrap_or(OCR_HANDLING);
    #[cfg(not(debug_assertions))]
    let handling = OCR_HANDLING;
    Some(OcrIdentity {
        model: ocr::model_name(),
        handling,
    })
}

fn convert(request: &Request, pdf: &[u8]) {
    let opened = inspect(
        pdf,
        request.password.as_ref().map(|p| p.expose()),
        // Inspecting never converts, so it never makes the decrypted copy.
        request.mode != Mode::Inspect,
        request.mode == Mode::Inspect && request.fingerprint,
        (request.mode != Mode::Inspect).then_some(request.pages.as_deref()),
    );
    let opened = match opened {
        Ok(opened) => opened,
        Err(reason) => {
            emit(&Event::Refused {
                reason,
                detail: None,
            });
            return;
        }
    };
    emit(&Event::Document {
        page_count: opened.page_count,
        converter: converter_name(),
        ocr: match request.mode {
            Mode::TextLayer => None,
            // A fingerprint request is how stored pages are matched, and they depend on this.
            Mode::Inspect if !request.fingerprint => None,
            Mode::Inspect | Mode::Auto | Mode::RecognizeAll => ocr_identity(),
        },
        password_protected: opened.password_protected,
        encrypted: opened.encrypted,
    });
    if request.mode == Mode::Inspect {
        if let Some((document, pages)) = opened.fingerprints {
            emit(&Event::Fingerprints { document, pages });
        }
        emit(&Event::Done);
        return;
    }
    // pdf-inspector takes no password, so a PDF that needed one is converted from a
    // decrypted copy held in memory only.
    let decrypted = opened.plaintext;
    let pdf = decrypted.as_deref().unwrap_or(pdf);
    let zero_based: Option<Vec<u32>> = request
        .pages
        .as_ref()
        .map(|pages| pages.iter().filter(|p| **p >= 1).map(|p| p - 1).collect());
    let result = pdf_inspector::extract_pages_markdown_mem(pdf, zero_based.as_deref());
    let Ok(result) = result else {
        emit(&Event::Refused {
            reason: Refusal::Unreadable,
            detail: None,
        });
        return;
    };
    // What the form fields add to each page that has filled-in ones.
    let fields = field_markdown(opened.fields_only.as_ref());
    // The engine loads when the first page that needs it comes up, never before.
    let mut recognizer = ocr::Recognizer::default();
    for page in result.pages {
        let number = page.page + 1;
        // A scan that looks like a text page only because of what was typed into its fields.
        let needs_ocr = page.needs_ocr || opened.scans.contains(&number);
        let recognize = match request.mode {
            Mode::TextLayer | Mode::Inspect => false,
            Mode::Auto => needs_ocr,
            Mode::RecognizeAll => true,
        };
        let rendition = if recognize {
            // Named before the work, so a crash or a stall can be pinned to this page.
            emit(&Event::Starting { page: number });
            sandbox::page_started(&request.limits);
            #[cfg(debug_assertions)]
            if let Some(hook) = &request.test_hook {
                test_hooks::at_page(hook, number);
            }
            match recognizer.recognize(pdf, number, opened.page_sizes.get(&number).copied()) {
                Ok(recognized) => RenditionPage {
                    forced: request.mode == Mode::RecognizeAll && !needs_ocr,
                    // Pages are rendered without their form fields.
                    markdown: with_fields(recognized.markdown, fields.get(&number)),
                    ..recognized
                },
                Err(ocr::Failure::Unavailable(detail)) => {
                    emit(&Event::Refused {
                        reason: Refusal::OcrUnavailable,
                        detail: Some(detail),
                    });
                    return;
                }
                Err(ocr::Failure::Page) => RenditionPage {
                    page: number,
                    status: PageStatus::Failed,
                    markdown: String::new(),
                    source: None,
                    confidence: None,
                    forced: false,
                },
            }
        } else {
            text_layer_page(pdf_inspector::PageMarkdown { needs_ocr, ..page })
        };
        emit(&Event::Page(rendition));
    }
    emit(&Event::Done);
}

fn text_layer_page(page: pdf_inspector::PageMarkdown) -> RenditionPage {
    let number = page.page + 1;
    if page.needs_ocr {
        // Text-layer-only mode: the page is marked not converted.
        return RenditionPage {
            page: number,
            status: PageStatus::NotConverted,
            markdown: String::new(),
            source: None,
            confidence: None,
            forced: false,
        };
    }
    RenditionPage {
        page: number,
        status: PageStatus::Converted,
        markdown: page.markdown.trim_end().to_string(),
        source: Some(PageSource::TextLayer),
        confidence: None,
        forced: false,
    }
}

/// The Markdown of each page's filled-in form fields, as pdf-inspector writes it on a text
/// page: it reads a copy of the Document whose pages draw nothing but their fields.
fn field_markdown(
    fields_only: Option<&(Vec<u8>, Vec<u32>)>,
) -> std::collections::HashMap<u32, String> {
    fields_only
        .and_then(|(copy, pages)| pdf_inspector::extract_pages_markdown_mem(copy, Some(pages)).ok())
        .map(|found| {
            found
                .pages
                .into_iter()
                .map(|page| (page.page + 1, page.markdown.trim().to_string()))
                .filter(|(_, markdown)| !markdown.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn with_fields(recognized: String, fields: Option<&String>) -> String {
    match fields {
        Some(fields) if recognized.is_empty() => fields.clone(),
        Some(fields) => format!("{recognized}\n\n{fields}"),
        None => recognized,
    }
}

struct Opened {
    page_count: u32,
    password_protected: bool,
    encrypted: bool,
    /// Each page's width and height in points, to choose a render resolution.
    page_sizes: std::collections::BTreeMap<u32, (f64, f64)>,
    /// The PDF without encryption, when it needed a password. Never written anywhere.
    plaintext: Option<Vec<u8>>,
    /// Pages with filled-in fields that are pictures with no text of their own.
    scans: std::collections::BTreeSet<u32>,
    /// A copy whose pages with filled-in fields draw nothing else, and those pages counted
    /// from 0.
    fields_only: Option<(Vec<u8>, Vec<u32>)>,
    /// The Document's identity and each page's fingerprint, when asked for.
    fingerprints: Option<(Option<String>, Vec<PageFingerprint>)>,
}

/// Opens the PDF just far enough to refuse protected files and count pages.
/// pdf-inspector does not look at the copy permission, so the helper does.
fn inspect(
    pdf: &[u8],
    password: Option<&str>,
    decrypt: bool,
    fingerprint: bool,
    // The pages about to be converted (`Some(None)`: all), when any are.
    converting: Option<Option<&[u32]>>,
) -> Result<Opened, Refusal> {
    use lopdf_helper::{Document, Error, Permissions};
    // Owner-only protection opens with the empty user password, like a reader would.
    let (document, password_protected) = match Document::load_mem_with_password(pdf, "") {
        Ok(document) => (document, false),
        Err(Error::InvalidPassword) => {
            let Some(password) = password.filter(|p| !p.is_empty()) else {
                return Err(Refusal::PasswordRequired);
            };
            match Document::load_mem_with_password(pdf, password) {
                Ok(document) => (document, true),
                Err(Error::InvalidPassword) => return Err(Refusal::IncorrectPassword),
                Err(_) => return Err(Refusal::Unreadable),
            }
        }
        Err(_) => return Err(Refusal::Unreadable),
    };
    let mut document = document;
    let encrypted = document.encryption_state.is_some() || document.trailer.has(b"Encrypt");
    if let Some(state) = document.encryption_state.as_ref() {
        // The accessibility bit is deliberately not honoured: the spec says "prohibits copying".
        if !state.permissions().contains(Permissions::COPYABLE) {
            return Err(Refusal::CopyProhibited);
        }
    }
    let pages = document.get_pages();
    let page_count = pages.len() as u32;
    let page_sizes = pages
        .iter()
        .filter_map(|(number, id)| Some((*number, page_points(&document, *id)?)))
        .collect();
    let fingerprints = fingerprint.then(|| {
        let found = page_fingerprint::fingerprint(&document);
        let pages = found
            .pages
            .into_iter()
            .map(|digest| PageFingerprint {
                page: digest.page,
                content: digest.content,
                rotation: digest.rotation,
                form: digest.form,
            })
            .collect();
        (found.document, pages)
    });
    let plaintext = if password_protected && decrypt {
        document.trailer.remove(b"Encrypt");
        document.encryption_state = None;
        let mut bytes = Vec::new();
        document
            .save_to(&mut bytes)
            .map_err(|_| Refusal::Unreadable)?;
        Some(bytes)
    } else {
        None
    };
    let (scans, fields_only) = converting
        .map(|wanted| filled_pages(&document, wanted, &page_sizes))
        .unwrap_or_default();
    Ok(Opened {
        page_count,
        password_protected,
        encrypted,
        page_sizes,
        plaintext,
        scans,
        fields_only,
        fingerprints,
    })
}

/// Of the pages being converted, those with filled-in fields: which are scans, and the copy
/// to read their field values from.
#[allow(clippy::type_complexity)]
fn filled_pages(
    document: &lopdf_helper::Document,
    wanted: Option<&[u32]>,
    page_sizes: &std::collections::BTreeMap<u32, (f64, f64)>,
) -> (std::collections::BTreeSet<u32>, Option<(Vec<u8>, Vec<u32>)>) {
    let pages = document.get_pages();
    let mut filled: Vec<u32> = page_fingerprint::form_values(document, &pages)
        .unwrap_or_default()
        .into_keys()
        .filter(|page| wanted.is_none_or(|wanted| wanted.contains(page)))
        .collect();
    filled.sort_unstable();
    if filled.is_empty() {
        return Default::default();
    }
    let scans = filled
        .iter()
        .copied()
        .filter(|number| {
            let (Some(page), Some((width, height))) = (pages.get(number), page_sizes.get(number))
            else {
                return false;
            };
            scanned_page::is_picture_without_text(document, *page, width * height)
        })
        .collect();
    let mut copy = document.clone();
    copy.trailer.remove(b"Encrypt");
    copy.encryption_state = None;
    // Every page, so that reading the copy costs little however long the Document is.
    for page in pages.values() {
        if let Ok(page) = copy.get_dictionary_mut(*page) {
            page.remove(b"Contents");
            // A scan's picture left in the resources would have the page routed to OCR,
            // and the values with it blanked.
            page.set("Resources", lopdf_helper::Dictionary::new());
        }
    }
    let mut bytes = Vec::new();
    let fields_only = copy
        .save_to(&mut bytes)
        .is_ok()
        .then(|| (bytes, filled.iter().map(|page| page - 1).collect()));
    (scans, fields_only)
}

/// A page's width and height in points: its CropBox, else its MediaBox, either of them
/// inherited from the page tree. Only used to choose a render resolution, so a missing or odd
/// box simply means the default.
fn page_points(
    document: &lopdf_helper::Document,
    page: lopdf_helper::ObjectId,
) -> Option<(f64, f64)> {
    let mut current = page;
    for _ in 0..32 {
        let node = document.get_dictionary(current).ok()?;
        for key in [&b"CropBox"[..], &b"MediaBox"[..]] {
            let Ok(entry) = node.get(key) else { continue };
            let Ok((_, entry)) = document.dereference(entry) else {
                continue;
            };
            let Ok(corners) = entry.as_array() else {
                continue;
            };
            let numbers: Vec<f64> = corners
                .iter()
                .filter_map(|n| document.dereference(n).ok()?.1.as_float().ok())
                .map(f64::from)
                .collect();
            if let [x0, y0, x1, y1] = numbers[..] {
                let (width, height) = ((x1 - x0).abs(), (y1 - y0).abs());
                if width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite() {
                    return Some((width, height));
                }
            }
        }
        current = node.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

/// Recognition: PDFium renders a page without Annotations, the engine reads it, and the lines
/// are built from the spans' boxes. The engine files come from the app's own resources and
/// are only checked, never fetched. pdf-inspector's `ocr` feature does compile its model
/// downloader (and an HTTP client) into this binary, because the crate cannot build without
/// it; the code is present but never called: only `ModelStore::resolve` is used, and the
/// download policy is set to Offline.
mod ocr {
    use super::ocr_lines::{page_markdown, Span};
    use super::ocr_runtime;
    use super::protocol::{PageSource, PageStatus, RenditionPage};
    use pdf_inspector::vision::{
        ModelDownloadPolicy, ModelStore, OarOcrEngine, OcrEngine, OcrMode, OcrOptions, OcrPage,
        PageTransform, PdfiumRenderer, RenderOptions, RenderedPage, PP_OCR_V6_SMALL,
    };

    /// Pages are rendered at 200 dpi: 150 lost a line of small print in the quality trial.
    const RENDER_DPI: f32 = 200.0;
    /// A bitmap never holds more pixels than this: a page with a large page box (a scan stored at
    /// one pixel per point) is rendered at a lower resolution instead of failing, and the engine
    /// and the machine are not asked for gigabytes. Chosen by measuring real scans: 2 million pixels is 141 dpi on a 579 x 923 pt page and 200
    /// dpi up to 400 x 720 pt, so small print on ordinary pages is read at full resolution.
    const PIXEL_BUDGET: u64 = 2_000_000;
    /// Below this the page is unreadable whatever its size; a smaller bitmap is not tried.
    const MINIMUM_DPI: f32 = 20.0;
    /// A page whose box is unknown is taken to be US Letter.
    const LETTER_POINTS: (f64, f64) = (612.0, 792.0);

    #[cfg(debug_assertions)]
    pub static BUDGET_OVERRIDE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn pixel_budget() -> u64 {
        #[cfg(debug_assertions)]
        {
            let overridden = BUDGET_OVERRIDE.load(std::sync::atomic::Ordering::SeqCst);
            if overridden > 0 {
                return overridden;
            }
        }
        PIXEL_BUDGET
    }

    /// 200 dpi, lowered so the page's bitmap stays within the pixel budget.
    pub fn render_dpi(points: Option<(f64, f64)>) -> f32 {
        render_dpi_for(points, pixel_budget())
    }

    fn render_dpi_for(points: Option<(f64, f64)>, budget: u64) -> f32 {
        let (width, height) = points.unwrap_or(LETTER_POINTS);
        let square_inches = width * height / (72.0 * 72.0);
        let affordable = (budget as f64 / square_inches).sqrt() as f32;
        affordable.clamp(MINIMUM_DPI, RENDER_DPI)
    }

    use super::protocol::LOW_CONFIDENCE as CUTOFF;
    /// Another orientation replaces the first reading only when it reads at least this many times
    /// as much confident text.
    const ORIENTATION_GAIN: f32 = 1.25;
    /// A page whose typical line is shorter than this (in points) and that was read with less
    /// than `SMALL_PRINT_SURE` confidence is read again at a higher resolution. Ordinary print
    /// (a line of 14 to 17 points) and print the engine reads surely are never read twice.
    /// Measured on A4 pages at 144 dpi: 3.6 pt print scored 0.913 and lost its first line;
    /// 4.3 pt and larger scored 0.965 or more and lost nothing.
    const SMALL_PRINT_POINTS: f32 = 11.0;
    const SMALL_PRINT_SURE: f32 = 0.95;
    /// The higher resolution replaces the first reading only when it reads this many times as much.
    const CLOSER_LOOK_GAIN: f32 = 1.03;
    /// Pixels for the second, closer reading of a page.
    const CLOSER_PIXEL_BUDGET: u64 = 3_000_000;

    fn closer_budget() -> u64 {
        #[cfg(debug_assertions)]
        {
            let overridden = CLOSER_OVERRIDE.load(std::sync::atomic::Ordering::SeqCst);
            if overridden > 0 {
                return overridden;
            }
        }
        CLOSER_PIXEL_BUDGET
    }

    #[cfg(debug_assertions)]
    pub static CLOSER_OVERRIDE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    /// Below this mean confidence a page holds no text, only noise from a blank page or a
    /// picture (the trial measured 0.13). It is not a failed page and not a doubtful one.
    const NO_TEXT_BELOW: f32 = 0.3;
    /// A picture can make the engine read a stray character or two with middling confidence.
    /// A sure page number alone still counts as text.
    const STRAY_MARK_CHARACTERS: usize = 3;
    const STRAY_MARK_BELOW: f32 = 0.6;

    #[cfg(debug_assertions)]
    pub static WITHOUT_RUNTIME: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    pub fn model_name() -> String {
        format!("{} {}", PP_OCR_V6_SMALL.id, PP_OCR_V6_SMALL.revision)
    }

    pub enum Failure {
        /// The engine files are missing or damaged: the installation is broken.
        Unavailable(String),
        /// This page could not be rendered or read; the others may be fine.
        Page,
    }

    struct Loaded {
        renderer: PdfiumRenderer,
        engine: OarOcrEngine,
        options: OcrOptions,
    }

    #[derive(Default)]
    pub struct Recognizer {
        loaded: Option<Loaded>,
    }

    impl Recognizer {
        fn load() -> Result<Loaded, String> {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            // Debug builds only: ignore this checkout's folders (see `test_hooks`).
            #[cfg(debug_assertions)]
            let files = if WITHOUT_RUNTIME.load(std::sync::atomic::Ordering::SeqCst) {
                ocr_runtime::locate_installed(&exe)?
            } else {
                ocr_runtime::locate(&exe)?
            };
            #[cfg(not(debug_assertions))]
            let files = ocr_runtime::locate(&exe)?;
            // The engine reads the ONNX Runtime location from this variable. It is set to the
            // bundled copy here, so nothing inherited can point it elsewhere.
            std::env::set_var("ORT_DYLIB_PATH", &files.onnx);
            let store = ModelStore::new(&files.models).override_root(&files.models);
            let models = store.resolve(&PP_OCR_V6_SMALL).map_err(|e| {
                format!(
                    "the text recognition models are damaged ({e}); {}",
                    if cfg!(debug_assertions) {
                        format!(
                            "delete src-tauri/ocr-runtime and run `{}`",
                            ocr_runtime::FETCH_COMMAND
                        )
                    } else {
                        "reinstall Monight".to_string()
                    }
                )
            })?;
            let renderer = PdfiumRenderer::load_from_path(&files.pdfium)
                .map_err(|e| format!("PDFium could not be loaded: {e}"))?;
            let engine = OarOcrEngine::from_models(&models)
                .map_err(|e| format!("the text recognition engine could not start: {e}"))?;
            let options = OcrOptions::new()
                .mode(OcrMode::Force)
                .model_directory(&files.models)
                .model_downloads(ModelDownloadPolicy::Offline);
            Ok(Loaded {
                renderer,
                engine,
                options,
            })
        }

        pub fn recognize(
            &mut self,
            pdf: &[u8],
            page: u32,
            points: Option<(f64, f64)>,
        ) -> Result<RenditionPage, Failure> {
            if self.loaded.is_none() {
                self.loaded = Some(Self::load().map_err(Failure::Unavailable)?);
            }
            let loaded = self.loaded.as_ref().expect("loaded above");
            let dpi = render_dpi(points);
            let (rendered, mut best) = read_page(loaded, pdf, page, dpi)?;
            let mut turned_by = 0;
            // A page with text below the cutoff is tried in the other three orientations.
            // A blank page or a picture has no confidence, so it is never retried.
            // The engine reads text turned one way (90 degrees) with high confidence, but its
            // lines come out sideways and a row's cells part. Such a page is turned upright too.
            if best.is_doubtful() || best.sideways {
                for quarter in [1, 3, 2] {
                    let turned = turn(&rendered, quarter).ok_or(Failure::Page)?;
                    let candidate = read(loaded, &turned)?;
                    if candidate.beats(&best) || candidate.uprights(&best) {
                        best = candidate;
                        turned_by = quarter;
                    }
                    if !best.is_doubtful() && !best.sideways {
                        break;
                    }
                }
            }
            if best.wants_a_closer_look() && dpi < RENDER_DPI {
                let closer = render_dpi_for(points, closer_budget());
                if closer > dpi + 1.0 {
                    if let Ok((rendered, _)) = render_only(loaded, pdf, page, closer) {
                        let rendered = if turned_by == 0 {
                            Some(rendered)
                        } else {
                            turn(&rendered, turned_by)
                        };
                        if let Some(closer) = rendered.and_then(|r| read(loaded, &r).ok()) {
                            if closer.beats_by(&best, CLOSER_LOOK_GAIN) {
                                best = closer;
                            }
                        }
                    }
                }
            }
            Ok(best.into_page(page))
        }
    }

    /// What the engine read on one rendering of a page.
    struct Reading {
        spans: Vec<Span>,
        /// Mean confidence, `None` when the page holds no text (see `NO_TEXT_BELOW`).
        confidence: Option<f32>,
        /// Characters read, each weighted by the confidence of its line. Mean confidence alone
        /// cannot compare two readings of one page: a wrong orientation can read a few
        /// characters surely, or many badly. The weighted count rewards reading more of the page
        /// and is small for noise, so a page with little text still chooses its true orientation.
        weight: f32,
        /// Height of the typical line, in points.
        line_height: f32,
        /// Most of the text runs in vertical lines.
        sideways: bool,
    }

    impl Reading {
        fn is_doubtful(&self) -> bool {
            self.confidence.is_some_and(|c| c < CUTOFF)
        }

        fn has_text(&self) -> bool {
            self.confidence.is_some()
        }

        /// Another orientation wins only by reading clearly more of the page, no less surely.
        fn beats(&self, other: &Reading) -> bool {
            self.beats_by(other, ORIENTATION_GAIN)
        }

        /// A sideways reading is replaced by an upright one that reads as much text as surely.
        /// Text that really is vertical turns into noise when turned, so it is kept.
        fn uprights(&self, sideways: &Reading) -> bool {
            sideways.sideways
                && !self.sideways
                && match (self.confidence, sideways.confidence) {
                    (Some(mine), Some(theirs)) => {
                        mine >= theirs - 0.02 && self.weight >= sideways.weight * 0.9
                    }
                    _ => false,
                }
        }

        fn beats_by(&self, other: &Reading, gain: f32) -> bool {
            match (self.confidence, other.confidence) {
                (Some(mine), Some(theirs)) => mine >= theirs && self.weight > other.weight * gain,
                (Some(_), None) => true,
                _ => false,
            }
        }

        fn wants_a_closer_look(&self) -> bool {
            self.has_text()
                && (self.is_doubtful()
                    || (self.line_height < SMALL_PRINT_POINTS
                        && self.confidence.is_some_and(|c| c < SMALL_PRINT_SURE)))
        }

        fn into_page(self, page: u32) -> RenditionPage {
            let has_text = self.has_text();
            RenditionPage {
                page,
                status: PageStatus::Converted,
                markdown: if has_text {
                    page_markdown(&self.spans)
                } else {
                    String::new()
                },
                source: Some(PageSource::RecognizedText),
                confidence: if has_text { self.confidence } else { None },
                forced: false,
            }
        }
    }

    fn render_only(
        loaded: &Loaded,
        pdf: &[u8],
        page: u32,
        dpi: f32,
    ) -> Result<(RenderedPage, ()), Failure> {
        // Annotations are the reader's notes or someone else's, not the Document's text.
        let render = RenderOptions::new()
            .dpi(dpi)
            .annotations(false)
            .form_fields(false)
            // Rounding can add a row and a column to the budgeted bitmap.
            .max_output_bytes_per_page(pixel_budget().max(closer_budget()) * 3 + 4 * 1024 * 1024);
        let mut pages = loaded
            .renderer
            .render_pages(pdf, &[page], None, &render)
            .map_err(|_| Failure::Page)?;
        match pages.pop() {
            Some(rendered) if pages.is_empty() => Ok((rendered, ())),
            _ => Err(Failure::Page),
        }
    }

    fn read_page(
        loaded: &Loaded,
        pdf: &[u8],
        page: u32,
        dpi: f32,
    ) -> Result<(RenderedPage, Reading), Failure> {
        let (rendered, ()) = render_only(loaded, pdf, page, dpi)?;
        let reading = read(loaded, &rendered)?;
        Ok((rendered, reading))
    }

    fn read(loaded: &Loaded, rendered: &RenderedPage) -> Result<Reading, Failure> {
        let mut pages = loaded
            .engine
            .recognize(std::slice::from_ref(rendered), &loaded.options)
            .map_err(|_| Failure::Page)?;
        let recognized: OcrPage = pages.pop().ok_or(Failure::Page)?;
        let points_per_pixel = 72.0 / dpi_of(rendered);
        let spans: Vec<Span> = recognized
            .spans
            .iter()
            .map(|span| Span {
                text: span.text.clone(),
                corners: span.polygon.points.map(|p| (p.x, p.y)),
            })
            .collect();
        let characters: usize = spans.iter().map(|s| s.text.trim().chars().count()).sum();
        let confidence = recognized.mean_confidence.filter(|c| {
            *c >= NO_TEXT_BELOW && (characters > STRAY_MARK_CHARACTERS || *c >= STRAY_MARK_BELOW)
        });
        let confidence = confidence.filter(|_| characters > 0);
        let weight = recognized
            .spans
            .iter()
            .map(|s| s.text.trim().chars().count() as f32 * s.confidence)
            .sum();
        let mut heights: Vec<f32> = recognized
            .spans
            .iter()
            .map(|s| line_thickness(&s.polygon.points) * points_per_pixel)
            .collect();
        heights.sort_by(f32::total_cmp);
        let line_height = heights.get(heights.len() / 2).copied().unwrap_or(f32::MAX);
        let vertical: usize = recognized
            .spans
            .iter()
            .filter(|s| is_vertical(&s.polygon.points))
            .map(|s| s.text.trim().chars().count())
            .sum();
        Ok(Reading {
            spans,
            confidence,
            weight,
            line_height,
            sideways: confidence.is_some() && characters > 0 && vertical * 10 > characters * 6,
        })
    }

    fn is_vertical(corners: &[pdf_inspector::vision::ImagePoint; 4]) -> bool {
        let side = |a: usize, b: usize| {
            ((corners[a].x - corners[b].x).powi(2) + (corners[a].y - corners[b].y).powi(2)).sqrt()
        };
        side(1, 2) > side(0, 1) * 1.5
    }

    /// The shorter side of a line's box: its height whichever way the line runs.
    fn line_thickness(corners: &[pdf_inspector::vision::ImagePoint; 4]) -> f32 {
        let side = |a: usize, b: usize| {
            ((corners[a].x - corners[b].x).powi(2) + (corners[a].y - corners[b].y).powi(2)).sqrt()
        };
        side(0, 1).min(side(1, 2))
    }

    /// The resolution a rendered page was made at, from its size in points and in pixels.
    fn dpi_of(rendered: &RenderedPage) -> f32 {
        rendered.width() as f32 * 72.0 / rendered.page_width().max(1.0)
    }

    /// The page turned clockwise by `quarter` quarter turns, as the engine sees an upright page.
    fn turn(rendered: &RenderedPage, quarter: u32) -> Option<RenderedPage> {
        let (width, height) = (rendered.width() as usize, rendered.height() as usize);
        let bytes = rendered.format().bytes_per_pixel();
        let (new_width, new_height) = if quarter % 2 == 1 {
            (height, width)
        } else {
            (width, height)
        };
        let mut pixels = vec![0u8; new_width * new_height * bytes];
        for y in 0..height {
            for x in 0..width {
                let (nx, ny) = match quarter {
                    1 => (height - 1 - y, x),
                    2 => (width - 1 - x, height - 1 - y),
                    _ => (y, width - 1 - x),
                };
                let from = y * rendered.stride() + x * bytes;
                let to = (ny * new_width + nx) * bytes;
                pixels[to..to + bytes].copy_from_slice(&rendered.pixels()[from..from + bytes]);
            }
        }
        let (page_width, page_height) = if quarter % 2 == 1 {
            (rendered.page_height(), rendered.page_width())
        } else {
            (rendered.page_width(), rendered.page_height())
        };
        let transform = PageTransform::from_corners(
            new_width as u32,
            new_height as u32,
            (0.0, f64::from(page_height)),
            (f64::from(page_width), f64::from(page_height)),
            (0.0, 0.0),
        )?;
        RenderedPage::new(
            rendered.page(),
            page_width,
            page_height,
            new_width as u32,
            new_height as u32,
            new_width * bytes,
            rendered.format(),
            pixels,
            transform,
        )
        .ok()
    }
}

mod sandbox {
    use super::protocol::Limits;

    /// Limits the helper puts on itself before it reads the hostile PDF. On Windows the
    /// app assigns a Job Object before sending anything; on macOS it also samples the
    /// helper's footprint, because `RLIMIT_DATA` is not enforced there.
    pub fn apply(limits: &Limits) {
        #[cfg(unix)]
        unix(limits);
        #[cfg(windows)]
        windows();
        let _ = limits;
    }

    /// Puts the whole process behind everything else the reader is running, for work nobody
    /// asked for. Best effort: a system that refuses leaves the run at normal priority.
    ///
    /// macOS's background state covers CPU, disk and memory, and keeps the process on the
    /// efficiency cores.
    #[cfg(target_os = "macos")]
    pub fn lower_priority() {
        // SAFETY: setpriority takes three integers; 0 is this process.
        unsafe { libc::setpriority(libc::PRIO_DARWIN_PROCESS, 0, libc::PRIO_DARWIN_BG) };
    }

    /// The lowest CPU niceness, and on Linux the idle I/O class. Linux has no memory priority
    /// for a process.
    #[cfg(all(unix, not(target_os = "macos")))]
    pub fn lower_priority() {
        // SAFETY: as above.
        unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 19) };
        #[cfg(target_os = "linux")]
        {
            const IOPRIO_WHO_PROCESS: libc::c_int = 1;
            const IOPRIO_CLASS_IDLE: libc::c_int = 3 << 13;
            // SAFETY: ioprio_set takes three integers and has no libc wrapper.
            unsafe {
                libc::syscall(
                    libc::SYS_ioprio_set,
                    IOPRIO_WHO_PROCESS,
                    0,
                    IOPRIO_CLASS_IDLE,
                )
            };
        }
    }

    /// Below-normal CPU priority and low memory priority. Not Windows's "background mode",
    /// which would lower disk priority too but also holds the process to a working set of a
    /// few tens of megabytes, far under what recognition needs.
    #[cfg(windows)]
    pub fn lower_priority() {
        use windows_sys::Win32::System::Threading::{
            GetCurrentProcess, ProcessMemoryPriority, SetPriorityClass, SetProcessInformation,
            BELOW_NORMAL_PRIORITY_CLASS, MEMORY_PRIORITY_INFORMATION, MEMORY_PRIORITY_LOW,
        };
        let memory = MEMORY_PRIORITY_INFORMATION {
            MemoryPriority: MEMORY_PRIORITY_LOW,
        };
        // SAFETY: the current process's pseudo-handle, and a struct of the size given.
        unsafe {
            SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
            SetProcessInformation(
                GetCurrentProcess(),
                ProcessMemoryPriority,
                (&memory as *const MEMORY_PRIORITY_INFORMATION).cast(),
                std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32,
            );
        }
    }

    /// A page is about to be recognized. With a per-page CPU allowance, the CPU limit moves to what
    /// the process has used plus that allowance, so a long Document is not ended by a limit that
    /// meant to catch a runaway.
    pub fn page_started(limits: &Limits) {
        #[cfg(unix)]
        if limits.per_page_cpu_seconds > 0 {
            // SAFETY: getrusage fills the struct it is given.
            let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
            if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 {
                let used = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) as u64 + 1;
                let limit = libc::rlimit {
                    rlim_cur: (used + limits.per_page_cpu_seconds) as libc::rlim_t,
                    rlim_max: libc::RLIM_INFINITY,
                };
                // SAFETY: as above.
                unsafe { libc::setrlimit(libc::RLIMIT_CPU as _, &limit) };
            }
        }
        let _ = limits;
    }

    #[cfg(unix)]
    fn unix(limits: &Limits) {
        fn set(resource: i64, value: u64) {
            // The hard limit stays open so a page can raise the soft one (`page_started`).
            let hard = if resource == libc::RLIMIT_CPU as i64 {
                libc::RLIM_INFINITY
            } else {
                value as libc::rlim_t
            };
            let limit = libc::rlimit {
                rlim_cur: value as libc::rlim_t,
                rlim_max: hard,
            };
            // SAFETY: setrlimit reads a fully initialised struct.
            unsafe { libc::setrlimit(resource as _, &limit) };
        }
        #[cfg(target_os = "linux")]
        {
            // RLIMIT_DATA counts heap and private anonymous mappings (Linux 4.7+) without
            // charging file mappings. Allocation failure aborts the helper.
            set(libc::RLIMIT_DATA as i64, limits.memory_bytes);
            set(libc::RLIMIT_CORE as i64, 0);
            set(libc::RLIMIT_CPU as i64, limits.cpu_seconds);
        }
        #[cfg(not(target_os = "linux"))]
        {
            // Not enforced for memory on macOS; the parent samples instead.
            set(libc::RLIMIT_CORE as i64, 0);
            set(libc::RLIMIT_CPU as i64, limits.cpu_seconds);
        }
        // Exit when the app disappears so no helper outlives it.
        // SAFETY: getppid has no preconditions.
        let parent = unsafe { libc::getppid() };
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
            // SAFETY: as above.
            if unsafe { libc::getppid() } != parent {
                std::process::exit(5);
            }
        });
    }

    #[cfg(windows)]
    fn windows() {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            SetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX,
        };
        // No crash dialog; the job object the app assigned does the rest.
        // SAFETY: SetErrorMode takes flags only.
        unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
    }
}

/// Failure injection for the crash and limit tests. Debug builds only: a release helper has
/// none of this code, so a shipped helper cannot be told to misbehave.
#[cfg(debug_assertions)]
mod test_hooks {
    /// What the helper reports as its converter and OCR page handling, to test that stored
    /// pages are refreshed when either changes.
    static CONVERTER: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    static HANDLING: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    pub fn converter() -> Option<String> {
        CONVERTER.lock().unwrap().clone()
    }

    pub fn handling() -> Option<u32> {
        Some(HANDLING.load(std::sync::atomic::Ordering::SeqCst)).filter(|h| *h > 0)
    }

    /// `abortAtPage=N` stops the helper as it reaches page N; `abortAtPage=all`, at its first page.
    /// `sleepAtPage=N` makes page N slow. Hooks are separated by semicolons.
    pub fn at_page(hooks: &str, page: u32) {
        for hook in hooks.split(';') {
            if let Some(wanted) = hook.strip_prefix("abortAtPage=") {
                if wanted == "all" || wanted == page.to_string() {
                    std::process::abort();
                }
            }
            if hook.strip_prefix("sleepAtPage=") == Some(page.to_string().as_str()) {
                std::thread::sleep(std::time::Duration::from_secs(3));
            }
            if hook.strip_prefix("spinAtPage=") == Some(page.to_string().as_str()) {
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        }
    }

    pub fn run(hook: &str) {
        match hook {
            "abort" => std::process::abort(),
            named if named.starts_with("converter=") => {
                *CONVERTER.lock().unwrap() = Some(named["converter=".len()..].to_string())
            }
            handling if handling.starts_with("ocrhandling=") => HANDLING.store(
                handling["ocrhandling=".len()..].parse().unwrap_or(0),
                std::sync::atomic::Ordering::SeqCst,
            ),
            budget if budget.starts_with("closer=") => super::ocr::CLOSER_OVERRIDE.store(
                budget["closer=".len()..].parse().unwrap_or(0),
                std::sync::atomic::Ordering::SeqCst,
            ),
            budget if budget.starts_with("pixels=") => super::ocr::BUDGET_OVERRIDE.store(
                budget["pixels=".len()..].parse().unwrap_or(0),
                std::sync::atomic::Ordering::SeqCst,
            ),
            "withoutRuntime" => {
                super::ocr::WITHOUT_RUNTIME.store(true, std::sync::atomic::Ordering::SeqCst)
            }
            "spin" => loop {
                std::thread::sleep(std::time::Duration::from_millis(50));
            },
            "allocate" => {
                // Stops at 3 GiB so a missing limit fails the test instead of the machine.
                let mut held: Vec<Vec<u8>> = Vec::new();
                for _ in 0..48 {
                    held.push(std::hint::black_box(vec![1u8; 64 * 1024 * 1024]));
                }
                std::hint::black_box(&held);
            }
            _ => {}
        }
    }
}
