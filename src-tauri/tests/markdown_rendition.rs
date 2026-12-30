//! Markdown Rendition module, tested through its public interface with the real helper.

use monight_lib::markdown_protocol::{Limits, PageSource, PageStatus};
use monight_lib::markdown_rendition::{ConvertError, Converter, Rendition};

fn converter() -> Converter {
    Converter::new(env!("CARGO_BIN_EXE_monight-md-helper").into())
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture")
}

fn mixed_report() -> Rendition {
    converter()
        .convert(
            &fixture("markdown/mixed-report.pdf"),
            None,
            Limits::TEXT_LAYER,
        )
        .expect("converts")
}

fn page(rendition: &Rendition, number: u32) -> &monight_lib::markdown_rendition::RenditionPage {
    rendition
        .pages
        .iter()
        .find(|p| p.page == number)
        .expect("page present")
}

#[test]
fn a_text_page_keeps_its_headings_lists_headers_and_footers() {
    let rendition = mixed_report();
    let first = page(&rendition, 1);
    assert_eq!(first.status, PageStatus::Converted);
    assert_eq!(first.source, Some(PageSource::TextLayer));
    assert_eq!(first.confidence, None);
    assert!(first.markdown.contains("# Harbour Overview"));
    assert!(first.markdown.contains("- Dredging finished on schedule"));
    assert!(first.markdown.contains("Confidential header"));
    assert!(first.markdown.contains("Confidential footer"));
}

#[test]
fn a_ruled_table_becomes_a_markdown_table() {
    let second = page(&mixed_report(), 2).markdown.clone();
    assert!(second.contains("|Item|Units|Amount|"));
    assert!(second.contains("|Rope|12|36.00|"));
}

#[test]
fn annotations_and_pictures_are_left_out() {
    let rendition = mixed_report();
    let everything: String = rendition
        .pages
        .iter()
        .map(|p| p.markdown.as_str())
        .collect();
    assert!(everything.contains("Tidal readings were steady"));
    assert!(!everything.contains("ANNOTATION-MARKER"));
    assert!(!everything.contains("FREETEXT-MARKER"));
    assert!(!everything.contains("!["), "pictures leave no placeholder");
}

#[test]
fn a_page_that_needs_ocr_is_not_converted_while_its_neighbours_are() {
    let rendition = mixed_report();
    assert_eq!(rendition.page_count, 4);
    let scan = page(&rendition, 4);
    assert_eq!(scan.status, PageStatus::NotConverted);
    assert_eq!(scan.markdown, "");
    assert_eq!(rendition.not_converted_pages(), vec![4]);
    assert_eq!(page(&rendition, 3).status, PageStatus::Converted);
}

#[test]
fn a_page_range_returns_only_those_pages_with_their_real_numbers() {
    let rendition = converter()
        .convert(
            &fixture("markdown/mixed-report.pdf"),
            Some(&[3, 2]),
            Limits::TEXT_LAYER,
        )
        .unwrap();
    let numbers: Vec<u32> = rendition.pages.iter().map(|p| p.page).collect();
    assert_eq!(numbers, vec![3, 2]);
}

#[test]
fn the_exported_file_marks_every_page_and_is_utf8() {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("report.md");
    let outcome = converter()
        .export(
            &fixture("markdown/mixed-report.pdf"),
            None,
            Limits::TEXT_LAYER,
            &destination,
        )
        .unwrap();
    assert_eq!(outcome.page_count, 4);
    assert_eq!(outcome.not_converted, vec![4]);
    let file = String::from_utf8(std::fs::read(&destination).unwrap()).unwrap();
    for marker in [
        "<!-- Page 1 -->",
        "<!-- Page 2 -->",
        "<!-- Page 3 -->",
        "<!-- Page 4 (could not be converted) -->",
    ] {
        assert!(file.contains(marker), "{marker} missing from:\n{file}");
    }
    assert!(file.find("<!-- Page 1 -->").unwrap() < file.find("# Harbour Overview").unwrap());
    let names: Vec<_> = std::fs::read_dir(folder.path()).unwrap().collect();
    assert_eq!(names.len(), 1, "no staged file is left beside the export");
}

#[test]
fn a_pdf_that_prohibits_copying_is_refused_and_a_file_it_would_replace_is_untouched() {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("existing.md");
    std::fs::write(&destination, "keep me").unwrap();
    let error = converter()
        .export(
            &fixture("protected-documents/permission-restricted.pdf"),
            None,
            Limits::TEXT_LAYER,
            &destination,
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::CopyProhibited);
    assert_eq!(std::fs::read_to_string(&destination).unwrap(), "keep me");
}

