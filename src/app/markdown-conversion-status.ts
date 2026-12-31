/**
 * Whether Tools ▸ Convert All Pages to Markdown has anything to do for the active Document.
 * Finding out opens and fingerprints the whole PDF, so it is asked only about the active
 * Document, once the reader has stayed on it, never while a conversion job runs, and the
 * answer is remembered until something could have changed it.
 */
import { MarkdownConversionError, type MarkdownMissingPages } from '../reader/markdown-rendition';
import type { RenditionCoordinator } from '../reader/rendition-coordinator';

export type ConversionStatus =
  | { readonly status: 'unknown' }
  | { readonly status: 'remaining' }
  | { readonly status: 'complete' }
  | { readonly status: 'copyProhibited' }
  | { readonly status: 'passwordRequired' }
  /** All that is left are pages an earlier run could not convert. */
  | { readonly status: 'retry'; readonly pages: number };

export interface ConversionStatusDocument {
  readonly filePath: string;
  /** Changes whenever the saved file does. */
  readonly version: string;
  /** Null when the Document closed meanwhile. */
  missingPages(): Promise<MarkdownMissingPages | null>;
}

export interface ConversionRecord {
  /** The saved file's version the job converted. */
  readonly version: string;
  readonly notConverted: readonly number[];
  /** Pages that converted but were not stored: still missing, though nothing failed on them. */
  readonly notStored?: readonly number[];
  /** False when only some pages were asked for, as in an export of a range. */
  readonly wholeDocument: boolean;
}

export interface MarkdownConversionStatusOptions {
  readonly coordinator: RenditionCoordinator;
  readonly activeDocument: () => ConversionStatusDocument | null;
  readonly onChange: () => void;
  /** How long the reader must stay on a Document before it is asked about. */
  readonly settleMs?: number;
}

export interface MarkdownConversionStatus {
  /** For the active Document. */
  current(): ConversionStatus;
  /**
   * Whether the active Document's saved file, as it is now, is known to prohibit copying.
   * Unlike `current`, never an answer about an earlier version.
   */
  copyProhibited(): boolean;
  /** Call whenever the active Document or its saved file may have changed. Cheap. */
  update(): void;
  /** What a finished job showed. */
  record(filePath: string, record: ConversionRecord): void;
  /** A run on everything left crashed or ran too long, without saying on which pages. */
  recordStopped(filePath: string): void;
  /** Pages of this Document may have been stored since it was asked about. */
  invalidate(filePath: string): void;
  /** Stored text was cleared (the Settings window): no remembered answer holds. */
  storedTextCleared(): void;
  documentsChanged(openDocumentPaths: readonly string[]): void;
}

type Answer =
  | { readonly refused: 'copyProhibited' | 'passwordRequired' }
  | { readonly missing: readonly number[] };

interface Entry {
  version: string | null;
  /** Absent while nothing is known. Kept while a newer one is being found. */
  answer?: Answer;
  fresh: boolean;
  /** Bumped when the answer is invalidated, so a check already under way is discarded. */
  stamp: number;
  failed: Set<number>;
  /** What the next check finds missing is what a run just failed on. */
  stopped?: boolean;
}

