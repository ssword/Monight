// Reader Commands (GLOSSARY.md): the one table behind the native Edit ▸ Undo/Redo/Delete,
// View, Go and Tools menus, the toolbar controls and the shortcuts. Each command
// names the typed Reader Action or chrome-preference change its toolbar control
// makes (or calls that control's own entry point), and how its menu item's
// enabled, checked and title state follows the reader.
//
// Command ids are the native menu item ids (src-tauri/src/menu.rs). Rust
// forwards every `edit.*`, `view.*`, `go.*`, `tools.*` and `window.*` click as a
// `reader-command` event; `readerCommandStates` feeds `set_menu_item_states` and
// `readerMenuSubmenus` fills the menus built from TypeScript lists.
//
// Extending: add an entry to `staticCommands` (and the item in menu.rs), or
// extend `ReaderCommandStateInput` for new reader state.
//
// Rotate Left and Rotate Right exist only while PAGE_ROTATION_VERIFIED is on:
// otherwise they are neither commands nor menu items (the `tools.rotate`
// section stays empty), so no shortcut or menu click can reach them.

import type { ViewMode } from '../lib/document-features';
import { PAGE_ROTATION_VERIFIED } from '../lib/verification-gates';
import {
  type DispatchReaderAction,
  type ReaderAction,
  readerAction,
} from '../reader/reader-actions';
import { MAC_FULLSCREEN_SHORTCUT, menuAccelerator } from '../scripts/accelerators';
import {
  APPEARANCE_PRESETS,
  type AppearancePresetId,
  type FilterSettings,
  presetForFilterSettings,
} from '../scripts/filters';
import type { KeybindConfig } from '../scripts/keybind-defaults';
import type { ChromePreferences, ChromePreferencesAuthority } from './chrome-preferences';
import type { ActiveMarkupState, DocumentSelectedAnnotation } from './document-workspace';
import type { ConversionStatus } from './markdown-conversion-status';
import { isEditableMarkup, VERIFIED_MARKUP_TOOLS, type VerifiedMarkupTool } from './markup-tools';
import type { ItemStepping, SidebarChoice, StepDirection } from './reader-sidebar';
import { tabBarShown } from './tab-bar';

/**
 * Reader Actions shared by every input adapter (toolbar, shortcuts, menus) so
 * each command maps to its typed action in one place.
 */
export const READER_ACTION_COMMANDS = {
  zoomIn: () => readerAction.zoomIn(),
  zoomOut: () => readerAction.zoomOut(),
  actualSize: () => readerAction.setZoomIntent({ kind: 'actual-size' }),
  zoomToFit: () => readerAction.setZoomIntent({ kind: 'fit-page' }),
  zoomToWidth: () => readerAction.setZoomIntent({ kind: 'fit-width' }),
  previousPage: (): ReaderAction => ({ type: 'goToPreviousPage' }),
  nextPage: (): ReaderAction => ({ type: 'goToNextPage' }),
  back: (): ReaderAction => ({ type: 'goBack' }),
  forward: (): ReaderAction => ({ type: 'goForward' }),
} as const;

