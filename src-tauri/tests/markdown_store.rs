//! Stored pages of a Markdown Rendition, tested through the Markdown Rendition module with the
//! real helper and a temporary store: what a request returns and how much work it did, never
//! how the store lays out its files.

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

fn report() -> Vec<u8> {
    fixture("markdown/mixed-report.pdf")
}

/// A converter that keeps its pages in `folder`.
fn storing(folder: &std::path::Path) -> Converter {
    Converter::new(helper()).storing_in(Store::open(folder.join("store")))
}

fn convert(converter: &Converter, pdf: &[u8], pages: Option<&[u32]>) -> Rendition {
    converter
        .convert(pdf, pages, Limits::TEXT_LAYER)
        .expect("converts")
}

#[test]
fn a_second_request_for_the_same_document_converts_nothing() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());

    let first = convert(&converter, &report(), None);
    assert_eq!((first.stored_pages, first.converted_pages), (0, 3));

    let second = convert(&converter, &report(), None);
    assert_eq!((second.stored_pages, second.converted_pages), (3, 0));
    assert_eq!(second.pages, first.pages);
    assert_eq!(second.pages[3].status, PageStatus::NotConverted);
}

// ---- helpers for rewriting and damaging PDFs ----

use lopdf_helper::{dictionary, Dictionary, Document, Object, Stream};

fn load(pdf: &[u8]) -> Document {
    Document::load_mem(pdf).expect("loads")
}

fn save(mut document: Document) -> Vec<u8> {
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).expect("saves");
    bytes
}

fn reversed(object: &mut Object) {
    match object {
        Object::Dictionary(dictionary) => reverse_dictionary(dictionary),
        Object::Stream(stream) => reverse_dictionary(&mut stream.dict),
        Object::Array(items) => items.iter_mut().for_each(reversed),
        _ => {}
    }
}

fn reverse_dictionary(dictionary: &mut Dictionary) {
    let mut entries: Vec<_> = dictionary
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    entries.reverse();
    *dictionary = Dictionary::new();
    for (key, mut value) in entries {
        reversed(&mut value);
        dictionary.set(key, value);
    }
}

/// What another writer might do to the same pages: new object numbers, the opposite order of
/// every dictionary's entries, and streams stored with a different compression.
fn rewritten(pdf: &[u8], compress: bool) -> Vec<u8> {
    let mut document = load(pdf);
    document.decompress();
    document.renumber_objects_with(5000);
    for object in document.objects.values_mut() {
        reversed(object);
    }
    if compress {
        document.compress();
    }
    save(document)
}

/// The same PDF with the given page's first content stream changed.
fn with_page_edited(pdf: &[u8], page: u32) -> Vec<u8> {
    let mut document = load(pdf);
    let id = document.get_pages()[&page];
    let content = document.get_page_contents(id)[0];
    let Object::Stream(stream) = document.get_object_mut(content).unwrap() else {
        panic!("a stream")
    };
    let mut plain = stream.get_plain_content().unwrap();
    plain.extend_from_slice(b"\n% edited\n");
    stream.set_plain_content(plain);
    save(document)
}

fn with_rotation(pdf: &[u8], page: u32, degrees: i64) -> Vec<u8> {
    let mut document = load(pdf);
    let id = document.get_pages()[&page];
    document
        .get_dictionary_mut(id)
        .unwrap()
        .set("Rotate", degrees);
    save(document)
}

/// Every file in the store folder, with its bytes.
fn store_files(home: &std::path::Path) -> Vec<(std::path::PathBuf, Vec<u8>)> {
    let Ok(entries) = std::fs::read_dir(home.join("store")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|e| e.path().is_file())
        .map(|e| (e.path(), std::fs::read(e.path()).unwrap()))
        .collect()
}

fn counts(rendition: &Rendition) -> (u32, u32) {
    (rendition.stored_pages, rendition.converted_pages)
}

// ---- stored pages are used, and only what is missing is converted ----

#[test]
fn a_cancelled_request_keeps_the_pages_that_arrived_and_the_next_one_converts_the_rest() {
    use monight_lib::markdown_rendition::{CancelToken, Control, ConvertError};
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let token = CancelToken::default();
    let control = Control::new(token.clone()).on_progress(|done| {
        if done == 2 {
            token.cancel();
        }
    });
    let cancelled = converter.convert_controlled(&report(), None, Limits::TEXT_LAYER, &control);
    assert!(matches!(cancelled, Err(ConvertError::Cancelled)));

    let next = convert(&converter, &report(), None);
    assert_eq!(counts(&next), (2, 1));
}

#[test]
fn a_request_that_crashes_stores_nothing_and_leaves_the_store_usable() {
    use monight_lib::markdown_rendition::ConvertError;
    let home = tempfile::tempdir().unwrap();
    let crashing = storing(home.path());
    let crashed = crashing.convert_with_test_hook(&report(), Limits::TEXT_LAYER, "abort");
    assert!(matches!(crashed, Err(ConvertError::Crashed)));
    let after = convert(&storing(home.path()), &report(), None);
    assert_eq!(counts(&after), (0, 3));
    assert_eq!(
        counts(&convert(&storing(home.path()), &report(), None)),
        (3, 0)
    );
}

#[test]
fn a_page_still_to_convert_is_reported_without_converting_anything() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let control = Control::new(CancelToken::default());
    let before = converter.missing_pages(&report(), None, &control).unwrap();
    assert_eq!((before.page_count, before.pages), (4, vec![1, 2, 3, 4]));
    convert(&converter, &report(), Some(&[1, 3]));
    let after = converter.missing_pages(&report(), None, &control).unwrap();
    assert_eq!(after.pages, vec![2, 4]);
    let asked = converter
        .missing_pages(&report(), Some(&[3, 2]), &control)
        .unwrap();
    assert_eq!(asked.pages, vec![2]);
    assert_eq!(
        store_files(home.path()).len(),
        3,
        "two pages and the Document: asking converted nothing"
    );
}

#[test]
fn progress_counts_stored_pages_as_done_at_once() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), Some(&[1, 2]));
    let seen = std::sync::Mutex::new(Vec::new());
    let control = Control::new(CancelToken::default()).on_progress(|done| {
        seen.lock().unwrap().push(done);
    });
    converter
        .convert_controlled(&report(), None, Limits::TEXT_LAYER, &control)
        .unwrap();
    assert_eq!(*seen.lock().unwrap(), vec![2, 3, 4]);
}

// ---- a page is found again when the file changed around it ----

#[test]
fn stored_pages_are_found_again_after_the_file_is_rewritten_by_another_writer() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let original = convert(&converter, &report(), None);
    for compress in [false, true] {
        let again = convert(&converter, &rewritten(&report(), compress), None);
        assert_eq!(counts(&again), (3, 0), "compress={compress}");
        assert_eq!(again.pages, original.pages);
        assert_eq!(again.document, original.document);
    }
}

#[test]
fn only_the_page_whose_content_changed_is_converted_again() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), None);
    let edited = convert(&converter, &with_page_edited(&report(), 2), None);
    assert_eq!(counts(&edited), (2, 1));
}

#[test]
fn a_resource_a_page_uses_is_part_of_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), None);
    let mut document = load(&report());
    let id = document.get_pages()[&3];
    let font = {
        let resources = document.get_page_resources(id).unwrap().0.unwrap().clone();
        let fonts = resources.get(b"Font").unwrap().as_dict().unwrap().clone();
        fonts.iter().next().unwrap().1.as_reference().unwrap()
    };
    document
        .get_dictionary_mut(font)
        .unwrap()
        .set("BaseFont", Object::Name(b"Courier".to_vec()));
    let changed = convert(&converter, &save(document), None);
    // The font may be shared with other pages: those that use it are converted again too.
    assert!(changed.converted_pages >= 1, "{:?}", counts(&changed));
    assert!(
        changed.stored_pages < 3,
        "a page using the changed font was kept: {:?}",
        counts(&changed)
    );
}

