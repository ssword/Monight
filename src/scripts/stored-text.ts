import { invoke } from '@tauri-apps/api/core';
import { requestConfirmation } from '../app/dialogs';
import { isMacPlatform } from '../lib/platform';

/** What the native store reports to Settings: totals only, never any text. */
export interface StoredTextUsage {
  documents: number;
  bytes: number;
  /** Clearing would remove something, which can be so with no page stored. */
  clearable: boolean;
}

const UNITS = ['kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const;

function isWindowsPlatform(): boolean {
  return (globalThis.navigator?.platform ?? '').toLowerCase().startsWith('win');
}

function userLocale(): string | undefined {
  return globalThis.navigator?.languages?.[0] ?? globalThis.navigator?.language;
}

/**
 * A size as the reader's system writes it: Windows counts 1,024 bytes to a KB, macOS and
 * Linux count 1,000, macOS and Windows write "KB" and Linux "kB". Small sizes are in whole
 * bytes, and one decimal is kept below 10.
 */
export function formatStoredSize(bytes: number): string {
  const locale = userLocale();
  const base = isWindowsPlatform() ? 1024 : 1000;
  if (bytes < base) {
    return new Intl.NumberFormat(locale, {
      style: 'unit',
      unit: 'byte',
      unitDisplay: 'long',
    }).format(bytes);
  }
  let value = bytes;
  let unit = -1;
  const rounded = (n: number) => Number(n.toFixed(n < 10 ? 1 : 0));
  do {
    value /= base;
    unit += 1;
  } while (unit < UNITS.length - 1 && rounded(value) >= base);
  const text = new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: UNITS[unit],
    unitDisplay: 'short',
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
  return isMacPlatform() || isWindowsPlatform() ? text.replace(/\bkB\b/, 'KB') : text;
}

export function describeStoredText({ documents, bytes, clearable }: StoredTextUsage): string {
  if (bytes <= 0 && documents <= 0) {
    return clearable
      ? 'No converted text is stored. Monight still keeps notes about some Documents.'
      : 'Nothing is stored.';
  }
  const size = formatStoredSize(bytes);
  if (documents <= 0) return `${size} of stored text`;
  const count = new Intl.NumberFormat(userLocale()).format(documents);
  return `${size} for ${count} ${documents === 1 ? 'Document' : 'Documents'}`;
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/** Wires the Stored Text row of the Settings window. Returns a function that re-reads the totals. */
export function setupStoredText(): () => Promise<void> {
  const summary = document.getElementById('stored-text-summary');
  const button = document.getElementById('clear-stored-text');
  const errorLine = document.getElementById('stored-text-error');
  if (!summary || !button || !errorLine) return async () => {};

  let latest = 0;
  const refresh = async (): Promise<void> => {
    const request = ++latest;
    try {
      const usage = await invoke<StoredTextUsage>('stored_text_usage');
      if (request !== latest) return;
      summary.textContent = describeStoredText(usage);
      // Not `disabled`: focus stays on the button, which the reader just used.
      button.setAttribute('aria-disabled', String(!usage.clearable));
    } catch {
      if (request !== latest) return;
      summary.textContent = 'The size of the stored text could not be read.';
      button.setAttribute('aria-disabled', 'false');
    }
  };

  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-disabled') === 'true') return;
    const confirmed = await requestConfirmation({
      title: 'Clear stored text?',
      message:
        'Delete any text Monight has converted from your Documents? This also forgets any "Recognize all pages with OCR" choices and which pages could not be converted. Pages are converted again when needed, and recognizing a scan can take a while. Your PDFs are not changed.',
      confirmLabel: 'Clear stored text',
    });
    if (!confirmed) return;
    errorLine.textContent = '';
    try {
      await invoke('clear_stored_text');
    } catch (error) {
      errorLine.textContent = `Stored text could not be cleared: ${messageOf(error)}`;
    }
    await refresh();
  });

  // Conversions go on in the reader while this window is open.
  window.addEventListener('focus', () => void refresh());
  void refresh();
  return refresh;
}
