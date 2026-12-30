// Runs the Markdown converter from inside each finished package on a scanned page.
//
//   node scripts/check-packaged-converter.mjs macos|windows|linux [bundle folder]
//
// The Rust tests run an unpackaged, unsigned helper. Only this shows that the packaged one starts, finds
// its libraries and models, and is allowed to load them: macOS decides that from how the app was signed.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import process from 'node:process';

const [platform, bundleFolder] = process.argv.slice(2);
const projectRoot = resolve(import.meta.dirname, '..');
const target = platform === 'macos' ? 'aarch64-apple-darwin' : '';
const bundles = resolve(
  bundleFolder ?? join(projectRoot, 'src-tauri', 'target', target, 'release', 'bundle'),
);
const fixture = join(projectRoot, 'src-tauri/tests/fixtures/ocr/scanned-statement.pdf');
const expected = ['Harbour Account Statement', '19,275.36'];

/** How to lay out each kind of package in a folder without installing it. */
const unpack = {
  linux: {
    '.deb': (bundle, folder) => execFileSync('dpkg-deb', ['-x', bundle, folder]),
    '.AppImage': (bundle, folder) => {
      chmodSync(bundle, 0o755);
      execFileSync(bundle, ['--appimage-extract'], { cwd: folder, stdio: 'ignore' });
    },
  },
  macos: {
    // The disk image is what readers get, and the only package a release leaves behind.
    '.dmg': (bundle, folder) => {
      const volume = join(folder, 'volume');
      execFileSync('hdiutil', [
        ...['attach', bundle, '-nobrowse', '-readonly', '-noautoopen'],
        ...['-mountpoint', volume],
      ]);
      try {
        // ditto keeps the signatures as they are.
        execFileSync('ditto', [join(volume, 'Monight.app'), join(folder, 'Monight.app')]);
      } finally {
        execFileSync('hdiutil', ['detach', volume, '-force']);
      }
    },
  },
  windows: {
    '.msi': (bundle, folder) =>
      execFileSync('msiexec', ['/a', bundle, '/qn', `TARGETDIR=${folder}`]),
  },
}[platform];
if (!unpack) throw new Error(`Expected macos, windows or linux; received ${platform ?? 'none'}`);

function find(root, matches) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (matches(entry.name)) return path;
    const inside = entry.isDirectory() && find(path, matches);
    if (inside) return inside;
  }
  return null;
}

/**
 * A signature with no team, like Monight's, may load only Apple's own libraries unless it carries this
 * entitlement. A Mac with System Integrity Protection off (some CI machines) may not enforce that, so
 * recognizing a page there does not prove it works for readers: look at the signature itself.
 */
function mayLoadLibraries(helper) {
  const status = spawnSync('csrutil', ['status'], { encoding: 'utf8' });
  console.log(status.stdout?.trim() || 'System Integrity Protection status: unknown');
  const signature = spawnSync('codesign', ['-d', '--entitlements', '-', '--xml', helper], {
    encoding: 'utf8',
  });
  if (!signature.stdout?.includes('com.apple.security.cs.disable-library-validation')) {
    throw new Error(
      `The packaged converter is not signed to load its libraries.\n${signature.stdout}\n${signature.stderr}`,
    );
  }
}

function recognize(helper) {
  const pdf = readFileSync(fixture);
  const request = {
    version: 1,
    mode: 'auto',
    pages: [1],
    limits: { memoryBytes: 2560 * 1024 * 1024, cpuSeconds: 600, wallSeconds: 120 },
    pdfLength: pdf.length,
  };
  const run = spawnSync(helper, {
    input: Buffer.concat([Buffer.from(`${JSON.stringify(request)}\n`), pdf]),
    env: { RAYON_NUM_THREADS: '2' },
    timeout: 120_000,
  });
  const output = run.stdout?.toString('utf8') ?? '';
  const events = output
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const page = events.find((event) => event.type === 'page');
  if (
    page?.source === 'recognizedText' &&
    expected.every((text) => page.markdown.includes(text)) &&
    events.at(-1)?.type === 'done'
  ) {
    return;
  }
  throw new Error(
    `The packaged converter did not recognize the page (exit ${run.status}, signal ${run.signal}, ${run.error ?? 'no spawn error'}).\n${output}\n${run.stderr ?? ''}`,
  );
}

for (const [extension, layOut] of Object.entries(unpack)) {
  const bundle = find(bundles, (name) => name.endsWith(extension));
  if (!bundle) throw new Error(`No ${extension} package under ${bundles}`);
  const folder = mkdtempSync(join(tmpdir(), 'monight-package-'));
  try {
    layOut(bundle, folder);
    const helper = find(folder, (name) => /^monight-md-helper(\.exe)?$/.test(name));
    if (!helper) throw new Error(`${basename(bundle)} holds no monight-md-helper`);
    if (platform === 'macos') mayLoadLibraries(helper);
    recognize(helper);
    console.log(`${basename(bundle)}: the packaged converter recognizes a scanned page.`);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}
