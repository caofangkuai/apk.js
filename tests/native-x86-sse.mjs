/**
 * x86（i386）SSE/SSE2 回归：整数打包运算、移位、洗牌、转换与搬运。
 *
 * 夹具用 clang 交叉编译（`--target=i386-none-elf -march=pentium4`），每个函数
 * 从两块 16 字节输入算出一块 16 字节结果写回输出缓冲；期望值来自 unicorn
 * （UC_ARCH_X86 / UC_MODE_32）执行同一段机器码。
 *
 * 覆盖：paddd/psubd、pcmpeqd、punpcklbw/punpckhdq、pshufd、psrld/pslld/psrad、
 * pmaxsw/pminsw、pmaddwd/pmullw、cvtdq2ps+cvttps2dq、movd/movdqu、shufps、
 * movmskps/pmovmskb、packsswb/packuswb、psubusb、pxor、psrldq。
 *
 * 这些指令在 64 位模式下编码相同（只是多一层 REX 前缀），所以同一份用例同时
 * 锁住了 `execute0F` 里带 66/F3 前缀的分派。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
import { MACHINE } from '../src/native/elf.js';

const CODE_ADDR = 0x20000000;
const OUT_ADDR = 0x20010000;
const IN_A = 0x20010040;
const IN_B = 0x20010080;

const SSE_BLOB = ''
  + '5589e58b45088b4d0c8b55100f10010f100a660ffec10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f'
  + '100a660ffac10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f100a660f76c10f11005dc30f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a660f60c10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f'
  + '100a660f6ac10f11005dc30f1f4400005589e58b45088b4d0c8b55100f1001660f70c01b0f11005dc30f1f8000000000'
  + '5589e58b45088b4d0c8b55100f1001660f72d0050f11005dc30f1f80000000005589e58b45088b4d0c8b55100f100166'
  + '0f72f0030f11005dc30f1f80000000005589e58b45088b4d0c8b55100f10010f100a660fe2c10f11005dc30f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a660feec10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f'
  + '100a660feac10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f100a660ff5c10f11005dc30f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a660fd5c10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f'
  + '5bc0f30f5bc00f11005dc30f1f4400005589e5568b4d088b550c8b7510660f6e02660f7ec089015e5dc3660f1f440000'
  + '5589e58b45088b4d0c8b5510f30f6f01f30f7f005dc3662e0f1f8400000000005589e58b45088b4d0c8b55100f10010f'
  + '100a0fc6c14e0f11005dc30f1f4400005589e5568b4d088b550c8b75100f10020f50c089015e5dc30f1f840000000000'
  + '5589e58b45088b4d0c8b55100f10010f100a660f63c10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f'
  + '100a660f67c10f11005dc30f1f4400005589e58b45088b4d0c8b55100f10010f100a660fd8c10f11005dc30f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a660fefc10f11005dc30f1f4400005589e58b45088b4d0c8b55100f100166'
  + '0f73d8040f11005dc30f1f80000000005589e5568b4d088b550c8b75100f1002660fd7c089015e5dc3';

const SYMS = {
  paddd: 0x000, psubd: 0x020, pcmpeqd: 0x040, punpcklbw: 0x060, punpckhdq: 0x080,
  pshufd: 0x0a0, psrld_imm: 0x0c0, pslld_imm: 0x0e0, psrad_xmm: 0x100, pmaxsw: 0x120,
  pminsw: 0x140, pmaddwd: 0x160, pmullw: 0x180, cvt_roundtrip: 0x1a0, movd_roundtrip: 0x1c0,
  movdqu_copy: 0x1e0, shufps: 0x200, movmskps: 0x220, packsswb: 0x240, packuswb: 0x260,
  psubusb: 0x280, pxor: 0x2a0, psrldq_imm: 0x2c0, pmovmskb: 0x2e0,
};

const A_BYTES = [0x80, 0x01, 0xff, 0x7f, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc];
const B_BYTES = [0x7f, 0x02, 0x01, 0x80, 0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87, 0x98, 0xa9, 0xba, 0xcb];
/** 输出缓冲初值：没被指令写到的字节应与它一致（同时锁住 movd 只写 4 字节等语义）。 */
const INIT_BYTES = Array.from({ length: 16 }, (_, i) => 0xe0 + i);

