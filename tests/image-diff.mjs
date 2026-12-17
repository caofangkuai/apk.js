/**
 * 截图视觉回归口径（`tools/image-diff.mjs`）回归。
 *
 * 冒烟（`npm run smoke:gate`）和截图检查（`npm run shots:check`）都靠这套口径判断
 * 「画面有没有变」，所以这里用 node-canvas 现场画图钉住它的几条语义：
 *   1. 同一张图对比必须 0 变化，不能因为 PNG 编解码抖动误报；
 *   2. 单像素 RGB+A 差值和不超过 12 的微小差异（抗锯齿/字体版本）不算变化；
 *   3. 变化像素占比恰好按「变化像素数 / 总像素数」算，阈值内通过、超过则失败；
 *   4. 缺基线由调用方判断，但尺寸不一致必须直接判失败并给出两边尺寸；
 *   5. 传差分图路径时文件必须落盘，变化像素标红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { diffImages, PIXEL_DELTA_THRESHOLD, DEFAULT_RATIO_THRESHOLD } from '../tools/image-diff.mjs';

const require = createRequire(import.meta.url);
const { createCanvas } = require('canvas');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apkjs-image-diff-'));
const fileOf = (name) => path.join(dir, name);

function writeImage(name, width, height, paint) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  paint(ctx, width, height);
  const file = fileOf(name);
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  return file;
}

const solid = (color) => (ctx, width, height) => {
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
};

assert.equal(PIXEL_DELTA_THRESHOLD, 12, '单像素判定阈值变化需要同步本测试');
assert.equal(DEFAULT_RATIO_THRESHOLD, 0.01, '默认占比阈值变化需要同步本测试');

// 1. 同一张图：0 变化，通过。
{
  const baseline = writeImage('plain.png', 60, 40, solid('#336699'));
  const result = await diffImages(baseline, baseline, '');
  assert.equal(result.changed, 0);
  assert.equal(result.ratio, 0);
  assert.equal(result.ok, true);
}

// 2. 单像素差异在容差内（每通道 3，和 12 未超过）不算变化。
{
  const baseline = writeImage('tint-a.png', 60, 40, solid('#ffffff'));
  const candidate = writeImage('tint-b.png', 60, 40, (ctx, width, height) => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#fcfcfc';
    ctx.fillRect(0, 0, 10, 10);
  });
  const result = await diffImages(baseline, candidate, '');
  assert.equal(result.changed, 0, '低于单像素阈值的差异必须忽略');
  assert.equal(result.ok, true);
}

// 3. 占比刚好在阈值两侧：60×40=2400 像素，1% 是 24 像素。
{
  const baseline = writeImage('ratio-base.png', 60, 40, solid('#ffffff'));
  const within = writeImage('ratio-within.png', 60, 40, (ctx, width, height) => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 24, 1); // 24/2400 = 1.00%
  });
  const withinResult = await diffImages(baseline, within, '', 0.01);
  assert.equal(withinResult.changed, 24);
  assert.equal(withinResult.ratio, 0.01);
  assert.equal(withinResult.ok, true, '占比等于阈值应通过');

  const beyond = writeImage('ratio-beyond.png', 60, 40, (ctx, width, height) => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 25, 1); // 25/2400 > 1%
  });
  const beyondResult = await diffImages(baseline, beyond, '', 0.01);
  assert.equal(beyondResult.changed, 25);
  assert.equal(beyondResult.ok, false, '超过阈值必须判失败');
  assert.ok(beyondResult.meanDelta > 0);
}

// 4. 尺寸不一致：直接失败，并给出两边尺寸，不写差分图。
{
  const baseline = writeImage('size-a.png', 60, 40, solid('#123456'));
  const candidate = writeImage('size-b.png', 30, 40, solid('#123456'));
  const diffFile = fileOf('size.diff.png');
  const result = await diffImages(baseline, candidate, diffFile);
  assert.equal(result.ok, false);
  assert.equal(result.sizeMismatch, '60x40 vs 30x40');
  assert.equal(result.ratio, 1);
  assert.equal(fs.existsSync(diffFile), false, '尺寸不一致时不应生成差分图');
}

// 5. 差分图落盘：变化像素标红、未变化像素转灰。
{
  const baseline = writeImage('diff-base.png', 60, 40, solid('#ffffff'));
  const candidate = writeImage('diff-candidate.png', 60, 40, (ctx, width, height) => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 10, 10);
  });
  const diffFile = fileOf('out', 'diff.png');
  const result = await diffImages(baseline, candidate, diffFile, 0.001);
  assert.equal(result.ok, false);
  assert.equal(result.changed, 100);
  assert.equal(result.diff, diffFile);
  assert.equal(fs.existsSync(diffFile), true, '差分图必须落盘');

  const check = createCanvas(60, 40);
  const checkCtx = check.getContext('2d');
  const { loadImage } = require('canvas');
  checkCtx.drawImage(await loadImage(fs.readFileSync(diffFile)), 0, 0);
  const data = checkCtx.getImageData(0, 0, 60, 40).data;
  assert.deepEqual([data[0], data[1], data[2], data[3]], [255, 0, 0, 255], '变化像素应标红');
  const far = ((39 * 60) + 59) * 4; // 右下角未变化的像素
  assert.notDeepEqual([data[far], data[far + 1], data[far + 2], data[far + 3]], [255, 0, 0, 255]);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('image-diff: ok');
