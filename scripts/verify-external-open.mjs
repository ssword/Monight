import assert from 'node:assert/strict';
import { pageImage, viewerState } from './embedpdf-reader-chrome.mjs';

export async function verifyExternalOpen(browser, origin) {
  for (const timing of ['launch', 'already running']) {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      });
      const url = new URL('/smoke/embedpdf-chrome-smoke.html', origin);
      if (timing === 'launch') url.searchParams.set('finderOpen', '/smoke/moon.pdf');
      await page.goto(url.href);
      if (timing === 'already running') {
        await page.waitForFunction(
          () =>
            window.chromeSmoke?.invocations.filter(
              ({ cmd }) => cmd === 'take_external_open_payloads',
            ).length >= 2,
        );
        await page.evaluate(() => window.chromeSmoke.openFromFinder('/smoke/moon.pdf'));
      }
      await pageImage(page).waitFor({ state: 'visible', timeout: 5_000 });
      const actualSize = await page.evaluate(() => window.chromeSmoke.displayActualSizeZoom);
      assert.equal((await viewerState(page)).zoom, actualSize, `Finder open at ${timing}`);
    } finally {
      await page.close();
    }
  }

  const page = await browser.newPage();
  try {
    await page.goto(new URL('/smoke/embedpdf-chrome-smoke.html?restoreSession=off', origin).href);
    await page.waitForFunction(
      () =>
        window.chromeSmoke?.invocations.filter(({ cmd }) => cmd === 'take_external_open_payloads')
          .length >= 2,
    );
    assert.equal(await page.locator('#splash-container').isVisible(), true);
    await page.evaluate(() => window.chromeSmoke.dropPdf('/smoke/sun.pdf'));
    await pageImage(page).waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await page.locator('#file-name').textContent(), 'sun.pdf');
    assert.equal(await page.locator('#splash-container').isVisible(), false);
  } finally {
    await page.close();
  }
}
