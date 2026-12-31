import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomaticRequest } from '../reader/automatic-conversion';
import {
  createRenditionCoordinator,
  type RenditionActivity,
} from '../reader/rendition-coordinator';

interface Run {
  readonly path: string;
  readonly version: string;
  readonly request: AutomaticRequest;
  finish(): Promise<void>;
  /** Ends as on battery: the Text Layer pages are stored, the others wait. */
  waitForPower(): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/** The coordinator with a converter that records each automatic run and ends when told to. */
function setup({ enabled = true } = {}) {
  const coordinator = createRenditionCoordinator();
  const runs: Run[] = [];
  const ended: string[] = [];
  coordinator.automatic.onRunEnded((path) => ended.push(path));
  if (enabled) coordinator.automatic.setEnabled(true);
  /** The computer's power, and how often it was asked about. */
  const power = { onBattery: false, asked: 0 };
  const show = (path: string | null, version = '1') =>
    coordinator.automatic.setActiveDocument(
      path === null
        ? null
        : {
            documentPath: path,
            version,
            onBattery: async () => {
              power.asked += 1;
              return power.onBattery;
            },
            convert: (request) =>
              new Promise((resolve, reject) => {
                const settle = async (end: () => void) => {
                  end();
                  await vi.advanceTimersByTimeAsync(0);
                };
                runs.push({
                  path,
                  version,
                  request,
                  finish: () => settle(() => resolve({ waitingForPower: false })),
                  waitForPower: () => {
                    power.onBattery = true;
                    return settle(() => resolve({ waitingForPower: true }));
                  },
                  fail: (error) => settle(() => reject(error)),
                });
              }),
          },
    );
  const wait = (ms = 5000) => vi.advanceTimersByTimeAsync(ms);
  const started = () => runs.map((run) => run.path);
  const run = (index = runs.length - 1): Run => {
    const found = runs[index];
    if (!found) throw new Error(`no automatic run ${index}`);
    return found;
  };
  return { coordinator, runs, ended, show, wait, started, run, power };
}

/** A reader's export or conversion that runs until told to end. */
function readerJob(coordinator: ReturnType<typeof createRenditionCoordinator>) {
  let finish: () => void = () => undefined;
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const start = coordinator.start({
    kind: 'export',
    label: 'Exporting',
    documentPath: '/b.pdf',
    run,
  });
  return {
    start,
    run,
    finish: async () => {
      finish();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('automatic conversion', () => {
  it('starts once a Document has been active for 5 seconds, for its first 50 pages', async () => {
    const { show, wait, started, run } = setup();
    show('/a.pdf');
    await wait(4999);
    expect(started()).toEqual([]);
    show('/a.pdf');
    await wait(1);
    expect(started()).toEqual(['/a.pdf']);
    expect(run().request.firstPages).toBe(50);

    await run().finish();
    show('/a.pdf');
    await wait(60_000);
    expect(started()).toEqual(['/a.pdf']);
  });

  it('converts only the Document being read, not those passed by', async () => {
    const { show, wait, started } = setup();
    for (const path of ['/1.pdf', '/2.pdf', '/3.pdf']) {
      show(path);
      await wait(1000);
    }
    await wait();
    expect(started()).toEqual(['/3.pdf']);
  });

  it('does nothing until it is turned on', async () => {
    const { coordinator, show, wait, started } = setup({ enabled: false });
    show('/a.pdf');
    await wait(60_000);
    expect(started()).toEqual([]);
    coordinator.automatic.setEnabled(true);
    await wait();
    expect(started()).toEqual(['/a.pdf']);
  });

  it('lets the current page finish on a switch, and resumes on return', async () => {
    const { show, wait, started, run } = setup();
    show('/a.pdf');
    await wait();
    show('/b.pdf');
    expect(run(0).request.pause.aborted).toBe(true);
    expect(run(0).request.signal.aborted).toBe(false);
    // One Document at a time: the next waits for the page in progress.
    await wait();
    expect(started()).toEqual(['/a.pdf']);
    await run(0).finish();
    expect(started()).toEqual(['/a.pdf', '/b.pdf']);

    await run(1).finish();
    show('/a.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf', '/a.pdf']);
  });

  it('resumes even when the reader is back before the page in progress is done', async () => {
    const { show, wait, started, run } = setup();
    show('/a.pdf');
    await wait();
    show('/b.pdf');
    show('/a.pdf');
    await run(0).finish();
    await wait();
    expect(started()).toEqual(['/a.pdf', '/a.pdf']);
    expect(run(1).request.pause.aborted).toBe(false);
  });

  it.each([
    [
      'the setting is turned off',
      (c: ReturnType<typeof createRenditionCoordinator>) => c.automatic.setEnabled(false),
    ],
    [
      'the Document is closed',
      (c: ReturnType<typeof createRenditionCoordinator>) => c.documentsChanged([]),
    ],
    ['Monight quits', (c: ReturnType<typeof createRenditionCoordinator>) => void c.cancelAll()],
  ])('stops at once when %s', async (_, stop) => {
    const { coordinator, show, wait, run } = setup();
    show('/a.pdf');
    await wait();
    stop(coordinator);
    expect(run(0).request.signal.aborted).toBe(true);
  });

  it('gives way to the reader at once, without a busy message, and resumes later', async () => {
    const { coordinator, show, wait, started, run } = setup();
    show('/a.pdf');
    await wait();
    const job = readerJob(coordinator);
    expect(job.start.accepted).toBe(true);
    expect(job.run).toHaveBeenCalled();
    expect(run(0).request.signal.aborted).toBe(true);
    await run(0).fail(new Error('cancelled'));
    await wait(60_000);
    expect(started()).toEqual(['/a.pdf']);

    await job.finish();
    await wait();
    expect(started()).toEqual(['/a.pdf', '/a.pdf']);
  });

  it('looks again after the reader has worked on a Document, whose choices may have changed', async () => {
    const { coordinator, show, wait, started, run } = setup();
    show('/b.pdf');
    await wait();
    await run().finish();
    const job = readerJob(coordinator);
    await job.finish();
    await wait();
    expect(started()).toEqual(['/b.pdf', '/b.pdf']);
  });

  it('is invisible: no activity, nothing published, and the reader cannot cancel it', async () => {
    const { coordinator, show, wait, run } = setup();
    const published: RenditionActivity[] = [];
    coordinator.subscribe((activity) => published.push(activity));
    show('/a.pdf');
    await wait();
    expect(coordinator.activity()).toEqual({ status: 'idle' });
    void coordinator.cancel();
    expect(run(0).request.signal.aborted).toBe(false);
    await run(0).finish();
    expect(published).toEqual([]);
  });

  it('says nothing about a failure, and does not try that Document again', async () => {
    const { show, wait, started, run, ended } = setup();
    show('/a.pdf');
    await wait();
    await run().fail(new Error('crashed'));
    expect(ended).toEqual(['/a.pdf']);
    show('/b.pdf');
    await wait();
    await run().finish();
    show('/a.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf']);
  });

  it('is not restarted by an autosave, and looks again once the run is done', async () => {
    const { show, wait, started, run } = setup();
    show('/a.pdf', '1');
    await wait();
    show('/a.pdf', '2');
    show('/a.pdf', '3');
    expect(run(0).request.signal.aborted).toBe(false);
    expect(run(0).request.pause.aborted).toBe(false);
    expect(started()).toHaveLength(1);
    await run(0).finish();
    expect(run().version).toBe('3');
    await run().finish();
    show('/a.pdf', '3');
    await wait();
    expect(started()).toHaveLength(2);
  });

  it('after stored text is cleared, leaves the Document being read until the reader returns', async () => {
    const { coordinator, show, wait, started, run } = setup();
    show('/a.pdf');
    await wait();
    await run().finish();
    show('/b.pdf');
    await wait();
    coordinator.automatic.storedTextCleared();
    expect(run(1).request.signal.aborted).toBe(true);
    await run(1).fail(new Error('cancelled'));
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf']);
    show('/a.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf', '/a.pdf']);
    await run().finish();
    show('/b.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf', '/a.pdf', '/b.pdf']);
  });
});

