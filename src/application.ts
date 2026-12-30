import { getName, getTauriVersion, getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { type AnnotationMenu, createAnnotationMenu } from './app/annotation-menu';
import { type BookmarkAuthority, type BookmarkStorage, loadBookmarks } from './app/bookmarks';
import { hydrateChromeIcons } from './app/chrome-icons';
import {
  type ChromePreferencesAuthority,
  type ChromePreferencesStorage,
  DEFAULT_CHROME_PREFERENCES,
  loadChromePreferences,
} from './app/chrome-preferences';
import {
  requestConfirmation,
  requestMarkdownExportRange,
  requestPageNumber,
  requestPdfPassword,
  requestPdfSaveFailure,
  requestRecoveryDraft,
  requestUnsavedDocument,
  showToast,
} from './app/dialogs';
import type { DocumentSurfaceProvider, DocumentWorkspace } from './app/document-workspace';
import { type ReaderChromeControls, setupEventListeners } from './app/dom-events';
import {
  ensureMinimumViewingSize,
  openFiles,
  openPDFFile,
  openSettings,
  reportDocumentIntakeOutcomes,
  updatePrintMenuState,
} from './app/file-actions';
import { createHighlightButton, type HighlightButton } from './app/highlight-button';
import { registerKeybindActions, toggleWindowFullScreen } from './app/keybinds';
import { createMagnifier, type Magnifier } from './app/magnifier';
import { createMarkdownConversionStatus } from './app/markdown-conversion-status';
import { createMarkdownConvertFlow } from './app/markdown-convert-flow';
import { createMarkdownExportFlow } from './app/markdown-export-flow';
import {
  createMarkupToolbar,
  leaveMarkupToolOnEscape,
  type MarkupToolbar,
} from './app/markup-toolbar';
import { createNativeMenuSync, createReaderMenu } from './app/native-menu';
import { mountPagesToCheck, type PagesToCheck } from './app/pages-to-check';
import { createPersistenceCoordinator } from './app/persistence-coordinator';
import { PresentationController } from './app/presentation-controller';
import {
  type ReaderCommandContext,
  type ReaderCommandStateInput,
  runReaderCommand,
} from './app/reader-commands';
import { createReaderSidebar, type ReaderSidebar } from './app/reader-sidebar';
import { mountRenditionProgress } from './app/rendition-progress';
import { createRotateButton, type RotateButton } from './app/rotate-button';
import { NO_ITEM_STEPPING } from './app/sidebar-item-stepping';
import { restoreReadingSessionAtStartup } from './app/startup-restoration';
import {
  type ExternalOpenPayload,
  externalOpenOptions,
  setupTauriListeners,
} from './app/tauri-events';
import { createTrackpadGestures, type TrackpadGestures } from './app/trackpad-gestures';
import {
  applyToolbarVisibility,
  applyWindowChrome,
  renderRecentFiles,
  type Surface,
  showSurface,
  surfaceShown,
  updateKeyboardHints,
  updateTabBarVisibility,
  updateUI,
} from './app/ui';
import {
  type ApplicationShutdownCoordinator,
  createApplicationShutdownCoordinator,
  type FinalSaveFailureChoice,
  registerApplicationShutdownHandlers,
} from './app/window-lifecycle';
import { debugLog } from './lib/debug-log';
import type { ViewMode } from './lib/document-features';
import { isEditableTarget } from './lib/editable-target';
import { isMacPlatform } from './lib/platform';
import type { DocumentIntake } from './reader/document-intake';
import { DEFAULT_ANNOTATION_DISPLAY_NAME } from './reader/native-pdf-editing';
import {
  type PersistedReadingSession,
  READING_SESSION_SCHEMA_VERSION,
  type ReaderAction,
  type ReaderActionOptions,
  type ReaderActions,
  type ReadingSessionSnapshot,
  readerAction,
} from './reader/reader-actions';
import {
  EMPTY_READING_SESSION,
  loadReadingSession,
  type ReadingSessionStorage,
} from './reader/reading-session-store';
import { loadRecentDocuments, type RecentDocumentAuthority } from './reader/recent-documents';
import { createRenditionCoordinator } from './reader/rendition-coordinator';
import { DEFAULT_APPEARANCE_PRESET, type FilterSettings, PRESETS } from './scripts/filters';
import { KeybindManager } from './scripts/keybind-manager';
import { type MoonightSettings, SettingsManager } from './scripts/settings';
import { SliderManager } from './scripts/sliders';

interface AppInfo {
  name: string;
  version: string;
  tauriVersion: string;
}

export interface ApplicationModules {
  markdownConverter?: import('./reader/markdown-rendition').MarkdownConverter;
  pdfSaveAdapter?: import('./reader/native-pdf-editing').NativePdfSaveAdapter;
  recoveryDraftAdapter?: import('./reader/recovery-drafts').RecoveryDraftAdapter;
  browserPrintAdapter: typeof import('./app/browser-print-adapter').browserPrintAdapter;
  externalLinkAdapter: import('./reader/reader-actions').ExternalLinkAdapter;
  createDocumentIntakeRuntime: typeof import('./app/document-intake-runtime').createDocumentIntakeRuntime;
  createDocumentWorkspace: typeof import('./app/document-workspace').createDocumentWorkspace;
  createDocumentSurface: DocumentSurfaceProvider;
  createReadingSessionStorage: typeof import('./app/reading-session-storage').createReadingSessionStorage;
  createRecentDocumentStorage: typeof import('./app/recent-document-storage').createRecentDocumentStorage;
  createChromePreferencesStorage?: () => ChromePreferencesStorage;
  createBookmarkStorage?: () => BookmarkStorage;
  createReaderActions: typeof import('./reader/reader-actions').createReaderActions;
}

let documentWorkspace: DocumentWorkspace | null = null;
let documentIntake: DocumentIntake | null = null;
let startupDocumentIntake: DocumentIntake | null = null;
let applicationShutdown: ApplicationShutdownCoordinator | null = null;

// Global slider manager instance
let sliderManager: SliderManager | null = null;
let readerChrome: ReaderChromeControls | null = null;

/** The Reading Session's active Document, if one is open. */
const activeSessionDocument = (snapshot: ReadingSessionSnapshot | undefined) =>
  snapshot?.documents.find(({ filePath }) => filePath === snapshot.activeDocumentPath);

const showActiveAppearance = (snapshot: ReadingSessionSnapshot): void => {
  const activeDocument = activeSessionDocument(snapshot);
  if (activeDocument?.visualState) {
    readerChrome?.showAppearance(
      activeDocument.filePath,
      activeDocument.visualState.filterSettings,
    );
  }
};

// Global settings manager instance
let settingsManager: SettingsManager | null = null;
let currentSettings: MoonightSettings | null = null;
let readerActions: ReaderActions | null = null;
let readingSessionStorage: ReadingSessionStorage | null = null;
let restoredReadingSession: PersistedReadingSession | null = null;
let recentDocumentAuthority: RecentDocumentAuthority | null = null;
let chromePreferences: ChromePreferencesAuthority | null = null;
let bookmarks: BookmarkAuthority | null = null;
let readerSidebar: ReaderSidebar | null = null;
let markupToolbar: MarkupToolbar | null = null;
let magnifier: Magnifier | null = null;
let trackpadGestures: TrackpadGestures | null = null;
let highlightButton: HighlightButton | null = null;
let rotateButton: RotateButton | null = null;
let annotationMenu: AnnotationMenu | null = null;

/** The toolbar controls that re-read the active Document on session and rendering changes. */
const refreshReaderControls = (): void => {
  for (const control of [
    readerSidebar,
    markupToolbar,
    highlightButton,
    rotateButton,
    annotationMenu,
  ]) {
    control?.refresh();
  }
};

// Global keybind manager instance
let keybindManager: KeybindManager | null = null;
/** The effective keybinds, which the native menu shows as accelerators. */
let activeKeybinds: MoonightSettings['keybinds'] | undefined;
let presentationController: PresentationController | null = null;
let readerCommandContext: ReaderCommandContext | null = null;
let windowFullScreen = false;
/** View ▸ Show Tab Bar: app-run state, never persisted. */
let tabBarKeptShown = false;

/** Shows the tab bar for two or more Documents, or for one after View ▸ Show Tab Bar. */
const showTabBar = (documentCount: number): void =>
  updateTabBarVisibility(documentCount, tabBarKeptShown);

const readerMenuState = (): ReaderCommandStateInput => {
  const snapshot = readerActions?.snapshot();
  const activeDocument = activeSessionDocument(snapshot);
  const rendering = documentWorkspace?.activeRenderingState() ?? null;
  const live = rendering && rendering.filePath === activeDocument?.filePath ? rendering : null;
  return {
    documentCount: snapshot?.documents.length ?? 0,
    openDocuments: (snapshot?.documents ?? []).map((document) => {
      const active = document.filePath === snapshot?.activeDocumentPath;
      const state = documentWorkspace?.documentPageState(document.filePath) ?? null;
      return {
        name: document.filePath.split(/[\\/]/).pop() || document.title,
        currentPage: state?.currentPage ?? document.readingPosition.page,
        pageCount: state?.pageCount ?? 0,
        active,
      };
    }),
    activeDocument: activeDocument
      ? {
          viewMode: activeDocument.visualState?.viewMode ?? live?.viewMode ?? getInitialViewMode(),
          filterSettings: activeDocument.visualState?.filterSettings ?? getInitialFilterSettings(),
          currentPage: live?.currentPage ?? 0,
          pageCount: live?.totalPages ?? 0,
        }
      : null,
    preferences: chromePreferences?.snapshot() ?? DEFAULT_CHROME_PREFERENCES,
    markup: documentWorkspace?.activeMarkup() ?? null,
    fullScreen: windowFullScreen,
    canGoBack: readerActions?.canGoBack() ?? false,
    canGoForward: readerActions?.canGoForward() ?? false,
    tabBarKeptShown,
    textFieldFocused: isEditableTarget(document.activeElement),
    itemStepping: readerSidebar?.itemStepping() ?? NO_ITEM_STEPPING,
    annotationSelected: (documentWorkspace?.selectedAnnotation() ?? null) !== null,
    currentPageBookmarked:
      activeDocument !== undefined &&
      (live?.currentPage ?? 0) > 0 &&
      (bookmarks?.has(activeDocument.filePath, live?.currentPage ?? 0) ?? false),
    magnifierVisible: magnifier?.visible() ?? false,
    textSelected: documentWorkspace?.hasTextSelection() ?? false,
    renditionBusy: renditions.activity().status === 'running',
    markdownConversion: conversionStatus.current(),
    keybinds: activeKeybinds,
  };
};

// The native View, Go and Tools menus (reader-commands.ts).
const readerMenu = createReaderMenu({
  nativeMenu: createNativeMenuSync((command, args) => invoke(command, args)),
  stateInput: readerMenuState,
  context: () => readerCommandContext,
});
const syncReaderMenu = (): void => {
  conversionStatus.update();
  offerAutomaticConversion();
  void readerMenu.sync();
};

/**
 * Runs a command for the toolbar or a shortcut. Only native menu clicks go
 * through `readerMenu.run`, which also accounts for the clicked item's own mark.
 */
const runCommand = async (id: string): Promise<boolean> => {
  const context = readerCommandContext;
  if (!context) return false;
  try {
    return await runReaderCommand(id, context);
  } finally {
    syncReaderMenu();
  }
};

const refreshWindowFullScreen = async (): Promise<void> => {
  try {
    windowFullScreen = await getCurrentWebviewWindow().isFullscreen();
  } catch (error) {
    console.error('Failed to read the full screen state:', error);
  }
  syncReaderMenu();
};

// Detect if we're on macOS
const isMac = isMacPlatform();

/** Loads the effective keybinds into the shortcuts and the native menu accelerators. */
const applyKeybinds = (settings: MoonightSettings): void => {
  // Override Settings keybind for macOS with Cmd+,
  if (isMac && settings.keybinds.Settings) {
    settings.keybinds.Settings.binds = ['Cmd+,'];
  }
  keybindManager?.loadFromSettings(settings);
  activeKeybinds = settings.keybinds;
  const shortcut = (id: string) => {
    const bind = settings.keybinds[id]?.binds[0];
    return bind && keybindManager ? keybindManager.formatForDisplay(bind) : null;
  };
  updateKeyboardHints({ openFile: shortcut('OpenFile'), print: shortcut('Print') });
  syncReaderMenu();
};

debugLog('Platform:', navigator.platform, 'isMac:', isMac);

const acceptsReaderWork = (): boolean => !applicationShutdown?.isShutdownRequested();

const dispatchReaderActionOutcome = async (action: ReaderAction, options?: ReaderActionOptions) => {
  const actions = readerActions;
  if (!actions) {
    return {
      status: 'failure' as const,
      error: new Error('Reader Actions are unavailable'),
      revision: 0,
    };
  }
  if (!acceptsReaderWork()) {
    return { status: 'no-op' as const, revision: actions.snapshot().revision };
  }
  const saving = action.type === 'saveDocument' || action.type === 'saveDocumentAs';
  const query = saving ? actions.query(action.filePath) : null;
  const outcome = await actions.dispatch(action, options);
  // A save changes the saved file without necessarily changing anything else.
  if (saving) syncReaderMenu();
  if (saving && query?.isCurrent() && outcome.status === 'failure') {
    const title =
      actions.snapshot().documents.find((item) => item.filePath === query.filePath)?.title ?? 'PDF';
    const choice = await requestPdfSaveFailure(
      title,
      String(outcome.error),
      () => acceptsReaderWork() && query.isCurrent() && !options?.isCancelled?.(),
    );
    if (!query.isCurrent() || options?.isCancelled?.())
      return { status: 'superseded' as const, revision: actions.snapshot().revision };
    if (choice !== 'cancel') {
      const recovery = await actions.dispatch(
        {
          type: choice === 'reload' ? 'discardAndReloadDocument' : 'saveDocumentAs',
          filePath: query.filePath,
        },
        options,
      );
      if (recovery.status === 'failure') showToast(String(recovery.error), 'error');
      return recovery;
    }
    return { status: 'no-op' as const, revision: actions.snapshot().revision };
  }
  return outcome;
};

async function getAppInfo(): Promise<AppInfo> {
  try {
    const [name, version, tauriVersion] = await Promise.all([
      getName(),
      getVersion(),
      getTauriVersion(),
    ]);

    return { name, version, tauriVersion };
  } catch (error) {
    console.error('Failed to get app info:', error);
    return { name: 'Monight', version: 'Unknown', tauriVersion: 'Unknown' };
  }
}

const applyWindowAfterOpen = async (): Promise<void> => {
  await ensureMinimumViewingSize({
    fillAvailableHeight: currentSettings?.general.maximizeOnOpen ?? false,
  });
};

const refreshAfterOpen = async (): Promise<void> => {
  const documentCount = readerActions?.snapshot().documents.length ?? 0;
  const hasDocument = documentCount > 0;
  showTabBar(documentCount);
  await updatePrintMenuState(hasDocument);
  await applyWindowAfterOpen();
};

const openPdfAndRefresh = async (): Promise<void> => {
  const opened = await openPDFFile(documentIntake);
  if (opened > 0) {
    await refreshAfterOpen();
  }
};

const getInitialFilterSettings = (): FilterSettings => {
  if (!currentSettings) {
    return { ...PRESETS[DEFAULT_APPEARANCE_PRESET] };
  }

  if (currentSettings.general.rememberLastFilter && currentSettings.lastFilter) {
    return { ...currentSettings.lastFilter };
  }

  const preset = PRESETS[currentSettings.general.defaultDarkMode];
  return { ...(preset ?? PRESETS[DEFAULT_APPEARANCE_PRESET]) };
};

const getInitialViewMode = (): ViewMode => {
  if (!currentSettings) {
    return 'single';
  }

  return currentSettings.general.defaultViewMode ?? 'single';
};

let lastFilterSaveTimer: number | null = null;

const getActivePresentation = () => documentWorkspace?.activePresentation() ?? null;

const goToPage = async (page: number, options?: ReaderActionOptions): Promise<void> => {
  const outcome = await dispatchReaderActionOutcome({ type: 'goToPage', page }, options);
  if (outcome?.status === 'failure') throw outcome.error;
};

/** The one place Markdown conversion work is scheduled, cancelled and reported. */
const renditions = createRenditionCoordinator();

/** The list of pages to check after an export; mounted once the page exists. */
let pagesToCheck: ReturnType<typeof mountPagesToCheck> = null;

const activeConvertible = () => {
  const document = activeSessionDocument(readerActions?.snapshot());
  if (!document) return null;
  return {
    filePath: document.filePath,
    title: document.title,
    pageCount: documentWorkspace?.documentPageState(document.filePath)?.pageCount ?? 0,
  };
};

/** File ▸ Export as Markdown…: choose pages and a file, then convert with progress. */
const exportAsMarkdown = createMarkdownExportFlow({
  coordinator: renditions,
  activeDocument: activeConvertible,
  query: (filePath) => readerActions?.query(filePath),
  requestRange: ({ pageCount, fileName, signal }) =>
    requestMarkdownExportRange({ pageCount, fileName, signal }),
  requestPassword: ({ fileName, reason, signal }) => requestPdfPassword(fileName, reason, signal),
  notify: showToast,
  showPagesToCheck: (list: PagesToCheck) => pagesToCheck?.show(list),
  record: (filePath, result) => conversionStatus.record(filePath, result),
});

/** Tools ▸ Convert All Pages to Markdown. */
const convertToMarkdown = createMarkdownConvertFlow({
  coordinator: renditions,
  activeDocument: activeConvertible,
  query: (filePath) => readerActions?.query(filePath),
  notify: showToast,
  showPagesToCheck: (list: PagesToCheck) => pagesToCheck?.show(list),
  record: (filePath, result) => conversionStatus.record(filePath, result),
  recordStopped: (filePath) => conversionStatus.recordStopped(filePath),
});

/** Whether that command has anything left to do for the active Document. */
const conversionStatus = createMarkdownConversionStatus({
  coordinator: renditions,
  activeDocument: () => {
    const filePath = readerActions?.snapshot().activeDocumentPath;
    const query = filePath ? readerActions?.query(filePath) : null;
    const version = query?.savedVersion();
    if (!filePath || !query || !version) return null;
    return { filePath, version, missingPages: () => query.missingMarkdownPages() };
  },
  onChange: () => syncReaderMenu(),
});

/** Tells the Rendition coordinator which Document is being read; it decides what to do. */
const offerAutomaticConversion = (): void => {
  const filePath = readerActions?.snapshot().activeDocumentPath;
  const query = filePath ? readerActions?.query(filePath) : null;
  const version = query?.savedVersion();
  renditions.automatic.setActiveDocument(
    filePath && query && version
      ? {
          documentPath: filePath,
          version,
          convert: (request) => query.convertMarkdownAutomatically(request),
        }
      : null,
  );
};
// Its pages may be stored now.
renditions.automatic.onRunEnded((filePath) => conversionStatus.invalidate(filePath));

const dispatchReaderAction = async (action: ReaderAction): Promise<void> => {
  const outcome = await dispatchReaderActionOutcome(action);
  if (outcome?.status === 'failure') {
    if (action.type === 'saveDocument' || action.type === 'saveDocumentAs') {
      showToast(String(outcome.error), 'error');
      return;
    }
    if (action.type === 'printDocument') {
      console.error('Print error:', outcome.error);
      showToast(
        `Failed to print: ${outcome.error instanceof Error ? outcome.error.message : 'Unknown error'}`,
        'error',
      );
      return;
    }
    throw outcome.error;
  }
  if (action.type === 'printDocument' && outcome?.status === 'no-op') {
    showToast('No PDF is currently open.', 'error');
  }
  if (action.type === 'setFilterSettings' && outcome?.status === 'committed') {
    scheduleLastFilterSave(action.filterSettings);
  }
};

const rememberRecentDocument = (filePath: string, title: string): void => {
  recentDocumentAuthority?.record({ filePath, title, openedAt: Date.now() });
};

const clearRecentFiles = async (): Promise<void> => {
  if (!acceptsReaderWork()) return;
  recentDocumentAuthority?.clear();
  await recentDocumentAuthority?.flush();
};

const openRecentFile = async (filePath: string): Promise<void> => {
  if (!documentIntake) return;
  try {
    await openFiles([filePath], {
      intake: documentIntake,
    });
    await presentSurface('reader');
    await refreshAfterOpen();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (!message.includes('Password entry cancelled')) {
      showToast(`Could not open Recent Document: ${message}`, 'error');
    }
  }
};

const scheduleLastFilterSave = (settings: FilterSettings): void => {
  const manager = settingsManager;
  if (!manager || !currentSettings?.general.rememberLastFilter) return;

  currentSettings = { ...currentSettings, lastFilter: settings };

  if (lastFilterSaveTimer !== null) {
    clearTimeout(lastFilterSaveTimer);
  }

  lastFilterSaveTimer = window.setTimeout(async () => {
    try {
      await manager.set('lastFilter', settings);
    } catch (error) {
      console.error('Failed to save last filter settings:', error);
    } finally {
      lastFilterSaveTimer = null;
    }
  }, 250);
};

const persistence = createPersistenceCoordinator({
  readerActions: () => readerActions,
  recentDocuments: () => recentDocumentAuthority,
  activeReadingPosition: () => documentWorkspace?.activeReadingPosition() ?? null,
  shouldPersistReadingSession: () =>
    Boolean(readingSessionStorage && currentSettings?.general.restorePreviousSession),
});

const chooseAfterFinalSaveFailure = async (): Promise<FinalSaveFailureChoice> =>
  (await requestConfirmation({
    title: 'Changes not saved',
    message: 'Monight could not save the latest Reading Session or Recent Documents.',
    confirmLabel: 'Retry save',
    cancelLabel: 'Quit without saving',
    dismissible: false,
  }))
    ? 'retry'
    : 'discard';

/**
 * The window chrome of each surface. The launch screen and the reader are for
 * interaction, so they keep the title-bar buttons. The loading screen is only
 * watched: the painted mark alone in a transparent window, with no buttons or shadow.
 */
const WINDOW_CHROME: Readonly<Record<Surface, { controls: boolean; shadow: boolean }>> = {
  launch: { controls: true, shadow: true },
  loading: { controls: false, shadow: false },
  reader: { controls: true, shadow: true },
};

/** Shows one surface with its window chrome. */
const presentSurface = async (surface: Surface): Promise<void> => {
  if (surfaceShown(surface)) return;
  showSurface(surface);
  try {
    await invoke('set_window_chrome', WINDOW_CHROME[surface]);
  } catch (error) {
    console.error('Failed to update window controls:', error);
  }
};

const restoreStartupReadingSession = async (
  payloads: readonly ExternalOpenPayload[],
): Promise<number> => {
  if (!startupDocumentIntake) return 0;
  const session = currentSettings?.general.restorePreviousSession
    ? (restoredReadingSession ?? EMPTY_READING_SESSION)
    : EMPTY_READING_SESSION;
  if (session.documents.length === 0 && payloads.length === 0) return 0;

  // A visible WebView is required for EmbedPDF to publish layout frames during
  // restoration, so the window shows the loading screen at its created size
  // while the reader restores hidden behind it.
  if (!applicationShutdown?.isShutdownRequested()) {
    await presentSurface('loading');
    const currentWindow = getCurrentWebviewWindow();
    await currentWindow.show();
    await currentWindow.setFocus();
  }

  const result = await restoreReadingSessionAtStartup({
    intake: startupDocumentIntake,
    session,
    explicitRequests: payloads.map((payload) => ({
      paths: payload.files,
      ...externalOpenOptions(payload),
    })),
    onForegroundReady: async () => {
      if (applicationShutdown?.isShutdownRequested()) return;
      const documentCount = readerActions?.snapshot().documents.length ?? 0;
      const hasDocument = documentCount > 0;
      showTabBar(documentCount);
      await updatePrintMenuState(hasDocument);
      // The window grows while the loading screen still covers it, so the
      // reading-size window only ever shows the Document.
      await applyWindowAfterOpen();
      await presentSurface('reader');
      await getCurrentWebviewWindow().setFocus();
      // A restored Document is already in the session, so opening it may announce nothing.
      syncReaderMenu();
    },
    pruneDocument: async (filePath) => {
      const outcome = await readerActions?.dispatch({ type: 'removeDocument', filePath });
      if (outcome?.status === 'failure') throw outcome.error;
    },
    reportFailure: (message) => showToast(message, 'error'),
  });
  reportDocumentIntakeOutcomes(result.explicitRequestResult);
  syncReaderMenu();
  const documentCount = readerActions?.snapshot().documents.length ?? 0;
  const hasDocument = documentCount > 0;
  showTabBar(documentCount);
  await updatePrintMenuState(hasDocument);

  return readerActions?.snapshot().documents.length ?? 0;
};

function createTransientBookmarkStorage(): BookmarkStorage {
  let stored: unknown;
  return {
    read: async () => stored,
    write: async (value) => {
      stored = value;
    },
  };
}

function createTransientChromePreferencesStorage(): ChromePreferencesStorage {
  let stored: unknown;
  return {
    read: async () => stored,
    write: async (preferences) => {
      stored = preferences;
    },
  };
}

function mountReaderSidebar(
  preferences: ChromePreferencesAuthority,
  defaultVisualState: () => { filterSettings: FilterSettings },
): ReaderSidebar | null {
  const root = document.getElementById('reader-sidebar');
  const toggle = document.getElementById('sidebar-toggle');
  const modeToggle = document.getElementById('sidebar-mode-toggle');
  const modeMenu = document.getElementById('sidebar-mode-menu');
  const search = document.getElementById('toolbar-search');
  if (
    !root ||
    !(toggle instanceof HTMLButtonElement) ||
    !(modeToggle instanceof HTMLButtonElement) ||
    !modeMenu
  ) {
    return null;
  }
  const sidebar = createReaderSidebar({
    elements: {
      root,
      toggle,
      modeToggle,
      modeMenu,
      ...(search instanceof HTMLInputElement ? { search } : {}),
    },
    preferences,
    dispatchReaderAction,
    onItemsChange: () => syncReaderMenu(),
    bookmarks: () => bookmarks,
    revealAnnotation: (filePath, annotationId) =>
      documentWorkspace?.revealAnnotation(filePath, annotationId),
    activeDocument: () => {
      const active = activeSessionDocument(readerActions?.snapshot());
      const rendering = documentWorkspace?.activeRenderingState();
      if (!active || !rendering || rendering.filePath !== active.filePath) return null;
      const { filePath, visualState } = active;
      return {
        filePath,
        pageCount: rendering.totalPages,
        currentPage: rendering.currentPage,
        filterSettings: visualState?.filterSettings ?? defaultVisualState().filterSettings,
        query: readerActions?.query(filePath) ?? null,
        interactiveSearch: documentWorkspace?.interactiveSearch(filePath) ?? null,
        ...(rendering.pageRotations ? { pageRotations: rendering.pageRotations } : {}),
      };
    },
  });
  sidebar.refresh();
  return sidebar;
}

function mountHighlightButton(preferences: ChromePreferencesAuthority): HighlightButton | null {
  const button = document.getElementById('highlight-button');
  const menuToggle = document.getElementById('highlight-menu-toggle');
  const menu = document.getElementById('highlight-menu');
  if (!(button instanceof HTMLButtonElement) || !(menuToggle instanceof HTMLButtonElement) || !menu)
    return null;
  return createHighlightButton({
    elements: { button, menuToggle, menu },
    preferences,
    activeMarkup: () => documentWorkspace?.activeMarkup() ?? null,
    setActiveTool: (toolId, defaults) =>
      documentWorkspace?.setActiveAnnotationTool(toolId, defaults),
    markupSelection: (toolId, defaults) =>
      documentWorkspace?.markupSelection(toolId, defaults) ?? false,
  });
}

function mountRotateButton(): RotateButton | null {
  const slot = document.getElementById('rotate-control');
  if (!slot) return null;
  return createRotateButton({
    slot,
    activeMarkup: () => documentWorkspace?.activeMarkup() ?? null,
    runCommand: runCommand,
  });
}

function mountAnnotationMenu(): AnnotationMenu | null {
  const element = document.getElementById('annotation-menu');
  if (!element) return null;
  return createAnnotationMenu({
    element,
    selectedAnnotation: () => documentWorkspace?.selectedAnnotation() ?? null,
    dispatchReaderAction: async (action) => {
      const outcome = await readerActions?.dispatch(action);
      if (outcome?.status === 'failure') showToast(String(outcome.error), 'error');
    },
  });
}

function mountMarkupToolbar(preferences: ChromePreferencesAuthority): MarkupToolbar | null {
  const bar = document.getElementById('markup-toolbar');
  const toggle = document.getElementById('markup-toolbar-toggle');
  if (!bar || !(toggle instanceof HTMLButtonElement)) return null;
  return createMarkupToolbar({
    elements: { bar, toggle },
    preferences,
    activeMarkup: () => documentWorkspace?.activeMarkup() ?? null,
    setActiveTool: (toolId) => documentWorkspace?.setActiveAnnotationTool(toolId),
  });
}

export async function initializeApplication(modules: ApplicationModules): Promise<void> {
  const currentWindow = getCurrentWebviewWindow();
  const shutdown = createApplicationShutdownCoordinator({
    prepareShutdown: async () => {
      await documentIntake?.quiesce();
      if (readerActions?.hasUnsavedPdfWork()) {
        await presentSurface('reader');
        await currentWindow.show();
        await currentWindow.setFocus();
      }
      return (await readerActions?.prepareShutdown()) ?? true;
    },
    canShutdown: () => readerActions?.isShutdownPrepared() ?? true,
    flush: async () => {
      // Quitting stops a running export, so no partial file is left behind.
      await renditions.cancelAll();
      await documentIntake?.quiesce();
      // Chrome preferences are best-effort and never hold up quitting.
      await chromePreferences?.flush().catch(() => undefined);
      await bookmarks?.flush().catch(() => undefined);
      await persistence.flush();
    },
    chooseAfterFailure: chooseAfterFinalSaveFailure,
    closeMainWindow: () => currentWindow.destroy(),
    quitApplication: async () => {
      await invoke('complete_application_quit');
    },
    onShutdownCancelled: () => {
      readerActions?.cancelShutdown();
      documentIntake?.resumeAccepting();
      const container = document.getElementById('pdf-container');
      if (container) container.inert = false;
    },
    onShutdownStarted: () => {
      const container = document.getElementById('pdf-container');
      if (container) container.inert = true;
      documentIntake?.interrupt();
      documentIntake?.stopAccepting();
      if (lastFilterSaveTimer !== null) {
        clearTimeout(lastFilterSaveTimer);
        lastFilterSaveTimer = null;
      }
    },
  });
  applicationShutdown = shutdown;

  try {
    await registerApplicationShutdownHandlers({
      mainWindow: currentWindow,
      listen,
      takePendingApplicationQuit: () => invoke<boolean>('take_application_quit_request'),
      coordinator: shutdown,
    });
    await invoke('complete_frontend_lifecycle_registration');
    debugLog('Initializing app...');

    // Initialize settings manager
    settingsManager = new SettingsManager();
    const settings = await settingsManager.load();
    currentSettings = settings;
    renditions.automatic.setEnabled(settings.general.convertAutomatically);
    recentDocumentAuthority = await loadRecentDocuments(
      modules.createRecentDocumentStorage(settingsManager),
      {
        onPersistenceError: (error) => {
          console.error('Recent Documents persistence failed:', error);
          showToast('Recent Documents could not be saved. Monight will retry.', 'error');
        },
        onChanged: renderRecentFiles,
      },
    );
    renderRecentFiles(recentDocumentAuthority.snapshot());
    chromePreferences = await loadChromePreferences(
      modules.createChromePreferencesStorage?.() ?? createTransientChromePreferencesStorage(),
      {
        onPersistenceError: (error) =>
          console.error('Chrome preferences persistence failed:', error),
      },
    );
    applyToolbarVisibility(document, chromePreferences.snapshot().toolbarVisible);
    chromePreferences.observe((preferences) => {
      applyToolbarVisibility(document, preferences.toolbarVisible);
      showTabBar(readerActions?.snapshot().documents.length ?? 0);
      syncReaderMenu();
    });
    bookmarks = await loadBookmarks(
      modules.createBookmarkStorage?.() ?? createTransientBookmarkStorage(),
      {
        onPersistenceError: (error) => console.error('Bookmarks persistence failed:', error),
      },
    );
    bookmarks.observe(() => {
      syncReaderMenu();
      readerSidebar?.refresh();
    });
    readingSessionStorage = modules.createReadingSessionStorage(settingsManager);
    try {
      restoredReadingSession = await loadReadingSession(readingSessionStorage);
    } catch (error) {
      console.error('Reading Session migration failed; legacy data was retained:', error);
      restoredReadingSession = {
        schemaVersion: READING_SESSION_SCHEMA_VERSION,
        activeDocumentPath: null,
        documents: [],
      };
    }
    if (!settings.general.restorePreviousSession) {
      restoredReadingSession = EMPTY_READING_SESSION;
    }
    debugLog('Settings loaded:', settings);

    const defaultVisualState = () => ({
      filterSettings: getInitialFilterSettings(),
      zoomIntent: { kind: 'actual-size' as const },
      viewMode: getInitialViewMode(),
    });
    const initialReadingSession = restoredReadingSession ?? EMPTY_READING_SESSION;
    const displayChanges = new EventTarget();
    let displayChangeTimer: ReturnType<typeof setTimeout> | undefined;
    // A drag can deliver many move/resize events before the window settles.
    const scheduleDisplayChange = () => {
      clearTimeout(displayChangeTimer);
      displayChangeTimer = setTimeout(() => displayChanges.dispatchEvent(new Event('change')), 100);
    };
    const createSurface = modules.createDocumentSurface({
      actualSizeDisplay: {
        readZoom: () => invoke<number | null>('actual_size_zoom'),
        onChange(listener) {
          displayChanges.addEventListener('change', listener);
          return () => displayChanges.removeEventListener('change', listener);
        },
      },
      requestPassword: requestPdfPassword,
      getAnnotationDisplayName: () =>
        currentSettings?.general.annotationDisplayName ?? DEFAULT_ANNOTATION_DISPLAY_NAME,
    });
    documentWorkspace = modules.createDocumentWorkspace({
      dispatchReaderAction: dispatchReaderActionOutcome,
      dispatchAcceptedIntakeAction: async (action, options) => {
        if (!readerActions) throw new Error('Reader Actions are unavailable');
        return readerActions.dispatch(action, options);
      },
      acceptsReaderActions: acceptsReaderWork,
      captureRecoveryDraft: async (filePath) =>
        (await readerActions?.captureRecoveryDraft(filePath)) ?? {
          status: 'no-op',
          revision: 0,
        },
      autosaveDocument: async (filePath) =>
        (await readerActions?.dispatch({ type: 'saveDocument', filePath })) ?? {
          status: 'no-op',
          revision: 0,
        },
      snapshot: () => readerActions?.snapshot() ?? { ...initialReadingSession, revision: 0 },
      isDocumentOpen: (filePath) => readerActions?.isDocumentOpen(filePath) ?? false,
      defaultVisualState,
      createSurface,
      pdfSaveAdapter: modules.pdfSaveAdapter,
      recoveryDraftAdapter: modules.recoveryDraftAdapter,
      chooseRecoveryDraft: requestRecoveryDraft,
      reportError: (message) => showToast(message, 'error'),
      documentOpened: rememberRecentDocument,
      activeDocumentChanged: async () => {
        // The loading screen holds the window until startup has fitted it for the Document.
        if (!surfaceShown('loading')) await presentSurface('reader');
      },
      renderingStateChanged: () => {
        if (!readerActions || !documentWorkspace) return;
        updateUI(readerActions.snapshot(), documentWorkspace.activeRenderingState());
        refreshReaderControls();
        syncReaderMenu();
      },
    });

    readerActions = modules.createReaderActions({
      initialSession: initialReadingSession,
      // A note still being typed (⌘S, ⌃Tab, ⌘W or Quit with its field focused) is
      // committed to its own Document first, so it is never dropped or misrouted.
      commitPendingEdits: () => annotationMenu?.commitPendingNote(),
      defaultVisualState: defaultVisualState(),
      projection: {
        ...documentWorkspace.projection,
        exitPresentation: async (options) =>
          (await presentationController?.exit(options)) ?? undefined,
      },
      externalLinkAdapter: modules.externalLinkAdapter,
      printAdapter: modules.browserPrintAdapter,
      markdownConverter: modules.markdownConverter,
      pdfSaveAdapter: modules.pdfSaveAdapter,
      recoveryDraftAdapter: modules.recoveryDraftAdapter,
      chooseUnsavedDocument: requestUnsavedDocument,
      saveEditsOnClose: true,
      reopenDocument: async (filePath) => {
        if (!documentIntake) throw new Error('Document Intake is unavailable');
        await openFiles([filePath], {
          intake: documentIntake,
        });
        await presentSurface('reader');
        await refreshAfterOpen();
      },
      persist: async (snapshot) => {
        if (currentSettings?.general.restorePreviousSession) {
          await readingSessionStorage?.write(snapshot);
        }
      },
    });
    startupDocumentIntake = modules.createDocumentIntakeRuntime({
      runtime: documentWorkspace.intakeRuntime,
      canonicalizeDocumentPaths: async (paths) => {
        if (!readerActions) throw new Error('Reader Actions are unavailable');
        const outcome = await readerActions.canonicalizeDocumentPaths(paths);
        if (outcome.status === 'failure') throw outcome.error;
      },
    });
    documentIntake = startupDocumentIntake;
    if (shutdown.isShutdownRequested()) {
      documentIntake.interrupt();
      documentIntake.stopAccepting();
    }
    readerSidebar = mountReaderSidebar(chromePreferences, defaultVisualState);
    markupToolbar = mountMarkupToolbar(chromePreferences);
    highlightButton = mountHighlightButton(chromePreferences);
    rotateButton = mountRotateButton();
    annotationMenu = mountAnnotationMenu();
    leaveMarkupToolOnEscape({
      activeMarkup: () => documentWorkspace?.activeMarkup() ?? null,
      setActiveTool: (toolId) => documentWorkspace?.setActiveAnnotationTool(toolId),
      presentationActive: () => presentationController?.isActive() ?? false,
    });
    renditions.subscribe(() => syncReaderMenu());
    mountRenditionProgress({
      coordinator: renditions,
      restoreFocus: () => document.getElementById('pdf-container')?.focus({ preventScroll: true }),
    });
    pagesToCheck = mountPagesToCheck({
      goTo: (filePath, page) => {
        const active = activeSessionDocument(readerActions?.snapshot());
        if (active?.filePath !== filePath) {
          showToast('Switch to that Document to go to its pages.', 'info');
          return;
        }
        void dispatchReaderAction({ type: 'goToPage', page, recordHistory: true });
      },
      restoreFocus: () => document.getElementById('pdf-container')?.focus({ preventScroll: true }),
    });
    readerActions.observe((snapshot) => {
      // Closing a Document stops its export; switching to another one does not.
      renditions.documentsChanged(snapshot.documents.map((entry) => entry.filePath));
      conversionStatus.documentsChanged(snapshot.documents.map((entry) => entry.filePath));
      documentWorkspace?.project(snapshot);
      const hasDocument = snapshot.documents.length > 0;
      if (!hasDocument) {
        magnifier?.hide();
        void presentSurface('launch');
      }
      updateUI(snapshot, documentWorkspace?.activeRenderingState() ?? null);
      refreshReaderControls();
      showActiveAppearance(snapshot);
      showTabBar(snapshot.documents.length);
      void updatePrintMenuState(hasDocument);
      syncReaderMenu();
    });
    documentWorkspace.project(readerActions.snapshot());
    if (modules.pdfSaveAdapter) {
      document.addEventListener(
        'keydown',
        (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            event.stopImmediatePropagation();
            void dispatchReaderAction({ type: event.shiftKey ? 'saveDocumentAs' : 'saveDocument' });
          }
        },
        true,
      );
      window.addEventListener('beforeunload', (event) => {
        if (readerActions?.hasUnsavedPdfWork() && !readerActions.isShutdownPrepared()) {
          event.preventDefault();
          event.returnValue = '';
        }
      });
    }

    presentationController = new PresentationController({
      getActivePresentation,
      onStateChanged: () => {
        magnifier?.refresh();
        if (readerActions && documentWorkspace) {
          updateUI(readerActions.snapshot(), documentWorkspace.activeRenderingState());
        }
        void refreshWindowFullScreen();
      },
    });

    const pageArea = document.getElementById('pdf-container');
    if (pageArea) {
      magnifier = createMagnifier({
        host: pageArea,
        isSlideshow: () => presentationController?.isActive() ?? false,
      });
      magnifier.observe(syncReaderMenu);
      trackpadGestures = createTrackpadGestures({
        host: pageArea,
        isMac: isMacPlatform,
        isSlideshow: () => presentationController?.isActive() ?? false,
        dispatch: dispatchReaderAction,
        viewMode: () => documentWorkspace?.activeRenderingState()?.viewMode ?? null,
      });
    }

    // Initialize slider manager
    sliderManager = new SliderManager((filterSettings) => {
      void dispatchReaderAction(readerAction.setFilterSettings(filterSettings));
    });

    // Initialize keybind manager
    keybindManager = new KeybindManager(isMac);

    const updateReaderUI = () => {
      if (readerActions && documentWorkspace) {
        updateUI(readerActions.snapshot(), documentWorkspace.activeRenderingState());
      }
    };
    const updateTabBar = () => showTabBar(readerActions?.snapshot().documents.length ?? 0);

    // Register all action handlers
    registerKeybindActions({
      keybindManager,
      getReadingSessionSnapshot: () => {
        if (!readerActions) throw new Error('Reader Actions are unavailable');
        return readerActions.snapshot();
      },
      getActivePageCount: async () => (await readerActions?.query()?.metadata())?.pageCount ?? 0,
      openPdfAndRefresh,
      openSettings,
      updateTabBarVisibility: updateTabBar,
      updateUI: updateReaderUI,
      goToPage,
      runReaderCommand: runCommand,
      dispatchReaderAction,
    });

    applyKeybinds(settings);
    debugLog('KeybindManager initialized with settings keybinds');

    // Get app information
    const info = await getAppInfo();

    // Update version display
    const versionElement = document.getElementById('version-info');
    if (versionElement) {
      versionElement.textContent = `v${info.version} • Tauri ${info.tauriVersion}`;
    }

    applyWindowChrome(document, isMac);
    hydrateChromeIcons(document);

    // Setup event listeners
    readerChrome = setupEventListeners({
      sliderManager,
      keybindManager,
      openPdfAndRefresh,
      activateDocument: async (filePath) => {
        await dispatchReaderActionOutcome({ type: 'activateDocument', filePath });
      },
      openRecentFile,
      clearRecentFiles,
      dispatchReaderAction,
    });
    if (readerActions) showActiveAppearance(readerActions.snapshot());

    // Native View, Go and Tools items go through the same toolbar entry points.
    const preferencesForCommands = chromePreferences;
    const chromeForCommands = readerChrome;
    readerCommandContext = {
      dispatchReaderAction,
      preferences: preferencesForCommands,
      sidebar: readerSidebar,
      markupToolbar,
      highlightButton,
      appearance: { choose: (preset) => chromeForCommands.chooseAppearance(preset) },
      setActiveTool: (toolId) => documentWorkspace?.setActiveAnnotationTool(toolId),
      toggleSlideshow: async () => {
        await presentationController?.toggle();
      },
      toggleFullScreen: async () => {
        await toggleWindowFullScreen();
        await refreshWindowFullScreen();
      },
      requestPage: async () => {
        const { activeDocument } = readerMenuState();
        if (!activeDocument || activeDocument.pageCount < 1) return null;
        return requestPageNumber({
          currentPage: Math.max(1, activeDocument.currentPage),
          pageCount: activeDocument.pageCount,
        });
      },
      selectedPages: () => readerSidebar?.selectedPages() ?? [],
      currentPage: () => readerMenuState().activeDocument?.currentPage || null,
      selectedAnnotation: () => documentWorkspace?.selectedAnnotation() ?? null,
      bookmarks: {
        toggleCurrentPage: () => {
          const filePath = readerActions?.snapshot().activeDocumentPath;
          const page = readerMenuState().activeDocument?.currentPage ?? 0;
          if (filePath && page > 0) bookmarks?.toggle(filePath, page);
        },
      },
      magnifier,
      markdownExport: modules.markdownConverter ? { start: exportAsMarkdown.start } : null,
      markdownConversion: modules.markdownConverter ? { start: convertToMarkdown.start } : null,
      find: {
        open: () => readerSidebar?.focusSearch(),
        step: (direction) => readerSidebar?.stepSearch(direction),
        useSelection: async () => {
          const text = (await documentWorkspace?.selectedText()) ?? '';
          readerSidebar?.searchFor(text);
        },
      },
      editTextField: (kind) => {
        if (!isEditableTarget(document.activeElement)) return false;
        // The native Edit menu takes ⌘Z from the WebView; hand it back to the field.
        document.execCommand(kind);
        return true;
      },
      activateDocumentAt: async (index) => {
        const target = readerActions?.snapshot().documents[index];
        if (!target) return false;
        await dispatchReaderAction({ type: 'activateDocument', filePath: target.filePath });
        return true;
      },
      switchTab: async (direction) => {
        const snapshot = readerActions?.snapshot();
        const documents = snapshot?.documents ?? [];
        if (!snapshot || documents.length < 2) return;
        const current = documents.findIndex(
          ({ filePath }) => filePath === snapshot.activeDocumentPath,
        );
        const step = direction === 'next' ? 1 : -1;
        const target = documents[(current + step + documents.length) % documents.length];
        if (target) {
          await dispatchReaderAction({ type: 'activateDocument', filePath: target.filePath });
        }
      },
      toggleTabBar: () => {
        tabBarKeptShown = !tabBarKeptShown;
        showTabBar(readerActions?.snapshot().documents.length ?? 0);
        syncReaderMenu();
      },
    };
    await currentWindow.onResized(() => {
      void refreshWindowFullScreen();
      if (isMac) scheduleDisplayChange();
    });
    if (isMac) {
      await currentWindow.onMoved(scheduleDisplayChange);
      await currentWindow.onScaleChanged(scheduleDisplayChange);
    }
    await readerMenu.install();
    // Edit ▸ Undo and Redo also apply to a focused text field's own typing.
    document.addEventListener('focusin', syncReaderMenu);
    document.addEventListener('focusout', syncReaderMenu);

    // Listen before restoration so an explicit startup Document wins foreground precedence.
    await setupTauriListeners({
      intake: documentIntake,
      getActiveDocumentPath: () => readerActions?.snapshot().activeDocumentPath ?? null,
      reloadKeybinds: async () => {
        if (settingsManager) applyKeybinds(await settingsManager.load());
      },
      openPdfAndRefresh,
      handleStartupExternalOpenPayloads: async (payloads) => {
        await restoreStartupReadingSession(payloads);
      },
      reloadSettings: async () => {
        if (!settingsManager) return;
        const updated = await settingsManager.load();
        if (isMac && updated.keybinds.Settings) {
          updated.keybinds.Settings.binds = ['Cmd+,'];
        }
        currentSettings = updated;
        renditions.automatic.setEnabled(updated.general.convertAutomatically);
        documentWorkspace?.setAnnotationDisplayName(updated.general.annotationDisplayName);
        if (!updated.general.rememberLastFilter && lastFilterSaveTimer !== null) {
          clearTimeout(lastFilterSaveTimer);
          lastFilterSaveTimer = null;
        }
        if (!updated.general.restorePreviousSession) {
          await settingsManager.clearPersistedReadingSession();
          restoredReadingSession = {
            schemaVersion: READING_SESSION_SCHEMA_VERSION,
            activeDocumentPath: null,
            documents: [],
          };
        }
      },
      storedTextCleared: () => {
        renditions.automatic.storedTextCleared();
        conversionStatus.storedTextCleared();
      },
      clearReadingHistory: async () => {
        if (!settingsManager || !acceptsReaderWork()) return;
        await settingsManager.clearPersistedReadingSession();
        restoredReadingSession = {
          schemaVersion: READING_SESSION_SCHEMA_VERSION,
          activeDocumentPath: null,
          documents: [],
        };
        recentDocumentAuthority?.clear();
        await recentDocumentAuthority?.flush();
      },
      applyWindowAfterOpen,
      updateTabBarVisibility: updateTabBar,
      updatePrintMenuState: () =>
        updatePrintMenuState((readerActions?.snapshot().documents.length ?? 0) > 0),
      dispatchReaderAction,
      runReaderCommand: (id) => readerMenu.run(id),
      smartZoom: (point) => trackpadGestures?.smartZoom(point),
    });

    shutdown.markReady();
    if (shutdown.isShutdownRequested()) {
      await shutdown.completion();
      if (shutdown.isShutdownRequested()) return;
    }

    // Show the correct initial surface after session/CLI restore has run.
    await presentSurface(
      (readerActions?.snapshot().documents.length ?? 0) > 0 ? 'reader' : 'launch',
    );

    // Show window after initialization
    if (!shutdown.isShutdownRequested()) await currentWindow.show();
    if (!shutdown.isShutdownRequested()) await currentWindow.setFocus();

    debugLog(`${info.name} initialized successfully!`);
  } catch (error) {
    shutdown.markReady();
    console.error('Initialization error:', error);
    const message = error instanceof Error ? error.message : String(error);
    await presentSurface('launch');
    const status = document.getElementById('version-info');
    if (status) {
      status.setAttribute('role', 'alert');
      status.textContent = `Startup failed: ${message}`;
    }
    if (!shutdown.isShutdownRequested()) {
      try {
        await currentWindow.show();
        await currentWindow.setFocus();
      } catch (windowError) {
        console.error('Failed to reveal initialization error:', windowError);
      }
    }
  }
}
