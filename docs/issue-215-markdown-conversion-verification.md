# Issue 215 Markdown conversion in the packaged apps

Date: 2026-12-31

Revision: `d7afc51`. Installers:
[release candidate run 52888852993](https://github.com/ssword/Monight/actions/runs/52888852993),
artifacts `macos-d7afc51`, `windows-d7afc51` and `linux-d7afc51`. They are unsigned and expire on
2027-01-14.

## Manual checks

The maintainer worked through a written checklist with these installers and reported on
2026-12-31 that the checks passed. That report covers the checklist as a whole. No result per
check or per system was supplied, so the table lists what the checklist asked for, not separate
observations.

| Area | What the checklist asked for | Systems asked for |
| --- | --- | --- |
| OCR quality (#203) | Five real scanned pages through the engine alone, plus a modern invoice and modern Traditional Chinese | Apple Silicon macOS, Windows |
| Export, network off | Generated statement, layouts, turned pages, blank page and picture, doubtful page, unreadable page, mixed report | macOS, Windows, Linux |
| Real Documents | Text, scanned and mixed PDFs in English, Simplified Chinese and Traditional Chinese | macOS, Windows, Linux |
| Cancel, resume, reuse | Finished pages are kept; no new OCR after a highlight is saved; the OCR choice is remembered; reading stays smooth | macOS, Windows, Linux |
| Automatic conversion and Settings | Silent conversion, stored text totals, Clear Stored Text | macOS, Windows, Linux |
| Protected PDFs | A copy-restricted PDF is refused; a password is asked for again; a search of the app data folder finds no text from the password-protected PDF | macOS, Windows, Linux |
| Review fixes (#217, #221, #222) | A PDF is never replaced; OCR choices can be cleared; the Tools command follows the active Document | macOS, Windows, Linux |
| Laptop (#214) | Smooth reading during automatic OCR, low helper priority, waiting on battery and resuming, a request running on battery | a laptop |

### Not recorded

These were not supplied with the report:

- operating system versions, computer models, and which of the `.exe`/`.msi` or
  `.deb`/`.rpm`/AppImage installers was used;
- confidence and seconds for each real scan on macOS and Windows;
- seconds a page for automatic and requested OCR. The sixfold time allowance for automatic work
  is therefore still an estimate;
- whether the optional check, that a Mac older than macOS 14 refuses to open the app, was run.

The checklist did not include a screen reader.

## Automated checks

- [CI run 52888860013](https://github.com/ssword/Monight/actions/runs/52888860013) on `d7afc51`:
  all eight jobs passed on macOS, Windows and Linux. The macOS TypeScript job was cancelled once
  because no runner was available, and passed when rerun.
- `scripts/check-packaged-converter.mjs` recognized a scan with the converter taken from the
  `.deb`, AppImage, `.dmg` and `.msi`. It does not cover the `.rpm` or the NSIS `.exe`.

## Installer sizes

Measured from the artifacts above and the v0.8.1 release, in MB of 1,000,000 bytes.

| Installer | v0.8.1 | `d7afc51` | Difference |
| --- | --- | --- | --- |
| macOS `.dmg` | 52.4 (universal) | 68.6 (Apple Silicon only) | +16.3 |
| Windows `-setup.exe` | 24.2 | 59.7 | +35.4 |
| Windows `.msi` | 24.8 | 64.6 | +39.8 |
| Linux `.deb` | 25.0 | 67.8 | +42.8 |
| Linux `.rpm` | 25.0 | 67.8 | +42.8 |
| Linux AppImage | 100.8 | 141.5 | +40.7 |

The growth is the bundled OCR engine, its models and PDFium.

SHA-256, from each artifact's `manifest.txt`:

```text
37bd11d516b21c3cef46586bfa2580cf1f3dd2f178e41ede7fbfc570fab77b9e  Monight_0.8.1_aarch64.dmg
4fd0393986af7a948e809ba6007c29d107f34c6b910f92c8e202149b1aec3c2e  Monight_0.8.1_x64-setup.exe
d33a92242b1f95847fa6165160856676ef57da7777f1109a190790cfae989000  Monight_0.8.1_x64_en-US.msi
8ace59d55c100855de93ad54983c940af3b7679bf67390b5fc75e64760600455  Monight_0.8.1_amd64.deb
5d578eaca75f760ca06ae6756abd2a79bdf7de4206c1669158a73a1d5ce4ca1c  Monight-0.8.1-1.x86_64.rpm
cc08b161c93787281ac7059f973562164d1aee9fccae2b65e405cf1670c8da3c  Monight_0.8.1_amd64.AppImage
```
