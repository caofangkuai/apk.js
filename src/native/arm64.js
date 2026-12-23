/**
 * AArch64（ARM64）指令解释器。
 *
 * 覆盖 Android arm64-v8a 原生库最常用的一组指令：整数数据处理（立即数/移位/扩展）、
 * 位域、乘除、条件选择、分支、加载/存储，以及标量浮点与基础 NEON 向量运算。
 *
 * 寄存器用 BigInt 保存 64 位值（x0..x30），SP 单独保存；V 寄存器按 16 字节一组
 * 存放在 Uint8Array 里，通过 Float32/Float64/Uint32 视图读写。
 */

import { MACHINE } from './elf.js';

export const ARM64_RETURN_SENTINEL = 0xfffffff0;

const MASK64 = (1n << 64n) - 1n;

function u64(value) {
  return BigInt.asUintN(64, value);
}

function s64(value) {
  return BigInt.asIntN(64, value);
}

function u32(value) {
  return Number(BigInt.asUintN(32, value));
}

function s32(value) {
  return Number(BigInt.asIntN(32, value));
}

function signExtend(value, bits) {
  const shift = 64n - BigInt(bits);
  return BigInt.asUintN(64, BigInt.asIntN(bits, BigInt.asUintN(64, value)) << shift >> shift);
}

/** 取低 bits 位并按有符号扩展。 */
function sext(value, bits) {
  const mask = (1n << BigInt(bits)) - 1n;
  const v = BigInt.asUintN(64, value) & mask;
  const half = 1n << BigInt(bits - 1);
  return BigInt.asUintN(64, (v ^ half) - half);
}

/** 逻辑立即数的位掩码解码（ARM ARM DecodeBitMasks）。 */
export function decodeBitMasks(n, imms, immr, width) {
  const elementSize = n === 1 ? 64 : 32;
  const s = imms & 0x3f;
  const r = immr & 0x3f;
  if (s >= elementSize || r >= elementSize) return null;
  if (s === elementSize - 1 && r !== 0) return null;
  const ones = BigInt(s + 1);
  let pattern = (1n << ones) - 1n;
  if (r !== 0) {
    const mask = (1n << BigInt(elementSize)) - 1n;
    const amount = BigInt(r);
    pattern = ((pattern >> amount) | (pattern << (BigInt(elementSize) - amount))) & mask;
  }
  if (elementSize === 32) {
    if (width === 32) return pattern & 0xffffffffn;
    return (pattern | (pattern << 32n)) & MASK64;
  }
  return width === 32 ? pattern & 0xffffffffn : pattern & MASK64;
}

/**
 * 展开 8 位掩码为 64 位立即数：每一位展开成一个 0x00 / 0xff 字节。
 *
 * 这是 A64 的 MOVI（64 位元素）的编码语义，实测由 capstone 穷举确认。
 */
function expandImmBytes(imm8) {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    if ((imm8 >> i) & 1) value |= 0xffn << BigInt(i * 8);
  }
  return value;
}

/**
 * SIMD&FP 寄存器元素在寄存器组里的字节偏移。
 *
 * A64 的寄存器文件是 32 × 128 位（V0..V31），**没有** A32 那种架构级的 S0-S31 /
 * D0-D31 视图：A64 的标量写法一律指向「V(n) 的低位」。
 *   Q(n) = V(n)                  16 字节
 *   D(n) = V(n) 的低 64 位        8 字节
 *   S(n) = V(n) 的低 32 位        4 字节
 *   H(n) = V(n) 的低 16 位        2 字节
 *
 * 依据（qemu-aarch64-static 实测）：
 *   - `addv s4, v8.4s` 把结果写进 V4 的低 32 位并清零高 96 位；
 *   - `fmov s0, w1` / `fadd s4, s4, s4` / `ldur s8, [x3]` 同样只保留 V(n) 的低位；
 *   - `fmov s1, #2.25` 把第二个单精度参数放进 V1 的低 32 位（与 AAPCS64 一致）。
 */
function simdElementOffset(reg, bytes) {
  return reg * bytes;
}

export class Arm64Cpu {
  constructor(memory, runtime, options = {}) {
    this.memory = memory;
    this.runtime = runtime;
    this.arch = 'arm64';
    this.machine = MACHINE.AARCH64;
    // AAPCS64 有独立的浮点参数寄存器（v0..v7），双精度参数不占通用寄存器。
    this.fpArgsInRegs = true;
    this.x = new BigUint64Array(32);
    this.sp = 0x7ff00000n;
    // V 寄存器：32 组 × 16 字节。
    this.vreg = new Uint8Array(32 * 16);
    this.vf32 = new Float32Array(this.vreg.buffer);
    this.vf64 = new Float64Array(this.vreg.buffer);
    this.vu32 = new Uint32Array(this.vreg.buffer);
    this.vu16 = new Uint16Array(this.vreg.buffer);
    this.vu8 = new Uint8Array(this.vreg.buffer);
    this.n = 0;
    this.z = 0;
    this.c = 0;
    this.ov = 0;
    this.pc = 0;
    this.instrPc = 0;
    this.instructionCount = 0;
    this._virtualCounted = 0;
    this.maxInstructions = options.maxInstructions || 40_000_000;
    // JNI 返回类型提示（仅用于校验 64 位返回语义）。
    this.returnType = options.returnType || null;
    this.halted = false;
    this.returnAddress = options.returnAddress !== undefined ? options.returnAddress : ARM64_RETURN_SENTINEL;
    this.threadId = options.threadId || 0;
    this.trace = options.trace || null;
    this.traceLimit = options.traceLimit || 200;
    this.sp = options.sp !== undefined ? BigInt(options.sp) : 0x7ff00000n;
  }

  // ---- 寄存器 ----
  readReg(index) {
    const n = index & 0x1f;
    if (n === 31) return 0n;
    return this.x[n];
  }

  writeReg(index, value) {
    const n = index & 0x1f;
    if (n === 31) return;
    this.x[n] = u64(value);
  }

  readSP(index) {
    const n = index & 0x1f;
    return n === 31 ? this.sp : this.x[n];
  }

  writeSP(index, value) {
    const n = index & 0x1f;
    if (n === 31) this.sp = u64(value);
    else this.x[n] = u64(value);
  }

  setReturnValue(value) {
    if (typeof value === 'bigint') {
      const u = BigInt.asUintN(64, value);
      this.x[0] = u;
    } else if (typeof value === 'number') {
      this.x[0] = u64(BigInt(Math.trunc(value)));
    } else if (value && typeof value === 'object') {
      if (value.r0 !== undefined) this.x[0] = u64(BigInt(value.r0 >>> 0));
      if (value.r1 !== undefined) this.x[1] = u64(BigInt(value.r1 >>> 0));
    }
  }

  /** libc 桩读取参数：x0..x7 依次为前 8 个参数，其余从栈上取。 */
  readArg(index) {
    if (index < 8) return Number(this.x[index] & 0xffffffffn);
    const addr = Number((this.sp + BigInt((index - 8) * 8)) & 0xffffffffn);
    return this.readU32(addr);
  }

  /** 64 位参数：ARM64 直接放在单个 x 寄存器里。 */
  readArgU64(index) {
    if (index < 8) return this.x[index];
    const addr = Number((this.sp + BigInt((index - 8) * 8)) & 0xffffffffn);
    return this.readU64(addr);
  }