/** 期望值（unicorn x86 真值）。 */
const EXPECT = {
  paddd: 'ff03000021436587a9cbed0f31547698',
  psubd: '01fffdff010101010101010101010101',
  pcmpeqd: '00000000000000000000000000000000',
  punpcklbw: '807f0102ff017f801110222133324443',
  punpckhdq: '556677885465768799aabbcc98a9bacb',
  pshufd: '99aabbcc55667788112233448001ff7f',
  psrld_imm: '0cf8ff031099210232bb430454dd6506',
  pslld_imm: '000cf8ff88109921a832bb43c854dd65',
  psrad_xmm: '0000000000000000ffffffffffffffff',
  pmaxsw: '7f02ff7f112233445566778899aabbcc',
  pminsw: '80010180102132435465768798a9bacb',
  pmaddwd: '7fbe04c006fd4c16bec4c960b6544b27',
  pmullw: '80beffff1052f6aae41cdaa7d84bde08',
  cvt_roundtrip: '8001ff7f002233448066778880aabbcc',
  movd_roundtrip: '8001ff7fe4e5e6e7e8e9eaebecedeeef',
  movdqu_copy: '8001ff7f112233445566778899aabbcc',
  shufps: '5566778899aabbcc7f02018010213243',
  movmskps: '0c000000e4e5e6e7e8e9eaebecedeeef',
  packsswb: '7f7f7f7f7f8080807f807f7f7f808080',
  packuswb: 'ffffffffff000000ff00ffffff000000',
  psubusb: '0100fe00010101010101010101010101',
  pxor: 'ff03feff010301070103010f01030107',
  psrldq_imm: '112233445566778899aabbcc00000000',
  pmovmskb: '05f80000e4e5e6e7e8e9eaebecedeeef',
};

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE_BLOB));
  runtime.memory.writeBytes(IN_A, Uint8Array.from(A_BYTES));
  runtime.memory.writeBytes(IN_B, Uint8Array.from(B_BYTES));
  for (const [name, offset] of Object.entries(SYMS)) {
    runtime.memory.writeBytes(OUT_ADDR, Uint8Array.from(INIT_BYTES));
    runtime.callNative(MACHINE.I386, CODE_ADDR + offset, [
      { size: 1, value: OUT_ADDR }, { size: 1, value: IN_A }, { size: 1, value: IN_B },
    ], 'V');
    let actual = '';
    for (let i = 0; i < 16; i += 1) actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    assert.equal(actual, EXPECT[name], `x86 ${name} 结果不符：实际 ${actual}`);
  }
}

/**
 * andps/andnps/orps/xorps 是整条 128 位的按位运算。
 *
 * 之前这四条走的是 xmmF32/xmmF64 浮点视图：位模式先被解释成小数，`&`/`|`/`^` 时
 * 再 ToInt32，符号位和尾数都会丢（例如 0x80000000 变成 -2147483648 的整数语义，
 * 写回浮点视图后又变成另一个位模式）。这里用 clang 编译真实的 andps 等指令，
 * 期望值来自 unicorn i386 执行同一段机器码。
 */
const BIT_BLOB = ''
  + '5589e58b45088b4d0c8b55100f10010f100a0f54c10f11005dc3660f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a0f55c10f11005dc3660f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a0f56c10f11005dc3660f1f440000'
  + '5589e58b45088b4d0c8b55100f10010f100a0f57c10f11005dc3';

const BIT_SYMS = { andps: 0x00, andnps: 0x20, orps: 0x40, xorps: 0x60 };
const BIT_EXPECT = {
  andps: '00000100102032405464768098a8bac8',
  andnps: '7f020080000100030001000700010003',
  orps: 'ff03ffff112333475567778f99abbbcf',
  xorps: 'ff03feff010301070103010f01030107',
};

