/**
 * 原生 .so 运行时：加载 ELF、解析符号到宿主 stub、建立 JNI 环境、
 * 在 ARM/Thumb、AArch64、x86、x86_64 解释器上执行 JNI 原生方法。
 */
import { NativeMemory } from './memory.js';
import { LoadedElf, MACHINE } from './elf.js';
import { ArmCpu, ARM_RETURN_SENTINEL } from './arm.js';
import { Arm64Cpu, ARM64_RETURN_SENTINEL } from './arm64.js';
import { X86Cpu, X86_RETURN_SENTINEL } from './x86.js';
import { installStandardSymbols, NativeAbortError, readF32Bits, f32Bits, f64Bits, bitsToF64, FloatResult, argAt } from './libc.js';
import { SoftwareGles, GLES_SIGNATURES, readGlesArgs } from './gles.js';
import { createJniEnv } from './jni.js';
import { ProcessScheduler } from './process.js';
import { isJavaArray, isJavaObject, JavaArray, defaultValueFor } from '../runtime/values.js';
import { parseProtoDescriptor } from '../runtime/xposed.js';

const SUPPORTED_ABIS = ['armeabi-v7a', 'armeabi', 'arm64-v8a', 'x86', 'x86_64'];
// 有对应解释器的 ELF machine。
const SUPPORTED_MACHINES = new Set([MACHINE.ARM, MACHINE.AARCH64, MACHINE.I386, MACHINE.X86_64]);
const STACK_TOP = 0x7ff00000;
const STACK_STRIDE = 0x20000;
/** 宿主桩地址区的起点（与 nextStub 的初值保持一致）。 */
const STUB_BASE = 0x70000000;

export class NativeRuntime {
  constructor(vm, options = {}) {
    this.vm = vm;
    this.apk = options.apk || vm?.apk || null;
    this.memory = new NativeMemory();
    this.stubs = new Map();
    this.stubNames = new Map();
    this.nextStub = 0x70000000;
    this.hostSymbols = new Map();
    this.hostData = new Map();
    this.libs = new Map();
    this.libList = [];
    this.nextBase = 0x10000000;
    this.symbolCache = new Map();
    this.registeredNatives = new Map();
    this.handles = new Map();
    this.nextHandleId = 1;
    this.handleBase = 0x30000000;
    this.arrayBuffers = new Map();
    this.fileObjects = new Map();
    this.fdTable = new Map();
    this.nextFd = 100;
    this.vfs = options.vfs || new Map();
    this.interned = new Map();
    this.warnedMissingJni = new Set();
    this.warnedSymbols = new Set();
    this.callDepth = 0;
    this.maxInstructions = options.maxInstructions || 2_000_000_000;
    this.rngState = 0x123456789abcn;
    this.logger = options.logger || null;
    this.trace = options.trace || null;
    this.traceLimit = options.traceLimit || 200;
    this.nativeLogs = [];
    this.jniOptions = options.jni || null;
    this.initialized = false;
    this.scheduler = null;
    this.activeMemory = this.memory;
    this.currentProcess = null;
    this.virtualTimeNs = 0;
    this.virtualEpochSec = 1700000000;
    // 虚拟 CPU 速率：每条指令折算的虚拟耗时。真机约 1.2GHz，解释器单条指令
    // 远慢于真机，取 10ns 让算力基准（lmbench）落在真机量级，同时评测总时长仍可控。
    this.virtualNsPerInstruction = options.virtualNsPerInstruction || 10;
    // VFS 文件 I/O 的虚拟耗时模型（纳秒/字节）。内存文件系统本身不消耗时间，
    // 若不计入耗时，测速类基准（lmbench 文件带宽等）会算出离谱的带宽分。
    this.ioNsPerByte = {
      internal: options.ioNsPerByteInternal ?? 0.9,
      sdcard: options.ioNsPerByteSdcard ?? 2.6,
    };
    // GL 光栅化虚拟耗时模型：按绘制调用与顶点数量计费，
    // 并按 60Hz 垂直同步限制每帧最小间隔，避免 GPU 基准算出无限帧率。
    this.gpuNsPerDrawCall = options.gpuNsPerDrawCall ?? 4000;
    this.gpuNsPerVertex = options.gpuNsPerVertex ?? 40;
    this.gpuNsPerClearPixel = options.gpuNsPerClearPixel ?? 0.4;
    this.gpuFrameIntervalNs = options.gpuFrameIntervalNs ?? 16_666_667;
    this.gpuFrameStartNs = null;
    this.gpuFramePixels = 0;
    // 软件 GLES 上下文：Node 侧没有真实 GPU，原生 GL 调用在这里光栅化出图。
    this.gles = null;
    this.glesPresenters = [];
    this.supportedAbis = options.abis || SUPPORTED_ABIS;
    this.setupMemoryConstants();
    installStandardSymbols(this);
    const jni = createJniEnv(this);
    this.envAddr = jni.envAddr;
    this.vmStructAddr = jni.vmStructAddr;
    this.jniTableAddr = jni.tableAddr;
    this.initialized = true;
    this.setupVirtualFiles();
  }

  logToVm(level, message) {
    const text = String(message);
    if (this.nativeLogs.length < 500) this.nativeLogs.push(`${level}: ${text}`);
    if (this.logger) {
      try { this.logger({ level, tag: 'native', message: text }); } catch { /* ignore */ }
    } else if (this.vm?.log) {
      try { this.vm.log(level, 'native', text); } catch { /* ignore */ }
    }
  }

  setupMemoryConstants() {
    // __stack_chk_guard 数据单元
    const guard = this.memory.alloc(4, 4);
    this.memory.writeU32(guard, 0x1234abcd);
    this.hostData.set('__stack_chk_guard', guard);
    const pageSize = this.memory.alloc(4, 4);
    this.memory.writeU32(pageSize, 4096);
    this.hostData.set('__page_size', pageSize);
    // __sF: 若干 FILE 结构占位
    const sf = this.memory.alloc(512, 8);
    this.hostData.set('__sF', sf);
    const errnoCell = this.memory.alloc(8, 4);
    this.hostData.set('__errno_cell', errnoCell);
  }

