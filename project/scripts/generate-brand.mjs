/** Rebuild Windows and web artwork from one vector source. Requires host dev dependencies. */
import { chromium } from '../host/node_modules/playwright-core/index.mjs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const mark = `<defs><linearGradient id="stone" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#253c45"/><stop offset="1" stop-color="#101d26"/></linearGradient><linearGradient id="front" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#e0fff5"/><stop offset="1" stop-color="#62d5bb"/></linearGradient><linearGradient id="side" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#62d5bb"/><stop offset="1" stop-color="#249e8f"/></linearGradient></defs><rect x="4" y="4" width="120" height="120" rx="30" fill="url(#stone)"/><rect x="4.5" y="4.5" width="119" height="119" rx="29.5" fill="none" stroke="#ffffff" stroke-opacity=".12"/><path d="M28 61 42 53 56 61 56 94 42 102 28 94Z" fill="#70a9aa"/><path d="m28 61 14 8 14-8-14-8Z" fill="#bbd8d7"/><path d="M42 69v33l14-8V61Z" fill="#477878"/><path d="m72 47 14-8 14 8v47l-14 8-14-8Z" fill="#8ebdb9"/><path d="m72 47 14 8 14-8-14-8Z" fill="#cceae2"/><path d="M86 55v47l14-8V47Z" fill="#518f8b"/><path d="m50 33 14-8 14 8v69l-14 8-14-8Z" fill="url(#front)"/><path d="m50 33 14 8 14-8-14-8Z" fill="#edfff8"/><path d="M64 41v69l14-8V33Z" fill="url(#side)"/>`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">${mark}</svg>`;
const brand = join(root, 'host/public/brand'); await mkdir(brand, { recursive: true });
await writeFile(join(brand, 'basalt-app.svg'), svg);
for (const theme of ['light', 'dark']) {
  const color = theme === 'light' ? '#172c36' : '#edf9f5';
  await writeFile(join(brand, `basalt-mark-${theme}.svg`), svg);
  await writeFile(join(brand, `basalt-lockup-${theme}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 182 48"><svg width="48" height="48" viewBox="0 0 128 128">${mark}</svg><text x="59" y="34" fill="${color}" font-family="Segoe UI,Arial,sans-serif" font-size="31" font-weight="650" letter-spacing="-.8">Basalt</text></svg>`);
}
await writeFile(join(root, 'host/public/favicon.svg'), svg);
const browser = await chromium.launch({ channel: process.env.BASALT_BRAND_BROWSER ?? 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
  await page.setContent(`<style>*{box-sizing:border-box}html,body{margin:0;background:transparent;width:100%;height:100%}svg{display:block;width:100%;height:100%}</style>${svg}`);
  const render = async (width, height, path) => { await page.setViewportSize({ width, height }); const png = await page.screenshot({ omitBackground: true }); if (path) await writeFile(path, png); return png; };
  const iconRoot = join(root, 'desktop/src-tauri/icons');
  for (const entry of await readdir(iconRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.png')) continue;
    const file = join(iconRoot, entry.name), current = await readFile(file);
    await render(current.readUInt32BE(16), current.readUInt32BE(20), file);
  }
  for (const size of [16, 32, 48]) for (const prefix of ['favicon-', 'favicon-dark-']) await render(size, size, join(root, `host/public/${prefix}${size}.png`));
  await render(180, 180, join(root, 'host/public/apple-touch-icon.png'));
  await render(512, 512, join(brand, 'basalt-app.png'));
  const sizes = [16, 24, 32, 48, 64, 128, 256], images = [];
  for (const size of sizes) images.push(await render(size, size));
  const header = Buffer.alloc(6 + images.length * 16); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((png, index) => { const at = 6 + index * 16; header[at] = sizes[index] % 256; header[at + 1] = sizes[index] % 256; header.writeUInt16LE(1, at + 4); header.writeUInt16LE(32, at + 6); header.writeUInt32LE(png.length, at + 8); header.writeUInt32LE(offset, at + 12); offset += png.length; });
  const ico = Buffer.concat([header, ...images]);
  await writeFile(join(iconRoot, 'icon.ico'), ico);
  await writeFile(join(root, 'host/public/favicon.ico'), ico);
} finally { await browser.close(); }
console.log('Basalt Windows and web artwork rebuilt.');
