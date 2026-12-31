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

/// Cancelled while the first page is being recognized: the choice is kept and no page is, so
/// Settings counts nothing and yet has something to clear.
#[test]
fn a_choice_with_no_stored_page_can_be_cleared_and_is_then_forgotten() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path().join("store"));
    let document = app(home.path())
        .convert(&report(), Some(&[]), Limits::OCR)
        .unwrap()
        .document
        .unwrap();
    store.clear().unwrap();
    let token = CancelToken::default();
    let control = Control::new(token.clone());
    let destination = markdown_destination(&home.path().join("out.md")).unwrap();
    std::thread::scope(|scope| {
        // Cancels as soon as the choice is on disk, which is before any page is converted.
        scope.spawn(|| {
            let started = std::time::Instant::now();
            while !store.recognize_all(&document) && started.elapsed().as_secs() < 60 {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            token.cancel();
        });
        app(home.path())
            .choosing_recognize_all(Some(true))
            // The first page never finishes, however fast the computer is.
            .with_helper_hook("spinAtPage=1")
            .export_controlled(&report(), None, Limits::OCR, &destination, &control)
            .unwrap_err();
    });
    assert!(remembered(home.path(), &report()));
    let usage = store.usage();
    assert_eq!((usage.documents, usage.bytes), (0, 0), "a page was stored");
    assert!(usage.clearable);

    store.clear().unwrap();

    assert!(!store.usage().clearable);
    assert!(!remembered(home.path(), &report()));
    assert_eq!(sources(&read(home.path(), &report())), AUTOMATIC);
}

/// The report with something more painted on one page: an edit of that page alone.
fn edited(pdf: &[u8], page: u32) -> Vec<u8> {
    let mut document = lopdf_helper::Document::load_mem(pdf).unwrap();
    let id = document.get_pages()[&page];
    document
        .add_page_contents(id, b"q 0 0 0 rg 5 5 3 3 re f Q".to_vec())
        .unwrap();
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn editing_a_page_keeps_the_choice_until_the_reader_changes_it() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), None, Some(true));
    let first = edited(&report(), 1);
    assert!(remembered(home.path(), &first));
    assert_eq!(sources(&read(home.path(), &first)), EVERY_PAGE);
    // Edit after edit, although each shares less with the one the choice was made on.
    let third = edited(&edited(&first, 2), 3);
    read(home.path(), &edited(&first, 2));
    assert!(remembered(home.path(), &third));
}

#[test]
fn turning_it_off_outlasts_an_earlier_version_that_had_it_on() {
    let home = tempfile::tempdir().unwrap();
    export(home.path(), &report(), None, Some(true));
    let second = edited(&report(), 1);
    export(home.path(), &second, None, Some(false));
    assert!(!remembered(home.path(), &second));
    assert_eq!(sources(&read(home.path(), &second)), AUTOMATIC);
    // The next edit shares more with the version it was turned off on.
    assert!(!remembered(home.path(), &edited(&second, 2)));
}

/// A 64 digit name, as page and Document digests are.
fn digest(number: u32) -> String {
    format!("{number:064x}")
}

/// What the store carries over to a Document with no choice of its own.
fn carried(store: &Store, pages: &[u32]) -> Option<bool> {
    let pages: Vec<String> = pages.iter().map(|&p| digest(p)).collect();
    let pages: Vec<&str> = pages.iter().map(String::as_str).collect();
    store.choice(&digest(999), &pages)
}

fn chosen(store: &Store, document: u32, pages: &[u32], choice: Option<bool>) {
    let pages: Vec<String> = pages.iter().map(|&p| digest(p)).collect();
    let pages: Vec<&str> = pages.iter().map(String::as_str).collect();
    if let Some(choice) = choice {
        store.set_recognize_all(&digest(document), choice).unwrap();
    }
    store.remember_document(&digest(document), pages.len() as u32, &pages);
}

#[test]
fn a_choice_is_carried_only_by_at_least_half_of_the_pages_and_never_by_one_shared_page() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path().join("store"));
    // Page 0 is a blank or letterhead page two unrelated Documents both have.
    chosen(&store, 1, &[0, 1], Some(true));
    assert_eq!(carried(&store, &[0, 2]), None);
    assert_eq!(carried(&store, &[0, 0, 2]), None);
    chosen(&store, 2, &[3, 4, 5, 6], Some(true));
    assert_eq!(carried(&store, &[3, 4, 10, 11, 12]), None, "two of five");
    assert_eq!(carried(&store, &[3, 4, 10, 11]), Some(true), "two of four");
}

#[test]
fn the_most_shared_record_wins_then_the_newest_and_one_never_chosen_says_nothing() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::open(home.path().join("store"));
    let later = || std::thread::sleep(std::time::Duration::from_millis(20));
    chosen(&store, 1, &[1, 2, 3], Some(false));
    later();
    chosen(&store, 2, &[1, 2, 9], Some(true));
    later();
    chosen(&store, 3, &[1, 2, 3], None);
    assert_eq!(carried(&store, &[1, 2, 3, 4]), Some(false), "most shared");
    assert_eq!(carried(&store, &[1, 2, 5]), Some(true), "then newest");
}

/// Records written before "never chosen" and "off" were told apart still read: off in one
/// of them was never a choice anyone is known to have made.
#[test]
fn a_record_written_before_the_choice_could_be_unset_still_reads() {
    use sha2::{Digest, Sha256};
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("store");
    std::fs::create_dir_all(&root).unwrap();
    let write = |document: u32, on: bool| {
        let body = format!(
            r#"{{"recognizeAll":{on},"pageCount":2,"pages":["{}","{}"],"automatic":null}}"#,
            digest(1),
            digest(2)
        );
        let mut file = b"MONPAGE1".to_vec();
        file.extend_from_slice(&Sha256::digest(body.as_bytes()));
        file.extend_from_slice(body.as_bytes());
        std::fs::write(root.join(format!("d-{}", digest(document))), file).unwrap();
    };
    let store = Store::open(&root);
    write(1, false);
    assert!(!store.recognize_all(&digest(1)));
    assert_eq!(carried(&store, &[1, 2]), None);
    write(2, true);
    assert!(store.recognize_all(&digest(2)));
    assert_eq!(carried(&store, &[1, 2]), Some(true));
}