#[test]
fn the_page_boxes_are_part_of_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), None);
    let mut document = load(&report());
    let id = document.get_pages()[&1];
    document
        .get_dictionary_mut(id)
        .unwrap()
        .set("CropBox", vec![0.into(), 0.into(), 300.into(), 300.into()]);
    let cropped = convert(&converter, &save(document), None);
    assert_eq!(counts(&cropped), (2, 1));
}

/// A small PDF built page by page: every page draws its own line with one shared font. With
/// `inherit`, the page tree holds the resources and the boxes, as many writers do.
fn built(lines: &[&str], inherit: bool, font: &str) -> (Document, Vec<lopdf_helper::ObjectId>) {
    let mut document = Document::with_version("1.5");
    let pages_id = document.new_object_id();
    let font_id = document.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => Object::Name(font.as_bytes().to_vec()),
    });
    let resources = dictionary! { "Font" => dictionary! { "F1" => font_id } };
    let mut kids = Vec::new();
    let mut ids = Vec::new();
    for line in lines {
        let content = format!("BT /F1 14 Tf 72 700 Td ({line}) Tj ET");
        let content_id = document.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let mut page = dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content_id,
        };
        if !inherit {
            page.set("Resources", resources.clone());
            page.set("MediaBox", vec![0.into(), 0.into(), 612.into(), 792.into()]);
        }
        let id = document.add_object(page);
        kids.push(Object::Reference(id));
        ids.push(id);
    }
    let mut tree = dictionary! {
        "Type" => "Pages", "Kids" => kids, "Count" => lines.len() as i64,
    };
    if inherit {
        tree.set("Resources", resources);
        tree.set("MediaBox", vec![0.into(), 0.into(), 612.into(), 792.into()]);
    }
    document.objects.insert(pages_id, Object::Dictionary(tree));
    let catalog = document.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    document.trailer.set("Root", catalog);
    (document, ids)
}

const LINES: [&str; 3] = [
    "First page about harbours",
    "Second page about tides",
    "Third page about lighthouses",
];

#[test]
fn a_page_means_the_same_whether_its_resources_are_its_own_or_inherited() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let own = convert(&converter, &save(built(&LINES, false, "Helvetica").0), None);
    assert_eq!(counts(&own), (0, 3));
    let inherited = convert(&converter, &save(built(&LINES, true, "Helvetica").0), None);
    assert_eq!(counts(&inherited), (3, 0));
}

#[test]
fn a_font_inherited_from_the_page_tree_is_part_of_each_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &save(built(&LINES, true, "Helvetica").0), None);
    let other = convert(&converter, &save(built(&LINES, true, "Courier").0), None);
    assert_eq!(counts(&other), (0, 3));
}

#[test]
fn a_nested_form_and_an_image_a_page_uses_are_part_of_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let with_image = |pixel: u8| {
        let (mut document, ids) = built(&LINES, false, "Helvetica");
        let image = document.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image", "Width" => 1, "Height" => 1,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
            },
            vec![pixel],
        ));
        let inner = document.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 1.into(), 1.into()],
                "Resources" => dictionary! { "XObject" => dictionary! { "Im1" => image } },
            },
            b"/Im1 Do".to_vec(),
        ));
        let outer = document.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 1.into(), 1.into()],
                "Resources" => dictionary! { "XObject" => dictionary! { "Inner" => inner } },
            },
            b"/Inner Do".to_vec(),
        ));
        let page = document.get_dictionary_mut(ids[1]).unwrap();
        let mut resources = page.get(b"Resources").unwrap().as_dict().unwrap().clone();
        resources.set("XObject", dictionary! { "Outer" => outer });
        page.set("Resources", resources);
        save(document)
    };
    convert(&converter, &with_image(0), None);
    assert_eq!(counts(&convert(&converter, &with_image(0), None)), (3, 0));
    // One byte of the innermost image changes only the page that draws it.
    assert_eq!(counts(&convert(&converter, &with_image(255), None)), (2, 1));
}

#[test]
fn annotations_are_not_part_of_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &save(built(&LINES, false, "Helvetica").0), None);
    let (mut document, ids) = built(&LINES, false, "Helvetica");
    let note = document.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Text", "Rect" => vec![10.into(), 10.into(), 30.into(), 30.into()],
        "Contents" => Object::string_literal("a note"), "P" => ids[0],
    });
    document
        .get_dictionary_mut(ids[0])
        .unwrap()
        .set("Annots", vec![Object::Reference(note)]);
    assert_eq!(counts(&convert(&converter, &save(document), None)), (3, 0));
}

// ---- Monight's own saves, through the save module ----

/// The fixture PDFs are what the embedded editor really wrote: an original, the same page with
/// a highlight and a note, and the same page rotated.
fn native(name: &str) -> Vec<u8> {
    fixture(&format!("native-annotations/{name}.pdf"))
}

/// Writes the editor's bytes over the file exactly as Monight's save does, and reads back what
/// is now on disk.
fn saved_over(path: &std::path::Path, original: &[u8], edited: &[u8]) -> Vec<u8> {
    use monight_lib::pdf_save::PdfSave;
    std::fs::write(path, original).unwrap();
    let writer = PdfSave::default();
    let token = writer.capture_source(path, original).unwrap();
    writer.write_original(&token, edited).unwrap();
    std::fs::read(path).unwrap()
}

#[test]
fn a_highlight_and_a_note_saved_by_monight_keep_the_stored_pages() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let original = native("original");
    let first = convert(&converter, &original, None);
    assert_eq!(first.converted_pages, first.page_count);

    let path = home.path().join("reading.pdf");
    let on_disk = saved_over(&path, &original, &native("annotated"));
    assert_ne!(on_disk, original, "the save rewrote the file");
    let after = convert(&converter, &on_disk, None);
    assert_eq!(counts(&after), (first.page_count, 0));
    assert_eq!(after.document, first.document);

    // Saving again with the annotations removed, then moving the file, changes nothing.
    let on_disk = saved_over(&path, &on_disk, &native("deleted"));
    let moved = home.path().join("moved elsewhere.pdf");
    std::fs::rename(&path, &moved).unwrap();
    let after = convert(&converter, &std::fs::read(&moved).unwrap(), None);
    assert_eq!(counts(&after), (first.page_count, 0));
    assert_eq!(after.pages, first.pages);
    let _ = on_disk;
}

#[test]
fn rotating_a_text_page_in_monight_keeps_its_stored_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let original = native("original");
    let first = convert(&converter, &original, None);
    let path = home.path().join("reading.pdf");
    let on_disk = saved_over(&path, &original, &native("rotated"));
    let rotated = convert(&converter, &on_disk, None);
    assert_eq!(counts(&rotated), (first.page_count, 0));
    assert_eq!(rotated.pages, first.pages);
}

#[test]
fn a_document_keeps_its_identity_across_saves_and_differs_from_another() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let ids: Vec<_> = ["original", "annotated", "rotated", "deleted"]
        .iter()
        .map(|name| convert(&converter, &native(name), None).document)
        .collect();
    assert!(ids[0].is_some());
    assert!(ids.iter().all(|id| *id == ids[0]), "{ids:?}");
    assert_ne!(convert(&converter, &report(), None).document, ids[0]);
}

