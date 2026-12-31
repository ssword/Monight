//! A scanned page with form fields filled in over it: the scan's text is only in its picture,
//! the field values only in the form. Tested through the Markdown Rendition module with the
//! real helper and the real OCR engine, on the scanned statement with a field added.

use lopdf_helper::{dictionary, Document, Object};
use monight_lib::markdown_protocol::{Limits, PageSource, PageStatus};
use monight_lib::markdown_rendition::{Converter, Rendition, Store};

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

fn scan() -> Vec<u8> {
    fixture("ocr/scanned-statement.pdf")
}

/// The PDF with an AcroForm text field on `page`, holding `value`.
fn with_field(pdf: &[u8], page: u32, value: &str) -> Vec<u8> {
    let mut document = Document::load_mem(pdf).unwrap();
    let page_id = document.get_pages()[&page];
    let field = document.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Widget", "FT" => "Tx",
        "T" => Object::string_literal("owner"), "V" => Object::string_literal(value),
        "Rect" => vec![30.into(), 30.into(), 200.into(), 50.into()], "P" => page_id,
    });
    document
        .get_dictionary_mut(page_id)
        .unwrap()
        .set("Annots", vec![Object::Reference(field)]);
    let form = dictionary! { "Fields" => vec![Object::Reference(field)] };
    let root = document
        .trailer
        .get(b"Root")
        .unwrap()
        .as_reference()
        .unwrap();
    document
        .get_dictionary_mut(root)
        .unwrap()
        .set("AcroForm", form);
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).unwrap();
    bytes
}

fn app(home: &std::path::Path) -> Converter {
    if let Err(message) = monight_lib::ocr_runtime::locate(&helper()) {
        panic!("OCR tests need the runtime files: {message}");
    }
    Converter::new(helper())
        .recognizing()
        .storing_in(Store::open(home.join("store")))
}

fn read(converter: &Converter, pdf: &[u8]) -> Rendition {
    converter
        .convert(pdf, Some(&[1]), Limits::OCR)
        .expect("converts")
}

fn assert_recognized_with_value(rendition: &Rendition, value: &str) {
    let page = &rendition.pages[0];
    assert_eq!(page.status, PageStatus::Converted);
    assert_eq!(page.source, Some(PageSource::RecognizedText));
    assert!(
        page.markdown.contains("Harbour Account"),
        "{}",
        page.markdown
    );
    assert_eq!(page.markdown.matches(value).count(), 1, "{}", page.markdown);
}

#[test]
fn a_scan_with_a_filled_in_field_is_recognized_and_keeps_the_value() {
    let home = tempfile::tempdir().unwrap();
    let rendition = read(&app(home.path()), &with_field(&scan(), 1, "Alice Quay"));
    assert_recognized_with_value(&rendition, "Alice Quay");
    assert!(!rendition.pages[0].forced);
}

#[test]
fn a_changed_value_on_a_recognized_page_converts_that_page_again() {
    let home = tempfile::tempdir().unwrap();
    let converter = app(home.path());
    read(&converter, &with_field(&scan(), 1, "Alice Quay"));
    let again = read(&converter, &with_field(&scan(), 1, "Alice Quay"));
    assert_eq!((again.stored_pages, again.converted_pages), (1, 0));
    let changed = read(&converter, &with_field(&scan(), 1, "Brian Pier"));
    assert_eq!((changed.stored_pages, changed.converted_pages), (0, 1));
    assert_recognized_with_value(&changed, "Brian Pier");
    assert!(!changed.pages[0].markdown.contains("Alice Quay"));
}

/// pdf-inspector 1.27.2 takes a scan for a text page when its picture is under 500,000 pixels
/// (or in small strips) and a field is filled in: the value is then the page's only "text".
/// Page 4 of the report is such a page: a full-page picture of 64 by 64 pixels.
fn low_resolution_scan_with_a_field() -> Vec<u8> {
    with_field(&fixture("markdown/mixed-report.pdf"), 4, "Alice Quay")
}

#[test]
fn a_scan_the_converter_takes_for_a_text_page_because_of_a_field_is_recognized() {
    let home = tempfile::tempdir().unwrap();
    let rendition = app(home.path())
        .convert(&low_resolution_scan_with_a_field(), Some(&[4]), Limits::OCR)
        .unwrap();
    let page = &rendition.pages[0];
    assert_eq!(
        page.source,
        Some(PageSource::RecognizedText),
        "{}",
        page.markdown
    );
    assert!(page.markdown.contains("Alice Quay"), "{}", page.markdown);
}

#[test]
fn without_ocr_such_a_scan_is_not_converted_rather_than_only_its_value() {
    let rendition = Converter::new(helper())
        .convert(&low_resolution_scan_with_a_field(), Some(&[4]), Limits::OCR)
        .unwrap();
    assert_eq!(rendition.pages[0].status, PageStatus::NotConverted);
}

#[test]
fn a_text_page_with_a_filled_in_field_stays_a_text_page() {
    let home = tempfile::tempdir().unwrap();
    let report = with_field(&fixture("markdown/mixed-report.pdf"), 3, "Alice Quay");
    let rendition = app(home.path())
        .convert(&report, Some(&[3]), Limits::OCR)
        .unwrap();
    let page = &rendition.pages[0];
    assert_eq!(
        page.source,
        Some(PageSource::TextLayer),
        "{}",
        page.markdown
    );
    assert!(page.markdown.contains("Alice Quay"));
}

#[test]
fn recognizing_every_page_keeps_the_values_of_a_text_page_too() {
    let home = tempfile::tempdir().unwrap();
    let report = with_field(&fixture("markdown/mixed-report.pdf"), 3, "Alice Quay");
    let rendition = app(home.path())
        .recognizing_every_page()
        .convert(&report, Some(&[3]), Limits::OCR)
        .unwrap();
    let page = &rendition.pages[0];
    assert_eq!(page.source, Some(PageSource::RecognizedText));
    assert!(page.markdown.contains("Field Notes"), "{}", page.markdown);
    assert_eq!(
        page.markdown.matches("Alice Quay").count(),
        1,
        "{}",
        page.markdown
    );
}
