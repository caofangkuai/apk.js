/**
 * 图片逐像素对比：给冒烟做视觉回归门禁用。
 *
 * 用法：node tools/image-diff.mjs <baseline.png> <candidate.png> [diff.png]
 *
 * 判定口径：单像素 RGB(A) 差值和 > 12 记为「变了」，变化像素占比超过 1% 时退出码 1。
 * 同一台机器上同一份代码的渲染是字节级可复现的（node-canvas + 仓库自带字体），
 * 所以这个阈值只用于吸收抗锯齿/字体版本这类微小差异。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { createCanvas, loadImage } = require('canvas');

/** 单像素判定阈值（RGB+A 差值之和）与「整体变化」占比阈值。 */
export const PIXEL_DELTA_THRESHOLD = 12;
export const DEFAULT_RATIO_THRESHOLD = 0.01;

/**
 * 对比两张同尺寸 PNG，返回变化统计。
 * `diffPath` 为空串时不写差分图。
 */
export async function diffImages(baselinePath, candidatePath, diffPath = '', ratioThreshold = DEFAULT_RATIO_THRESHOLD) {
  const baseline = await loadImage(fs.readFileSync(baselinePath));
  const candidate = await loadImage(fs.readFileSync(candidatePath));
  if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
    return {
      width: baseline.width,
      height: baseline.height,
      changed: baseline.width * baseline.height,
      pixels: baseline.width * baseline.height,
      ratio: 1,
      meanDelta: Infinity,
      diff: '',
      sizeMismatch: `${baseline.width}x${baseline.height} vs ${candidate.width}x${candidate.height}`,
      ok: false,
    };
  }
  const a = createCanvas(baseline.width, baseline.height);
  const b = createCanvas(candidate.width, candidate.height);
  a.getContext('2d').drawImage(baseline, 0, 0);
  b.getContext('2d').drawImage(candidate, 0, 0);
  const da = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
  const db = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
  let changed = 0;
  let totalDelta = 0;
  let diff = '';
  if (diffPath) {
    const out = createCanvas(a.width, a.height).getContext('2d');
    const image = out.createImageData(a.width, a.height);
    for (let i = 0; i < da.length; i += 4) {
      const delta = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1])
        + Math.abs(da[i + 2] - db[i + 2]) + Math.abs(da[i + 3] - db[i + 3]);
      totalDelta += delta;
      if (delta > PIXEL_DELTA_THRESHOLD) {
        changed++;
        image.data[i] = 255;
        image.data[i + 1] = 0;
        image.data[i + 2] = 0;
        image.data[i + 3] = 255;
      } else {
        const gray = Math.round((((da[i] + da[i + 1] + da[i + 2]) / 3) * 0.25) + 200 * 0.75);
        image.data[i] = gray;
        image.data[i + 1] = gray;
        image.data[i + 2] = gray;
        image.data[i + 3] = 255;
      }
    }
    out.putImageData(image, 0, 0);
    diff = diffPath;
    fs.mkdirSync(path.dirname(diffPath), { recursive: true });
    fs.writeFileSync(diffPath, out.canvas.toBuffer('image/png'));
  } else {
    for (let i = 0; i < da.length; i += 4) {
      const delta = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1])
        + Math.abs(da[i + 2] - db[i + 2]) + Math.abs(da[i + 3] - db[i + 3]);
      totalDelta += delta;
      if (delta > PIXEL_DELTA_THRESHOLD) changed++;
    }
  }
  const pixels = a.width * a.height;
  const ratio = changed / pixels;
  return {
    width: a.width,
    height: a.height,
    changed,
    pixels,
    ratio: Number(ratio.toFixed(6)),
    meanDelta: Number((totalDelta / pixels).toFixed(3)),
    diff,
    sizeMismatch: '',
    ok: ratio <= ratioThreshold,
  };
}

async function main() {
  const [baselinePath, candidatePath, diffPathArg] = process.argv.slice(2);
  if (!baselinePath || !candidatePath) {
    console.error('用法: node tools/image-diff.mjs <baseline.png> <candidate.png> [diff.png]');
    process.exit(2);
  }
  const diffPath = diffPathArg
    || path.join(path.dirname(candidatePath), `${path.basename(candidatePath, path.extname(candidatePath))}.diff.png`);
  const result = await diffImages(baselinePath, candidatePath, diffPath);
  if (result.sizeMismatch) {
    console.error('尺寸不一致', result.sizeMismatch);
    process.exit(1);
  }
  console.log(JSON.stringify({
    width: result.width,
    height: result.height,
    changed: result.changed,
    pixels: result.pixels,
    ratio: result.ratio,
    meanDelta: result.meanDelta,
    diff: result.diff,
  }));
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