#[test]
fn the_remembered_choice_to_recognize_all_pages_follows_the_document() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let store = Store::open(home.path().join("store"));
    let document = convert(&converter, &native("original"), None)
        .document
        .unwrap();
    assert!(!store.recognize_all(&document));
    store.set_recognize_all(&document, true).unwrap();
    // After an annotation save and a rename, converting again leaves the choice as it was.
    let saved = convert(&converter, &native("annotated"), None)
        .document
        .unwrap();
    assert_eq!(saved, document);
    assert!(store.recognize_all(&saved));
    store.set_recognize_all(&document, false).unwrap();
    assert!(!store.recognize_all(&saved));
}

#[test]
fn pages_survive_the_saves_of_other_readers_that_rewrite_the_whole_file() {
    // Real files: the same two pages as saved by Monight, Preview and Acrobat with highlights
    // and comments, each of which renumbers objects and recompresses streams.
    let verified = "highlight-verification";
    for edited in [
        "monight-created-snapshot",
        "preview-edited-snapshot",
        "acrobat-edited-snapshot",
        "preview-origin-monight-final",
    ] {
        let home = tempfile::tempdir().unwrap();
        let converter = storing(home.path());
        let first = convert(&converter, &fixture(&format!("{verified}/input.pdf")), None);
        let after = convert(
            &converter,
            &fixture(&format!("{verified}/{edited}.pdf")),
            None,
        );
        assert_eq!(counts(&first), (0, 2), "{edited}");
        assert_eq!(counts(&after), (2, 0), "{edited}");
    }
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let rotation = "page-rotation-verification";
    let before = convert(
        &converter,
        &fixture(&format!("{rotation}/preview-rotation-monight-final.pdf")),
        None,
    );
    let after = convert(
        &converter,
        &fixture(&format!(
            "{rotation}/preview-rotation-highlight-note-removed.pdf"
        )),
        None,
    );
    assert_eq!((counts(&before), counts(&after)), ((0, 3), (3, 0)));
}

// ---- a page is stored only under the rules that make its text current ----

fn recognizing(home: &std::path::Path) -> Converter {
    let helper: std::path::PathBuf = helper();
    if let Err(message) = monight_lib::ocr_runtime::locate(&helper) {
        panic!(
            "OCR tests need the runtime files: {message}.\nFetch them with: {}",
            monight_lib::ocr_runtime::FETCH_COMMAND
        );
    }
    Converter::new(helper)
        .recognizing()
        .storing_in(Store::open(home.join("store")))
}

fn convert_ocr(converter: &Converter, pdf: &[u8], pages: Option<&[u32]>) -> Rendition {
    converter
        .convert(pdf, pages, Limits::OCR)
        .expect("converts")
}

#[test]
fn a_page_that_needs_ocr_is_not_stored_by_a_converter_that_cannot_recognize_it() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    let home = tempfile::tempdir().unwrap();
    let text_only = storing(home.path());
    let first = convert(&text_only, &report(), None);
    assert_eq!(counts(&first), (0, 3));
    assert_eq!(first.pages[3].status, PageStatus::NotConverted);
    let control = Control::new(CancelToken::default());
    assert_eq!(
        text_only
            .missing_pages(&report(), None, &control)
            .unwrap()
            .pages,
        vec![4]
    );

    // Recognizing converts the one page that is missing, and a converter that cannot recognize
    // then uses what was recognized.
    let recognizing = recognizing(home.path());
    let second = convert_ocr(&recognizing, &report(), None);
    assert_eq!(counts(&second), (3, 1));
    assert_eq!(second.pages[3].status, PageStatus::Converted);
    let third = convert(&text_only, &report(), None);
    assert_eq!(counts(&third), (4, 0));
    assert_eq!(third.pages[3], second.pages[3]);
    assert!(text_only
        .missing_pages(&report(), None, &control)
        .unwrap()
        .pages
        .is_empty());
}

#[cfg(debug_assertions)]
#[test]
fn a_converter_update_refreshes_text_pages_and_an_ocr_update_refreshes_recognized_pages() {
    let home = tempfile::tempdir().unwrap();
    let now = recognizing(home.path());
    assert_eq!(counts(&convert_ocr(&now, &report(), None)), (0, 4));
    assert_eq!(counts(&convert_ocr(&now, &report(), None)), (4, 0));

    // A new converter: the three text pages are converted again, the recognized one is not.
    let updated = recognizing(home.path()).with_helper_hook("converter=pdf-inspector 99.0.0");
    assert_eq!(counts(&convert_ocr(&updated, &report(), None)), (1, 3));

    // New OCR page handling: the recognized page is converted again, the text pages are not.
    let handled =
        recognizing(home.path()).with_helper_hook("converter=pdf-inspector 99.0.0;ocrhandling=77");
    assert_eq!(counts(&convert_ocr(&handled, &report(), None)), (3, 1));
    assert_eq!(counts(&convert_ocr(&handled, &report(), None)), (4, 0));
}

#[test]
fn rotating_a_page_converts_it_again_only_when_it_was_recognized() {
    let home = tempfile::tempdir().unwrap();
    let converter = recognizing(home.path());
    let first = convert_ocr(&converter, &report(), None);
    assert_eq!(counts(&first), (0, 4));
    // Page 3 is a text page and page 4 a scan.
    let rotated_text = convert_ocr(&converter, &with_rotation(&report(), 3, 90), None);
    assert_eq!(counts(&rotated_text), (4, 0));
    let rotated_scan = convert_ocr(&converter, &with_rotation(&report(), 4, 90), None);
    assert_eq!(counts(&rotated_scan), (3, 1));
    // Turned back, the result recognized at that rotation is still there.
    let upright = convert_ocr(&converter, &report(), None);
    assert_eq!(counts(&upright), (4, 0));
}

#[test]
fn going_back_to_the_automatic_choice_converts_a_page_recognized_only_because_all_were() {
    let home = tempfile::tempdir().unwrap();
    let signed = fixture("protected-documents/digitally-signed.pdf");
    let automatic = recognizing(home.path());
    let everything = recognizing(home.path()).recognizing_every_page();
    assert_eq!(
        counts(&convert_ocr(&automatic, &signed, Some(&[1]))),
        (0, 1)
    );
    let forced = convert_ocr(&everything, &signed, Some(&[1]));
    assert_eq!(
        counts(&forced),
        (0, 1),
        "the Text Layer result is not enough"
    );
    assert_eq!(forced.pages[0].source, Some(PageSource::RecognizedText));
    assert_eq!(
        counts(&convert_ocr(&everything, &signed, Some(&[1]))),
        (1, 0)
    );
    let back = convert_ocr(&automatic, &signed, Some(&[1]));
    assert_eq!(
        counts(&back),
        (0, 1),
        "the mistaken OCR run is not permanent"
    );
    assert_eq!(back.pages[0].source, Some(PageSource::TextLayer));
}

#[test]
fn a_scan_recognized_with_every_page_is_kept_when_going_back_to_automatic() {
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-statement.pdf");
    let automatic = recognizing(home.path());
    let everything = recognizing(home.path()).recognizing_every_page();
    assert_eq!(counts(&convert_ocr(&everything, &scan, Some(&[1]))), (0, 1));
    assert_eq!(counts(&convert_ocr(&automatic, &scan, Some(&[1]))), (1, 0));
    assert_eq!(counts(&convert_ocr(&everything, &scan, Some(&[1]))), (1, 0));
}

// ---- password-protected Documents leave nothing ----

fn with_password(password: &str) -> monight_lib::markdown_rendition::Control<'static> {
    use monight_lib::markdown_rendition::{CancelToken, Control, Password};
    Control::new(CancelToken::default()).with_password(Password::new(password))
}

