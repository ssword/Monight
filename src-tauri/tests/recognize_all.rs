//! "Recognize all pages with OCR": the reader's choice for a Document, made with an export and
//! applied wherever that Document's rendition is used. Tested through the Markdown Rendition
//! module with the real helper, the real OCR engine and a temporary store.

use monight_lib::markdown_protocol::{Limits, PageSource};
use monight_lib::markdown_rendition::{
    markdown_destination, CancelToken, Control, Converter, Rendition, Store,
};
use PageSource::{RecognizedText, TextLayer};

fn helper() -> std::path::PathBuf {
    env!("CARGO_BIN_EXE_monight-md-helper").into()
}

/// Three pages with a good Text Layer and a fourth that is a picture.
fn report() -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/markdown/mixed-report.pdf",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture")
}

/// A converter as the app makes one, keeping its pages in `home`. Each call is a new one, so
/// nothing is remembered but what is on disk, as after a restart.
fn app(home: &std::path::Path) -> Converter {
    if let Err(message) = monight_lib::ocr_runtime::locate(&helper()) {
        panic!(
            "OCR tests need the runtime files: {message}.\nFetch them with: {}",
            monight_lib::ocr_runtime::FETCH_COMMAND
        );
    }
    Converter::new(helper())
        .recognizing()
        .storing_in(Store::open(home.join("store")))
}

/// An export as the dialog starts it: `choice` is what the reader did with the option.
fn export(home: &std::path::Path, pdf: &[u8], pages: Option<&[u32]>, choice: Option<bool>) {
    let destination = markdown_destination(&home.join("out.md")).unwrap();
    app(home)
        .choosing_recognize_all(choice)
        .export(pdf, pages, Limits::OCR, &destination)
        .expect("exports");
    std::fs::remove_file(home.join("out.md")).unwrap();
}

fn read(home: &std::path::Path, pdf: &[u8]) -> Rendition {
    app(home).convert(pdf, None, Limits::OCR).expect("converts")
}

fn sources(rendition: &Rendition) -> Vec<PageSource> {
    rendition.pages.iter().filter_map(|p| p.source).collect()
}

fn remembered(home: &std::path::Path, pdf: &[u8]) -> bool {
    app(home)
        .remembered_recognize_all(pdf, &Control::new(CancelToken::default()))
        .expect("opens")
}

const AUTOMATIC: [PageSource; 4] = [TextLayer, TextLayer, TextLayer, RecognizedText];
const EVERY_PAGE: [PageSource; 4] = [RecognizedText; 4];

#[test]
fn the_choice_is_off_until_an_export_makes_it() {
    let home = tempfile::tempdir().unwrap();
    assert!(!remembered(home.path(), &report()));
    assert_eq!(sources(&read(home.path(), &report())), AUTOMATIC);
}

#[test]
fn a_choice_made_with_an_export_recognizes_every_page_from_then_on() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), None, Some(true));
    assert!(remembered(home.path(), &report()));
    let later = read(home.path(), &report());
    assert_eq!(sources(&later), EVERY_PAGE);
    assert_eq!((later.stored_pages, later.converted_pages), (4, 0));
    // Exporting again without touching the option keeps it.
    export(home.path(), &report(), None, None);
    assert!(remembered(home.path(), &report()));
}

#[test]
fn turning_it_off_returns_each_page_to_the_automatic_choice() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), None, Some(true));
    export(home.path(), &report(), None, Some(false));
    assert!(!remembered(home.path(), &report()));
    let later = read(home.path(), &report());
    assert_eq!(sources(&later), AUTOMATIC);
    // The scan's recognition is the automatic choice's too, so nothing was done again.
    assert_eq!((later.stored_pages, later.converted_pages), (4, 0));
}

#[test]
fn a_range_export_makes_the_choice_for_the_whole_document() {
    let home = tempfile::tempdir().unwrap();
    read(home.path(), &report());
    export(home.path(), &report(), Some(&[2]), Some(true));
    let control = Control::new(CancelToken::default());
    let missing = app(home.path())
        .missing_pages(&report(), None, &control)
        .unwrap();
    // The text pages outside the range are wanted again; the scan is recognized already.
    assert_eq!(missing.pages, vec![1, 3]);
    assert_eq!(sources(&read(home.path(), &report())), EVERY_PAGE);

    // And back: a range export turns it off for the pages outside it too.
    export(home.path(), &report(), Some(&[1]), Some(false));
    assert_eq!(sources(&read(home.path(), &report())), AUTOMATIC);
}

