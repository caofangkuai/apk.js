/**
 * 原生运行时的标准库符号：libc / libm / libstdc++ / liblog / libGLESv1_CM。
 *
 * 所有实现都以「宿主 stub」形式工作：通过 CPU 寄存器与原生内存读写参数，
 * 把结果写回 r0/r1。64 位软浮点返回值用 BigInt 返回（runtime 拆成 r0/r1）。
 */

const scratch = new ArrayBuffer(8);
const scratchView = new DataView(scratch);

export function readF32Bits(bits) {
  scratchView.setUint32(0, bits >>> 0, true);
  return scratchView.getFloat32(0, true);
}

export function f32Bits(value) {
  scratchView.setFloat32(0, Number(value), true);
  return scratchView.getUint32(0, true);
}

export function f64Bits(value) {
  scratchView.setFloat64(0, Number(value), true);
  const lo = BigInt(scratchView.getUint32(0, true));
  const hi = BigInt(scratchView.getUint32(4, true));
  return (hi << 32n) | lo;
}

export function bitsToF64(bits) {
  scratchView.setUint32(0, Number(bits & 0xffffffffn), true);
  scratchView.setUint32(4, Number((bits >> 32n) & 0xffffffffn), true);
  return scratchView.getFloat64(0, true);
}

export function argAt(cpu, index) {
  if (index < 4) return cpu.r[index] >>> 0;
  return cpu.readU32((cpu.r[13] + (index - 4) * 4) >>> 0) >>> 0;
}

function toU64Arg(cpu, index) {
  // 64 位参数按偶数寄存器对齐（软浮点 AAPCS）
  let reg = index;
  if (reg & 1) reg += 1;
  const lo = argAt(cpu, reg);
  const hi = argAt(cpu, reg + 1);
  return (BigInt(hi) << 32n) | BigInt(lo >>> 0);
}

function readCString(cpu, ptr) {
  if (!ptr) return '';
  return cpu.memory.readCString(ptr);
}

function retF64(value) {
  return f64Bits(value);
}