  errnoAddress() {
    return this.hostData.get('__errno_cell');
  }

  internCString(text) {
    const key = String(text);
    let addr = this.interned.get(key);
    if (addr === undefined) {
      addr = this.memory.cstrAlloc(key);
      this.interned.set(key, addr);
    }
    return addr;
  }

  defineFunctionSymbol(name, fn) {
    if (!this.hostSymbols.has(name)) {
      this.hostSymbols.set(name, { kind: 'function', fn, addr: 0 });
    }
  }

  /**
   * 取得（必要时创建）软件 GLES 上下文。尺寸默认跟随设备屏幕。
   * Node 侧 EGL/GLSurfaceView 或渲染工具可通过参数同步真实画布尺寸。
   */
  ensureGles(width, height) {
    const w = Math.max(1, Math.round(width || this.vm?.screen?.width || 720));
    const h = Math.max(1, Math.round(height || this.vm?.screen?.height || 1520));
    if (!this.gles) {
      // 复用 VM 已有的软件 GL 上下文（Java 侧 GLSurfaceView 建的那个）：原生 init
      // 里设置的投影矩阵、纹理等必须和上屏用的是同一个上下文，否则首次 attach
      // 会把原生初始化状态整体丢掉（几何全在视口外，只剩清屏色）。
      const shared = this.vm?._glState?.softwareGles || null;
      if (shared) {
        shared.memory = this.memory;
        this.gles = shared;
      } else {
        this.gles = new SoftwareGles({
          width: w,
          height: h,
          memory: this.memory,
          intern: (text) => this.internCString(text),
          logger: (message) => this.logToVm('debug', `[gles] ${message}`),
        });
      }
    }
    if (width && height && (this.gles.width !== w || this.gles.height !== h)) {
      this.gles.resize(w, h);
    }
    return this.gles;
  }

  /** 绑定外部（例如 GLSurfaceView）提供的软件 GL 上下文。 */
  attachGles(context) {
    if (context instanceof SoftwareGles) this.gles = context;
    return this.gles;
  }

  /** 注册帧呈现回调：glSwapBuffers 或显式 present 时触发。 */
  onGlesFrame(callback) {
    if (typeof callback !== 'function') return () => {};
    this.glesPresenters.push(callback);
    return () => {
      const index = this.glesPresenters.indexOf(callback);
      if (index >= 0) this.glesPresenters.splice(index, 1);
    };
  }

  presentGles() {
    if (!this.gles) return false;
    this.gles.stats.frames += 1;
    for (const presenter of this.glesPresenters) {
      try { presenter(this.gles); } catch { /* 呈现回调异常不影响原生执行 */ }
    }
    return true;
  }

  installGlesSymbols() {
    for (const [name, signature] of Object.entries(GLES_SIGNATURES)) {
      if (this.hostSymbols.has(name)) continue;
      this.defineFunctionSymbol(name, (cpu) => this.invokeGles(name, signature, cpu));
    }
    this.installEglSymbols();
  }

  /** 原生 EGL：只为拿到窗口尺寸/触发上屏，真正的像素由软件光栅器产生。 */
  installEglSymbols() {
    const writeI32 = (address, value) => {
      if (address) this.memory.writeU32(address >>> 0, value >>> 0);
    };
    const symbols = {
      eglGetDisplay: () => 1,
      eglGetPlatformDisplay: () => 1,
      eglInitialize: (cpu) => {
        const version = argAt(cpu, 1);
        writeI32(version, 1);
        writeI32(version + 4, 4);
        return 1;
      },
      eglTerminate: () => 1,
      eglGetError: () => 0x3000,
      eglChooseConfig: (cpu) => {
        const configs = argAt(cpu, 2);
        const size = argAt(cpu, 3) | 0;
        const count = argAt(cpu, 4);
        const total = Math.max(0, Math.min(size, 1));
        writeI32(count, total || 1);
        for (let i = 0; i < total; i += 1) writeI32(configs + i * 4, i + 1);
        return 1;
      },
      eglGetConfigs: (cpu) => {
        const configs = argAt(cpu, 1);
        const size = argAt(cpu, 2) | 0;
        const count = argAt(cpu, 3);
        const total = Math.max(0, Math.min(size, 1));
        writeI32(count, total || 1);
        for (let i = 0; i < total; i += 1) writeI32(configs + i * 4, i + 1);
        return 1;
      },
      eglGetConfigAttrib: (cpu) => {
        const attribute = argAt(cpu, 2) & 0xffff;
        const value = argAt(cpu, 3);
        const values = {
          0x3021: 8, 0x3022: 8, 0x3023: 8, 0x3024: 8,
          0x3025: 24, 0x3026: 8, 0x3027: 1, 0x3028: 1,
          0x3031: 4, 0x3033: 0x0004, 0x3040: 0x0004,
        };
        writeI32(value, values[attribute] || 0);
        return 1;
      },
      eglCreateContext: () => 1,
      eglDestroyContext: () => 1,
      eglCreateWindowSurface: () => 1,
      eglCreatePbufferSurface: () => 1,
      eglDestroySurface: () => 1,
      eglMakeCurrent: () => 1,
      eglGetCurrentContext: () => 1,
      eglGetCurrentSurface: () => 1,
      eglGetCurrentDisplay: () => 1,
      eglSwapBuffers: () => {
        this.presentGles();
        return 1;
      },
      eglSwapInterval: () => 1,
      eglQuerySurface: (cpu) => {
        const attribute = argAt(cpu, 2) & 0xffff;
        const value = argAt(cpu, 3);
        const gles = this.ensureGles();
        if (attribute === 0x3057) writeI32(value, gles.width);
        else if (attribute === 0x3056) writeI32(value, gles.height);
        else writeI32(value, 0);
        return 1;
      },
      eglQueryContext: (cpu) => {
        const attribute = argAt(cpu, 2) & 0xffff;
        const value = argAt(cpu, 3);
        writeI32(value, attribute === 0x3098 ? 1 : 0);
        return 1;
      },
      eglQueryString: (cpu) => {
        const name = argAt(cpu, 1) & 0xffff;
        const strings = {
          0x3053: 'Android',
          0x3054: '1.4 apk.js',
          0x3055: 'EGL_KHR_image_base EGL_ANDROID_presentation_time',
          0x308d: 'OpenGL_ES',
        };
        return this.internCString(strings[name] || 'apk.js');
      },
      eglBindAPI: () => 1,
      eglQueryAPI: () => 0x30a0,
      eglReleaseThread: () => 1,
      eglWaitGL: () => 1,
      eglWaitClient: () => 1,
      eglWaitNative: () => 1,
      eglCopyBuffers: () => 1,
    };
    for (const [name, fn] of Object.entries(symbols)) {
      if (this.hostSymbols.has(name)) continue;
      this.defineFunctionSymbol(name, fn);
    }
  }