{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(BIT_BLOB));
  runtime.memory.writeBytes(IN_A, Uint8Array.from(A_BYTES));
  runtime.memory.writeBytes(IN_B, Uint8Array.from(B_BYTES));
  for (const [name, offset] of Object.entries(BIT_SYMS)) {
    runtime.memory.writeBytes(OUT_ADDR, Uint8Array.from(INIT_BYTES));
    runtime.callNative(MACHINE.I386, CODE_ADDR + offset, [
      { size: 1, value: OUT_ADDR }, { size: 1, value: IN_A }, { size: 1, value: IN_B },
    ], 'V');
    let actual = '';
    for (let i = 0; i < 16; i += 1) actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    assert.equal(actual, BIT_EXPECT[name], `x86 ${name} 结果不符：实际 ${actual}`);
  }
}

/**
 * SSSE3 / SSE4.1 三字节 opcode（0F 38 / 0F 3A）：pshufb、phaddw/d、pmaddubsw、
 * pabsb、pmulld、pblendw、palignr。机器码由 clang `-msse4.1` 生成，真值来自
 * unicorn i386 执行同一段代码。
 */
const SSE3_BLOB = ''
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3800c1f30f7f005dc390'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3801c1f30f7f005dc390'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3802c1f30f7f005dc390'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3804c1f30f7f005dc390'
  + '5589e58b45088b4d0cf30f6f01660f381cc0f30f7f005dc30f1f840000000000'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3840c8f30f7f085dc390'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3a0ec85af30f7f085dc3'
  + '5589e58b45088b4d108b550cf30f6f02f30f6f09660f3a0fc103f30f7f005dc3';

const SSE3_SYMS = {
  pshufb: 0x00, phaddw: 0x20, phaddd: 0x40, pmaddubsw: 0x60,
  pabsb: 0x80, pmulld: 0xa0, pblendw: 0xc0, palignr: 0xe0,
};
const SSE3_EXPECT = {
  pshufb: 'ccff01008001ff7f1122330000000000',
  phaddw: '7f814466ccee547780824264caec5275',
  phaddd: '912332c4ee1033558f2333c3ec0e3153',
  pmaddubsw: '823f7fc17205c21b224492f61288a2a2',
  pabsb: '8001017f112233445566777867564534',
  pmulld: '80be047f1052e8f4e41cbbe0d84b36b9',
  pblendw: '7f02ff7f102133445566768799aabacb',
  palignr: '80102132435465768798a9bacb8001ff',
};

{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE3_BLOB));
  runtime.memory.writeBytes(IN_A, Uint8Array.from(A_BYTES));
  runtime.memory.writeBytes(IN_B, Uint8Array.from(B_BYTES));
  for (const [name, offset] of Object.entries(SSE3_SYMS)) {
    runtime.memory.writeBytes(OUT_ADDR, Uint8Array.from(INIT_BYTES));
    runtime.callNative(MACHINE.I386, CODE_ADDR + offset, [
      { size: 1, value: OUT_ADDR }, { size: 1, value: IN_A }, { size: 1, value: IN_B },
    ], 'V');
    let actual = '';
    for (let i = 0; i < 16; i += 1) actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    assert.equal(actual, SSE3_EXPECT[name], `x86 ${name} 结果不符：实际 ${actual}`);
  }
}


