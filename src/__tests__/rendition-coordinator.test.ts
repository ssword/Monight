import { describe, expect, it } from 'vitest';
import {
  createRenditionCoordinator,
  type RenditionActivity,
  type RenditionJobContext,
} from '../reader/rendition-coordinator';

interface Gate<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}
const gate = <T = void>(): Gate<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** A job that waits on the gate, and rejects when its signal aborts, as a stoppable converter does. */
const stoppable = (work: Gate<string>, seen?: (context: RenditionJobContext) => void) =>
  ({
    kind: 'export',
    label: 'Exporting Report',
    documentPath: '/docs/report.pdf',
    run: (context: RenditionJobContext) => {
      seen?.(context);
      return new Promise<string>((resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('stopped')));
        work.promise.then(resolve, reject);
      });
    },
  }) as const;

describe('rendition coordinator', () => {
  it('runs one job and reports its value', async () => {
    const coordinator = createRenditionCoordinator();
    const started = coordinator.start({
      kind: 'export',
      label: 'x',
      documentPath: '/a.pdf',
      run: async () => 'done',
    });
    expect(started.accepted).toBe(true);
    if (!started.accepted) return;
    expect(await started.result).toEqual({ status: 'completed', value: 'done' });
    expect(coordinator.activity()).toEqual({ status: 'idle' });
  });

  it('refuses a second job while one is running, then accepts one after it ends', async () => {
    const coordinator = createRenditionCoordinator();
    const work = gate<string>();
    const first = coordinator.start(stoppable(work));
    const second = coordinator.start(stoppable(gate<string>()));
    expect(second).toMatchObject({ accepted: false, reason: 'busy' });
    work.resolve('ok');
    if (first.accepted) await first.result;
    expect(coordinator.start({ ...stoppable(gate()), run: async () => 'again' }).accepted).toBe(
      true,
    );
  });

  it('shows no page numbers until the job knows its total, then pages done of total', async () => {
    const coordinator = createRenditionCoordinator();
    const work = gate<string>();
    let context!: RenditionJobContext;
    coordinator.start(
      stoppable(work, (c) => {
        context = c;
      }),
    );
    expect(coordinator.activity()).toMatchObject({ status: 'running', total: null, done: 0 });
    context.begin(40);
    context.report(0);
    expect(coordinator.activity()).toMatchObject({ total: 40, done: 0 });
    context.report(7);
    expect(coordinator.activity()).toMatchObject({ total: 40, done: 7 });
    context.report(3);
    expect(coordinator.activity()).toMatchObject({ done: 7 });
    context.report(99);
    expect(coordinator.activity()).toMatchObject({ done: 40 });
  });

  it('tells subscribers about every change and stops after unsubscribe', async () => {
    const coordinator = createRenditionCoordinator();
    const seen: RenditionActivity[] = [];
    const unsubscribe = coordinator.subscribe((activity) => seen.push(activity));
    const work = gate<string>();
    let context!: RenditionJobContext;
    const started = coordinator.start(
      stoppable(work, (c) => {
        context = c;
      }),
    );
    context.begin(2);
    context.report(1);
    work.resolve('x');
    if (started.accepted) await started.result;
    expect(seen.map((a) => a.status)).toEqual(['running', 'running', 'running', 'idle']);
    unsubscribe();
    coordinator.start({ ...stoppable(gate()), run: async () => 1 });
    expect(seen).toHaveLength(4);
  });

  it('cancel aborts the job, marks it cancelling, and resolves once the job has stopped', async () => {
    const coordinator = createRenditionCoordinator();
    const work = gate<string>();
    const started = coordinator.start(stoppable(work));
    if (!started.accepted) throw new Error('busy');
    const cancelled = coordinator.cancel();
    expect(coordinator.activity()).toMatchObject({ status: 'running', cancelling: true });
    await cancelled;
    expect(await started.result).toEqual({ status: 'cancelled' });
    expect(coordinator.activity()).toEqual({ status: 'idle' });
  });

  it('a job that finishes despite a late cancel is reported as completed, not cancelled', async () => {
    const coordinator = createRenditionCoordinator();
    const started = coordinator.start({
      kind: 'export',
      label: 'x',
      documentPath: '/a.pdf',
      // Ignores the signal: the file was already written when the cancel landed.
      run: async () => {
        await Promise.resolve();
        return 'written';
      },
    });
    if (!started.accepted) throw new Error('busy');
    void coordinator.cancel();
    expect(await started.result).toEqual({ status: 'completed', value: 'written' });
  });

  it('reports a failure that was not a cancel', async () => {
    const coordinator = createRenditionCoordinator();
    const boom = new Error('boom');
    const started = coordinator.start({
      kind: 'export',
      label: 'x',
      documentPath: '/a.pdf',
      run: async () => {
        throw boom;
      },
    });
    if (!started.accepted) throw new Error('busy');
    expect(await started.result).toEqual({ status: 'failed', error: boom });
  });

  describe('Document scope', () => {
    it('closing the Document the job belongs to cancels it', async () => {
      const coordinator = createRenditionCoordinator();
      const started = coordinator.start(stoppable(gate<string>()));
      if (!started.accepted) throw new Error('busy');
      await coordinator.cancelDocument('/docs/report.pdf');
      expect(await started.result).toEqual({ status: 'cancelled' });
    });

    it('a different Document closing leaves the job running, and so does switching Documents', async () => {
      const coordinator = createRenditionCoordinator();
      const work = gate<string>();
      const started = coordinator.start(stoppable(work));
      if (!started.accepted) throw new Error('busy');
      await coordinator.cancelDocument('/docs/other.pdf');
      expect(coordinator.activity()).toMatchObject({ status: 'running', cancelling: false });
      work.resolve('ok');
      expect(await started.result).toEqual({ status: 'completed', value: 'ok' });
    });

    it('follows the reader: cancels when the Document leaves the open set, not when it only loses focus', async () => {
      const coordinator = createRenditionCoordinator();
      const started = coordinator.start(stoppable(gate<string>()));
      if (!started.accepted) throw new Error('busy');
      coordinator.documentsChanged(['/docs/other.pdf', '/docs/report.pdf']);
      expect(coordinator.activity()).toMatchObject({ cancelling: false });
      coordinator.documentsChanged(['/docs/other.pdf']);
      expect(await started.result).toEqual({ status: 'cancelled' });
    });
  });

  it('cancelAll for quitting stops the job and waits for it', async () => {
    const coordinator = createRenditionCoordinator();
    const started = coordinator.start(stoppable(gate<string>()));
    if (!started.accepted) throw new Error('busy');
    await coordinator.cancelAll();
    expect(coordinator.activity()).toEqual({ status: 'idle' });
    expect(await started.result).toEqual({ status: 'cancelled' });
  });

  it('cancel with nothing running does nothing', async () => {
    const coordinator = createRenditionCoordinator();
    await coordinator.cancel();
    await coordinator.cancelAll();
    expect(coordinator.activity()).toEqual({ status: 'idle' });
  });
});
