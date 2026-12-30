//! Turns recognized spans and their boxes into the lines of a page, and the lines into Markdown
//! text that reads as written.
//!
//! One output line per line on the page, in reading order, with no guessed headings, lists or
//! tables: ADR 0007 keeps `pdf-inspector`'s own Markdown away from recognized pages because it
//! moved amounts out of their rows. The builder works from the spans' boxes instead, and allows
//! for a page scanned crooked by turning the page's coordinates back by its measured skew.
//! Shared by path with the helper, so it uses `std` only.

/// One recognized piece of text with its box (four corners, in pixels, y growing downward).
#[derive(Clone, Debug)]
pub struct Span {
    pub text: String,
    pub corners: [(f32, f32); 4],
}

/// A span with its box turned upright.
#[derive(Clone, Debug)]
struct Item {
    text: String,
    left: f32,
    right: f32,
    top: f32,
    bottom: f32,
}

impl Item {
    fn centre(&self) -> f32 {
        (self.top + self.bottom) / 2.0
    }
    fn height(&self) -> f32 {
        self.bottom - self.top
    }
    fn width(&self) -> f32 {
        self.right - self.left
    }
}

/// The Markdown text of a page: its lines, escaped, one per line, each but the last ending in a hard break.
pub fn page_markdown(spans: &[Span]) -> String {
    build_lines(spans)
        .iter()
        .map(|line| escape_line(line))
        .collect::<Vec<_>>()
        // Two trailing spaces end a line inside a paragraph (a Markdown hard break), so a
        // viewer shows the page's lines as lines and a statement's rows do not run together.
        .join("  \n")
}

/// The page's lines in reading order, as plain text.
pub fn build_lines(spans: &[Span]) -> Vec<String> {
    let skew = measure_skew(spans);
    let (sideways, items): (Vec<Item>, Vec<Item>) = spans
        .iter()
        .filter(|span| !span.text.trim().is_empty())
        .map(|span| upright(span, skew))
        .partition(is_sideways);
    let ordered = match split_columns(&items) {
        Some(ordered) => ordered,
        None => rows(items.iter().collect()),
    };
    let mut lines: Vec<String> = ordered.iter().map(|row| join_row(row)).collect();
    // Text running up or down a margin (a running title, a sideways page number) is no part of
    // any row: it follows the page, each on a line of its own.
    let mut sideways = sideways;
    sideways.sort_by(|a, b| a.left.total_cmp(&b.left).then(a.top.total_cmp(&b.top)));
    lines.extend(sideways.into_iter().map(|item| item.text));
    lines
}

/// A box much taller than wide holding more than one character: text turned a quarter.
fn is_sideways(item: &Item) -> bool {
    item.text.chars().count() >= 2 && item.height() > 1.5 * item.width()
}

fn angle_of(span: &Span) -> Option<(f32, f32)> {
    // The longest side is the text's direction. Short boxes (one letter) say nothing.
    let mut longest = (0.0f32, 0.0f32, f32::MAX);
    let mut shortest = f32::MAX;
    for index in 0..4 {
        let (x0, y0) = span.corners[index];
        let (x1, y1) = span.corners[(index + 1) % 4];
        let length = (x1 - x0).hypot(y1 - y0);
        shortest = shortest.min(length);
        if length > longest.0 {
            longest = (length, (y1 - y0).atan2(x1 - x0), 0.0);
        }
    }
    if longest.0 < 2.5 * shortest.max(1.0) {
        return None;
    }
    let mut angle = longest.1;
    // The same side read backwards points the other way.
    if angle > std::f32::consts::FRAC_PI_2 {
        angle -= std::f32::consts::PI;
    } else if angle < -std::f32::consts::FRAC_PI_2 {
        angle += std::f32::consts::PI;
    }
    Some((angle, longest.0))
}

