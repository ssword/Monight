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
    use objc2::{rc::Retained, runtime::ProtocolObject, AnyThread, MainThreadMarker};
    use objc2_app_kit::{
        NSApplication, NSPaperOrientation, NSPrintInfo, NSPrintJobSavingURL, NSPrintPanelOptions,
        NSPrintSaveJob,
    };
    use objc2_foundation::{NSData, NSRect, NSSize, NSString, NSStringCompareOptions, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument};

    let main_thread = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(main_thread);
    let directory = tempfile::tempdir().unwrap();

    // SAFETY: This standalone test runs on the main thread and retains its
    // AppKit and PDFKit objects throughout each synchronous print operation.
    unsafe {
        let open = |bytes: &[u8]| {
            PDFDocument::initWithData(PDFDocument::alloc(), &NSData::with_bytes(bytes)).unwrap()
        };
        let portrait_a4 = || {
            let info = NSPrintInfo::new();
            info.setPaperSize(NSSize::new(595.28, 841.89));
            info.setOrientation(NSPaperOrientation::Portrait);
            info
        };
        // Print through the app's own operation to a PDF file, and read it back.
        let print_to_file = |document: &PDFDocument, name: &str| -> Retained<PDFDocument> {
            let info = portrait_a4();
            let path = directory.path().join(name);
            let url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()));
            info.setJobDisposition(NSPrintSaveJob);
            info.dictionary()
                .setObject_forKey(&url, ProtocolObject::from_ref(NSPrintJobSavingURL));
            pdf_print::run_print(document, name, &info, false, main_thread).unwrap();
            let printed = PDFDocument::initWithURL(PDFDocument::alloc(), &url)
                .expect("native PDF export failed");
            assert_eq!(printed.pageCount(), document.pageCount());
            printed
        };
        let text_bounds = |document: &PDFDocument, line: &str| -> NSRect {
            document
                .findString_withOptions(&NSString::from_str(line), NSStringCompareOptions::empty())
                .firstObject()
                .map(|selection| selection.boundsForPage(&document.pageAtIndex(0).unwrap()))
                .unwrap_or_default()
        };
        // The paper stays portrait A4 and the line prints whole on it.
        let assert_whole_on_portrait = |printed: &PDFDocument, line: &str| -> NSRect {
            let paper = printed
                .pageAtIndex(0)
                .unwrap()
                .boundsForBox(PDFDisplayBox::CropBox);
            assert!(
                paper.size.height > paper.size.width,
                "expected portrait paper, got {paper:?}"
            );
            let bounds = text_bounds(printed, line);
            assert!(
                bounds.size.width > 0.0
                    && bounds.origin.x >= paper.origin.x
                    && bounds.origin.y >= paper.origin.y
                    && bounds.origin.x + bounds.size.width <= paper.origin.x + paper.size.width
                    && bounds.origin.y + bounds.size.height <= paper.origin.y + paper.size.height,
                "expected {line:?} inside the printed page {paper:?}, got {bounds:?}"
            );
            bounds
        };

        // #147: a page saved with a rotation that makes it landscape prints whole,
        // not clipped. Like Preview, it is turned back to fit portrait paper, so
        // its lines run across the sheet again.
        let rotated = open(include_bytes!("fixtures/native-annotations/annotated.pdf"));
        rotated.pageAtIndex(0).unwrap().setRotation(270);
        let rotated =
            pdf_print::prepare_document(&rotated.dataRepresentation().unwrap().to_vec()).unwrap();
        let printed = print_to_file(&rotated, "rotated.pdf");
        for line in ["moon lower match", "moon first page"] {
            let bounds = assert_whole_on_portrait(&printed, line);
            assert!(
                bounds.size.width > bounds.size.height,
                "expected {line:?} turned to fit the paper, got {bounds:?}"
            );
        }

        // #178: a landscape A4 page is turned onto portrait A4 and fits whole.
        let landscape =
            pdf_print::prepare_document(include_bytes!("fixtures/landscape-a4.pdf")).unwrap();
        let printed = print_to_file(&landscape, "landscape.pdf");
        let bounds = assert_whole_on_portrait(&printed, "Landscape A4 probe");
        assert!(
            bounds.size.height > bounds.size.width,
            "expected the landscape page turned onto portrait paper, got {bounds:?}"
        );

        // #178: a small landscape receipt (240 x 140 mm, like an e-fapiao) is
        // turned and scaled up to fill portrait A4, not printed at its own size.
        let line = "Receipt landscape probe";
        let receipt =
            pdf_print::prepare_document(include_bytes!("fixtures/receipt-landscape.pdf")).unwrap();
        let original = text_bounds(&receipt, line);
        let printed = print_to_file(&receipt, "receipt.pdf");
        let bounds = assert_whole_on_portrait(&printed, line);
        assert!(
            bounds.size.height > bounds.size.width,
            "expected the receipt turned onto portrait paper, got {bounds:?}"
        );
        assert!(
            bounds.size.height > 1.1 * original.size.width,
            "expected the receipt scaled up: {line:?} was {original:?}, printed {bounds:?}"
        );

        // The panel opens in the reader's own orientation and shows the page setup.
        let base = portrait_a4();
        let operation =
            pdf_print::print_operation(&landscape, "Landscape page", &base, true, main_thread)
                .unwrap();
        assert_eq!(
            operation.printInfo().orientation(),
            NSPaperOrientation::Portrait
        );
        let options = operation.printPanel().options();
        assert!(options.contains(NSPrintPanelOptions::ShowsOrientation));
        assert!(options.contains(NSPrintPanelOptions::ShowsPaperSize));
        assert!(options.contains(NSPrintPanelOptions::ShowsPreview));
    }
}
