import assert from "node:assert/strict";
import { test } from "node:test";
import { PNG } from "pngjs";
import { diffPngs } from "./imagediff.js";

const compareOptions = { threshold: 0.1, ignoreAntialiasing: false };

function whitePng(width: number, height: number, changePixel = false): Buffer {
  const image = new PNG({ width, height });
  image.data.fill(255);
  if (changePixel) image.data.fill(0, 0, 3);
  return PNG.sync.write(image);
}

test("identical captures match and a single changed pixel is counted", () => {
  const reference = whitePng(3, 3);
  assert.equal(diffPngs(reference, reference, compareOptions).diffPixels, 0);
  assert.equal(diffPngs(reference, whitePng(3, 3, true), compareOptions).diffPixels, 1);
});

test("white areas added to either dimension count as changed", () => {
  const diff = diffPngs(whitePng(3, 2), whitePng(2, 4), compareOptions);
  assert.equal(diff.sizeChanged, true);
  assert.equal(diff.diffPixels, 6);
  assert.equal(diff.ratio, 6 / 10);
  assert.deepEqual(diff.baseSize, { width: 3, height: 2 });
  assert.deepEqual(diff.headSize, { width: 2, height: 4 });
});
