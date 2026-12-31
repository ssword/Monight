import { type PageRangeResult, parsePageRange } from '../reader/page-range';
import type { UnsavedDocumentChoice, UnsavedDocumentRequest } from '../reader/reader-actions';
import type { RecoveryDraftChoice, RecoveryDraftRequest } from '../reader/recovery-drafts';
import { pagesLabel } from './markdown-notices';

export type PasswordRequestReason = 'required' | 'incorrect';

export interface ConfirmationRequest {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  dismissible?: boolean;
}

function requireDialog(id: string): HTMLDialogElement {
  const dialog = document.getElementById(id);
  if (!(dialog instanceof HTMLDialogElement)) {
    throw new Error(`Dialog '${id}' is not available`);
  }
  return dialog;
}

const KEEP_DIALOG_OPEN = Symbol('keep-dialog-open');

function requestDialogValue<T>({
  dialog,
  form,
  cancelButton,
  cancelValue,
  dismissValue = cancelValue,
  submitValue,
  focusTarget,
  afterFocus,
  signal,
}: {
  dialog: HTMLDialogElement;
  form: HTMLFormElement;
  cancelButton: HTMLButtonElement;
  cancelValue: T;
  dismissValue?: T | typeof KEEP_DIALOG_OPEN;
  submitValue: () => T | typeof KEEP_DIALOG_OPEN;
  focusTarget: HTMLElement;
  afterFocus?: () => void;
  signal?: AbortSignal;
}): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      form.removeEventListener('submit', handleSubmit);
      cancelButton.removeEventListener('click', handleCancel);
      dialog.removeEventListener('cancel', handleDialogCancel);
      signal?.removeEventListener('abort', handleAbort);
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const handleSubmit = (event: SubmitEvent) => {
      event.preventDefault();
      const value = submitValue();
      if (value !== KEEP_DIALOG_OPEN) finish(value);
    };
    const handleCancel = () => finish(cancelValue);
    const handleAbort = () => finish(cancelValue);
    const handleDialogCancel = (event: Event) => {
      event.preventDefault();
      if (dismissValue !== KEEP_DIALOG_OPEN) finish(dismissValue);
    };

    form.addEventListener('submit', handleSubmit);
    cancelButton.addEventListener('click', handleCancel);
    dialog.addEventListener('cancel', handleDialogCancel);
    if (signal?.aborted) {
      finish(cancelValue);
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });
    dialog.showModal();
    focusTarget.focus();
    afterFocus?.();
  });
}

export function requestPdfPassword(
  fileName: string,
  reason: PasswordRequestReason,
  signal?: AbortSignal,
): Promise<string | null> {
  const dialog = requireDialog('password-dialog');
  const form = dialog.querySelector<HTMLFormElement>('form');
  const title = dialog.querySelector<HTMLElement>('[data-password-title]');
  const message = dialog.querySelector<HTMLElement>('[data-password-message]');
  const input = dialog.querySelector<HTMLInputElement>('input[name="password"]');
  const cancelButton = dialog.querySelector<HTMLButtonElement>('[data-dialog-cancel]');

  if (!form || !input || !cancelButton) {
    throw new Error('Password dialog is incomplete');
  }

  if (title) title.textContent = `Unlock ${fileName}`;
  if (message) {
    message.textContent =
      reason === 'incorrect'
        ? 'That password was incorrect. Please try again.'
        : 'This PDF is encrypted. Enter its password to continue.';
  }
  input.value = '';

  return requestDialogValue({
    dialog,
    form,
    cancelButton,
    cancelValue: null,
    submitValue: () => input.value || KEEP_DIALOG_OPEN,
    focusTarget: input,
    ...(signal ? { signal } : {}),
  });
}

/** Go ▸ Go to Page…: asks for a page of the active Document; null when cancelled. */
export function requestPageNumber({
  currentPage,
  pageCount,
}: {
  currentPage: number;
  pageCount: number;
}): Promise<number | null> {
  const dialog = requireDialog('go-to-page-dialog');
  const form = dialog.querySelector<HTMLFormElement>('form');
  const range = dialog.querySelector<HTMLElement>('[data-go-to-page-range]');
  const input = dialog.querySelector<HTMLInputElement>('input[name="page"]');
  const cancelButton = dialog.querySelector<HTMLButtonElement>('[data-dialog-cancel]');
  if (!form || !input || !cancelButton) {
    throw new Error('Go to Page dialog is incomplete');
  }

  if (range) range.textContent = `Enter a page from 1 to ${pageCount}.`;
  input.min = '1';
  input.max = String(pageCount);
  input.value = String(currentPage);

  return requestDialogValue<number | null>({
    dialog,
    form,
    cancelButton,
    cancelValue: null,
    submitValue: () => {
      const page = Number(input.value);
      return Number.isInteger(page) && page >= 1 && page <= pageCount ? page : KEEP_DIALOG_OPEN;
    },
    focusTarget: input,
    afterFocus: () => input.select(),
  });
}