export interface ReaderCommandContext {
  readonly dispatchReaderAction: DispatchReaderAction;
  readonly preferences: ChromePreferencesAuthority;
  /** The toolbar sidebar menu's own choice handler. */
  readonly sidebar: {
    choose(choice: SidebarChoice): void;
    /** Go ▸ Previous/Next Item: selects and goes to the neighbouring item of the shown mode. */
    stepItem(direction: StepDirection): Promise<void>;
  } | null;
  /** The markup toolbar's own Markup toggle and tool buttons. */
  readonly markupToolbar: { toggle(): void; chooseTool(toolId: string): void } | null;
  /** The Highlight split button's own click, for its text-markup tools. */
  readonly highlightButton: { activate(toolId: string): void } | null;
  /** The Appearance popover's own preset handler (Custom opens the sliders). */
  readonly appearance: { choose(preset: AppearancePresetId): void } | null;
  /** Returns to text selection (Tools ▸ Text Selection). */
  readonly setActiveTool: (toolId: null) => void;
  readonly toggleSlideshow: () => Promise<void>;
  readonly toggleFullScreen: () => Promise<void>;
  /** Asks the reader for a page number; null when cancelled. */
  readonly requestPage: () => Promise<number | null>;
  /** The pages selected in the Thumbnails sidebar (transient); empty when none. */
  readonly selectedPages: () => readonly number[];
  /** The active Document's current page; null without one. */
  readonly currentPage: () => number | null;
  /** View ▸ Show/Hide Tab Bar: keeps the tab bar shown for one Document, for this app run. */
  readonly toggleTabBar: () => void;
  /** Window ▸ Show Previous/Next Tab: activates the neighbouring Document, wrapping around. */
  readonly switchTab: (direction: StepDirection) => void | Promise<void>;
  /**
   * Undoes or redoes typing in the focused text field (Search, dialogs, a note);
   * false when focus is not in an editable element.
   */
  readonly editTextField: (kind: 'undo' | 'redo') => boolean;
  /**
   * Window ▸ <Document>: activates the open Document at this Reading Session
   * index; false when there is none.
   */
  readonly activateDocumentAt: (index: number) => boolean | Promise<boolean>;
  /** The active Document's selected Annotation (transient), with the Document it belongs to. */
  readonly selectedAnnotation: () => DocumentSelectedAnnotation | null;
  /**
   * The reader's Bookmarks for the active Document. Toggling one is not a Document
   * edit: no Reader Action, unsaved indicator or Recovery Draft.
   */
  readonly bookmarks: { toggleCurrentPage(): void } | null;
  /** The magnifier loupe (transient chrome state); null before the reader mounts. */
  readonly magnifier: { toggle(): void } | null;
  /** File ▸ Export as Markdown…: asks where to save, then exports the active Document. */
  readonly markdownExport: { start(): Promise<void> } | null;
  /** Tools ▸ Convert All Pages to Markdown: converts and stores what remains. */
  readonly markdownConversion: { start(): Promise<void> } | null;
  /**
   * Edit ▸ Find: opens the find bar, or steps through the search results
   * (wrapping around, each jump recorded in Navigation History); with no
   * active search a step opens the find bar.
   */
  readonly find: {
    open(): void;
    step(direction: 'next' | 'previous'): void;
    /** Puts the selected text into the search and runs it. */
    useSelection(): Promise<void>;
  } | null;
}

/** One open Document as the Window menu lists it, in Reading Session order. */
export interface OpenDocumentEntry {
  readonly name: string;
  readonly currentPage: number;
  /** 0 when the page count is not known yet. */
  readonly pageCount: number;
  readonly active: boolean;
}

export interface ReaderCommandStateInput {
  readonly documentCount: number;
  /** The open Documents in Reading Session order, for the Window menu list. */
  readonly openDocuments: readonly OpenDocumentEntry[];
  readonly activeDocument: {
    readonly viewMode: ViewMode;
    readonly filterSettings: FilterSettings;
    readonly currentPage: number;
    readonly pageCount: number;
  } | null;
  readonly preferences: ChromePreferences;
  readonly markup: ActiveMarkupState | null;
  readonly fullScreen: boolean;
  /** Whether the active Document's Navigation History has somewhere to go. */
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** Whether the shown sidebar mode has a previous and a next item to step to. */
  readonly itemStepping: ItemStepping;
  /** Whether View ▸ Show Tab Bar keeps the tab bar shown (transient, never persisted). */
  readonly tabBarKeptShown: boolean;
  /** Whether focus is in an editable element, whose own typing Undo and Redo then edit. */
  readonly textFieldFocused: boolean;
  /** Whether an Annotation is selected on the active Document. */
  readonly annotationSelected: boolean;
  /** Whether the active Document's current page has a Bookmark. */
  readonly currentPageBookmarked: boolean;
  /** Whether the magnifier loupe is shown (transient, never persisted). */
  readonly magnifierVisible: boolean;
  /** Whether the active Document has selected text. */
  readonly textSelected: boolean;
  /** Whether Markdown conversion work (an export) is running: only one runs at a time. */
  readonly renditionBusy?: boolean;
  /** Whether the active Document has pages left to convert; unknown when absent. */
  readonly markdownConversion?: ConversionStatus;
  /**
   * The effective keybinds; each command's menu item shows its shortcut as
   * its accelerator. Absent: accelerators are left as they are.
   */
  readonly keybinds?: Readonly<Record<string, Pick<KeybindConfig, 'binds' | 'action' | 'data'>>>;
}

