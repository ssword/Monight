/**
 * Rendition coordinator (ADR 0007): decides what Markdown Rendition work runs. It owns the
 * one running job, its progress and its cancellation, and knows nothing about exporting: an
 * export, OCR or "convert all pages" is a job it is handed. There is one slot for the
 * reader's jobs, and below them automatic work (`automatic`), which gives way to any of them.
 */
import { type AutomaticConversion, createAutomaticConversion } from './automatic-conversion';

export interface RenditionJobContext {
  /** Aborts when the job is cancelled; pass it to the converter. */
  readonly signal: AbortSignal;
  /** Declares how many pages the job will convert. Until it does, no numbers are shown. */
  begin(total: number): void;
  /** Pages finished so far; never goes backwards or past the total. */
  report(done: number): void;
}

export type RenditionJobKind = 'export' | 'convert';

export interface RenditionJob<T> {
  /** What kind of work this is, for callers that treat kinds differently. */
  readonly kind: RenditionJobKind;
  /** Fit to show the reader, such as "Exporting Report as Markdown". */
  readonly label: string;
  /** The Document the job belongs to: closing it cancels the job; switching away does not. */
  readonly documentPath: string;
  run(context: RenditionJobContext): Promise<T>;
}

export type RenditionJobResult<T> =
  | { readonly status: 'completed'; readonly value: T }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly error: unknown };

export type RenditionActivity =
  | { readonly status: 'idle' }
  | {
      readonly status: 'running';
      readonly kind: RenditionJobKind;
      readonly label: string;
      readonly documentPath: string;
      /** Null until the job has said how many pages it will convert. */
      readonly total: number | null;
      readonly done: number;
      readonly cancelling: boolean;
    };

export type RenditionStart<T> =
  | { readonly accepted: true; readonly result: Promise<RenditionJobResult<T>> }
  | { readonly accepted: false; readonly reason: 'busy'; readonly activity: RenditionActivity };

export interface RenditionCoordinator {
  /** Converting the Document being read without being asked. */
  readonly automatic: AutomaticConversion;
  /** Starts the job unless one is running. */
  start<T>(job: RenditionJob<T>): RenditionStart<T>;
  activity(): RenditionActivity;
  subscribe(listener: (activity: RenditionActivity) => void): () => void;
  /** Stops the running job; resolves once it has stopped. */
  cancel(): Promise<void>;
  /** Stops the running job if it belongs to this Document. */
  cancelDocument(documentPath: string): Promise<void>;
  /** Stops the running job when its Document is no longer among the open ones. */
  documentsChanged(openDocumentPaths: readonly string[]): void;
  /** Stops everything for quitting; resolves once it has stopped. */
  cancelAll(): Promise<void>;
}

type Running = Extract<RenditionActivity, { status: 'running' }>;

export function createRenditionCoordinator(): RenditionCoordinator {
  let current: { state: Running; controller: AbortController; settled: Promise<void> } | null =
    null;
  const listeners = new Set<(activity: RenditionActivity) => void>();
  const automatic = createAutomaticConversion();

  const activity = (): RenditionActivity => (current ? { ...current.state } : { status: 'idle' });
  const publish = (): void => {
    const snapshot = activity();
    for (const listener of [...listeners]) listener(snapshot);
  };
  const update = (job: NonNullable<typeof current>, patch: Partial<Running>): void => {
    if (current !== job) return;
    job.state = { ...job.state, ...patch };
    publish();
  };

  const cancel = async (): Promise<void> => {
    const job = current;
    if (!job) return;
    if (!job.state.cancelling) {
      update(job, { cancelling: true });
      job.controller.abort();
    }
    await job.settled;
  };

  return {
    automatic,
    start<T>(job: RenditionJob<T>): RenditionStart<T> {
      if (current) return { accepted: false, reason: 'busy', activity: activity() };
      const controller = new AbortController();
      const entry = {
        state: {
          status: 'running',
          kind: job.kind,
          label: job.label,
          documentPath: job.documentPath,
          total: null,
          done: 0,
          cancelling: false,
        } as Running,
        controller,
        settled: Promise.resolve(),
      };
      current = entry;
      automatic.readerJobStarted();
      const context: RenditionJobContext = {
        signal: controller.signal,
        begin: (total) => update(entry, { total: Math.max(0, Math.floor(total)), done: 0 }),
        report: (done) => {
          if (entry.state.total === null) return;
          const next = Math.min(Math.max(Math.floor(done), entry.state.done), entry.state.total);
          if (next !== entry.state.done) update(entry, { done: next });
        },
      };
      const result = (async (): Promise<RenditionJobResult<T>> => {
        try {
          return { status: 'completed', value: await job.run(context) };
        } catch (error) {
          // A job that stops because it was cancelled is not a failure.
          return controller.signal.aborted ? { status: 'cancelled' } : { status: 'failed', error };
        }
      })();
      entry.settled = result.then(() => {
        if (current === entry) current = null;
        automatic.readerJobEnded(job.documentPath);
        publish();
      });
      publish();
      return {
        accepted: true,
        result: result.then(async (outcome) => (await entry.settled, outcome)),
      };
    },
    activity,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel,
    async cancelDocument(documentPath) {
      if (current?.state.documentPath === documentPath) await cancel();
    },
    documentsChanged(openDocumentPaths) {
      automatic.documentsChanged(openDocumentPaths);
      const job = current;
      if (job && !openDocumentPaths.includes(job.state.documentPath)) void cancel();
    },
    async cancelAll() {
      await Promise.all([automatic.stop(), cancel()]);
    },
  };
}
