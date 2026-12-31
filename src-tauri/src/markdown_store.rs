//! Converted pages kept in Monight's private app data, so slow OCR is not repeated and an
//! interrupted conversion continues where it stopped (ADR 0007).
//!
//! Only the Markdown Rendition module uses this. Each page is one file named by a digest of the
//! page's content (see `page_fingerprint`), so it is found again after the PDF is annotated,
//! moved or renamed, and no Document name or path is ever written. A page converted from a
//! Text Layer is one file. Recognized Text is another, named with the rotation it was read at.
//! A small record per Document holds what is remembered about the Document as a whole.
//!
//! Written like Recovery Drafts: a private directory, a staged file and an atomic replace. A
//! file that does not check out is deleted and its page converted again. Two processes can
//! share a store, since a file is always whole and holds the same text whoever wrote it.
//! A file's modification time is when it was last used. Reading it again moves it forward at
//! most once a day, and Settings reading usage totals never does.

use crate::markdown_protocol::{OcrIdentity, PageSource, PageStatus, RenditionPage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MAGIC: &[u8; 8] = b"MONPAGE1";
/// A file larger than this is not one of ours.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Using a page again moves its last-used date forward only when it is this old.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// Stored text unused for this long is deleted.
pub const EXPIRES_AFTER: Duration = Duration::from_secs(90 * 24 * 60 * 60);
/// A launch this long after the last check might be a long absence or a clock that leapt
/// ahead, and cannot be told apart. Expiry then waits for a later launch to see the same.
const SUSPICIOUS_GAP: Duration = EXPIRES_AFTER;
const GAP_CONFIRMED_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// A store of converted pages in one directory. Opening it creates nothing.
#[derive(Clone, Debug)]
pub struct Store {
    root: PathBuf,
}

/// What a stored page must match to be used for the page now being asked for.
pub struct Fresh<'a> {
    /// The converter that would convert a Text Layer page now.
    pub converter: &'a str,
    /// The OCR model and Monight's OCR page handling as they are now.
    pub ocr: Option<&'a OcrIdentity>,
    /// Every page is to be recognized: only Recognized Text will do.
    pub recognize_all: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    /// What the file was made for, checked against its name.
    content: String,
    /// The orientation the page was read at. Only Recognized Text has one.
    rotation: Option<u16>,
    /// The form field values the Markdown holds.
    #[serde(default)]
    form: Option<String>,
    converter: String,
    ocr: Option<OcrIdentity>,
    source: PageSource,
    forced: bool,
    confidence: Option<f32>,
    markdown: String,
}

/// What is remembered about a Document as a whole. Named by the Document's identity digest.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Record {
    /// The reader asked for every page to be recognized with OCR, until they say otherwise.
    #[serde(default)]
    recognize_all: bool,
    /// The reader turned that off again. Neither set: they never chose.
    #[serde(default)]
    declined: bool,
    #[serde(default)]
    page_count: u32,
    /// The content digests of the Document's pages, so Settings can tell which stored pages
    /// belong together. Never a name or a path.
    #[serde(default)]
    pages: Vec<String>,
    /// What automatic conversion leaves alone (#213).
    #[serde(default)]
    automatic: Option<Automatic>,
}

impl Record {
    fn choice(&self) -> Option<bool> {
        (self.recognize_all || self.declined).then_some(self.recognize_all)
    }
}

/// Pages a Document must share with another for that one's choice to apply to it: fewer could
/// be a blank or letterhead page that unrelated Documents have in common.
const SHARED_PAGES: usize = 2;

/// Work that failed, so that it is not repeated unasked. It holds only digests.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Automatic {
    /// The converter and OCR identity this was found with. Another one starts afresh.
    converter: String,
    /// Content digests of pages that failed.
    #[serde(default)]
    failed: Vec<String>,
    /// A digest of the content that failed as a whole, by a crash or a limit.
    #[serde(default)]
    gave_up: Option<String>,
}

