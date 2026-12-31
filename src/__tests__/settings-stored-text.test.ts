// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keybindDefaultsVersion } from '../scripts/keybind-defaults';
import { SETTINGS_SCHEMA_VERSION } from '../scripts/settings';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/app', () => ({
  getName: async () => 'Monight',
  getVersion: async () => '0.8.1',
  getTauriVersion: async () => '2',
}));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/plugin-store', () => ({
  Store: {
    load: async () => ({
      get: async (key: string) => {
        if (key === 'storageSchemaVersion') return SETTINGS_SCHEMA_VERSION;
        if (key === 'keybindDefaultsVersion') return keybindDefaultsVersion();
      },
      set: async () => {},
      save: async () => {},
    }),
  },
}));

interface Stored {
  documents: number;
  bytes: number;
  clearable: boolean;
}

/** What the native side holds, as the Settings window can see it: totals, and clear. */
function nativeStore(initial: Stored) {
  const state = { usage: initial, clearFails: false, usageFails: false };
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'stored_text_usage') {
      if (state.usageFails) throw new Error('no store');
      return state.usage;
    }
    if (command === 'clear_stored_text') {
      if (state.clearFails) throw 'The folder is busy';
      state.usage = { documents: 0, bytes: 0, clearable: false };
      return undefined;
    }
    throw new Error(`Settings must not call ${command}`);
  });
  return state;
}

async function openSettings(platform = 'MacIntel', language = 'en-US') {
  vi.resetModules();
  vi.stubGlobal('navigator', { platform, language, languages: [language] });
  const page = new DOMParser().parseFromString(readFileSync('settings.html', 'utf8'), 'text/html');
  page.querySelector('script')?.remove();
  document.body.innerHTML = page.body.innerHTML;
  await import('../scripts/settings-page');
}

const summary = () => document.getElementById('stored-text-summary')?.textContent?.trim();
const clearButton = () => document.getElementById('clear-stored-text') as HTMLButtonElement;
const dialog = () => document.getElementById('confirmation-dialog') as HTMLDialogElement;

async function summaryReads(text: string) {
  await vi.waitFor(() => expect(summary()).toBe(text));
}

