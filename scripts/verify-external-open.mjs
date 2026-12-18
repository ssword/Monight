import assert from 'node:assert/strict';
import { pageImage, viewerState } from './embedpdf-reader-chrome.mjs';

/**
 * Opens the smoke reader and counts, every animation frame from document start, the frames
 * that show the launch screen, the loading screen, the loading screen with its art loaded, and
 * the loading screen over a page background (the window is transparent around the art).
 */
async function launchReader(browser, origin, params) {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    const frames = {
      painted: 0,
      launchScreen: 0,
      loadingScreen: 0,
      loadingArt: 0,
      loadingBackdrop: 0,
    };
    window.surfaceFrames = frames;
    const record = () => {
      frames.painted += 1;
      if (document.getElementById('splash-container')?.checkVisibility()) frames.launchScreen += 1;
      if (document.getElementById('loading-container')?.checkVisibility()) {
        frames.loadingScreen += 1;
        const art = document.querySelector('#loading-container img');
        if (art?.checkVisibility() && art.complete && art.naturalWidth > 0) frames.loadingArt += 1;
        const painted = (element) =>
          getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)';
        const backdrops = [document.documentElement, document.body, document.getElementById('app')];
        backdrops.push(document.getElementById('loading-container'));
        if (backdrops.some((element) => element && painted(element))) frames.loadingBackdrop += 1;
      }
      requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });
  const url = new URL('/smoke/embedpdf-chrome-smoke.html', origin);
  url.search = new URLSearchParams(params).toString();
  await page.goto(url.href);
  return page;
}

const surfaceFrames = (page) => page.evaluate(() => ({ ...window.surfaceFrames }));

/** Waits for startup to take the external open requests, then for the launch screen. */
async function waitForLaunchScreen(page) {
  await page.waitForFunction(
    () =>
      window.chromeSmoke?.invocations.filter(({ cmd }) => cmd === 'take_external_open_payloads')
        .length >= 2,
  );
  await page.locator('#splash-container').waitFor({ state: 'visible', timeout: 5_000 });
}

async function checkOpeningZoom(browser, origin, { params, open, name, zoom, description }) {
  const page = await launchReader(browser, origin, params);
  try {
    if (open) {
      await waitForLaunchScreen(page);
      await open(page);
    }

    await pageImage(page).waitFor({ state: 'visible', timeout: 5_000 });
    const { openedPaths, actualSize } = await page.evaluate(() => ({
      openedPaths: window.chromeSmoke.invocations
        .filter(({ cmd }) => cmd === 'open_pdf_source')
        .map(({ args }) => args.path),
      actualSize: window.chromeSmoke.displayActualSizeZoom,
    }));
    assert.deepEqual(openedPaths, [`/smoke/${name}`]);
    assert.equal(await page.locator('#splash-container').isVisible(), false);
    assert.equal(await page.locator('#loading-container').isVisible(), false);
    assert.equal((await viewerState(page)).zoom, zoom ?? actualSize);
    const frames = await surfaceFrames(page);
    assert.ok(frames.painted > 0, 'No animation frames were recorded');
    if (open) {
      assert.equal(frames.loadingScreen, 0, 'The loading screen showed for an open after launch');
    } else {
      assert.equal(frames.launchScreen, 0, 'The launch screen showed while opening at launch');
      assert.ok(
        frames.loadingScreen > 0,
        'The loading screen never showed while opening at launch',
      );
      assert.ok(frames.loadingArt > 0, 'The loading screen never showed its art');
      assert.equal(frames.loadingBackdrop, 0, 'The loading screen painted a background');
      assert.notEqual(
        await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
        'rgba(0, 0, 0, 0)',
        'The reader has no background',
      );
    }
  } catch (error) {
    throw new Error(description, { cause: error });
  } finally {
    await page.close();
  }
}

async function checkLaunchScreen(browser, origin, { params, description }) {
  const page = await launchReader(browser, origin, params);
  try {
    await waitForLaunchScreen(page);
    assert.equal(await page.locator('#viewer-container').isVisible(), false);
    assert.equal((await surfaceFrames(page)).loadingScreen, 0, 'The loading screen showed');
  } catch (error) {
    throw new Error(description, { cause: error });
  } finally {
    await page.close();
  }
}

export async function verifyExternalOpen(browser, origin) {
  const launches = [
    { description: 'Plain launch with session restore off', params: { restoreSession: 'off' } },
    { description: 'Plain launch with no saved Reading Session', params: {} },
  ];
  for (const scenario of launches) await checkLaunchScreen(browser, origin, scenario);
  console.log(
    'A launch with no Document to open shows the launch screen and never the loading screen',
  );

  const cases = [
    {
      description: 'Finder open at launch',
      params: { finderOpen: '/smoke/moon.pdf' },
      name: 'moon.pdf',
    },
    {
      description: 'Finder open at launch with session restore off',
      params: { finderOpen: '/smoke/moon.pdf', restoreSession: 'off' },
      name: 'moon.pdf',
    },
    {
      description: 'Finder open while running with session restore off',
      params: { restoreSession: 'off' },
      open: (page) => page.evaluate(() => window.chromeSmoke.openFromFinder('/smoke/moon.pdf')),
      name: 'moon.pdf',
    },
    {
      description: 'Splash-screen drop with session restore off',
      params: { restoreSession: 'off' },
      open: (page) => page.evaluate(() => window.chromeSmoke.dropPdf('/smoke/sun.pdf')),
      name: 'sun.pdf',
    },
    {
      description: 'Open dialog with session restore off',
      params: { restoreSession: 'off' },
      async open(page) {
        await page.evaluate(() => window.chromeSmoke.chooseFiles(['/smoke/moon.pdf']));
        await page.locator('#splash-open-btn').click();
      },
      name: 'moon.pdf',
    },
    {
      description: 'Recent Documents with session restore off',
      params: { restoreSession: 'off' },
      open: (page) => page.getByRole('button', { name: 'sun.pdf' }).click(),
      name: 'sun.pdf',
    },
    {
      description: 'Restored PDF with saved zoom',
      params: { restoreSession: 'savedZoom' },
      name: 'moon.pdf',
      zoom: 0.8,
    },
    {
      description: 'Restored PDF without saved zoom',
      params: { restoreSession: 'noZoom' },
      name: 'moon.pdf',
    },
  ];

  for (const scenario of cases) await checkOpeningZoom(browser, origin, scenario);
  console.log(
    'PDF opening uses Actual Size by default and preserves zoom on session restore, and a launch with a PDF shows the loading screen with its art, never the launch screen',
  );
}