const PASSWORD: &str = "monight-test-password";

#[test]
fn nothing_of_a_password_protected_document_is_written_not_even_a_name() {
    let home = tempfile::tempdir().unwrap();
    let converter = recognizing(home.path());
    let text = fixture("protected-documents/password-encrypted.pdf");
    let scan = fixture("ocr/scanned-password-encrypted.pdf");
    for (pdf, pages) in [(&text, None), (&scan, Some(&[1u32][..]))] {
        for _ in 0..2 {
            let rendition = converter
                .convert_controlled(pdf, pages, Limits::OCR, &with_password(PASSWORD))
                .expect("converts");
            assert!(rendition.password_protected);
            assert!(rendition.converted_pages >= 1);
            assert_eq!((rendition.stored_pages, rendition.document), (0, None));
        }
    }
    let missing = converter
        .missing_pages(&text, None, &with_password(PASSWORD))
        .unwrap();
    assert!(missing.password_protected);
    assert_eq!(missing.pages.len(), 3);
    assert_eq!(missing.document, None);
    // Every file in the store folder, and anywhere else under the temporary home.
    let everything: Vec<_> = walk(home.path());
    assert!(everything.is_empty(), "files were written: {everything:?}");
}

fn walk(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(walk(&path));
        } else {
            found.push(path);
        }
    }
    found
}

fn encrypted_report(user: &str) -> Vec<u8> {
    use lopdf_helper::{EncryptionState, EncryptionVersion, Permissions};
    let mut document = load(&report());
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
    save(document)
}

#[test]
fn an_encrypted_document_that_opens_without_a_password_is_stored_like_any_other() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let first = convert(&converter, &encrypted_report(""), None);
    assert!(!first.password_protected);
    assert_eq!(counts(&first), (0, 3));
    assert_eq!(
        counts(&convert(&converter, &encrypted_report(""), None)),
        (3, 0)
    );
    // It is the same Document as its unencrypted self.
    assert_eq!(counts(&convert(&converter, &report(), None)), (3, 0));
}

// ---- the store is private, tolerant and shared safely ----

#[cfg(unix)]
#[test]
fn the_store_is_private_to_its_owner() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    convert(&storing(home.path()), &report(), None);
    let mode =
        |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&home.path().join("store")), 0o700);
    let files = store_files(home.path());
    assert!(!files.is_empty());
    for (path, _) in files {
        assert_eq!(mode(&path), 0o600, "{path:?}");
    }
}

#[test]
fn no_staged_file_is_left_behind_and_no_name_or_path_is_written() {
    let home = tempfile::tempdir().unwrap();
    let named = home.path().join("Private Tax Return 2026.pdf");
    std::fs::write(&named, report()).unwrap();
    convert(&storing(home.path()), &std::fs::read(&named).unwrap(), None);
    for (path, bytes) in store_files(home.path()) {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("p-") || name.starts_with("d-"), "{name}");
        for needle in [
            &b"Tax Return"[..],
            b"Private",
            home.path().to_string_lossy().as_bytes(),
        ] {
            assert!(
                !bytes.windows(needle.len()).any(|w| w == needle),
                "{name} holds {:?}",
                String::from_utf8_lossy(needle)
            );
        }
    }
}

#[test]
fn damaged_stored_pages_are_converted_again_without_an_error() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let first = convert(&converter, &report(), None);
    for (index, (path, bytes)) in store_files(home.path()).into_iter().enumerate() {
        match index % 4 {
            0 => std::fs::write(&path, &bytes[..bytes.len() / 2]).unwrap(),
            1 => std::fs::write(&path, b"").unwrap(),
            2 => {
                let mut flipped = bytes.clone();
                let at = flipped.len() - 5;
                flipped[at] ^= 0x55;
                std::fs::write(&path, flipped).unwrap();
            }
            _ => std::fs::write(&path, vec![0xff; 300]).unwrap(),
        }
    }
    let again = convert(&converter, &report(), None);
    assert_eq!(counts(&again), (0, 3));
    assert_eq!(again.pages, first.pages);
    assert_eq!(counts(&convert(&converter, &report(), None)), (3, 0));
}

#[test]
fn a_stored_page_copied_under_another_content_name_is_not_trusted() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), None);
    let mut pages: Vec<_> = store_files(home.path())
        .into_iter()
        .filter(|(p, _)| p.file_name().unwrap().to_string_lossy().starts_with("p-"))
        .collect();
    pages.sort();
    // Page files swap names: each now holds another page's text.
    std::fs::write(&pages[0].0, &pages[1].1).unwrap();
    let again = convert(&converter, &report(), None);
    assert_eq!(counts(&again), (2, 1));
}

#[test]
fn two_requests_at_once_share_the_store_safely() {
    let home = tempfile::tempdir().unwrap();
    let reference = convert(&storing(home.path()), &report(), None);
    let other = tempfile::tempdir().unwrap();
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..6)
            .map(|_| {
                scope.spawn(|| {
                    // Every thread is its own reader of the same folder, like another window.
                    let converter = storing(other.path());
                    (0..3)
                        .map(|_| convert(&converter, &report(), None))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for job in jobs {
            for rendition in job.join().unwrap() {
                assert_eq!(rendition.pages, reference.pages);
            }
        }
    });
    assert_eq!(
        counts(&convert(&storing(other.path()), &report(), None)),
        (3, 0)
    );
}

// ---- hostile PDFs ----

/// A zlib stream that inflates to `length` zero bytes, written by hand so building it is cheap.
fn zeros_inflating_to(length: u64) -> Vec<u8> {
    struct Bits(Vec<u8>, u32);
    impl Bits {
        fn bit(&mut self, bit: u32) {
            if self.1 % 8 == 0 {
                self.0.push(0);
            }
            *self.0.last_mut().unwrap() |= (bit as u8) << (self.1 % 8);
            self.1 += 1;
        }
        fn code(&mut self, code: u32, bits: u32) {
            for shift in (0..bits).rev() {
                self.bit((code >> shift) & 1);
            }
        }
    }
    let mut out = Bits(vec![0x78, 0x01], 16);
    out.bit(1); // last block
    out.bit(1); // fixed codes
    out.bit(0);
    out.code(0x30, 8); // a literal zero
    let mut left = length - 1;
    while left >= 258 {
        out.code(0b1100_0101, 8); // length 258
        out.code(0, 5); // distance 1
        left -= 258;
    }
    for _ in 0..left {
        out.code(0x30, 8);
    }
    out.code(0, 7); // end of block
    let mut bytes = out.0;
    let adler = (((length % 65521) as u32) << 16) | 1;
    bytes.extend_from_slice(&adler.to_be_bytes());
    bytes
}

fn with_resource_added(
    pdf: &[u8],
    page: u32,
    add: impl FnOnce(&mut Document) -> Object,
) -> Vec<u8> {
    let mut document = load(pdf);
    let id = document.get_pages()[&page];
    let extra = add(&mut document);
    let page = document.get_dictionary_mut(id).unwrap();
    let mut resources = page.get(b"Resources").unwrap().as_dict().unwrap().clone();
    resources.set("Extra", extra);
    page.set("Resources", resources);
    save(document)
}

#[test]
fn reference_cycles_and_missing_objects_do_not_stop_a_page_from_being_stored() {
    let hostile = with_resource_added(&built_bytes(), 2, |document| {
        let (a, b) = (document.new_object_id(), document.new_object_id());
        let (x, y) = (document.new_object_id(), document.new_object_id());
        document.objects.insert(
            a,
            Object::Dictionary(dictionary! {
                "Itself" => a, "Next" => b, "Gone" => Object::Reference((9999, 0)),
            }),
        );
        document
            .objects
            .insert(b, Object::Dictionary(dictionary! { "Back" => a }));
        document.objects.insert(x, Object::Reference(y));
        document.objects.insert(y, Object::Reference(x));
        Object::Dictionary(dictionary! { "A" => a, "Loop" => x })
    });
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    assert_eq!(counts(&convert(&converter, &hostile, None)), (0, 3));
    assert_eq!(counts(&convert(&converter, &hostile, None)), (3, 0));
}

fn built_bytes() -> Vec<u8> {
    save(built(&LINES, false, "Helvetica").0)
}

#[test]
fn a_page_pointing_back_at_the_page_tree_is_not_made_of_the_other_pages() {
    let pointing = |note: &str| {
        let mut document = load(&built_bytes());
        let ids: Vec<_> = document.get_pages().values().copied().collect();
        let font = {
            let resources = document
                .get_dictionary(ids[0])
                .unwrap()
                .get(b"Resources")
                .unwrap();
            let fonts = resources
                .as_dict()
                .unwrap()
                .get(b"Font")
                .unwrap()
                .as_dict()
                .unwrap();
            fonts.get(b"F1").unwrap().as_reference().unwrap()
        };
        // A font that names its page: through it the first page would reach every other.
        document
            .get_dictionary_mut(font)
            .unwrap()
            .set("Owner", ids[0]);
        document
            .get_dictionary_mut(ids[2])
            .unwrap()
            .set("Title", Object::string_literal(note));
        save(document)
    };
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &pointing("one"), None);
    // Changing something on the third page that the fingerprint does not read changes nothing.
    assert_eq!(counts(&convert(&converter, &pointing("two"), None)), (3, 0));
}

