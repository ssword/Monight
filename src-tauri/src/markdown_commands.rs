//! The webview's Markdown commands (ADR 0007): conversion, export, the stored text's totals,
//! and the registry of running conversions that lets the reader and quitting stop them. Every
//! command checks which window asks.

use serde::Serialize;
use tauri::{command, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::commands::require_main_reader;
use crate::markdown_protocol::Limits;
use crate::markdown_rendition::{
    markdown_destination, CancelToken, Control, ConvertError, Converter, Destination,
    ExportOutcome, FingerprintCache, Password, Rendition, StoredPages,
};
use crate::markdown_store::{Store, Usage};

/// Where converted pages are kept: private app data, apart from Recovery Drafts and from
/// everything Clear Reading History touches.
fn markdown_store(app: &AppHandle) -> Result<Store, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| Store::open(path.join("markdown-renditions")))
        .map_err(|error| error.to_string())
}

/// A saved Document a command is about to open, with what a converter needs for it.
struct SavedDocument {
    source: crate::pdf_save::SourceRead,
    cache: FingerprintCache,
    store: Store,
}

/// What every command that opens a saved Document starts with: only the main reader may, and
/// only a Document named by the source token it was given.
fn saved_document(
    window: &tauri::WebviewWindow,
    writer: &crate::pdf_save::PdfSave,
    source_token: &str,
) -> Result<SavedDocument, ConvertError> {
    require_main_reader(window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(source_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window.state::<FingerprintCache>().inner().clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    Ok(SavedDocument {
        source,
        cache,
        store,
    })
}

impl SavedDocument {
    /// Runs `work` on a blocking thread with the installed converter, set up with the page
    /// store, and the saved file's bytes.
    async fn convert<T: Send + 'static>(
        self,
        work: impl FnOnce(Converter, &[u8]) -> Result<T, ConvertError> + Send + 'static,
    ) -> Result<T, ConvertError> {
        tauri::async_runtime::spawn_blocking(move || {
            let converter = Converter::beside_executable()?
                .storing_in(self.store)
                .sharing(self.cache);
            work(converter, &self.source.bytes)
        })
        .await
        .map_err(|e| ConvertError::Unavailable(e.to_string()))?
    }
}

/// Settings may read the stored text's totals and clear it, and nothing else of it. Anyone else
/// may not, the main reader included: it has no use for either.
fn require_settings_window(label: &str) -> Result<(), String> {
    if label == "settings" {
        Ok(())
    } else {
        Err("Only the Settings window can use this command".into())
    }
}

/// How much text is stored and for how many Documents. Never the text.
#[command]
pub async fn stored_text_usage(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Usage, String> {
    require_settings_window(window.label())?;
    let store = markdown_store(&app)?;
    tauri::async_runtime::spawn_blocking(move || store.usage())
        .await
        .map_err(|e| e.to_string())
}

/// Removes all stored text, and the choices remembered for Documents. A conversion running at
/// the time carries on.
#[command]
pub async fn clear_stored_text(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    require_settings_window(window.label())?;
    let store = markdown_store(&app)?;
    tauri::async_runtime::spawn_blocking(move || store.clear())
        .await
        .map_err(|e| e.to_string())??;
    // The reader may have remembered that pages were stored.
    let _ = tauri::Emitter::emit_to(&app, "main", "stored-text-cleared", ());
    Ok(())
}

/// Deletes stored text unused for 90 days, once after launch, without delaying anything.
pub fn expire_stored_text_later(app: &AppHandle) {
    let Ok(store) = markdown_store(app) else {
        return;
    };
    let _ = std::thread::Builder::new()
        .name("expire-stored-text".into())
        .spawn(move || {
            // Let the window open and the first Document load first.
            std::thread::sleep(std::time::Duration::from_secs(60));
            store.expire();
        });
}

/// Destinations the reader picked for Markdown exports, each good for one export.
#[derive(Default)]
pub struct MarkdownDestinations {
    chosen: std::sync::Mutex<std::collections::HashMap<String, Destination>>,
    next: std::sync::atomic::AtomicU64,
}

impl MarkdownDestinations {
    fn authorize(&self, path: Destination) -> Result<String, String> {
        let token = format!(
            "markdown-{}",
            self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        self.chosen
            .lock()
            .map_err(|e| e.to_string())?
            .insert(token.clone(), path);
        Ok(token)
    }

    fn take(&self, token: &str) -> Result<Destination, String> {
        self.chosen
            .lock()
            .map_err(|e| e.to_string())?
            .remove(token)
            .ok_or_else(|| "That Markdown destination is no longer authorized".to_string())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownDestination {
    token: String,
    file_name: String,
}

#[command]
pub async fn choose_markdown_destination(
    app: AppHandle,
    window: tauri::WebviewWindow,
    destinations: State<'_, MarkdownDestinations>,
    file_name: String,
) -> Result<Option<MarkdownDestination>, String> {
    require_main_reader(&window)?;
    let selected = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("Markdown", &["md"])
            .set_file_name(file_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(file) = selected else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    let destination = markdown_destination(&path)?;
    let file_name = destination
        .path()
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Some(MarkdownDestination {
        token: destinations.authorize(destination)?,
        file_name,
    }))
}

#[command]
pub fn release_markdown_destination(
    window: tauri::WebviewWindow,
    destinations: State<'_, MarkdownDestinations>,
    token: String,
) -> Result<(), String> {
    require_main_reader(&window)?;
    destinations.take(&token).map(|_| ())
}

/// A Document's Markdown Rendition, converted from the saved file the source token names,
/// so unsaved edits and rotations have no effect. Changes nothing.
#[command]
pub async fn markdown_rendition(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    pages: Option<Vec<u32>>,
) -> Result<Rendition, ConvertError> {
    saved_document(&window, &writer, &source_token)?
        .convert(move |converter, pdf| converter.convert(pdf, pages.as_deref(), Limits::TEXT_LAYER))
        .await
}

/// What opening a Document for export showed, before any page is converted.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownSourceCheck {
    pub page_count: u32,
    pub password_protected: bool,
}

/// Opens the saved Document just far enough to say whether it can be exported: it may ask for
/// a password (`passwordRequired`, `incorrectPassword`) or be refused (`copyProhibited`).
/// This is how export asks for a password before it asks where to save. Changes nothing and
/// keeps nothing, the password included.
#[command]
pub async fn check_markdown_source(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    password: Option<String>,
) -> Result<MarkdownSourceCheck, ConvertError> {
    saved_document(&window, &writer, &source_token)?
        .convert(move |converter, pdf| {
            let mut control = Control::new(Default::default());
            if let Some(password) = password {
                control = control.with_password(Password::new(password));
            }
            let opened = converter.inspect(pdf, Limits::TEXT_LAYER, &control)?;
            Ok(MarkdownSourceCheck {
                page_count: opened.page_count,
                password_protected: opened.password_protected,
            })
        })
        .await
}

/// How many pages a Document has and which of them aren't stored yet.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownMissingPages {
    pub page_count: u32,
    pub missing_pages: Vec<u32>,
}

/// Which pages of the saved Document a conversion would still have to do, converting none.
/// Monight asks this itself, to set up the Tools command, so it runs at low priority. Refused
/// like a conversion would be: `copyProhibited`, or `passwordRequired` for a PDF whose text is
/// never stored. A Document that automatic conversion has given up on is not answered for,
/// which is reported as `crashed` and leaves the command as it is when nothing is known.
#[command]
pub async fn markdown_missing_pages(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<MarkdownMissingPages, ConvertError> {
    let document = saved_document(&window, &writer, &source_token)?;
    let app = window.app_handle().clone();
    document
        .convert(move |converter, pdf| {
            let conversions = app.state::<MarkdownConversions>();
            let running = conversions.begin_unnamed();
            let missing = converter
                .check_missing_pages(pdf, &Control::new(running.token.clone()))?
                .ok_or(ConvertError::Crashed)?;
            Ok(MarkdownMissingPages {
                page_count: missing.page_count,
                missing_pages: missing.pages,
            })
        })
        .await
}

/// Whether the saved Document remembers that every page is to be recognized with OCR, to show
/// in the export dialog. It takes as long as opening the Document and reading what its pages
/// draw, so the dialog does not wait for it.
#[command]
pub async fn markdown_recognize_all(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<bool, ConvertError> {
    let document = saved_document(&window, &writer, &source_token)?;
    let app = window.app_handle().clone();
    document
        .convert(move |converter, pdf| {
            let conversions = app.state::<MarkdownConversions>();
            let running = conversions.begin_unnamed();
            converter.remembered_recognize_all(pdf, &Control::new(running.token.clone()))
        })
        .await
}

/// Converts and stores the saved Document's pages that aren't stored yet (`pages`: only among
/// these), writing no file and returning no text. Stopped by `cancel_markdown_conversion` with
/// `conversion_id`; finished pages are kept.
#[command]
pub async fn convert_markdown_pages(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    pages: Option<Vec<u32>>,
    conversion_id: String,
    on_progress: tauri::ipc::Channel<MarkdownConversionProgress>,
) -> Result<StoredPages, ConvertError> {
    let document = saved_document(&window, &writer, &source_token)?;
    let app = window.app_handle().clone();
    document
        .convert(move |converter, pdf| {
            let conversions = app.state::<MarkdownConversions>();
            let running = conversions.begin(&conversion_id);
            let control = Control::new(running.token.clone()).on_progress(|done| {
                let _ = on_progress.send(MarkdownConversionProgress { done });
            });
            converter.store_pages(pdf, pages.as_deref(), Limits::TEXT_LAYER, &control)
        })
        .await
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticMarkdownOutcome {
    pub waiting_for_power: bool,
}

/// Converts and stores what is missing of the saved Document's first `first_pages` pages
/// without the reader asking (ADR 0007), writing no file and returning no text. Pages and
/// Documents that failed before are left alone. It runs at low priority, and on battery leaves
/// the pages that need OCR. Stopped at once by `cancel_markdown_conversion`, or after the page in
/// progress by `pause_markdown_conversion`.
#[command]
pub async fn convert_markdown_automatically(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    first_pages: u32,
    conversion_id: String,
) -> Result<AutomaticMarkdownOutcome, ConvertError> {
    let document = saved_document(&window, &writer, &source_token)?;
    let app = window.app_handle().clone();
    document
        .convert(move |converter, pdf| {
            let conversions = app.state::<MarkdownConversions>();
            let running = conversions.begin(&conversion_id);
            converter
                .store_automatically(
                    pdf,
                    first_pages,
                    &crate::power::SystemPower,
                    &Control::new(running.token.clone()),
                )
                .map(|done| AutomaticMarkdownOutcome {
                    waiting_for_power: done.waiting_for_power,
                })
        })
        .await
}

/// Whether the computer is on battery, asked while automatic OCR waits for power.
#[command]
pub async fn computer_on_battery(window: tauri::WebviewWindow) -> Result<bool, String> {
    use crate::power::PowerSource;
    require_main_reader(&window)?;
    Ok(crate::power::SystemPower.on_battery())
}

/// Stops a conversion once the page it is recognizing is done and stored.
#[command]
pub fn pause_markdown_conversion(
    window: tauri::WebviewWindow,
    conversions: State<'_, MarkdownConversions>,
    conversion_id: String,
) -> Result<(), String> {
    require_main_reader(&window)?;
    conversions.pause(&conversion_id);
    Ok(())
}

/// Conversions that are running, so the reader (or quitting) can stop them by id.
#[derive(Default)]
pub struct MarkdownConversions {
    state: std::sync::Mutex<ConversionRegistry>,
    finished_signal: std::sync::Condvar,
    unnamed: std::sync::atomic::AtomicU64,
}

#[derive(Default)]
struct ConversionRegistry {
    running: std::collections::HashMap<String, CancelToken>,
    /// Cancels that arrived before their conversion registered.
    early: std::collections::HashMap<String, CancelToken>,
    /// The last few conversions that ended, so a late cancel is told it came too late and
    /// leaves nothing behind.
    ended: std::collections::VecDeque<String>,
}

const REMEMBERED_ENDED_CONVERSIONS: usize = 64;

/// Removes the conversion from the registry when it ends, however it ends.
pub struct RunningConversion<'a> {
    conversions: &'a MarkdownConversions,
    id: String,
    pub token: CancelToken,
}

impl Drop for RunningConversion<'_> {
    fn drop(&mut self) {
        let mut state = self.conversions.lock();
        state.running.remove(&self.id);
        if state.ended.len() >= REMEMBERED_ENDED_CONVERSIONS {
            state.ended.pop_front();
        }
        state.ended.push_back(self.id.clone());
        drop(state);
        self.conversions.finished_signal.notify_all();
    }
}

impl MarkdownConversions {
    fn lock(&self) -> std::sync::MutexGuard<'_, ConversionRegistry> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers a conversion. A cancel that arrived first is honoured: the token is already
    /// cancelled.
    pub fn begin(&self, id: &str) -> RunningConversion<'_> {
        let mut state = self.lock();
        let token = state.early.remove(id).unwrap_or_default();
        state.running.insert(id.to_string(), token.clone());
        RunningConversion {
            conversions: self,
            id: id.to_string(),
            token,
        }
    }

    /// Registers a conversion the webview has no id for, so that quitting stops its helper too.
    pub fn begin_unnamed(&self) -> RunningConversion<'_> {
        let number = self
            .unnamed
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.begin(&format!("native-{number}"))
    }

    /// True when the conversion will stop, false when it had already ended or published its
    /// file. A cancel for a conversion that has not registered yet is kept for it; one for a
    /// conversion that already ended is forgotten.
    pub fn cancel(&self, id: &str) -> bool {
        let mut state = self.lock();
        if let Some(token) = state.running.get(id) {
            return token.cancel();
        }
        if state.ended.iter().any(|ended| ended == id) {
            return false;
        }
        state.early.entry(id.to_string()).or_default().cancel()
    }

    /// Stops a conversion once its page in progress is done. Like a cancel, it is kept for a
    /// conversion that has not registered yet.
    pub fn pause(&self, id: &str) {
        let mut state = self.lock();
        if let Some(token) = state.running.get(id) {
            token.stop_after_page();
        } else if !state.ended.iter().any(|ended| ended == id) {
            state
                .early
                .entry(id.to_string())
                .or_default()
                .stop_after_page();
        }
    }

    /// Stops every conversion and waits (briefly) for them to clean up, so quitting leaves no
    /// helper and no partial file behind.
    pub fn cancel_all_and_wait(&self, timeout: std::time::Duration) {
        let mut state = self.lock();
        for token in state.running.values() {
            token.cancel();
        }
        let deadline = std::time::Instant::now() + timeout;
        while !state.running.is_empty() {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break;
            }
            state = match self.finished_signal.wait_timeout(state, left) {
                Ok((guard, _)) => guard,
                Err(e) => e.into_inner().0,
            };
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownConversionProgress {
    pub done: u32,
}

/// Stops a running conversion. Resolves true when it will write nothing, false when the file
/// had already been published.
#[command]
pub fn cancel_markdown_conversion(
    window: tauri::WebviewWindow,
    conversions: State<'_, MarkdownConversions>,
    conversion_id: String,
) -> Result<bool, String> {
    require_main_reader(&window)?;
    Ok(conversions.cancel(&conversion_id))
}

/// Converts the saved Document and writes the `.md` file the destination token names,
/// reporting each converted page on `on_progress`.
#[command]
pub async fn export_markdown(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    destinations: State<'_, MarkdownDestinations>,
    source_token: String,
    destination_token: String,
    pages: Option<Vec<u32>>,
    conversion_id: String,
    password: Option<String>,
    recognize_all: Option<bool>,
    on_progress: tauri::ipc::Channel<MarkdownConversionProgress>,
) -> Result<ExportOutcome, ConvertError> {
    let document = saved_document(&window, &writer, &source_token)?;
    let destination = destinations
        .take(&destination_token)
        .map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    document
        .convert(move |converter, pdf| {
            let conversions = app.state::<MarkdownConversions>();
            let running = conversions.begin(&conversion_id);
            let mut control = Control::new(running.token.clone()).on_progress(|done| {
                let _ = on_progress.send(MarkdownConversionProgress { done });
            });
            if let Some(password) = password {
                control = control.with_password(Password::new(password));
            }
            converter
                .choosing_recognize_all(recognize_all)
                .export_controlled(
                    pdf,
                    pages.as_deref(),
                    Limits::TEXT_LAYER,
                    &destination,
                    &control,
                )
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::require_main_reader_label;

    #[test]
    fn only_the_settings_window_may_read_totals_or_clear_stored_text() {
        assert!(require_settings_window("settings").is_ok());
        for label in ["main", "", "Settings", "settings-2", "other"] {
            assert!(require_settings_window(label).is_err(), "{label}");
        }
    }

    #[test]
    fn the_settings_window_cannot_read_stored_text() {
        for label in ["settings", "other"] {
            assert!(require_main_reader_label(label).is_err(), "{label}");
        }
        assert!(require_main_reader_label("main").is_ok());
        // Every command that converts, conversions or reads Markdown checks for the main reader.
        let source = include_str!("markdown_commands.rs");
        let mut checked = 0;
        for command in source.split(concat!("#[com", "mand]")).skip(1) {
            let name = command
                .split("fn ")
                .nth(1)
                .and_then(|rest| rest.split('(').next())
                .unwrap()
                .trim();
            let body = command.split("\n}\n").next().unwrap();
            let is_store_totals = matches!(name, "stored_text_usage" | "clear_stored_text");
            if name.contains("markdown") && !is_store_totals {
                checked += 1;
                assert!(
                    body.contains("require_main_reader") || body.contains("saved_document("),
                    "{name} must be for the main reader only"
                );
            }
            if is_store_totals {
                assert!(body.contains("require_settings_window"), "{name}");
                assert!(
                    !body.contains("markdown_rendition"),
                    "{name} reads no Markdown"
                );
            }
        }
        assert!(checked >= 4, "found {checked} Markdown commands");
        let preamble = source
            .split("fn saved_document(")
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .unwrap();
        assert!(preamble.contains("require_main_reader("));
    }

    #[test]
    fn a_cancel_that_arrives_before_the_conversion_registers_still_stops_it() {
        let conversions = MarkdownConversions::default();
        assert!(conversions.cancel("conversion-1"));
        let running = conversions.begin("conversion-1");
        assert!(running.token.is_cancelled());
    }

    #[test]
    fn a_pause_reaches_a_conversion_whether_it_has_registered_yet_or_not() {
        let conversions = MarkdownConversions::default();
        conversions.pause("conversion-1");
        assert!(conversions.begin("conversion-1").token.stops_after_page());

        let running = conversions.begin("conversion-2");
        conversions.pause("conversion-2");
        assert!(running.token.stops_after_page());
        assert!(!running.token.is_cancelled());
        drop(running);
        conversions.pause("conversion-2");
        assert!(conversions.lock().early.is_empty());
    }

    #[test]
    fn a_cancel_that_arrives_after_the_conversion_ended_leaves_no_entry_and_quitting_does_not_wait()
    {
        let conversions = MarkdownConversions::default();
        drop(conversions.begin("conversion-1"));
        assert!(
            !conversions.cancel("conversion-1"),
            "too late to stop anything"
        );
        {
            let state = conversions.lock();
            assert!(state.running.is_empty());
            assert!(
                state.early.is_empty(),
                "no entry was created for the ended conversion"
            );
        }
        let started = std::time::Instant::now();
        conversions.cancel_all_and_wait(std::time::Duration::from_secs(5));
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn a_cancel_for_a_conversion_that_never_registers_does_not_make_quitting_wait() {
        let conversions = MarkdownConversions::default();
        assert!(conversions.cancel("conversion-9"));
        let started = std::time::Instant::now();
        conversions.cancel_all_and_wait(std::time::Duration::from_secs(5));
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn a_cancel_after_the_conversion_published_its_file_reports_too_late() {
        let conversions = MarkdownConversions::default();
        let running = conversions.begin("conversion-1");
        assert!(running.token.commit());
        assert!(!conversions.cancel("conversion-1"));
    }

    #[test]
    fn quitting_stops_every_conversion_and_waits_for_them_to_finish() {
        let conversions = MarkdownConversions::default();
        std::thread::scope(|scope| {
            let running = conversions.begin("conversion-1");
            scope.spawn(move || {
                while !running.token.is_cancelled() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            });
            conversions.cancel_all_and_wait(std::time::Duration::from_secs(5));
            assert!(conversions.lock().running.is_empty());
        });
    }
}
