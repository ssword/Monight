//! Fingerprints of a PDF's pages, so a stored page can be matched to the page it came from.
//!
//! A page's fingerprint is a digest of what draws it: its content streams and every resource
//! they use (fonts, images, forms, nested ones, inherited resources) and its page boxes. It
//! leaves out Annotations, so a highlight or note never changes it. Two things that a
//! Text Layer page's Markdown depends on but a recognized page does not are reported beside
//! it instead: the rotation, and the values of form fields on the page (pdf-inspector writes
//! those into the Markdown; the targets of Link annotations it collects but drops, a test
//! keeps watch on that).
//!
//! The digest describes values and not the file's layout: object numbers, the order of
//! dictionary entries, stream compression, and whether two equal objects are stored once or
//! twice do not change it, so it survives Monight's own saves, which rewrite the file.
//! Each object is hashed as a tree of its contents; a reference back to an object being
//! hashed (a cycle) is hashed as the distance up the tree.
//!
//! The PDF is hostile, so every step is bounded: a stream that inflates past its budget, or
//! that cannot be decoded, is hashed as stored; a page whose objects nest or number past the
//! budget gets no fingerprint and is never stored. Shared by path with the helper, because the
//! parsing must happen in that process.

use lopdf_helper::{Dictionary, Document, Object, ObjectId, Stream};
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;

type Digest = [u8; 32];

/// A decoded stream is kept in memory to hash it, so one is not allowed to inflate past this.
const MAX_STREAM_BYTES: usize = 128 * 1024 * 1024;
/// Across the whole Document; streams after it are hashed as stored.
const MAX_DECODED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Objects hashed for one page. Memoized objects count once per use.
const MAX_NODES_PER_PAGE: u32 = 500_000;
const MAX_DEPTH: usize = 128;

/// Keys that lead away from the page's own drawing: to the page tree, to other pages, to
/// Annotations, or to data that changes without the page changing.
const SKIPPED_KEYS: &[&[u8]] = &[
    b"Parent",
    b"P",
    b"Annots",
    b"Popup",
    b"Prev",
    b"Next",
    b"First",
    b"Last",
    b"StructParent",
    b"StructParents",
    b"Metadata",
    b"PieceInfo",
    b"LastModified",
    b"Thumb",
];
/// Resource dictionaries whose keys are names the writer chose (`/F1`, `/Im3`, or `/P`), so
/// none of the structural keys above or below mean anything inside them.
const NAME_MAPS: &[&[u8]] = &[
    b"Font",
    b"XObject",
    b"ColorSpace",
    b"Pattern",
    b"Shading",
    b"ExtGState",
    b"Properties",
    b"CharProcs",
];
/// How a stream is stored, which the decoded content makes irrelevant.
const STORAGE_KEYS: &[&[u8]] = &[b"Length", b"Filter", b"DecodeParms", b"DL"];
const GENERIC_FILTERS: &[&[u8]] = &[
    b"FlateDecode",
    b"LZWDecode",
    b"ASCII85Decode",
    b"ASCIIHexDecode",
    b"RunLengthDecode",
];
const BOXES: &[&[u8]] = &[
    b"MediaBox",
    b"CropBox",
    b"BleedBox",
    b"TrimBox",
    b"ArtBox",
    b"UserUnit",
    b"Group",
];

/// One page's digests, as lowercase hex.
pub struct PageDigest {
    pub page: u32,
    /// What the page draws. `None`: too large or too tangled to digest.
    pub content: Option<String>,
    pub rotation: u16,
    /// The values of the form fields on the page; `None` when it has none.
    pub form: Option<String>,
}

pub struct Pages {
    /// Identifies the Document across moves, renames and annotation saves: a digest of what
    /// every page draws, in order. Rotation, form values and links are left out, so filling
    /// in or turning pages leaves it as it was.
    pub document: Option<String>,
    pub pages: Vec<PageDigest>,
}