#[test]
fn a_decompression_bomb_among_a_pages_resources_is_hashed_without_being_inflated() {
    let bomb = with_resource_added(&built_bytes(), 2, |document| {
        let stream = Stream::new(
            dictionary! { "Filter" => "FlateDecode", "Subtype" => "Image" },
            zeros_inflating_to(200 * 1024 * 1024),
        );
        Object::Reference(document.add_object(stream))
    });
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    assert_eq!(counts(&convert(&converter, &bomb, None)), (0, 3));
    assert_eq!(counts(&convert(&converter, &bomb, None)), (3, 0));
}

#[test]
fn a_page_nested_past_the_budget_is_converted_but_never_stored() {
    let deep = with_resource_added(&built_bytes(), 2, |document| {
        let mut inner = document.add_object(dictionary! { "End" => 1 });
        for _ in 0..400 {
            inner = document.add_object(dictionary! { "Inner" => inner });
        }
        Object::Reference(inner)
    });
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let first = convert(&converter, &deep, None);
    assert_eq!(counts(&first), (0, 3));
    assert_eq!(first.pages.len(), 3);
    assert_eq!(counts(&convert(&converter, &deep, None)), (2, 1));
}

// ---- review fixes: names, filter parameters, forms and links, identity ----

/// Page 2 of the built Document with `change` applied to its resource dictionary.
fn with_page_resources(change: impl FnOnce(&mut Document, &mut Dictionary)) -> Vec<u8> {
    let (mut document, ids) = built(&LINES, false, "Helvetica");
    let mut resources = document
        .get_dictionary(ids[1])
        .unwrap()
        .get(b"Resources")
        .unwrap()
        .as_dict()
        .unwrap()
        .clone();
    change(&mut document, &mut resources);
    document
        .get_dictionary_mut(ids[1])
        .unwrap()
        .set("Resources", resources);
    save(document)
}

fn named_resource(kind: &str, name: &str, variant: u8) -> Vec<u8> {
    with_page_resources(|document, resources| match kind {
        "font" => {
            let font = document.add_object(dictionary! {
                "Type" => "Font", "Subtype" => "Type1",
                "BaseFont" => Object::Name(format!("Face{variant}").into_bytes()),
            });
            let mut fonts = resources.get(b"Font").unwrap().as_dict().unwrap().clone();
            fonts.set(name, font);
            resources.set("Font", fonts);
        }
        "image" => {
            let image = document.add_object(Stream::new(
                dictionary! {
                    "Type" => "XObject", "Subtype" => "Image", "Width" => 1, "Height" => 1,
                    "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
                },
                vec![variant],
            ));
            resources.set("XObject", dictionary! { name => image });
        }
        _ => {
            let glyph = document.add_object(Stream::new(dictionary! {}, vec![b'0' + variant]));
            let font = document.add_object(dictionary! {
                "Type" => "Font", "Subtype" => "Type3",
                "FontBBox" => vec![0.into(), 0.into(), 10.into(), 10.into()],
                "FontMatrix" => vec![0.1.into(), 0.into(), 0.into(), 0.1.into(), 0.into(), 0.into()],
                "CharProcs" => dictionary! { name => glyph },
                "Encoding" => dictionary! { "Type" => "Encoding", "Differences" => vec![97.into(), Object::Name(name.as_bytes().to_vec())] },
                "FirstChar" => 97, "LastChar" => 97, "Widths" => vec![10.into()],
            });
            let mut fonts = resources.get(b"Font").unwrap().as_dict().unwrap().clone();
            fonts.set("T3", font);
            resources.set("Font", fonts);
        }
    })
}

#[test]
fn a_resource_is_part_of_the_page_whatever_its_name() {
    // Names in a resource dictionary are the writer's choice: /P, /First or /DL are names there
    // and not the keys they are elsewhere.
    for kind in ["font", "image", "glyph"] {
        for name in [
            "P",
            "First",
            "Last",
            "Next",
            "Prev",
            "Parent",
            "Annots",
            "DL",
            "Length",
            "Filter",
            "DecodeParms",
            "Metadata",
            "Popup",
            "Thumb",
            "StructParent",
        ] {
            let home = tempfile::tempdir().unwrap();
            let converter = storing(home.path());
            assert_eq!(
                counts(&convert(&converter, &named_resource(kind, name, 0), None)),
                (0, 3)
            );
            assert_eq!(
                counts(&convert(&converter, &named_resource(kind, name, 1), None)),
                (2, 1),
                "{kind} named /{name}"
            );
        }
    }
}

fn with_jbig2_image(globals: &[u8], renumber: bool) -> Vec<u8> {
    let bytes = with_page_resources(|document, resources| {
        let globals = document.add_object(Stream::new(dictionary! {}, globals.to_vec()));
        let image = document.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image", "Width" => 8, "Height" => 8,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 1,
                "Filter" => "JBIG2Decode",
                "DecodeParms" => dictionary! { "JBIG2Globals" => globals },
            },
            b"not really jbig2 data".to_vec(),
        ));
        resources.set("XObject", dictionary! { "Scan" => image });
    });
    if renumber {
        rewritten(&bytes, false)
    } else {
        bytes
    }
}

#[test]
fn an_image_filters_parameters_count_by_value_and_not_by_object_number() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &with_jbig2_image(b"globals one", false), None);
    // A save that renumbers every object keeps the page.
    assert_eq!(
        counts(&convert(
            &converter,
            &with_jbig2_image(b"globals one", true),
            None
        )),
        (3, 0)
    );
    // Other globals are another image.
    assert_eq!(
        counts(&convert(
            &converter,
            &with_jbig2_image(b"globals two", false),
            None
        )),
        (2, 1)
    );
}

