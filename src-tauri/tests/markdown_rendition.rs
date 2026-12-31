//! Markdown Rendition module, tested through its public interface with the real helper.

use lopdf_helper as _;
use monight_lib::markdown_protocol::{Limits, PageSource, PageStatus};
use monight_lib::markdown_rendition::{
    markdown_destination, CancelToken, Control, ConvertError, Converter, Destination, Password,
    Rendition,
};

const PASSWORD: &str = "monight-test-password";

fn converter() -> Converter {
    Converter::new(env!("CARGO_BIN_EXE_monight-md-helper").into())
}

fn chosen(path: &std::path::Path) -> Destination {
    markdown_destination(path).expect("destination")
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
            &chosen(&destination),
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
            &chosen(&destination),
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

fn with_password(password: &str) -> Control<'static> {
    Control::new(CancelToken::default()).with_password(Password::new(password))
}

#[test]
fn a_password_protected_pdf_asks_for_its_password() {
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
fn a_wrong_password_is_told_apart_from_a_missing_one() {
    let error = converter()
        .convert_controlled(
            &fixture("protected-documents/password-encrypted.pdf"),
            None,
            Limits::TEXT_LAYER,
            &with_password("not the password"),
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::IncorrectPassword);
}

#[test]
fn the_right_password_converts_and_the_result_says_the_document_is_protected() {
    let rendition = converter()
        .convert_controlled(
            &fixture("protected-documents/password-encrypted.pdf"),
            None,
            Limits::TEXT_LAYER,
            &with_password(PASSWORD),
        )
        .unwrap();
    assert!(rendition.password_protected);
    assert!(rendition.encrypted);
    assert!(!rendition.pages.is_empty());
    assert!(rendition
        .pages
        .iter()
        .all(|p| p.status == PageStatus::Converted));
    assert!(rendition.pages.iter().any(|p| !p.markdown.is_empty()));
}

#[test]
fn inspecting_checks_the_password_without_converting() {
    let pdf = fixture("protected-documents/password-encrypted.pdf");
    let control = |pw: Option<&str>| match pw {
        Some(pw) => with_password(pw),
        None => Control::new(CancelToken::default()),
    };
    let helper = converter();
    assert_eq!(
        helper
            .inspect(&pdf, Limits::TEXT_LAYER, &control(None))
            .unwrap_err(),
        ConvertError::PasswordRequired
    );
    assert_eq!(
        helper
            .inspect(&pdf, Limits::TEXT_LAYER, &control(Some("nope")))
            .unwrap_err(),
        ConvertError::IncorrectPassword
    );
    let opened = helper
        .inspect(&pdf, Limits::TEXT_LAYER, &control(Some(PASSWORD)))
        .unwrap();
    assert!(opened.password_protected);
    assert!(opened.pages.is_empty(), "no page is converted");
    assert!(opened.page_count > 0);
}

#[test]
fn a_pdf_that_opens_without_a_password_is_not_password_protected() {
    let plain = mixed_report();
    assert!(!plain.password_protected);
    assert!(!plain.encrypted);
    // Owner-only encryption opens with the empty password: encrypted, not password-protected.
    let signed = converter()
        .convert(
            &fixture("protected-documents/digitally-signed.pdf"),
            None,
            Limits::TEXT_LAYER,
        )
        .unwrap();
    assert!(!signed.password_protected);
}

/// The fixture PDFs encrypted by the test itself, so a rule can be tried in combinations the
/// stored fixtures don't cover.
fn encrypted_report(user: &str, permissions: lopdf_helper::Permissions) -> Vec<u8> {
    encrypted(&fixture("markdown/mixed-report.pdf"), user, permissions)
}

fn encrypted(pdf: &[u8], user: &str, permissions: lopdf_helper::Permissions) -> Vec<u8> {
    use lopdf_helper::{Document, EncryptionState, EncryptionVersion};
    let mut document = Document::load_mem(pdf).unwrap();
    let id = lopdf_helper::Object::string_literal(b"0123456789abcdef".to_vec());
    document.trailer.set("ID", vec![id.clone(), id]);
    let state = EncryptionState::try_from(EncryptionVersion::V2 {
        document: &document,
        owner_password: "owner-secret",
        user_password: user,
        key_length: 128,
        permissions,
    })
    .unwrap();
    document.encrypt(&state).unwrap();
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn a_password_protected_pdf_that_prohibits_copying_is_refused_once_opened() {
    use lopdf_helper::Permissions;
    let pdf = encrypted_report("reader-pass", Permissions::PRINTABLE);
    let helper = converter();
    // Without the password nobody can tell yet: ask for it first.
    assert_eq!(
        helper
            .inspect(
                &pdf,
                Limits::TEXT_LAYER,
                &Control::new(CancelToken::default())
            )
            .unwrap_err(),
        ConvertError::PasswordRequired
    );
    // Once opened, the copy rule applies, for inspection and for export alike.
    assert_eq!(
        helper
            .inspect(&pdf, Limits::TEXT_LAYER, &with_password("reader-pass"))
            .unwrap_err(),
        ConvertError::CopyProhibited
    );
    let folder = tempfile::tempdir().unwrap();
    let target = folder.path().join("out.md");
    let error = helper
        .export_controlled(
            &pdf,
            None,
            Limits::TEXT_LAYER,
            &chosen(&target),
            &with_password("reader-pass"),
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::CopyProhibited);
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);
}

#[test]
fn a_protected_pdf_that_allows_copying_exports_with_its_password() {
    use lopdf_helper::Permissions;
    let pdf = encrypted_report(
        "reader-pass",
        Permissions::COPYABLE | Permissions::PRINTABLE,
    );
    let folder = tempfile::tempdir().unwrap();
    let outcome = converter()
        .export_controlled(
            &pdf,
            None,
            Limits::TEXT_LAYER,
            &chosen(&folder.path().join("report.md")),
            &with_password("reader-pass"),
        )
        .unwrap();
    assert!(outcome.password_protected);
    let file = std::fs::read_to_string(folder.path().join("report.md")).unwrap();
    assert!(file.contains("# Harbour Overview"));
}

/// Every file under `root` (to a few levels) changed since `since` whose bytes contain `needle`.
fn files_containing(
    root: &std::path::Path,
    needle: &[u8],
    depth: u32,
    since: std::time::SystemTime,
) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() && depth > 0 {
            found.extend(files_containing(&path, needle, depth - 1, since));
        } else if meta.is_file()
            && meta.len() < 64 * 1024 * 1024
            && meta.modified().is_ok_and(|m| m >= since)
        {
            if let Ok(bytes) = std::fs::read(&path) {
                if bytes.windows(needle.len()).any(|w| w == needle) {
                    found.push(path);
                }
            }
        }
    }
    found
}

