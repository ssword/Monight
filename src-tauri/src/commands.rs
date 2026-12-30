use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{
    command, AppHandle, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::{
    document_intake::DocumentIntake, take_external_open_payloads_inner, ExternalOpenPayload,
    PendingExternalOpenPayloads,
};

fn recovery_draft_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("recovery-drafts"))
        .map_err(|error| error.to_string())
}

/// Where converted pages are kept: private app data, apart from Recovery Drafts and from
/// everything Clear Reading History touches.
fn markdown_store(app: &AppHandle) -> Result<crate::markdown_store::Store, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| crate::markdown_store::Store::open(path.join("markdown-renditions")))
        .map_err(|error| error.to_string())
}

fn require_main_reader(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_main_reader_label(window.label())
}

fn require_main_reader_label(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err("Only the main reader can use this command".into())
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
) -> Result<crate::markdown_store::Usage, String> {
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

#[command]
pub async fn inspect_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<crate::recovery_drafts::DraftInspection, String> {
    require_main_reader(&window)?;
    let source = writer.source(&source_token)?;
    drafts.inspect(&recovery_draft_root(&app)?, &source)
}

#[command]
pub fn read_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    document_path: String,
    source_version: String,
    edited_revision: u64,
) -> Result<tauri::ipc::Response, String> {
    require_main_reader(&window)?;
    drafts
        .read(
            &recovery_draft_root(&app)?,
            &document_path,
            &source_version,
            edited_revision,
        )
        .map(tauri::ipc::Response::new)
}

#[command]
pub fn write_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        document_path: String,
        source_version: String,
        edited_revision: u64,
    }
    require_main_reader(&window)?;
    let (args, bytes) = crate::byte_command::parse::<Args>(&request)?;
    let draft = crate::recovery_drafts::RecoveryDraftInput {
        document_path: args.document_path,
        source_version: args.source_version,
        edited_revision: args.edited_revision,
        bytes: bytes.to_vec(),
    };
    drafts.write(&recovery_draft_root(&app)?, draft)
}

#[command]
pub fn repair_recovery_draft_after_write(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::recovery_drafts::ReconciledSource, String> {
    /// The body holds the source bytes followed by the draft bytes.
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        document_path: String,
        edited_revision: u64,
        source_length: usize,
    }
    require_main_reader(&window)?;
    let (args, bytes) = crate::byte_command::parse::<Args>(&request)?;
    if args.source_length > bytes.len() {
        return Err("Recovery Draft repair source is longer than the request body".into());
    }
    let (source_bytes, draft_bytes) = bytes.split_at(args.source_length);
    let repair = crate::recovery_drafts::RecoveryDraftRepair {
        document_path: args.document_path,
        source_bytes: source_bytes.to_vec(),
        edited_revision: args.edited_revision,
        draft_bytes: draft_bytes.to_vec(),
    };
    drafts.repair_after_write(&recovery_draft_root(&app)?, repair)
}

#[command]
pub fn reconcile_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::recovery_drafts::ReconciledSource, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        previous_document_path: String,
        document_path: String,
        persisted_revision: u64,
    }
    require_main_reader(&window)?;
    let (args, source_bytes) = crate::byte_command::parse::<Args>(&request)?;
    let reconciliation = crate::recovery_drafts::RecoveryDraftReconciliation {
        previous_document_path: args.previous_document_path,
        document_path: args.document_path,
        persisted_revision: args.persisted_revision,
        source_bytes: source_bytes.to_vec(),
    };
    drafts.reconcile(&recovery_draft_root(&app)?, reconciliation)
}

#[command]
pub fn remove_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    document_path: String,
) -> Result<(), String> {
    require_main_reader(&window)?;
    drafts.remove(&recovery_draft_root(&app)?, &document_path)
}

const PDF_VIEW_MIN_WIDTH: f64 = 1000.0;
const PDF_VIEW_MAX_WIDTH: f64 = 1320.0;
const PDF_VIEW_MIN_HEIGHT: f64 = 650.0;
const PDF_VIEW_WIDTH_RATIO: f64 = 0.62;
const PDF_VIEW_EDGE_PADDING: f64 = 24.0;

#[derive(Debug, PartialEq)]
struct PdfWindowFrame {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
}

fn authorize_dialog_selection<I>(document_intake: &DocumentIntake, paths: I) -> Vec<String>
where
    I: IntoIterator<Item = PathBuf>,
{
    document_intake.authorize(paths)
}

fn scaled_pixels(value: f64, scale_factor: f64) -> u32 {
    (value * scale_factor).round().max(1.0) as u32
}

