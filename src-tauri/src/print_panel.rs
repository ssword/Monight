//! The macOS print view and Preview's print options in the print panel (#182).
//!
//! PDFKit's own print operation fixes rotation and scaling when it is built, and
//! offers no custom scale, fill or copies per page. Monight draws the pages
//! itself instead: one sheet per page, each holding `copies_per_page` copies,
//! placed by `print_layout`. The options live in one shared cell that the panel
//! controls write and the view reads, so the panel preview follows every change.

use std::cell::{Cell, OnceCell};
use std::f64::consts::FRAC_PI_2;
use std::rc::Rc;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObjectProtocol};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly, Message};
use objc2_app_kit::{
    NSButton, NSControlStateValueOff, NSControlStateValueOn, NSGraphicsContext, NSPopUpButton,
    NSPrintInfo, NSPrintOperation, NSPrintPanelAccessorizing,
    NSPrintPanelAccessorySummaryItemDescriptionKey, NSPrintPanelAccessorySummaryItemNameKey,
    NSPrintPanelAccessorySummaryKey, NSTextField, NSView, NSViewController,
};
use objc2_core_graphics::CGContext;
use objc2_foundation::{
    ns_string, NSArray, NSDictionary, NSInteger, NSPoint, NSRange, NSRect, NSSet, NSSize, NSString,
    NSUserDefaults,
};
use objc2_pdf_kit::{PDFAnnotation, PDFDisplayBox, PDFDocument};

use crate::print_layout::{self, PrintOptions, Scaling, COPIES_PER_PAGE};

/// The options shared by the panel controls and the print view.
pub type SharedOptions = Rc<Cell<PrintOptions>>;

// ---------------------------------------------------------------------------
// Remembered between prints
// ---------------------------------------------------------------------------

const AUTO_ROTATE_KEY: &str = "PrintAutoRotate";
const SCALING_KEY: &str = "PrintScaling";
const SCALE_PERCENT_KEY: &str = "PrintScalePercent";
const COPIES_PER_PAGE_KEY: &str = "PrintCopiesPerPage";
const SHOW_NOTES_KEY: &str = "PrintShowNotes";

/// The reader's last print options, or Preview's defaults for any not yet stored.
pub fn load_options(defaults: &NSUserDefaults) -> PrintOptions {
    let fallback = PrintOptions::default();
    let key = NSString::from_str;
    let stored = |name: &str| defaults.objectForKey(&key(name)).is_some();
    let bool_or = |name: &str, default: bool| {
        if stored(name) {
            defaults.boolForKey(&key(name))
        } else {
            default
        }
    };
    let integer = |name: &str| stored(name).then(|| defaults.integerForKey(&key(name)));
    let mode = defaults
        .stringForKey(&key(SCALING_KEY))
        .map(|mode| mode.to_string());
    let percent =
        integer(SCALE_PERCENT_KEY).map(|value| value.clamp(0, u16::MAX as NSInteger) as u16);
    PrintOptions {
        auto_rotate: bool_or(AUTO_ROTATE_KEY, fallback.auto_rotate),
        scaling: PrintOptions::scaling_from_mode(mode.as_deref(), percent),
        copies_per_page: integer(COPIES_PER_PAGE_KEY)
            .map(|value| value.clamp(0, 255) as u8)
            .unwrap_or(fallback.copies_per_page),
        show_notes: bool_or(SHOW_NOTES_KEY, fallback.show_notes),
    }
    .sanitized()
}

/// Remembers the options the reader printed with, for the next print.
pub fn save_options(defaults: &NSUserDefaults, options: PrintOptions) {
    let options = options.sanitized();
    let key = NSString::from_str;
    let (mode, percent) = options.scaling_mode();
    defaults.setBool_forKey(options.auto_rotate, &key(AUTO_ROTATE_KEY));
    // SAFETY: an NSString is a valid property-list value.
    unsafe { defaults.setObject_forKey(Some(&NSString::from_str(mode)), &key(SCALING_KEY)) };
    defaults.setInteger_forKey(percent as NSInteger, &key(SCALE_PERCENT_KEY));
    defaults.setInteger_forKey(
        NSInteger::from(options.copies_per_page),
        &key(COPIES_PER_PAGE_KEY),
    );
    defaults.setBool_forKey(options.show_notes, &key(SHOW_NOTES_KEY));
}