#[test]
fn exporting_a_protected_pdf_writes_nothing_but_the_exported_file() {
    use lopdf_helper::Permissions;
    let secret = "pw-canary-7f3a91c2";
    // A heading of this test's own, of the same length so the file's offsets hold: the tests
    // running beside this one export the report too, into the same temporary folder.
    let (heading, marker) = (b"Harbour Overview", b"Canary 5e81 Page");
    let mut report = fixture("markdown/mixed-report.pdf");
    let at = report
        .windows(heading.len())
        .position(|w| w == heading)
        .expect("the report's heading");
    report[at..at + marker.len()].copy_from_slice(marker);
    let pdf = encrypted(
        &report,
        secret,
        Permissions::COPYABLE | Permissions::PRINTABLE,
    );
    let folder = tempfile::tempdir().unwrap();
    let started = std::time::SystemTime::now();
    converter()
        .export_controlled(
            &pdf,
            None,
            Limits::TEXT_LAYER,
            &chosen(&folder.path().join("out.md")),
            &with_password(secret),
        )
        .unwrap();
    let names: Vec<_> = std::fs::read_dir(folder.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["out.md"], "only the exported file is in the folder");
    // The exported file holds the document's text, not the password.
    let exported = std::fs::read(folder.path().join("out.md")).unwrap();
    assert!(!exported
        .windows(secret.len())
        .any(|w| w == secret.as_bytes()));
    assert!(exported.windows(marker.len()).any(|w| w == marker));
    // Neither the password nor decrypted text is left anywhere an export could write: the
    // destination folder and the temporary folder the helper works in.
    for root in [folder.path(), std::env::temp_dir().as_path()] {
        let leaks = files_containing(root, secret.as_bytes(), 2, started);
        assert!(leaks.is_empty(), "password found in {leaks:?}");
    }
    let temp_leaks: Vec<_> = files_containing(std::env::temp_dir().as_path(), marker, 2, started)
        .into_iter()
        // The exported file itself is meant to hold the text.
        .filter(|p| !p.starts_with(folder.path()))
        .collect();
    assert!(
        temp_leaks.is_empty(),
        "decrypted text found in {temp_leaks:?}"
    );
}

