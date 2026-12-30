# OCR runtime files

Recognized Text (ADR 0007) needs PDFium, ONNX Runtime and the three PP-OCRv6 Small model files. They are too large for git, so
`scripts/fetch-ocr-runtime.mjs` (`npm run fetch:ocr-runtime`) downloads them, pinned by URL, size and SHA-256, for macOS arm64,
Windows x64 and Linux x64, into git-ignored folders:

- `src-tauri/ocr-native/`: the PDFium and ONNX Runtime libraries.
- `src-tauri/ocr-runtime/`: `models/` and `licenses/`.
- `.ocr-runtime-cache/`: the verified downloads, cached by CI.

Monight never downloads anything. `pdf-inspector` cannot be built without its downloader (its `ocr` feature includes it), so the
helper only ever calls `ModelStore::resolve`, which checks files and never fetches, and a test fails if the helper source names the
download functions. The helper finds the files only in the app's own resources, worked out from its own executable
(`src-tauri/src/ocr_runtime.rs`), never through PATH, the working directory or an inherited environment variable.

| Platform | Libraries | Models and licences |
| --- | --- | --- |
| Linux (deb, rpm, AppImage) | `usr/lib/Monight/ocr-native/` | `usr/lib/Monight/ocr-runtime/` |
| Windows (NSIS, MSI) | `ocr-native\` in the install folder | `ocr-runtime\` in the install folder |
| macOS | `Contents/Frameworks/` (bundler `frameworks`, signed with the app's identity) | `Contents/Resources/ocr-runtime/` |

Updating a pin: change the entries in the script, run it, and update `THIRD-PARTY-LICENSES.txt` and the model identity (a new model
set also needs `OCR_HANDLING` in the helper raised so stored pages are converted again).

On macOS the app is signed ad hoc with the hardened runtime. Such a signature has no team, so macOS would refuse to load PDFium and
ONNX Runtime; `src-tauri/Entitlements.plist` allows it by turning library validation off. Signing releases with a Developer ID would make
the entitlement unnecessary. `scripts/check-packaged-converter.mjs` runs the converter from inside each finished package in both packaging
workflows, and checks this entitlement separately, because a CI Mac may not enforce the rule.
