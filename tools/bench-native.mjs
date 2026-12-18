/**
 * 原生解释器吞吐基准（定量，不看帧率）。
 *
 * 跑一个 APK 的指定 Activity，预热后累计到固定条数的原生指令就停，输出
 * 纯解释器 ns/指令（扣掉宿主桩耗时）。因为按指令条数而不是墙上时间截断，
 * 同一台机器上多次运行的差异 < 1%，适合比较两种实现的快慢。
 *
 *   node tools/bench-native.mjs                          # 360 跑分王 3D 页
 *   node tools/bench-native.mjs apks/ranfen.apk <Activity> [extra=value …]
 *   BUDGET=300000000 node tools/bench-native.mjs         # 调大指令预算
 *
 * 宿主桩（GL/libc 等）的耗时单独统计并从总时间里扣掉，所以数字只反映
 * `ArmCpu.run()` 取指+译码+执行的成本。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { createCanvas, loadImage } = require('canvas');
const { loadApkFiles, EmulatorEngine } = await import('../src/framework/engine.js');
const { ArmCpu } = await import('../src/native/arm.js');

const apkPath = process.argv[2] || 'apks/ranfen.apk';
const activity = process.argv[3] || 'com.qihoo360.mobilesafe.bench.ui.OpenGLTest';
const extras = new Map();
for (const arg of process.argv.slice(4)) {
  const [key, value] = arg.split('=');
  extras.set(key, Number.isNaN(Number(value)) ? value : Number(value));
}
if (!extras.size) extras.set('is_2d', 0);
const budget = Number(process.env.BUDGET || 150000000);
const settleMs = Number(process.env.SETTLE_MS || 2500);
const warmupMs = Number(process.env.WARMUP_MS || 3000);
if (!fs.existsSync(apkPath)) {
  console.error('APK 不存在:', apkPath);
  process.exit(1);
}

const stat = { ns: 0, instr: 0, calls: 0, stubNs: 0 };
let done = false;
const origRun = ArmCpu.prototype.run;
ArmCpu.prototype.run = function patchedRun() {
  if (done) return origRun.call(this);
  // 让 maxInstructions 恰好落在剩余预算上：run() 每 1024 条查一次上限，
  // 到点会抛「指令数超限」，外层接住后统计已经走过的指令。
  const remain = budget - stat.instr;
  if (remain <= 2048) {
    done = true;
    throw new Error('native-bench-budget');
  }
  this.maxInstructions = this.instructionCount + remain;
  const start = process.hrtime.bigint();
  try {
    return origRun.call(this);
  } finally {
    stat.ns += Number(process.hrtime.bigint() - start);
    stat.instr += this.instructionCount;
    stat.calls++;
  }
};
const origStub = ArmCpu.prototype.callHostStub;
ArmCpu.prototype.callHostStub = function patchedStub(addr) {
  const start = process.hrtime.bigint();
  try {
    return origStub.call(this, addr);
  } finally {
    stat.stubNs += Number(process.hrtime.bigint() - start);
  }
};

const width = 720;
const height = 1520;
const canvas = createCanvas(width, height);
canvas.style = {};
canvas.clientWidth = width;
canvas.clientHeight = height;
canvas.addEventListener = () => {};
canvas.removeEventListener = () => {};
canvas.setPointerCapture = () => {};
canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
globalThis.__APKJS_MEASURE_CANVAS = canvas;
globalThis.__APKJS_IMAGE_LOADER = (bytes) => loadImage(Buffer.from(bytes));
const engine = new EmulatorEngine({
  onLog: () => {},
  width,
  height,
  density: 2,
  glCanvasFactory: ({ width: w, height: h }) => createCanvas(Math.max(1, w), Math.max(1, h)),
});
engine.attachCanvas(canvas);
await engine.start(await loadApkFiles(await JSZip.loadAsync(fs.readFileSync(apkPath))));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pump = async (ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    engine.screen.dirty = true;
    engine.screen.render();
    await wait(16);
  }
};
for (let waited = 0; waited < 4000 && !engine.vm?.nativeRuntime; waited += 100) await pump(100);
await pump(settleMs);
const vm = engine.vm;
vm.startActivity({ className: activity, packageName: vm.packageName, extras }, null);
const warmEnd = Date.now() + warmupMs;
while (Date.now() < warmEnd) {
  engine.screen.dirty = true;
  engine.screen.render();
  await wait(0);
}
stat.ns = 0;
stat.instr = 0;
stat.calls = 0;
stat.stubNs = 0;
let frames = 0;
try {
  while (!done) {
    engine.screen.dirty = true;
    engine.screen.render();
    frames++;
    await wait(0);
  }
} catch (error) {
  if (error.message !== 'native-bench-budget') throw error;
}
const pure = Math.max(1, stat.ns - stat.stubNs);
console.log(`apk=${apkPath} activity=${activity} frames=${frames}`);
console.log(`instr=${stat.instr} run=${(stat.ns / 1e6).toFixed(0)}ms stub=${(stat.stubNs / 1e6).toFixed(0)}ms pure=${(pure / 1e6).toFixed(0)}ms`);
console.log(`pure instr/s=${(stat.instr / (pure / 1e9) / 1e6).toFixed(2)}M ns/instr=${(pure / stat.instr).toFixed(2)}`);
process.exit(0);
