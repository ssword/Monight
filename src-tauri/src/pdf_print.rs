//! Print the prepared in-memory PDF, rather than the reader's filtered webview.
//! WKWebView's JavaScript iframe print call does not open a macOS print panel.
//!
//! Pages are drawn by Monight's own print view with Preview's print options,
//! which the reader sets in the panel and which are remembered between prints (#182).

use std::cell::Cell;
use std::rc::Rc;

use objc2::{rc::Retained, AnyThread, MainThreadMarker};
use objc2_app_kit::{NSPrintInfo, NSPrintOperation, NSPrintPanelOptions, NSPrintingPaginationMode};
use objc2_foundation::{NSCopying, NSData, NSString, NSUserDefaults};
use objc2_pdf_kit::PDFDocument;

use crate::print_layout::PrintOptions;
use crate::print_panel::{self, PrintOptionsController, PrintView, SharedOptions};

/// Must run on the application main thread. No source or temporary file is written.
pub fn print(bytes: &[u8], title: &str) -> Result<(), String> {
    let main_thread = MainThreadMarker::new().ok_or("PDF printing requires the main thread")?;
    let defaults = NSUserDefaults::standardUserDefaults();
    let document = prepare_document(bytes)?;
    let options = print_panel::load_options(&defaults);
    let printed = run_print(
        &document,
        title,
        &NSPrintInfo::sharedPrintInfo(),
        options,
        true,
        main_thread,
    )?;
    // Remember what the reader printed with; a cancelled panel changes nothing.
    if let Some(options) = printed {
        print_panel::save_options(&defaults, options);
    }
    Ok(())
}

/// Runs the print operation. Returns the options the pages were printed with,
/// or `None` when the reader cancelled the panel.
pub(super) fn run_print(
    document: &PDFDocument,
    title: &str,
    print_info: &NSPrintInfo,
    options: PrintOptions,
    show_panels: bool,
    main_thread: MainThreadMarker,
) -> Result<Option<PrintOptions>, String> {
    let shared: SharedOptions = Rc::new(Cell::new(options));
    let operation = print_operation(
        document,
        title,
        print_info,
        shared.clone(),
        show_panels,
        main_thread,
    );
    // A cancelled panel is a normal outcome. Neither completion nor cancellation
    // changes the source Document or acknowledges its unsaved edits.
    Ok(operation.runOperation().then(|| shared.get()))
}

/// The print operation for `document`: Monight's print view, with Preview's
/// options and the page setup in the panel. `print_info` itself is not changed.
pub(super) fn print_operation(
    document: &PDFDocument,
    title: &str,
    print_info: &NSPrintInfo,
    options: SharedOptions,
    show_panels: bool,
    main_thread: MainThreadMarker,
) -> Retained<NSPrintOperation> {
    let print_info = print_info.copy();
    // The view draws whole sheets and places pages inside the printable area itself.
    print_info.setLeftMargin(0.0);
    print_info.setRightMargin(0.0);
    print_info.setTopMargin(0.0);
    print_info.setBottomMargin(0.0);
    print_info.setHorizontalPagination(NSPrintingPaginationMode::Clip);
    print_info.setVerticalPagination(NSPrintingPaginationMode::Clip);
    print_info.setHorizontallyCentered(false);
    print_info.setVerticallyCentered(false);
    let view = PrintView::new(document, options.clone(), &print_info, main_thread);
    let operation = NSPrintOperation::printOperationWithView_printInfo(&view, &print_info);
    operation.setJobTitle(Some(&NSString::from_str(title)));
    operation.setShowsPrintPanel(show_panels);
    operation.setShowsProgressPanel(show_panels);
    // Show the page setup, so the reader can change the paper and its
    // orientation, and Preview's options below it.
    let panel = operation.printPanel();
    panel.setOptions(
        panel.options()
            | NSPrintPanelOptions::ShowsOrientation
            | NSPrintPanelOptions::ShowsPaperSize
            | NSPrintPanelOptions::ShowsPreview,
    );
    let controller = PrintOptionsController::new(options, main_thread);
    // SAFETY: the panel keeps the controller for as long as the operation runs.
    unsafe { panel.addAccessoryController(&controller) };
    operation
}

