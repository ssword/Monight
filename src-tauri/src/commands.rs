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

fn require_main_reader(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Only the main reader can access Recovery Drafts".into())
    }
}

#[command]
pub fn inspect_recovery_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    drafts: State<'_, crate::recovery_drafts::RecoveryDrafts>,
    request: tauri::ipc::Request<'_>,
) -> Result<crate::recovery_drafts::DraftInspection, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        document_path: String,
    }
    require_main_reader(&window)?;
    let (args, source_bytes) = crate::byte_command::parse::<Args>(&request)?;
    drafts.inspect(
        &recovery_draft_root(&app)?,
        &args.document_path,
        &source_bytes,
    )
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

/// Read and validate a PDF file, returning raw bytes.
/// This is the pure, testable core — no Tauri dependencies.
pub(crate) fn read_pdf_bytes(
    path: String,
    document_intake: &DocumentIntake,
) -> Result<Vec<u8>, String> {
    document_intake.read(path)
}

/// Read a PDF file and return raw bytes via Tauri's binary response mechanism.
#[command]
pub async fn read_pdf_file(
    path: String,
    document_intake: State<'_, DocumentIntake>,
) -> Result<tauri::ipc::Response, String> {
    read_pdf_response(path, document_intake.inner())
}

pub(crate) fn read_pdf_response(
    path: String,
    document_intake: &DocumentIntake,
) -> Result<tauri::ipc::Response, String> {
    let bytes = read_pdf_bytes(path, document_intake)?;
    Ok(tauri::ipc::Response::new(bytes))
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
        assert!(
            read_pdf_bytes(canonical.to_string_lossy().to_string(), &document_intake,).is_err()
        );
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
    fn test_read_pdf_bytes_returns_correct_content() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let expected = std::fs::read(&fixture).expect("fixture should be readable");
        let document_intake = DocumentIntake::default();
        authorize_dialog_selection(&document_intake, [fixture.clone()]);

        let result = read_pdf_bytes(fixture.to_string_lossy().to_string(), &document_intake);

        assert!(
            result.is_ok(),
            "read_pdf_bytes should succeed for a valid PDF"
        );
        let bytes = result.unwrap();
        assert_eq!(bytes.len(), expected.len());
        assert_eq!(bytes, expected);
    }

    #[test]
    fn read_pdf_response_uses_the_raw_byte_ipc_body() {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};

        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sample.pdf");
        let expected = std::fs::read(&fixture).expect("fixture should be readable");
        let document_intake = DocumentIntake::default();
        authorize_dialog_selection(&document_intake, [fixture.clone()]);

        let response = read_pdf_response(fixture.to_string_lossy().to_string(), &document_intake)
            .expect("authorized PDF should return an IPC response");
        let body = IpcResponse::body(response).expect("IPC response body should resolve");

        match body {
            InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, expected),
            InvokeResponseBody::Json(_) => panic!("PDF bytes must not be encoded as JSON"),
        }
    }

    #[test]
    fn test_read_pdf_bytes_rejects_unsupported_extension() {
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/readme.txt");
        let document_intake = DocumentIntake::default();
        authorize_dialog_selection(&document_intake, [fixture.clone()]);

        let result = read_pdf_bytes(fixture.to_string_lossy().to_string(), &document_intake);

        assert!(result.is_err(), "read_pdf_bytes should reject .txt files");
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
    fn test_read_pdf_bytes_errors_for_missing_file() {
        let missing = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/does_not_exist.pdf");
        let document_intake = DocumentIntake::default();

        let result = read_pdf_bytes(missing.to_string_lossy().to_string(), &document_intake);

        assert!(
            result.is_err(),
            "read_pdf_bytes should fail for missing files"
        );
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
        let error = read_pdf_bytes(fixture.to_string_lossy().to_string(), &document_intake)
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
        assert!(read_pdf_bytes(selected[0].clone(), &document_intake).is_ok());
        assert!(read_pdf_bytes(denied.to_string_lossy().to_string(), &document_intake).is_err());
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

        assert!(read_pdf_bytes(
            recent_document.to_string_lossy().to_string(),
            &document_intake
        )
        .is_ok());
        assert!(read_pdf_bytes(
            session_document.to_string_lossy().to_string(),
            &document_intake
        )
        .is_ok());
        assert!(read_pdf_bytes(
            added_after_startup.to_string_lossy().to_string(),
            &document_intake
        )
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
pub fn inspect_pdf_editing(request: tauri::ipc::Request<'_>) -> Result<Option<String>, String> {
    let (_, bytes) = crate::byte_command::parse::<serde::de::IgnoredAny>(&request)?;
    Ok(crate::pdf_save::editing_status(&bytes))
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
    document_intake.read(path.clone())?;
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