export function installStandardSymbols(runtime) {
  const mem = runtime.memory;
  const log = (msg) => runtime.logToVm('info', msg);

  const def = (name, fn) => runtime.defineFunctionSymbol(name, fn);

  // ---- 内存分配 ----
  def('malloc', (cpu) => mem.alloc(argAt(cpu, 0) >>> 0, 8));
  def('calloc', (cpu) => {
    const n = argAt(cpu, 0) >>> 0;
    const size = argAt(cpu, 1) >>> 0;
    const total = n * size;
    const addr = mem.alloc(total, 8);
    mem.fill(addr, 0, total);
    return addr;
  });
  def('valloc', (cpu) => mem.alloc(argAt(cpu, 0) >>> 0, 4096));
  def('free', (cpu) => {
    mem.free(argAt(cpu, 0) >>> 0);
    return undefined;
  });
  def('realloc', (cpu) => mem.realloc(argAt(cpu, 0) >>> 0, argAt(cpu, 1) >>> 0));
  def('_Znwj', (cpu) => mem.alloc(argAt(cpu, 0) >>> 0, 8));
  def('_Znaj', (cpu) => mem.alloc(argAt(cpu, 0) >>> 0, 8));
  def('_ZdlPv', (cpu) => { mem.free(argAt(cpu, 0) >>> 0); return undefined; });
  def('_ZdaPv', (cpu) => { mem.free(argAt(cpu, 0) >>> 0); return undefined; });

  // ---- 字符串/内存操作 ----
  def('memcpy', (cpu) => {
    const dst = argAt(cpu, 0);
    const src = argAt(cpu, 1);
    const n = argAt(cpu, 2);
    mem.copy(dst, src, n);
    return dst;
  });
  def('memmove', (cpu) => {
    const dst = argAt(cpu, 0);
    const src = argAt(cpu, 1);
    const n = argAt(cpu, 2);
    mem.copy(dst, src, n);
    return dst;
  });
  def('bcopy', (cpu) => {
    const src = argAt(cpu, 0);
    const dst = argAt(cpu, 1);
    const n = argAt(cpu, 2);
    mem.copy(dst, src, n);
    return undefined;
  });
  def('memset', (cpu) => {
    const dst = argAt(cpu, 0);
    const value = argAt(cpu, 1) & 0xff;
    const n = argAt(cpu, 2);
    mem.fill(dst, value, n);
    return dst;
  });
  def('strlen', (cpu) => {
    const ptr = argAt(cpu, 0);
    let len = 0;
    while (ptr && mem.readU8(ptr + len) !== 0) len++;
    return len;
  });
  def('strcpy', (cpu) => {
    const dst = argAt(cpu, 0);
    const src = argAt(cpu, 1);
    const str = mem.readCString(src);
    mem.writeCString(dst, str);
    return dst;
  });
  def('strncpy', (cpu) => {
    const dst = argAt(cpu, 0);
    const src = argAt(cpu, 1);
    const n = argAt(cpu, 2);
    for (let i = 0; i < n; i += 1) {
      const b = mem.readU8(src + i);
      mem.writeU8(dst + i, b);
      if (!b) break;
    }
    return dst;
  });
  def('strcmp', (cpu) => {
    const a = mem.readCString(argAt(cpu, 0));
    const b = mem.readCString(argAt(cpu, 1));
    return a < b ? -1 : (a > b ? 1 : 0);
  });
  def('strncmp', (cpu) => {
    const pa = argAt(cpu, 0);
    const pb = argAt(cpu, 1);
    const n = argAt(cpu, 2) >>> 0;
    for (let i = 0; i < n; i += 1) {
      const ca = mem.readU8(pa + i);
      const cb = mem.readU8(pb + i);
      if (ca !== cb) return ca < cb ? -1 : 1;
      if (!ca) return 0;
    }
    return 0;
  });
  def('strcasecmp', (cpu) => {
    const a = mem.readCString(argAt(cpu, 0)).toLowerCase();
    const b = mem.readCString(argAt(cpu, 1)).toLowerCase();
    return a < b ? -1 : (a > b ? 1 : 0);
  });
  def('strncasecmp', (cpu) => {
    const a = mem.readCString(argAt(cpu, 0)).toLowerCase().slice(0, argAt(cpu, 2));
    const b = mem.readCString(argAt(cpu, 1)).toLowerCase().slice(0, argAt(cpu, 2));
    return a < b ? -1 : (a > b ? 1 : 0);
  });
  def('strrchr', (cpu) => {
    const ptr = argAt(cpu, 0);
    const ch = argAt(cpu, 1) & 0xff;
    const str = mem.readCString(ptr);
    let idx = -1;
    for (let i = 0; i < str.length; i += 1) if ((str.charCodeAt(i) & 0xff) === ch) idx = i;
    if (ch === 0) idx = str.length;
    return idx < 0 ? 0 : (ptr + idx) >>> 0;
  });
  def('strchr', (cpu) => {
    const ptr = argAt(cpu, 0);
    const ch = argAt(cpu, 1) & 0xff;
    const str = mem.readCString(ptr);
    for (let i = 0; i <= str.length; i += 1) {
      const c = i < str.length ? (str.charCodeAt(i) & 0xff) : 0;
      if (c === ch) return (ptr + i) >>> 0;
    }
    return 0;
  });
  def('strdup', (cpu) => mem.cstrAlloc(mem.readCString(argAt(cpu, 0))));
  def('strerror', (cpu) => {
    const num = argAt(cpu, 0) | 0;
    const messages = {
      0: 'Success', 1: 'Operation not permitted', 2: 'No such file or directory',
      12: 'Out of memory', 13: 'Permission denied', 22: 'Invalid argument', 38: 'Function not implemented',
    };
    return mem.cstrAlloc(messages[num] || `Unknown error ${num}`);
  });
  def('strtod', (cpu) => {
    const ptr = argAt(cpu, 0);
    const str = mem.readCString(ptr);
    const match = /^[\s]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0[xX][0-9a-fA-F]+|inf|nan)/i.exec(str);
    let value = 0;
    let consumed = 0;
    if (match) {
      consumed = match[0].length;
      const text = match[1].toLowerCase();
      if (text.startsWith('0x')) value = parseInt(text, 16);
      else if (text === 'inf' || text === '+inf') value = Infinity;
      else if (text === '-inf') value = -Infinity;
      else if (text === 'nan' || text === '+nan' || text === '-nan') value = NaN;
      else value = Number(text);
    }
    const endPtrArg = argAt(cpu, 1);
    if (endPtrArg) mem.writeU32(endPtrArg, (ptr + consumed) >>> 0);
    return retF64(value);
  });

  // ---- printf / scanf 家族 ----
  const formatString = (cpu, fmtPtr, startArg) => {
    const fmt = mem.readCString(fmtPtr);
    let out = '';
    let argIndex = startArg;
    for (let i = 0; i < fmt.length; i += 1) {
      const ch = fmt[i];
      if (ch !== '%') {
        out += ch;
        continue;
      }
      i += 1;
      if (i >= fmt.length) break;
      if (fmt[i] === '%') { out += '%'; continue; }
      let spec = '%';
      while (i < fmt.length && /[-+ #0-9.*]/.test(fmt[i])) { spec += fmt[i]; i += 1; }
      const conv = fmt[i];
      if (conv === 'l' && (fmt[i + 1] === 'l' || fmt[i + 1] === 'd' || fmt[i + 1] === 'u' || fmt[i + 1] === 'x' || fmt[i + 1] === 'f')) {
        i += 1;
        // 简化：lld 占 2 个寄存器/栈槽
      }
      let value;
      if (conv === 's') {
        value = readCString(cpu, argAt(cpu, argIndex));
        argIndex += 1;
      } else if (conv === 'c') {
        value = String.fromCharCode(argAt(cpu, argIndex) & 0xff);
        argIndex += 1;
      } else if (conv === 'f' || conv === 'F' || conv === 'g' || conv === 'G' || conv === 'e' || conv === 'E') {
        // 双精度参数对齐到偶数槽
        if ((argIndex & 1) !== 0) argIndex += 1;
        const bits = toU64Arg(cpu, argIndex);
        argIndex += 2;
        value = bitsToF64(bits);
      } else {
        // 整数/指针；忽略长度修饰
        let raw = argAt(cpu, argIndex);
        if (conv === 'd' || conv === 'i') {
          value = raw | 0;
        } else if (conv === 'u') {
          value = raw >>> 0;
        } else if (conv === 'x' || conv === 'X') {
          value = (raw >>> 0).toString(16);
        } else if (conv === 'p') {
          value = '0x' + (raw >>> 0).toString(16);
        } else if (conv === 'o') {
          value = (raw >>> 0).toString(8);
        } else {
          value = raw | 0;
        }
        argIndex += 1;
      }
      const widthMatch = /%0?(\d+)/.exec(spec);
      if (widthMatch && conv !== 's' && typeof value === 'number') {
        const width = Number(widthMatch[1]);
        const zero = spec.includes('0') && !spec.includes('-');
        const text = String(value);
        value = zero ? text.padStart(width, '0') : text.padStart(width, ' ');
      } else if (widthMatch && conv === 's') {
        const width = Number(widthMatch[1]);
        value = String(value).padStart(width, ' ');
      }
      out += String(value);
      void conv;
    }
    return out;
  };

  def('sprintf', (cpu) => {
    const dst = argAt(cpu, 0);
    const text = formatString(cpu, argAt(cpu, 1), 2);
    mem.writeCString(dst, text);
    return text.length;
  });
  def('snprintf', (cpu) => {
    const dst = argAt(cpu, 0);
    const maxLen = argAt(cpu, 1);
    const text = formatString(cpu, argAt(cpu, 2), 3).slice(0, Math.max(0, maxLen - 1));
    if (dst && maxLen > 0) {
      mem.writeCString(dst, text);
    }
    return text.length;
  });
  def('vsprintf', (cpu) => {
    const dst = argAt(cpu, 0);
    const fmtPtr = argAt(cpu, 1);
    const vaPtr = argAt(cpu, 2);
    const text = formatString(cpu, fmtPtr, 2);
    mem.writeCString(dst, text);
    void vaPtr;
    return text.length;
  });
  def('fprintf', (cpu) => {
    const text = formatString(cpu, argAt(cpu, 1), 2);
    runtime.logToVm('debug', `[native fprintf] ${text.replace(/\n$/, '')}`);
    return text.length;
  });
  def('__android_log_print', (cpu) => {
    const prio = argAt(cpu, 0) | 0;
    const tag = readCString(cpu, argAt(cpu, 1));
    const text = formatString(cpu, argAt(cpu, 2), 3);
    runtime.logToVm('info', `${tag}: ${text}`);
    void prio;
    return text.length;
  });
  def('perror', (cpu) => {
    runtime.logToVm('debug', `[native perror] ${readCString(cpu, argAt(cpu, 0))}`);
    return undefined;
  });

  const scanString = (cpu, str, fmtPtr, startArg) => {
    const fmt = mem.readCString(fmtPtr);
    let pos = 0;
    let argIndex = startArg;
    let matched = 0;
    let i = 0;
    while (i < fmt.length) {
      const fc = fmt[i];
      if (/\s/.test(fc)) {
        while (pos < str.length && /\s/.test(str[pos])) pos += 1;
        i += 1;
        while (i < fmt.length && /\s/.test(fmt[i])) i += 1;
        continue;
      }
      if (fc !== '%') {
        if (str[pos] !== fc) break;
        pos += 1;
        i += 1;
        continue;
      }
      i += 1;
      if (i < fmt.length && fmt[i] === '*') { i += 1; }
      let spec = '';
      while (i < fmt.length && /[0-9lhL]/.test(fmt[i])) { spec += fmt[i]; i += 1; }
      const conv = fmt[i];
      i += 1;
      while (pos < str.length && /\s/.test(str[pos]) && conv !== 'c') pos += 1;
      let token = '';
      if (conv === 'd' || conv === 'i' || conv === 'u' || conv === 'x' || conv === 'X' || conv === 'f' || conv === 'e' || conv === 'g') {
        const m = /^[+-]?(?:0[xX][0-9a-fA-F]+|\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(str.slice(pos));
        if (!m) break;
        token = m[0];
        pos += token.length;
        const p = argAt(cpu, argIndex);
        argIndex += 1;
        if (conv === 'd' || conv === 'i') mem.writeU32(p, Number.parseInt(token, 10) | 0);
        else if (conv === 'u') mem.writeU32(p, Number.parseInt(token, 10) >>> 0);
        else if (conv === 'x' || conv === 'X') mem.writeU32(p, Number.parseInt(token, 16) >>> 0);
        else {
          // float 参数
          if ((argIndex & 1) !== 0) argIndex += 1;
          mem.writeF64(p, Number(token));
        }
      } else if (conv === 's') {
        const m = /^\S+/.exec(str.slice(pos));
        if (!m) break;
        token = m[0];
        pos += token.length;
        mem.writeCString(argAt(cpu, argIndex), token);
        argIndex += 1;
      } else if (conv === 'c') {
        if (pos >= str.length) break;
        mem.writeU8(argAt(cpu, argIndex), str.charCodeAt(pos));
        pos += 1;
        argIndex += 1;
      } else {
        break;
      }
      matched += 1;
    }
    return matched;
  };
  def('sscanf', (cpu) => {
    const str = readCString(cpu, argAt(cpu, 0));
    return scanString(cpu, str, argAt(cpu, 1), 2);
  });
  def('fscanf', (cpu) => {
    const filePtr = argAt(cpu, 0);
    const file = runtime.fileForPointer(filePtr);
    if (!file) return -1;
    const data = runtime.vfs.get(file.path);
    const text = data ? Buffer_fromBytes(data).slice(file.pos).toString('utf8') : '';
    const before = file.pos;
    const matched = scanString(cpu, text, argAt(cpu, 1), 2);
    file.pos = before; // 简化：不精确推进
    return matched;
  });

  // ---- 数学库（softfp） ----
  const mathUnaryF64 = (name, fn) => def(name, (cpu) => retF64(fn(bitsToF64(toU64Arg(cpu, 0)))));
  const mathBinaryF64 = (name, fn) => def(name, (cpu) => {
    if ((0 & 1) !== 0) { /* noop */ }
    const a = bitsToF64(toU64Arg(cpu, 0));
    const b = bitsToF64(toU64Arg(cpu, 2));
    return retF64(fn(a, b));
  });
  const mathUnaryF32 = (name, fn) => def(name, (cpu) => f32Bits(fn(readF32Bits(argAt(cpu, 0)))));
  mathUnaryF64('sqrt', Math.sqrt);
  mathUnaryF64('sin', Math.sin);
  mathUnaryF64('cos', Math.cos);
  mathUnaryF64('tan', Math.tan);
  mathUnaryF64('asin', Math.asin);
  mathUnaryF64('acos', Math.acos);
  mathUnaryF64('atan', Math.atan);
  mathUnaryF64('exp', Math.exp);
  mathUnaryF64('log', Math.log);
  mathBeforeF64();
  function mathBeforeF64() {
    mathBinaryF64('pow', Math.pow);
    mathBinaryF64('atan2', (a, b) => Math.atan2(a, b));
  }
  mathUnaryF32('sinf', Math.sin);
  mathUnaryF32('cosf', Math.cos);
  mathUnaryF32('tanf', Math.tan);
  mathUnaryF32('sqrtf', Math.sqrt);
  mathUnaryF32('asinf', Math.asin);
  mathUnaryF32('acosf', Math.acos);
  mathUnaryF32('expf', Math.exp);

  // ---- 文件与 VFS ----
  def('open', (cpu) => runtime.openFile(readCString(cpu, argAt(cpu, 0)), argAt(cpu, 1), argAt(cpu, 2)));
  def('fopen', (cpu) => runtime.fopen(readCString(cpu, argAt(cpu, 0)), readCString(cpu, argAt(cpu, 1))));
  def('fread', (cpu) => {
    const ptr = argAt(cpu, 0);
    const size = argAt(cpu, 1) >>> 0;
    const nmemb = argAt(cpu, 2) >>> 0;
    const file = runtime.fileForPointer(argAt(cpu, 3));
    if (!file) return 0;
    const data = runtime.vfs.get(file.path) || new Uint8Array(0);
    const want = size * nmemb;
    const avail = Math.max(0, data.length - file.pos);
    const take = Math.min(want, avail);
    if (take > 0) mem.writeBytes(ptr, data.subarray(file.pos, file.pos + take));
    file.pos += take;
    return size ? Math.floor(take / size) : 0;
  });
  def('fwrite', (cpu) => {
    const ptr = argAt(cpu, 0);
    const size = argAt(cpu, 1) >>> 0;
    const nmemb = argAt(cpu, 2) >>> 0;
    const file = runtime.fileForPointer(argAt(cpu, 3));
    if (!file) return 0;
    const total = size * nmemb;
    const data = mem.readBytes(ptr, total);
    runtime.writeFileData(file, data);
    return nmemb;
  });
  def('fseek', (cpu) => {
    const file = runtime.fileForPointer(argAt(cpu, 0));
    if (!file) return -1;
    const offset = argAt(cpu, 1) | 0;
    const whence = argAt(cpu, 2) | 0;
    const data = runtime.vfs.get(file.path) || new Uint8Array(0);
    if (whence === 0) file.pos = Math.max(0, offset);
    else if (whence === 1) file.pos = Math.max(0, file.pos + offset);
    else file.pos = Math.max(0, data.length + offset);
    return 0;
  });
  def('ftell', (cpu) => {
    const file = runtime.fileForPointer(argAt(cpu, 0));
    return file ? file.pos : -1;
  });
  def('rewind', (cpu) => {
    const file = runtime.fileForPointer(argAt(cpu, 0));
    if (file) file.pos = 0;
    return undefined;
  });
  def('fclose', (cpu) => {
    const file = runtime.fileForPointer(argAt(cpu, 0));
    if (file) runtime.closeFileObject(file);
    return 0;
  });
  def('remove', (cpu) => {
    const path = readCString(cpu, argAt(cpu, 0));
    runtime.vfs.delete(path);
    return 0;
  });
  def('read', (cpu) => {
    const fd = argAt(cpu, 0) | 0;
    const ptr = argAt(cpu, 1);
    const count = argAt(cpu, 2) >>> 0;
    return runtime.readFd(fd, ptr, count, mem);
  });
  def('write', (cpu) => {
    const fd = argAt(cpu, 0) | 0;
    const ptr = argAt(cpu, 1);
    const count = argAt(cpu, 2) >>> 0;
    return runtime.writeFd(fd, ptr, count, mem);
  });
  def('close', (cpu) => runtime.closeFd(argAt(cpu, 0) | 0));
  def('lseek', (cpu) => runtime.seekFd(argAt(cpu, 0) | 0, argAt(cpu, 1) | 0, argAt(cpu, 2) | 0));
  def('fstat', (cpu) => runtime.fstat(argAt(cpu, 0) | 0, argAt(cpu, 1), mem));
  def('fcntl', (cpu) => 0);
  def('fsync', (cpu) => 0);
  def('sync', (cpu) => { return undefined; });

  // ---- 时间 ----
  def('clock', () => Math.floor((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000) >>> 0);
  def('gettimeofday', (cpu) => {
    const tv = argAt(cpu, 0);
    if (tv) {
      const now = Date.now();
      mem.writeU32(tv, Math.floor(now / 1000) >>> 0);
      mem.writeU32(tv + 4, ((now % 1000) * 1000) >>> 0);
    }
    return 0;
  });
  def('usleep', (cpu) => 0);
  def('sleep', (cpu) => 0);
  def('alarm', (cpu) => 0);
  def('setitimer', (cpu) => 0);
  def('select', (cpu) => 0);
  def('pipe', (cpu) => {
    const fds = argAt(cpu, 0);
    if (fds) { mem.writeU32(fds, 1000); mem.writeU32(fds + 4, 1001); }
    return 0;
  });
  def('srand48', (cpu) => {
    runtime.rngState = (BigInt(argAt(cpu, 0)) << 16n) | 0x330en;
    runtime.rngState = BigInt.asUintN(48, runtime.rngState);
    return undefined;
  });
  def('lrand48', () => {
    runtime.rngState = (runtime.rngState * 0x5deece66dn + 0xbn) & 0xffffffffffffn;
    const value = Number((runtime.rngState >> 17n) & 0x7fffffffn);
    return value;
  });

  // ---- 环境/系统 ----
  def('getenv', (cpu) => {
    const key = readCString(cpu, argAt(cpu, 0));
    const map = {
      PATH: '/system/bin:/system/xbin',
      ANDROID_ROOT: '/system',
      ANDROID_DATA: '/data',
      EXTERNAL_STORAGE: '/sdcard',
      TMPDIR: '/data/local/tmp',
    };
    const value = map[key];
    return value === undefined ? 0 : runtime.internCString(value);
  });
  def('sysconf', (cpu) => {
    const name = argAt(cpu, 0) | 0;
    if (name === 39 || name === 30) return 4096;
    if (name === 96 || name === 97 || name === 100 || name === 84) return 4;
    if (name === 0) return 131072;
    if (name === 4) return 1024;
    runtime.logToVm('debug', `[native] sysconf(${name}) -> 4`);
    return 4;
  });
  def('getrlimit', (cpu) => {
    const resource = argAt(cpu, 0) | 0;
    const lim = argAt(cpu, 1);
    if (lim) {
      let value = 1024;
      if (resource === 3) value = 0x7fffffff; // RLIMIT_STACK
      if (resource === 4) value = 0xffffffff; // RLIMIT_CORE
      mem.writeU32(lim, value);
      if (resource === 3) { mem.writeU32(lim + 4, 0); mem.writeU32(lim + 8, value); mem.writeU32(lim + 12, 0); }
      else { mem.writeU32(lim + 4, 0); mem.writeU32(lim + 8, 0x7fffffff); mem.writeU32(lim + 12, 0); }
    }
    return 0;
  });
  def('setrlimit', () => 0);
  let pidCounter = 12300;
  def('getpid', () => 12345);
  def('getppid', () => 1);
  def('fork', () => {
    pidCounter += 1;
    return pidCounter;
  });
  def('waitpid', (cpu) => {
    const statusPtr = argAt(cpu, 1);
    if (statusPtr) mem.writeU32(statusPtr, 0);
    return argAt(cpu, 0);
  });
  def('kill', () => 0);
  def('raise', () => 0);
  def('bsd_signal', () => 0);
  def('sigaction', () => 0);
  def('abort', () => { throw new NativeAbortError('原生代码调用 abort()'); });
  def('exit', (cpu) => { throw new NativeAbortError(`原生代码调用 exit(${argAt(cpu, 0) | 0})`); });
  def('_exit', (cpu) => { throw new NativeAbortError(`原生代码调用 _exit(${argAt(cpu, 0) | 0})`); });

  // ---- mmap / munmap ----
  def('mmap', (cpu) => {
    const addr = argAt(cpu, 0);
    const len = argAt(cpu, 1) >>> 0;
    const fd = argAt(cpu, 4) | 0;
    const offset = argAt(cpu, 5) >>> 0;
    if (len === 0) return 0xffffffff;
    const allocated = mem.alloc(len, 4096);
    const file = runtime.fdForNumber(fd);
    if (file && fd >= 0) {
      const data = runtime.vfs.get(file.path);
      if (data) {
        const chunk = data.subarray(offset, offset + len);
        mem.writeBytes(allocated, chunk);
      }
    }
    void addr;
    return allocated;
  });
  def('munmap', () => 0);
  def('msync', () => 0);
  def('mprotect', () => 0);
  def('__errno', () => runtime.errnoAddress());
  def('__stack_chk_fail', () => {
    runtime.logToVm('error', '[native] __stack_chk_fail 被调用');
    throw new NativeAbortError('原生栈保护校验失败');
  });

  // ---- GLES 桩（no-op，保留纹理 id 等最小状态） ----
  runtime.installGlesSymbols();

  // ---- 未特别实现但可能被引用的异常/析构辅助 ----
  for (const name of [
    '__cxa_finalize', '__cxa_atexit', '__cxa_begin_cleanup', '__cxa_call_unexpected',
    '__cxa_pure_virtual', '__cxa_type_match', '__gxx_personality_v0', '__gnu_Unwind_Find_exidx',
    '__gnu_Unwind_RaiseException', '__gnu_Unwind_Resume', '_Unwind_Resume', '_Unwind_GetLanguageSpecificData',
    '_Unwind_GetRegionStart', '_Unwind_GetCFA', '__gnu_Unwind_Backtrace', '_Unwind_Backtrace',
  ]) {
    if (!runtime.hostSymbols.has(name)) {
      def(name, () => 0);
    }
  }
}

export class NativeAbortError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NativeAbortError';
    this.nativeAbort = true;
  }
}

function Buffer_fromBytes(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    slice: () => bytes,
    toString: () => new TextDecoder().decode(bytes),
  };
}
