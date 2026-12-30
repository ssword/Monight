//! Converting and storing a Document's remaining pages without writing a file, tested through
//! the Markdown Rendition module with the real helper and a temporary store.

use monight_lib::markdown_protocol::Limits;
use monight_lib::markdown_rendition::{
    CancelToken, Control, ConvertError, Converter, Store, StoredPages,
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
