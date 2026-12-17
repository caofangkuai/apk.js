/**
 * 完整打包入口：Java/Android 宿主类模拟 + ApkSimulator 门面。
 *
 * 依赖 dist/apk.min.js（核心引擎：dex 解析器、axml/arsc 解析器、VM、Xposed 拦截层），
 * 浏览器里需要先加载 apk.min.js 再加载本文件。
 */
import { loadApkFiles, EmulatorEngine } from '../framework/engine.js';
import { createHookBus, HookBus } from '../runtime/hooks.js';
import {
  XposedRuntime,
  XposedBridge,
  XposedHelpers,
  XC_MethodHook,
  MethodHookParam,
  XposedMethodInfo,
  XposedClassInfo,
  parseProtoDescriptor,
  typeToDescriptor,
} from '../runtime/xposed.js';

const DEFAULT_DEVICE = {
  width: 360,
  height: 640,
  dpr: undefined,
  style: 'default',
  nightMode: null,
  maxApkSize: Infinity,
};

const DEFAULT_OPTIONS = {
  element: null,
  canvas: null,
  device: {},
  onLog: null,
  onFinished: null,
  onError: null,
};

function resolveElement(target) {
  if (!target) return null;
  if (typeof target === 'string') return document.querySelector(target);
  // 浏览器传 HTMLElement（有 appendChild），Node 工具传 node-canvas 画布（有 getContext），
  // 两种都算有效的渲染目标。
  if (typeof target === 'object' && (typeof target.appendChild === 'function' || typeof target.getContext === 'function')) return target;
  return null;
}

function getJSZip() {
  if (typeof globalThis.JSZip !== 'undefined') return globalThis.JSZip;
  throw new Error('未找到 JSZip，请先加载 jszip.min.js');
}