  /** 调用软件光栅器，并按绘制/清屏规模计入虚拟耗时。 */
  invokeGles(name, signature, cpu) {
    const gles = this.ensureGles();
    const args = readGlesArgs(cpu, signature);
    if (name === 'glViewport') {
      this.gpuFramePixels = Math.max(0, args[2] | 0) * Math.max(0, args[3] | 0);
    } else if (name === 'glClear') {
      this.virtualTimeNs += this.gpuFramePixels * this.gpuNsPerClearPixel;
    } else if (name === 'glDrawElements') {
      this.virtualTimeNs += this.gpuNsPerDrawCall + Math.max(0, args[1] | 0) * this.gpuNsPerVertex;
    } else if (name === 'glDrawArrays') {
      this.virtualTimeNs += this.gpuNsPerDrawCall + Math.max(0, args[2] | 0) * this.gpuNsPerVertex;
    }
    if (name === 'glGetString') {
      return this.internCString(gles.glGetString(args[0]));
    }
    const method = gles[name];
    if (typeof method !== 'function') return 0;
    const result = method.apply(gles, args);
    // 指针输出型接口返回 undefined；glGetError/glIsTexture 等返回整数值。
    if (typeof result === 'number') return result;
    if (Array.isArray(result)) return undefined;
    return undefined;
  }

  registerStub(name, fn) {
    if (this.stubNames.has(name)) return this.stubNames.get(name);
    const addr = this.nextStub >>> 0;
    this.nextStub += 4;
    if (this.nextStub > 0x74000000) throw new Error('原生 stub 地址空间耗尽');
    this.stubs.set(addr, { name, fn });
    this.stubNames.set(name, addr);
    return addr;
  }

  isStub(addr) {
    // 分支指令每次都要问一次「目标是不是宿主桩」。桩地址集中在
    // [0x70000000, nextStub) 这段连续区间里，先做范围判断，
    // 真实代码的跳转目标全部落在区间外，可以省掉 Map 查找。
    const a = addr >>> 0;
    if (a < STUB_BASE || a >= this.nextStub) return false;
    return this.stubs.has(a);
  }

  advanceClock(cpu) {
    if (!cpu) return;
    const count = cpu.instructionCount || 0;
    const last = cpu._virtualCounted || 0;
    if (count > last) {
      this.virtualTimeNs += (count - last) * this.virtualNsPerInstruction;
      cpu._virtualCounted = count;
    } else if (cpu._virtualCounted === undefined) {
      cpu._virtualCounted = count;
    }
  }

  virtualNowNs(cpu) {
    if (cpu) this.advanceClock(cpu);
    return this.virtualTimeNs;
  }

  // 垂直同步：每帧渲染前调用，保证相邻两帧之间至少间隔一个刷新周期，
  // 帧率上限 60fps。没有它，GL 桩执行太快，GPU 基准会测出远超真机的帧率。
  beginGpuFrame() {
    if (this.gpuFrameStartNs !== null) {
      const target = this.gpuFrameStartNs + this.gpuFrameIntervalNs;
      if (this.virtualTimeNs < target) this.virtualTimeNs = target;
    }
    this.gpuFrameStartNs = this.virtualTimeNs;
  }

  endGpuFrame() {
    this.gpuFrameStartNs = null;
  }

  // VFS 读写按字节计入虚拟耗时（内部存储与 SD 卡速率不同）。
  chargeFileIo(path, bytes) {
    if (!bytes || bytes <= 0) return;
    const text = String(path || '');
    const external = text.startsWith('/sdcard') || text.startsWith('/storage/')
      || text.startsWith('/mnt/sdcard') || text.startsWith('/external_sd');
    const rate = external ? this.ioNsPerByte.sdcard : this.ioNsPerByte.internal;
    this.virtualTimeNs += bytes * rate;
  }

  virtualTimeval(cpu) {
    const ns = this.virtualNowNs(cpu);
    return {
      sec: (this.virtualEpochSec + Math.floor(ns / 1e9)) >>> 0,
      usec: Math.floor((ns % 1e9) / 1000) >>> 0,
    };
  }

  invokeStub(addr, cpu) {
    this.advanceClock(cpu);
    const stub = this.stubs.get(addr >>> 0);
    if (!stub) return;
    try {
      const result = stub.fn(cpu);
      if (result instanceof FloatResult) {
        // 浮点返回值按目标 ABI 放进 d0 / xmm0 / r0-r1。
        cpu.setFpReturn(result.bits, result.size);
      } else if (typeof cpu.setReturnValue === 'function') {
        cpu.setReturnValue(result);
      } else if (typeof result === 'bigint') {
        const u = BigInt.asUintN(64, result);
        cpu.r[0] = Number(u & 0xffffffffn);
        cpu.r[1] = Number((u >> 32n) & 0xffffffffn);
      } else if (typeof result === 'number') {
        cpu.r[0] = result >>> 0;
      } else if (result && typeof result === 'object') {
        if (result.r0 !== undefined) cpu.r[0] = result.r0 >>> 0;
        if (result.r1 !== undefined) cpu.r[1] = result.r1 >>> 0;
      }
    } catch (error) {
      if (error instanceof NativeAbortError) {
        this.logToVm('warn', `[native] ${error.message}`);
        cpu.halted = true;
        cpu.pc = cpu.returnAddress;
        return;
      }
      throw error;
    }
  }

