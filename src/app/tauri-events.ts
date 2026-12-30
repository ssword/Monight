import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { debugLog } from '../lib/debug-log';
import type { DocumentIntake, OpenDocumentsOptions } from '../reader/document-intake';
import type { DispatchReaderAction, ViewportPoint } from '../reader/reader-actions';
import { showToast } from './dialogs';
import { intakeFiles, reportDocumentIntakeOutcomes } from './file-actions';

export type ExternalOpenSource = 'commandLine' | 'operatingSystem' | 'dragAndDrop';

export interface ExternalOpenPayload {
  files: string[];
  page: number | null;
  source: ExternalOpenSource;
}

export function externalOpenOptions({
  page,
}: ExternalOpenPayload): Pick<OpenDocumentsOptions, 'page'> {
  return page !== null && page > 0 ? { page } : {};
}

interface TauriListenerContext {
  intake: DocumentIntake | null;
  getActiveDocumentPath: () => string | null;
  /** Reloads the effective keybinds into shortcuts and menu accelerators. */
  reloadKeybinds: () => Promise<void>;
  openPdfAndRefresh: () => Promise<void>;
  handleStartupExternalOpenPayloads: (payloads: readonly ExternalOpenPayload[]) => Promise<void>;
  reloadSettings: () => Promise<void>;
  clearReadingHistory: () => Promise<void>;
  /** The Settings window cleared stored text. */
  storedTextCleared: () => void;
  applyWindowAfterOpen: () => Promise<void>;
  updateTabBarVisibility: () => void;
  updatePrintMenuState: () => Promise<void>;
  dispatchReaderAction: DispatchReaderAction;
  /** Runs a native View, Go or Tools menu item; see reader-commands.ts. */
  runReaderCommand: (id: string) => Promise<boolean>;
  /** Native macOS Smart Zoom (two-finger double tap) at a viewport point. */
  smartZoom: (point: ViewportPoint) => void;
}

export async function setupTauriListeners({
  intake,
  getActiveDocumentPath,
  reloadKeybinds,
  openPdfAndRefresh,
  handleStartupExternalOpenPayloads,
  reloadSettings,
  clearReadingHistory,
  storedTextCleared,
  applyWindowAfterOpen,
  updateTabBarVisibility,
  updatePrintMenuState,
  dispatchReaderAction,
  runReaderCommand,
  smartZoom,
}: TauriListenerContext): Promise<void> {
  const handleExternalOpenPayload = async (payload: ExternalOpenPayload) => {
    debugLog('External Document request:', payload);
    if (!intake) return;

    const { files } = payload;

    try {
      const result = await intakeFiles(files, {
        intake,
        ...externalOpenOptions(payload),
      });
      reportDocumentIntakeOutcomes(result, (message) => showToast(message, 'error'));

      if (result.opened + result.activated > 0) {
        updateTabBarVisibility();
        await updatePrintMenuState();
        await applyWindowAfterOpen();
        const currentWindow = getCurrentWebviewWindow();
        await currentWindow.show();
        await currentWindow.unminimize();
        await currentWindow.setFocus();
      }
    } catch (error) {
      console.error('External Document adapter failed:', error);
      showToast(
        `Failed to process Document request: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'error',
      );
    }
  };

  // Tauri 2 delivers a discriminated drag/drop payload through the current webview.
  await getCurrentWebview().onDragDropEvent(async (event) => {
    switch (event.payload.type) {
      case 'enter':
      case 'over':
        document.body.classList.add('drag-over');
        break;
      case 'drop':
        document.body.classList.remove('drag-over');
        debugLog('File drop detected:', event.payload.paths);
        await handleExternalOpenPayload({
          files: event.payload.paths,
          page: null,
          source: 'dragAndDrop',
        });
        break;
      case 'leave':
        document.body.classList.remove('drag-over');
        break;
    }
  });

  let releaseStartupGate!: () => void;
  const startupGate = new Promise<void>((resolve) => {
    releaseStartupGate = resolve;
  });
  let externalOpenDrain = Promise.resolve();
  const drainExternalOpenPayloads = (): Promise<void> => {
    externalOpenDrain = externalOpenDrain.then(async () => {
      await startupGate;
      while (true) {
        const payloads = await invoke<ExternalOpenPayload[]>('take_external_open_payloads');
        if (payloads.length === 0) return;
        for (const payload of payloads) {
          if (payload.files.length > 0) await handleExternalOpenPayload(payload);
        }
      }
    });
    return externalOpenDrain;
  };

  await listen('external-open-files-available', drainExternalOpenPayloads);
  const startupPayloads = await invoke<ExternalOpenPayload[]>('take_external_open_payloads');
  try {
    await handleStartupExternalOpenPayloads(startupPayloads);
  } finally {
    releaseStartupGate();
  }
  await drainExternalOpenPayloads();

  // Listen for menu events
  await listen('menu-open', async () => {
    debugLog('Menu open event received');
    await openPdfAndRefresh();
  });

  await listen('menu-save', async () => dispatchReaderAction({ type: 'saveDocument' }));
  await listen('menu-save-as', async () => dispatchReaderAction({ type: 'saveDocumentAs' }));

  await listen('menu-print', async () => {
    debugLog('Menu print event received');
    await dispatchReaderAction({ type: 'printDocument' });
  });

  // View, Go and Tools items arrive as reader command ids (reader-commands.ts).
  await listen<unknown>('reader-command', async (event) => {
    if (typeof event.payload === 'string') await runReaderCommand(event.payload);
  });

  // Emitted by the native macOS smart-magnify hook (src-tauri/src/smart_zoom.rs).
  await listen<unknown>('smart-zoom', (event) => {
    const { payload } = event;
    if (typeof payload !== 'object' || payload === null) return;
    const { x, y } = payload as { x?: unknown; y?: unknown };
    if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y)
    ) {
      smartZoom({ x, y });
    }
  });

  await listen('menu-close-tab', async () => {
    debugLog('Menu close tab event received');
    const activeDocumentPath = getActiveDocumentPath();
    if (activeDocumentPath) {
      await dispatchReaderAction({ type: 'closeDocument', filePath: activeDocumentPath });
      updateTabBarVisibility();
    }
  });

  await listen('clear-reading-history', async () => {
    await clearReadingHistory();
  });

  await listen('stored-text-cleared', async () => storedTextCleared());

  // Listen for keybinds changed event from settings window
  await listen('keybinds-changed', async () => {
    debugLog('Keybinds changed event received, reloading keybinds...');
    await reloadKeybinds();
  });

  await listen('settings-changed', async () => {
    debugLog('Settings changed event received, reloading settings...');
    await reloadSettings();
  });
}
