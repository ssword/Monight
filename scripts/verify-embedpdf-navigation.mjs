import assert from 'node:assert/strict';
import {
  assertCleanRun,
  assertNoReadyMadeInterface,
  menuItem,
  openDocuments,
  openReaderChrome,
  pageStatus,
  runMenuCommand,
  until,
} from './embedpdf-reader-chrome.mjs';

const HIT = 'rgb(255, 255, 0)';
const ACTIVE_HIT = 'rgb(255, 191, 0)';

/** Each search-highlight box on the pages, in document order, with its on-screen rect. */
const searchHighlightBoxes = (page) =>
  page.evaluate(() => {
    const boxes = [];
    const visit = (root) => {
      for (const element of root.querySelectorAll('*')) {
        const style = element.style;
        if (
          style?.position === 'absolute' &&
          style.mixBlendMode === 'multiply' &&
          style.backgroundColor
        ) {
          const { x, y, width, height } = element.getBoundingClientRect();
          boxes.push({ colour: style.backgroundColor, rect: { x, y, width, height } });
        }
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(document);
    return boxes;
  });

/** The background colour of each search-highlight box on the pages, in document order. */
const searchHighlightColours = async (page) =>
  (await searchHighlightBoxes(page)).map((box) => box.colour);

/** The mean and brightest on-screen colour inside `clip`, read back from a screenshot. */
async function screenColours(page, clip) {
  const png = (await page.screenshot({ clip })).toString('base64');
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const sum = [0, 0, 0];
    let brightest = [0, 0, 0];
    for (let index = 0; index < pixels.length; index += 4) {
      const pixel = [pixels[index], pixels[index + 1], pixels[index + 2]];
      pixel.forEach((channel, channelIndex) => {
        sum[channelIndex] += channel;
      });
      if (pixel[0] + pixel[1] + pixel[2] > brightest[0] + brightest[1] + brightest[2]) {
        brightest = pixel;
      }
    }
    return { mean: sum.map((total) => total / (pixels.length / 4)), brightest };
  }, png);
}

const assertNearColour = (actual, expected, message) =>
  assert.ok(
    actual.every((channel, index) => Math.abs(channel - expected[index]) <= 3),
    `${message}: ${actual.map(Math.round).join(',')} is not ${expected.join(',')}`,
  );

/**
 * In Slate, search hits must show as gold boxes while the page keeps its look.
 * Hits drawn under the reading filter measure a mean R - B of about -15;
 * gold boxes measure about +90.
 */
async function assertVisibleSearchHits(page, pageImage) {
  const boxes = await searchHighlightBoxes(page);
  const active = boxes.find((box) => box.colour === ACTIVE_HIT);
  const other = boxes.find((box) => box.colour === HIT);
  assert.ok(active && other, `Expected an active and another hit: ${JSON.stringify(boxes)}`);
  for (const [name, box] of [
    ['active', active],
    ['other', other],
  ]) {
    const { mean } = await screenColours(page, box.rect);
    assert.ok(
      mean[0] - mean[2] >= 60,
      `The ${name} search hit must look gold on a Slate page: mean ${mean.map(Math.round)}`,
    );
  }
  const blank = await screenColours(page, {
    x: pageImage.x + 300,
    y: pageImage.y + 500,
    width: 250,
    height: 250,
  });
  assertNearColour(blank.mean, [30, 32, 37], 'A hit-free Slate page area must keep its colour');
  const text = await screenColours(page, {
    x: other.rect.x + other.rect.width + 2,
    y: other.rect.y - 4,
    width: 200,
    height: other.rect.height + 8,
  });
  assertNearColour(text.brightest, [252, 252, 255], 'Slate page text must keep its colour');
}

/** The highlight colours once `settled` accepts them, or the last ones seen after 5 s. */
async function settledSearchHighlights(page, settled) {
  let colours = [];
  await until(
    async () => {
      colours = await searchHighlightColours(page);
      return settled(colours);
    },
    'Search highlights did not settle',
    5_000,
  ).catch(() => undefined);
  return colours;
}