  resolveSymbol(name) {
    if (this.symbolCache.has(name)) return this.symbolCache.get(name);
    let addr = 0;
    if (this.hostData.has(name)) {
      addr = this.hostData.get(name);
    } else if (this.hostSymbols.has(name)) {
      const entry = this.hostSymbols.get(name);
      if (!entry.addr) entry.addr = this.registerStub(`sym:${name}`, entry.fn);
      addr = entry.addr;
    } else if (name.startsWith('gl') || name.startsWith('egl')) {
      this.installGlesSymbols();
      if (this.hostSymbols.has(name)) {
        const entry = this.hostSymbols.get(name);
        if (!entry.addr) entry.addr = this.registerStub(`sym:${name}`, entry.fn);
        addr = entry.addr;
      } else {
        addr = this.registerDefaultSymbol(name);
      }
    } else {
      addr = this.registerDefaultSymbol(name);
    }
    this.symbolCache.set(name, addr);
    return addr;
  }

  registerDefaultSymbol(name) {
    if (!this.warnedSymbols.has(name)) {
      this.warnedSymbols.add(name);
      this.logToVm('debug', `[native] 未实现的导入符号 ${name}，使用空桩`);
    }
    return this.registerStub(`import:${name}`, () => 0);
  }

  getApkBytes(path) {
    if (!this.apk) return null;
    try {
      if (this.apk.zipEntry) return this.apk.zipEntry(path);
    } catch { /* ignore */ }
    const zip = this.apk.rawZip || this.apk.zip;
    if (zip?.file) {
      const f = zip.file(path);
      if (f && f._data?.content) return f._data.content;
    }
    return null;
  }

  findLibraryBytes(libFileName) {
    for (const abi of this.supportedAbis) {
      const candidates = [`lib/${abi}/${libFileName}`, `${abi}/${libFileName}`];
      for (const path of candidates) {
        const bytes = this.getApkBytes(path);
        if (bytes && bytes.length) return { path, abi, bytes };
      }
    }
    return null;
  }

  loadLibrary(nameOrPath) {
    let name = String(nameOrPath ?? '');
    if (!name) return false;
    let libName = name;
    if (!/\.so(\.\d+)*$/.test(libName)) libName = `lib${libName}.so`;
    if (this.libs.has(libName)) return true;
    let found = null;
    if (name.includes('/')) {
      const bytes = this.getApkBytes(name.replace(/^\/+/, ''));
      if (bytes) found = { path: name, abi: null, bytes };
    }
    if (!found) found = this.findLibraryBytes(libName);
    if (!found) {
      this.logToVm('warn', `[native] 找不到原生库 ${libName}`);
      return false;
    }
    const elf = new LoadedElf(this.memory, found.bytes, {
      base: this.nextBase,
      name: libName,
      resolveSymbol: (sym) => this.resolveSymbol(sym),
    });
    this.nextBase += 0x01000000;
    // 检查架构支持
    if (!SUPPORTED_MACHINES.has(elf.machine)) {
      this.logToVm('warn', `[native] 暂不支持的原生库架构 machine=${elf.machine}，库 ${libName} 将无法执行`);
    }
    this.libs.set(libName, elf);
    this.libList.push(elf);
    this.logToVm('info', `[native] 已加载 ${found.path} @0x${elf.base.toString(16)} (imports=${elf.imports.size}, exports=${elf.exports.size})`);
    try {
      if (elf.initFunction) this.callFunction(elf.initFunction, []);
      for (const initFn of elf.initArray || []) {
        if (initFn) this.callFunction(initFn, []);
      }
      const onLoad = elf.exports.get('JNI_OnLoad');
      if (onLoad) {
        const result = this.callFunction(onLoad, [
          { size: 1, value: this.vmStructAddr >>> 0 },
          { size: 1, value: 0 },
        ]);
        this.logToVm('info', `[native] JNI_OnLoad 返回 0x${(result.r0 >>> 0).toString(16)}`);
      }
    } catch (error) {
      this.logToVm('error', `[native] 加载初始化 ${libName} 失败: ${error.message}`);
      throw error;
    }
    return true;
  }

  registerNativeMethod(classDesc, name, sig, fnPtr) {
    this.registeredNatives.set(`${classDesc}|${name}|${sig}`, fnPtr >>> 0);
  }

