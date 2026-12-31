import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { COPY_PROHIBITED_NOTICE } from '../app/markdown-notices';

it('explains a copy restriction in the same words before and after the converter is asked', () => {
  const native = readFileSync(
    new URL('../../src-tauri/src/markdown_rendition.rs', import.meta.url),
    'utf8',
  );
  expect(native).toContain(`Self::CopyProhibited => f.write_str("${COPY_PROHIBITED_NOTICE}")`);
});