/** One native menu item's state; `text` is set only for items whose title changes. */
export interface ReaderCommandState {
  readonly id: string;
  readonly enabled: boolean;
  readonly checked?: boolean;
  readonly text?: string;
  /** The shortcut shown beside the item; null shows none. */
  readonly accelerator?: string | null;
}

/** A native submenu whose items come from a TypeScript list. */
export interface ReaderMenuSubmenu {
  readonly id: string;
  readonly items: readonly { readonly id: string; readonly text: string }[];
}

interface ReaderCommand<Id extends string = string> {
  readonly id: Id;
  run(context: ReaderCommandContext): void | Promise<void>;
  state(input: ReaderCommandStateInput): Omit<ReaderCommandState, 'id'>;
}

const APPEARANCE_SUBMENU = 'view.appearance';
const ANNOTATE_SUBMENU = 'tools.annotate';
/** The Tools menu's Rotate items, listed inline from TypeScript behind the gate. */
const ROTATE_SECTION = 'tools.rotate';
/** The Window menu's list of open Documents; items are `window.document.<n>`, 1-based. */
const DOCUMENT_LIST = 'window.document';
const DOCUMENT_ENTRY = /^window\.document\.([1-9]\d*)$/;

const ROTATE_ITEMS = [
  { id: `${ROTATE_SECTION}.left`, text: 'Rotate Left', direction: 'counterclockwise' },
  { id: `${ROTATE_SECTION}.right`, text: 'Rotate Right', direction: 'clockwise' },
] as const;

const hasDocument = (input: ReaderCommandStateInput) => input.activeDocument !== null;
/** The active Document takes edits; protected Documents refuse with their reason. */
const editableDocument = (input: ReaderCommandStateInput) =>
  hasDocument(input) && isEditableMarkup(input.markup);
const whenDocument = (input: ReaderCommandStateInput) => ({ enabled: hasDocument(input) });
const checkedWithDocument = (input: ReaderCommandStateInput, checked: boolean) => ({
  enabled: hasDocument(input),
  checked: hasDocument(input) && checked,
});

const dispatching = <Id extends string>(id: Id, action: () => ReaderAction): ReaderCommand<Id> => ({
  id,
  run: (context) => context.dispatchReaderAction(action()),
  state: whenDocument,
});

const sidebarCommand = <Choice extends SidebarChoice>(
  choice: Choice,
): ReaderCommand<`view.sidebar.${Choice}`> => ({
  id: `view.sidebar.${choice}`,
  run: (context) => context.sidebar?.choose(choice),
  state: (input) => {
    const { sidebarVisible, sidebarMode } = input.preferences;
    return checkedWithDocument(
      input,
      choice === 'hidden' ? !sidebarVisible : sidebarVisible && sidebarMode === choice,
    );
  },
});

const viewModeCommand = <Mode extends ViewMode>(
  viewMode: Mode,
): ReaderCommand<`view.mode.${Mode}`> => ({
  id: `view.mode.${viewMode}`,
  run: (context) => context.dispatchReaderAction(readerAction.setViewMode(viewMode)),
  state: (input) => checkedWithDocument(input, input.activeDocument?.viewMode === viewMode),
});

/**
 * Edit ▸ Undo and Redo: the Document's edits (Annotations, Page Rotation) as
 * Reader Actions, or a focused text field's own typing.
 */
const historyCommand = <Id extends 'edit.undo' | 'edit.redo'>(
  id: Id,
  kind: 'undo' | 'redo',
): ReaderCommand<Id> => ({
  id,
  run: (context) => {
    if (context.editTextField(kind)) return;
    return context.dispatchReaderAction({ type: kind === 'undo' ? 'undoEdit' : 'redoEdit' });
  },
  state: (input) => ({
    enabled:
      input.textFieldFocused ||
      (editableDocument(input) &&
        Boolean(kind === 'undo' ? input.markup?.canUndo : input.markup?.canRedo)),
  }),
});

