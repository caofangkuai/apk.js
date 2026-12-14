/**
 * 原生 .so 运行时：加载 ELF、解析符号到宿主 stub、建立 JNI 环境、
 * 在 ARM/Thumb 解释器上执行 JNI 原生方法。
 */
import { NativeMemory } from './memory.js';
import { LoadedElf, MACHINE } from './elf.js';
import { ArmCpu, ARM_RETURN_SENTINEL } from './arm.js';
import { installStandardSymbols, NativeAbortError, readF32Bits, f32Bits, f64Bits, bitsToF64 } from './libc.js';
import { createJniEnv } from './jni.js';
import { isJavaArray, isJavaObject, JavaArray, defaultValueFor } from '../runtime/values.js';
import { parseProtoDescriptor } from '../runtime/xposed.js';

const SUPPORTED_ABIS = ['armeabi-v7a', 'armeabi', 'arm64-v8a', 'x86', 'x86_64'];
const STACK_TOP = 0x7ff00000;
const STACK_STRIDE = 0x20000;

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
    this.vfs = new Map();
    this.interned = new Map();
    this.warnedMissingJni = new Set();
    this.warnedSymbols = new Set();
    this.callDepth = 0;
    this.maxInstructions = options.maxInstructions || 250_000_000;
    this.rngState = 0x123456789abcn;
    this.logger = options.logger || null;
    this.trace = options.trace || null;
    this.traceLimit = options.traceLimit || 200;
    this.nativeLogs = [];
    this.jniOptions = options.jni || null;
    this.initialized = false;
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

  installGlesSymbols() {
    const glFunctions = [
      'glDrawElements', 'glTexCoordPointer', 'glHint', 'glFogfv', 'glFogf', 'glTexImage2D',
      'glGenTextures', 'glDrawTexiOES', 'glTexParameteriv', 'glClearDepthf', 'glRotatef',
      'glTexParameterx', 'glEnableClientState', 'glDrawArrays', 'glMultMatrixf',
      'glTexParameterf', 'glDisable', 'glMatrixMode', 'glViewport', 'glLightfv',
      'glLoadIdentity', 'glPopMatrix', 'glVertexPointer', 'glClearColor', 'glTexEnvf',
      'glPushMatrix', 'glBindTexture', 'glEnable', 'glClear', 'glDisableClientState',
      'glColorPointer', 'glShadeModel', 'glScalef', 'glNormalPointer', 'glColor4f',
      'glBlendFunc', 'glFrustumf', 'glTranslatef', 'glDepthFunc', 'glTexParameteri',
      'glPixelStorei', 'glReadPixels', 'glFinish', 'glFlush', 'glGetError', 'glGetIntegerv',
      'glGetString', 'glDeleteTextures', 'glDepthMask', 'glAlphaFunc', 'glCullFace',
      'glFrontFace', 'glLineWidth', 'glPointSize', 'glPolygonOffset', 'glStencilFunc',
      'glStencilOp', 'glStencilMask', 'glMaterialfv', 'glMaterialf', 'glLightModelfv',
      'glLightModelx', 'glNormal3f', 'glColor4ub', 'glTexEnvx', 'glTexParameterx',
      'glClearStencil', 'glDepthRangef', 'glClipPlanef', 'glOrthof', 'glMultMatrixx',
      'glRotatex', 'glScalex', 'glTranslatex', 'glVertexPointer', 'glTexCoordPointer',
      'glColorPointer', 'glNormalPointer', 'glCompressedTexImage2D', 'glCopyTexImage2D',
      'glGenerateMipmap',
    ];
    const unique = [...new Set(glFunctions)];
    for (const name of unique) {
      if (this.hostSymbols.has(name)) continue;
      this.defineFunctionSymbol(name, (cpu) => {
        if (name === 'glGenTextures') {
          // glGenTextures(GLsizei n, GLuint* textures)
          const count = cpu.r[0] | 0;
          const ptr = cpu.r[1] >>> 0;
          for (let i = 0; i < Math.min(count, 64); i += 1) {
            this.glTextureCounter = (this.glTextureCounter || 0) + 1;
            if (ptr) this.memory.writeU32(ptr + i * 4, this.glTextureCounter);
          }
          return undefined;
        }
        if (name === 'glGetError') return 0;
        if (name === 'glGetIntegerv') return undefined;
        return undefined;
      });
    }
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
    return this.stubs.has(addr >>> 0);
  }

  invokeStub(addr, cpu) {
    const stub = this.stubs.get(addr >>> 0);
    if (!stub) return;
    try {
      const result = stub.fn(cpu);
      if (typeof result === 'bigint') {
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
    if (elf.machine !== MACHINE.ARM) {
      this.logToVm('warn', `[native] 当前仅完整支持 ARM32 解释器，库 ${libName} 架构 machine=${elf.machine}`);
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
  packArgs(argSpecs) {
    const regs = [0, 0, 0, 0];
    const stack = [];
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
    return { regs, stack };
  }

  callFunction(fnAddr, argSpecs = []) {
    const address = fnAddr >>> 0;
    if (!address) return { r0: 0, r1: 0 };
    const machine = this.inferMachineForAddress(address);
    if (machine === MACHINE.ARM) return this.callArm32(address, argSpecs);
    // 其它架构留给后续扩展；目前抛出清晰错误
    throw new Error(`暂不支持的原生架构 machine=${machine}（地址 0x${address.toString(16)}）`);
  }

  inferMachineForAddress(addr) {
    for (const elf of this.libList) {
      if (addr >= elf.base && addr < elf.endAddress + 0x1000) return elf.machine;
    }
    return MACHINE.ARM;
  }

  callArm32(fnAddr, argSpecs) {
    const { regs, stack } = this.packArgs(argSpecs);
    const alignedStackWords = (stack.length + 1) & ~1 ? (stack.length + (stack.length & 1)) : 0;
    const stackWords = stack.slice();
    if (stackWords.length & 1) stackWords.push(0);
    const depth = this.callDepth++;
    const sp = (STACK_TOP - depth * STACK_STRIDE) >>> 0;
    const newSp = (sp - stackWords.length * 4) >>> 0;
    for (let i = 0; i < stackWords.length; i += 1) {
      this.memory.writeU32((newSp + i * 4) >>> 0, stackWords[i]);
    }
    const cpu = new ArmCpu(this.memory, this, {
      thumb: (fnAddr & 1) !== 0,
      sp: newSp,
      returnAddress: ARM_RETURN_SENTINEL,
      threadId: depth,
      trace: this.trace,
      traceLimit: this.traceLimit,
      maxInstructions: this.maxInstructions,
    });
    cpu.r[0] = regs[0];
    cpu.r[1] = regs[1];
    cpu.r[2] = regs[2];
    cpu.r[3] = regs[3];
    cpu.r[14] = ARM_RETURN_SENTINEL;
    cpu.pc = (fnAddr & ~1) >>> 0;
    void alignedStackWords;
    try {
      cpu.run();
    } finally {
      this.callDepth--;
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
        argSpecs.push({ size: 2, lo: Number(bits & 0xffffffffn), hi: Number((bits >> 32n) & 0xffffffffn) });
      } else if (type === 'F') {
        argSpecs.push({ size: 1, value: f32Bits(Number(value) || 0) });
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
      result = this.callFunction(fnAddr, argSpecs);
    } catch (error) {
      this.logToVm('error', `[native] 执行 ${classDesc}.${name}${sig} 异常: ${error.message}`);
      throw error;
    }
    const returnType = proto.returnType;
    const r0 = result.r0 >>> 0;
    const r1 = result.r1 >>> 0;
    if (returnType === 'V') return undefined;
    if (returnType === 'D') {
      return bitsToF64((BigInt(r1) << 32n) | BigInt(r0));
    }
    if (returnType === 'F') return readF32Bits(r0);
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
    let data = existing ? new Uint8Array(existing) : new Uint8Array(0);
    if (mode.includes('w')) data = new Uint8Array(0);
    if (mode.includes('a')) data = new Uint8Array(existing || new Uint8Array(0));
    if (!this.vfs.has(path)) this.vfs.set(path, data);
    const ptr = this.memory.alloc(32, 8);
    const file = { path, pos: mode.includes('a') ? data.length : 0, write: writeMode, ptr };
    this.fileObjects.set(ptr, file);
    return ptr;
  }

  writeFileData(file, bytes) {
    let data = this.vfs.get(file.path);
    if (!data) { data = new Uint8Array(0); this.vfs.set(file.path, data); }
    const end = file.pos + bytes.length;
    if (end > data.length) {
      const next = new Uint8Array(Math.max(end, data.length * 2));
      next.set(data);
      data = next;
    } else {
      data = new Uint8Array(data);
    }
    data.set(bytes, file.pos);
    this.vfs.set(file.path, data);
    file.pos = end;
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
      this.vfs.set(path, new Uint8Array(0));
    }
    if (!this.vfs.has(path)) this.vfs.set(path, data || new Uint8Array(0));
    const fd = this.nextFd++;
    const file = { fd, path, pos: append ? (this.vfs.get(path)?.length || 0) : 0, readable, writable };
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
    const avail = Math.max(0, data.length - file.pos);
    const take = Math.min(count, avail);
    if (take > 0) mem.writeBytes(ptr, data.subarray(file.pos, file.pos + take));
    file.pos += take;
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
    else file.pos = Math.max(0, data.length + offset);
    return file.pos;
  }

  fstat(fd, buf, mem) {
    const file = this.fdTable.get(fd);
    if (!file) return -1;
    const data = this.vfs.get(file.path) || new Uint8Array(0);
    if (buf) {
      mem.fill(buf, 0, 96);
      // Android/Linux arm 32 位 struct stat 常用布局
      mem.writeU32(buf + 12, 0x81a4); // st_mode = 0100644
      mem.writeU32(buf + 16, 1); // st_nlink
      mem.writeU32(buf + 40, data.length & 0xffffffff);
      mem.writeU32(buf + 44, Math.floor(data.length / 0x100000000));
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
    vm.nativeRuntime = new NativeRuntime(vm, { apk: vm.apk, ...options });
  }
  return vm.nativeRuntime;
}