#[test]
fn the_password_never_shows_in_debug_output_or_error_text() {
    let secret = Password::new("pw-canary-7f3a91c2");
    assert!(!format!("{secret:?}").contains("canary"));
    let error = converter()
        .convert_controlled(
            &fixture("protected-documents/password-encrypted.pdf"),
            None,
            Limits::TEXT_LAYER,
            &Control::new(CancelToken::default()).with_password(secret),
        )
        .unwrap_err();
    assert!(!format!("{error:?} {error}").contains("canary"));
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
    // The name is free when chosen and taken by a directory before the write: the final
    // step fails after conversion and nothing is lost.
    let destination = folder.path().join("taken.md");
    let target = chosen(&destination);
    std::fs::create_dir(&destination).unwrap();
    let error = converter()
        .export(
            &fixture("markdown/mixed-report.pdf"),
            None,
            Limits::TEXT_LAYER,
            &target,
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

fn report() -> Vec<u8> {
    fixture("markdown/mixed-report.pdf")
}

#[test]
fn progress_reports_each_page_as_it_arrives_in_order() {
    let seen = std::sync::Mutex::new(Vec::new());
    let control = Control::new(CancelToken::default()).on_progress(|done| {
        seen.lock().unwrap().push(done);
    });
    let rendition = converter()
        .convert_controlled(&report(), None, Limits::TEXT_LAYER, &control)
        .unwrap();
    assert_eq!(rendition.pages.len(), 4);
    assert_eq!(*seen.lock().unwrap(), vec![1, 2, 3, 4]);
}

#[test]
fn a_cancel_before_the_helper_starts_converts_nothing() {
    let token = CancelToken::default();
    assert!(token.cancel());
    let error = converter()
        .convert_controlled(&report(), None, Limits::TEXT_LAYER, &Control::new(token))
        .unwrap_err();
    assert_eq!(error, ConvertError::Cancelled);
}

#[test]
fn an_export_cancelled_when_its_last_page_arrives_writes_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("report.md");
    let token = CancelToken::default();
    let canceller = token.clone();
    let control = Control::new(token).on_progress(move |done| {
        if done == 4 {
            canceller.cancel();
        }
    });
    let error = converter()
        .export_controlled(
            &report(),
            None,
            Limits::TEXT_LAYER,
            &chosen(&destination),
            &control,
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::Cancelled);
    assert_eq!(
        std::fs::read_dir(folder.path()).unwrap().count(),
        0,
        "neither the file nor a staged copy is left"
    );
}

#[test]
fn a_cancel_after_the_file_is_published_is_too_late_and_the_file_is_whole() {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("report.md");
    let token = CancelToken::default();
    let outcome = converter()
        .export_controlled(
            &report(),
            None,
            Limits::TEXT_LAYER,
            &chosen(&destination),
            &Control::new(token.clone()),
        )
        .unwrap();
    assert_eq!(outcome.page_count, 4);
    assert!(!token.cancel(), "the export already finished");
    let file = std::fs::read_to_string(&destination).unwrap();
    assert!(file.contains("<!-- Page 4 (could not be converted) -->"));
}

#[test]
fn a_cancel_that_wins_the_race_for_the_write_stops_it() {
    // The publish step takes the same gate as cancel, so exactly one of them wins.
    let token = CancelToken::default();
    assert!(token.commit());
    assert!(!token.cancel(), "committed: too late");
    let other = CancelToken::default();
    assert!(other.cancel());
    assert!(!other.commit(), "cancelled: must not write");
}

#[cfg(debug_assertions)]
#[test]
fn cancel_kills_a_running_helper_promptly() {
    let token = CancelToken::default();
    let canceller = token.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(400));
        canceller.cancel();
    });
    let started = std::time::Instant::now();
    let error = converter()
        .convert_with_test_hook_controlled(
            &report(),
            Limits::TEXT_LAYER,
            "spin",
            &Control::new(token),
        )
        .unwrap_err();
    assert_eq!(error, ConvertError::Cancelled);
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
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
    assert_eq!(mixed_report().converter, "pdf-inspector 1.27.2 (Monight 2)");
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
        serde_json::json!(["licenses/*", "ocr-runtime"])
    );
    assert!(
        manifest_file("licenses/THIRD-PARTY-LICENSES.txt").contains("Copyright (c) 2026 Firecrawl")
    );
}