export function createMarkdownConversionStatus({
  coordinator,
  activeDocument,
  onChange,
  settleMs = 1000,
}: MarkdownConversionStatusOptions): MarkdownConversionStatus {
  const entries = new Map<string, Entry>();
  let timer: { key: string; handle: ReturnType<typeof setTimeout> } | null = null;
  let checking = false;
  let jobDocument: string | null = null;

  const entryFor = (filePath: string): Entry => {
    let entry = entries.get(filePath);
    if (!entry) {
      entry = { version: null, fresh: false, stamp: 0, failed: new Set() };
      entries.set(filePath, entry);
    }
    return entry;
  };
  const invalidate = (entry: Entry): void => {
    entry.fresh = false;
    entry.stamp += 1;
  };
  const stopTimer = (): void => {
    if (timer) clearTimeout(timer.handle);
    timer = null;
  };
  const wanted = (document: ConversionStatusDocument): boolean => {
    const entry = entries.get(document.filePath);
    return !entry?.fresh || entry.version !== document.version;
  };

  const check = async (): Promise<void> => {
    timer = null;
    const document = activeDocument();
    if (!document || !wanted(document)) return;
    const entry = entryFor(document.filePath);
    const { stamp } = entry;
    checking = true;
    let answer: Answer | undefined;
    let closed = false;
    try {
      const missing = await document.missingPages();
      if (missing) answer = { missing: missing.missingPages };
      else closed = true;
    } catch (error) {
      const code = error instanceof MarkdownConversionError ? error.code : null;
      // Anything else leaves it unknown: running the command says what is wrong.
      if (code === 'copyProhibited' || code === 'passwordRequired') answer = { refused: code };
    }
    checking = false;
    if (!closed && entry.stamp === stamp) {
      entry.version = document.version;
      entry.fresh = true;
      if (entry.stopped && answer && 'missing' in answer) entry.failed = new Set(answer.missing);
      delete entry.stopped;
      if (answer) entry.answer = answer;
      else delete entry.answer;
      onChange();
    }
    // A closed Document leaves whichever is active now to be asked about. If that is still
    // the one that just answered nothing, asking again would only do the same.
    const active = activeDocument();
    const unanswerable =
      closed &&
      entries.get(document.filePath) === entry &&
      entry.stamp === stamp &&
      active?.filePath === document.filePath &&
      active.version === document.version;
    if (!unanswerable) update();
  };

  const update = (): void => {
    const document = activeDocument();
    if (!document || !wanted(document) || coordinator.activity().status === 'running') {
      stopTimer();
      return;
    }
    // One check at a time; it calls back here when it is done.
    if (checking) return;
    const stamp = entries.get(document.filePath)?.stamp ?? 0;
    const key = JSON.stringify([document.filePath, document.version, stamp]);
    if (timer?.key === key) return;
    stopTimer();
    timer = { key, handle: setTimeout(() => void check(), settleMs) };
  };

  coordinator.subscribe((activity) => {
    if (activity.status === 'running') {
      jobDocument = activity.documentPath;
      stopTimer();
      return;
    }
    // Finished, cancelled or failed, the job may have stored pages.
    if (jobDocument) invalidate(entryFor(jobDocument));
    jobDocument = null;
    update();
  });

  return {
    current() {
      const document = activeDocument();
      const entry = document && entries.get(document.filePath);
      if (!entry?.answer) return { status: 'unknown' };
      if ('refused' in entry.answer) return { status: entry.answer.refused };
      const { missing } = entry.answer;
      if (missing.length === 0) return { status: 'complete' };
      return missing.every((page) => entry.failed.has(page))
        ? { status: 'retry', pages: missing.length }
        : { status: 'remaining' };
    },
    copyProhibited() {
      const document = activeDocument();
      const entry = document && entries.get(document.filePath);
      if (!entry?.answer || entry.version !== document?.version) return false;
      return 'refused' in entry.answer && entry.answer.refused === 'copyProhibited';
    },
    update,
    record(filePath, { version, notConverted, notStored = [], wholeDocument }) {
      const entry = entryFor(filePath);
      if (wholeDocument) {
        entry.failed = new Set(notConverted);
        // Every page was asked for, so these are what is missing.
        entry.answer = { missing: [...notConverted, ...notStored] };
        entry.version = version;
        entry.fresh = true;
        entry.stamp += 1;
      } else {
        for (const page of notConverted) entry.failed.add(page);
      }
      onChange();
      update();
    },
    recordStopped(filePath) {
      entryFor(filePath).stopped = true;
      update();
    },
    invalidate(filePath) {
      const entry = entries.get(filePath);
      if (entry) invalidate(entry);
      update();
    },
    storedTextCleared() {
      for (const entry of entries.values()) {
        invalidate(entry);
        delete entry.answer;
      }
      onChange();
      update();
    },
    documentsChanged(openDocumentPaths) {
      for (const filePath of entries.keys()) {
        if (!openDocumentPaths.includes(filePath)) entries.delete(filePath);
      }
    },
  };
}
