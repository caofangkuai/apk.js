#!/usr/bin/env node
/**
 * 抓取 "Tested apps" 截图并自动更新 README。
 *
 * 页面清单在 screenshots/apps.json：每个 app 指定 APK 路径、启动等待时间，
 * 以及若干页面（slug + 中英文标签 + 操作步骤）。脚本按顺序跑完每个 app，
 * 把每个页面渲染成 screenshots/apps/<id>/<slug>.png，再回写 README.md 与
 * README.zh-CN.md 里 <!-- tested-apps:start --> 与 <!-- tested-apps:end --> 之间的表格。
 *
 * 用法：
 *   node tools/capture-screenshots.mjs              # 抓全部 + 更新 README
 *   node tools/capture-screenshots.mjs --app=hello-dex
 *   node tools/capture-screenshots.mjs --no-readme  # 只出图，不改文档
 *   node tools/capture-screenshots.mjs --no-capture # 只按现有图片回写 README
 *   node tools/capture-screenshots.mjs --check      # 视觉回归：与仓库里的截图逐像素对比
 *
 * `--check` 不覆盖 `screenshots/apps/` 下的既有图片，而是把这次抓到的图写到
 * `image-debug/capture/`，与仓库里的那张按同一套口径对比，变化像素占比超过
 * `--threshold`（默认 1%）或缺图就以退出码 1 结束。仓库里的截图同时充当基线，
 * 所以更新界面后要重抓（不带 --check）并提交新图。
 *
 * 步骤（steps）支持的写法：
 *   { "click": "文字或 contentDescription" }  点击匹配到的可点击控件（会自动向上找可点击父节点）
 *   { "input": { "id": "echo_input", "text": "..." } }  给输入框填字（找不到 id 时取第一个可编辑控件）
 *   { "wait": 400 }                            额外等待毫秒数
 *
 * 页面还可以用 "activity" 直接启动一个 Activity（例如跑分王的 2D/3D 评测页），
 * 此时页面会在启动后按 "settle" 等待再截图。这类页面里的动画是「每帧推进」的，
 * 帧率越低动画走得越慢，所以页面还可以用 "frames" 指定至少要跑多少帧 GL 画面
 * （按 glPresent 计数），保证截图落在动画的精彩位置。
 *
 * 单个页面可以用 "threshold"（占比，如 0.02）单独放宽阈值：渐变底色、动画残影这类
 * 在整页占比里来回飘的区域（360 跑分王首页的「设置」按钮）不该逼着调低全局阈值。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadApkFiles, EmulatorEngine } from '../src/framework/engine.js';
import { createHeadlessGlFactory } from './headless-gl.mjs';
import { diffImages, DEFAULT_RATIO_THRESHOLD } from './image-diff.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { createCanvas, loadImage } = require('canvas');
globalThis.__APKJS_IMAGE_LOADER = (bytes) => loadImage(Buffer.from(bytes));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'screenshots', 'apps.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const args = process.argv.slice(2);
const onlyApp = args.find((arg) => arg.startsWith('--app='))?.slice(6) || null;
const checkMode = args.includes('--check');
const writeReadme = !args.includes('--no-readme') && !checkMode;
const captureOnly = args.includes('--no-capture');
const thresholdArg = Number(args.find((arg) => arg.startsWith('--threshold='))?.slice(12));
const threshold = Number.isFinite(thresholdArg) && thresholdArg >= 0 ? thresholdArg : DEFAULT_RATIO_THRESHOLD;
const checkFailures = [];

const { width, height, density, outputWidth, outputHeight } = manifest.viewport;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function walk(view, visit, depth = 0, seen = new Set()) {
  if (!view || depth > 40 || seen.has(view)) return;
  seen.add(view);
  visit(view);
  for (const child of view.children || []) walk(child, visit, depth + 1, seen);
  if (view.child && view.child !== view) walk(view.child, visit, depth + 1, seen);
}

function labelOf(view) {
  return String(view.contentDescription || view.text || '').trim();
}

/** 当前可搜索的根视图：对话框覆盖层（在最上层）优先，然后才是 Activity 内容。 */
function searchRoots() {
  const screen = globalThis.__shotEngine?.screen;
  const roots = [];
  for (let i = (screen?.overlays?.length ?? 0) - 1; i >= 0; i -= 1) {
    const view = screen.overlays[i].getContentView?.();
    if (view) roots.push(view);
  }
  roots.push(activeView());
  return roots;
}

