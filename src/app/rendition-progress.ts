/**
 * The conversion progress card (index.html `#rendition-progress`). It is not a dialog: the
 * reader keeps reading while it shows. It never takes focus, shows page counts only once
 * pages are arriving, and speaks through a polite live region at the start, each quarter
 * and on cancelling, not on every page.
 */
import type { RenditionActivity, RenditionCoordinator } from '../reader/rendition-coordinator';

export interface RenditionProgressOptions {
  readonly coordinator: RenditionCoordinator;
  /** Where focus goes when the card disappears while focus is on its Cancel button. */
  readonly restoreFocus: () => void;
}

const pages = (count: number): string => `${count} ${count === 1 ? 'page' : 'pages'}`;

export function mountRenditionProgress({
  coordinator,
  restoreFocus,
}: RenditionProgressOptions): { destroy(): void } | null {
  const root = document.getElementById('rendition-progress');
  const announcer = document.getElementById('rendition-progress-announcer');
  const label = root?.querySelector<HTMLElement>('.rendition-progress-label');
  const bar = root?.querySelector<HTMLProgressElement>('progress');
  const detail = root?.querySelector<HTMLElement>('.rendition-progress-detail');
  const cancel = root?.querySelector<HTMLButtonElement>('[data-rendition-cancel]');
  if (!root || !announcer || !label || !bar || !detail || !cancel) return null;

  let announcedStart = false;
  let announcedQuarter = 0;
  let announcedCancelling = false;
  const say = (text: string) => {
    announcer.textContent = text;
  };

  const render = (activity: RenditionActivity) => {
    const showing = activity.status === 'running' && activity.total !== null;
    if (!showing) {
      const hadFocus = root.contains(document.activeElement);
      root.hidden = true;
      announcedStart = false;
      announcedQuarter = 0;
      announcedCancelling = false;
      cancel.removeAttribute('aria-disabled');
      cancel.textContent = 'Cancel';
      if (hadFocus) restoreFocus();
      return;
    }
    const { total, done, cancelling } = activity;
    const count = total ?? 0;
    root.hidden = false;
    label.textContent = activity.label;
    // Not `disabled`: that would drop focus from the button the reader just pressed.
    if (cancelling) cancel.setAttribute('aria-disabled', 'true');
    else cancel.removeAttribute('aria-disabled');
    cancel.textContent = cancelling ? 'Cancelling…' : 'Cancel';
    if (done === 0) {
      // The text of the pages is read in one pass first: no numbers until pages arrive.
      bar.removeAttribute('value');
      bar.removeAttribute('aria-valuetext');
      bar.max = 1;
      detail.textContent = cancelling
        ? 'Stopping…'
        : `Reading the text of ${pages(count)}. This can take a moment.`;
    } else {
      bar.max = count;
      bar.value = done;
      const text = `${done} of ${pages(count)}`;
      bar.setAttribute('aria-valuetext', text);
      detail.textContent = cancelling ? 'Stopping…' : text;
    }
    if (!announcedStart) {
      announcedStart = true;
      say(`${activity.label}. ${pages(count)}.`);
    }
    const quarter = count > 0 ? Math.floor((done / count) * 4) : 0;
    if (!cancelling && quarter > announcedQuarter && quarter < 4) {
      announcedQuarter = quarter;
      say(`${quarter * 25}% done. ${done} of ${pages(count)}.`);
    }
    if (cancelling && !announcedCancelling) {
      announcedCancelling = true;
      say(`Cancelling the ${activity.kind === 'convert' ? 'conversion' : 'export'}.`);
    }
  };

  const handleCancel = () => {
    if (cancel.getAttribute('aria-disabled') !== 'true') void coordinator.cancel();
  };
  const handleKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      handleCancel();
    }
  };
  cancel.addEventListener('click', handleCancel);
  root.addEventListener('keydown', handleKey);
  const unsubscribe = coordinator.subscribe(render);
  render(coordinator.activity());
  return {
    destroy() {
      unsubscribe();
      cancel.removeEventListener('click', handleCancel);
      root.removeEventListener('keydown', handleKey);
    },
  };
}