/// The page's skew in radians: the length-weighted median direction of its long spans.
fn measure_skew(spans: &[Span]) -> f32 {
    let mut angles: Vec<(f32, f32)> = spans.iter().filter_map(angle_of).collect();
    if angles.len() < 3 {
        return 0.0;
    }
    angles.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f32 = angles.iter().map(|(_, weight)| weight).sum();
    let mut seen = 0.0;
    for (angle, weight) in &angles {
        seen += weight;
        if seen * 2.0 >= total {
            // Beyond 15 degrees the page is turned, not skewed: orientation is another job.
            return if angle.abs() <= 15f32.to_radians() {
                *angle
            } else {
                0.0
            };
        }
    }
    0.0
}

fn upright(span: &Span, skew: f32) -> Item {
    let (sin, cos) = skew.sin_cos();
    let turned: Vec<(f32, f32)> = span
        .corners
        .iter()
        .map(|(x, y)| (x * cos + y * sin, -x * sin + y * cos))
        .collect();
    let min = |f: fn(&(f32, f32)) -> f32| turned.iter().map(f).fold(f32::MAX, f32::min);
    let max = |f: fn(&(f32, f32)) -> f32| turned.iter().map(f).fold(f32::MIN, f32::max);
    Item {
        text: span.text.trim().to_string(),
        left: min(|p| p.0),
        right: max(|p| p.0),
        top: min(|p| p.1),
        bottom: max(|p| p.1),
    }
}

fn median(mut values: Vec<f32>) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(f32::total_cmp);
    values[values.len() / 2]
}

/// Groups items into rows top to bottom, each row left to right.
fn rows(mut items: Vec<&Item>) -> Vec<Vec<&Item>> {
    items.sort_by(|a, b| a.centre().total_cmp(&b.centre()));
    let mut rows: Vec<(f32, f32, Vec<&Item>)> = Vec::new(); // centre sum, smallest height, items
    for item in items {
        let fits = rows.last().is_some_and(|(sum, smallest, members)| {
            let centre = sum / members.len() as f32;
            (item.centre() - centre).abs() < 0.5 * item.height().min(*smallest)
        });
        if fits {
            let row = rows.last_mut().expect("a row exists");
            row.0 += item.centre();
            row.1 = row.1.min(item.height());
            row.2.push(item);
        } else {
            rows.push((item.centre(), item.height(), vec![item]));
        }
    }
    rows.into_iter()
        .map(|(_, _, mut members)| {
            members.sort_by(|a, b| a.left.total_cmp(&b.left));
            members
        })
        .collect()
}

