//! Recognized Text in a Markdown Rendition, tested through the Markdown Rendition module with the
//! real helper and the real OCR engine, on the small scanned fixtures
//! (`scripts/generate-ocr-fixtures.mjs`). The engine files are fetched by `npm run fetch:ocr-runtime`.

use monight_lib::markdown_protocol::{Limits, PageSource, PageStatus, LOW_CONFIDENCE};
use monight_lib::markdown_rendition::markdown_destination;
use monight_lib::markdown_rendition::{Converter, Rendition, RenditionPage};
use std::sync::OnceLock;

fn helper() -> std::path::PathBuf {
    env!("CARGO_BIN_EXE_monight-md-helper").into()
}

/// A missing runtime is a failure that says how to fix it, never a silent skip.
fn require_runtime() {
    if let Err(message) = monight_lib::ocr_runtime::locate(&helper()) {
        panic!(
            "OCR tests need the runtime files: {message}.\nFetch them with: {}",
            monight_lib::ocr_runtime::FETCH_COMMAND
        );
    }
}

fn recognizing() -> Converter {
    require_runtime();
    Converter::new(helper()).recognizing()
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/ocr/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture")
}

/// One conversion per fixture, shared by the tests that read it: recognizing takes seconds a page.
fn converted(cell: &'static OnceLock<Rendition>, name: &str) -> &'static Rendition {
    cell.get_or_init(|| {
        recognizing()
            .convert(&fixture(name), None, Limits::OCR)
            .expect("converts")
    })
}

fn statement() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-statement.pdf")
}

fn page(rendition: &Rendition, number: u32) -> &RenditionPage {
    rendition
        .pages
        .iter()
        .find(|p| p.page == number)
        .expect("page present")
}

fn lines(page: &RenditionPage) -> Vec<&str> {
    page.markdown.lines().map(str::trim_end).collect()
}

#[test]
fn a_scanned_page_is_recognized_with_its_source_and_confidence() {
    let first = page(statement(), 1);
    assert_eq!(first.status, PageStatus::Converted);
    assert_eq!(first.source, Some(PageSource::RecognizedText));
    assert!(first.confidence.unwrap() >= 0.9, "{:?}", first.confidence);
    assert!(
        lines(first).iter().any(|l| l.contains("Harbour Account")),
        "{}",
        first.markdown
    );
}

fn layouts() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-layouts.pdf")
}

fn special() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-special.pdf")
}

const STATEMENT_ROWS: [(&str, &str); 8] = [
    ("Rope delivery", "1,250.00"),
    ("Lamp oil", "84.15"),
    ("Pier repairs", "19,275.36"),
    ("Harbour fees", "640.00"),
    ("Paint and brushes", "312.80"),
    ("Ferry timetable print", "57.25"),
    ("Net mending", "2,408.90"),
    ("Dock lighting", "7,115.45"),
];

/// Every amount stays on the line of its own item, whatever the page's skew.
fn assert_amounts_stay_with_items(page: &RenditionPage) {
    for (item, amount) in STATEMENT_ROWS {
        let row = lines(page)
            .into_iter()
            .find(|line| line.contains(item))
            .unwrap_or_else(|| panic!("no line holds {item}:\n{}", page.markdown));
        assert!(
            row.contains(amount),
            "{item} lost its amount {amount}: {row:?}\n{}",
            page.markdown
        );
        let others = STATEMENT_ROWS.iter().filter(|(_, a)| *a != amount);
        for (_, other) in others {
            assert!(!row.contains(other), "{row:?} holds another row's amount");
        }
    }
}

#[test]
fn a_scanned_statement_keeps_each_amount_on_its_row() {
    assert_amounts_stay_with_items(page(statement(), 1));
}

#[test]
fn amounts_stay_on_their_rows_when_the_scan_is_skewed_by_2_degrees() {
    assert_amounts_stay_with_items(page(statement(), 2));
}

#[test]
fn amounts_stay_on_their_rows_when_the_scan_is_skewed_by_5_degrees() {
    assert_amounts_stay_with_items(page(statement(), 3));
}

#[test]
fn a_recognized_page_has_no_guessed_headings_lists_or_tables() {
    let markdown = &page(statement(), 1).markdown;
    for line in markdown.lines() {
        assert!(
            !line.starts_with('#') && !line.starts_with("- ") && !line.starts_with('|'),
            "{line}"
        );
    }
    assert!(!markdown.contains("---"), "{markdown}");
}