/// What automatic conversion should not try again for one Document.
#[derive(Default)]
pub struct Skips {
    pub everything: bool,
    pub pages: std::collections::HashSet<String>,
}

/// What the store holds, for Settings. Counting never counts as using what is stored.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// Documents that have at least one stored page. An edited Document is one Document, not
    /// one for each version of it that left a record behind.
    pub documents: u64,
    /// Everything the store holds on disk. Nothing, when no page is stored.
    pub bytes: u64,
    /// Clearing would remove something: a stored page, or a Document's record with its
    /// remembered choice or noted failures, which can be all there is.
    pub clearable: bool,
}

impl Store {
    pub fn open(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn page_path(&self, content: &str, rotation: Option<u16>) -> PathBuf {
        match rotation {
            None => self.root.join(format!("p-{content}-text")),
            Some(degrees) => self.root.join(format!("p-{content}-ocr{degrees}")),
        }
    }

    fn document_path(&self, document: &str) -> PathBuf {
        self.root.join(format!("d-{document}"))
    }

    /// The stored page for this content, when it may be used as it is: its converter or OCR
    /// version is the current one and it is the kind of result now wanted. The returned page
    /// carries the page number it was asked for.
    pub fn load(
        &self,
        page: u32,
        content: &str,
        rotation: u16,
        form: Option<&str>,
        fresh: &Fresh<'_>,
    ) -> Option<RenditionPage> {
        if !is_digest(content) {
            return None;
        }
        // The Text Layer result is preferred where either is acceptable.
        let kinds: &[Option<u16>] = if fresh.recognize_all {
            &[Some(rotation)]
        } else {
            &[None, Some(rotation)]
        };
        for &kind in kinds {
            let path = self.page_path(content, kind);
            let Some(entry) = self.read_entry(&path, content, kind) else {
                continue;
            };
            let usable = match entry.source {
                PageSource::TextLayer => {
                    entry.converter == fresh.converter && entry.form.as_deref() == form
                }
                PageSource::RecognizedText => {
                    entry.ocr.as_ref() == fresh.ocr && fresh.ocr.is_some()
                        && entry.form.as_deref() == form
                        // Recognized because every page was, though its Text Layer was usable:
                        // the automatic choice converts it again.
                        && (fresh.recognize_all || !entry.forced)
                }
            };
            if usable {
                touch(&path);
                return Some(RenditionPage {
                    page,
                    status: PageStatus::Converted,
                    markdown: entry.markdown,
                    source: Some(entry.source),
                    confidence: entry.confidence,
                    forced: entry.forced,
                });
            }
        }
        None
    }

    fn read_entry(&self, path: &Path, content: &str, kind: Option<u16>) -> Option<Entry> {
        let metadata = std::fs::metadata(path).ok()?;
        if !metadata.is_file() {
            return None;
        }
        let entry = (metadata.len() <= MAX_FILE_BYTES)
            .then(|| std::fs::read(path).ok())
            .flatten()
            .and_then(|bytes| decode::<Entry>(&bytes))
            .filter(|entry| entry.content == content && entry.rotation == kind);
        if entry.is_none() {
            // Damaged, or not what its name says: convert the page again.
            let _ = crate::recovery_drafts::remove_if_present(path);
        }
        entry
    }

    /// Keeps a converted page. Only a page that was converted is kept, and only with a
    /// content digest to find it by. Failing to write is not an error for the conversion.
    pub fn save(
        &self,
        page: &RenditionPage,
        content: &str,
        rotation: u16,
        form: Option<&str>,
        converter: &str,
        ocr: Option<&OcrIdentity>,
    ) -> Result<(), String> {
        let Some(source) = page.source.filter(|_| page.status == PageStatus::Converted) else {
            return Ok(());
        };
        if !is_digest(content) {
            return Ok(());
        }
        let recognized = source == PageSource::RecognizedText;
        let kind = recognized.then_some(rotation);
        let entry = Entry {
            content: content.to_owned(),
            rotation: kind,
            form: form.map(str::to_owned),
            converter: converter.to_owned(),
            ocr: if recognized { ocr.cloned() } else { None },
            source,
            forced: page.forced,
            confidence: page.confidence,
            markdown: page.markdown.clone(),
        };
        let bytes = encode(&entry)?;
        let destination = self.page_path(content, kind);
        // Another process may write the same page at the same moment: its file is as good.
        if let Err(error) = crate::recovery_drafts::write_atomic(&self.root, &destination, &bytes) {
            if !destination.exists() {
                return Err(error);
            }
        }
        // One result per page: the other kind of result for this content is out of date.
        if recognized {
            let _ = crate::recovery_drafts::remove_if_present(&self.page_path(content, None));
        } else {
            for degrees in [0, 90, 180, 270] {
                let _ = crate::recovery_drafts::remove_if_present(
                    &self.page_path(content, Some(degrees)),
                );
            }
        }
        Ok(())
    }

    /// Notes that the Document is in use, creating its record when it has none.
    pub fn remember_document(&self, document: &str, page_count: u32, pages: &[&str]) {
        if !is_digest(document) {
            return;
        }
        let path = self.document_path(document);
        let known = self.read_record(&path);
        match known {
            Some(record)
                if record.page_count == page_count
                    && record
                        .pages
                        .iter()
                        .map(String::as_str)
                        .eq(pages.iter().copied()) =>
            {
                touch(&path)
            }
            other => {
                let record = other.unwrap_or_default();
                let record = Record {
                    page_count,
                    pages: pages
                        .iter()
                        .filter(|p| is_digest(p))
                        .map(|p| (*p).to_owned())
                        .collect(),
                    ..record
                };
                if let Ok(bytes) = encode(&record) {
                    let _ = crate::recovery_drafts::write_atomic(&self.root, &path, &bytes);
                }
            }
        }
    }

    /// Whether the reader asked for every page of this Document to be recognized with OCR.
    pub fn recognize_all(&self, document: &str) -> bool {
        is_digest(document)
            && self
                .read_record(&self.document_path(document))
                .is_some_and(|record| record.recognize_all)
    }

    /// The choice that applies to a Document with these page content digests: its own, else
    /// the one of the version of it that shares the most pages (at least half of this one's,
    /// and at least [`SHARED_PAGES`]), the newest of those that share as many. `None` when
    /// the reader never chose.
    pub fn choice(&self, document: &str, pages: &[&str]) -> Option<bool> {
        if !is_digest(document) {
            return None;
        }
        let own = self.read_record(&self.document_path(document));
        if let Some(choice) = own.and_then(|record| record.choice()) {
            return Some(choice);
        }
        let pages: std::collections::HashSet<&str> = pages.iter().copied().collect();
        std::fs::read_dir(&self.root)
            .ok()?
            .flatten()
            .filter(|entry| {
                matches!(
                    owned_name(&entry.file_name().to_string_lossy()),
                    Some(Owned::Record)
                )
            })
            .filter_map(|entry| {
                let record = self.read_record_quietly(&entry.path())?;
                let choice = record.choice()?;
                let shared = record
                    .pages
                    .iter()
                    .map(String::as_str)
                    .collect::<std::collections::HashSet<_>>()
                    .intersection(&pages)
                    .count();
                let modified = entry.metadata().and_then(|m| m.modified()).ok()?;
                (shared >= SHARED_PAGES && shared * 2 >= pages.len())
                    .then_some(((shared, modified), choice))
            })
            .max_by_key(|(rank, _)| *rank)
            .map(|(_, choice)| choice)
    }

    /// Remembers the reader's choice for the Document until they change it.
    pub fn set_recognize_all(&self, document: &str, recognize_all: bool) -> Result<(), String> {
        if !is_digest(document) {
            return Err("That is not a Document identity".into());
        }
        let path = self.document_path(document);
        let known = self.read_record(&path);
        let mut record = known.unwrap_or_default();
        record.recognize_all = recognize_all;
        record.declined = !recognize_all;
        crate::recovery_drafts::write_atomic(&self.root, &path, &encode(&record)?)
    }

    /// What was noted as failed for this Document with this converter and recognition. Asking counts as using
    /// the record, so it lasts while the Document is read.
    pub fn skips(&self, document: &str, tried_with: &str, content: &str) -> Skips {
        if !is_digest(document) {
            return Skips::default();
        }
        let path = self.document_path(document);
        let Some(automatic) = self
            .read_record(&path)
            .and_then(|r| r.automatic)
            .filter(|a| a.converter == tried_with)
        else {
            return Skips::default();
        };
        touch(&path);
        Skips {
            everything: automatic.gave_up.as_deref() == Some(content),
            pages: automatic.failed.into_iter().collect(),
        }
    }

    /// Notes a page that failed, by its content digest.
    pub fn note_failed_page(&self, document: &str, tried_with: &str, page: &str) {
        self.note(document, tried_with, |automatic| {
            if !automatic.failed.iter().any(|p| p == page) {
                automatic.failed.push(page.to_owned());
            }
        });
    }

    /// Notes that converting this content failed as a whole.
    pub fn note_gave_up(&self, document: &str, tried_with: &str, content: &str) {
        self.note(document, tried_with, |automatic| {
            automatic.gave_up = Some(content.to_owned());
        });
    }

    /// Failing to write is not an error: the work is then tried again.
    fn note(&self, document: &str, tried_with: &str, change: impl FnOnce(&mut Automatic)) {
        if !is_digest(document) {
            return;
        }
        let path = self.document_path(document);
        let mut record = self.read_record(&path).unwrap_or_default();
        let mut automatic = record
            .automatic
            .take()
            .filter(|a| a.converter == tried_with)
            .unwrap_or_else(|| Automatic {
                converter: tried_with.to_owned(),
                ..Automatic::default()
            });
        change(&mut automatic);
        record.automatic = Some(automatic);
        if let Ok(bytes) = encode(&record) {
            let _ = crate::recovery_drafts::write_atomic(&self.root, &path, &bytes);
        }
    }

    /// What is stored, without reading or moving the date of any page.
    pub fn usage(&self) -> Usage {
        let mut contents = std::collections::HashSet::new();
        let mut records = Vec::new();
        let mut bytes = 0u64;
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return Usage::default();
        };
        for entry in entries.flatten() {
            // A link is not one of our files, and is never followed.
            let Ok(metadata) = entry.path().symlink_metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            match owned_name(&name) {
                Some(Owned::Page(content)) => {
                    contents.insert(content);
                    bytes += metadata.len();
                }
                Some(Owned::Record) => {
                    bytes += metadata.len();
                    records.push((entry.path(), name, metadata.modified().ok()));
                }
                None => {}
            }
        }
        if contents.is_empty() {
            return Usage {
                clearable: !records.is_empty(),
                ..Usage::default()
            };
        }
        // Newest first: a record is a version of a Document already counted when most of its
        // stored pages are the same pages.
        records.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.1.cmp(&b.1)));
        let mut counted: Vec<std::collections::HashSet<String>> = Vec::new();
        for (path, _, _) in &records {
            let Some(record) = self.read_record_quietly(path) else {
                continue;
            };
            let stored: std::collections::HashSet<String> = record
                .pages
                .into_iter()
                .filter(|p| contents.contains(p))
                .collect();
            if stored.is_empty() {
                continue;
            }
            let version = counted
                .iter()
                .any(|seen| stored.intersection(seen).count() * 2 >= stored.len());
            if !version {
                counted.push(stored);
            }
        }
        Usage {
            documents: counted.len() as u64,
            bytes,
            clearable: true,
        }
    }

    /// Removes every file the store made: pages, records, the expiry marker and staged files
    /// a crash left behind. Nothing else in the folder is touched, no link is followed, and a
    /// store folder that is itself a link is refused. A conversion running at the time is not
    /// affected: pages it finishes afterwards are simply stored again.
    pub fn clear(&self) -> Result<(), String> {
        match std::fs::symlink_metadata(&self.root) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err("The stored text folder is not a plain folder".into())
            }
            Ok(m) if !m.is_dir() => return Err("The stored text folder is not a folder".into()),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        }
        let mut failed = None;
        for entry in std::fs::read_dir(&self.root)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().into_owned();
            let staged = is_staged_name(&name);
            if !staged && owned_name(&name).is_none() && name != EXPIRY_MARKER {
                continue;
            }
            let path = entry.path();
            // `symlink_metadata` does not follow: only plain files are removed.
            if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
                continue;
            }
            // A staged file may be open in a conversion that is writing right now.
            if let Err(error) = crate::recovery_drafts::remove_if_present(&path) {
                if !staged {
                    failed = Some(error);
                }
            }
        }
        failed.map_or(Ok(()), Err)
    }

    /// Deletes what has not been used for 90 days. Meant to run once after launch, off the main
    /// thread. Only real use moves a last-used date: reading a page, converting, or asking
    /// about a Document that is open. Reading usage in Settings does not.
    pub fn expire(&self) {
        self.expire_at(SystemTime::now());
    }

    /// `expire` as of `now`. Safe beside another process doing the same or converting: a file
    /// is only ever deleted whole, and one that disappears is converted again when wanted.
    ///
    /// A wrong clock must not wipe recent text. A file that looks newer than now is never
    /// old. When the clock reads before the last check, nothing is deleted. When it reads
    /// more than 90 days after the last check, which a long absence and a clock that leapt
    /// ahead both look like, nothing is deleted until a launch at least a day later still
    /// sees the same.
    pub fn expire_at(&self, now: SystemTime) {
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return;
        };
        let Ok(since_epoch) = now.duration_since(SystemTime::UNIX_EPOCH) else {
            return;
        };
        let marker = self.root.join(EXPIRY_MARKER);
        let (checked, gap_seen) = read_marker(&marker);
        let mut delete = true;
        let mut gap = None;
        if let Some(checked) = checked {
            if since_epoch < checked {
                return;
            }
            if since_epoch - checked > SUSPICIOUS_GAP {
                match gap_seen {
                    Some(seen)
                        if since_epoch >= seen && since_epoch - seen >= GAP_CONFIRMED_AFTER => {}
                    Some(seen) if since_epoch >= seen => {
                        delete = false;
                        gap = Some(seen);
                    }
                    _ => {
                        delete = false;
                        gap = Some(since_epoch);
                    }
                }
            }
        }
        if !delete {
            write_marker(&self.root, &marker, checked.unwrap_or_default(), gap);
            return;
        }
        let mut pages: HashMap<String, SystemTime> = HashMap::new();
        let mut files = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(metadata) = path.symlink_metadata() else {
                continue;
            };
            let Some(used) = metadata
                .is_file()
                .then(|| metadata.modified().ok())
                .flatten()
            else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            match owned_name(&name) {
                Some(Owned::Page(content)) => {
                    let newest = pages.entry(content).or_insert(used);
                    *newest = (*newest).max(used);
                    files.push((path, used, None));
                }
                Some(Owned::Record) => files.push((path, used, Some(()))),
                None => {}
            }
        }
        for (path, used, record) in files {
            let mut used = used;
            if record.is_some() {
                // A Document is in use while any of its pages is.
                if let Some(record) = self.read_record_quietly(&path) {
                    for page in &record.pages {
                        if let Some(&when) = pages.get(page) {
                            used = used.max(when);
                        }
                    }
                }
            }
            let expired = now
                .duration_since(used)
                .is_ok_and(|age| age > EXPIRES_AFTER);
            if expired {
                // Used again by another process since looking? Then it is not old.
                let still_old = path
                    .symlink_metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .is_some_and(|m| now.duration_since(m).is_ok_and(|age| age > EXPIRES_AFTER));
                if still_old {
                    let _ = crate::recovery_drafts::remove_if_present(&path);
                }
            }
        }
        write_marker(&self.root, &marker, since_epoch, None);
    }

    /// Like `read_record`, and never deletes anything.
    fn read_record_quietly(&self, path: &Path) -> Option<Record> {
        let metadata = std::fs::metadata(path).ok()?;
        (metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
            .then(|| std::fs::read(path).ok())
            .flatten()
            .and_then(|bytes| decode::<Record>(&bytes))
    }

    fn read_record(&self, path: &Path) -> Option<Record> {
        let metadata = std::fs::metadata(path).ok()?;
        let record = (metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
            .then(|| std::fs::read(path).ok())
            .flatten()
            .and_then(|bytes| decode::<Record>(&bytes));
        if record.is_none() && metadata.is_file() {
            let _ = crate::recovery_drafts::remove_if_present(path);
        }
        record
    }
}

/// Content and Document digests are 64 lowercase hex digits: nothing else becomes a file name.
fn is_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Remembers when the store last checked for expired text. See `expire`.
const EXPIRY_MARKER: &str = "expiry";

/// When the last check was and, if a launch has since seen a suspicious gap, when.
fn read_marker(path: &Path) -> (Option<Duration>, Option<Duration>) {
    let text = std::fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file() && m.len() < 256)
        .and_then(|_| std::fs::read_to_string(path).ok())
        .unwrap_or_default();
    let mut parts = text.split_whitespace().map(|p| p.parse::<u64>().ok());
    let seconds = |part: Option<Option<u64>>| part.flatten().map(Duration::from_secs);
    (seconds(parts.next()), seconds(parts.next()))
}

