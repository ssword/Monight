// Linux only: scrolls and zooms the real reader surface while the real converter helper
// recognizes scanned pages beside it, and prints what each condition cost. See
// docs/issue-214-light-conversion-verification.md.
//
//   cargo build --release --manifest-path src-tauri/Cargo.toml --bin monight-md-helper
//   node scripts/measure-conversion-smoothness.mjs <that helper> [webkit|chromium] [repeats]
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';

const [helperBuild, engine = 'webkit', repeats = '5'] = process.argv.slice(2);
if (!helperBuild) throw new Error('Name a release build of monight-md-helper');
const CONDITIONS = (process.env.CONDITIONS ?? 'none,normal,low').split(',');

// A release helper looks for the OCR files only where an installation keeps them.
const install = mkdtempSync(join(tmpdir(), 'monight-measure-'));
const helper = join(install, 'usr/bin/monight-md-helper');
mkdirSync(join(install, 'usr/bin'), { recursive: true });
mkdirSync(join(install, 'usr/lib/Monight'), { recursive: true });
copyFileSync(helperBuild, helper);
for (const folder of ['ocr-native', 'ocr-runtime']) {
  symlinkSync(resolve('src-tauri', folder), join(install, 'usr/lib/Monight', folder));
}

const scan = readFileSync('src-tauri/tests/fixtures/ocr/scanned-statement.pdf');
// Recognizes the scan's three pages over and over, as the app starts an automatic or a
// reader's run, until stopped.
function recognizeContinuously(background, cores) {
  let child;
  let stopped = false;
  const done = { pages: 0 };
  const start = () => {
    const command = cores ? ['/usr/bin/taskset', '-c', cores, helper] : [helper];
    child = spawn(command[0], command.slice(1), {
      env: { RAYON_NUM_THREADS: '2', MALLOC_ARENA_MAX: '2' },
      cwd: install,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin.on('error', () => undefined);
    let rest = '';
    child.stdout.on('data', (data) => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      done.pages += lines.filter((line) => line.startsWith('{"type":"page"')).length;
    });
    child.on('exit', (code) => {
      if (stopped) return;
      if (code !== 0) throw new Error(`the helper exited with ${code}`);
      start();
    });
    child.stdin.write(
      `${JSON.stringify({
        version: 1,
        mode: 'recognizeAll',
        pages: null,
        limits: { memoryBytes: 2560 * 1024 * 1024, cpuSeconds: 3600, wallSeconds: 300 },
        pdfLength: scan.length,
        background,
      })}\n`,
    );
    child.stdin.end(scan);
  };
  start();
  return {
    done,
    priority: () =>
      Number(readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1].split(' ')[16]),
    stop: () =>
      new Promise((finished) => {
        stopped = true;
        child.once('exit', finished);
        child.kill('SIGKILL');
      }),
  };
}

