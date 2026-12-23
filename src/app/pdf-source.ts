import { invoke } from '@tauri-apps/api/core';
import type { DocumentMetadata, PdfRead, PdfSource } from '../reader/pdf-source';
import { bytesFromNativeResponse } from './native-bytes';

export type PdfSourceInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

function parseDocumentMetadata(value: unknown): DocumentMetadata {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('canonicalPath' in value) ||
    typeof value.canonicalPath !== 'string' ||
    !('title' in value) ||
    typeof value.title !== 'string'
  ) {
    throw new Error('Invalid PDF source metadata response');
  }
  return { canonicalPath: value.canonicalPath, title: value.title };
}

/** Has the native side read a Document once and keep that read, then fetches its bytes. */
export async function readNativePdf(
  canonicalPath: string,
  invokeCommand: PdfSourceInvoke = (command, args) => invoke(command, args),
): Promise<PdfRead> {
  const sourceToken = await invokeCommand('open_pdf_source', { path: canonicalPath });
  if (typeof sourceToken !== 'string') throw new Error('Invalid PDF source token response');
  try {
    const bytes = bytesFromNativeResponse(
      await invokeCommand('read_pdf_source', { sourceToken }),
      'Invalid PDF source byte response',
    );
    return { bytes, sourceToken };
  } catch (error) {
    await invokeCommand('release_pdf_source', { token: sourceToken }).catch(() => undefined);
    throw error;
  }
}

export function createTauriPdfSource(
  invokeCommand: PdfSourceInvoke = (command, args) => invoke(command, args),
): PdfSource {
  return {
    async describe(requestedPath) {
      return parseDocumentMetadata(
        await invokeCommand('describe_pdf_file', { path: requestedPath }),
      );
    },
    read: (canonicalPath) => readNativePdf(canonicalPath, invokeCommand),
    async release(sourceToken) {
      await invokeCommand('release_pdf_source', { token: sourceToken });
    },
  };
}
