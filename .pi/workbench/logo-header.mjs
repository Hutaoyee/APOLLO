import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Image, getCellDimensions } from "../../Code/node_modules/@earendil-works/pi-tui/dist/index.js";

const require = createRequire(new URL("../../Code/package.json", import.meta.url));
const source = readFileSync(new URL("./logo.png", import.meta.url));

const aspectRatio = source.readUInt32BE(16) / source.readUInt32BE(20); // PNG IHDR width / height

export function createLogoHeader() {
  let cached;
  return width => {
    const cell = getCellDimensions();
    // Fit the artwork to complete rows so rounding cannot add a blank strip below it.
    const idealRows = Math.min(width, 48) * cell.widthPx / (aspectRatio * cell.heightPx);
    const rows = Math.max(1, Math.min(5, Math.floor(idealRows)));
    const key = [width, rows, cell.widthPx, cell.heightPx].join("/");
    if (cached?.key === key) return cached.lines;

    // Paint the logo and its full-width background into one image. The terminal
    // receives an ordinary image anchored at column zero, with no cursor tricks.
    const { PhotonImage, resize, SamplingFilter } = require("@silvia-odwyer/photon-node");
    const pixelWidth = width * 16;
    const pixelHeight = Math.max(1, Math.floor(rows * 16 * cell.heightPx / cell.widthPx));
    const original = PhotonImage.new_from_byteslice(source);
    let scaled, banner;
    try {
      const scale = Math.min(Math.min(width, 48) * 16 / original.get_width(), pixelHeight / original.get_height());
      const w = Math.max(1, Math.floor(original.get_width() * scale));
      const h = Math.max(1, Math.floor(original.get_height() * scale));
      scaled = resize(original, w, h, SamplingFilter.Lanczos3);
      const pixels = Buffer.alloc(pixelWidth * pixelHeight * 4, Buffer.from([16, 27, 45, 255]));
      const logo = scaled.get_raw_pixels();
      for (let y = 0; y < h; y++) pixels.set(logo.subarray(y*w*4, (y+1)*w*4), y * pixelWidth * 4);
      banner = new PhotonImage(pixels, pixelWidth, pixelHeight);
      const image = new Image(Buffer.from(banner.get_bytes()).toString("base64"), "image/png",
        { fallbackColor: text => text }, { maxWidthCells: width, maxHeightCells: rows, imageId: cached?.imageId });
      const lines = image.render(width + 2);
      cached = { key, lines, imageId: image.getImageId() };
      return lines;
    } finally {
      banner?.free();
      scaled?.free();
      original.free();
    }
  };
}