pub fn fingerprint(document: &Document) -> Pages {
    let mut worker = Worker {
        document,
        memo: HashMap::new(),
        streams: HashMap::new(),
        decoded: 0,
    };
    let page_ids = document.get_pages();
    let forms = form_values(document, &page_ids);
    let mut pages = Vec::with_capacity(page_ids.len());
    let mut identity = Sha256::new();
    identity.update(b"monight document v2");
    identity.update((page_ids.len() as u64).to_le_bytes());
    for (number, id) in &page_ids {
        // A form tree past the budget could hide a changed value: nothing is stored.
        let digest = if forms.is_some() {
            worker.page(*id)
        } else {
            None
        };
        match digest {
            Some(digest) => {
                identity.update([1u8]);
                identity.update(digest);
            }
            // The same marker whichever page it is, so a page that cannot be digested does not
            // make every Document that has one unique.
            None => identity.update([0u8]),
        }
        let form = forms
            .as_ref()
            .and_then(|forms| forms.get(number))
            .map(|digest| hex(*digest));
        pages.push(PageDigest {
            page: *number,
            content: digest.map(hex),
            rotation: rotation(document, *id),
            form,
        });
    }
    let document = Some(hex(identity.finalize().into()));
    Pages { document, pages }
}

/// Fields whose value pdf-inspector writes into the Markdown, mirroring its walk of the field
/// tree: type inherited from the parent, name joined from the parents', the value and the box
/// taken from the leaf, the page from its `/P` or from the page whose `/Annots` lists it.
/// A page's digest covers every such field on it, whatever the order they are listed in.
/// `None`: the tree is past the budget.
pub fn form_values(
    document: &Document,
    pages: &std::collections::BTreeMap<u32, ObjectId>,
) -> Option<HashMap<u32, Digest>> {
    const MAX_NODES: usize = 100_000;
    const MAX_DEPTH: usize = 100;
    let resolve_dict = |object: &Object| -> Option<Dictionary> {
        match object {
            Object::Dictionary(d) => Some(d.clone()),
            Object::Reference(id) => document.get_dictionary(*id).ok().cloned(),
            _ => None,
        }
    };
    let resolve_array = |object: &Object| -> Option<Vec<Object>> {
        match object {
            Object::Array(items) => Some(items.clone()),
            Object::Reference(id) => document.get_object(*id).ok()?.as_array().ok().cloned(),
            _ => None,
        }
    };
    let root = document
        .trailer
        .get(b"Root")
        .ok()?
        .as_reference()
        .ok()
        .and_then(|id| document.get_dictionary(id).ok());
    let fields = root
        .and_then(|root| root.get(b"AcroForm").ok())
        .and_then(resolve_dict)
        .and_then(|form| form.get(b"Fields").ok().and_then(resolve_array));
    let Some(fields) = fields else {
        return Some(HashMap::new());
    };
    let mut owner_of_annotation: HashMap<ObjectId, u32> = HashMap::new();
    let mut page_of: HashMap<ObjectId, u32> = HashMap::new();
    for (number, id) in pages {
        page_of.insert(*id, *number);
        let annotations = document
            .get_dictionary(*id)
            .ok()
            .and_then(|page| page.get(b"Annots").ok())
            .and_then(resolve_array);
        for annotation in annotations.into_iter().flatten().take(MAX_NODES) {
            if let Ok(annotation) = annotation.as_reference() {
                owner_of_annotation.insert(annotation, *number);
            }
        }
    }
    let mut entries: HashMap<u32, Vec<Vec<u8>>> = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut examined = 0usize;
    // (field, inherited type, name so far, depth)
    let mut work: Vec<(ObjectId, Option<Vec<u8>>, Vec<u8>, usize)> = fields
        .iter()
        .rev()
        .filter_map(|f| f.as_reference().ok())
        .map(|id| (id, None, Vec::new(), 0))
        .collect();
    while let Some((id, parent_type, parent_name, depth)) = work.pop() {
        examined += 1;
        if examined > MAX_NODES || depth > MAX_DEPTH {
            return None;
        }
        if !seen.insert(id) {
            continue;
        }
        let Ok(field) = document.get_dictionary(id) else {
            continue;
        };
        let mut name = parent_name.clone();
        if let Some(local) = field.get(b"T").ok().and_then(|t| t.as_str().ok()) {
            if !name.is_empty() {
                name.push(b'.');
            }
            name.extend_from_slice(local);
        }
        let field_type = field
            .get(b"FT")
            .ok()
            .and_then(|t| t.as_name().ok())
            .map(<[u8]>::to_vec)
            .or(parent_type);
        if let Some(kids) = field.get(b"Kids").ok().and_then(resolve_array) {
            for kid in kids.iter().rev() {
                if let Ok(kid) = kid.as_reference() {
                    work.push((kid, field_type.clone(), name.clone(), depth + 1));
                }
            }
            continue;
        }
        let (Some(kind), Ok(value)) = (field_type, field.get(b"V")) else {
            continue;
        };
        if kind == b"Sig"
            || !matches!(
                value,
                Object::String(..) | Object::Array(_) | Object::Name(_)
            )
        {
            continue;
        }
        let page = field
            .get(b"P")
            .ok()
            .and_then(|p| p.as_reference().ok())
            .and_then(|p| page_of.get(&p).copied())
            .or_else(|| owner_of_annotation.get(&id).copied())
            .unwrap_or(1);
        let mut hasher = Sha256::new();
        bytes(&mut hasher, &name);
        bytes(&mut hasher, &kind);
        let mut walker = Worker {
            document,
            memo: HashMap::new(),
            streams: HashMap::new(),
            decoded: 0,
        };
        let mut walk = Walk {
            stack: Vec::new(),
            escape: usize::MAX,
            nodes: 0,
        };
        let value = walker.value(value, &mut walk, false).ok()?;
        hasher.update(value);
        if let Ok(rect) = field.get(b"Rect") {
            let rect = walker.value(rect, &mut walk, false).ok()?;
            hasher.update(rect);
        }
        entries
            .entry(page)
            .or_default()
            .push(Digest::from(hasher.finalize()).to_vec());
    }
    Some(
        entries
            .into_iter()
            .map(|(page, mut list)| {
                list.sort();
                let mut hasher = Sha256::new();
                hasher.update(b"monight form values v1");
                for entry in list {
                    hasher.update(entry);
                }
                (page, hasher.finalize().into())
            })
            .collect(),
    )
}