pub(super) fn prepare_document(bytes: &[u8]) -> Result<Retained<PDFDocument>, String> {
    // SAFETY: NSData owns its copy and each PDFKit object remains confined to
    // this thread. This separate document is never serialized over the source.
    unsafe {
        let data = NSData::with_bytes(bytes);
        let document = PDFDocument::initWithData(PDFDocument::alloc(), &data)
            .ok_or("Unable to open the prepared PDF for printing")?;
        if document.isLocked() || !document.allowsPrinting() {
            return Err("Document permissions prohibit printing".into());
        }
        if document.pageCount() == 0 {
            return Err("The prepared PDF has no pages to print".into());
        }
        for index in 0..document.pageCount() {
            let page = document
                .pageAtIndex(index)
                .ok_or("Unable to read a print page")?;
            for annotation in page.annotations() {
                // Include a visible highlight even when an imported one lacks the
                // PDF Print flag. Keep hidden objects hidden. Notes print only with
                // Show Notes, which the print view applies.
                let subtype = annotation.r#type().map(|value| value.to_string());
                if annotation.shouldDisplay() && subtype.as_deref() == Some("Highlight") {
                    annotation.setShouldPrint(true);
                }
            }
        }
        Ok(document)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_markup_prints_without_altering_input_or_exposing_hidden_markup() {
        // Exercise the actual PDFKit flag behavior, not a mock print operation.
        unsafe {
            let original = include_bytes!("../tests/fixtures/native-annotations/annotated.pdf");
            let document =
                PDFDocument::initWithData(PDFDocument::alloc(), &NSData::with_bytes(original))
                    .unwrap();
            let page = document.pageAtIndex(0).unwrap();
            let annotations = page.annotations();
            let highlight = annotations
                .iter()
                .find(|annotation| {
                    annotation
                        .r#type()
                        .is_some_and(|value| value.to_string() == "Highlight")
                })
                .unwrap();
            highlight.setShouldPrint(false);
            let bytes = document.dataRepresentation().unwrap().to_vec();
            let before = bytes.clone();
            let prepared = prepare_document(&bytes).unwrap();
            let prepared_page = prepared.pageAtIndex(0).unwrap();
            let prepared_annotations = prepared_page.annotations();
            let printed = prepared_annotations
                .iter()
                .find(|annotation| {
                    annotation
                        .r#type()
                        .is_some_and(|value| value.to_string() == "Highlight")
                })
                .unwrap();
            assert!(printed.shouldPrint());
            assert_eq!(bytes, before);
            assert!(!highlight.shouldPrint());
            highlight.setShouldDisplay(false);
            let hidden_bytes = document.dataRepresentation().unwrap().to_vec();
            let hidden = prepare_document(&hidden_bytes).unwrap();
            let hidden_page = hidden.pageAtIndex(0).unwrap();
            let hidden_annotations = hidden_page.annotations();
            let hidden_highlight = hidden_annotations
                .iter()
                .find(|annotation| {
                    annotation
                        .r#type()
                        .is_some_and(|value| value.to_string() == "Highlight")
                })
                .unwrap();
            assert!(!hidden_highlight.shouldDisplay());
            assert!(!hidden_highlight.shouldPrint());
        }
    }

    #[test]
    fn invalid_or_locked_pdf_is_rejected_without_opening_a_print_panel() {
        assert!(prepare_document(b"not a PDF").is_err());
        assert!(prepare_document(include_bytes!(
            "../tests/fixtures/protected-documents/password-encrypted.pdf"
        ))
        .is_err());
        assert!(prepare_document(include_bytes!(
            "../tests/fixtures/protected-documents/permission-restricted.pdf"
        ))
        .is_ok());
    }
}
