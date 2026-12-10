// AppKit printing must run on the process main thread, which the standard Rust
// test harness reserves for itself.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/pdf_print.rs"]
mod pdf_print;
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/print_layout.rs"]
mod print_layout;
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/print_panel.rs"]
mod print_panel;

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    use objc2::{msg_send, rc::Retained, runtime::AnyObject, runtime::ProtocolObject, AnyThread};
    use objc2::{MainThreadMarker, Message};
    use objc2_app_kit::{
        NSApplication, NSPaperOrientation, NSPrintInfo, NSPrintJobSavingURL, NSPrintPanelOptions,
        NSPrintSaveJob,
    };
    use objc2_foundation::{
        NSArray, NSData, NSRect, NSSet, NSSize, NSString, NSStringCompareOptions, NSUserDefaults,
        NSURL,
    };
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPrintScalingMode};
    use print_layout::{PrintOptions, Scaling};

    let main_thread = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(main_thread);
    let directory = tempfile::tempdir().unwrap();
    let annotated = include_bytes!("fixtures/native-annotations/annotated.pdf");
    let landscape_a4 = include_bytes!("fixtures/landscape-a4.pdf");
    let receipt_landscape = include_bytes!("fixtures/receipt-landscape.pdf");
    let with = |change: &dyn Fn(&mut PrintOptions)| {
        let mut options = PrintOptions::default();
        change(&mut options);
        options
    };

    // SAFETY: This standalone test runs on the main thread and retains its
    // AppKit and PDFKit objects throughout each synchronous print operation.
    unsafe {
        let open = |bytes: &[u8]| {
            PDFDocument::initWithData(PDFDocument::alloc(), &NSData::with_bytes(bytes)).unwrap()
        };
        let prepare = |bytes: &[u8]| pdf_print::prepare_document(bytes).unwrap();
        let portrait_a4 = || {
            let info = NSPrintInfo::new();
            info.setPaperSize(NSSize::new(595.28, 841.89));
            info.setOrientation(NSPaperOrientation::Portrait);
            info
        };
        let save_job = |name: &str| {
            let info = portrait_a4();
            let path = directory.path().join(name);
            let url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()));
            info.setJobDisposition(NSPrintSaveJob);
            info.dictionary()
                .setObject_forKey(&url, ProtocolObject::from_ref(NSPrintJobSavingURL));
            (info, url)
        };
        let read_back = |url: &NSURL| {
            PDFDocument::initWithURL(PDFDocument::alloc(), url).expect("native PDF export failed")
        };
        // Print through Monight's own operation to a PDF file, and read it back.
        let print_to_file =
            |document: &PDFDocument, name: &str, options: PrintOptions| -> Retained<PDFDocument> {
                let (info, url) = save_job(name);
                let printed =
                    pdf_print::run_print(document, name, &info, options, false, main_thread)
                        .unwrap();
                assert_eq!(printed, Some(options), "{name}: the job must complete");
                read_back(&url)
            };
        let text_bounds = |document: &PDFDocument, line: &str| -> NSRect {
            document
                .findString_withOptions(&NSString::from_str(line), NSStringCompareOptions::empty())
                .firstObject()
                .map(|selection| selection.boundsForPage(&document.pageAtIndex(0).unwrap()))
                .unwrap_or_default()
        };
        let occurrences = |document: &PDFDocument, line: &str| {
            document
                .findString_withOptions(&NSString::from_str(line), NSStringCompareOptions::empty())
                .count()
        };
        let paper_of = |printed: &PDFDocument| {
            printed
                .pageAtIndex(0)
                .unwrap()
                .boundsForBox(PDFDisplayBox::CropBox)
        };
        let inside = |bounds: NSRect, paper: NSRect| {
            bounds.size.width > 0.0
                && bounds.origin.x >= paper.origin.x - 0.5
                && bounds.origin.y >= paper.origin.y - 0.5
                && bounds.origin.x + bounds.size.width <= paper.origin.x + paper.size.width + 0.5
                && bounds.origin.y + bounds.size.height <= paper.origin.y + paper.size.height + 0.5
        };
        // The paper stays portrait A4 and the line prints whole on it.
        let assert_whole_on_portrait = |printed: &PDFDocument, line: &str| -> NSRect {
            let paper = paper_of(printed);
            assert!(
                paper.size.height > paper.size.width,
                "expected portrait paper, got {paper:?}"
            );
            let bounds = text_bounds(printed, line);
            assert!(
                inside(bounds, paper),
                "expected {line:?} inside the printed page {paper:?}, got {bounds:?}"
            );
            bounds
        };
        let vertical = |bounds: NSRect| bounds.size.height > bounds.size.width;
        // An image of the printed sheet, to compare what was drawn.
        let picture = |printed: &PDFDocument| -> Vec<u8> {
            printed
                .pageAtIndex(0)
                .unwrap()
                .thumbnailOfSize_forBox(NSSize::new(600.0, 848.0), PDFDisplayBox::CropBox)
                .TIFFRepresentation()
                .unwrap()
                .to_vec()
        };

        // ---- With Preview's defaults, pages print as they did after #179 ----

        // #179 printed through PDFKit's own operation (auto-rotate, scale to fit).
        let pdfkit_print = |document: &PDFDocument, name: &str| {
            let (info, url) = save_job(name);
            let operation = document
                .printOperationForPrintInfo_scalingMode_autoRotate(
                    Some(&info),
                    PDFPrintScalingMode::PageScaleToFit,
                    true,
                    main_thread,
                )
                .unwrap();
            operation.setShowsPrintPanel(false);
            operation.setShowsProgressPanel(false);
            assert!(operation.runOperation());
            read_back(&url)
        };
        for (fixture, line, name) in [
            (&landscape_a4[..], "Landscape A4 probe", "landscape"),
            (&receipt_landscape[..], "Receipt landscape probe", "receipt"),
        ] {
            let document = prepare(fixture);
            let original = text_bounds(&document, line);
            let ours = assert_whole_on_portrait(
                &print_to_file(&document, &format!("{name}.pdf"), PrintOptions::default()),
                line,
            );
            let theirs = text_bounds(
                &pdfkit_print(&document, &format!("{name}-pdfkit.pdf")),
                line,
            );
            println!(
                "PROBE {name}: original {original:?} monight {ours:?} pdfkit {theirs:?} paper {:?}",
                portrait_a4().imageablePageBounds()
            );
            // Turned onto portrait paper, in the same direction as PDFKit did.
            assert!(vertical(ours), "{name}: expected turned, got {ours:?}");
            assert!(vertical(theirs), "{name}: PDFKit turned it too: {theirs:?}");
            let centre = |bounds: NSRect| bounds.origin.x + bounds.size.width / 2.0;
            assert_eq!(
                centre(ours) < 297.64,
                centre(theirs) < 297.64,
                "{name}: turned the other way from #179: monight {ours:?}, pdfkit {theirs:?}"
            );
            // About the same size as PDFKit printed it.
            let ratio = ours.size.height / theirs.size.height;
            assert!(
                (0.8..1.25).contains(&ratio),
                "{name}: size differs from #179 by {ratio}: monight {ours:?}, pdfkit {theirs:?}"
            );
            if name == "receipt" {
                // A small receipt is enlarged, not printed at its own size.
                assert!(
                    ours.size.height > 1.1 * original.size.width,
                    "expected the receipt enlarged: {original:?} -> {ours:?}"
                );
            }
        }

        // #147: a page saved with a rotation that makes it landscape prints whole;
        // with Auto Rotate it is turned back to fit portrait paper.
        let rotated = open(annotated);
        rotated.pageAtIndex(0).unwrap().setRotation(270);
        let rotated = prepare(&rotated.dataRepresentation().unwrap().to_vec());
        let printed = print_to_file(&rotated, "rotated.pdf", PrintOptions::default());
        for line in ["moon lower match", "moon first page"] {
            let bounds = assert_whole_on_portrait(&printed, line);
            assert!(
                !vertical(bounds),
                "expected {line:?} turned to fit the paper, got {bounds:?}"
            );
        }

        // ---- Auto Rotate off ----
        // The same page prints as displayed: still landscape, its lines running down.
        let printed = print_to_file(
            &rotated,
            "rotated-unturned.pdf",
            with(&|options| options.auto_rotate = false),
        );
        for line in ["moon lower match", "moon first page"] {
            let bounds = assert_whole_on_portrait(&printed, line);
            assert!(
                vertical(bounds),
                "expected {line:?} as displayed (turned with its page), got {bounds:?}"
            );
        }

        // ---- Scale ----
        // At 50%, a portrait page's lines print at half their size.
        let portrait = prepare(annotated);
        let line = "moon first page";
        let original = text_bounds(&portrait, line);
        let printed = print_to_file(
            &portrait,
            "half.pdf",
            with(&|options| options.scaling = Scaling::Percent(50)),
        );
        let half = assert_whole_on_portrait(&printed, line);
        let ratio = half.size.width / original.size.width;
        assert!(
            (0.47..0.53).contains(&ratio),
            "expected half size: {original:?} -> {half:?} ({ratio})"
        );

        // ---- Fill Entire Paper ----
        // The receipt is enlarged further than with Print Entire Image.
        let receipt = prepare(receipt_landscape);
        let line = "Receipt landscape probe";
        let fit = text_bounds(
            &print_to_file(&receipt, "receipt-fit.pdf", PrintOptions::default()),
            line,
        );
        let fill = text_bounds(
            &print_to_file(
                &receipt,
                "receipt-fill.pdf",
                with(&|options| options.scaling = Scaling::FillPaper),
            ),
            line,
        );
        assert!(
            fill.size.height > 1.1 * fit.size.height,
            "expected Fill Entire Paper larger than fit: fit {fit:?}, fill {fill:?}"
        );

        // ---- Copies per page ----
        // Copies of the same page on each sheet: one sheet per page, in order.
        for copies in [2u8, 4] {
            let printed = print_to_file(
                &portrait,
                &format!("copies-{copies}.pdf"),
                with(&|options| options.copies_per_page = copies),
            );
            assert_eq!(printed.pageCount(), portrait.pageCount());
            assert_eq!(
                occurrences(&printed, "moon first page"),
                usize::from(copies),
                "expected {copies} copies of the first page"
            );
            let first_sheet = printed.pageAtIndex(0).unwrap();
            let found = printed.findString_withOptions(
                &NSString::from_str("moon first page"),
                NSStringCompareOptions::empty(),
            );
            for selection in found.iter() {
                let pages: Retained<NSArray<_>> = selection.pages();
                assert!(
                    pages.iter().any(|page| page == first_sheet),
                    "every copy of the first page is on the first sheet"
                );
            }
        }

        // ---- Show Notes ----
        // Off by default: notes don't print, highlights do. On: notes print.
        let without = |kinds: &[&str]| {
            let document = open(annotated);
            for index in 0..document.pageCount() {
                let page = document.pageAtIndex(index).unwrap();
                for annotation in page.annotations() {
                    let kind = annotation.r#type().map(|kind| kind.to_string());
                    if kind.is_some_and(|kind| kinds.contains(&kind.as_str())) {
                        page.removeAnnotation(&annotation);
                    }
                }
            }
            prepare(&document.dataRepresentation().unwrap().to_vec())
        };
        let notes_off = picture(&print_to_file(
            &portrait,
            "notes-off.pdf",
            PrintOptions::default(),
        ));
        let notes_on = picture(&print_to_file(
            &portrait,
            "notes-on.pdf",
            with(&|options| options.show_notes = true),
        ));
        let no_notes = picture(&print_to_file(
            &without(&["Text"]),
            "no-notes.pdf",
            PrintOptions::default(),
        ));
        let no_markup = picture(&print_to_file(
            &without(&["Text", "Highlight"]),
            "no-markup.pdf",
            PrintOptions::default(),
        ));
        println!(
            "PROBE notes: on!=off {} off==no_notes {} off!=no_markup {}",
            notes_on != notes_off,
            notes_off == no_notes,
            notes_off != no_markup
        );
        assert!(notes_on != notes_off, "Show Notes on must print the notes");
        assert!(
            notes_off == no_notes,
            "Show Notes off must leave the notes out"
        );
        assert!(
            notes_off != no_markup,
            "highlights print with Show Notes off"
        );

        // ---- Remembered between prints ----
        let suite = NSString::from_str("org.monight.print-options-test");
        let defaults =
            NSUserDefaults::initWithSuiteName(NSUserDefaults::alloc(), Some(&suite)).unwrap();
        defaults.removePersistentDomainForName(&suite);
        assert_eq!(
            print_panel::load_options(&defaults),
            PrintOptions::default()
        );
        let chosen = PrintOptions {
            auto_rotate: false,
            scaling: Scaling::Percent(85),
            copies_per_page: 6,
            show_notes: true,
        };
        print_panel::save_options(&defaults, chosen);
        assert_eq!(print_panel::load_options(&defaults), chosen);
        print_panel::save_options(
            &defaults,
            with(&|options| options.scaling = Scaling::FillPaper),
        );
        assert_eq!(
            print_panel::load_options(&defaults).scaling,
            Scaling::FillPaper
        );
        defaults.removePersistentDomainForName(&suite);

        // ---- The panel ----
        // It keeps the reader's orientation, shows the page setup and Preview's options.
        let base = portrait_a4();
        let shared = std::rc::Rc::new(std::cell::Cell::new(chosen));
        let operation = pdf_print::print_operation(
            &prepare(landscape_a4),
            "Panel",
            &base,
            shared.clone(),
            true,
            main_thread,
        );
        assert_eq!(
            operation.printInfo().orientation(),
            NSPaperOrientation::Portrait
        );
        let panel = operation.printPanel();
        let options = panel.options();
        assert!(options.contains(NSPrintPanelOptions::ShowsOrientation));
        assert!(options.contains(NSPrintPanelOptions::ShowsPaperSize));
        assert!(options.contains(NSPrintPanelOptions::ShowsPreview));
        let controllers = panel.accessoryControllers();
        assert_eq!(controllers.count(), 1, "Preview's options are in the panel");
        let controller = controllers.firstObject().unwrap();
        let summary: Retained<NSArray<AnyObject>> = msg_send![&*controller, localizedSummaryItems];
        assert_eq!(summary.count(), 4, "one summary item per option");
        let keys: Retained<NSSet<NSString>> =
            msg_send![&*controller, keyPathsForValuesAffectingPreview];
        assert!(keys.containsObject(&NSString::from_str("summary")));
        let text: Retained<NSString> = msg_send![&*controller, summary];
        assert!(
            text.to_string().contains("85%"),
            "the summary follows the options: {text}"
        );
        let _ = (shared, base.retain());
    }
}
