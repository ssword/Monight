import { isTauri } from '@tauri-apps/api/core';
import type { PrintAdapter } from '../reader/reader-actions';
import { browserPrintAdapter } from './browser-print-adapter';
import { invokeWithBytes } from './native-bytes';

export function createTauriPrintAdapter({
  nativeMacOS = () => isTauri() && navigator.platform.startsWith('Mac'),
  invokeCommand = invokeWithBytes,
  fallback = browserPrintAdapter,
}: {
  nativeMacOS?: () => boolean;
  invokeCommand?: (
    command: string,
    bytes: Uint8Array,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  fallback?: PrintAdapter;
} = {}): PrintAdapter {
  return {
    async print(request) {
      if (nativeMacOS()) {
        await invokeCommand('print_pdf', request.bytes, { title: request.title });
      } else {
        await fallback.print(request);
      }
    },
  };
}
