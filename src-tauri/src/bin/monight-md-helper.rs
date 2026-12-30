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

use protocol::{
    wipe, Event, Mode, OcrIdentity, PageFingerprint, PageSource, PageStatus, Refusal,
    RenditionPage, Request, PROTOCOL_VERSION,
};
use std::io::{BufRead, Read, Write};

/// Pinned in Cargo.toml; a test keeps the two in step.
const CONVERTER: &str = "pdf-inspector 1.27.2";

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
const OCR_HANDLING: u32 = 1;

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
    // The engine loads when the first page that needs it comes up, never before.
    let mut recognizer = ocr::Recognizer::default();
    for page in result.pages {
        let number = page.page + 1;
        let recognize = match request.mode {
            Mode::TextLayer | Mode::Inspect => false,
            Mode::Auto => page.needs_ocr,
            Mode::RecognizeAll => true,
        };
        let rendition = if recognize {
            match recognizer.recognize(pdf, number, opened.page_sizes.get(&number).copied()) {
                Ok(recognized) => RenditionPage {
                    forced: request.mode == Mode::RecognizeAll && !page.needs_ocr,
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
            text_layer_page(page)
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

struct Opened {
    page_count: u32,
    password_protected: bool,
    encrypted: bool,
    /// Each page's width and height in points, to choose a render resolution.
    page_sizes: std::collections::BTreeMap<u32, (f64, f64)>,
    /// The PDF without encryption, when it needed a password. Never written anywhere.
    plaintext: Option<Vec<u8>>,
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
    Ok(Opened {
        page_count,
        password_protected,
        encrypted,
        page_sizes,
        plaintext,
        fingerprints,
    })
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
        run_ocr_pages, ModelDownloadPolicy, ModelStore, OarOcrEngine, OcrMode, OcrOptions, OcrPage,
        OcrRun, PdfiumRenderer, RenderOptions, PP_OCR_V6_SMALL,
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
        let (width, height) = points.unwrap_or(LETTER_POINTS);
        let square_inches = width * height / (72.0 * 72.0);
        let affordable = (pixel_budget() as f64 / square_inches).sqrt() as f32;
        affordable.clamp(MINIMUM_DPI, RENDER_DPI)
    }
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
            // The place to retry a low-confidence page in the other three orientations:
            // wrap this call, keep the best of four results.
            let recognized = recognize_upright(loaded, pdf, page, render_dpi(points))
                .map_err(|_| Failure::Page)?;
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
                *c >= NO_TEXT_BELOW
                    && (characters > STRAY_MARK_CHARACTERS || *c >= STRAY_MARK_BELOW)
            });
            let has_text = confidence.is_some() && characters > 0;
            Ok(RenditionPage {
                page,
                status: PageStatus::Converted,
                markdown: if has_text {
                    page_markdown(&spans)
                } else {
                    String::new()
                },
                source: Some(PageSource::RecognizedText),
                confidence: if has_text { confidence } else { None },
                forced: false,
            })
        }
    }

    fn recognize_upright(loaded: &Loaded, pdf: &[u8], page: u32, dpi: f32) -> Result<OcrPage, ()> {
        // Annotations are the reader's notes or someone else's, not the Document's text.
        let render = RenderOptions::new()
            .dpi(dpi)
            .annotations(false)
            .form_fields(false)
            // Rounding can add a row and a column to the budgeted bitmap.
            .max_output_bytes_per_page(pixel_budget() * 3 + 4 * 1024 * 1024);
        let run: OcrRun = run_ocr_pages(
            &loaded.renderer,
            &loaded.engine,
            pdf,
            &[page],
            None,
            &render,
            &loaded.options,
        )
        .map_err(|_| ())?;
        run.pages
            .into_iter()
            .next()
            .map(|routed| routed.ocr)
            .ok_or(())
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

    #[cfg(unix)]
    fn unix(limits: &Limits) {
        fn set(resource: i64, value: u64) {
            let limit = libc::rlimit {
                rlim_cur: value as libc::rlim_t,
                rlim_max: value as libc::rlim_t,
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