// Pages of real text, so that rendering them costs something.
function textPdf(pageCount) {
  const line = 'The quick brown fox jumps over the lazy dog; 0123456789 and back again.';
  const content = Array.from(
    { length: 58 },
    (_, i) => `BT /F1 10 Tf 40 ${750 - i * 12.5} Td (${line} ${line.slice(0, 30)}) Tj ET`,
  ).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, i) => `${i + 5} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ...Array.from(
      { length: pageCount },
      () =>
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>',
    ),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

const port = 4179;
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ['./node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', `${port}`, '--strictPort'],
  { stdio: 'ignore' },
);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const median = (values) => percentile(values, 50);

async function measure(page) {
  // Time from an action until the last new page image it brings has loaded.
  const rendered = (action) =>
    page.evaluate(async (action) => {
      const container = document.querySelector(
        '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
      );
      const images = () =>
        [...container.shadowRoot.querySelectorAll('img[src^="blob:"]')]
          .filter((image) => image.complete && image.naturalWidth > 0)
          .map((image) => image.src);
      const seen = new Set(images());
      const started = performance.now();
      let last = 0;
      if (action.zoom) await window.navigationSmoke.reader.dispatch({ type: action.zoom });
      else {
        const registry = await container.registry;
        registry.getPlugin('scroll').provides().scrollToPage({ pageNumber: action.page });
      }
      while (performance.now() - started < 15_000) {
        await new Promise((frame) => requestAnimationFrame(frame));
        for (const source of images()) {
          if (!seen.has(source)) {
            seen.add(source);
            last = performance.now() - started;
          }
        }
        if (last && performance.now() - started - last > 500) return last;
      }
      return last || 15_000;
    }, action);

  const jumps = [];
  for (const target of [12, 24, 6, 1]) jumps.push(await rendered({ page: target }));
  const zooms = [];
  for (const zoom of ['zoomIn', 'zoomIn', 'zoomOut', 'zoomOut']) {
    zooms.push(await rendered({ zoom }));
  }
  // Frame intervals while the wheel turns without pause, down and back.
  await page.evaluate(() => {
    window.frames214 = [];
    let previous = performance.now();
    const frame = (now) => {
      window.frames214?.push(now - previous);
      previous = now;
      if (window.frames214) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.mouse.move(700, 450);
  for (const delta of [120, -120]) {
    for (let step = 0; step < 60; step += 1) {
      await page.mouse.wheel(0, delta);
      await sleep(30);
    }
  }
  const frames = await page.evaluate(() => {
    const recorded = window.frames214;
    window.frames214 = null;
    return recorded;
  });
  return {
    frameP50: percentile(frames, 50),
    frameP95: percentile(frames, 95),
    frameP99: percentile(frames, 99),
    slowFrames: (100 * frames.filter((ms) => ms > 33.4).length) / frames.length,
    jump: median(jumps),
    zoom: median(zooms),
  };
}

let browser;
let ocr;
try {
  for (let attempt = 0; ; attempt += 1) {
    if ((await fetch(origin).catch(() => null))?.ok) break;
    if (attempt > 80) throw new Error('No smoke server');
    await sleep(100);
  }
  browser = await { chromium, webkit }[engine].launch({ headless: true });
  const results = Object.fromEntries(CONDITIONS.map((condition) => [condition, []]));
  for (let repeat = 0; repeat < Number(repeats); repeat += 1) {
    // Rotated, so that no condition always runs first or last.
    const order = CONDITIONS.map((_, i) => CONDITIONS[(i + repeat) % CONDITIONS.length]);
    for (const condition of order) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${origin}/smoke/embedpdf-navigation-smoke.html`);
      await page.waitForFunction(() => document.body.dataset.status === 'ready');
      await page.evaluate(async (pdf) => {
        await window.navigationSmoke.workspace.intakeRuntime.open({
          document: { canonicalPath: '/docs/long.pdf', title: 'Measured' },
          bytes: new TextEncoder().encode(pdf),
          activate: true,
        });
      }, textPdf(30));
      await sleep(1500);
      // "low@0" is a low priority run held to the first core.
      const [priority, cores] = condition.split('@');
      if (priority !== 'none') {
        ocr = recognizeContinuously(priority === 'low', cores);
        await sleep(5000);
      }
      const began = { at: performance.now(), pages: ocr?.done.pages };
      const result = await measure(page);
      result.seconds = (performance.now() - began.at) / 1000;
      if (ocr) {
        result.pagesPerMinute = ((ocr.done.pages - began.pages) * 60) / result.seconds;
        result.nice = ocr.priority();
        await ocr.stop();
        ocr = null;
      }
      results[condition].push(result);
      console.log(
        repeat + 1,
        condition,
        JSON.stringify(result, (_, v) => v?.toFixed?.(1) ?? v),
      );
      await page.close();
    }
  }
  console.log(`\n${engine}: median (lowest to highest) of ${repeats} runs`);
  for (const [condition, runs] of Object.entries(results)) {
    const row = Object.keys(runs[0])
      .filter((key) => key !== 'nice')
      .map((key) => {
        const values = runs.map((run) => run[key]);
        const f = (v) => v.toFixed(key === 'slowFrames' ? 2 : 0);
        return `${key} ${f(median(values))} (${f(Math.min(...values))}-${f(Math.max(...values))})`;
      });
    console.log(condition.padEnd(7), row.join(', '));
  }
} finally {
  await ocr?.stop();
  await browser?.close();
  server.kill('SIGTERM');
  rmSync(install, { recursive: true, force: true });
}
