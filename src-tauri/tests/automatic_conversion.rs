//! Automatic conversion (#213), tested through the Markdown Rendition module with the real
//! helper and a temporary store: what gets stored, and what is left alone.

use lopdf_helper::{dictionary, Document, Object, Stream};
use monight_lib::markdown_protocol::{Limits, PageSource};
use monight_lib::markdown_rendition::{
    CancelToken, Control, ConvertError, Converter, FingerprintCache, Store, StoredPages,
};
use monight_lib::power::PowerSource;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

fn helper() -> std::path::PathBuf {
    env!("CARGO_BIN_EXE_monight-md-helper").into()
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture")
}

/// A converter as the app makes it, keeping its pages in `folder`. A new one over the same
/// folder is what a restarted Monight sees.
fn converter(folder: &Path) -> Converter {
    Converter::new(helper())
        .recognizing()
        .storing_in(Store::open(folder.join("store")))
}

fn control() -> Control<'static> {
    Control::new(CancelToken::default())
}

/// A laptop that is plugged in until it has been asked this many times.
struct Unplugged {
    after: usize,
    asked: AtomicUsize,
}

impl Unplugged {
    fn after(after: usize) -> Self {
        Self {
            after,
            asked: AtomicUsize::new(0),
        }
    }
}

impl PowerSource for Unplugged {
    fn on_battery(&self) -> bool {
        self.asked.fetch_add(1, Ordering::SeqCst) >= self.after
    }
}

fn plugged_in() -> Unplugged {
    Unplugged::after(usize::MAX)
}

fn on_battery() -> Unplugged {
    Unplugged::after(0)
}

fn automatically(converter: &Converter, pdf: &[u8]) -> Result<StoredPages, ConvertError> {
    converter.store_automatically(pdf, 50, &plugged_in(), &control())
}

fn missing(folder: &Path, pdf: &[u8]) -> Vec<u32> {
    converter(folder)
        .missing_pages(pdf, None, &control())
        .expect("counts")
        .pages
}

fn stored_files(folder: &Path) -> usize {
    std::fs::read_dir(folder.join("store")).map_or(0, |entries| entries.count())
}

/// A PDF whose pages each hold one line of Text Layer.
fn text_pdf(pages: u32) -> Vec<u8> {
    let mut document = Document::with_version("1.5");
    let pages_id = document.new_object_id();
    let font = document.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
    });
    let kids: Vec<Object> = (1..=pages)
        .map(|number| {
            let text = format!("BT /F1 14 Tf 72 700 Td (This is the text of page {number}.) Tj ET");
            let content = document.add_object(Stream::new(dictionary! {}, text.into_bytes()));
            Object::Reference(document.add_object(dictionary! {
                "Type" => "Page", "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
                "Contents" => content,
            }))
        })
        .collect();
    document.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Count" => pages, "Kids" => kids }),
    );
    let catalog = document.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    document.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).expect("saves");
    bytes
}

/// The same PDF with something more painted on one page.
fn with_page_changed(pdf: &[u8], number: u32) -> Vec<u8> {
    let mut document = Document::load_mem(pdf).expect("loads");
    let page = document.get_pages()[&number];
    document
        .add_page_contents(page, b"q 0 0 0 rg 5 5 3 3 re f Q".to_vec())
        .expect("adds");
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).expect("saves");
    bytes
}

fn require_runtime() {
    assert!(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("ocr-runtime")
            .is_dir(),
        "run `node scripts/fetch-ocr-runtime.mjs` first"
    );
}

#[test]
fn only_the_first_50_pages_are_converted_and_a_shorter_document_in_full() {
    let home = tempfile::tempdir().unwrap();
    let long = text_pdf(53);
    let done = automatically(&converter(home.path()), &long).unwrap();
    assert_eq!(done.converted_pages, 50);
    assert_eq!(missing(home.path(), &long), [51, 52, 53]);

    let home = tempfile::tempdir().unwrap();
    let short = text_pdf(3);
    assert_eq!(
        automatically(&converter(home.path()), &short)
            .unwrap()
            .converted_pages,
        3
    );
    assert!(missing(home.path(), &short).is_empty());
}

