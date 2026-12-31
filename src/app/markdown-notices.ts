/** Wording shared by the jobs that convert to Markdown: export and Convert All Pages. */
import type { RenditionActivity } from '../reader/rendition-coordinator';

export const pagesLabel = (count: number): string => `${count} ${count === 1 ? 'page' : 'pages'}`;

/** The native converter's refusal, for saying it before the converter is asked. */
export const COPY_PROHIBITED_NOTICE =
  "This PDF prohibits copying its text, so it can't be converted to Markdown.";

/** What to tell a reader who asks for a conversion while one is running. */
export function busyNotice(activity: RenditionActivity): string {
  return activity.status === 'running' && activity.kind === 'convert'
    ? 'Pages are already being converted. Wait for it to finish or cancel it first.'
    : 'An export is already running. Wait for it or cancel it first.';
}

/** The sentences about pages worth checking, with a leading space; empty when there are none. */
export function problemsSummary({
  notConverted,
  lowConfidence,
}: {
  readonly notConverted: readonly number[];
  readonly lowConfidence: readonly number[];
}): string {
  let text = '';
  if (notConverted.length > 0) {
    const shown = notConverted.slice(0, 5).join(', ');
    const more = notConverted.length > 5 ? ', …' : '';
    text += ` ${pagesLabel(notConverted.length)} could not be converted (${notConverted.length === 1 ? 'page' : 'pages'} ${shown}${more}).`;
  }
  if (lowConfidence.length > 0) {
    text += ` ${pagesLabel(lowConfidence.length)} may contain errors.`;
  }
  return text ? `${text} See the list of pages to check.` : '';
}