#[test]
fn a_digitally_signed_pdf_exports() {
    let rendition = converter()
        .convert(
            &fixture("protected-documents/digitally-signed.pdf"),
            None,
            Limits::TEXT_LAYER,
        )
        .unwrap();
    assert!(page(&rendition, 1).markdown.contains("moon first page"));
}

#[test]
fn a_password_protected_pdf_is_refused_for_now() {
    let error = converter()
        .convert(
            &fixture("protected-documents/password-encrypted.pdf"),
            None,
            Limits::TEXT_LAYER,
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::PasswordRequired);
}

#[test]
fn something_that_is_not_a_pdf_is_unreadable() {
    let error = converter()
        .convert(b"hello", None, Limits::TEXT_LAYER)
        .unwrap_err();
    assert_eq!(error, ConvertError::Unreadable);
}

#[test]
fn a_failed_write_leaves_nothing_behind_and_the_destination_alone() {
    let folder = tempfile::tempdir().unwrap();
    // A directory cannot be replaced by a file, so the final step fails after conversion.
    let destination = folder.path().join("taken.md");
    std::fs::create_dir(&destination).unwrap();
    let error = converter()
        .export(
            &fixture("markdown/mixed-report.pdf"),
            None,
            Limits::TEXT_LAYER,
            &destination,
        )
        .unwrap_err();
    assert_eq!(error.code(), "writeFailed");
    assert!(destination.is_dir());
    assert_eq!(
        std::fs::read_dir(folder.path()).unwrap().count(),
        1,
        "the staged file was removed"
    );
}

#[test]
fn a_missing_helper_is_reported_not_panicked() {
    let error = Converter::new("/nonexistent/monight-md-helper".into())
        .convert(
            &fixture("markdown/mixed-report.pdf"),
            None,
            Limits::TEXT_LAYER,
        )
        .unwrap_err();
    assert_eq!(error.code(), "unavailable");
}

/// The failure hooks exist only in debug builds of the helper (and of the module that sends
/// them), so a shipped helper cannot be told to crash.
#[cfg(debug_assertions)]
mod failures {
    use super::*;

    #[test]
    fn a_helper_crash_is_reported() {
        let error = converter()
            .convert_with_test_hook(
                &fixture("markdown/mixed-report.pdf"),
                Limits::TEXT_LAYER,
                "abort",
            )
            .unwrap_err();
        assert_eq!(error, ConvertError::Crashed);
    }

    #[test]
    fn a_helper_over_its_memory_limit_is_reported() {
        let limits = Limits {
            memory_bytes: 400 * 1024 * 1024,
            ..Limits::TEXT_LAYER
        };
        let error = converter()
            .convert_with_test_hook(&fixture("markdown/mixed-report.pdf"), limits, "allocate")
            .unwrap_err();
        assert_eq!(error, ConvertError::Crashed);
    }

    #[test]
    fn a_helper_that_takes_too_long_is_stopped() {
        let limits = Limits {
            wall_seconds: 2,
            ..Limits::TEXT_LAYER
        };
        let started = std::time::Instant::now();
        let error = converter()
            .convert_with_test_hook(&fixture("markdown/mixed-report.pdf"), limits, "spin")
            .unwrap_err();
        assert_eq!(error, ConvertError::TimedOut);
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    #[test]
    fn a_normal_conversion_fits_the_limits_the_failure_tests_use() {
        let limits = Limits {
            memory_bytes: 400 * 1024 * 1024,
            wall_seconds: 20,
            ..Limits::TEXT_LAYER
        };
        assert!(converter()
            .convert(&fixture("markdown/mixed-report.pdf"), None, limits)
            .is_ok());
    }
}

fn manifest_file(name: &str) -> String {
    std::fs::read_to_string(format!("{}/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

#[test]
fn the_converter_is_pinned_exactly_and_reports_that_version() {
    let manifest = manifest_file("Cargo.toml");
    assert!(manifest.contains(r#"pdf-inspector = { version = "=1.27.2""#));
    assert_eq!(mixed_report().converter, "pdf-inspector 1.27.2");
}

#[test]
fn every_installer_carries_the_helper_and_the_licence_notice() {
    let manifest = manifest_file("Cargo.toml");
    // A second binary of the package is bundled by tauri-cli next to the app executable.
    assert!(manifest.contains("name = \"monight-md-helper\""));
    assert!(manifest.contains("default-run = \"monight\""));
    let config: serde_json::Value =
        serde_json::from_str(&manifest_file("tauri.conf.json")).unwrap();
    assert_eq!(
        config["bundle"]["resources"],
        serde_json::json!(["licenses/*"])
    );
    assert!(
        manifest_file("licenses/THIRD-PARTY-LICENSES.txt").contains("Copyright (c) 2026 Firecrawl")
    );
}