#[test]
fn converting_the_remaining_pages_follows_the_remembered_choice() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), Some(&[1]), Some(true));
    let control = Control::new(CancelToken::default());
    let done = app(home.path())
        .store_pages(&report(), None, Limits::OCR, &control)
        .unwrap();
    assert_eq!(done.converted_pages, 3);
    assert_eq!(sources(&read(home.path(), &report())), EVERY_PAGE);
}

#[test]
fn a_converter_without_ocr_does_not_replace_recognized_pages_with_the_text_layer() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), Some(&[1]), Some(true));
    let text_only = || Converter::new(helper()).storing_in(Store::open(home.path().join("store")));
    let without = text_only()
        .convert(&report(), Some(&[1, 2]), Limits::TEXT_LAYER)
        .unwrap();
    assert_eq!(sources(&without), [RecognizedText]);
    assert_eq!(without.not_converted_pages(), vec![2]);
}

#[test]
fn cancelling_a_running_export_keeps_the_choice_and_one_cancelled_at_once_does_not() {
    let home = tempfile::tempdir().unwrap();
    let cancel = |when: u32| {
        let token = CancelToken::default();
        if when == 0 {
            token.cancel();
        }
        let control = Control::new(token.clone()).on_progress(|done| {
            if done == when {
                token.cancel();
            }
        });
        let destination = markdown_destination(&home.path().join("out.md")).unwrap();
        app(home.path())
            .choosing_recognize_all(Some(true))
            .export_controlled(&report(), None, Limits::OCR, &destination, &control)
            .unwrap_err();
    };
    cancel(0);
    assert!(!remembered(home.path(), &report()));
    cancel(1);
    assert!(remembered(home.path(), &report()));
    assert!(!home.path().join("out.md").exists());
}

fn encrypted(user: &str) -> Vec<u8> {
    use lopdf_helper::{Document, EncryptionState, EncryptionVersion, Object, Permissions};
    let mut document = Document::load_mem(&report()).unwrap();
    let id = Object::string_literal(b"0123456789abcdef".to_vec());
    document.trailer.set("ID", vec![id.clone(), id]);
    let state = EncryptionState::try_from(EncryptionVersion::V2 {
        document: &document,
        owner_password: "owner-secret",
        user_password: user,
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
fn a_password_protected_document_is_recognized_for_that_export_and_nothing_is_kept() {
    use monight_lib::markdown_rendition::Password;
    let home = tempfile::tempdir().unwrap();
    let pdf = encrypted("monight-test-password");
    let export = |choice| {
        let control = Control::new(CancelToken::default())
            .with_password(Password::new("monight-test-password"));
        let path = home.path().join("out.md");
        let _ = std::fs::remove_file(&path);
        let destination = markdown_destination(&path).unwrap();
        app(home.path())
            .choosing_recognize_all(choice)
            .export_controlled(&pdf, None, Limits::OCR, &destination, &control)
            .unwrap();
        std::fs::read_to_string(path).unwrap()
    };
    assert_eq!(export(Some(true)).matches("(OCR)").count(), 4);
    assert_eq!(export(None).matches("(OCR)").count(), 1);
    assert!(!home.path().join("store").exists());
    assert!(!remembered(home.path(), &pdf));
}

#[test]
fn an_encrypted_document_that_opens_without_a_password_remembers_like_any_other() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &encrypted(""), Some(&[1]), Some(true));
    assert!(remembered(home.path(), &encrypted("")));
}

/// Settings counts stored pages, so a choice alone is "Nothing is stored"; Clear forgets it.
#[test]
fn a_choice_with_no_stored_page_counts_as_nothing_and_clearing_forgets_it() {
    let home = tempfile::tempdir().unwrap();
    let token = CancelToken::default();
    token.cancel();
    let store = Store::open(home.path().join("store"));
    // Remembered before any page arrived, as when the reader cancels during the first one.
    let document = app(home.path())
        .convert(&report(), Some(&[]), Limits::OCR)
        .unwrap()
        .document
        .unwrap();
    store.set_recognize_all(&document, true).unwrap();
    let usage = store.usage();
    assert_eq!((usage.documents, usage.bytes), (0, 0));
    assert!(remembered(home.path(), &report()));
    store.clear().unwrap();
    assert!(!remembered(home.path(), &report()));
}