describe('automatic OCR on battery', () => {
  const minute = 60_000;

  it('is not done: it runs again once power is connected', async () => {
    const { show, wait, started, run, power, ended } = setup();
    show('/a.pdf');
    await wait();
    await run().waitForPower();
    // Text Layer pages were stored.
    expect(ended).toEqual(['/a.pdf']);
    show('/a.pdf');
    await wait(5 * minute);
    expect(started()).toEqual(['/a.pdf']);

    power.onBattery = false;
    await wait(30_000);
    expect(started()).toEqual(['/a.pdf', '/a.pdf']);
    await run().finish();
    const asked = power.asked;
    await wait(5 * minute);
    expect(started()).toHaveLength(2);
    expect(power.asked).toBe(asked);
  });

  it('asks about the power only every half minute, and only while something waits', async () => {
    const { show, wait, run, power } = setup();
    show('/a.pdf');
    await wait(5 * minute);
    expect(power.asked).toBe(0);
    await run().waitForPower();
    await wait(2 * minute);
    expect(power.asked).toBe(4);
  });

  it.each([
    [
      'the setting is turned off',
      (c: ReturnType<typeof createRenditionCoordinator>) => c.automatic.setEnabled(false),
    ],
    [
      'the Document is closed',
      (c: ReturnType<typeof createRenditionCoordinator>) => c.documentsChanged([]),
    ],
    ['Monight quits', (c: ReturnType<typeof createRenditionCoordinator>) => void c.cancelAll()],
    [
      'the reader asks for work of their own',
      (c: ReturnType<typeof createRenditionCoordinator>) => void readerJob(c),
    ],
  ])('stops watching the power when %s', async (_, stop) => {
    const { coordinator, show, wait, run, power } = setup();
    show('/a.pdf');
    await wait();
    await run().waitForPower();
    stop(coordinator);
    await wait(5 * minute);
    expect(power.asked).toBe(0);
  });

  it('converts another Document the reader turns to, and looks at this one again on return', async () => {
    const { show, wait, started, run, power } = setup();
    show('/a.pdf');
    await wait();
    await run().waitForPower();
    show('/b.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf']);
    await run().finish();
    await wait(5 * minute);
    expect(power.asked).toBe(0);
    show('/a.pdf');
    await wait();
    expect(started()).toEqual(['/a.pdf', '/b.pdf', '/a.pdf']);
  });

  it('converts a newly saved version at once, for its Text Layer pages', async () => {
    const { show, wait, started, run } = setup();
    show('/a.pdf', '1');
    await wait();
    await run().waitForPower();
    show('/a.pdf', '2');
    expect(started()).toHaveLength(2);
    expect(run().version).toBe('2');
  });
});