/// The PDF with an AcroForm text field on `page`, holding `value`.
fn with_field(pdf: &[u8], page: u32, name: &str, value: &str) -> Vec<u8> {
    let mut document = load(pdf);
    let page_id = document.get_pages()[&page];
    let field = document.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Widget", "FT" => "Tx",
        "T" => Object::string_literal(name), "V" => Object::string_literal(value),
        "Rect" => vec![72.into(), 600.into(), 300.into(), 620.into()], "P" => page_id,
    });
    append_annotation(&mut document, page_id, field);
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
    save(document)
}

fn append_annotation(
    document: &mut Document,
    page: lopdf_helper::ObjectId,
    annotation: lopdf_helper::ObjectId,
) {
    let existing = document
        .get_dictionary(page)
        .unwrap()
        .get(b"Annots")
        .ok()
        .and_then(|a| document.dereference(a).ok().map(|(_, o)| o.clone()));
    let mut list = existing
        .and_then(|o| o.as_array().ok().cloned())
        .unwrap_or_default();
    list.push(Object::Reference(annotation));
    document
        .get_dictionary_mut(page)
        .unwrap()
        .set("Annots", list);
}

fn with_link(pdf: &[u8], page: u32, uri: &str) -> Vec<u8> {
    let mut document = load(pdf);
    let page_id = document.get_pages()[&page];
    let link = document.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Link",
        "Rect" => vec![72.into(), 698.into(), 200.into(), 716.into()],
        "A" => dictionary! { "S" => "URI", "URI" => Object::string_literal(uri) },
    });
    append_annotation(&mut document, page_id, link);
    save(document)
}

fn markdown_of(rendition: &Rendition) -> String {
    rendition
        .pages
        .iter()
        .map(|p| p.markdown.as_str())
        .collect()
}

#[test]
fn a_filled_in_form_field_reaches_the_markdown_and_changes_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let alice = convert(
        &converter,
        &with_field(&report(), 1, "owner", "Alice Harbour"),
        None,
    );
    assert!(
        markdown_of(&alice).contains("Alice Harbour"),
        "{}",
        markdown_of(&alice)
    );
    let bob = convert(
        &converter,
        &with_field(&report(), 1, "owner", "Bob Quay"),
        None,
    );
    assert_eq!(counts(&bob), (2, 1));
    assert!(markdown_of(&bob).contains("Bob Quay"));
    assert!(!markdown_of(&bob).contains("Alice Harbour"));
    assert_eq!(
        counts(&convert(
            &converter,
            &with_field(&report(), 1, "owner", "Bob Quay"),
            None
        )),
        (3, 0)
    );
}

/// pdf-inspector 1.27.2 collects Link annotations but writes none of them into its Markdown, so
/// a link target does not make a page out of date. When an update starts writing links, this
/// fails: add the links' targets and boxes to the form digest in `page_fingerprint` then.
#[test]
fn link_targets_do_not_reach_the_markdown_so_they_do_not_change_the_page() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let first = convert(
        &converter,
        &with_link(&built_bytes(), 2, "https://example.org/one"),
        None,
    );
    assert!(
        !markdown_of(&first).contains("example.org"),
        "{}",
        markdown_of(&first)
    );
    let second = convert(
        &converter,
        &with_link(&built_bytes(), 2, "https://example.org/two"),
        None,
    );
    assert_eq!(counts(&second), (3, 0));
}

#[test]
fn highlights_notes_and_free_text_still_do_not_matter() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let linked = with_link(
        &with_field(&report(), 1, "owner", "Alice"),
        2,
        "https://example.org/a",
    );
    convert(&converter, &linked, None);
    let mut document = load(&linked);
    let page = document.get_pages()[&1];
    for (subtype, extra) in [
        ("Highlight", "marked"),
        ("Text", "a note"),
        ("FreeText", "typed"),
    ] {
        let annotation = document.add_object(dictionary! {
            "Type" => "Annot", "Subtype" => subtype,
            "Rect" => vec![10.into(), 10.into(), 90.into(), 30.into()],
            "Contents" => Object::string_literal(extra),
            "QuadPoints" => vec![10.into(), 30.into(), 90.into(), 30.into(), 10.into(), 10.into(), 90.into(), 10.into()],
            "A" => dictionary! { "S" => "URI", "URI" => Object::string_literal("https://ignored.example") },
        });
        append_annotation(&mut document, page, annotation);
    }
    assert_eq!(counts(&convert(&converter, &save(document), None)), (3, 0));
}

#[test]
fn a_changed_form_field_repeats_ocr_on_a_page_that_was_recognized() {
    // A recognized page's Markdown holds the field values too.
    let home = tempfile::tempdir().unwrap();
    let converter = recognizing(home.path()).recognizing_every_page();
    let filled = |value: &str| with_field(&report(), 1, "owner", value);
    let first = convert_ocr(&converter, &filled("Alice"), Some(&[1]));
    assert_eq!(counts(&first), (0, 1));
    assert_eq!(first.pages[0].source, Some(PageSource::RecognizedText));
    assert_eq!(
        counts(&convert_ocr(&converter, &filled("Alice"), Some(&[1]))),
        (1, 0)
    );
    let changed = convert_ocr(&converter, &filled("Bob"), Some(&[1]));
    assert_eq!(counts(&changed), (0, 1));
    assert!(changed.pages[0].markdown.contains("Bob"));
}

#[test]
fn a_document_is_told_apart_by_all_its_pages_and_not_by_how_it_is_filled_in_or_turned() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let id = |pdf: &[u8]| convert(&converter, pdf, None).document.unwrap();
    let base = id(&built_bytes());
    // Same first page and page count, another last page.
    let other = save(
        built(
            &[
                "First page about harbours",
                "Second page about tides",
                "A different third",
            ],
            false,
            "Helvetica",
        )
        .0,
    );
    assert_ne!(id(&other), base);
    // The same pages written differently, filled in, linked or turned are the same Document.
    assert_eq!(id(&rewritten(&built_bytes(), true)), base);
    assert_eq!(id(&with_field(&built_bytes(), 2, "a", "b")), base);
    assert_eq!(
        id(&with_link(&built_bytes(), 3, "https://example.org")),
        base
    );
    assert_eq!(id(&with_rotation(&built_bytes(), 1, 90)), base);
}

// ---- overhead on a long Document (run by hand: cargo test --test markdown_store -- --ignored --nocapture) ----

/// 600 pages of about 60 lines each, sharing a font that carries 1 MB of data, as a book would.
fn long_document() -> Vec<u8> {
    let mut document = Document::with_version("1.5");
    let pages_id = document.new_object_id();
    let shared = document.add_object(Stream::new(
        dictionary! {},
        (0..1_000_000u32).map(|i| (i * 31 % 251) as u8).collect(),
    ));
    let font = document.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Shared" => shared,
    });
    let resources = dictionary! { "Font" => dictionary! { "F1" => font } };
    let mut kids = Vec::new();
    for number in 0..600 {
        let mut content = String::from("BT /F1 11 Tf 72 760 Td 12 TL\n");
        for line in 0..60 {
            const WORDS: [&str; 12] = [
                "harbour",
                "tide",
                "dredging",
                "channel",
                "vessel",
                "berth",
                "cargo",
                "survey",
                "quay",
                "pilot",
                "lighthouse",
                "ballast",
            ];
            let text: Vec<&str> = (0..9)
                .map(|w| WORDS[(number * 7 + line * 5 + w * w + w) % 12])
                .collect();
            content.push_str(&format!("({} {number}.{line}) Tj T*\n", text.join(" ")));
        }
        content.push_str("ET\n");
        let content = document.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let page = document.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content,
            "Resources" => resources.clone(),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        });
        kids.push(Object::Reference(page));
    }
    document.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => 600 }),
    );
    let catalog = document.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    document.trailer.set("Root", catalog);
    document.compress();
    save(document)
}

