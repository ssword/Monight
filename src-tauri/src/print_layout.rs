//! Preview's print options and where they put each page on the sheet (#182).
//!
//! Plain geometry, independent of AppKit: the macOS print view draws what these
//! placements describe. Coordinates are points with the origin at the lower left,
//! as in PDF and AppKit.

/// How each page is sized on the sheet.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Scaling {
    /// The page at this percentage of its own size, centred; what overflows is cropped.
    Percent(u16),
    /// Scale to Fit ▸ Print Entire Image: the whole page, as large as fits.
    FitEntire,
    /// Scale to Fit ▸ Fill Entire Paper: the page covers the area; what overflows is cropped.
    FillPaper,
}

/// The reader's choices in the print panel, remembered between prints.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PrintOptions {
    /// Turn each page a quarter turn when that fits the paper better.
    pub auto_rotate: bool,
    pub scaling: Scaling,
    /// Copies of the same page on each sheet: one of `COPIES_PER_PAGE`.
    pub copies_per_page: u8,
    /// Print note (Text) annotations. Highlights always print.
    pub show_notes: bool,
}

/// Preview's defaults.
impl Default for PrintOptions {
    fn default() -> Self {
        Self {
            auto_rotate: true,
            scaling: Scaling::FitEntire,
            copies_per_page: 1,
            show_notes: false,
        }
    }
}

/// The choices Preview's Copies per page menu offers.
pub const COPIES_PER_PAGE: [u8; 6] = [1, 2, 4, 6, 9, 16];
/// The percentage the Scale field starts at and the range it accepts.
pub const DEFAULT_PERCENT: u16 = 100;
pub const PERCENT_RANGE: std::ops::RangeInclusive<u16> = 1..=1000;

impl PrintOptions {
    /// Brings stored or typed values back into range, so a bad value never reaches layout.
    pub fn sanitized(self) -> Self {
        let scaling = match self.scaling {
            Scaling::Percent(percent) => {
                Scaling::Percent(percent.clamp(*PERCENT_RANGE.start(), *PERCENT_RANGE.end()))
            }
            other => other,
        };
        let copies_per_page = if COPIES_PER_PAGE.contains(&self.copies_per_page) {
            self.copies_per_page
        } else {
            1
        };
        Self {
            scaling,
            copies_per_page,
            ..self
        }
    }

    /// The stored form of `scaling`: a mode name and, for `Percent`, the percentage.
    pub fn scaling_mode(&self) -> (&'static str, u16) {
        match self.scaling {
            Scaling::Percent(percent) => ("percent", percent),
            Scaling::FitEntire => ("fit", DEFAULT_PERCENT),
            Scaling::FillPaper => ("fill", DEFAULT_PERCENT),
        }
    }

    /// Reads `scaling` back from its stored form; anything unknown is the default.
    pub fn scaling_from_mode(mode: Option<&str>, percent: Option<u16>) -> Scaling {
        match mode {
            Some("percent") => Scaling::Percent(percent.unwrap_or(DEFAULT_PERCENT)),
            Some("fill") => Scaling::FillPaper,
            _ => Scaling::FitEntire,
        }
    }

