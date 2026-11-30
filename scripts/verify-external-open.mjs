import assert from 'node:assert/strict';
import { pageImage, viewerState } from './embedpdf-reader-chrome.mjs';

async function checkOpeningZoom(browser, origin, { params, open, name, zoom, description }) {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    });
    const url = new URL('/smoke/embedpdf-chrome-smoke.html', origin);
    url.search = new URLSearchParams(params).toString();
    await page.goto(url.href);

    if (open) {
      await page.waitForFunction(
        () =>
          window.chromeSmoke?.invocations.filter(({ cmd }) => cmd === 'take_external_open_payloads')
            .length >= 2,
      );
      assert.equal(await page.locator('#splash-container').isVisible(), true);
      await open(page);
    }

    await pageImage(page).waitFor({ state: 'visible', timeout: 5_000 });
    const { openedPaths, actualSize } = await page.evaluate(() => ({
      openedPaths: window.chromeSmoke.invocations
        .filter(({ cmd }) => cmd === 'read_pdf_file')
        .map(({ args }) => args.path),
      actualSize: window.chromeSmoke.displayActualSizeZoom,
    }));
    assert.deepEqual(openedPaths, [`/smoke/${name}`]);
    assert.equal(await page.locator('#splash-container').isVisible(), false);
    assert.equal((await viewerState(page)).zoom, zoom ?? actualSize);
  } catch (error) {
    throw new Error(description, { cause: error });
  } finally {
    await page.close();
  }
}

export async function verifyExternalOpen(browser, origin) {
  const cases = [
    {
      description: 'Finder open at launch',
      params: { finderOpen: '/smoke/moon.pdf' },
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
  console.log('PDF opening uses Actual Size by default and preserves zoom on session restore');
}