mod destinations {
    use super::*;

    fn export_to(destination: &Destination) -> Result<(), ConvertError> {
        converter()
            .export(
                &fixture("markdown/mixed-report.pdf"),
                None,
                Limits::TEXT_LAYER,
                destination,
            )
            .map(|_| ())
    }

    #[test]
    fn a_name_without_md_gets_it_added() {
        let folder = tempfile::tempdir().unwrap();
        let destination = markdown_destination(&folder.path().join("report")).unwrap();
        assert!(destination.path().ends_with("report.md"));
        assert!(!destination.replaces());
    }

    #[test]
    fn a_name_the_reader_confirmed_replacing_may_be_replaced() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("report.md");
        std::fs::write(&path, "old").unwrap();
        let destination = markdown_destination(&path).unwrap();
        assert!(destination.replaces());
        export_to(&destination).unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("<!-- Page 1 -->"));
    }

    #[test]
    fn adding_md_to_a_name_never_selects_a_file_the_reader_did_not_confirm() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("report.md"), "precious").unwrap();
        let error = markdown_destination(&folder.path().join("report")).unwrap_err();
        assert!(error.contains("report.md already exists"), "{error}");
        assert_eq!(
            std::fs::read_to_string(folder.path().join("report.md")).unwrap(),
            "precious"
        );
    }

    #[test]
    fn a_file_that_appears_after_the_dialog_is_not_overwritten() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("report.md");
        let destination = markdown_destination(&path).unwrap();
        std::fs::write(&path, "arrived later").unwrap();
        let error = export_to(&destination).unwrap_err();
        assert_eq!(error.code(), "writeFailed");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "arrived later");
        assert_eq!(
            std::fs::read_dir(folder.path()).unwrap().count(),
            1,
            "no staged file left"
        );
    }

    #[test]
    fn a_directory_cannot_be_chosen() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::create_dir(folder.path().join("taken.md")).unwrap();
        assert!(markdown_destination(&folder.path().join("taken.md")).is_err());
    }

    #[test]
    fn a_pdf_named_md_is_not_replaced() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("report.md");
        let pdf = fixture("markdown/mixed-report.pdf");
        std::fs::write(&path, &pdf).unwrap();
        let error = markdown_destination(&path).unwrap_err();
        assert!(error.contains("report.md is a PDF"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), pdf);
    }

    #[test]
    fn a_pdf_put_in_place_of_the_chosen_file_during_the_conversion_is_not_replaced() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("report.md");
        std::fs::write(&path, "old").unwrap();
        let destination = markdown_destination(&path).unwrap();
        let pdf = fixture("markdown/mixed-report.pdf");
        std::fs::write(&path, &pdf).unwrap();
        let error = export_to(&destination).unwrap_err();
        assert_eq!(error.code(), "writeFailed");
        assert_eq!(std::fs::read(&path).unwrap(), pdf);
        assert_eq!(
            std::fs::read_dir(folder.path()).unwrap().count(),
            1,
            "no staged file left"
        );
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn mode(path: &std::path::Path) -> u32 {
            std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
        }

        #[test]
        fn a_new_export_gets_the_permissions_any_new_file_would() {
            let folder = tempfile::tempdir().unwrap();
            let ordinary = folder.path().join("ordinary");
            std::fs::File::create(&ordinary).unwrap();
            let path = folder.path().join("report.md");
            export_to(&markdown_destination(&path).unwrap()).unwrap();
            assert_eq!(mode(&path), mode(&ordinary));
        }

        #[test]
        fn a_replaced_file_keeps_its_permissions() {
            let folder = tempfile::tempdir().unwrap();
            let path = folder.path().join("report.md");
            std::fs::write(&path, "old").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
            export_to(&markdown_destination(&path).unwrap()).unwrap();
            assert_eq!(mode(&path), 0o640);
        }

        #[test]
        fn a_read_only_file_is_not_replaced() {
            let folder = tempfile::tempdir().unwrap();
            let path = folder.path().join("report.md");
            std::fs::write(&path, "old").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
            let error = export_to(&markdown_destination(&path).unwrap()).unwrap_err();
            assert_eq!(error.code(), "writeFailed");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
        }

        #[test]
        fn a_symbolic_link_chosen_as_destination_updates_its_target_and_stays_a_link() {
            let folder = tempfile::tempdir().unwrap();
            let target = folder.path().join("real.md");
            let link = folder.path().join("link.md");
            std::fs::write(&target, "old").unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let destination = markdown_destination(&link).unwrap();
            export_to(&destination).unwrap();
            assert!(std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(std::fs::read_to_string(&target)
                .unwrap()
                .contains("<!-- Page 1 -->"));
        }

        #[test]
        fn a_link_to_a_pdf_is_refused_and_the_pdf_stays_byte_for_byte_the_same() {
            for name in ["original.pdf", "ORIGINAL.PDF"] {
                let folder = tempfile::tempdir().unwrap();
                let original = folder.path().join(name);
                let bytes = fixture("markdown/mixed-report.pdf");
                std::fs::write(&original, &bytes).unwrap();
                let link = folder.path().join("export.md");
                // A link to a link, as a relative path, resolves to the PDF all the same.
                std::os::unix::fs::symlink(name, folder.path().join("between")).unwrap();
                std::os::unix::fs::symlink("between", &link).unwrap();

                let error = markdown_destination(&link).unwrap_err();
                assert!(
                    error.contains(&format!("export.md is a link to the PDF {name}")),
                    "{error}"
                );
                assert!(error.contains("Choose a different name"), "{error}");
                assert_eq!(std::fs::read(&original).unwrap(), bytes);
                assert_eq!(
                    std::fs::read_dir(folder.path()).unwrap().count(),
                    3,
                    "no staged file left"
                );
            }
        }

        #[test]
        fn a_link_to_a_file_named_pdf_is_refused_whatever_it_holds() {
            let folder = tempfile::tempdir().unwrap();
            let original = folder.path().join("original.pdf");
            std::fs::write(&original, "sentinel").unwrap();
            let link = folder.path().join("export.md");
            std::os::unix::fs::symlink(&original, &link).unwrap();
            assert!(markdown_destination(&link).is_err());
            assert_eq!(std::fs::read_to_string(&original).unwrap(), "sentinel");
        }

        #[test]
        fn a_name_that_turns_into_a_symbolic_link_after_the_dialog_is_not_followed() {
            let folder = tempfile::tempdir().unwrap();
            let victim = folder.path().join("victim.txt");
            std::fs::write(&victim, "keep").unwrap();
            let path = folder.path().join("report.md");
            let destination = markdown_destination(&path).unwrap();
            std::os::unix::fs::symlink(&victim, &path).unwrap();
            assert!(export_to(&destination).is_err());
            assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        }
    }
}

#[test]
fn the_dev_command_builds_the_helper_because_cargo_run_builds_only_the_main_binary() {
    let package =
        std::fs::read_to_string(format!("{}/../package.json", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let package: serde_json::Value = serde_json::from_str(&package).unwrap();
    let dev = package["scripts"]["tauri:dev"].as_str().unwrap();
    assert!(dev.contains("--bin monight-md-helper"), "{dev}");
    assert!(dev.trim_end().ends_with("tauri dev"), "{dev}");
}
