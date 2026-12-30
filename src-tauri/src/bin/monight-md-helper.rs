//! Converter helper: reads one PDF from stdin and writes a Markdown Rendition page by
//! page as JSON lines on stdout. It runs in its own process because pdf-inspector can
//! abort on malformed input, which cannot be caught in-process (ADR 0007).
//!
//! Everything arrives on stdin: no path, password or document content is ever on the
//! command line. Output is only protocol events; diagnostics are not written.

#[allow(dead_code)]
#[path = "../markdown_protocol.rs"]
mod protocol;

use protocol::{
    wipe, Event, Mode, PageSource, PageStatus, Refusal, RenditionPage, Request, PROTOCOL_VERSION,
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
        test_hooks::run(hook);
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

fn convert(request: &Request, pdf: &[u8]) {
    let opened = inspect(
        pdf,
        request.password.as_ref().map(|p| p.expose()),
        request.mode == Mode::TextLayer,
    );
    let opened = match opened {
        Ok(opened) => opened,
        Err(reason) => {
            emit(&Event::Refused { reason });
            return;
        }
    };
    emit(&Event::Document {
        page_count: opened.page_count,
        converter: CONVERTER.to_string(),
        password_protected: opened.password_protected,
        encrypted: opened.encrypted,
    });
    if request.mode == Mode::Inspect {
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
    match result {
        Ok(result) => {
            for page in result.pages {
                emit(&Event::Page(rendition_page(page)));
            }
            emit(&Event::Done);
        }
        Err(_) => emit(&Event::Refused {
            reason: Refusal::Unreadable,
        }),
    }
}

fn rendition_page(page: pdf_inspector::PageMarkdown) -> RenditionPage {
    let number = page.page + 1;
    if page.needs_ocr {
        // Recognition arrives with OCR; until then the page is marked not converted.
        return RenditionPage {
            page: number,
            status: PageStatus::NotConverted,
            markdown: String::new(),
            source: None,
            confidence: None,
        };
    }
    RenditionPage {
        page: number,
        status: PageStatus::Converted,
        markdown: page.markdown.trim_end().to_string(),
        source: Some(PageSource::TextLayer),
        confidence: None,
    }
}

struct Opened {
    page_count: u32,
    password_protected: bool,
    encrypted: bool,
    /// The PDF without encryption, when it needed a password. Never written anywhere.
    plaintext: Option<Vec<u8>>,
}

/// Opens the PDF just far enough to refuse protected files and count pages.
/// pdf-inspector does not look at the copy permission, so the helper does.
fn inspect(pdf: &[u8], password: Option<&str>, decrypt: bool) -> Result<Opened, Refusal> {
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
    let page_count = document.get_pages().len() as u32;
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
        plaintext,
    })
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
    pub fn run(hook: &str) {
        match hook {
            "abort" => std::process::abort(),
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