beforeEach(() => {
  invokeMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it.each([
  ['MacIntel', { documents: 132, bytes: 14_000_000, clearable: true }, '14 MB for 132 Documents'],
  [
    'Win32',
    { documents: 132, bytes: 14 * 1024 * 1024, clearable: true },
    '14 MB for 132 Documents',
  ],
  ['MacIntel', { documents: 1, bytes: 1_500_000, clearable: true }, '1.5 MB for 1 Document'],
  ['MacIntel', { documents: 1, bytes: 1, clearable: true }, '1 byte for 1 Document'],
  ['MacIntel', { documents: 2, bytes: 512, clearable: true }, '512 bytes for 2 Documents'],
  ['Win32', { documents: 3, bytes: 1023, clearable: true }, '1,023 bytes for 3 Documents'],
  ['MacIntel', { documents: 3, bytes: 999, clearable: true }, '999 bytes for 3 Documents'],
  ['MacIntel', { documents: 3, bytes: 999_999, clearable: true }, '1 MB for 3 Documents'],
  ['MacIntel', { documents: 3, bytes: 1_000, clearable: true }, '1 KB for 3 Documents'],
  ['Linux x86_64', { documents: 3, bytes: 1_000, clearable: true }, '1 kB for 3 Documents'],
  [
    'MacIntel',
    { documents: 1200, bytes: 3_400_000_000, clearable: true },
    '3.4 GB for 1,200 Documents',
  ],
  ['MacIntel', { documents: 0, bytes: 40_000, clearable: true }, '40 KB of stored text'],
])('shows %s totals %j as "%s"', async (platform, usage, expected) => {
  nativeStore(usage);
  await openSettings(platform);
  await summaryReads(expected);
});

it('says plainly that nothing is stored, and has nothing to clear', async () => {
  nativeStore({ documents: 0, bytes: 0, clearable: false });
  await openSettings();
  await summaryReads('Nothing is stored.');
  expect(clearButton().getAttribute('aria-disabled')).toBe('true');
  clearButton().click();
  await new Promise((r) => setTimeout(r, 10));
  expect(dialog().open).toBe(false);
});

it('offers to clear what it remembers when no converted text is stored', async () => {
  nativeStore({ documents: 0, bytes: 0, clearable: true });
  await openSettings();
  await summaryReads(
    'No converted text is stored. Monight still keeps notes about some Documents.',
  );
  expect(clearButton().getAttribute('aria-disabled')).toBe('false');
  clearButton().click();
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  const message = dialog().querySelector('[data-confirmation-message]')?.textContent ?? '';
  // True whether or not there is any text, and whatever was noted.
  expect(message).toMatch(/^Delete any text Monight has converted/);
  expect(message).toMatch(/Recognize all pages with OCR/);
  expect(message).toMatch(/which pages could not be converted/);
  expect(message).toMatch(/PDFs are not changed/);
  dialog()
    .querySelector('form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));
  await summaryReads('Nothing is stored.');
  expect(invokeMock).toHaveBeenCalledWith('clear_stored_text');
  expect(clearButton().getAttribute('aria-disabled')).toBe('true');
  expect(clearButton().disabled).toBe(false);
});

it('asks first, says what else is forgotten, and clears nothing when cancelled', async () => {
  const store = nativeStore({ documents: 4, bytes: 2_000_000, clearable: true });
  await openSettings();
  await summaryReads('2 MB for 4 Documents');
  clearButton().click();
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  const message = dialog().querySelector('[data-confirmation-message]')?.textContent ?? '';
  expect(message).toMatch(/Recognize all pages with OCR/);
  expect(message).toMatch(/PDFs are not changed/);
  dialog().querySelector<HTMLElement>('[data-dialog-cancel]')?.click();
  await new Promise((r) => setTimeout(r, 10));
  expect(invokeMock).not.toHaveBeenCalledWith('clear_stored_text');
  expect(store.usage.documents).toBe(4);
  expect(summary()).toBe('2 MB for 4 Documents');
});

it('clears after confirmation and updates the summary', async () => {
  nativeStore({ documents: 4, bytes: 2_000_000, clearable: true });
  await openSettings();
  await summaryReads('2 MB for 4 Documents');
  clearButton().click();
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  dialog()
    .querySelector('form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));
  await summaryReads('Nothing is stored.');
  expect(invokeMock).toHaveBeenCalledWith('clear_stored_text');
  expect(clearButton().getAttribute('aria-disabled')).toBe('true');
  expect(document.getElementById('stored-text-error')?.textContent).toBe('');
});

it('reports a failed clear and keeps what the store still holds', async () => {
  const store = nativeStore({ documents: 4, bytes: 2_000_000, clearable: true });
  store.clearFails = true;
  await openSettings();
  await summaryReads('2 MB for 4 Documents');
  clearButton().click();
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  dialog()
    .querySelector('form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() =>
    expect(document.getElementById('stored-text-error')?.textContent).toContain(
      'The folder is busy',
    ),
  );
  expect(document.getElementById('stored-text-error')?.getAttribute('role')).toBe('alert');
  expect(summary()).toBe('2 MB for 4 Documents');
});

it('says so when the totals cannot be read, and does not offer to clear blindly', async () => {
  const store = nativeStore({ documents: 4, bytes: 2_000_000, clearable: true });
  store.usageFails = true;
  await openSettings();
  await summaryReads('The size of the stored text could not be read.');
  expect(clearButton().getAttribute('aria-disabled')).not.toBe('true');
});

it('refreshes the totals when the window is shown again, as conversions go on in the reader', async () => {
  const store = nativeStore({ documents: 1, bytes: 1_000_000, clearable: true });
  await openSettings();
  await summaryReads('1 MB for 1 Document');
  store.usage = { documents: 2, bytes: 3_000_000, clearable: true };
  window.dispatchEvent(new Event('focus'));
  await summaryReads('3 MB for 2 Documents');
});

it('exposes the summary to screen readers and names the button', async () => {
  nativeStore({ documents: 4, bytes: 2_000_000, clearable: true });
  await openSettings();
  const region = document.getElementById('stored-text-summary');
  expect(region?.getAttribute('aria-live')).toBe('polite');
  expect(clearButton().textContent).toBe('Clear Stored Text');
  expect(clearButton().getAttribute('aria-describedby')).toBe('stored-text-summary');
});
