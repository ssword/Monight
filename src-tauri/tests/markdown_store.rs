//! Stored pages of a Markdown Rendition, tested through the Markdown Rendition module with the
//! real helper and a temporary store: what a request returns and how much work it did, never
//! how the store lays out its files.

use monight_lib::markdown_protocol::{Limits, PageStatus};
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
