import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import type { ImageSize } from "./types.js";

export interface DiffOutcome {
  diffPixels: number;
  ratio: number;
  width: number;
  height: number;
  sizeChanged: boolean;
  baseSize: ImageSize;
  headSize: ImageSize;
  diffPng: Buffer;
}

export function pngSize(png: Buffer): ImageSize {
  const { width, height } = PNG.sync.read(png);
  return { width, height };
}

export function isUniformPng(png: Buffer): boolean {
  const { data } = PNG.sync.read(png);
  const first = data.readUInt32BE(0);
  for (let offset = 4; offset < data.length; offset += 4) {
    if (data.readUInt32BE(offset) !== first) return false;
  }
  return true;
}

function crop(src: PNG, width: number, height: number): Buffer {
  if (src.width === width && src.height === height) return src.data;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = y * src.width * 4;
    src.data.copy(data, y * width * 4, start, start + width * 4);
  }
  return data;
}

/**
 * Compare the overlap, then count pixels that only exist in one of the captures.
 */
export function diffPngs(a: Buffer, b: Buffer, opts: { threshold: number; ignoreAntialiasing: boolean }): DiffOutcome {
  const imgA = PNG.sync.read(a);
  const imgB = PNG.sync.read(b);
  const width = Math.max(imgA.width, imgB.width);
  const height = Math.max(imgA.height, imgB.height);
  const sizeChanged = imgA.width !== imgB.width || imgA.height !== imgB.height;
  const overlapWidth = Math.min(imgA.width, imgB.width);
  const overlapHeight = Math.min(imgA.height, imgB.height);
  const overlap = new PNG({ width: overlapWidth, height: overlapHeight });
  let diffPixels = pixelmatch(crop(imgA, overlapWidth, overlapHeight), crop(imgB, overlapWidth, overlapHeight), overlap.data, overlapWidth, overlapHeight, {
    threshold: opts.threshold,
    includeAA: !opts.ignoreAntialiasing,
  });
  const diff = sizeChanged ? new PNG({ width, height }) : overlap;
  if (sizeChanged) {
    for (let y = 0; y < height; y++) {
      const overlapRowWidth = y < overlapHeight ? overlapWidth : 0;
      const rowWidth = Math.max(y < imgA.height ? imgA.width : 0, y < imgB.height ? imgB.width : 0);
      if (overlapRowWidth) {
        overlap.data.copy(diff.data, y * width * 4, y * overlapWidth * 4, (y + 1) * overlapWidth * 4);
      }
      for (let x = overlapRowWidth; x < rowWidth; x++) {
        diff.data.writeUInt32BE(0xff0000ff, (y * width + x) * 4);
      }
      diffPixels += rowWidth - overlapRowWidth;
    }
  }
  const comparedPixels = imgA.width * imgA.height + imgB.width * imgB.height - overlapWidth * overlapHeight;
  return {
    diffPixels,
    ratio: diffPixels / comparedPixels,
    width,
    height,
    sizeChanged,
    baseSize: { width: imgA.width, height: imgA.height },
    headSize: { width: imgB.width, height: imgB.height },
    diffPng: PNG.sync.write(diff),
  };
}