#[test]
#[ignore = "measurement"]
fn overhead_of_fingerprinting_and_storage_on_a_long_document() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    use std::time::Instant;
    let pdf = long_document();
    let home = tempfile::tempdir().unwrap();
    let plain = Converter::new(helper());
    let stored = storing(home.path());
    let time = |what: &str, work: &mut dyn FnMut()| {
        let started = Instant::now();
        work();
        eprintln!("{what}: {:?}", started.elapsed());
    };
    eprintln!("PDF: {} KB, 600 pages", pdf.len() / 1024);
    time("convert, no store", &mut || {
        plain.convert(&pdf, None, Limits::TEXT_LAYER).unwrap();
    });
    time(
        "convert, empty store (fingerprint + convert + 600 saves)",
        &mut || {
            let r = stored.convert(&pdf, None, Limits::TEXT_LAYER).unwrap();
            assert_eq!(r.converted_pages, 600, "{:?}", &r.pages[..2]);
        },
    );
    time("convert, full store (fingerprint + 600 loads)", &mut || {
        let r = stored.convert(&pdf, None, Limits::TEXT_LAYER).unwrap();
        assert_eq!(r.stored_pages, 600);
    });
    time("missing pages (fingerprint + 600 lookups)", &mut || {
        let control = Control::new(CancelToken::default());
        assert!(stored
            .missing_pages(&pdf, None, &control)
            .unwrap()
            .pages
            .is_empty());
    });
    time("inspect only (open, no fingerprints)", &mut || {
        let control = Control::new(CancelToken::default());
        plain.inspect(&pdf, Limits::TEXT_LAYER, &control).unwrap();
    });
    let size: u64 = store_files(home.path())
        .iter()
        .map(|(_, b)| b.len() as u64)
        .sum();
    eprintln!(
        "store: {} files, {} KB",
        store_files(home.path()).len(),
        size / 1024
    );
}

#[cfg(debug_assertions)]
#[test]
fn a_page_that_stops_the_helper_is_not_stored_and_the_next_request_still_succeeds() {
    let home = tempfile::tempdir().unwrap();
    let scan = fixture("ocr/scanned-statement.pdf");
    let crashing = recognizing(home.path()).with_helper_hook("abortAtPage=2");
    let first = convert_ocr(&crashing, &scan, None);
    let statuses = |r: &Rendition| r.pages.iter().map(|p| p.status).collect::<Vec<_>>();
    assert_eq!(
        statuses(&first),
        [
            PageStatus::Converted,
            PageStatus::Failed,
            PageStatus::Converted
        ]
    );
    // The failed page is the only one missing now, so it is the first page the helper is asked
    // for: it stops there again, and the request still succeeds with the others from the store.
    let second = convert_ocr(&crashing, &scan, None);
    assert_eq!(
        statuses(&second),
        [
            PageStatus::Converted,
            PageStatus::Failed,
            PageStatus::Converted
        ]
    );
    assert_eq!(second.stored_pages, 2);
    // Without the fault the page converts and fills the gap.
    let healed = convert_ocr(&recognizing(home.path()), &scan, None);
    assert!(statuses(&healed)
        .iter()
        .all(|s| *s == PageStatus::Converted));
}

#[cfg(debug_assertions)]
#[test]
fn a_scan_whose_first_page_stops_the_helper_still_exports_its_other_pages() {
    let home = tempfile::tempdir().unwrap();
    let crashing = recognizing(home.path()).with_helper_hook("abortAtPage=1");
    let rendition = convert_ocr(&crashing, &fixture("ocr/scanned-statement.pdf"), None);
    assert_eq!(rendition.pages[0].status, PageStatus::Failed);
    assert_eq!(rendition.pages[2].status, PageStatus::Converted);
}

// ---- usage, clearing and expiry (Settings) ----

fn store_of(home: &std::path::Path) -> Store {
    Store::open(home.join("store"))
}

fn size_of_files(home: &std::path::Path) -> u64 {
    store_files(home).iter().map(|(_, b)| b.len() as u64).sum()
}

#[test]
fn an_empty_or_missing_store_uses_nothing() {
    let home = tempfile::tempdir().unwrap();
    let usage = store_of(home.path()).usage();
    assert_eq!((usage.documents, usage.bytes), (0, 0));
    assert!(!usage.clearable);
}

#[test]
fn usage_counts_each_document_once_and_its_size() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    convert(&converter, &report(), None);
    let usage = store_of(home.path()).usage();
    assert_eq!(usage.documents, 1);
    assert_eq!(usage.bytes, size_of_files(home.path()));
    assert!(usage.clearable);

    convert(&converter, &native("original"), None);
    assert_eq!(store_of(home.path()).usage().documents, 2);
}

#[test]
fn an_edited_document_is_still_one_document() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let original = report();
    convert(&converter, &original, None);
    // Editing a page gives the Document a new identity and a new record: the old one stays.
    convert(&converter, &with_page_edited(&original, 2), None);
    assert!(
        store_files(home.path())
            .iter()
            .filter(|(p, _)| p.file_name().unwrap().to_string_lossy().starts_with("d-"))
            .count()
            >= 2
    );
    assert_eq!(store_of(home.path()).usage().documents, 1);
}

#[test]
fn a_document_with_no_stored_pages_is_not_counted() {
    let home = tempfile::tempdir().unwrap();
    let store = store_of(home.path());
    store.remember_document(&"a".repeat(64), 5, &[]);
    let usage = store.usage();
    assert_eq!((usage.documents, usage.bytes), (0, 0));
    assert!(usage.clearable);
}

#[test]
fn every_kind_of_record_can_be_cleared_when_no_page_is_stored() {
    let document = "a".repeat(64);
    let other = "c".repeat(64);
    let kinds: [&dyn Fn(&Store); 4] = [
        &|store| store.set_recognize_all(&document, true).unwrap(),
        &|store| store.set_recognize_all(&document, false).unwrap(),
        &|store| store.note_failed_page(&document, "converter", &other),
        &|store| store.note_gave_up(&document, "converter", &other),
    ];
    for record in kinds {
        let home = tempfile::tempdir().unwrap();
        let store = store_of(home.path());
        record(&store);
        assert!(store.usage().clearable);
        store.clear().unwrap();
        assert_eq!(store.usage(), Default::default());
    }
}

#[test]
fn a_store_holding_only_the_expiry_marker_has_nothing_to_clear() {
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join("store")).unwrap();
    let store = store_of(home.path());
    store.expire_at(std::time::SystemTime::now());
    assert!(!store_files(home.path()).is_empty());
    assert!(!store.usage().clearable);
}

#[test]
fn reading_usage_never_counts_as_use() {
    let home = tempfile::tempdir().unwrap();
    convert(&storing(home.path()), &report(), None);
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(60 * 86_400);
    for (path, _) in store_files(home.path()) {
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }
    let before: Vec<_> = store_files(home.path())
        .iter()
        .map(|(p, _)| std::fs::metadata(p).unwrap().modified().unwrap())
        .collect();
    store_of(home.path()).usage();
    let after: Vec<_> = store_files(home.path())
        .iter()
        .map(|(p, _)| std::fs::metadata(p).unwrap().modified().unwrap())
        .collect();
    assert_eq!(before, after);
}

#[test]
fn clearing_removes_every_stored_page_and_choice_and_leaves_nothing_to_count() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let store = store_of(home.path());
    let document = convert(&converter, &report(), None).document.unwrap();
    store.set_recognize_all(&document, true).unwrap();
    assert!(!store_files(home.path()).is_empty());

    store.clear().unwrap();

    assert!(store_files(home.path()).is_empty());
    assert_eq!(store.usage(), Default::default());
    assert!(!store.recognize_all(&document));
    // The store is used again as if new.
    let again = convert(&converter, &report(), None);
    assert_eq!(counts(&again), (0, 3));
    // Clearing an empty or missing store is fine.
    store.clear().unwrap();
    store_of(&home.path().join("elsewhere")).clear().unwrap();
}

