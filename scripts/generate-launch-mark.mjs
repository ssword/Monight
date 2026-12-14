import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// The launch screen's icon: the transparent painted M and moon, cropped to the
// paint so it fills its box, at 3x its 64 CSS px height.
const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'design/app-icon-painted-2026/Monight.icon/Assets/painted-m-moon.png');
const output = join(root, 'src/assets/painted-m-mark.png');
const height = 192;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const png = await page.evaluate(
    async ({ dataUrl, height }) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);

      // Faint specks (alpha < 16) are not paint, so they don't widen the crop.
      let left = image.width;
      let top = image.height;
      let right = -1;
      let bottom = -1;
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          if (data[(y * image.width + x) * 4 + 3] < 16) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
      const margin = 8;
      left = Math.max(0, left - margin);
      top = Math.max(0, top - margin);
      right = Math.min(image.width - 1, right + margin);
      bottom = Math.min(image.height - 1, bottom + margin);

      const cropWidth = right - left + 1;
      const cropHeight = bottom - top + 1;
      const width = Math.round((cropWidth * height) / cropHeight);
      const bitmap = await createImageBitmap(image, left, top, cropWidth, cropHeight, {
        resizeWidth: width,
        resizeHeight: height,
        resizeQuality: 'high',
      });
      const target = new OffscreenCanvas(width, height);
      target.getContext('2d').drawImage(bitmap, 0, 0);
      const blob = await target.convertToBlob({ type: 'image/png' });
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    },
    { dataUrl: `data:image/png;base64,${readFileSync(source).toString('base64')}`, height },
  );
  writeFileSync(output, Uint8Array.from(png));
  console.log(`Wrote ${relative(root, output)}`);
} finally {
  await browser.close();
}