/** SSE4.1 有/无符号 byte/word/dword 最小/最大值。 */
const SSE4_MINMAX_BLOB = '8b44240c8b4c24088b542404f30f6f02f30f6f09660f3838c8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f3839c8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383ac8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383bc8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383cc8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383dc8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383ec8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f383fc8f30f7f08c3';
const SSE4_MINMAX_SYMS = {
  pminsb: 0x00, pminsd: 0x20, pminuw: 0x40, pminud: 0x60,
  pmaxsb: 0x80, pmaxsd: 0xa0, pmaxuw: 0xc0, pmaxud: 0xe0,
};
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_MINMAX_BLOB));
  const aBytes = [0,1,2,3,0x80,0x7f,0xff,0,0x10,0x20,0x30,0x40,0xfe,0xfd,0xfc,0xfb];
  const bBytes = [0xff,0x80,0x7f,0,0,0x80,0x7f,0xff,0x40,0x30,0x20,0x10,1,2,3,4];
  runtime.memory.writeBytes(IN_A, Uint8Array.from(aBytes));
  runtime.memory.writeBytes(IN_B, Uint8Array.from(bBytes));
  const meta = {
    pminsb: [1, true, true], pminsd: [4, true, true], pminuw: [2, false, true], pminud: [4, false, true],
    pmaxsb: [1, true, false], pmaxsd: [4, true, false], pmaxuw: [2, false, false], pmaxud: [4, false, false],
  };
  for (const [name, off] of Object.entries(SSE4_MINMAX_SYMS)) {
    runtime.callNative(MACHINE.I386, CODE_ADDR + off, [
      { size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR },
    ], 'V');
    const [width, signed, isMin] = meta[name];
    const av = new DataView(Uint8Array.from(aBytes).buffer);
    const bv = new DataView(Uint8Array.from(bBytes).buffer);
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(OUT_ADDR + i);
    const ov = new DataView(actual.buffer);
    const get = (v, i) => width === 1
      ? (signed ? v.getInt8(i) : v.getUint8(i))
      : width === 2
        ? (signed ? v.getInt16(i, true) : v.getUint16(i, true))
        : (signed ? v.getInt32(i, true) : v.getUint32(i, true));
    for (let i = 0; i < 16; i += width) {
      const x = get(av, i), y = get(bv, i);
      const expected = isMin ? Math.min(x, y) : Math.max(x, y);
      const got = get(ov, i);
      assert.equal(got, expected, `x86 ${name} @${i} 结果不符：实际 ${got} 期望 ${expected}`);
    }
  }
}


/** SSE4.1 符号/零扩展搬运（pmovsx / pmovzx）。 */
const SSE4_EXT_BLOB = '8b4424088b4c2404660f382001f30f7f00c390909090909090909090909090908b4424088b4c2404660f382101f30f7f00c390909090909090909090909090908b4424088b4c2404660f382201f30f7f00c390909090909090909090909090908b4424088b4c2404660f382301f30f7f00c390909090909090909090909090908b4424088b4c2404660f382401f30f7f00c390909090909090909090909090908b4424088b4c2404660f382501f30f7f00c390909090909090909090909090908b4424088b4c2404660f383001f30f7f00c390909090909090909090909090908b4424088b4c2404660f383101f30f7f00c390909090909090909090909090908b4424088b4c2404660f383201f30f7f00c390909090909090909090909090908b4424088b4c2404660f383301f30f7f00c390909090909090909090909090908b4424088b4c2404660f383401f30f7f00c390909090909090909090909090908b4424088b4c2404660f383501f30f7f00c3';
const SSE4_EXT_SYMS = {
  pmovsxbw: 0x000, pmovsxbd: 0x020, pmovsxbq: 0x040, pmovsxwd: 0x060, pmovsxwq: 0x080, pmovsxdq: 0x0a0,
  pmovzxbw: 0x0c0, pmovzxbd: 0x0e0, pmovzxbq: 0x100, pmovzxwd: 0x120, pmovzxwq: 0x140, pmovzxdq: 0x160,
};
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_EXT_BLOB));
  const srcBytes = [0x80,0x7f,0xff,0x01,0xfe,0x02,0x00,0x80,0x10,0x20,0x30,0x40,0x50,0x60,0x70,0x80];
  runtime.memory.writeBytes(IN_A, Uint8Array.from(srcBytes));
  const meta = {
    pmovsxbw: [1, 2, 8, true], pmovsxbd: [1, 4, 4, true], pmovsxbq: [1, 8, 2, true],
    pmovsxwd: [2, 4, 4, true], pmovsxwq: [2, 8, 2, true], pmovsxdq: [4, 8, 2, true],
    pmovzxbw: [1, 2, 8, false], pmovzxbd: [1, 4, 4, false], pmovzxbq: [1, 8, 2, false],
    pmovzxwd: [2, 4, 4, false], pmovzxwq: [2, 8, 2, false], pmovzxdq: [4, 8, 2, false],
  };
  const sv = new DataView(Uint8Array.from(srcBytes).buffer);
  for (const [name, off] of Object.entries(SSE4_EXT_SYMS)) {
    runtime.callNative(MACHINE.I386, CODE_ADDR + off, [
      { size: 1, value: IN_A }, { size: 1, value: OUT_ADDR },
    ], 'V');
    const [srcElem, dstElem, count, signed] = meta[name];
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(OUT_ADDR + i);
    const ov = new DataView(actual.buffer);
    for (let i = 0; i < count; i += 1) {
      const raw = srcElem === 1 ? (signed ? sv.getInt8(i) : sv.getUint8(i))
        : srcElem === 2 ? (signed ? sv.getInt16(i * 2, true) : sv.getUint16(i * 2, true))
          : (signed ? sv.getInt32(i * 4, true) : sv.getUint32(i * 4, true));
      const expected = dstElem === 2 ? (signed ? BigInt.asIntN(16, BigInt.asUintN(32, BigInt(raw))) : raw)
        : dstElem === 4 ? (signed ? BigInt.asIntN(32, BigInt(raw)) : raw) : BigInt(raw);
      const got = dstElem === 2 ? (signed ? ov.getInt16(i * 2, true) : ov.getUint16(i * 2, true))
        : dstElem === 4 ? (signed ? ov.getInt32(i * 4, true) : ov.getUint32(i * 4, true))
          : (signed ? ov.getBigInt64(i * 8, true) : ov.getBigUint64(i * 8, true));
      assert.equal(BigInt(got), BigInt(expected), `x86 ${name} lane ${i} 结果不符`);
    }
  }
}