const equalColours = (expected) => (colours) =>
  JSON.stringify(colours) === JSON.stringify(expected);

export async function verifyNavigation(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const externalRequests = [];
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin) {
      externalRequests.push(url.href);
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await page.goto(`${origin}/smoke/embedpdf-navigation-smoke.html`);
  await page.waitForFunction(() => document.body.dataset.status !== 'loading');
  assert.equal(await page.getAttribute('body', 'data-status'), 'ready');
  const viewer = page.locator('.embedpdf-document-surface[data-visible="true"]');
  await viewer.locator('img[src^="blob:"]').first().waitFor({ state: 'visible' });
  const search = page.locator('#toolbar-search');
  const monightSidebar = page.locator('#reader-sidebar');
  const results = monightSidebar.locator('.search-result');
  // Find focuses Monight's toolbar Search field; the ready-made search panel is gone.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Meta+F');
  await page.waitForFunction(() => document.activeElement?.id === 'toolbar-search');
  assert.equal(
    await viewer.locator('[data-sidebar-id="search-panel"]').count(),
    0,
    'The ready-made search panel must not be reachable',
  );
  assert.equal(await viewer.getByRole('button', { name: 'Search', exact: true }).count(), 0);
  assert.equal(await monightSidebar.isHidden(), true);
  await search.fill('moon');
  await results.nth(2).waitFor({ state: 'visible' });
  assert.equal(await monightSidebar.getAttribute('data-sidebar-mode'), 'search');
  assert.deepEqual(await monightSidebar.locator('.search-result-page').allTextContents(), [
    'Page 1',
    'Page 2',
  ]);
  assert.deepEqual(await results.locator('mark').allTextContents(), ['moon', 'moon', 'moon']);
  assert.equal(
    (await settledSearchHighlights(page, (colours) => colours.length === 3)).length,
    3,
    'The pages must highlight every search hit',
  );
  await page.waitForTimeout(600);
  await assertVisibleSearchHits(
    page,
    await viewer.locator('img[src^="blob:"]').first().boundingBox(),
  );
  const before = await page.evaluate(() => ({
    snapshot: window.navigationSmoke.reader.snapshot(),
    text: document.getElementById('reader-sidebar').textContent,
  }));
  const highlightsBefore = await searchHighlightColours(page);
  const matches = await page.evaluate(() => window.navigationSmoke.reader.query().search('sun'));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].pageNumber, 3);
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => ({
    snapshot: window.navigationSmoke.reader.snapshot(),
    text: document.getElementById('reader-sidebar').textContent,
  }));
  assert.deepEqual(
    after,
    before,
    'Document Queries must not alter interactive search or Reading Session',
  );
  assert.deepEqual(
    await searchHighlightColours(page),
    highlightsBefore,
    'Document Queries must not alter the search highlights',
  );
  await page.evaluate(() => {
    window.navigationSmoke.actions.length = 0;
  });
  await results.filter({ hasText: 'moon second page' }).click();
  await page.waitForFunction(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition.page === 2,
  );
  await page.waitForTimeout(600);
  const navigation = await page.evaluate(() => ({
    actions: window.navigationSmoke.actions,
    position: window.navigationSmoke.reader.snapshot().documents[0].readingPosition,
  }));
  assert.deepEqual(
    navigation.actions.map((action) => action.type),
    ['activateDocumentTarget'],
    'A search result must go to its hit through one go-to-target Reader Action',
  );
  assert.deepEqual(
    await settledSearchHighlights(page, equalColours([HIT, HIT, ACTIVE_HIT])),
    [HIT, HIT, ACTIVE_HIT],
    'The clicked page-2 result must be the active search highlight',
  );
  // Exercise the retained shortcut matcher with a real input event in the field.
  await search.focus();
  await search.press('ArrowRight');
  assert.deepEqual(
    await page.evaluate(() => window.navigationSmoke.shortcuts),
    ['find'],
    'Caret keys inside the Search field must not become Reader Actions',
  );
  // Clearing the search restores the hidden sidebar without persisting the takeover.
  await search.fill('');
  await monightSidebar.waitFor({ state: 'hidden' });
  assert.deepEqual(
    await settledSearchHighlights(page, equalColours([])),
    [],
    'Clearing the search must remove its highlights',
  );
  assert.equal(
    await page.evaluate(() => window.navigationSmoke.chromePreferences.snapshot().sidebarMode),
    'thumbnails',
  );
  // Monight's own sidebar replaces the ready-made thumbnails and outline entirely.
  assert.equal(await viewer.getByRole('button', { name: 'Sidebar', exact: true }).count(), 0);
  assert.equal(await viewer.locator('[data-sidebar-id="sidebar-panel"]').count(), 0);
  assert.equal(await viewer.locator('.outline-tree').count(), 0);
  let popupOpened = false;
  page.on('popup', async (popup) => {
    popupOpened = true;
    await popup.close();
  });
  // The Table of Contents dispatches each outline entry's Document Query target.
  const activateOutlineEntry = (path) =>
    page.evaluate(async (indices) => {
      const { reader } = window.navigationSmoke;
      let items = await reader.query().outline();
      let entry;
      for (const index of indices) {
        entry = items[index];
        items = entry.items;
      }
      await reader.dispatch({
        type: 'activateDocumentTarget',
        filePath: reader.snapshot().activeDocumentPath,
        target: entry.target,
      });
    }, path);
  await activateOutlineEntry([1]);
  assert.deepEqual(
    await page.evaluate(() => window.navigationSmoke.externalUrls),
    ['https://example.com/outline'],
    'Outline URLs must go through the Document Reader Action and external-link adapter',
  );
  assert.equal(popupOpened, false, 'Outline links must not open a browser window directly');
  await activateOutlineEntry([2]);
  await page.waitForFunction(() => window.navigationSmoke.errors.length === 1);
  assert.equal(popupOpened, false);
  await activateOutlineEntry([0]);
  await page.waitForFunction(() => {
    const position = window.navigationSmoke.reader.snapshot().documents[0].readingPosition;
    return position.page === 2 && Math.abs(position.location - 0.5) < 0.02;
  });
  await activateOutlineEntry([0, 0]);
  await page.waitForFunction(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition.page === 3,
  );
  await activateOutlineEntry([3]);
  await page.waitForFunction(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition.page === 1,
  );
  const retained = await page.evaluate(async () => {
    const query = window.navigationSmoke.reader.query();
    const snapshot = window.navigationSmoke.reader.snapshot();
    const metadata = await query.metadata();
    const outline = await query.outline();
    const thumbnail = await query.thumbnail(3, { maxWidth: 100 });
    return {
      metadata,
      outline,
      thumbnail: [thumbnail.width, thumbnail.height],
      unchanged:
        JSON.stringify(snapshot) === JSON.stringify(window.navigationSmoke.reader.snapshot()),
    };
  });
  assert.equal(retained.metadata.title, '/docs/first.pdf');
  assert.equal(retained.metadata.pageCount, 3);
  assert.equal(retained.outline[0].pageNumber, 2);
  assert.equal(retained.outline[0].items[0].pageNumber, 3);
  assert.ok(retained.thumbnail[0] > 0 && retained.thumbnail[0] <= 100 && retained.thumbnail[1] > 0);
  assert.equal(retained.unchanged, true);
  await page.evaluate(async () => {
    await window.navigationSmoke.reader.dispatch({ type: 'goToPage', page: 3 });
  });
  await page.waitForFunction(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition.page === 3,
  );
  await search.fill('moon');
  await results.nth(2).waitFor({ state: 'visible' });
  await results.nth(1).click();
  await page.waitForFunction(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition.page === 1,
  );
  await page.waitForTimeout(600);
  const repeatedPosition = await page.evaluate(
    () => window.navigationSmoke.reader.snapshot().documents[0].readingPosition,
  );
  assert.ok(
    repeatedPosition.location > 0.3 && repeatedPosition.location < 0.6,
    `The lower occurrence must settle beyond the first page-1 match: ${JSON.stringify(repeatedPosition)}`,
  );
  await search.fill('');
  await page.evaluate(async () => {
    await window.navigationSmoke.reader.dispatch({ type: 'goToPage', page: 1 });
  });
  // Text selection (Tools ▸ Text Selection) replaces the ready-made Pointer Mode button.
  await page.evaluate(() => window.navigationSmoke.workspace.setActiveAnnotationTool(null));
  await page.waitForTimeout(300);
  const pageImage = viewer.locator('img[src^="blob:"]').first();
  const box = await pageImage.boundingBox();
  assert.ok(box);
  const scale = box.width / 612;
  await page.mouse.move(box.x + 73 * scale, box.y + 64 * scale);
  await page.mouse.down();
  await page.mouse.move(box.x + 250 * scale, box.y + 64 * scale, { steps: 16 });
  await page.mouse.up();
  const selectedText = await page.evaluate(async () => {
    const registry = await document.querySelector('embedpdf-container').registry;
    return registry.getPlugin('selection').provides().getSelectedText().toPromise();
  });
  assert.match(selectedText.join(''), /moon first/);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.keyboard.press('ControlOrMeta+C');
  await page.waitForFunction(async () =>
    (await navigator.clipboard.readText()).includes('moon first'),
  );
  // Page links use the same desktop adapter and precise destination action.
  await page.mouse.click(box.x + 450 * scale, box.y + 250 * scale);
  await page.mouse.click(box.x + 150 * scale, box.y + 125 * scale);
  await page.waitForFunction(() =>
    window.navigationSmoke.externalUrls.includes('https://example.com/page'),
  );
  await page.mouse.click(box.x + 150 * scale, box.y + 185 * scale);
  await page.waitForFunction(() => {
    const position = window.navigationSmoke.reader.snapshot().documents[0].readingPosition;
    return position.page === 2 && position.location === 0.5;
  });
  assert.equal(popupOpened, false);

  await page.evaluate(() => window.navigationSmoke.open('/docs/second.pdf'));
  assert.equal(await search.inputValue(), '', 'A cleared search must stay cleared');
  await search.fill('absent');
  await monightSidebar.getByText('No results').waitFor();
  assert.equal(await results.count(), 0);
  await search.fill('moon');
  await results.filter({ hasText: 'moon second page' }).waitFor();
  const failedQuery = await page.evaluate(async () => {
    await window.navigationSmoke.failNextSearch();
    try {
      await window.navigationSmoke.reader.query().search('sun');
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(failedQuery, true, 'Read-only query errors must reach their caller');
  assert.ok(
    await results.filter({ hasText: 'moon second page' }).isVisible(),
    'A failed read-only query must not clear interactive results',
  );
  await page.evaluate(() => window.navigationSmoke.failNextSearch());
  await search.fill('failure');
  await monightSidebar.getByText('No results').waitFor();
  assert.equal(await results.count(), 0, 'Search failures must clear previous results');
  // Switching Documents re-runs the active search on the newly active Document.
  await search.fill('moon');
  await results.first().waitFor();
  await page.evaluate(() =>
    window.navigationSmoke.reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/first.pdf',
    }),
  );
  await results.nth(2).waitFor({ state: 'visible' });
  await page.evaluate(() => {
    window.navigationSmoke.actions.length = 0;
  });
  await results.filter({ hasText: 'moon second page' }).click();
  await page.waitForFunction(() => window.navigationSmoke.actions.length > 0);
  assert.equal(
    await page.evaluate(() => window.navigationSmoke.actions[0].filePath),
    '/docs/first.pdf',
    'Results must belong to the newly active Document',
  );
  await search.fill('');
  await monightSidebar.waitFor({ state: 'hidden' });
  assert.deepEqual(
    externalRequests,
    [],
    'Navigation must work without requesting external assets or URLs',
  );
  await page.close();
  console.log('EmbedPDF navigation contract passed');
  await verifyNavigationChrome(browser, origin);
}

