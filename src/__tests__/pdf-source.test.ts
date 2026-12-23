import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { createTauriPdfSource } from '../app/pdf-source';
import { createInMemoryPdfSource, type PdfSource } from '../reader/pdf-source';

async function expectPdfSourceContract(source: PdfSource): Promise<void> {
  await expect(source.describe('/alias/report.pdf')).resolves.toEqual({
    canonicalPath: '/docs/report.pdf',
    title: 'report.pdf',
  });
  const read = await source.read('/docs/report.pdf');
  expect(read.bytes).toEqual(new Uint8Array([1, 2, 3]));
}

/** A native side whose source read answers with `bytesResponse`. */
const nativeSide = (bytesResponse: () => unknown) =>
  vi.fn(async (command: string, _args?: Record<string, unknown>) => {
    if (command === 'describe_pdf_file') {
      return { canonicalPath: '/docs/report.pdf', title: 'report.pdf' };
    }
    if (command === 'open_pdf_source') return 'source-7';
    if (command === 'read_pdf_source') return bytesResponse();
    if (command === 'release_pdf_source') return null;
    throw new Error(`Unexpected command: ${command}`);
  });

describe('PDF source adapters', () => {
  it('covers the in-memory adapter contract at the Document Intake seam', async () => {
    const source = createInMemoryPdfSource([
      {
        requestedPaths: ['/alias/report.pdf', '/docs/report.pdf'],
        canonicalPath: '/docs/report.pdf',
        title: 'report.pdf',
        bytes: new Uint8Array([1, 2, 3]),
      },
    ]);

    await expectPdfSourceContract(source);
  });

  it('reads a Document natively once, then fetches the bytes of that read by token', async () => {
    const invoke = nativeSide(() => new Uint8Array([1, 2, 3]).buffer);
    const source = createTauriPdfSource(invoke);

    await expectPdfSourceContract(source);

    expect(invoke.mock.calls).toEqual([
      ['describe_pdf_file', { path: '/alias/report.pdf' }],
      ['open_pdf_source', { path: '/docs/report.pdf' }],
      ['read_pdf_source', { sourceToken: 'source-7' }],
    ]);
    await expect(source.read('/docs/report.pdf')).resolves.toMatchObject({
      sourceToken: 'source-7',
    });
  });

  it('releases the native read when its bytes cannot be fetched', async () => {
    const invoke = nativeSide(() => ({ bytes: 'not bytes' }));
    const source = createTauriPdfSource(invoke);

    await expect(source.read('/docs/report.pdf')).rejects.toThrow(
      'Invalid PDF source byte response',
    );
    expect(invoke).toHaveBeenLastCalledWith('release_pdf_source', { token: 'source-7' });
  });

  it.each([
    ['the typed byte view returned by packaged Tauri IPC', () => new Uint8Array([1, 2, 3])],
    [
      'an ArrayBuffer returned from Tauri isolation',
      () => runInNewContext('new Uint8Array([1, 2, 3]).buffer'),
    ],
    ['the numeric byte array fallback returned by packaged Tauri IPC', () => [1, 2, 3]],
  ])('accepts %s', async (_, response) => {
    await expectPdfSourceContract(createTauriPdfSource(nativeSide(response)));
  });

  it('keeps a whole response buffer and copies out only a view of part of one', async () => {
    const whole = new Uint8Array([1, 2, 3]).buffer;
    const kept = await createTauriPdfSource(nativeSide(() => whole)).read('/docs/report.pdf');
    expect(kept.bytes.buffer).toBe(whole);

    const part = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4);
    const copied = await createTauriPdfSource(nativeSide(() => part)).read('/docs/report.pdf');
    expect(copied.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(copied.bytes.buffer.byteLength).toBe(3);
  });
});
