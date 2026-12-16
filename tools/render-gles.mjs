#!/usr/bin/env node
/**
 * 原生 GLES 软件光栅化出图。
 *
 * 加载 APK 里的 .so，按命令行顺序调用导出的原生函数（例如初始化 → 渲染），
 * 再把 Node 侧软件光栅器的帧缓冲写成 PNG。用于给只会在真机/GPU 上出图的
 * 原生 2D/3D 场景做像素对拍。
 *
 * 用法：
 *   node tools/render-gles.mjs <apk 路径> <so 路径> [--out=名称] [--size=720x1520] \
 *     --call=函数名[:参数,参数...] ...
 *
 * 示例（360 跑分王的星空 3D 场景）：
 *   node tools/render-gles.mjs apks/ranfen.apk lib/armeabi-v7a/libScore.so \
 *     --out=ranfen-stars --call=G3dInit --call=_Z9StarsIniti:1 \
 *     --call=G3dResize:720,1520 --call=_Z11StarsRenderi:1 --call=_Z11DrawGLScenev
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadApkFiles } from '../src/framework/engine.js';
import { NativeRuntime } from '../src/native/runtime.js';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { createCanvas } = require('canvas');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apkPath = process.argv[2];
const libPath = process.argv[3];
if (!apkPath || !libPath) {
  console.error('用法: node tools/render-gles.mjs <apk 路径> <so 路径> [--out=名称] [--size=720x1520] --call=函数[:参数,...] ...');
  process.exit(1);
}
if (!fs.existsSync(apkPath)) {
  console.error('APK 不存在: ' + apkPath);
  process.exit(1);
}

const options = { out: path.basename(apkPath).replace(/\.apk$/i, '') + '-gles', width: 720, height: 1520, calls: [] };
for (const arg of process.argv.slice(4)) {
  if (arg.startsWith('--out=')) options.out = arg.slice(6);
  else if (arg.startsWith('--size=')) {
    const [w, h] = arg.slice(7).split('x').map((value) => Number(value) | 0);
    if (w > 0 && h > 0) { options.width = w; options.height = h; }
  } else if (arg.startsWith('--call=')) options.calls.push(arg.slice(7));
  else console.error('忽略未知参数: ' + arg);
}
if (!options.calls.length) {
  console.error('至少需要一个 --call=函数名');
  process.exit(1);
}

function parseValue(text) {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  if (/^[-+]?0x[0-9a-f]+$/i.test(trimmed)) return Number.parseInt(trimmed, 16);
  return Number(trimmed);
}

const apk = await loadApkFiles(await JSZip.loadAsync(fs.readFileSync(apkPath)));
const rt = new NativeRuntime({ apk, screen: { width: options.width, height: options.height } });
rt.logToVm = (level, message) => {
  if (level === 'debug') return;
  console.log(`[${level}] ${message}`);
};
if (!rt.loadLibrary(libPath)) {
  console.error(`无法加载 ${libPath}（检查 APK 内路径与 ABI）`);
  process.exit(1);
}
const gles = rt.ensureGles(options.width, options.height);
gles.glViewport(0, 0, options.width, options.height);

for (const call of options.calls) {
  const [name, argsText] = call.split(':');
  let address;
  for (const elf of rt.libList) {
    address = elf.exports.get(name);
    if (address) break;
  }
  if (!address) {
    console.error(`找不到导出函数 ${name}`);
    process.exit(1);
  }
  const specs = (argsText ? argsText.split(',') : []).map((text) => {
    const value = parseValue(text);
    return Number.isInteger(value) ? { size: 1, value: value >>> 0 } : { size: 4, value };
  });
  const started = performance.now();
  const result = rt.callFunction(address, specs);
  console.log(`调用 ${name}(${argsText || ''}) -> 0x${(result.r0 >>> 0).toString(16)}  ${(performance.now() - started).toFixed(0)}ms`);
}

const canvas = createCanvas(options.width, options.height);
gles.presentTo(canvas);
const image = canvas.getContext('2d').getImageData(0, 0, options.width, options.height).data;
let distinct = new Set();
for (let i = 0; i < image.length; i += 4) {
  distinct.add((image[i] << 16) | (image[i + 1] << 8) | image[i + 2]);
  if (distinct.size > 64) break;
}
const outputDir = path.join(root, 'image-debug');
fs.mkdirSync(outputDir, { recursive: true });
const outputPath = path.join(outputDir, `${options.out}.png`);
fs.writeFileSync(outputPath, canvas.toBuffer('image/png'));
console.log(`绘制调用 ${gles.stats.drawCalls}，三角形 ${gles.stats.triangles}，着色像素 ${gles.stats.pixels}，颜色种类 ${distinct.size}`);
console.log(`已生成 ${path.relative(root, outputPath)}`);
if (distinct.size <= 1) console.log('WARN 画面只有一种颜色，检查初始化调用顺序与视口尺寸');