#[test]
fn a_crash_on_one_page_gives_up_on_the_document_until_it_or_the_converter_changes() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-statement.pdf");

    // Paused while page 2, which then crashes the converter, is being read.
    let token = CancelToken::default();
    let stop = token.clone();
    let paused = Control::new(token).on_progress(move |done| {
        if done == 1 {
            let stop = stop.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                stop.stop_after_page();
            });
        }
    });
    let crashing = converter(home.path()).with_helper_hook("sleepAtPage=2;abortAtPage=2");
    assert_eq!(
        crashing
            .store_automatically(&scan, 50, &plugged_in(), &paused)
            .unwrap_err(),
        ConvertError::Cancelled
    );
    assert_eq!(missing(home.path(), &scan), [2, 3]);

    // Restarted, and with nothing wrong with the helper any more: no page is tried.
    let again = automatically(&converter(home.path()), &scan).unwrap();
    assert_eq!((again.converted_pages, again.not_converted), (0, vec![]));
    assert_eq!(missing(home.path(), &scan), [2, 3]);

    // The content changed: tried again.
    let changed = with_page_changed(&scan, 2);
    assert_eq!(
        automatically(&converter(home.path()), &changed)
            .unwrap()
            .converted_pages,
        2
    );

    // Recognition changed: tried again, and the run goes on past the page that crashes.
    let newer = converter(home.path()).with_helper_hook("ocrhandling=99;abortAtPage=2");
    let done = automatically(&newer, &scan).unwrap();
    assert_eq!((done.converted_pages, done.not_converted), (2, vec![2]));
}

#[test]
fn a_reader_is_always_tried_whatever_crashed_before() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-statement.pdf");
    let crashing = converter(home.path()).with_helper_hook("abortAtPage=2");
    automatically(&crashing, &scan).unwrap();

    let asked = converter(home.path())
        .store_pages(&scan, None, Limits::TEXT_LAYER, &control())
        .unwrap();
    assert_eq!((asked.converted_pages, asked.not_converted), (1, vec![]));
}

#[test]
fn a_run_that_failed_as_a_whole_is_not_tried_again_until_the_content_changes() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-orientations.pdf");
    let crashing = converter(home.path()).with_helper_hook("abortAtPage=all");
    assert_eq!(
        automatically(&crashing, &scan).unwrap_err(),
        ConvertError::Crashed
    );

    let again = automatically(&converter(home.path()), &scan).unwrap();
    assert_eq!(again.converted_pages, 0);

    let changed = with_page_changed(&scan, 1);
    let retried = converter(home.path()).with_helper_hook("abortAtPage=all");
    assert_eq!(
        automatically(&retried, &changed).unwrap_err(),
        ConvertError::Crashed
    );
}

#[test]
fn a_pdf_that_crashes_the_converter_on_opening_is_not_opened_again() {
    let home = tempfile::tempdir().unwrap();
    let pdf = text_pdf(2);
    let crashing = converter(home.path()).with_helper_hook("abort");
    assert_eq!(
        automatically(&crashing, &pdf).unwrap_err(),
        ConvertError::Crashed
    );
    assert_eq!(
        automatically(&converter(home.path()), &pdf)
            .unwrap()
            .converted_pages,
        0
    );
    assert_eq!(missing(home.path(), &pdf), [1, 2], "a reader still can");
}

#[test]
fn the_unasked_check_opens_a_pdf_that_crashes_on_opening_only_once() {
    let home = tempfile::tempdir().unwrap();
    let pdf = text_pdf(2);
    let crashing = converter(home.path()).with_helper_hook("abort");
    assert_eq!(
        crashing.check_missing_pages(&pdf, &control()).unwrap_err(),
        ConvertError::Crashed
    );

    // Restarted: neither the check nor automatic conversion opens it again.
    let restarted = converter(home.path());
    assert_eq!(restarted.check_missing_pages(&pdf, &control()), Ok(None));
    assert_eq!(automatically(&restarted, &pdf).unwrap().converted_pages, 0);
    assert_eq!(missing(home.path(), &pdf), [1, 2], "a reader still can");
}

#[test]
fn the_unasked_check_leaves_alone_a_document_that_was_given_up_until_it_changes() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-orientations.pdf");
    let pages = |pdf: &[u8]| {
        converter(home.path())
            .check_missing_pages(pdf, &control())
            .unwrap()
            .map(|missing| missing.pages.len())
    };
    assert_eq!(pages(&scan), Some(7));

    let crashing = converter(home.path()).with_helper_hook("abortAtPage=all");
    automatically(&crashing, &scan).unwrap_err();
    assert_eq!(pages(&scan), None);
    assert_eq!(pages(&with_page_changed(&scan, 1)), Some(7));
}