    /// The print panel's one-line summaries, as (name, description) pairs.
    pub fn summary(&self) -> Vec<(&'static str, String)> {
        let on_off = |on: bool| if on { "On" } else { "Off" }.to_string();
        let scaling = match self.scaling {
            Scaling::Percent(percent) => format!("{percent}%"),
            Scaling::FitEntire => "Scale to Fit (Print Entire Image)".to_string(),
            Scaling::FillPaper => "Scale to Fit (Fill Entire Paper)".to_string(),
        };
        vec![
            ("Auto Rotate", on_off(self.auto_rotate)),
            ("Scale", scaling),
            ("Copies per page", self.copies_per_page.to_string()),
            ("Show Notes", on_off(self.show_notes)),
        ]
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[cfg(test)]
impl Rect {
    fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

/// One copy of the page on the sheet. To draw it: clip to `cell`, move to the
/// centre of `cell`, turn a quarter counter-clockwise if `quarter_turn`, scale by
/// `scale`, then draw the page (as displayed) centred on that point.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    pub cell: Rect,
    pub quarter_turn: bool,
    pub scale: f64,
}

#[cfg(test)]
impl Placement {
    /// Where a point of the displayed page (origin at its lower left) lands on the sheet.
    pub fn map(&self, page: Size, x: f64, y: f64) -> (f64, f64) {
        let (dx, dy) = (
            (x - page.width / 2.0) * self.scale,
            (y - page.height / 2.0) * self.scale,
        );
        let (dx, dy) = if self.quarter_turn {
            (-dy, dx)
        } else {
            (dx, dy)
        };
        let (cx, cy) = self.cell.center();
        (cx + dx, cy + dy)
    }
}

/// Where each copy of a page goes within `area`, the printable part of the sheet.
/// `page` is the page as displayed (its crop box after its saved rotation).
pub fn layout_sheet(page: Size, area: Rect, options: &PrintOptions) -> Vec<Placement> {
    let options = options.sanitized();
    let (columns, rows) = grid(page, area, &options);
    let cell_width = area.width / columns as f64;
    let cell_height = area.height / rows as f64;
    let mut placements = Vec::with_capacity(columns * rows);
    // Left to right, top to bottom, as Preview fills the sheet.
    for row in 0..rows {
        for column in 0..columns {
            let cell = Rect {
                x: area.x + column as f64 * cell_width,
                y: area.y + area.height - (row + 1) as f64 * cell_height,
                width: cell_width,
                height: cell_height,
            };
            placements.push(place(page, cell, &options));
        }
    }
    placements
}

/// The page sized and turned within one cell.
fn place(page: Size, cell: Rect, options: &PrintOptions) -> Placement {
    let quarter_turn = options.auto_rotate && should_turn(page, cell);
    let (width, height) = if quarter_turn {
        (page.height, page.width)
    } else {
        (page.width, page.height)
    };
    let scale = match options.scaling {
        Scaling::Percent(percent) => f64::from(percent) / 100.0,
        Scaling::FitEntire => (cell.width / width).min(cell.height / height),
        Scaling::FillPaper => (cell.width / width).max(cell.height / height),
    };
    Placement {
        cell,
        quarter_turn,
        scale,
    }
}

/// A landscape page in a portrait cell, or the other way round. Square shapes never turn.
fn should_turn(page: Size, cell: Rect) -> bool {
    let landscape = |width: f64, height: f64| width > height;
    let portrait = |width: f64, height: f64| width < height;
    (landscape(page.width, page.height) && portrait(cell.width, cell.height))
        || (portrait(page.width, page.height) && landscape(cell.width, cell.height))
}

/// Columns and rows for the copies: of the arrangements of that many cells,
/// the one where each copy prints largest.
fn grid(page: Size, area: Rect, options: &PrintOptions) -> (usize, usize) {
    let copies = usize::from(options.copies_per_page);
    let fit = PrintOptions {
        scaling: Scaling::FitEntire,
        ..*options
    };
    (1..=copies)
        .filter(|columns| copies % columns == 0)
        .map(|columns| (columns, copies / columns))
        .max_by(|a, b| {
            let size = |(columns, rows): (usize, usize)| {
                let cell = Rect {
                    x: 0.0,
                    y: 0.0,
                    width: area.width / columns as f64,
                    height: area.height / rows as f64,
                };
                place(page, cell, &fit).scale
            };
            size(*a).total_cmp(&size(*b))
        })
        .unwrap_or((1, 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    const A4: Rect = Rect {
        x: 18.0,
        y: 18.0,
        width: 559.0,
        height: 806.0,
    };
    const LETTER_PAGE: Size = Size {
        width: 612.0,
        height: 792.0,
    };
    /// 240 x 140 mm, the size of a Chinese e-fapiao.
    const RECEIPT: Size = Size {
        width: 680.3,
        height: 396.9,
    };

    fn options(change: impl FnOnce(&mut PrintOptions)) -> PrintOptions {
        let mut options = PrintOptions::default();
        change(&mut options);
        options
    }

    /// The four corners of the page as placed on the sheet: (left, bottom, right, top).
    fn bounds(placement: &Placement, page: Size) -> (f64, f64, f64, f64) {
        let corners = [
            (0.0, 0.0),
            (page.width, 0.0),
            (0.0, page.height),
            (page.width, page.height),
        ]
        .map(|(x, y)| placement.map(page, x, y));
        let xs = corners.map(|corner| corner.0);
        let ys = corners.map(|corner| corner.1);
        let min = |values: [f64; 4]| values.into_iter().fold(f64::INFINITY, f64::min);
        let max = |values: [f64; 4]| values.into_iter().fold(f64::NEG_INFINITY, f64::max);
        (min(xs), min(ys), max(xs), max(ys))
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 0.01
    }

    #[test]
    fn defaults_are_previews() {
        let defaults = PrintOptions::default();
        assert!(defaults.auto_rotate);
        assert_eq!(defaults.scaling, Scaling::FitEntire);
        assert_eq!(defaults.copies_per_page, 1);
        assert!(!defaults.show_notes);
    }

    #[test]
    fn a_receipt_is_turned_and_enlarged_to_fit_portrait_paper() {
        let [placement] = layout_sheet(RECEIPT, A4, &PrintOptions::default())[..] else {
            panic!("expected one copy");
        };
        assert!(placement.quarter_turn);
        assert!(
            placement.scale > 1.0,
            "expected enlarged, got {}",
            placement.scale
        );
        let (left, bottom, right, top) = bounds(&placement, RECEIPT);
        // Whole, and touching the sheet's printable area on its long side.
        assert!(left >= A4.x - 0.01 && right <= A4.x + A4.width + 0.01);
        assert!(bottom >= A4.y - 0.01 && top <= A4.y + A4.height + 0.01);
        assert!(close(right - left, A4.width) || close(top - bottom, A4.height));
    }

    #[test]
    fn a_quarter_turn_puts_the_top_of_the_page_on_the_left() {
        let [placement] = layout_sheet(RECEIPT, A4, &PrintOptions::default())[..] else {
            panic!("expected one copy");
        };
        let (top_x, _) = placement.map(RECEIPT, RECEIPT.width / 2.0, RECEIPT.height);
        let (bottom_x, _) = placement.map(RECEIPT, RECEIPT.width / 2.0, 0.0);
        assert!(top_x < bottom_x);
    }

    #[test]
    fn without_auto_rotate_a_landscape_page_keeps_its_orientation() {
        let options = options(|options| options.auto_rotate = false);
        let [placement] = layout_sheet(RECEIPT, A4, &options)[..] else {
            panic!("expected one copy");
        };
        assert!(!placement.quarter_turn);
        let (left, _, right, _) = bounds(&placement, RECEIPT);
        assert!(
            close(right - left, A4.width),
            "fits the width: {}",
            right - left
        );
    }

    #[test]
    fn a_portrait_page_on_portrait_paper_is_not_turned() {
        let [placement] = layout_sheet(LETTER_PAGE, A4, &PrintOptions::default())[..] else {
            panic!("expected one copy");
        };
        assert!(!placement.quarter_turn);
        assert!(placement.scale < 1.0);
    }

    #[test]
    fn fill_entire_paper_covers_the_area() {
        let options = options(|options| options.scaling = Scaling::FillPaper);
        let [placement] = layout_sheet(RECEIPT, A4, &options)[..] else {
            panic!("expected one copy");
        };
        let (left, bottom, right, top) = bounds(&placement, RECEIPT);
        assert!(left <= A4.x + 0.01 && right >= A4.x + A4.width - 0.01);
        assert!(bottom <= A4.y + 0.01 && top >= A4.y + A4.height - 0.01);
        let fit = layout_sheet(RECEIPT, A4, &PrintOptions::default())[0];
        assert!(placement.scale > fit.scale);
    }

    #[test]
    fn a_percentage_scales_the_page_itself_centred() {
        let options = options(|options| options.scaling = Scaling::Percent(50));
        let [placement] = layout_sheet(LETTER_PAGE, A4, &options)[..] else {
            panic!("expected one copy");
        };
        assert_eq!(placement.scale, 0.5);
        let (left, bottom, right, top) = bounds(&placement, LETTER_PAGE);
        assert!(close(right - left, 306.0) && close(top - bottom, 396.0));
        assert!(close((left + right) / 2.0, A4.x + A4.width / 2.0));
        assert!(close((bottom + top) / 2.0, A4.y + A4.height / 2.0));
    }

    #[test]
    fn copies_per_page_fill_the_sheet_in_reading_order() {
        for copies in COPIES_PER_PAGE {
            let options = options(|options| options.copies_per_page = copies);
            let placements = layout_sheet(RECEIPT, A4, &options);
            assert_eq!(placements.len(), usize::from(copies));
            let area: f64 = placements
                .iter()
                .map(|p| p.cell.width * p.cell.height)
                .sum();
            assert!(close(area, A4.width * A4.height));
            for placement in &placements {
                let (left, bottom, right, top) = bounds(placement, RECEIPT);
                let cell = placement.cell;
                assert!(left >= cell.x - 0.01 && right <= cell.x + cell.width + 0.01);
                assert!(bottom >= cell.y - 0.01 && top <= cell.y + cell.height + 0.01);
            }
            // The first copy is at the top left.
            let first = placements[0].cell;
            assert!(placements
                .iter()
                .all(|p| p.cell.y <= first.y && (p.cell.y < first.y || p.cell.x >= first.x)));
        }
    }

    #[test]
    fn copies_are_arranged_so_each_prints_largest() {
        // Two receipts on portrait A4 stack one above the other, unturned.
        let options = options(|options| options.copies_per_page = 2);
        let placements = layout_sheet(RECEIPT, A4, &options);
        assert!(close(placements[0].cell.width, A4.width));
        assert!(placements.iter().all(|placement| !placement.quarter_turn));
    }

    #[test]
    fn out_of_range_values_are_brought_back() {
        let options = PrintOptions {
            scaling: Scaling::Percent(0),
            copies_per_page: 3,
            ..PrintOptions::default()
        }
        .sanitized();
        assert_eq!(options.scaling, Scaling::Percent(1));
        assert_eq!(options.copies_per_page, 1);
        let huge = PrintOptions {
            scaling: Scaling::Percent(u16::MAX),
            ..PrintOptions::default()
        };
        assert_eq!(huge.sanitized().scaling, Scaling::Percent(1000));
    }

    #[test]
    fn scaling_round_trips_through_its_stored_form() {
        for scaling in [Scaling::Percent(37), Scaling::FitEntire, Scaling::FillPaper] {
            let options = PrintOptions {
                scaling,
                ..PrintOptions::default()
            };
            let (mode, percent) = options.scaling_mode();
            assert_eq!(
                PrintOptions::scaling_from_mode(Some(mode), Some(percent)),
                scaling
            );
        }
        assert_eq!(
            PrintOptions::scaling_from_mode(Some("bogus"), None),
            Scaling::FitEntire
        );
        assert_eq!(
            PrintOptions::scaling_from_mode(None, Some(50)),
            Scaling::FitEntire
        );
    }

    #[test]
    fn the_summary_names_every_option() {
        let names: Vec<_> = PrintOptions::default()
            .summary()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        assert_eq!(
            names,
            ["Auto Rotate", "Scale", "Copies per page", "Show Notes"]
        );
    }
}