fn calculate_pdf_window_frame(
    work_x: i32,
    work_y: i32,
    available_width: u32,
    available_height: u32,
    scale_factor: f64,
) -> PdfWindowFrame {
    let min_width = scaled_pixels(PDF_VIEW_MIN_WIDTH, scale_factor).min(available_width.max(1));
    let max_width = scaled_pixels(PDF_VIEW_MAX_WIDTH, scale_factor).min(available_width.max(1));
    let edge_padding = scaled_pixels(PDF_VIEW_EDGE_PADDING, scale_factor);
    let padded_max_width = available_width.saturating_sub(edge_padding).max(1);
    let width = ((available_width as f64 * PDF_VIEW_WIDTH_RATIO).round() as u32).clamp(
        min_width.min(padded_max_width),
        max_width.min(padded_max_width),
    );
    let height = available_height.max(1);
    let x = work_x + ((available_width.saturating_sub(width) / 2) as i32);

    PdfWindowFrame {
        width,
        height,
        x,
        y: work_y,
    }
}

/// Authorizes a Document path and keeps a native read of it as a source.
pub(crate) fn open_pdf_source_at(
    path: String,
    document_intake: &DocumentIntake,
    writer: &crate::pdf_save::PdfSave,
) -> Result<String, String> {
    writer.open_source(&document_intake.authorized(path)?)
}

/// Reads an authorized Document once and returns the token of that read. The webview
/// fetches the bytes with `read_pdf_source` and names them by token afterwards.
#[command]
pub async fn open_pdf_source(
    path: String,
    document_intake: State<'_, DocumentIntake>,
    writer: State<'_, crate::pdf_save::PdfSave>,
) -> Result<String, String> {
    open_pdf_source_at(path, document_intake.inner(), writer.inner())
}

/// Returns the bytes of an opened source as a raw IPC body.
#[command]
pub async fn read_pdf_source(
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<tauri::ipc::Response, String> {
    let source = writer.source(&source_token)?;
    Ok(tauri::ipc::Response::new(source.bytes.to_vec()))
}

/// Open the native Document picker and authorize its selection before returning paths.
#[command]
pub async fn open_pdf_dialog(
    app: AppHandle,
    document_intake: State<'_, DocumentIntake>,
) -> Result<Vec<String>, String> {
    let selected = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("PDF Documents", &["pdf"])
            .blocking_pick_files()
    })
    .await
    .map_err(|error| format!("Failed to open file dialog: {error}"))?
    .unwrap_or_default();
    let paths = selected
        .into_iter()
        .filter_map(|file| file.into_path().ok());

    Ok(authorize_dialog_selection(document_intake.inner(), paths))
}

pub(crate) fn validate_external_url(raw_url: &str) -> Result<Url, String> {
    let url = Url::parse(raw_url).map_err(|_| "Invalid external link URL".to_string())?;

    match url.scheme() {
        "http" | "https" => {
            if url.host_str().is_none() {
                return Err("External web links must include a host".to_string());
            }
        }
        "mailto" => {
            if url.path().trim().is_empty() {
                return Err("Email links must include an address".to_string());
            }
        }
        _ => {
            return Err("Blocked unsupported PDF link scheme".to_string());
        }
    }

    Ok(url)
}

#[command]
pub async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let url = validate_external_url(&url)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open external link: {}", e))
}

/// Extract filename from full path
#[command]
pub fn get_file_name(path: String) -> String {
    Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Unknown")
        .to_string()
}