/** The pages to export, and what the reader did with "Recognize all pages with OCR". */
export type MarkdownExportChoice = Extract<PageRangeResult, { ok: true }> & {
  /** Absent when the reader left it alone: what the Document remembers applies. */
  readonly recognizeAll?: boolean;
};

/**
 * File ▸ Export as Markdown…: all pages or a page range of the Document. Resolves with the
 * pages to convert (`pages` null: every page), or null when dismissed. A range that does
 * not fit the Document is explained in the dialog and nothing is exported.
 *
 * The dialog does not wait for `recognizeAll`, the Document's remembered choice, which takes
 * a while to find on a big Document. Until it arrives the box shows neither state.
 */
export function requestMarkdownExportRange({
  pageCount,
  fileName,
  recognizeAll,
  signal,
}: {
  pageCount: number;
  fileName: string;
  recognizeAll: Promise<boolean | null>;
  signal?: AbortSignal;
}): Promise<MarkdownExportChoice | null> {
  const dialog = requireDialog('markdown-export-dialog');
  const form = dialog.querySelector<HTMLFormElement>('form');
  const summary = dialog.querySelector<HTMLElement>('[data-markdown-export-summary]');
  const allLabel = dialog.querySelector<HTMLElement>('[data-markdown-export-all]');
  const all = dialog.querySelector<HTMLInputElement>('input[name="scope"][value="all"]');
  const ranged = dialog.querySelector<HTMLInputElement>('input[name="scope"][value="range"]');
  const input = dialog.querySelector<HTMLInputElement>('input[name="range"]');
  const error = dialog.querySelector<HTMLElement>('#markdown-export-error');
  const recognize = dialog.querySelector<HTMLInputElement>('input[name="recognizeAll"]');
  const cancelButton = dialog.querySelector<HTMLButtonElement>('[data-dialog-cancel]');
  if (!form || !all || !ranged || !input || !error || !recognize || !cancelButton) {
    throw new Error('Export as Markdown dialog is incomplete');
  }

  const pages = pagesLabel(pageCount);
  if (summary)
    summary.textContent = `${fileName} has ${pages}. Choose which to export as Markdown.`;
  if (allLabel) allLabel.textContent = `All pages (${pageCount})`;
  all.checked = true;
  input.value = '';
  const clearError = () => {
    error.hidden = true;
    error.textContent = '';
    input.removeAttribute('aria-invalid');
  };
  clearError();
  const chooseRange = () => {
    ranged.checked = true;
  };
  const handleInput = () => {
    chooseRange();
    clearError();
  };
  const handleScope = () => {
    clearError();
    if (all.checked) return;
    input.focus();
  };
  input.addEventListener('focus', chooseRange);
  input.addEventListener('input', handleInput);
  all.addEventListener('change', handleScope);
  ranged.addEventListener('change', handleScope);
  recognize.checked = false;
  recognize.indeterminate = true;
  let chosen = false;
  let closed = false;
  const handleRecognize = () => {
    chosen = true;
    recognize.indeterminate = false;
  };
  recognize.addEventListener('change', handleRecognize);
  void recognizeAll
    .catch(() => null)
    .then((remembered) => {
      if (closed || chosen) return;
      // Nothing is remembered of a Document that needs a password, so the option is off.
      recognize.checked = remembered ?? false;
      recognize.indeterminate = false;
    });
  const choice = (range: Extract<PageRangeResult, { ok: true }>): MarkdownExportChoice =>
    chosen ? { ...range, recognizeAll: recognize.checked } : range;

  return requestDialogValue<MarkdownExportChoice | null>({
    dialog,
    form,
    cancelButton,
    cancelValue: null,
    submitValue: () => {
      if (all.checked) return choice({ ok: true, pages: null, count: pageCount });
      const parsed = parsePageRange(input.value, pageCount);
      if (parsed.ok) return choice(parsed);
      error.textContent = parsed.message;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return KEEP_DIALOG_OPEN;
    },
    focusTarget: all,
    ...(signal ? { signal } : {}),
  }).finally(() => {
    closed = true;
    recognize.removeEventListener('change', handleRecognize);
    input.removeEventListener('focus', chooseRange);
    input.removeEventListener('input', handleInput);
    all.removeEventListener('change', handleScope);
    ranged.removeEventListener('change', handleScope);
  });
}

