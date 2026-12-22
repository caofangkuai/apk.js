/**
 * Device Info HW 主界面抽屉与跨 Activity UI 回归。
 * 用真实 apks/devinfo.apk 启动 MainActivity，打开左侧抽屉后检查菜单项可见性、
 * 图标/标题颜色；再启动 AboutActivity / SettingsActivity 检查传统 ActionBar
 * 与设置页 PreferenceFragment 都能完成布局。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadApkFiles, EmulatorEngine } from '../src/framework/engine.js';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { createCanvas, loadImage } = require('canvas');

const width = 720;
const height = 1520;
const canvas = createCanvas(width, height);
Object.assign(canvas, {
  style: {}, clientWidth: width, clientHeight: height,
  addEventListener() {}, removeEventListener() {}, setPointerCapture() {},
  getBoundingClientRect() { return { left: 0, top: 0, width, height }; },
});
globalThis.__APKJS_MEASURE_CANVAS = canvas;
globalThis.__APKJS_IMAGE_LOADER = (bytes) => loadImage(Buffer.from(bytes));

const logs = [];
const engine = new EmulatorEngine({ width, height, density: 2, onLog: (line) => logs.push(String(line.message || line)) });
engine.attachCanvas(canvas);
await engine.start(await loadApkFiles(await JSZip.loadAsync(fs.readFileSync(new URL('../apks/devinfo.apk', import.meta.url)))));
const vm = engine.vm;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function pump(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    engine.screen.dirty = true;
    engine.screen.render();
    await wait(16);
  }
}
function walk(view, fn, depth = 0) {
  if (!view || depth > 40) return;
  fn(view);
  for (const key of ['children', 'childViews', 'subviews']) {
    if (Array.isArray(view[key])) for (const child of view[key]) walk(child, fn, depth + 1);
  }
  if (view.child) walk(view.child, fn, depth + 1);
  if (typeof view.getChildren === 'function') for (const child of view.getChildren()) walk(child, fn, depth + 1);
}
const activeRoots = () => {
  const roots = [];
  for (let i = (engine.screen.overlays?.length ?? 0) - 1; i >= 0; i -= 1) {
    const view = engine.screen.overlays[i].getContentView?.();
    if (view) roots.push(view);
  }
  const activity = vm.activity;
  let peer = null;
  try { peer = activity ? vm.registry.getPeer(activity, vm.registry.classNameOf(activity)) : null; } catch (_) { peer = null; }
  roots.push(peer?.decorView || engine.screen.decorView);
  return roots;
};
const findOne = (predicate) => {
  let found = null;
  for (const root of activeRoots()) walk(root, (view) => { if (!found && predicate(view)) found = view; });
  return found;
};
const label = (view) => String(view.text ?? view.contentDescription ?? '');

await pump(2500);

// 1) 打开左侧抽屉：背景必须由 NavigationView 的绘制结果填成浅色，菜单文字/图标可见。
const drawerButton = findOne((view) => view.clickable && label(view) === 'Open navigation drawer');
assert.ok(drawerButton, '应能找到 MainActivity 的抽屉开关');
drawerButton.performClick();
await pump(800);
const navView = findOne((view) => String(view.$descriptor || '').includes('/NavigationView;'));
assert.ok(navView, '抽屉打开后 NavigationView 应可见');
const menuRow = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '常规');
assert.ok(menuRow, '抽屉应显示「常规」菜单项');
const icon = (menuRow.compoundDrawables || []).find(Boolean);
assert.ok(icon, '抽屉菜单项左侧应有图标 drawable');
const header = findOne((view) => view.constructor?.name === 'TextView' && view.id === 0x7f090111);
assert.ok(header, '抽屉头应显示应用名');
assert.equal(header.textColor >>> 0, 0xffffffff, '深色抽屉头文字应为白色');
const pixel = canvas.getContext('2d').getImageData(300, 700, 1, 1).data;
assert.ok(pixel[0] > 200 && pixel[1] > 200 && pixel[2] > 200, '抽屉背景应为浅色而不是错误主题色');

// 2) AboutActivity：传统 ActionBar + 内容布局，版权年份必须完成格式化。
vm.startActivity({
  className: 'ru.andr7e.deviceinfohw.AboutActivity',
  packageName: vm.packageName,
  extras: new Map(),
}, null);
await pump(1200);
const copyright = findOne((view) => view.constructor?.name === 'TextView' && label(view).includes('(c) 2016 -'));
assert.ok(copyright, 'AboutActivity 应显示版权信息');
assert.ok(label(copyright).includes('202'), `版权年份应被格式化，而不是原样 %1d：${label(copyright)}`);
const aboutTitle = findOne((view) => view.constructor?.name === 'TextView' && label(view) === 'Device Info HW' && String(view.parent?.$descriptor || '').includes('/Toolbar;'));
assert.ok(aboutTitle, 'AboutActivity 应有 Toolbar 标题');
assert.equal(aboutTitle.textColor >>> 0, 0xffffffff, '绿色 ActionBar 上的标题应为白色');

// 3) SettingsActivity：传统设置 Activity + PreferenceFragment 设置列表。
vm.startActivity({
  className: 'ru.andr7e.deviceinfohw.SettingsActivity',
  packageName: vm.packageName,
  extras: new Map(),
}, null);
await pump(1500);
const settingsTitle = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '设置');
assert.ok(settingsTitle, 'SettingsActivity 应显示「设置」标题');
const settingsRow = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '使用Root');
assert.ok(settingsRow || findOne((view) => view.constructor?.name === 'TextView' && label(view) === '使用Root  [关]'), '设置页应显示真实偏好项');
const upButton = findOne((view) => view.clickable && label(view) === '转到上一层级');
assert.ok(upButton, 'SettingsActivity 的 ActionBar 应保留返回箭头');

// 4) 开关偏好项可点击切换并写入 SharedPreferences。
const i2cTitle = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '显示i2c地址  [关]');
assert.ok(i2cTitle, '设置页应显示 i2c 开关初始为关');
let i2cRow = i2cTitle;
while (i2cRow && !i2cRow.clickable) i2cRow = i2cRow.parent;
assert.ok(i2cRow, 'i2c 开关行应可点击');
i2cRow.performClick();
await pump(200);
const i2cOn = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '显示i2c地址  [开]');
assert.ok(i2cOn || i2cTitle.text.includes('[开]'), '点击后 i2c 开关标题应变为 [开]');
const prefs = vm.$prefsObjects?.get(`${vm.packageName}_preferences`);
assert.ok(prefs, '应存在默认 SharedPreferences');
const stored = vm.invokeByName('getBoolean', '(Ljava/lang/String;Z)Z', prefs, ['append_i2c_address', false]);
assert.equal(stored ? 1 : 0, 1, 'i2c 开关应持久化到 SharedPreferences');

// 5) ListPreference 点击后应弹出选项对话框，选中后回写值并持久化。
const languageTitle = findOne((view) => view.constructor?.name === 'TextView' && label(view) === '语言');
assert.ok(languageTitle, '设置页应显示语言列表项');
let languageRow = languageTitle;
while (languageRow && !languageRow.clickable) languageRow = languageRow.parent;
assert.ok(languageRow, '语言列表项应可点击');
languageRow.performClick();
await pump(300);
let listOverlay = null;
for (const overlay of engine.screen.overlays || []) {
  const items = overlay.getItems?.() || [];
  if (items.length > 0) { listOverlay = overlay; break; }
}
assert.ok(listOverlay, '语言列表项点击后应弹出选项对话框');
const englishItem = listOverlay.getItems().find((item) => item.label === 'English');
assert.ok(englishItem, '语言选项对话框应包含 English');
listOverlay.handleTouch({ action: 'up', x: (englishItem.left + englishItem.right) / 2, y: (englishItem.top + englishItem.bottom) / 2 });
await pump(300);
assert.ok(findOne((view) => view.constructor?.name === 'TextView' && label(view) === 'English'), '选中英文后设置项应显示 English');
const languageValue = vm.invokeByName('getString', '(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', prefs, ['language_list', null]);
assert.equal(String(languageValue), '0', '语言列表选择应持久化到 SharedPreferences');

console.log('devinfo-ui: ok');
process.exit(0);
