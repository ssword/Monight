//! Where the OCR runtime files are, and nothing else.
//!
//! PDFium, ONNX Runtime and the PP-OCRv6 Small models ship inside the installer. They are
//! looked for in the app's own resource folders only, worked out from the helper's own
//! executable: never through PATH, the working directory or an inherited environment
//! variable. Shared by path with the helper, so it uses `std` only.

use std::path::{Path, PathBuf};

/// The folder name the installers use for resources (`productName` in `tauri.conf.json`;
/// a test keeps the two in step).
pub const PRODUCT_NAME: &str = "Monight";

/// The command that fetches the files into a development checkout.
pub const FETCH_COMMAND: &str = "npm run fetch:ocr-runtime";

#[cfg(target_os = "windows")]
pub const PDFIUM_FILE: &str = "pdfium.dll";
#[cfg(target_os = "windows")]
pub const ONNX_FILE: &str = "onnxruntime.dll";
#[cfg(target_os = "macos")]
pub const PDFIUM_FILE: &str = "libpdfium.dylib";
#[cfg(target_os = "macos")]
pub const ONNX_FILE: &str = "libonnxruntime.1.27.0.dylib";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const PDFIUM_FILE: &str = "libpdfium.so";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const ONNX_FILE: &str = "libonnxruntime.so.1.27.0";

