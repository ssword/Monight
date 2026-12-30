//! Fingerprints of a PDF's pages, so a stored page can be matched to the page it came from.
//!
//! A page's fingerprint is a digest of what draws it: its content streams and every resource
//! they use (fonts, images, forms, nested ones, inherited resources) and its page boxes. It
//! leaves out Annotations, so a highlight or note never changes it, and it leaves out the
//! rotation, which is reported beside it because only recognized pages depend on it.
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

/// A page's digest, as lowercase hex, and its rotation.
pub struct Pages {
    /// Identifies the Document across moves, renames and annotation saves: a digest of the
    /// first page and the page count.
    pub document: Option<String>,
    pub pages: Vec<(u32, Option<String>, u16)>,
}

pub fn fingerprint(document: &Document) -> Pages {
    let mut worker = Worker {
        document,
        memo: HashMap::new(),
        streams: HashMap::new(),
        decoded: 0,
    };
    let page_ids = document.get_pages();
    let mut pages = Vec::with_capacity(page_ids.len());
    let mut first = None;
    for (number, id) in &page_ids {
        let digest = worker.page(*id);
        if pages.is_empty() {
            first = digest;
        }
        pages.push((*number, digest.map(hex), rotation(document, *id)));
    }
    let document = first.map(|first| {
        let mut hasher = Sha256::new();
        hasher.update(b"monight document v1");
        hasher.update(first);
        hasher.update((page_ids.len() as u64).to_le_bytes());
        hex(hasher.finalize().into())
    });
    Pages { document, pages }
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
    memo: HashMap<ObjectId, Digest>,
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
            self.contents(contents, &mut hasher);
        }
        // Resources, then the boxes, each from the page or the nearest ancestor with one.
        let document = self.document;
        let mut keys: Vec<&[u8]> = vec![b"Resources"];
        keys.extend(BOXES);
        for key in keys {
            if let Some(value) = inherited(document, id, key) {
                hasher.update(b"key");
                hasher.update(key);
                let digest = self.value(value, walk)?;
                hasher.update(digest);
            }
        }
        Ok(hasher.finalize().into())
    }

    /// The decoded content streams, one after the other as a reader would run them, whether
    /// they are one stream or several.
    fn contents(&mut self, contents: &Object, hasher: &mut Sha256) {
        let document = self.document;
        let Ok((_, resolved)) = document.dereference(contents) else {
            hasher.update(b"missing");
            return;
        };
        match resolved {
            Object::Array(items) => {
                for item in items.iter().take(100_000) {
                    self.content_stream(item, hasher);
                }
            }
            _ => self.content_stream(contents, hasher),
        }
    }

    fn content_stream(&mut self, item: &Object, hasher: &mut Sha256) {
        let document = self.document;
        match document.dereference(item) {
            Ok((_, Object::Stream(stream))) => {
                let decoded = self.decode(stream);
                hasher.update(decoded.tag);
                hasher.update(&*decoded.bytes);
                hasher.update(b"\n");
            }
            _ => hasher.update(b"missing"),
        }
    }

    /// The digest of a value in a dictionary: inline, or the object it refers to.
    fn value(&mut self, value: &Object, walk: &mut Walk) -> Result<Digest, OverBudget> {
        match value {
            Object::Reference(id) => self.reference(*id, walk),
            direct => {
                let mut hasher = Sha256::new();
                self.write(direct, &mut hasher, walk)?;
                Ok(hasher.finalize().into())
            }
        }
    }

    fn reference(&mut self, id: ObjectId, walk: &mut Walk) -> Result<Digest, OverBudget> {
        walk.nodes += 1;
        if walk.nodes > MAX_NODES_PER_PAGE {
            return Err(OverBudget);
        }
        if let Some(digest) = self.memo.get(&id) {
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
            if matches!(
                dictionary.get(b"Type").ok().and_then(|t| t.as_name().ok()),
                Some(b"Page" | b"Pages")
            ) {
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
            other => self.write(other, &mut hasher, walk),
        };
        walk.stack.pop();
        let escape = std::mem::replace(&mut walk.escape, outer_escape);
        written?;
        let digest: Digest = hasher.finalize().into();
        if escape >= position {
            // Every cycle it is part of closes inside it.
            self.memo.insert(id, digest);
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
                    let digest = self.value(item, walk)?;
                    hasher.update(digest);
                }
            }
            Object::Dictionary(dictionary) => {
                self.write_dictionary(dictionary, SKIPPED_KEYS, hasher, walk)?;
            }
            Object::Stream(stream) => self.write_stream(None, stream, hasher, walk)?,
            Object::Reference(id) => {
                let digest = self.reference(*id, walk)?;
                hasher.update(digest);
            }
        }
        Ok(())
    }

    fn write_dictionary(
        &mut self,
        dictionary: &Dictionary,
        skipped: &[&[u8]],
        hasher: &mut Sha256,
        walk: &mut Walk,
    ) -> Result<(), OverBudget> {
        if walk.stack.len() >= MAX_DEPTH {
            return Err(OverBudget);
        }
        let mut entries: Vec<(&Vec<u8>, &Object)> = dictionary
            .iter()
            .filter(|(key, _)| {
                !skipped.contains(&key.as_slice()) && !STORAGE_KEYS.contains(&key.as_slice())
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        hasher.update(b"D");
        hasher.update((entries.len() as u64).to_le_bytes());
        for (key, value) in entries {
            bytes(hasher, key);
            let digest = self.value(value, walk)?;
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
        self.write_dictionary(&stream.dict, SKIPPED_KEYS, hasher, walk)?;
        let data = match id.and_then(|id| self.streams.get(&id).copied()) {
            Some(known) => known,
            None => {
                let decoded = self.decode(stream);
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
    /// filters left over.
    fn decode<'s>(&mut self, stream: &'s Stream) -> Decoded<'s> {
        let filters: Vec<&[u8]> = stream.filters().unwrap_or_default();
        let generic = filters
            .iter()
            .take_while(|name| GENERIC_FILTERS.contains(name))
            .count();
        let rest = &filters[generic..];
        let tag = if rest.is_empty() {
            Vec::new()
        } else {
            // The data stays in the image format; its parameters say how to read it.
            let mut tag = b"left over:".to_vec();
            for name in rest {
                tag.extend_from_slice(name);
                tag.push(b' ');
            }
            if let Ok(parameters) = stream.dict.get(b"DecodeParms") {
                tag.extend_from_slice(format!("{parameters:?}").as_bytes());
            }
            tag
        };
        if generic == 0 {
            return Decoded {
                tag,
                bytes: std::borrow::Cow::Borrowed(&stream.content),
            };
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
        if let Ok(parameters) = stream.dict.get(b"DecodeParms") {
            dictionary.set("DecodeParms", parameters.clone());
        }
        let limit = MAX_STREAM_BYTES.min(MAX_DECODED_BYTES.saturating_sub(self.decoded) as usize);
        let partial = Stream {
            dict: dictionary,
            content: stream.content.clone(),
            allows_compression: false,
            start_position: None,
        };
        match partial.decompressed_content_with_limit(limit) {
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
        }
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
