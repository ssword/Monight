import { invoke } from '@tauri-apps/api/core';

/**
 * Sends PDF bytes to a native byte command as the raw request body. A JSON number array
 * costs seconds per call for a large PDF. The other arguments travel percent-encoded in a
 * header, because header values must be ASCII and Document paths need not be.
 */
export function invokeWithBytes<T>(
  command: string,
  bytes: Uint8Array,
  args: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>(command, bytes, {
    headers: { 'Monight-Args': encodeURIComponent(JSON.stringify(args)) },
  });
}

/**
 * Turns a Tauri binary command response into bytes owned by the caller. Packaged
 * IPC may deliver an ArrayBuffer from another realm, a typed view, or the numeric
 * array fallback, so none of them can be assumed. IPC hands its buffer over, so a
 * whole buffer is kept as it is; only a view of part of one is copied out.
 */
export function bytesFromNativeResponse(response: unknown, invalidMessage: string): Uint8Array {
  if (Object.prototype.toString.call(response) === '[object ArrayBuffer]') {
    return new Uint8Array(response as ArrayBuffer);
  }
  if (ArrayBuffer.isView(response)) {
    const view = new Uint8Array(response.buffer, response.byteOffset, response.byteLength);
    return view.byteLength === response.buffer.byteLength ? view : view.slice();
  }
  if (
    Array.isArray(response) &&
    response.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
  ) {
    return Uint8Array.from(response);
  }
  throw new Error(invalidMessage);
}
