// AppKit printing must run on the process main thread, which the standard Rust
// test harness reserves for itself.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/pdf_print.rs"]
mod pdf_print;

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    use objc2::{runtime::ProtocolObject, AnyThread, MainThreadMarker};
    use objc2_app_kit::{
        NSApplication, NSPaperOrientation, NSPrintInfo, NSPrintJobSavingURL, NSPrintPanelOptions,
        NSPrintSaveJob,
    };
    use objc2_foundation::{NSData, NSSize, NSString, NSStringCompareOptions, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument};

    let main_thread = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(main_thread);
    let directory = tempfile::tempdir().unwrap();
    let file_url = |name: &str| {
        let path = directory.path().join(name);
        NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()))
    };
    // SAFETY: the AppKit key statics are valid for the process lifetime, and
    // the print info's dictionary holds its own reference to the URL.
    let save_to = |info: &NSPrintInfo, url: &NSURL| unsafe {
        info.setJobDisposition(NSPrintSaveJob);
        info.dictionary()
            .setObject_forKey(url, ProtocolObject::from_ref(NSPrintJobSavingURL));
    };

    // SAFETY: This standalone test runs on the main thread and retains its
    // AppKit and PDFKit objects throughout the synchronous print operation.
    unsafe {
        let source = include_bytes!("fixtures/native-annotations/annotated.pdf");
        let open = |bytes: &[u8]| {
            PDFDocument::initWithData(PDFDocument::alloc(), &NSData::with_bytes(bytes)).unwrap()
        };
        // The fixture's pages are portrait Letter. Turning the first page makes it landscape.
        let document = open(source);
        document.pageAtIndex(0).unwrap().setRotation(270);
        let bytes = document.dataRepresentation().unwrap().to_vec();

        // Every line on the rotated page prints whole, still turned with its page.
        let assert_printed = |url: &NSURL, orientation: NSPaperOrientation| {
            let printed = PDFDocument::initWithURL(PDFDocument::alloc(), url)
                .expect("native PDF export failed");
            assert_eq!(printed.pageCount(), document.pageCount());
            let first_page = printed.pageAtIndex(0).unwrap();
            let paper = first_page.boundsForBox(PDFDisplayBox::CropBox);
            let landscape = paper.size.width > paper.size.height;
            assert_eq!(
                landscape,
                orientation == NSPaperOrientation::Landscape,
                "expected {orientation:?} output, got {paper:?}"
            );
            for line in ["moon lower match", "moon first page"] {
                let bounds = printed
                    .findString_withOptions(
                        &NSString::from_str(line),
                        NSStringCompareOptions::empty(),
                    )
                    .firstObject()
                    .map(|selection| selection.boundsForPage(&first_page))
                    .unwrap_or_default();
                assert!(
                    bounds.size.height > bounds.size.width
                        && bounds.origin.x >= paper.origin.x
                        && bounds.origin.y >= paper.origin.y
                        && bounds.origin.x + bounds.size.width <= paper.origin.x + paper.size.width
                        && bounds.origin.y + bounds.size.height
                            <= paper.origin.y + paper.size.height,
                    "expected rotated line {line:?} inside the printed page, got {bounds:?}"
                );
            }
        };

        // #147: a rotated page printed on portrait A4 is shrunk to fit, not clipped.
        let info = NSPrintInfo::new();
        info.setPaperSize(NSSize::new(595.28, 841.89));
        info.setOrientation(NSPaperOrientation::Portrait);
        let portrait_url = file_url("portrait.pdf");
        save_to(&info, &portrait_url);
        let prepared = pdf_print::prepare_document(&bytes).unwrap();
        pdf_print::run_print(
            &prepared,
            "Rotated page regression",
            &info,
            false,
            main_thread,
        )
        .unwrap();
        assert_printed(&portrait_url, NSPaperOrientation::Portrait);

        // #178: the print settings follow the first page as displayed, on a copy.
        let oriented = pdf_print::print_info_for(&prepared, &info);
        assert_eq!(oriented.orientation(), NSPaperOrientation::Landscape);
        assert_eq!(info.orientation(), NSPaperOrientation::Portrait);
        let landscape_url = file_url("landscape.pdf");
        save_to(&oriented, &landscape_url);
        pdf_print::run_print(
            &prepared,
            "Landscape Document",
            &oriented,
            false,
            main_thread,
        )
        .unwrap();
        assert_printed(&landscape_url, NSPaperOrientation::Landscape);

        // A page that is landscape by its own size, with no saved rotation, prints
        // on landscape paper.
        let landscape_page =
            pdf_print::prepare_document(include_bytes!("fixtures/landscape-a4.pdf")).unwrap();
        let landscape_info = pdf_print::print_info_for(&landscape_page, &info);
        assert_eq!(landscape_info.orientation(), NSPaperOrientation::Landscape);
        let landscape_page_url = file_url("landscape-page.pdf");
        save_to(&landscape_info, &landscape_page_url);
        pdf_print::run_print(
            &landscape_page,
            "Landscape page",
            &landscape_info,
            false,
            main_thread,
        )
        .unwrap();
        let printed = PDFDocument::initWithURL(PDFDocument::alloc(), &landscape_page_url)
            .expect("native PDF export failed");
        let paper = printed
            .pageAtIndex(0)
            .unwrap()
            .boundsForBox(PDFDisplayBox::CropBox);
        assert!(
            paper.size.width > paper.size.height,
            "expected landscape output, got {paper:?}"
        );

        // The panel shows the page setup, so the reader sees the orientation the
        // Document opened with and can change it.
        let options = pdf_print::print_operation(
            &landscape_page,
            "Landscape page",
            &landscape_info,
            true,
            main_thread,
        )
        .unwrap()
        .printPanel()
        .options();
        assert!(options.contains(NSPrintPanelOptions::ShowsOrientation));
        assert!(options.contains(NSPrintPanelOptions::ShowsPaperSize));
        assert!(options.contains(NSPrintPanelOptions::ShowsPreview));

        // A portrait Document stays portrait even when the settings were last landscape.
        let portrait = pdf_print::prepare_document(source).unwrap();
        assert_eq!(
            pdf_print::print_info_for(&portrait, &oriented).orientation(),
            NSPaperOrientation::Portrait
        );

        // A mixed-orientation Document follows its first page.
        let mixed = open(source);
        mixed.pageAtIndex(1).unwrap().setRotation(90);
        mixed.pageAtIndex(2).unwrap().setRotation(90);
        let mixed =
            pdf_print::prepare_document(&mixed.dataRepresentation().unwrap().to_vec()).unwrap();
        assert_eq!(
            pdf_print::print_info_for(&mixed, &info).orientation(),
            NSPaperOrientation::Portrait
        );
    }
}