#[test]
fn clearing_removes_leftover_staged_files_and_only_the_stores_own_files() {
    let home = tempfile::tempdir().unwrap();
    convert(&storing(home.path()), &report(), None);
    let root = home.path().join("store");
    std::fs::write(root.join(".tmpAbC123"), b"half a page").unwrap();
    std::fs::write(root.join("notes.txt"), b"not ours").unwrap();
    std::fs::create_dir(root.join("p-folder")).unwrap();
    std::fs::write(root.join("p-folder").join("inner"), b"not ours").unwrap();

    store_of(home.path()).clear().unwrap();

    let mut left: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    left.sort();
    assert_eq!(left, ["notes.txt", "p-folder"]);
    assert!(root.join("p-folder").join("inner").exists());
}

#[cfg(unix)]
#[test]
fn clearing_never_follows_a_link_out_of_the_store() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("keep"), b"keep").unwrap();
    let digest = "b".repeat(64);
    let root = home.path().join("store");
    std::fs::create_dir(&root).unwrap();
    // A link named like a stored page, one named like a record, and one to a folder.
    symlink(
        outside.path().join("keep"),
        root.join(format!("p-{digest}-text")),
    )
    .unwrap();
    symlink(
        outside.path().join("keep"),
        root.join(format!("d-{digest}")),
    )
    .unwrap();
    symlink(outside.path(), root.join(".tmplinked")).unwrap();
    store_of(home.path()).clear().unwrap();
    assert_eq!(std::fs::read(outside.path().join("keep")).unwrap(), b"keep");
    assert_eq!(store_of(home.path()).usage(), Default::default());

    // A store folder that is itself a link is not cleared through.
    let linked = tempfile::tempdir().unwrap();
    symlink(outside.path(), linked.path().join("store")).unwrap();
    assert!(store_of(linked.path()).clear().is_err());
    assert_eq!(std::fs::read(outside.path().join("keep")).unwrap(), b"keep");
}

#[test]
fn clearing_during_a_conversion_neither_fails_it_nor_hurts_the_pages_it_returns() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let store = store_of(home.path());
    let control = Control::new(CancelToken::default()).on_progress(|done| {
        if done == 1 {
            store.clear().unwrap();
        }
    });
    let rendition = converter
        .convert_controlled(&report(), None, Limits::TEXT_LAYER, &control)
        .expect("the conversion finishes");
    assert_eq!(counts(&rendition), (0, 3));
    assert!(rendition
        .pages
        .iter()
        .take(3)
        .all(|p| p.status == PageStatus::Converted && !p.markdown.is_empty()));
    // Pages that finished after the clear may be stored; the store is whole either way.
    let next = convert(&converter, &report(), None);
    assert_eq!(next.pages, rendition.pages);
    assert_eq!(store.usage().bytes, size_of_files(home.path()));
}

fn days(n: u64) -> std::time::Duration {
    std::time::Duration::from_secs(n * 86_400)
}

/// Makes every file in the store look last used `ago` before `now`.
fn used_at(home: &std::path::Path, now: std::time::SystemTime, ago: std::time::Duration) {
    for (path, _) in store_files(home) {
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(now - ago)
            .unwrap();
    }
}

#[test]
fn text_unused_for_ninety_days_is_deleted_and_recent_text_is_not() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let now = std::time::SystemTime::now();
    convert(&converter, &report(), None);
    used_at(home.path(), now, days(89));
    store_of(home.path()).expire_at(now);
    assert!(!store_files(home.path()).is_empty());
    assert_eq!(store_of(home.path()).usage().documents, 1);

    used_at(home.path(), now, days(91));
    store_of(home.path()).expire_at(now);
    assert!(store_files(home.path()).iter().all(|(p, _)| !p
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with(['p', 'd'])));
    assert_eq!(store_of(home.path()).usage(), Default::default());
    // Nothing was lost that matters: the next request converts again.
    assert_eq!(counts(&convert(&converter, &report(), None)), (0, 3));
}

#[test]
fn a_document_in_use_keeps_its_record_while_any_of_its_pages_is_recent() {
    let home = tempfile::tempdir().unwrap();
    let now = std::time::SystemTime::now();
    convert(&storing(home.path()), &report(), None);
    used_at(home.path(), now, days(120));
    let files = store_files(home.path());
    let page = files
        .iter()
        .find(|(p, _)| p.file_name().unwrap().to_string_lossy().starts_with("p-"))
        .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&page.0)
        .unwrap()
        .set_modified(now - days(2))
        .unwrap();
    store_of(home.path()).expire_at(now);
    assert_eq!(store_of(home.path()).usage().documents, 1);
}

#[test]
fn asking_what_is_missing_for_a_document_being_read_counts_as_use_but_reading_usage_does_not() {
    use monight_lib::markdown_rendition::{CancelToken, Control};
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let now = std::time::SystemTime::now();
    convert(&converter, &report(), None);
    used_at(home.path(), now - days(100), days(0));

    // Settings looking at the totals leaves everything as old as it was.
    store_of(home.path()).usage();
    store_of(home.path()).expire_at(now);
    assert_eq!(store_of(home.path()).usage(), Default::default());

    // The Document is open again: its stored pages are found and are in use.
    convert(&converter, &report(), None);
    used_at(home.path(), now - days(100), days(0));
    let missing = converter
        .missing_pages(&report(), None, &Control::new(CancelToken::default()))
        .unwrap();
    // The fourth page needs OCR, which this converter cannot do.
    assert!(missing.pages.iter().all(|p| *p > 3), "{:?}", missing.pages);
    store_of(home.path()).expire_at(now);
    assert_eq!(store_of(home.path()).usage().documents, 1);
}

#[test]
fn a_clock_that_jumps_does_not_wipe_recent_text() {
    let home = tempfile::tempdir().unwrap();
    let now = std::time::SystemTime::now();
    convert(&storing(home.path()), &report(), None);
    let store = store_of(home.path());
    store.expire_at(now);

    // The clock was set back: files look newer than now, and are not old.
    store.expire_at(now - days(400));
    assert_eq!(store.usage().documents, 1);

    // The clock leaps years ahead at one launch and is corrected before the next.
    store.expire_at(now + days(2000));
    assert_eq!(store.usage().documents, 1);
    store.expire_at(now + days(3));
    store.expire_at(now + days(5));
    assert_eq!(store.usage().documents, 1);

    // A launch after a real long absence deletes what is old, one launch later.
    store.expire_at(now + days(200));
    assert_eq!(store.usage().documents, 1);
    store.expire_at(now + days(202));
    assert_eq!(store.usage(), Default::default());
}

#[test]
fn two_processes_expiring_and_converting_at_once_leave_a_usable_store() {
    let home = tempfile::tempdir().unwrap();
    let converter = storing(home.path());
    let now = std::time::SystemTime::now();
    convert(&converter, &report(), None);
    used_at(home.path(), now, days(200));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..20 {
                    store_of(home.path()).expire_at(now);
                }
            });
        }
        scope.spawn(|| {
            for _ in 0..3 {
                convert(&converter, &report(), None);
            }
        });
    });
    let after = convert(&converter, &report(), None);
    assert_eq!(
        after
            .pages
            .iter()
            .filter(|p| p.status == PageStatus::Converted)
            .count(),
        3
    );
}