#[test]
fn two_columns_are_read_one_after_the_other() {
    let page = page(layouts(), 2);
    let all = lines(page);
    let at = |needle: &str| {
        all.iter()
            .position(|l| l.contains(needle))
            .unwrap_or_else(|| panic!("{needle} missing:\n{}", page.markdown))
    };
    assert!(
        at("Harbour Weekly") < at("harbour master"),
        "{}",
        page.markdown
    );
    // The whole left column comes before the first line of the right one.
    assert!(at("morning fog") < at("Fishing boats"), "{}", page.markdown);
    assert!(
        at("Fishing boats") < at("market stalls"),
        "{}",
        page.markdown
    );
    assert!(
        all.iter()
            .all(|l| !(l.contains("harbour master") && l.contains("Fishing"))),
        "columns were joined into one line:\n{}",
        page.markdown
    );
}

#[test]
fn english_and_both_chinese_scripts_are_recognized_including_mixed_lines() {
    let markdown = &page(layouts(), 1).markdown;
    assert!(markdown.contains("Ferry departs"), "{markdown}");
    assert!(markdown.contains("墨页阅读器"), "simplified: {markdown}");
    assert!(markdown.contains("墨頁閱讀器"), "traditional: {markdown}");
    let mixed = markdown
        .lines()
        .find(|l| l.contains("Mixed line"))
        .expect("mixed line");
    assert!(mixed.contains("港口") && mixed.contains("燈塔"), "{mixed}");
}

#[test]
fn text_that_looks_like_markdown_structure_is_escaped_and_still_reads_cleanly() {
    let page = page(layouts(), 3);
    let all = lines(page);
    for expected in [
        r"\# Not a heading",
        r"1\. First item of nothing",
        r"\- dash line",
        r"\> quoted line",
        r"\| left \| right \|",
    ] {
        assert!(
            all.contains(&expected),
            "{expected} not among:\n{}",
            page.markdown
        );
    }
    for line in &all {
        assert!(
            !line.starts_with('#') && !line.starts_with('>') && !line.starts_with('|'),
            "unescaped structure: {line}"
        );
    }
}

#[test]
fn a_blank_page_and_a_picture_are_converted_with_no_text_and_no_confidence() {
    for number in [1, 2] {
        let page = page(special(), number);
        assert_eq!(page.status, PageStatus::Converted, "page {number}");
        assert_eq!(page.source, Some(PageSource::RecognizedText));
        assert_eq!(page.markdown, "");
        assert_eq!(page.confidence, None, "no text means nothing to doubt");
    }
}

#[test]
fn a_scan_with_hidden_recognized_text_is_recognized_again() {
    let page = page(special(), 3);
    assert_eq!(page.source, Some(PageSource::RecognizedText));
    assert!(page.markdown.contains("lanterns"), "{}", page.markdown);
    assert!(!page.markdown.contains("STALE"), "{}", page.markdown);
}

#[test]
fn a_typed_note_on_a_scanned_page_is_left_out() {
    let page = page(special(), 4);
    assert!(page.markdown.contains("lanterns"), "{}", page.markdown);
    assert!(
        !page.markdown.to_lowercase().contains("typed"),
        "{}",
        page.markdown
    );
    assert!(!page.markdown.contains("MARKER"), "{}", page.markdown);
}

#[test]
fn the_rendition_says_which_engine_recognized_it() {
    let ocr = statement().ocr.as_ref().expect("engine identity");
    assert_eq!(ocr.model, "pp-ocrv6-small oar-ocr-v0.7.0");
    assert!(ocr.handling >= 2);
}

#[test]
fn the_exported_file_marks_recognized_pages() {
    let file = layouts().markdown_file();
    assert!(file.contains("<!-- Page 1 (OCR) -->"), "{file}");
    assert!(file.contains("<!-- Page 3 (OCR) -->"), "{file}");
}