// ---------------------------------------------------------------------------
// The print view
// ---------------------------------------------------------------------------

pub struct PrintViewIvars {
    document: Retained<PDFDocument>,
    options: SharedOptions,
    /// The print settings the view was made for, used when no operation is running.
    print_info: Retained<NSPrintInfo>,
    /// Each page's note (Text) annotations that are visible in the Document.
    /// PDFKit's page drawing leaves notes out, so the view draws them itself
    /// when Show Notes is on.
    notes: Vec<Vec<Retained<PDFAnnotation>>>,
}

define_class!(
    // SAFETY: NSView has no subclassing requirements beyond its designated
    // initializer, which `PrintView::new` calls; the view does not implement Drop.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "MonightPrintView"]
    #[ivars = PrintViewIvars]
    pub struct PrintView;

    impl PrintView {
        /// One sheet per page of the Document.
        #[unsafe(method(knowsPageRange:))]
        fn knows_page_range(&self, range: *mut NSRange) -> bool {
            let count = self.page_count();
            let paper = self.print_info().paperSize();
            // SAFETY: AppKit passes a valid pointer to fill in.
            unsafe { *range = NSRange::new(1, count) };
            self.setFrameSize(NSSize::new(paper.width, paper.height * count as f64));
            true
        }

        /// Sheet `page` (counted from 1), stacked from the top of the view.
        #[unsafe(method(rectForPage:))]
        fn rect_for_page(&self, page: NSInteger) -> NSRect {
            self.sheet_rect(page.max(1) as usize - 1)
        }

        #[unsafe(method(drawRect:))]
        fn draw_rect(&self, dirty: NSRect) {
            let Some(context) = NSGraphicsContext::currentContext() else {
                return;
            };
            let context = context.CGContext();
            let options = self.ivars().options.get();
            // Notes never come with the page drawing; see `draw_notes`.
            for note in self.ivars().notes.iter().flatten() {
                // SAFETY: the notes belong to this view's own copy of the Document.
                unsafe { show_note(note, false) };
            }
            for index in 0..self.page_count() {
                let sheet = self.sheet_rect(index);
                if !intersects(sheet, dirty) {
                    continue;
                }
                self.draw_sheet(&context, index, sheet, &options);
            }
        }
    }
);

impl PrintView {
    pub fn new(
        document: &PDFDocument,
        options: SharedOptions,
        print_info: &NSPrintInfo,
        mtm: MainThreadMarker,
    ) -> Retained<Self> {
        let notes = visible_notes(document);
        let this = Self::alloc(mtm).set_ivars(PrintViewIvars {
            document: document.retain(),
            options,
            print_info: print_info.retain(),
            notes,
        });
        let paper = print_info.paperSize();
        // SAFETY: initWithFrame: is NSView's designated initializer.
        unsafe { msg_send![super(this), initWithFrame: NSRect::new(NSPoint::new(0.0, 0.0), paper)] }
    }

    fn page_count(&self) -> usize {
        // SAFETY: reading the page count of a retained document.
        unsafe { self.ivars().document.pageCount() }
    }

    /// The running operation's settings, which the panel changes; otherwise the view's own.
    fn print_info(&self) -> Retained<NSPrintInfo> {
        NSPrintOperation::currentOperation(self.mtm())
            .map(|operation| operation.printInfo())
            .unwrap_or_else(|| self.ivars().print_info.clone())
    }