fn hex(digest: Digest) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// The page's rotation, inherited from the page tree, as 0, 90, 180 or 270.
fn rotation(document: &Document, page: ObjectId) -> u16 {
    let value = inherited(document, page, b"Rotate");
    let degrees = value
        .and_then(|v| document.dereference(v).ok())
        .and_then(|(_, v)| {
            v.as_i64()
                .ok()
                .or_else(|| v.as_float().ok().map(|f| f as i64))
        })
        .unwrap_or(0);
    if degrees % 90 == 0 {
        degrees.rem_euclid(360) as u16
    } else {
        0
    }
}

/// An entry of the page's dictionary or, failing that, of its ancestors in the page tree.
fn inherited<'a>(document: &'a Document, page: ObjectId, key: &[u8]) -> Option<&'a Object> {
    let mut current = page;
    for _ in 0..64 {
        let node = document.get_dictionary(current).ok()?;
        if let Ok(value) = node.get(key) {
            return Some(value);
        }
        current = node.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

/// Stops hashing a page: it nests or is spread over more objects than the budget allows.
struct OverBudget;

struct Walk {
    /// The objects being hashed, outermost first.
    stack: Vec<ObjectId>,
    /// The outermost stack position a reference back into the stack has reached.
    escape: usize,
    nodes: u32,
}

struct Worker<'a> {
    document: &'a Document,
    /// Digests of objects whose subtree refers to nothing above itself, so they mean the
    /// same wherever they are reached from.
    memo: HashMap<(ObjectId, bool), Digest>,
    streams: HashMap<ObjectId, Digest>,
    decoded: u64,
}