/// A page of two text columns reads the left column, then the right. Only where it is clear:
/// a gap down the middle, both sides long lines of prose, a similar run of lines on each.
/// A statement's amounts are short and sit in a column of their own, so it never qualifies.
fn split_columns(items: &[Item]) -> Option<Vec<Vec<&Item>>> {
    if items.len() < 12 {
        return None;
    }
    let left = items.iter().map(|i| i.left).fold(f32::MAX, f32::min);
    let right = items.iter().map(|i| i.right).fold(f32::MIN, f32::max);
    let page = right - left;
    if page <= 0.0 {
        return None;
    }
    let typical_height = median(items.iter().map(Item::height).collect());
    let mut narrow: Vec<&Item> = items.iter().filter(|i| i.width() < 0.55 * page).collect();
    narrow.sort_by(|a, b| a.left.total_cmp(&b.left));
    let mut gaps: Vec<(f32, f32)> = Vec::new(); // start and end of each uncovered stretch
    let mut covered = f32::MIN;
    for item in &narrow {
        if covered != f32::MIN && item.left > covered {
            gaps.push((covered, item.left));
        }
        covered = covered.max(item.right);
    }
    let (start, end) = gaps
        .into_iter()
        .filter(|(start, end)| {
            let middle = (start + end) / 2.0;
            middle > left + 0.3 * page
                && middle < left + 0.7 * page
                && end - start >= (1.5 * typical_height).max(0.03 * page)
        })
        .max_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)))?;
    let gutter = (start + end) / 2.0;
    let side = |keep: fn(&Item, f32) -> bool| -> Vec<&Item> {
        items.iter().filter(|item| keep(item, gutter)).collect()
    };
    let first = side(|item, gutter| item.right <= gutter);
    let second = side(|item, gutter| item.left >= gutter);
    let across: Vec<&Item> = items
        .iter()
        .filter(|item| item.left < gutter && item.right > gutter)
        .collect();
    let prose = |column: &[&Item]| {
        column.len() >= 6 && median(column.iter().map(|i| i.width()).collect()) >= 0.25 * page
    };
    if !prose(&first) || !prose(&second) || across.len() * 4 > items.len() {
        return None;
    }
    let span = |column: &[&Item]| {
        (
            column.iter().map(|i| i.top).fold(f32::MAX, f32::min),
            column.iter().map(|i| i.bottom).fold(f32::MIN, f32::max),
        )
    };
    let (a, b) = (span(&first), span(&second));
    let overlap = a.1.min(b.1) - a.0.max(b.0);
    if overlap < 0.5 * (a.1 - a.0).min(b.1 - b.0) {
        return None;
    }
    // Walk down the page: a line across both columns ends the band above it.
    let mut all: Vec<&Item> = items.iter().collect();
    all.sort_by(|a, b| a.centre().total_cmp(&b.centre()));
    let mut ordered = Vec::new();
    let (mut band_first, mut band_second): (Vec<&Item>, Vec<&Item>) = (Vec::new(), Vec::new());
    fn flush<'a>(
        ordered: &mut Vec<Vec<&'a Item>>,
        one: &mut Vec<&'a Item>,
        two: &mut Vec<&'a Item>,
    ) {
        ordered.extend(rows(std::mem::take(one)));
        ordered.extend(rows(std::mem::take(two)));
    }
    let mut full_row: Vec<&Item> = Vec::new();
    for item in all {
        if across.iter().any(|a| std::ptr::eq(*a, item)) {
            flush(&mut ordered, &mut band_first, &mut band_second);
            full_row.push(item);
            continue;
        }
        if !full_row.is_empty() {
            ordered.extend(rows(std::mem::take(&mut full_row)));
        }
        if item.right <= gutter {
            band_first.push(item);
        } else {
            band_second.push(item);
        }
    }
    flush(&mut ordered, &mut band_first, &mut band_second);
    ordered.extend(rows(full_row));
    Some(ordered)
}

fn is_wide(character: char) -> bool {
    matches!(character as u32,
        0x2E80..=0x9FFF | 0xA000..=0xA4CF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF)
}

fn join_row(row: &[&Item]) -> String {
    let mut line = String::new();
    for item in row {
        if let (Some(before), Some(after)) = (line.chars().last(), item.text.chars().next()) {
            if !(is_wide(before) && is_wide(after)) {
                line.push(' ');
            }
        }
        line.push_str(&item.text);
    }
    line
}

