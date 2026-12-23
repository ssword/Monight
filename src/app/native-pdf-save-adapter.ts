import { invoke } from '@tauri-apps/api/core';
import type { NativePdfSaveAdapter, PdfSaveDestination } from '../reader/native-pdf-editing';
import { bytesFromNativeResponse, invokeWithBytes } from './native-bytes';
import { readNativePdf } from './pdf-source';

export const inspectNativePdfEditing = async (
  sourceToken: string | undefined,
): Promise<string | null> => {
  if (!sourceToken) throw new Error('Native editing safety inspection needs a native read');
  return invoke<string | null>('inspect_pdf_editing', { sourceToken });
};

export const nativePdfSaveAdapter: NativePdfSaveAdapter = {
  async prepareBytes(bytes) {
    return bytesFromNativeResponse(
      await invokeWithBytes('prepare_pdf_save', bytes),
      'Invalid prepared native PDF response',
    );
  },
  captureSource: (filePath, bytes) =>
    invokeWithBytes('capture_pdf_source', bytes, { path: filePath }),
  releaseSource: (token) => invoke('release_pdf_source', { token }),
  readSource: (filePath) => readNativePdf(filePath),
  async writeOriginal(token, bytes) {
    return bytesFromNativeResponse(
      await invokeWithBytes('write_original_pdf', bytes, { token }),
      'Invalid native PDF write response',
    );
  },
  chooseDestination: (title) =>
    invoke<PdfSaveDestination | null>('choose_pdf_save_destination', { title }),
  async writeDestination(destination, bytes, sourceToken) {
    return bytesFromNativeResponse(
      await invokeWithBytes('write_pdf_destination', bytes, {
        token: destination.token,
        sourceToken,
      }),
      'Invalid native PDF write response',
    );
  },
  releaseDestination: ({ token }) => invoke('release_pdf_save_destination', { token }),
};