#[test]
fn protected_pdfs_are_refused_and_nothing_about_them_is_written() {
    let home = tempfile::tempdir().unwrap();
    for (name, refusal) in [
        ("permission-restricted", ConvertError::CopyProhibited),
        ("password-encrypted", ConvertError::PasswordRequired),
    ] {
        let pdf = fixture(&format!("protected-documents/{name}.pdf"));
        assert_eq!(
            automatically(&converter(home.path()), &pdf).unwrap_err(),
            refusal
        );
        assert_eq!(
            converter(home.path())
                .check_missing_pages(&pdf, &control())
                .unwrap_err(),
            refusal
        );
        // Even when opening it crashes the converter.
        let crashing = converter(home.path()).with_helper_hook("abort");
        assert_eq!(
            automatically(&crashing, &pdf).unwrap_err(),
            ConvertError::Crashed
        );
        assert_eq!(
            crashing.check_missing_pages(&pdf, &control()).unwrap_err(),
            ConvertError::Crashed
        );
        assert_eq!(stored_files(home.path()), 0, "{name}");
    }
}

#[test]
fn a_stop_asked_for_during_a_page_keeps_that_page_and_converts_no_more() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-statement.pdf");
    let token = CancelToken::default();
    let stop = token.clone();
    let asked = Control::new(token).on_progress(move |done| {
        // Page 1 is in; ask while page 2, which is slow, is being read.
        if done == 1 {
            let stop = stop.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                stop.stop_after_page();
            });
        }
    });
    let slow = converter(home.path()).with_helper_hook("sleepAtPage=2");
    let stopped = slow.store_automatically(&scan, 50, &plugged_in(), &asked);

    assert_eq!(stopped.unwrap_err(), ConvertError::Cancelled);
    assert_eq!(missing(home.path(), &scan), [3]);
    assert_eq!(
        automatically(&converter(home.path()), &scan)
            .unwrap()
            .converted_pages,
        1,
        "resuming asks only for what is missing"
    );
}

#[test]
fn a_document_is_fingerprinted_once_however_often_it_is_asked_about() {
    let home = tempfile::tempdir().unwrap();
    let cache = FingerprintCache::default();
    let pdf = text_pdf(2);
    let asked = converter(home.path())
        .sharing(cache.clone())
        .missing_pages(&pdf, None, &control())
        .unwrap();
    assert_eq!(asked.pages, [1, 2]);

    // A converter whose helper cannot even start still knows the answer.
    let without_helper = Converter::new(home.path().join("no-such-helper"))
        .recognizing()
        .storing_in(Store::open(home.path().join("store")))
        .sharing(cache);
    let again = without_helper
        .missing_pages(&pdf, None, &control())
        .unwrap();
    assert_eq!(again.pages, [1, 2]);
}

#[test]
fn pages_failed_untried_after_too_many_crashes_count_as_the_run_crashing() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-orientations.pdf");
    let crashing = converter(home.path())
        .with_helper_hook("abortAtPage=2;abortAtPage=3;abortAtPage=4;abortAtPage=5");
    let first = automatically(&crashing, &scan).unwrap();
    assert_eq!(first.converted_pages, 1);

    // The pages after the fourth crash were never tried; they are not tried unasked either.
    let again = automatically(&converter(home.path()), &scan).unwrap();
    assert_eq!((again.converted_pages, again.not_converted), (0, vec![]));
}

#[test]
fn choosing_to_recognize_all_pages_ends_a_remembered_stop() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-orientations.pdf");
    let crashing = || converter(home.path()).with_helper_hook("abortAtPage=all");
    assert_eq!(
        automatically(&crashing(), &scan).unwrap_err(),
        ConvertError::Crashed
    );
    assert!(automatically(&crashing(), &scan).is_ok(), "left alone");

    converter(home.path())
        .choosing_recognize_all(Some(true))
        .store_pages(&scan, Some(&[]), Limits::TEXT_LAYER, &control())
        .unwrap();
    assert_eq!(
        automatically(&crashing(), &scan).unwrap_err(),
        ConvertError::Crashed
    );
}