/** Window ▸ Show Previous/Next Tab: needs a second Document to switch to. */
const tabCommand = <Id extends 'window.previous-tab' | 'window.next-tab'>(
  id: Id,
  direction: StepDirection,
): ReaderCommand<Id> => ({
  id,
  run: (context) => context.switchTab(direction),
  state: (input) => ({ enabled: input.documentCount >= 2 }),
});

/** Go ▸ Previous Item and Next Item: step through the shown sidebar mode's items. */
const stepItemCommand = <Id extends 'go.previous-item' | 'go.next-item'>(
  id: Id,
  direction: StepDirection,
): ReaderCommand<Id> => ({
  id,
  run: (context) => context.sidebar?.stepItem(direction),
  state: (input) => ({ enabled: hasDocument(input) && input.itemStepping[direction] }),
});

const staticCommands = [
  {
    // Allowed on every Document that opens: the saved file is converted, never edited, so
    // signed and read-only Documents export. Copy-restricted ones explain why when run.
    id: 'file.export-markdown',
    run: (context) => context.markdownExport?.start(),
    state: (input) => ({ enabled: hasDocument(input) && !input.renditionBusy }),
  },
  {
    // Offered while unknown: running it then says why it can't, or that nothing is left.
    id: 'tools.convert-markdown',
    run: (context) => context.markdownConversion?.start(),
    state: (input) => {
      const conversion = input.markdownConversion ?? { status: 'unknown' };
      return {
        enabled:
          hasDocument(input) &&
          !input.renditionBusy &&
          ['unknown', 'remaining', 'retry'].includes(conversion.status),
        text:
          conversion.status === 'retry'
            ? `Retry ${conversion.pages} Unconverted ${conversion.pages === 1 ? 'Page' : 'Pages'}`
            : 'Convert All Pages to Markdown',
      };
    },
  },
  historyCommand('edit.undo', 'undo'),
  historyCommand('edit.redo', 'redo'),
  {
    id: 'edit.find',
    run: (context) => context.find?.open(),
    state: whenDocument,
  },
  {
    id: 'edit.find-next',
    run: (context) => context.find?.step('next'),
    state: whenDocument,
  },
  {
    id: 'edit.find-previous',
    run: (context) => context.find?.step('previous'),
    state: whenDocument,
  },
  {
    id: 'edit.find.use-selection',
    run: (context) => context.find?.useSelection(),
    state: (input) => ({ enabled: hasDocument(input) && input.textSelected }),
  },
  {
    // Edit ▸ Delete (Delete and Backspace by default; the keybinds leave those keys
    // to text fields) deletes the selected Annotation from its own Document.
    id: 'edit.delete',
    run: (context) => {
      const selected = context.selectedAnnotation();
      if (!selected) return;
      return context.dispatchReaderAction(
        readerAction.editAnnotation(selected.filePath, selected.id, { type: 'delete' }),
      );
    },
    state: (input) => ({
      enabled: editableDocument(input) && input.annotationSelected && !input.textFieldFocused,
    }),
  },
  {
    id: 'view.tab-bar',
    run: (context) => context.toggleTabBar(),
    state: (input) => {
      const shown = tabBarShown(input.documentCount, input.tabBarKeptShown);
      return {
        // Several open Documents always show their tabs.
        enabled: hasDocument(input) && input.documentCount < 2,
        text: shown ? 'Hide Tab Bar' : 'Show Tab Bar',
      };
    },
  },
  tabCommand('window.previous-tab', 'previous'),
  tabCommand('window.next-tab', 'next'),
  sidebarCommand('hidden'),
  sidebarCommand('thumbnails'),
  sidebarCommand('tableOfContents'),
  sidebarCommand('annotations'),
  sidebarCommand('bookmarks'),
  viewModeCommand('continuous'),
  viewModeCommand('single'),
  viewModeCommand('spread'),
  dispatching('view.zoom.actual-size', READER_ACTION_COMMANDS.actualSize),
  dispatching('view.zoom.fit', READER_ACTION_COMMANDS.zoomToFit),
  dispatching('view.zoom.width', READER_ACTION_COMMANDS.zoomToWidth),
  dispatching('view.zoom.in', READER_ACTION_COMMANDS.zoomIn),
  dispatching('view.zoom.out', READER_ACTION_COMMANDS.zoomOut),
  {
    id: 'view.markup-toolbar',
    run: (context) => context.markupToolbar?.toggle(),
    state: (input) => ({
      enabled: hasDocument(input),
      text: input.preferences.markupToolbarVisible ? 'Hide Markup Toolbar' : 'Show Markup Toolbar',
    }),
  },
  {
    // View ▸ Hide Toolbar: the chrome preference; the markup toolbar is separate and stays.
    id: 'view.toolbar',
    run: (context) =>
      context.preferences.update({
        toolbarVisible: !context.preferences.snapshot().toolbarVisible,
      }),
    state: (input) => ({
      // Enabled with no Document too, so a hidden toolbar can always be shown again.
      enabled: true,
      text: input.preferences.toolbarVisible ? 'Hide Toolbar' : 'Show Toolbar',
    }),
  },
  {
    id: 'view.slideshow',
    run: (context) => context.toggleSlideshow(),
    state: whenDocument,
  },
  {
    id: 'view.full-screen',
    run: (context) => context.toggleFullScreen(),
    state: (input) => ({
      enabled: true,
      text: input.fullScreen ? 'Exit Full Screen' : 'Enter Full Screen',
    }),
  },
  {
    id: 'go.previous-page',
    run: (context) => context.dispatchReaderAction(READER_ACTION_COMMANDS.previousPage()),
    state: (input) => ({ enabled: (input.activeDocument?.currentPage ?? 0) > 1 }),
  },
  {
    id: 'go.next-page',
    run: (context) => context.dispatchReaderAction(READER_ACTION_COMMANDS.nextPage()),
    state: ({ activeDocument }) => ({
      enabled: activeDocument !== null && activeDocument.currentPage < activeDocument.pageCount,
    }),
  },
  {
    id: 'go.page',
    run: async (context) => {
      const page = await context.requestPage();
      // Unlike thumbnails and surface navigation, Go to Page… is a recorded jump.
      if (page !== null) {
        await context.dispatchReaderAction({ type: 'goToPage', page, recordHistory: true });
      }
    },
    state: whenDocument,
  },
  stepItemCommand('go.previous-item', 'previous'),
  stepItemCommand('go.next-item', 'next'),
  {
    id: 'go.back',
    run: (context) => context.dispatchReaderAction(READER_ACTION_COMMANDS.back()),
    state: (input) => ({ enabled: hasDocument(input) && input.canGoBack }),
  },
  {
    id: 'go.forward',
    run: (context) => context.dispatchReaderAction(READER_ACTION_COMMANDS.forward()),
    state: (input) => ({ enabled: hasDocument(input) && input.canGoForward }),
  },
  {
    // Allowed on protected Documents: a Bookmark is the reader's, never written to the PDF.
    id: 'tools.bookmark',
    run: (context) => context.bookmarks?.toggleCurrentPage(),
    state: (input) => ({
      enabled: hasDocument(input),
      text: input.currentPageBookmarked ? 'Remove Bookmark' : 'Add Bookmark',
    }),
  },
  {
    // The key is left to text fields by the keybinds and the menu shows no accelerator for it.
    id: 'tools.magnifier',
    run: (context) => context.magnifier?.toggle(),
    state: (input) => ({
      enabled: hasDocument(input),
      text: input.magnifierVisible ? 'Hide Magnifier' : 'Show Magnifier',
    }),
  },
  {
    id: 'tools.text-selection',
    run: (context) => context.setActiveTool(null),
    state: (input) =>
      checkedWithDocument(input, input.markup !== null && input.markup.activeToolId === null),
  },
] as const satisfies readonly ReaderCommand[];

