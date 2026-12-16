import assert from 'node:assert/strict';
import {
  assertCleanRun,
  assertNoReadyMadeInterface,
  menuItem,
  openDocuments,
  openReaderChrome,
  pageImage,
  pageStatus,
  runMenuCommand,
  selectText,
  until,
  viewerState,
} from './embedpdf-reader-chrome.mjs';

export async function verifyReading(browser, origin) {
  await verifyReadingSession(browser, origin);
  await verifyReadingChrome(browser, origin);
  await verifyMacZoom(browser, origin);
}

/** The Reading Session contract, including the Zoom Animation checks; it runs in every engine. */
export async function verifyReadingSession(browser, origin) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1000 },
  });
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (/^https?:$/.test(url.protocol) && url.origin !== origin) await route.abort();
    else await route.continue();
  });
  // From before the Document opens (or is restored), note every frame that paints a transform
  // on a page container: opening and restoring a zoom never animate.
  await page.addInitScript(() => {
    window.transformFrames = [];
    const sample = () => {
      for (const container of document.querySelectorAll('embedpdf-container')) {
        const viewport = container.shadowRoot?.querySelector('.bg-bg-app[style*="overflow: auto"]');
        const transform = viewport?.firstElementChild?.style.transform;
        if (transform) window.transformFrames.push(transform);
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  const assertNoTransformFrames = async (label) =>
    assert.deepEqual(
      await page.evaluate(() => window.transformFrames),
      [],
      `${label} must never show a Zoom Animation transform`,
    );
  await page.goto(`${origin}/smoke/embedpdf-reading-smoke.html`);
  await page.waitForFunction(() => document.body.dataset.status !== 'loading');
  assert.equal(
    await page.getAttribute('body', 'data-status'),
    'ready',
    await page.getAttribute('body', 'data-error'),
  );
  const viewer = page.locator('.embedpdf-document-surface[data-visible="true"]');
  await viewer.locator('img[src^="blob:"]').first().waitFor({ state: 'visible' });
  await page.waitForTimeout(500);
  await assertNoTransformFrames('Opening a Document');
  const initialFilter = await page.evaluate(
    () => window.readingSmoke.workspace.viewTransform('/docs/first.pdf').filterCss,
  );
  assert.equal(initialFilter, 'brightness(1) brightness(1)', 'New PDFs must open in Original');
  // The Appearance popover's presets filter the page only.
  await page.click('#appearance-toggle');
  await page.getByRole('radio', { name: 'Slate', exact: true }).click();
  await page.waitForTimeout(300);
  const filters = await viewer.evaluate((surface) => {
    const container = surface.querySelector('embedpdf-container');
    const root = container.shadowRoot;
    const inheritedFilters = (element) => {
      const filters = [];
      while (element) {
        const filter = getComputedStyle(element).filter;
        if (filter !== 'none') filters.push(filter);
        element = element.parentElement ?? element.getRootNode().host;
      }
      return filters;
    };
    return {
      page: inheritedFilters(root.querySelector('img[src^="blob:"]')),
      chrome: inheritedFilters(document.getElementById('appearance-toggle')),
    };
  });
  assert.equal(filters.page.length, 1, 'A preset must filter the reading surface exactly once');
  assert.match(filters.page[0], /#monight-page-filter/);
  assert.deepEqual(filters.chrome, [], 'A preset must not filter the reader chrome');
  await page.evaluate(async () => {
    await window.readingSmoke.reader.dispatch({
      type: 'activateDocumentTarget',
      target: { readingPosition: { page: 2, location: 0.25 } },
    });
    await window.readingSmoke.reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 2 },
    });
  });
  await page.waitForTimeout(600);
  const position = await page.evaluate(() => ({
    live: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
    saved: window.readingSmoke.reader.snapshot().documents[0].readingPosition,
  }));
  assert.equal(position.live.page, 2);
  assert.ok(
    Math.abs(position.live.location - 0.25) < 0.01,
    `Zoom must preserve the page-relative anchor: ${JSON.stringify(position)}`,
  );
  assert.deepEqual(position.saved, { page: 2, location: 0.25 });
  await page.evaluate(() =>
    window.readingSmoke.reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'fit-width' },
    }),
  );
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForTimeout(700);
  const resized = await page.evaluate(() => ({
    live: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
    document: window.readingSmoke.reader.snapshot().documents[0],
  }));
  assert.equal(resized.document.visualState.zoomIntent.kind, 'fit-width');
  assert.equal(resized.live.page, 2);
  assert.ok(
    Math.abs(resized.live.location - 0.25) < 0.01,
    `Resize must preserve the anchor: ${JSON.stringify(resized)}`,
  );

  // Focus the document surface, so the event crosses the viewer's shadow boundary.
  await viewer.locator('embedpdf-container').evaluate((element) => {
    element.tabIndex = 0;
    element.focus();
  });
  await page.evaluate(() => {
    window.readingSmoke.actions.length = 0;
  });
  await page.keyboard.press('Control+0');
  await page.waitForTimeout(600);
  const shortcut = await page.evaluate(() => ({
    actions: window.readingSmoke.actions,
    state: window.readingSmoke.workspace.activeRenderingState(),
    document: window.readingSmoke.reader.snapshot().documents[0],
  }));
  assert.deepEqual(
    shortcut.document.visualState.zoomIntent,
    { kind: 'actual-size' },
    'Monight reset zoom must win over EmbedPDF fit page',
  );
  assert.equal(
    shortcut.actions.filter((action) => action.type === 'setZoomIntent').length,
    1,
    'A shortcut must execute only once',
  );
  // A custom binding replaces the default even when it collides with a viewer tool.
  await page.evaluate(() =>
    window.readingSmoke.manager.loadFromSettings({
      keybinds: {
        custom: { action: 'zoomIn', binds: ['h'] },
      },
    }),
  );
  await page.keyboard.press('h');
  await page.waitForTimeout(400);
  assert.equal(
    await page.evaluate(() => window.readingSmoke.workspace.activeRenderingState().zoom),
    1.2,
  );
  await page.keyboard.press('Control+=');
  await page.waitForTimeout(400);
  assert.equal(
    await page.evaluate(() => window.readingSmoke.workspace.activeRenderingState().zoom),
    1.2,
    'An unbound old viewer shortcut must not run',
  );
  const command = (id) =>
    page.evaluate(async (id) => {
      const container = document.querySelector(
        '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
      );
      const registry = await container.registry;
      registry.getPlugin('commands').provides().execute(id, undefined, 'ui');
    }, id);
  // Monight's chrome replaces the whole ready-made interface; none of it renders.
  await assertNoReadyMadeInterface(page, 'on the reading surface');
  await command('zoom:in');
  await page.waitForTimeout(400);
  assert.equal(
    await page.evaluate(() => window.readingSmoke.workspace.activeRenderingState().zoom),
    1.2,
    'The hidden ready-made zoom command must not run',
  );
  await page.evaluate(() => window.readingSmoke.reader.dispatch({ type: 'zoomIn' }));
  await page.waitForTimeout(400);
  const viewerZoom = await page.evaluate(() => ({
    live: window.readingSmoke.workspace.activeRenderingState().zoomIntent,
    saved: window.readingSmoke.reader.snapshot().documents[0].visualState.zoomIntent,
  }));
  assert.deepEqual(viewerZoom.live, { kind: 'manual', scale: 1.4 });
  assert.deepEqual(
    viewerZoom.saved,
    viewerZoom.live,
    'Relative zoom must persist the resulting scale',
  );
  // Zoom In plays a Zoom Animation (ADR 0006): a transform on the page container eases to
  // none within about 300 ms, and the zoom lands where an instant zoom would.
  const zoomInTransforms = (action = { type: 'zoomIn' }) =>
    page.evaluate(async (action) => {
      const viewport = document
        .querySelector('.embedpdf-document-surface[data-visible="true"] embedpdf-container')
        .shadowRoot.querySelector('.bg-bg-app[style*="overflow: auto"]');
      const samples = [];
      let recording = true;
      const sample = () => {
        samples.push(viewport.firstElementChild.style.transform);
        if (recording) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      await window.readingSmoke.reader.dispatch(action);
      for (
        let i = 0;
        i < 60 && (i < 12 || viewport.firstElementChild.style.transform !== '');
        i += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      recording = false;
      return {
        samples,
        after: viewport.firstElementChild.style.transform,
        position: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
      };
    }, action);
  const animated = await zoomInTransforms();
  assert.ok(
    animated.samples.some((transform) => transform !== ''),
    'A Zoom In must show a transform on the page container mid-animation',
  );
  assert.equal(animated.after, '', 'The Zoom Animation must end with no transform');
  const instant = async () => {
    await page.evaluate(async () => {
      const { reader } = window.readingSmoke;
      await reader.dispatch({
        type: 'setZoomIntent',
        zoomIntent: { kind: 'manual', scale: 1.4 },
      });
      await reader.dispatch({
        type: 'setZoomIntent',
        zoomIntent: { kind: 'manual', scale: 1.6 },
      });
    });
    await page.waitForTimeout(400);
    return page.evaluate(
      () => window.readingSmoke.workspace.activeReadingPosition().readingPosition,
    );
  };
  const unanimatedPosition = await instant();
  assert.equal(unanimatedPosition.page, animated.position.page);
  assert.ok(
    Math.abs(unanimatedPosition.location - animated.position.location) < 0.01,
    `A Zoom Animation must not change the Reading Position: ${JSON.stringify({ animated: animated.position, unanimatedPosition })}`,
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await zoomInTransforms();
  assert.deepEqual(
    reduced.samples.filter((transform) => transform !== ''),
    [],
    'Reduced motion must never apply a transform',
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Rapid Zoom Ins retarget the running Zoom Animation (ADR 0006): they end where three
  // unanimated Zoom Ins (reduced motion) end, with no transform left behind.
  const resetZoom = async () => {
    await page.evaluate(() =>
      window.readingSmoke.reader.dispatch({
        type: 'setZoomIntent',
        zoomIntent: { kind: 'manual', scale: 1.4 },
      }),
    );
    await page.waitForTimeout(600);
  };
  const threeZoomIns = async () => {
    await resetZoom();
    const result = await page.evaluate(async () => {
      const viewport = document
        .querySelector('.embedpdf-document-surface[data-visible="true"] embedpdf-container')
        .shadowRoot.querySelector('.bg-bg-app[style*="overflow: auto"]');
      let sawTransform = false;
      let recording = true;
      const sample = () => {
        if (viewport.firstElementChild.style.transform !== '') sawTransform = true;
        if (recording) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      const { reader } = window.readingSmoke;
      const pending = [];
      for (let i = 0; i < 3; i += 1) {
        pending.push(reader.dispatch({ type: 'zoomIn' }));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await Promise.all(pending);
      for (
        let i = 0;
        i < 60 && (i < 14 || viewport.firstElementChild.style.transform !== '');
        i += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      recording = false;
      return {
        sawTransform,
        transform: viewport.firstElementChild.style.transform,
        zoom: window.readingSmoke.workspace.activeRenderingState().zoomIntent,
        position: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
      };
    });
    return result;
  };
  const rapid = await threeZoomIns();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const rapidInstant = await threeZoomIns();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.ok(rapid.sawTransform, 'Rapid Zoom Ins must animate');
  assert.equal(rapid.transform, '', 'Rapid Zoom Ins must leave no transform');
  assert.deepEqual(rapid.zoom, rapidInstant.zoom, 'Rapid Zoom Ins must end at the same zoom');
  assert.equal(rapid.position.page, rapidInstant.position.page);
  assert.ok(
    Math.abs(rapid.position.location - rapidInstant.position.location) < 0.01,
    `Rapid Zoom Ins must keep the Reading Position: ${JSON.stringify({ rapid: rapid.position, rapidInstant: rapidInstant.position })}`,
  );
  await resetZoom();
  await page.waitForTimeout(400);
  // From the request to the end, every painted frame shows the page between its old and final
  // size, and no frame shows the final size early (the flash the Zoom Animation exists to remove).
  const single = await sampleZooms(page, 'zoomIn', 1);
  assertEasedZoom(single, 'Zoom In');
  assertPivotEased(single, 'Zoom In');
  await resetZoom();
  const triple = await sampleZooms(page, 'zoomIn', 3);
  // Three zooms in flight keep a slow engine busy; it may paint few frames in between.
  assertEasedZoom(triple, 'Rapid Zoom Ins', { inBetween: 1 });
  assertPivotEased(triple, 'Rapid Zoom Ins');
  await resetZoom();
  // At the end of the document the commit's re-anchor is clamped; the content still eases.
  await page.evaluate(async () => {
    const { reader, workspace } = window.readingSmoke;
    await reader.dispatch({ type: 'goToPage', page: workspace.activeRenderingState().totalPages });
    const viewport = document
      .querySelector('.embedpdf-document-surface[data-visible="true"] embedpdf-container')
      .shadowRoot.querySelector('.bg-bg-app[style*="overflow: auto"]');
    viewport.scrollTop = viewport.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  const clamped = await sampleZooms(page, 'zoomOut', 1);
  assertEasedZoom(clamped, 'Zoom Out at the end of the document', { direction: -1 });
  assertPivotEased(clamped, 'Zoom Out at the end of the document');
  await page.evaluate(() => window.readingSmoke.reader.dispatch({ type: 'goToPage', page: 1 }));
  await resetZoom();
  await page.waitForTimeout(400);
  // Every reader-chosen Zoom Intent animates; a restored one does not (checked above on open).
  for (const zoomIntent of [{ kind: 'fit-width' }, { kind: 'fit-page' }, { kind: 'actual-size' }]) {
    const chosen = await zoomInTransforms({ type: 'setZoomIntent', zoomIntent });
    assert.ok(
      chosen.samples.some((transform) => transform !== ''),
      `A chosen ${zoomIntent.kind} zoom must animate`,
    );
    assert.equal(chosen.after, '', `The ${zoomIntent.kind} Zoom Animation must end`);
  }
  // Rotation is a Page Rotation edit of the PDF; the ready-made view rotation is unavailable.
  const viewRotation = await page.evaluate(async () => {
    const container = document.querySelector(
      '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
    );
    const registry = await container.registry;
    const commands = registry.getPlugin('commands').provides();
    const resolved = ['rotate:clockwise', 'rotate:counter-clockwise'].map((id) => {
      const command = commands.resolve(id);
      return command.visible && !command.disabled;
    });
    commands.execute('rotate:clockwise', undefined, 'ui');
    await new Promise((resolve) => setTimeout(resolve, 300));
    return {
      available: resolved,
      viewerRotation: registry.getPlugin('rotate').provides().getRotation(),
      saved: window.readingSmoke.reader.snapshot().documents[0].visualState,
    };
  });
  assert.deepEqual(viewRotation.available, [false, false], 'View rotation commands must be hidden');
  assert.equal(viewRotation.viewerRotation, 0, 'The ready-made viewer must not rotate the view');
  assert.equal('rotation' in viewRotation.saved, false, 'Visual State must not contain rotation');
  await command('spread:odd');
  await page.waitForTimeout(400);
  assert.equal(
    await page.evaluate(
      () => window.readingSmoke.reader.snapshot().documents[0].visualState.viewMode,
    ),
    'spread',
  );
  await command('scroll:vertical');
  await page.waitForTimeout(400);
  assert.equal(
    await page.evaluate(
      () => window.readingSmoke.reader.snapshot().documents[0].visualState.viewMode,
    ),
    'continuous',
    'Vertical reading must return to the supported continuous layout',
  );

  const scenarios = [
    {
      path: '/docs/first.pdf',
      viewMode: 'continuous',
      zoomIntent: { kind: 'manual', scale: 2 },
      position: { page: 2, location: 0.25 },
    },
    {
      path: '/docs/second.pdf',
      viewMode: 'single',
      zoomIntent: { kind: 'fit-width' },
      position: { page: 2, location: 0 },
    },
    {
      path: '/docs/third.pdf',
      viewMode: 'spread',
      zoomIntent: { kind: 'fit-page' },
      position: { page: 1, location: 0 },
    },
  ];
  for (const scenario of scenarios) {
    await page.evaluate(async (scenario) => {
      const { reader, intake } = window.readingSmoke;
      await intake.open([scenario.path]);
      await reader.dispatch({
        type: 'setViewMode',
        viewMode: scenario.viewMode,
      });
      await reader.dispatch({
        type: 'setZoomIntent',
        zoomIntent: scenario.zoomIntent,
      });
      await reader.dispatch({
        type: 'activateDocumentTarget',
        target: { readingPosition: scenario.position },
      });
    }, scenario);
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => ({
      live: window.readingSmoke.workspace.activeRenderingState(),
      saved: window.readingSmoke.reader
        .snapshot()
        .documents.find(
          ({ filePath }) => filePath === window.readingSmoke.reader.snapshot().activeDocumentPath,
        ),
    }));
    assert.equal(state.live.viewMode, scenario.viewMode);
    assert.deepEqual(state.saved.readingPosition, scenario.position);
    assert.deepEqual(state.saved.visualState.zoomIntent, scenario.zoomIntent);
  }
  const duplicate = await page.evaluate(() =>
    window.readingSmoke.intake.open(['/alias/first.pdf']),
  );
  assert.equal(duplicate.activated, 1);
  assert.equal(await viewer.count(), 1);
  const saved = await page.evaluate(async () => {
    await window.readingSmoke.reader.flush();
    return JSON.parse(localStorage.getItem('reading-session'));
  });
  assert.deepEqual(
    saved.documents.map(({ filePath }) => filePath),
    scenarios.map(({ path }) => path),
  );
  assert.equal(saved.activeDocumentPath, '/docs/first.pdf');
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.status !== 'loading');
  await page.waitForTimeout(800);
  await assertNoTransformFrames('Restoring a saved zoom');
  assert.equal(
    await page.getAttribute('body', 'data-status'),
    'ready',
    await page.getAttribute('body', 'data-error'),
  );
  await page.waitForTimeout(600);
  const restored = await page.evaluate(() => window.readingSmoke.reader.snapshot());
  assert.deepEqual(
    restored.documents,
    saved.documents,
    'A subsequent launch must restore settled per-Document state',
  );
  assert.equal(restored.activeDocumentPath, saved.activeDocumentPath);
  for (const scenario of scenarios) {
    await page.getByRole('tab', { name: scenario.path.split('/').pop(), exact: true }).click();
    await page.waitForTimeout(500);
    const live = await page.evaluate(() => window.readingSmoke.workspace.activeRenderingState());
    assert.equal(live.viewMode, scenario.viewMode);
    assert.deepEqual(live.zoomIntent, scenario.zoomIntent);
  }
  // Presentation is a transient projection; restoring it must not persist fit-page.
  const presentation = await page.evaluate(async () => {
    const { reader, workspace } = window.readingSmoke;
    const before = reader.snapshot();
    const surface = workspace.activePresentation();
    const original = surface.snapshot();
    await surface.setViewMode('single');
    await surface.fitToPage();
    await surface.setViewMode(original.viewMode);
    await surface.setZoomIntent(original.zoomIntent);
    return { before, after: reader.snapshot() };
  });
  assert.deepEqual(
    presentation.after,
    presentation.before,
    'Presentation must not persist transient visual state',
  );
  await page.evaluate(() =>
    window.readingSmoke.reader.dispatch({
      type: 'activateDocument',
      filePath: '/docs/first.pdf',
    }),
  );
  const transform = await page.evaluate(() =>
    window.readingSmoke.workspace.viewTransform('/docs/first.pdf'),
  );
  assert.equal('viewingRotation' in transform, false, 'Viewing has no rotation transform');
  assert.equal(transform.scale, 2);
  assert.deepEqual(transform.zoomIntent, { kind: 'manual', scale: 2 });
  assert.match(transform.filterCss, /invert\(0.95\)/);
  const gestureFocus = () =>
    viewer.locator('img[src^="blob:"]').evaluateAll((images) => {
      const page = images
        .map((image) => image.getBoundingClientRect())
        .find(
          (rect) => rect.left <= 450 && rect.right >= 450 && rect.top <= 400 && rect.bottom >= 400,
        );
      return page
        ? {
            x: (450 - page.left) / page.width,
            y: (400 - page.top) / page.height,
          }
        : null;
    });
  const focusBefore = await gestureFocus();
  assert.ok(focusBefore);
  await page.mouse.move(450, 400);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.waitForTimeout(700);
  const gesture = await page.evaluate(() => ({
    live: window.readingSmoke.workspace.activeRenderingState(),
    position: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
    saved: window.readingSmoke.reader.snapshot().documents[0],
  }));
  assert.ok(gesture.live.zoom > 2, 'A supported Ctrl-wheel gesture must zoom the reading surface');
  assert.deepEqual(gesture.saved.visualState.zoomIntent, gesture.live.zoomIntent);
  assert.equal(gesture.saved.readingPosition.page, gesture.position.page);
  assert.ok(Math.abs(gesture.saved.readingPosition.location - gesture.position.location) < 0.01);
  const focusAfter = await gestureFocus();
  assert.ok(focusAfter);
  assert.ok(
    Math.abs(focusAfter.x - focusBefore.x) < 0.01 && Math.abs(focusAfter.y - focusBefore.y) < 0.01,
    `Gesture zoom must preserve the point under the pointer: ${JSON.stringify({ focusBefore, focusAfter })}`,
  );

  // Corrupt and duplicate saved paths go through the same transactional startup flow.
  await page.evaluate(async () => {
    await window.readingSmoke.reader.flush();
    const saved = JSON.parse(localStorage.getItem('reading-session'));
    saved.documents.push({
      ...saved.documents[0],
      filePath: '/alias/first.pdf',
    });
    saved.documents.push({
      ...saved.documents[0],
      filePath: '/docs/broken.pdf',
      title: 'broken.pdf',
    });
    saved.activeDocumentPath = '/docs/broken.pdf';
    localStorage.setItem('reading-session', JSON.stringify(saved));
  });
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.status !== 'loading');
  assert.equal(
    await page.getAttribute('body', 'data-status'),
    'ready',
    await page.getAttribute('body', 'data-error'),
  );
  const failedRestore = await page.evaluate(() => ({
    snapshot: window.readingSmoke.reader.snapshot(),
    result: window.readingSmoke.restoration,
    failures: window.readingSmoke.failures,
  }));
  assert.deepEqual(
    failedRestore.snapshot.documents.map(({ filePath }) => filePath),
    scenarios.map(({ path }) => path),
  );
  assert.equal(failedRestore.snapshot.activeDocumentPath, '/docs/first.pdf');
  assert.equal(failedRestore.result.failed, 1);
  assert.equal(failedRestore.failures.length, 1);
  assert.equal(
    await page.locator('.embedpdf-document-surface').count(),
    3,
    'Failed restoration must dispose its provisional viewer',
  );
  await page.evaluate(() => window.readingSmoke.intake.open(['/docs/native.pdf']));
  const originalBytes = await page.evaluate(async () =>
    Array.from(await window.readingSmoke.contents.get('/docs/native.pdf').getData()),
  );
  assert.match(new TextDecoder().decode(new Uint8Array(originalBytes)), /\/Rotate 90/);
  await page.evaluate(async () => {
    const { reader } = window.readingSmoke;
    await reader.dispatch({
      type: 'setZoomIntent',
      zoomIntent: { kind: 'manual', scale: 2 },
    });
    await reader.dispatch({
      type: 'activateDocumentTarget',
      target: { readingPosition: { page: 2, location: 0.25 } },
    });
  });
  await page.waitForTimeout(400);
  const native = await page.evaluate(async () => ({
    position: window.readingSmoke.workspace.activeReadingPosition().readingPosition,
    bytes: Array.from(await window.readingSmoke.contents.get('/docs/native.pdf').getData()),
  }));
  assert.equal(native.position.page, 2);
  assert.ok(
    Math.abs(native.position.location - 0.25) < 0.01,
    `Native orientation anchor: ${JSON.stringify(native.position)}`,
  );
  assert.deepEqual(native.bytes, originalBytes, 'Viewing must leave Document Content unchanged');

  // An upgrade discards a saved schema-two view rotation instead of editing the PDF.
  await page.evaluate(async () => {
    await window.readingSmoke.reader.flush();
    const saved = JSON.parse(localStorage.getItem('reading-session'));
    saved.schemaVersion = 2;
    saved.activeDocumentPath = '/docs/native.pdf';
    for (const document of saved.documents) document.visualState.rotation = 270;
    localStorage.setItem('reading-session', JSON.stringify(saved));
  });
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.status !== 'loading');
  assert.equal(
    await page.getAttribute('body', 'data-status'),
    'ready',
    await page.getAttribute('body', 'data-error'),
  );
  await page.waitForTimeout(600);
  const upgraded = await page.evaluate(async () => {
    const { reader, contents, workspace } = window.readingSmoke;
    const registry = await document.querySelector(
      '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
    ).registry;
    return {
      snapshot: reader.snapshot(),
      stored: JSON.parse(localStorage.getItem('reading-session')),
      viewerRotation: registry.getPlugin('rotate').provides().getRotation(),
      active: workspace.activeRenderingState().filePath,
      bytes: Array.from(await contents.get('/docs/native.pdf').getData()),
    };
  });
  assert.equal(upgraded.active, '/docs/native.pdf');
  assert.equal(upgraded.stored.schemaVersion, 3);
  for (const document of [...upgraded.snapshot.documents, ...upgraded.stored.documents]) {
    assert.equal('rotation' in document.visualState, false, 'Migration must drop view rotation');
  }
  assert.equal(upgraded.viewerRotation, 0, 'A migrated session must restore at 0 degrees');
  assert.deepEqual(upgraded.bytes, originalBytes, 'Migration must leave the PDF byte-for-byte');
  await page.close();
  console.log(`EmbedPDF Reading Session contract passed (${browser.browserType().name()})`);
}

/** The reader's own toolbar, View menu and Appearance drive the viewer; nothing ready-made renders. */
export async function verifyReadingChrome(browser, origin) {
  const reader = await openReaderChrome(browser, origin, {
    platform: 'Linux x86_64',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const { page } = reader;
  try {
    await assertNoReadyMadeInterface(page, 'on the splash screen');
    await openDocuments(page, ['/smoke/moon.pdf']);
    assert.equal(await pageStatus(page), 'Page 1 of 3');
    await assertNoReadyMadeInterface(page, 'beside the reader chrome');

    // Toolbar zoom group.
    const { zoom: initialZoom } = await viewerState(page);
    await page.click('#zoom-in');
    await until(async () => (await viewerState(page)).zoom > initialZoom, 'Zoom In did not zoom');
    await page.click('#zoom-out');
    await until(
      async () => Math.abs((await viewerState(page)).zoom - initialZoom) < 0.001,
      'Zoom Out did not return to the previous scale',
    );
    await page.click('#zoom-to-fit');
    await until(
      async () => (await viewerState(page)).zoomLevel === 'fit-page',
      'Zoom to Fit did not fit the page',
    );

    // View menu items run the same Reader Commands.
    await runMenuCommand(page, 'view.zoom.actual-size');
    await until(async () => (await viewerState(page)).zoom === 1, 'Actual Size did not apply');
    await runMenuCommand(page, 'view.zoom.width');
    await until(
      async () => (await viewerState(page)).zoomLevel === 'fit-width',
      'Zoom to Width did not apply',
    );
    await runMenuCommand(page, 'view.mode.spread');
    await until(
      async () => (await viewerState(page)).spreadMode === 'odd',
      'Two Pages did not lay out a spread',
    );
    await until(
      async () => (await menuItem(page, 'view.mode.spread'))?.checked === true,
      'View ▸ Two Pages is not checked',
    );
    await runMenuCommand(page, 'view.mode.continuous');
    await until(
      async () =>
        (await viewerState(page)).spreadMode === 'none' &&
        (await menuItem(page, 'view.mode.continuous'))?.checked === true,
      'Continuous Scroll did not apply',
    );

    // Appearance popover and View ▸ Appearance filter the page, never the chrome.
    await page.click('#appearance-toggle');
    await page.getByRole('radio', { name: 'Sepia', exact: true }).click();
    await until(
      async () => (await viewerState(page)).filter.includes('sepia'),
      'The Sepia preset did not filter the page',
    );
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.getElementById('toolbar')).filter),
      'none',
      'Appearance must not filter the reader chrome',
    );
    await runMenuCommand(page, 'view.appearance.original');
    await until(
      async () => (await menuItem(page, 'view.appearance.original'))?.checked === true,
      'View ▸ Appearance ▸ Original is not checked',
    );
    await page.keyboard.press('Escape');
    await page.locator('#appearance-popover').waitFor({ state: 'hidden' });

    // Edit ▸ Copy (and ⌘C) copy the page text selection: the ready-made Copy button is gone.
    await page.click('#zoom-to-fit');
    // Zoom relayout can replace the selection layer after the first drag. Establish
    // the selection before testing Copy, rather than mistaking that race for a
    // clipboard failure. The actual clipboard contents are still asserted below.
    await until(async () => {
      await selectText(page, { x: 73, y: 65 }, { x: 250, y: 65 });
      return page.evaluate(async () => {
        const container = document.querySelector(
          '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
        );
        const registry = await container.registry;
        const documentId = registry.getPlugin('document-manager').provides().getActiveDocument().id;
        return (
          registry.getPlugin('selection').provides().forDocument(documentId).getState()
            .selection !== null
        );
      });
    }, 'Page text selection did not settle after Zoom to Fit');
    await assertNoReadyMadeInterface(page, 'with page text selected');
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await page.evaluate(() => document.execCommand('copy'));
    await until(
      async () => /moon first page/.test(await page.evaluate(() => navigator.clipboard.readText())),
      'Edit ▸ Copy did not copy the page text selection',
    );

    // Slideshow takes the window over until Esc or View ▸ Slideshow ends it.
    await page.click('#presentation-mode');
    await page.waitForFunction(() => document.body.classList.contains('presentation-mode'));
    await assertNoReadyMadeInterface(page, 'in Slideshow');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.body.classList.contains('presentation-mode'));
    await runMenuCommand(page, 'view.slideshow');
    await page.waitForFunction(() => document.body.classList.contains('presentation-mode'));
    await runMenuCommand(page, 'view.slideshow');
    await page.waitForFunction(() => !document.body.classList.contains('presentation-mode'));

    // Print hands the Document's PDF to the platform print path (last: on Linux and
    // Windows that is the WebView's own print of the PDF, which headless Chromium never finishes).
    await page.click('#print-file');
    await page.locator('iframe[src^="blob:"]').waitFor({ state: 'attached' });

    await assertCleanRun(reader);
    console.log(
      'EmbedPDF reader chrome: toolbar, View menu, Appearance, Copy, Slideshow and Print: PASS',
    );
  } finally {
    await reader.close();
  }
}

/** Verifies rendered macOS zoom commands and how Actual Size responds to a display change. */
export async function verifyMacZoom(browser, origin) {
  const reader = await openReaderChrome(browser, origin, {
    platform: 'MacIntel',
  });
  const { page } = reader;
  try {
    await openDocuments(page, ['/smoke/moon.pdf']);
    const fitPage = async () => {
      await runMenuCommand(page, 'view.zoom.fit');
      await until(
        async () =>
          (await viewerState(page)).zoomLevel === 'fit-page' &&
          (await pageImage(page).boundingBox())?.width < 800,
        'Zoom to Fit did not shrink the page to the viewport',
      );
    };
    const verifyActualSize = async (source) => {
      const zoom = await page.evaluate(() => window.chromeSmoke.displayActualSizeZoom ?? 1);
      // The Letter fixture is 612 × 792 PDF points.
      const width = 612 * zoom;
      const height = 792 * zoom;
      await until(async () => {
        const box = await pageImage(page).boundingBox();
        return box && Math.abs(box.width - width) < 1 && Math.abs(box.height - height) < 1;
      }, `${source} did not render the PDF at ${width} × ${height} CSS pixels`);
    };

    await fitPage();
    await runMenuCommand(page, 'view.zoom.actual-size');
    await verifyActualSize('View ▸ Actual Size');
    await fitPage();
    await page.keyboard.press('Meta+0');
    await verifyActualSize('⌘0');
    await page.evaluate(() => window.chromeSmoke.changeDisplay(1.75));
    await verifyActualSize('Moving the reader to a different display');
    await page.evaluate(() => window.chromeSmoke.changeDisplay(null));
    await verifyActualSize('A display without usable physical dimensions');

    assert.equal((await menuItem(page, 'view.zoom.width'))?.accelerator, 'Cmd+8');
    await page.keyboard.press('Meta+8');
    await until(
      async () => (await viewerState(page)).zoomLevel === 'fit-width',
      '⌘8 did not fit the width',
    );
    await assertCleanRun(reader);
    console.log('macOS zoom commands render Actual Size and use ⌘8 for Zoom to Width: PASS');
  } finally {
    await reader.close();
  }
}

/**
 * Records, on every animation frame from before the zoom is requested until it settles, how big
 * a page looks on screen (transforms included) and where the content at the top of the viewport
 * sits. `count` zooms of `type` (zoomIn or zoomOut) are requested, 50 ms apart.
 */
async function sampleZooms(page, type, count) {
  return page.evaluate(
    async ({ type, count }) => {
      const root = document.querySelector(
        '.embedpdf-document-surface[data-visible="true"] embedpdf-container',
      ).shadowRoot;
      const viewport = root.querySelector('.bg-bg-app[style*="overflow: auto"]');
      const pageElements = () => [
        ...viewport.firstElementChild.querySelectorAll(
          'div[style*="justify-content: center"] > div',
        ),
      ];
      const top = viewport.getBoundingClientRect().top;
      const index = pageElements().findIndex(
        (element) => element.getBoundingClientRect().bottom > top,
      );
      const first = pageElements()[index].getBoundingClientRect();
      const fraction = (top - first.top) / first.height;
      // Counts every frame the engine paints. A busy engine can handle the message below only
      // after the next frame, so the readings may skip frames; the count says how many.
      let painted = 0;
      let recording = true;
      const countFrame = () => {
        painted += 1;
        if (recording) requestAnimationFrame(countFrame);
      };
      requestAnimationFrame(countFrame);
      const read = () => {
        const rect = pageElements()[index].getBoundingClientRect();
        return {
          t: Math.round(performance.now()),
          frame: painted,
          height: rect.height,
          pivotY: rect.top + fraction * rect.height,
        };
      };
      const frames = [read()];
      // Read once the frame has been painted: a message posted from the frame callback is handled
      // after the frame's scroll, layout and paint steps, so it sees what the reader saw.
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        frames.push(read());
        if (recording) requestAnimationFrame(() => channel.port2.postMessage(0));
      };
      requestAnimationFrame(() => channel.port2.postMessage(0));
      const pending = [];
      for (let i = 0; i < count; i += 1) {
        pending.push(window.readingSmoke.reader.dispatch({ type }));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await Promise.all(pending);
      for (
        let i = 0;
        i < 60 && (i < 16 || viewport.firstElementChild.style.transform !== '');
        i += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      recording = false;
      return { frames, viewportTop: top };
    },
    { type, count },
  );
}

/**
 * From the moment of the request to the end, every painted frame shows the page between its old
 * and its final size, never going backwards, and no single frame covers most of the change.
 *
 * The series reads `time#paintedFrame:height`. A busy engine can paint frames between two
 * readings (#180); a step across them is several frames' progress, so only readings of
 * consecutive frames are held to the single-frame limit.
 */
function assertEasedZoom({ frames }, label, { direction = 1, inBetween = 2 } = {}) {
  // Looking along the direction of the zoom, the size only grows.
  const heights = frames.map((frame) => frame.height * direction);
  const start = heights[0];
  const end = heights[heights.length - 1];
  const span = end - start;
  const series = frames
    .map((frame, i) => `${frame.t}#${frame.frame}:${Math.round(heights[i])}`)
    .join(',');
  assert.ok(span > 20, `${label}: the zoom must change the page size (${start} to ${end})`);
  heights.forEach((height, i) => {
    assert.ok(
      height >= start - 1 && height <= end + 1,
      `${label}: frame ${i} shows height ${height}, outside ${start}..${end}: ${series}`,
    );
    if (i === 0) return;
    assert.ok(height >= heights[i - 1] - 0.5, `${label}: frame ${i} went backwards: ${series}`);
    if (frames[i].frame - frames[i - 1].frame > 1) return;
    assert.ok(
      height - heights[i - 1] <= 0.6 * span,
      `${label}: frame ${i} jumped most of the way at once: ${series}`,
    );
  });
  const isBetween = (height) => height > start + 0.05 * span && height < end - 0.05 * span;
  // While the page eases (from the last reading at the old size to the first at the new one), a
  // busy engine may paint frames that were not read, so some in-between frames go unseen. One
  // seen is still proof of easing: a zoom that jumps never paints an in-between frame.
  const easingFrom = heights.findLastIndex((height) => height <= start + 0.05 * span);
  const easingTo = heights.findIndex((height) => height >= end - 0.05 * span);
  const unseenFrames = frames
    .slice(easingFrom + 1, easingTo + 1)
    .some((frame, i) => frame.frame - frames[easingFrom + i].frame > 1);
  assert.ok(
    heights.filter(isBetween).length >= (unseenFrames ? 1 : inBetween),
    `${label}: too few in-between frames: ${series}`,
  );
}

/** The content at the top of the viewport moves smoothly from where it was to where it ends. */
function assertPivotEased({ frames }, label) {
  const ys = frames.map((frame) => frame.pivotY);
  const series = ys.map(Math.round).join(',');
  const start = ys[0];
  const end = ys[ys.length - 1];
  ys.forEach((y, i) => {
    assert.ok(
      y >= Math.min(start, end) - 2 && y <= Math.max(start, end) + 2,
      `${label}: frame ${i} shows the pivot content at ${y}, outside ${start}..${end}: ${series}`,
    );
    if (i === 0) return;
    assert.ok(
      Math.abs(y - end) <= Math.abs(ys[i - 1] - end) + 2,
      `${label}: frame ${i} moved the pivot content away from where it ends: ${series}`,
    );
  });
}
