import { invoke } from '@tauri-apps/api/core';
import type { NativePdfSaveAdapter, PdfSaveDestination } from '../reader/native-pdf-editing';
import { bytesFromNativeResponse, invokeWithBytes } from './native-bytes';

export const inspectNativePdfEditing = (bytes: Uint8Array): Promise<string | null> =>
  invokeWithBytes('inspect_pdf_editing', bytes);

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
  async readSource(filePath) {
    return bytesFromNativeResponse(
      await invoke('read_pdf_file', { path: filePath }),
      'Invalid native PDF read response',
    );
  },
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