/**
 * Every command id: the static table's, plus the items listed from the presets,
 * the verified tools and (behind the gate) Rotate. Native menu ids and stored
 * keybind data arrive as plain strings; the menu.rs id test keeps them in step.
 */
export type ReaderCommandId =
  | (typeof staticCommands)[number]['id']
  | `${typeof APPEARANCE_SUBMENU}.${AppearancePresetId}`
  | `${typeof ANNOTATE_SUBMENU}.${string}`
  | `${typeof DOCUMENT_LIST}.${number}`
  | (typeof ROTATE_ITEMS)[number]['id'];

const appearanceCommands = (): ReaderCommand[] =>
  APPEARANCE_PRESETS.map(({ id }) => ({
    id: `${APPEARANCE_SUBMENU}.${id}`,
    run: (context) => context.appearance?.choose(id),
    state: (input) =>
      checkedWithDocument(
        input,
        input.activeDocument !== null &&
          presetForFilterSettings(input.activeDocument.filterSettings) === id,
      ),
  }));

const documentTitle = ({ name, currentPage, pageCount }: OpenDocumentEntry): string =>
  pageCount > 0 ? `${name} (Page ${Math.max(1, currentPage)} of ${pageCount})` : name;

const documentCommands = (documents: readonly OpenDocumentEntry[]): ReaderCommand[] =>
  documents.map((document, index) => ({
    id: `${DOCUMENT_LIST}.${index + 1}`,
    run: (context) => {
      void context.activateDocumentAt(index);
    },
    state: () => ({ enabled: true, checked: document.active, text: documentTitle(document) }),
  }));