function findByLabel(label) {
  let exact = null;
  let partial = null;
  for (const root of searchRoots()) {
    walk(root, (view) => {
      if (exact) return;
      const text = labelOf(view);
      if (text === label) exact = view;
      else if (!partial && text && text.includes(label)) partial = view;
    });
  }
  let target = exact || partial;
  while (target && !target.clickable && target.parent) target = target.parent;
  if (!target?.clickable && (exact || partial)) {
    // 有些控件把点击监听挂在子节点上，退而求其次直接用找到的节点本身。
    target = exact || partial;
  }
  return target;
}

function activeView() {
  const vm = globalThis.__shotEngine.vm;
  const activity = vm?.activity;
  if (!activity) return globalThis.__shotEngine.screen.decorView;
  try {
    const peer = vm.registry.getPeer(activity, vm.registry.classNameOf(activity));
    if (peer?.contentView) return peer.contentView;
  } catch (_error) {
    void _error;
  }
  return globalThis.__shotEngine.screen.decorView;
}

function findById(idName) {
  const vm = globalThis.__shotEngine.vm;
  let id = 0;
  try {
    id = vm?.resources?.getIdentifier?.(idName, 'id') || 0;
  } catch (_error) {
    id = 0;
  }
  if (!id) return null;
  let found = null;
  walk(activeView(), (view) => {
    if (!found && (view.id >>> 0) === (id >>> 0)) found = view;
  });
  return found;
}

function findEditable() {
  let found = null;
  for (const root of searchRoots()) {
    walk(root, (view) => {
      if (found) return;
      if (typeof view.setText === 'function' && (view.$descriptor || '').includes('EditText')) found = view;
    });
  }
  if (found) return found;
  for (const root of searchRoots()) {
    walk(root, (view) => {
      if (!found && typeof view.setText === 'function' && typeof view.getText === 'function') found = view;
    });
  }
  return found;
}

/** 工具自身的计时（页面可以冻结时间，工具不能跟着停）。 */
const realDateNow = Date.now;
const RealDate = Date;
const realPerformanceNow = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now.bind(performance)
  : null;

/**
 * 把引擎看到的「现在」钉死在一个时刻（传 null 恢复真实时间）。
 *
 * 只换 `Date.now` 不够：框架里的 TextClock / Date / Calendar 用的是 `new Date()`，
 * 而时钟类应用还会把「开机时刻 + SystemClock.elapsedRealtime() 的增量」当作当前时间
 * （elapsedRealtime 走 `performance.now`）。所以这里同时冻结 `Date`（含构造与 now）
 * 和 `performance.now`，工具自身计时用前面保存的真值，不受影响。
 */
function freezeNow(ms) {
  if (ms === null) {
    globalThis.Date = RealDate;
    if (realPerformanceNow) performance.now = realPerformanceNow;
    return;
  }
  class FrozenDate extends RealDate {
    constructor(...params) {
      super(...(params.length ? params : [ms]));
    }

    static now() {
      return ms;
    }
  }
  globalThis.Date = FrozenDate;
  if (realPerformanceNow) performance.now = () => 0;
}

async function pump(ms) {
  const engine = globalThis.__shotEngine;
  const end = realDateNow() + ms;
  while (realDateNow() < end) {
    engine.screen.dirty = true;
    engine.screen.render();
    await wait(16);
  }
}

/**
 * 等软件 GL 画出 count 帧「完整场景」，再截图。
 *
 * 评测页的动画每画一帧就推进一步，所以只能按帧等；刚起页面时还有一段只画天空
 * 的加载帧（每帧约 1.2k 三角形），必须跳过。判据用「单帧三角形增量 ≥ 2000」：
 * draw call 数在加载帧和完整场景里都是 12，用它区分不出来（曾因此把加载帧也算
 * 进去，不同负载下相位漂移 33%）。每次 render 后逐帧检查，不按 120ms 窗口估算。
 */
