// Fetches the files text recognition needs: PDFium, ONNX Runtime and the three PP-OCRv6 Small model files.
// They are too large for git. Every download is pinned by URL, size and SHA-256, and checked before use.
//
//   node scripts/fetch-ocr-runtime.mjs            fetch what is missing for this machine
//   node scripts/fetch-ocr-runtime.mjs --check    only verify; exit 1 if anything is missing or changed
//   node scripts/fetch-ocr-runtime.mjs --platform linux-x64   fetch for another supported platform
//
// Output (all git-ignored; the folders hold only a README in git):
//   src-tauri/ocr-native/   PDFium and ONNX Runtime libraries
//   src-tauri/ocr-runtime/  models/ and licenses/
// Downloads are kept in .ocr-runtime-cache/ so CI can cache them. Monight itself never downloads anything:
// this script is the only place that reaches the network, and only when a developer or a build runs it.
//
// Pins were produced from the downloads themselves on 2026-12-29 (see docs/ocr-runtime.md).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const nativeDirectory = join(root, 'src-tauri', 'ocr-native');
const runtimeDirectory = join(root, 'src-tauri', 'ocr-runtime');
const cacheDirectory = join(root, '.ocr-runtime-cache');

const PDFIUM = 'https://github.com/firecrawl/pdfium-rs/releases/download/native-v7988';
const PYPI = 'https://files.pythonhosted.org/packages';
const MODELS = 'https://github.com/GreatV/oar-ocr/releases/download/v0.7.0';

const platforms = {
  'linux-x64': {
    pdfium: {
      url: `${PDFIUM}/firecrawl-pdfium-linux-x64.tgz`,
      size: 3676776,
      sha256: '6248189e07bbc33cdeb31976c539a88614307c8a19f3276dbd018efbe5b4a2a2',
      library: 'lib/libpdfium.so',
    },
    onnx: {
      url: `${PYPI}/26/81/24dd9b31b0fb912ee19ca53ac1c9764bfd79d58a2ccef564eb693be831a5/onnxruntime-1.27.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl`,
      size: 18658316,
      sha256: '7c65a7438632d55dfbc8a02ee60bd6cf7dd9d1ba05a43d4b851452f32338e194',
      libraries: [
        'onnxruntime/capi/libonnxruntime.so.1.27.0',
        'onnxruntime/capi/libonnxruntime_providers_shared.so',
      ],
    },
  },
  'darwin-arm64': {
    pdfium: {
      url: `${PDFIUM}/firecrawl-pdfium-mac-arm64.tgz`,
      size: 3460583,
      sha256: '4168356c2e62ad5e79553e2e9162f5c99949759d90cb83876a50311f0c32b9b3',
      library: 'lib/libpdfium.dylib',
    },
    onnx: {
      url: `${PYPI}/c3/b7/dd3a524ed93a820dff1af902d0412957ab12499953333e9daa01af5bc480/onnxruntime-1.27.0-cp312-cp312-macosx_14_0_arm64.whl`,
      size: 18433506,
      sha256: 'a14c2ce45312def86b77aea651f46565e45960cf5f0721bfdff449165086ab76',
      libraries: ['onnxruntime/capi/libonnxruntime.1.27.0.dylib'],
    },
  },
  'win32-x64': {
    pdfium: {
      url: `${PDFIUM}/firecrawl-pdfium-win-x64.tgz`,
      size: 3764191,
      sha256: '6f398552d8021a89078f64466557251a204999177287b876be49877eb8750d50',
      library: 'bin/pdfium.dll',
    },
    onnx: {
      url: `${PYPI}/4f/88/8ec9db1a4d126bb8b758992beb40d1249df171917d75f44a327eb5f20dda/onnxruntime-1.27.0-cp312-cp312-win_amd64.whl`,
      size: 13358769,
      sha256: '20c321cf187ba496e648acf6b4cf90b4d398b0d17c2a77fdaeba365b908cc1c1',
      libraries: [
        'onnxruntime/capi/onnxruntime.dll',
        'onnxruntime/capi/onnxruntime_providers_shared.dll',
      ],
    },
  },
};

