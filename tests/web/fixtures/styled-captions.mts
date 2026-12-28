import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Page, Response } from 'playwright';

export function captionTypeface() {
  const [family, regular, bold] = process.platform === 'win32'
    ? ['Arial', path.join(process.env.SystemRoot!, 'Fonts', 'arial.ttf'), 'arialbd.ttf']
    : process.platform === 'darwin' ? ['Arial', '/System/Library/Fonts/Supplemental/Arial.ttf', 'Arial Bold.ttf']
    : ['DejaVu Sans', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'];
  return { family, regular, bold: path.join(path.dirname(regular), bold) };
}

export function workerRead(page: Page, origin: string, path: string) {
  return page.context().waitForEvent('response', { predicate: response => {
    const url = new URL(response.url());
    return url.origin === origin && decodeURIComponent(url.pathname).toLowerCase() === path.toLowerCase()
      && response.request().method() === 'GET';
  }, timeout: 45000 });
}

export async function assertFont(response: Response, expected: { bytes: number; sha256: string }) {
  assert.equal(response.status(), 200);
  const bytes = await response.body();
  assert.deepEqual({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, expected);
}

export async function assertCaptionPixels(page: Page, selector: string) {
  await page.waitForFunction(target => {
    const canvas = document.querySelector<HTMLCanvasElement>(target);
    if (!canvas?.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!pixels) return false;
    let opaque = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 128 && ++opaque > 100) return true;
    return false;
  }, selector);
}