async function waitGlFrames(engine, count, timeout, minTriangles = 2000) {
  const deadline = realDateNow() + timeout;
  let lastTriangles = null;
  let ready = false;
  let complete = 0;
  while (realDateNow() < deadline) {
    engine.screen.dirty = true;
    engine.screen.render();
    await wait(16);
    const gles = engine.vm?.nativeRuntime?.gles;
    if (!gles) continue;
    if (lastTriangles === null) lastTriangles = gles.stats.triangles;
    const triangles = gles.stats.triangles - lastTriangles;
    lastTriangles = gles.stats.triangles;
    // 第一帧完整场景之前都是加载帧：跳过且不计入动画相位。
    if (!ready) {
      if (triangles >= minTriangles) ready = true;
      continue;
    }
    complete += 1;
    if (complete >= count) {
      console.log(`  gl frames ${complete}（${gles.width}×${gles.height}，累计 ${gles.stats.frames}）`);
      return;
    }
  }
  console.warn(`  等 GL 帧超时（目标 ${count}，实际 ${complete}）`);
}

/**
 * 点击对话框上的按钮/列表项。
 *
 * Dialog 在本框架里是 screen 的覆盖层，不在视图树里（`decorView` 走不到），
 * 按钮矩形是绘制时算出来的，所以通过 overlay 暴露的 `getButtons()/getItems()`
 * 取标签对应的矩形，再按中心点派发一次 down/up。
 */
function clickDialogLabel(label) {
  const screen = globalThis.__shotEngine?.screen;
  if (!screen?.overlays?.length) return false;
  for (let i = screen.overlays.length - 1; i >= 0; i -= 1) {
    const overlay = screen.overlays[i];
    const rects = [...(overlay.getButtons?.() || []), ...(overlay.getItems?.() || [])];
    for (const rect of rects) {
      if (String(rect.label ?? '') !== label) continue;
      const x = Math.round((rect.left + rect.right) / 2);
      const y = Math.round((rect.top + rect.bottom) / 2);
      screen.dispatchTouch({ action: 'down', x, y, rawX: x, rawY: y });
      screen.dispatchTouch({ action: 'up', x, y, rawX: x, rawY: y });
      return true;
    }
  }
  return false;
}

function applyStep(step) {
  if (step.wait) {
    // 由调用方 await；这里只做同步动作
    return;
  }
  if (step.click !== undefined) {
    const label = String(step.click);
    const view = findByLabel(label);
    if (view) {
      const ok = view.performClick?.();
      if (ok === false) throw new Error(`点击未生效：${label}`);
      return;
    }
    if (clickDialogLabel(label)) return;
    throw new Error(`找不到可点击项：${label}`);
  }
  if (step.input !== undefined) {
    const spec = typeof step.input === 'string' ? { text: step.input } : step.input;
    const view = (spec.id && findById(spec.id)) || findEditable();
    if (!view) throw new Error(`找不到输入框：${spec.id || '(editable)'}`);
    view.performClick?.();
    view.requestFocus?.();
    view.setText(String(spec.text ?? ''));
  }
}

async function capturePage() {
  const engine = globalThis.__shotEngine;
  const screenCanvas = globalThis.__shotCanvas;
  engine.screen.dirty = true;
  engine.screen.render();
  const out = createCanvas(outputWidth, outputHeight);
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(screenCanvas, 0, 0, outputWidth, outputHeight);
  return out.toBuffer('image/png');
}

async function bootSession(apkPath, warmup = 1200) {
  const canvas = createCanvas(width, height);
  Object.assign(canvas, {
    style: {},
    clientWidth: width,
    clientHeight: height,
    addEventListener() {},
    removeEventListener() {},
    setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width, height }; },
  });
  globalThis.__APKJS_MEASURE_CANVAS = canvas;
  globalThis.__shotCanvas = canvas;
  const engine = new EmulatorEngine({
    width,
    height,
    density,
    nightMode: process.env.RENDER_NIGHT === '1' ? true : (process.env.RENDER_NIGHT === '0' ? false : undefined),
    onLog: () => {},
    glCanvasFactory: ({ width: w, height: h }) => createCanvas(Math.max(1, w), Math.max(1, h)),
    // 装了 headless-gl 且能拿到 GL 上下文时走真实 WebGL；否则自动回退软件光栅器。
    glContextFactory: createHeadlessGlFactory(createCanvas) || undefined,
  });
  engine.attachCanvas(canvas);
  globalThis.__shotEngine = engine;
  await engine.start(await loadApkFiles(await JSZip.loadAsync(fs.readFileSync(apkPath))));
  if (warmup > 0) await pump(warmup);
  return engine;
}