    fn sheet_rect(&self, index: usize) -> NSRect {
        let paper = self.print_info().paperSize();
        let from_bottom = self.page_count().saturating_sub(index + 1) as f64;
        NSRect::new(NSPoint::new(0.0, from_bottom * paper.height), paper)
    }

    /// The printable part of a sheet: inside the printer's margins.
    fn printable_area(&self, sheet: NSRect) -> print_layout::Rect {
        let info = self.print_info();
        let bounds = info.imageablePageBounds();
        let usable = bounds.size.width > 1.0 && bounds.size.height > 1.0;
        let (x, y, width, height) = if usable {
            (
                bounds.origin.x,
                bounds.origin.y,
                bounds.size.width,
                bounds.size.height,
            )
        } else {
            (0.0, 0.0, sheet.size.width, sheet.size.height)
        };
        print_layout::Rect {
            x: sheet.origin.x + x,
            y: sheet.origin.y + y,
            width,
            height,
        }
    }

    fn draw_sheet(&self, context: &CGContext, index: usize, sheet: NSRect, options: &PrintOptions) {
        // SAFETY: the page belongs to the retained document and is drawn on the main thread.
        let Some(page) = (unsafe { self.ivars().document.pageAtIndex(index) }) else {
            return;
        };
        let displayed = displayed_size(&page);
        for placement in print_layout::layout_sheet(displayed, self.printable_area(sheet), options)
        {
            let cell = placement.cell;
            let context = Some(context);
            CGContext::save_g_state(context);
            CGContext::clip_to_rect(
                context,
                NSRect::new(
                    NSPoint::new(cell.x, cell.y),
                    NSSize::new(cell.width, cell.height),
                ),
            );
            CGContext::translate_ctm(
                context,
                cell.x + cell.width / 2.0,
                cell.y + cell.height / 2.0,
            );
            if placement.quarter_turn {
                CGContext::rotate_ctm(context, FRAC_PI_2);
            }
            CGContext::scale_ctm(context, placement.scale, placement.scale);
            CGContext::translate_ctm(context, -displayed.width / 2.0, -displayed.height / 2.0);
            // SAFETY: drawWithBox:toContext: draws the page as displayed (its saved
            // rotation applied), with the box's lower left at the origin.
            unsafe { page.drawWithBox_toContext(PDFDisplayBox::CropBox, context.unwrap()) };
            if options.show_notes {
                self.draw_notes(context.unwrap(), index, &page);
            }
            CGContext::restore_g_state(context);
        }
    }
}

impl PrintView {
    /// Draws page `index`'s notes where the page drawing put the page: in the
    /// page's own space, mapped into the displayed box by the page's transform.
    fn draw_notes(&self, context: &CGContext, index: usize, page: &objc2_pdf_kit::PDFPage) {
        let Some(notes) = self.ivars().notes.get(index) else {
            return;
        };
        let context_ref = Some(context);
        CGContext::save_g_state(context_ref);
        // SAFETY: the page and its notes belong to this view's own copy of the Document.
        unsafe {
            CGContext::concat_ctm(context_ref, page.transformForBox(PDFDisplayBox::CropBox));
            for note in notes {
                show_note(note, true);
                note.drawWithBox_inContext(PDFDisplayBox::CropBox, context);
                show_note(note, false);
            }
        }
        CGContext::restore_g_state(context_ref);
    }
}

/// Whether a note displays and prints.
///
/// # Safety
/// The note must belong to a document used only on this thread.
unsafe fn show_note(note: &PDFAnnotation, shown: bool) {
    unsafe {
        note.setShouldDisplay(shown);
        note.setShouldPrint(shown);
    }
}

/// The page's crop box after its saved rotation.
pub fn displayed_size(page: &objc2_pdf_kit::PDFPage) -> print_layout::Size {
    // SAFETY: reading the geometry of a retained page.
    let (bounds, rotation) =
        unsafe { (page.boundsForBox(PDFDisplayBox::CropBox), page.rotation()) };
    let (width, height) = (bounds.size.width, bounds.size.height);
    if rotation.rem_euclid(180) == 90 {
        print_layout::Size {
            width: height,
            height: width,
        }
    } else {
        print_layout::Size { width, height }
    }
}

