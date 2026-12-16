import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeRecoveryDraftAdapter } from '../app/recovery-draft-adapter';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const byteCommandArgs = (options: unknown): unknown =>
  JSON.parse(
    decodeURIComponent((options as { headers: Record<string, string> }).headers['Monight-Args']),
  );

describe('native Recovery Draft adapter', () => {
  beforeEach(() => vi.mocked(invoke).mockReset());

  it('loads available bytes only after native identity and source-version inspection', async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        status: 'available',
        sourceVersion: 'source-v1',
        draft: {
          documentPath: '/docs/report.pdf',
          sourceVersion: 'source-v1',
          editedRevision: 3,
        },
      })
      .mockResolvedValueOnce(new Uint8Array([7, 8]).buffer);

    await expect(
      nativeRecoveryDraftAdapter.inspect('/docs/report.pdf', new Uint8Array([1, 2])),
    ).resolves.toEqual({
      status: 'available',
      sourceVersion: 'source-v1',
      draft: {
        documentPath: '/docs/report.pdf',
        sourceVersion: 'source-v1',
        editedRevision: 3,
        bytes: new Uint8Array([7, 8]),
      },
    });
    const [inspectCall, ...laterCalls] = vi.mocked(invoke).mock.calls;
    expect(inspectCall?.[0]).toBe('inspect_recovery_draft');
    expect(inspectCall?.[1]).toEqual(new Uint8Array([1, 2]));
    expect(byteCommandArgs(inspectCall?.[2])).toEqual({ documentPath: '/docs/report.pdf' });
    expect(laterCalls).toEqual([
      [
        'read_recovery_draft',
        {
          documentPath: '/docs/report.pdf',
          sourceVersion: 'source-v1',
          editedRevision: 3,
        },
      ],
    ]);
  });

  it('passes edited revision and bytes to the native atomic writer', async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);

    await nativeRecoveryDraftAdapter.write({
      documentPath: '/docs/report.pdf',
      sourceVersion: 'source-v1',
      editedRevision: 4,
      bytes: new Uint8Array([3, 4]),
    });

    const [[command, body, options]] = vi.mocked(invoke).mock.calls;
    expect([command, body]).toEqual(['write_recovery_draft', new Uint8Array([3, 4])]);
    expect(byteCommandArgs(options)).toEqual({
      documentPath: '/docs/report.pdf',
      sourceVersion: 'source-v1',
      editedRevision: 4,
    });
  });

  it('repairs a draft against an already-written source in one native operation', async () => {
    vi.mocked(invoke).mockResolvedValue({ sourceVersion: 'source-v2' });

    await expect(
      nativeRecoveryDraftAdapter.repairAfterWrite?.({
        documentPath: '/docs/report.pdf',
        sourceBytes: new Uint8Array([1, 2]),
        editedRevision: 5,
        draftBytes: new Uint8Array([3]),
      }),
    ).resolves.toEqual({ sourceVersion: 'source-v2' });

    const [[command, body, options]] = vi.mocked(invoke).mock.calls;
    expect([command, body]).toEqual([
      'repair_recovery_draft_after_write',
      new Uint8Array([1, 2, 3]),
    ]);
    expect(byteCommandArgs(options)).toEqual({
      documentPath: '/docs/report.pdf',
      editedRevision: 5,
      sourceLength: 2,
    });
  });
});