  /** AAPCS64：双精度参数走 v0..v7 独立浮点参数寄存器（取 v(index) 的低 64 位）。 */
  readFpArg(index) {
    if (index >= 8) return null;
    const bits = this.vf64[index * 2];
    if (!Number.isFinite(bits)) return null;
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, bits, true);
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
  }

  /** AAPCS64：单精度参数走 v0..v7 的低 32 位。 */
  readFpArgF32(index) {
    if (index >= 8) return null;
    // A64 的 S(n) 是 V(n) 的低 32 位。
    const bits = this.vf32[index * 4];
    if (!Number.isFinite(bits)) return null;
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, bits, true);
    return view.getUint32(0, true);
  }

  /** AAPCS64：写入第 index 个浮点参数寄存器（v0..v7）。 */
  setFpArg(index, bits, size) {
    if (index >= 8) return;
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt.asUintN(64, typeof bits === 'bigint' ? bits : BigInt(bits)), true);
    if (size === 4) {
      this.vf32[index * 4] = view.getFloat32(0, true);
      this.zeroSimdUpper(index, 32);
      return;
    }
    this.vf64[index * 2] = view.getFloat64(0, true);
    this.zeroSimdUpper(index, 64);
  }

  /** AAPCS64：双精度返回值放在 d0，单精度放在 s0。 */
  setFpReturn(bits, size) {
    const u = BigInt.asUintN(64, typeof bits === 'bigint' ? bits : BigInt(bits));
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, u, true);
    if (size === 4) {
      this.vf32[0] = view.getFloat32(0, true);
      this.zeroSimdUpper(0, 32);
      return;
    }
    this.vf64[0] = view.getFloat64(0, true);
    this.zeroSimdUpper(0, 64);
  }

  /** 取 64 位返回值（x0）。 */
  readReturnU64() {
    return this.x[0];
  }

  /** 取双精度返回值的位模式（d0）。 */
  readReturnF64Bits() {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, this.vf64[0], true);
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
  }

  /** 取单精度返回值的位模式（s0）。 */
  readReturnF32Bits() {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, this.vf32[0], true);
    return view.getUint32(0, true);
  }

  /** 链接寄存器（x30）里的返回地址。 */
  linkAddress() {
    return Number(this.x[30] & 0xffffffffn) >>> 0;
  }

  /** 桩调用返回后跳回调用点。 */
  resumeAfterStub() {
    this.pc = Number(this.x[30] & 0xffffffffn) >>> 0;
  }

  /** fork 时复制寄存器与标志状态到子进程 CPU。 */
  copyStateFrom(other) {
    this.x.set(other.x);
    this.vreg.set(other.vreg);
    this.n = other.n;
    this.z = other.z;
    this.c = other.c;
    this.ov = other.ov;
    this.instructionCount = other.instructionCount;
    this._virtualCounted = other._virtualCounted;
  }

  /** fork 后子进程从返回点继续，返回值为 0。 */
  applyForkResult() {
    this.x[0] = 0n;
    this.pc = Number(this.x[30] & 0xffffffffn) >>> 0;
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

  // ---- 标志 ----
  /**
   * 设置 N/Z 标志。
   *
   * width 用于区分 32 位运算：AArch64 的 W 寄存器运算结果只取低 32 位，
   * 符号位应看第 31 位而不是第 63 位。
   */
  setNZ(result, width = 64) {
    const v = BigInt.asUintN(width, result);
    this.n = (v >> BigInt(width - 1)) & 1n ? 1 : 0;
    this.z = v === 0n ? 1 : 0;
  }

  setFlagsNZ(result) {
    this.setNZ(result);
  }

  /**
   * 带进位加法，返回结果、进位与溢出。
   *
   * carry 表示“无进位/无借位”（C=1），overflow 是有符号溢出位。
   */
  addWithCarry(a, b, carryIn, width = 64) {
    const mask = (1n << BigInt(width)) - 1n;
    const x = BigInt.asUintN(width, a);
    const y = BigInt.asUintN(width, b);
    const sum = x + y + (carryIn ? 1n : 0n);
    const result = BigInt.asUintN(width, sum);
    const carry = sum > mask ? 1 : 0;
    const overflow = (((x ^ result) & (y ^ result)) >> BigInt(width - 1)) & 1n ? 1 : 0;
    return { result, carry, overflow };
  }

  /**
   * 加/减运算（ADD / SUB），统一按位宽计算。
   *
   * SUB 用 a + ~b + 1 的形式，借位时 C=0。
   */
  addSub(op, a, b, width = 64) {
    const mask = (1n << BigInt(width)) - 1n;
    const x = BigInt.asUintN(width, a);
    const y = BigInt.asUintN(width, b);
    if (op === 1) {
      const negated = ~y & mask;
      const sum = x + negated + 1n;
      const result = BigInt.asUintN(width, sum);
      const carry = sum > mask ? 1 : 0;
      const overflow = (((x ^ result) & (negated ^ result)) >> BigInt(width - 1)) & 1n ? 1 : 0;
      return { result, carry, overflow };
    }
    const sum = x + y;
    const result = BigInt.asUintN(width, sum);
    const carry = sum > mask ? 1 : 0;
    const overflow = (((x ^ result) & (y ^ result)) >> BigInt(width - 1)) & 1n ? 1 : 0;
    return { result, carry, overflow };
  }

  /**
   * 判断条件码是否成立。
   *
   * A64 的条件码编码与 A32 不同：0b0100=MI(N=1)、0b0101=PL(N=0)、
   * 0b0110=VS(V=1)、0b0111=VC(V=0)。
   */
  condTrue(cond) {
    switch (cond & 0xf) {
      case 0x0: return this.z === 1; // EQ
      case 0x1: return this.z === 0; // NE
      case 0x2: return this.c === 1; // CS / HS
      case 0x3: return this.c === 0; // CC / LO
      case 0x4: return this.n === 1; // MI
      case 0x5: return this.n === 0; // PL
      case 0x6: return this.ov === 1; // VS
      case 0x7: return this.ov === 0; // VC
      case 0x8: return this.c === 1 && this.z === 0; // HI
      case 0x9: return this.c === 0 || this.z === 1; // LS
      case 0xa: return this.n === this.ov; // GE
      case 0xb: return this.n !== this.ov; // LT
      case 0xc: return this.z === 0 && this.n === this.ov; // GT
      case 0xd: return this.z === 1 || this.n !== this.ov; // LE
      case 0xe: return true; // AL
      default: return true; // NV（保留编码，按恒真处理）
    }
  }

  shiftValue(value, type, amount) {
    const v = BigInt.asUintN(64, value);
    const amt = BigInt(amount & 63);
    switch (type & 3) {
      case 0: return amt === 0n ? v : BigInt.asUintN(64, v << amt);
      case 1: return amt === 0n ? v : BigInt.asUintN(64, v >> (64n - amt));
      case 2: return amt === 0n ? v : BigInt.asUintN(64, BigInt.asIntN(64, v) >> amt);
      case 3: {
        if (amt === 0n) return v;
        const r = amt % 64n;
        return BigInt.asUintN(64, (v >> r) | (v << (64n - r)));
      }
      default: return v;
    }
  }

  /** 扩展寄存器（option 编码）。 */
  extendValue(value, option, shift) {
    const v = BigInt.asUintN(64, value);
    let out;
    switch (option & 7) {
      case 0: out = v & 0xffn; break;
      case 1: out = v & 0xffffn; break;
      case 2: out = v & 0xffffffffn; break;
      case 3: out = v & 0xffffffffn; break;
      case 4: out = sext(v & 0xffn, 8); break;
      case 5: out = sext(v & 0xffffn, 16); break;
      case 6: out = sext(v & 0xffffffffn, 32); break;
      default: out = v; break;
    }
    return shift ? BigInt.asUintN(64, out << BigInt(shift)) : out;
  }

  // ---- 分支 ----
  branchTo(target) {
    const t = Number(BigInt.asUintN(32, target));
    if (this.runtime?.isStub?.(t)) {
      this.callHostStub(t);
      return;
    }
    this.pc = t >>> 0;
  }

  callHostStub(addr) {
    this.runtime.lastPc = this.instrPc;
    this.hostDepth = (this.hostDepth || 0) + 1;
    try {
      this.runtime.invokeStub(addr, this);
    } finally {
      this.hostDepth--;
    }
    // 桩返回后回到调用点（x30 由 BL 写入）。
    this.pc = Number(this.x[30] & 0xffffffffn) >>> 0;
  }

  run() {
    this.halted = false;
    while (!this.halted) {
      if (this.pc === this.returnAddress) {
        this.halted = true;
        break;
      }
      this.step();
      if (this.instructionCount > this.maxInstructions) {
        throw new Error(`原生代码执行指令数超限(${this.maxInstructions})，pc=0x${this.instrPc.toString(16)}`);
      }
    }
    return this.x[0];
  }

  step() {
    const pc = this.pc >>> 0;
    this.instrPc = pc;
    this.instructionCount++;
    if (this.trace) {
      this.trace.push({ pc, value: this.readU32(pc), arch: 'arm64', sp: Number(this.sp) });
      if (this.trace.length > (this.traceLimit || 200)) this.trace.shift();
    }
    const instr = this.readU32(pc);
    this.pc = (pc + 4) >>> 0;
    this.execute(instr, pc);
  }

  execute(instr, pc) {
    // op0 = bits28..25（op54 = bits28..24 的高 4 位）：
    //   0100x → 加载/存储对      0101x → 数据处理(寄存器)
    //   011xx → 高级 SIMD        10xx  → 数据处理(立即数)
    //   110xx → 分支/系统        1101x → 数据处理(寄存器)
    //   1110x → 加载/存储(SIMD)  1111x → 标量浮点
    const op0 = (instr >>> 25) & 0xf;
    if (op0 === 0x8 || op0 === 0x9) this.dpImmediate(instr, pc);
    else if (op0 === 0xa || op0 === 0xb) this.branchOrSystem(instr, pc);
    else if (op0 === 0x4) this.loadStorePair(instr, pc);
    else if (op0 === 0xc || op0 === 0xe) this.loadStore(instr, pc);
    else if (op0 === 0x5 || op0 === 0xd) this.dpRegister(instr, pc);
    else if (op0 === 0x6 || op0 === 0x7 || op0 === 0xf) this.dpSimd(instr, pc);
    else throw new Error(`未实现的 AArch64 指令 0x${(instr >>> 0).toString(16)} @0x${pc.toString(16)}`);
  }

  // ================= 数据处理：立即数 =================
  dpImmediate(instr, pc) {
    // ADR / ADRP 的指令类是 bits28..24 = 10000（bit23 属于 immhi，不能参与分类）。
    if (((instr >>> 24) & 0x1f) === 0x10) {
      const op = (instr >>> 31) & 1;
      const immhi = (instr >>> 5) & 0x7ffff;
      const immlo = (instr >>> 29) & 3;
      let imm = (BigInt(immhi) << 2n) | BigInt(immlo);
      if (imm & (1n << 20n)) imm -= 1n << 21n;
      const rd = instr & 0x1f;
      if (op === 0) {
        this.writeReg(rd, BigInt(pc) + imm);
      } else {
        const base = BigInt(pc) & ~0xfffn;
        this.writeReg(rd, base + (imm << 12n));
      }
      return;
    }
    const cls = (instr >>> 23) & 0x3f;
    switch (cls) {
      case 0x22: { // 100010 加减（立即数）：Rn/Rd 编码为 31 时表示 SP
        const sf = (instr >>> 31) & 1;
        const op = (instr >>> 30) & 1;
        const setFlags = (instr >>> 29) & 1;
        const shift = (instr >>> 22) & 3;
        const imm12 = (instr >>> 10) & 0xfff;
        const rn = (instr >>> 5) & 0x1f;
        const rd = instr & 0x1f;
        const width = sf === 1 ? 64 : 32;
        const imm = BigInt.asUintN(width, BigInt(imm12) << BigInt(shift));
        // ADD/SUB（立即数）里 31 号寄存器是 SP 而不是 XZR；`sub sp, sp, #0x30`
        // 这类栈帧调整必须真正改 sp，否则后面的 stp/ldr 全部落在错误地址上。
        const a = this.readSP(rn);
        const { result, carry, overflow } = this.addSub(op, a, imm, width);
        this.writeSP(rd, result);
        if (setFlags) {
          this.setNZ(result, width);
          this.c = carry;
          this.ov = overflow;
        }
        return;
      }
      case 0x24: { // 100100 逻辑（立即数）
        const sf = (instr >>> 31) & 1;
        const opc = (instr >>> 29) & 3;
        const n = (instr >>> 22) & 1;
        const immr = (instr >>> 16) & 0x3f;
        const imms = (instr >>> 10) & 0x3f;
        const rn = (instr >>> 5) & 0x1f;
        const rd = instr & 0x1f;
        const width = sf === 1 ? 64 : 32;
        const mask = decodeBitMasks(n, imms, immr, width);
        if (mask === null) throw new Error(`非法的逻辑立即数 0x${(instr >>> 0).toString(16)}`);
        const value = this.readReg(rn);
        const src = width === 32 ? value & 0xffffffffn : value;
        let result;
        switch (opc) {
          case 0: result = src & mask; break; // AND
          case 1: result = src | mask; break; // ORR
          case 2: result = src ^ mask; break; // EOR
          default: result = src & mask; break; // ANDS
        }
        if (width === 32) result &= 0xffffffffn;
        this.writeReg(rd, result);
        if (opc === 3) {
          this.setNZ(result);
          this.c = 0;
          this.ov = 0;
        }
        return;
      }
      case 0x25: { // 100101 宽位移动（立即数）
        const sf = (instr >>> 31) & 1;
        const opc = (instr >>> 29) & 3;
        const hw = (instr >>> 21) & 3;
        const imm16 = (instr >>> 5) & 0xffff;
        const rd = instr & 0x1f;
        const width = sf === 1 ? 64 : 32;
        const shifted = BigInt(imm16) << BigInt(hw * 16);
        let result;
        if (opc === 0) result = ~shifted & (width === 32 ? 0xffffffffn : MASK64); // MOVN
        else if (opc === 2) result = shifted; // MOVZ
        else { // MOVK
          const keep = this.readReg(rd) & ~(0xffffn << BigInt(hw * 16));
          result = keep | shifted;
        }
        this.writeReg(rd, width === 32 ? result & 0xffffffffn : result);
        return;
      }
      case 0x26: { // 100110 位域
        const sf = (instr >>> 31) & 1;
        const opc = (instr >>> 29) & 3;
        const n = (instr >>> 22) & 1;
        const immr = (instr >>> 16) & 0x3f;
        const imms = (instr >>> 10) & 0x3f;
        const rn = (instr >>> 5) & 0x1f;
        const rd = instr & 0x1f;
        const width = sf === 1 ? 64 : 32;
        const len = BigInt(width);
        const r = BigInt(immr & (width - 1));
        const s = BigInt(imms & (width - 1));
        let diff = (s - r + len) % len;
        const src = BigInt.asUintN(width, this.readReg(rn));
        const fieldMask = (1n << (diff + 1n)) - 1n;
        let result;
        if (opc === 0) { // SBFM
          const bits = (src >> r) & fieldMask;
          result = sext(bits, Number(diff) + 1);
        } else if (opc === 1) { // BFM
          const bits = (src & fieldMask) << r;
          result = (src & ~(fieldMask << r)) | bits;
        } else { // UBFM
          result = (src >> r) & fieldMask;
        }
        this.writeReg(rd, width === 32 ? result & 0xffffffffn : result & MASK64);
        void n;
        return;
      }
      case 0x27: { // 100111 抽取 EXTR
        const sf = (instr >>> 31) & 1;
        const rn = (instr >>> 5) & 0x1f;
        const rm = (instr >>> 16) & 0x1f;
        const rd = instr & 0x1f;
        const imms = (instr >>> 10) & 0x3f;
        const width = sf === 1 ? 64 : 32;
        const lo = BigInt.asUintN(width, this.readReg(rn));
        const hi = BigInt.asUintN(width, this.readReg(rm));
        const combined = (lo | (hi << BigInt(width))) & ((1n << BigInt(width * 2)) - 1n);
        const result = (combined >> BigInt(imms)) & ((1n << BigInt(width)) - 1n);
        this.writeReg(rd, result);
        return;
      }
      default:
        throw new Error(`未实现的 AArch64 立即数指令 0x${(instr >>> 0).toString(16)}`);
    }
  }

  // ================= 分支与系统 =================
  branchOrSystem(instr, pc) {
    // B / BL
    if ((instr & 0x7c000000) === 0x14000000) {
      const imm26 = instr & 0x03ffffff;
      const offset = (imm26 & 0x02000000) ? BigInt(imm26) - (1n << 26n) : BigInt(imm26);
      const target = BigInt(pc) + (offset << 2n);
      if ((instr >>> 31) & 1) this.x[30] = BigInt(pc + 4);
      this.branchTo(target);
      return;
    }
    // CBZ / CBNZ
    if ((instr & 0x7e000000) === 0x34000000) {
      const op = (instr >>> 24) & 1;
      const imm19 = (instr >>> 5) & 0x7ffff;
      const offset = (imm19 & 0x40000) ? BigInt(imm19) - (1n << 19n) : BigInt(imm19);
      const rt = instr & 0x1f;
      const value = this.readReg(rt);
      const isZero = value === 0n;
      if ((op === 0) === isZero) this.branchTo(BigInt(pc) + (offset << 2n));
      return;
    }
    // TBZ / TBNZ
    if ((instr & 0x7e000000) === 0x36000000) {
      const op = (instr >>> 24) & 1;
      const b5 = (instr >>> 31) & 1;
      const bit = ((b5 << 5) | ((instr >>> 19) & 0x1f));
      const imm14 = (instr >>> 5) & 0x3fff;
      const offset = (imm14 & 0x2000) ? BigInt(imm14) - (1n << 14n) : BigInt(imm14);
      const rt = instr & 0x1f;
      const value = this.readReg(rt);
      const set = (value >> BigInt(bit)) & 1n;
      if ((op === 0) === (set === 1n)) this.branchTo(BigInt(pc) + (offset << 2n));
      return;
    }
    // B.cond
    if (((instr & 0xff000010) >>> 0) === 0x54000000) {
      const imm19 = (instr >>> 5) & 0x7ffff;
      const cond = instr & 0xf;
      const offset = (imm19 & 0x40000) ? BigInt(imm19) - (1n << 19n) : BigInt(imm19);
      if (this.condTrue(cond)) this.branchTo(BigInt(pc) + (offset << 2n));
      return;
    }
    // 异常生成：BRK / SVC / HVC
    if (((instr & 0xff000000) >>> 0) === 0xd4000000) {
      const opc = (instr >>> 21) & 7;
      if (opc === 1) {
        // SVC：交给宿主处理（无对应实现时按返回处理）。
        this.runtime?.onSupervisorCall?.(instr & 0xffff, this);
        return;
      }
      throw new Error(`AArch64 异常指令 0x${(instr >>> 0).toString(16)}`);
    }
    // 系统指令：屏障 / 提示 / MSR / MRS / PSTATE 读写
    if (((instr & 0xff000000) >>> 0) === 0xd5000000) {
      // DMB / DSB / ISB / NOP / HINT：直接当空操作。
      return;
    }
    // BR / BLR / RET
    if (((instr & 0xfffffc1f) >>> 0) === 0xd61f0000) {
      this.branchTo(this.readReg((instr >>> 5) & 0x1f));
      return;
    }
    if (((instr & 0xfffffc1f) >>> 0) === 0xd63f0000) {
      const target = this.readReg((instr >>> 5) & 0x1f);
      this.x[30] = BigInt(pc + 4);
      this.branchTo(target);
      return;
    }
    if (((instr & 0xfffffc1f) >>> 0) === 0xd65f0000) {
      const target = this.readReg((instr >>> 5) & 0x1f);
      this.branchTo(target);
      return;
    }
    throw new Error(`未实现的 AArch64 分支指令 0x${(instr >>> 0).toString(16)}`);
  }

  // ================= 数据处理：寄存器 =================
  dpRegister(instr, pc) {
    const top = (instr >>> 24) & 0x1f;
    if (top === 0x0a) { // 逻辑（移位寄存器）
      const sf = (instr >>> 31) & 1;
      const opc = (instr >>> 29) & 3;
      const n = (instr >>> 21) & 1;
      const shiftType = (instr >>> 22) & 3;
      const rm = (instr >>> 16) & 0x1f;
      const imm6 = (instr >>> 10) & 0x3f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const width = sf === 1 ? 64 : 32;
      const shifted = this.shiftValue(this.readReg(rm), shiftType, imm6);
      const a = this.readReg(rn);
      let result;
      switch (opc) {
        case 0: result = n === 0 ? (a & shifted) : (a & ~shifted); break; // AND / BIC
        case 1: result = n === 0 ? (a | shifted) : (a | ~shifted); break; // ORR / ORN
        case 2: result = n === 0 ? (a ^ shifted) : (a ^ ~shifted); break; // EOR / EON
        default: result = n === 0 ? (a & shifted) : (a & ~shifted); break; // ANDS / BICS
      }
      if (width === 32) result &= 0xffffffffn;
      this.writeReg(rd, result);
      if (opc === 3) {
        this.setNZ(result, width);
        this.c = 0;
        this.ov = 0;
      }
      return;
    }
    if (top === 0x0b) { // 加减（移位/扩展寄存器）
      const sf = (instr >>> 31) & 1;
      const op = (instr >>> 30) & 1;
      const setFlags = (instr >>> 29) & 1;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const width = sf === 1 ? 64 : 32;
      let operand;
      if ((instr >>> 21) & 1) {
        const option = (instr >>> 13) & 7;
        const shift = (instr >>> 10) & 7;
        operand = this.extendValue(this.readReg(rm), option, shift);
      } else {
        const shiftType = (instr >>> 22) & 3;
        const imm6 = (instr >>> 10) & 0x3f;
        operand = this.shiftValue(this.readReg(rm), shiftType, imm6);
      }
      const a = this.readReg(rn);
      const { result, carry, overflow } = this.addSub(op, a, operand, width);
      this.writeReg(rd, result);
      if (setFlags) {
        this.setNZ(result, width);
        this.c = carry;
        this.ov = overflow;
      }
      return;
    }
    if (top === 0x1b) { // 数据处理（3/4 源）
      const sf = (instr >>> 31) & 1;
      // op31 位于 bits23..20（MADD/SMADDL/SMULH/UMADDL/UMULH 等）。
      const op31 = (instr >>> 20) & 0xf;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const width = sf === 1 ? 64 : 32;
      if (op31 === 0x0 || op31 === 0x1) {
        // MADD / MSUB（3 源）
        const o0 = (instr >>> 15) & 1;
        const ra = (instr >>> 10) & 0x1f;
        const product = BigInt.asUintN(width, this.readReg(rn)) * BigInt.asUintN(width, this.readReg(rm));
        const acc = this.readReg(ra);
        const result = o0 === 1 ? acc - product : acc + product;
        this.writeReg(rd, BigInt.asUintN(width, result));
        return;
      }
      if (op31 === 0x2 || op31 === 0x3) {
        // SMADDL / SMSUBL（64 位累加）
        const o0 = (instr >>> 15) & 1;
        const ra = (instr >>> 10) & 0x1f;
        const product = BigInt.asIntN(32, this.readReg(rn)) * BigInt.asIntN(32, this.readReg(rm));
        const acc = BigInt.asIntN(64, this.readReg(ra));
        const result = o0 === 1 ? acc - product : acc + product;
        this.writeReg(rd, BigInt.asUintN(64, result));
        return;
      }
      if (op31 === 0xa || op31 === 0xb) {
        // UMADDL / UMSUBL
        const o0 = (instr >>> 15) & 1;
        const ra = (instr >>> 10) & 0x1f;
        const product = BigInt.asUintN(32, this.readReg(rn)) * BigInt.asUintN(32, this.readReg(rm));
        const acc = BigInt.asUintN(64, this.readReg(ra));
        const result = o0 === 1 ? acc - product : acc + product;
        this.writeReg(rd, BigInt.asUintN(64, result));
        return;
      }
      if (op31 === 0x4) { // SMULH
        const product = BigInt.asIntN(64, this.readReg(rn)) * BigInt.asIntN(64, this.readReg(rm));
        this.writeReg(rd, BigInt.asUintN(64, product >> 64n));
        return;
      }
      if (op31 === 0xc) { // UMULH
        const product = BigInt.asUintN(64, this.readReg(rn)) * BigInt.asUintN(64, this.readReg(rm));
        this.writeReg(rd, BigInt.asUintN(64, product >> 64n));
        return;
      }
      throw new Error(`未实现的 AArch64 多源指令 0x${(instr >>> 0).toString(16)}`);
    }
    // 条件选择 / 条件比较 / 带进位加减 / 2 源 / 1 源
    if ((instr & 0x1fe00000) === 0x1a800000) {
      // CSEL / CSINC / CSINV / CSNEG
      const op = (instr >>> 30) & 1;
      const o2 = (instr >>> 11) & 1;
      const cond = (instr >>> 12) & 0xf;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const a = this.readReg(rn);
      const b = this.readReg(rm);
      let result;
      if (this.condTrue(cond)) result = a;
      else if (op === 0) result = o2 === 0 ? b : b + 1n;
      else result = o2 === 0 ? ~b & MASK64 : -b & MASK64;
      this.writeReg(rd, result);
      return;
    }
    if ((instr & 0x1fe00000) === 0x1a400000) {
      // CCMP / CCMN
      const op = (instr >>> 30) & 1;
      const setFlags = (instr >>> 29) & 1;
      const cond = (instr >>> 12) & 0xf;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const a = this.readReg(rn);
      let b;
      if ((instr >>> 21) & 1) {
        b = this.readReg((instr >>> 16) & 0x1f);
      } else {
        b = BigInt((instr >>> 16) & 0x1f);
      }
      if (this.condTrue(cond)) {
        const { result, carry, overflow } = this.addSub(op, a, b);
        this.setNZ(result);
        this.c = carry;
        this.ov = overflow;
      } else {
        const nzcv = instr & 0xf;
        this.n = (nzcv >> 3) & 1;
        this.z = (nzcv >> 2) & 1;
        this.c = (nzcv >> 1) & 1;
        this.ov = nzcv & 1;
      }
      void setFlags;
      void rd;
      return;
    }
    if ((instr & 0x1fe00000) === 0x1a000000) {
      // ADC / SBC / ADCS / SBCS
      const sf = (instr >>> 31) & 1;
      const op = (instr >>> 30) & 1;
      const setFlags = (instr >>> 29) & 1;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const width = sf === 1 ? 64 : 32;
      const mask = (1n << BigInt(width)) - 1n;
      const a = this.readReg(rn);
      const b = this.readReg(rm);
      if (op === 1) {
        // SBC：a + ~b + C
        const { result, carry, overflow } = this.addWithCarry(a, ~b & mask, this.c, width);
        this.writeReg(rd, result);
        if (setFlags) {
          this.setNZ(result, width);
          this.c = carry;
          this.ov = overflow;
        }
      } else {
        const { result, carry, overflow } = this.addWithCarry(a, b, this.c, width);
        this.writeReg(rd, result);
        if (setFlags) {
          this.setNZ(result, width);
          this.c = carry;
          this.ov = overflow;
        }
      }
      return;
    }
    if ((instr & 0x5fe00000) === 0x1ac00000) {
      // 数据处理（2 源）：移位/除法
      const sf = (instr >>> 31) & 1;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const opcode = (instr >>> 10) & 0x3f;
      const width = sf === 1 ? 64 : 32;
      const a = BigInt.asUintN(width, this.readReg(rn));
      const b = BigInt.asUintN(width, this.readReg(rm));
      let result;
      switch (opcode) {
        case 0x02: result = b === 0n ? 0n : a / b; break; // UDIV
        case 0x03: { // SDIV
          const sa = BigInt.asIntN(width, a);
          const sb = BigInt.asIntN(width, b);
          result = sb === 0n ? 0n : BigInt.asUintN(width, sa / sb);
          break;
        }
        case 0x08: result = this.shiftValue(a, 0, Number(b & 63n)); break; // LSLV
        case 0x09: result = this.shiftValue(a, 1, Number(b & 63n)); break; // LSRV
        case 0x0a: result = this.shiftValue(a, 2, Number(b & 63n)); break; // ASRV
        case 0x0b: result = this.shiftValue(a, 3, Number(b & 63n)); break; // RORV
        default:
          throw new Error(`未实现的 AArch64 双源指令 0x${(instr >>> 0).toString(16)}`);
      }
      this.writeReg(rd, BigInt.asUintN(width, result));
      return;
    }
    if ((instr & 0x5fe00000) === 0x5ac00000) {
      // 数据处理（1 源）：RBIT / REV / CLZ / CLS
      const sf = (instr >>> 31) & 1;
      const rm = (instr >>> 16) & 0x1f;
      const rn = (instr >>> 5) & 0x1f;
      const rd = instr & 0x1f;
      const opcode = (instr >>> 10) & 0x3f;
      const width = sf === 1 ? 64 : 32;
      const value = BigInt.asUintN(width, this.readReg(rn));
      let result;
      switch (opcode) {
        case 0x00: { // RBIT
          let out = 0n;
          for (let i = 0; i < width; i += 1) {
            if ((value >> BigInt(i)) & 1n) out |= 1n << BigInt(width - 1 - i);
          }
          result = out;
          break;
        }
        case 0x01: { // REV16
          let out = 0n;
          for (let i = 0; i < width; i += 16) {
            const byte = (value >> BigInt(i)) & 0xffn;
            out |= ((byte & 0xf0n) | ((byte & 0x0fn) << 4n)) << BigInt(i);
          }
          result = out;
          break;
        }
        case 0x02: { // REV32
          let out = 0n;
          for (let i = 0; i < width; i += 32) {
            const word = (value >> BigInt(i)) & 0xffffffffn;
            const rev = ((word & 0xffn) << 24n) | ((word & 0xff00n) << 8n) | ((word >> 8n) & 0xff00n) | ((word >> 24n) & 0xffn);
            out |= rev << BigInt(i);
          }
          result = out;
          break;
        }
        case 0x03: { // REV（64 位）
          let out = 0n;
          for (let i = 0; i < width; i += 8) {
            const byte = (value >> BigInt(i)) & 0xffn;
            out |= byte << BigInt(width - 8 - i);
          }
          result = out;
          break;
        }
        case 0x04: { // CLZ
          let count = 0;
          for (let i = width - 1; i >= 0; i -= 1) {
            if ((value >> BigInt(i)) & 1n) break;
            count += 1;
          }
          result = BigInt(count);
          break;
        }
        case 0x05: { // CLS
          const sign = (value >> BigInt(width - 1)) & 1n;
          let count = 0;
          for (let i = width - 2; i >= 0; i -= 1) {
            const bit = (value >> BigInt(i)) & 1n;
            if (bit !== sign) break;
            count += 1;
          }
          result = BigInt(count);
          break;
        }
        default:
          throw new Error(`未实现的 AArch64 单源指令 0x${(instr >>> 0).toString(16)}`);
      }
      this.writeReg(rd, BigInt.asUintN(width, result));
      return;
    }
    throw new Error(`未实现的 AArch64 寄存器指令 0x${(instr >>> 0).toString(16)} @0x${pc.toString(16)}`);
  }

  // ================= 加载与存储 =================
  /**
   * 加载/存储对（LDP / STP）。
   *
   * 位域由 clang 汇编 + capstone 逐条实测得到：
   *   bits31..30 opc（0=W/S、1=LDPSW/D、2=X/Q）
   *   bit26     V（0=通用寄存器，1=SIMD&FP）
   *   bits25..23 寻址模式（010=带偏移、001=后变址、011=前变址）
   *   bit22     L（1=读、0=写）
   *   bits21..15 imm7（有符号，按访问宽度缩放）
   *   bits14..10 Rt2、bits9..5 Rn、bits4..0 Rt
   */
  loadStorePair(instr, pc) {
    const opc = (instr >>> 30) & 3;
    const vector = (instr >>> 26) & 1;
    const mode = (instr >>> 23) & 7;
    const isLoad = (instr >>> 22) & 1;
    const rt = instr & 0x1f;
    const rt2 = (instr >>> 10) & 0x1f;
    const rn = (instr >>> 5) & 0x1f;
    let width;
    if (vector) {
      if (opc === 0) width = 4;
      else if (opc === 1) width = 8;
      else if (opc === 2) width = 16;
      else throw new Error(`未实现的 AArch64 SIMD 加载对 0x${(instr >>> 0).toString(16)}`);
    } else if (opc === 0) width = 4;
    else if (opc === 1) width = 4; // LDPSW
    else if (opc === 2) width = 8;
    else throw new Error(`未实现的 AArch64 加载对 0x${(instr >>> 0).toString(16)}`);
    const imm = BigInt.asIntN(7, BigInt((instr >>> 15) & 0x7f));
    const offset = imm * BigInt(width);
    const base = this.readSP(rn);
    let address = base;
    if (mode === 0b010) address = base + offset;
    else if (mode === 0b011) address = base + offset;
    else if (mode === 0b001) address = base;
    else throw new Error(`未实现的 AArch64 加载对寻址模式 0x${(instr >>> 0).toString(16)}`);
    const addr = Number(BigInt.asUintN(32, address));
    if (vector) {
      if (isLoad) {
        this.readSimdRaw(rt, addr, width);
        this.readSimdRaw(rt2, addr + width, width);
      } else {
        this.writeSimdRaw(rt, addr, width);
        this.writeSimdRaw(rt2, addr + width, width);
      }
    } else if (width === 4) {
      if (isLoad) {
        const v0 = this.readU32(addr);
        const v1 = this.readU32(addr + 4);
        if (opc === 1) {
          // LDPSW：32 位有符号扩展到 64 位
          this.writeReg(rt, BigInt.asUintN(64, BigInt.asIntN(32, BigInt(v0))));
          this.writeReg(rt2, BigInt.asUintN(64, BigInt.asIntN(32, BigInt(v1))));
        } else {
          this.writeReg(rt, BigInt(v0));
          this.writeReg(rt2, BigInt(v1));
        }
      } else {
        this.writeU32(addr, u32(this.readReg(rt)));
        this.writeU32(addr + 4, u32(this.readReg(rt2)));
      }
    } else {
      if (isLoad) {
        this.writeReg(rt, this.readU64(addr));
        this.writeReg(rt2, this.readU64(addr + 8));
      } else {
        this.writeU64(addr, this.readReg(rt));
        this.writeU64(addr + 8, this.readReg(rt2));
      }
    }
    // 后变址 / 前变址需要回写基址寄存器
    if (mode === 0b001 || mode === 0b011) this.writeSP(rn, base + offset);
  }

  /**
   * 按字节宽度读写寄存器组的第 reg 个元素。
   *
   * A64 的 SIMD&FP 寄存器是同一组 128 位寄存器的不同视图：
   *   Q(n) = V(n)            16 字节
   *   D(n) = V(n>>1) 第 (n&1) 个 64 位块
   *   S(n) = V(n>>2) 第 (n&3) 个 32 位字
   *   H(n) = V(n>>3) 第 (n&7) 个 16 位字
   */
  writeSimdRaw(reg, addr, bytes) {
    const base = simdElementOffset(reg, bytes);
    for (let i = 0; i < bytes; i += 4) {
      this.writeU32(addr + i, this.vu32[(base + i) >> 2]);
    }
  }

  readSimdRaw(reg, addr, bytes) {
    const base = simdElementOffset(reg, bytes);
    for (let i = 0; i < bytes; i += 4) {
      this.vu32[(base + i) >> 2] = this.readU32(addr + i);
    }
    if (bytes < 16) {
      // S/D 形式的加载会把目的地寄存器的高位清零。
      this.zeroSimdUpper(reg, bytes * 8);
    }
  }

  loadStore(instr, pc) {
    const vector = (instr >>> 26) & 1;
    if (vector) {
      this.loadStoreSimd(instr);
      return;
    }
    const b25_24 = (instr >>> 24) & 3;
    const opc = (instr >>> 22) & 3;
    const rn = (instr >>> 5) & 0x1f;
    const rt = instr & 0x1f;
    const size = (instr >>> 30) & 3;
    const scale = size;
    let address;
    let writeback = 0;
    let offset = 0n;
    if (b25_24 === 1) {
      const imm12 = BigInt((instr >>> 10) & 0xfff);
      offset = imm12 << BigInt(scale);
      address = this.readSP(rn) + offset;
    } else if ((instr >>> 21) & 1) {
      // 寄存器偏移
      const rm = (instr >>> 16) & 0x1f;
      const option = (instr >>> 13) & 7;
      const shift = ((instr >>> 12) & 1) ? scale : 0;
      address = this.readSP(rn) + this.extendValue(this.readReg(rm), option, shift);
    } else {
      const imm9 = BigInt.asIntN(9, BigInt((instr >>> 12) & 0x1ff));
      const mode = (instr >>> 10) & 3;
      offset = imm9;
      if (mode === 1) {
        // 后变址
        address = this.readSP(rn);
        writeback = 1;
      } else if (mode === 3) {
        // 前变址
        address = this.readSP(rn) + offset;
        writeback = 1;
      } else {
        address = this.readSP(rn) + offset;
      }
    }
    const addr = Number(BigInt.asUintN(32, address));
    const isLoad = opc === 1 || opc === 3;
    const isSigned = opc === 2 || opc === 3;
    switch (size) {
      case 0:
        if (opc === 0) this.writeU8(addr, Number(this.readReg(rt) & 0xffn));
        else if (opc === 1) this.writeReg(rt, BigInt(this.readU8(addr)));
        else if (opc === 2) this.writeReg(rt, BigInt.asUintN(64, BigInt.asIntN(8, BigInt(this.readU8(addr)))));
        else throw new Error(`未实现的 AArch64 字节访存 0x${(instr >>> 0).toString(16)}`);
        break;
      case 1:
        if (opc === 0) this.writeU16(addr, Number(this.readReg(rt) & 0xffffn));
        else if (opc === 1) this.writeReg(rt, BigInt(this.readU16(addr)));
        else if (opc === 2) this.writeReg(rt, BigInt.asUintN(64, BigInt.asIntN(16, BigInt(this.readU16(addr)))));
        else throw new Error(`未实现的 AArch64 半字访存 0x${(instr >>> 0).toString(16)}`);
        break;
      case 2:
        if (opc === 0) this.writeU32(addr, Number(this.readReg(rt) & 0xffffffffn));
        else if (opc === 1) this.writeReg(rt, BigInt(this.readU32(addr)));
        else if (opc === 3) this.writeReg(rt, BigInt.asUintN(64, BigInt.asIntN(32, BigInt(this.readU32(addr)))));
        else throw new Error(`未实现的 AArch64 字访存 0x${(instr >>> 0).toString(16)}`);
        break;
      default:
        if (opc === 0) this.writeU64(addr, this.readReg(rt));
        else if (opc === 1) this.writeReg(rt, this.readU64(addr));
        else throw new Error(`未实现的 AArch64 双字访存 0x${(instr >>> 0).toString(16)}`);
        break;
    }
    if (writeback) this.writeSP(rn, this.readSP(rn) + offset);
    void isLoad;
    void isSigned;
  }

  /**
   * SIMD/浮点的加载与存储。
   *
   * 位域（由 llvm-mc 汇编 + capstone 反查实测）：
   *   bits31..30 opc：00=128 位(Q) 01=16 位(H) 10=32 位(S) 11=64 位(D)
   *   bit29..25 = 11110（SIMD&FP 组），bit23 = Q 标志，bit22 = L（1=读）
   *   bit24 = 1 → 无符号偏移：imm12 @ bits21..10，按元素宽度缩放
   *   bit24 = 0 且 bit21 = 1 → 寄存器偏移：Rm @ bits20..16，option @ bits15..13，S @ bit12
   *   bit24 = 0 且 bit21 = 0 → 立即数：imm9 @ bits20..12（不缩放），mode @ bits11..10
   *          （mode 01 = 后变址，11 = 前变址，其余不写回）
   */
  loadStoreSimd(instr) {
    const opc = (instr >>> 30) & 3;
    const bytes = [16, 2, 4, 8][opc];
    const rn = (instr >>> 5) & 0x1f;
    const rt = instr & 0x1f;
    const isLoad = ((instr >>> 22) & 1) === 1;
    let address;
    let writeback = 0;
    let offset = 0n;
    if ((instr >>> 24) & 1) {
      // 无符号偏移：imm12 按访问宽度缩放。
      const imm12 = BigInt((instr >>> 10) & 0xfff);
      offset = imm12 * BigInt(bytes);
      address = this.readSP(rn) + offset;
    } else if ((instr >>> 21) & 1) {
      // 寄存器偏移。
      const rm = (instr >>> 16) & 0x1f;
      const option = (instr >>> 13) & 7;
      const shift = ((instr >>> 12) & 1) ? Math.log2(bytes) : 0;
      address = this.readSP(rn) + this.extendValue(this.readReg(rm), option, shift);
    } else {
      // 立即数形式：imm9 不缩放（SIMD&FP 与通用整数访存不同）。
      const imm9 = BigInt.asIntN(9, BigInt((instr >>> 12) & 0x1ff));
      const mode = (instr >>> 10) & 3;
      offset = imm9;
      if (mode === 1) {
        // 后变址
        address = this.readSP(rn);
        writeback = 1;
      } else if (mode === 3) {
        // 前变址
        address = this.readSP(rn) + offset;
        writeback = 1;
      } else {
        address = this.readSP(rn) + offset;
      }
    }
    const addr = Number(BigInt.asUintN(32, address));
    if (isLoad) {
      if (bytes === 16) this.readSimdQ(rt, addr);
      else if (bytes === 8) this.readSimdD(rt, addr);
      else if (bytes === 4) {
        this.vf32[rt * 4] = this.memory.readF32(addr);
        this.zeroSimdUpper(rt, 32);
      } else {
        this.vu16[rt * 8] = this.memory.readU16(addr);
        this.zeroSimdUpper(rt, 16);
      }
    } else if (bytes === 16) {
      this.writeSimdQ(rt, addr);
    } else if (bytes === 8) {
      this.writeSimdD(rt, addr);
    } else if (bytes === 4) {
      this.memory.writeF32(addr, this.vf32[rt * 4]);
    } else {
      this.memory.writeU16(addr, this.vu16[rt * 8]);
    }
    if (writeback) this.writeSP(rn, this.readSP(rn) + offset);
  }

  /**
   * 64 位（D 寄存器）访存。
   *
   * A64 的 D(n) 是 V(n) 的低 64 位（不是 A32 那种 D0-D31 视图）。
   */
  writeSimdD(reg, addr) {
    this.writeU64(addr, this.readSimdDWord(reg));
  }

  readSimdD(reg, addr) {
    this.setSimdU64(reg, 0, this.readU64(addr));
    this.zeroSimdUpper(reg, 64);
  }

  /** 读 D(n) 对应的 64 位字。 */
  readSimdDWord(reg) {
    return this.vu64Of(reg, 0);
  }

  writeSimdQ(reg, addr) {
    this.writeU64(addr, this.vu64Of(reg, 0));
    this.writeU64(addr + 8, this.vu64Of(reg, 1));
  }

  readSimdQ(reg, addr) {
    this.setSimdU64(reg, 0, this.readU64(addr));
    this.setSimdU64(reg, 1, this.readU64(addr + 8));
  }

  /** 取 V 寄存器的第 lane 个 64 位。 */
  vu64Of(reg, lane) {
    const offset = (reg * 16) + lane * 8;
    const lo = BigInt(this.vu32[offset >> 2]);
    const hi = BigInt(this.vu32[(offset >> 2) + 1]);
    return BigInt.asUintN(64, (hi << 32n) | lo);
  }

  setSimdU64(reg, lane, value) {
    const offset = (reg * 16) + lane * 8;
    const v = BigInt.asUintN(64, value);
    this.vu32[offset >> 2] = Number(v & 0xffffffffn);
    this.vu32[(offset >> 2) + 1] = Number((v >> 32n) & 0xffffffffn);
  }

  // ================= 浮点与向量 =================
  dpSimd(instr, pc) {
    const top = (instr >>> 24) & 0x1f;
    if (top === 0x1e) { // 11110 标量浮点
      this.fpScalar(instr);
      return;
    }
    if (top === 0x1f) { // 11111 浮点 3 源 / 条件选择
      this.fpThreeSource(instr);
      return;
    }
    // op0 = 0110 且 bits29..27 = 101 → SIMD&FP 加载/存储对（LDP/STP with V 寄存器）
    if (((instr >>> 25) & 0xf) === 0x6 && ((instr >>> 27) & 7) === 0x5) {
      this.loadStorePair(instr, pc);
      return;
    }
    if (top === 0x0c || top === 0x0d || top === 0x0e || top === 0x0f) { // 011xx 向量
      this.advSimd(instr, pc);
      return;
    }
    throw new Error(`未实现的 AArch64 SIMD 指令 0x${(instr >>> 0).toString(16)} @0x${pc.toString(16)}`);
  }

  /** 读取标量浮点值。width：32=单精度，64=双精度。 */
  fpRead(width, reg) {
    // A64 的标量形式一律取 V(reg) 的低位。
    if (width === 64) return this.vf64[reg * 2];
    return this.vf32[reg * 4];
  }

  /**
   * 写标量浮点值。
   *
   * A64 的标量写会把 V(reg) 中高于该宽度的位清零（qemu 实测：fmov s0 / fadd s4 皆如此）。
   */
  fpWrite(width, reg, value) {
    if (width === 64) {
      this.vf64[reg * 2] = value;
      this.zeroSimdUpper(reg, 64);
      return;
    }
    this.vf32[reg * 4] = value;
    this.zeroSimdUpper(reg, 32);
  }

  /** 清零 V 寄存器里高于 bits 位的部分（A64 标量写语义）。 */
  zeroSimdUpper(reg, bits) {
    for (let i = bits / 8; i < 16; i += 1) {
      this.vu8[reg * 16 + i] = 0;
    }
  }

  /**
   * 标量浮点指令（op54 = 11110）。
   *
   * 字段布局由 clang 汇编 + capstone 逐条核对得出：
   *   bits22..21 类型（01 单精度 / 11 双精度）
   *   bits20..16 源寄存器或立即数字段
   *   bits15..12 操作码
   *   bits11..10 0b10 双源算术、0b11 三源、0b00 单源/比较/立即数/转换
   */
  fpScalar(instr) {
    const fpType = (instr >>> 21) & 3;
    const width = fpType === 1 ? 32 : 64;
    const opcode4 = (instr >>> 12) & 0xf;
    const srcField = (instr >>> 16) & 0xf;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const rm = (instr >>> 16) & 0x1f;
    const mode = (instr >>> 10) & 3;
    const sf = (instr >>> 31) & 1;
    if (mode === 0b10) {
      // 双源算术：FMUL / FDIV / FADD / FSUB / FMAX / FMIN / FMAXNM / FMINNM / FNMUL
      const a = this.fpRead(width, rn);
      const b = this.fpRead(width, rm);
      let result;
      switch (opcode4) {
        case 0x0: result = a * b; break;         // FMUL
        case 0x1: result = a / b; break;         // FDIV
        case 0x2: result = a + b; break;         // FADD
        case 0x3: result = a - b; break;         // FSUB
        case 0x4: result = Math.max(a, b); break; // FMAX
        case 0x5: result = Math.min(a, b); break; // FMIN
        case 0x6: result = Math.max(a, b); break; // FMAXNM
        case 0x7: result = Math.min(a, b); break; // FMINNM
        case 0x8: result = -(a * b); break;      // FNMUL
        default:
          throw new Error(`未实现的 AArch64 浮点双源指令 0x${(instr >>> 0).toString(16)}`);
      }
      this.fpWrite(width, rd, result);
      return;
    }
    if (mode === 0b11) {
      // FCSELECT：按条件在 Ra（bits9..5）/ Rm（bits20..16）之间选择
      const cond = (instr >>> 12) & 0xf;
      const a = this.fpRead(width, rn);
      const b = this.fpRead(width, rm);
      this.fpWrite(width, rd, this.condTrue(cond) ? a : b);
      return;
    }
    // ---- mode = 0b00：单源 / 比较 / 立即数 / 转换 ----
    if ((instr >>> 14) & 1) {
      // 单源组：操作码在 bits20..15
      const op = (instr >>> 15) & 0x3f;
      switch (op) {
        case 0x0: // FMOV（寄存器）
          this.fpWrite(width, rd, this.fpRead(width, rn));
          return;
        case 0x1: // FABS
          this.fpWrite(width, rd, Math.abs(this.fpRead(width, rn)));
          return;
        case 0x2: // FNEG
          this.fpWrite(width, rd, -this.fpRead(width, rn));
          return;
        case 0x3: // FSQRT
          this.fpWrite(width, rd, Math.sqrt(this.fpRead(width, rn)));
          return;
        case 0x4: // FCVT：双精度 → 单精度
          this.fpWrite(32, rd, this.fpRead(64, rn));
          return;
        case 0x5: // FCVT：单精度 → 双精度
          this.fpWrite(64, rd, this.fpRead(32, rn));
          return;
        default:
          throw new Error(`未实现的 AArch64 浮点单源指令 0x${(instr >>> 0).toString(16)}`);
      }
    }
    if ((instr >>> 13) & 1) {
      // 比较组：FCMP / FCMPE
      const isZero = (instr & 0xf) === 8;
      const b = isZero ? 0 : this.fpRead(width, rm);
      this.setFPFlags(this.fpRead(width, rn), b);
      if ((instr >>> 4) & 1) {
        // FCMPE：比较失败时直接置标志
        this.n = 0;
        this.z = 0;
        this.c = 1;
        this.ov = 0;
      }
      return;
    }
    if ((instr >>> 12) & 1) {
      // FMOV（立即数）：立即数占 bits20..13
      const imm8 = (instr >>> 13) & 0xff;
      this.fpWrite(width, rd, decodeFpImmediate(imm8, width));
      return;
    }
    // 转换组：rmode = bits20..19，opcode = bits18..16
    const rmode = (instr >>> 19) & 3;
    const opc3 = (instr >>> 16) & 7;
    if (rmode === 0) {
      if (opc3 === 2 || opc3 === 3) {
        // SCVTF / UCVTF：整数 → 浮点
        const raw = this.readReg(rn);
        const int = opc3 === 2
          ? BigInt.asIntN(sf ? 64 : 32, raw)
          : BigInt.asUintN(sf ? 64 : 32, raw);
        this.fpWrite(width, rd, Number(int));
        return;
      }
      if (opc3 === 6) {
        // FMOV：浮点 → 通用寄存器（取位模式，不是数值）
        const value = width === 64 ? this.vu64Of(rn, 0) : BigInt(this.vu32[(rn * 16) >> 2]);
        this.writeReg(rd, sf ? value : (value & 0xffffffffn));
        return;
      }
      if (opc3 === 7) {
        // FMOV：通用寄存器 → 浮点（写入位模式）
        const raw = this.readReg(rn);
        if (width === 64) {
          this.setSimdU64(rd, 0, raw);
          this.zeroSimdUpper(rd, 64);
        } else {
          this.vu32[rd * 4] = Number(raw & 0xffffffffn);
          this.zeroSimdUpper(rd, 32);
        }
        return;
      }
    }
    if (rmode === 3) {
      // FCVTZS / FCVTZU：浮点 → 整数
      const value = this.fpRead(width, rn);
      const int = opc3 === 0
        ? BigInt.asIntN(sf ? 64 : 32, BigInt(Math.trunc(value)))
        : BigInt.asUintN(sf ? 64 : 32, BigInt(Math.trunc(value)));
      this.writeReg(rd, int);
      return;
    }
    void srcField;
    void opcode4;
    throw new Error(`未实现的 AArch64 浮点指令 0x${(instr >>> 0).toString(16)}`);
  }

  /**
   * 浮点三源指令（op54 = 11111）：FMADD / FMSUB / FNMADD / FNMSUB。
   *
   * 位域（clang 汇编 + capstone 实测）：
   *   bit22  单精度(0)/双精度(1)
   *   bit21  取反标志（FNMADD / FNMSUB 为 1）
   *   bits20..16 Rm、bits14..10 Ra、bits9..5 Rn、bits4..0 Rd
   *   bits15..12 opcode（0=FMADD，8=FMSUB）
   */
  fpThreeSource(instr) {
    const opcode4 = (instr >>> 12) & 0xf;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const rm = (instr >>> 16) & 0x1f;
    const ra = (instr >>> 10) & 0x1f;
    const negate = (instr >>> 21) & 1;
    const width = ((instr >>> 22) & 1) === 0 ? 32 : 64;
    const a = this.fpRead(width, rn);
    const b = this.fpRead(width, rm);
    const acc = this.fpRead(width, ra);
    let result;
    switch (opcode4) {
      case 0x0: result = a * b + acc; break; // FMADD
      case 0x8: result = acc - a * b; break; // FMSUB
      default:
        throw new Error(`未实现的 AArch64 浮点三源指令 0x${(instr >>> 0).toString(16)}`);
    }
    if (negate) result = -result; // FNMADD / FNMSUB
    this.fpWrite(width, rd, result);
  }

  setFPFlags(a, b) {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      this.n = 0;
      this.z = 0;
      this.c = 1;
      this.ov = 1;
      return;
    }
    this.n = a < b ? 1 : 0;
    this.z = a === b ? 1 : 0;
    this.c = a > b ? 1 : 0;
    this.ov = 0;
  }

  /**
   * Advanced SIMD（向量）指令的常用子集。
   *
   * 位域按 llvm-mc 汇编 + capstone 反查逐条实测：
   *   bit30 Q（0=64 位向量，1=128 位向量）
   *   bit29 U（SUB/MLS/UMAX 等取反或无符号变体）
   *   bit24 1=立即数形式，0=寄存器形式
   *   bits23..22 size（00=8 位、01=16 位、10=32 位、11=64 位元素）
   *   bit21 1=三同源 / 两寄存器杂项，0=三不同源 / 拷贝
   *   bits20..16 Rm 或 imm5
   *   bits15..11 opcode
   *   bit10 1=三同源 / 拷贝，0=两寄存器杂项 / 三不同源
   *   bits9..5 Rn、bits4..0 Rd
   */
  advSimd(instr, pc) {
    const q = (instr >>> 30) & 1;
    const u = (instr >>> 29) & 1;
    const immediateForm = (instr >>> 24) & 1;
    const size = (instr >>> 22) & 3;
    const elemBits = 8 << size;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const rm = (instr >>> 16) & 0x1f;
    const bit21 = (instr >>> 21) & 1;
    const bit10 = (instr >>> 10) & 1;
    const opcode = (instr >>> 11) & 0x1f;
    const vectorBits = q === 1 ? 128 : 64;
    const lanes = vectorBits / elemBits;

    // 结构访存：0Q0011000L...（LD1..LD4 / ST1..ST4）与 0Q0011010L...（LD1R..LD4R）。
    // 注意这两组的 bit24 是 1，必须在 immediateForm 之前分派，否则会被当成 MOVI。
    if (u === 0) {
      const top = (instr >>> 24) & 0x1f;
      if (top === 0x0c) {
        this.simdLoadStoreMultiple(instr);
        return;
      }
      if (top === 0x0d) {
        this.simdLoadReplicate(instr);
        return;
      }
    }
    // 向量立即数移位：bits15..10 = 1 是 SSHR/USHR，= 21 是 SHL；
    // bits15..10 = 41 是长位移 SSHLL/USHLL，Q 选择低/高 64 位源半。
    if (immediateForm && ((instr >>> 16) & 0x7f) !== 0 && ((instr >>> 10) & 0x3f) === 0x29) {
      this.simdShiftLong(instr);
      return;
    }
    if (immediateForm && ((instr >>> 16) & 0x7f) !== 0 && ((instr >>> 10) & 0x3f) === 0x01) {
      this.simdShiftImmediate(instr, false);
      return;
    }
    if (immediateForm && ((instr >>> 16) & 0x7f) !== 0 && ((instr >>> 10) & 0x3f) === 0x15) {
      this.simdShiftImmediate(instr, true);
      return;
    }
    if (immediateForm && ((instr >>> 16) & 0x7f) !== 0
      && (((instr >>> 10) & 0x3f) === 0x09 || ((instr >>> 10) & 0x3f) === 0x05
        || ((instr >>> 10) & 0x3f) === 0x0d)) {
      const op6 = (instr >>> 10) & 0x3f;
      this.simdShiftRightAccumulate(instr, op6 === 0x09 || op6 === 0x0d, op6 === 0x05 || op6 === 0x0d);
      return;
    }
    if (immediateForm && ((instr >>> 16) & 0x7f) !== 0) {
      const shiftOp6 = (instr >>> 10) & 0x3f;
      if (shiftOp6 === 0x1d || (shiftOp6 === 0x19 && u === 1)) {
        this.simdShiftLeftSaturating(instr, shiftOp6 === 0x19);
        return;
      }
      if (shiftOp6 === 0x25 || shiftOp6 === 0x27) {
        // SQSHRN/UQSHRN（0x25）与 SQRSHRN/UQRSHRN（0x27）：饱和窄化右移
        this.simdShiftNarrowSaturating(instr, shiftOp6 === 0x27, u === 0, u === 1);
        return;
      }
      if (shiftOp6 === 0x21 || shiftOp6 === 0x23) {
        if (u === 1) {
          // SQSHRUN/SQRSHRUN：有符号源窄化到无符号目标并饱和
          this.simdShiftNarrowSaturating(instr, shiftOp6 === 0x23, true, true);
          return;
        }
        this.simdShiftNarrow(instr, shiftOp6 === 0x23);
        return;
      }
    }
    if (immediateForm) {
      this.simdImmediate(instr, pc);
      return;
    }
    // TBL / TBX：0Q001110 000 Rm 0 len 0 tbx 000 Rn Rd（bit12 = 1 是 TBX）
    if (((instr >>> 29) & 1) === 0 && ((instr >>> 24) & 0x1f) === 0x0e
      && ((instr >>> 21) & 7) === 0 && ((instr >>> 15) & 1) === 0
      && ((instr >>> 10) & 3) === 0) {
      this.simdTable(instr, { q, rn, rd, rm });
      return;
    }
    // SDOT / UDOT（向量形式）：0Q101110 10 Rm 100101 Rn Rd
    if (bit21 === 0 && size === 2 && ((instr >>> 10) & 0x3f) === 0x25) {
      this.simdDot(instr, { q, u, rn, rd, rm });
      return;
    }
    if (bit21 === 1 && bit10 === 1) {
      this.simdThreeSame(instr, { q, u, size, elemBits, lanes, rn, rd, rm, opcode });
      return;
    }
    if (bit21 === 1 && bit10 === 0) {
      this.simdTwoRegMisc(instr, { q, u, size, elemBits, lanes, rn, rd, rm, opcode });
      return;
    }
    if (bit21 === 0 && bit10 === 1) {
      this.simdCopy(instr, { q, u, size, elemBits, lanes, rn, rd, rm, opcode });
      return;
    }
    this.simdThreeDifferent(instr, { q, u, size, elemBits, lanes, rn, rd, rm, opcode });
  }

  /**
   * 高级 SIMD 长位移（SSHLL/USHLL，向量形式）。
   *
   * 编码：0 Q U 0 11110 immh immb 101001 Rn Rd；immh:immb（bits22..16）的
   * 最高位决定源元素宽度（8/16/32），低 3 位给出左移量（imm - 源元素位数）。
   * Q=0 取源向量低 64 位，Q=1 取高 64 位；U 选择无符号/有符号扩展。
   */
  /**
   * 高级 SIMD 向量立即数移位：SHL（bits15..10 = 21）与 SSHR/USHR（= 1）。
   *
   * immh:immb 对 SHL 是 `元素位数 + 左移量`，对 SSHR/USHR 是
   * `2 * 元素位数 - 右移量`；U 位区分有符号/无符号右移。Q=0 只处理低 64 位，
   * 高 64 位清零。
   */
  /**
   * 窄化右移：SHRN（bits15..10=0x21）/ RSHRN（0x23）。
   * 源向量 128 位，结果写入目标向量的低 64 位（Q=0）或高 64 位（Q=1，
   * 此时低 64 位保持）；Q=0 写完后清零目标高 64 位。imm=源位数-右移量，
   * 因此源位数是 imm 最高位对应 2 的幂的两倍。
   */
  /**
   * 有/无符号舍入右移与右移累加（SRSHR/URSHR、SSRA/USRA、SRSRA/URSRA）。
   * 右侧立即数解码同 SSHR：bits 为 imm 最高位对应 2 的幂，shift = 2*bits - imm。
   */
  simdShiftRightAccumulate(instr, rounded, accumulate) {
    const q = (instr >>> 30) & 1;
    const u = (instr >>> 29) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const bits = 1 << (31 - Math.clz32(imm));
    if (bits < 8 || bits > 64) throw new Error(`未实现的 A64 舍入移位 ${bits} 位`);
    const shift = 2 * bits - imm;
    const lanes = (q ? 128 : 64) / bits;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const roundConst = rounded ? 1n << BigInt(shift - 1) : 0n;
    const outputs = [];
    for (let lane = 0; lane < lanes; lane += 1) {
      let value = this.getSimdLane(rn, bits, lane);
      value = (u === 1 ? value : BigInt.asIntN(bits, value)) + roundConst;
      value >>= BigInt(shift);
      if (accumulate) value += this.getSimdLane(rd, bits, lane);
      outputs.push(value);
    }
    for (let lane = 0; lane < lanes; lane += 1) this.setSimdLane(rd, bits, lane, outputs[lane]);
    if (!q) this.zeroSimdUpper(rd, 64);
  }

  simdShiftNarrow(instr, round) {
    const q = (instr >>> 30) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const srcBits = (1 << (31 - Math.clz32(imm))) * 2;
    if (srcBits < 16 || srcBits > 64) throw new Error(`未实现的 A64 窄化移位 ${srcBits} 位`);
    const shift = srcBits - imm;
    const dstBits = srcBits / 2;
    const srcLanes = 128 / srcBits;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const base = q ? srcLanes : 0;
    const outputs = [];
    for (let i = 0; i < srcLanes; i += 1) {
      let value = this.getSimdLane(rn, srcBits, i);
      if (round) value += 1n << BigInt(shift - 1);
      outputs.push(value >> BigInt(shift));
    }
    for (let i = 0; i < srcLanes; i += 1) this.setSimdLane(rd, dstBits, base + i, outputs[i]);
    if (!q) this.zeroSimdUpper(rd, 64);
  }

  /** 饱和左移立即数：SQSHL/UQSHL（op6=0x1D）与 SQSHLU（op6=0x19,U=1）。 */
  simdShiftLeftSaturating(instr, signedToUnsigned) {
    const q = (instr >>> 30) & 1;
    const u = (instr >>> 29) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const bits = 1 << (31 - Math.clz32(imm));
    if (bits < 8 || bits > 64) throw new Error(`未实现的 A64 饱和移位 ${bits} 位`);
    const shift = imm - bits;
    const lanes = (q ? 128 : 64) / bits;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const signedInput = !(u === 1 && !signedToUnsigned);
    const unsignedResult = u === 1;
    const min = unsignedResult ? 0n : -(1n << BigInt(bits - 1));
    const max = unsignedResult
      ? (1n << BigInt(bits)) - 1n
      : (1n << BigInt(bits - 1)) - 1n;
    const outputs = [];
    for (let i = 0; i < lanes; i += 1) {
      const raw = this.getSimdLane(rn, bits, i);
      const value = (signedInput ? BigInt.asIntN(bits, raw) : raw) << BigInt(shift);
      outputs.push(value < min ? min : value > max ? max : value);
    }
    for (let i = 0; i < lanes; i += 1) this.setSimdLane(rd, bits, i, outputs[i]);
    if (!q) this.zeroSimdUpper(rd, 64);
  }

  /** 饱和窄化右移：SQSHRN/UQSHRN、SQRSHRN/UQRSHRN、SQSHRUN/SQRSHRUN。 */
  simdShiftNarrowSaturating(instr, round, signedSource, unsignedDest) {
    const q = (instr >>> 30) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const srcBits = (1 << (31 - Math.clz32(imm))) * 2;
    if (srcBits < 16 || srcBits > 64) throw new Error(`未实现的 A64 饱和窄化移位 ${srcBits} 位`);
    const shift = srcBits - imm;
    const dstBits = srcBits / 2;
    const srcLanes = 128 / srcBits;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const base = q ? srcLanes : 0;
    const min = unsignedDest ? 0n : -(1n << BigInt(dstBits - 1));
    const max = unsignedDest
      ? (1n << BigInt(dstBits)) - 1n
      : (1n << BigInt(dstBits - 1)) - 1n;
    const outputs = [];
    for (let i = 0; i < srcLanes; i += 1) {
      const raw = this.getSimdLane(rn, srcBits, i);
      let value = signedSource ? BigInt.asIntN(srcBits, raw) : raw;
      if (round) value += 1n << BigInt(shift - 1);
      value >>= BigInt(shift);
      if (value < min) value = min; else if (value > max) value = max;
      outputs.push(value);
    }
    for (let i = 0; i < srcLanes; i += 1) this.setSimdLane(rd, dstBits, base + i, outputs[i]);
    if (!q) this.zeroSimdUpper(rd, 64);
  }

  simdShiftImmediate(instr, left) {
    const q = (instr >>> 30) & 1;
    const u = (instr >>> 29) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const bits = 1 << (31 - Math.clz32(imm));
    if (bits < 8 || bits > 64) throw new Error(`未实现的 A64 向量移位 ${bits} 位`);
    const shift = left ? imm - bits : 2 * bits - imm;
    const lanes = (q ? 128 : 64) / bits;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const outputs = [];
    for (let i = 0; i < lanes; i += 1) {
      let value = this.getSimdLane(rn, bits, i);
      if (left) outputs.push(value << BigInt(shift));
      else if (u) outputs.push(BigInt.asUintN(bits, value) >> BigInt(shift));
      else outputs.push(BigInt.asIntN(bits, value) >> BigInt(shift));
    }
    for (let i = 0; i < lanes; i += 1) this.setSimdLane(rd, bits, i, outputs[i]);
    if (!q) this.zeroSimdUpper(rd, 64);
  }

  simdShiftLong(instr) {
    const q = (instr >>> 30) & 1;
    const u = (instr >>> 29) & 1;
    const imm = (instr >>> 16) & 0x7f;
    const srcBits = 1 << (31 - Math.clz32(imm));
    if (srcBits < 8 || srcBits > 32) throw new Error(`未实现的 A64 长位移 ${srcBits} 位`);
    const shift = imm - srcBits;
    const srcLanes = 64 / srcBits;
    const targetBits = srcBits * 2;
    const rn = (instr >>> 5) & 0x1f;
    const rd = instr & 0x1f;
    const laneBase = q ? srcLanes : 0;
    // 先读完源 lane 再写目标：SSHLL 允许 Rd == Rn，边读边写会覆盖后续源数据。
    const outputs = [];
    for (let i = 0; i < srcLanes; i += 1) {
      let value = this.getSimdLane(rn, srcBits, laneBase + i);
      value = u ? BigInt.asUintN(srcBits, value) : BigInt.asIntN(srcBits, value);
      outputs.push(value << BigInt(shift));
    }
    for (let i = 0; i < srcLanes; i += 1) {
      this.setSimdLane(rd, targetBits, i, outputs[i]);
    }
  }

  /**
   * 高级 SIMD 立即数形式：目前支持 MOVI。
   *
   * 位域（由 llvm-mc 汇编 + capstone 反查实测）：
   *   bit29 = 1 → 64 位元素形式，imm8 是 8 位字节掩码（每一位展开成一个 0x00/0xff 字节）。
   *   bit29 = 0 → 复制式立即数，元素宽度与移位量由 cmmsc（bits15..12）的高 3 位决定：
   *     000 → 32 位移 0   001 → 32 位移 8   010 → 32 位移 16  011 → 32 位移 24
   *     100 → 16 位移 0   101 → 16 位移 8   110 → 16 位移 16  111 → 8 位移 0
   *   Q（bit30）决定目标向量宽度：1 → 128 位，0 → 64 位，lane 数 = 向量字节数 / 元素字节数。
   */
  simdImmediate(instr, pc) {
    const q = (instr >>> 30) & 1;
    const op = (instr >>> 29) & 1;
    const rd = instr & 0x1f;
    // imm8 = {bits18..16, bits9..5}
    const imm8 = (((instr >>> 16) & 7) << 5) | ((instr >>> 5) & 0x1f);
    const cmmsc = (instr >>> 12) & 0xf;
    // 目标向量的字节数：Q=1 是 128 位向量（16 字节），Q=0 是 64 位向量（8 字节）。
    const vectorBytes = q === 1 ? 16 : 8;
    if (op === 1) {
      // 64 位元素：imm8 的每一位展开成一个 0x00 / 0xff 字节。
      const value = expandImmBytes(imm8);
      const lanes = vectorBytes / 8;
      for (let lane = 0; lane < lanes; lane += 1) {
        this.setSimdLane(rd, 64, lane, value);
      }
      return;
    }
    const specs = [
      { bits: 32, shift: 0 }, { bits: 32, shift: 8 }, { bits: 32, shift: 16 }, { bits: 32, shift: 24 },
      { bits: 16, shift: 0 }, { bits: 16, shift: 8 }, { bits: 16, shift: 16 }, { bits: 8, shift: 0 },
    ];
    const spec = specs[cmmsc >> 1];
    const value = BigInt(imm8 << spec.shift);
    const lanes = vectorBytes / (spec.bits / 8);
    for (let lane = 0; lane < lanes; lane += 1) {
      this.setSimdLane(rd, spec.bits, lane, value);
    }
  }

  /**
   * LD1/ST1 等多结构访存（`0Q0011000L...`）。
   *
   * 编码由 clang 交叉编译实测：
   *   bits29..24 = 001100、bit30 Q、bit22 L（1 = 加载）
   *   bit23 = 1 表示后变址；bits20..16 Rm（后变址时 31 表示「整个传输长度」立即数）
   *   bits15..12 opcode：0111/1010/0110/0010 是 LD1/ST1 的 1/2/3/4 个寄存器（拼接到内存），
   *                       1000/0100/0000 是 LD2/ST2、LD3/ST3、LD4/ST4（按元素交错）
   *   bits11..10 size（00=8 位、01=16 位、10=32 位、11=64 位）、bits9..5 Rn、bits4..0 Rt
   *
   * Q=0（64 位向量）时只访问 8 字节，加载后高 64 位按 A64 语义清零。
   */
  simdLoadStoreMultiple(instr) {
    const q = (instr >>> 30) & 1;
    const load = (instr >>> 22) & 1;
    const opcode = (instr >>> 12) & 0xf;
    const size = (instr >>> 10) & 3;
    const rn = (instr >>> 5) & 0x1f;
    const rt = instr & 0x1f;
    const vectorBytes = q === 1 ? 16 : 8;
    let regs;
    let interleaved = false;
    switch (opcode) {
      case 0x7: regs = 1; break;
      case 0xa: regs = 2; break;
      case 0x6: regs = 3; break;
      case 0x2: regs = 4; break;
      case 0x8: regs = 2; interleaved = true; break;
      case 0x4: regs = 3; interleaved = true; break;
      case 0x0: regs = 4; interleaved = true; break;
      default:
        throw new Error(`未实现的 AArch64 SIMD 结构访存 0x${(instr >>> 0).toString(16)}（opcode 0x${opcode.toString(16)}）`);
    }
    const elemBytes = 1 << size;
    const addr = this.normAddr(this.readSP(rn));
    const totalBytes = regs * vectorBytes;
    if (!interleaved) {
      // LD1/ST1 的 N 寄存器形式：内存里依次是第 1..N 个寄存器的整块数据。
      for (let r = 0; r < regs; r += 1) {
        const reg = (rt + r) & 0x1f;
        const base = reg * 16;
        const at = addr + r * vectorBytes;
        if (load) {
          for (let i = 0; i < vectorBytes; i += 1) this.vu8[base + i] = this.readU8(at + i);
          if (vectorBytes < 16) this.zeroSimdUpper(reg, vectorBytes * 8);
        } else {
          for (let i = 0; i < vectorBytes; i += 1) this.writeU8(at + i, this.vu8[base + i]);
        }
      }
    } else {
      // LD2..LD4：内存里按「lane 优先」交错存放各寄存器的同一 lane 元素。
      const lanes = vectorBytes / elemBytes;
      for (let lane = 0; lane < lanes; lane += 1) {
        for (let r = 0; r < regs; r += 1) {
          const reg = (rt + r) & 0x1f;
          const at = addr + (lane * regs + r) * elemBytes;
          const off = reg * 16 + lane * elemBytes;
          if (load) {
            for (let b = 0; b < elemBytes; b += 1) this.vu8[off + b] = this.readU8(at + b);
          } else {
            for (let b = 0; b < elemBytes; b += 1) this.writeU8(at + b, this.vu8[off + b]);
          }
        }
      }
      if (load && vectorBytes < 16) {
        for (let r = 0; r < regs; r += 1) this.zeroSimdUpper((rt + r) & 0x1f, vectorBytes * 8);
      }
    }
    this.simdPostIndex(instr, rn, totalBytes);
  }

  /**
   * LD1R..LD4R：读一个元素并广播到目标向量的所有 lane（`0Q0011010L...`）。
   *
   * bits15..12 = 1100 / 1110 分别是 1~2 / 3~4 个寄存器，bit21 在各自范围内再 +1：
   * 实测 0x4d40c020(ld1r)、0x4d60c020(ld2r)、0x4d40e020(ld3r)、0x4d60e020(ld4r)。
   */
  simdLoadReplicate(instr) {
    const q = (instr >>> 30) & 1;
    const opcode = (instr >>> 12) & 0xf;
    if (opcode !== 0xc && opcode !== 0xe) {
      throw new Error(`未实现的 AArch64 SIMD 单结构访存 0x${(instr >>> 0).toString(16)}`);
    }
    const regs = 1 + (((instr >>> 21) & 1) === 1 ? 1 : 0) + (((instr >>> 13) & 1) === 1 ? 2 : 0);
    const size = (instr >>> 10) & 3;
    const rn = (instr >>> 5) & 0x1f;
    const rt = instr & 0x1f;
    const elemBits = 8 << size;
    const elemBytes = elemBits / 8;
    const vectorBytes = q === 1 ? 16 : 8;
    const addr = this.normAddr(this.readSP(rn));
    for (let r = 0; r < regs; r += 1) {
      const reg = (rt + r) & 0x1f;
      let value = 0n;
      for (let b = 0; b < elemBytes; b += 1) value |= BigInt(this.readU8(addr + r * elemBytes + b)) << BigInt(b * 8);
      for (let lane = 0; lane < vectorBytes / elemBytes; lane += 1) {
        this.setSimdLane(reg, elemBits, lane, value);
      }
      if (vectorBytes < 16) this.zeroSimdUpper(reg, vectorBytes * 8);
    }
    this.simdPostIndex(instr, rn, regs * elemBytes);
  }

  /** 结构访存的后变址写回：bit23 = 1 时 Rn += 传输长度（Rm = 31）或 Rm 的值。 */
  simdPostIndex(instr, rn, totalBytes) {
    if (((instr >>> 23) & 1) === 0) return;
    const rm = (instr >>> 16) & 0x1f;
    const offset = rm === 31 ? BigInt(totalBytes) : this.readReg(rm);
    this.writeSP(rn, this.readSP(rn) + offset);
  }

  /**
   * TBL / TBX：按索引向量逐字节查表。
   *
   * 编码 `0Q001110 000 Rm 0 len 0 tbx 000 Rn Rd`：Rm 是索引向量，Rn 起是
   * len+1 个连续的表寄存器，bit12 为 1 表示 TBX（越界保留 Vd 原值），
   * 否则 TBL（越界写 0）。Q 决定每个表寄存器用 16 字节还是 8 字节。
   */
  simdTable(instr, ctx) {
    const { q, rn, rd, rm } = ctx;
    const bytesPerReg = q === 1 ? 16 : 8;
    const tableCount = ((instr >>> 13) & 3) + 1;
    const tbx = ((instr >>> 12) & 1) === 1;
    const limit = tableCount * bytesPerReg;
    for (let lane = 0; lane < bytesPerReg; lane += 1) {
      const index = Number(this.getSimdLane(rm, 8, lane));
      let value;
      if (index < limit) {
        value = this.getSimdLane(rn + Math.floor(index / bytesPerReg), 8, index % bytesPerReg);
      } else {
        value = tbx ? this.getSimdLane(rd, 8, lane) : 0n;
      }
      this.setSimdLane(rd, 8, lane, value);
    }
  }

  /** SDOT / UDOT（向量形式）：每 4 个相邻 8 位元素点乘后累加到 32 位lane。 */
  simdDot(instr, ctx) {
    const { q, u, rn, rd, rm } = ctx;
    const lanes = q === 1 ? 4 : 2;
    for (let lane = 0; lane < lanes; lane += 1) {
      let sum = 0n;
      for (let k = 0; k < 4; k += 1) {
        const index = lane * 4 + k;
        const a = this.getSimdLane(rn, 8, index);
        const b = this.getSimdLane(rm, 8, index);
        if (u === 0) {
          sum += BigInt.asIntN(8, a) * BigInt.asIntN(8, b);
        } else {
          sum += a * b;
        }
      }
      const acc = this.getSimdLane(rd, 32, lane);
      this.setSimdLane(rd, 32, lane, BigInt.asUintN(32, acc + sum));
    }
  }

  /** 三同源：ADD/SUB/MLA/MLS/MUL/SMAX/SMIN 与对应的浮点算术。 */
  simdThreeSame(instr, ctx) {
    const { q, u, size, elemBits, lanes, rn, rd, rm, opcode } = ctx;
    if (opcode === 0x08 || opcode === 0x09 || opcode === 0x0a || opcode === 0x0b) {
      // SSHL/USHL（0x08）、SQSHL/UQSHL（0x09）、SRSHL/URSHL（0x0A）、
      // SQRSHL/UQRSHL（0x0B，寄存器形式）。
      // 移位量只取 Rm 对应元素的最低字节，并按 8 位有符号解释。
      const width = BigInt(elemBits);
      const min = -(1n << BigInt(elemBits - 1));
      const max = (1n << BigInt(elemBits - 1)) - 1n;
      const umax = (1n << BigInt(elemBits)) - 1n;
      const saturating = opcode === 0x09 || opcode === 0x0b;
      const rounding = opcode === 0x0a || opcode === 0x0b;
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawCount = this.getSimdLane(rm, elemBits, lane);
        const count = BigInt.asIntN(8, rawCount & 0xffn);
        let value;
        if (count >= width) {
          if (!saturating) value = 0n;
          else if (u === 1) value = rawA === 0n ? 0n : umax;
          else {
            const a = BigInt.asIntN(elemBits, rawA);
            value = a > 0n ? max : a < 0n ? min : 0n;
          }
        } else if (count >= 0n) {
          value = rawA << count;
          if (saturating) {
            if (u === 1) { if (value > umax) value = umax; }
            else {
              value = BigInt.asIntN(elemBits, rawA) << count;
              if (value < min) value = min; else if (value > max) value = max;
            }
          }
        } else {
          const shift = -count;
          if (shift >= width) {
            if (rounding) value = 0n;
            else value = u === 0 && BigInt.asIntN(elemBits, rawA) < 0n ? -1n : 0n;
          } else if (rounding) {
            // RShr(round=true) = ((value >> (shift-1)) + 1) >> 1
            if (u === 0) {
              const a = BigInt.asIntN(elemBits, rawA);
              value = ((a >> (shift - 1n)) + 1n) >> 1n;
            } else {
              value = ((rawA >> (shift - 1n)) + 1n) >> 1n;
            }
          } else {
            value = u === 0 ? BigInt.asIntN(elemBits, rawA) >> shift : rawA >> shift;
          }
        }
        this.setSimdLane(rd, elemBits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x04) {
      // SHSUB/UHSUB：减半相减。无符号按 ISA 定义先做整数差，再算术右移并截断。
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = u === 1 ? rawA : BigInt.asIntN(elemBits, rawA);
        const b = u === 1 ? rawB : BigInt.asIntN(elemBits, rawB);
        this.setSimdLane(rd, elemBits, lane, (a - b) >> 1n);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x00 || opcode === 0x02) {
      // SHADD/UHADD（0x00）与 SRHADD/URHADD（0x02）：减半相加
      const round = opcode === 0x02;
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = u === 1 ? rawA : BigInt.asIntN(elemBits, rawA);
        const b = u === 1 ? rawB : BigInt.asIntN(elemBits, rawB);
        const value = (a + b + (round ? 1n : 0n)) >> 1n;
        this.setSimdLane(rd, elemBits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x16) { // SQDMULH / SQRDMULH（有符号饱和加倍乘高位）
      const min = -(1n << BigInt(elemBits - 1));
      const max = (1n << BigInt(elemBits - 1)) - 1n;
      for (let lane = 0; lane < lanes; lane += 1) {
        const a = BigInt.asIntN(elemBits, this.getSimdLane(rn, elemBits, lane));
        const b = BigInt.asIntN(elemBits, this.getSimdLane(rm, elemBits, lane));
        let value = 2n * a * b;
        if (u === 1) value += 1n << BigInt(elemBits - 1);
        value >>= BigInt(elemBits);
        if (value < min) value = min; else if (value > max) value = max;
        this.setSimdLane(rd, elemBits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x14 || opcode === 0x15) { // SMAXP/UMAXP、SMINP/UMINP（相邻两元素取最值）
      const srcA = [];
      const srcB = [];
      for (let lane = 0; lane < lanes; lane += 1) {
        srcA.push(this.getSimdLane(rn, elemBits, lane));
        srcB.push(this.getSimdLane(rm, elemBits, lane));
      }
      const half = Math.floor(lanes / 2);
      const values = new Array(lanes);
      const pick = (x, y) => {
        const a = u === 1 ? x : BigInt.asIntN(elemBits, x);
        const b = u === 1 ? y : BigInt.asIntN(elemBits, y);
        if (opcode === 0x14) return a > b ? a : b;
        return a < b ? a : b;
      };
      for (let lane = 0; lane < half; lane += 1) {
        values[lane] = pick(srcA[lane * 2], srcA[lane * 2 + 1]);
        values[half + lane] = pick(srcB[lane * 2], srcB[lane * 2 + 1]);
      }
      for (let lane = 0; lane < lanes; lane += 1) this.setSimdLane(rd, elemBits, lane, values[lane] || 0n);
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x17 && u === 0) { // ADDP：相邻元素两两相加，低半取 Vn、高半取 Vm
      const half = Math.floor(lanes / 2);
      const values = new Array(lanes);
      for (let i = 0; i < half; i += 1) {
        values[i] = this.getSimdLane(rn, elemBits, i * 2) + this.getSimdLane(rn, elemBits, i * 2 + 1);
        values[half + i] = this.getSimdLane(rm, elemBits, i * 2) + this.getSimdLane(rm, elemBits, i * 2 + 1);
      }
      for (let lane = 0; lane < lanes; lane += 1) this.setSimdLane(rd, elemBits, lane, values[lane] || 0n);
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x03 && u === 1) { // BSL（size=1）/ BIT（size=2）/ BIF（size=3）
      const all = (1n << BigInt(elemBits)) - 1n;
      for (let lane = 0; lane < lanes; lane += 1) {
        const d = this.getSimdLane(rd, elemBits, lane);
        const n = this.getSimdLane(rn, elemBits, lane);
        const m = this.getSimdLane(rm, elemBits, lane);
        let value;
        if (size === 1) value = (d & n) | (~d & m);
        else if (size === 2) value = (d & ~n) | (m & n);
        else value = (d & n) | (m & ~n);
        this.setSimdLane(rd, elemBits, lane, value & all);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x01 || opcode === 0x05) { // SQADD/UQADD、SQSUB/UQSUB（饱和）
      const signed = u === 0;
      const min = signed ? -(1n << BigInt(elemBits - 1)) : 0n;
      const max = signed ? (1n << BigInt(elemBits - 1)) - 1n : (1n << BigInt(elemBits)) - 1n;
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = signed ? BigInt.asIntN(elemBits, rawA) : rawA;
        const b = signed ? BigInt.asIntN(elemBits, rawB) : rawB;
        let value = opcode === 0x01 ? a + b : a - b;
        if (value < min) value = min; else if (value > max) value = max;
        this.setSimdLane(rd, elemBits, lane, value);
      }
      return;
    }
    if (opcode === 0x10) { // ADD / SUB
      for (let lane = 0; lane < lanes; lane += 1) {
        const a = this.getSimdLane(rn, elemBits, lane);
        const b = this.getSimdLane(rm, elemBits, lane);
        const value = u === 0 ? a + b : a - b;
        this.setSimdLane(rd, elemBits, lane, BigInt.asUintN(elemBits, value));
      }
      return;
    }
    if (opcode === 0x12) { // MLA / MLS：Vd = Vd + Rn * Rm
      for (let lane = 0; lane < lanes; lane += 1) {
        const acc = this.getSimdLane(rd, elemBits, lane);
        const a = this.getSimdLane(rn, elemBits, lane);
        const b = this.getSimdLane(rm, elemBits, lane);
        const product = u === 0 ? a * b : -(a * b);
        this.setSimdLane(rd, elemBits, lane, BigInt.asUintN(elemBits, acc + product));
      }
      return;
    }
    if (opcode === 0x13) { // MUL
      for (let lane = 0; lane < lanes; lane += 1) {
        const a = this.getSimdLane(rn, elemBits, lane);
        const b = this.getSimdLane(rm, elemBits, lane);
        this.setSimdLane(rd, elemBits, lane, BigInt.asUintN(elemBits, a * b));
      }
      return;
    }
    if (opcode === 0x06 || opcode === 0x07 || opcode === 0x11) {
      // CMGT/CMHI、CMGE/CMHS（整数，逐元素比较，结果为全 1/全 0）、CMEQ
      const mask = (1n << BigInt(elemBits)) - 1n;
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = u === 0 ? BigInt.asIntN(elemBits, rawA) : rawA;
        const b = u === 0 ? BigInt.asIntN(elemBits, rawB) : rawB;
        let hit;
        if (opcode === 0x11) hit = a === b;
        else if (opcode === 0x06) hit = a > b;
        else hit = a >= b;
        this.setSimdLane(rd, elemBits, lane, hit ? mask : 0n);
      }
      return;
    }
    if (opcode === 0x0e || opcode === 0x0f) {
      // SABD/UABD 与 SABA/UABA：绝对差，直接写回或累加到 Vd
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = u === 0 ? BigInt.asIntN(elemBits, rawA) : rawA;
        const b = u === 0 ? BigInt.asIntN(elemBits, rawB) : rawB;
        const diff = a > b ? a - b : b - a;
        const value = opcode === 0x0f ? this.getSimdLane(rd, elemBits, lane) + diff : diff;
        this.setSimdLane(rd, elemBits, lane, BigInt.asUintN(elemBits, value));
      }
      return;
    }
    if (opcode === 0x0c || opcode === 0x0d) { // SMAX/UMAX、SMIN/UMIN
      for (let lane = 0; lane < lanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane);
        const rawB = this.getSimdLane(rm, elemBits, lane);
        const a = u === 0 ? BigInt.asIntN(elemBits, rawA) : rawA;
        const b = u === 0 ? BigInt.asIntN(elemBits, rawB) : rawB;
        const value = opcode === 0x0c ? (a > b ? a : b) : (a < b ? a : b);
        this.setSimdLane(rd, elemBits, lane, BigInt.asUintN(elemBits, value));
      }
      return;
    }
    if (opcode === 0x19) { // FMLA / FMLS（bit23 区分，bit22 选 32/64 位）
      const fmls = (size & 2) !== 0;
      const bits = (size & 1) ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      for (let lane = 0; lane < fpLanes; lane += 1) {
        const acc = this.simdFloatLane(rd, bits, lane);
        const a = this.simdFloatLane(rn, bits, lane);
        const b = this.simdFloatLane(rm, bits, lane);
        this.simdSetFloatLane(rd, bits, lane, fmls ? acc - a * b : acc + a * b);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x1a && u === 1) {
      // FADDP（bit23=0，相邻两元素相加）与 FABD（bit23=1，逐元素绝对差）。
      const bits = (instr >>> 22) & 1 ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      const isAbs = ((instr >>> 23) & 1) !== 0;
      if (isAbs) {
        for (let lane = 0; lane < fpLanes; lane += 1) {
          const a = this.simdFloatLane(rn, bits, lane);
          const b = this.simdFloatLane(rm, bits, lane);
          this.simdSetFloatLane(rd, bits, lane, Math.abs(a - b));
        }
      } else {
        const half = Math.floor(fpLanes / 2);
        const srcA = [];
        const srcB = [];
        for (let lane = 0; lane < fpLanes; lane += 1) {
          srcA.push(this.simdFloatLane(rn, bits, lane));
          srcB.push(this.simdFloatLane(rm, bits, lane));
        }
        const values = new Array(fpLanes);
        for (let lane = 0; lane < half; lane += 1) {
          values[lane] = srcA[lane * 2] + srcA[lane * 2 + 1];
          values[half + lane] = srcB[lane * 2] + srcB[lane * 2 + 1];
        }
        for (let lane = 0; lane < fpLanes; lane += 1) {
          this.simdSetFloatLane(rd, bits, lane, values[lane] ?? 0);
        }
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if ((opcode === 0x18 || opcode === 0x1e) && u === 1) {
      // FMAXP/FMINP（0x1e,U=1）、FMAXNMP/FMINNMP（0x18,U=1）：相邻两元素取最值
      const bits = (instr >>> 22) & 1 ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      const half = Math.floor(fpLanes / 2);
      const isMin = ((instr >>> 23) & 1) !== 0;
      const noNaN = opcode === 0x18;
      const srcA = [];
      const srcB = [];
      for (let lane = 0; lane < fpLanes; lane += 1) {
        srcA.push(this.simdFloatLane(rn, bits, lane));
        srcB.push(this.simdFloatLane(rm, bits, lane));
      }
      const pick = (a, b) => {
        if (noNaN) {
          if (Number.isNaN(a)) return b;
          if (Number.isNaN(b)) return a;
        }
        return isMin ? Math.min(a, b) : Math.max(a, b);
      };
      const values = new Array(fpLanes);
      for (let lane = 0; lane < half; lane += 1) {
        values[lane] = pick(srcA[lane * 2], srcA[lane * 2 + 1]);
        values[half + lane] = pick(srcB[lane * 2], srcB[lane * 2 + 1]);
      }
      for (let lane = 0; lane < fpLanes; lane += 1) {
        this.simdSetFloatLane(rd, bits, lane, values[lane] ?? 0);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x1a || opcode === 0x1b || opcode === 0x1f
      || opcode === 0x1e || opcode === 0x18) {
      // 浮点算术：FADD/FSUB(0x1a)、FMUL(0x1b)、FDIV(0x1f)、
      // FMAX/FMIN(0x1e)、FMAXNM/FMINNM(0x18)。bit23 是减/取小标志，bit22 是 64 位标志。
      const bits = (instr >>> 22) & 1 ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      const isSub = ((instr >>> 23) & 1) !== 0;
      for (let lane = 0; lane < fpLanes; lane += 1) {
        const a = this.simdFloatLane(rn, bits, lane);
        const b = this.simdFloatLane(rm, bits, lane);
        let value;
        if (opcode === 0x1a) value = isSub ? a - b : a + b;
        else if (opcode === 0x1b) value = a * b;
        else if (opcode === 0x1f) value = a / b;
        else if (opcode === 0x18) {
          if (Number.isNaN(a)) value = b;
          else if (Number.isNaN(b)) value = a;
          else value = isSub ? Math.min(a, b) : Math.max(a, b);
        } else value = isSub ? Math.min(a, b) : Math.max(a, b);
        this.simdSetFloatLane(rd, bits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x1d && u === 1) {
      // FACGE / FACGT：按绝对值比较（bit23=1 为大于，否则大于等于）。
      const bits = (instr >>> 22) & 1 ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      const mask = (1n << BigInt(bits)) - 1n;
      const gt = ((instr >>> 23) & 1) !== 0;
      for (let lane = 0; lane < fpLanes; lane += 1) {
        const a = Math.abs(this.simdFloatLane(rn, bits, lane));
        const b = Math.abs(this.simdFloatLane(rm, bits, lane));
        const hit = gt ? a > b : a >= b;
        this.setSimdLane(rd, bits, lane, hit ? mask : 0n);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x1c) {
      // 浮点比较：FCMEQ（U=0）/ FCMGE（U=1,bit23=0）/ FCMGT（U=1,bit23=1）
      const bits = (instr >>> 22) & 1 ? 64 : 32;
      const fpLanes = (q ? 128 : 64) / bits;
      const mask = (1n << BigInt(bits)) - 1n;
      const gt = ((instr >>> 23) & 1) !== 0;
      for (let lane = 0; lane < fpLanes; lane += 1) {
        const a = this.simdFloatLane(rn, bits, lane);
        const b = this.simdFloatLane(rm, bits, lane);
        let hit;
        if (u === 0) hit = a === b;
        else hit = gt ? a > b : a >= b;
        this.setSimdLane(rd, bits, lane, hit ? mask : 0n);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    throw new Error(`未实现的 AArch64 向量三同源指令 0x${(instr >>> 0).toString(16)}`);
  }

  /** 两寄存器杂项：ADDV / SMAXV / SMINV / UMAXV / UMINV。 */
  simdTwoRegMisc(instr, ctx) {
    const { q, u, elemBits, lanes, rn, rd, rm, opcode } = ctx;
    const opcode6 = (((instr >>> 16) & 1) << 5) | opcode;
    if (opcode === 0x18 || opcode === 0x10 || opcode === 0x14) {
      // SMULL/UMULL（0x18）、SMLAL/UMLAL（0x10）、SMLSL/UMLSL（0x14）。
      // 源为低/高 64 位半，宽化到完整 128 位向量；非饱和乘加/乘减按目标宽度截断。
      if (elemBits >= 64) throw new Error(`未实现的 A64 宽化乘 ${elemBits} 位`);
      const dstBits = elemBits * 2;
      const lanesPerHalf = 64 / elemBits;
      const laneBase = q ? lanesPerHalf : 0;
      const accumulate = opcode !== 0x18;
      const subtract = opcode === 0x14;
      const srcA = [];
      const srcB = [];
      const srcAcc = [];
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, laneBase + lane);
        const rawB = this.getSimdLane(rm, elemBits, laneBase + lane);
        srcA.push(u === 1 ? rawA : BigInt.asIntN(elemBits, rawA));
        srcB.push(u === 1 ? rawB : BigInt.asIntN(elemBits, rawB));
        if (accumulate) srcAcc.push(this.getSimdLane(rd, dstBits, lane));
      }
      const outputs = [];
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        const product = srcA[lane] * srcB[lane];
        let value = product;
        if (accumulate) value = subtract ? srcAcc[lane] - product : srcAcc[lane] + product;
        outputs.push(value);
      }
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        this.setSimdLane(rd, dstBits, lane, outputs[lane]);
      }
      return;
    }
    if (u === 0 && (opcode === 0x1a || opcode === 0x12 || opcode === 0x16)) {
      // SQDMULL/SQDMULL2（0x1A）、SQDMLAL/SQDMLAL2（0x12）、SQDMLSL/SQDMLSL2（0x16）。
      // 源为 64 位半（Q 选低/高），目标始终为完整的 128 位宽元素向量。
      if (elemBits >= 64) throw new Error(`未实现的 A64 宽化乘 ${elemBits} 位`);
      const dstBits = elemBits * 2;
      const lanesPerHalf = 64 / elemBits;
      const laneBase = q ? lanesPerHalf : 0;
      const min = -(1n << BigInt(dstBits - 1));
      const max = (1n << BigInt(dstBits - 1)) - 1n;
      const accumulate = opcode !== 0x1a;
      const subtract = opcode === 0x16;
      // Rd 可与 Rn 相同（Q=0 时目标宽 lane 会覆盖后续源半 lane），先读完源再写。
      const srcA = [];
      const srcB = [];
      const srcAcc = [];
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        srcA.push(BigInt.asIntN(elemBits, this.getSimdLane(rn, elemBits, laneBase + lane)));
        srcB.push(BigInt.asIntN(elemBits, this.getSimdLane(rm, elemBits, laneBase + lane)));
        if (accumulate) srcAcc.push(BigInt.asIntN(dstBits, this.getSimdLane(rd, dstBits, lane)));
      }
      const outputs = [];
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        const product = 2n * srcA[lane] * srcB[lane];
        let value = product;
        if (accumulate) value = subtract ? srcAcc[lane] - product : srcAcc[lane] + product;
        if (value < min) value = min; else if (value > max) value = max;
        outputs.push(value);
      }
      for (let lane = 0; lane < lanesPerHalf; lane += 1) {
        this.setSimdLane(rd, dstBits, lane, outputs[lane]);
      }
      return;
    }
    if (opcode === 0x08 || opcode === 0x0c) { // ADDHN/RADDHN、SUBHN/RSUBHN
      if (elemBits >= 64) throw new Error(`未实现的 A64 ADDHN ${elemBits} 位`);
      const subtract = opcode === 0x0c;
      const round = u === 1;
      const srcBits = elemBits * 2;
      const srcLanes = 128 / srcBits;
      const base = q ? srcLanes : 0;
      const mask = (1n << BigInt(srcBits)) - 1n;
      const roundConst = 1n << BigInt(srcBits / 2 - 1);
      const outputs = [];
      for (let lane = 0; lane < srcLanes; lane += 1) {
        const rawA = this.getSimdLane(rn, srcBits, lane);
        const rawB = this.getSimdLane(rm, srcBits, lane);
        let sum = subtract ? (rawA - rawB) : (rawA + rawB);
        sum &= mask;
        if (round) sum = (sum + roundConst) & mask;
        outputs.push(sum >> BigInt(srcBits / 2));
      }
      for (let lane = 0; lane < srcLanes; lane += 1) {
        this.setSimdLane(rd, srcBits / 2, base + lane, outputs[lane]);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x29 || opcode6 === 0x25) {
      // SQXTN/UQXTN（0x29）与 SQXTUN（0x25）：饱和截取窄化。
      if (elemBits >= 64) throw new Error(`未实现的 A64 饱和截取窄化 ${elemBits} 位`);
      const srcBits = elemBits * 2;
      const outLanes = 64 / elemBits;
      const base = q ? outLanes : 0;
      const unsignedResult = opcode6 === 0x25 || u === 1;
      const signedSource = opcode6 === 0x25 || u === 0;
      const min = unsignedResult ? 0n : -(1n << BigInt(elemBits - 1));
      const max = unsignedResult
        ? (1n << BigInt(elemBits)) - 1n
        : (1n << BigInt(elemBits - 1)) - 1n;
      const outputs = [];
      for (let lane = 0; lane < outLanes; lane += 1) {
        const raw = this.getSimdLane(rn, srcBits, lane);
        let value = signedSource ? BigInt.asIntN(srcBits, raw) : raw;
        if (value < min) value = min; else if (value > max) value = max;
        outputs.push(value);
      }
      for (let lane = 0; lane < outLanes; lane += 1) {
        this.setSimdLane(rd, elemBits, base + lane, outputs[lane]);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x0f) { // SQABS（u=0）/ SQNEG（u=1）：有符号饱和绝对值/取反
      const min = -(1n << BigInt(elemBits - 1));
      const max = (1n << BigInt(elemBits - 1)) - 1n;
      for (let lane = 0; lane < lanes; lane += 1) {
        const value = BigInt.asIntN(elemBits, this.getSimdLane(rn, elemBits, lane));
        let out;
        if (value === min) out = max;
        else if (u === 0) out = value < 0n ? -value : value;
        else out = -value;
        this.setSimdLane(rd, elemBits, lane, out);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x05) { // SADDLP / UADDLP：相邻两元素相加并扩展到宽一倍元素
      if (elemBits >= 64) throw new Error(`未实现的 A64 ADDLP ${elemBits} 位`);
      const wideBits = elemBits * 2;
      const srcLanes = lanes;
      const dstLanes = srcLanes / 2;
      const source = [];
      for (let lane = 0; lane < srcLanes; lane += 1) {
        const raw = this.getSimdLane(rn, elemBits, lane);
        source.push(u === 1 ? raw : BigInt.asIntN(elemBits, raw));
      }
      for (let lane = 0; lane < dstLanes; lane += 1) {
        const sum = source[lane * 2] + source[lane * 2 + 1];
        this.setSimdLane(rd, wideBits, lane, sum);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x31 || opcode6 === 0x33) {
      // FRINTN/P/A（0x31）与 FRINTM/Z/X/I（0x33），U 与 bit23 区分。
      const bits = ((instr >>> 22) & 1) ? 64 : 32;
      const cvtLanes = (q ? 128 : 64) / bits;
      const bit23 = ((instr >>> 23) & 1) !== 0;
      for (let lane = 0; lane < cvtLanes; lane += 1) {
        const x = this.simdFloatLane(rn, bits, lane);
        let value;
        if (opcode6 === 0x31) {
          if (u === 1) value = Math.sign(x) * Math.round(Math.abs(x)); // FRINTA
          else if (bit23) value = Math.ceil(x); // FRINTP
          else { // FRINTN：就近取偶
            const floor = Math.floor(x);
            value = Math.abs(x - floor) === 0.5 ? (Math.abs(floor % 2) === 0 ? floor : floor + 1) : Math.round(x);
          }
        } else if (u === 1) {
          // FRINTX/FRINTI：默认按当前舍入模式（就近取偶）近似
          const floor = Math.floor(x);
          value = Math.abs(x - floor) === 0.5 ? (Math.abs(floor % 2) === 0 ? floor : floor + 1) : Math.round(x);
        } else {
          value = bit23 ? Math.trunc(x) : Math.floor(x); // FRINTZ / FRINTM
        }
        this.simdSetFloatLane(rd, bits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x37 && ((instr >>> 20) & 1) === 0) {
      // FCVTZS/FCVTZU：浮点转整数（向零取整）；bit22 选 64 位，U 选无符号。
      const bits = ((instr >>> 22) & 1) ? 64 : 32;
      const cvtLanes = (q ? 128 : 64) / bits;
      const min = u === 1 ? 0n : -(1n << BigInt(bits - 1));
      const max = u === 1 ? (1n << BigInt(bits)) - 1n : (1n << BigInt(bits - 1)) - 1n;
      for (let lane = 0; lane < cvtLanes; lane += 1) {
        const f = this.simdFloatLane(rn, bits, lane);
        let n = Number.isNaN(f) ? 0 : Math.trunc(f);
        let value = BigInt(n);
        if (value < min) value = min; else if (value > max) value = max;
        this.setSimdLane(rd, bits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x3b) {
      // SCVTF/UCVTF：整数转浮点；bit22 选 64 位，U 选无符号。
      const bits = ((instr >>> 22) & 1) ? 64 : 32;
      const cvtLanes = (q ? 128 : 64) / bits;
      for (let lane = 0; lane < cvtLanes; lane += 1) {
        const raw = this.getSimdLane(rn, bits, lane);
        const value = u === 1 ? raw : BigInt.asIntN(bits, raw);
        this.simdSetFloatLane(rd, bits, lane, Number(value));
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x37) { // ADDV
      let sum = 0n;
      for (let lane = 0; lane < lanes; lane += 1) {
        sum += this.getSimdLane(rn, elemBits, lane);
      }
      this.setSimdLane(rd, elemBits, 0, BigInt.asUintN(elemBits, sum));
      this.zeroSimdUpper(rd, elemBits);
      return;
    }
    if (opcode6 === 0x0d && elemBits < 64) {
      // SADALP / UADALP：相邻两元素之和累加到宽一倍的目标 lane
      const wideBits = elemBits * 2;
      const wideLanes = lanes / 2;
      for (let lane = 0; lane < wideLanes; lane += 1) {
        const rawA = this.getSimdLane(rn, elemBits, lane * 2);
        const rawB = this.getSimdLane(rn, elemBits, lane * 2 + 1);
        const a = u === 0 ? BigInt.asIntN(elemBits, rawA) : rawA;
        const b = u === 0 ? BigInt.asIntN(elemBits, rawB) : rawB;
        const acc = this.getSimdLane(rd, wideBits, lane);
        this.setSimdLane(rd, wideBits, lane, BigInt.asUintN(wideBits, acc + a + b));
      }
      return;
    }
    if (u === 1 && ((instr >>> 20) & 1) === 1 && (opcode === 0x1f || opcode === 0x19)) {
      // FMAXV/FMINV（0x1f）与 FMAXNMV/FMINNMV（0x19）：向量浮点归约到标量
      const bits = ((instr >>> 22) & 1) ? 64 : 32;
      const count = (q ? 128 : 64) / bits;
      const isMin = ((instr >>> 23) & 1) !== 0;
      const noNaN = opcode === 0x19;
      let acc = null;
      for (let lane = 0; lane < count; lane += 1) {
        const x = this.simdFloatLane(rn, bits, lane);
        if (noNaN) {
          if (Number.isNaN(x)) continue;
          if (acc === null) acc = x;
          else acc = isMin ? Math.min(acc, x) : Math.max(acc, x);
        } else if (lane === 0) {
          acc = x;
        } else {
          acc = isMin ? Math.min(acc, x) : Math.max(acc, x);
        }
      }
      this.simdSetFloatLane(rd, bits, 0, acc === null ? NaN : acc);
      this.zeroSimdUpper(rd, bits);
      return;
    }
    if (opcode6 === 0x1f) { // FABS（u=0）/ FNEG（u=1）
      for (let lane = 0; lane < lanes; lane += 1) {
        const value = this.simdFloatLane(rn, elemBits, lane);
        this.simdSetFloatLane(rd, elemBits, lane, u === 0 ? Math.abs(value) : -value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x3f) { // FSQRT
      for (let lane = 0; lane < lanes; lane += 1) {
        this.simdSetFloatLane(rd, elemBits, lane, Math.sqrt(this.simdFloatLane(rn, elemBits, lane)));
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x17) { // ABS（u=0）/ NEG（u=1）
      for (let lane = 0; lane < lanes; lane += 1) {
        const raw = this.getSimdLane(rn, elemBits, lane);
        const value = BigInt.asIntN(elemBits, raw);
        const out = u === 1 ? -value : (value < 0n ? -value : value);
        this.setSimdLane(rd, elemBits, lane, out);
      }
      return;
    }
    if (opcode6 === 0x0b) { // CNT（u=0）/ MVN（u=1）
      const values = [];
      for (let lane = 0; lane < lanes; lane += 1) {
        const value = this.getSimdLane(rn, 8, lane);
        if (u === 1) {
          values.push(value ^ 0xffn);
        } else {
          let x = value; let count = 0;
          while (x !== 0n) { count += Number(x & 1n); x >>= 1n; }
          values.push(BigInt(count));
        }
      }
      for (let lane = 0; lane < lanes; lane += 1) this.setSimdLane(rd, 8, lane, values[lane]);
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x01 || opcode6 === 0x03) { // REV64（u=0,0x01）/ REV32（u=1,0x01）/ REV16（0x03）
      const groupBits = opcode6 === 0x03 ? 16 : (u === 1 ? 32 : 64);
      const groupLanes = Math.max(1, groupBits / elemBits);
      const values = new Array(lanes);
      for (let base = 0; base < lanes; base += groupLanes) {
        for (let i = 0; i < groupLanes && base + i < lanes; i += 1) {
          const from = base + Math.min(groupLanes, lanes - base) - 1 - i;
          values[base + i] = this.getSimdLane(rn, elemBits, from);
        }
      }
      for (let lane = 0; lane < lanes; lane += 1) this.setSimdLane(rd, elemBits, lane, values[lane]);
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode6 === 0x15 || opcode6 === 0x35) { // SMAXV/UMAXV、SMINV/UMINV
      let best = null;
      for (let lane = 0; lane < lanes; lane += 1) {
        const raw = this.getSimdLane(rn, elemBits, lane);
        const value = u === 0 ? BigInt.asIntN(elemBits, raw) : raw;
        if (best === null) { best = value; continue; }
        const wantMax = (opcode6 === 0x15) === (u === 0);
        best = wantMax ? (value > best ? value : best) : (value < best ? value : best);
      }
      this.setSimdLane(rd, elemBits, 0, BigInt.asUintN(elemBits, best ?? 0n));
      this.zeroSimdUpper(rd, elemBits);
      return;
    }
    throw new Error(`未实现的 AArch64 向量两寄存器杂项指令 0x${(instr >>> 0).toString(16)}`);
  }

  /** 拷贝：DUP（通用/元素）、INS（元素）、UMOV、SMOV。 */
  simdCopy(instr, ctx) {
    const { q, u, elemBits, lanes, rn, rd, rm, opcode } = ctx;
    const imm5 = (instr >>> 16) & 0x1f;
    if (u === 1 && (opcode === 0x10 || opcode === 0x11)) {
      // SQRDMLAH / SQRDMLSH：有符号饱和舍入加倍乘加/乘减高位。
      const min = -(1n << BigInt(elemBits - 1));
      const max = (1n << BigInt(elemBits - 1)) - 1n;
      const subtract = opcode === 0x11;
      for (let lane = 0; lane < lanes; lane += 1) {
        const a = BigInt.asIntN(elemBits, this.getSimdLane(rn, elemBits, lane));
        const b = BigInt.asIntN(elemBits, this.getSimdLane(rm, elemBits, lane));
        const acc = BigInt.asIntN(elemBits, this.getSimdLane(rd, elemBits, lane));
        let accum = acc << BigInt(elemBits);
        accum = subtract ? accum - 2n * a * b : accum + 2n * a * b;
        let value = ((accum >> BigInt(elemBits - 1)) + 1n) >> 1n;
        if (value < min) value = min; else if (value > max) value = max;
        this.setSimdLane(rd, elemBits, lane, value);
      }
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    if (opcode === 0x00 || opcode === 0x01) { // DUP（元素）/ DUP（通用）
      const sizeCode = imm5 & -imm5;
      const shift = Math.log2(sizeCode) + 1;
      const index = imm5 >>> shift;
      const bytes = sizeCode;
      const count = (q === 1 ? 16 : 8) / bytes;
      if (opcode === 0x01) {
        // 通用寄存器复制：imm5 只用低位表示元素宽度，源在 bits9..5。
        const source = this.readReg(rn);
        const masked = BigInt.asUintN(bytes * 8, source);
        for (let lane = 0; lane < count; lane += 1) {
          this.setSimdLane(rd, bytes * 8, lane, masked);
        }
        return;
      }
      const value = this.getSimdLane(rn, bytes * 8, index & (count - 1));
      for (let lane = 0; lane < count; lane += 1) {
        this.setSimdLane(rd, bytes * 8, lane, value);
      }
      return;
    }
    if (opcode === 0x03) { // INS（元素）
      const sizeCode = imm5 & -imm5;
      const shift = Math.log2(sizeCode) + 1;
      const index = imm5 >>> shift;
      const bytes = sizeCode;
      const value = this.readReg(rn);
      this.setSimdLane(rd, bytes * 8, index, BigInt.asUintN(bytes * 8, value));
      return;
    }
    if (opcode === 0x07 || opcode === 0x05) { // UMOV / SMOV
      const sizeCode = imm5 & -imm5;
      const shift = Math.log2(sizeCode) + 1;
      const index = imm5 >>> shift;
      const bytes = sizeCode;
      // UMOV / SMOV 的源向量寄存器编码在 bits9..5（Rn），bits20..16 是 imm5 索引字段。
      const raw = this.getSimdLane(rn, bytes * 8, index);
      const wide = (instr >>> 30) & 1;
      if (opcode === 0x05) {
        // SMOV：按目标位宽符号扩展。
        const value = wide
          ? BigInt.asIntN(64, raw)
          : BigInt.asIntN(32, raw);
        this.writeReg(rd, wide ? value : (value & 0xffffffffn));
        return;
      }
      this.writeReg(rd, wide ? raw : (raw & 0xffffffffn));
      return;
    }
    void elemBits;
    void lanes;
    throw new Error(`未实现的 AArch64 向量拷贝指令 0x${(instr >>> 0).toString(16)}`);
  }

  /** 三不同源：UZP1/UZP2、ZIP1/ZIP2、TRN1/TRN2。 */
  simdThreeDifferent(instr, ctx) {
    const { q, u, elemBits, lanes, rn, rd, rm, opcode } = ctx;
    if (u === 1 && opcode === 0x05) { // EXT：从 Vn:Vm 拼接的字节流抽取 8/16 字节
      const imm4 = (instr >>> 11) & 0xf;
      const n = q ? 16 : 8;
      const total = n * 2;
      const bytes = [];
      for (let i = 0; i < total; i += 1) {
        const src = i < n ? rn : rm;
        bytes.push(this.getSimdLane(src, 8, i % n));
      }
      const out = [];
      for (let i = 0; i < n; i += 1) out.push(bytes[(imm4 + i) % total]);
      for (let i = 0; i < n; i += 1) this.setSimdLane(rd, 8, i, out[i]);
      if (!q) this.zeroSimdUpper(rd, 64);
      return;
    }
    const half = lanes / 2;
    const srcA = [];
    const srcB = [];
    for (let lane = 0; lane < lanes; lane += 1) {
      srcA.push(this.getSimdLane(rn, elemBits, lane));
      srcB.push(this.getSimdLane(rm, elemBits, lane));
    }
    const result = [];
    if (opcode === 0x03 || opcode === 0x0b) { // UZP1 / UZP2
      // 解交织：A 的偶（或奇）lane 序列在前，B 的同奇偶 lane 序列在后。
      // 实测（qemu-aarch64-static）：UZP1 = [a0,a2,…,b0,b2,…]，UZP2 = [a1,a3,…,b1,b3,…]。
      const pick = opcode === 0x03 ? 0 : 1;
      for (let i = 0; i < half; i += 1) {
        result.push(srcA[2 * i + pick]);
      }
      for (let i = 0; i < half; i += 1) {
        result.push(srcB[2 * i + pick]);
      }
    } else if (opcode === 0x07 || opcode === 0x0f) { // ZIP1 / ZIP2
      // 交织：下半（或上半）lane 两两相邻。
      // 实测：ZIP1 = [a0,b0,a1,b1,…]，ZIP2 = [a2,b2,a3,b3,…]。
      const offset = opcode === 0x07 ? 0 : half;
      for (let i = 0; i < half; i += 1) {
        result.push(srcA[offset + i], srcB[offset + i]);
      }
    } else if (opcode === 0x05 || opcode === 0x0d) { // TRN1 / TRN2
      // 转置：同奇偶 lane 交错排列。
      // 实测：TRN1 = [a0,b0,a2,b2,…]，TRN2 = [a1,b1,a3,b3,…]。
      const pick = opcode === 0x05 ? 0 : 1;
      for (let i = 0; i < half; i += 1) {
        result.push(srcA[2 * i + pick], srcB[2 * i + pick]);
      }
    } else {
      throw new Error(`未实现的 AArch64 向量三不同源指令 0x${(instr >>> 0).toString(16)}`);
    }
    for (let lane = 0; lane < lanes; lane += 1) {
      this.setSimdLane(rd, elemBits, lane, result[lane]);
    }
  }

  /** 读向量的第 lane 个浮点元素。 */
  simdFloatLane(reg, elemBits, lane) {
    if (elemBits === 64) return this.vf64[reg * 2 + lane];
    return this.vf32[reg * 4 + lane];
  }

  /** 写向量的第 lane 个浮点元素。 */
  simdSetFloatLane(reg, elemBits, lane, value) {
    if (elemBits === 64) {
      this.vf64[reg * 2 + lane] = value;
      return;
    }
    this.vf32[reg * 4 + lane] = value;
  }

  getSimdLane(reg, bits, lane) {
    const byteOffset = (reg * 16) + (lane * bits / 8);
    if (bits === 8) return BigInt(this.vu8[byteOffset]);
    if (bits === 16) return BigInt(this.vu16[byteOffset >> 1]);
    if (bits === 32) return BigInt(this.vu32[byteOffset >> 2]);
    return this.vu64Of(reg, lane);
  }

  setSimdLane(reg, bits, lane, value) {
    const byteOffset = (reg * 16) + (lane * bits / 8);
    const v = BigInt.asUintN(bits, value);
    if (bits === 8) this.vu8[byteOffset] = Number(v & 0xffn);
    else if (bits === 16) this.vu16[byteOffset >> 1] = Number(v & 0xffffn);
    else if (bits === 32) this.vu32[byteOffset >> 2] = Number(v & 0xffffffffn);
    else this.setSimdU64(reg, lane, v);
  }
}

/** 浮点立即数（8 位）解码。 */
/**
 * 解码 A64 浮点立即数（8 位）。
 *
 * 位域：bit7 符号、bits6..4 指数、bits3..0 尾数（形如 1.fraction，4 位）。
 *
 * 指数编码是"旋转"的：bits6..4 ≥ 4 时指数为 e-7，否则为 e+1，
 * 正好覆盖 -3..+4 这 8 个连续指数（由 clang 汇编 + 反汇编实测得到）。
 */
export function decodeFpImmediate(imm8, type) {
  const sign = (imm8 >> 7) & 1;
  const exponent = (imm8 >> 4) & 7;
  const mantissa = imm8 & 0xf;
  const power = exponent >= 4 ? exponent - 7 : exponent + 1;
  let value = (1 + mantissa / 16) * Math.pow(2, power);
  if (sign) value = -value;
  void type;
  return value;
}