  findRegisteredNative(classDesc, name, sig) {
    const key = `${classDesc}|${name}|${sig}`;
    let fnPtr = this.registeredNatives.get(key);
    if (fnPtr !== undefined) return fnPtr;
    // 尝试按已加载库的 Java_* 导出符号解析
    const mangled = 'Java_' + classDesc.slice(1, -1).replace(/\//g, '_') + '_' + name;
    for (const elf of this.libList) {
      const direct = elf.exports.get(mangled);
      if (direct !== undefined) return direct;
      const withSig = `${mangled}__${sig.replace(/[^A-Za-z0-9]/g, '_')}`;
      const bySig = elf.exports.get(withSig);
      if (bySig !== undefined) return bySig;
    }
    return undefined;
  }

  // ---- 调用原生函数 ----
  /**
   * 按目标 ABI 打包参数。
   *
   * - ARM32（AAPCS 软浮点）：r0..r3 + 栈；64 位参数占偶数寄存器对。
   * - AArch64（AAPCS64）：x0..x7 + 栈（8 字节槽）；64 位参数独占一个寄存器。
   * - x86-64（SysV）：rdi/rsi/rdx/rcx/r8/r9 + 栈（8 字节槽）。
   * - x86（cdecl）：参数全部走栈（4 字节槽）。
   */
  packArgs(machine, argSpecs) {
    if (machine === MACHINE.AARCH64) return this.packArgsArm64(argSpecs);
    if (machine === MACHINE.X86_64) return this.packArgsX86_64(argSpecs);
    if (machine === MACHINE.I386) return this.packArgsX86_32(argSpecs);
    return this.packArgsArm32(argSpecs);
  }

  packArgsArm32(argSpecs) {
    const regs = [0, 0, 0, 0];
    const stack = [];
    const fpRegs = [];
    let regIndex = 0;
    let stackMode = false;
    for (const arg of argSpecs) {
      const size = arg.size === 2 ? 2 : 1;
      if (size === 2) {
        let aligned = regIndex;
        if (aligned & 1) aligned += 1;
        if (!stackMode && aligned + 2 <= 4) {
          if (aligned !== regIndex) regIndex = aligned;
          regs[regIndex] = arg.lo >>> 0;
          regs[regIndex + 1] = (arg.hi ?? 0) >>> 0;
          regIndex += 2;
          continue;
        }
        stackMode = true;
        if (stack.length & 1) stack.push(0);
        stack.push(arg.lo >>> 0, (arg.hi ?? 0) >>> 0);
      } else {
        if (!stackMode && regIndex < 4) {
          regs[regIndex] = arg.value >>> 0;
          regIndex += 1;
        } else {
          stackMode = true;
          stack.push(arg.value >>> 0);
        }
      }
    }
    return { regs, fpRegs, stackWords: stack };
  }

  packArgsArm64(argSpecs) {
    const regs = new Array(8).fill(0n);
    const fpRegs = [];
    const stackWords = [];
    let regIndex = 0;
    for (const arg of argSpecs) {
      const size = arg.size === 2 ? 2 : 1;
      const value = size === 2
        ? (BigInt((arg.hi ?? 0) >>> 0) << 32n) | BigInt(arg.lo >>> 0)
        : BigInt(arg.value >>> 0);
      if (arg.fp) {
        // AAPCS64：浮点参数走 v0..v7，不占用通用参数寄存器。
        if (fpRegs.length < 8) fpRegs.push({ bits: value, size: size === 2 ? 8 : 4 });
        else stackWords.push(Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn));
        continue;
      }
      if (regIndex < 8) {
        regs[regIndex] = value;
        regIndex += 1;
        continue;
      }
      stackWords.push(Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn));
    }
    return { regs, fpRegs, stackWords };
  }

  packArgsX86_64(argSpecs) {
    const regs = new Array(6).fill(0n);
    const fpRegs = [];
    const stackWords = [];
    let regIndex = 0;
    for (const arg of argSpecs) {
      const size = arg.size === 2 ? 2 : 1;
      const value = size === 2
        ? (BigInt((arg.hi ?? 0) >>> 0) << 32n) | BigInt(arg.lo >>> 0)
        : BigInt(arg.value >>> 0);
      if (arg.fp) {
        // SysV：浮点参数走 xmm0..xmm7，不占用通用参数寄存器。
        if (fpRegs.length < 8) fpRegs.push({ bits: value, size: size === 2 ? 8 : 4 });
        else stackWords.push(Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn));
        continue;
      }
      if (regIndex < 6) {
        regs[regIndex] = value;
        regIndex += 1;
        continue;
      }
      stackWords.push(Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn));
    }
    return { regs, fpRegs, stackWords };
  }

  packArgsX86_32(argSpecs) {
    const stackWords = [];
    for (const arg of argSpecs) {
      const size = arg.size === 2 ? 2 : 1;
      if (size === 2) {
        // cdecl：双精度参数在栈上占 8 字节。
        if (stackWords.length & 1) stackWords.push(0);
        stackWords.push(arg.lo >>> 0, (arg.hi ?? 0) >>> 0);
      } else {
        stackWords.push(arg.value >>> 0);
      }
    }
    return { regs: [], fpRegs: [], stackWords };
  }

  /** 创建指定架构的解释器实例。 */
  createCpu(machine, memory, options) {
    if (machine === MACHINE.AARCH64) return new Arm64Cpu(memory, this, options);
    if (machine === MACHINE.X86_64) return new X86Cpu(memory, this, { ...options, bits: 64 });
    if (machine === MACHINE.I386) return new X86Cpu(memory, this, { ...options, bits: 32 });
    return new ArmCpu(memory, this, options);
  }

  callFunction(fnAddr, argSpecs = [], returnType = null) {
    const address = fnAddr >>> 0;
    if (!address) return { r0: 0, r1: 0 };
    const machine = this.inferMachineForAddress(address);
    if (machine !== MACHINE.ARM && machine !== MACHINE.AARCH64
      && machine !== MACHINE.X86_64 && machine !== MACHINE.I386) {
      throw new Error(`暂不支持的原生架构 machine=${machine}（地址 0x${address.toString(16)}）`);
    }
    return this.callNative(machine, address, argSpecs, returnType);
  }

  inferMachineForAddress(addr) {
    for (const elf of this.libList) {
      if (addr >= elf.base && addr < elf.endAddress + 0x1000) return elf.machine;
    }
    return MACHINE.ARM;
  }

  /**
   * 在指定架构的解释器上调用一个原生函数。
   *
   * 栈布局按各 ABI 约定摆放：x86 系列的返回地址占栈顶一个槽，
   * 栈参数紧随其后；ARM/AArch64 直接把栈参数放在栈顶。
   */
  callNative(machine, fnAddr, argSpecs, returnType = null) {
    const packed = this.packArgs(machine, argSpecs);
    const regs = packed.regs;
    const stackWords = packed.stackWords.slice();
    // AAPCS 要求栈参数区 8 字节对齐，ARM32 补齐到偶数个 32 位字。
    if (machine === MACHINE.ARM && (stackWords.length & 1)) stackWords.push(0);
    const depth = this.callDepth++;
    const spBase = (STACK_TOP - depth * STACK_STRIDE) >>> 0;
    const stackBytes = stackWords.length * 4;
    // x86 的 call 指令会把返回地址压栈，函数入口处 [rsp] 即返回地址。
    const retSlotWords = machine === MACHINE.X86_64 ? 2 : machine === MACHINE.I386 ? 1 : 0;
    let newSp = (spBase - stackBytes - retSlotWords * 4) >>> 0;
    if (machine === MACHINE.AARCH64) {
      newSp = (newSp & ~0xf) >>> 0; // AAPCS64 要求 16 字节对齐
    } else if (machine === MACHINE.X86_64) {
      newSp = (((newSp & ~0xf) - 8) >>> 0); // 入口处 rsp ≡ 8 (mod 16)
    }
    const argsBase = (newSp + retSlotWords * 4) >>> 0;
    for (let i = 0; i < stackWords.length; i += 1) {
      this.memory.writeU32((argsBase + i * 4) >>> 0, stackWords[i]);
    }
    if (retSlotWords) {
      // 写入返回哨兵：函数 ret 时弹回该地址，解释器据此结束本次调用。
      if (retSlotWords === 2) this.memory.writeU64(newSp, BigInt(X86_RETURN_SENTINEL));
      else this.memory.writeU32(newSp, X86_RETURN_SENTINEL);
    }
    const returnAddress = machine === MACHINE.AARCH64 ? ARM64_RETURN_SENTINEL
      : (machine === MACHINE.X86_64 || machine === MACHINE.I386) ? X86_RETURN_SENTINEL
        : ARM_RETURN_SENTINEL;
    const cpu = this.createCpu(machine, this.memory, {
      thumb: machine === MACHINE.ARM ? (fnAddr & 1) !== 0 : false,
      sp: newSp,
      returnAddress,
      threadId: depth,
      trace: this.trace,
      traceLimit: this.traceLimit,
      maxInstructions: this.maxInstructions,
      returnType,
    });
    if (machine === MACHINE.AARCH64) {
      for (let i = 0; i < regs.length && i < 8; i += 1) cpu.x[i] = regs[i];
      for (let i = 0; i < (packed.fpRegs || []).length; i += 1) {
        const fp = packed.fpRegs[i];
        cpu.setFpArg(i, fp.bits, fp.size);
      }
      cpu.x[30] = BigInt(ARM64_RETURN_SENTINEL);
      cpu.pc = fnAddr >>> 0;
    } else if (machine === MACHINE.X86_64 || machine === MACHINE.I386) {
      // SysV：rdi/rsi/rdx/rcx/r8/r9
      const order = [7, 6, 2, 1, 8, 9];
      for (let i = 0; i < regs.length; i += 1) cpu.r[order[i]] = regs[i];
      for (let i = 0; i < (packed.fpRegs || []).length; i += 1) {
        const fp = packed.fpRegs[i];
        cpu.setFpArg(i, fp.bits, fp.size);
      }
      cpu.pc = fnAddr >>> 0;
    } else {
      cpu.r[0] = regs[0];
      cpu.r[1] = regs[1];
      cpu.r[2] = regs[2];
      cpu.r[3] = regs[3];
      cpu.r[14] = ARM_RETURN_SENTINEL;
      cpu.pc = (fnAddr & ~1) >>> 0;
    }
    try {
      if (depth === 0) {
        const scheduler = new ProcessScheduler(this);
        this.scheduler = scheduler;
        try {
          return scheduler.run(cpu);
        } finally {
          this.scheduler = null;
        }
      }
      cpu.run();
    } finally {
      this.callDepth--;
    }
    return this.readCallResult(cpu);
  }

  /** 归一化调用结果：低 32 位 / 高 32 位。 */
  readCallResult(cpu) {
    if (typeof cpu.readReturnU64 === 'function') {
      const value = cpu.readReturnU64();
      return {
        r0: Number(value & 0xffffffffn),
        r1: Number((value >> 32n) & 0xffffffffn),
        cpu,
      };
    }
    return { r0: cpu.r[0] >>> 0, r1: cpu.r[1] >>> 0, cpu };
  }

  // ---- JNI 句柄 ----
  createHandle(kind, value) {
    const id = this.nextHandleId++;
    const handle = (this.handleBase + id * 4) >>> 0;
    this.handles.set(handle, { kind, value });
    return handle;
  }

  getHandle(handle) {
    return this.handles.get(handle >>> 0);
  }

  removeHandle(handle) {
    this.handles.delete(handle >>> 0);
  }

  toJniRef(value) {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'string') return this.createHandle('string', value);
    if (isJavaArray(value)) return this.createHandle('array', value);
    if (isJavaObject(value)) return this.createHandle('object', value);
    if (typeof value === 'object') {
      if (value.$nativeClass || value.constructor?.$descriptor) {
        return this.createHandle('object', value);
      }
    }
    return this.createHandle('primitive', value);
  }

  fromJniRef(handle) {
    const h = handle >>> 0;
    if (!h) return null;
    const entry = this.handles.get(h);
    if (!entry) return null;
    if (entry.kind === 'string') return entry.value;
    if (entry.kind === 'class') return entry.value;
    return entry.value;
  }

  arrayData(value) {
    if (!value) return null;
    if (isJavaArray(value)) return value.$data;
    if (Array.isArray(value)) return value;
    return null;
  }

  newPrimitiveArray(type, length) {
    const data = new Array(Math.max(0, length)).fill(0);
    const arr = new JavaArray(type, data, this.vm);
    return this.createHandle('array', arr);
  }

  toJniReturn(descriptor, value) {
    if (!descriptor || descriptor === 'V') return undefined;
    switch (descriptor[0]) {
      case 'Z': return value ? 1 : 0;
      case 'B': case 'C': case 'S': case 'I': return Number(value) | 0;
      case 'J': return BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(Number(value) || 0));
      case 'F': return f32Bits(Number(value) || 0);
      case 'D': return f64Bits(Number(value) || 0);
      default:
        return this.toJniRef(value);
    }
  }

  readFieldValue(vm, obj, fieldRef) {
    if (!obj || !fieldRef) return 0;
    const key = `${fieldRef.name}:${fieldRef.sig}`;
    if (obj.$fields && obj.$fields.has(key)) return obj.$fields.get(key);
    if (obj.$fields) {
      for (const [k, v] of obj.$fields) {
        if (k.endsWith(`:${fieldRef.name}:${fieldRef.sig}`) || k.endsWith(`${fieldRef.name}:${fieldRef.sig}`)) return v;
      }
    }
    if (fieldRef.name in obj) return obj[fieldRef.name];
    void vm;
    return 0;
  }

  writeFieldValue(vm, obj, fieldRef, value) {
    if (!obj || !fieldRef) return;
    const key = `${fieldRef.name}:${fieldRef.sig}`;
    if (obj.$fields) obj.$fields.set(key, value);
    void vm;
  }

  // ---- 从 VM 调用原生方法 ----
  invokeNativeMethod(method, receiver, args, mode) {
    const classDesc = method.classDesc;
    const name = method.name;
    const sig = method.proto?.descriptor || '()V';
    let fnAddr = this.findRegisteredNative(classDesc, name, sig);
    if (fnAddr === undefined) {
      this.logToVm('warn', `[native] 未找到原生方法实现 ${classDesc}.${name}${sig}`);
      return defaultValueFor(method.proto?.returnType || 'V');
    }
    const proto = parseProtoDescriptor(sig);
    const argSpecs = [];
    // JNIEnv* 与 jobject/jclass
    argSpecs.push({ size: 1, value: this.envAddr });
    if ((method.accessFlags & 0x0008) !== 0 || mode === 'static') {
      const clsHandle = this.createHandle('class', { descriptor: classDesc });
      argSpecs.push({ size: 1, value: clsHandle });
    } else {
      argSpecs.push({ size: 1, value: this.toJniRef(receiver) });
    }
    const parameters = proto.parameters;
    for (let i = 0; i < parameters.length; i += 1) {
      const type = parameters[i];
      const value = args?.[i];
      if (type === 'J') {
        const big = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value) || 0)));
        argSpecs.push({ size: 2, lo: Number(big & 0xffffffffn), hi: Number((big >> 32n) & 0xffffffffn) });
      } else if (type === 'D') {
        const bits = f64Bits(Number(value) || 0);
        // fp 标记：浮点参数在 AArch64 / x86-64 走独立浮点参数寄存器。
        argSpecs.push({ size: 2, lo: Number(bits & 0xffffffffn), hi: Number((bits >> 32n) & 0xffffffffn), fp: true });
      } else if (type === 'F') {
        argSpecs.push({ size: 1, value: f32Bits(Number(value) || 0), fp: true });
      } else if (type === 'Z') {
        argSpecs.push({ size: 1, value: value ? 1 : 0 });
      } else if (type === 'B' || type === 'C' || type === 'S' || type === 'I') {
        argSpecs.push({ size: 1, value: Number(value) | 0 });
      } else {
        argSpecs.push({ size: 1, value: this.toJniRef(value) });
      }
    }
    let result;
    try {
      result = this.callFunction(fnAddr, argSpecs, proto.returnType);
    } catch (error) {
      this.logToVm('error', `[native] 执行 ${classDesc}.${name}${sig} 异常: ${error.message}`);
      throw error;
    }
    const returnType = proto.returnType;
    const r0 = result.r0 >>> 0;
    const r1 = result.r1 >>> 0;
    if (returnType === 'V') return undefined;
    if (returnType === 'D') {
      // AArch64 / x86-64 的双精度返回值在 d0 / xmm0。
      if (result.cpu?.readReturnF64Bits) return bitsToF64(result.cpu.readReturnF64Bits());
      return bitsToF64((BigInt(r1) << 32n) | BigInt(r0));
    }
    if (returnType === 'F') {
      if (result.cpu?.readReturnF32Bits) return readF32Bits(result.cpu.readReturnF32Bits());
      return readF32Bits(r0);
    }
    if (returnType === 'J') return BigInt.asIntN(64, (BigInt(r1) << 32n) | BigInt(r0));
    if (returnType === 'Z') return (r0 & 1) ? 1 : 0;
    if (returnType === 'B') return (r0 << 24) >> 24;
    if (returnType === 'S') return (r0 << 16) >> 16;
    if (returnType === 'C') return r0 & 0xffff;
    if (returnType === 'I') return r0 | 0;
    return this.fromJniRef(r0);
  }

  // ---- 虚拟文件系统与 fd ----
  setupVirtualFiles() {
    const enc = (s) => new TextEncoder().encode(s);
    this.vfs.set('/proc/cpuinfo', enc([
      'Processor\t: ARMv7 Processor rev 3 (v7l)',
      'processor\t: 0',
      'BogoMIPS\t: 52.00',
      'Features\t: swp half thumb fastmult vfp edsp neon vfpv3 tls vfpv4 idiva idivt',
      'CPU implementer\t: 0x41',
      'CPU architecture: 7',
      'CPU variant\t: 0x0',
      'CPU part\t: 0xc07',
      'CPU revision\t: 5',
      '',
      'processor\t: 1',
      'BogoMIPS\t: 52.00',
      '',
      'processor\t: 2',
      'BogoMIPS\t: 52.00',
      '',
      'processor\t: 3',
      'BogoMIPS\t: 52.00',
      '',
      'Hardware\t: Generic ARMV7 board',
    ].join('\n')));
    this.vfs.set('/proc/meminfo', enc([
      'MemTotal:        1966080 kB',
      'MemFree:          819200 kB',
      'Buffers:           20480 kB',
      'Cached:           409600 kB',
      'SwapTotal:        524288 kB',
      'SwapFree:         524288 kB',
    ].join('\n')));
    this.vfs.set('/proc/stat', enc('cpu  100 0 100 10000 0 0 0 0 0 0\n'));
    this.vfs.set('/proc/version', enc('Linux version 3.10.0 (android@localhost) #1 SMP PREEMPT\n'));
    const maxFreq = '1200000\n';
    const minFreq = '300000\n';
    for (let i = 0; i < 4; i += 1) {
      const base = `/sys/devices/system/cpu/cpu${i}/cpufreq`;
      this.vfs.set(`${base}/cpuinfo_max_freq`, enc(maxFreq));
      this.vfs.set(`${base}/cpuinfo_min_freq`, enc(minFreq));
      this.vfs.set(`${base}/scaling_cur_freq`, enc('800000\n'));
      this.vfs.set(`${base}/scaling_max_freq`, enc(maxFreq));
      this.vfs.set(`${base}/scaling_min_freq`, enc(minFreq));
      this.vfs.set(`${base}/scaling_available_frequencies`, enc('300000 600000 800000 1000000 1200000\n'));
      this.vfs.set(`${base}/scaling_governor`, enc('interactive\n'));
    }
    this.vfs.set('/sys/devices/system/cpu/online', enc('0-3\n'));
    this.vfs.set('/sys/devices/system/cpu/present', enc('0-3\n'));
    this.vfs.set('/sys/devices/system/cpu/possible', enc('0-3\n'));
  }

  fileLength(data) {
    if (!data) return 0;
    return data._logicalLength !== undefined ? data._logicalLength : data.length;
  }

  readVirtualFile(path) {
    if (this.vfs.has(path)) return this.vfs.get(path);
    if (path.startsWith('/proc/') || path.startsWith('/sys/')) {
      // 未知的 proc/sys 文件返回空文件，避免程序崩溃
      return new Uint8Array(0);
    }
    return null;
  }

  fileForPointer(ptr) {
    return this.fileObjects.get((ptr >>> 0));
  }

  fopen(path, mode) {
    const existing = this.readVirtualFile(path);
    const writeMode = /[wa+]/.test(mode);
    if (!existing && !writeMode) return 0;
    let data = new Uint8Array(0);
    if (existing && !mode.includes('w')) {
      const exLen = this.fileLength(existing);
      data = new Uint8Array(existing.subarray(0, exLen));
    }
    data._logicalLength = data.length;
    if (!this.vfs.has(path) || mode.includes('w') || mode.includes('a')) this.vfs.set(path, data);
    const ptr = this.memory.alloc(32, 8);
    const file = { path, pos: mode.includes('a') ? this.fileLength(this.vfs.get(path)) : 0, write: writeMode, ptr };
    this.fileObjects.set(ptr, file);
    return ptr;
  }

  writeFileData(file, bytes) {
    let data = this.vfs.get(file.path);
    if (!data) {
      data = new Uint8Array(0);
      data._logicalLength = 0;
      this.vfs.set(file.path, data);
    }
    const len = this.fileLength(data);
    const end = file.pos + bytes.length;
    if (end > data.length) {
      // 预留容量按倍数增长，避免反复扩容拷贝导致大文件写入退化为 O(n^2)
      const capacity = Math.max(end, data.length ? data.length * 2 : 4096);
      const next = new Uint8Array(capacity);
      next.set(data.subarray(0, len));
      next._logicalLength = len;
      data = next;
      this.vfs.set(file.path, data);
    }
    // 已分配的缓冲区原地写入，避免每次写都整文件复制
    data.set(bytes, file.pos);
    data._logicalLength = Math.max(len, end);
    file.pos = end;
    this.chargeFileIo(file.path, bytes.length);
  }

  closeFileObject(file) {
    if (file?.ptr) this.fileObjects.delete(file.ptr);
  }

  openFile(path, flags, mode) {
    void mode;
    const readable = (flags & 3) !== 1;
    const writable = (flags & 3) !== 0;
    const create = (flags & 0x40) !== 0;
    const truncate = (flags & 0x200) !== 0;
    const append = (flags & 0x400) !== 0;
    let data = this.readVirtualFile(path);
    if (!data && !create && !writable) return -1;
    if (truncate || !data) {
      if (!this.vfs.has(path) && !create) return -1;
      const empty = new Uint8Array(0);
      empty._logicalLength = 0;
      this.vfs.set(path, empty);
    }
    if (!this.vfs.has(path)) this.vfs.set(path, data || new Uint8Array(0));
    const fd = this.nextFd++;
    const file = { fd, path, pos: append ? this.fileLength(this.vfs.get(path)) : 0, readable, writable };
    this.fdTable.set(fd, file);
    return fd;
  }

  fdForNumber(fd) {
    return this.fdTable.get(fd);
  }

  readFd(fd, ptr, count, mem) {
    if (fd === 0) return 0;
    const file = this.fdTable.get(fd);
    if (!file) return -1;
    const data = this.vfs.get(file.path) || new Uint8Array(0);
    const avail = Math.max(0, this.fileLength(data) - file.pos);
    const take = Math.min(count, avail);
    if (take > 0) mem.writeBytes(ptr, data.subarray(file.pos, file.pos + take));
    file.pos += take;
    this.chargeFileIo(file.path, take);
    return take;
  }

  writeFd(fd, ptr, count, mem) {
    if (fd === 1 || fd === 2) {
      const bytes = mem.readBytes(ptr, Math.min(count, 4096));
      const text = new TextDecoder().decode(bytes).replace(/\n$/, '');
      if (text) this.logToVm('debug', `[native stdout] ${text}`);
      return count;
    }
    const file = this.fdTable.get(fd);
    if (!file) return -1;
    const bytes = mem.readBytes(ptr, count);
    this.writeFileData(file, bytes);
    return count;
  }

  closeFd(fd) {
    if (fd < 0) return -1;
    if (this.fdTable.has(fd)) {
      this.fdTable.delete(fd);
      return 0;
    }
    return fd <= 2 ? 0 : -1;
  }

  seekFd(fd, offset, whence) {
    const file = this.fdTable.get(fd);
    if (!file) return -1;
    const data = this.vfs.get(file.path) || new Uint8Array(0);
    if (whence === 0) file.pos = Math.max(0, offset);
    else if (whence === 1) file.pos = Math.max(0, file.pos + offset);
    else file.pos = Math.max(0, this.fileLength(data) + offset);
    return file.pos;
  }

  fstat(fd, buf, mem) {
    const file = this.fdTable.get(fd);
    if (!file) return -1;
    const data = this.vfs.get(file.path) || new Uint8Array(0);
    if (buf) {
      const size = this.fileLength(data);
      mem.fill(buf, 0, 96);
      // Android/Linux arm 32 位 struct stat 常用布局
      mem.writeU32(buf + 12, 0x81a4); // st_mode = 0100644
      mem.writeU32(buf + 16, 1); // st_nlink
      mem.writeU32(buf + 40, size & 0xffffffff);
      mem.writeU32(buf + 44, Math.floor(size / 0x100000000));
      mem.writeU32(buf + 48, 4096); // st_blksize
    }
    return 0;
  }
}

export function createNativeRuntime(vm, options = {}) {
  return new NativeRuntime(vm, options);
}

export function ensureNativeRuntime(vm, options = {}) {
  if (!vm.nativeRuntime) {
    // 宿主提供共享文件系统时（Java 侧同一个 VIRTUAL_FS），原生 .so 读写的就是
    // 应用自己写下的文件；没提供则退化成运行时私有的内存文件表。
    vm.nativeRuntime = new NativeRuntime(vm, { apk: vm.apk, vfs: vm.virtualFileSystem, ...options });
  }
  return vm.nativeRuntime;
}