/** SSE4.1 隐式 xmm0 掩码混合：blendvps / blendvpd / pblendvb。 */
const SSE4_BLEND_BLOB = '568b4424148b4c24108b54240c8b7424080f100e0f10120f1001660f3814ca0f11085ec3909090909090909090909090568b4424148b4c24108b54240c8b742408660f100e660f10120f1001660f3815ca660f11085ec3909090909090909090568b4424148b4c24108b54240c8b742408f30f6f0ef30f6f120f1001660f3810caf30f7f085ec3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_BLEND_BLOB));
  const mAddr = IN_B + 0x40;
  const w32 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const w64 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  const r32 = () => Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU32(OUT_ADDR + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  const r64 = () => Array.from({ length: 2 }, (_, i) => { const raw = runtime.memory.readU64(OUT_ADDR + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  const call = (off) => runtime.callNative(MACHINE.I386, CODE_ADDR + off, [
    { size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: mAddr }, { size: 1, value: OUT_ADDR },
  ], 'V');
  w32(IN_A, [1,2,3,4]); w32(IN_B, [10,20,30,40]); w32(mAddr, [-1,0,-1,0]);
  call(0x00); assert.deepEqual(r32(), [10,2,30,4], 'blendvps 结果不符');
  w64(IN_A, [1,2]); w64(IN_B, [10,20]); w64(mAddr, [-1,0]);
  call(0x30); assert.deepEqual(r64(), [10,2], 'blendvpd 结果不符');
  const aBytes = new Uint8Array(16).fill(0x11), bBytes = new Uint8Array(16).fill(0x22);
  const maskBytes = new Uint8Array(16); maskBytes[0] = 0x80; maskBytes[2] = 0x80;
  runtime.memory.writeBytes(IN_A, aBytes); runtime.memory.writeBytes(IN_B, bBytes); runtime.memory.writeBytes(mAddr, maskBytes);
  call(0x60);
  const got = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) got[i] = runtime.memory.readU8(OUT_ADDR + i);
  assert.deepEqual(Array.from(got), Array.from(aBytes, (v, i) => (i === 0 || i === 2) ? 0x22 : v), 'pblendvb 结果不符');
}


/** SSE4.1 roundps / roundpd / roundss / roundsd。 */
const SSE4_ROUND_BLOB = '8b4424088b4c24040f1001660f3a08c0000f1100c390909090909090909090908b4424088b4c2404660f1001660f3a09c001660f1100c39090909090909090908b44240c8b4c24088b5424040f1002660f3a0a01020f1100c3909090909090908b44240c8b4c24088b542404660f1002660f3a0b0103660f1100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_ROUND_BLOB));
  const bAddr = IN_B;
  const wf32 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const wf64 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  const rf32 = () => Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU32(OUT_ADDR + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  const rf64 = () => Array.from({ length: 2 }, (_, i) => { const raw = runtime.memory.readU64(OUT_ADDR + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  wf32(IN_A, [1.5, 2.5, -1.5, -2.5]);
  runtime.callNative(MACHINE.I386, CODE_ADDR, [{ size: 1, value: IN_A }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(rf32(), [2,2,-2,-2], 'roundps 结果不符');
  wf64(IN_A, [1.9, -1.1]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x20, [{ size: 1, value: IN_A }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(rf64(), [1,-2], 'roundpd 结果不符');
  wf32(IN_A, [1.5, 2.5, 3.5, 4.5]); wf32(bAddr, [1.1, 0, 0, 0]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x40, [{ size: 1, value: IN_A }, { size: 1, value: bAddr }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(rf32(), [2, 2.5, 3.5, 4.5], 'roundss 结果不符');
  wf64(IN_A, [1, 2]); wf64(bAddr, [-3.9, 0]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x60, [{ size: 1, value: IN_A }, { size: 1, value: bAddr }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(rf64(), [-3, 2], 'roundsd 结果不符');
}


/** SSE4.1/4.2 杂项：ptest、pcmpgtq、pmuldq、packusdw。 */
const SSE4_MISC_BLOB = '8b44240c8b4c24088b542404f30f6f02f30f6f0931c9660f3817c10f94c18908c39090909090909090909090909090908b44240c8b4c24088b542404f30f6f02f30f6f09660f3837c1f30f7f00c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f3828c8f30f7f08c390908b44240c8b4c24088b542404f30f6f02f30f6f09660f382bc1f30f7f00c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_MISC_BLOB));
  const w128 = (addr, bytes) => runtime.memory.writeBytes(addr, Uint8Array.from(bytes));
  const r128 = () => { const out = new Uint8Array(16); for (let i = 0; i < 16; i += 1) out[i] = runtime.memory.readU8(OUT_ADDR + i); return out; };
  const rU32 = () => runtime.memory.readU32(OUT_ADDR);
  const ptest = (a, b) => {
    w128(IN_A, a); w128(IN_B, b);
    runtime.callNative(MACHINE.I386, CODE_ADDR, [{ size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR }], 'V');
    return rU32();
  };
  assert.equal(ptest(new Array(16).fill(0), new Array(16).fill(0xff)), 1, 'ptest ZF 结果不符');
  assert.equal(ptest(new Array(16).fill(0xff), new Array(16).fill(0xff)), 0, 'ptest 非零结果不符');
  const w64 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setBigInt64(i * 8, BigInt(x), true)); runtime.memory.writeBytes(addr, b); };
  w64(IN_A, [5n, -5n]); w64(IN_B, [3n, 0n]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x30, [{ size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(Array.from({ length: 2 }, (_, i) => runtime.memory.readU64(OUT_ADDR + i * 8)), [0xffffffffffffffffn, 0n], 'pcmpgtq 结果不符');
  const w32 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setInt32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(IN_A, [2, 999, 3, 999]); w32(IN_B, [4, 999, 5, 999]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x50, [{ size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(Array.from({ length: 2 }, (_, i) => runtime.memory.readU64(OUT_ADDR + i * 8)), [8n, 15n], 'pmuldq 结果不符');
  w32(IN_A, [-1, 70000, 100, 65535]); w32(IN_B, [0, 5, -5, 40000]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x70, [{ size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(OUT_ADDR + i * 2)), [0, 65535, 100, 65535, 0, 5, 0, 40000], 'packusdw 结果不符');
}


/** legacy SSE4.1：insertps、extractps、movntdqa。 */
const SSE4_PX_BLOB = '8b44240c8b4c24088b5424040f1002f30f1009660f3a21c1280f1100c39090908b4424048b4008c390909090909090908b4424088b4c24048b49088908c390908b4424088b4c2404660f382a01f30f7f00c390909090909090909090909090908b4424048b4c24080f10010f2b00c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SSE4_PX_BLOB));
  const bAddr = IN_B;
  const w32 = (addr, vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const r32 = (addr, n) => Array.from({ length: n }, (_, i) => runtime.memory.readU32(addr + i * 4));
  w32(IN_A, [1,2,3,4]); w32(bAddr, [99,0,0,0]);
  runtime.callNative(MACHINE.I386, CODE_ADDR, [{ size: 1, value: IN_A }, { size: 1, value: bAddr }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(r32(OUT_ADDR, 4), [1,2,99,0], 'insertps 结果不符');
  w32(IN_A, [1,2,3,4]);
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x30, [{ size: 1, value: IN_A }, { size: 1, value: OUT_ADDR }], 'V');
  assert.equal(runtime.memory.readU32(OUT_ADDR), 3, 'extractps 结果不符');
  runtime.callNative(MACHINE.I386, CODE_ADDR + 0x40, [{ size: 1, value: IN_A }, { size: 1, value: OUT_ADDR }], 'V');
  assert.deepEqual(r32(OUT_ADDR, 4), [1,2,3,4], 'movntdqa 结果不符');
}


/** popcnt / tzcnt / lzcnt（F3 0F B8/BC/BD）。 */
const BITCNT_BLOB = '8b442408f30fb84c24048908c39090908b442408f30fbc4c24048908c39090908b442408f30fbd4c24048908c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(BITCNT_BLOB));
  const call = (off, x) => {
    runtime.callNative(MACHINE.I386, CODE_ADDR + off, [{ size: 1, value: x }, { size: 1, value: OUT_ADDR }], 'V');
    return runtime.memory.readU32(OUT_ADDR);
  };
  assert.equal(call(0x00, 0x0f), 4, 'popcnt(0x0f) 结果不符');
  assert.equal(call(0x00, 0), 0, 'popcnt(0) 结果不符');
  assert.equal(call(0x10, 0x10), 4, 'tzcnt(0x10) 结果不符');
  assert.equal(call(0x10, 0), 32, 'tzcnt(0) 结果不符');
  assert.equal(call(0x20, 0x10), 27, 'lzcnt(0x10) 结果不符');
  assert.equal(call(0x20, 0), 32, 'lzcnt(0) 结果不符');
}


/** F2 0F 38 F0/F1：CRC32C（byte/word/dword）。 */
const CRC32_BLOB = '8b44240c8b4c2404f20f38f04c24088908c390909090909090909090909090908b44240c8b4c240466f20f38f14c24088908c3909090909090909090909090908b44240c8b4c2404f20f38f14c24088908c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(CRC32_BLOB));
  const crcRef = (crc, value, bytes) => {
    let c = crc >>> 0;
    for (let i = 0; i < bytes; i += 1) {
      c ^= (value >>> (i * 8)) & 0xff;
      for (let j = 0; j < 8; j += 1) c = ((c >>> 1) ^ ((c & 1) ? 0x82f63b78 : 0)) >>> 0;
    }
    return c >>> 0;
  };
  const call = (off, crc, value) => {
    runtime.callNative(MACHINE.I386, CODE_ADDR + off, [
      { size: 1, value: crc }, { size: 1, value: value }, { size: 1, value: OUT_ADDR },
    ], 'V');
    return runtime.memory.readU32(OUT_ADDR) >>> 0;
  };
  assert.equal(call(0x00, 0xffffffff, 0x01), crcRef(0xffffffff, 0x01, 1), 'crc32b 结果不符');
  assert.equal(call(0x20, 0xffffffff, 0x1234), crcRef(0xffffffff, 0x1234, 2), 'crc32w 结果不符');
  assert.equal(call(0x40, 0xffffffff, 0x12345678), crcRef(0xffffffff, 0x12345678, 4), 'crc32l 结果不符');
}

console.log('native-x86-sse: ok');
