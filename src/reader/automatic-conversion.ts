/**
 * The Rendition coordinator's lower class of work (ADR 0007): converting the Document being
 * read without being asked. One run at a time. It is silent, it gives way to anything the
 * reader asks for, and it publishes no activity.
 */

/**
 * The rules automatic conversion runs under. Two more are native's, which sees each page: a
 * run has low priority, and on battery only Text Layer pages are converted.
 */
export const AUTOMATIC_RULES = {
  /** How long a Document must have been the active one. */
  settleMs: 5000,
  /** The pages converted unasked; the rest wait for the reader. */
  firstPages: 50,
  /** How often to ask whether power is back, and only while OCR is waiting for it. */
  powerCheckMs: 30_000,
} as const;

export interface AutomaticRequest {
  readonly firstPages: number;
  /** Aborts when the run must stop at once; the page in progress is lost. */
  readonly signal: AbortSignal;
  /** Aborts when the run should finish the page in progress and then stop. */
  readonly pause: AbortSignal;
}

export interface AutomaticOutcome {
  /** Pages that need OCR were left because the computer is on battery. */
  readonly waitingForPower: boolean;
}

export interface AutomaticDocument {
  readonly documentPath: string;
  /** Changes whenever the saved file does. */
  readonly version: string;
  /** Converts and stores what is missing; rejects when it cannot or was stopped. */
  convert(request: AutomaticRequest): Promise<AutomaticOutcome>;
  onBattery(): Promise<boolean>;
}

export interface AutomaticConversion {
  /** Call whenever the active Document or its saved file may have changed. Cheap. */
  setActiveDocument(document: AutomaticDocument | null): void;
  /** Off until turned on. Turning it off stops a run at once. */
  setEnabled(enabled: boolean): void;
  /** Stored text was cleared: what was converted may be converted again. */
  storedTextCleared(): void;
  /** Told when a run ends, however it ends: it may have stored pages. */
  onRunEnded(listener: (documentPath: string) => void): () => void;
}

/** What the coordinator tells it about the reader's own work. */
export interface AutomaticLane extends AutomaticConversion {
  readerJobStarted(): void;
  /** The reader's work may have changed what is missing of its Document. */
  readerJobEnded(documentPath: string): void;
  documentsChanged(openDocumentPaths: readonly string[]): void;
  /** Stops everything, as for quitting; resolves once the run has stopped. */
  stop(): Promise<void>;
}

interface Run {
  readonly documentPath: string;
  readonly stop: AbortController;
  readonly pause: AbortController;
  ended: Promise<void>;
}

export function createAutomaticConversion(): AutomaticLane {
  let enabled = false;
  let active: AutomaticDocument | null = null;
  /** The active Document has been active long enough. */
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let readerBusy = false;
  let run: Run | null = null;
  /** The Document that was being read when stored text was cleared, until the reader leaves it. */
  let held: string | null = null;
  /** The version of each Document that needs nothing more: converted, or failed. */
  const done = new Map<string, string>();
  const listeners = new Set<(documentPath: string) => void>();
  /** The active Document's version whose OCR waits for power, while the power is watched. */
  let waiting: {
    documentPath: string;
    version: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const stopWaiting = (): void => {
    if (waiting) clearTimeout(waiting.timer);
    waiting = null;
  };
  /** Asks about the power after a while, again and again until it is back. */
  const waitForPower = (documentPath: string, version: string): void => {
    stopWaiting();
    const current = {
      documentPath,
      version,
      timer: setTimeout(() => {
        void active
          ?.onBattery()
          // An answer that can't be had counts as plugged in.
          .catch(() => false)
          .then((onBattery) => {
            if (waiting !== current) return;
            if (onBattery) {
              waitForPower(documentPath, version);
              return;
            }
            waiting = null;
            pump();
          });
      }, AUTOMATIC_RULES.powerCheckMs),
    };
    waiting = current;
  };

  const disarm = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    settled = false;
    stopWaiting();
  };
  /** Waits for the reader to stay on the active Document. */
  const arm = (): void => {
    disarm();
    if (!enabled || readerBusy || !active) return;
    timer = setTimeout(() => {
      timer = null;
      settled = true;
      pump();
    }, AUTOMATIC_RULES.settleMs);
  };

  const request = (current: Run): AutomaticRequest => ({
    firstPages: AUTOMATIC_RULES.firstPages,
    signal: current.stop.signal,
    pause: current.pause.signal,
  });

  const pump = (): void => {
    if (!enabled || !settled || readerBusy || run || !active) return;
    const document = active;
    if (held === document.documentPath) return;
    if (done.get(document.documentPath) === document.version) return;
    if (waiting?.documentPath === document.documentPath) {
      if (waiting.version === document.version) return;
      // A newly saved file may have Text Layer pages to convert, battery or not.
      stopWaiting();
    }
    const current: Run = {
      documentPath: document.documentPath,
      stop: new AbortController(),
      pause: new AbortController(),
      ended: Promise.resolve(),
    };
    run = current;
    const finished = (outcome?: AutomaticOutcome): void => {
      // A failure is silent and final for this version; a stopped run is taken up again, and
      // so is one that left pages waiting for power.
      if (!current.stop.signal.aborted && !current.pause.signal.aborted) {
        if (outcome?.waitingForPower) waitForPower(document.documentPath, document.version);
        else done.set(document.documentPath, document.version);
      }
      run = null;
      for (const listener of [...listeners]) listener(document.documentPath);
      pump();
    };
    current.ended = document.convert(request(current)).then(finished, () => finished());
  };

  return {
    setActiveDocument(document) {
      const changed = document?.documentPath !== active?.documentPath;
      active = document;
      if (!changed) {
        pump();
        return;
      }
      held = null;
      if (run && run.documentPath !== document?.documentPath) run.pause.abort();
      arm();
    },
    setEnabled(value) {
      if (value === enabled) return;
      enabled = value;
      if (!value) run?.stop.abort();
      arm();
    },
    storedTextCleared() {
      done.clear();
      run?.stop.abort();
      // Not straight back into the store: the Document being read waits for another visit.
      held = active?.documentPath ?? null;
    },
    onRunEnded(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readerJobStarted() {
      readerBusy = true;
      run?.stop.abort();
      disarm();
    },
    readerJobEnded(documentPath) {
      // What it was asked to do, such as recognizing every page, can leave pages to redo.
      done.delete(documentPath);
      if (held === documentPath) held = null;
      readerBusy = false;
      arm();
    },
    documentsChanged(openDocumentPaths) {
      if (run && !openDocumentPaths.includes(run.documentPath)) run.stop.abort();
      if (waiting && !openDocumentPaths.includes(waiting.documentPath)) stopWaiting();
      for (const path of done.keys()) {
        if (!openDocumentPaths.includes(path)) done.delete(path);
      }
    },
    async stop() {
      const stopping = run;
      stopping?.stop.abort();
      disarm();
      // The next Document offered starts its wait afresh, as after a quit that was called off.
      active = null;
      await stopping?.ended;
    },
  };
}