/// The model files, named as `pdf-inspector`'s manifest expects. It checks size and SHA-256.
pub const MODEL_FILES: [&str; 3] = [
    "pp-ocrv6_small_det.onnx",
    "pp-ocrv6_small_rec.onnx",
    "ppocrv6_dict.txt",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeFiles {
    pub pdfium: PathBuf,
    pub onnx: PathBuf,
    pub models: PathBuf,
}

/// One place the files may be: the libraries' folder and the models' folder.
#[derive(Clone, Debug)]
struct Layout {
    native: PathBuf,
    models: PathBuf,
}

impl Layout {
    fn under(base: &Path) -> Self {
        Self {
            native: base.join("ocr-native"),
            models: base.join("ocr-runtime").join("models"),
        }
    }

    fn files(&self) -> RuntimeFiles {
        RuntimeFiles {
            pdfium: self.native.join(PDFIUM_FILE),
            onnx: self.native.join(ONNX_FILE),
            models: self.models.clone(),
        }
    }

    fn missing(&self) -> Vec<String> {
        let files = self.files();
        let mut missing = Vec::new();
        for path in [&files.pdfium, &files.onnx] {
            if !path.is_file() {
                missing.push(path.display().to_string());
            }
        }
        for name in MODEL_FILES {
            let path = files.models.join(name);
            if !path.is_file() {
                missing.push(path.display().to_string());
            }
        }
        missing
    }
}

/// The folders an installed app holds the files in, relative to the executable that sits
/// beside the app's own (`Contents/MacOS`, `usr/bin`, or the install folder).
fn installed_layout(exe: &Path) -> Option<Layout> {
    let exe_dir = exe.parent()?;
    if cfg!(target_os = "macos") {
        // Libraries go to Contents/Frameworks, where the bundler signs them; models to Resources.
        let contents = exe_dir.parent()?;
        Some(Layout {
            native: contents.join("Frameworks"),
            models: contents
                .join("Resources")
                .join("ocr-runtime")
                .join("models"),
        })
    } else if cfg!(target_os = "windows") {
        Some(Layout::under(exe_dir))
    } else {
        // deb, rpm and AppImage keep resources in usr/lib/<product name>.
        Some(Layout::under(
            &exe_dir.parent()?.join("lib").join(PRODUCT_NAME),
        ))
    }
}

/// Finds the files for the helper at `exe`. Development builds also look in this checkout's
/// own folders, fixed when the helper was compiled; a release build has no such path.
pub fn locate(exe: &Path) -> Result<RuntimeFiles, String> {
    #[cfg(debug_assertions)]
    let checkout = Some(Layout::under(Path::new(env!("CARGO_MANIFEST_DIR"))));
    #[cfg(not(debug_assertions))]
    let checkout = None;
    find(exe, checkout)
}

/// Only the installed layout: what an installation without the files looks like.
pub fn locate_installed(exe: &Path) -> Result<RuntimeFiles, String> {
    find(exe, None)
}

fn find(exe: &Path, checkout: Option<Layout>) -> Result<RuntimeFiles, String> {
    let layouts: Vec<Layout> = installed_layout(exe).into_iter().chain(checkout).collect();
    let mut first_missing = None;
    for layout in &layouts {
        let missing = layout.missing();
        if missing.is_empty() {
            return Ok(layout.files());
        }
        first_missing.get_or_insert(missing);
    }
    Err(unavailable_message(&first_missing.unwrap_or_default()))
}

/// The error a reader or developer sees when the files are not there.
pub fn unavailable_message(missing: &[String]) -> String {
    let names = missing
        .iter()
        .filter_map(|path| Path::new(path).file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(", ");
    let remedy = if cfg!(debug_assertions) {
        format!("run `{FETCH_COMMAND}` to fetch them")
    } else {
        "reinstall Monight".to_string()
    };
    format!("the text recognition files are missing ({names}); {remedy}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn install(base: &Path) {
        let layout = Layout::under(base);
        std::fs::create_dir_all(&layout.native).unwrap();
        std::fs::create_dir_all(&layout.models).unwrap();
        let files = layout.files();
        std::fs::write(&files.pdfium, b"x").unwrap();
        std::fs::write(&files.onnx, b"x").unwrap();
        for name in MODEL_FILES {
            std::fs::write(files.models.join(name), b"x").unwrap();
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_installed_app_keeps_the_files_in_its_lib_folder_beside_bin() {
        let root = tempfile::tempdir().unwrap();
        install(&root.path().join("usr/lib").join(PRODUCT_NAME));
        let found = locate_installed(&root.path().join("usr/bin/monight-md-helper")).unwrap();
        assert!(found
            .pdfium
            .starts_with(root.path().join("usr/lib/Monight/ocr-native")));
        assert!(found.models.ends_with("ocr-runtime/models"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn an_installed_app_keeps_the_files_beside_its_executable() {
        let root = tempfile::tempdir().unwrap();
        install(root.path());
        let found = locate_installed(&root.path().join("monight-md-helper.exe")).unwrap();
        assert!(found.pdfium.starts_with(root.path().join("ocr-native")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_installed_app_keeps_libraries_in_frameworks_and_models_in_resources() {
        let root = tempfile::tempdir().unwrap();
        let contents = root.path().join("Monight.app/Contents");
        std::fs::create_dir_all(contents.join("Frameworks")).unwrap();
        std::fs::write(contents.join("Frameworks").join(PDFIUM_FILE), b"x").unwrap();
        std::fs::write(contents.join("Frameworks").join(ONNX_FILE), b"x").unwrap();
        let models = contents.join("Resources/ocr-runtime/models");
        std::fs::create_dir_all(&models).unwrap();
        for name in MODEL_FILES {
            std::fs::write(models.join(name), b"x").unwrap();
        }
        let found = locate_installed(&contents.join("MacOS/monight-md-helper")).unwrap();
        assert!(found.pdfium.starts_with(contents.join("Frameworks")));
        assert_eq!(found.models, models);
    }

    #[test]
    fn missing_files_are_named_and_say_how_to_get_them() {
        let nowhere = tempfile::tempdir().unwrap();
        let error = locate_installed(&nowhere.path().join("bin/monight-md-helper")).unwrap_err();
        assert!(
            error.contains(PDFIUM_FILE) && error.contains(MODEL_FILES[0]),
            "{error}"
        );
        #[cfg(debug_assertions)]
        assert!(error.contains(FETCH_COMMAND), "{error}");
    }
}
