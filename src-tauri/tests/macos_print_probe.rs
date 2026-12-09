// TEMPORARY probe for #178: report where a landscape orientation is lost on a
// real macOS runner. Remove before merging.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/pdf_print.rs"]
mod pdf_print;

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    use objc2::{runtime::ProtocolObject, AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSPrintInfo, NSPrintJobSavingURL, NSPrintSaveJob};
    use objc2_foundation::{NSCopying, NSString, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPrintScalingMode};

    let main_thread = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(main_thread);
    let describe = |label: &str, info: &NSPrintInfo| {
        let size = info.paperSize();
        println!(
            "PROBE {label}: orientation={:?} paper={}x{}",
            info.orientation(),
            size.width,
            size.height,
        );
    };
    unsafe {
        let source = include_bytes!("fixtures/landscape-a4.pdf");
        let document = pdf_print::prepare_document(source).unwrap();
        let page = document.pageAtIndex(0).unwrap();
        let bounds = page.boundsForBox(PDFDisplayBox::CropBox);
        println!(
            "PROBE page: {}x{} rotation={}",
            bounds.size.width,
            bounds.size.height,
            page.rotation()
        );

        let shared = NSPrintInfo::sharedPrintInfo();
        describe("shared", &shared);
        let oriented = pdf_print::print_info_for(&document, &shared);
        describe("oriented copy", &oriented);
        describe("shared after", &shared);

        for auto_rotate in [false, true] {
            let operation = document
                .printOperationForPrintInfo_scalingMode_autoRotate(
                    Some(&oriented),
                    PDFPrintScalingMode::PageScaleDownToFit,
                    auto_rotate,
                    main_thread,
                )
                .unwrap();
            describe(
                &format!("operation (autoRotate={auto_rotate})"),
                &operation.printInfo(),
            );
            println!(
                "PROBE operation (autoRotate={auto_rotate}) same printInfo object: {}",
                std::ptr::eq(&*operation.printInfo(), &*oriented)
            );
            println!(
                "PROBE panel options (autoRotate={auto_rotate}): {:?}",
                operation.printPanel().options()
            );
        }

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("probe.pdf");
        let url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()));
        let job = oriented.copy();
        job.setJobDisposition(NSPrintSaveJob);
        job.dictionary()
            .setObject_forKey(&url, ProtocolObject::from_ref(NSPrintJobSavingURL));
        describe("save job", &job);
        pdf_print::run_print(&document, "Probe", &job, false, main_thread).unwrap();
        let printed = PDFDocument::initWithURL(PDFDocument::alloc(), &url).unwrap();
        let paper = printed
            .pageAtIndex(0)
            .unwrap()
            .boundsForBox(PDFDisplayBox::CropBox);
        println!(
            "PROBE printed paper: {}x{}",
            paper.size.width, paper.size.height
        );
    }
}