export class ApkSimulator {
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.device = { ...DEFAULT_DEVICE, ...(options.device || {}) };
    this.engine = null;
    this.canvas = null;
    this.host = null;
    this.running = false;
    this.hooks = createHookBus(options.hooks);
    // 提前建好拦截运行时：hook 可以在 loadFromFile 之前注册，VM 创建时自动生效。
    this.xposed = options.xposed instanceof XposedRuntime ? options.xposed : new XposedRuntime(null);
  }

  on(event, handler) {
    return this.hooks.on(event, handler);
  }

  once(event, handler) {
    return this.hooks.once(event, handler);
  }

  off(event, handler) {
    return this.hooks.off(event, handler);
  }

  clearHooks(event) {
    this.hooks.clear(event);
  }

  ensureCanvas() {
    if (this.canvas) return this.canvas;
    const explicit = resolveElement(this.options.canvas);
    if (explicit && typeof explicit.getContext === 'function') {
      this.canvas = explicit;
      return this.canvas;
    }
    const host = resolveElement(this.options.element);
    if (!host) throw new Error('未指定渲染目标元素（element 或 canvas）');
    this.host = host;
    const canvas = document.createElement('canvas');
    canvas.width = this.device.width;
    canvas.height = this.device.height;
    canvas.style.width = `${this.device.width}px`;
    canvas.style.height = `${this.device.height}px`;
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    host.appendChild(canvas);
    this.canvas = canvas;
    return canvas;
  }

  assertSize(size) {
    const limit = this.device.maxApkSize;
    if (Number.isFinite(limit) && Number(size) > limit) {
      throw new Error(`APK 超过大小上限（${(limit / 1024 / 1024).toFixed(0)}MB）`);
    }
  }

  async loadFromFile(file) {
    if (!file) throw new Error('缺少 APK 文件');
    this.assertSize(file.size);
    const zip = await getJSZip().loadAsync(await file.arrayBuffer());
    return this.loadFromZip(zip);
  }

  async loadFromUrl(url, options = {}) {
    let parsed;
    try { parsed = new URL(String(url)); } catch { throw new Error('APK 地址无效'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 HTTP(S) 地址');
    const controller = options.signal ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), 60000) : null;
    let response;
    try {
      response = await fetch(url, { ...options, signal: options.signal || controller.signal });
    } catch (error) {
      const reason = error?.name === 'AbortError' ? '请求超时' : '网络错误或 CORS 限制';
      throw new Error(`下载 APK 失败：${reason}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`下载 APK 失败：HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    this.assertSize(buffer.byteLength);
    const zip = await getJSZip().loadAsync(buffer);
    return this.loadFromZip(zip);
  }

  async loadFromZip(zip) {
    this.hooks.emit('load:before', { simulator: this, zip });
    if (!zip.file('AndroidManifest.xml')) {
      throw new Error('不是有效的 APK：缺少 AndroidManifest.xml');
    }
    const apk = await loadApkFiles(zip, { maxTotalSize: Number.isFinite(this.device.maxApkSize) ? Math.max(this.device.maxApkSize * 4, 256 * 1024 * 1024) : 2 * 1024 * 1024 * 1024, maxEntries: 50000 });
    const result = await this.start(apk);
    this.hooks.emit('load:after', { simulator: this, apk, result });
    return result;
  }

  async loadFromArrayBuffer(buffer) {
    if (!buffer || typeof buffer.byteLength !== 'number') throw new Error('缺少 APK 数据');
    this.assertSize(buffer.byteLength);
    const zip = await getJSZip().loadAsync(buffer);
    return this.loadFromZip(zip);
  }

  async start(apk) {
    const canvas = this.ensureCanvas();
    this.stop();
    this.engine = new EmulatorEngine({
      width: this.device.width,
      height: this.device.height,
      dpr: this.device.dpr,
      style: this.device.style,
      nightMode: this.device.nightMode,
      hooks: this.hooks,
      xposed: this.xposed,
      glContextFactory: this.options.glContextFactory || null,
      glCanvasFactory: this.options.glCanvasFactory || null,
      onLog: (entry) => this.options.onLog?.(entry),
      onFinished: () => {
        this.activityFinished = true;
        this.options.onFinished?.();
      },
    });
    this.engine.attachCanvas(canvas);
    try {
      await this.engine.start(apk);
      this.running = true;
      return this;
    } catch (error) {
      this.running = false;
      this.options.onError?.(error);
      throw error;
    }
  }

  capture(type = 'image/png', quality) {
    if (!this.canvas && this.options.canvas && typeof this.options.canvas.toDataURL === 'function') this.canvas = this.options.canvas;
    if (!this.canvas || typeof this.canvas.toDataURL !== 'function') throw new Error('当前环境不支持截图');
    return this.canvas.toDataURL(type, quality);
  }

  setDevice(device = {}) {
    this.device = { ...this.device, ...device };
    if (this.canvas && (device.width || device.height)) {
      const width = this.device.width;
      const height = this.device.height;
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
      this.engine?.setCanvasSize(width, height);
    }
    return this;
  }

  stop() {
    this.engine?.stop();
    this.running = false;
    return this;
  }

  destroy() {
    this.stop();
    if (this.host && this.canvas) {
      if (typeof this.host.removeChild === 'function') {
        try { this.host.removeChild(this.canvas); } catch { /* 已移除 */ }
      }
    }
    this.canvas = null;
    this.host = null;
    this.engine = null;
    return this;
  }

  get vm() {
    return this.engine?.vm || null;
  }
}

export function createSimulator(options = {}) {
  return new ApkSimulator(options);
}

export {
  loadApkFiles,
  EmulatorEngine,
  HookBus,
  createHookBus,
  XposedRuntime,
  XposedBridge,
  XposedHelpers,
  XC_MethodHook,
  MethodHookParam,
  XposedMethodInfo,
  XposedClassInfo,
  parseProtoDescriptor,
  typeToDescriptor,
};

function autoInitDemo() {
  if (typeof document === 'undefined') return;
  const canvasEl = document.getElementById('screen');
  if (!canvasEl) return;

  const statusEl = document.getElementById('status');
  const logEl = document.getElementById('log');
  const fileInput = document.getElementById('apk-file');
  const pickBtn = document.getElementById('pick-btn');
  const dropZone = document.getElementById('drop-zone');

  const setStatus = (text, kind = 'info') => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  };
  const markBusy = (text) => setStatus(text, 'busy');

  const appendLog = (entry) => {
    if (!logEl) return;
    const line = document.createElement('div');
    line.className = `log-line log-${entry.level || 'info'}`;
    line.textContent = `[${entry.level}] ${entry.tag}: ${entry.message}`;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
  };

  const simulator = createSimulator({
    canvas: canvasEl,
    device: {
      width: canvasEl.width || 360,
      height: canvasEl.height || 640,
    },
    onLog: appendLog,
    onFinished: () => setStatus('Activity 已结束', 'info'),
  });

  const loadApk = async (file) => {
    if (!file) return;
    markBusy('正在解压 APK…');
    try {
      await simulator.loadFromFile(file);
      setStatus(`运行中：${simulator.vm?.packageName || '未知包名'}`, 'ok');
    } catch (error) {
      appendLog({ level: 'error', tag: 'apk', message: error.message });
      if (error?.stack) {
        appendLog({ level: 'error', tag: 'apk', message: error.stack });
      }
      setStatus(`加载失败：${error.message}`, 'error');
    }
  };

  pickBtn?.addEventListener('click', () => fileInput?.click());
  dropZone?.addEventListener('click', () => fileInput?.click());
  dropZone?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput?.click();
    }
  });
  fileInput?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (file) loadApk(file);
  });

  if (dropZone) {
    for (const type of ['dragenter', 'dragover']) {
      dropZone.addEventListener(type, (event) => {
        event.preventDefault();
        dropZone.classList.add('dragging');
      });
    }
    for (const type of ['dragleave', 'drop']) {
      dropZone.addEventListener(type, (event) => {
        event.preventDefault();
        dropZone.classList.remove('dragging');
      });
    }
    dropZone.addEventListener('drop', (event) => {
      const file = event.dataTransfer?.files?.[0];
      if (file) loadApk(file);
    });
  }

  setStatus('等待选择 APK');
  globalThis.apkSimulator = simulator;
}

autoInitDemo();
