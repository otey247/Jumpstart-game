// Makes the app's icons from icons/ground-truth.svg with the Chromium that Playwright installs for the end-to-end
// tests: the PNGs the web app manifest lists (192 and 512, and a maskable 512 whose mark keeps inside the safe
// zone), the Apple touch icon, and the favicons. Development only: the build uses the files this writes to
// public/icons and never runs this. Run it after changing the SVG, and commit what it writes:
//
//   npm run icons -w @gt/web

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(web, "icons", "ground-truth.svg"), "utf8");
const out = path.join(web, "public", "icons");

const GROUND = '<rect id="ground" width="512" height="512" rx="112" fill="#121a38"/>';
const MARK = '<g id="mark" transform="translate(256 256)">';
if (!source.includes(GROUND) || !source.includes(MARK)) {
  throw new Error("icons/ground-truth.svg: the ground and the mark must stay as this script expects");
}

/** The icon with the mark scaled about the center, on the rounded ground or on a square one the platform shapes. */
const variant = (scale, rounded) =>
  source
    .replace(GROUND, rounded ? GROUND : GROUND.replace(' rx="112"', ""))
    .replace(MARK, scale === 1 ? MARK : `<g id="mark" transform="translate(256 256) scale(${scale})">`);

// A maskable icon's mark must sit inside the central circle, 40% of the size in radius; platforms crop the rest.
const MASKABLE = variant(0.7, false);
// iOS rounds the corners of the Apple touch icon itself.
const APPLE = variant(0.84, false);
// In a browser tab the icon is 16 pixels: the mark fills more of it.
const FAVICON = variant(1.2, true);

const ICONS = [
  { file: "icon-192.png", svg: source, size: 192 },
  { file: "icon-512.png", svg: source, size: 512 },
  { file: "icon-maskable-512.png", svg: MASKABLE, size: 512, safeZone: true },
  { file: "apple-touch-icon.png", svg: APPLE, size: 180 },
  { file: "favicon-32.png", svg: FAVICON, size: 32 },
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  fs.mkdirSync(out, { recursive: true });
  for (const icon of ICONS) {
    await page.setViewportSize({ width: icon.size, height: icon.size });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${icon.size}px;height:${icon.size}px}</style>${icon.svg}`,
    );
    if (icon.safeZone) {
      // Every pixel outside the safe zone must be the ground.
      const outside = await page.evaluate(async (svg) => {
        const img = new Image();
        img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 512;
        const g = canvas.getContext("2d");
        g.drawImage(img, 0, 0, 512, 512);
        const { data } = g.getImageData(0, 0, 512, 512);
        let count = 0;
        for (let y = 0; y < 512; y++) {
          for (let x = 0; x < 512; x++) {
            if (Math.hypot(x + 0.5 - 256, y + 0.5 - 256) <= 0.4 * 512) continue;
            const i = (y * 512 + x) * 4;
            if (data[i] !== 0x12 || data[i + 1] !== 0x1a || data[i + 2] !== 0x38) count++;
          }
        }
        return count;
      }, icon.svg);
      if (outside > 0) throw new Error(`${icon.file}: ${outside} pixels of the mark fall outside the safe zone`);
    }
    await page.locator("svg").screenshot({ path: path.join(out, icon.file), omitBackground: true });
    console.log(`wrote public/icons/${icon.file} (${icon.size}x${icon.size})`);
  }
} finally {
  await browser.close();
}
fs.writeFileSync(path.join(out, "favicon.svg"), FAVICON);
console.log("wrote public/icons/favicon.svg");