fn write_marker(root: &Path, path: &Path, checked: Duration, gap: Option<Duration>) {
    let text = match gap {
        Some(gap) => format!("{} {}", checked.as_secs(), gap.as_secs()),
        None => checked.as_secs().to_string(),
    };
    let _ = crate::recovery_drafts::write_atomic(root, path, text.as_bytes());
}

/// The name a staged file has until it is moved into place.
fn is_staged_name(name: &str) -> bool {
    name.starts_with(".tmp")
}

enum Owned {
    /// A stored page, by the content digest in its name.
    Page(String),
    Record,
}

/// Whether a file name is one the store gives its own files, which are the only files it ever
/// reads, counts or deletes.
fn owned_name(name: &str) -> Option<Owned> {
    if let Some(rest) = name.strip_prefix("p-") {
        let (content, kind) = rest.split_once('-')?;
        let kind_ok = kind == "text"
            || kind
                .strip_prefix("ocr")
                .is_some_and(|d| matches!(d, "0" | "90" | "180" | "270"));
        return (is_digest(content) && kind_ok).then(|| Owned::Page(content.to_owned()));
    }
    name.strip_prefix("d-")
        .filter(|d| is_digest(d))
        .map(|_| Owned::Record)
}

/// The file: a marker, a digest of the body so damage is noticed, and the body.
fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let mut file = Vec::with_capacity(body.len() + 8 + 32);
    file.extend_from_slice(MAGIC);
    file.extend_from_slice(&Sha256::digest(&body));
    file.extend_from_slice(&body);
    Ok(file)
}

fn decode<T: for<'de> Deserialize<'de>>(file: &[u8]) -> Option<T> {
    let rest = file.strip_prefix(MAGIC.as_slice())?;
    if rest.len() < 32 {
        return None;
    }
    let (check, body) = rest.split_at(32);
    if Sha256::digest(body).as_slice() != check {
        return None;
    }
    serde_json::from_slice(body).ok()
}

/// Moves a file's last-used date forward, at most once a day.
fn touch(path: &Path) {
    let Ok(modified) = std::fs::metadata(path).and_then(|m| m.modified()) else {
        return;
    };
    if SystemTime::now()
        .duration_since(modified)
        .is_ok_and(|age| age >= TOUCH_AFTER)
    {
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }
}