fn intersects(a: NSRect, b: NSRect) -> bool {
    a.origin.x < b.origin.x + b.size.width
        && b.origin.x < a.origin.x + a.size.width
        && a.origin.y < b.origin.y + b.size.height
        && b.origin.y < a.origin.y + a.size.height
}

/// Each page's note annotations that a reader can see in the Document.
fn visible_notes(document: &PDFDocument) -> Vec<Vec<Retained<PDFAnnotation>>> {
    let mut notes = Vec::new();
    // SAFETY: reading the annotations of a retained document on the main thread.
    unsafe {
        for index in 0..document.pageCount() {
            let mut page_notes = Vec::new();
            if let Some(page) = document.pageAtIndex(index) {
                for annotation in page.annotations() {
                    let is_note = annotation
                        .r#type()
                        .is_some_and(|kind| kind.to_string() == "Text");
                    if is_note && annotation.shouldDisplay() {
                        page_notes.push(annotation);
                    }
                }
            }
            notes.push(page_notes);
        }
    }
    notes
}

// ---------------------------------------------------------------------------
// The options in the print panel
// ---------------------------------------------------------------------------

struct Controls {
    auto_rotate: Retained<NSButton>,
    show_notes: Retained<NSButton>,
    scale: Retained<NSButton>,
    scale_percent: Retained<NSTextField>,
    scale_to_fit: Retained<NSButton>,
    entire_image: Retained<NSButton>,
    fill_paper: Retained<NSButton>,
    copies_per_page: Retained<NSPopUpButton>,
}

pub struct PrintOptionsIvars {
    options: SharedOptions,
    controls: OnceCell<Controls>,
}

/// The key the panel observes to refresh its preview; it changes with every option.
const SUMMARY_KEY: &str = "summary";

define_class!(
    // SAFETY: NSViewController has no subclassing requirements; the controller is
    // created with `init` and does not implement Drop.
    #[unsafe(super(NSViewController))]
    #[thread_kind = MainThreadOnly]
    #[name = "MonightPrintOptionsController"]
    #[ivars = PrintOptionsIvars]
    pub struct PrintOptionsController;

    impl PrintOptionsController {
        /// A checkbox, the percentage or the copies menu changed.
        #[unsafe(method(optionsChanged:))]
        fn options_changed(&self, _sender: Option<&AnyObject>) {
            self.read_controls();
        }

        /// Scale or Scale to Fit was chosen. (A separate action keeps these two
        /// radio buttons a group of their own.)
        #[unsafe(method(scalingChanged:))]
        fn scaling_changed(&self, _sender: Option<&AnyObject>) {
            self.read_controls();
        }

        /// Print Entire Image or Fill Entire Paper was chosen.
        #[unsafe(method(fitChanged:))]
        fn fit_changed(&self, _sender: Option<&AnyObject>) {
            self.read_controls();
        }

        /// The options in one line; observed by the panel through `SUMMARY_KEY`.
        #[unsafe(method_id(summary))]
        fn summary(&self) -> Retained<NSString> {
            let text = self
                .ivars()
                .options
                .get()
                .summary()
                .into_iter()
                .map(|(name, value)| format!("{name}: {value}"))
                .collect::<Vec<_>>()
                .join(", ");
            NSString::from_str(&text)
        }
    }

    unsafe impl NSObjectProtocol for PrintOptionsController {}

    unsafe impl NSPrintPanelAccessorizing for PrintOptionsController {
        #[unsafe(method_id(localizedSummaryItems))]
        fn localized_summary_items(
            &self,
        ) -> Retained<NSArray<NSDictionary<NSPrintPanelAccessorySummaryKey, NSString>>> {
            let items: Vec<_> = self
                .ivars()
                .options
                .get()
                .summary()
                .into_iter()
                .map(|(name, value)| {
                    let name = NSString::from_str(name);
                    let value = NSString::from_str(&value);
                    // SAFETY: the summary keys are AppKit statics valid for the process.
                    let (name_key, value_key) = unsafe {
                        (NSPrintPanelAccessorySummaryItemNameKey, NSPrintPanelAccessorySummaryItemDescriptionKey)
                    };
                    NSDictionary::from_slices(&[name_key, value_key], &[&*name, &*value])
                })
                .collect();
            NSArray::from_retained_slice(&items)
        }

        #[unsafe(method_id(keyPathsForValuesAffectingPreview))]
        fn key_paths_for_values_affecting_preview(&self) -> Retained<NSSet<NSString>> {
            NSSet::from_slice(&[&*NSString::from_str(SUMMARY_KEY)])
        }
    }
);