/// Get the parent directory of a file path
#[command]
pub fn get_file_directory(path: String) -> String {
    Path::new(&path)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or("")
        .to_string()
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfFileDescription {
    canonical_path: String,
    title: String,
}

fn describe_pdf_path(
    path: String,
    document_intake: &DocumentIntake,
) -> Result<PdfFileDescription, String> {
    let canonical_path = document_intake.validate(path)?;
    let title = get_file_name(canonical_path.clone());
    Ok(PdfFileDescription {
        canonical_path,
        title,
    })
}

/// Validate a requested Document path and return JSON-compatible metadata.
#[command]
pub fn describe_pdf_file(
    path: String,
    document_intake: State<'_, DocumentIntake>,
) -> Result<PdfFileDescription, String> {
    describe_pdf_path(path, document_intake.inner())
}

/// Open settings window
#[command]
pub async fn open_settings(app: AppHandle) -> Result<(), String> {
    // Check if settings window already exists
    if let Some(window) = app.get_webview_window("settings") {
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    // Get main window to use as parent
    let main_window = app
        .get_webview_window("main")
        .ok_or("Main window not found")?;

    // Determine the URL based on whether we're in development or production
    #[cfg(debug_assertions)]
    let url = WebviewUrl::External("http://localhost:1420/settings.html".parse().unwrap());

    #[cfg(not(debug_assertions))]
    let url = WebviewUrl::App("settings.html".into());

    // Create settings window
    WebviewWindowBuilder::new(&app, "settings", url)
        .title("Settings - Monight")
        .parent(&main_window)
        .map_err(|e| e.to_string())?
        .inner_size(700.0, 500.0)
        .resizable(false)
        .center()
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

/// Fit the main window for comfortable PDF reading.
#[command]
pub fn fit_main_window_for_pdf(app: AppHandle, fill_available_height: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("Main window not found")?;
    let scale_factor = window.scale_factor().map_err(|e| e.to_string())?;

    if !fill_available_height {
        let size = window.inner_size().map_err(|e| e.to_string())?;
        let width = size
            .width
            .max(scaled_pixels(PDF_VIEW_MIN_WIDTH, scale_factor));
        let height = size
            .height
            .max(scaled_pixels(PDF_VIEW_MIN_HEIGHT, scale_factor));

        if width != size.width || height != size.height {
            window
                .set_size(PhysicalSize::new(width, height))
                .map_err(|e| e.to_string())?;
            window.center().map_err(|e| e.to_string())?;
        }

        return Ok(());
    }

    let Some(monitor) = window.current_monitor().map_err(|e| e.to_string())? else {
        window.maximize().map_err(|e| e.to_string())?;
        return Ok(());
    };

    let work_area = monitor.work_area();
    let frame = calculate_pdf_window_frame(
        work_area.position.x,
        work_area.position.y,
        work_area.size.width,
        work_area.size.height,
        monitor.scale_factor(),
    );

    window
        .set_size(PhysicalSize::new(frame.width, frame.height))
        .map_err(|e| e.to_string())?;
    window
        .set_position(PhysicalPosition::new(frame.x, frame.y))
        .map_err(|e| e.to_string())?;

    Ok(())
}

/// Sets the window chrome for the surface it shows. `controls` shows the title-bar
/// buttons: the traffic lights on macOS, the native title bar on Windows and Linux.
/// `shadow` draws the window shadow, which the transparent loading screen drops.
#[command]
pub fn set_window_chrome(
    window: tauri::WebviewWindow,
    controls: bool,
    shadow: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    window
        .with_webview(move |webview| {
            use objc2_app_kit::{NSWindow, NSWindowButton};

            // SAFETY: Tauri supplies the NSWindow and runs this closure on the main thread.
            let Some(window) = (unsafe { webview.ns_window().cast::<NSWindow>().as_ref() }) else {
                return;
            };
            for kind in [
                NSWindowButton::CloseButton,
                NSWindowButton::MiniaturizeButton,
                NSWindowButton::ZoomButton,
            ] {
                if let Some(button) = window.standardWindowButton(kind) {
                    button.setHidden(!controls);
                }
            }
        })
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    window
        .set_decorations(controls)
        .map_err(|e| e.to_string())?;
    window.set_shadow(shadow).map_err(|e| e.to_string())
}

/// Drain queued external Document requests in arrival order.
#[command]
pub fn take_external_open_payloads(
    state: State<PendingExternalOpenPayloads>,
) -> Vec<ExternalOpenPayload> {
    take_external_open_payloads_inner(state.inner())
}

/// Validate and canonicalize a file path for opening
#[command]
pub fn validate_open_path(
    path: String,
    document_intake: State<'_, DocumentIntake>,
) -> Result<String, String> {
    document_intake.validate(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::fixture_path;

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
        // Every command that converts, exports or reads Markdown checks for the main reader.
        let source = include_str!("commands.rs");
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
                    body.contains("require_main_reader"),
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
    }

    #[test]
    fn a_cancel_that_arrives_before_the_export_registers_still_stops_it() {
        let exports = MarkdownExports::default();
        assert!(exports.cancel("export-1"));
        let running = exports.begin("export-1");
        assert!(running.token.is_cancelled());
    }

    #[test]
    fn a_pause_reaches_a_conversion_whether_it_has_registered_yet_or_not() {
        let exports = MarkdownExports::default();
        exports.pause("export-1");
        assert!(exports.begin("export-1").token.stops_after_page());

        let running = exports.begin("export-2");
        exports.pause("export-2");
        assert!(running.token.stops_after_page());
        assert!(!running.token.is_cancelled());
        drop(running);
        exports.pause("export-2");
        assert!(exports.lock().early.is_empty());
    }

    #[test]
    fn a_cancel_that_arrives_after_the_export_ended_leaves_no_entry_and_quitting_does_not_wait() {
        let exports = MarkdownExports::default();
        drop(exports.begin("export-1"));
        assert!(!exports.cancel("export-1"), "too late to stop anything");
        {
            let state = exports.lock();
            assert!(state.running.is_empty());
            assert!(
                state.early.is_empty(),
                "no entry was created for the ended export"
            );
        }
        let started = std::time::Instant::now();
        exports.cancel_all_and_wait(std::time::Duration::from_secs(5));
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn a_cancel_for_an_export_that_never_registers_does_not_make_quitting_wait() {
        let exports = MarkdownExports::default();
        assert!(exports.cancel("export-9"));
        let started = std::time::Instant::now();
        exports.cancel_all_and_wait(std::time::Duration::from_secs(5));
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn a_cancel_after_the_export_published_its_file_reports_too_late() {
        let exports = MarkdownExports::default();
        let running = exports.begin("export-1");
        assert!(running.token.commit());
        assert!(!exports.cancel("export-1"));
    }

    #[test]
    fn quitting_stops_every_export_and_waits_for_them_to_finish() {
        let exports = MarkdownExports::default();
        std::thread::scope(|scope| {
            let running = exports.begin("export-1");
            scope.spawn(move || {
                while !running.token.is_cancelled() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            });
            exports.cancel_all_and_wait(std::time::Duration::from_secs(5));
            assert!(exports.lock().running.is_empty());
        });
    }

    fn copied_pdf_fixture(name: &str) -> PathBuf {
        let fixture = fixture_path("sample.pdf");
        let directory =
            std::env::temp_dir().join(format!("monight-command-tests-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("test directory should be created");
        let copy = directory.join(name);
        std::fs::copy(fixture, &copy).expect("PDF fixture should be copied");
        copy
    }

    #[test]
    fn test_get_file_name() {
        assert_eq!(
            get_file_name("/path/to/document.pdf".to_string()),
            "document.pdf"
        );
    }

    #[test]
    fn describe_pdf_path_returns_canonical_metadata_without_authorizing_reads() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let canonical = std::fs::canonicalize(&fixture).expect("fixture should canonicalize");
        let document_intake = DocumentIntake::default();

        let description =
            describe_pdf_path(fixture.to_string_lossy().to_string(), &document_intake)
                .expect("fixture should be described");

        assert_eq!(
            description,
            PdfFileDescription {
                canonical_path: canonical.to_string_lossy().to_string(),
                title: "sample.pdf".to_string(),
            }
        );
        assert!(document_intake
            .authorized(canonical.to_string_lossy().to_string())
            .is_err());
        assert_eq!(
            serde_json::to_value(description).expect("description should serialize"),
            serde_json::json!({
                "canonicalPath": canonical.to_string_lossy(),
                "title": "sample.pdf",
            })
        );
    }

    #[test]
    fn test_get_file_directory() {
        assert_eq!(
            get_file_directory("/path/to/document.pdf".to_string()),
            "/path/to"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn actual_size_uses_logical_display_points_and_handles_rotation() {
        let expected = 1.5;
        let points = (2560.0, 1440.0);
        let millimeters = (602.074, 338.667);
        for dimensions in [points, (points.1, points.0)] {
            let zoom = actual_size_zoom_from_dimensions(dimensions, millimeters).unwrap();
            assert!((zoom - expected).abs() < 0.001);
        }
        let retina = actual_size_zoom_from_dimensions((1470.0, 956.0), (290.568, 188.968)).unwrap();
        assert!((retina - 1.7847).abs() < 0.001);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn actual_size_rejects_unusable_display_dimensions() {
        let points = (2560.0, 1440.0);
        for millimeters in [
            (0.0, 330.0),
            (600.0, -1.0),
            (f64::NAN, 330.0),
            (f64::INFINITY, 330.0),
            (6.0, 3.3),
            (6000.0, 3300.0),
        ] {
            assert_eq!(actual_size_zoom_from_dimensions(points, millimeters), None);
        }
        assert_eq!(
            actual_size_zoom_from_dimensions((0.0, 0.0), (600.0, 330.0)),
            None
        );
    }

    #[test]
    fn test_pdf_window_frame_uses_logical_width_on_retina() {
        let frame = calculate_pdf_window_frame(0, 48, 3456, 2112, 2.0);

        assert_eq!(frame.height, 2112);
        assert_eq!(frame.width, 2143);
        assert_eq!(frame.x, 656);
        assert_eq!(frame.y, 48);
    }

    #[test]
    fn test_pdf_window_frame_fits_small_displays() {
        let frame = calculate_pdf_window_frame(0, 0, 900, 700, 1.0);

        assert_eq!(frame.height, 700);
        assert_eq!(frame.width, 876);
        assert_eq!(frame.x, 12);
        assert_eq!(frame.y, 0);
    }

    #[test]
    fn opening_a_pdf_source_keeps_the_exact_bytes_of_an_authorized_document() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let expected = std::fs::read(&fixture).expect("fixture should be readable");
        let document_intake = DocumentIntake::default();
        let writer = crate::pdf_save::PdfSave::default();
        let path = fixture.to_string_lossy().to_string();

        assert!(open_pdf_source_at(path.clone(), &document_intake, &writer).is_err());
        authorize_dialog_selection(&document_intake, [fixture.clone()]);
        let token = open_pdf_source_at(path, &document_intake, &writer)
            .expect("an authorized PDF should open");

        let source = writer.source(&token).expect("the source should stay open");
        assert_eq!(source.path, fixture.canonicalize().unwrap());
        assert_eq!(*source.bytes, expected);
        assert_eq!(
            source.source_version(),
            crate::recovery_drafts::version(&expected)
        );
        writer.release_source(&token);
        assert!(writer.source(&token).is_err());
    }

    #[test]
    fn intake_authorization_rejects_unsupported_extension() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/readme.txt");
        let document_intake = DocumentIntake::default();
        authorize_dialog_selection(&document_intake, [fixture.clone()]);

        let result = document_intake.authorized(fixture.to_string_lossy().to_string());

        assert!(result.is_err(), "intake should reject .txt files");
        let err = result.unwrap_err();
        assert!(
            err.contains("Unsupported file type"),
            "error should mention unsupported type, got: {}",
            err
        );
        assert!(
            err.contains(".txt"),
            "error should mention the actual extension, got: {}",
            err
        );
    }

    #[test]
    fn intake_authorization_errors_for_missing_file() {
        let missing = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/does_not_exist.pdf");
        let document_intake = DocumentIntake::default();

        let result = document_intake.authorized(missing.to_string_lossy().to_string());

        assert!(result.is_err(), "intake should fail for missing files");
        let err = result.unwrap_err();
        assert!(
            err.contains("File not found"),
            "error should mention file not found, got: {}",
            err
        );
    }

    #[test]
    fn unregistered_pdf_is_denied_and_validation_does_not_authorize_it() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let document_intake = DocumentIntake::default();

        document_intake
            .validate(fixture.to_string_lossy().to_string())
            .expect("fixture should be a valid Document path");
        let error = document_intake
            .authorized(fixture.to_string_lossy().to_string())
            .expect_err("validation must not authorize a Document");

        assert!(error.contains("not authorized"));
    }

    #[test]
    fn dialog_selection_authorizes_the_selected_document() {
        let fixture = fixture_path("sample.pdf");
        let canonical = std::fs::canonicalize(&fixture).expect("fixture should canonicalize");
        let denied = copied_pdf_fixture("dialog-denied.pdf");
        let document_intake = DocumentIntake::default();

        let selected = authorize_dialog_selection(&document_intake, [fixture.clone()]);

        assert_eq!(selected, vec![canonical.to_string_lossy().to_string()]);
        assert!(document_intake.authorized(selected[0].clone()).is_ok());
        assert!(document_intake
            .authorized(denied.to_string_lossy().to_string())
            .is_err());
        std::fs::remove_file(denied).expect("test copy should be removed");
    }

    #[test]
    fn startup_snapshots_authorize_dedicated_recent_and_reading_session_documents_once() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let test_directory =
            std::env::temp_dir().join(format!("monight-authorization-test-{}", std::process::id()));
        std::fs::create_dir_all(&test_directory).expect("test directory should be created");
        let recent_document = test_directory.join("recent.pdf");
        let session_document = test_directory.join("session.pdf");
        let added_after_startup = test_directory.join("added-after-startup.pdf");
        for target in [&recent_document, &session_document, &added_after_startup] {
            std::fs::copy(&fixture, target).expect("fixture copy should be created");
        }
        let persisted_store = serde_json::json!({
            "readingSession": {
                "documents": [{ "filePath": session_document }]
            },
        });
        let mut persisted_recent_documents = serde_json::json!({
            "recentDocuments": {
                "schemaVersion": 1,
                "documents": [{ "filePath": recent_document }]
            }
        });
        let document_intake = DocumentIntake::default();

        document_intake.authorize_persisted_snapshot(&persisted_store);
        document_intake.authorize_persisted_snapshot(&persisted_recent_documents);
        persisted_recent_documents["recentDocuments"]["documents"] =
            serde_json::json!([{ "filePath": added_after_startup }]);

        assert!(document_intake
            .authorized(recent_document.to_string_lossy().to_string())
            .is_ok());
        assert!(document_intake
            .authorized(session_document.to_string_lossy().to_string())
            .is_ok());
        assert!(document_intake
            .authorized(added_after_startup.to_string_lossy().to_string())
            .is_err());

        std::fs::remove_dir_all(test_directory).expect("test directory should be removed");
    }

    #[test]
    fn test_validate_external_url_allows_safe_schemes() {
        assert!(validate_external_url("https://example.com/report").is_ok());
        assert!(validate_external_url("http://example.com/report").is_ok());
        assert!(validate_external_url("mailto:user@example.com").is_ok());
    }

    #[test]
    fn test_validate_external_url_blocks_unsafe_schemes() {
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,hello").is_err());
    }

    #[test]
    fn test_validate_external_url_requires_web_host() {
        assert!(validate_external_url("https://").is_err());
    }
}

#[command]
pub async fn inspect_pdf_editing(
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<Option<String>, String> {
    let source = writer.source(&source_token)?;
    Ok(source.editing_status().map(str::to_owned))
}

#[command]
pub async fn choose_pdf_save_destination(
    app: AppHandle,
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    title: String,
) -> Result<Option<crate::pdf_save::SaveDestination>, String> {
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    let selected = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("PDF Documents", &["pdf"])
            .set_file_name(title)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    selected
        .map(|file| writer.authorize(&file.into_path().map_err(|e| e.to_string())?))
        .transpose()
}

#[command]
pub fn release_pdf_save_destination(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    token: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    writer.release(&token);
    Ok(())
}

#[command]
pub fn write_pdf_destination(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    document_intake: State<'_, DocumentIntake>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        token: String,
        source_token: String,
    }
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    let (args, bytes) = crate::byte_command::parse::<Args>(&request)?;
    let (path, reopened) = writer.write_destination(&args.token, &args.source_token, &bytes)?;
    document_intake.authorize([path]);
    Ok(tauri::ipc::Response::new(reopened))
}

#[command]
pub fn capture_pdf_source(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    document_intake: State<'_, DocumentIntake>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct Args {
        path: String,
    }
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    let (Args { path }, bytes) = crate::byte_command::parse(&request)?;
    // Intake authorization is required independently of the bytes supplied by the renderer.
    document_intake.authorized(path.clone())?;
    writer.capture_source(std::path::Path::new(&path), &bytes)
}

#[command]
pub fn release_pdf_source(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    token: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    writer.release_source(&token);
    Ok(())
}

#[command]
pub fn write_original_pdf(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    #[derive(serde::Deserialize)]
    struct Args {
        token: String,
    }
    if window.label() != "main" {
        return Err("Only the main reader can save PDFs".into());
    }
    let (Args { token }, bytes) = crate::byte_command::parse(&request)?;
    Ok(tauri::ipc::Response::new(
        writer.write_original(&token, &bytes)?,
    ))
}

/// Returns the current display's physical-size zoom when its dimensions are usable.
#[command]
pub async fn actual_size_zoom(window: tauri::WebviewWindow) -> Result<Option<f64>, String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWindow;
        use tauri::async_runtime::channel;

        let (sender, mut receiver) = channel(1);
        window
            .with_webview(move |webview| {
                // SAFETY: Tauri supplies the NSWindow and runs this closure on the main thread.
                let window = unsafe { webview.ns_window().cast::<NSWindow>().as_ref() };
                let _ = sender.try_send(window.and_then(macos_actual_size_zoom));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "Unable to read display size".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(None)
    }
}

#[cfg(target_os = "macos")]
fn macos_actual_size_zoom(window: &objc2_app_kit::NSWindow) -> Option<f64> {
    use objc2_core_graphics::CGDisplayScreenSize;
    use objc2_foundation::{ns_string, NSNumber};

    let screen = window.screen()?;
    let display_id = screen
        .deviceDescription()
        .objectForKey(ns_string!("NSScreenNumber"))?
        .downcast::<NSNumber>()
        .ok()?
        .unsignedIntValue();
    let millimeters = CGDisplayScreenSize(display_id);
    let points = screen.frame().size;
    actual_size_zoom_from_dimensions(
        (points.width, points.height),
        (millimeters.width, millimeters.height),
    )
}

#[cfg(target_os = "macos")]
fn actual_size_zoom_from_dimensions(points: (f64, f64), millimeters: (f64, f64)) -> Option<f64> {
    let (width_pt, height_pt) = points;
    let (width_mm, height_mm) = millimeters;
    if [width_pt, height_pt, width_mm, height_mm]
        .into_iter()
        .any(|dimension| !dimension.is_finite() || dimension <= 0.0)
    {
        return None;
    }

    // AppKit points correspond to WebView CSS pixels. Comparing diagonals
    // handles rotated displays and keeps the backing scale out of the calculation.
    let zoom = width_pt.hypot(height_pt) * 25.4 / (72.0 * width_mm.hypot(height_mm));
    // Reject implausible logical densities from broken display metadata, while
    // allowing a wide range of real displays and configurations (36–288 points/inch).
    (0.5..=4.0).contains(&zoom).then_some(zoom)
}

/// The frontend supplies the permission-checked, current prepared PDF bytes.
#[command]
pub async fn print_pdf(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    struct Args {
        title: String,
    }
    require_main_reader(&window)?;
    let (Args { title }, bytes) = crate::byte_command::parse(&request)?;
    let bytes = bytes.to_vec();
    #[cfg(target_os = "macos")]
    {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = sender.send(crate::pdf_print::print(&bytes, &title));
        })
        .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            receiver.recv().map_err(|error| error.to_string())?
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, bytes, title);
        Err("Native PDF printing is only used on macOS".into())
    }
}

#[command]
pub fn prepare_pdf_save(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    require_main_reader(&window)?;
    let (_, bytes) = crate::byte_command::parse::<serde::de::IgnoredAny>(&request)?;
    crate::pdf_save::prepare_save(&bytes).map(tauri::ipc::Response::new)
}

/// Destinations the reader picked for Markdown exports, each good for one export.
#[derive(Default)]
pub struct MarkdownDestinations {
    chosen:
        std::sync::Mutex<std::collections::HashMap<String, crate::markdown_rendition::Destination>>,
    next: std::sync::atomic::AtomicU64,
}

impl MarkdownDestinations {
    fn authorize(&self, path: crate::markdown_rendition::Destination) -> Result<String, String> {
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

    fn take(&self, token: &str) -> Result<crate::markdown_rendition::Destination, String> {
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
    let destination = crate::markdown_rendition::markdown_destination(&path)?;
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
) -> Result<crate::markdown_rendition::Rendition, crate::markdown_rendition::ConvertError> {
    require_main_reader(&window).map_err(crate::markdown_rendition::ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(crate::markdown_rendition::ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle())
        .map_err(crate::markdown_rendition::ConvertError::Unavailable)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .convert(
                &source.bytes,
                pages.as_deref(),
                crate::markdown_protocol::Limits::TEXT_LAYER,
            )
    })
    .await
    .map_err(|e| crate::markdown_rendition::ConvertError::Unavailable(e.to_string()))?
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
) -> Result<MarkdownSourceCheck, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError, Password};
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut control = Control::new(Default::default());
        if let Some(password) = password {
            control = control.with_password(Password::new(password));
        }
        let opened = crate::markdown_rendition::Converter::beside_executable()?.inspect(
            &source.bytes,
            crate::markdown_protocol::Limits::TEXT_LAYER,
            &control,
        )?;
        Ok(MarkdownSourceCheck {
            page_count: opened.page_count,
            password_protected: opened.password_protected,
        })
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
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
) -> Result<MarkdownMissingPages, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError};
    static CHECKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Registered so that quitting stops its helper too.
        let id = CHECKS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let exports = app.state::<MarkdownExports>();
        let running = exports.begin(&format!("check-{id}"));
        let missing = crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .check_missing_pages(&source.bytes, &Control::new(running.token.clone()))?
            .ok_or(ConvertError::Crashed)?;
        Ok(MarkdownMissingPages {
            page_count: missing.page_count,
            missing_pages: missing.pages,
        })
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
}