/// Escapes what Markdown would turn into structure or emphasis, so a recognized line reads
/// as written and renders as written. A leading `#`, `>`, `-`, `+` or `1.`, a line of only
/// `-`, `=` or `_`, and the characters that open emphasis, code, links, HTML or tables.
pub fn escape_line(line: &str) -> String {
    let line = line.trim();
    let mut out = String::with_capacity(line.len() + 4);
    let characters: Vec<char> = line.chars().collect();
    let leading_digits = characters.iter().take_while(|c| c.is_ascii_digit()).count();
    for (index, &c) in characters.iter().enumerate() {
        let next = characters.get(index + 1).copied();
        let previous = index.checked_sub(1).map(|i| characters[i]);
        let starts = index == 0;
        let escape = match c {
            '\\' | '`' | '*' | '[' | ']' | '<' | '|' | '~' => true,
            '#' | '>' => starts,
            '-' | '+' | '=' => {
                starts && (next.is_none_or(char::is_whitespace) || is_rule(&characters, c))
            }
            '_' => {
                previous.is_none_or(char::is_whitespace)
                    || next.is_none_or(char::is_whitespace)
                    || (starts && is_rule(&characters, c))
            }
            '.' | ')' => {
                leading_digits > 0
                    && index == leading_digits
                    && leading_digits <= 9
                    && next.is_none_or(char::is_whitespace)
            }
            '&' => {
                let rest: String = characters[index + 1..].iter().take(10).collect();
                rest.find(';').is_some_and(|end| {
                    end > 0
                        && rest[..end]
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '#')
                })
            }
            _ => false,
        };
        if escape {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// A line made only of one of `-`, `=` or `_` (three or more) is a rule or a heading underline.
fn is_rule(characters: &[char], first: char) -> bool {
    characters.len() >= 3 && characters.iter().all(|&c| c == first)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A box of `width` x 30 whose left end is at (x, y), turned by `degrees` about the origin.
    fn tilted(text: &str, x: f32, y: f32, width: f32, degrees: f32) -> Span {
        let (sin, cos) = degrees.to_radians().sin_cos();
        let corners = [(x, y), (x + width, y), (x + width, y + 30.0), (x, y + 30.0)]
            .map(|(px, py)| (px * cos - py * sin, px * sin + py * cos));
        Span {
            text: text.into(),
            corners,
        }
    }

    #[test]
    fn a_skewed_pages_amounts_stay_on_their_rows() {
        // Rows 60 px apart, amounts 700 px to the right: at 5 degrees the amount sits 61 px
        // lower than its item, nearer the next row than its own.
        for degrees in [0.0, 2.0, 5.0, -5.0] {
            let mut spans = Vec::new();
            for (row, (item, amount)) in [
                ("Rope", "12.00"),
                ("Lamp", "34.50"),
                ("Oil", "5.25"),
                ("Net", "7.75"),
            ]
            .iter()
            .enumerate()
            {
                let y = 100.0 + 60.0 * row as f32;
                spans.push(tilted(item, 50.0, y, 200.0, degrees));
                spans.push(tilted(amount, 750.0, y, 100.0, degrees));
            }
            assert_eq!(
                build_lines(&spans),
                vec!["Rope 12.00", "Lamp 34.50", "Oil 5.25", "Net 7.75"],
                "{degrees} degrees"
            );
        }
    }

    #[test]
    fn text_running_up_a_margin_does_not_join_a_row() {
        let upright = |text: &str, x: f32, y: f32| tilted(text, x, y, 300.0, 0.0);
        let mut spans = vec![upright("Left", 50.0, 100.0), upright("Right", 400.0, 100.0)];
        // A running title turned a quarter: 30 wide, 200 tall, level with the row.
        spans.push(Span {
            text: "AUDITOR".into(),
            corners: [(900.0, 20.0), (930.0, 20.0), (930.0, 220.0), (900.0, 220.0)],
        });
        assert_eq!(build_lines(&spans), vec!["Left Right", "AUDITOR"]);
    }

    #[test]
    fn structure_that_would_change_the_page_is_escaped() {
        let cases = [
            ("# Not a heading", r"\# Not a heading"),
            ("1. First", r"1\. First"),
            ("12) Twelfth", r"12\) Twelfth"),
            ("- dash", r"\- dash"),
            ("+ plus", r"\+ plus"),
            ("* star", r"\* star"),
            ("> quote", r"\> quote"),
            ("---", r"\---"),
            ("===", r"\==="),
            ("| a | b |", r"\| a \| b \|"),
            ("Total 12*3 [ref]", r"Total 12\*3 \[ref\]"),
            ("snake_case and _lead", r"snake_case and \_lead"),
            ("a <b> `c`", r"a \<b> \`c\`"),
            ("AT&amp;T", r"AT\&amp;T"),
        ];
        for (plain, escaped) in cases {
            assert_eq!(escape_line(plain), escaped, "{plain}");
        }
    }

    #[test]
    fn ordinary_text_is_left_alone() {
        for plain in [
            "Rope delivery 1,250.00",
            "19,275.36",
            "-12.50 credit",
            "3.5 mm",
            "Dr. Smith",
            "R&D budget",
            "墨页 阅读器",
        ] {
            assert_eq!(escape_line(plain), plain);
        }
    }
}
