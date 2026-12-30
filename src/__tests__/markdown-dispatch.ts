/** Stands in for Reader Actions' dispatch of the two Markdown actions, for the flow tests. */
import type {
  MarkdownConversionOutcome,
  MarkdownExportOutcome,
} from '../reader/markdown-rendition';
import type { DispatchReaderActionOutcome, ReaderAction } from '../reader/reader-actions';

export function dispatching<Options, Outcome extends object>(
  type: 'exportMarkdown' | 'convertMarkdown',
  run: (options: Options) => Promise<Outcome | null>,
): DispatchReaderActionOutcome {
  return async (action: ReaderAction) => {
    if (action.type !== type) throw new Error(`unexpected ${action.type}`);
    try {
      const outcome = await run(action as unknown as Options);
      if (!outcome) return { status: 'no-op', revision: 0 };
      if (action.type === 'exportMarkdown')
        action.onExported(outcome as unknown as MarkdownExportOutcome);
      else if (action.type === 'convertMarkdown') {
        action.onConverted(outcome as unknown as MarkdownConversionOutcome);
      }
      return { status: 'performed', revision: 0 };
    } catch (error) {
      return { status: 'failure', error, revision: 0 };
    }
  };
}
