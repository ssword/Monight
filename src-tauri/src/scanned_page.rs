//! Whether a page is a picture that draws no text of its own, as a scanned page is.
//!
//! pdf-inspector counts filled-in form values as a page's text, so a scan with a filled field
//! can look like a text page to it. The helper asks this about such pages only. Shared by path
//! with the helper, because the parsing must happen in that process.

use lopdf_helper::{content::Content, Dictionary, Document, Object, ObjectId};

/// The share of the page its pictures must cover, together: a scan may be stored in strips.
const COVERED: f64 = 0.5;
/// The PDF is hostile: past these the page is left as the converter routed it.
const MAX_OPERATIONS: usize = 1_000_000;
const MAX_CONTENT_BYTES: usize = 64 * 1024 * 1024;
const MAX_FORM_DEPTH: usize = 8;

/// `page_area` is in square points.
pub fn is_picture_without_text(document: &Document, page: ObjectId, page_area: f64) -> bool {
    let content = document.get_page_content(page);
    let mut scan = Scan {
        document,
        operations: 0,
        bytes: 0,
        covered: 0.0,
    };
    let resources = page_resources(document, page);
    scan.draws_no_text(&content, resources, 1.0, 0) && scan.covered >= page_area * COVERED
}

/// The page's resources, its own or inherited from the page tree.
fn page_resources(document: &Document, page: ObjectId) -> Option<&Dictionary> {
    let mut current = page;
    for _ in 0..32 {
        let node = document.get_dictionary(current).ok()?;
        if let Ok(resources) = node.get(b"Resources") {
            return document.dereference(resources).ok()?.1.as_dict().ok();
        }
        current = node.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

/// The area a matrix scales the unit square to, from its first four numbers.
fn scale(numbers: &[Object]) -> Option<f64> {
    let n: Vec<f64> = numbers
        .iter()
        .filter_map(|n| n.as_float().ok())
        .map(f64::from)
        .collect();
    match n[..] {
        [a, b, c, d, ..] => Some((a * d - b * c).abs()),
        _ => None,
    }
}

struct Scan<'a> {
    document: &'a Document,
    operations: usize,
    bytes: usize,
    /// Square points under pictures.
    covered: f64,
}

impl<'a> Scan<'a> {
    /// False as soon as text is shown, or when the content can't be followed.
    fn draws_no_text(
        &mut self,
        content: &[u8],
        resources: Option<&'a Dictionary>,
        area: f64,
        depth: usize,
    ) -> bool {
        self.bytes += content.len();
        if self.bytes > MAX_CONTENT_BYTES || depth > MAX_FORM_DEPTH {
            return false;
        }
        let Ok(content) = Content::decode(content) else {
            return false;
        };
        // The unit square's area under the current transformation: all a picture's size needs.
        let mut current = area;
        let mut saved = Vec::new();
        for operation in content.operations {
            self.operations += 1;
            if self.operations > MAX_OPERATIONS {
                return false;
            }
            match operation.operator.as_str() {
                "Tj" | "TJ" | "'" | "\"" => return false,
                "q" => saved.push(current),
                "Q" => current = saved.pop().unwrap_or(current),
                "cm" => current *= scale(&operation.operands).unwrap_or(1.0),
                "BI" => self.covered += current,
                "Do" => {
                    let name = operation.operands.first().and_then(|n| n.as_name().ok());
                    if let Some(name) = name {
                        if !self.draw(name, resources, current, depth) {
                            return false;
                        }
                    }
                }
                _ => {}
            }
        }
        true
    }

    fn draw(
        &mut self,
        name: &[u8],
        resources: Option<&'a Dictionary>,
        area: f64,
        depth: usize,
    ) -> bool {
        let document = self.document;
        let find = |object: &'a Object| document.dereference(object).ok().map(|(_, o)| o);
        let Some(Object::Stream(object)) = resources
            .and_then(|r| r.get(b"XObject").ok())
            .and_then(find)
            .and_then(|o| o.as_dict().ok())
            .and_then(|names| names.get(name).ok())
            .and_then(find)
        else {
            return true;
        };
        match object.dict.get(b"Subtype").and_then(Object::as_name) {
            Ok(b"Image") => {
                self.covered += area;
                true
            }
            Ok(b"Form") => {
                let matrix = object
                    .dict
                    .get(b"Matrix")
                    .ok()
                    .and_then(find)
                    .and_then(|m| m.as_array().ok())
                    .and_then(|m| scale(m))
                    .unwrap_or(1.0);
                let own = object
                    .dict
                    .get(b"Resources")
                    .ok()
                    .and_then(find)
                    .and_then(|r| r.as_dict().ok());
                let content = object
                    .get_plain_content()
                    .unwrap_or_else(|_| object.content.clone());
                self.draws_no_text(&content, own.or(resources), area * matrix, depth + 1)
            }
            _ => true,
        }
    }
}
