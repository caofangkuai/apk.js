/**
 * x86 / x86_64 指令解释器。
 *
 * 支持 Android x86、x86_64 原生库最常用的一组指令：通用算术与逻辑、移位、
 * 乘除、跳转与调用、栈操作，以及基础 SSE/SSE2 标量浮点与整数搬运。
 *
 * 寄存器统一用 BigInt 保存；32 位模式下按 32 位截断，地址也限制在 32 位空间内，
 * 与原生运行时的稀疏内存总线保持一致。
 */

import { MACHINE } from './elf.js';

export const X86_RETURN_SENTINEL = 0xfffffff0;

const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xffffffffn;

function u64(value) {
  return BigInt.asUintN(64, value);
}

function maskFor(size) {
  if (size === 8) return 0xffn;
  if (size === 16) return 0xffffn;
  if (size === 32) return MASK32;
  return MASK64;
}

function signExtend(value, size) {
  const bits = BigInt(size);
  const mask = (1n << bits) - 1n;
  const v = BigInt.asUintN(64, value) & mask;
  const half = 1n << (bits - 1n);
  return BigInt.asUintN(64, (v ^ half) - half);
}

/** 就近取偶（x86 默认 MXCSR 舍入模式），`Math.round` 是「.5 向 +∞」不适用。 */
function roundNearestEven(value) {
  if (!Number.isFinite(value)) return value;
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** IEEE754 half（16 位）位模式转 float32 位模式。 */
function halfToFloatBits(h) {
  const sign = (h & 0x8000) << 16;
  const exp = (h >>> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) {
    if (frac === 0) return sign >>> 0;
    let m = frac;
    let e = -14;
    while ((m & 0x400) === 0) { m <<= 1; e -= 1; }
    m &= 0x3ff;
    return (sign | ((e + 127) << 23) | (m << 13)) >>> 0;
  }
  if (exp === 31) return (sign | 0x7f800000 | (frac << 13)) >>> 0;
  return (sign | ((exp - 15 + 127) << 23) | (frac << 13)) >>> 0;
}

/** 按指定舍入模式右移并舍入（0=就近取偶，1=floor，2=ceil，3=截断）。 */
function roundShiftMode(v, shift, mode, negative) {
  if (shift <= 0) return (v << -shift) >>> 0;
  const q = v >>> shift;
  const mask = (1 << shift) - 1;
  const rem = v & mask;
  if (rem === 0 || mode === 3) return q;
  if (mode === 0) {
    const half = 1 << (shift - 1);
    if (rem > half || (rem === half && (q & 1))) return q + 1;
    return q;
  }
  const away = mode === 1 ? negative : !negative;
  return away ? q + 1 : q;
}

/** float32 位模式转 IEEE754 half 位模式（含 NaN/Inf/次正规数）。 */
function floatToHalfBits(bits, mode = 0) {
  bits >>>= 0;
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x7fffff;
  if (exp === 0xff) return (sign | (frac ? 0x7e00 : 0x7c00)) >>> 0;
  if (exp === 0) return sign >>> 0;
  const e = exp - 127;
  if (e > 15) return (sign | 0x7c00) >>> 0;
  if (e < -24) return sign >>> 0;
  const mant = frac | 0x800000;
  const negative = (sign & 0x8000) !== 0;
  if (e < -14) {
    const q = roundShiftMode(mant, -(e + 1), mode, negative);
    if (q >= 0x400) return (sign | 0x0400) >>> 0;
    return (sign | q) >>> 0;
  }
  let q = roundShiftMode(mant, 13, mode, negative);
  let hexp = e + 15;
  if (q >= 0x800) {
    hexp += 1;
    q >>>= 1;
    if (hexp >= 31) return (sign | 0x7c00) >>> 0;
  }
  return (sign | (hexp << 10) | (q & 0x3ff)) >>> 0;
}

/** 按 x86 ROUND 的 2 位立即数舍入：0=就近取偶，1=floor，2=ceil，3=截断。 */
/** x86 CRC32C 单字节更新（Castagnoli，反射多项式 0x82f63b78）。 */
function crc32cByte(crc, byte) {
  let c = (crc ^ byte) >>> 0;
  for (let i = 0; i < 8; i += 1) c = (c >>> 1) ^ ((c & 1) ? 0x82f63b78 : 0);
  return c >>> 0;
}

function roundFloat(v, mode) {
  if (!Number.isFinite(v)) return v;
  let r;
  if (mode === 0) r = roundNearestEven(v);
  else if (mode === 1) r = Math.floor(v);
  else if (mode === 2) r = Math.ceil(v);
  else r = Math.trunc(v);
  if (r === 0 && (v < 0 || Object.is(v, -0))) return -0;
  return r;
}

/**
 * x86 的条件码（Jcc / SETcc / CMOVcc 共用）。
 *
 * 低 4 位含义：0=O、1=NO、2=B、3=AE、4=E、5=NE、6=BE、7=A、
 * 8=S、9=NS、10=P、11=NP、12=L、13=GE、14=LE、15=G。
 */
const CONDITION = {
  0x0: (f) => f.of === 1, // O
  0x1: (f) => f.of === 0, // NO
  0x2: (f) => f.cf === 1, // B / C / NAE
  0x3: (f) => f.cf === 0, // AE / NB / NC
  0x4: (f) => f.zf === 1, // E / Z
  0x5: (f) => f.zf === 0, // NE / NZ
  0x6: (f) => f.cf === 1 || f.zf === 1, // BE / NA
  0x7: (f) => f.cf === 0 && f.zf === 0, // A / NBE
  0x8: (f) => f.sf === 1, // S
  0x9: (f) => f.sf === 0, // NS
  0xa: (f) => f.pf === 1, // P / PE
  0xb: (f) => f.pf === 0, // NP / PO
  0xc: (f) => f.sf !== f.of, // L / NLT
  0xd: (f) => f.sf === f.of, // GE / NL
  0xe: (f) => f.zf === 1 || f.sf !== f.of, // LE / NG
  0xf: (f) => f.zf === 0 && f.sf === f.of, // G / NLE
};

/** ALU 指令族：0=add 1=or 2=adc 3=sbb 4=and 5=sub 6=xor 7=cmp。 */
const ALU_OPCODE = {
  0x00: 0, 0x08: 1, 0x10: 2, 0x18: 3, 0x20: 4, 0x28: 5, 0x30: 6, 0x38: 7,
};

export class X86Cpu {
  constructor(memory, runtime, options = {}) {
    this.memory = memory;
    this.runtime = runtime;
    this.bits = options.bits === 32 ? 32 : 64;
    this.arch = this.bits === 32 ? 'x86' : 'x86_64';
    this.machine = this.bits === 32 ? MACHINE.I386 : MACHINE.X86_64;
    // x86-64 (SysV) 有独立的浮点参数寄存器（xmm0..xmm7）；
    // 32 位 cdecl 没有，双精度参数只能走栈。
    this.fpArgsInRegs = this.bits === 64;
    this.r = new BigUint64Array(16);
    this.k = new BigUint64Array(8);
    this.rip = 0;
    this.zf = 0;
    this.cf = 0;
    this.sf = 0;
    this.of = 0;
    this.pf = 0;
    this.df = 0;
    this.if = 0;
    this.instructionCount = 0;
    this._virtualCounted = 0;
    this.maxInstructions = options.maxInstructions || 40_000_000;
    // JNI 返回类型提示：'J' 表示 64 位整数返回（32 位 ABI 下用 EDX:EAX）。
    this.returnType = options.returnType || null;
    this.halted = false;
    this.returnAddress = options.returnAddress !== undefined ? options.returnAddress : X86_RETURN_SENTINEL;
    this.threadId = options.threadId || 0;
    this.trace = options.trace || null;
    this.traceLimit = options.traceLimit || 200;
    this.stack = options.sp !== undefined ? options.sp >>> 0 : 0x7ff00000;
    this.r[4] = BigInt(this.stack);
    // 译码上下文。
    this.rex = 0;
    this.rexW = false;
    this.rexR = 0;
    this.rexX = 0;
    this.rexB = 0;
    this.operandSize = 32;
    this.operandSizeOverride = false;
    this.addressSize = 32;
    this.repPrefix = 0;
    // SSE 寄存器：16 × 16 字节。
    this.xmm = new Uint8Array(16 * 16);
    this.xmmF32 = new Float32Array(this.xmm.buffer);
    this.xmmF64 = new Float64Array(this.xmm.buffer);
    this.xmmU32 = new Uint32Array(this.xmm.buffer);
    this.xmmU64 = new BigUint64Array(this.xmm.buffer);
    // AVX 的 YMM 高 128 位：与 xmm 分开存（xmm 仍是每寄存器 16 字节的连续数组，
    // 老 SSE 路径不用改）。VEX.128 指令会把它清零，老 SSE 指令保持原值。
    this.ymmHi = new Uint8Array(16 * 16);
    this.ymmHiF32 = new Float32Array(this.ymmHi.buffer);
    this.ymmHiF64 = new Float64Array(this.ymmHi.buffer);
    this.ymmHiU32 = new Uint32Array(this.ymmHi.buffer);
    this.ymmHiU64 = new BigUint64Array(this.ymmHi.buffer);
    /** 当前指令的 VEX 前缀（null 表示不是 VEX 编码）。 */
    this.vex = null;
    // x87 浮点栈：8 层，数组末尾即 st(0)。
    this.fpStack = [];
    // 控制字（低 10 位有效，默认舍入到最近偶数）与状态字（C0=bit8、C2=bit10、C3=bit14）。
    this.fpControl = 0x037f;
    this.fpStatus = 0;
    this.fpTop = 0;
  }

  // ---- 寄存器访问 ----
  readReg(index, size) {
    const value = this.r[index & 0xf];
    if (size === 64) return value;
    return value & maskFor(size);
  }

  writeReg(index, size, value) {
    this.r[index & 0xf] = BigInt.asUintN(64, value) & maskFor(size);
  }

  setReturnValue(value) {
    if (typeof value === 'bigint') {
      this.r[0] = BigInt.asUintN(64, value);
    } else if (typeof value === 'number') {
      this.r[0] = BigInt(Math.trunc(value)) & MASK64;
    } else if (value && typeof value === 'object') {
      if (value.r0 !== undefined) this.r[0] = BigInt(value.r0 >>> 0);
      if (value.r1 !== undefined) this.r[1] = BigInt(value.r1 >>> 0);
    }
  }

  /** libc 桩读取参数：x86-64 用 rdi/rsi/rdx/rcx/r8/r9，x86 用栈。 */
  readArg(index) {
    if (this.bits === 64) {
      const order = [7, 6, 2, 1, 8, 9];
      if (index < order.length) return Number(this.readReg(order[index], 32));
      return this.readU32(this.stack + (index - order.length) * 8);
    }
    return this.readU32(this.stack + index * 4);
  }

  readArgU64(index) {
    if (this.bits === 64) {
      const order = [7, 6, 2, 1, 8, 9];
      if (index < order.length) return this.readReg(order[index], 64);
      return this.readU64(this.stack + (index - order.length) * 8);
    }
    const addr = this.stack + index * 4;
    return (BigInt(this.readU32(addr + 4)) << 32n) | BigInt(this.readU32(addr));
  }

  /** SysV：双精度参数走 xmm0..xmm7 独立浮点参数寄存器。 */
  readFpArg(index) {
    if (this.bits !== 64 || index >= 8) return null;
    const value = this.xmmF64[index << 1];
    if (!Number.isFinite(value)) return null;
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
  }

  /** SysV：单精度参数走 xmm0..xmm7 的低 32 位。 */
  readFpArgF32(index) {
    if (this.bits !== 64 || index >= 8) return null;
    const value = this.xmmF32[index << 2];
    if (!Number.isFinite(value)) return null;
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    return view.getUint32(0, true);
  }

  /** SysV：写入第 index 个浮点参数寄存器（xmm0..xmm7）。 */
  setFpArg(index, bits, size) {
    if (this.bits !== 64 || index >= 8) return;
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt.asUintN(64, typeof bits === 'bigint' ? bits : BigInt(bits)), true);
    if (size === 4) {
      this.xmmF32[index << 2] = view.getFloat32(0, true);
      return;
    }
    this.xmmF64[index << 1] = view.getFloat64(0, true);
  }

  /** SysV：双精度返回值放在 xmm0，单精度放在 xmm0 低 32 位；i386 走 x87 的 st(0)。 */
  setFpReturn(bits, size) {
    const u = BigInt.asUintN(64, typeof bits === 'bigint' ? bits : BigInt(bits));
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, u, true);
    if (this.bits === 32) {
      const value = size === 4 ? view.getFloat32(0, true) : view.getFloat64(0, true);
      this.fpStack = [value];
      return;
    }
    if (size === 4) {
      this.xmmF32[0] = view.getFloat32(0, true);
      return;
    }
    this.xmmF64[0] = view.getFloat64(0, true);
  }

  /** 取 64 位返回值：64 位模式取 rax，32 位模式取 edx:eax（仅 64 位整数返回时）。 */
  readReturnU64() {
    if (this.bits === 32) {
      // i386 cdecl 的 64 位整数返回值放在 EDX:EAX；32 位返回值只有 EAX 有效。
      if (this.returnType === 'J') {
        return (this.readReg(2, 32) << 32n) | this.readReg(0, 32);
      }
      return this.readReg(0, 32);
    }
    return this.readReg(0, 64);
  }

  /**
   * 取双精度返回值的位模式。
   *
   * 64 位模式取 xmm0；32 位模式取 x87 的 st(0)。
   */
  readReturnF64Bits() {
    if (this.bits === 32) {
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, this.fpStack.length ? this.fpSt(0) : 0, true);
      return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
    }
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, this.xmmF64[0], true);
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
  }

  /**
   * 取单精度返回值的位模式。
   *
   * 64 位模式取 xmm0 低 32 位；32 位模式取 x87 的 st(0)。
   */
  readReturnF32Bits() {
    if (this.bits === 32) {
      const view = new DataView(new ArrayBuffer(4));
      view.setFloat32(0, this.fpStack.length ? this.fpSt(0) : 0, true);
      return view.getUint32(0, true);
    }
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, this.xmmF32[0], true);
    return view.getUint32(0, true);
  }

  /** 返回地址在栈顶（call 指令压入）。 */
  linkAddress() {
    return this.bits === 64
      ? Number(this.readU64(this.stack) & MASK32) >>> 0
      : this.readU32(this.stack) >>> 0;
  }

  /** 桩调用返回后弹栈并跳回调用点。 */
  resumeAfterStub() {
    if (this.bits === 64) {
      const ret = this.readU64(this.stack);
      this.stackPointer = (this.stack + 8) >>> 0;
      this.rip = Number(ret & MASK32) >>> 0;
      return;
    }
    const ret = this.readU32(this.stack);
    this.stackPointer = (this.stack + 4) >>> 0;
    this.rip = ret >>> 0;
  }

  /** fork 时复制寄存器与标志状态到子进程 CPU。 */
  writeVecEvex(reg, bytes, total, vex, elem) {
    if (!vex.evex || !vex.aaa) return this.writeVecBytes(reg, bytes, total);
    const old = this.vecBytes(reg, total);
    const mask = this.k[vex.aaa] || 0n;
    const lanes = total / elem;
    const out = new Uint8Array(total);
    for (let i = 0; i < lanes; i += 1) {
      const take = ((mask >> BigInt(i)) & 1n) !== 0n;
      if (take) out.set(bytes.subarray(i * elem, i * elem + elem), i * elem);
      else if (!vex.z) out.set(old.subarray(i * elem, i * elem + elem), i * elem);
    }
    this.writeVecBytes(reg, out, total);
  }

  copyStateFrom(other) {
    this.r.set(other.r);
    this.xmm.set(other.xmm);
    this.ymmHi.set(other.ymmHi);
    this.k.set(other.k);
    this.zf = other.zf;
    this.cf = other.cf;
    this.sf = other.sf;
    this.of = other.of;
    this.pf = other.pf;
    this.df = other.df;
    this.instructionCount = other.instructionCount;
    this._virtualCounted = other._virtualCounted;
  }

  /** fork 后子进程从返回点继续，返回值为 0。 */
  applyForkResult() {
    this.r[0] = 0n;
    if (this.bits === 64) {
      const ret = this.readU64(this.stack);
      this.stackPointer = (this.stack + 8) >>> 0;
      this.rip = Number(ret & MASK32) >>> 0;
      return;
    }
    const ret = this.readU32(this.stack);
    this.stackPointer = (this.stack + 4) >>> 0;
    this.rip = ret >>> 0;
  }

  // ---- 内存 ----
  /** 地址归一化：接受 number 或 bigint，统一截断到 32 位地址空间。 */
  normAddr(addr) {
    if (typeof addr === 'bigint') return Number(BigInt.asUintN(32, addr));
    return (addr >>> 0);
  }

  readU8(addr) { return this.memory.readU8(this.normAddr(addr)); }
  readU16(addr) { return this.memory.readU16(this.normAddr(addr)); }
  readU32(addr) { return this.memory.readU32(this.normAddr(addr)); }
  readU64(addr) { return this.memory.readU64(this.normAddr(addr)); }
  writeU8(addr, value) { this.memory.writeU8(this.normAddr(addr), value); }
  writeU16(addr, value) { this.memory.writeU16(this.normAddr(addr), value); }
  writeU32(addr, value) { this.memory.writeU32(this.normAddr(addr), value); }
  writeU64(addr, value) { this.memory.writeU64(this.normAddr(addr), value); }

  get stackPointer() { return Number(this.r[4] & MASK32); }

  set stackPointer(value) {
    const v = typeof value === 'bigint' ? value : BigInt(value >>> 0);
    this.r[4] = BigInt.asUintN(64, v) & (this.bits === 64 ? MASK64 : MASK32);
  }

  /** 栈顶地址始终跟随 rsp/r[4]。 */
  get stack() { return this.stackPointer; }

  set stack(value) { this.stackPointer = value; }

  get pc() { return this.rip >>> 0; }

  set pc(value) { this.rip = value >>> 0; }

  // ---- 取指 ----
  fetch8() {
    const value = this.readU8(this.rip);
    this.rip = (this.rip + 1) >>> 0;
    return value;
  }

  fetch16() {
    const value = this.readU16(this.rip);
    this.rip = (this.rip + 2) >>> 0;
    return value;
  }

  fetch32() {
    const value = this.readU32(this.rip);
    this.rip = (this.rip + 4) >>> 0;
    return value;
  }

  fetch64() {
    const value = this.readU64(this.rip);
    this.rip = (this.rip + 8) >>> 0;
    return value;
  }

  fetchImm(size) {
    if (size === 8) return BigInt(this.fetch8());
    if (size === 16) return BigInt(this.fetch16());
    if (size === 32) return BigInt(this.fetch32());
    return this.fetch64();
  }

  // ---- 标志 ----
  parityEven(value) {
    let count = 0;
    let v = value & 0xffn;
    while (v) {
      count += Number(v & 1n);
      v >>= 1n;
    }
    return count % 2 === 0 ? 1 : 0;
  }

  setFlagsLogic(result, size) {
    const masked = result & maskFor(size);
    this.zf = masked === 0n ? 1 : 0;
    this.sf = (masked >> BigInt(size - 1)) & 1n ? 1 : 0;
    this.cf = 0;
    this.of = 0;
    this.pf = this.parityEven(masked);
  }

  setFlagsAdd(a, b, result, size, withCarry) {
    const mask = maskFor(size);
    const x = a & mask;
    const y = b & mask;
    const r = result & mask;
    this.zf = r === 0n ? 1 : 0;
    this.sf = (r >> BigInt(size - 1)) & 1n ? 1 : 0;
    const carryIn = withCarry && this.cf === 1 ? 1n : 0n;
    this.cf = (x + y + carryIn) > mask ? 1 : 0;
    this.of = (~(x ^ y) & (x ^ r)) & (1n << BigInt(size - 1)) ? 1 : 0;
    this.pf = this.parityEven(r);
  }

  setFlagsSub(a, b, result, size, withCarry) {
    const mask = maskFor(size);
    const x = a & mask;
    const y = b & mask;
    const r = result & mask;
    this.zf = r === 0n ? 1 : 0;
    this.sf = (r >> BigInt(size - 1)) & 1n ? 1 : 0;
    const borrow = withCarry && this.cf === 1 ? 1n : 0n;
    this.cf = (x - y - borrow) < 0n ? 1 : 0;
    this.of = (~(x ^ y) & (x ^ r)) & (1n << BigInt(size - 1)) ? 1 : 0;
    this.pf = this.parityEven(r);
  }

  // ---- 控制流 ----
  branchTo(target) {
    const addr = Number(BigInt.asUintN(32, target));
    if (this.runtime?.isStub?.(addr)) {
      this.callHostStub(addr);
      return;
    }
    this.rip = addr >>> 0;
  }

  callHostStub(addr) {
    this.runtime.lastPc = this.rip;
    this.hostDepth = (this.hostDepth || 0) + 1;
    try {
      this.runtime.invokeStub(addr, this);
    } finally {
      this.hostDepth--;
    }
    // call 指令已把返回地址压栈，桩返回后弹栈继续。
    this.resumeAfterStub();
  }

  push64(value) {
    this.stackPointer = (this.stack - 8) >>> 0;
    this.writeU64(this.stack, BigInt.asUintN(64, value));
  }

  pop64() {
    const value = this.readU64(this.stack);
    this.stackPointer = (this.stack + 8) >>> 0;
    return value;
  }

  push32(value) {
    this.stackPointer = (this.stack - 4) >>> 0;
    this.writeU32(this.stack, Number(BigInt.asUintN(32, value)));
  }

  pop32() {
    const value = this.readU32(this.stack);
    this.stackPointer = (this.stack + 4) >>> 0;
    return value;
  }

  run() {
    this.halted = false;
    while (!this.halted) {
      if (this.rip === this.returnAddress) {
        this.halted = true;
        break;
      }
      this.step();
      if (this.instructionCount > this.maxInstructions) {
        throw new Error(`原生代码执行指令数超限(${this.maxInstructions})，pc=0x${this.rip.toString(16)}`);
      }
    }
    return this.r[0];
  }

  step() {
    this.instructionCount++;
    if (this.trace) {
      this.trace.push({ pc: this.rip, value: this.readU8(this.rip), arch: this.arch, sp: this.stack });
      if (this.trace.length > (this.traceLimit || 200)) this.trace.shift();
    }
    this.decode();
  }

  // ---- 译码 ----
  decode() {
    this.operandSize = 32;
    this.operandSizeOverride = false;
    this.addressSize = this.bits === 64 ? 64 : 32;
    this.repPrefix = 0;
    this.rex = 0;
    this.rexW = false;
    this.rexR = 0;
    this.rexX = 0;
    this.rexB = 0;
    this.vex = null;
    for (;;) {
      const byte = this.readU8(this.rip);
      if (byte === 0x62) {
        const p0 = this.readU8((this.rip + 1) >>> 0);
        const p1 = this.readU8((this.rip + 2) >>> 0);
        // EVEX：P0 bits3:2 = 00，P1 bit2 = 1；否则 0x62 仍是 legacy BOUND。
        if ((p0 & 0x0c) === 0 && (p1 & 0x04) !== 0) {
          const p2 = this.readU8((this.rip + 3) >>> 0);
          this.rip = (this.rip + 4) >>> 0;
          const mm = p0 & 3;
          const w = (p1 >>> 7) & 1;
          const vvvvLow = (~p1 >>> 3) & 0xf;
          const vvvvHigh = (~p2 >>> 3) & 1;
          const pp = p1 & 3;
          const z = (p2 >>> 7) & 1;
          const ll = (p2 >>> 5) & 3;
          const b = (p2 >>> 4) & 1;
          const aaa = p2 & 7;
          const rHigh = (p0 >>> 4) & 1; // 取反的 R'：1 表示 <16 扩展寄存器
          if (rHigh !== 1 || vvvvHigh !== 0 || ll === 2 || ll === 3 || b !== 0) {
            throw new Error(`暂不支持带扩展寄存器/512 位/广播的 EVEX 指令 @0x${(this.rip - 4).toString(16)}`);
          }
          this.rexR = (p0 & 0x80) ? 0 : 8;
          this.rexX = (p0 & 0x40) ? 0 : 8;
          this.rexB = (p0 & 0x20) ? 0 : 8;
          if (w) this.operandSize = 64;
          const opcode = this.fetch8();
          const maskAllowed = (mm === 1 && (opcode === 0xfa || opcode === 0xfb || opcode === 0xd4 || opcode === 0xfe
            || opcode === 0x70 || opcode === 0x71 || opcode === 0x72 || opcode === 0x73 || opcode === 0xdb || opcode === 0xdf || opcode === 0xeb || opcode === 0xef
            || opcode === 0x63 || opcode === 0x67 || opcode === 0x6b
            || opcode === 0x14 || opcode === 0x15
            || opcode === 0x60 || opcode === 0x61 || opcode === 0x62 || opcode === 0x6c
            || opcode === 0x68 || opcode === 0x69 || opcode === 0x6a || opcode === 0x6d
            || opcode === 0x51 || opcode === 0x58 || opcode === 0x59 || opcode === 0x5c || opcode === 0x5d || opcode === 0x5e || opcode === 0x5f
            || opcode === 0xc6
            || opcode === 0xf5 || opcode === 0xe0 || opcode === 0xe3 || opcode === 0xf6 || opcode === 0xd5
            || opcode === 0xf8 || opcode === 0xf9 || opcode === 0xfc || opcode === 0xfd
            || opcode === 0xe4 || opcode === 0xe5 || opcode === 0xf4
            || opcode === 0xd8 || opcode === 0xd9 || opcode === 0xdc || opcode === 0xdd
            || opcode === 0xe8 || opcode === 0xe9 || opcode === 0xec || opcode === 0xed
            || opcode === 0xda || opcode === 0xde || opcode === 0xea || opcode === 0xee))
            || (mm === 2 && (opcode === 0x04 || opcode === 0x08 || opcode === 0x09 || opcode === 0x0a || opcode === 0x0b || opcode === 0x0c || opcode === 0x0d || opcode === 0x00 || opcode === 0x16 || opcode === 0x36 || opcode === 0x40 || opcode === 0x45 || opcode === 0x46 || opcode === 0x47 || opcode === 0x28
              || opcode === 0x1c || opcode === 0x1d || opcode === 0x1e
              || opcode === 0x38 || opcode === 0x39 || opcode === 0x3a || opcode === 0x3b || opcode === 0x3c
              || opcode === 0x3d || opcode === 0x3e || opcode === 0x3f))
            || (mm === 3 && (opcode === 0x00 || opcode === 0x01 || opcode === 0x04 || opcode === 0x05 || opcode === 0x0f || opcode === 0x25));
          if ((aaa !== 0 || z !== 0) && !maskAllowed) {
            throw new Error(`暂不支持该指令的 EVEX 掩码 @0x${(this.rip - 5).toString(16)}`);
          }
          const vex = { mm, r: this.rexR, x: this.rexX, b: this.rexB, w, vvvv: vvvvLow, l: ll === 1 ? 1 : 0, pp, evex: true, aaa, z };
          if (mm === 1) this.executeVex(opcode, vex);
          else this.executeVexMap(opcode, vex);
          return;
        }
      }
      if (byte === 0x66) { this.rip = (this.rip + 1) >>> 0; this.operandSizeOverride = true; this.operandSize = 16; continue; }
      if (byte === 0x67) { this.rip = (this.rip + 1) >>> 0; this.addressSize = this.addressSize === 32 ? 16 : 32; continue; }
      if (byte === 0xf0 || byte === 0x2e || byte === 0x36 || byte === 0x3e || byte === 0x26 || byte === 0x64 || byte === 0x65) {
        this.rip = (this.rip + 1) >>> 0; continue;
      }
      if (byte === 0xf2 || byte === 0xf3) { this.repPrefix = byte; this.rip = (this.rip + 1) >>> 0; continue; }
      if (byte === 0xc4 || byte === 0xc5) {
        // VEX 前缀：后面紧跟 opcode（没有 0F 字节），由 vex.mm 决定映射表。
        // 不能 continue 回前缀循环：VEX opcode 本身可能是 0x67（vpackuswb）等
        // 与 legacy 前缀同值的字节，继续扫描会把它当地址/操作数前缀吞掉。
        this.rip = (this.rip + 1) >>> 0;
        this.readVex(byte);
        const vex = this.vex;
        this.vex = null;
        const opcode = this.fetch8();
        if (vex.mm === 1) this.executeVex(opcode, vex);
        else this.executeVexMap(opcode, vex);
        return;
      }
      if (this.bits === 64 && byte >= 0x40 && byte <= 0x4f) {
        this.rex = byte;
        this.rexW = (byte & 0x08) !== 0;
        this.rexR = (byte & 0x04) ? 8 : 0;
        this.rexX = (byte & 0x02) ? 8 : 0;
        this.rexB = (byte & 0x01) ? 8 : 0;
        this.rip = (this.rip + 1) >>> 0;
        if (this.rexW) this.operandSize = 64;
        continue;
      }
      break;
    }
    const opcode = this.fetch8();
    if (this.vex) {
      const vex = this.vex;
      this.vex = null;
      if (vex.mm === 1) this.executeVex(opcode, vex);
      else this.executeVexMap(opcode, vex);
      return;
    }
    if (opcode === 0x0f) {
      const opcode2 = this.fetch8();
      this.execute0F(opcode2);
      return;
    }
    this.executeOneByte(opcode);
  }

  /**
   * 解析 VEX 前缀（C5 两字节 / C4 三字节）。
   *
   * 位域：R/X/B 是**取反**的扩展位（和 REX 一样映射到 rexR/rexX/rexB），
   * vvvv 是取反的第二个源寄存器，L 选 128/256 位，pp 编码原来的 66/F3/F2 前缀。
   */
  readVex(first) {
    const b1 = this.fetch8();
    let mm;
    let w = 0;
    if (first === 0xc5) {
      mm = 1;
      this.rexR = (b1 & 0x80) ? 0 : 8;
      this.rexX = 0;
      this.rexB = 0;
    } else {
      mm = b1 & 0x1f;
      this.rexR = (b1 & 0x80) ? 0 : 8;
      this.rexX = (b1 & 0x40) ? 0 : 8;
      this.rexB = (b1 & 0x20) ? 0 : 8;
    }
    const b2 = first === 0xc5 ? b1 : this.fetch8();
    // 两字节 VEX 没有 W 位（byte1 的 bit7 是 R），W 只存在于三字节形式。
    w = first === 0xc5 ? 0 : (b2 >> 7) & 1;
    this.vex = {
      mm,
      r: this.rexR,
      x: this.rexX,
      b: this.rexB,
      w,
      vvvv: (~b2 >> 3) & 0xf,
      l: (b2 >> 2) & 1,
      pp: b2 & 3,
    };
    if (w) this.operandSize = 64;
  }

  /** 解析 ModRM，返回 { reg, rm, isReg, addr }。 */
  modrm() {
    const byte = this.fetch8();
    const mod = byte >> 6;
    const reg = ((byte >> 3) & 7) | this.rexR;
    const rm = (byte & 7) | this.rexB;
    if (mod === 3) {
      return { reg, rm, mod, isReg: true, addr: 0 };
    }
    let addr = 0n;
    let base = -1;
    let index = -1;
    let scale = 0;
    let ripRelative = false;
    const hasSib = (byte & 7) === 4;
    if (hasSib) {
      const sib = this.fetch8();
      scale = sib >> 6;
      index = ((sib >> 3) & 7) | this.rexX;
      base = (sib & 7) | this.rexB;
      // 索引字段 100 表示不使用索引；基址字段 101 且 mod=0 表示没有基址（disp32）。
      if (index === 4 && !this.rexX) index = -1;
      if (base === 5 && mod === 0) base = -1;
    } else {
      base = rm;
      // 64 位模式下 mod=0 且 rm=101 表示 RIP 相对寻址；32 位模式下是绝对地址。
      if (mod === 0 && rm === 5) {
        if (this.bits === 64) ripRelative = true;
        base = -1;
      }
    }
    if (base >= 0) addr = this.readReg(base, 64);
    if (index >= 0) addr += this.readReg(index, 64) << BigInt(scale);
    if (mod === 1) {
      const disp = BigInt(this.fetch8());
      addr += BigInt.asIntN(8, disp);
    } else if (mod === 2) {
      const disp = BigInt(this.fetch32());
      addr += BigInt.asIntN(32, disp);
    } else if (mod === 0 && base === -1) {
      const disp = BigInt(this.fetch32());
      addr += BigInt.asIntN(32, disp);
    }
    if (ripRelative) addr += BigInt(this.rip);
    return { reg, rm, mod, isReg: false, addr: Number(BigInt.asUintN(32, addr)) };
  }

  /**
   * 解析 VSIB 寻址（AVX2 gather 的向量索引）：ModRM.rm 必须走 SIB，
   * SIB.index 选的是向量寄存器而非 GPR；返回基址（含 disp）与索引向量/scale。
   */
  vsib() {
    const byte = this.fetch8();
    const mod = byte >> 6;
    const reg = ((byte >> 3) & 7) | this.rexR;
    const rm = (byte & 7) | this.rexB;
    if (mod === 3 || rm !== 4) {
      throw new Error(`无效的 VSIB 寻址 ModRM=0x${byte.toString(16)} @0x${(this.rip - 1).toString(16)}`);
    }
    const sib = this.fetch8();
    const scale = sib >> 6;
    const indexVec = ((sib >> 3) & 7) | this.rexX;
    let base = (sib & 7) | this.rexB;
    if (base === 5 && mod === 0) base = -1;
    let addr = base >= 0 ? this.readReg(base, 64) : 0n;
    if (mod === 1) {
      addr += BigInt.asIntN(8, BigInt(this.fetch8()));
    } else if (mod === 2) {
      addr += BigInt.asIntN(32, BigInt(this.fetch32()));
    } else if (mod === 0 && base === -1) {
      addr += BigInt.asIntN(32, BigInt(this.fetch32()));
    }
    return { reg, mod, base: base >= 0 ? Number(BigInt.asUintN(32, addr)) : Number(BigInt.asUintN(32, addr)), indexVec, scale, rm };
  }

  readRm(size, info) {
    if (info.isReg) return this.readReg(info.rm, size);
    if (size === 8) return BigInt(this.readU8(info.addr));
    if (size === 16) return BigInt(this.readU16(info.addr));
    if (size === 32) return BigInt(this.readU32(info.addr));
    return this.readU64(info.addr);
  }

  writeRm(size, info, value) {
    if (info.isReg) {
      this.writeReg(info.rm, size, value);
      return;
    }
    if (size === 8) this.writeU8(info.addr, Number(BigInt.asUintN(8, value)));
    else if (size === 16) this.writeU16(info.addr, Number(BigInt.asUintN(16, value)));
    else if (size === 32) this.writeU32(info.addr, Number(BigInt.asUintN(32, value)));
    else this.writeU64(info.addr, value);
  }

  /** ALU 运算。 */
  alu(op, a, b, size) {
    const mask = maskFor(size);
    switch (op) {
      case 0: {
        const r = (a + b) & mask;
        this.setFlagsAdd(a, b, r, size, false);
        return r;
      }
      case 1: {
        const r = (a | b) & mask;
        this.setFlagsLogic(r, size);
        return r;
      }
      case 2: {
        const r = (a + b + (this.cf === 1 ? 1n : 0n)) & mask;
        this.setFlagsAdd(a, b, r, size, true);
        return r;
      }
      case 3: {
        const r = (a - b - (this.cf === 1 ? 1n : 0n)) & mask;
        this.setFlagsSub(a, b, r, size, true);
        return r;
      }
      case 4: {
        const r = (a & b) & mask;
        this.setFlagsLogic(r, size);
        return r;
      }
      case 5: {
        const r = (a - b) & mask;
        this.setFlagsSub(a, b, r, size, false);
        return r;
      }
      case 6: {
        const r = (a ^ b) & mask;
        this.setFlagsLogic(r, size);
        return r;
      }
      default: {
        const r = (a - b) & mask;
        this.setFlagsSub(a, b, r, size, false);
        return r;
      }
    }
  }

  executeOneByte(opcode) {
    const group = ALU_OPCODE[opcode & 0xf8];
    if (group !== undefined && (opcode & 0xc7) <= 5) {
      const form = opcode & 7;
      if (form === 0 || form === 1 || form === 2 || form === 3) {
        const size = (form & 1) === 1 ? this.operandSize : (this.operandSize === 64 ? 8 : this.operandSize);
        const info = this.modrm();
        const a = form <= 1 ? this.readRm(size, info) : this.readReg(info.reg, size);
        const b = form <= 1 ? this.readReg(info.reg, size) : this.readRm(size, info);
        const result = this.alu(group, a, b, size);
        if (group !== 7) {
          if (form <= 1) this.writeRm(size, info, result);
          else this.writeReg(info.reg, size, result);
        }
        return;
      }
      if (form === 4 || form === 5) {
        const size = form === 4 ? 8 : this.operandSize;
        const imm = form === 4 ? BigInt(this.fetch8()) : this.fetchImm(size);
        const a = this.readReg(0, size);
        const result = this.alu(group, a, imm, size);
        if (group !== 7) this.writeReg(0, size, result);
        return;
      }
    }
    if (opcode >= 0xd8 && opcode <= 0xdf) {
      // x87 浮点栈指令族。
      this.executeX87(opcode);
      return;
    }
    if (opcode >= 0x40 && opcode <= 0x47) { // INC r32/r16（不影响 CF）
      const reg = (opcode & 7) | this.rexB;
      const size = this.operandSize;
      const bits = BigInt(size);
      const value = this.readReg(reg, size);
      const result = BigInt.asUintN(size, value + 1n);
      this.writeReg(reg, size, result);
      this.zf = result === 0n ? 1 : 0;
      this.sf = (result >> (bits - 1n)) & 1n ? 1 : 0;
      this.pf = this.parityEven(result);
      this.of = value === (1n << bits) - 1n ? 1 : 0;
      return;
    }
    if (opcode >= 0x48 && opcode <= 0x4f) { // DEC r32/r16（不影响 CF）
      const reg = (opcode & 7) | this.rexB;
      const size = this.operandSize;
      const bits = BigInt(size);
      const value = this.readReg(reg, size);
      const result = BigInt.asUintN(size, value - 1n);
      this.writeReg(reg, size, result);
      this.zf = result === 0n ? 1 : 0;
      this.sf = (result >> (bits - 1n)) & 1n ? 1 : 0;
      this.pf = this.parityEven(result);
      this.of = value === 1n << (bits - 1n) ? 1 : 0;
      return;
    }
    switch (opcode) {
      case 0x50: case 0x51: case 0x52: case 0x53:
      case 0x54: case 0x55: case 0x56: case 0x57: {
        const reg = (opcode & 7) | this.rexB;
        if (this.bits === 64) this.push64(this.readReg(reg, 64));
        else this.push32(this.readReg(reg, 32));
        return;
      }
      case 0x58: case 0x59: case 0x5a: case 0x5b:
      case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        const reg = (opcode & 7) | this.rexB;
        const value = this.bits === 64 ? this.pop64() : BigInt(this.pop32());
        this.writeReg(reg, this.bits === 64 ? 64 : 32, value);
        return;
      }
      case 0x63: { // movsxd
        const info = this.modrm();
        const value = signExtend(this.readRm(32, info), 32);
        this.writeReg(info.reg, this.rexW ? 64 : 32, value);
        return;
      }
      case 0x68: {
        const value = BigInt(this.fetch32());
        if (this.bits === 64) this.push64(value);
        else this.push32(value);
        return;
      }
      case 0x6a: {
        const value = BigInt.asIntN(8, BigInt(this.fetch8()));
        if (this.bits === 64) this.push64(value);
        else this.push32(value);
        return;
      }
      case 0x69: {
        const info = this.modrm();
        const size = this.rexW ? 64 : this.operandSize;
        const imm = signExtend(this.fetchImm(32), 32);
        const value = signExtend(this.readRm(size, info), size) * imm;
        this.writeReg(info.reg, size, value);
        return;
      }
      case 0x6b: {
        const info = this.modrm();
        const size = this.rexW ? 64 : this.operandSize;
        const imm = signExtend(BigInt(this.fetch8()), 8);
        const value = signExtend(this.readRm(size, info), size) * imm;
        this.writeReg(info.reg, size, value);
        return;
      }
      case 0x80: case 0x81: case 0x83: { // group1
        const size = opcode === 0x80 ? 8 : (opcode === 0x83 ? this.operandSize : this.operandSize);
        const info = this.modrm();
        const immSize = opcode === 0x80 ? 8 : (opcode === 0x83 ? 8 : this.operandSize);
        const imm = signExtend(this.fetchImm(immSize), immSize);
        const op = info.reg & 7;
        const a = this.readRm(size, info);
        const result = this.alu(op, a, imm, size);
        if (op !== 7) this.writeRm(size, info, result);
        return;
      }
      case 0x84: case 0x85: {
        const size = opcode === 0x84 ? 8 : this.operandSize;
        const info = this.modrm();
        this.setFlagsLogic(this.readRm(size, info) & this.readReg(info.reg, size), size);
        return;
      }
      case 0x86: case 0x87: {
        const size = opcode === 0x86 ? 8 : this.operandSize;
        const info = this.modrm();
        const a = this.readRm(size, info);
        const b = this.readReg(info.reg, size);
        this.writeRm(size, info, b);
        this.writeReg(info.reg, size, a);
        return;
      }
      case 0x88: case 0x89: case 0x8a: case 0x8b: {
        const size = opcode === 0x88 || opcode === 0x8a ? 8 : this.operandSize;
        const info = this.modrm();
        if (opcode === 0x88 || opcode === 0x89) this.writeRm(size, info, this.readReg(info.reg, size));
        else this.writeReg(info.reg, size, this.readRm(size, info));
        return;
      }
      case 0x8d: { // lea
        const info = this.modrm();
        this.writeReg(info.reg, this.rexW ? 64 : 32, BigInt(info.addr));
        return;
      }
      case 0x90: case 0x91: case 0x92: case 0x93:
      case 0x94: case 0x95: case 0x96: case 0x97: {
        const reg = (opcode & 7) | this.rexB;
        const size = this.operandSize;
        const a = this.readReg(0, size);
        const b = this.readReg(reg, size);
        this.writeReg(0, size, b);
        this.writeReg(reg, size, a);
        return;
      }
      case 0x98: {
        if (this.operandSize === 16) this.writeReg(0, 16, signExtend(this.readReg(0, 8), 8));
        else if (this.operandSize === 32) this.writeReg(0, 32, signExtend(this.readReg(0, 16), 16));
        else this.writeReg(0, 64, signExtend(this.readReg(0, 32), 32));
        return;
      }
      case 0x99: {
        const size = this.operandSize;
        const src = this.readReg(0, size);
        const signed = signExtend(src, size);
        const high = signed < 0n ? maskFor(size) : 0n;
        this.writeReg(2, size, high);
        return;
      }
      case 0xa8: case 0xa9: {
        const size = opcode === 0xa8 ? 8 : this.operandSize;
        const imm = this.fetchImm(size);
        this.setFlagsLogic(this.readReg(0, size) & imm, size);
        return;
      }
      case 0xb0: case 0xb1: case 0xb2: case 0xb3:
      case 0xb4: case 0xb5: case 0xb6: case 0xb7: {
        const reg = (opcode & 7) | this.rexB;
        this.writeReg(reg, 8, BigInt(this.fetch8()));
        return;
      }
      case 0xb8: case 0xb9: case 0xba: case 0xbb:
      case 0xbc: case 0xbd: case 0xbe: case 0xbf: {
        const reg = (opcode & 7) | this.rexB;
        if (this.rexW) {
          this.writeReg(reg, 64, this.fetch64());
        } else if (this.operandSize === 16) {
          this.writeReg(reg, 16, BigInt(this.fetch16()));
        } else {
          this.writeReg(reg, 32, BigInt(this.fetch32()));
        }
        return;
      }
      case 0xc0: case 0xc1: case 0xd0: case 0xd1: case 0xd2: case 0xd3: {
        const size = opcode === 0xc0 || opcode === 0xd0 || opcode === 0xd2 ? 8 : this.operandSize;
        const info = this.modrm();
        const group = info.reg & 7;
        let count;
        if (opcode === 0xc0 || opcode === 0xc1) count = BigInt(this.fetch8()) & (this.rexW ? 63n : 31n);
        else if (opcode === 0xd0 || opcode === 0xd1) count = 1n;
        else count = this.readReg(1, 8) & (this.rexW ? 63n : 31n);
        const value = this.readRm(size, info);
        const result = this.shiftOp(group, value, count, size);
        // 移位组里 /7 是 SAR（与 ALU 组的 CMP 不同），结果一律回写。
        this.writeRm(size, info, result);
        return;
      }
      case 0xc2: {
        const bytes = this.fetch16();
        const ret = this.bits === 64 ? this.pop64() : BigInt(this.pop32());
        this.stackPointer = (this.stack + bytes) >>> 0;
        this.rip = Number(ret & MASK32) >>> 0;
        return;
      }
      case 0xc3: {
        const ret = this.bits === 64 ? this.pop64() : BigInt(this.pop32());
        this.rip = Number(ret & MASK32) >>> 0;
        return;
      }
      case 0xc6: case 0xc7: {
        const size = opcode === 0xc6 ? 8 : this.operandSize;
        const info = this.modrm();
        const imm = this.fetchImm(size);
        this.writeRm(size, info, imm);
        return;
      }
      case 0xe8: {
        const rel = BigInt.asIntN(32, BigInt(this.fetch32()));
        const target = BigInt(this.rip) + rel;
        if (this.bits === 64) this.push64(BigInt(this.rip));
        else this.push32(BigInt(this.rip));
        this.branchTo(target);
        return;
      }
      case 0xe9: {
        const rel = BigInt.asIntN(32, BigInt(this.fetch32()));
        this.branchTo(BigInt(this.rip) + rel);
        return;
      }
      case 0xeb: {
        const rel = BigInt.asIntN(8, BigInt(this.fetch8()));
        this.branchTo(BigInt(this.rip) + rel);
        return;
      }
      case 0xf6: case 0xf7: {
        const size = opcode === 0xf6 ? 8 : this.operandSize;
        const info = this.modrm();
        const group = info.reg & 7;
        if (group === 0 || group === 1) {
          const immSize = opcode === 0xf6 ? 8 : this.operandSize;
          const imm = this.fetchImm(immSize);
          this.setFlagsLogic(this.readRm(size, info) & imm, size);
          return;
        }
        const value = this.readRm(size, info);
        if (group === 2) {
          this.writeRm(size, info, ~value & maskFor(size));
          return;
        }
        if (group === 3) {
          const r = (-value) & maskFor(size);
          this.setFlagsSub(0n, value, r, size, false);
          this.writeRm(size, info, r);
          return;
        }
        const wide = size * 2 <= 64 ? size * 2 : 64;
        const mask = maskFor(size);
        if (group === 4) {
          // MUL r/m：EDX:EAX = EAX × r/m
          const product = this.readReg(0, size) * value;
          this.writeReg(0, size, product & mask);
          this.writeReg(2, size, (product >> BigInt(size)) & mask);
          this.cf = (product >> BigInt(size)) !== 0n ? 1 : 0;
          this.of = this.cf;
          return;
        }
        if (group === 5) {
          // IMUL r/m：EDX:EAX = EAX × r/m（有符号）
          const product = signExtend(this.readReg(0, size), size) * signExtend(value, size);
          this.writeReg(0, size, product & mask);
          this.writeReg(2, size, (product >> BigInt(size)) & mask);
          this.cf = (product & maskFor(wide)) !== product ? 1 : 0;
          this.of = this.cf;
          return;
        }
        if (group === 6) {
          if (value === 0n) throw new Error('x86 整数除零');
          const dividend = (this.readReg(2, size) << BigInt(size)) | this.readReg(0, size);
          this.writeReg(0, size, (dividend / value) & mask);
          this.writeReg(2, size, (dividend % value) & mask);
          return;
        }
        if (value === 0n) throw new Error('x86 整数除零');
        const dividend = signExtend((this.readReg(2, size) << BigInt(size)) | this.readReg(0, size), wide);
        const divisor = signExtend(value, size);
        this.writeReg(0, size, (dividend / divisor) & mask);
        this.writeReg(2, size, (dividend % divisor) & mask);
        return;
      }
      case 0xfe: {
        const info = this.modrm();
        const group = info.reg & 7;
        const value = this.readRm(8, info);
        if (group === 0) {
          const r = (value + 1n) & 0xffn;
          this.setFlagsAdd(value, 1n, r, 8, false);
          this.writeRm(8, info, r);
        } else if (group === 1) {
          const r = (value - 1n) & 0xffn;
          this.setFlagsSub(value, 1n, r, 8, false);
          this.writeRm(8, info, r);
        }
        return;
      }
      case 0xff: {
        const info = this.modrm();
        const group = info.reg & 7;
        const size = this.operandSize;
        if (group === 0 || group === 1) {
          const value = this.readRm(size, info);
          const r = group === 0 ? (value + 1n) & maskFor(size) : (value - 1n) & maskFor(size);
          if (group === 0) this.setFlagsAdd(value, 1n, r, size, false);
          else this.setFlagsSub(value, 1n, r, size, false);
          this.writeRm(size, info, r);
          return;
        }
        if (group === 2) {
          const target = this.readRm(size, info);
          if (this.bits === 64) this.push64(BigInt(this.rip));
          else this.push32(BigInt(this.rip));
          this.branchTo(target);
          return;
        }
        if (group === 4) {
          this.branchTo(this.readRm(size, info));
          return;
        }
        if (group === 6) {
          const value = this.readRm(size, info);
          if (this.bits === 64) this.push64(value);
          else this.push32(value);
          return;
        }
        return;
      }
      default:
        if (opcode >= 0x70 && opcode <= 0x7f) {
          const rel = BigInt.asIntN(8, BigInt(this.fetch8()));
          if (CONDITION[opcode & 0xf](this)) this.branchTo(BigInt(this.rip) + rel);
          return;
        }
        throw new Error(`未实现的 x86 指令 0x${opcode.toString(16)} @0x${(this.rip - 1).toString(16)}`);
    }
  }

  shiftOp(group, value, count, size) {
    const mask = maskFor(size);
    const bits = BigInt(size);
    if (count === 0n) return value & mask;
    if (count >= bits) {
      // x86 对移位次数的取模规则。
      count = count % bits;
      if (count === 0n) return value & mask;
    }
    switch (group) {
      case 0: { // rol
        const r = ((value << count) | (value >> (bits - count))) & mask;
        this.cf = r & 1n ? 1 : 0;
        this.of = ((r >> (bits - 1n)) & 1n) !== ((r >> (bits - 2n)) & 1n) ? 1 : 0;
        return r;
      }
      case 1: { // ror
        const r = ((value >> count) | (value << (bits - count))) & mask;
        this.cf = (r >> (bits - 1n)) & 1n ? 1 : 0;
        this.of = ((r >> (bits - 1n)) & 1n) !== ((r >> (bits - 2n)) & 1n) ? 1 : 0;
        return r;
      }
      case 4: { // shl
        const r = (value << count) & mask;
        this.cf = (value >> (bits - count)) & 1n ? 1 : 0;
        this.of = ((r >> (bits - 1n)) & 1n) !== ((r >> (bits - 2n)) & 1n) ? 1 : 0;
        return r;
      }
      case 5: { // shr
        const r = (value >> count) & mask;
        this.cf = (value >> (count - 1n)) & 1n ? 1 : 0;
        this.of = (value >> (bits - 1n)) & 1n ? 1 : 0;
        return r;
      }
      case 7: { // sar
        const signed = signExtend(value, size);
        const r = BigInt.asUintN(size, signed >> count);
        this.cf = (signed >> (count - 1n)) & 1n ? 1 : 0;
        this.of = 0;
        return r;
      }
      default:
        throw new Error(`未实现的 x86 移位指令组 ${group}`);
    }
  }

  /**
   * 0F 38 映射：SSSE3 的 pshufb/phadd/pmaddubsw/pabs/psign/pmulhrsw 与 SSE4.1 pmulld。
   *
   * 这里用 DataView 按元素读写，避免每条指令自己拼字节；寄存器窗口只有 16 字节，
   * `dst`/`src` 都是拷贝，写完统一由 sseWrite 落回。
   */
  execute0F38(opcode) {
    const info = this.modrm();
    const dst = this.sseDstBytes(info.reg);
    const src = this.sseBytes(info);
    const out = new Uint8Array(16);
    const dv = new DataView(dst.buffer, dst.byteOffset, 16);
    const sv = new DataView(src.buffer, src.byteOffset, 16);
    const ov = new DataView(out.buffer);
    const clamp16 = (value) => Math.max(-32768, Math.min(32767, value));
    switch (opcode) {
      case 0x00: { // pshufb：控制字节最高位为 1 时写 0
        for (let i = 0; i < 16; i += 1) {
          const control = src[i];
          out[i] = control & 0x80 ? 0 : dst[control & 0x0f];
        }
        break;
      }
      case 0x01: { // phaddw：相邻 16 位相加（目标 4 个 + 源 4 个，溢出按 16 位回绕）
        for (let i = 0; i < 4; i += 1) ov.setInt16(i * 2, dv.getInt16(i * 4, true) + dv.getInt16(i * 4 + 2, true), true);
        for (let i = 0; i < 4; i += 1) ov.setInt16(8 + i * 2, sv.getInt16(i * 4, true) + sv.getInt16(i * 4 + 2, true), true);
        break;
      }
      case 0x02: { // phaddd
        for (let i = 0; i < 2; i += 1) ov.setInt32(i * 4, (dv.getInt32(i * 8, true) + dv.getInt32(i * 8 + 4, true)) | 0, true);
        for (let i = 0; i < 2; i += 1) ov.setInt32(8 + i * 4, (sv.getInt32(i * 8, true) + sv.getInt32(i * 8 + 4, true)) | 0, true);
        break;
      }
      case 0x04: { // pmaddubsw：目标无符号字节 × 源有符号字节，成对相加并饱和到 int16
        for (let i = 0; i < 8; i += 1) {
          const sum = dst[i * 2] * sv.getInt8(i * 2) + dst[i * 2 + 1] * sv.getInt8(i * 2 + 1);
          ov.setInt16(i * 2, clamp16(sum), true);
        }
        break;
      }
      case 0x05: { // phsubw（同样按 16 位回绕）
        for (let i = 0; i < 4; i += 1) ov.setInt16(i * 2, dv.getInt16(i * 4, true) - dv.getInt16(i * 4 + 2, true), true);
        for (let i = 0; i < 4; i += 1) ov.setInt16(8 + i * 2, sv.getInt16(i * 4, true) - sv.getInt16(i * 4 + 2, true), true);
        break;
      }
      case 0x06: { // phsubd
        for (let i = 0; i < 2; i += 1) ov.setInt32(i * 4, (dv.getInt32(i * 8, true) - dv.getInt32(i * 8 + 4, true)) | 0, true);
        for (let i = 0; i < 2; i += 1) ov.setInt32(8 + i * 4, (sv.getInt32(i * 8, true) - sv.getInt32(i * 8 + 4, true)) | 0, true);
        break;
      }
      case 0x08: case 0x09: case 0x0a: { // psignb / psignw / psignd
        const bytes = opcode === 0x08 ? 1 : opcode === 0x09 ? 2 : 4;
        const get = bytes === 1 ? (view, i) => view.getInt8(i)
          : bytes === 2 ? (view, i) => view.getInt16(i, true) : (view, i) => view.getInt32(i, true);
        const set = bytes === 1 ? (view, i, v) => view.setInt8(i, v)
          : bytes === 2 ? (view, i, v) => view.setInt16(i, v, true) : (view, i, v) => view.setInt32(i, v, true);
        for (let i = 0; i < 16; i += bytes) {
          const sign = get(sv, i);
          set(ov, i, sign < 0 ? -get(dv, i) : sign === 0 ? 0 : get(dv, i));
        }
        break;
      }
      case 0x0b: { // pmulhrsw：((a*b >> 14) + 1) >> 1，结果饱和
        for (let i = 0; i < 8; i += 1) {
          const product = dv.getInt16(i * 2, true) * sv.getInt16(i * 2, true);
          ov.setInt16(i * 2, clamp16((product >> 14) + 1 >> 1), true);
        }
        break;
      }
      case 0x1c: case 0x1d: case 0x1e: { // pabsb / pabsw / pabsd
        const bytes = opcode === 0x1c ? 1 : opcode === 0x1d ? 2 : 4;
        for (let i = 0; i < 16; i += bytes) {
          const value = bytes === 1 ? dv.getInt8(i) : bytes === 2 ? dv.getInt16(i, true) : dv.getInt32(i, true);
          const absolute = Math.abs(value);
          if (bytes === 1) ov.setInt8(i, absolute);
          else if (bytes === 2) ov.setInt16(i, absolute, true);
          else ov.setInt32(i, absolute | 0, true);
        }
        break;
      }
      case 0x10: case 0x14: case 0x15: { // pblendvb / blendvps / blendvpd（隐式 xmm0 掩码）
        const mask = this.sseDstBytes(0);
        const elem = opcode === 0x10 ? 1 : opcode === 0x14 ? 4 : 8;
        for (let i = 0; i < 16; i += elem) {
          const selected = mask[i + elem - 1] & 0x80;
          for (let j = 0; j < elem; j += 1) out[i + j] = selected ? src[i + j] : dst[i + j];
        }
        break;
      }
      case 0xf0: case 0xf1: { // crc32b / crc32w/l/q
        if (this.repPrefix !== 0xf2) throw new Error(`未知的 x86 0F 38 指令 0x${opcode.toString(16)}`);
        const srcBits = opcode === 0xf0 ? 8 : this.operandSizeOverride ? 16 : this.rexW ? 64 : 32;
        const src = this.readRm(srcBits, info);
        let value = BigInt.asUintN(srcBits, src);
        let crc = Number(this.readReg(info.reg, 32) & 0xffffffffn) >>> 0;
        for (let i = 0; i < srcBits / 8; i += 1) {
          crc = crc32cByte(crc, Number(value & 0xffn));
          value >>= 8n;
        }
        const dstBits = this.rexW ? 64 : 32;
        this.writeReg(info.reg, dstBits, BigInt(crc));
        break;
      }
      case 0x2a: { // movntdqa：非临时对齐加载
        out.set(src);
        break;
      }
      case 0x17: { // ptest
        let andAll = 0;
        let andnAll = 0;
        for (let i = 0; i < 16; i += 1) {
          andAll |= dst[i] & src[i];
          andnAll |= (~dst[i] & 0xff) & src[i];
        }
        this.zf = andAll === 0 ? 1 : 0;
        this.cf = andnAll === 0 ? 1 : 0;
        break;
      }
      case 0x28: { // pmuldq：偶数 32 位 lane 的有符号 64 位乘积
        for (let i = 0; i < 2; i += 1) {
          ov.setBigInt64(i * 8, BigInt(dv.getInt32(i * 8, true)) * BigInt(sv.getInt32(i * 8, true)), true);
        }
        break;
      }
      case 0x2b: { // packusdw：有符号 dword 饱和到无符号 word
        for (let i = 0; i < 4; i += 1) {
          ov.setUint16(i * 2, Math.max(0, Math.min(65535, dv.getInt32(i * 4, true))), true);
          ov.setUint16(8 + i * 2, Math.max(0, Math.min(65535, sv.getInt32(i * 4, true))), true);
        }
        break;
      }
      case 0x37: { // pcmpgtq：有符号 64 位比较
        for (let i = 0; i < 2; i += 1) {
          const greater = dv.getBigInt64(i * 8, true) > sv.getBigInt64(i * 8, true);
          ov.setBigUint64(i * 8, greater ? 0xffffffffffffffffn : 0n, true);
        }
        break;
      }
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25:
      case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: { // SSE4.1 pmovsx/pmovzx
        const signedExt = opcode < 0x30;
        const kind = opcode & 0x0f;
        const meta = [
          [8, 1, 2, 8], [4, 1, 4, 4], [2, 1, 8, 2],
          [8, 2, 4, 4], [4, 2, 8, 2], [8, 4, 8, 2],
        ][kind];
        const [, srcElem, dstElem, count] = meta;
        const get = srcElem === 1
          ? (v, i) => signedExt ? v.getInt8(i) : v.getUint8(i)
          : srcElem === 2
            ? (v, i) => signedExt ? v.getInt16(i, true) : v.getUint16(i, true)
            : (v, i) => signedExt ? v.getInt32(i, true) : v.getUint32(i, true);
        for (let i = 0; i < count; i += 1) {
          const value = get(sv, i * srcElem);
          if (dstElem === 2) signedExt ? ov.setInt16(i * 2, value, true) : ov.setUint16(i * 2, value, true);
          else if (dstElem === 4) signedExt ? ov.setInt32(i * 4, value, true) : ov.setUint32(i * 4, value, true);
          else signedExt ? ov.setBigInt64(i * 8, BigInt(value), true) : ov.setBigUint64(i * 8, BigInt(value), true);
        }
        break;
      }
      case 0x38: case 0x39: case 0x3a: case 0x3b:
      case 0x3c: case 0x3d: case 0x3e: case 0x3f: { // SSE4.1 有/无符号 byte/word/dword 最小/最大值
        const bytes = (opcode === 0x38 || opcode === 0x3c) ? 1
          : (opcode === 0x3a || opcode === 0x3e) ? 2 : 4;
        const signed = opcode === 0x38 || opcode === 0x39 || opcode === 0x3c || opcode === 0x3d;
        const isMin = opcode <= 0x3b;
        const get = bytes === 1
          ? (v, i) => signed ? v.getInt8(i) : v.getUint8(i)
          : bytes === 2
            ? (v, i) => signed ? v.getInt16(i, true) : v.getUint16(i, true)
            : (v, i) => signed ? v.getInt32(i, true) : v.getUint32(i, true);
        const set = bytes === 1
          ? (v, i, x) => (signed ? v.setInt8(i, x) : v.setUint8(i, x))
          : bytes === 2
            ? (v, i, x) => (signed ? v.setInt16(i, x, true) : v.setUint16(i, x, true))
            : (v, i, x) => (signed ? v.setInt32(i, x, true) : v.setUint32(i, x, true));
        for (let i = 0; i < 16; i += bytes) {
          const x = get(dv, i);
          const y = get(sv, i);
          set(ov, i, isMin ? Math.min(x, y) : Math.max(x, y));
        }
        break;
      }
      case 0x40: { // pmulld：32 位乘法的低 32 位
        for (let i = 0; i < 4; i += 1) {
          ov.setInt32(i * 4, Math.imul(dv.getInt32(i * 4, true), sv.getInt32(i * 4, true)), true);
        }
        break;
      }
      default:
        throw new Error(`未知的 x86 0F 38 指令 0x${opcode.toString(16)}`);
    }
    this.sseWrite(info.reg, out);
  }

  /** 0F 3A 映射：pblendw（SSE4.1）与 palignr（SSSE3）。 */
  execute0F3A(opcode) {
    const info = this.modrm();
    const dst = this.sseDstBytes(info.reg);
    const src = this.sseBytes(info);
    const imm = this.fetch8();
    const out = new Uint8Array(16);
    switch (opcode) {
      case 0x08: case 0x09: case 0x0a: case 0x0b: { // roundps/pd/ss/sd
        const isDouble = opcode === 0x09 || opcode === 0x0b;
        const scalar = opcode === 0x0a || opcode === 0x0b;
        const elem = isDouble ? 8 : 4;
        const sv = new DataView(src.buffer, src.byteOffset, src.byteLength);
        const ov = new DataView(out.buffer);
        if (scalar) out.set(dst);
        const lanes = scalar ? 1 : 16 / elem;
        for (let i = 0; i < lanes; i += 1) {
          const v = isDouble ? sv.getFloat64(i * 8, true) : sv.getFloat32(i * 4, true);
          const r = roundFloat(v, imm & 3);
          if (isDouble) ov.setFloat64(i * 8, r, true); else ov.setFloat32(i * 4, r, true);
        }
        break;
      }
      case 0x17: { // extractps：从 reg 源取 dword 写入 rm 的 GPR/内存
        const dv = new DataView(dst.buffer, dst.byteOffset, dst.byteLength);
        this.writeRm(32, info, BigInt(dv.getUint32((imm & 3) * 4, true)));
        break;
      }
      case 0x21: { // insertps：复制 dst 后插入 src 的一个 dword，再按 imm 低位清零
        out.set(dst);
        const dstIdx = (imm >>> 4) & 3;
        const srcIdx = (imm >>> 6) & 3;
        out.set(src.subarray(srcIdx * 4, srcIdx * 4 + 4), dstIdx * 4);
        for (let i = 0; i < 4; i += 1) if (imm & (1 << i)) out.fill(0, i * 4, i * 4 + 4);
        break;
      }
      case 0x0e: { // pblendw：按 imm8 的位选源的 16 位元素
        for (let i = 0; i < 8; i += 1) {
          const fromSrc = (imm >> i) & 1;
          const offset = i * 2;
          out[offset] = fromSrc ? src[offset] : dst[offset];
          out[offset + 1] = fromSrc ? src[offset + 1] : dst[offset + 1];
        }
        break;
      }
      case 0x0f: { // palignr：dst 是高 16 字节、src 是低 16 字节，右移 imm8 字节后取低 16
        for (let i = 0; i < 16; i += 1) {
          const index = i + imm;
          out[i] = index < 16 ? src[index] : dst[index - 16];
        }
        break;
      }
      default:
        throw new Error(`未知的 x86 0F 3A 指令 0x${opcode.toString(16)}`);
    }
    this.sseWrite(info.reg, out);
  }

  execute0F(opcode) {
    if (this.repPrefix === 0xf3 && (opcode === 0xb8 || opcode === 0xbc || opcode === 0xbd)) {
      const info = this.modrm();
      const size = this.rexW ? 64 : this.operandSize;
      const u = BigInt.asUintN(size, this.readRm(size, info));
      let result;
      if (opcode === 0xb8) { // popcnt
        let x = u; let count = 0;
        while (x !== 0n) { count += Number(x & 1n); x >>= 1n; }
        result = count;
        this.zf = result === 0 ? 1 : 0;
        this.cf = 0;
      } else if (opcode === 0xbc) { // tzcnt
        if (u === 0n) { result = size; this.cf = 1; } else {
          let idx = 0;
          while (((u >> BigInt(idx)) & 1n) === 0n) idx += 1;
          result = idx; this.cf = 0;
        }
        this.zf = result === 0 ? 1 : 0;
      } else { // lzcnt
        if (u === 0n) { result = size; this.cf = 1; } else {
          result = size - u.toString(2).length; this.cf = 0;
        }
        this.zf = result === 0 ? 1 : 0;
      }
      this.writeReg(info.reg, size, BigInt(result));
      return;
    }
    if (opcode === 0x38) {
      // 三字节 opcode（0F 38 /0）：SSSE3 与部分 SSE4.1 打包指令。
      this.execute0F38(this.fetch8());
      return;
    }
    if (opcode === 0x3a) {
      // 三字节 opcode（0F 3A /0）：带 imm8 的 SSE4.1 指令。
      this.execute0F3A(this.fetch8());
      return;
    }
    if (opcode === 0x1e) {
      // ENDBR64 / ENDBR32（CET 间接跳转目标标记）以及 NOP 变体：整体当空操作。
      const info = this.modrm();
      void info;
      return;
    }
    if (opcode >= 0x80 && opcode <= 0x8f) {
      const rel = BigInt.asIntN(32, BigInt(this.fetch32()));
      if (CONDITION[opcode & 0xf](this)) this.branchTo(BigInt(this.rip) + rel);
      return;
    }
    if (opcode >= 0x90 && opcode <= 0x9f) {
      const info = this.modrm();
      this.writeRm(8, info, CONDITION[opcode & 0xf](this) ? 1n : 0n);
      return;
    }
    if (opcode >= 0x40 && opcode <= 0x4f) {
      // 0F 40..4F = CMOVcc
      const size = this.rexW ? 64 : this.operandSize;
      const info = this.modrm();
      if (CONDITION[opcode & 0xf](this)) this.writeReg(info.reg, size, this.readRm(size, info));
      return;
    }
    const size = this.rexW ? 64 : this.operandSize;
    switch (opcode) {
      case 0x05: { // syscall
        this.runtime?.onSupervisorCall?.(0, this);
        return;
      }
      case 0x0b: throw new Error('x86 ud2 指令');
      case 0x1f: { // 多字节 nop
        this.modrm();
        return;
      }
      case 0x31: { // rdtsc
        const ns = this.runtime?.virtualNowNs?.(this) ?? 0;
        this.writeReg(0, 32, BigInt(ns / 3) & MASK32);
        this.writeReg(2, 32, BigInt(Math.floor(ns / 3 / 0x100000000)) & MASK32);
        return;
      }
      case 0xa3: { // bt
        const info = this.modrm();
        const value = this.readRm(size, info);
        const bit = Number(this.readReg(info.reg, size) & BigInt(size - 1));
        this.cf = (value >> BigInt(bit)) & 1n ? 1 : 0;
        return;
      }
      case 0xa4: case 0xa5: case 0xac: case 0xad: { // shld / shrd
        const info = this.modrm();
        const bits = BigInt(size);
        const mask = maskFor(size);
        // 移位数取模：32 位取 5 位，64 位取 6 位。
        const countMask = size === 64 ? 0x3f : 0x1f;
        const count = (opcode === 0xa5 || opcode === 0xad
          ? Number(this.readReg(1, 8))
          : this.fetch8()) & countMask;
        if (count === 0) return;
        const dst = this.readRm(size, info);
        const src = this.readReg(info.reg, size);
        const shift = BigInt(count);
        let result;
        let cf;
        if (opcode === 0xa4 || opcode === 0xa5) { // shld
          result = ((dst << shift) | (src >> (bits - shift))) & mask;
          cf = (dst >> (bits - shift)) & 1n ? 1 : 0;
        } else { // shrd
          result = ((dst >> shift) | (src << (bits - shift))) & mask;
          cf = (dst >> (shift - 1n)) & 1n ? 1 : 0;
        }
        this.writeRm(size, info, result);
        this.cf = cf;
        this.zf = result === 0n ? 1 : 0;
        this.sf = (result >> (bits - 1n)) & 1n ? 1 : 0;
        this.of = ((result >> (bits - 1n)) & 1n) !== BigInt(cf) ? 1 : 0;
        return;
      }
      case 0xab: { // bts
        const info = this.modrm();
        const value = this.readRm(size, info);
        const bit = Number(this.readReg(info.reg, size) & BigInt(size - 1));
        this.cf = (value >> BigInt(bit)) & 1n ? 1 : 0;
        this.writeRm(size, info, value | (1n << BigInt(bit)));
        return;
      }
      case 0xb6: case 0xb7: { // movzx
        const info = this.modrm();
        const srcSize = opcode === 0xb6 ? 8 : 16;
        this.writeReg(info.reg, size, this.readRm(srcSize, info));
        return;
      }
      case 0xbe: case 0xbf: { // movsx
        const info = this.modrm();
        const srcSize = opcode === 0xbe ? 8 : 16;
        this.writeReg(info.reg, size, signExtend(this.readRm(srcSize, info), srcSize));
        return;
      }
      case 0xaf: { // imul r, r/m
        const info = this.modrm();
        const wide = size * 2 <= 64 ? size * 2 : 64;
        const r = signExtend(this.readReg(info.reg, size), size) * signExtend(this.readRm(size, info), size);
        this.writeReg(info.reg, size, r);
        this.cf = (r & maskFor(wide)) !== r ? 1 : 0;
        this.of = this.cf;
        return;
      }
      case 0xb0: { // cmpxchg
        const info = this.modrm();
        const acc = this.readReg(0, size);
        const value = this.readRm(size, info);
        this.setFlagsSub(acc, value, (acc - value) & maskFor(size), size, false);
        if (acc === value) this.writeRm(size, info, this.readReg(2, size));
        else this.writeReg(0, size, value);
        return;
      }
      case 0xc8: case 0xc9: case 0xca: case 0xcb:
      case 0xcc: case 0xcd: case 0xce: case 0xcf: { // bswap
        const reg = (opcode & 7) | this.rexB;
        const value = this.readReg(reg, 32);
        const swapped = ((value & 0xffn) << 24n) | ((value & 0xff00n) << 8n)
          | ((value >> 8n) & 0xff00n) | ((value >> 24n) & 0xffn);
        this.writeReg(reg, 32, swapped);
        return;
      }
      case 0x10: case 0x11: { // movups / movupd / movss / movsd
        const info = this.modrm();
        const type = this.sseType();
        const width = type === 'sd' ? 8 : type === 'ss' ? 4 : 16;
        if (opcode === 0x10) {
          if (width === 16) {
            if (info.isReg) this.copyXmm(info.reg, info.rm, 16);
            else this.loadXmm(info.reg, info.addr, 16);
          } else if (width === 8) {
            if (info.isReg) this.xmmU64[info.reg * 2] = this.xmmU64[info.rm * 2];
            else this.xmmU64[info.reg * 2] = this.readU64(info.addr);
          } else {
            if (info.isReg) this.xmmU32[info.reg * 4] = this.xmmU32[info.rm * 4];
            else this.xmmU32[info.reg * 4] = this.readU32(info.addr);
          }
        } else if (width === 16) {
          if (info.isReg) this.copyXmm(info.rm, info.reg, 16);
          else this.storeXmm(info.reg, info.addr, 16);
        } else if (width === 8) {
          if (info.isReg) this.xmmU64[info.rm * 2] = this.xmmU64[info.reg * 2];
          else this.writeU64(info.addr, this.xmmU64[info.reg * 2]);
        } else {
          if (info.isReg) this.xmmU32[info.rm * 4] = this.xmmU32[info.reg * 4];
          else this.writeU32(info.addr, this.xmmU32[info.reg * 4]);
        }
        return;
      }
      case 0x28: case 0x29: { // movaps / movapd / movdqa / movdqu
        const info = this.modrm();
        if (opcode === 0x28) {
          if (info.isReg) this.copyXmm(info.reg, info.rm, 16);
          else this.loadXmm(info.reg, info.addr, 16);
        } else if (info.isReg) {
          this.copyXmm(info.rm, info.reg, 16);
        } else {
          this.storeXmm(info.reg, info.addr, 16);
        }
        return;
      }
      case 0x2a: { // cvtsi2ss / cvtsi2sd
        const info = this.modrm();
        const value = Number(signExtend(this.readRm(32, info), 32));
        if (this.sseType() === 'sd') this.xmmF64[info.reg * 2] = value;
        else this.xmmF32[info.reg * 4] = value;
        return;
      }
      case 0x2c: case 0x2d: { // cvttsd2si / cvtsd2si
        const info = this.modrm();
        const type = this.sseType();
        const value = type === 'sd'
          ? (info.isReg ? this.xmmF64[info.rm * 2] : this.memory.readF64(info.addr))
          : (info.isReg ? this.xmmF32[info.rm * 4] : this.memory.readF32(info.addr));
        this.writeReg(info.reg, this.rexW ? 64 : 32, BigInt(Math.trunc(value)));
        return;
      }
      case 0x2e: case 0x2f: { // ucomiss / comiss / ucomisd / comisd
        const info = this.modrm();
        const type = this.sseType();
        const isDouble = type === 'sd' || type === 'pd';
        const a = isDouble ? this.xmmF64[info.reg * 2] : this.xmmF32[info.reg * 4];
        const b = isDouble
          ? (info.isReg ? this.xmmF64[info.rm * 2] : this.memory.readF64(info.addr))
          : (info.isReg ? this.xmmF32[info.rm * 4] : this.memory.readF32(info.addr));
        this.setFPCompare(a, b);
        return;
      }
      case 0x51: { // sqrtps / sqrtpd / sqrtss / sqrtsd
        const info = this.modrm();
        const type = this.sseType();
        const isDouble = type === 'sd' || type === 'pd';
        const isScalar = type === 'ss' || type === 'sd';
        const width = isDouble ? 8 : 4;
        const count = isScalar ? 1 : 16 / width;
        for (let i = 0; i < count; i += 1) {
          const src = isDouble
            ? (info.isReg ? this.xmmF64[info.rm * 2 + i] : this.memory.readF64(info.addr + i * 8))
            : (info.isReg ? this.xmmF32[info.rm * 4 + i] : this.memory.readF32(info.addr + i * 4));
          if (isDouble) this.xmmF64[info.reg * 2 + i] = Math.sqrt(src);
          else this.xmmF32[info.reg * 4 + i] = Math.sqrt(src);
        }
        return;
      }
      case 0x54: case 0x55: case 0x56: case 0x57: { // andps / andnps / orps / xorps
        // 这四条是整条 128 位的按位运算，不能走 xmmF32/xmmF64 视图：
        // 浮点视图会把位模式解释成小数，`&` 时再 ToInt32，符号位/尾数全丢。
        const info = this.modrm();
        const dstBase = info.reg * 4;
        const srcBase = info.isReg ? info.rm * 4 : -1;
        for (let i = 0; i < 4; i += 1) {
          const dst = this.xmmU32[dstBase + i];
          const src = srcBase >= 0 ? this.xmmU32[srcBase + i] : this.readU32(info.addr + i * 4);
          let out;
          if (opcode === 0x54) out = dst & src;
          else if (opcode === 0x55) out = ~dst & src;
          else if (opcode === 0x56) out = dst | src;
          else out = dst ^ src;
          this.xmmU32[dstBase + i] = out >>> 0;
        }
        return;
      }
      case 0x58: case 0x59: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        // add / mul / sub / min / div / max（标量与打包浮点）
        const info = this.modrm();
        const type = this.sseType();
        const isDouble = type === 'sd' || type === 'pd';
        const isScalar = type === 'ss' || type === 'sd';
        const width = isDouble ? 8 : 4;
        const count = isScalar ? 1 : 16 / width;
        for (let i = 0; i < count; i += 1) {
          const a = isDouble ? this.xmmF64[info.reg * 2 + i] : this.xmmF32[info.reg * 4 + i];
          const b = isDouble
            ? (info.isReg ? this.xmmF64[info.rm * 2 + i] : this.memory.readF64(info.addr + i * 8))
            : (info.isReg ? this.xmmF32[info.rm * 4 + i] : this.memory.readF32(info.addr + i * 4));
          let out;
          if (opcode === 0x58) out = a + b;
          else if (opcode === 0x59) out = a * b;
          else if (opcode === 0x5c) out = a - b;
          else if (opcode === 0x5d) out = Math.min(a, b);
          else if (opcode === 0x5e) out = a / b;
          else out = Math.max(a, b);
          if (isDouble) this.xmmF64[info.reg * 2 + i] = out;
          else this.xmmF32[info.reg * 4 + i] = out;
        }
        return;
      }
      case 0x5a: { // cvtss2sd / cvtsd2ss
        const info = this.modrm();
        if (this.operandSizeOverride) this.xmmF64[info.reg * 2] = this.xmmF32[info.reg * 4];
        else this.xmmF32[info.reg * 4] = this.xmmF64[info.reg * 2];
        return;
      }
      case 0x6f: case 0x7f: { // movdqa / movdqu（加载与存储）
        const info = this.modrm();
        if (opcode === 0x6f) {
          if (info.isReg) this.copyXmm(info.reg, info.rm, 16);
          else this.loadXmm(info.reg, info.addr, 16);
        } else if (info.isReg) {
          this.copyXmm(info.rm, info.reg, 16);
        } else {
          this.storeXmm(info.reg, info.addr, 16);
        }
        return;
      }
      case 0x50: { // movmskps / movmskpd
        const info = this.modrm();
        const double = this.operandSizeOverride && this.repPrefix === 0;
        let mask = 0;
        for (let i = 0; i < (double ? 2 : 4); i += 1) {
          if (this.xmmU32[info.rm * 4 + i * (double ? 2 : 1)] >>> 31) mask |= 1 << i;
        }
        this.writeReg(info.reg, this.rexW ? 64 : 32, BigInt(mask));
        return;
      }
      case 0x5b: { // cvtdq2ps / cvtps2dq / cvttps2dq
        const info = this.modrm();
        const src = this.sseBytes(info);
        const srcView = new DataView(src.buffer);
        const out = new Uint8Array(16);
        const outView = new DataView(out.buffer);
        if (!this.operandSizeOverride && this.repPrefix === 0) {
          for (let i = 0; i < 4; i += 1) outView.setFloat32(i * 4, srcView.getInt32(i * 4, true), true);
        } else {
          const truncate = this.repPrefix === 0xf3;
          for (let i = 0; i < 4; i += 1) {
            const f = srcView.getFloat32(i * 4, true);
            let value;
            if (Number.isNaN(f)) value = -0x80000000;
            else if (!Number.isFinite(f)) value = f > 0 ? 0x7fffffff : -0x80000000;
            else value = truncate ? Math.trunc(f) : Math.round(f);
            outView.setInt32(i * 4, value, true);
          }
        }
        this.sseWrite(info.reg, out);
        return;
      }
      case 0x70: { // pshufd / pshuflw / pshufhw
        const info = this.modrm();
        const imm = Number(this.fetch8());
        const dst = this.sseDstBytes(info.reg);
        const out = dst.slice();
        if (this.repPrefix === 0) {
          for (let i = 0; i < 4; i += 1) {
            const index = (imm >> (i * 2)) & 3;
            out.set(dst.subarray(index * 4, index * 4 + 4), i * 4);
          }
        } else {
          const base = this.repPrefix === 0xf2 ? 0 : 8;
          for (let i = 0; i < 4; i += 1) {
            const index = (imm >> (i * 2)) & 3;
            out.set(dst.subarray(base + index * 2, base + index * 2 + 2), base + i * 2);
          }
        }
        this.sseWrite(info.reg, out);
        return;
      }
      case 0x14: case 0x15: { // unpcklps / unpckhps / unpcklpd / unpckhpd
        const info = this.modrm();
        this.sseUnpack(info, this.operandSizeOverride ? 8 : 4, opcode === 0x15);
        return;
      }
      case 0xc6: { // shufps / shufpd
        const info = this.modrm();
        const imm = Number(this.fetch8());
        const dst = this.sseDstBytes(info.reg);
        const src = this.sseBytes(info);
        const out = new Uint8Array(16);
        if (this.operandSizeOverride) {
          for (let i = 0; i < 2; i += 1) {
            const pick = (imm >> i) & 1;
            out.set((pick ? src : dst).subarray(i * 8, i * 8 + 8), i * 8);
          }
        } else {
          const picks = [imm & 3, (imm >> 2) & 3, 4 + ((imm >> 4) & 3), 4 + ((imm >> 6) & 3)];
          picks.forEach((index, i) => {
            const from = index >= 4 ? src : dst;
            const at = (index & 3) * 4;
            out.set(from.subarray(at, at + 4), i * 4);
          });
        }
        this.sseWrite(info.reg, out);
        return;
      }
      case 0x71: case 0x72: case 0x73: { // psrl / psra / psll（立即数形式）
        const info = this.modrm();
        const count = Number(this.fetch8());
        const sub = info.reg & 7;
        if (opcode === 0x73 && (sub === 3 || sub === 7)) { // psrldq / pslldq
          const dst = this.sseDstBytes(info.rm);
          const out = new Uint8Array(16);
          const shift = Math.min(count, 16);
          if (sub === 7) out.set(dst.subarray(0, 16 - shift), shift);
          else out.set(dst.subarray(shift), 0);
          this.sseWrite(info.rm, out);
          return;
        }
        const elemBytes = opcode === 0x71 ? 2 : opcode === 0x72 ? 4 : 8;
        const kind = sub === 2 ? 'r' : sub === 4 ? 'a' : sub === 6 ? 'l' : null;
        if (!kind) throw new Error(`未实现的 x86 打包移位 0x0f ${opcode.toString(16)} /${sub} @0x${(this.rip - 2).toString(16)}`);
        this.sseShiftImm({ reg: info.rm }, elemBytes, kind, count);
        return;
      }
      case 0xfc: case 0xfd: case 0xfe: { // paddb / paddw / paddd
        const info = this.modrm();
        const mask = (1n << BigInt(opcode === 0xfc ? 8 : opcode === 0xfd ? 16 : 32)) - 1n;
        this.sseElem(info, opcode === 0xfc ? 1 : opcode === 0xfd ? 2 : 4, (a, b) => (a + b) & mask);
        return;
      }
      case 0xf8: case 0xf9: case 0xfa: { // psubb / psubw / psubd
        const info = this.modrm();
        const mask = (1n << BigInt(opcode === 0xf8 ? 8 : opcode === 0xf9 ? 16 : 32)) - 1n;
        this.sseElem(info, opcode === 0xf8 ? 1 : opcode === 0xf9 ? 2 : 4, (a, b) => (a - b) & mask);
        return;
      }
      case 0xd4: { // paddq
        const info = this.modrm();
        this.sseElem(info, 8, (a, b) => a + b);
        return;
      }
      case 0xfb: { // psubq
        const info = this.modrm();
        this.sseElem(info, 8, (a, b) => a - b);
        return;
      }
      case 0xec: { // paddsb
        const info = this.modrm();
        this.sseSaturating(info, 1, true, true);
        return;
      }
      case 0xed: { // paddsw
        const info = this.modrm();
        this.sseSaturating(info, 2, true, true);
        return;
      }
      case 0xe8: { // psubsb
        const info = this.modrm();
        this.sseSaturating(info, 1, true, false);
        return;
      }
      case 0xe9: { // psubsw
        const info = this.modrm();
        this.sseSaturating(info, 2, true, false);
        return;
      }
      case 0xdc: { // paddusb
        const info = this.modrm();
        this.sseSaturating(info, 1, false, true);
        return;
      }
      case 0xdd: { // paddusw
        const info = this.modrm();
        this.sseSaturating(info, 2, false, true);
        return;
      }
      case 0xd8: { // psubusb
        const info = this.modrm();
        this.sseSaturating(info, 1, false, false);
        return;
      }
      case 0xd9: { // psubusw
        const info = this.modrm();
        this.sseSaturating(info, 2, false, false);
        return;
      }
      case 0x74: case 0x75: case 0x76: { // pcmpeqb / pcmpeqw / pcmpeqd
        const info = this.modrm();
        const bytes = opcode === 0x74 ? 1 : opcode === 0x75 ? 2 : 4;
        const full = (1n << BigInt(bytes * 8)) - 1n;
        this.sseElem(info, bytes, (a, b) => (a === b ? full : 0n));
        return;
      }
      case 0x64: case 0x65: case 0x66: { // pcmpgtb / pcmpgtw / pcmpgtd
        const info = this.modrm();
        const bytes = opcode === 0x64 ? 1 : opcode === 0x65 ? 2 : 4;
        const bits = bytes * 8;
        const full = (1n << BigInt(bits)) - 1n;
        this.sseElem(info, bytes, (a, b) => (BigInt.asIntN(bits, a) > BigInt.asIntN(bits, b) ? full : 0n));
        return;
      }
      case 0xda: case 0xde: case 0xea: case 0xee: { // pminub / pmaxub / pminsw / pmaxsw
        const info = this.modrm();
        const bytes = opcode === 0xda || opcode === 0xde ? 1 : 2;
        const signed = opcode === 0xea || opcode === 0xee;
        const bits = bytes * 8;
        this.sseElem(info, bytes, (a, b) => {
          const av = signed ? BigInt.asIntN(bits, a) : a;
          const bv = signed ? BigInt.asIntN(bits, b) : b;
          const min = opcode === 0xda || opcode === 0xea;
          const pick = min ? (av < bv ? a : b) : (av > bv ? a : b);
          return pick;
        });
        return;
      }
      case 0x60: case 0x61: case 0x62: case 0x6c: // punpcklbw / lwd / ldq / lqdq
      case 0x68: case 0x69: case 0x6a: case 0x6d: { // punpckhbw / hwd / hdq / hqdq
        const info = this.modrm();
        const bytes = opcode === 0x60 || opcode === 0x68 ? 1
          : opcode === 0x61 || opcode === 0x69 ? 2
            : opcode === 0x62 || opcode === 0x6a ? 4 : 8;
        const high = opcode >= 0x68 && opcode <= 0x6d;
        this.sseUnpack(info, bytes, high);
        return;
      }
      case 0x63: case 0x67: case 0x6b: { // packsswb / packuswb / packssdw
        const info = this.modrm();
        const from = opcode === 0x6b ? 4 : 2;
        this.ssePack(info, from, opcode !== 0x67);
        return;
      }
      case 0xd5: case 0xe5: case 0xf5: case 0xe4: case 0xf4: { // pmullw / pmulhw / pmaddwd / pmulhuw / pmuludq
        const info = this.modrm();
        if (opcode === 0xf5) { // pmaddwd
          const dst = this.sseDstBytes(info.reg);
          const src = this.sseBytes(info);
          const out = new Uint8Array(16);
          const view = new DataView(out.buffer);
          const dv = new DataView(dst.buffer);
          const sv = new DataView(src.buffer);
          for (let i = 0; i < 4; i += 1) {
            const a0 = dv.getInt16(i * 4, true);
            const a1 = dv.getInt16(i * 4 + 2, true);
            const b0 = sv.getInt16(i * 4, true);
            const b1 = sv.getInt16(i * 4 + 2, true);
            view.setInt32(i * 4, a0 * b0 + a1 * b1, true);
          }
          this.sseWrite(info.reg, out);
          return;
        }
        if (opcode === 0xf4) { // pmuludq：每 64 位取低 32 位做无符号乘法
          const dst = this.sseDstBytes(info.reg);
          const src = this.sseBytes(info);
          const out = new Uint8Array(16);
          const view = new DataView(out.buffer);
          const dv = new DataView(dst.buffer);
          const sv = new DataView(src.buffer);
          for (let i = 0; i < 2; i += 1) {
            const a = BigInt(dv.getUint32(i * 8, true));
            const b = BigInt(sv.getUint32(i * 8, true));
            const product = a * b;
            view.setUint32(i * 8, Number(product & 0xffffffffn), true);
            view.setUint32(i * 8 + 4, Number((product >> 32n) & 0xffffffffn), true);
          }
          this.sseWrite(info.reg, out);
          return;
        }
        const high = opcode === 0xe5;
        const unsigned = opcode === 0xe4;
        this.sseElem(info, 2, (a, b) => {
          if (unsigned) return (a * b) >> 16n;
          const product = BigInt.asIntN(16, a) * BigInt.asIntN(16, b);
          return BigInt.asUintN(16, high ? product >> 16n : product);
        });
        return;
      }
      case 0xd7: { // pmovmskb
        const info = this.modrm();
        let mask = 0;
        for (let i = 0; i < 16; i += 1) {
          if (this.xmm[info.rm * 16 + i] & 0x80) mask |= 1 << i;
        }
        this.writeReg(info.reg, this.rexW ? 64 : 32, BigInt(mask));
        return;
      }
      case 0xdb: case 0xdf: case 0xeb: { // pand / pandn / por
        const info = this.modrm();
        const dst = this.sseDstBytes(info.reg);
        const src = this.sseBytes(info);
        const out = new Uint8Array(16);
        for (let i = 0; i < 16; i += 1) {
          if (opcode === 0xdb) out[i] = dst[i] & src[i];
          else if (opcode === 0xdf) out[i] = (~dst[i] & 0xff) & src[i];
          else out[i] = dst[i] | src[i];
        }
        this.sseWrite(info.reg, out);
        return;
      }
      case 0xe0: case 0xe3: { // pavgb / pavgw
        const info = this.modrm();
        this.sseElem(info, opcode === 0xe0 ? 1 : 2, (a, b) => (a + b + 1n) >> 1n);
        return;
      }
      case 0xd1: case 0xd2: case 0xd3: { // psrlw / psrld / psrlq
        const info = this.modrm();
        this.sseShift(info, opcode === 0xd1 ? 2 : opcode === 0xd2 ? 4 : 8, 'r');
        return;
      }
      case 0xe1: case 0xe2: { // psraw / psrad
        const info = this.modrm();
        this.sseShift(info, opcode === 0xe1 ? 2 : 4, 'a');
        return;
      }
      case 0xf1: case 0xf2: case 0xf3: { // psllw / pslld / psllq
        const info = this.modrm();
        this.sseShift(info, opcode === 0xf1 ? 2 : opcode === 0xf2 ? 4 : 8, 'l');
        return;
      }
      case 0x6e: { // movd / movq xmm, r/m
        const info = this.modrm();
        if (this.rexW) {
          this.xmmU64[info.reg * 2] = info.isReg ? this.readReg(info.rm, 64) : this.readU64(info.addr);
          this.xmmU64[info.reg * 2 + 1] = 0n;
        } else {
          this.xmmU32[info.reg * 4] = Number(info.isReg ? this.readReg(info.rm, 32) : this.readU32(info.addr));
          this.xmmU32[info.reg * 4 + 1] = 0;
          this.xmmU32[info.reg * 4 + 2] = 0;
          this.xmmU32[info.reg * 4 + 3] = 0;
        }
        return;
      }
      case 0x7e: { // movd / movq r/m, xmm
        const info = this.modrm();
        if (this.rexW) {
          const value = this.xmmU64[info.reg * 2];
          if (info.isReg) this.writeReg(info.rm, 64, value);
          else this.writeU64(info.addr, value);
        } else {
          const value = this.xmmU32[info.reg * 4];
          if (info.isReg) this.writeReg(info.rm, 32, BigInt(value));
          else this.writeU32(info.addr, value);
        }
        return;
      }
      case 0xd6: { // movq xmm, xmm/m64（高 64 位清零）
        const info = this.modrm();
        const value = info.isReg ? this.xmmU64[info.rm * 2] : this.readU64(info.addr);
        this.xmmU64[info.reg * 2] = value;
        this.xmmU64[info.reg * 2 + 1] = 0n;
        return;
      }
      case 0xef: { // pxor
        const info = this.modrm();
        const dst = this.sseDstBytes(info.reg);
        const src = this.sseBytes(info);
        const out = new Uint8Array(16);
        for (let i = 0; i < 16; i += 1) out[i] = dst[i] ^ src[i];
        this.sseWrite(info.reg, out);
        return;
      }
      default:
        throw new Error(`未实现的 x86 指令 0x0f ${opcode.toString(16)} @0x${(this.rip - 2).toString(16)}`);
    }
  }

  copyXmm(dst, src, bytes) {
    const srcBase = src * 16;
    const dstBase = dst * 16;
    for (let i = 0; i < bytes; i += 4) {
      this.xmmU32[dstBase / 4 + i / 4] = this.xmmU32[srcBase / 4 + i / 4];
    }
  }

  loadXmm(reg, addr, bytes) {
    for (let i = 0; i < bytes; i += 4) {
      this.xmmU32[reg * 4 + i / 4] = this.readU32(addr + i);
    }
  }

  storeXmm(reg, addr, bytes) {
    for (let i = 0; i < bytes; i += 4) {
      this.writeU32(addr + i, this.xmmU32[reg * 4 + i / 4]);
    }
  }

  // ---- AVX（VEX 编码） ----

  /** 取寄存器 total 字节向量（16 或 32）。 */
  vecBytes(reg, total) {
    const out = new Uint8Array(total);
    const base = (reg & 0xf) * 16;
    out.set(this.xmm.subarray(base, base + 16));
    if (total === 32) out.set(this.ymmHi.subarray(base, base + 16), 16);
    return out;
  }

  /** 读 r/m 的 total 字节向量（寄存器形式取 YMM，内存形式按 32 位读）。 */
  readVecBytes(info, total) {
    if (info.isReg) return this.vecBytes(info.rm, total);
    const out = new Uint8Array(total);
    for (let i = 0; i < total; i += 4) {
      const v = this.readU32(info.addr + i);
      out[i] = v & 0xff;
      out[i + 1] = (v >>> 8) & 0xff;
      out[i + 2] = (v >>> 16) & 0xff;
      out[i + 3] = (v >>> 24) & 0xff;
    }
    return out;
  }

  /**
   * 写寄存器 total 字节向量。
   *
   * total === 16 表示 VEX.128：按 AVX 语义把高 128 位**清零**（老 SSE 指令不清零，
   * 这也是 VEX 与 SSE 编码的区别之一）。
   */
  writeVecBytes(reg, bytes, total) {
    const base = (reg & 0xf) * 16;
    this.xmm.set(bytes.subarray(0, 16), base);
    if (total === 32) this.ymmHi.set(bytes.subarray(16, 32), base);
    else this.ymmHi.fill(0, base, base + 16);
  }

  /** 只在内存/寄存器之间搬运向量（存储形态不碰寄存器，也不清零高半）。 */
  storeVecBytes(reg, info, total) {
    if (info.isReg) {
      const base = (reg & 0xf) * 16;
      this.xmm.set(this.xmm.subarray(base, base + 16), info.rm * 16);
      if (total === 32) this.ymmHi.set(this.ymmHi.subarray(base, base + 16), info.rm * 16);
      // VEX.128 的寄存器形态存储同样清零目标的 YMM 高半。
      else this.ymmHi.fill(0, info.rm * 16, info.rm * 16 + 16);
      return;
    }
    for (let i = 0; i < total; i += 4) {
      const b = i < 16 ? this.xmmU32[(reg & 0xf) * 4 + i / 4] : this.ymmHiU32[(reg & 0xf) * 4 + (i - 16) / 4];
      this.writeU32(info.addr + i, b);
    }
  }

  /**
   * VEX 的 0F 映射表。
   *
   * 三操作数语义：目标永远是 `vex.reg`，第一个源是 `vex.vvvv`，第二个源是 r/m。
   * 老 SSE 是「目标兼第一个源」，所以这里不能直接复用 `execute0F`。
   */
  executeVex(opcode, vex) {
    const total = vex.l ? 32 : 16;
    switch (opcode) {
      case 0x10: case 0x28: case 0x6f: { // vmovups / vmovaps / vmovdqa(u) 载入（pp=2/3 是 vmovss/vmovsd）
        const info = this.modrm();
        const scalarBytes = opcode === 0x6f ? 0 : (vex.pp === 2 ? 4 : vex.pp === 3 ? 8 : 0);
        if (scalarBytes) {
          const out = new Uint8Array(total);
          if (info.isReg) {
            out.set(this.vecBytes(vex.vvvv, total));
            out.set(this.vecBytes(info.rm, 16).subarray(0, scalarBytes), 0);
          } else {
            out.set(this.readVecBytes(info, scalarBytes), 0);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        this.writeVecBytes(info.reg, this.readVecBytes(info, total), total);
        return;
      }
      case 0x11: case 0x29: case 0x7f: { // 存储形态（存储不写寄存器，也不清零高半）
        const info = this.modrm();
        const scalarBytes = opcode === 0x7f ? 0 : (vex.pp === 2 ? 4 : vex.pp === 3 ? 8 : 0);
        if (scalarBytes) {
          if (info.isReg) {
            const out = new Uint8Array(total);
            out.set(this.vecBytes(vex.vvvv, total));
            out.set(this.vecBytes(info.reg, 16).subarray(0, scalarBytes), 0);
            this.writeVecBytes(info.rm, out, total);
            return;
          }
          const src = this.vecBytes(info.reg, 16);
          for (let i = 0; i < scalarBytes; i += 4) {
            this.writeU32(info.addr + i, (src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24)) >>> 0);
          }
          return;
        }
        this.storeVecBytes(info.reg, info, total);
        return;
      }
      case 0x58: case 0x59: case 0x5c: case 0x5e:
      case 0x51: case 0x5d: case 0x5f: { // vaddps/pd、vmulps/pd、vsubps/pd、vdivps/pd、vsqrtps/pd、vminps/pd、vmaxps/pd（以及 ss/sd）
        const info = this.modrm();
        const isDouble = vex.pp === 1 || vex.pp === 3;
        const scalar = vex.pp === 2 || vex.pp === 3;
        const elem = isDouble ? 8 : 4;
        if (vex.evex && (vex.aaa || vex.z) && scalar) {
          throw new Error('暂不支持标量 EVEX 掩码');
        }
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const view = elem === 8 ? new Float64Array(out.buffer) : new Float32Array(out.buffer);
        const a = elem === 8 ? new Float64Array(src1.buffer) : new Float32Array(src1.buffer);
        const b = elem === 8 ? new Float64Array(src2.buffer) : new Float32Array(src2.buffer);
        const compute = (x, y) => {
          switch (opcode) {
            case 0x58: return x + y;
            case 0x59: return x * y;
            case 0x5c: return x - y;
            case 0x5e: return x / y;
            case 0x51: return Math.sqrt(x);
            case 0x5d: return y < x ? y : x;
            default: return y > x ? y : x;
          }
        };
        if (scalar) {
          // VEX 标量：只算最低元素，其余位保持 src1（st(0) 之外的元素是「通道」）。
          out.set(src1);
          view[0] = compute(a[0], b[0]);
        } else {
          for (let i = 0; i < total / elem; i += 1) view[i] = compute(a[i], b[i]);
        }
        this.writeVecEvex(info.reg, out, total, vex, elem);
        return;
      }
      case 0x90: case 0x91: { // kmovd（opmask 与 GPR/内存）
        const info = this.modrm();
        if (opcode === 0x90) {
          const value = this.readRm(32, info);
          this.k[info.reg & 7] = BigInt.asUintN(64, value);
        } else {
          this.writeRm(32, info, this.k[info.reg & 7]);
        }
        return;
      }
      case 0x92: case 0x93: { // kmovb/w/d/q（opmask 与 GPR/内存）
        const info = this.modrm();
        const size = vex.pp === 3 ? (vex.w ? 64 : 32) : vex.pp === 1 ? 8 : 16;
        if (opcode === 0x92) {
          const value = this.readRm(size, info);
          this.k[info.reg & 7] = BigInt.asUintN(64, value);
        } else {
          this.writeRm(size, info, this.k[info.reg & 7]);
        }
        return;
      }
      case 0xc6: { // vshufps / vshufpd
        const info = this.modrm();
        const imm = this.fetch8();
        const isPd = vex.pp === 1;
        const elem = isPd ? 8 : 4;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const get = (b, i) => {
          const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
          return isPd ? dv.getBigUint64(i * 8, true) : BigInt(dv.getUint32(i * 4, true));
        };
        const set = (i, v) => {
          const dv = new DataView(out.buffer);
          if (isPd) dv.setBigUint64(i * 8, v, true); else dv.setUint32(i * 4, Number(v), true);
        };
        for (let half = 0; half < total / 16; half += 1) {
          if (isPd) {
            const bits = (imm >> (half * 2)) & 3;
            const base = half * 2;
            set(base, get(src1, base + (bits & 1)));
            set(base + 1, get(src2, base + ((bits >> 1) & 1)));
          } else {
            const base = half * 4;
            set(base, get(src1, base + (imm & 3)));
            set(base + 1, get(src1, base + ((imm >> 2) & 3)));
            set(base + 2, get(src2, base + ((imm >> 4) & 3)));
            set(base + 3, get(src2, base + ((imm >> 6) & 3)));
          }
        }
        this.writeVecEvex(info.reg, out, total, vex, elem);
        return;
      }
      case 0xc2: { // vcmpps/pd（imm8 谓词）：结果 lane 全 1 或全 0；pp=2/3 为标量
        const info = this.modrm();
        const imm = this.fetch8();
        const scalar = vex.pp === 2 || vex.pp === 3;
        const elem = (scalar ? vex.pp === 3 : vex.pp === 1) ? 8 : 4;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = scalar
          ? (info.isReg ? this.vecBytes(info.rm, 16).subarray(0, elem) : this.readVecBytes(info, elem))
          : this.readVecBytes(info, total);
        const out = scalar ? this.vecBytes(vex.vvvv, 16) : new Uint8Array(total);
        const a = elem === 8 ? new Float64Array(src1.buffer) : new Float32Array(src1.buffer);
        const b = elem === 8
          ? new Float64Array(src2.buffer, src2.byteOffset, scalar ? 1 : src2.byteLength / 8)
          : new Float32Array(src2.buffer, src2.byteOffset, scalar ? 1 : src2.byteLength / 4);
        const unordered = (x, y) => Number.isNaN(x) || Number.isNaN(y);
        // 低 3 位是谓词（高 5 位是 signaling/quiet 语义，模拟器不区分浮点异常）。
        const test = (x, y) => {
          switch (imm & 7) {
            case 0: return x === y;
            case 1: return x < y;
            case 2: return x <= y;
            case 3: return unordered(x, y);
            case 4: return !(x === y) || unordered(x, y);
            case 5: return !(x < y);
            case 6: return !(x <= y);
            default: return !unordered(x, y);
          }
        };
        const lanes = scalar ? 1 : total / elem;
        const u32 = new Uint32Array(out.buffer);
        const u64 = new BigUint64Array(out.buffer);
        for (let i = 0; i < lanes; i += 1) {
          if (test(a[i], b[i])) {
            if (elem === 8) u64[i] = 0xffffffffffffffffn;
            else u32[i] = 0xffffffff;
          } else if (elem === 8) u64[i] = 0n;
          else u32[i] = 0;
        }
        this.writeVecBytes(info.reg, out, scalar ? 16 : total);
        return;
      }
      case 0x50: { // vmovmskps / vmovmskpd：收集浮点 lane 符号位到 GPR
        const info = this.modrm();
        if (vex.pp !== 0 && vex.pp !== 1) throw new Error(`未实现的 AVX 0F 50 pp=${vex.pp}`);
        const elem = vex.pp === 1 ? 8 : 4;
        const src = this.vecBytes(info.rm, total);
        let mask = 0;
        for (let i = 0; i < total / elem; i += 1) {
          if (src[i * elem + elem - 1] & 0x80) mask |= 1 << i;
        }
        this.writeReg(info.reg, 32, BigInt(mask));
        return;
      }
      case 0xf0: { // vlddqu：非对齐加载（与 vmovdqu 结果一致）
        const info = this.modrm();
        this.writeVecBytes(info.reg, this.readVecBytes(info, total), total);
        return;
      }
      case 0x2a: { // vcvtsi2ss / vcvtsi2sd
        const info = this.modrm();
        const bits = vex.w ? 64 : 32;
        const value = Number(BigInt.asIntN(bits, this.readRm(bits, info)));
        const out = this.vecBytes(vex.vvvv, 16);
        if (vex.pp === 3) new DataView(out.buffer).setFloat64(0, value, true);
        else if (vex.pp === 2) new DataView(out.buffer).setFloat32(0, value, true);
        else throw new Error(`未实现的 AVX 0F 2A pp=${vex.pp}`);
        this.writeVecBytes(info.reg, out, 16);
        return;
      }
      case 0x2c: case 0x2d: { // vcvttss/sd2si / vcvtss/sd2si
        const info = this.modrm();
        const isDouble = vex.pp === 3;
        const elem = isDouble ? 8 : 4;
        const src = info.isReg ? this.vecBytes(info.rm, 16).subarray(0, elem) : this.readVecBytes(info, elem);
        const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
        const f = isDouble ? dv.getFloat64(0, true) : dv.getFloat32(0, true);
        const bits = vex.w ? 64 : 32;
        const v = opcode === 0x2c ? Math.trunc(f) : roundNearestEven(f);
        const lo = bits === 64 ? -(2 ** 63) : -2147483648;
        const hi = bits === 64 ? (2 ** 63) : 2147483648;
        const iv = (!Number.isFinite(f) || v < lo || v >= hi) ? (bits === 64 ? 0x8000000000000000n : 0x80000000n) : BigInt(v);
        this.writeReg(info.reg, bits, BigInt.asUintN(bits, iv));
        return;
      }
      case 0x2b: { // vmovntps / vmovntpd：非临时存储
        const info = this.modrm();
        this.storeVecBytes(info.reg, info, total);
        return;
      }
      case 0xe7: { // vmovntdq：非临时整数存储
        const info = this.modrm();
        this.storeVecBytes(info.reg, info, total);
        return;
      }
      case 0x6e: { // vmovd / vmovq xmm, r/m32/64
        const info = this.modrm();
        const bits = vex.w ? 64 : 32;
        const value = info.isReg
          ? this.readReg(info.rm, bits)
          : (vex.w ? this.readU64(info.addr) : BigInt(this.readU32(info.addr)));
        const out = new Uint8Array(16);
        const dv = new DataView(out.buffer);
        if (vex.w) dv.setBigUint64(0, BigInt.asUintN(64, value), true);
        else dv.setUint32(0, Number(value & 0xffffffffn), true);
        this.writeVecBytes(info.reg, out, 16);
        return;
      }
      case 0x7e: { // vmovd / vmovq r/m32/64, xmm
        const info = this.modrm();
        const bits = vex.w ? 64 : 32;
        const src = this.vecBytes(info.reg, 16);
        const dv = new DataView(src.buffer);
        const value = vex.w ? dv.getBigUint64(0, true) : BigInt(dv.getUint32(0, true));
        this.writeRm(bits, info, value);
        return;
      }
      case 0x7c: case 0x7d: { // vhaddps/pd、vhsubps/pd（按 128 位通道水平加减）
        const info = this.modrm();
        const elem = vex.pp === 1 ? 8 : 4;
        const subtract = opcode === 0x7d;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
        const get = (b, i) => elem === 4 ? dv(b).getFloat32(i * 4, true) : dv(b).getFloat64(i * 8, true);
        const out = new Uint8Array(total);
        const odv = new DataView(out.buffer);
        const perHalf = 16 / elem;
        for (let half = 0; half < total / 16; half += 1) {
          for (let i = 0; i < perHalf / 2; i += 1) {
            const a0 = get(src1, half * perHalf + i * 2);
            const a1 = get(src1, half * perHalf + i * 2 + 1);
            const b0 = get(src2, half * perHalf + i * 2);
            const b1 = get(src2, half * perHalf + i * 2 + 1);
            const ra = subtract ? a0 - a1 : a0 + a1;
            const rb = subtract ? b0 - b1 : b0 + b1;
            if (elem === 4) {
              odv.setFloat32((half * perHalf + i) * 4, ra, true);
              odv.setFloat32((half * perHalf + perHalf / 2 + i) * 4, rb, true);
            } else {
              odv.setFloat64((half * perHalf + i) * 8, ra, true);
              odv.setFloat64((half * perHalf + perHalf / 2 + i) * 8, rb, true);
            }
          }
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0xd0: { // vaddsubps/pd：偶数 lane 相减、奇数 lane 相加
        const info = this.modrm();
        const elem = vex.pp === 1 ? 8 : 4;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
        const get = (b, i) => elem === 4 ? dv(b).getFloat32(i * 4, true) : dv(b).getFloat64(i * 8, true);
        const out = new Uint8Array(total);
        const odv = new DataView(out.buffer);
        for (let i = 0; i < total / elem; i += 1) {
          const a = get(src1, i);
          const b = get(src2, i);
          const r = (i & 1) ? a + b : a - b;
          if (elem === 4) odv.setFloat32(i * 4, r, true); else odv.setFloat64(i * 8, r, true);
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0x5a: { // vcvtps2pd（pp=0）/ vcvtpd2ps（pp=1）
        const info = this.modrm();
        if (vex.pp === 0) {
          const src = this.readVecBytes(info, total / 2);
          const sdv = new DataView(src.buffer);
          const out = new Uint8Array(total);
          const odv = new DataView(out.buffer);
          for (let i = 0; i < total / 8; i += 1) {
            odv.setFloat64(i * 8, sdv.getFloat32(i * 4, true), true);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        if (vex.pp === 1) {
          const src = this.readVecBytes(info, total);
          const sdv = new DataView(src.buffer);
          const out = new Uint8Array(16);
          const odv = new DataView(out.buffer);
          for (let i = 0; i < total / 8; i += 1) {
            odv.setFloat32(i * 4, sdv.getFloat64(i * 8, true), true);
          }
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        if (vex.pp === 2) { // vcvtss2sd：低 64 位为 double(src2 float)，高 64 位保留 src1
          const src2 = info.isReg ? this.vecBytes(info.rm, 16).subarray(0, 4) : this.readVecBytes(info, 4);
          const f = new DataView(src2.buffer).getFloat32(0, true);
          const out = this.vecBytes(vex.vvvv, 16);
          new DataView(out.buffer).setFloat64(0, f, true);
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        if (vex.pp === 3) { // vcvtsd2ss：低 32 位为 float(src2 double)，高 96 位保留 src1
          const src2 = info.isReg ? this.vecBytes(info.rm, 16).subarray(0, 8) : this.readVecBytes(info, 8);
          const d = new DataView(src2.buffer).getFloat64(0, true);
          const out = this.vecBytes(vex.vvvv, 16);
          new DataView(out.buffer).setFloat32(0, d, true);
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        throw new Error(`未实现的 AVX 0F 5a pp=${vex.pp}`);
      }
      case 0xe6: { // vcvtdq2pd / vcvtpd2dq / vcvttpd2dq
        const info = this.modrm();
        if (vex.pp === 2) { // vcvtdq2pd：源为 2/4 个 int32，目标为 2/4 个 double
          const count = total / 8;
          const srcBytes = count * 4;
          const src = info.isReg ? this.vecBytes(info.rm, 16).subarray(0, srcBytes) : this.readVecBytes(info, srcBytes);
          const sdv = new DataView(src.buffer, src.byteOffset, src.byteLength);
          const out = new Uint8Array(total);
          const odv = new DataView(out.buffer);
          for (let i = 0; i < count; i += 1) odv.setFloat64(i * 8, sdv.getInt32(i * 4, true), true);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        if (vex.pp === 1 || vex.pp === 3) { // vcvtpd2dq / vcvttpd2dq
          const count = total / 8;
          const src = this.readVecBytes(info, total);
          const sdv = new DataView(src.buffer, src.byteOffset, src.byteLength);
          const out = new Uint8Array(16);
          const odv = new DataView(out.buffer);
          for (let i = 0; i < count; i += 1) {
            const f = sdv.getFloat64(i * 8, true);
            const v = vex.pp === 1 ? Math.trunc(f) : roundNearestEven(f);
            const iv = (!Number.isFinite(v) || v >= 2147483648 || v < -2147483648) ? -2147483648 : v;
            odv.setInt32(i * 4, iv, true);
          }
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        throw new Error(`未实现的 AVX 转换 0F E6 pp=${vex.pp} w=${vex.w}`);
      }
      case 0x5b: { // vcvtdq2ps / vcvtps2dq / vcvttps2dq
        const info = this.modrm();
        const src = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (vex.pp === 0 && !vex.w) {
          const from = new Int32Array(src.buffer);
          const to = new Float32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) to[i] = from[i];
        } else if (vex.pp === 1 || vex.pp === 2) {
          const from = new Float32Array(src.buffer);
          const to = new Int32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) {
            const value = vex.pp === 2 ? Math.trunc(from[i]) : roundNearestEven(from[i]);
            // 越界/NaN 按 ISA 写整数不定值 0x80000000。
            to[i] = (!Number.isFinite(value) || value >= 2147483648 || value < -2147483648) ? -2147483648 : value;
          }
        } else {
          throw new Error(`未实现的 AVX 转换 0F 5B pp=${vex.pp} w=${vex.w}`);
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0xf5: { // vpmaddwd：每两个 int16 乘积累加成一个 int32
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const a = new Int16Array(src1.buffer);
        const b = new Int16Array(src2.buffer);
        const o = new Int32Array(out.buffer);
        for (let i = 0; i < total / 4; i += 1) {
          o[i] = (a[i * 2] * b[i * 2] + a[i * 2 + 1] * b[i * 2 + 1]) | 0;
        }
        this.writeVecEvex(info.reg, out, total, vex, 4);
        return;
      }
      case 0x54: case 0x55: case 0x56: case 0x57:
      case 0xdb: case 0xdf: case 0xeb: case 0xef: { // vandps/vandnps/vorps/vxorps 与 vpand/vpandn/vpor/vpxor
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const and = opcode === 0x54 || opcode === 0xdb;
        const andn = opcode === 0x55 || opcode === 0xdf;
        const or = opcode === 0x56 || opcode === 0xeb;
        for (let i = 0; i < total; i += 1) {
          if (and) out[i] = src1[i] & src2[i];
          else if (andn) out[i] = ~src1[i] & src2[i] & 0xff;
          else if (or) out[i] = src1[i] | src2[i];
          else out[i] = src1[i] ^ src2[i];
        }
        this.writeVecEvex(info.reg, out, total, vex, vex.w ? 8 : 4);
        return;
      }
      case 0xfe: case 0xfa: case 0xfb: case 0xd4: { // vpaddd / vpsubd / vpsubq / vpaddq
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const sub = opcode === 0xfa || opcode === 0xfb;
        if (opcode === 0xd4 || opcode === 0xfb) {
          const a = new BigUint64Array(src1.buffer);
          const b = new BigUint64Array(src2.buffer);
          const o = new BigUint64Array(out.buffer);
          for (let i = 0; i < total / 8; i += 1) o[i] = sub ? a[i] - b[i] : a[i] + b[i];
        } else {
          const a = new Uint32Array(src1.buffer);
          const b = new Uint32Array(src2.buffer);
          const o = new Uint32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) o[i] = sub ? (a[i] - b[i]) >>> 0 : (a[i] + b[i]) >>> 0;
        }
        this.writeVecEvex(info.reg, out, total, vex, opcode === 0xd4 || opcode === 0xfb ? 8 : 4);
        return;
      }
      case 0xf8: case 0xf9: case 0xfc: case 0xfd: case 0xd5: { // vpsubb/w、vpaddb/w、vpmullw
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const byte = opcode === 0xf8 || opcode === 0xfc;
        const sub = opcode === 0xf8 || opcode === 0xf9;
        if (byte) {
          const a = new Int8Array(src1.buffer);
          const b = new Int8Array(src2.buffer);
          const o = new Int8Array(out.buffer);
          for (let i = 0; i < total; i += 1) o[i] = sub ? a[i] - b[i] : a[i] + b[i];
        } else {
          const a = new Int16Array(src1.buffer);
          const b = new Int16Array(src2.buffer);
          const o = new Int16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) o[i] = opcode === 0xd5 ? Math.imul(a[i], b[i]) : (sub ? a[i] - b[i] : a[i] + b[i]);
        }
        this.writeVecEvex(info.reg, out, total, vex, byte ? 1 : 2);
        return;
      }
      case 0xd8: case 0xd9: case 0xdc: case 0xdd:
      case 0xe8: case 0xe9: case 0xec: case 0xed: { // vpsubusb/w、vpaddusb/w、vpsubsb/w、vpaddsb/w
        const info = this.modrm();
        const elem = (opcode === 0xd8 || opcode === 0xdc || opcode === 0xe8 || opcode === 0xec) ? 1 : 2;
        const unsigned = opcode === 0xd8 || opcode === 0xd9 || opcode === 0xdc || opcode === 0xdd;
        const sub = opcode === 0xd8 || opcode === 0xd9 || opcode === 0xe8 || opcode === 0xe9;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (elem === 1) {
          const a = unsigned ? new Uint8Array(src1.buffer) : new Int8Array(src1.buffer);
          const b = unsigned ? new Uint8Array(src2.buffer) : new Int8Array(src2.buffer);
          const o = unsigned ? new Uint8Array(out.buffer) : new Int8Array(out.buffer);
          const lo = unsigned ? 0 : -128, hi = unsigned ? 255 : 127;
          for (let i = 0; i < total; i += 1) o[i] = Math.max(lo, Math.min(hi, sub ? a[i] - b[i] : a[i] + b[i]));
        } else {
          const a = unsigned ? new Uint16Array(src1.buffer) : new Int16Array(src1.buffer);
          const b = unsigned ? new Uint16Array(src2.buffer) : new Int16Array(src2.buffer);
          const o = unsigned ? new Uint16Array(out.buffer) : new Int16Array(out.buffer);
          const lo = unsigned ? 0 : -32768, hi = unsigned ? 65535 : 32767;
          for (let i = 0; i < total / 2; i += 1) o[i] = Math.max(lo, Math.min(hi, sub ? a[i] - b[i] : a[i] + b[i]));
        }
        this.writeVecEvex(info.reg, out, total, vex, elem);
        return;
      }
      case 0xda: case 0xde: case 0xea: case 0xee: { // vpminub / vpmaxub / vpminsw / vpmaxsw
        const info = this.modrm();
        const word = opcode === 0xea || opcode === 0xee;
        const max = opcode === 0xde || opcode === 0xee;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (!word) {
          const a = new Uint8Array(src1.buffer), b = new Uint8Array(src2.buffer), o = new Uint8Array(out.buffer);
          for (let i = 0; i < total; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
        } else {
          const a = new Int16Array(src1.buffer), b = new Int16Array(src2.buffer), o = new Int16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
        }
        this.writeVecEvex(info.reg, out, total, vex, word ? 2 : 1);
        return;
      }
      case 0xd7: { // vpmovmskb：收集每个字节最高位到 GPR
        const info = this.modrm();
        const src = info.isReg ? this.vecBytes(info.rm, total) : this.readVecBytes(info, total);
        let mask = 0;
        for (let i = 0; i < total; i += 1) if (src[i] & 0x80) mask |= 1 << i;
        this.writeReg(info.reg, 32, BigInt(mask >>> 0));
        return;
      }
      case 0xe0: case 0xe3: case 0xf6: { // vpavgb / vpavgw / vpsadbw
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (opcode === 0xe0) {
          const a = new Uint8Array(src1.buffer), b = new Uint8Array(src2.buffer), o = new Uint8Array(out.buffer);
          for (let i = 0; i < total; i += 1) o[i] = (a[i] + b[i] + 1) >>> 1;
        } else if (opcode === 0xe3) {
          const a = new Uint16Array(src1.buffer), b = new Uint16Array(src2.buffer), o = new Uint16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) o[i] = (a[i] + b[i] + 1) >>> 1;
        } else {
          const a = new Uint8Array(src1.buffer), b = new Uint8Array(src2.buffer);
          const o = new DataView(out.buffer);
          for (let i = 0; i < total / 8; i += 1) {
            let sum = 0;
            for (let j = 0; j < 8; j += 1) sum += Math.abs(a[i * 8 + j] - b[i * 8 + j]);
            o.setBigUint64(i * 8, BigInt(sum), true);
          }
        }
        this.writeVecEvex(info.reg, out, total, vex, opcode === 0xe0 ? 1 : opcode === 0xe3 ? 2 : 8);
        return;
      }
      case 0x64: case 0x65: case 0x66: { // vpcmpgtb/w/d（有符号）
        const info = this.modrm();
        const elem = opcode === 0x64 ? 1 : opcode === 0x65 ? 2 : 4;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (elem === 1) {
          const a = new Int8Array(src1.buffer), b = new Int8Array(src2.buffer), o = new Uint8Array(out.buffer);
          for (let i = 0; i < total; i += 1) o[i] = a[i] > b[i] ? 0xff : 0;
        } else if (elem === 2) {
          const a = new Int16Array(src1.buffer), b = new Int16Array(src2.buffer), o = new Uint16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) o[i] = a[i] > b[i] ? 0xffff : 0;
        } else {
          const a = new Int32Array(src1.buffer), b = new Int32Array(src2.buffer), o = new Uint32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) o[i] = a[i] > b[i] ? 0xffffffff : 0;
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0x74: case 0x75: case 0x76: { // vpcmpeqb/w/d
        const info = this.modrm();
        const elem = opcode === 0x74 ? 1 : opcode === 0x75 ? 2 : 4;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        for (let lane = 0; lane < total / elem; lane += 1) {
          let equal = 1;
          for (let i = 0; i < elem; i += 1) {
            if (src1[lane * elem + i] !== src2[lane * elem + i]) { equal = 0; break; }
          }
          if (equal) out.fill(0xff, lane * elem, lane * elem + elem);
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0x71: case 0x72: case 0x73: { // vpsrl/vpsra/vpsll 立即数（以及 vpsrldq/vpslldq）
        const info = this.modrm();
        const count = this.fetch8();
        const sub = info.reg & 7;
        if (opcode === 0x73 && (sub === 3 || sub === 7)) { // vpsrldq / vpslldq：每个 128 位通道按字节移位
          const src = info.isReg ? this.vecBytes(info.rm, total) : this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          const shift = Math.min(count, 16);
          for (let half = 0; half < total / 16; half += 1) {
            const base = half * 16;
            if (sub === 7) out.set(src.subarray(base, base + 16 - shift), base + shift);
            else out.set(src.subarray(base + shift, base + 16), base);
          }
          this.writeVecEvex(vex.vvvv, out, total, vex, 1);
          return;
        }
        const elemBytes = opcode === 0x71 ? 2 : opcode === 0x72 ? 4 : 8;
        const kind = sub === 2 ? 'r' : sub === 4 ? 'a' : sub === 6 ? 'l' : null;
        if (!kind) throw new Error(`未实现的 AVX 打包移位 0F ${opcode.toString(16)} /${sub} @0x${(this.rip - 2).toString(16)}`);
        const src = info.isReg ? this.vecBytes(info.rm, total) : this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const view = new DataView(src.buffer);
        const bits = BigInt(elemBytes * 8);
        const mask = (1n << bits) - 1n;
        const sign = 1n << (bits - 1n);
        for (let i = 0; i < total / elemBytes; i += 1) {
          const off = i * elemBytes;
          let value;
          if (elemBytes === 2) value = BigInt(view.getUint16(off, true));
          else if (elemBytes === 4) value = BigInt(view.getUint32(off, true));
          else value = view.getBigUint64(off, true);
          let result;
          if (kind === 'a') {
            const signed = (value & sign) ? value - (1n << bits) : value;
            result = count >= Number(bits) ? (signed < 0n ? mask : 0n) : (signed >> BigInt(count)) & mask;
          } else if (kind === 'r') {
            result = count >= Number(bits) ? 0n : value >> BigInt(count);
          } else {
            result = count >= Number(bits) ? 0n : (value << BigInt(count)) & mask;
          }
          if (elemBytes === 2) view.setUint16(off, Number(result), true);
          else if (elemBytes === 4) view.setUint32(off, Number(result), true);
          else view.setBigUint64(off, result, true);
        }
        // DataView 写入的是 src 的副本（view 绑定 src.buffer），结果已在 out 中同步。
        out.set(src);
        this.writeVecEvex(vex.vvvv, out, total, vex, elemBytes);
        return;
      }
      case 0xe4: case 0xe5: case 0xf4: { // vpmulhuw / vpmulhw / vpmuludq
        const info = this.modrm();
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (opcode === 0xe4 || opcode === 0xe5) {
          const a = new Int16Array(src1.buffer);
          const b = new Int16Array(src2.buffer);
          const o = new Int16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) {
            if (opcode === 0xe5) o[i] = (Math.imul(a[i], b[i]) >> 16) & 0xffff;
            else o[i] = ((a[i] & 0xffff) * (b[i] & 0xffff)) >>> 16;
          }
        } else {
          const a = new Uint32Array(src1.buffer);
          const b = new Uint32Array(src2.buffer);
          const o = new BigUint64Array(out.buffer);
          for (let i = 0; i < total / 8; i += 1) o[i] = BigInt(a[i * 2]) * BigInt(b[i * 2]);
        }
        this.writeVecEvex(info.reg, out, total, vex, opcode === 0xf4 ? 8 : 2);
        return;
      }
      case 0x12: case 0x16: { // vmovddup（pp=3）/ vmovsldup（pp=2 的 0x12）/ vmovshdup（pp=2 的 0x16）
        const info = this.modrm();
        if ((opcode === 0x16 && vex.pp !== 2) || (opcode === 0x12 && vex.pp !== 2 && vex.pp !== 3)) {
          throw new Error(`未实现的 AVX 0F ${opcode.toString(16)} pp=${vex.pp}`);
        }
        const src = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (opcode === 0x12 && vex.pp === 3) {
          for (let half = 0; half < total / 16; half += 1) {
            out.set(src.subarray(half * 16, half * 16 + 8), half * 16);
            out.set(src.subarray(half * 16, half * 16 + 8), half * 16 + 8);
          }
        } else {
          const hi = opcode === 0x16;
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 4; i += 1) {
              const from = half * 16 + (hi ? 4 : 0) + (i & ~1) * 4;
              out.set(src.subarray(from, from + 4), half * 16 + i * 4);
            }
          }
        }
        this.writeVecBytes(info.reg, out, total);
        return;
      }
      case 0x14: case 0x15: // vunpcklps / vunpckhps
      case 0x60: case 0x61: case 0x62: case 0x6c: // vpunpcklbw / lwd / ldq / lqdq
      case 0x68: case 0x69: case 0x6a: case 0x6d: { // vpunpckhbw / hwd / hdq / hqdq
        const info = this.modrm();
        const elem = (opcode === 0x14 || opcode === 0x15) ? (vex.pp === 1 ? 8 : 4)
          : (opcode === 0x62 || opcode === 0x6a) ? 4
            : (opcode === 0x60 || opcode === 0x68) ? 1
              : (opcode === 0x61 || opcode === 0x69) ? 2 : 8;
        const high = opcode === 0x15 || opcode === 0x68 || opcode === 0x69 || opcode === 0x6a || opcode === 0x6d;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const n = 16 / elem;
        const half = n / 2;
        for (let lane = 0; lane < total / 16; lane += 1) {
          for (let i = 0; i < half; i += 1) {
            const from = (high ? half : 0) + i;
            const at = lane * 16 + i * 2 * elem;
            out.set(src1.subarray(lane * 16 + from * elem, lane * 16 + (from + 1) * elem), at);
            out.set(src2.subarray(lane * 16 + from * elem, lane * 16 + (from + 1) * elem), at + elem);
          }
        }
        this.writeVecEvex(info.reg, out, total, vex, elem);
        return;
      }
      case 0x63: case 0x67: case 0x6b: { // vpacksswb / vpackuswb / vpackssdw
        const info = this.modrm();
        const from = opcode === 0x6b ? 4 : 2;
        const outElem = from / 2;
        const unsigned = opcode === 0x67;
        const src1 = this.vecBytes(vex.vvvv, total);
        const src2 = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        const v1 = new DataView(src1.buffer), v2 = new DataView(src2.buffer), vo = new DataView(out.buffer);
        const read = (view, off) => from === 2 ? view.getInt16(off, true) : view.getInt32(off, true);
        const write = (off, value) => {
          if (outElem === 1) vo.setInt8(off, value);
          else vo.setInt16(off, value, true);
        };
        const min = unsigned ? 0 : (outElem === 1 ? -128 : -32768);
        const max = unsigned ? (outElem === 1 ? 255 : 65535) : (outElem === 1 ? 127 : 32767);
        const perLaneSrc = 16 / from;
        const perLaneOut = 16 / outElem;
        for (let lane = 0; lane < total / 16; lane += 1) {
          const outBase = lane * 16;
          const inBase = lane * 16;
          for (let i = 0; i < perLaneSrc; i += 1) {
            const a = read(v1, inBase + i * from);
            const b = read(v2, inBase + i * from);
            write(outBase + i * outElem, Math.max(min, Math.min(max, a)));
            write(outBase + (perLaneOut / 2 + i) * outElem, Math.max(min, Math.min(max, b)));
          }
        }
        this.writeVecEvex(info.reg, out, total, vex, outElem);
        return;
      }
      case 0x70: { // vpshufd（6F=pp1）、vpshuflw（F2=pp3）、vpshufhw（F3=pp2）
        const info = this.modrm();
        const imm = this.fetch8();
        const src = this.readVecBytes(info, total);
        const out = new Uint8Array(total);
        if (vex.pp === 1) {
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 4; i += 1) {
              const sel = ((imm >> (i * 2)) & 3) * 4;
              out.set(src.subarray(half * 16 + sel, half * 16 + sel + 4), half * 16 + i * 4);
            }
          }
        } else {
          out.set(src);
          const base = vex.pp === 3 ? 0 : 8; // pp=3 是 F2(pshuflw)，pp=2 是 F3(pshufhw)
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 4; i += 1) {
              const sel = ((imm >> (i * 2)) & 3) * 2;
              const at = half * 16 + base + i * 2;
              const from = half * 16 + base + sel;
              out[at] = src[from];
              out[at + 1] = src[from + 1];
            }
          }
        }
        this.writeVecEvex(info.reg, out, total, vex, vex.pp === 1 ? 4 : 2);
        return;
      }
      case 0x77: { // vzeroupper / vzeroall
        this.ymmHi.fill(0);
        if (vex.l) this.xmm.fill(0);
        return;
      }
      default:
        throw new Error(`未实现的 AVX 指令 0F ${opcode.toString(16)} @0x${(this.rip - 1).toString(16)}`);
    }
  }

  /** VEX 的 0F 38 / 0F 3A 映射表（只覆盖编译器常生成的几条）。 */
  executeVexMap(opcode, vex) {
    const total = vex.l ? 32 : 16;
    if (vex.mm === 2) {
      switch (opcode) {
        case 0x00: { // vpshufb：每个 128 位通道按控制字节选择源字节
          const info = this.modrm();
          const data = this.vecBytes(vex.vvvv, total);
          const control = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 16; i += 1) {
              const c = control[half * 16 + i];
              out[half * 16 + i] = (c & 0x80) ? 0 : data[half * 16 + (c & 0x0f)];
            }
          }
          this.writeVecEvex(info.reg, out, total, vex, 1);
          return;
        }
        case 0x04: { // vpmaddubsw：无符号字节 × 有符号字节，成对相加并饱和到 int16
          const info = this.modrm();
          const a = this.vecBytes(vex.vvvv, total);
          const b = this.readVecBytes(info, total);
          const vb = new DataView(b.buffer);
          const out = new Uint8Array(total);
          const vo = new DataView(out.buffer);
          for (let i = 0; i < total / 2; i += 1) {
            const sum = a[i * 2] * vb.getInt8(i * 2) + a[i * 2 + 1] * vb.getInt8(i * 2 + 1);
            vo.setInt16(i * 2, Math.max(-32768, Math.min(32767, sum)), true);
          }
          this.writeVecEvex(info.reg, out, total, vex, 2);
          return;
        }
        case 0x01: case 0x02: case 0x05: case 0x06: { // vphaddw/d、vphsubw/d
          const info = this.modrm();
          const elem = opcode === 0x01 || opcode === 0x05 ? 2 : 4;
          const sub = opcode === 0x05 || opcode === 0x06;
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (elem === 2) {
            const a = new Int16Array(src1.buffer), b = new Int16Array(src2.buffer), o = new Int16Array(out.buffer);
            for (let half = 0; half < total / 16; half += 1) {
              for (let i = 0; i < 4; i += 1) {
                o[half * 8 + i] = sub ? a[half * 8 + i * 2] - a[half * 8 + i * 2 + 1] : a[half * 8 + i * 2] + a[half * 8 + i * 2 + 1];
                o[half * 8 + 4 + i] = sub ? b[half * 8 + i * 2] - b[half * 8 + i * 2 + 1] : b[half * 8 + i * 2] + b[half * 8 + i * 2 + 1];
              }
            }
          } else {
            const a = new Int32Array(src1.buffer), b = new Int32Array(src2.buffer), o = new Int32Array(out.buffer);
            for (let half = 0; half < total / 16; half += 1) {
              for (let i = 0; i < 2; i += 1) {
                o[half * 4 + i] = sub ? a[half * 4 + i * 2] - a[half * 4 + i * 2 + 1] : a[half * 4 + i * 2] + a[half * 4 + i * 2 + 1];
                o[half * 4 + 2 + i] = sub ? b[half * 4 + i * 2] - b[half * 4 + i * 2 + 1] : b[half * 4 + i * 2] + b[half * 4 + i * 2 + 1];
              }
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x08: case 0x09: case 0x0a: { // vpsignb / vpsignw / vpsignd
          const info = this.modrm();
          const elem = opcode === 0x08 ? 1 : opcode === 0x09 ? 2 : 4;
          const a = this.vecBytes(vex.vvvv, total);
          const b = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (elem === 1) {
            const av = new Int8Array(a.buffer), bv = new Int8Array(b.buffer), o = new Int8Array(out.buffer);
            for (let i = 0; i < total; i += 1) o[i] = bv[i] < 0 ? -av[i] : bv[i] === 0 ? 0 : av[i];
          } else if (elem === 2) {
            const av = new Int16Array(a.buffer), bv = new Int16Array(b.buffer), o = new Int16Array(out.buffer);
            for (let i = 0; i < total / 2; i += 1) o[i] = bv[i] < 0 ? -av[i] : bv[i] === 0 ? 0 : av[i];
          } else {
            const av = new Int32Array(a.buffer), bv = new Int32Array(b.buffer), o = new Int32Array(out.buffer);
            for (let i = 0; i < total / 4; i += 1) o[i] = bv[i] < 0 ? -av[i] : bv[i] === 0 ? 0 : av[i];
          }
          this.writeVecEvex(info.reg, out, total, vex, elem);
          return;
        }
        case 0x0e: case 0x0f: { // vtestps / vtestpd：只按各 lane 的符号位测试并设置 ZF/CF
          const info = this.modrm();
          const elem = opcode === 0x0e ? 4 : 8;
          const src1 = this.vecBytes(info.reg, total);
          const src2 = this.readVecBytes(info, total);
          let andSign = 0;
          let andnSign = 0;
          for (let lane = 0; lane < total / elem; lane += 1) {
            const s1 = src1[lane * elem + elem - 1] & 0x80;
            const s2 = src2[lane * elem + elem - 1] & 0x80;
            andSign |= s1 & s2;
            andnSign |= (~s1 & 0x80) & s2;
          }
          this.zf = andSign === 0 ? 1 : 0;
          this.cf = andnSign === 0 ? 1 : 0;
          return;
        }
        case 0x13: { // vcvtph2ps：每 16 位 half 转 float32
          const info = this.modrm();
          const halfBytes = total / 2;
          const src = this.readVecBytes(info, halfBytes);
          const sdv = new DataView(src.buffer);
          const out = new Uint8Array(total);
          const odv = new DataView(out.buffer);
          for (let i = 0; i < halfBytes / 2; i += 1) {
            odv.setUint32(i * 4, halfToFloatBits(sdv.getUint16(i * 2, true)), true);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x0c: case 0x0d: { // vpermilps / vpermilpd（变量控制）
          const info = this.modrm();
          const data = this.vecBytes(vex.vvvv, total);
          const ctrl = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (opcode === 0x0c) {
            const c = new Uint32Array(ctrl.buffer);
            for (let half = 0; half < total / 16; half += 1) {
              for (let i = 0; i < 4; i += 1) {
                const sel = c[half * 4 + i] & 3;
                out.set(data.subarray(half * 16 + sel * 4, half * 16 + sel * 4 + 4), half * 16 + i * 4);
              }
            }
          } else {
            const c = new BigUint64Array(ctrl.buffer);
            for (let half = 0; half < total / 16; half += 1) {
              for (let i = 0; i < 2; i += 1) {
                const sel = Number((c[half * 2 + i] >> 1n) & 1n);
                out.set(data.subarray(half * 16 + sel * 8, half * 16 + sel * 8 + 8), half * 16 + i * 8);
              }
            }
          }
          this.writeVecEvex(info.reg, out, total, vex, opcode === 0x0c ? 4 : 8);
          return;
        }
        case 0x0b: { // vpmulhrsw：((a*b >> 14) + 1) >> 1，饱和到 int16
          const info = this.modrm();
          const a = new Int16Array(this.vecBytes(vex.vvvv, total).buffer);
          const b = new Int16Array(this.readVecBytes(info, total).buffer);
          const out = new Uint8Array(total);
          const o = new Int16Array(out.buffer);
          for (let i = 0; i < total / 2; i += 1) {
            const v = (((a[i] * b[i]) >> 14) + 1) >> 1;
            o[i] = Math.max(-32768, Math.min(32767, v));
          }
          this.writeVecEvex(info.reg, out, total, vex, 2);
          return;
        }
        case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25:
        case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: { // vpmovsx*/vpmovzx* 扩展搬运
          const info = this.modrm();
          const variant = opcode & 0x0f;
          const signed = opcode < 0x30;
          const srcElem = variant <= 2 ? 1 : variant <= 4 ? 2 : 4;
          const dstElem = variant === 0 ? 2 : variant === 1 || variant === 3 ? 4 : 8;
          const count = total / dstElem;
          const srcBytes = count * srcElem;
          const src = info.isReg ? this.vecBytes(info.rm, srcBytes) : this.readVecBytes(info, srcBytes);
          const out = new Uint8Array(total);
          const S8 = signed ? Int8Array : Uint8Array, S16 = signed ? Int16Array : Uint16Array, S32 = signed ? Int32Array : Uint32Array;
          const sv = srcElem === 1 ? new S8(src.buffer) : srcElem === 2 ? new S16(src.buffer) : new S32(src.buffer);
          if (dstElem === 2) {
            const ov = signed ? new Int16Array(out.buffer) : new Uint16Array(out.buffer);
            for (let i = 0; i < count; i += 1) ov[i] = sv[i];
          } else if (dstElem === 4) {
            const ov = signed ? new Int32Array(out.buffer) : new Uint32Array(out.buffer);
            for (let i = 0; i < count; i += 1) ov[i] = sv[i];
          } else {
            const ov = signed ? new BigInt64Array(out.buffer) : new BigUint64Array(out.buffer);
            for (let i = 0; i < count; i += 1) ov[i] = BigInt(sv[i]);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x17: { // vptest：设置 ZF（AND 全零）与 CF（src1 & ~src2 全零）
          const info = this.modrm();
          const src1 = this.vecBytes(info.reg, total);
          const src2 = this.readVecBytes(info, total);
          let andAll = 0;
          let andnAll = 0;
          for (let i = 0; i < total; i += 1) {
            andAll |= src1[i] & src2[i];
            andnAll |= (~src1[i] & 0xff) & src2[i];
          }
          this.zf = andAll === 0 ? 1 : 0;
          this.cf = andnAll === 0 ? 1 : 0;
          return;
        }
        case 0x16: case 0x36: { // vpermps / vpermd：dst[i] = rm[ src1[i] & (lanes-1) ]
          const info = this.modrm();
          const index = new Int32Array(this.vecBytes(vex.vvvv, total).buffer);
          const src = new Int32Array(this.readVecBytes(info, total).buffer);
          const out = new Uint8Array(total);
          const dst = new Int32Array(out.buffer);
          const lanes = total / 4;
          for (let i = 0; i < lanes; i += 1) dst[i] = src[index[i] & (lanes - 1)];
          this.writeVecEvex(info.reg, out, total, vex, 4);
          return;
        }
        case 0x45: case 0x46: case 0x47: { // vpsrlvd / vpsravd / vpsllvd；W=1 时 45/47 是 64 位变体
          const info = this.modrm();
          const out = new Uint8Array(total);
          if (vex.w && (opcode === 0x45 || opcode === 0x46 || opcode === 0x47)) {
            // VPSRLVQ / VPSRAVQ / VPSLLVQ（64 位按 lane 变量移位）：同样不做
            // 标量移位那种低 6 位掩码，count >= 64 时左/右移结果为 0，算术右移按符号填充。
            const srcA = this.vecBytes(vex.vvvv, total);
            const aU = new BigUint64Array(srcA.buffer);
            const aS = new BigInt64Array(srcA.buffer);
            const b = new BigUint64Array(this.readVecBytes(info, total).buffer);
            const dst = new BigUint64Array(out.buffer);
            for (let i = 0; i < total / 8; i += 1) {
              const count = b[i];
              if (opcode === 0x46) {
                if (count > 63n) dst[i] = aS[i] < 0n ? 0xffffffffffffffffn : 0n;
                else dst[i] = BigInt.asUintN(64, aS[i] >> count);
              } else if (count > 63n) dst[i] = 0n;
              else if (opcode === 0x47) dst[i] = BigInt.asUintN(64, aU[i] << count);
              else dst[i] = aU[i] >> count;
            }
            this.writeVecEvex(info.reg, out, total, vex, 8);
            return;
          }
          const a = new Int32Array(this.vecBytes(vex.vvvv, total).buffer);
          const b = new Int32Array(this.readVecBytes(info, total).buffer);
          const dst = new Int32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) {
            // VPSLLVD/VPSRLVD/VPSRAVD 不移位掩码：计数 ≥ 32 时结果直接是 0
            //（算术右移是符号填充），跟标量移位「只用低 5 位」的语义不同。
            const count = b[i] >>> 0;
            if (opcode === 0x47) dst[i] = count > 31 ? 0 : a[i] << count;
            else if (opcode === 0x45) dst[i] = count > 31 ? 0 : a[i] >>> count;
            else dst[i] = count > 31 ? (a[i] < 0 ? -1 : 0) : a[i] >> count;
          }
          this.writeVecEvex(info.reg, out, total, vex, 4);
          return;
        }
        case 0x8c: case 0x8e: { // vpmaskmovd/q：按 mask lane 符号位条件加载/存储（不修改 mask）
          const info = this.modrm();
          if (info.isReg) throw new Error(`vpmaskmov 需要内存操作数 @0x${(this.rip - 1).toString(16)}`);
          const elem = vex.w ? 8 : 4;
          const lanes = total / elem;
          const mask = this.vecBytes(vex.vvvv, total);
          if (opcode === 0x8c) {
            const out = new Uint8Array(total);
            for (let i = 0; i < lanes; i += 1) {
              const base = i * elem;
              if ((mask[base + elem - 1] & 0x80) === 0) continue;
              for (let k = 0; k < elem; k += 1) out[base + k] = this.readU8(info.addr + base + k);
            }
            this.writeVecBytes(info.reg, out, total);
          } else {
            const src = this.vecBytes(info.reg, total);
            for (let i = 0; i < lanes; i += 1) {
              const base = i * elem;
              if ((mask[base + elem - 1] & 0x80) === 0) continue;
              for (let k = 0; k < elem; k += 1) this.writeU8(info.addr + base + k, src[base + k]);
            }
          }
          return;
        }
        case 0x90: { // vpgatherdd（W=0，32 位数据/32 位索引）；W=1 是 vpgatherdq
          const info = this.vsib();
          if (vex.w) {
            // VPGATHERDQ：每 lane 读 64 位数据，索引是 32 位（256 位目标用 xmm 作索引向量）。
            const lanes = total / 8;
            const idx = new Int32Array(this.vecBytes(info.indexVec, total).buffer);
            const mask = new BigUint64Array(this.vecBytes(vex.vvvv, total).buffer);
            const dest = new BigUint64Array(this.vecBytes(info.reg, total).buffer);
            for (let i = 0; i < lanes; i += 1) {
              if ((mask[i] >> 63n) !== 0n) {
                const addr = (info.base + idx[i] * (1 << info.scale)) >>> 0;
                dest[i] = this.readU64(addr);
              }
            }
            this.writeVecBytes(info.reg, new Uint8Array(dest.buffer), total);
            this.writeVecBytes(vex.vvvv, new Uint8Array(total), total);
            return;
          }
          const lanes = total / 4;
          const idx = new Int32Array(this.vecBytes(info.indexVec, total).buffer);
          const maskBytes = this.vecBytes(vex.vvvv, total);
          const mask = new Int32Array(maskBytes.buffer);
          const destBytes = this.vecBytes(info.reg, total);
          const dest = new Int32Array(destBytes.buffer);
          for (let i = 0; i < lanes; i += 1) {
            if (mask[i] < 0) {
              const addr = (info.base + idx[i] * (1 << info.scale)) >>> 0;
              dest[i] = this.readU32(addr) | 0;
            }
          }
          this.writeVecBytes(info.reg, new Uint8Array(dest.buffer), total);
          // 成功完成后 gather 会把 mask 寄存器清空（见 Intel AVX2 语义与真机对拍）。
          this.writeVecBytes(vex.vvvv, new Uint8Array(total), total);
          return;
        }
        case 0x91: { // vpgatherqq（W=1，64 位数据/索引）；W=0 是 vpgatherqd（32 位数据、64 位索引）
          const info = this.vsib();
          if (!vex.w) {
            // VPGATHERQD：用 64 位索引加载 32 位数据；256 位形式用 ymm 索引、xmm 目标/mask。
            const lanes = total / 8;
            const idx = new BigInt64Array(this.vecBytes(info.indexVec, total).buffer);
            const mask = new Int32Array(this.vecBytes(vex.vvvv, 16).buffer);
            const dest = new Int32Array(this.vecBytes(info.reg, 16).buffer);
            const base = BigInt(info.base);
            const step = 1n << BigInt(info.scale);
            for (let i = 0; i < lanes; i += 1) {
              if (mask[i] < 0) {
                const addr = Number(BigInt.asUintN(32, base + idx[i] * step));
                dest[i] = this.readU32(addr) | 0;
              }
            }
            this.writeVecBytes(info.reg, new Uint8Array(dest.buffer), 16);
            this.writeVecBytes(vex.vvvv, new Uint8Array(16), 16);
            return;
          }
          const lanes = total / 8;
          const idx = new BigInt64Array(this.vecBytes(info.indexVec, total).buffer);
          const mask = new BigUint64Array(this.vecBytes(vex.vvvv, total).buffer);
          const dest = new BigUint64Array(this.vecBytes(info.reg, total).buffer);
          const base = BigInt(info.base);
          const step = 1n << BigInt(info.scale);
          for (let i = 0; i < lanes; i += 1) {
            if ((mask[i] >> 63n) !== 0n) {
              const addr = Number(BigInt.asUintN(32, base + idx[i] * step));
              dest[i] = this.readU64(addr);
            }
          }
          this.writeVecBytes(info.reg, new Uint8Array(dest.buffer), total);
          this.writeVecBytes(vex.vvvv, new Uint8Array(total), total);
          return;
        }
        case 0x78: case 0x79: case 0x59: { // vpbroadcastb / vpbroadcastw / vpbroadcastq
          const info = this.modrm();
          const elem = opcode === 0x78 ? 1 : opcode === 0x79 ? 2 : 8;
          const out = new Uint8Array(total);
          if (info.isReg) {
            const base = info.rm * 16;
            for (let i = 0; i < total; i += elem) {
              for (let k = 0; k < elem; k += 1) out[i + k] = this.xmm[base + k];
            }
          } else {
            for (let i = 0; i < total; i += elem) {
              for (let k = 0; k < elem; k += 1) out[i + k] = this.readU8(info.addr + k);
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x18: { // vbroadcastss
          const info = this.modrm();
          const value = this.readU32(info.addr);
          const out = new Uint8Array(total);
          const view = new Uint32Array(out.buffer);
          view.fill(value);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x19: { // vbroadcastsd
          const info = this.modrm();
          const value = this.readU64(info.addr);
          const out = new Uint8Array(total);
          const view = new BigUint64Array(out.buffer);
          view.fill(value);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x1a: case 0x5a: { // vbroadcastf128 / vbroadcasti128：16 字节同时写低/高半
          const info = this.modrm();
          const low = this.readVecBytes(info, 16);
          const out = new Uint8Array(total);
          out.set(low, 0);
          if (total === 32) out.set(low, 16);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x29: case 0x37: { // vpcmpeqq / vpcmpgtq
          const info = this.modrm();
          const a = this.vecBytes(vex.vvvv, total);
          const b = this.readVecBytes(info, total);
          const av = new BigInt64Array(a.buffer), bv = new BigInt64Array(b.buffer);
          const out = new Uint8Array(total);
          const ov = new BigInt64Array(out.buffer);
          for (let i = 0; i < total / 8; i += 1) {
            const keep = opcode === 0x29 ? av[i] === bv[i] : av[i] > bv[i];
            ov[i] = keep ? -1n : 0n;
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x28: { // vpmuldq：偶数 32 位 lane 有符号乘，结果存 64 位
          const info = this.modrm();
          const a = new Int32Array(this.vecBytes(vex.vvvv, total).buffer);
          const b = new Int32Array(this.readVecBytes(info, total).buffer);
          const out = new Uint8Array(total);
          const o = new BigUint64Array(out.buffer);
          for (let i = 0; i < total / 8; i += 1) o[i] = BigInt.asUintN(64, BigInt(a[i * 2]) * BigInt(b[i * 2]));
          this.writeVecEvex(info.reg, out, total, vex, 8);
          return;
        }
        case 0x38: case 0x3c: { // vpminsb / vpmaxsb
          const info = this.modrm();
          const max = opcode === 0x3c;
          const a = new Int8Array(this.vecBytes(vex.vvvv, total).buffer);
          const b = new Int8Array(this.readVecBytes(info, total).buffer);
          const out = new Uint8Array(total);
          const o = new Int8Array(out.buffer);
          for (let i = 0; i < total; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
          this.writeVecEvex(info.reg, out, total, vex, 1);
          return;
        }
        case 0x96: case 0x97: case 0x98: case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e: case 0x9f:
        case 0xa6: case 0xa7: case 0xa8: case 0xa9: case 0xaa: case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf:
        case 0xb6: case 0xb7: case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf: { // FMA3
          const info = this.modrm();
          const scalar = (opcode & 1) === 1;
          const outTotal = scalar ? 16 : total;
          const elem = vex.w ? 8 : 4;
          const variant = opcode < 0xa0 ? 132 : opcode < 0xb0 ? 213 : 231;
          let kind;
          switch (opcode & 0x0e) {
            case 0x06: kind = (opcode & 1) ? 'subadd' : 'addsub'; break;
            case 0x08: kind = 'add'; break;
            case 0x0a: kind = 'sub'; break;
            case 0x0c: kind = 'nmadd'; break;
            default: kind = 'nmsub';
          }
          const dstOld = this.vecBytes(info.reg, outTotal);
          const src1 = this.vecBytes(vex.vvvv, outTotal);
          const src2 = scalar
            ? (info.isReg ? this.vecBytes(info.rm, 16) : this.readVecBytes(info, elem))
            : this.readVecBytes(info, outTotal);
          const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
          const get = (b, i) => elem === 4 ? dv(b).getFloat32(i * 4, true) : dv(b).getFloat64(i * 8, true);
          const out = new Uint8Array(outTotal);
          const odv = new DataView(out.buffer);
          const lanes = scalar ? 1 : outTotal / elem;
          for (let i = 0; i < lanes; i += 1) {
            const oldD = get(dstOld, i);
            const s1 = get(src1, i);
            const s2 = get(src2, i);
            let a, b, c;
            if (variant === 132) { a = oldD; b = s1; c = s2; }
            else if (variant === 213) { a = s1; b = oldD; c = s2; }
            else { a = s1; b = s2; c = oldD; }
            let r;
            if (kind === 'add') r = a * b + c;
            else if (kind === 'sub') r = a * b - c;
            else if (kind === 'nmadd') r = -(a * b) + c;
            else if (kind === 'nmsub') r = -(a * b) - c;
            else if (kind === 'addsub') r = (i & 1) ? a * b + c : a * b - c;
            else r = (i & 1) ? a * b - c : a * b + c;
            if (elem === 4) odv.setFloat32(i * 4, r, true); else odv.setFloat64(i * 8, r, true);
          }
          if (scalar) {
            const merged = new Uint8Array(16);
            merged.set(src1);
            merged.set(out.subarray(0, elem), 0);
            this.writeVecBytes(info.reg, merged, 16);
          } else {
            this.writeVecBytes(info.reg, out, outTotal);
          }
          return;
        }
        case 0x2a: { // vmovntdqa：非临时对齐加载
          const info = this.modrm();
          this.writeVecBytes(info.reg, this.readVecBytes(info, total), total);
          return;
        }
        case 0x2c: case 0x2d: { // vmaskmovps/pd 加载：按 mask lane 符号位读取，否则清零
          const info = this.modrm();
          if (info.isReg) throw new Error(`vmaskmov 需要内存操作数 @0x${(this.rip - 1).toString(16)}`);
          const elem = opcode === 0x2d ? 8 : 4;
          const mask = this.vecBytes(vex.vvvv, total);
          const out = new Uint8Array(total);
          for (let lane = 0; lane < total / elem; lane += 1) {
            if (mask[lane * elem + elem - 1] & 0x80) {
              for (let j = 0; j < elem; j += 1) out[lane * elem + j] = this.readU8(info.addr + lane * elem + j);
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x2e: case 0x2f: { // vmaskmovps/pd 存储：只写 mask 符号位为 1 的 lane
          const info = this.modrm();
          if (info.isReg) throw new Error(`vmaskmov 需要内存操作数 @0x${(this.rip - 1).toString(16)}`);
          const elem = opcode === 0x2f ? 8 : 4;
          const mask = this.vecBytes(vex.vvvv, total);
          const data = this.vecBytes(info.reg, total);
          for (let lane = 0; lane < total / elem; lane += 1) {
            if (!(mask[lane * elem + elem - 1] & 0x80)) continue;
            for (let j = 0; j < elem; j += 1) this.writeU8(info.addr + lane * elem + j, data[lane * elem + j]);
          }
          return;
        }
        case 0x2b: { // vpackusdw：有符号 32 位饱和打包为无符号 16 位
          const info = this.modrm();
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const v1 = new DataView(src1.buffer), v2 = new DataView(src2.buffer);
          const out = new Uint8Array(total);
          const vo = new DataView(out.buffer);
          for (let lane = 0; lane < total / 16; lane += 1) {
            for (let i = 0; i < 4; i += 1) {
              const a = Math.max(0, Math.min(65535, v1.getInt32(lane * 16 + i * 4, true)));
              const b = Math.max(0, Math.min(65535, v2.getInt32(lane * 16 + i * 4, true)));
              vo.setUint16(lane * 16 + i * 2, a, true);
              vo.setUint16(lane * 16 + 8 + i * 2, b, true);
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x39: case 0x3a: case 0x3b: case 0x3d: case 0x3e: case 0x3f: { // vpminsd/uw/ud、vpmaxsd/uw/ud
          const info = this.modrm();
          const max = opcode === 0x3d || opcode === 0x3e || opcode === 0x3f;
          const word = opcode === 0x3a || opcode === 0x3e;
          const unsigned = opcode === 0x3a || opcode === 0x3b || opcode === 0x3e || opcode === 0x3f;
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (word) {
            const a = unsigned ? new Uint16Array(src1.buffer) : new Int16Array(src1.buffer);
            const b = unsigned ? new Uint16Array(src2.buffer) : new Int16Array(src2.buffer);
            const o = unsigned ? new Uint16Array(out.buffer) : new Int16Array(out.buffer);
            for (let i = 0; i < total / 2; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
          } else if (unsigned) {
            const a = new Uint32Array(src1.buffer), b = new Uint32Array(src2.buffer), o = new Uint32Array(out.buffer);
            for (let i = 0; i < total / 4; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
          } else {
            const a = new Int32Array(src1.buffer), b = new Int32Array(src2.buffer), o = new Int32Array(out.buffer);
            for (let i = 0; i < total / 4; i += 1) o[i] = max ? Math.max(a[i], b[i]) : Math.min(a[i], b[i]);
          }
          this.writeVecEvex(info.reg, out, total, vex, word ? 2 : 4);
          return;
        }
        case 0x1c: case 0x1d: case 0x1e: { // vpabsb / vpabsw / vpabsd
          const info = this.modrm();
          const elem = opcode === 0x1c ? 1 : opcode === 0x1d ? 2 : 4;
          const src = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (elem === 1) {
            const a = new Int8Array(src.buffer), o = new Int8Array(out.buffer);
            for (let i = 0; i < total; i += 1) o[i] = Math.abs(a[i]);
          } else if (elem === 2) {
            const a = new Int16Array(src.buffer), o = new Int16Array(out.buffer);
            for (let i = 0; i < total / 2; i += 1) o[i] = Math.abs(a[i]);
          } else {
            const a = new Int32Array(src.buffer), o = new Int32Array(out.buffer);
            for (let i = 0; i < total / 4; i += 1) o[i] = a[i] === -2147483648 ? -2147483648 : Math.abs(a[i]);
          }
          this.writeVecEvex(info.reg, out, total, vex, elem);
          return;
        }
        case 0x40: { // vpmulld：32 位 lane 有符号乘取低 32 位
          const info = this.modrm();
          const a = new Int32Array(this.vecBytes(vex.vvvv, total).buffer);
          const b = new Int32Array(this.readVecBytes(info, total).buffer);
          const out = new Uint8Array(total);
          const o = new Int32Array(out.buffer);
          for (let i = 0; i < total / 4; i += 1) o[i] = Math.imul(a[i], b[i]);
          this.writeVecEvex(info.reg, out, total, vex, 4);
          return;
        }
        case 0x58: { // vpbroadcastd
          const info = this.modrm();
          const value = this.readU32(info.addr);
          const out = new Uint8Array(total);
          const view = new Uint32Array(out.buffer);
          view.fill(value);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        default:
          break;
      }
    }
    if (vex.mm === 3) {
      switch (opcode) {
        case 0x0e: { // vpblendw：imm 的 8 位在每个 128 位通道选 16 位元素
          const info = this.modrm();
          const imm = this.fetch8();
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 8; i += 1) {
              const pick = (imm >> i) & 1 ? src2 : src1;
              out.set(pick.subarray(half * 16 + i * 2, half * 16 + i * 2 + 2), half * 16 + i * 2);
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x25: { // vpternlogd/q：imm8 真值表按 (A=dest,B=src1,C=src2) 逐位运算
          const info = this.modrm();
          const imm = this.fetch8();
          const dst = this.vecBytes(info.reg, total);
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let i = 0; i < total; i += 1) {
            const a = dst[i];
            const b = src1[i];
            const c = src2[i];
            let r = 0;
            for (let bit = 0; bit < 8; bit += 1) {
              const index = (((a >> bit) & 1) << 2) | (((b >> bit) & 1) << 1) | ((c >> bit) & 1);
              if ((imm >> index) & 1) r |= 1 << bit;
            }
            out[i] = r;
          }
          this.writeVecEvex(info.reg, out, total, vex, vex.w ? 8 : 4);
          return;
        }
        case 0x00: case 0x01: { // vpermq / vpermpd：imm 每 2 位选一个 64 位 lane
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let i = 0; i < total / 8; i += 1) {
            const sel = (imm >> (i * 2)) & 3;
            out.set(src.subarray(sel * 8, sel * 8 + 8), i * 8);
          }
          this.writeVecEvex(info.reg, out, total, vex, 8);
          return;
        }
        case 0x02: case 0x0c: { // vpblendd / vpblendps：imm 的位逐个选 32 位元素（256 位用 8 位）
          const info = this.modrm();
          const imm = this.fetch8();
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let i = 0; i < total / 4; i += 1) {
            const pick = (imm >> i) & 1 ? src2 : src1;
            out.set(pick.subarray(i * 4, i * 4 + 4), i * 4);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x08: case 0x09: { // vroundps / vroundpd
          const info = this.modrm();
          const imm = this.fetch8();
          const elem = opcode === 0x08 ? 4 : 8;
          const src = this.readVecBytes(info, total);
          const sv = new DataView(src.buffer);
          const out = new Uint8Array(total);
          const ov = new DataView(out.buffer);
          for (let i = 0; i < total / elem; i += 1) {
            const v = elem === 4 ? sv.getFloat32(i * elem, true) : sv.getFloat64(i * elem, true);
            const r = roundFloat(v, imm & 3);
            if (elem === 4) ov.setFloat32(i * elem, r, true); else ov.setFloat64(i * elem, r, true);
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x0a: case 0x0b: { // vroundss / vroundsd
          const info = this.modrm();
          const imm = this.fetch8();
          const elem = opcode === 0x0a ? 4 : 8;
          const src2 = info.isReg ? this.vecBytes(info.rm, 16).subarray(0, elem) : this.readVecBytes(info, elem);
          const sv = new DataView(src2.buffer, src2.byteOffset, src2.byteLength);
          const v = elem === 4 ? sv.getFloat32(0, true) : sv.getFloat64(0, true);
          const out = this.vecBytes(vex.vvvv, 16);
          const ov = new DataView(out.buffer);
          const r = roundFloat(v, imm & 3);
          if (elem === 4) ov.setFloat32(0, r, true); else ov.setFloat64(0, r, true);
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        case 0x05: { // vpermilpd 立即数：每 qword 用 imm 的对应位在其 128 位通道内选低/高 qword
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let i = 0; i < total / 8; i += 1) {
            const half = i >> 1;
            const sel = (imm >> i) & 1;
            out.set(src.subarray((half * 2 + sel) * 8, (half * 2 + sel) * 8 + 8), i * 8);
          }
          this.writeVecEvex(info.reg, out, total, vex, 8);
          return;
        }
        case 0x06: case 0x46: { // vperm2f128 / vperm2i128：imm 低 4 位选低半、高 4 位选高半，bit3/bit7 表示置零
          const info = this.modrm();
          const imm = this.fetch8();
          const src1 = this.vecBytes(vex.vvvv, 32);
          const src2 = this.readVecBytes(info, 32);
          const half = (selector) => {
            if (selector & 8) return null;
            switch (selector & 3) {
              case 0: return src1.subarray(0, 16);
              case 1: return src1.subarray(16, 32);
              case 2: return src2.subarray(0, 16);
              default: return src2.subarray(16, 32);
            }
          };
          const low = half(imm & 0x0f);
          const high = half((imm >> 4) & 0x0f);
          const out = new Uint8Array(total);
          if (low) out.set(low, 0);
          if (high && total === 32) out.set(high, 16);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x22: { // vpinsrd / vpinsrq：从 GPR/内存插入一个 dword/qword
          const info = this.modrm();
          const imm = this.fetch8();
          const elem = vex.w ? 8 : 4;
          const val = info.isReg
            ? this.readReg(info.rm, vex.w ? 64 : 32)
            : (vex.w ? this.readU64(info.addr) : BigInt(this.readU32(info.addr)));
          const out = this.vecBytes(vex.vvvv, 16);
          const dstIdx = elem === 8 ? (imm & 1) : (imm & 3);
          const ov = new DataView(out.buffer);
          if (elem === 8) ov.setBigUint64(dstIdx * 8, BigInt.asUintN(64, val), true);
          else ov.setUint32(dstIdx * 4, Number(val & 0xffffffffn), true);
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        case 0x21: { // vinsertps：src1 复制后插入 src2 的一个 dword，再按 imm 低位清零
          const info = this.modrm();
          const imm = this.fetch8();
          if (total !== 16) throw new Error('vinsertps 仅支持 128 位');
          const src1 = this.vecBytes(vex.vvvv, 16);
          const src2 = info.isReg ? this.vecBytes(info.rm, 4) : this.readVecBytes(info, 4);
          const out = new Uint8Array(16);
          out.set(src1);
          const dstIdx = (imm >>> 4) & 3;
          const srcIdx = (imm >>> 6) & 3;
          out.set(src2.subarray(srcIdx * 4, srcIdx * 4 + 4), dstIdx * 4);
          for (let i = 0; i < 4; i += 1) if (imm & (1 << i)) out.fill(0, i * 4, i * 4 + 4);
          this.writeVecBytes(info.reg, out, 16);
          return;
        }
        case 0x0f: { // vpalignr：每个 128 位通道把 src1(高)/src2(低) 拼接后按 imm8 字节右移
          const info = this.modrm();
          const imm = this.fetch8();
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 16; i += 1) {
              const index = i + imm;
              if (index < 16) out[half * 16 + i] = src2[half * 16 + index];
              else if (index < 32) out[half * 16 + i] = src1[half * 16 + index - 16];
            }
          }
          this.writeVecEvex(info.reg, out, total, vex, 1);
          return;
        }
        case 0x04: { // vpermilps：每 128 位通道内按 imm8 选 lane（编译器用它替代 vpshufd）
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          for (let half = 0; half < total / 16; half += 1) {
            for (let i = 0; i < 4; i += 1) {
              const sel = ((imm >> (i * 2)) & 3) * 4;
              out.set(src.subarray(half * 16 + sel, half * 16 + sel + 4), half * 16 + i * 4);
            }
          }
          this.writeVecEvex(info.reg, out, total, vex, 4);
          return;
        }
        case 0x4a: case 0x4b: case 0x4c: { // vblendvps / vblendvpd / vpblendvb（mask 寄存器在 imm[7:4]）
          const info = this.modrm();
          const imm = this.fetch8();
          const mask = this.vecBytes((imm >> 4) & 0xf, total);
          const src1 = this.vecBytes(vex.vvvv, total);
          const src2 = this.readVecBytes(info, total);
          const out = new Uint8Array(total);
          if (opcode === 0x4c) {
            // vpblendvb：按字节最高位选择。
            for (let i = 0; i < total; i += 1) out[i] = (mask[i] & 0x80) ? src2[i] : src1[i];
          } else {
            const elem = opcode === 0x4b ? 8 : 4;
            for (let i = 0; i < total / elem; i += 1) {
              const pick = mask[(i + 1) * elem - 1] & 0x80 ? src2 : src1;
              out.set(pick.subarray(i * elem, (i + 1) * elem), i * elem);
            }
          }
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x1d: { // vcvtps2ph：float32 转 half，imm[1:0] 选舍入模式
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.vecBytes(info.reg, total);
          const sview = new DataView(src.buffer);
          const out = new Uint8Array(16);
          const mode = imm & 3;
          for (let i = 0; i < total / 4; i += 1) {
            const h = floatToHalfBits(sview.getUint32(i * 4, true), mode);
            out[i * 2] = h & 0xff;
            out[i * 2 + 1] = (h >>> 8) & 0xff;
          }
          const halfBytes = total / 2;
          if (info.isReg) {
            const padded = new Uint8Array(16);
            padded.set(out.subarray(0, halfBytes));
            this.writeVecBytes(info.rm, padded, 16);
          } else {
            for (let i = 0; i < halfBytes; i += 1) this.writeU8(info.addr + i, out[i]);
          }
          return;
        }
        case 0x16: { // vpextrd / vpextrq：从 xmm 取 dword/qword 写入 GPR 或内存
          const info = this.modrm();
          const imm = this.fetch8();
          const elem = vex.w ? 8 : 4;
          const src = this.vecBytes(info.reg, 16);
          const idx = elem === 8 ? (imm & 1) : (imm & 3);
          const sv = new DataView(src.buffer);
          const value = elem === 8 ? sv.getBigUint64(idx * 8, true) : BigInt(sv.getUint32(idx * 4, true));
          this.writeRm(elem * 8, info, value);
          return;
        }
        case 0x17: { // vextractps：从 xmm 取一个 dword 写入 GPR 或内存
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.vecBytes(info.reg, 16);
          const view = new DataView(src.buffer);
          const value = view.getUint32((imm & 3) * 4, true);
          this.writeRm(32, info, BigInt(value));
          return;
        }
        case 0x18: case 0x38: { // vinsertf128 / vinserti128：把 128 位插入 dst 的某一半
          const info = this.modrm();
          const imm = this.fetch8();
          const src1 = this.vecBytes(vex.vvvv, total);
          const low = this.readVecBytes(info, 16);
          const out = new Uint8Array(total);
          out.set(src1);
          out.set(low, (imm & 1) ? 16 : 0);
          this.writeVecBytes(info.reg, out, total);
          return;
        }
        case 0x19: case 0x39: { // vextractf128 / vextracti128：把某一半存到 r/m128
          const info = this.modrm();
          const imm = this.fetch8();
          const src = this.vecBytes(vex.vvvv, total);
          const half = src.subarray((imm & 1) ? 16 : 0, (imm & 1) ? 32 : 16);
          if (info.isReg) {
            this.xmm.set(half, info.rm * 16);
            this.ymmHi.fill(0, info.rm * 16, info.rm * 16 + 16);
          } else {
            for (let i = 0; i < 16; i += 4) {
              this.writeU32(info.addr + i, (half[i] | (half[i + 1] << 8) | (half[i + 2] << 16) | (half[i + 3] << 24)) >>> 0);
            }
          }
          return;
        }
        default:
          break;
      }
    }
    throw new Error(`未实现的 AVX 指令 ${vex.mm === 2 ? '0F 38' : '0F 3A'} ${opcode.toString(16)} @0x${(this.rip - 1).toString(16)}`);
  }

  /** 饱和加减（paddsb/psubusw 等）。signed 决定元素是否有符号，add 决定加还是减。 */
  sseSaturating(info, elemBytes, signed, add) {
    const bits = elemBytes * 8;
    const mask = (1n << BigInt(bits)) - 1n;
    const low = signed ? -(1n << BigInt(bits - 1)) : 0n;
    const high = signed ? (1n << BigInt(bits - 1)) - 1n : mask;
    this.sseElem(info, elemBytes, (a, b) => {
      const av = signed ? BigInt.asIntN(bits, a) : a;
      const bv = signed ? BigInt.asIntN(bits, b) : b;
      let result = add ? av + bv : av - bv;
      if (result < low) result = low;
      if (result > high) result = high;
      return BigInt.asUintN(bits, result);
    });
  }

  /** PACKSSWB / PACKUSWB / PACKSSDW：把目标与源的元素截断/饱和成更窄的元素。 */
  ssePack(info, fromBytes, signed) {
    const toBytes = fromBytes / 2;
    const fromBits = fromBytes * 8;
    const toBits = toBytes * 8;
    const low = signed ? -(1n << BigInt(toBits - 1)) : 0n;
    const high = signed ? (1n << BigInt(toBits - 1)) - 1n : (1n << BigInt(toBits)) - 1n;
    const dst = this.sseDstBytes(info.reg);
    const src = this.sseBytes(info);
    const out = new Uint8Array(16);
    const readLane = (arr, lane) => {
      let value = 0n;
      for (let i = fromBytes - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(arr[lane * fromBytes + i]);
      return BigInt.asIntN(fromBits, value);
    };
    const lanesPerReg = 16 / fromBytes;
    let outLane = 0;
    for (const arr of [dst, src]) {
      for (let lane = 0; lane < lanesPerReg; lane += 1) {
        let value = readLane(arr, lane);
        if (value < low) value = low;
        if (value > high) value = high;
        const v = BigInt.asUintN(toBits, value);
        for (let i = 0; i < toBytes; i += 1) {
          out[outLane * toBytes + i] = Number((v >> BigInt(i * 8)) & 0xffn);
        }
        outLane += 1;
      }
    }
    this.sseWrite(info.reg, out);
  }

  /** 取 SSE 源操作数（寄存器或内存）的 16 字节。 */
  sseBytes(info) {
    const out = new Uint8Array(16);
    if (info.isReg) {
      out.set(this.xmm.subarray(info.rm * 16, info.rm * 16 + 16));
    } else {
      for (let i = 0; i < 16; i += 1) out[i] = this.readU8(info.addr + i);
    }
    return out;
  }

  /** 取目标 XMM 的 16 字节。 */
  sseDstBytes(reg) {
    return this.xmm.slice(reg * 16, reg * 16 + 16);
  }

  /** 把 16 字节写回目标 XMM。 */
  sseWrite(reg, bytes) {
    this.xmm.set(bytes, reg * 16);
  }

  /** 逐元素整数运算（elemBytes = 1/2/4/8），回调拿到无符号 BigInt。 */
  sseElem(info, elemBytes, fn) {
    const dst = this.sseDstBytes(info.reg);
    const src = this.sseBytes(info);
    const out = new Uint8Array(16);
    const lanes = 16 / elemBytes;
    const mask = (1n << BigInt(elemBytes * 8)) - 1n;
    for (let lane = 0; lane < lanes; lane += 1) {
      let a = 0n;
      let b = 0n;
      for (let i = elemBytes - 1; i >= 0; i -= 1) {
        a = (a << 8n) | BigInt(dst[lane * elemBytes + i]);
        b = (b << 8n) | BigInt(src[lane * elemBytes + i]);
      }
      const value = fn(a, b, BigInt(elemBytes * 8)) & mask;
      for (let i = 0; i < elemBytes; i += 1) {
        out[lane * elemBytes + i] = Number((value >> BigInt(i * 8)) & 0xffn);
      }
    }
    this.sseWrite(info.reg, out);
  }

  /** PUNPCK 系列：按元素交错目标与源的低半/高半。 */
  sseUnpack(info, elemBytes, high) {
    const dst = this.sseDstBytes(info.reg);
    const src = this.sseBytes(info);
    const lanes = 8 / elemBytes;
    const start = high ? 8 : 0;
    const out = new Uint8Array(16);
    for (let lane = 0; lane < lanes; lane += 1) {
      for (let i = 0; i < elemBytes; i += 1) {
        out[(lane * 2) * elemBytes + i] = dst[start + lane * elemBytes + i];
        out[(lane * 2 + 1) * elemBytes + i] = src[start + lane * elemBytes + i];
      }
    }
    this.sseWrite(info.reg, out);
  }

  /**
   * PSRL / PSRA / PSLL：按元素逻辑右移、算术右移、左移。
   *
   * count 取自源操作数低 64 位；超过元素位宽时逻辑移位得 0、算术右移得符号位。
   */
  sseShift(info, elemBytes, kind) {
    const src = this.sseBytes(info);
    let count = 0;
    for (let i = 7; i >= 0; i -= 1) count = count * 256 + src[i];
    this.sseShiftImm(info, elemBytes, kind, count);
  }

  /** 立即数形式的打包移位（0F 71/72/73 的 reg 字段选子操作）。 */
  sseShiftImm(info, elemBytes, kind, count) {
    const dst = this.sseDstBytes(info.reg);
    const bits = elemBytes * 8;
    const mask = (1n << BigInt(bits)) - 1n;
    const out = new Uint8Array(16);
    for (let lane = 0; lane < 16 / elemBytes; lane += 1) {
      let value = 0n;
      for (let i = elemBytes - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(dst[lane * elemBytes + i]);
      let result;
      if (count === 0) result = value;
      else if (kind === 'l') result = count >= bits ? 0n : (value << BigInt(count)) & mask;
      else if (kind === 'r') result = count >= bits ? 0n : value >> BigInt(count);
      else {
        const signed = BigInt.asIntN(bits, value);
        if (count >= bits) result = BigInt.asUintN(bits, signed < 0n ? -1n : 0n);
        else result = BigInt.asUintN(bits, signed >> BigInt(count));
      }
      for (let i = 0; i < elemBytes; i += 1) {
        out[lane * elemBytes + i] = Number((result >> BigInt(i * 8)) & 0xffn);
      }
    }
    this.sseWrite(info.reg, out);
  }

  /**
   * SSE 指令的浮点类型。
   *
   * 强制前缀决定类型：F3 = 标量单精度(ss)，F2 = 标量双精度(sd)，
   * 66 = 双精度打包(pd)，无前缀 = 单精度打包(ps)。
   */
  sseType() {
    if (this.repPrefix === 0xf3) return 'ss';
    if (this.repPrefix === 0xf2) return 'sd';
    if (this.operandSizeOverride) return 'pd';
    return 'ps';
  }

  setFPCompare(a, b) {
    this.zf = a === b ? 1 : 0;
    this.cf = a < b ? 1 : 0;
    this.of = 0;
    this.sf = a > b ? 1 : 0;
    this.pf = 0;
  }

  // ---- x87 浮点栈 ----

  /** 读内存里的单/双精度浮点数。 */
  readFpMem(addr, bytes) {
    const view = new DataView(new ArrayBuffer(8));
    if (bytes === 4) {
      view.setUint32(0, this.readU32(addr), true);
      return view.getFloat32(0, true);
    }
    view.setUint32(0, this.readU32(addr), true);
    view.setUint32(4, this.readU32(addr + 4), true);
    return view.getFloat64(0, true);
  }

  /** 写内存里的单/双精度浮点数。 */
  writeFpMem(addr, value, bytes) {
    const view = new DataView(new ArrayBuffer(8));
    if (bytes === 4) {
      view.setFloat32(0, value, true);
      this.writeU32(addr, view.getUint32(0, true));
      return;
    }
    view.setFloat64(0, value, true);
    this.writeU32(addr, view.getUint32(0, true));
    this.writeU32(addr + 4, view.getUint32(4, true));
  }

  /**
   * 读 80 位扩展精度（10 字节）。
   *
   * 尾数的 bit63 是**显式的整数位**（不是符号位，符号在 bit79），所以必须整体参与
   * 计算：`m * 2^(e-16383-63)`。曾经把 bit63 掩掉，等于每个规格化数都小一半
   * （`0.1L` 读成 0.0375）。模拟器内部仍用 double 承载，精度差异见 AGENTS.md。
   */
  readFpExtended(addr) {
    const mantissa = BigInt.asUintN(64, this.readU64(addr));
    const hi = this.readU16(addr + 8);
    const sign = (hi >> 15) & 1;
    const exponent = hi & 0x7fff;
    let value;
    if (exponent === 0x7fff) value = mantissa === 0x8000000000000000n ? Infinity : NaN;
    else if (exponent === 0 && mantissa === 0n) value = 0;
    // 次正规数按指数 1 计算；BigInt 不能直接和 number 相乘，先转 number（丢低位，见文档）。
    else value = Number(mantissa) * Math.pow(2, (exponent === 0 ? 1 : exponent) - 16383 - 63);
    return sign ? -value : value;
  }

  /**
   * 写 80 位扩展精度（10 字节）。
   *
   * 从 double 的位模式精确展开：规格化数的 80 位尾数是 `整数位 + 52 位小数 << 11`，
   * 指数按 16383 偏置重算。不要用 `Math.log2` + `Math.pow` 拼指数，缩放因子写错一位
   * 就会溢出成垃圾。
   */
  writeFpExtended(addr, value) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    const bits = view.getBigUint64(0, true);
    const sign = Number(bits >> 63n) & 1;
    const exp2 = Number((bits >> 52n) & 0x7ffn);
    const frac = bits & 0xfffffffffffffn;
    let exponent;
    let mantissa;
    if (exp2 === 0x7ff) {
      exponent = 0x7fff;
      mantissa = frac === 0n ? 0x8000000000000000n : 0xc000000000000000n;
    } else if (exp2 === 0 && frac === 0n) {
      exponent = 0;
      mantissa = 0n;
    } else if (exp2 === 0) {
      // double 次正规数：左移到整数位，指数随之减小。
      let shift = 0;
      let m = frac;
      while ((m & 0x8000000000000000n) === 0n) { m <<= 1n; shift += 1; }
      exponent = 15372 - shift;
      mantissa = m;
    } else {
      exponent = exp2 - 1023 + 16383;
      mantissa = 0x8000000000000000n | (frac << 11n);
    }
    this.writeU64(addr, mantissa);
    this.writeU16(addr + 8, (sign << 15) | (exponent & 0x7fff));
  }

  /** 压入浮点值到 x87 栈。 */
  fpPush(value) {
    if (this.fpStack.length >= 8) throw new Error('x87 浮点栈溢出');
    this.fpStack.push(value);
  }

  /** 弹出 x87 栈顶。 */
  fpPop() {
    if (!this.fpStack.length) throw new Error('x87 浮点栈下溢');
    return this.fpStack.pop();
  }

  /** 读第 index 层（0 = st(0)）。 */
  fpSt(index) {
    const pos = this.fpStack.length - 1 - index;
    if (pos < 0) throw new Error('x87 浮点栈下溢');
    return this.fpStack[pos];
  }

  /** 写第 index 层（0 = st(0)）。 */
  fpSetSt(index, value) {
    const pos = this.fpStack.length - 1 - index;
    if (pos < 0) throw new Error('x87 浮点栈下溢');
    this.fpStack[pos] = value;
  }

  /**
   * x87 比较：C3→ZF、C2→PF、C0→CF，并同步状态字。
   *
   * 无序（NaN）时 C3=C2=C0=1；大于时全 0；小于时 C0=1；相等时 C3=1。
   */
  x87Compare(a, b, pop) {
    let c0 = 0;
    let c2 = 0;
    let c3 = 0;
    if (Number.isNaN(a) || Number.isNaN(b)) {
      c0 = 1; c2 = 1; c3 = 1;
    } else if (a > b) {
      c0 = 0; c2 = 0; c3 = 0;
    } else if (a < b) {
      c0 = 1; c2 = 0; c3 = 0;
    } else {
      c0 = 0; c2 = 0; c3 = 1;
    }
    this.fpStatus = (this.fpStatus & ~0x4500) | (c0 << 8) | (c2 << 10) | (c3 << 14);
    this.cf = c0;
    this.pf = c2;
    this.zf = c3;
    this.of = 0;
    this.sf = 0;
    if (pop) this.fpPop();
  }

  /** 按当前舍入模式取整（默认就近偶数）。 */
  x87Round(value) {
    const rounding = this.fpControl & 3;
    if (rounding === 1) return Math.trunc(value);
    if (rounding === 2) return Math.floor(value);
    if (rounding === 3) return Math.ceil(value);
    const floor = Math.floor(value);
    const diff = value - floor;
    if (diff > 0.5) return floor + 1;
    if (diff < 0.5) return floor;
    return floor % 2 === 0 ? floor : floor + 1;
  }

  /** x87 算术：把 src 与 st(0) 按 op 组合，结果写回 st(0)。 */
  x87Arith(op, a, b) {
    switch (op) {
      case 0: return a + b;
      case 1: return a * b;
      case 4: return a - b;
      case 5: return b - a;
      case 6: return a / b;
      case 7: return b / a;
      default: return a;
    }
  }

  /**
   * x87 指令族分派（0xd8..0xdf）。
   *
   * 覆盖 D8/DA/DC/DE 的四则运算与比较，D9/DB/DD/DF 的载入存储与常量，
   * 以及转义操作码（D9 E0..FF）。
   */
  executeX87(opcode) {
    const info = this.modrm();
    const reg = info.reg & 7;
    const rm = info.rm & 7;
    const isReg = info.mod === 3;
    switch (opcode) {
      case 0xd8: { // D8：m32fp 算术 / ST(i) 寄存器形式
        if (isReg) {
          if (reg === 2) { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; }
          if (reg === 3) { this.x87Compare(this.fpSt(0), this.fpSt(rm), true); return; }
          this.fpSetSt(0, this.x87Arith(reg, this.fpSt(0), this.fpSt(rm)));
          return;
        }
        const value = this.readFpMem(info.addr, 4);
        if (reg === 2) { this.x87Compare(this.fpSt(0), value, false); return; }
        if (reg === 3) { this.x87Compare(this.fpSt(0), value, true); return; }
        this.fpSetSt(0, this.x87Arith(reg, this.fpSt(0), value));
        return;
      }
      case 0xda: { // DA：m32fp 算术；寄存器形式是 FCMOVcc 与 FUCOMPP
        if (isReg) {
          if (reg <= 3) {
            // FCMOVB / FCMOVE / FCMOVBE / FCMOVU：条件成立时 st(i) = st(0)。
            const cond = [2, 4, 6, 10][reg];
            if (CONDITION[cond](this)) this.fpSetSt(rm, this.fpSt(0));
            return;
          }
          if (reg === 5) { // FUCOMPP：比较 st(0) 与 st(1) 后弹两层
            this.x87Compare(this.fpSt(0), this.fpSt(1), false);
            this.fpPop();
            this.fpPop();
            return;
          }
          return;
        }
        const value = this.readFpMem(info.addr, 4);
        if (reg === 2) { this.x87Compare(this.fpSt(0), value, false); return; }
        if (reg === 3) { this.x87Compare(this.fpSt(0), value, true); return; }
        this.fpSetSt(0, this.x87Arith(reg, this.fpSt(0), value));
        return;
      }
      case 0xdc: { // DC：m64fp 算术 / ST(i) 寄存器形式（操作数顺序与 D8 相反）
        if (isReg) {
          if (reg === 2) { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; }
          if (reg === 3) { this.x87Compare(this.fpSt(0), this.fpSt(rm), true); return; }
          // DC 的寄存器形式：DC C0+i FADD ST(i),ST(0) 一路都是写回 **ST(i)**，
          // 不是 st(0)。写错目标会让「fldz; fldt; loop: fadd st,st(1)」这种
          // 累加循环把结果留在 st(0)，st(1) 永远是 0。
          switch (reg) {
            case 0: this.fpSetSt(rm, this.fpSt(rm) + this.fpSt(0)); return;
            case 1: this.fpSetSt(rm, this.fpSt(rm) * this.fpSt(0)); return;
            case 4: this.fpSetSt(rm, this.fpSt(0) - this.fpSt(rm)); return;
            case 5: this.fpSetSt(rm, this.fpSt(rm) - this.fpSt(0)); return;
            case 6: this.fpSetSt(rm, this.fpSt(0) / this.fpSt(rm)); return;
            case 7: this.fpSetSt(rm, this.fpSt(rm) / this.fpSt(0)); return;
            default: return;
          }
        }
        const value = this.readFpMem(info.addr, 8);
        if (reg === 2) { this.x87Compare(this.fpSt(0), value, false); return; }
        if (reg === 3) { this.x87Compare(this.fpSt(0), value, true); return; }
        this.fpSetSt(0, this.x87Arith(reg, this.fpSt(0), value));
        return;
      }
      case 0xde: { // DE：m16int 整数算术；寄存器形式是 FADDP/FMULP/FSUBP/FDIVP
        if (isReg) {
          switch (reg) {
            case 0: { // FADDP ST(i), ST(0)：st(i) = st(i) + st(0)，然后弹栈
              const sum = this.fpSt(rm) + this.fpSt(0);
              this.fpSetSt(rm, sum);
              this.fpPop();
              return;
            }
            case 1: { // FMULP
              const product = this.fpSt(rm) * this.fpSt(0);
              this.fpSetSt(rm, product);
              this.fpPop();
              return;
            }
            case 2: { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; }
            case 3: { this.x87Compare(this.fpSt(0), this.fpSt(rm), true); return; }
            case 4: { // FSUBRP ST(i), ST(0)：st(i) = st(0) - st(i)，然后弹栈
              const diff = this.fpSt(0) - this.fpSt(rm);
              this.fpSetSt(rm, diff);
              this.fpPop();
              return;
            }
            case 5: { // FSUBP ST(i), ST(0)：st(i) = st(i) - st(0)，然后弹栈
              const diff = this.fpSt(rm) - this.fpSt(0);
              this.fpSetSt(rm, diff);
              this.fpPop();
              return;
            }
            case 6: { // FDIVRP ST(i), ST(0)：st(i) = st(0) / st(i)，然后弹栈
              const quotient = this.fpSt(0) / this.fpSt(rm);
              this.fpSetSt(rm, quotient);
              this.fpPop();
              return;
            }
            case 7: { // FDIVP ST(i), ST(0)：st(i) = st(i) / st(0)，然后弹栈
              const quotient = this.fpSt(rm) / this.fpSt(0);
              this.fpSetSt(rm, quotient);
              this.fpPop();
              return;
            }
            default: return;
          }
        }
        const value = Number(BigInt.asIntN(16, BigInt(this.readU16(info.addr))));
        if (reg === 2) { this.x87Compare(this.fpSt(0), value, false); return; }
        if (reg === 3) { this.x87Compare(this.fpSt(0), value, true); return; }
        this.fpSetSt(0, this.x87Arith(reg, this.fpSt(0), value));
        return;
      }
      case 0xd9: { // D9：单精度载入/存储、常量与转义操作码
        if (isReg) {
          if (reg === 0) { this.fpPush(this.fpSt(rm)); return; } // FLD ST(i)
          if (reg === 1) { // FXCH ST(i)
            const top = this.fpSt(0);
            this.fpSetSt(0, this.fpSt(rm));
            this.fpSetSt(rm, top);
            return;
          }
          if (reg === 2) return; // FNOP
          if (reg === 3) { // FSTP ST(i)
            this.fpSetSt(rm, this.fpSt(0));
            this.fpPop();
            return;
          }
          return this.x87Escape(info.reg & 7, rm);
        }
        switch (reg) {
          case 0: this.fpPush(this.readFpMem(info.addr, 4)); return; // FLD m32fp
          case 1: this.writeFpMem(info.addr, this.fpSt(0), 4); return; // FST m32fp
          case 2: this.writeFpMem(info.addr, this.fpSt(0), 4); return; // FST m32fp
          case 3: { // FSTP m32fp
            const value = this.fpSt(0);
            this.writeFpMem(info.addr, value, 4);
            this.fpPop();
            return;
          }
          case 5: this.fpControl = this.readU16(info.addr); return; // FLDCW m16
          case 7: this.writeU16(info.addr, this.fpControl); return; // FNSTCW m16
          default: return; // FLDENV / FNSTENV：环境不建模，忽略
        }
      }
      case 0xdb: { // DB：整数载入/存储、m80 载入存储、FCMOVcc、FCOMI
        if (isReg) {
          if (reg <= 3) {
            const cond = [3, 5, 7, 11][reg];
            if (CONDITION[cond](this)) this.fpSetSt(rm, this.fpSt(0));
            return;
          }
          if (reg === 5) { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; } // FUCOMI
          if (reg === 6) { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; } // FCOMI
          return;
        }
        switch (reg) {
          case 0: this.fpPush(Number(BigInt.asIntN(32, BigInt(this.readU32(info.addr))))); return; // FILD m32int
          case 1: { // FISTTP m32int（截断）
            this.writeU32(info.addr, Number(BigInt.asIntN(32, BigInt(Math.trunc(this.fpSt(0))))));
            this.fpPop();
            return;
          }
          case 2: { // FIST m32int
            this.writeU32(info.addr, Number(BigInt.asIntN(32, BigInt(this.x87Round(this.fpSt(0))))));
            return;
          }
          case 3: { // FISTP m32int
            this.writeU32(info.addr, Number(BigInt.asIntN(32, BigInt(this.x87Round(this.fpSt(0))))));
            this.fpPop();
            return;
          }
          case 5: { this.fpPush(this.readFpExtended(info.addr)); return; } // FLD m80fp
          case 7: { // FSTP m80fp
            this.writeFpExtended(info.addr, this.fpSt(0));
            this.fpPop();
            return;
          }
          default: return; // FBLD m80dec：BCD 格式不建模
        }
      }
      case 0xdd: { // DD：双精度载入/存储、FFREE、FUCOM
        if (isReg) {
          if (reg === 0) { this.fpStack[rm] = undefined; return; } // FFREE ST(i)
          if (reg === 2) { this.fpSetSt(rm, this.fpSt(0)); return; } // FST ST(i)
          if (reg === 3) { // FSTP ST(i)
            this.fpSetSt(rm, this.fpSt(0));
            this.fpPop();
            return;
          }
          if (reg === 5) { this.x87Compare(this.fpSt(0), this.fpSt(rm), false); return; } // FUCOM
          if (reg === 6) { this.x87Compare(this.fpSt(0), this.fpSt(rm), true); return; } // FUCOMP
          if (reg === 7) { // FNSTSW AX
            this.writeReg(0, 16, BigInt(this.fpStatus & 0xffff));
            return;
          }
          return;
        }
        switch (reg) {
          case 0: this.fpPush(this.readFpMem(info.addr, 8)); return; // FLD m64fp
          case 1: this.writeFpMem(info.addr, this.fpSt(0), 8); return; // FST m64fp
          case 2: this.writeFpMem(info.addr, this.fpSt(0), 8); return; // FST m64fp
          case 3: { // FSTP m64fp
            const value = this.fpSt(0);
            this.writeFpMem(info.addr, value, 8);
            this.fpPop();
            return;
          }
          case 7: this.writeU16(info.addr, this.fpStatus & 0xffff); return; // FNSTSW m16
          default: return; // FRSTOR / FNSAVE
        }
      }
      case 0xdf: { // DF：16/64 位整数载入存储、FCOMIP
        if (isReg) {
          if (reg === 0) { this.fpPush(this.fpSt(rm)); return; } // FILD ST(i)
          if (reg === 4) { this.fpPush(this.fpSt(rm)); return; } // FBLD ST(i)
          if (reg === 5) { this.fpPush(this.fpSt(rm)); return; } // FILD ST(i)
          if (reg === 6) { this.fpPush(this.fpSt(rm)); return; } // FBSTP ST(i)
          if (reg === 7) { // FISTP ST(i)
            this.fpSetSt(rm, Math.trunc(this.fpSt(rm)));
            this.fpPop();
            return;
          }
          if (reg === 1) { // FISTTP ST(i)
            this.fpSetSt(rm, Math.trunc(this.fpSt(rm)));
            this.fpPop();
            return;
          }
          if (reg === 2) { this.fpSetSt(rm, this.x87Round(this.fpSt(rm))); return; } // FIST ST(i)
          return;
        }
        switch (reg) {
          case 0: this.fpPush(Number(BigInt.asIntN(16, BigInt(this.readU16(info.addr))))); return; // FILD m16int
          case 1: { // FISTTP m16int
            this.writeU16(info.addr, Number(BigInt.asIntN(16, BigInt(Math.trunc(this.fpSt(0))))));
            this.fpPop();
            return;
          }
          case 2: { // FIST m16int
            this.writeU16(info.addr, Number(BigInt.asIntN(16, BigInt(this.x87Round(this.fpSt(0))))));
            return;
          }
          case 3: { // FISTP m16int
            this.writeU16(info.addr, Number(BigInt.asIntN(16, BigInt(this.x87Round(this.fpSt(0))))));
            this.fpPop();
            return;
          }
          case 5: this.fpPush(Number(this.readU64(info.addr))); return; // FILD m64int
          case 7: { // FISTP m64int
            this.writeU64(info.addr, BigInt.asUintN(64, BigInt(Math.trunc(this.fpSt(0)))));
            this.fpPop();
            return;
          }
          default: return; // FBLD / FBSTP m80dec
        }
      }
      default:
        throw new Error(`未实现的 x87 指令 0x${opcode.toString(16)} @0x${(this.rip - 1).toString(16)}`);
    }
  }

  /** D9 转义操作码（D9 E0..FF）。 */
  x87Escape(reg, rm) {
    // 转义操作码用 reg/rm 组合出具体指令，这里按 objdump 的解码结果展开。
    const key = (reg << 3) | rm;
    switch (key) {
      case 0x20: // D9 E0 FCHS
        this.fpSetSt(0, -this.fpSt(0));
        return;
      case 0x21: // D9 E1 FABS
        this.fpSetSt(0, Math.abs(this.fpSt(0)));
        return;
      case 0x24: { // D9 E4 FTST
        const value = this.fpSt(0);
        this.fpStatus = (this.fpStatus & ~0x4500)
          | (value < 0 ? 0x100 : 0)
          | (value === 0 ? 0x4000 : 0);
        this.cf = value < 0 ? 1 : 0;
        this.zf = value === 0 ? 1 : 0;
        this.pf = 0;
        return;
      }
      case 0x25: { // D9 E5 FXAM
        const value = this.fpSt(0);
        let c0 = 0;
        let c2 = 0;
        let c3 = 0;
        if (Number.isNaN(value)) { c0 = 1; c2 = 0; c3 = 1; }
        else if (!Number.isFinite(value)) { c0 = 1; c2 = 0; c3 = 0; }
        else if (value === 0) { c0 = 0; c2 = 0; c3 = 1; }
        else { c0 = 0; c2 = 0; c3 = 0; }
        this.fpStatus = (this.fpStatus & ~0x4500) | (c0 << 8) | (c2 << 10) | (c3 << 14);
        return;
      }
      case 0x28: // D9 E8 FLD1
        this.fpPush(1);
        return;
      case 0x29: // D9 E9 FLDL2T
        this.fpPush(Math.LN2 / Math.LN10);
        return;
      case 0x2a: // D9 EA FLDL2E
        this.fpPush(Math.LN2 / Math.LOG2E);
        return;
      case 0x2c: // D9 EC FLDLG2
        this.fpPush(Math.LOG10E);
        return;
      case 0x2d: // D9 ED FLDLN2
        this.fpPush(Math.LN2);
        return;
      case 0x2e: // D9 EE FLDZ
        this.fpPush(0);
        return;
      case 0x2b: // D9 EB FLDPI
        this.fpPush(Math.PI);
        return;
      case 0x2c: // D9 EC FLDLG2
        this.fpPush(Math.log10(2));
        return;
      case 0x2d: // D9 ED FLDLN2
        this.fpPush(Math.LN2);
        return;
      case 0x30: // D9 F0 F2XM1
        this.fpSetSt(0, Math.pow(2, this.fpSt(0)) - 1);
        return;
      case 0x31: { // D9 F1 FYL2X：st(1) = st(1) * log2(st(0))，弹栈
        const x = this.fpSt(0);
        const y = this.fpSt(1);
        this.fpSetSt(1, y * Math.log2(x));
        this.fpPop();
        return;
      }
      case 0x32: // D9 F2 FPTAN：st(0) = tan(st(0))，再压入 1
        this.fpSetSt(0, Math.tan(this.fpSt(0)));
        this.fpPush(1);
        return;
      case 0x33: { // D9 F3 FPATAN：st(1) = atan(st(1)/st(0))，弹栈
        const x = this.fpSt(0);
        const y = this.fpSt(1);
        this.fpSetSt(1, Math.atan2(y, x));
        this.fpPop();
        return;
      }
      case 0x34: { // D9 F4 FXTRACT：拆分指数与尾数
        const value = this.fpSt(0);
        const exponent = value === 0 ? 0 : Math.floor(Math.log2(Math.abs(value)));
        this.fpSetSt(0, value / Math.pow(2, exponent));
        this.fpPush(exponent);
        return;
      }
      case 0x35: { // D9 F5 FPREM1：取余，结果符号与被除数一致
        const value = this.fpSt(0);
        const divisor = this.fpSt(1);
        const remainder = value % divisor;
        this.fpSetSt(0, remainder === 0 ? remainder : (remainder < 0 !== divisor < 0 ? remainder + divisor : remainder));
        return;
      }
      case 0x36: // D9 F6 FDECSTP
        this.fpSetSt(0, this.fpSt(0) - 1);
        return;
      case 0x37: // D9 F7 FINCSTP
        this.fpSetSt(0, this.fpSt(0) + 1);
        return;
      case 0x38: { // D9 F8 FPREM：取余
        this.fpSetSt(0, this.fpSt(0) % this.fpSt(1));
        return;
      }
      case 0x39: { // D9 F9 FYL2XP1：st(1) = log2(st(1)) * log2(1 + st(0))
        const x = this.fpSt(0);
        const y = this.fpSt(1);
        this.fpSetSt(1, Math.log2(y) * Math.log2(1 + x));
        this.fpPop();
        return;
      }
      case 0x3a: // D9 FA FSQRT
        this.fpSetSt(0, Math.sqrt(this.fpSt(0)));
        return;
      case 0x3b: { // D9 FB FSINCOS：st(0)=sin，st(1)=cos
        const value = this.fpSt(0);
        this.fpSetSt(0, Math.sin(value));
        this.fpSetSt(1, Math.cos(value));
        return;
      }
      case 0x3c: // D9 FC FRNDINT：就近取整
        this.fpSetSt(0, this.x87Round(this.fpSt(0)));
        return;
      case 0x3d: { // D9 FD FSCALE：st(0) = st(0) * 2^floor(st(1))
        this.fpSetSt(0, this.fpSt(0) * Math.pow(2, Math.floor(this.fpSt(1))));
        return;
      }
      case 0x3e: // D9 FE FSIN
        this.fpSetSt(0, Math.sin(this.fpSt(0)));
        return;
      case 0x3f: // D9 FF FCOS
        this.fpSetSt(0, Math.cos(this.fpSt(0)));
        return;
      default:
        throw new Error(`未实现的 x87 转义指令 D9 ${((reg << 3) | rm).toString(16)}`);
    }
  }
}