/// Whether the saved Document remembers that every page is to be recognized with OCR, to show
/// in the export dialog. It takes as long as opening the Document and reading what its pages
/// draw, so the dialog does not wait for it.
#[command]
pub async fn markdown_recognize_all(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
) -> Result<bool, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError};
    static CHECKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Registered so that quitting stops its helper too.
        let id = CHECKS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let exports = app.state::<MarkdownExports>();
        let running = exports.begin(&format!("choice-{id}"));
        crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .remembered_recognize_all(&source.bytes, &Control::new(running.token.clone()))
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
}

/// Converts and stores the saved Document's pages that aren't stored yet (`pages`: only among
/// these), writing no file and returning no text. Stopped by `cancel_markdown_export` with
/// `export_id`; finished pages are kept.
#[command]
pub async fn convert_markdown_pages(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    pages: Option<Vec<u32>>,
    export_id: String,
    on_progress: tauri::ipc::Channel<MarkdownExportProgress>,
) -> Result<crate::markdown_rendition::StoredPages, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError};
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let exports = app.state::<MarkdownExports>();
        let running = exports.begin(&export_id);
        let control = Control::new(running.token.clone()).on_progress(|done| {
            let _ = on_progress.send(MarkdownExportProgress { done });
        });
        crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .store_pages(
                &source.bytes,
                pages.as_deref(),
                crate::markdown_protocol::Limits::TEXT_LAYER,
                &control,
            )
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticMarkdownOutcome {
    pub waiting_for_power: bool,
}