const annotateCommands = (tools: readonly VerifiedMarkupTool[]): ReaderCommand[] =>
  tools.map((tool) => ({
    id: `${ANNOTATE_SUBMENU}.${tool.id}`,
    // Each tool behaves as in the control that offers it; protected Documents
    // are refused there.
    run: (context) =>
      tool.control === 'highlight-menu'
        ? context.highlightButton?.activate(tool.id)
        : context.markupToolbar?.chooseTool(tool.id),
    state: (input) => ({
      enabled: editableDocument(input),
      checked: hasDocument(input) && input.markup?.activeToolId === tool.id,
    }),
  }));

/**
 * Page Rotation acts on the pages selected in the Thumbnails sidebar, or on the
 * current page when none are; protected Documents are refused with their
 * explanation by the Reader Action.
 */
const rotateCommands = (): ReaderCommand[] =>
  ROTATE_ITEMS.map(({ id, direction }) => ({
    id,
    run: (context) => {
      const selected = context.selectedPages();
      const current = context.currentPage();
      const pages = selected.length > 0 ? [...selected] : current ? [current] : [];
      if (pages.length === 0) return;
      return context.dispatchReaderAction(readerAction.rotatePages(pages, direction));
    },
    state: (input) => ({ enabled: editableDocument(input) }),
  }));

function readerCommands(
  tools: readonly VerifiedMarkupTool[],
  pageRotation: boolean,
  documents: readonly OpenDocumentEntry[] = [],
): readonly ReaderCommand[] {
  const commands = [
    ...staticCommands,
    ...(pageRotation ? rotateCommands() : []),
    ...documentCommands(documents),
  ];
  const textSelection = commands.findIndex(({ id }) => id === 'tools.text-selection');
  const zoomOut = commands.findIndex(({ id }) => id === 'view.zoom.out');
  // Menu order: presets after the markup toolbar item, tools after Text Selection.
  commands.splice(textSelection + 1, 0, ...annotateCommands(tools));
  commands.splice(zoomOut + 2, 0, ...appearanceCommands());
  return commands;
}

/** Runs a Reader Command; false when the id names no command. */
export async function runReaderCommand(
  id: string,
  context: ReaderCommandContext,
  tools: readonly VerifiedMarkupTool[] = VERIFIED_MARKUP_TOOLS,
  pageRotation: boolean = PAGE_ROTATION_VERIFIED,
): Promise<boolean> {
  const entry = DOCUMENT_ENTRY.exec(id);
  if (entry) return context.activateDocumentAt(Number(entry[1]) - 1);
  const command = readerCommands(tools, pageRotation).find((candidate) => candidate.id === id);
  if (!command) return false;
  await command.run(context);
  return true;
}