impl PrintOptionsController {
    pub fn new(options: SharedOptions, mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(PrintOptionsIvars {
            options,
            controls: OnceCell::new(),
        });
        // SAFETY: init is NSViewController's designated initializer without a nib.
        let this: Retained<Self> = unsafe { msg_send![super(this), init] };
        this.build_view();
        this
    }

    /// Lays out Preview's options in two columns, as Preview does.
    fn build_view(&self) {
        let mtm = self.mtm();
        let target: &AnyObject = self.as_ref();
        let options = self.ivars().options.get();
        let view = NSView::initWithFrame(
            NSView::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(440.0, 128.0)),
        );
        let place = |control: &NSView, x: f64, y: f64, width: f64, height: f64| {
            control.setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(width, height)));
            view.addSubview(control);
        };
        // SAFETY: each control targets this controller, which outlives the panel's
        // use of them, with an action this class defines.
        let (auto_rotate, show_notes, scale, scale_to_fit, entire_image, fill_paper) = unsafe {
            (
                NSButton::checkboxWithTitle_target_action(
                    ns_string!("Auto Rotate"),
                    Some(target),
                    Some(sel!(optionsChanged:)),
                    mtm,
                ),
                NSButton::checkboxWithTitle_target_action(
                    ns_string!("Show Notes"),
                    Some(target),
                    Some(sel!(optionsChanged:)),
                    mtm,
                ),
                NSButton::radioButtonWithTitle_target_action(
                    ns_string!("Scale:"),
                    Some(target),
                    Some(sel!(scalingChanged:)),
                    mtm,
                ),
                NSButton::radioButtonWithTitle_target_action(
                    ns_string!("Scale to Fit:"),
                    Some(target),
                    Some(sel!(scalingChanged:)),
                    mtm,
                ),
                NSButton::radioButtonWithTitle_target_action(
                    ns_string!("Print Entire Image"),
                    Some(target),
                    Some(sel!(fitChanged:)),
                    mtm,
                ),
                NSButton::radioButtonWithTitle_target_action(
                    ns_string!("Fill Entire Paper"),
                    Some(target),
                    Some(sel!(fitChanged:)),
                    mtm,
                ),
            )
        };
        let percent = match options.scaling {
            Scaling::Percent(percent) => percent,
            _ => print_layout::DEFAULT_PERCENT,
        };
        let scale_percent =
            NSTextField::textFieldWithString(&NSString::from_str(&percent.to_string()), mtm);
        let percent_sign = NSTextField::labelWithString(ns_string!("%"), mtm);
        let copies_label = NSTextField::labelWithString(ns_string!("Copies per page:"), mtm);
        let copies_per_page = NSPopUpButton::initWithFrame_pullsDown(
            NSPopUpButton::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(80.0, 26.0)),
            false,
        );
        for copies in COPIES_PER_PAGE {
            copies_per_page.addItemWithTitle(&NSString::from_str(&copies.to_string()));
        }
        // SAFETY: as for the buttons above.
        unsafe {
            scale_percent.setTarget(Some(target));
            scale_percent.setAction(Some(sel!(optionsChanged:)));
            copies_per_page.setTarget(Some(target));
            copies_per_page.setAction(Some(sel!(optionsChanged:)));
        }

        place(&auto_rotate, 20.0, 100.0, 180.0, 20.0);
        place(&show_notes, 230.0, 100.0, 180.0, 20.0);
        place(&scale, 20.0, 74.0, 100.0, 20.0);
        place(&scale_percent, 230.0, 72.0, 60.0, 22.0);
        place(&percent_sign, 294.0, 74.0, 20.0, 20.0);
        place(&scale_to_fit, 20.0, 48.0, 120.0, 20.0);
        place(&entire_image, 230.0, 48.0, 190.0, 20.0);
        place(&fill_paper, 230.0, 26.0, 190.0, 20.0);
        place(&copies_label, 20.0, 2.0, 140.0, 20.0);
        place(&copies_per_page, 228.0, -2.0, 80.0, 26.0);
        self.setView(&view);

        let controls = Controls {
            auto_rotate,
            show_notes,
            scale,
            scale_percent,
            scale_to_fit,
            entire_image,
            fill_paper,
            copies_per_page,
        };
        show(&controls, &options);
        let _ = self.ivars().controls.set(controls);
    }

    /// Takes the options from the controls, refreshes the panel preview and summary.
    fn read_controls(&self) {
        let Some(controls) = self.ivars().controls.get() else {
            return;
        };
        let on = |button: &NSButton| button.state() == NSControlStateValueOn;
        let scaling = if on(&controls.scale) {
            let percent = controls
                .scale_percent
                .integerValue()
                .clamp(0, u16::MAX as NSInteger);
            Scaling::Percent(percent as u16)
        } else if on(&controls.fill_paper) {
            Scaling::FillPaper
        } else {
            Scaling::FitEntire
        };
        let copies = COPIES_PER_PAGE
            .get(controls.copies_per_page.indexOfSelectedItem().max(0) as usize)
            .copied()
            .unwrap_or(1);
        let options = PrintOptions {
            auto_rotate: on(&controls.auto_rotate),
            scaling,
            copies_per_page: copies,
            show_notes: on(&controls.show_notes),
        }
        .sanitized();
        let key = NSString::from_str(SUMMARY_KEY);
        // SAFETY: manual key-value notifications for the observed `summary` key.
        unsafe {
            let _: () = msg_send![self, willChangeValueForKey: &*key];
        }
        self.ivars().options.set(options);
        // SAFETY: as above.
        unsafe {
            let _: () = msg_send![self, didChangeValueForKey: &*key];
        }
        show(controls, &options);
    }
}

/// Shows `options` in the controls, enabling only the fields that apply.
fn show(controls: &Controls, options: &PrintOptions) {
    let state = |on: bool| {
        if on {
            NSControlStateValueOn
        } else {
            NSControlStateValueOff
        }
    };
    let scaled = matches!(options.scaling, Scaling::Percent(_));
    controls.auto_rotate.setState(state(options.auto_rotate));
    controls.show_notes.setState(state(options.show_notes));
    controls.scale.setState(state(scaled));
    controls.scale_to_fit.setState(state(!scaled));
    controls
        .entire_image
        .setState(state(options.scaling != Scaling::FillPaper));
    controls
        .fill_paper
        .setState(state(options.scaling == Scaling::FillPaper));
    if let Scaling::Percent(percent) = options.scaling {
        controls.scale_percent.setIntegerValue(percent as NSInteger);
    }
    controls.scale_percent.setEnabled(scaled);
    controls.entire_image.setEnabled(!scaled);
    controls.fill_paper.setEnabled(!scaled);
    let index = COPIES_PER_PAGE
        .iter()
        .position(|copies| *copies == options.copies_per_page)
        .unwrap_or(0);
    controls
        .copies_per_page
        .selectItemAtIndex(index as NSInteger);
}