/// Converts and stores what is missing of the saved Document's first `first_pages` pages
/// without the reader asking (ADR 0007), writing no file and returning no text. Pages and
/// Documents that failed before are left alone. It runs at low priority, and on battery leaves
/// the pages that need OCR. Stopped at once by `cancel_markdown_export`, or after the page in
/// progress by `pause_markdown_conversion`.
#[command]
pub async fn convert_markdown_automatically(
    window: tauri::WebviewWindow,
    writer: State<'_, crate::pdf_save::PdfSave>,
    source_token: String,
    first_pages: u32,
    export_id: String,
) -> Result<AutomaticMarkdownOutcome, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError};
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let exports = app.state::<MarkdownExports>();
        let running = exports.begin(&export_id);
        crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .store_automatically(
                &source.bytes,
                first_pages,
                &crate::power::SystemPower,
                &Control::new(running.token.clone()),
            )
            .map(|done| AutomaticMarkdownOutcome {
                waiting_for_power: done.waiting_for_power,
            })
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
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
    exports: State<'_, MarkdownExports>,
    export_id: String,
) -> Result<(), String> {
    require_main_reader(&window)?;
    exports.pause(&export_id);
    Ok(())
}

/// Exports that are running, so the reader (or quitting) can stop them by id.
#[derive(Default)]
pub struct MarkdownExports {
    state: std::sync::Mutex<ExportRegistry>,
    finished_signal: std::sync::Condvar,
}