#[test]
fn text_pages_keep_their_text_layer_and_only_the_scan_is_recognized() {
    let mixed = std::fs::read(format!(
        "{}/tests/fixtures/markdown/mixed-report.pdf",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let text_only = Converter::new(helper())
        .convert(&mixed, Some(&[1, 2, 3]), Limits::TEXT_LAYER)
        .unwrap();
    let rendition = recognizing().convert(&mixed, None, Limits::OCR).unwrap();
    for number in 1..=3 {
        let page = page(&rendition, number);
        assert_eq!(page.source, Some(PageSource::TextLayer), "page {number}");
        assert_eq!(page.markdown, text_only.pages[number as usize - 1].markdown);
        assert!(page.confidence.is_none());
    }
    let scan = page(&rendition, 4);
    assert_eq!(scan.status, PageStatus::Converted);
    assert_eq!(scan.source, Some(PageSource::RecognizedText));
}

#[test]
fn a_page_range_recognizes_only_those_pages_in_the_order_asked() {
    let rendition = recognizing()
        .convert(
            &fixture("scanned-statement.pdf"),
            Some(&[3, 1]),
            Limits::OCR,
        )
        .unwrap();
    let numbers: Vec<u32> = rendition.pages.iter().map(|p| p.page).collect();
    assert_eq!(numbers, vec![3, 1]);
}

#[test]
fn recognize_every_page_ignores_a_usable_text_layer() {
    let signed = std::fs::read(format!(
        "{}/tests/fixtures/protected-documents/digitally-signed.pdf",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let rendition = recognizing()
        .recognizing_every_page()
        .convert(&signed, Some(&[1]), Limits::OCR)
        .unwrap();
    let first = page(&rendition, 1);
    assert_eq!(first.source, Some(PageSource::RecognizedText));
    assert!(
        first.markdown.to_lowercase().contains("moon"),
        "{}",
        first.markdown
    );
}

#[test]
fn each_page_arrives_as_it_finishes() {
    use std::io::{BufRead, BufReader, Write};
    require_runtime();
    let pdf = fixture("scanned-statement.pdf");
    let request = serde_json::json!({
        "version": 1, "mode": "auto", "pages": null, "pdfLength": pdf.len(),
        "limits": {"memoryBytes": Limits::OCR.memory_bytes, "cpuSeconds": Limits::OCR.cpu_seconds,
                   "wallSeconds": 120, "perPageSeconds": 60},
    });
    let mut child = std::process::Command::new(helper())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || {
        stdin.write_all(format!("{request}\n").as_bytes()).unwrap();
        stdin.write_all(&pdf).unwrap();
    });
    let started = std::time::Instant::now();
    let mut arrivals = Vec::new();
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let event: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        arrivals.push((
            event["type"].as_str().unwrap().to_string(),
            started.elapsed(),
        ));
    }
    writer.join().unwrap();
    child.wait().unwrap();
    let pages: Vec<_> = arrivals.iter().filter(|(kind, _)| kind == "page").collect();
    let done = arrivals.iter().find(|(kind, _)| kind == "done").unwrap().1;
    assert_eq!(pages.len(), 3);
    assert!(
        done - pages[0].1 > std::time::Duration::from_millis(1500),
        "the first page should be reported long before the last finishes: {arrivals:?}"
    );
}

#[test]
fn every_page_gets_its_own_generous_allowance_and_text_extraction_keeps_one_total() {
    // A dense scan read five times takes about two minutes on the machine measured.
    assert!(Limits::OCR.per_page_seconds >= 5 * 120);
    assert!(Limits::OCR.per_page_cpu_seconds >= Limits::OCR.per_page_seconds);
    assert_eq!(Limits::TEXT_LAYER.per_page_seconds, 0);
}

#[cfg(debug_assertions)]
mod limits {
    use super::*;

    fn three_pages(
        limits: Limits,
    ) -> Result<Rendition, monight_lib::markdown_rendition::ConvertError> {
        require_runtime();
        Converter::new(helper())
            .recognizing()
            .with_limits(limits)
            .convert(&fixture("scanned-statement.pdf"), None, Limits::OCR)
    }

    #[test]
    fn a_base_allowance_too_short_for_the_pages_does_not_matter_once_each_has_its_own() {
        let limits = Limits {
            wall_seconds: 1,
            per_page_seconds: 60,
            ..Limits::OCR
        };
        assert_eq!(three_pages(limits).unwrap().pages.len(), 3);
    }

    #[test]
    fn without_a_per_page_allowance_a_slow_conversion_is_stopped() {
        let limits = Limits {
            wall_seconds: 1,
            per_page_seconds: 0,
            ..Limits::OCR
        };
        assert_eq!(
            three_pages(limits).unwrap_err(),
            monight_lib::markdown_rendition::ConvertError::TimedOut
        );
    }
}

#[cfg(debug_assertions)]
mod missing_runtime {
    use super::*;
    use monight_lib::markdown_rendition::ConvertError;

    fn without_files(pdf: &[u8]) -> Result<Rendition, ConvertError> {
        Converter::new(helper())
            .recognizing()
            .convert_with_test_hook(pdf, Limits::OCR, "withoutRuntime")
    }

    #[test]
    fn missing_files_give_a_clear_error_naming_what_to_run() {
        let error = without_files(&fixture("scanned-statement.pdf")).unwrap_err();
        assert_eq!(error.code(), "unavailable");
        let message = error.to_string();
        assert!(
            message.contains(monight_lib::ocr_runtime::FETCH_COMMAND),
            "{message}"
        );
        assert!(
            message.contains(monight_lib::ocr_runtime::PDFIUM_FILE),
            "{message}"
        );
    }

    #[test]
    fn a_document_with_no_page_to_recognize_never_needs_the_files() {
        let signed = std::fs::read(format!(
            "{}/tests/fixtures/protected-documents/digitally-signed.pdf",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let rendition = without_files(&signed).unwrap();
        assert_eq!(rendition.pages[0].source, Some(PageSource::TextLayer));
    }
}

mod packaging {
    use super::*;

    fn read(relative: &str) -> String {
        std::fs::read_to_string(format!("{}/{relative}", env!("CARGO_MANIFEST_DIR"))).unwrap()
    }

    fn json(relative: &str) -> serde_json::Value {
        serde_json::from_str(&read(relative)).unwrap()
    }

    #[test]
    fn every_installer_bundles_the_models_the_libraries_and_their_licences() {
        let common = json("tauri.conf.json");
        assert_eq!(
            common["bundle"]["resources"],
            serde_json::json!(["licenses/*", "ocr-runtime"])
        );
        for platform in ["linux", "windows"] {
            let config = json(&format!("tauri.{platform}.conf.json"));
            assert_eq!(
                config["bundle"]["resources"],
                serde_json::json!(["licenses/*", "ocr-runtime", "ocr-native"]),
                "{platform}"
            );
        }
        // macOS puts the libraries in Contents/Frameworks, where the bundler signs them.
        let mac = json("tauri.macos.conf.json");
        assert_eq!(
            mac["bundle"]["macOS"]["frameworks"],
            serde_json::json!([
                "ocr-native/libpdfium.dylib",
                "ocr-native/libonnxruntime.1.27.0.dylib"
            ])
        );
        let fetch = std::fs::read_to_string(format!(
            "{}/../scripts/fetch-ocr-runtime.mjs",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        for name in [
            "libpdfium.dylib",
            "libonnxruntime.1.27.0.dylib",
            "libpdfium.so",
            "libonnxruntime.so.1.27.0",
            "pdfium.dll",
            "onnxruntime.dll",
        ] {
            assert!(fetch.contains(name), "{name} is not fetched");
        }
    }

    #[test]
    fn the_resource_folder_name_matches_the_product_name() {
        assert_eq!(
            json("tauri.conf.json")["productName"],
            monight_lib::ocr_runtime::PRODUCT_NAME
        );
    }

    #[test]
    fn the_notices_cover_what_text_recognition_bundles() {
        let notices = read("licenses/THIRD-PARTY-LICENSES.txt");
        for name in [
            "PDFium",
            "ONNX Runtime",
            "PP-OCRv6",
            "oar-ocr",
            "ort ",
            "firecrawl-pdfium",
        ] {
            assert!(notices.contains(name), "{name} has no notice");
        }
    }

    #[test]
    fn the_toolchain_floor_is_what_the_ocr_feature_needs() {
        assert!(read("Cargo.toml").contains("rust-version = \"1.95\""));
    }

    #[test]
    fn nothing_downloads_and_the_runtime_is_found_only_in_the_apps_own_folders() {
        let helper = read("src/bin/monight-md-helper.rs");
        assert!(
            helper.contains("ModelStore::new") && helper.contains(".resolve(&PP_OCR_V6_SMALL)")
        );
        assert!(helper.contains("ModelDownloadPolicy::Offline"));
        for forbidden in [
            "resolve_or_download",
            "HttpModelDownloader",
            "process_pdf_with_ocr",
        ] {
            assert!(!helper.contains(forbidden), "{forbidden}");
        }
        let locator = read("src/ocr_runtime.rs");
        let production: String = locator
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect();
        for forbidden in ["env::var", "current_dir", "PATH", "which"] {
            assert!(!production.contains(forbidden), "{forbidden}");
        }
    }
}

fn huge_page() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-huge-page.pdf")
}

#[test]
fn a_scan_with_a_huge_page_box_is_recognized_not_failed() {
    // 3000 x 4000 points: a fixed 200 dpi would ask for an 8333 x 11111 pixel bitmap.
    let page = page(huge_page(), 1);
    assert_eq!(
        page.status,
        PageStatus::Converted,
        "the page size alone must not fail a page"
    );
    assert_eq!(page.source, Some(PageSource::RecognizedText));
    assert_amounts_stay_with_items(page);
}

#[test]
fn every_line_but_the_last_ends_with_a_hard_break_so_viewers_keep_the_lines() {
    let markdown = &page(statement(), 1).markdown;
    let rows: Vec<&str> = markdown.split('\n').collect();
    assert!(rows.len() > 5);
    let (last, inside) = rows.split_last().unwrap();
    assert!(
        inside
            .iter()
            .all(|l| l.ends_with("  ") && !l.ends_with("   ")),
        "{markdown:?}"
    );
    assert!(!last.ends_with(' '));
}

/// Renders with a CommonMark parser: the page stays one paragraph of separate lines, whatever the
/// recognized text looked like.
#[test]
fn rendered_pages_keep_their_lines_and_gain_no_structure() {
    use pulldown_cmark::{Event, Parser, Tag};
    for (rendition, number) in [
        (statement(), 1),
        (statement(), 3),
        (layouts(), 1),
        (layouts(), 3),
    ] {
        let page = page(rendition, number);
        let mut hard_breaks = 0;
        let mut paragraphs = 0;
        for event in Parser::new(&page.markdown) {
            match event {
                Event::SoftBreak => panic!("lines would run together:\n{}", page.markdown),
                Event::HardBreak => hard_breaks += 1,
                Event::Start(Tag::Paragraph) => paragraphs += 1,
                Event::Start(tag) => panic!("structure appeared: {tag:?}\n{}", page.markdown),
                Event::Html(_) | Event::InlineHtml(_) => {
                    panic!("HTML appeared:\n{}", page.markdown)
                }
                _ => {}
            }
        }
        assert_eq!(paragraphs, 1, "{}", page.markdown);
        assert_eq!(hard_breaks, page.markdown.matches('\n').count());
    }
}

mod protected {
    use super::*;
    use monight_lib::markdown_rendition::{CancelToken, Control, Password};

    fn with_password() -> Control<'static> {
        Control::new(CancelToken::default()).with_password(Password::new("monight-test-password"))
    }

    #[test]
    fn a_password_protected_scan_is_recognized_from_its_decrypted_copy() {
        let rendition = recognizing()
            .convert_controlled(
                &fixture("scanned-password-encrypted.pdf"),
                None,
                Limits::OCR,
                &with_password(),
            )
            .unwrap();
        assert!(rendition.password_protected);
        let first = page(&rendition, 1);
        // The renderer is never given the password: it can only read the page from the copy
        // the helper decrypted in memory.
        assert_eq!(first.status, PageStatus::Converted, "{first:?}");
        assert_eq!(first.source, Some(PageSource::RecognizedText));
        assert!(
            first.markdown.contains("Harbour Account"),
            "{}",
            first.markdown
        );
    }

    #[test]
    fn inspecting_a_scan_never_starts_the_engine_and_is_quick() {
        let started = std::time::Instant::now();
        recognizing()
            .inspect(
                &fixture("scanned-statement.pdf"),
                Limits::TEXT_LAYER,
                &Control::new(CancelToken::default()),
            )
            .unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_millis(1500),
            "inspecting took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn the_password_never_reaches_the_ocr_libraries_or_a_file() {
        let helper = std::fs::read_to_string(format!(
            "{}/src/bin/monight-md-helper.rs",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let production = helper.split("mod test_hooks").next().unwrap();
        // The renderer is called with no password...
        let call = production
            .split(".render_pages(")
            .nth(1)
            .expect("the render call");
        assert!(call.split(')').next().unwrap().contains("None"), "{call}");
        // ...and the helper writes no file.
        for forbidden in [
            "File::create",
            "fs::write",
            "tempfile",
            "OpenOptions",
            "set_var(\"PDF",
        ] {
            assert!(!production.contains(forbidden), "{forbidden}");
        }
        // The only variable it sets points the engine at the bundled ONNX Runtime.
        assert_eq!(production.matches("set_var").count(), 1);
    }
}

fn orientations() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-orientations.pdf")
}

fn assert_read_upright(number: u32, expected: &str) {
    let page = page(orientations(), number);
    assert_eq!(page.status, PageStatus::Converted);
    assert!(
        lines(page)[0].contains(expected),
        "page {number} not read upright:\n{}",
        page.markdown
    );
    assert!(
        page.confidence.unwrap_or(0.0) >= 0.9,
        "page {number}: {:?}",
        page.confidence
    );
}

#[test]
fn a_page_shown_turned_90_degrees_by_its_rotation_is_read_upright() {
    assert_read_upright(1, "Notice board");
}

#[test]
fn a_page_shown_turned_180_degrees_by_its_rotation_is_read_upright() {
    assert_read_upright(2, "Notice board");
}

#[test]
fn a_page_shown_turned_270_degrees_by_its_rotation_is_read_upright() {
    assert_read_upright(3, "Notice board");
}

#[test]
fn a_scan_whose_pixels_are_turned_90_degrees_is_read_upright() {
    assert_read_upright(4, "Harbour Account Statement");
}

#[test]
fn a_scan_whose_pixels_are_turned_180_degrees_is_read_upright() {
    assert_read_upright(5, "Harbour Account Statement");
}

#[test]
fn a_scan_whose_pixels_are_turned_270_degrees_is_read_upright() {
    assert_read_upright(6, "Harbour Account Statement");
}

#[test]
fn a_turned_scan_keeps_each_amount_on_its_row() {
    for number in [4, 5, 6] {
        assert_amounts_stay_with_items(page(orientations(), number));
    }
}

#[test]
fn a_turned_page_with_one_short_line_is_still_read_upright() {
    assert!(page(orientations(), 7).markdown.contains("Pier 4 closed"));
}

fn doubtful() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-doubtful.pdf")
}

#[test]
fn a_smudged_page_is_kept_and_listed_as_low_confidence_but_not_as_failed() {
    let smudged = page(doubtful(), 1);
    assert_eq!(smudged.status, PageStatus::Converted);
    assert!(!smudged.markdown.is_empty());
    let confidence = smudged.confidence.expect("confidence");
    assert!(confidence < LOW_CONFIDENCE, "{confidence}");
    assert_eq!(doubtful().low_confidence_pages(), vec![1]);
    assert!(doubtful().not_converted_pages().is_empty());
}

#[test]
fn a_clean_page_and_a_blank_page_are_not_listed() {
    assert!(page(doubtful(), 2).confidence.unwrap() >= LOW_CONFIDENCE);
    assert_eq!(page(doubtful(), 3).confidence, None);
    assert!(!doubtful().low_confidence_pages().contains(&2));
    assert!(!doubtful().low_confidence_pages().contains(&3));
}

/// Below the confidence a blank page or a picture reads at, but with far more characters than
/// either: missing text is never silent.
#[test]
fn a_page_of_many_characters_read_with_very_little_confidence_is_kept_and_listed() {
    let unreadable = recognizing()
        .convert(&fixture("scanned-unreadable.pdf"), None, Limits::OCR)
        .unwrap();
    let page = page(&unreadable, 1);
    assert_eq!(page.status, PageStatus::Converted);
    assert!(page.markdown.chars().count() > 3, "{:?}", page.markdown);
    let confidence = page.confidence.expect("confidence");
    assert!(confidence < 0.3, "not the case under test: {confidence}");
    assert_eq!(unreadable.low_confidence_pages(), vec![1]);
}

#[test]
fn an_export_says_which_pages_are_doubtful() {
    let folder = tempfile::tempdir().unwrap();
    let destination = markdown_destination(&folder.path().join("out.md")).unwrap();
    let outcome = recognizing()
        .export(
            &fixture("scanned-doubtful.pdf"),
            None,
            Limits::OCR,
            &destination,
        )
        .unwrap();
    assert_eq!(outcome.low_confidence, vec![1]);
    assert!(outcome.not_converted.is_empty());
    let file = std::fs::read_to_string(folder.path().join("out.md")).unwrap();
    assert!(file.contains("<!-- Page 1 (OCR) -->"), "{file}");
}

fn small_print() -> &'static Rendition {
    static CELL: OnceLock<Rendition> = OnceLock::new();
    converted(&CELL, "scanned-small-print.pdf")
}

/// An A4 scan with 3.6 pt print in English and Simplified Chinese. The 2 million pixel budget
/// renders it at 144 dpi, where the first line of the page is lost.
#[test]
fn small_print_on_an_a4_scan_is_read_in_full() {
    let page = page(small_print(), 1);
    assert_eq!(
        page.markdown.matches("Terms of carriage for goods").count(),
        6,
        "{}",
        page.markdown
    );
    for line in lines(page) {
        assert!(!line.is_empty());
    }
    assert!(page.confidence.unwrap() >= LOW_CONFIDENCE);
}

/// A page that stops the helper, or runs past its own time, fails alone. The helper names the
/// page it is about to recognize, so the app knows which one it was.
#[cfg(debug_assertions)]
mod stopped_pages {
    use super::*;
    use monight_lib::markdown_rendition::{CancelToken, Control, ConvertError, Password};

    fn with_hook(hook: &str, pdf: &[u8]) -> Result<Rendition, ConvertError> {
        recognizing().convert_with_test_hook(pdf, Limits::OCR, hook)
    }

    fn statuses(rendition: &Rendition) -> Vec<PageStatus> {
        rendition.pages.iter().map(|p| p.status).collect()
    }

    #[test]
    fn a_page_that_stops_the_helper_fails_alone_and_the_others_are_recognized() {
        let rendition = with_hook("abortAtPage=2", &fixture("scanned-statement.pdf")).unwrap();
        assert_eq!(
            statuses(&rendition),
            [
                PageStatus::Converted,
                PageStatus::Failed,
                PageStatus::Converted
            ]
        );
        assert_eq!(page(&rendition, 3).source, Some(PageSource::RecognizedText));
        assert!(rendition.ocr.is_some());
        assert!(rendition.converter.starts_with("pdf-inspector"));
        assert_eq!(rendition.page_count, 3);
        assert_eq!(rendition.not_converted_pages(), vec![2]);
    }

    #[test]
    fn a_first_page_that_stops_the_helper_fails_alone() {
        let rendition = with_hook("abortAtPage=1", &fixture("scanned-statement.pdf")).unwrap();
        assert_eq!(
            statuses(&rendition),
            [
                PageStatus::Failed,
                PageStatus::Converted,
                PageStatus::Converted
            ]
        );
    }

    #[test]
    fn a_helper_that_stops_on_every_page_is_still_a_failed_conversion() {
        let error = with_hook("abortAtPage=all", &fixture("scanned-orientations.pdf")).unwrap_err();
        assert_eq!(error, ConvertError::Crashed);
    }

    #[test]
    fn past_a_few_crashing_pages_the_rest_come_back_failed_and_the_document_still_exports() {
        let pdf = fixture("scanned-orientations.pdf");
        let hook = "abortAtPage=2;abortAtPage=3;abortAtPage=4;abortAtPage=5";
        let started = std::sync::atomic::AtomicU32::new(0);
        let control = Control::new(CancelToken::default()).on_progress(|done| {
            started.store(done, std::sync::atomic::Ordering::SeqCst);
        });
        let rendition = recognizing()
            .convert_with_test_hook_controlled(&pdf, Limits::OCR, hook, &control)
            .unwrap();
        let count = rendition.page_count as usize;
        assert!(
            count > 5,
            "the fixture has pages past the last crashing one"
        );
        let mut expected = vec![PageStatus::Failed; count];
        expected[0] = PageStatus::Converted;
        assert_eq!(statuses(&rendition), expected);
        assert_eq!(
            rendition.not_converted_pages(),
            (2..=count as u32).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_crash_before_any_page_is_announced_still_fails_the_request() {
        let error = with_hook("abort", &fixture("scanned-statement.pdf")).unwrap_err();
        assert_eq!(error, ConvertError::Crashed);
    }

    fn tight() -> Converter {
        require_runtime();
        Converter::new(helper()).recognizing().with_limits(Limits {
            wall_seconds: 60,
            per_page_seconds: 25,
            ..Limits::OCR
        })
    }

    #[test]
    fn a_page_that_runs_out_its_own_time_fails_alone_and_the_rest_continue() {
        let started = std::time::Instant::now();
        let rendition = tight()
            .convert_with_test_hook(
                &fixture("scanned-statement.pdf"),
                Limits::OCR,
                "spinAtPage=2",
            )
            .unwrap();
        assert_eq!(
            statuses(&rendition),
            [
                PageStatus::Converted,
                PageStatus::Failed,
                PageStatus::Converted
            ]
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(120));
    }

    #[test]
    fn the_first_allowance_still_covers_opening_and_reading_the_text() {
        let limits = Limits {
            wall_seconds: 1,
            per_page_seconds: 60,
            ..Limits::OCR
        };
        let rendition = recognizing()
            .with_limits(limits)
            .convert(&fixture("scanned-statement.pdf"), None, Limits::OCR)
            .unwrap();
        assert!(statuses(&rendition)
            .iter()
            .all(|s| *s == PageStatus::Converted));
    }

    #[test]
    fn the_cpu_limit_moves_with_the_pages_so_a_long_document_is_not_ended_by_it() {
        // Two CPU seconds cover opening the PDF; each page recognized afterwards uses more than
        // that, and the whole run uses several times that.
        let limits = Limits {
            cpu_seconds: 2,
            per_page_cpu_seconds: 600,
            ..Limits::OCR
        };
        let rendition = recognizing()
            .with_limits(limits)
            .convert(&fixture("scanned-statement.pdf"), None, Limits::OCR)
            .unwrap();
        assert!(statuses(&rendition)
            .iter()
            .all(|s| *s == PageStatus::Converted));
    }

    #[test]
    fn cancelling_while_a_page_is_stuck_is_prompt() {
        let token = CancelToken::default();
        let canceller = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            canceller.cancel();
        });
        let started = std::time::Instant::now();
        let error = tight()
            .convert_with_test_hook_controlled(
                &fixture("scanned-statement.pdf"),
                Limits::OCR,
                "spinAtPage=2",
                &Control::new(token),
            )
            .unwrap_err();
        assert_eq!(error, ConvertError::Cancelled);
        assert!(started.elapsed() < std::time::Duration::from_secs(12));
    }

    fn encrypted_statement() -> Vec<u8> {
        use lopdf_helper::{Document, EncryptionState, EncryptionVersion, Permissions};
        let mut document = Document::load_mem(&fixture("scanned-statement.pdf")).unwrap();
        let id = lopdf_helper::Object::string_literal(b"0123456789abcdef".to_vec());
        document.trailer.set("ID", vec![id.clone(), id]);
        let state = EncryptionState::try_from(EncryptionVersion::V2 {
            document: &document,
            owner_password: "owner-secret",
            user_password: "monight-test-password",
            key_length: 128,
            permissions: Permissions::all(),
        })
        .unwrap();
        document.encrypt(&state).unwrap();
        let mut bytes = Vec::new();
        document.save_to(&mut bytes).unwrap();
        bytes
    }

    #[test]
    fn a_password_protected_scan_survives_a_restart_with_the_password() {
        let control = Control::new(CancelToken::default())
            .with_password(Password::new("monight-test-password"));
        let rendition = recognizing()
            .convert_with_test_hook_controlled(
                &encrypted_statement(),
                Limits::OCR,
                "abortAtPage=2",
                &control,
            )
            .unwrap();
        assert_eq!(
            statuses(&rendition),
            [
                PageStatus::Converted,
                PageStatus::Failed,
                PageStatus::Converted
            ]
        );
        assert!(rendition.password_protected);
        assert!(rendition.encrypted);
        assert!(rendition.ocr.is_some());
        assert!(page(&rendition, 3).markdown.contains("Harbour Account"));
    }
}
