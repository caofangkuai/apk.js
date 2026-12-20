/**
 * ARM32 / Thumb-2 指令解释器（含 VFP 浮点协处理器）。
 *
 * 支持 ARMv7 常见整数指令（Thumb-16、Thumb-32、ARM 32 位）与 VFPv3 单/双精度浮点，
 * 用于运行 Android APK 中的 armeabi / armeabi-v7a 原生动态库。
 */
import { MACHINE } from './elf.js';

export const ARM_RETURN_SENTINEL = 0xfffffff0;

function u32(v) {
  return Number(v) >>> 0;
}

function s32(v) {
  return Number(v) | 0;
}

function signExtend(value, bits) {
  const mask = 1 << (bits - 1);
  const v = value & ((1 << bits) - 1);
  return (v ^ mask) - mask;
}

export function thumbExpandImm(imm12) {
  const imm8 = imm12 & 0xff;
  if ((imm12 & 0xc00) === 0) {
    switch ((imm12 >> 8) & 3) {
      case 0:
        return imm8;
      case 1:
        return ((imm8 << 16) | imm8) >>> 0;
      case 2:
        return ((imm8 << 24) | (imm8 << 8)) >>> 0;
      default:
        return ((imm8 << 24) | (imm8 << 16) | (imm8 << 8) | imm8) >>> 0;
    }
  }
  const unrotated = 0x80 | (imm12 & 0x7f);
  const rot = (imm12 >> 7) & 0x1f;
  return ((unrotated >>> rot) | (unrotated << (32 - rot))) >>> 0;
}

function thumbExpandImmCarry(imm12, carryIn) {
  const value = thumbExpandImm(imm12);
  if ((imm12 & 0xc00) === 0) return { value, carry: carryIn };
  return { value, carry: (value >>> 31) & 1 };
}

/** VFP 单精度寄存器号：Vd 的 4 位字段 + D 位拼成 s0..s31。 */
function vfpRegSingle(field, extra) {
  return (((field & 0xf) << 1) | (extra & 1)) & 31;
}

/** VFP 双精度寄存器号：Vd 的 4 位字段 + D 位拼成 d0..d31。 */
function vfpRegDouble(field, extra) {
  return ((field & 0xf) | ((extra & 1) << 4)) & 31;
}

/**
 * VFP 二元运算：op 1=mla 2=mls 3=vnmls 4=vnmla 5=mul 6=nmul 7=add 8=sub 9=div。
 *
 * 原来是先拼一个操作名字符串再走 if/else 字符串比较链，VFP 密集的顶点变换里
 * 每条浮点指令都要比较好几次字符串。改成数字码 + switch（V8 编成跳转表）。
 * 语义：VMLA `d+a*b`、VMLS `d-a*b`、VNMLS `a*b-d`、VNMLA `-(d+a*b)`（qemu/unicorn 对拍）。
 */
function vfpBinary(op, a, b, d) {
  switch (op) {
    case 1: return d + a * b;
    case 2: return d - a * b;
    case 3: return a * b - d;
    case 4: return -(d + a * b);
    case 5: return a * b;
    case 6: return -(a * b);
    case 7: return a + b;
    case 8: return a - b;
    case 9: return a / b;
    default: return -(d + a * b);
  }
}

/** 基本块最多收录多少条指令（块太长时单条写 pc 的概率上升，收益也封顶）。 */
const BB_MAX_LEN = 64;

/**
 * 把一条 Thumb-16 半字译成「预解码字段 + 执行」的闭包；不能入块的格式返回 null。
 * 语义与 stepThumb16 的对应分支逐位一致（同一个 addWithCarry / setFlags /
 * immShiftCarry / thumb16Alu），只是把位提取提到了译码期。
 * 不收录：会写 pc 的格式（高寄存器运算、BX/BLX、PC 相对 ADR/LDR literal 以外的
 * 分支、LDM/STM 带 pc）、IT/杂项（0xb）、条件分支（0xd）、以及所有 32 位编码。
 */
function compileThumb16Op(hw, pc) {
  const k = hw >> 12;
  if (k <= 1) {
    const rd = hw & 7;
    if ((hw & 0x1800) !== 0x1800) {
      // 移位立即数
      const rm = (hw >> 3) & 7;
      const type = (hw >> 11) & 3;
      const imm5 = (hw >> 6) & 0x1f;
      return (c) => {
        const v = c.r[rm];
        const r = c.immShiftCarry(v, type, imm5, c.c);
        c.r[rd] = r;
        c.setFlags(r, c._cflag, c.v);
      };
    }
    // ADD/SUB reg/imm3
    const rn = (hw >> 3) & 7;
    const rmOrImm = (hw >> 6) & 7;
    const isImm = ((hw >> 10) & 1) !== 0;
    const isSub = ((hw >> 9) & 1) !== 0;
    return (c) => {
      const a = c.r[rn];
      const b = isImm ? rmOrImm : c.r[rmOrImm];
      const t = isSub ? c.addWithCarry(a, ~b >>> 0, 1) : c.addWithCarry(a, b, 0);
      c.r[rd] = t.result;
      c.setFlags(t.result, t.carry, t.overflow);
    };
  }
  if (k <= 3) {
    // MOV/CMP/ADD/SUB imm8
    const kind = (hw >> 11) & 3;
    const rd = (hw >> 8) & 7;
    const imm8 = hw & 0xff;
    if (kind === 0) {
      return (c) => { c.r[rd] = imm8; c.setFlags(imm8, c.c, c.v); };
    }
    if (kind === 1) {
      return (c) => { const t = c.addWithCarry(c.r[rd], ~imm8 >>> 0, 1); c.setFlags(t.result, t.carry, t.overflow); };
    }
    if (kind === 2) {
      return (c) => { const t = c.addWithCarry(c.r[rd], imm8, 0); c.r[rd] = t.result; c.setFlags(t.result, t.carry, t.overflow); };
    }
    return (c) => { const t = c.addWithCarry(c.r[rd], ~imm8 >>> 0, 1); c.r[rd] = t.result; c.setFlags(t.result, t.carry, t.overflow); };
  }
  if (k === 4) {
    const sub = (hw >> 10) & 3;
    if (sub === 0) {
      // ALU（thumb16Alu 里 op 2~4/7 读 _cflag，op 8~11 不写寄存器，都安全）
      const op = (hw >> 6) & 0xf;
      const rd = hw & 7;
      const rm = (hw >> 3) & 7;
      return (c) => c.thumb16Alu(op, rd, rm);
    }
    // sub 1 = 高寄存器运算/BX（会写 pc），sub 2/3 = LDR literal（pc 相对但目标不写 pc）
    if (sub >= 2) {
      const rt = (hw >> 8) & 7;
      const litAddr = ((((pc + 4) & ~3) + (hw & 0xff) * 4)) >>> 0;
      return (c) => { c.r[rt] = c.readU32(litAddr); };
    }
    return null;
  }
  if (k === 5) return null; // 寄存器偏移访存（thumb16LoadStoreReg，含少量 pc 处理）
  if (k === 6 || k === 7) {
    // LDR/STR 字或字节，立即数偏移
    const byte = k === 7;
    const load = ((hw >> 11) & 1) !== 0;
    const imm5 = (hw >> 6) & 0x1f;
    const rn = (hw >> 3) & 7;
    const rt = hw & 7;
    const off = byte ? imm5 : imm5 * 4;
    if (load) {
      return byte
        ? (c) => { c.r[rt] = c.readU8((c.r[rn] + off) >>> 0); }
        : (c) => { c.r[rt] = c.readU32((c.r[rn] + off) >>> 0); };
    }
    return byte
      ? (c) => { c.writeU8((c.r[rn] + off) >>> 0, c.r[rt]); }
      : (c) => { c.writeU32((c.r[rn] + off) >>> 0, c.r[rt]); };
  }
  if (k === 8) {
    // LDRH/STRH 立即数
    const load = ((hw >> 11) & 1) !== 0;
    const imm5 = (hw >> 6) & 0x1f;
    const rn = (hw >> 3) & 7;
    const rt = hw & 7;
    const off = imm5 * 2;
    return load
      ? (c) => { c.r[rt] = c.readU16((c.r[rn] + off) >>> 0); }
      : (c) => { c.writeU16((c.r[rn] + off) >>> 0, c.r[rt]); };
  }
  if (k === 9) {
    // SP 相对 LDR/STR
    const load = ((hw >> 11) & 1) !== 0;
    const rt = (hw >> 8) & 7;
    const off = (hw & 0xff) * 4;
    return load
      ? (c) => { c.r[rt] = c.readU32((c.r[13] + off) >>> 0); }
      : (c) => { c.writeU32((c.r[13] + off) >>> 0, c.r[rt]); };
  }
  if (k === 0xa) {
    // ADR：pc 相对加法，目标寄存器不写 pc（rd 是低寄存器）
    const rd = (hw >> 8) & 7;
    const useSp = ((hw >> 11) & 1) !== 0;
    const off = (hw & 0xff) * 4;
    const pcBase = ((pc + 4) & ~3) >>> 0;
    return useSp
      ? (c) => { c.r[rd] = (c.r[13] + off) >>> 0; }
      : (c) => { c.r[rd] = (pcBase + off) >>> 0; };
  }
  return null;
}

export class ArmCpu {
  constructor(memory, runtime, options = {}) {
    this.memory = memory;
    this.runtime = runtime;
    this.machine = MACHINE.ARM;
    this.r = new Uint32Array(16);
    // VFP 寄存器：以 64 个 32 位字存储 s0..s63，d(n) 对应 s[2n], s[2n+1]。
    // 同一块缓冲再挂 Float32/Float64 视图：小端下 d(n) 正好是 sf64[n]，
    // 浮点运算直接读写视图，省掉每次 DataView 的 setUint32/getFloat64 往返。
    this.s = new Uint32Array(64);
    this.sf32 = new Float32Array(this.s.buffer);
    this.sf64 = new Float64Array(this.s.buffer);
    this.fpscr = 0;
    this.n = 0;
    this.z = 0;
    this.c = 0;
    this.v = 0;
    this.q = false;
    this.thumb = options.thumb !== undefined ? !!options.thumb : true;
    this.pc = 0;
    this.instrPc = 0;
    this.itstate = 0;
    this._skipItAdvance = false;
    this._cflag = 0;
    this.instructionCount = 0;
    // 虚拟时钟的已结算指令数。必须在这里初始化：如果等 advanceClock() 首次
    // 调用时才补这个字段，CPU 对象会换一次隐藏类，step()/stepThumb32 等热函数
    // 上的属性访问内联缓存退化成多态（测出来每条指令多花几纳秒）。
    this._virtualCounted = 0;
    this.maxInstructions = options.maxInstructions || 40_000_000;
    // JNI 返回类型提示：'J' 表示 64 位整数返回（32 位 ABI 下用 r1:r0）。
    this.returnType = options.returnType || null;
    this.halted = false;
    this.returnAddress = options.returnAddress !== undefined ? options.returnAddress : ARM_RETURN_SENTINEL;
    this.threadId = options.threadId || 0;
    this.tls = options.tls || null;
    this.stackLimit = options.stackLimit || 0x7f000000;
    this.pendingException = null;
    this.onSyscall = options.onSyscall || null;
    this.hostDepth = 0;
    this.r[13] = options.sp !== undefined ? options.sp >>> 0 : 0x7ff00000;
    this.r[14] = this.returnAddress;
    this.trace = options.trace || null;
    this.traceLimit = options.traceLimit || 200;
    // 基本块缓存：3D 页实测平均直线块长 10.3 条指令、59% 的指令落在 ≥8 条的块里。
    // 把一段「到分支为止」的 Thumb-16 直线序列在第一次执行时译成闭包数组，
    // 之后整块只做一次 Map 查找 + 一次循环，摊薄逐条的取指/编码分类/switch。
    // 只收录不写 pc、不碰 IT、不调宿主的 16 位格式；Thumb-32/VFP/分支仍逐条解释。
    // 按 codeVersion 失效（写入 ELF 可执行段才递增，elf.js 登记 codeRangeLo/Hi）。
    this._bb = new Map();
    this._bbVersion = -1;
  }

  /**
   * 把从 startPc 开始的直线 Thumb-16 序列译成闭包数组。返回 null 表示第一条
   * 就不能入块（调用方走逐条路径）。每个闭包接收 cpu，不返回值。
   * 块在以下情况终止：遇到 32 位指令、任何会写 pc 的格式、IT 块、未知格式，
   * 或块长达到 BB_MAX_LEN。
   */
  compileBlock(startPc) {
    const ops = [];
    let pc = startPc;
    const mem = this.memory;
    for (let n = 0; n < BB_MAX_LEN; n++) {
      const raw = mem.readU32(pc);
      const hw = raw & 0xffff;
      if ((hw & 0xf800) >= 0xe800) break; // 32 位：不入块
      const op = compileThumb16Op(hw, pc);
      if (op === null) break;
      ops.push(op);
      pc = (pc + 2) >>> 0;
    }
    if (ops.length < 2) return null;
    return { ops, end: pc };
  }

  snapshotRegs() {
    return this.r.slice();
  }

  restoreRegs(snapshot) {
    this.r.set(snapshot);
  }

  // ---- 跨架构统一接口 ----
  // libc 桩与 runtime 都只依赖这几个方法，因此新增架构解释器无需再改桩代码。

  get arch() {
    return 'arm';
  }

  /** 宿主桩把返回值写回 r0（32 位）或 r0/r1（64 位）。 */
  setReturnValue(value) {
    if (typeof value === 'bigint') {
      const u = BigInt.asUintN(64, value);
      this.r[0] = Number(u & 0xffffffffn);
      this.r[1] = Number((u >> 32n) & 0xffffffffn);
    } else if (typeof value === 'number') {
      this.r[0] = value >>> 0;
    } else if (value && typeof value === 'object') {
      if (value.r0 !== undefined) this.r[0] = value.r0 >>> 0;
      if (value.r1 !== undefined) this.r[1] = value.r1 >>> 0;
    }
  }

  /** AAPCS 软浮点：双精度返回值放在 r0/r1 寄存器对里。 */
  setFpReturn(bits, size) {
    const u = BigInt.asUintN(64, typeof bits === 'bigint' ? bits : BigInt(bits));
    if (size === 4) {
      this.r[0] = Number(u & 0xffffffffn);
      return;
    }
    this.r[0] = Number(u & 0xffffffffn);
    this.r[1] = Number((u >> 32n) & 0xffffffffn);
  }