export function requestConfirmation({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  dismissible = true,
}: ConfirmationRequest): Promise<boolean> {
  const dialog = requireDialog('confirmation-dialog');
  const form = dialog.querySelector<HTMLFormElement>('form');
  const titleElement = dialog.querySelector<HTMLElement>('[data-confirmation-title]');
  const messageElement = dialog.querySelector<HTMLElement>('[data-confirmation-message]');
  const confirmButton = dialog.querySelector<HTMLButtonElement>('[data-dialog-confirm]');
  const cancelButton = dialog.querySelector<HTMLButtonElement>('[data-dialog-cancel]');

  if (!form || !titleElement || !messageElement || !confirmButton || !cancelButton) {
    throw new Error('Confirmation dialog is incomplete');
  }

  titleElement.textContent = title;
  messageElement.textContent = message;
  confirmButton.textContent = confirmLabel;
  cancelButton.textContent = cancelLabel;

  return requestDialogValue({
    dialog,
    form,
    cancelButton,
    cancelValue: false,
    dismissValue: dismissible ? false : KEEP_DIALOG_OPEN,
    submitValue: () => true,
    focusTarget: confirmButton,
  });
}

export function showToast(message: string, tone: 'info' | 'error' = 'info'): void {
  const region = document.getElementById('toast-region');
  if (!region) return;

  const toast = document.createElement('div');
  toast.className = `toast toast-${tone}`;
  toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  toast.textContent = message;
  region.appendChild(toast);

  window.setTimeout(() => {
    toast.classList.add('toast-leaving');
    window.setTimeout(() => toast.remove(), 180);
  }, 3200);
}

let pdfDecisionTail = Promise.resolve();

function requestPdfDecision<T extends string>(
  title: string,
  message: string,
  choices: ReadonlyArray<readonly [T, string]>,
  cancelValue: T,
  isCurrent: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<T> {
  const result = pdfDecisionTail.then(() => {
    if (!isCurrent()) return cancelValue;
    const dialog = document.createElement('dialog');
    dialog.className = 'app-dialog pdf-decision-dialog';
    const heading = document.createElement('h2');
    heading.id = 'pdf-decision-title';
    heading.textContent = title;
    dialog.setAttribute('aria-labelledby', heading.id);
    const description = document.createElement('p');
    description.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'dialog-actions';
    dialog.append(heading, description, actions);
    return new Promise<T>((resolve) => {
      const finish = (choice: T) => {
        signal?.removeEventListener('abort', handleAbort);
        dialog.close();
        dialog.remove();
        resolve(choice);
      };
      const handleAbort = () => finish(cancelValue);
      for (const [choice, label] of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className =
          choice === 'save' || choice === 'recover' ? 'dialog-primary' : 'dialog-secondary';
        button.textContent = label;
        button.addEventListener('click', () => finish(choice));
        actions.append(button);
      }
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        finish(cancelValue);
      });
      if (signal?.aborted) {
        finish(cancelValue);
        return;
      }
      signal?.addEventListener('abort', handleAbort, { once: true });
      document.body.append(dialog);
      dialog.showModal();
      actions.querySelector<HTMLButtonElement>('button:last-child')?.focus();
    });
  });
  pdfDecisionTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** All destructive recovery choices require an explicit button click. */
export function requestPdfSaveFailure(
  title: string,
  message: string,
  isCurrent?: () => boolean,
): Promise<'save-as' | 'reload' | 'cancel'> {
  return requestPdfDecision<'save-as' | 'reload' | 'cancel'>(
    `Could not save ${title}`,
    `${message} Your unsaved edits are retained.`,
    [
      ['save-as', 'Save As…'],
      ...(/conflict/i.test(message) ? [['reload', 'Discard edits and reload'] as const] : []),
      ['cancel', 'Keep editing'],
    ],
    'cancel',
    isCurrent,
  );
}

export function requestUnsavedDocument({
  title,
  error,
}: UnsavedDocumentRequest): Promise<UnsavedDocumentChoice> {
  return requestPdfDecision<UnsavedDocumentChoice>(
    `Save changes to ${title}?`,
    error
      ? `${String(error)} Your unsaved changes are retained.`
      : 'Your annotation changes will be lost if you discard them.',
    [
      ['save', error ? 'Retry Save' : 'Save'],
      ...(error ? [['save-as', 'Save As…'] as const] : []),
      ['discard', 'Discard'],
      ['cancel', 'Cancel'],
    ],
    'cancel',
  );
}

export function requestRecoveryDraft({
  title,
  signal,
}: RecoveryDraftRequest): Promise<RecoveryDraftChoice> {
  return requestPdfDecision<RecoveryDraftChoice>(
    `Recover changes to ${title}?`,
    'Monight found annotation work from an interrupted app run. Recovering it will not save the PDF.',
    [
      ['recover', 'Recover'],
      ['discard', 'Discard'],
      ['cancel', 'Not Now'],
    ],
    'cancel',
    () => !signal?.aborted,
    signal,
  );
}
