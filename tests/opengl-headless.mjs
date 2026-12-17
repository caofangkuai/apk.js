/**
 * headless-gl（可选 WebGL 后端）回归：
 * - 工厂成功时返回带 `__apkjsBlit` 标记的 GL 上下文与 2D 合成画布；
 * - 拿不到上下文时返回 null，调用方回退软件光栅器；
 * - GLSurfaceView.present 把 WebGL 帧缓冲上下翻转后回读到画布；
 * - 没打标记的 GL 上下文（浏览器）不会触发逐帧 readPixels。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';
import { createHeadlessGlFactory } from '../tools/headless-gl.mjs';

const require = createRequire(import.meta.url);
const { createCanvas } = require('canvas');

const GL_RGBA = 0x1908;
const GL_UNSIGNED_BYTE = 0x1401;

/** 假的 headless-gl：readPixels 把整个缓冲涂成指定颜色，便于验证回读与翻转。 */
function createStubGl(width, height, options = {}) {
  const size = typeof options.size === 'function' ? options.size() : { width, height };
  let bufferWidth = size.width;
  let bufferHeight = size.height;
  const gl = {
    RGBA: GL_RGBA,
    UNSIGNED_BYTE: GL_UNSIGNED_BYTE,
    readCalls: 0,
    get drawingBufferWidth() { return bufferWidth; },
    get drawingBufferHeight() { return bufferHeight; },
    getExtension(name) {
      if (name !== 'STACKGL_resize_drawingbuffer') return null;
      return { resize: (w, h) => { bufferWidth = w; bufferHeight = h; } };
    },
    readPixels(x, y, w, h, format, type, pixels) {
      assert.equal(format, GL_RGBA);
      assert.equal(type, GL_UNSIGNED_BYTE);
      assert.equal(pixels.length, w * h * 4);
      this.readCalls += 1;
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 255;
        pixels[i + 1] = 0;
        pixels[i + 2] = 0;
        pixels[i + 3] = 255;
      }
    },
  };
  return gl;
}

/* 1. 工厂：成功时返回 gl + 2D 画布，并带 __apkjsBlit 标记与 resize 扩展 */
{
  const factory = createHeadlessGlFactory(createCanvas, { createGL: (w, h) => createStubGl(w, h) });
  assert.equal(typeof factory, 'function');
  const created = factory({ width: 16, height: 8 });
  assert.equal(created.gl.__apkjsBlit, true);
  assert.equal(created.gl.drawingBufferWidth, 16);
  assert.equal(created.canvas.width, 16);
  assert.equal(created.canvas.height, 8);
  created.gl.__apkjsResize(32, 24);
  assert.equal(created.gl.drawingBufferWidth, 32, '尺寸变化要通过 STACKGL 扩展调整绘制缓冲');
}

/* 2. 工厂：拿不到上下文返回 null，且不再反复尝试 */
{
  let attempts = 0;
  const factory = createHeadlessGlFactory(createCanvas, {
    createGL: () => { attempts += 1; return null; },
  });
  assert.equal(factory({ width: 8, height: 8 }), null);
  assert.equal(factory({ width: 8, height: 8 }), null);
  assert.equal(attempts, 1, '一次失败后不再重复创建 GL 上下文');
}

/* 3. 没安装 gl 时工厂为 null，调用方回退软件光栅器 */
{
  assert.equal(createHeadlessGlFactory(createCanvas, { createGL: null }), null);
}

/* 4. GLSurfaceView.present 把 WebGL 帧上下翻转合成到屏幕画布 */
{
  const gl = createStubGl(16, 8);
  gl.__apkjsBlit = true;
  const glCanvas = createCanvas(16, 8);
  const vm = new JavaVM();
  registerFrameworkNativeClasses(vm);
  for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);
  vm.glContextFactory = () => ({ gl, canvas: glCanvas });

  const def = vm.registry.resolve('Landroid/opengl/GLSurfaceView;').nativeDef;
  const peer = new def.ctor(vm, {});
  peer.$view.right = 16;
  peer.$view.bottom = 8;
  def.methods.get('setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V')(peer, [{ onSurfaceCreated() {}, onSurfaceChanged() {}, onDrawFrame() {} }], vm);
  assert.equal(peer.glState.softwareGles, null, '有 WebGL 上下文时不应再建软件光栅器');

  const screenCanvas = createCanvas(16, 8);
  const screenContext = screenCanvas.getContext('2d');
  peer.present({ context: screenContext });
  assert.equal(gl.readCalls, 1, 'present 应把 WebGL 帧回读到 2D 画布');

  const pixel = screenContext.getImageData(1, 1, 1, 1).data;
  assert.deepEqual([...pixel], [255, 0, 0, 255], '回读的帧应出现在屏幕画布上');
}

/* 5. 浏览器场景：没有 __apkjsBlit 标记时不回读像素 */
{
  const gl = createStubGl(16, 8);
  const glCanvas = createCanvas(16, 8);
  const vm = new JavaVM();
  registerFrameworkNativeClasses(vm);
  for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);
  vm.glContextFactory = () => ({ gl, canvas: glCanvas });
  const def = vm.registry.resolve('Landroid/opengl/GLSurfaceView;').nativeDef;
  const peer = new def.ctor(vm, {});
  peer.$view.right = 16;
  peer.$view.bottom = 8;
  def.methods.get('setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V')(peer, [{ onSurfaceCreated() {}, onSurfaceChanged() {}, onDrawFrame() {} }], vm);
  peer.present({ context: createCanvas(16, 8).getContext('2d') });
  assert.equal(gl.readCalls, 0, '浏览器上下文不应触发逐帧 readPixels');
}

console.log('opengl-headless: ok');