  /** libc 桩读取第 index 个参数：r0..r3 为前 4 个，其余从栈上取。 */
  readArg(index) {
    if (index < 4) return this.r[index] >>> 0;
    return this.readU32((this.r[13] + (index - 4) * 4) >>> 0) >>> 0;
  }

  /** libc 桩读取 64 位参数：AAPCS 软浮点按偶数寄存器对齐传参。 */
  readArgU64(index) {
    const reg = index & ~1;
    if (reg + 1 < 16) {
      return (BigInt(this.r[reg + 1] >>> 0) << 32n) | BigInt(this.r[reg] >>> 0);
    }
    const addr = (this.r[13] + (reg - 4) * 4) >>> 0;
    const lo = this.readU32(addr) >>> 0;
    const hi = this.readU32((addr + 4) >>> 0) >>> 0;
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  /** ARM32 无独立浮点参数寄存器，返回 null 让桩走软浮点兼容路径。 */
  readFpArg() {
    return null;
  }

  /** ARM32 软浮点：单精度参数仍在通用寄存器里。 */
  readFpArgF32() {
    return null;
  }

  /** 取 64 位返回值。 */
  readReturnU64() {
    // ARM32 软浮点 ABI：64 位整数（J）与双精度（D）返回值都占 r1:r0；
    // 只有 Z/B/S/C/I/F 这类 32 位返回才只有 r0 有效。
    // 注意不能只按 'J' 判断，否则 double 返回会丢掉高 32 位变成 0。
    const wide = !this.returnType || this.returnType === 'J' || this.returnType === 'D';
    if (!wide) return BigInt(this.r[0] >>> 0);
    return (BigInt(this.r[1] >>> 0) << 32n) | BigInt(this.r[0] >>> 0);
  }

  /** 取双精度返回值的位模式。 */
  readReturnF64Bits() {
    return this.readReturnU64();
  }

  /** 取单精度返回值的位模式（软浮点 ABI 放在 r0 低 32 位）。 */
  readReturnF32Bits() {
    return this.r[0] >>> 0;
  }

  /** 链接寄存器（lr）里的返回地址。 */
  linkAddress() {
    return this.r[14] >>> 0;
  }

  /** 桩调用返回后跳回调用点。 */
  resumeAfterStub() {
    const lr = this.r[14] >>> 0;
    this.thumb = (lr & 1) !== 0;
    this.pc = (lr & ~1) >>> 0;
  }

  /** fork 时复制寄存器与标志状态到子进程 CPU。 */
  copyStateFrom(other) {
    this.r.set(other.r);
    this.s.set(other.s);
    this.fpscr = other.fpscr;
    this.n = other.n;
    this.z = other.z;
    this.c = other.c;
    this.v = other.v;
    this.q = other.q;
    this.itstate = other.itstate;
    this._skipItAdvance = other._skipItAdvance;
    this._cflag = other._cflag;
    this.instructionCount = other.instructionCount;
    this._virtualCounted = other._virtualCounted;
  }

  /** fork 后子进程从返回点继续，返回值为 0。 */
  applyForkResult() {
    const lr = this.r[14] >>> 0;
    this.r[0] = 0;
    this.pc = (lr & ~1) >>> 0;
    this.thumb = (lr & 1) !== 0;
  }

  readReg(index) {
    const n = index & 0xf;
    if (n === 15) return (this.instrPc + (this.thumb ? 4 : 8)) >>> 0;
    return this.r[n] >>> 0;
  }

  writeReg(index, value) {
    const n = index & 0xf;
    const v = u32(value);
    if (n === 15) {
      this.branchDirect(v);
      return;
    }
    this.r[n] = v;
  }

  setPC(value) {
    this.pc = u32(value);
  }

  setFlagNZ(value) {
    this.n = (value >>> 31) & 1;
    this.z = (value & 0xffffffff) === 0 ? 1 : 0;
  }

  setFlags(result, carry, overflow) {
    this.setFlagNZ(result);
    this.c = carry ? 1 : 0;
    this.v = overflow ? 1 : 0;
  }

  addWithCarry(a, b, carryIn) {
    const x = a >>> 0;
    const y = b >>> 0;
    const sum = x + y + (carryIn ? 1 : 0);
    const result = sum >>> 0;
    const carry = sum > 0xffffffff ? 1 : 0;
    const overflow = ((((x ^ result) & (y ^ result)) >>> 31) & 1) !== 0 ? 1 : 0;
    return { result, carry, overflow };
  }

  // 通用逻辑运算加标志
  aluOp(op, a, b, carryIn, setFlags) {
    let result = 0;
    let carry = carryIn ? 1 : 0;
    let overflow = this.v;
    switch (op) {
      case 0: // AND
        result = (a & b) >>> 0;
        break;
      case 1: // BIC
        result = (a & ~b) >>> 0;
        break;
      case 2: // ORR
        result = (a | b) >>> 0;
        break;
      case 3: // ORN
        result = (a | ~b) >>> 0;
        break;
      case 4: // EOR
        result = (a ^ b) >>> 0;
        break;
      case 8: { // ADD
        const r = this.addWithCarry(a, b, 0);
        result = r.result;
        carry = r.carry;
        overflow = r.overflow;
        break;
      }
      case 10: { // ADC
        const r = this.addWithCarry(a, b, carryIn ? 1 : 0);
        result = r.result;
        carry = r.carry;
        overflow = r.overflow;
        break;
      }
      case 11: { // SBC
        const r = this.addWithCarry(a, ~b >>> 0, carryIn ? 1 : 0);
        result = r.result;
        carry = r.carry;
        overflow = r.overflow;
        break;
      }
      case 13: { // SUB
        const r = this.addWithCarry(a, ~b >>> 0, 1);
        result = r.result;
        carry = r.carry;
        overflow = r.overflow;
        break;
      }
      case 14: { // RSB
        const r = this.addWithCarry(~a >>> 0, b, 1);
        result = r.result;
        carry = r.carry;
        overflow = r.overflow;
        break;
      }
      case 12: // ORR? (ARM opcode 12 = ORR) handled above; 12 is also nothing else
        result = (a | b) >>> 0;
        break;
      default:
        result = (a | b) >>> 0;
        break;
    }
    if (setFlags) this.setFlags(result, carry, overflow);
    return result;
  }

  /**
   * 移位核心：type 0=LSL,1=LSR,2=ASR,3=ROR。
   * 结果写入 this._cflag（标志位语义）；返回移位后的 32 位值。
   */
  shiftValue(value, type, amount, carryIn) {
    const v = value >>> 0;
    const amt = amount & 0xff;
    let result = v;
    let carry = carryIn ? 1 : 0;
    switch (type & 3) {
      case 0: // LSL
        if (amt === 0) {
          result = v;
        } else if (amt < 32) {
          result = (v << amt) >>> 0;
          carry = (v >>> (32 - amt)) & 1;
        } else if (amt === 32) {
          result = 0;
          carry = v & 1;
        } else {
          result = 0;
          carry = 0;
        }
        break;
      case 1: // LSR
        if (amt === 0) {
          result = v;
        } else if (amt < 32) {
          result = v >>> amt;
          carry = (v >>> (amt - 1)) & 1;
        } else if (amt === 32) {
          result = 0;
          carry = (v >>> 31) & 1;
        } else {
          result = 0;
          carry = 0;
        }
        break;
      case 2: // ASR
        if (amt === 0) {
          result = v;
        } else if (amt < 32) {
          const sv = v | 0;
          result = (sv >> amt) >>> 0;
          carry = (sv >> (amt - 1)) & 1;
        } else {
          const sign = (v >>> 31) & 1;
          result = sign ? 0xffffffff : 0;
          carry = sign;
        }
        break;
      case 3: {
        // ROR
        const a = amt & 31;
        if (amt === 0) {
          result = v;
        } else if (a === 0) {
          result = v;
          carry = (v >>> 31) & 1;
        } else {
          result = ((v >>> a) | (v << (32 - a))) >>> 0;
          carry = (result >>> 31) & 1;
        }
        break;
      }
      default:
        break;
    }
    this._cflag = carry;
    return result;
  }

  rrx(value, carryIn) {
    const v = value >>> 0;
    const result = ((carryIn ? 0x80000000 : 0) | (v >>> 1)) >>> 0;
    this._cflag = v & 1;
    return result;
  }

  immShiftCarry(value, type, imm5, carryIn) {
    // imm5 为 0 时的特殊语义
    if (type === 1 || type === 2) {
      const amt = imm5 === 0 ? 32 : imm5;
      return this.shiftValue(value, type, amt, carryIn);
    }
    if (type === 3 && imm5 === 0) return this.rrx(value, carryIn);
    return this.shiftValue(value, type, imm5, carryIn);
  }

  condTrue(cond) {
    const c = cond & 0xf;
    let result;
    switch (c >> 1) {
      case 0: result = this.z === 1; break; // EQ/NE
      case 1: result = this.c === 1; break; // CS/CC
      case 2: result = this.n === 1; break; // MI/PL
      case 3: result = this.v === 1; break; // VS/VC
      case 4: result = this.c === 1 && this.z === 0; break; // HI/LS
      case 5: result = this.n === this.v; break; // GE/LT
      case 6: result = this.z === 0 && this.n === this.v; break; // GT/LE
      default: return true;
    }
    if (c & 1) result = !result;
    return result;
  }

  advanceIt() {
    if (this._skipItAdvance) {
      this._skipItAdvance = false;
      return;
    }
    if (!this.itstate) return;
    this.itstate = ((this.itstate & 0xe0) | ((this.itstate << 1) & 0x1f)) & 0xff;
    if ((this.itstate & 0xf) === 0) this.itstate = 0;
  }

  armExpandImm(imm12, carryIn) {
    const imm8 = imm12 & 0xff;
    const rot = ((imm12 >> 8) & 0xf) * 2;
    if (rot === 0) {
      this._cflag = carryIn ? 1 : 0;
      return imm8;
    }
    const value = ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
    this._cflag = (value >>> 31) & 1;
    return value;
  }

  // ----- 内存原语 -----
  readU8(addr) { return this.memory.readU8(addr); }
  readU16(addr) { return this.memory.readU16(addr); }
  readU32(addr) { return this.memory.readU32(addr); }
  writeU8(addr, v) { this.memory.writeU8(addr, v); }
  writeU16(addr, v) { this.memory.writeU16(addr, v); }
  writeU32(addr, v) { this.memory.writeU32(addr, v); }

  readSigned(addr, size) {
    switch (size) {
      case 1: return this.readU8(addr);
      case 2: return this.readU16(addr);
      default: return this.readU32(addr);
    }
  }

  writeSized(addr, value, size) {
    switch (size) {
      case 1: this.writeU8(addr, value); break;
      case 2: this.writeU16(addr, value); break;
      default: this.writeU32(addr, value); break;
    }
  }

  readSignedSized(addr, size, signed) {
    if (!signed) return this.readSigned(addr, size);
    if (size === 1) return (this.readU8(addr) << 24) >> 24;
    if (size === 2) return (this.readU16(addr) << 16) >> 16;
    return this.readU32(addr) | 0;
  }

  // ----- VFP 寄存器访问 -----
  getSReg(index) {
    return this.s[index & 63] >>> 0;
  }

  setSReg(index, bits) {
    this.s[index & 63] = bits >>> 0;
  }

  sToFloat(index) {
    return this.sf32[index & 63];
  }

  setSFromFloat(index, value) {
    this.sf32[index & 63] = value;
  }

  dToDouble(index) {
    return this.sf64[index & 31];
  }

  setDFromDouble(index, value) {
    this.sf64[index & 31] = value;
  }

  updateVfpFlags(value) {
    // 把 JavaScript 比较结果写入 FPSCR。libScore 主要用 vcmp/vcmpe 后 vmrs 判分，
    // FPSCR 位布局：N=31, Z=30, C=29, V=28。
    if (Number.isNaN(value)) {
      this.fpscr = 0x30000000; // C=1,V=1 -> unordered
    } else if (value === 0) {
      this.fpscr = 0x60000000; // Z=1,C=1
    } else if (value < 0) {
      this.fpscr = 0x80000000; // N=1
    } else {
      this.fpscr = 0x20000000; // C=1
    }
    this.q = false;
  }

  // ----- 分支与宿主 stub -----
  branchTo(target, modeFromBit) {
    let t = target >>> 0;
    if (modeFromBit) {
      this.thumb = (t & 1) !== 0;
    }
    const even = (t & ~1) >>> 0;
    if (this.runtime && this.runtime.isStub && this.runtime.isStub(even)) {
      this.callHostStub(even);
      const lr = this.r[14] >>> 0;
      this.thumb = (lr & 1) !== 0;
      this.pc = (lr & ~1) >>> 0;
      return;
    }
    this.pc = even;
  }

  branchDirect(target) {
    const t = target >>> 0;
    const even = (t & ~1) >>> 0;
    if (this.runtime && this.runtime.isStub && this.runtime.isStub(even)) {
      this.callHostStub(even);
      const lr = this.r[14] >>> 0;
      this.thumb = (lr & 1) !== 0;
      this.pc = (lr & ~1) >>> 0;
      return;
    }
    this.pc = even;
  }

  callHostStub(addr) {
    this.runtime.lastPc = this.instrPc;
    this.runtime.lastLr = this.r[14];
    this.hostDepth++;
    try {
      this.runtime.invokeStub(addr, this);
    } catch (error) {
      if (error && error.isProcessYield && !error.stubAddr) error.stubAddr = addr >>> 0;
      throw error;
    } finally {
      this.hostDepth--;
    }
  }

  run() {
    this.halted = false;
    let steps = 0;
    const returnAddress = this.returnAddress;
    // 取指与分派原来在 step() 里，run() 是它唯一的调用方：并进循环体后每条
    // 指令少一次函数调用，不随指令变化的 returnAddress/trace 也提到循环外。
    const trace = this.trace;
    for (;;) {
      const pc = this.pc >>> 0;
      if (pc === returnAddress) break;
      this.instrPc = pc;
      this.instructionCount++;
      if (trace !== null) this.pushTrace(pc);
      if (this.thumb) {
        // 一次 32 位读同时拿到 hw1（低半字）与 hw2（高半字）：16 位指令只用低半字，
        // 32 位指令直接用高半字，省掉原来「先 readU16 再 readU32」的重复查页。
        const raw = this.readU32(pc);
        const hw = raw & 0xffff;
        const is32 = (hw & 0xf800) >= 0xe800;
        const nextPc = (pc + (is32 ? 4 : 2)) >>> 0;
        if (this.itstate !== 0 && !this.condTrue(this.itstate >> 4)) {
          this.pc = nextPc;
          this.advanceIt();
        } else {
          this.pc = nextPc;
          if (is32) {
            // word 按 ARM 侧习惯把 hw1 放在高半字。
            const hw2 = raw >>> 16;
            const word = ((hw << 16) | hw2) >>> 0;
            // VFP/协处理器（0xec00~0xefff）在浮点密集代码里占比最高，
            // 直接在这里分派，省掉一次 stepThumb32 调用与它前面的位测试。
            if ((hw & 0xec00) === 0xec00) this.execVfpWord(word, pc);
            else this.stepThumb32(hw, hw2, word, pc, nextPc);
          } else if (this.itstate === 0 && trace === null && this.execBlock(pc)) {
            // 基本块命中：整段直线 Thumb-16 已在一个闭包循环里执行完，
            // pc 已指向块尾的下一条；instructionCount 由 execBlock 补齐。
          } else {
            this.stepThumb16(hw, pc, nextPc);
          }
          // IT 块之外（绝大多数指令）不需要每次调 advanceIt。
          if (this.itstate !== 0 || this._skipItAdvance) this.advanceIt();
        }
      } else if ((pc & 3) !== 0) {
        // ARM 指令要求 4 字节对齐，容错向下对齐
        this.pc = pc & ~3;
      } else {
        const word = this.readU32(pc);
        const nextPc = (pc + 4) >>> 0;
        this.pc = nextPc;
        this.stepArm(word, pc, nextPc);
      }
      steps++;
      // 每条指令都读一次 instructionCount/maxInstructions 意义不大，
      // 每 1024 条查一次足够拦住死循环，也让热循环少两次属性访问。
      if ((steps & 0x3ff) === 0 && this.instructionCount > this.maxInstructions) {
        throw new Error(`原生代码执行指令数超限(${this.maxInstructions})，pc=0x${this.instrPc.toString(16)}`);
      }
    }
    this.halted = true;
    return this.r[0] >>> 0;
  }

  /**
   * 按 pc 执行一个已编译的基本块。返回 true 表示整块已执行；false 表示
   * 这个 pc 没有可用的块（调用方走逐条路径）。
   */
  execBlock(pc) {
    const bb = this._bb;
    const ver = this.memory.codeVersion;
    if (ver !== this._bbVersion) {
      bb.clear();
      this._bbVersion = ver;
    }
    let blk = bb.get(pc);
    if (blk === undefined) {
      const compiled = this.compileBlock(pc);
      // 没有块也记下来（null），避免每个 pc 都重译一次。
      blk = compiled === null ? null : compiled;
      bb.set(pc, blk);
    }
    if (blk === null) return false;
    const ops = blk.ops;
    const n = ops.length;
    for (let i = 0; i < n; i++) ops[i](this);
    // run() 已经为块的第一条指令计过数，这里只补剩下的 n-1 条。
    this.instructionCount += n - 1;
    this.pc = blk.end;
    return true;
  }

  /** trace 打开时记录一条指令快照（trace 关闭时不进这个分支）。 */
  pushTrace(pc) {
    this.trace.push({ pc, value: this.thumb ? this.readU16(pc) : this.readU32(pc), thumb: this.thumb, lr: this.r[14] >>> 0, sp: this.r[13] >>> 0, r4: this.r[4] >>> 0, z: this.z, it: this.itstate, regs: [0,1,2,3,4,12,13].map((i)=>this.r[i]>>>0) });
    if (this.trace.length > (this.traceLimit || 200)) this.trace.shift();
  }

  // Thumb-16 指令译码执行
  // 按 bit15:12 分组的 switch 分派：原来的 if 链最坏要走 14 次位测试才命中
  // （条件分支、LDM 这些常用格式都在末尾），switch 在 V8 里是跳转表，一次索引
  // 就能落到对应格式；组内再按编码细节二分。
  stepThumb16(hw, pc, nextPc) {
    switch (hw >> 12) {
      case 0x0:
      case 0x1:
        // Format 1/2: 移位立即数 / ADD·SUB 寄存器或 imm3
        if ((hw & 0x1800) !== 0x1800) {
          // LSL/LSR/ASR immediate
          const type = (hw >> 11) & 3;
          const imm5 = (hw >> 6) & 0x1f;
          const rm = (hw >> 3) & 7;
          const rd = hw & 7;
          const value = this.readReg(rm);
          const result = this.immShiftCarry(value, type, imm5, this.c);
          this.writeReg(rd, result);
          this.setFlags(result, this._cflag, this.v);
          return;
        }
        // ADD/SUB register or imm3
        const isImm = ((hw >> 10) & 1) !== 0;
        const isSub = ((hw >> 9) & 1) !== 0;
        const rmOrImm = (hw >> 6) & 7;
        const rn = (hw >> 3) & 7;
        const rd = hw & 7;
        const a = this.readReg(rn);
        const b = isImm ? rmOrImm : this.readReg(rmOrImm);
        const r = isSub ? this.addWithCarry(a, ~b >>> 0, 1) : this.addWithCarry(a, b, 0);
        this.writeReg(rd, r.result);
        this.setFlags(r.result, r.carry, r.overflow);
        return;

      case 0x2:
      case 0x3: {
        // Format 3: 001 op rd imm8（MOV/CMP/ADD/SUB 立即数）
        const op = (hw >> 11) & 3;
        const rd = (hw >> 8) & 7;
        const imm8 = hw & 0xff;
        if (op === 0) {
          this.r[rd] = imm8;
          this.setFlags(imm8, this.c, this.v);
        } else if (op === 1) {
          const r = this.addWithCarry(this.r[rd], ~imm8 >>> 0, 1);
          this.setFlags(r.result, r.carry, r.overflow);
        } else if (op === 2) {
          const r = this.addWithCarry(this.r[rd], imm8, 0);
          this.r[rd] = r.result;
          this.setFlags(r.result, r.carry, r.overflow);
        } else {
          const r = this.addWithCarry(this.r[rd], ~imm8 >>> 0, 1);
          this.r[rd] = r.result;
          this.setFlags(r.result, r.carry, r.overflow);
        }
        return;
      }

      case 0x4:
        // bit11:10 区分 0100 00(ALU) / 0100 01(高寄存器) / 0100 1x(LDR 字面量)
        switch ((hw >> 10) & 3) {
          case 0:
            // Format 4: 010000 data processing
            this.thumb16Alu((hw >> 6) & 0xf, hw & 7, (hw >> 3) & 7);
            return;
          case 1:
            // Format 5: 010001 high register ops / BX / BLX
            this.thumb16HighReg(hw, nextPc);
            return;
          default:
            // Format 6: 01001 LDR literal
            this.writeReg((hw >> 8) & 7, this.readU32(((((pc + 4) & ~3) + (hw & 0xff) * 4)) >>> 0));
            return;
        }

      case 0x5:
        this.thumb16LoadStoreReg(hw);
        return;

      case 0x6:
      case 0x7: {
        // Format 9: 011 load/store word/byte immediate offset
        const byte = ((hw >> 12) & 1) !== 0;
        const load = ((hw >> 11) & 1) !== 0;
        const imm5 = (hw >> 6) & 0x1f;
        const baseReg = (hw >> 3) & 7;
        const rt = hw & 7;
        const offset = byte ? imm5 : imm5 * 4;
        const addr = (this.readReg(baseReg) + offset) >>> 0;
        if (load) {
          this.writeReg(rt, byte ? this.readU8(addr) : this.readU32(addr));
        } else if (byte) {
          this.writeU8(addr, this.readReg(rt));
        } else {
          this.writeU32(addr, this.readReg(rt));
        }
        return;
      }

      case 0x8: {
        // Format 10: 1000 load/store halfword imm
        const load = ((hw >> 11) & 1) !== 0;
        const imm5 = (hw >> 6) & 0x1f;
        const baseReg = (hw >> 3) & 7;
        const rt = hw & 7;
        const addr = (this.readReg(baseReg) + imm5 * 2) >>> 0;
        if (load) this.writeReg(rt, this.readU16(addr));
        else this.writeU16(addr, this.readReg(rt));
        return;
      }

      case 0x9: {
        // Format 11: 1001 SP-relative
        const load = ((hw >> 11) & 1) !== 0;
        const rt = (hw >> 8) & 7;
        const addr = (this.readReg(13) + (hw & 0xff) * 4) >>> 0;
        if (load) this.writeReg(rt, this.readU32(addr));
        else this.writeU32(addr, this.readReg(rt));
        return;
      }

      case 0xa: {
        // Format 12: 1010 load address
        const useSp = ((hw >> 11) & 1) !== 0;
        const rd = (hw >> 8) & 7;
        const base = useSp ? this.readReg(13) : ((pc + 4) & ~3) >>> 0;
        this.writeReg(rd, (base + (hw & 0xff) * 4) >>> 0);
        return;
      }

      case 0xb:
        // Format 13: 1011 misc
        this.thumb16Misc(hw, pc, nextPc);
        return;

      case 0xc: {
        // Format 14: 1100 LDM/STM
        const load = ((hw >> 11) & 1) !== 0;
        const baseReg = (hw >> 8) & 7;
        const reglist = hw & 0xff;
        let addr = this.readReg(baseReg) >>> 0;
        let count = 0;
        for (let i = 0; i < 8; i += 1) {
          if (!(reglist & (1 << i))) continue;
          count++;
          if (load) this.writeReg(i, this.readU32(addr));
          else this.writeU32(addr, this.readReg(i));
          addr = (addr + 4) >>> 0;
        }
        if (!load || !(reglist & (1 << baseReg))) this.writeReg(baseReg, (this.readReg(baseReg) + count * 4) >>> 0);
        return;
      }

      case 0xd: {
        // Format 15: 1101 conditional branch / SVC
        const cond = (hw >> 8) & 0xf;
        if (cond === 0xf) {
          this.doSvc(hw & 0xff);
          return;
        }
        if (cond === 0xe) {
          this.throwFault(`未定义 Thumb 指令 0x${hw.toString(16)}`, pc);
        }
        if (!this.itstate && !this.condTrue(cond)) return;
        const offset = signExtend((hw & 0xff) << 1, 9);
        this.branchDirect((pc + 4 + offset) >>> 0);
        return;
      }

      case 0xe:
        // Format 16: 11100 unconditional branch
        if ((hw & 0xf800) === 0xe000) {
          const offset = signExtend((hw & 0x7ff) << 1, 12);
          this.branchDirect((pc + 4 + offset) >>> 0);
          return;
        }
        // Format 17/undefined（0xe800 起是 Thumb-32，不会走到这里）
        this.throwFault(`未知 Thumb-16 指令 0x${hw.toString(16)} @0x${pc.toString(16)}`, pc);
        return;

      default:
        this.throwFault(`未知 Thumb-16 指令 0x${hw.toString(16)} @0x${pc.toString(16)}`, pc);
    }
  }

  /** Format 5：高寄存器运算 / BX / BLX（0x44xx~0x47xx）。 */
  thumb16HighReg(hw, nextPc) {
    const op = (hw >> 8) & 3;
    const h1 = (hw >> 7) & 1;
    const h2 = (hw >> 6) & 1;
    const rm = ((hw >> 3) & 7) | (h2 << 3);
    const rd = (hw & 7) | (h1 << 3);
    if (op === 0) {
      const result = (this.readReg(rd) + this.readReg(rm)) >>> 0;
      if (rd === 15) this.branchDirect(result);
      else this.writeReg(rd, result);
      return;
    }
    if (op === 1) {
      const r = this.addWithCarry(this.readReg(rd), ~this.readReg(rm) >>> 0, 1);
      this.setFlags(r.result, r.carry, r.overflow);
      return;
    }
    if (op === 2) {
      const value = this.readReg(rm);
      if (rd === 15) this.branchDirect(value);
      else this.writeReg(rd, value);
      return;
    }
    const target = this.readReg(rm);
    if (h1) this.r[14] = (nextPc | 1) >>> 0; // BLX Rm
    this.branchTo(target, true);
  }

  /** Format 7/8：寄存器偏移的 load/store（0x5xxx）。 */
  thumb16LoadStoreReg(hw) {
    const op = (hw >> 9) & 7;
    const rm = (hw >> 6) & 7;
    const rn = (hw >> 3) & 7;
    const rt = hw & 7;
    const addr = (this.readReg(rn) + this.readReg(rm)) >>> 0;
    switch (op) {
      case 0: this.writeU32(addr, this.readReg(rt)); break;
      case 1: this.writeU16(addr, this.readReg(rt)); break;
      case 2: this.writeU8(addr, this.readReg(rt)); break;
      case 3: this.writeReg(rt, this.readSignedSized(addr, 1, true)); break;
      case 4: this.writeReg(rt, this.readU32(addr)); break;
      case 5: this.writeReg(rt, this.readU16(addr)); break;
      case 6: this.writeReg(rt, this.readU8(addr)); break;
      case 7: this.writeReg(rt, this.readSignedSized(addr, 2, true)); break;
      default: break;
    }
  }

  // Format 1/2/3/5/7/8 之外的旧实现已并入 switch，保留此注释避免误解。


  thumb16Alu(op, rd, rm) {
    const a = this.readReg(rd);
    const b = this.readReg(rm);
    switch (op) {
      case 0: { // AND
        const r = (a & b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 1: { // EOR
        const r = (a ^ b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 2: { // LSL reg
        const sh = b & 0xff;
        const r = this.shiftValue(a, 0, sh, this.c);
        this.writeReg(rd, r);
        if (sh !== 0) this.setFlags(r, this._cflag, this.v);
        else this.setFlags(r, this.c, this.v);
        break;
      }
      case 3: { // LSR reg
        const sh = b & 0xff;
        const r = this.shiftValue(a, 1, sh, this.c);
        this.writeReg(rd, r);
        if (sh !== 0) this.setFlags(r, this._cflag, this.v);
        else this.setFlags(r, this.c, this.v);
        break;
      }
      case 4: { // ASR reg
        const sh = b & 0xff;
        const r = this.shiftValue(a, 2, sh, this.c);
        this.writeReg(rd, r);
        if (sh !== 0) this.setFlags(r, this._cflag, this.v);
        else this.setFlags(r, this.c, this.v);
        break;
      }
      case 5: { // ADC
        const r = this.addWithCarry(a, b, this.c ? 1 : 0);
        this.writeReg(rd, r.result);
        this.setFlags(r.result, r.carry, r.overflow);
        break;
      }
      case 6: { // SBC
        const r = this.addWithCarry(a, ~b >>> 0, this.c ? 1 : 0);
        this.writeReg(rd, r.result);
        this.setFlags(r.result, r.carry, r.overflow);
        break;
      }
      case 7: { // ROR reg
        const sh = b & 0xff;
        const r = this.shiftValue(a, 3, sh, this.c);
        this.writeReg(rd, r);
        if (sh !== 0) this.setFlags(r, this._cflag, this.v);
        else this.setFlags(r, this.c, this.v);
        break;
      }
      case 8: { // TST
        const r = (a & b) >>> 0;
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 9: { // RSB #0 (NEG)
        const r = this.addWithCarry(~b >>> 0, 0, 1);
        this.writeReg(rd, r.result);
        this.setFlags(r.result, r.carry, r.overflow);
        break;
      }
      case 10: { // CMP
        const r = this.addWithCarry(a, ~b >>> 0, 1);
        this.setFlags(r.result, r.carry, r.overflow);
        break;
      }
      case 11: { // CMN
        const r = this.addWithCarry(a, b, 0);
        this.setFlags(r.result, r.carry, r.overflow);
        break;
      }
      case 12: { // ORR
        const r = (a | b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 13: { // MUL
        const r = Math.imul(a, b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 14: { // BIC
        const r = (a & ~b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      case 15: { // MVN
        const r = (~b) >>> 0;
        this.writeReg(rd, r);
        this.setFlags(r, this.c, this.v);
        break;
      }
      default:
        break;
    }
  }

  thumb16Misc(hw, pc, nextPc) {
    // 按 bit15:8 分派：IT/NOP 与 PUSH/POP 是编译产物里最常见的杂项，
    // 放在 switch 前两个 case，其余按编码值直接命中。
    switch (hw >> 8) {
      case 0xbf: {
        // IT / hints
        const mask = hw & 0xf;
        if (mask) {
          this.itstate = hw & 0xff;
          this._skipItAdvance = true;
        }
        // mask=0 是 NOP/YIELD/WFE/WFI/SEV，无需动作
        return;
      }

      case 0xb4:
      case 0xb5:
      case 0xbc:
      case 0xbd: {
        // PUSH / POP
        const isPop = ((hw >> 11) & 1) !== 0;
        const pcLr = ((hw >> 8) & 1) !== 0;
        const reglist = hw & 0xff;
        if (isPop) {
          let sp = this.readReg(13) >>> 0;
          for (let i = 0; i < 8; i += 1) {
            if (!(reglist & (1 << i))) continue;
            this.writeReg(i, this.readU32(sp));
            sp = (sp + 4) >>> 0;
          }
          if (pcLr) {
            const value = this.readU32(sp);
            sp = (sp + 4) >>> 0;
            this.writeReg(13, sp);
            this.branchTo(value, true);
          } else {
            this.writeReg(13, sp);
          }
        } else {
          let count = 0;
          for (let i = 0; i < 8; i += 1) if (reglist & (1 << i)) count += 1;
          let sp = (this.readReg(13) - (count + (pcLr ? 1 : 0)) * 4) >>> 0;
          this.writeReg(13, sp);
          for (let i = 0; i < 8; i += 1) {
            if (!(reglist & (1 << i))) continue;
            this.writeU32(sp, this.readReg(i));
            sp = (sp + 4) >>> 0;
          }
          if (pcLr) this.writeU32(sp, this.readReg(14));
        }
        return;
      }

      case 0xb1:
      case 0xb3:
      case 0xb9:
      case 0xbb: {
        // CBZ / CBNZ
        const nonzero = ((hw >> 11) & 1) !== 0;
        const rn = hw & 7;
        const imm = (((hw >> 9) & 1) << 6) | (((hw >> 3) & 0x1f) << 1);
        const value = this.readReg(rn);
        if (nonzero ? value !== 0 : value === 0) this.branchDirect((pc + 4 + imm) >>> 0);
        return;
      }

      case 0xb2: {
        // Sign/zero extend: 1011 0010 op Rm Rd
        const op = (hw >> 6) & 3;
        const rm = (hw >> 3) & 7;
        const rd = hw & 7;
        const v = this.readReg(rm);
        let result;
        if (op === 0) result = (v << 16) >> 16;
        else if (op === 1) result = (v << 24) >> 24;
        else if (op === 2) result = v & 0xffff;
        else result = v & 0xff;
        this.writeReg(rd, result >>> 0);
        return;
      }

      case 0xba: {
        // REV / REV16 / REVSH
        const op = (hw >> 6) & 3;
        const rm = (hw >> 3) & 7;
        const rd = hw & 7;
        const v = this.readReg(rm) >>> 0;
        let result;
        if (op === 0) {
          result = ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff);
        } else if (op === 1) {
          result = (((v & 0xff) << 8) | ((v >>> 8) & 0xff) | ((v & 0xff0000) << 8) | ((v >>> 8) & 0xff0000)) >>> 0;
        } else {
          const low = (((v & 0xff) << 8) | ((v >>> 8) & 0xff));
          result = signExtend(low, 16) >>> 0;
        }
        this.writeReg(rd, result >>> 0);
        return;
      }

      case 0xb0: {
        // SP adjust: 1011 0000
        const sub = ((hw >> 7) & 1) !== 0;
        const imm = (hw & 0x7f) * 4;
        const sp = this.readReg(13);
        this.writeReg(13, (sub ? sp - imm : sp + imm) >>> 0);
        return;
      }

      case 0xb6:
        // CPS / SETEND（不改可见状态）
        if ((hw & 0xffe0) === 0xb660) return;
        break;

      default:
        break;
    }
    this.throwFault(`未知 Thumb-16 杂项指令 0x${hw.toString(16)} @0x${pc.toString(16)}`, pc);
  }

  doSvc(imm) {
    if (this.onSyscall) {
      const result = this.onSyscall(this, imm);
      if (result !== undefined) {
        this.r[0] = result >>> 0;
        if (result && typeof result === 'object') {
          this.r[0] = result.r0 >>> 0;
          if (result.r1 !== undefined) this.r[1] = result.r1 >>> 0;
          if (result.pc !== undefined) this.pc = result.pc >>> 0;
        }
      }
    }
    // 默认直接返回 0
  }

  throwFault(message, pc) {
    const error = new Error(`${message} (pc=0x${(pc >>> 0).toString(16)})`);
    error.nativeFault = true;
    throw error;
  }

  // ===== Thumb-32 =====
  stepThumb32(hw1, hw2, word, pc, nextPc) {
    // 分支、表格跳转、杂项控制 (hw1 11110... 且 hw2 bit15=1)
    if ((hw1 & 0xf800) === 0xf000 && (hw2 & 0x8000) !== 0) {
      // hw1 的 bits9:6 在普通分支里是条件码，取值 111x 时不是分支而是杂项控制
      // （NOP.W/hints、MRS、MSR、DSB/DMB/ISB/CLREX、CPS）。这里必须先按条件码
      // 分流：以前整块都按「条件 B.W T3」处理，NOP.W 的 0xF3AF 8000 会被算成
      // 一条 +0x2f000 的跳转，MRS（0xF3EF 8000）同理，pc 直接飞出代码段。
      if ((hw2 & 0x4000) !== 0) {
        // BL / BLX（hw2 bits15:14=11；bit12=0 是 BLX）
        const isBlx = (hw2 & 0x1000) === 0;
        const S = (hw1 >> 10) & 1;
        const imm10 = hw1 & 0x3ff;
        const J1 = (hw2 >> 13) & 1;
        const J2 = (hw2 >> 11) & 1;
        const imm11 = hw2 & 0x7ff;
        const I1 = (~(J1 ^ S)) & 1;
        const I2 = (~(J2 ^ S)) & 1;
        let off = (S << 24) | (I1 << 23) | (I2 << 22) | (imm10 << 12) | (imm11 << 1);
        if (S) off |= 0xfe000000;
        off |= 0;
        if (isBlx) {
          this.r[14] = (nextPc | 1) >>> 0;
          const target = ((((pc + 4) & ~3) + off) & ~3) >>> 0;
          this.thumb = false;
          this.branchDirect(target);
        } else {
          this.r[14] = (nextPc | 1) >>> 0;
          this.branchDirect((pc + 4 + off) >>> 0);
        }
        return;
      }
      if ((hw2 & 0x1000) === 0) {
        const cond = (hw1 >> 6) & 0xf;
        if (cond < 0xe) {
          // 条件 B.W T3
          if (this.itstate || this.condTrue(cond)) {
            const S = (hw1 >> 10) & 1;
            const imm6 = hw1 & 0x3f;
            const J1 = (hw2 >> 13) & 1;
            const J2 = (hw2 >> 11) & 1;
            const imm11 = hw2 & 0x7ff;
            // 条件 B.W(T3)：J 位直接使用且顺序为 S:J2:J1
            let off = (S << 20) | (J2 << 19) | (J1 << 18) | (imm6 << 12) | (imm11 << 1);
            if (S) off |= 0xffe00000;
            this.branchDirect((pc + 4 + off) >>> 0);
          }
          return;
        }
        // 杂项控制（MRS / MSR / hints / barriers）
        if (hw1 === 0xf3af) {
          // NOP.W / hints（YIELD/WFE/WFI/SEV 在解释器里都是空操作）
          return;
        }
        if (hw1 === 0xf3ef) {
          // MRS Rd, APSR/PRIMASK 等
          const rd = (hw2 >> 8) & 0xf;
          const sysm = hw2 & 0xff;
          let value = 0;
          if (sysm === 0) {
            value = (this.n << 31) | (this.z << 30) | (this.c << 29) | (this.v << 28);
          }
          this.writeReg(rd, value >>> 0);
          return;
        }
        if ((hw1 & 0xfff0) === 0xf380) {
          // MSR：mask 在 hw2 bits11:8，只有 f（APSR_nzcvq）位对应我们建模的标志
          const rn = hw1 & 0xf;
          const value = this.readReg(rn);
          if (((hw2 >>> 8) & 0xf) & 0x8) {
            this.n = (value >>> 31) & 1;
            this.z = (value >>> 30) & 1;
            this.c = (value >>> 29) & 1;
            this.v = (value >>> 28) & 1;
          }
          return;
        }
        if (hw1 === 0xf3bf) {
          // DSB / DMB / ISB / CLREX：解释器没有乱序/多核，屏障与清除独占都无可见效果
          return;
        }
        if ((hw1 & 0xfff0) === 0xf360) {
          // 其他杂项（cps 等）忽略
          return;
        }
        this.throwFault(`未知 Thumb-32 控制指令 0x${word.toString(16)}`, pc);
      }
      // B.W T4 (unconditional)
      const S = (hw1 >> 10) & 1;
      const imm10 = hw1 & 0x3ff;
      const J1 = (hw2 >> 13) & 1;
      const J2 = (hw2 >> 11) & 1;
      const imm11 = hw2 & 0x7ff;
      const I1 = (~(J1 ^ S)) & 1;
      const I2 = (~(J2 ^ S)) & 1;
      let off = (S << 24) | (I1 << 23) | (I2 << 22) | (imm10 << 12) | (imm11 << 1);
      if (S) off |= 0xfe000000;
      off |= 0;
      this.branchDirect((pc + 4 + off) >>> 0);
      return;
    }

    // VFP / coprocessor：word 与 ARM 对应编码一致
    if ((hw1 & 0xec00) === 0xec00) {
      this.execVfpWord(word, pc);
      return;
    }

    // TBB / TBH
    if ((hw1 & 0xfff0) === 0xe8d0) {
      const rn = hw1 & 0xf;
      const half = ((hw2 >> 4) & 1) !== 0;
      const rm = hw2 & 0xf;
      const base = this.readReg(rn);
      const index = this.readReg(rm);
      let offset;
      if (half) offset = this.readU16((base + index * 2) >>> 0);
      else offset = this.readU8((base + index) >>> 0);
      this.branchDirect((pc + 4 + offset * 2) >>> 0);
      return;
    }

    // LDM / STM / LDRD / STRD / LDREX / STREX 系列: hw1 bits15:9 = 1110100
    if ((hw1 & 0xfe00) === 0xe800) {
      if ((hw1 & 0x0040) !== 0) {
        // LDRD / STRD
        const P = ((hw1 >> 8) & 1) !== 0;
        const U = ((hw1 >> 7) & 1) !== 0;
        const W = ((hw1 >> 5) & 1) !== 0;
        const L = ((hw1 >> 4) & 1) !== 0;
        const rn = hw1 & 0xf;
        const rt = (hw2 >> 12) & 0xf;
        const rt2 = (hw2 >> 8) & 0xf;
        const imm = (hw2 & 0xff) * 4;
        const base = this.readReg(rn);
        const offsetAddr = (U ? base + imm : base - imm) >>> 0;
        const addr = P ? offsetAddr : base;
        if (L) {
          const v1 = this.readU32(addr);
          const v2 = this.readU32((addr + 4) >>> 0);
          if (W || !P) this.writeReg(rn, offsetAddr);
          this.writeReg(rt, v1);
          this.writeReg(rt2, v2);
        } else {
          const v1 = this.readReg(rt);
          const v2 = this.readReg(rt2);
          this.writeU32(addr, v1);
          this.writeU32((addr + 4) >>> 0, v2);
          if (W || !P) this.writeReg(rn, offsetAddr);
        }
        return;
      }
      const op = (hw1 >> 7) & 3;
      if (op === 1 || op === 2) {
        // LDM.W / STM.W
        const db = op === 2;
        const W = ((hw1 >> 5) & 1) !== 0;
        const L = ((hw1 >> 4) & 1) !== 0;
        const rn = hw1 & 0xf;
        const reglist = hw2 & 0xffff;
        const regs = [];
        for (let i = 0; i < 16; i += 1) if (reglist & (1 << i)) regs.push(i);
        const total = regs.length * 4;
        const base = this.readReg(rn);
        let addr = db ? ((base - total) >>> 0) : base;
        const newBase = db ? (base - total) >>> 0 : (base + total) >>> 0;
        if (L) {
          let pcLoaded = false;
          let pcValue = 0;
          let baseLoaded = false;
          for (const reg of regs) {
            const value = this.readU32(addr);
            addr = (addr + 4) >>> 0;
            if (reg === 15) {
              pcLoaded = true;
              pcValue = value;
            } else {
              if (reg === rn) baseLoaded = true;
              this.writeReg(reg, value);
            }
          }
          if (W) this.writeReg(rn, newBase);
          if (pcLoaded) this.branchTo(pcValue, true);
          else if (baseLoaded && W) {
            // 写回被列表中寄存器值覆盖时保留加载值（此处已写入）
          }
        } else {
          for (const reg of regs) {
            this.writeU32(addr, this.readReg(reg));
            addr = (addr + 4) >>> 0;
          }
          if (W) this.writeReg(rn, newBase);
        }
        return;
      }
      // LDREX / STREX 等排他访问 / 其他，尽量按单字/双字处理
      if ((hw1 & 0xfff0) === 0xe850) {
        // LDREX Rd, [Rn]
        const rn = hw1 & 0xf;
        const rt = (hw2 >> 12) & 0xf;
        this.writeReg(rt, this.readU32(this.readReg(rn)));
        return;
      }
      if ((hw1 & 0xfff0) === 0xe840) {
        // STREX Rd, Rt, [Rn]
        const rn = hw1 & 0xf;
        const rt = (hw2 >> 12) & 0xf;
        const rd = (hw2 >> 8) & 0xf;
        this.writeU32(this.readReg(rn), this.readReg(rt));
        this.writeReg(rd, 0);
        return;
      }
      if ((hw1 & 0xffe0) === 0xe8c0) {
        // STREXB/H/D 等：写回 0
        const rd = (hw2 >> 8) & 0xf;
        this.writeReg(rd, 0);
        return;
      }
      if ((hw1 & 0xffe0) === 0xe8a0) {
        return;
      }
      this.throwFault(`未实现 Thumb-32 多/双字指令 0x${word.toString(16)}`, pc);
    }

    // 数据运算（移位寄存器 / 修正立即数）119-()
    if ((hw1 & 0xfe00) === 0xea00) {
      // 数据运算（移位寄存器）
      const op = (hw1 >> 5) & 0xf;
      const S = ((hw1 >> 4) & 1) !== 0;
      const rn = hw1 & 0xf;
      const imm3 = (hw2 >> 12) & 7;
      const rd = (hw2 >> 8) & 0xf;
      const imm2 = (hw2 >> 6) & 3;
      const type = (hw2 >> 4) & 3;
      const rm = hw2 & 0xf;
      const imm5 = (imm3 << 2) | imm2;
      let operand2 = this.readReg(rm);
      let carry = this.c;
      if (type === 3 && imm5 === 0) {
        operand2 = this.rrx(operand2, this.c);
        carry = this._cflag;
      } else {
        const amt = (type === 0) ? imm5 : (imm5 === 0 ? 32 : imm5);
        operand2 = this.shiftValue(operand2, type, amt, this.c);
        carry = this._cflag;
      }
      let a;
      if (rn === 15 && (op === 2 || op === 3)) a = 0;
      else a = this.readReg(rn);
      if (op === 2 && rn === 15) a = 0;
      if (op === 3 && rn === 15) a = 0;
      let result;
      let outCarry = carry;
      let overflow = this.v;
      if (op === 0) result = (a & operand2) >>> 0;
      else if (op === 1) result = (a & ~operand2) >>> 0;
      else if (op === 2) result = (a | operand2) >>> 0;
      else if (op === 3) result = (a | ~operand2) >>> 0;
      else if (op === 4) result = (a ^ operand2) >>> 0;
      else if (op === 8) { const r = this.addWithCarry(a, operand2, 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 10) { const r = this.addWithCarry(a, operand2, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 11) { const r = this.addWithCarry(a, ~operand2 >>> 0, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 13) { const r = this.addWithCarry(a, ~operand2 >>> 0, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 14) { const r = this.addWithCarry(~a >>> 0, operand2, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else this.throwFault(`未实现 Thumb-32 数据运算 op=${op} word=0x${word.toString(16)}`, pc);
      if (rd === 15) {
        if (S) {
          // CMP/CMN/TST/TEQ：仅更新标志位
          this.setFlags(result, outCarry, overflow);
        } else if (op === 2) {
          this.branchDirect(result);
        }
        return;
      }
      this.writeReg(rd, result);
      if (S) this.setFlags(result, outCarry, overflow);
      return;
    }

    // 数据运算（修正立即数）: 11110 i 0 op S Rn | imm3 Rd imm8
    if ((hw1 & 0xfa00) === 0xf000) {
      // 注意与分支(case已拦截 hw1 11110 且 hw2 bit15=1)区分；此处根据位模式解析
      const i = (hw1 >> 10) & 1;
      const op = (hw1 >> 5) & 0xf;
      const S = ((hw1 >> 4) & 1) !== 0;
      const rn = hw1 & 0xf;
      const imm3 = (hw2 >> 12) & 7;
      const rd = (hw2 >> 8) & 0xf;
      const imm8 = hw2 & 0xff;
      const imm12 = (i << 11) | (imm3 << 8) | imm8;
      const exp = thumbExpandImmCarry(imm12, this.c);
      const operand2 = exp.value;
      const carry = exp.carry;
      let a;
      if (rn === 15 && (op === 2 || op === 3)) a = 0;
      else a = this.readReg(rn);
      let result;
      let outCarry = carry;
      let overflow = this.v;
      if (op === 0) result = (a & operand2) >>> 0;
      else if (op === 1) result = (a & ~operand2) >>> 0;
      else if (op === 2) result = (a | operand2) >>> 0;
      else if (op === 3) result = (a | ~operand2) >>> 0;
      else if (op === 4) result = (a ^ operand2) >>> 0;
      else if (op === 8) { const r = this.addWithCarry(a, operand2, 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 10) { const r = this.addWithCarry(a, operand2, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 11) { const r = this.addWithCarry(a, ~operand2 >>> 0, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 13) { const r = this.addWithCarry(a, ~operand2 >>> 0, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else if (op === 14) { const r = this.addWithCarry(~a >>> 0, operand2, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; }
      else this.throwFault(`未实现 Thumb-32 修正立即数运算 op=${op} word=0x${word.toString(16)}`, pc);
      if (rd === 15) {
        if (S) {
          this.setFlags(result, outCarry, overflow);
        } else if (op === 2) {
          this.branchDirect(result);
        }
        return;
      }
      this.writeReg(rd, result);
      if (S) this.setFlags(result, outCarry, overflow);
      return;
    }

    // 数据运算（普通二进制立即数）：ADDW/SUBW/MOVW/MOVT
    if ((hw1 & 0xfb00) === 0xf200) {
      const i = (hw1 >> 10) & 1;
      const op = (hw1 >> 4) & 0xf;
      const rn = hw1 & 0xf;
      const imm3 = (hw2 >> 12) & 7;
      const rd = (hw2 >> 8) & 0xf;
      const imm8 = hw2 & 0xff;
      const imm12 = (i << 11) | (imm3 << 8) | imm8;
      if (op === 0) {
        this.writeReg(rd, (this.readReg(rn) + imm12) >>> 0);
      } else if (op === 0xa) {
        this.writeReg(rd, (this.readReg(rn) - imm12) >>> 0);
      } else if (op === 4) {
        const imm16 = ((hw1 & 0xf) << 12) | (i << 11) | (imm3 << 8) | imm8;
        // MOVW 写入零扩展的 16 位立即数（不能保留 Rd 高 16 位）
        this.writeReg(rd, imm16 >>> 0);
      } else if (op === 0xc) {
        const imm16 = ((hw1 & 0xf) << 12) | (i << 11) | (imm3 << 8) | imm8;
        const old = this.readReg(rd);
        this.writeReg(rd, ((old & 0xffff) | (imm16 << 16)) >>> 0);
      } else {
        this.throwFault(`未实现 Thumb-32 二进制立即数 op=${op} word=0x${word.toString(16)}`, pc);
      }
      return;
    }

    // 位域 / 饱和运算: 1111 0 i 11 op Rn
    if ((hw1 & 0xfb00) === 0xf300) {
      const op = (hw1 >> 4) & 0xf;
      const rn = hw1 & 0xf;
      const imm3 = (hw2 >> 12) & 7;
      const rd = (hw2 >> 8) & 0xf;
      const imm2 = (hw2 >> 6) & 3;
      const imm8 = hw2 & 0xff;
      const lsb = (imm3 << 2) | imm2;
      if (op === 4 || op === 0xc) {
        // SBFX / UBFX
        const width = (hw2 & 0x1f) + 1;
        const value = this.readReg(rn) >>> lsb;
        let result;
        if (op === 0xc) {
          if (width >= 32) result = value >>> 0;
          else result = (value & ((1 << width) - 1)) >>> 0;
        } else {
          const shift = 32 - lsb - width;
          const tmp = (value << shift) | 0;
          result = (tmp >> (32 - width)) >>> 0;
        }
        this.writeReg(rd, result >>> 0);
        return;
      }
      if (op === 6) {
        // BFI / BFC
        const width = (imm8 & 0x1f) + 1;
        const mask = width >= 32 ? 0xffffffff : (((1 << width) - 1) << lsb) >>> 0;
        const src = rn === 15 ? 0 : (this.readReg(rn) << lsb);
        const old = this.readReg(rd);
        const result = ((old & ~mask) | (src & mask)) >>> 0;
        this.writeReg(rd, result);
        return;
      }
      if (op === 0 || op === 8) {
        // SSAT / USAT
        const satImm = imm8 & 0x1f;
        const sh = ((hw2 >> 12) & 7) * 2 + ((hw2 >> 6) & 3);
        const shiftType = (hw2 >> 5) & 1 ? 2 : 0; // 仅支持 LSL/ASR
        let value = this.readReg(rn);
        if (sh) value = shiftType === 0 ? ((value << sh) | 0) : (value >> sh);
        let result;
        if (op === 0) {
          const bits = satImm + 1;
          const max = (1 << (bits - 1)) - 1;
          const min = -(1 << (bits - 1));
          const v = value | 0;
          result = v > max ? max : (v < min ? min : v);
        } else {
          const max = (1 << satImm) - 1;
          const v = value | 0;
          result = v > max ? max : (v < 0 ? 0 : v);
        }
        this.writeReg(rd, result >>> 0);
        this.q = false;
        return;
      }
      this.throwFault(`未实现 Thumb-32 位域指令 op=${op} word=0x${word.toString(16)}`, pc);
    }

    // 数据运算（寄存器）：1111 1010 ... / 1111 1011 ...
    if ((hw1 & 0xff00) === 0xfa00) {
      const rd = (hw2 >> 8) & 0xf;
      const rnField = hw1 & 0xf;
      const rmField = hw2 & 0xf;
      const hw2Kind = hw2 & 0xc0;
      // 这一组用 hw2 的位 [7:6] 再分：00 = 寄存器移位/并行加减，10 = 扩展，
      // 且 hw1 的位 7 为 1 时是 REV/RBIT/CLZ 这些一元指令。寄存器移位的编码是
      // 1111 1010 0 op S Rn | 1111 Rd | 0000 Rm：hw1 低半字节是被移位的值，
      // hw2 低半字节是移位量（拿 `lsl.w r0, r0, r1` → 0xfa00 0xf001 验证过）。
      if ((hw1 & 0xff80) === 0xfa00 && hw2Kind === 0) {
        const shiftType = (hw1 >> 5) & 3;
        const setFlagsFlag = ((hw1 >> 4) & 1) !== 0;
        const amount = this.readReg(rmField) & 0xff;
        const result = this.shiftValue(this.readReg(rnField), shiftType, amount, this.c);
        this.writeReg(rd, result >>> 0);
        if (setFlagsFlag) this.setFlags(result >>> 0, this._cflag, this.v);
        return;
      }
      const rot = ((hw2 >> 4) & 3) * 8;
      const op = (hw1 >> 4) & 0xf;
      const subOp = (hw2 >> 4) & 0xf;
      if (op === 0 || op === 1 || op === 4 || op === 5) {
        // 扩展：Rn（hw1 低半字节）为 15 时是 SXTB/UXTH 这类纯扩展，
        // 否则是 SXTAB/UXTAH 这类「扩展并相加」——结果要再加上 Rn。
        let value = this.readReg(rmField);
        if (rot) value = ((value >>> rot) | (value << (32 - rot))) >>> 0;
        let result;
        if (op === 0) result = (value << 16) >> 16;
        else if (op === 1) result = value & 0xffff;
        else if (op === 4) result = (value << 24) >> 24;
        else result = value & 0xff;
        if (rnField !== 15) result = (result + this.readReg(rnField)) >>> 0;
        this.writeReg(rd, result >>> 0);
        return;
      }
      if (op === 9) {
        // REV / REV16 / RBIT / REVSH：都编码在 0xfa9x，具体是哪一条看 hw2 的位 [7:4]
        const value = this.readReg(rmField) >>> 0;
        let result;
        if (subOp === 0x8) {
          result = (((value & 0xff) << 24) | ((value & 0xff00) << 8)
            | ((value >>> 8) & 0xff00) | (value >>> 24)) >>> 0;
        } else if (subOp === 0x9) {
          result = ((((value & 0xff00ff00) >>> 8) | ((value & 0x00ff00ff) << 8))) >>> 0;
        } else if (subOp === 0xa) {
          let v = value;
          result = 0;
          for (let i = 0; i < 32; i += 1) {
            result = (result << 1) | (v & 1);
            v >>>= 1;
          }
        } else if (subOp === 0xb) {
          const swapped = (((value & 0xff) << 8) | ((value >>> 8) & 0xff)) >>> 0;
          result = (swapped << 16) >> 16;
        } else {
          this.throwFault(`未实现 Thumb-32 字节反转 subOp=${subOp} word=0x${word.toString(16)}`, pc);
        }
        this.writeReg(rd, result >>> 0);
        return;
      }
      if (op === 0xb && subOp === 0x8) {
        // CLZ
        let v = this.readReg(rmField) >>> 0;
        let count = 0;
        if (v === 0) count = 32;
        else {
          while ((v & 0x80000000) === 0) {
            count++;
            v <<= 1;
          }
        }
        this.writeReg(rd, count);
        return;
      }
      this.throwFault(`未实现 Thumb-32 一元运算 op=${op} word=0x${word.toString(16)}`, pc);
    }

    if ((hw1 & 0xff00) === 0xfb00) {
      const op = (hw1 >> 4) & 0xf;
      const rn = hw1 & 0xf;
      const ra = (hw2 >> 12) & 0xf;
      const rd = (hw2 >> 8) & 0xf;
      const rm = hw2 & 0xf;
      if (op === 0) {
        const sub = (hw2 >> 4) & 1;
        const product = Math.imul(this.readReg(rn), this.readReg(rm)) >>> 0;
        let result;
        if (ra === 15) result = product;
        else if (sub) result = (this.readReg(ra) - product) >>> 0;
        else result = (this.readReg(ra) + product) >>> 0;
        this.writeReg(rd, result >>> 0);
        return;
      }
      if (op === 1) {
        // SMULBB/SMULBT/SMULTB/SMULTT 与 SMLAxy：16 位×16 位有符号乘，
        // Ra=1111 表示只取乘积，否则累加 Ra（32 位回绕）。
        const halfN = ((hw2 >> 5) & 1) !== 0; // 选 Rn 的高半字
        const halfM = ((hw2 >> 6) & 1) !== 0; // 选 Rm 的高半字
        const rnValue = this.readReg(rn) | 0;
        const rmValue = this.readReg(rm) | 0;
        const a = halfN ? (rnValue >> 16) : ((rnValue << 16) >> 16);
        const b = halfM ? (rmValue >> 16) : ((rmValue << 16) >> 16);
        const product = Math.imul(a, b) >>> 0;
        const result = ra === 15 ? product : (this.readReg(ra) + product) >>> 0;
        this.writeReg(rd, result >>> 0);
        return;
      }
      if (op === 8 || op === 0xa) {
        // SMULL / UMULL
        const signed = op === 8;
        const a = signed ? BigInt(this.readReg(rn) | 0) : BigInt(this.readReg(rn) >>> 0);
        const b = signed ? BigInt(this.readReg(rm) | 0) : BigInt(this.readReg(rm) >>> 0);
        const product = BigInt.asUintN(64, a * b);
        this.writeReg(ra, Number(product & 0xffffffffn)); // RdLo 在 hw2[15:12]
        this.writeReg(rd, Number((product >> 32n) & 0xffffffffn)); // RdHi 在 hw2[11:8]
        return;
      }
      if (op === 9 || op === 0xb) {
        // SDIV / UDIV
        const divisor = this.readReg(rm);
        const dividend = this.readReg(rn);
        if (op === 9) {
          if (divisor === 0) this.writeReg(rd, 0);
          else this.writeReg(rd, (Math.trunc((dividend | 0) / (divisor | 0))) >>> 0);
        } else {
          if (divisor === 0) this.writeReg(rd, 0);
          else this.writeReg(rd, (Math.floor((dividend >>> 0) / (divisor >>> 0))) >>> 0);
        }
        return;
      }
      this.throwFault(`未实现 Thumb-32 乘法运算 op=${op} word=0x${word.toString(16)}`, pc);
    }

    // 加载/存储单字（含符号扩展、多种寻址）
    if ((hw1 & 0xfe00) === 0xf800) {
      const signed = ((hw1 >> 8) & 1) !== 0;
      const isImm12 = ((hw1 >> 7) & 1) !== 0;
      const sizeCode = (hw1 >> 5) & 3;
      const size = sizeCode === 2 ? 4 : (sizeCode === 0 ? 1 : 2);
      const L = ((hw1 >> 4) & 1) !== 0;
      const rn = hw1 & 0xf;
      const rt = (hw2 >> 12) & 0xf;
      const base = rn === 15 ? ((pc + 4) & ~3) >>> 0 : this.readReg(rn);
      let addr;
      let writebackAddr = null;
      if (isImm12) {
        const imm12 = hw2 & 0xfff;
        addr = (base + imm12) >>> 0;
      } else if ((hw2 & 0x0800) !== 0) {
        const P = ((hw2 >> 10) & 1) !== 0;
        const U = ((hw2 >> 9) & 1) !== 0;
        const W = ((hw2 >> 8) & 1) !== 0;
        const imm8 = hw2 & 0xff;
        const offset = U ? imm8 : -imm8;
        if (P) {
          addr = (base + offset) >>> 0;
          if (W) writebackAddr = addr;
        } else {
          addr = base;
          if (W) writebackAddr = (base + offset) >>> 0;
        }
      } else {
        const shift = (hw2 >> 4) & 3;
        const rm = hw2 & 0xf;
        addr = (base + ((this.readReg(rm) << shift) >>> 0)) >>> 0;
      }
      if (L) {
        const value = this.readSignedSized(addr, size, signed) >>> 0;
        if (writebackAddr !== null) this.writeReg(rn, writebackAddr);
        if (rt === 15) this.branchTo(value, true);
        else this.writeReg(rt, value);
      } else {
        const value = this.readReg(rt);
        this.writeSized(addr, value, size);
        if (writebackAddr !== null) this.writeReg(rn, writebackAddr);
      }
      return;
    }

    // 32 位 Thumb 的其它杂项/未实现
    this.throwFault(`未实现 Thumb-32 指令 0x${word.toString(16)} (hw1=0x${hw1.toString(16)} hw2=0x${hw2.toString(16)})`, pc);
  }

  // ===== ARM 32 位 =====
  stepArm(word, pc, nextPc) {
    const cond = (word >>> 28) & 0xf;
    if (cond !== 0xf && !this.condTrue(cond)) return;

    // BX / BLX 寄存器
    if ((word & 0x0ffffff0) === 0x012fff10) {
      const rm = word & 0xf;
      this.branchTo(this.readReg(rm), true);
      return;
    }
    if ((word & 0x0ffffff0) === 0x012fff30) {
      const rm = word & 0xf;
      this.r[14] = nextPc >>> 0;
      this.branchTo(this.readReg(rm), true);
      return;
    }

    // VFP / coprocessor 空间（bits27:24 为 1100/1101/1110 且 cp 为 10/11）
    const op27_24 = (word >>> 24) & 0xf;
    if ((op27_24 === 0xc || op27_24 === 0xd || op27_24 === 0xe) && (((word >> 8) & 0xf) === 0xa || ((word >> 8) & 0xf) === 0xb)) {
      this.execVfpWord(word, pc);
      return;
    }

    // 内存屏障 DSB/DMB/ISB 与 CLREX（cond=1111 的无条件空间）。解释器单线程
    // 顺序执行，屏障没有可见效果；但必须先认出来，否则 DMB（0xF57FF05F）
    // 会落进加载/存储解码，被当成一条用垃圾地址的 LDR，把 pc 写飞。
    if (((word & 0xffffff00) >>> 0) === 0xf57ff000) return;

    // MSR（寄存器 / 立即数）与 NOP 等 hint。它们在「数据运算」空间里与
    // TEQ/TST 共用 opcode 9/11，区别是 S=0；NOP hint（0xE320F000）就是
    // MSR 立即数 mask=0 的编码。以前它们被当成 TEQ 执行并改写标志位。
    if ((word & 0x0fb0f000) === 0x0120f000 || (word & 0x0fb0f000) === 0x0320f000) {
      const isImm = (word & 0x02000000) !== 0;
      const mask = (word >>> 16) & 0xf;
      const value = isImm ? this.armExpandImm(word & 0xfff, this.c) : this.readReg(word & 0xf);
      // bit22 是 R 位（0=CPSR，1=SPSR）；只有写 APSR 的 f 位才映射到我们的标志。
      if ((mask & 0x8) !== 0 && (word & 0x00400000) === 0) {
        this.n = (value >>> 31) & 1;
        this.z = (value >>> 30) & 1;
        this.c = (value >>> 29) & 1;
        this.v = (value >>> 28) & 1;
      }
      return;
    }

    // SDIV / UDIV（ARM 模式）：cond 0111 0001 / 0111 0011 Rd 1111 Rm 0001 Rn
    if ((word & 0x0ff0f0f0) === 0x0710f010 || (word & 0x0ff0f0f0) === 0x0730f010) {
      const signed = ((word >>> 21) & 1) === 0;
      const rd = (word >>> 16) & 0xf;
      const rm = (word >>> 8) & 0xf;
      const rn = word & 0xf;
      const divisor = this.readReg(rm);
      const dividend = this.readReg(rn);
      if (signed) {
        const d = divisor | 0;
        this.writeReg(rd, d === 0 ? 0 : (Math.trunc((dividend | 0) / d) >>> 0));
      } else {
        const d = divisor >>> 0;
        this.writeReg(rd, d === 0 ? 0 : (Math.floor((dividend >>> 0) / d) >>> 0));
      }
      return;
    }

    // 分支 B / BL
    if ((word & 0x0e000000) === 0x0a000000) {
      const link = ((word >> 24) & 1) !== 0;
      const offset = signExtend((word & 0xffffff) << 2, 26);
      if (link) this.r[14] = nextPc >>> 0;
      this.branchDirect((pc + 8 + offset) >>> 0);
      return;
    }

    // 半字乘法：cond 0001 0aa0 Rn Rd 1 N M 0 Rm
    // aa=00 SMLAxy、01 SMLAWy/SMULWy、10 SMLALxy、11 SMULxy；N/M 选 Rn/Rm 的高半字。
    if ((word & 0x0fb00000) === 0x01000000 && (word & 0x00000090) === 0x00000080) {
      const kind = (word >>> 21) & 3;
      const rn = word & 0xf;
      const rm = (word >>> 8) & 0xf;
      const rd = (word >>> 16) & 0xf;
      const ra = (word >>> 12) & 0xf;
      const nHigh = ((word >>> 5) & 1) !== 0;
      const mHigh = ((word >>> 6) & 1) !== 0;
      const rnValue = this.readReg(rn) | 0;
      const rmValue = this.readReg(rm) | 0;
      const halfN = nHigh ? (rnValue >> 16) : ((rnValue << 16) >> 16);
      const halfM = mHigh ? (rmValue >> 16) : ((rmValue << 16) >> 16);
      if (kind === 0) {
        // SMLAxy
        this.writeReg(rd, (Math.imul(halfN, halfM) + this.readReg(ra)) >>> 0);
        return;
      }
      if (kind === 1) {
        // SMLAWy（bit5=0，加 Ra）/ SMULWy（bit5=1，只取高 32 位）
        const product = (BigInt(halfN) * BigInt(rmValue)) >> 16n;
        const value = ((word >>> 5) & 1) === 0
          ? BigInt.asUintN(32, product + BigInt(this.readReg(ra) | 0))
          : BigInt.asUintN(32, product);
        this.writeReg(rd, Number(value));
        return;
      }
      if (kind === 2) {
        // SMLALxy：RdHi(19:16) : RdLo(15:12) += Rn.half * Rm.half
        const lo = this.readReg(ra) >>> 0;
        const hi = this.readReg(rd) >>> 0;
        const sum = BigInt.asUintN(64, ((BigInt(hi) << 32n) | BigInt(lo)) + BigInt(Math.imul(halfN, halfM)));
        this.writeReg(rd, Number((sum >> 32n) & 0xffffffffn));
        this.writeReg(ra, Number(sum & 0xffffffffn));
        return;
      }
      // SMULxy
      this.writeReg(rd, Math.imul(halfN, halfM) >>> 0);
      return;
    }

    // BX 等已在上面；下一步解析 bits27:25
    const classBits = (word >>> 25) & 7;

    // 数据处理 / 乘法 / 额外加载存储 / 媒体
    if (classBits === 0 || classBits === 1) {
      // MOVW / MOVT（ARMv7）：cond 0011 0x00 imm4 Rd imm12
      // 必须放在通用数据处理之前，否则会被误判成 opcode=8 的 CMP。
      if ((word & 0x0ff00000) === 0x03000000 || (word & 0x0ff00000) === 0x03400000) {
        const isTop = (word & 0x00400000) !== 0;
        const rd = (word >>> 12) & 0xf;
        const imm16 = (((word >>> 16) & 0xf) << 12) | (word & 0xfff);
        if (isTop) this.writeReg(rd, ((this.readReg(rd) & 0xffff) | (imm16 << 16)) >>> 0);
        else this.writeReg(rd, imm16 >>> 0);
        return;
      }
      // 乘法与长乘
      if ((word & 0x0fc000f0) === 0x00000090) {
        const opA = (word >>> 21) & 1;
        const S = ((word >>> 20) & 1) !== 0;
        const rd = (word >>> 16) & 0xf;
        const rn = (word >>> 12) & 0xf;
        const rs = (word >>> 8) & 0xf;
        const rm = word & 0xf;
        const product = Math.imul(this.readReg(rm), this.readReg(rs)) >>> 0;
        const result = opA ? (this.readReg(rn) + product) >>> 0 : product;
        this.writeReg(rd, result);
        if (S) {
          this.setFlagNZ(result);
          // ARM MULS/MLAS 对 C 标志不可预测，保留原值。
        }
        return;
      }
      if ((word & 0x0f8000f0) === 0x00800090) {
        const signed = ((word >>> 22) & 1) !== 0;
        const S = ((word >>> 20) & 1) !== 0;
        const rdHi = (word >>> 16) & 0xf;
        const rdLo = (word >>> 12) & 0xf;
        const rs = (word >>> 8) & 0xf;
        const rm = word & 0xf;
        const a = signed ? BigInt(this.readReg(rs) | 0) : BigInt(this.readReg(rs) >>> 0);
        const b = signed ? BigInt(this.readReg(rm) | 0) : BigInt(this.readReg(rm) >>> 0);
        const product = BigInt.asUintN(64, a * b);
        this.writeReg(rdLo, Number(product & 0xffffffffn));
        this.writeReg(rdHi, Number((product >> 32n) & 0xffffffffn));
        if (S) {
          this.z = product === 0n ? 1 : 0;
          this.n = Number((product >> 63n) & 1n);
        }
        return;
      }
      // 额外加载/存储 (bit7=1 && bit4=1，且属于 bits27:25=000 空间)
      if (classBits === 0 && (word & 0x00000090) === 0x00000090) {
        this.armExtraLoadStore(word, pc);
        return;
      }
      // 媒体/扩展指令（CLZ / REV / UXTB 等）
      if (this.armMediaInstructions(word, pc)) return;
      // MRS / MSR
      if ((word & 0x0fbf0fff) === 0x010f0000 || (word & 0x0fbf0fff) === 0x014f0000) {
        // MRS Rd, CPSR
        const rd = (word >>> 12) & 0xf;
        const value = (this.n << 31) | (this.z << 30) | (this.c << 29) | (this.v << 28);
        this.writeReg(rd, value >>> 0);
        return;
      }
      // 数据运算（立即数或寄存器）
      const isImm = ((word >>> 25) & 1) !== 0;
      const opcode = (word >>> 21) & 0xf;
      const S = ((word >>> 20) & 1) !== 0;
      const rn = (word >>> 16) & 0xf;
      const rd = (word >>> 12) & 0xf;
      let operand2;
      let carry = this.c;
      let regShift = false;
      if (isImm) {
        operand2 = this.armExpandImm(word & 0xfff, this.c);
        carry = this._cflag;
      } else {
        const rm = word & 0xf;
        const type = (word >>> 5) & 3;
        let value = this.readReg(rm);
        if ((word & 0x10) !== 0) {
          const rs = (word >>> 8) & 0xf;
          const amount = this.readReg(rs) & 0xff;
          operand2 = this.shiftValue(value, type, amount, this.c);
          carry = this._cflag;
          regShift = amount !== 0;
        } else {
          const imm5 = (word >>> 7) & 0x1f;
          operand2 = this.immShiftCarry(value, type, imm5, this.c);
          carry = this._cflag;
        }
      }
      if (opcode === 0xf) {
        // MVN
        const result = (~operand2) >>> 0;
        this.writeReg(rd, result);
        if (S) this.setFlags(result, carry, this.v);
        return;
      }
      if (opcode === 8 || opcode === 9 || opcode === 10 || opcode === 11) {
        // TST/TEQ/CMP/CMN
        const a = this.readReg(rn);
        let result;
        let outCarry = carry;
        let overflow = this.v;
        if (opcode === 8) result = (a & operand2) >>> 0;
        else if (opcode === 9) result = (a ^ operand2) >>> 0;
        else if (opcode === 10) { const r = this.addWithCarry(a, ~operand2 >>> 0, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; }
        else { const r = this.addWithCarry(a, operand2, 0); result = r.result; outCarry = r.carry; overflow = r.overflow; }
        this.setFlags(result, outCarry, overflow);
        return;
      }
      const a = this.readReg(rn);
      let result;
      let outCarry = carry;
      let overflow = this.v;
      switch (opcode) {
        case 0: result = (a & operand2) >>> 0; break;
        case 1: result = (a ^ operand2) >>> 0; break;
        case 2: { const r = this.addWithCarry(a, ~operand2 >>> 0, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 3: { const r = this.addWithCarry(~a >>> 0, operand2, 1); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 4: { const r = this.addWithCarry(a, operand2, 0); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 5: { const r = this.addWithCarry(a, operand2, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 6: { const r = this.addWithCarry(a, ~operand2 >>> 0, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 7: { const r = this.addWithCarry(~a >>> 0, operand2, this.c ? 1 : 0); result = r.result; outCarry = r.carry; overflow = r.overflow; break; }
        case 12: result = (a | operand2) >>> 0; break;
        case 13: result = (operand2) >>> 0; break; // MOV
        case 14: result = (a & ~operand2) >>> 0; break;
        case 15: result = (~operand2) >>> 0; break;
        default: result = 0; break;
      }
      if (rd === 15) {
        if (S && opcode !== 13) {
          // 带 S 的写 PC：异常返回（此处按跳转处理）
        }
        this.branchDirect(result);
      } else {
        this.writeReg(rd, result);
      }
      if (S) this.setFlags(result, outCarry, overflow);
      return;
    }

    // 加载/存储立即数/寄存器
    if (classBits === 2 || classBits === 3) {
      // classBits===3 且 bit4=1 为媒体指令（部分已由额外加载存储分支处理）
      if (classBits === 3 && (word & 0x10) !== 0) {
        if (this.armMediaInstructions(word, pc)) return;
      }
      const I = ((word >>> 25) & 1) !== 0;
      const P = ((word >>> 24) & 1) !== 0;
      const U = ((word >>> 23) & 1) !== 0;
      const B = ((word >>> 22) & 1) !== 0;
      const W = ((word >>> 21) & 1) !== 0;
      const L = ((word >>> 20) & 1) !== 0;
      const rn = (word >>> 16) & 0xf;
      const rd = (word >>> 12) & 0xf;
      const base = rn === 15 ? ((pc + 8) & ~3) >>> 0 : this.readReg(rn);
      let offset;
      let shiftedReg = false;
      if (I) {
        const rm = word & 0xf;
        const type = (word >>> 5) & 3;
        const imm5 = (word >>> 7) & 0x1f;
        const value = this.readReg(rm);
        if (type === 3 && imm5 === 0) offset = this.rrx(value, this.c);
        else offset = this.immShiftCarry(value, type, imm5, this.c);
        shiftedReg = true;
      } else {
        offset = word & 0xfff;
      }
      const signedOffset = U ? offset : -offset;
      let addr;
      let writeback = null;
      if (P) {
        addr = (base + signedOffset) >>> 0;
        if (W) writeback = addr;
      } else {
        addr = base;
        writeback = (base + signedOffset) >>> 0;
      }
      if (L) {
        const value = B ? this.readU8(addr) : this.readU32(addr);
        if (writeback !== null) this.writeReg(rn, writeback);
        if (rd === 15) this.branchTo(value, true);
        else this.writeReg(rd, value);
      } else {
        const value = this.readReg(rd);
        if (B) this.writeU8(addr, value);
        else this.writeU32(addr, value);
        if (writeback !== null) this.writeReg(rn, writeback);
      }
      void shiftedReg;
      return;
    }

    // LDM / STM
    if (classBits === 4) {
      const P = ((word >>> 24) & 1) !== 0;
      const U = ((word >>> 23) & 1) !== 0;
      const S = ((word >>> 22) & 1) !== 0;
      const W = ((word >>> 21) & 1) !== 0;
      const L = ((word >>> 20) & 1) !== 0;
      const rn = (word >>> 16) & 0xf;
      const reglist = word & 0xffff;
      const regs = [];
      for (let i = 0; i < 16; i += 1) if (reglist & (1 << i)) regs.push(i);
      const base = this.readReg(rn);
      const total = regs.length * 4;
      // 计算每个寄存器地址：IA/IB/DA/DB
      // IA(P=0,U=1) 从 base 起；IB(P=1,U=1) 从 base+4 起；
      // DA(P=0,U=0) 从 base-total+4 起；DB(P=1,U=0) 从 base-total 起。
      let addr = U ? base : ((base - total) >>> 0);
      if (P === U) addr = (addr + 4) >>> 0;
      const newBase = U ? (base + total) >>> 0 : (base - total) >>> 0;
      if (L) {
        let pcLoaded = false;
        let pcValue = 0;
        for (const reg of regs) {
          const val = this.readU32(addr);
          addr = (addr + 4) >>> 0;
          if (reg === 15) { pcLoaded = true; pcValue = val; }
          else if (reg === 13 && S) { /* 用户态寄存器忽略 */ this.writeReg(reg, val); }
          else this.writeReg(reg, val);
        }
        if (W) this.writeReg(rn, newBase);
        if (pcLoaded) this.branchTo(pcValue, true);
      } else {
        for (const reg of regs) {
          this.writeU32(addr, this.readReg(reg));
          addr = (addr + 4) >>> 0;
        }
        if (W) this.writeReg(rn, newBase);
      }
      return;
    }

    // SWI / SVC
    if (classBits === 7 && op27_24 === 0xf) {
      this.doSvc(word & 0xffffff);
      return;
    }
    // 协处理器 MRC/MCR 等（vmrs 已由 VFP 分支处理）
    if (classBits === 6 || classBits === 7) {
      this.throwFault(`未实现 ARM 指令 0x${word.toString(16)} (pc=0x${pc.toString(16)})`, pc);
    }

    this.throwFault(`未实现 ARM 指令 0x${word.toString(16)} (pc=0x${pc.toString(16)})`, pc);
  }

  armExtraLoadStore(word, pc) {
    const P = ((word >>> 24) & 1) !== 0;
    const U = ((word >>> 23) & 1) !== 0;
    const I = ((word >>> 22) & 1) !== 0;
    const W = ((word >>> 21) & 1) !== 0;
    const L = ((word >>> 20) & 1) !== 0;
    const rn = (word >>> 16) & 0xf;
    const rd = (word >>> 12) & 0xf;
    const op2 = (word >>> 5) & 3;
    const base = rn === 15 ? ((pc + 8) & ~3) >>> 0 : this.readReg(rn);
    let offset;
    if (I) {
      // 立即数偏移：imm8 由 imm4H(bits11:8) 与 imm4L(bits3:0) 拼接
      offset = (((word >>> 8) & 0xf) << 4) | (word & 0xf);
    } else {
      const rm = word & 0xf;
      offset = this.readReg(rm);
    }
    const signedOffset = U ? offset : -offset;
    let addr;
    let writeback = null;
    if (P) {
      addr = (base + signedOffset) >>> 0;
      if (W) writeback = addr;
    } else {
      addr = base;
      writeback = (base + signedOffset) >>> 0;
    }
    // op2 与 L 组合定义操作：
    // 01: STRH / LDRH，10: LDRD(L=0) / LDRSB(L=1)，11: STRD(L=0) / LDRSH(L=1)
    if (op2 === 1) {
      if (L) this.writeReg(rd, this.readU16(addr));
      else this.writeU16(addr, this.readReg(rd));
    } else if (op2 === 2) {
      if (L) {
        this.writeReg(rd, (((this.readU8(addr) << 24) >> 24) >>> 0));
      } else {
        // LDRD：Rt 位于 bits15:12，Rt2 = Rt + 1
        const v0 = this.readU32(addr);
        const v1 = this.readU32((addr + 4) >>> 0);
        this.writeReg(rd, v0);
        this.writeReg(rd + 1, v1);
      }
    } else if (op2 === 3) {
      if (L) {
        this.writeReg(rd, (((this.readU16(addr) << 16) >> 16) >>> 0));
      } else {
        // STRD：Rt 位于 bits15:12，Rt2 = Rt + 1
        this.writeU32(addr, this.readReg(rd));
        this.writeU32((addr + 4) >>> 0, this.readReg(rd + 1));
      }
    } else {
      // op2 === 0：LDREX/STREX/SWP 等独占/交换访存
      if (L) this.writeReg(rd, this.readU32(addr));
      else this.writeU32(addr, this.readReg(rd));
    }
    if (writeback !== null) this.writeReg(rn, writeback);
  }

  armMediaInstructions(word, pc) {
    // REV / REV16 / REVSH / UXTB / UXTH / SXTB / SXTH / UBFX / SBFX
    const cond = (word >>> 28) & 0xf;
    if ((word & 0x0fff0ff0) === 0x06bf0f30) {
      // REV
      const rd = (word >>> 12) & 0xf;
      const rm = word & 0xf;
      const v = this.readReg(rm) >>> 0;
      this.writeReg(rd, (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff)) >>> 0);
      return true;
    }
    if ((word & 0x0fff0ff0) === 0x06bf0fb0) {
      const rd = (word >>> 12) & 0xf;
      const rm = word & 0xf;
      const v = this.readReg(rm) >>> 0;
      const result = (((v & 0xff) << 8) | ((v >>> 8) & 0xff) | ((v & 0xff0000) << 8) | ((v >>> 8) & 0xff0000)) >>> 0;
      this.writeReg(rd, result);
      return true;
    }
    if ((word & 0x0fff0ff0) === 0x06ff0fb0) {
      const rd = (word >>> 12) & 0xf;
      const rm = word & 0xf;
      const v = this.readReg(rm) >>> 0;
      const low = ((v & 0xff) << 8) | ((v >>> 8) & 0xff);
      this.writeReg(rd, signExtend(low, 16) >>> 0);
      return true;
    }
    const extOp = (word >>> 20) & 0xf;
    // SXTB/SXTH/UXTB/UXTH（含 16 位双通道 SXTB16/UXTB16）以及它们的
    // “扩展并相加”形式 SXTAB/UXTAH…：Rn=15 表示纯扩展，否则再加 Rn。
    if ((word & 0x0f0003f0) === 0x06000070
      && (extOp === 0x8 || extOp === 0xa || extOp === 0xb || extOp === 0xc || extOp === 0xe || extOp === 0xf)) {
      const rd = (word >>> 12) & 0xf;
      const rn = (word >>> 16) & 0xf;
      const rm = word & 0xf;
      const rot = ((word >>> 10) & 3) * 8;
      let v = this.readReg(rm);
      if (rot) v = ((v >>> rot) | (v << (32 - rot))) >>> 0;
      let result;
      if (extOp === 0xe) result = v & 0xff;
      else if (extOp === 0xf) result = v & 0xffff;
      else if (extOp === 0xa) result = (v << 24) >> 24;
      else if (extOp === 0xb) result = (v << 16) >> 16;
      else if (extOp === 0xc) result = ((v & 0xff) | (((v >>> 16) & 0xff) << 16)) >>> 0;
      else {
        const low = ((v << 24) >> 24) & 0xffff;
        const high = ((((v | 0) >> 16) << 24) >> 24) & 0xffff;
        result = ((high << 16) | low) >>> 0;
      }
      if (rn !== 15) result = (result + this.readReg(rn)) >>> 0;
      this.writeReg(rd, result >>> 0);
      return true;
    }
    if ((word & 0x0fe00070) === 0x07e00050) {
      // UBFX / SBFX: cond 011 1110 ? widthm1 Rd lsb
      const unsigned = ((word >>> 22) & 1) !== 0;
      const widthm1 = (word >>> 16) & 0x1f;
      const rd = (word >>> 12) & 0xf;
      const lsb = (word >>> 7) & 0x1f;
      const rn = word & 0xf;
      const width = widthm1 + 1;
      const value = this.readReg(rn) >>> lsb;
      let result;
      if (unsigned) {
        result = width >= 32 ? value : (value & ((1 << width) - 1));
      } else {
        const shift = 32 - lsb - width;
        result = (((value << shift) | 0) >> (32 - width)) >>> 0;
      }
      this.writeReg(rd, result >>> 0);
      return true;
    }
    if ((word & 0x0fff0ff0) === 0x016f0f10) {
      // CLZ
      const rd = (word >>> 12) & 0xf;
      const rm = word & 0xf;
      let v = this.readReg(rm) >>> 0;
      let count = 0;
      if (v === 0) count = 32;
      else while ((v & 0x80000000) === 0) { count++; v = (v << 1) >>> 0; }
      this.writeReg(rd, count);
      return true;
    }
    void cond;
    void extOp;
    return false;
  }

  // ===== VFP 指令 =====
  execVfpWord(word, pc) {
    const op27_24 = (word >>> 24) & 0xf;
    const cp = (word >>> 8) & 0xf;
    // VFP 访存：vldr/vstr 单字（bits27:24=1101 且 bit21(W)=0 且 cp=1010/1011）
    if (op27_24 === 0xd && ((word >>> 21) & 1) === 0 && (cp === 0xa || cp === 0xb)) {
      const U = ((word >>> 23) & 1) !== 0;
      const D = ((word >>> 22) & 1) !== 0;
      const W = ((word >>> 21) & 1) !== 0;
      const L = ((word >>> 20) & 1) !== 0;
      const rn = (word >>> 16) & 0xf;
      const vdField = (word >>> 12) & 0xf;
      const sz = ((word >>> 8) & 1) !== 0;
      const imm8 = word & 0xff;
      const base = rn === 15 ? ((pc + (this.thumb ? 4 : 8)) & ~3) >>> 0 : this.readReg(rn);
      const offset = imm8 * 4;
      const addr = (U ? base + offset : base - offset) >>> 0;
      void W;
      if (sz) {
        // 双精度访存只是搬 8 个字节的位模式，直接按两个 32 位字在内存与
        // s[] 之间拷贝：原来走 readF64/writeF64 要多做两次 DataView 浮点往返，
        // 而 vldr/vstr 是 3D 场景里出现最多的指令（约两成）。
        const d = (vdField | (D ? 16 : 0)) & 31;
        const lo = d * 2;
        if (L) {
          this.s[lo] = this.memory.readU32(addr);
          this.s[lo + 1] = this.memory.readU32((addr + 4) >>> 0);
        } else {
          this.memory.writeU32(addr, this.s[lo]);
          this.memory.writeU32((addr + 4) >>> 0, this.s[lo + 1]);
        }
      } else {
        const s = (vdField << 1) | (D ? 1 : 0);
        if (L) this.setSReg(s, this.readU32(addr));
        else this.writeU32(addr, this.getSReg(s));
      }
      return;
    }
    // VMOV 核心寄存器 <-> 双精度: EC4x0B10 / EC5x0B10
    if ((word & 0x0fe00fd0) === 0x0c400b10) {
      const toArm = ((word >>> 20) & 1) !== 0;
      const rt2 = (word >>> 16) & 0xf;
      const rt = (word >>> 12) & 0xf;
      const d = (word & 0xf) | (((word >>> 5) & 1) ? 16 : 0);
      if (toArm) {
        this.writeReg(rt, this.getSReg(d * 2));
        this.writeReg(rt2, this.getSReg(d * 2 + 1));
      } else {
        this.setSReg(d * 2, this.readReg(rt));
        this.setSReg(d * 2 + 1, this.readReg(rt2));
      }
      return;
    }
    // VFP load/store multiple（vpush/vpop/vldm/vstm）
    if ((op27_24 === 0xc || op27_24 === 0xd) && (cp === 0xa || cp === 0xb) && ((word >>> 9) & 7) === 5) {
      const P = ((word >>> 24) & 1) !== 0;
      const U = ((word >>> 23) & 1) !== 0;
      const D = ((word >>> 22) & 1) !== 0;
      const W = ((word >>> 21) & 1) !== 0;
      const L = ((word >>> 20) & 1) !== 0;
      const rn = (word >>> 16) & 0xf;
      const vdField = (word >>> 12) & 0xf;
      const sz = ((word >>> 8) & 1) !== 0;
      const imm8 = word & 0xff;
      const count = sz ? (imm8 >>> 1) : imm8;
      const regSize = sz ? 8 : 4;
      const total = count * regSize;
      const base = this.readReg(rn);
      let addr = U ? base : ((base - total) >>> 0);
      if (P === U) addr = (addr + 4) >>> 0;
      const newBase = U ? ((base + total) >>> 0) : ((base - total) >>> 0);
      const firstD = (vdField | (D ? 16 : 0)) & 31;
      const firstS = ((vdField << 1) | (D ? 1 : 0)) & 31;
      if (sz) {
        // 同 vldr/vstr：双精度只搬位模式，按 32 位字在两个方向拷。
        for (let i = 0; i < count; i += 1) {
          const a = (addr + i * 8) >>> 0;
          const lo = (((firstD + i) & 31) * 2) & 63;
          if (L) {
            this.s[lo] = this.memory.readU32(a);
            this.s[lo + 1] = this.memory.readU32((a + 4) >>> 0);
          } else {
            this.memory.writeU32(a, this.s[lo]);
            this.memory.writeU32((a + 4) >>> 0, this.s[lo + 1]);
          }
        }
      } else if (L) {
        for (let i = 0; i < count; i += 1) {
          this.setSReg((firstS + i) & 31, this.readU32((addr + i * 4) >>> 0));
        }
      } else {
        for (let i = 0; i < count; i += 1) {
          this.writeU32((addr + i * 4) >>> 0, this.getSReg((firstS + i) & 31));
        }
      }
      if (W) this.writeReg(rn, newBase);
      return;
    }

    // VMOV 核心寄存器 <-> 单精度: EE0x0A10 / EE1x0A10
    if ((word & 0x0fe00f7f) === 0x0e000a10) {
      const toArm = ((word >>> 20) & 1) !== 0;
      const rt = (word >>> 12) & 0xf;
      const sn = (((word >>> 16) & 0xf) << 1) | ((word >>> 7) & 1);
      if (toArm) this.writeReg(rt, this.getSReg(sn));
      else this.setSReg(sn, this.readReg(rt));
      return;
    }
    // VMRS / VMSR
    if ((word & 0x0f000f10) === 0x0e000a10 && ((word >>> 16) & 0xf) === 1 && ((word >>> 4) & 0xf) === 1) {
      const toArm = ((word >>> 20) & 1) !== 0;
      const rt = (word >>> 12) & 0xf;
      if (toArm) {
        if (rt === 15) {
          // VMRS APSR_nzcv, FPSCR
          this.n = (this.fpscr >>> 31) & 1;
          this.z = (this.fpscr >>> 30) & 1;
          this.c = (this.fpscr >>> 29) & 1;
          this.v = (this.fpscr >>> 28) & 1;
        } else {
          this.writeReg(rt, this.fpscr >>> 0);
        }
      } else {
        this.fpscr = this.readReg(rt) >>> 0;
        this.n = (this.fpscr >>> 31) & 1;
        this.z = (this.fpscr >>> 30) & 1;
        this.c = (this.fpscr >>> 29) & 1;
        this.v = (this.fpscr >>> 28) & 1;
      }
      return;
    }

    // VFP 数据处理空间
    if (op27_24 === 0xe && (cp === 0xa || cp === 0xb)) {
      this.execVfpDataProc(word, pc);
      return;
    }
    this.throwFault(`未实现 VFP 指令 0x${word.toString(16)}`, pc);
  }

  execVfpDataProc(word, pc) {
    const opc1 = ((word >>> 20) & 0xf) & 0xb; // 去掉 D 位(bit22)
    const dBit = (word >>> 22) & 1;
    const vnField = (word >>> 16) & 0xf;
    const vdField = (word >>> 12) & 0xf;
    const sz = ((word >>> 8) & 1) !== 0;
    const nBit = (word >>> 7) & 1;
    const opBit6 = (word >>> 6) & 1;
    const mBit = (word >>> 5) & 1;
    const vmField = word & 0xf;
    const bit4 = (word >>> 4) & 1;

    // 单/双精度寄存器编号映射放到模块级：原来这里每次执行都新建两个箭头函数，
    // VFP 密集的代码（顶点变换）每条浮点指令都要付一次闭包分配。
    const single = vfpRegSingle;
    const double = vfpRegDouble;

    // VMOV immediate: opc1=B, low nibble fields all 0 in bits7:4
    if (opc1 === 0xb && (word & 0xf0) === 0) {
      const imm8 = ((word >>> 16) & 0xf) << 4 | (word & 0xf);
      const sign = (imm8 & 0x80) ? -1 : 1;
      const b6 = (imm8 >>> 6) & 1;
      const exp = ((b6 ? 0 : 1) << 7) | ((b6 ? 0x1f : 0) << 2) | ((imm8 >>> 4) & 3);
      const frac = imm8 & 0xf;
      const value = sign * (1 + frac / 16) * Math.pow(2, exp - 127);
      if (sz) {
        const d = double(vdField, dBit);
        this.setDFromDouble(d, value);
      } else {
        const s = single(vdField, dBit);
        this.setSFromFloat(s, value);
      }
      return;
    }

    // 二元算术运算: vmla/vmls/vnmul/vnmla/vnmls/vmul/vadd/vsub/vdiv
    if (opc1 === 0 || opc1 === 1 || opc1 === 2 || opc1 === 3 || opc1 === 8) {
      const op = opc1 === 0 ? (opBit6 ? 2 : 1)
        : opc1 === 1 ? (opBit6 ? 4 : 3)
          : opc1 === 2 ? (opBit6 ? 6 : 5)
            : opc1 === 3 ? (opBit6 ? 8 : 7)
              : (opBit6 ? 4 : 9);
      if (sz) {
        const vd = double(vdField, dBit);
        const a = this.dToDouble(double(vnField, nBit));
        const b = this.dToDouble(double(vmField, mBit));
        const d = this.dToDouble(vd);
        this.setDFromDouble(vd, vfpBinary(op, a, b, d));
      } else {
        const vd = single(vdField, dBit);
        const a = this.sToFloat(single(vnField, nBit));
        const b = this.sToFloat(single(vmField, mBit));
        const d = this.sToFloat(vd);
        this.setSFromFloat(vd, vfpBinary(op, a, b, d));
      }
      return;
    }

    if (opc1 !== 0xb) {
      this.throwFault(`未实现 VFP 数据指令 0x${word.toString(16)} (opc1=0x${opc1.toString(16)})`, pc);
    }

    const sub = vnField;
    // vmov/vabs/vneg/vsqrt/vcmp/vcvt/vcvt-int
    if (sub === 0 || sub === 1) {
      if (sz) {
        const vd = double(vdField, dBit);
        const vm = double(vmField, mBit);
        if (sub === 0) this.setDFromDouble(vd, nBit ? Math.abs(this.dToDouble(vm)) : this.dToDouble(vm));
        else this.setDFromDouble(vd, nBit ? Math.sqrt(this.dToDouble(vm)) : -this.dToDouble(vm));
      } else {
        const vd = single(vdField, dBit);
        const vm = single(vmField, mBit);
        if (sub === 0) {
          if (nBit) this.setSFromFloat(vd, Math.abs(this.sToFloat(vm)));
          else this.setSReg(vd, this.getSReg(vm));
        } else {
          this.setSFromFloat(vd, nBit ? Math.sqrt(this.sToFloat(vm)) : -this.sToFloat(vm));
        }
      }
      return;
    }
    if (sub === 4 || sub === 5) {
      if (sub === 5) {
        if (sz) this.updateVfpFlags(this.dToDouble(double(vdField, dBit)));
        else this.updateVfpFlags(this.sToFloat(single(vdField, dBit)));
        return;
      }
      let a;
      let b;
      if (sz) {
        a = this.dToDouble(double(vdField, dBit));
        b = this.dToDouble(double(vmField, mBit));
      } else {
        a = this.sToFloat(single(vdField, dBit));
        b = this.sToFloat(single(vmField, mBit));
      }
      if (Number.isNaN(a) || Number.isNaN(b)) this.updateVfpFlags(NaN);
      else this.updateVfpFlags(a === b ? 0 : (a < b ? -1 : 1));
      return;
    }
    if (sub === 7) {
      // single <-> double 转换: sz 表示源寄存器类型
      const src = sz ? double(vmField, mBit) : single(vmField, mBit);
      const value = sz ? this.dToDouble(src) : this.sToFloat(src);
      if (!sz) {
        // f32 -> f64
        const d = double(vdField, dBit);
        this.setDFromDouble(d, value);
      } else {
        // f64 -> f32
        const s = single(vdField, dBit);
        this.setSFromFloat(s, value);
      }
      return;
    }
    if (sub === 8 || sub === 0xc || sub === 0xd) {
      const signed = sub === 8 ? nBit === 1 : sub === 0xd;
      if (sub === 8) {
        // int -> float: 源在单精度寄存器中保存原始位
        const src = single(vmField, mBit);
        const raw = this.getSReg(src);
        const intVal = signed ? (raw | 0) : (raw >>> 0);
        if (sz) this.setDFromDouble(double(vdField, dBit), intVal);
        else this.setSFromFloat(single(vdField, dBit), intVal);
      } else {
        // float -> int: 源在 Vm 指定的浮点精度，结果写入 Vd 单精度寄存器
        const floatVal = sz ? this.dToDouble(double(vmField, mBit)) : this.sToFloat(single(vmField, mBit));
        let intVal;
        if (signed) {
          if (!Number.isFinite(floatVal)) intVal = floatVal > 0 ? 0x7fffffff : -0x80000000;
          else intVal = Math.trunc(floatVal) | 0;
        } else {
          if (!Number.isFinite(floatVal) || floatVal < 0) intVal = 0;
          else if (floatVal >= 0x100000000) intVal = 0xffffffff;
          else intVal = Math.trunc(floatVal) >>> 0;
        }
        const dest = single(vdField, dBit);
        this.setSReg(dest, intVal >>> 0);
      }
      return;
    }
    this.throwFault(`未实现 VFP 数据指令 0x${word.toString(16)} (opc1=0x${opc1.toString(16)} sub=0x${sub.toString(16)})`, pc);
  }
}
