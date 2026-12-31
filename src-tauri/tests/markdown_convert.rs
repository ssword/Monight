//! Converting and storing a Document's remaining pages without writing a file, tested through
//! the Markdown Rendition module with the real helper and a temporary store.

use lopdf::{dictionary, Document, Object};
use monight_lib::markdown_protocol::Limits;
use monight_lib::markdown_rendition::{
    markdown_destination, CancelToken, Control, ConvertError, Converter, Store, StoredPages,
};

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("fixture")
}

fn report() -> Vec<u8> {
    fixture("markdown/mixed-report.pdf")
}

fn storing(folder: &std::path::Path) -> Converter {
    Converter::new(env!("CARGO_BIN_EXE_monight-md-helper").into())
        .storing_in(Store::open(folder.join("store")))
}

fn store_pages(
    converter: &Converter,
    pdf: &[u8],
    pages: Option<&[u32]>,
) -> Result<StoredPages, ConvertError> {
    converter.store_pages(
        pdf,
        pages,
        Limits::TEXT_LAYER,
        &Control::new(CancelToken::default()),
    )
}

fn missing(converter: &Converter, pdf: &[u8]) -> Vec<u32> {
    converter
        .missing_pages(pdf, None, &Control::new(CancelToken::default()))
        .expect("opens")
        .pages
}

#[test]
fn only_the_pages_not_already_stored_are_converted_and_only_counts_come_back() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());

    let first = store_pages(&converter, &report(), Some(&[2])).unwrap();
    assert_eq!((first.page_count, first.converted_pages), (4, 1));
    assert_eq!(missing(&converter, &report()), vec![1, 3, 4]);

    let rest = store_pages(&converter, &report(), None).unwrap();
    assert_eq!((rest.page_count, rest.converted_pages), (4, 2));
    // Page 4 is a scan, which this converter cannot recognize.
    assert_eq!(rest.not_converted, vec![4]);
    assert_eq!(rest.low_confidence, Vec::<u32>::new());
    assert_eq!(missing(&converter, &report()), vec![4]);
    assert_eq!(
        serde_json::to_value(&rest).unwrap(),
        serde_json::json!({
            "pageCount": 4,
            "convertedPages": 2,
            "notConverted": [4],
            "notStored": [],
            "lowConfidence": [],
        })
    );
}

#[test]
fn a_document_whose_text_may_not_be_stored_or_copied_is_refused() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    for (name, expected) in [
        (
            "protected-documents/password-encrypted.pdf",
            ConvertError::PasswordRequired,
        ),
        (
            "protected-documents/permission-restricted.pdf",
            ConvertError::CopyProhibited,
        ),
    ] {
        assert_eq!(
            store_pages(&converter, &fixture(name), None),
            Err(expected),
            "{name}"
        );
    }
    assert!(!home.path().join("store").exists());
}

/// A file where the store's folder should be, so that nothing can be written.
fn refusing_writes(folder: &std::path::Path) -> Converter {
    std::fs::write(folder.join("store"), b"not a folder").unwrap();
    storing(folder)
}

/// Makes the given pages too tangled to fingerprint, leaving their text as it was.
fn without_fingerprints(pdf: &[u8], numbers: &[u32]) -> Vec<u8> {
    let mut document = Document::load_mem(pdf).expect("loads");
    let mut chain = Object::Integer(0);
    for _ in 0..200 {
        chain = Object::Reference(document.add_object(dictionary! { "Deeper" => chain }));
    }
    let pages = document.get_pages();
    for number in numbers {
        document
            .get_dictionary_mut(pages[number])
            .expect("page")
            .set("Group", chain.clone());
    }
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).expect("saves");
    bytes
}

#[test]
fn pages_the_store_refuses_are_reported_as_converted_but_not_stored() {
    let home = tempfile::tempdir().unwrap();
    let converter = refusing_writes(home.path());

    let done = store_pages(&converter, &report(), None).unwrap();

    assert_eq!(done.converted_pages, 3);
    assert_eq!(done.not_stored, vec![1, 2, 3]);
    assert_eq!(done.not_converted, vec![4]);
    assert_eq!(missing(&converter, &report()), vec![1, 2, 3, 4]);
}

#[test]
fn a_page_that_could_not_be_written_is_reported_and_the_others_are_kept() {
    let home = tempfile::tempdir().unwrap();
    let converter = refusing_writes(home.path());
    // Writing works again once the first page has arrived.
    let control = Control::new(CancelToken::default()).on_progress(|done| {
        if done == 1 {
            std::fs::remove_file(home.path().join("store")).unwrap();
        }
    });

    let done = converter
        .store_pages(&report(), None, Limits::TEXT_LAYER, &control)
        .unwrap();

    assert_eq!(done.not_stored, vec![1]);
    assert_eq!(missing(&converter, &report()), vec![1, 4]);
}

#[test]
fn pages_without_a_fingerprint_are_reported_as_not_stored() {
    for (tangled, not_stored) in [(&[2][..], vec![2]), (&[1, 2, 3, 4], vec![1, 2, 3])] {
        let home = tempfile::tempdir().unwrap();
        let converter = storing(home.path());
        let pdf = without_fingerprints(&report(), tangled);

        let done = store_pages(&converter, &pdf, None).unwrap();

        assert_eq!(done.converted_pages, 3);
        assert_eq!(done.not_stored, not_stored);
        let mut still = not_stored.clone();
        still.push(4);
        assert_eq!(missing(&converter, &pdf), still);
    }
}

#[test]
fn an_export_succeeds_when_only_storing_fails() {
    let home = tempfile::tempdir().unwrap();
    let converter = refusing_writes(home.path());
    let file = home.path().join("report.md");
    let destination = markdown_destination(&file).unwrap();

    let outcome = converter
        .export(&report(), None, Limits::TEXT_LAYER, &destination)
        .unwrap();

    assert_eq!(outcome.not_converted, vec![4]);
    assert!(std::fs::read_to_string(file)
        .unwrap()
        .contains("<!-- Page 3 -->"));
}
