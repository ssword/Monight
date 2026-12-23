import { invoke } from '@tauri-apps/api/core';
import type { RecoveryDraftAdapter, RecoveryDraftInspection } from '../reader/recovery-drafts';
import { bytesFromNativeResponse, invokeWithBytes } from './native-bytes';

interface NativeDraftMetadata {
  readonly documentPath: string;
  readonly sourceVersion: string;
  readonly editedRevision: number;
}

type NativeDraftInspection =
  | { readonly status: 'none'; readonly sourceVersion: string }
  | { readonly status: 'protected' }
  | { readonly status: 'stale'; readonly sourceVersion: string }
  | {
      readonly status: 'available';
      readonly sourceVersion: string;
      readonly draft: NativeDraftMetadata;
    };

const asBytes = (response: unknown): Uint8Array =>
  bytesFromNativeResponse(response, 'Invalid Recovery Draft response');

export const nativeRecoveryDraftAdapter: RecoveryDraftAdapter = {
  async inspect(documentPath, sourceToken): Promise<RecoveryDraftInspection> {
    if (!sourceToken) throw new Error('Recovery Draft inspection needs a native read');
    const inspection = await invoke<NativeDraftInspection>('inspect_recovery_draft', {
      sourceToken,
    });
    if (inspection.status !== 'available') return inspection;
    const response = await invoke('read_recovery_draft', {
      documentPath,
      sourceVersion: inspection.sourceVersion,
      editedRevision: inspection.draft.editedRevision,
    });
    return {
      ...inspection,
      draft: { ...inspection.draft, bytes: asBytes(response) },
    };
  },
  write: ({ bytes, ...draft }) => invokeWithBytes('write_recovery_draft', bytes, draft),
  repairAfterWrite: async ({ sourceBytes, draftBytes, ...repair }) => {
    const body = new Uint8Array(sourceBytes.length + draftBytes.length);
    body.set(sourceBytes);
    body.set(draftBytes, sourceBytes.length);
    return invokeWithBytes('repair_recovery_draft_after_write', body, {
      ...repair,
      sourceLength: sourceBytes.length,
    });
  },
  reconcile: async ({ sourceBytes, ...reconciliation }) =>
    invokeWithBytes('reconcile_recovery_draft', sourceBytes, reconciliation),
  remove: (documentPath) => invoke('remove_recovery_draft', { documentPath }),
};
