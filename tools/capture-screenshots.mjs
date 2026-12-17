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
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadApkFiles, EmulatorEngine } from '../src/framework/engine.js';
import { createHeadlessGlFactory } from './headless-gl.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { createCanvas, loadImage } = require('canvas');
globalThis.__APKJS_IMAGE_LOADER = (bytes) => loadImage(Buffer.from(bytes));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'screenshots', 'apps.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const args = process.argv.slice(2);
const onlyApp = args.find((arg) => arg.startsWith('--app='))?.slice(6) || null;
const writeReadme = !args.includes('--no-readme');
const captureOnly = args.includes('--no-capture');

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

function findByLabel(label) {
  let exact = null;
  let partial = null;
  walk(globalThis.__shotEngine.screen.decorView, (view) => {
    if (exact) return;
    const text = labelOf(view);
    if (text === label) exact = view;
    else if (!partial && text && text.includes(label)) partial = view;
  });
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
  walk(activeView(), (view) => {
    if (found) return;
    if (typeof view.setText === 'function' && (view.$descriptor || '').includes('EditText')) found = view;
  });
  if (found) return found;
  walk(activeView(), (view) => {
    if (!found && typeof view.setText === 'function' && typeof view.getText === 'function') found = view;
  });
  return found;
}

async function pump(ms) {
  const engine = globalThis.__shotEngine;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    engine.screen.dirty = true;
    engine.screen.render();
    await wait(16);
  }
}

/**
 * 等软件 GL 画出 count 帧「完整场景」，再截图。
 *
 * 评测页的动画按帧推进（不按时间），所以必须按帧等；而页面刚起来时还会有一小段
 * 只画天空/地面的加载帧（画得很轻，一帧只有两三个 draw call），这些不算。
 */
async function waitGlFrames(engine, count, timeout, minDraws = 8) {
  const deadline = Date.now() + timeout;
  let frames = 0;
  let lastDraws = engine.vm?.nativeRuntime?.gles?.stats?.drawCalls ?? 0;
  while (Date.now() < deadline) {
    await pump(120);
    const gles = engine.vm?.nativeRuntime?.gles;
    if (!gles) continue;
    const draws = gles.stats.drawCalls;
    if (draws - lastDraws >= minDraws) frames += 1;
    lastDraws = draws;
    if (frames >= count) {
      console.log(`  gl frames ${frames}（${gles.width}×${gles.height}，累计 ${gles.stats.frames}）`);
      return;
    }
  }
  console.warn(`  等 GL 帧超时（目标 ${count}，实际 ${frames}）`);
}

function applyStep(step) {
  if (step.wait) {
    // 由调用方 await；这里只做同步动作
    return;
  }
  if (step.click !== undefined) {
    const view = findByLabel(String(step.click));
    if (!view) throw new Error(`找不到可点击项：${step.click}`);
    const ok = view.performClick?.();
    if (ok === false) throw new Error(`点击未生效：${step.click}`);
    return;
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

async function capturePage(file) {
  const engine = globalThis.__shotEngine;
  const screenCanvas = globalThis.__shotCanvas;
  engine.screen.dirty = true;
  engine.screen.render();
  const out = createCanvas(outputWidth, outputHeight);
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(screenCanvas, 0, 0, outputWidth, outputHeight);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.toBuffer('image/png'));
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
  const mainEngine = await bootSession(apkPath);
  await pump(app.settle ?? 1500);

  for (const page of app.pages) {
    let engine = mainEngine;
    if (page.activity) {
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
      await pump(page.settle ?? 1200);
      if (page.frames) await waitGlFrames(engine, page.frames, page.framesTimeout ?? 300000);
    }
    for (const step of page.steps || []) {
      if (step.wait) { await pump(step.wait); continue; }
      applyStep(step);
      await pump(step.settle ?? 800);
    }
    const file = path.join(root, 'screenshots', 'apps', app.id, `${page.slug}.png`);
    await capturePage(file);
    console.log(`- ${app.id}/${page.slug}.png`);
  }
  globalThis.__shotEngine = null;
  globalThis.__shotCanvas = null;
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
console.log('[screenshots] done');
process.exit(0);