#[derive(Default)]
struct ExportRegistry {
    running: std::collections::HashMap<String, crate::markdown_rendition::CancelToken>,
    /// Cancels that arrived before their export registered.
    early: std::collections::HashMap<String, crate::markdown_rendition::CancelToken>,
    /// The last few exports that ended, so a late cancel is told it came too late and
    /// leaves nothing behind.
    ended: std::collections::VecDeque<String>,
}

const REMEMBERED_ENDED_EXPORTS: usize = 64;

/// Removes the export from the registry when it ends, however it ends.
pub struct RunningExport<'a> {
    exports: &'a MarkdownExports,
    id: String,
    pub token: crate::markdown_rendition::CancelToken,
}

impl Drop for RunningExport<'_> {
    fn drop(&mut self) {
        let mut state = self.exports.lock();
        state.running.remove(&self.id);
        if state.ended.len() >= REMEMBERED_ENDED_EXPORTS {
            state.ended.pop_front();
        }
        state.ended.push_back(self.id.clone());
        drop(state);
        self.exports.finished_signal.notify_all();
    }
}

impl MarkdownExports {
    fn lock(&self) -> std::sync::MutexGuard<'_, ExportRegistry> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers an export. A cancel that arrived first is honoured: the token is already
    /// cancelled.
    pub fn begin(&self, id: &str) -> RunningExport<'_> {
        let mut state = self.lock();
        let token = state.early.remove(id).unwrap_or_default();
        state.running.insert(id.to_string(), token.clone());
        RunningExport {
            exports: self,
            id: id.to_string(),
            token,
        }
    }

    /// True when the export will stop, false when it had already ended or published its
    /// file. A cancel for an export that has not registered yet is kept for it; one for an
    /// export that already ended is forgotten.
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

    /// Stops every export and waits (briefly) for them to clean up, so quitting leaves no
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
pub struct MarkdownExportProgress {
    pub done: u32,
}

