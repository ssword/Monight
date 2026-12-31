import { inspectNativePdfEditing, nativePdfSaveAdapter } from './app/native-pdf-save-adapter';
import 'nouislider/dist/nouislider.css';
import { createBookmarkStorage } from './app/bookmark-storage';
import { createChromePreferencesStorage } from './app/chrome-preferences-storage';
import { createDocumentIntakeRuntime } from './app/document-intake-runtime';
import { createDocumentWorkspace, type DocumentSurfaceProvider } from './app/document-workspace';
import { createEmbedPdfDocumentSurfaceFactory } from './app/embedpdf-document-surface';
import { preloadEmbedPdfLocalFonts } from './app/embedpdf-offline-configuration';
import { createReadingSessionStorage } from './app/reading-session-storage';
import { createRecentDocumentStorage } from './app/recent-document-storage';
import { nativeRecoveryDraftAdapter } from './app/recovery-draft-adapter';
import { createTauriExternalLinkAdapter } from './app/tauri-external-link-adapter';
import { tauriMarkdownConverter } from './app/tauri-markdown-converter';
import { createTauriPrintAdapter } from './app/tauri-print-adapter';
import { initializeApplication } from './application';
import { createReaderActions } from './reader/reader-actions';
import './styles/configurator.css';
import './styles/dialogs.css';
import './styles/document-workspace.css';
import './styles/main.css';
import './styles/reader-shell.css';
import './styles/reader-sidebar.css';
import './styles/tabs.css';

// Every viewer needs these fonts, and fetching them is most of creating the first one, so
// start before a Document asks. A failure is left for the first viewer to retry.
void preloadEmbedPdfLocalFonts().catch(() => undefined);

const createDocumentSurface: DocumentSurfaceProvider = (options) =>
  createEmbedPdfDocumentSurfaceFactory({ ...options, assessEditing: inspectNativePdfEditing });

const startApplication = () =>
  initializeApplication({
    browserPrintAdapter: createTauriPrintAdapter(),
    markdownConverter: tauriMarkdownConverter,
    pdfSaveAdapter: nativePdfSaveAdapter,
    recoveryDraftAdapter: nativeRecoveryDraftAdapter,
    createDocumentIntakeRuntime,
    createDocumentWorkspace,
    createDocumentSurface,
    createReadingSessionStorage,
    createRecentDocumentStorage,
    createChromePreferencesStorage,
    createBookmarkStorage,
    externalLinkAdapter: createTauriExternalLinkAdapter(),
    createReaderActions,
  });

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startApplication);
} else {
  void startApplication();
}