const models = [
  {
    name: 'pp-ocrv6_small_det.onnx',
    size: 9880512,
    sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
  },
  {
    name: 'pp-ocrv6_small_rec.onnx',
    size: 21159378,
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
  },
  {
    name: 'ppocrv6_dict.txt',
    size: 74947,
    sha256: 'b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d',
  },
].map((model) => ({ ...model, url: `${MODELS}/${model.name}` }));

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const platformFlag = args.indexOf('--platform');
const platform = platformFlag >= 0 ? args[platformFlag + 1] : `${process.platform}-${process.arch}`;
const pins = platforms[platform];
if (!pins) {
  console.error(
    `Text recognition files are available for ${Object.keys(platforms).join(', ')}; this machine is ${platform}.`,
  );
  process.exit(2);
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const baseName = (path) => path.split('/').pop();

// What the fetch leaves behind, with the size of each file, so a later run can tell it is complete.
const outputs = [
  ...[pins.pdfium.library, ...pins.onnx.libraries].map((path) => ({
    path: join(nativeDirectory, baseName(path)),
  })),
  ...models.map((model) => ({
    path: join(runtimeDirectory, 'models', model.name),
    size: model.size,
  })),
  { path: join(runtimeDirectory, 'licenses', 'onnxruntime', 'ThirdPartyNotices.txt') },
  { path: join(runtimeDirectory, 'licenses', 'pdfium', 'LICENSE') },
];
const pinId = sha256(JSON.stringify({ platform, pins, models }));
const markerPath = join(nativeDirectory, '.fetched.json');

function isComplete() {
  try {
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    if (marker.pinId !== pinId) return false;
  } catch {
    return false;
  }
  return outputs.every(
    ({ path, size }) =>
      existsSync(path) &&
      statSync(path).size > 0 &&
      (size === undefined || statSync(path).size === size),
  );
}

if (isComplete()) {
  console.log(`Text recognition files for ${platform} are in place.`);
  process.exit(0);
}
if (checkOnly) {
  console.error(
    `Text recognition files for ${platform} are missing or out of date. Run: npm run fetch:ocr-runtime`,
  );
  process.exit(1);
}

async function download(entry) {
  mkdirSync(cacheDirectory, { recursive: true });
  const file = join(cacheDirectory, `${entry.sha256}-${baseName(new URL(entry.url).pathname)}`);
  if (existsSync(file)) {
    const cached = readFileSync(file);
    if (cached.length === entry.size && sha256(cached) === entry.sha256) return cached;
    rmSync(file);
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(entry.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length !== entry.size)
        throw new Error(`expected ${entry.size} bytes, received ${data.length}`);
      if (sha256(data) !== entry.sha256) throw new Error('SHA-256 does not match the pinned value');
      writeFileSync(`${file}.part`, data);
      renameSync(`${file}.part`, file);
      return data;
    } catch (error) {
      lastError = error;
      console.error(`Download of ${entry.url} failed (attempt ${attempt}): ${error.message}`);
    }
  }
  throw new Error(`Could not fetch ${entry.url}: ${lastError.message}`);
}

/** Entries of a gzip-compressed tar archive: Map of path to contents. Regular files only. */
function readTarGz(buffer) {
  const tar = gunzipSync(buffer);
  const files = new Map();
  let longName = null;
  let paxPath = null;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (from, length) =>
      header.toString('utf8', from, from + length).replace(/\0.*$/s, '');
    const size = Number.parseInt(text(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(345, 155);
    let name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === 'x') {
      const match = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (match) paxPath = match[1];
    } else if (type === '0') {
      name = paxPath ?? longName ?? name;
      files.set(name.replace(/^\.\//, ''), Buffer.from(data));
      longName = null;
      paxPath = null;
    }
  }
  return files;
}

/** Entries of a zip archive (a wheel), read from its central directory: Map of path to contents. */
function readZip(buffer) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('not a zip archive');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressed);
    const data = method === 0 ? raw : inflateRawSync(raw);
    if (data.length !== size) throw new Error(`damaged zip entry ${name}`);
    files.set(name, data);
  }
  return files;
}

function place(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function need(files, name) {
  const data = files.get(name);
  if (!data) throw new Error(`${name} is missing from the downloaded archive`);
  return data;
}

console.log(`Fetching text recognition files for ${platform}...`);
const pdfium = readTarGz(await download(pins.pdfium));
place(join(nativeDirectory, baseName(pins.pdfium.library)), need(pdfium, pins.pdfium.library));
for (const [name, data] of pdfium) {
  if (
    name === 'LICENSE' ||
    name === 'PROVENANCE.json' ||
    name === 'VERSION' ||
    name.startsWith('licenses/')
  ) {
    place(join(runtimeDirectory, 'licenses', 'pdfium', name.replace(/^licenses\//, '')), data);
  }
}
const onnx = readZip(await download(pins.onnx));
for (const library of pins.onnx.libraries) {
  place(join(nativeDirectory, baseName(library)), need(onnx, library));
}
for (const name of ['onnxruntime/LICENSE', 'onnxruntime/ThirdPartyNotices.txt']) {
  place(join(runtimeDirectory, 'licenses', 'onnxruntime', baseName(name)), need(onnx, name));
}
for (const model of models) {
  place(join(runtimeDirectory, 'models', model.name), await download(model));
}

if (process.platform === 'darwin') {
  // An arm64 Mac refuses to load a library with no signature. Ad-hoc signing needs no identity; the
  // release build signs these again with the identity it uses for the app.
  for (const library of [pins.pdfium.library, ...pins.onnx.libraries]) {
    const path = join(nativeDirectory, baseName(library));
    chmodSync(path, 0o755);
    const signed = spawnSync('codesign', ['--force', '--sign', '-', '--timestamp=none', path], {
      stdio: 'inherit',
    });
    if (signed.status !== 0) throw new Error(`codesign failed for ${path}`);
  }
} else if (process.platform !== 'win32') {
  for (const library of [pins.pdfium.library, ...pins.onnx.libraries])
    chmodSync(join(nativeDirectory, baseName(library)), 0o755);
}

writeFileSync(markerPath, JSON.stringify({ pinId, platform }));
if (!isComplete()) throw new Error('The fetched files are incomplete.');
console.log('Done.');