/// The scanned statement (three pages to recognize) with a page of Text Layer after it.
fn scan_then_text() -> Vec<u8> {
    let mut document = Document::load_mem(&fixture("ocr/scanned-statement.pdf")).expect("loads");
    let root = document
        .catalog()
        .and_then(|c| c.get(b"Pages"))
        .and_then(Object::as_reference)
        .expect("page tree");
    let font = document.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
    });
    let text = b"BT /F1 14 Tf 72 700 Td (This page has a Text Layer of its own.) Tj ET".to_vec();
    let content = document.add_object(Stream::new(dictionary! {}, text));
    let page = document.add_object(dictionary! {
        "Type" => "Page", "Parent" => root,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
        "Contents" => content,
    });
    let pages = document.get_dictionary_mut(root).expect("page tree");
    let count = pages.get(b"Count").and_then(Object::as_i64).expect("count");
    pages.set("Count", count + 1);
    pages
        .get_mut(b"Kids")
        .and_then(Object::as_array_mut)
        .expect("kids")
        .push(page.into());
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).expect("saves");
    bytes
}

fn sources(folder: &Path, pdf: &[u8], pages: &[u32]) -> Vec<Option<PageSource>> {
    converter(folder)
        .convert(pdf, Some(pages), Limits::TEXT_LAYER)
        .expect("reads")
        .pages
        .iter()
        .map(|page| page.source)
        .collect()
}

#[test]
fn on_battery_text_pages_convert_and_pages_needing_ocr_wait_for_power() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let pdf = scan_then_text();

    let waiting = converter(home.path())
        .store_automatically(&pdf, 50, &on_battery(), &control())
        .unwrap();
    assert_eq!(waiting.converted_pages, 1);
    assert!(waiting.waiting_for_power);
    assert_eq!(missing(home.path(), &pdf), [1, 2, 3]);
    assert_eq!(
        sources(home.path(), &pdf, &[4]),
        [Some(PageSource::TextLayer)]
    );

    // Waiting is not failing: nothing is held against the pages or the Document.
    let back = automatically(&converter(home.path()), &pdf).unwrap();
    assert_eq!((back.converted_pages, back.waiting_for_power), (3, false));
    assert!(missing(home.path(), &pdf).is_empty());
}

#[test]
fn losing_power_during_ocr_keeps_the_page_in_progress_and_then_waits() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let pdf = scan_then_text();
    // Plugged in as the run starts and as page 1 is reached; on battery from then on.
    let done = converter(home.path())
        .store_automatically(&pdf, 50, &Unplugged::after(2), &control())
        .unwrap();
    assert!(done.waiting_for_power);
    assert_eq!(done.converted_pages, 1, "the Text Layer page, after page 1");
    assert_eq!(missing(home.path(), &pdf), [2, 3]);
    assert_eq!(
        sources(home.path(), &pdf, &[1]),
        [Some(PageSource::RecognizedText)]
    );
}

#[test]
fn a_document_with_only_text_pages_has_nothing_to_wait_for_on_battery() {
    let home = tempfile::tempdir().unwrap();
    let done = converter(home.path())
        .store_automatically(&text_pdf(3), 50, &on_battery(), &control())
        .unwrap();
    assert_eq!((done.converted_pages, done.waiting_for_power), (3, false));
}

#[test]
fn a_document_to_be_recognized_throughout_waits_as_a_whole() {
    require_runtime();
    let home = tempfile::tempdir().unwrap();
    let pdf = text_pdf(2);
    converter(home.path())
        .choosing_recognize_all(Some(true))
        .store_pages(&pdf, Some(&[]), Limits::TEXT_LAYER, &control())
        .unwrap();
    let waiting = converter(home.path())
        .store_automatically(&pdf, 50, &on_battery(), &control())
        .unwrap();
    assert_eq!(
        (waiting.converted_pages, waiting.waiting_for_power),
        (0, true)
    );
    assert_eq!(missing(home.path(), &pdf), [1, 2]);
}

#[test]
fn a_slow_automatic_page_gets_longer_before_it_counts_against_the_document() {
    require_runtime();
    let scan = fixture("ocr/scanned-statement.pdf");
    let allowance = 2;
    // Page 1 never finishes, so only its allowance ends it. Nothing here depends on how fast
    // this computer recognizes a page, which macOS can slow down many times in the background.
    let home = tempfile::tempdir().unwrap();
    let stuck = converter(home.path())
        .with_limits(Limits {
            per_page_seconds: allowance,
            ..Limits::OCR
        })
        .with_helper_hook("spinAtPage=1");
    let started = std::time::Instant::now();
    let unasked = stuck
        .store_automatically(&scan, 1, &plugged_in(), &control())
        .unwrap();
    // Six times as long, because it may be running on an efficiency core behind everything else.
    assert!(
        started.elapsed().as_secs() >= allowance * 6,
        "stopped after {:?}",
        started.elapsed()
    );
    assert_eq!(unasked.not_converted, [1]);
}