impl Worker<'_> {
    fn page(&mut self, id: ObjectId) -> Option<Digest> {
        let page = self.document.get_dictionary(id).ok()?;
        let mut walk = Walk {
            stack: Vec::new(),
            escape: usize::MAX,
            nodes: 0,
        };
        self.page_digest(id, page, &mut walk).ok()
    }

    fn page_digest(
        &mut self,
        id: ObjectId,
        page: &Dictionary,
        walk: &mut Walk,
    ) -> Result<Digest, OverBudget> {
        let mut hasher = Sha256::new();
        hasher.update(b"monight page v1");
        hasher.update(b"contents");
        if let Ok(contents) = page.get(b"Contents") {
            self.contents(contents, &mut hasher, walk)?;
        }
        // Resources, then the boxes, each from the page or the nearest ancestor with one.
        let document = self.document;
        let mut keys: Vec<&[u8]> = vec![b"Resources"];
        keys.extend(BOXES);
        for key in keys {
            if let Some(value) = inherited(document, id, key) {
                hasher.update(b"key");
                hasher.update(key);
                let digest = self.value(value, walk, false)?;
                hasher.update(digest);
            }
        }
        Ok(hasher.finalize().into())
    }

    /// The decoded content streams, one after the other as a reader would run them, whether
    /// they are one stream or several.
    fn contents(
        &mut self,
        contents: &Object,
        hasher: &mut Sha256,
        walk: &mut Walk,
    ) -> Result<(), OverBudget> {
        let document = self.document;
        let Ok((_, resolved)) = document.dereference(contents) else {
            hasher.update(b"missing");
            return Ok(());
        };
        match resolved {
            Object::Array(items) => {
                for item in items.iter().take(100_000) {
                    self.content_stream(item, hasher, walk)?;
                }
                Ok(())
            }
            _ => self.content_stream(contents, hasher, walk),
        }
    }

    fn content_stream(
        &mut self,
        item: &Object,
        hasher: &mut Sha256,
        walk: &mut Walk,
    ) -> Result<(), OverBudget> {
        let document = self.document;
        match document.dereference(item) {
            Ok((_, Object::Stream(stream))) => {
                let decoded = self.decode(stream, walk)?;
                hasher.update(decoded.tag);
                hasher.update(&*decoded.bytes);
                hasher.update(b"\n");
            }
            _ => hasher.update(b"missing"),
        }
        Ok(())
    }

    /// The digest of a value in a dictionary: inline, or the object it refers to. `named`:
    /// the value is a dictionary whose keys are names the writer chose.
    fn value(
        &mut self,
        value: &Object,
        walk: &mut Walk,
        named: bool,
    ) -> Result<Digest, OverBudget> {
        match value {
            Object::Reference(id) => self.reference(*id, walk, named),
            direct => {
                let mut hasher = Sha256::new();
                self.write(direct, &mut hasher, walk, named)?;
                Ok(hasher.finalize().into())
            }
        }
    }

    fn reference(
        &mut self,
        id: ObjectId,
        walk: &mut Walk,
        named: bool,
    ) -> Result<Digest, OverBudget> {
        walk.nodes += 1;
        if walk.nodes > MAX_NODES_PER_PAGE {
            return Err(OverBudget);
        }
        if let Some(digest) = self.memo.get(&(id, named)) {
            return Ok(*digest);
        }
        if let Some(position) = walk.stack.iter().rposition(|open| *open == id) {
            walk.escape = walk.escape.min(position);
            let mut hasher = Sha256::new();
            hasher.update(b"cycle");
            hasher.update(((walk.stack.len() - position) as u64).to_le_bytes());
            return Ok(hasher.finalize().into());
        }
        let document = self.document;
        let Some(object) = document.objects.get(&id) else {
            return Ok(Sha256::digest(b"missing object").into());
        };
        if let Object::Dictionary(dictionary) = object {
            // Another page, or the tree above this one: not part of this page's drawing.
            if !named
                && matches!(
                    dictionary.get(b"Type").ok().and_then(|t| t.as_name().ok()),
                    Some(b"Page" | b"Pages")
                )
            {
                return Ok(Sha256::digest(b"page tree").into());
            }
        }
        if walk.stack.len() >= MAX_DEPTH {
            return Err(OverBudget);
        }
        let position = walk.stack.len();
        walk.stack.push(id);
        let outer_escape = std::mem::replace(&mut walk.escape, usize::MAX);
        let mut hasher = Sha256::new();
        hasher.update(b"object");
        let written = match object {
            Object::Stream(stream) => self.write_stream(Some(id), stream, &mut hasher, walk),
            other => self.write(other, &mut hasher, walk, named),
        };
        walk.stack.pop();
        let escape = std::mem::replace(&mut walk.escape, outer_escape);
        written?;
        let digest: Digest = hasher.finalize().into();
        if escape >= position {
            // Every cycle it is part of closes inside it.
            self.memo.insert((id, named), digest);
        } else {
            walk.escape = walk.escape.min(escape);
        }
        Ok(digest)
    }

    fn write(
        &mut self,
        object: &Object,
        hasher: &mut Sha256,
        walk: &mut Walk,
        named: bool,
    ) -> Result<(), OverBudget> {
        walk.nodes += 1;
        if walk.nodes > MAX_NODES_PER_PAGE {
            return Err(OverBudget);
        }
        match object {
            Object::Null => hasher.update(b"z"),
            Object::Boolean(value) => hasher.update([b'b', u8::from(*value)]),
            Object::Integer(value) => number(hasher, *value as f64),
            Object::Real(value) => number(hasher, f64::from(*value)),
            Object::Name(name) => {
                hasher.update(b"N");
                bytes(hasher, name);
            }
            Object::String(text, _) => {
                hasher.update(b"S");
                bytes(hasher, text);
            }
            Object::Array(items) => {
                if walk.stack.len() >= MAX_DEPTH {
                    return Err(OverBudget);
                }
                hasher.update(b"A");
                hasher.update((items.len() as u64).to_le_bytes());
                for item in items {
                    let digest = self.value(item, walk, false)?;
                    hasher.update(digest);
                }
            }
            Object::Dictionary(dictionary) => {
                self.write_dictionary(dictionary, named, false, hasher, walk)?;
            }
            Object::Stream(stream) => self.write_stream(None, stream, hasher, walk)?,
            Object::Reference(id) => {
                let digest = self.reference(*id, walk, named)?;
                hasher.update(digest);
            }
        }
        Ok(())
    }

    /// `named`: the keys are names the writer chose, so none is structural. `own_stream`:
    /// the dictionary is a stream's own, whose storage keys say how the data is stored.
    fn write_dictionary(
        &mut self,
        dictionary: &Dictionary,
        named: bool,
        own_stream: bool,
        hasher: &mut Sha256,
        walk: &mut Walk,
    ) -> Result<(), OverBudget> {
        if walk.stack.len() >= MAX_DEPTH {
            return Err(OverBudget);
        }
        let mut entries: Vec<(&Vec<u8>, &Object)> = dictionary
            .iter()
            .filter(|(key, _)| {
                let key = key.as_slice();
                named || !(SKIPPED_KEYS.contains(&key) || own_stream && STORAGE_KEYS.contains(&key))
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        hasher.update(b"D");
        hasher.update((entries.len() as u64).to_le_bytes());
        for (key, value) in entries {
            bytes(hasher, key);
            let names_inside = !named && NAME_MAPS.contains(&key.as_slice());
            let digest = self.value(value, walk, names_inside)?;
            hasher.update(digest);
        }
        Ok(())
    }

    fn write_stream(
        &mut self,
        id: Option<ObjectId>,
        stream: &Stream,
        hasher: &mut Sha256,
        walk: &mut Walk,
    ) -> Result<(), OverBudget> {
        hasher.update(b"T");
        self.write_dictionary(&stream.dict, false, true, hasher, walk)?;
        let data = match id.and_then(|id| self.streams.get(&id).copied()) {
            Some(known) => known,
            None => {
                let decoded = self.decode(stream, walk)?;
                let mut data = Sha256::new();
                data.update(decoded.tag);
                data.update(&*decoded.bytes);
                let data: Digest = data.finalize().into();
                if let Some(id) = id {
                    self.streams.insert(id, data);
                }
                data
            }
        };
        hasher.update(data);
        Ok(())
    }

    /// The stream's content without its storage: with the generic filters undone, so it is
    /// the same whichever way a writer compressed it. A stream that cannot be decoded within
    /// the budget, or that ends in an image filter, is taken as stored, together with the
    /// filters left over and their parameters, hashed as values (a reference to the JBIG2
    /// globals means the globals, not their object number).
    fn decode<'s>(
        &mut self,
        stream: &'s Stream,
        walk: &mut Walk,
    ) -> Result<Decoded<'s>, OverBudget> {
        let document = self.document;
        let filters: Vec<&[u8]> = stream.filters().unwrap_or_default();
        let generic = filters
            .iter()
            .take_while(|name| GENERIC_FILTERS.contains(name))
            .count();
        let rest = &filters[generic..];
        let parameters = stream.dict.get(b"DecodeParms").ok();
        let tag = if rest.is_empty() {
            Vec::new()
        } else {
            // The data stays in the image format; its parameters say how to read it.
            let mut tag = b"left over:".to_vec();
            for name in rest {
                tag.extend_from_slice(name);
                tag.push(b' ');
            }
            if let Some(parameters) = parameters {
                tag.extend_from_slice(&self.value(parameters, walk, false)?);
            }
            tag
        };
        if generic == 0 {
            return Ok(Decoded {
                tag,
                bytes: std::borrow::Cow::Borrowed(&stream.content),
            });
        }
        let mut dictionary = Dictionary::new();
        dictionary.set(
            "Filter",
            Object::Array(
                filters[..generic]
                    .iter()
                    .map(|name| Object::Name(name.to_vec()))
                    .collect(),
            ),
        );
        // The decoder reads the parameters as a dictionary: one written as a reference, or
        // as a list with one entry per filter, is read the same way as a direct dictionary.
        let first_parameters = parameters.and_then(|parameters| {
            let resolved = document.dereference(parameters).ok()?.1;
            let first = match resolved {
                Object::Array(items) => document.dereference(items.first()?).ok()?.1,
                other => other,
            };
            first.as_dict().ok().cloned()
        });
        if let Some(parameters) = first_parameters {
            dictionary.set("DecodeParms", Object::Dictionary(parameters));
        }
        let limit = MAX_STREAM_BYTES.min(MAX_DECODED_BYTES.saturating_sub(self.decoded) as usize);
        let partial = Stream {
            dict: dictionary,
            content: stream.content.clone(),
            allows_compression: false,
            start_position: None,
        };
        Ok(match partial.decompressed_content_with_limit(limit) {
            Ok(decoded) => {
                self.decoded += decoded.len() as u64;
                Decoded {
                    tag,
                    bytes: std::borrow::Cow::Owned(decoded),
                }
            }
            Err(_) => {
                let mut tag = tag;
                tag.extend_from_slice(b"as stored");
                Decoded {
                    tag,
                    bytes: std::borrow::Cow::Borrowed(&stream.content),
                }
            }
        })
    }
}

struct Decoded<'s> {
    tag: Vec<u8>,
    bytes: std::borrow::Cow<'s, [u8]>,
}

fn bytes(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u64).to_le_bytes());
    hasher.update(value);
}

/// 1 and 1.0 are the same number; reals are compared to five places.
fn number(hasher: &mut Sha256, value: f64) {
    hasher.update(b"n");
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 1e15 {
        hasher.update((value as i64).to_le_bytes());
    } else {
        hasher.update(format!("{value:.5}").as_bytes());
    }
}