/**
 * Keybind actions that predate the `readerCommand` action, and the command
 * each one runs: the shortcut handler (keybinds.ts) and the menu accelerator
 * both read this one map.
 */
export const LEGACY_KEYBIND_COMMANDS: Readonly<Record<string, ReaderCommandId>> = {
  find: 'edit.find',
  resetZoom: 'view.zoom.actual-size',
  fitToPage: 'view.zoom.fit',
  fitToWidth: 'view.zoom.width',
  zoomIn: 'view.zoom.in',
  zoomOut: 'view.zoom.out',
  presentationMode: 'view.slideshow',
  toggleFullscreen: 'view.full-screen',
  previousPage: 'go.previous-page',
  nextPage: 'go.next-page',
  previousTab: 'window.previous-tab',
  nextTab: 'window.next-tab',
};

/** The page steps, whose menu items show Preview's bare ↑ / ↓ keys. */
const PAGE_STEP_COMMANDS: ReadonlySet<string> = new Set(['go.previous-page', 'go.next-page']);

const pageStepAccelerator = (bind: string): string | null =>
  menuAccelerator(bind) ?? (/^Arrow(Up|Down)$/.test(bind) ? bind : null);

/** Each command's menu accelerator: its first binding the native menu can show. */
function commandAccelerators(
  keybinds: NonNullable<ReaderCommandStateInput['keybinds']>,
): Map<string, string> {
  const accelerators = new Map<string, string>();
  for (const { action, data, binds } of Object.values(keybinds)) {
    const commandId = action === 'readerCommand' ? data : LEGACY_KEYBIND_COMMANDS[action];
    if (!commandId || accelerators.has(commandId)) continue;
    const show = PAGE_STEP_COMMANDS.has(commandId) ? pageStepAccelerator : menuAccelerator;
    const accelerator = binds
      .map((bind) =>
        commandId === 'view.full-screen' && bind === MAC_FULLSCREEN_SHORTCUT ? bind : show(bind),
      )
      .find((candidate) => candidate !== null);
    if (accelerator) accelerators.set(commandId, accelerator);
  }
  return accelerators;
}

/** Enabled, checked, title and accelerator state for every reader command's menu item. */
export function readerCommandStates(
  input: ReaderCommandStateInput,
  tools: readonly VerifiedMarkupTool[] = VERIFIED_MARKUP_TOOLS,
  pageRotation: boolean = PAGE_ROTATION_VERIFIED,
): ReaderCommandState[] {
  const accelerators = input.keybinds ? commandAccelerators(input.keybinds) : null;
  return readerCommands(tools, pageRotation, input.openDocuments).map((command) => ({
    id: command.id,
    ...command.state(input),
    ...(accelerators ? { accelerator: accelerators.get(command.id) ?? null } : {}),
  }));
}

/**
 * The native submenus (and inline sections) whose items come from the presets
 * and verified-tools lists, and the Rotate items behind the gate.
 */
export function readerMenuSubmenus(
  tools: readonly VerifiedMarkupTool[] = VERIFIED_MARKUP_TOOLS,
  pageRotation: boolean = PAGE_ROTATION_VERIFIED,
  openDocuments: readonly OpenDocumentEntry[] = [],
): ReaderMenuSubmenu[] {
  return [
    {
      id: APPEARANCE_SUBMENU,
      items: APPEARANCE_PRESETS.map(({ id, label }) => ({
        id: `${APPEARANCE_SUBMENU}.${id}`,
        text: label,
      })),
    },
    {
      id: ANNOTATE_SUBMENU,
      items: tools.map(({ id, label }) => ({ id: `${ANNOTATE_SUBMENU}.${id}`, text: label })),
    },
    {
      id: ROTATE_SECTION,
      items: pageRotation ? ROTATE_ITEMS.map(({ id, text }) => ({ id, text })) : [],
    },
    {
      id: DOCUMENT_LIST,
      items: openDocuments.map((document, index) => ({
        id: `${DOCUMENT_LIST}.${index + 1}`,
        text: documentTitle(document),
      })),
    },
  ];
}