/// Stops a running export. Resolves true when it will write nothing, false when the file
/// had already been published.
#[command]
pub fn cancel_markdown_export(
    window: tauri::WebviewWindow,
    exports: State<'_, MarkdownExports>,
    export_id: String,
) -> Result<bool, String> {
    require_main_reader(&window)?;
    Ok(exports.cancel(&export_id))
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
    export_id: String,
    password: Option<String>,
    recognize_all: Option<bool>,
    on_progress: tauri::ipc::Channel<MarkdownExportProgress>,
) -> Result<crate::markdown_rendition::ExportOutcome, crate::markdown_rendition::ConvertError> {
    use crate::markdown_rendition::{Control, ConvertError};
    require_main_reader(&window).map_err(ConvertError::Unavailable)?;
    let source = writer
        .source(&source_token)
        .map_err(ConvertError::Unavailable)?;
    let destination = destinations
        .take(&destination_token)
        .map_err(ConvertError::Unavailable)?;
    let cache = window
        .state::<crate::markdown_rendition::FingerprintCache>()
        .inner()
        .clone();
    let store = markdown_store(window.app_handle()).map_err(ConvertError::Unavailable)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let exports = app.state::<MarkdownExports>();
        let running = exports.begin(&export_id);
        let mut control = Control::new(running.token.clone()).on_progress(|done| {
            let _ = on_progress.send(MarkdownExportProgress { done });
        });
        if let Some(password) = password {
            control = control.with_password(crate::markdown_rendition::Password::new(password));
        }
        crate::markdown_rendition::Converter::beside_executable()?
            .storing_in(store)
            .sharing(cache)
            .choosing_recognize_all(recognize_all)
            .export_controlled(
                &source.bytes,
                pages.as_deref(),
                crate::markdown_protocol::Limits::TEXT_LAYER,
                &destination,
                &control,
            )
    })
    .await
    .map_err(|e| ConvertError::Unavailable(e.to_string()))?
}