async function captureApp(app) {
  const apkPath = path.join(root, app.apk);
  if (!fs.existsSync(apkPath)) {
    console.warn(`跳过 ${app.id}：找不到 ${app.apk}`);
    return false;
  }
  // 应用级 freezeTime 要在启动前生效：时钟类应用会把「启动时刻」当作基准，
  // 之后再按 elapsedRealtime 的增量走，晚冻结只能冻住增量、冻不住基准。
  const appFreeze = app.freezeTime ? new Date(app.freezeTime).getTime() : null;
  if (app.freezeTime && !Number.isFinite(appFreeze)) {
    throw new Error(`${app.id}: freezeTime 无法解析 ${app.freezeTime}`);
  }
  freezeNow(appFreeze);
  const mainEngine = await bootSession(apkPath);
  await pump(app.settle ?? 1500);

  for (const page of app.pages) {
    // 时钟类页面按墙上时间渲染，同一份代码不同时刻截出来的数字必然不同；
    // 页面可以用 freezeTime（ISO 时间字符串）把 Date.now 钉死，截图才可复现。
    const freezeSpec = page.freezeTime ?? app.freezeTime ?? null;
    const frozenAt = freezeSpec ? new Date(freezeSpec).getTime() : null;
    if (frozenAt !== null && !Number.isFinite(frozenAt)) {
      throw new Error(`${app.id}/${page.slug}: freezeTime 无法解析 ${freezeSpec}`);
    }
    freezeNow(frozenAt);
    let engine = mainEngine;
    if (page.fresh) {
      // 模态流程（对话框 → 新页面）会残留上一次页面的界面状态，用独立会话从头走。
      engine = await bootSession(apkPath);
      await pump(app.settle ?? 1500);
    } else if (page.activity) {
      // 评测类页面会自己起定时器计时，结束后回到主界面；
      // 用独立会话启动，避免上一个页面的定时器把新界面顶掉。
      engine = await bootSession(apkPath, 0);
      // 等应用初始化完成（原生库加载、Application/首页 onCreate）再切页面，
      // 否则评测页会被首页延迟执行的 onCreate 顶掉。
      for (let waited = 0; waited < 4000 && !engine.vm?.nativeRuntime; waited += 100) await pump(100);
      // 再预热 2.5s：原生 3D 场景要先加载模型与贴图，起得太早会一直只画天空和地面。
      await pump(2500);
      const vm = engine.vm;
      const extras = new Map(Object.entries(page.extras || {}));
      try {
        vm.startActivity({ className: page.activity, packageName: vm.packageName, extras }, null);
      } catch (error) {
        console.warn(`- ${app.id}/${page.slug}: 启动 ${page.activity} 失败 ${error?.message || error}`);
      }
      // 按帧推进的评测页要用固定总帧数，先别用实时 settle 预热：
      // 那段预热帧数会随机器负载变化，动画相位随之漂移。
      if (page.frames) {
        await waitGlFrames(engine, page.frames, page.framesTimeout ?? 300000, page.minTriangles ?? 2000);
      } else {
        await pump(page.settle ?? 1200);
      }
    }
    for (const step of page.steps || []) {
      if (step.wait) { await pump(step.wait); continue; }
      applyStep(step);
      await pump(step.settle ?? 800);
    }
    const file = path.join(root, 'screenshots', 'apps', app.id, `${page.slug}.png`);
    const png = await capturePage();
    freezeNow(null);
    if (checkMode) {
      const candidate = path.join(root, 'image-debug', 'capture', app.id, `${page.slug}.png`);
      fs.mkdirSync(path.dirname(candidate), { recursive: true });
      fs.writeFileSync(candidate, png);
      if (!fs.existsSync(file)) {
        checkFailures.push(`${app.id}/${page.slug}: 缺少基线 ${path.relative(root, file)}`);
        console.error(`✗ ${app.id}/${page.slug}: 缺少基线 ${path.relative(root, file)}（新图 ${path.relative(root, candidate)}）`);
        continue;
      }
      // 单页阈值：页面上的渐变/动画残影（如 360 跑分王首页「设置」按钮的渐变底色）
      // 在整页占比里会来回飘，允许页面用 `threshold` 单独放宽，别为它调低全局阈值。
      const pageThresholdArg = Number(page.threshold);
      const pageThreshold = Number.isFinite(pageThresholdArg) && pageThresholdArg >= 0 ? pageThresholdArg : threshold;
      const result = await diffImages(
        file,
        candidate,
        path.join(root, 'image-debug', 'diff', `${app.id}-${page.slug}.png`),
        pageThreshold,
      );
      if (result.sizeMismatch) {
        checkFailures.push(`${app.id}/${page.slug}: 尺寸不一致 ${result.sizeMismatch}`);
        console.error(`✗ ${app.id}/${page.slug}: 尺寸不一致 ${result.sizeMismatch}`);
        continue;
      }
      const percent = (result.ratio * 100).toFixed(3);
      if (result.ok) {
        console.log(`✓ ${app.id}/${page.slug}: 变化 ${percent}%（阈值 ${(pageThreshold * 100).toFixed(2)}%）`);
      } else {
        checkFailures.push(`${app.id}/${page.slug}: 变化 ${percent}% 超过阈值，差异图 image-debug/diff/${app.id}-${page.slug}.png`);
        console.error(`✗ ${app.id}/${page.slug}: 变化 ${percent}%（${result.changed}/${result.pixels}）超过阈值 ${(pageThreshold * 100).toFixed(2)}%`);
      }
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, png);
    console.log(`- ${app.id}/${page.slug}.png`);
  }
  globalThis.__shotEngine = null;
  globalThis.__shotCanvas = null;
  freezeNow(null);
  return true;
}

