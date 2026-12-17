/**
 * 可选的 headless-gl（`gl` 包）后端：给 Node 侧 GLSurfaceView 提供真实 WebGL 上下文。
 *
 * - 没安装 `gl`，或当前环境拿不到 GL（无 DISPLAY/GPU，例如没跑在 Xvfb 下）时返回 null，
 *   调用方继续用软件光栅器 `src/native/gles.js`，行为不变。
 * - 装上后 Java 侧 GL10/GLES20 与原生 GL 都走真实 GL 管线，不需要 JS 桥接。
 *
 * 安装：`npm i gl`（需要 X11/GL 开发库；无显示环境用 `xvfb-run -a` 运行脚本）。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function loadHeadlessGl() {
  try {
    const create = require('gl');
    return typeof create === 'function' ? create : null;
  } catch (_error) {
    return null;
  }
}

/**
 * @param {(width: number, height: number) => any} createCanvas node-canvas 的 createCanvas，
 *   用作帧缓冲回读目标（GLSurfaceView.present 会把这张画布合成到屏幕）。
 * @param {{ createGL?: Function }} [options] 仅测试使用，可注入假的 headless-gl。
 */
export function createHeadlessGlFactory(createCanvas, options = {}) {
  const createGL = 'createGL' in options ? options.createGL : loadHeadlessGl();
  if (typeof createGL !== 'function' || typeof createCanvas !== 'function') return null;
  let unavailable = false;
  return ({ width, height }) => {
    if (unavailable) return null;
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    let gl = null;
    try {
      gl = createGL(w, h, {
        alpha: true,
        antialias: false,
        depth: true,
        stencil: true,
        preserveDrawingBuffer: true,
      });
    } catch (_error) {
      gl = null;
    }
    if (!gl) {
      // 一次拿不到上下文就不再重试，避免每帧都去建一次 GL。
      unavailable = true;
      return null;
    }
    gl.__apkjsBlit = true;
    const resize = gl.getExtension?.('STACKGL_resize_drawingbuffer');
    if (resize && typeof resize.resize === 'function') {
      gl.__apkjsResize = (nextWidth, nextHeight) =>
        resize.resize(Math.max(1, nextWidth | 0), Math.max(1, nextHeight | 0));
    }
    return { gl, canvas: createCanvas(w, h), isWebGL2: false };
  };
}