/** The sidebar modes, Search field and Go menu move through a Document in the real reader. */
export async function verifyNavigationChrome(browser, origin) {
  const reader = await openReaderChrome(browser, origin);
  const { page } = reader;
  const sidebar = page.locator('#reader-sidebar');
  const onPage = (number) =>
    until(async () => (await pageStatus(page)) === `Page ${number} of 3`, `Not on page ${number}`);
  try {
    await openDocuments(page, ['/smoke/moon.pdf']);
    await assertNoReadyMadeInterface(page, 'beside the sidebar');

    // Sidebar toggle shows Thumbnails.
    await page.click('#sidebar-toggle');
    await sidebar.waitFor({ state: 'visible' });
    assert.equal(await sidebar.getAttribute('data-sidebar-mode'), 'thumbnails');
    await sidebar.locator('.sidebar-thumbnail').nth(2).waitFor({ state: 'visible' });
    assert.equal(await sidebar.locator('.sidebar-thumbnail').count(), 3);

    // The mode menu switches to the Table of Contents; an entry is a recorded jump
    // (its chapter starts halfway down page 2, so page 3 fills most of the view).
    await page.click('#sidebar-mode-toggle');
    await page.click('#sidebar-mode-menu [data-sidebar-mode="tableOfContents"]');
    await until(
      async () => (await sidebar.getAttribute('data-sidebar-mode')) === 'tableOfContents',
      'Table of Contents did not open',
    );
    assert.equal((await menuItem(page, 'go.back'))?.enabled, false);
    await sidebar.locator('.sidebar-outline-link', { hasText: 'Chapter' }).first().click();
    await until(async () => (await pageStatus(page)) !== 'Page 1 of 3', 'The entry did not jump');
    await until(
      async () => (await menuItem(page, 'go.back'))?.enabled === true,
      'Go ▸ Back is not enabled after a jump',
    );
    const afterJump = await pageStatus(page);
    await runMenuCommand(page, 'go.back');
    await onPage(1);
    await runMenuCommand(page, 'go.forward');
    await until(async () => (await pageStatus(page)) === afterJump, 'Go ▸ Forward did not redo');

    // A thumbnail goes to its page.
    await page.click('#sidebar-mode-toggle');
    await page.click('#sidebar-mode-menu [data-sidebar-mode="thumbnails"]');
    await sidebar.locator('.sidebar-thumbnail[data-page="1"]').click();
    await onPage(1);

    // View ▸ sidebar items choose the mode the toolbar menu does.
    await runMenuCommand(page, 'view.sidebar.annotations');
    await sidebar.getByText('No Highlights or Notes').waitFor();
    assert.equal((await menuItem(page, 'view.sidebar.annotations'))?.checked, true);
    await runMenuCommand(page, 'view.sidebar.hidden');
    await sidebar.waitFor({ state: 'hidden' });
    assert.equal(await page.getAttribute('#sidebar-toggle', 'aria-pressed'), 'false');

    // Find focuses the toolbar Search field; results take over the sidebar until cleared.
    await page.keyboard.press('ControlOrMeta+F');
    await page.waitForFunction(() => document.activeElement?.id === 'toolbar-search');
    await page.fill('#toolbar-search', 'moon');
    const results = sidebar.locator('.search-result');
    await results.nth(2).waitFor({ state: 'visible' });
    assert.equal(await sidebar.getAttribute('data-sidebar-mode'), 'search');
    await results.filter({ hasText: 'moon second page' }).click();
    await onPage(2);
    await page.fill('#toolbar-search', '');
    await sidebar.waitFor({ state: 'hidden' });

    // Go menu paging and Go to Page….
    await runMenuCommand(page, 'go.next-page');
    await onPage(3);
    assert.equal((await menuItem(page, 'go.next-page'))?.enabled, false);
    await runMenuCommand(page, 'go.previous-page');
    await onPage(2);
    const goToPage = runMenuCommand(page, 'go.page');
    await page.locator('#go-to-page-dialog input[name="page"]').fill('1');
    await page.locator('#go-to-page-dialog button[type="submit"]').click();
    await goToPage;
    await onPage(1);
    await assertNoReadyMadeInterface(page, 'after navigating');

    await assertCleanRun(reader);
    console.log('EmbedPDF reader chrome: sidebar modes, Search and Go menu: PASS');
  } finally {
    await reader.close();
  }
}