function renderTable(lang) {
  const columns = Math.max(1, ...manifest.apps.map((app) => app.pages.length));
  const shotHeader = lang === 'zh' ? '截图' : 'Screenshot';
  const firstHeader = lang === 'zh' ? '应用' : 'App';
  const head = [firstHeader, ...Array.from({ length: columns }, (_, i) => `${shotHeader} ${i + 1}`)];
  const header = `| ${head.join(' | ')} |\n| ${head.map(() => '---').join(' | ')} |`;
  const rows = manifest.apps.map((app) => {
    const version = app.version ? ` ${app.version}` : '';
    const cells = [ `**${app.name}**${version}<br>${app.apkLabel}` ];
    for (let i = 0; i < columns; i++) {
      const page = app.pages[i];
      if (!page) { cells.push(''); continue; }
      const label = page.label[lang] || page.label.en;
      const src = `screenshots/apps/${app.id}/${page.slug}.png`;
      const alt = `${app.name} ${label}`;
      cells.push(`<img src="${src}" width="160" alt="${alt}"><br>${label}`);
    }
    return `| ${cells.join(' | ')} |`;
  });
  return [header, ...rows].join('\n');
}

function updateReadme(file, lang) {
  const full = path.join(root, file);
  const source = fs.readFileSync(full, 'utf8');
  const table = renderTable(lang);
  const pattern = /(<!-- tested-apps:start -->)([\s\S]*?)(<!-- tested-apps:end -->)/;
  if (!pattern.test(source)) {
    throw new Error(`${file} 缺少 <!-- tested-apps:start --> / <!-- tested-apps:end --> 标记`);
  }
  const next = source.replace(pattern, `$1\n${table}\n$3`);
  fs.writeFileSync(full, next);
  console.log(`updated ${file}`);
}

console.log(`[screenshots] 视口 ${width}×${height} → 输出 ${outputWidth}×${outputHeight}`);
for (const app of manifest.apps) {
  if (captureOnly) break;
  if (onlyApp && app.id !== onlyApp) continue;
  console.log(`[screenshots] ${app.id}`);
  await captureApp(app);
}
if (writeReadme) {
  updateReadme('README.md', 'en');
  updateReadme('README.zh-CN.md', 'zh');
}
if (checkMode && checkFailures.length) {
  console.error(`[screenshots] 视觉回归失败 ${checkFailures.length} 项：`);
  for (const line of checkFailures) console.error(`  - ${line}`);
  process.exit(1);
}
if (checkMode) console.log(`[screenshots] 视觉回归通过（阈值 ${(threshold * 100).toFixed(2)}%）`);
console.log('[screenshots] done');
process.exit(0);
