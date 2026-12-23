export interface DocumentMetadata {
  readonly canonicalPath: string;
  readonly title: string;
}

/**
 * A Document's bytes as the native side read them. `sourceToken` names that read on the
 * native side, so later checks refer to it instead of sending the bytes back. Whoever
 * holds a token releases it once no Document uses the read.
 */
export interface PdfRead {
  readonly bytes: Uint8Array;
  readonly sourceToken?: string;
}

export interface PdfSource {
  describe(requestedPath: string): Promise<DocumentMetadata>;
  read(canonicalPath: string): Promise<PdfRead>;
  release?(sourceToken: string): Promise<void>;
}

export interface InMemoryPdfDocument extends DocumentMetadata {
  readonly requestedPaths?: readonly string[];
  readonly bytes: Uint8Array;
}

export function createInMemoryPdfSource(documents: readonly InMemoryPdfDocument[]): PdfSource {
  const metadataByRequestedPath = new Map<string, DocumentMetadata>();
  const bytesByCanonicalPath = new Map<string, Uint8Array>();

  for (const document of documents) {
    const metadata = {
      canonicalPath: document.canonicalPath,
      title: document.title,
    };
    metadataByRequestedPath.set(document.canonicalPath, metadata);
    for (const requestedPath of document.requestedPaths ?? []) {
      metadataByRequestedPath.set(requestedPath, metadata);
    }
    bytesByCanonicalPath.set(document.canonicalPath, document.bytes.slice());
  }

  return {
    async describe(requestedPath) {
      const metadata = metadataByRequestedPath.get(requestedPath);
      if (!metadata) throw new Error(`Unknown Document path: ${requestedPath}`);
      return metadata;
    },
    async read(canonicalPath) {
      const bytes = bytesByCanonicalPath.get(canonicalPath);
      if (!bytes) throw new Error(`Unknown canonical Document path: ${canonicalPath}`);
      return { bytes: bytes.slice() };
    },
  };
}
