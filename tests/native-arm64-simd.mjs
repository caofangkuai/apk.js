/**
 * AArch64 Advanced SIMD 回归：几个真实 APK 常用、解释器曾经缺的指令。
 *
 * 夹具用 clang 交叉编译（aarch64，`-march=armv8.2-a+dotprod`），每个函数
 * 读入两块 16 字节输入、写出一块 16 字节结果，期望值是 unicorn（ARM64）
 * 执行同一段机器码得到的字节序列：
 *
 *   cmp_eq/cmp_gt/cmp_hi   CMEQ / CMGT / CMHI（逐元素比较，全 1/全 0）
 *   sub_abd/sub_aba        SABD / SABA（绝对差、绝对差累加）
 *   tbl_lookup/tbx_lookup  TBL / TBX（按索引向量查表，越界分别为 0 / 保留原值）
 *   sadalp                 SADALP（相邻两元素相加后累加到宽一倍的目标 lane）
 *   dot_s                  SDOT（4 个 8 位元素点乘累加到 32 位 lane）
 *
 * 第二份夹具覆盖结构访存：LD1/ST1 的 1/2/4 寄存器与 Q=0 形式、立即数与寄存器
 * 后变址、LD2 拆包 / ST2 打包、LD1R 广播。
 *
 * SDOT 的期望值是按下述定义手写的（unicorn 的 CPU 模型不支持 dotprod，跑不了
 * 这条指令；其余用例的真值都来自 unicorn）。
 *
 * 注意 SABA 是「累加」语义：它读 Vd 的旧值再往上加，所以夹具直接从输出缓冲
 * `ldr q2, [o]` 取累加初值（编译器会把 `memcpy` 出来的局部变量当死存储删掉）。
 * 这也意味着必须有「非零初值」的用例，否则 SABA 与 SABD 的结果无法区分。
 *
 * 这套夹具还顺带锁住了 `sub sp, sp, #imm` / `add xN, sp, #imm` 的语义：A64 里
 * Rn/Rd 编码 31 表示 SP 而不是 XZR，早先解释器把它当成 XZR，导致栈帧根本不调整、
 * 后续 stp/ldr 全落在错误地址上（表现就是函数什么都不写）。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
import { MACHINE } from '../src/native/elf.js';

const CODE_ADDR = 0x20000000;
const OUT_ADDR = 0x20010000;
const IN_A = 0x20010020;
const IN_B = 0x20010040;
const TABLE = 0x20010060;
const INDEX = 0x20010080;

const SIMD_BLOB = ''
  + 'ffc300d12000c03d4100c03de8030091e9830091ea430091e18300ad2001c03d4101c03d028c216e0201803de003c03d0000'
  + '803dffc30091c0035fd6ffc300d12000c03d4100c03de8030091e9830091ea430091e18300ad2001c03d4101c03d0234214e'
  + '0201803de003c03d0000803dffc30091c0035fd6ffc300d12000c03d4100c03de8030091e9830091ea430091e18300ad2001'
  + 'c03d4101c03d0234216e0201803de003c03d0000803dffc30091c0035fd6ffc300d12000c03d4100c03de8030091e9830091'
  + 'ea430091e18300ad2001c03d4101c03d0274214e0201803de003c03d0000803dffc30091c0035fd62000c03d4100c03de103'
  + 'bfade8430091e90300910001c03d2101c03d0200c03d027c214e0200803dff830091c0035fd6ffc300d12000c03d4100c03d'
  + 'e8030091e9830091ea430091e18300ad2001c03d4101c03d0200014e0201803de003c03d0000803dffc30091c0035fd6ffc3'
  + '00d12000c03d4100c03de80300910200c03de9830091ea430091e18300ade203803d2001c03d4101c03d0201c03d0210014e'
  + '0201803de003c03d0000803dffc30091c0035fd6ffc300d12000c03d4100c03de8030091e9830091ea430091e18300ad2001'
  + 'c03d4101c03d0204004f0294814e0201803de003c03d0000803dffc30091c0035fd6ff8300d12000c03d0100c03de8030091'
  + 'e9430091e10300ad2001c03d0101c03d0168204e0101803de003c03d0000803dff830091c0035fd6';

/** 函数偏移：与夹具的符号表一致。 */
const SYMS = {
  cmp_eq: 0x000, cmp_gt: 0x03c, cmp_hi: 0x078, sub_abd: 0x0b4, sub_aba: 0x0f0,
  tbl_lookup: 0x120, tbx_lookup: 0x15c, dot_s: 0x1a4, sadalp: 0x1e4,
};

const A_BYTES = [0x80, 0xff, 0x7f, 0x01, 0x00, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x0f, 0xf0, 0x05, 0x99];
const B_BYTES = [0x7f, 0xff, 0x80, 0x00, 0x01, 0x11, 0x21, 0x31, 0x41, 0x51, 0x61, 0x71, 0x10, 0xef, 0x04, 0x9a];
const TABLE_BYTES = Array.from({ length: 16 }, (_, i) => 0x10 + i);
const INDEX_BYTES = [0, 15, 16, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 14];
const OUT_BYTES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];

/** 期望值（unicorn ARM64 真值；SDOT 见文件头说明）。 */
const EXPECT = {
  cmp_eq: '00ff0000000000000000000000000000',
  cmp_gt: '0000ffff000000000000000000ffff00',
  cmp_hi: 'ff0000ff000000000000000000ffff00',
  sub_abd: 'ff00ff01010101010101010101010101',
  sub_aba: '00020205060708090a0b0c0d0e0f1011',
  tbl_lookup: '00000080ff0000000000000000000000',
  tbx_lookup: '01020380ff060708090a0b0c0d0e0010',
  dot_s: '0181ffff600e0000607f00001e2b0000',
  // 下面这条是「累加初值 = 1..8」的 16 位累加器结果（见用例里的 sadalpInitial）。
  sadalp: '80ff8200130054009500d6000600a6ff',
};

const TABLE_EXPECT = {
  tbl_lookup: '101f00001112131415161718191a1b1e',
  tbx_lookup: '101f03041112131415161718191a1b1e',
};

// ---- 结构访存（LD1/ST1、LD2/ST2、LD1R）----
// 另一份夹具，输入是 64 字节递增序列，每个函数把结果写回独立的输出缓冲。
const LDST_CODE = 0x20000000;
const LDST_OUT = 0x20020000;
const LDST_IN = 0x20020200;
const LDST_STEP = 24;

const LDST_BLOB = ''
  + '2070404c0070004cc0035fd62070400c0070004cc0035fd62074404c0074004cc0035fd62078404c0078004cc0035fd6207c'
  + '404c007c004cc0035fd620a0404c00a0004cc0035fd62020404c0020004cc0035fd6e80301aa0071df4c0070004c080101cb'
  + '080800f9c0035fd6e80301aa0071c24c0070004c080101cb080800f9c0035fd620a0404c0080004cc0035fd62080404c0840'
  + '00910070004c0171004cc0035fd620c0404d0070004cc0035fd6';

const LDST_SYMS = {
  ld1_16b: 0x000, ld1_8b: 0x00c, ld1_8h: 0x018, ld1_4s: 0x024, ld1_2d: 0x030,
  ld1_pair: 0x03c, ld1_quad: 0x048, ld1_post: 0x054, ld1_post_reg: 0x06c,
  st2_pack: 0x084, ld2_unpack: 0x090, ld1r_rep: 0x0a4,
};

/** 每个用例的输出字节数（后两个 8 字节是函数写回的「后变址增量」）。 */
const LDST_LEN = {
  ld1_16b: 16, ld1_8b: 16, ld1_8h: 16, ld1_4s: 16, ld1_2d: 16, ld1_pair: 32,
  ld1_quad: 64, ld1_post: 24, ld1_post_reg: 24, st2_pack: 32, ld2_unpack: 32, ld1r_rep: 16,
};

/** 真值同样来自 unicorn（与上面 SIMD 用例一致）。 */
const LDST_EXPECT = {
  ld1_16b: '052a4f7499bee3082d52779cc1e60b30',
  ld1_8b: '052a4f7499bee3080000000000000000',
  ld1_8h: '052a4f7499bee3082d52779cc1e60b30',
  ld1_4s: '052a4f7499bee3082d52779cc1e60b30',
  ld1_2d: '052a4f7499bee3082d52779cc1e60b30',
  ld1_pair: '052a4f7499bee3082d52779cc1e60b30557a9fc4e90e33587da2c7ec11365b80',
  ld1_quad: '052a4f7499bee3082d52779cc1e60b30557a9fc4e90e33587da2c7ec11365b80'
    + 'a5caef14395e83a8cdf2173c6186abd0f51a3f6489aed3f81d42678cb1d6fb20',
  ld1_post: '052a4f7499bee3082d52779cc1e60b301000000000000000',
  ld1_post_reg: '052a4f7499bee3082d52779cc1e60b301800000000000000',
  st2_pack: '05552a7a4f9f74c499e9be0ee33308582d7d52a277c79cecc111e6360b5b3080',
  ld2_unpack: '054f99e32d77c10b559fe9337dc7115b2a74be08529ce6307ac40e58a2ec3680',
  ld1r_rep: '05050505050505050505050505050505',
};


function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (value) => (value >>> 0).toString(16).padStart(2, '0')).join('');
}

function createRuntime() {
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(SIMD_BLOB));
  runtime.memory.writeBytes(IN_A, Uint8Array.from(A_BYTES));
  runtime.memory.writeBytes(IN_B, Uint8Array.from(B_BYTES));
  runtime.memory.writeBytes(TABLE, Uint8Array.from(TABLE_BYTES));
  runtime.memory.writeBytes(INDEX, Uint8Array.from(INDEX_BYTES));
  return runtime;
}

function readOut(runtime) {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = runtime.memory.readU8(OUT_ADDR + i);
  return bytes;
}

function callFunc(runtime, name, sourceA, sourceB, initial = OUT_BYTES) {
  runtime.memory.writeBytes(OUT_ADDR, Uint8Array.from(initial));
  runtime.callNative(MACHINE.AARCH64, CODE_ADDR + SYMS[name], [
    { size: 1, value: OUT_ADDR }, { size: 1, value: sourceA }, { size: 1, value: sourceB },
  ], 'V');
  return readOut(runtime);
}

{
  const runtime = createRuntime();
  for (const name of ['cmp_eq', 'cmp_gt', 'cmp_hi', 'sub_abd', 'sub_aba', 'dot_s']) {
    const actual = bytesToHex(callFunc(runtime, name, IN_A, IN_B));
    assert.equal(actual, EXPECT[name], `aarch64 ${name} 结果不符：实际 ${actual}`);
  }
  // SABA 是累加：换一组与 |a-b| 无关的初值，结果必须是「初值 + 绝对差」（按 8 位回绕）
  const sabaInitial = [0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0, 0xff];
  const sabaHex = bytesToHex(callFunc(runtime, 'sub_aba', IN_A, IN_B, sabaInitial));
  assert.equal(sabaHex, '0f202f415161718191a1b1c1d1e1f100', `aarch64 sub_aba（带初值）结果不符：实际 ${sabaHex}`);

  // TBL/TBX：索引向量换成自己的表与索引
  for (const name of ['tbl_lookup', 'tbx_lookup']) {
    const actual = bytesToHex(callFunc(runtime, name, TABLE, INDEX));
    assert.equal(actual, TABLE_EXPECT[name], `aarch64 ${name}（查表）结果不符：实际 ${actual}`);
  }

  // SADALP：初值是 1..8 的 16 位累加器
  const sadalpInitial = [1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 8, 0];
  const sadalpHex = bytesToHex(callFunc(runtime, 'sadalp', IN_A, IN_B, sadalpInitial));
  assert.equal(sadalpHex, EXPECT.sadalp, `aarch64 sadalp 结果不符：实际 ${sadalpHex}`);
}

{
  // 结构访存：LD1 的 1/2/4 寄存器与 Q=0 形式、后变址（立即数/寄存器）、
  // LD2 的拆包与 ST2 的打包、LD1R 的广播。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  runtime.memory.writeBytes(LDST_CODE, hexToBytes(LDST_BLOB));
  const input = Array.from({ length: 64 }, (_, i) => (i * 37 + 5) & 0xff);
  runtime.memory.writeBytes(LDST_IN, Uint8Array.from(input));
  for (const [name, offset] of Object.entries(LDST_SYMS)) {
    runtime.memory.writeBytes(LDST_OUT, new Uint8Array(LDST_LEN[name]).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, LDST_CODE + offset, [
      { size: 1, value: LDST_OUT }, { size: 1, value: LDST_IN }, { size: 1, value: LDST_STEP },
    ], 'V');
    let actual = '';
    for (let i = 0; i < LDST_LEN[name]; i += 1) {
      actual += (runtime.memory.readU8(LDST_OUT + i) >>> 0).toString(16).padStart(2, '0');
    }
    assert.equal(actual, LDST_EXPECT[name], `aarch64 ${name} 结果不符：实际 ${actual}`);
  }
}


{
  // SSHLL/USHLL（向量长位移）：源 16 位选择低/高 64 位，扩展到 32 位。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20030000;
  const inAddr = 0x20030200;
  const outAddr = 0x20030080;
  const blob = '2000c03d00a4120f0000803dc0035fd62000c03d00a4124f0000803dc0035fd62000c03d00a4122f0000803dc0035fd62000c03d00a4126f0000803dc0035fd6';
  runtime.memory.writeBytes(codeAddr, hexToBytes(blob));
  const src = new Uint8Array(16); const sv = new DataView(src.buffer);
  [-2, 3, -4, 5, 6, -7, 8, 9].forEach((v, i) => sv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, src);
  const expectBytes = (values, unsigned = false) => {
    const b = new Uint8Array(16); const dv = new DataView(b.buffer);
    values.forEach((v, i) => unsigned ? dv.setUint32(i * 4, v >>> 0, true) : dv.setInt32(i * 4, v, true));
    return bytesToHex(b);
  };
  const cases = [
    [0x00, expectBytes([-8, 12, -16, 20])],
    [0x10, expectBytes([24, -28, 32, 36])],
    [0x20, expectBytes([262136, 12, 262128, 20], true)],
    [0x30, expectBytes([24, 262116, 32, 36], true)],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected, `aarch64 长位移 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SHL / SSHR / USHR（向量立即数移位），16 位元素、移位量 2。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20031000;
  const inAddr = 0x20031200;
  const outAddr = 0x20031080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d0054124f0000803dc0035fd62000c03d00041e4f0000803dc0035fd62000c03d00041e6f0000803dc0035fd6'));
  const src = new Uint8Array(16); const sv = new DataView(src.buffer);
  [-2, 3, -4, 5, 6, -7, 8, 9].forEach((v, i) => sv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, src);
  const expectBytes = (values, unsigned = false) => {
    const b = new Uint8Array(16); const dv = new DataView(b.buffer);
    values.forEach((v, i) => unsigned ? dv.setUint16(i * 2, v, true) : dv.setInt16(i * 2, v, true));
    return bytesToHex(b);
  };
  const cases = [
    [0x00, expectBytes([-8, 12, -16, 20, 24, -28, 32, 36])],
    [0x10, expectBytes([-1, 0, -1, 1, 1, -2, 2, 2])],
    [0x20, expectBytes([16383, 0, 16383, 1, 1, 16382, 2, 2], true)],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected, `aarch64 立即数移位 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // 向量 NEG / ABS / MVN。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20032000;
  const inAddr = 0x20032200;
  const outAddr = 0x20032080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d00b8606e0000803dc0035fd62000c03d00b8604e0000803dc0035fd62000c03d0058206e0000803dc0035fd6'));
  const src = new Uint8Array(16); const sv = new DataView(src.buffer);
  [-2, 3, -4, 5, 6, -7, 8, 9].forEach((v, i) => sv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, src);
  const expect16 = (values) => {
    const b = new Uint8Array(16); const dv = new DataView(b.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    return bytesToHex(b);
  };
  const mvn = bytesToHex(src.map((v) => v ^ 0xff));
  const cases = [
    [0x00, expect16([2, -3, 4, -5, -6, 7, -8, -9])],
    [0x10, expect16([2, 3, 4, 5, 6, 7, 8, 9])],
    [0x20, mvn],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected, `aarch64 NEG/ABS/MVN 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SHRN / RSHRN（窄化右移），16→8 位、移位量 2，输出低 64 位。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20033000;
  const inAddr = 0x20033200;
  const outAddr = 0x20033080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d00840e0f000000fdc0035fd62000c03d008c0e0f000000fdc0035fd6'));
  const src = new Uint8Array(16); const sv = new DataView(src.buffer);
  [0xffff, 3, 0xfffc, 5, 6, 0xfff9, 8, 9].forEach((v, i) => sv.setUint16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, src);
  const expected = [bytesToHex(Uint8Array.from([0xff, 0, 0xff, 1, 1, 0xfe, 2, 2])),
    bytesToHex(Uint8Array.from([0, 1, 0xff, 1, 2, 0xfe, 2, 2]))];
  [0x00, 0x10].forEach((offset, index) => {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const actual = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected[index], `aarch64 SHRN/RSHRN 0x${offset.toString(16)} 结果不符`);
  });
}


{
  // REV32 / REV64 / REV16 / CNT（字节向量）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20034000;
  const inAddr = 0x20034200;
  const outAddr = 0x20034080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d0008206e0000803dc0035fd62000c03d0008204e0000803dc0035fd62000c03d0018204e0000803dc0035fd62000c03d0058204e0000803dc0035fd6'));
  const input = Uint8Array.from({ length: 16 }, (_, i) => i);
  runtime.memory.writeBytes(inAddr, input);
  const expected = [
    '03020100070605040b0a09080f0e0d0c', // REV32
    '07060504030201000f0e0d0c0b0a0908', // REV64
    '010003020504070609080b0a0d0c0f0e', // REV16
    '00010102010202030102020302030304', // CNT
  ];
  [0x00, 0x10, 0x20, 0x30].forEach((offset, index) => {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected[index], `aarch64 REV/CNT 0x${offset.toString(16)} 结果不符`);
  });
}


{
  // EXT：从 Vn:Vm 拼接的 32 字节中抽取 16 字节。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20035000;
  const aAddr = 0x20035200;
  const bAddr = 0x20035210;
  const outAddr = 0x20035080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0028016e0000803dc0035fd6'));
  runtime.memory.writeBytes(aAddr, Uint8Array.from({ length: 16 }, (_, i) => i));
  runtime.memory.writeBytes(bAddr, Uint8Array.from({ length: 16 }, (_, i) => i + 16));
  runtime.callNative(MACHINE.AARCH64, codeAddr, [
    { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
  ], 'V');
  const actual = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
  assert.equal(bytesToHex(actual), '05060708090a0b0c0d0e0f1011121314', 'aarch64 EXT 结果不符');
}


{
  // SQADD/UQADD/SQSUB/UQSUB：16 位有符号/无符号饱和加减。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20036000;
  const aAddr = 0x20036200;
  const bAddr = 0x20036210;
  const outAddr = 0x20036080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d000c614e0000803dc0035fd62000c03d4100c03d000c616e0000803dc0035fd62000c03d4100c03d002c614e0000803dc0035fd62000c03d4100c03d002c616e0000803dc0035fd6'));
  const a = new Uint8Array(16); const av = new DataView(a.buffer);
  [30000, -30000, 100, -100, 32767, -32768, 20000, 20000].forEach((v, i) => av.setInt16(i * 2, v, true));
  const b = new Uint8Array(16); const bv = new DataView(b.buffer);
  [10000, -10000, 200, 300, 1, -1, 20000, -20000].forEach((v, i) => bv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(aAddr, a);
  runtime.memory.writeBytes(bAddr, b);
  const expect16 = (values, unsigned = false) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => unsigned ? dv.setUint16(i * 2, v, true) : dv.setInt16(i * 2, v, true));
    return bytesToHex(buf);
  };
  const cases = [
    [0x00, expect16([32767, -32768, 300, 200, 32767, -32768, 32767, 0])],
    [0x14, expect16([40000, 65535, 300, 65535, 32768, 65535, 40000, 65535], true)],
    [0x28, expect16([20000, -20000, -100, -400, 32766, -32767, 0, 32767])],
    [0x3c, expect16([20000, 0, 0, 65136, 32766, 0, 0, 0], true)],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), expected, `aarch64 饱和加减 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // 浮点向量 FABS / FNEG / FSQRT（32 位）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20037000;
  const inAddr = 0x20037200;
  const outAddr = 0x20037080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d00f8a04e0000803dc0035fd62000c03d00f8a06e0000803dc0035fd62000c03d00f8a16e0000803dc0035fd6'));
  const writeF32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  const readHex = () => {
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    return bytesToHex(actual);
  };
  const expectF32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    return bytesToHex(buf);
  };
  for (const [offset, values, expected] of [
    [0x00, [-1.5, 2.5, -3.5, 4.5], expectF32([1.5, 2.5, 3.5, 4.5])],
    [0x10, [-1.5, 2.5, -3.5, 4.5], expectF32([1.5, -2.5, 3.5, -4.5])],
    [0x20, [1, 4, 9, 16], expectF32([1, 2, 3, 4])],
  ]) {
    writeF32(values);
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.equal(readHex(), expected, `aarch64 浮点向量 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // BSL / BIT / BIF（按位选择/插入）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20038000;
  const aAddr = 0x20038200;
  const bAddr = 0x20038220;
  const outAddr = 0x20038080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('410840ad2000c03d201c626e0000803dc0035fd6410840ad2000c03d201ca26e0000803dc0035fd6410840ad2000c03d201ce26e0000803dc0035fd6'));
  const a = Uint8Array.from([0x0f, 0xf0, 0xaa, 0x55, 0x33, 0xcc, 0x00, 0xff, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0]);
  const x = Uint8Array.from({ length: 16 }, (_, i) => (i * 37 + 5) & 0xff);
  const y = Uint8Array.from({ length: 16 }, (_, i) => (i * 19 + 0x80) & 0xff);
  runtime.memory.writeBytes(aAddr, a);
  const b = new Uint8Array(32); b.set(x, 0); b.set(y, 16);
  runtime.memory.writeBytes(bAddr, b);
  const expected = [
    Uint8Array.from(a, (v, i) => ((v & x[i]) | (~v & y[i])) & 0xff),
    Uint8Array.from(a, (v, i) => ((v & ~x[i]) | (y[i] & x[i])) & 0xff),
    Uint8Array.from(a, (v, i) => ((v & x[i]) | (y[i] & ~x[i])) & 0xff),
  ];
  [0x00, 0x14, 0x28].forEach((offset, index) => {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    assert.equal(bytesToHex(actual), bytesToHex(expected[index]), `aarch64 BSL/BIT/BIF 0x${offset.toString(16)} 结果不符`);
  });
}


{
  // FMLA / FMLS（32 位浮点向量）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20039000;
  const outAddr = 0x20039080;
  const aAddr = 0x20039200;
  const bAddr = 0x20039210;
  runtime.memory.writeBytes(codeAddr, hexToBytes('0000c03d2100c03d4200c03d40cc214e0000803dc0035fd60000c03d2100c03d4200c03d40cca14e0000803dc0035fd6'));
  const writeF32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeF32(aAddr, [1, 2, 3, 4]);
  writeF32(bAddr, [5, 6, 7, 8]);
  for (const [offset, expected] of [
    [0x00, [15, 32, 51, 72]],
    [0x18, [5, 8, 9, 8]],
  ]) {
    writeF32(outAddr, [10, 20, 30, 40]);
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    const got = Array.from({ length: 4 }, (_, i) => {
      const raw = runtime.memory.readU32(outAddr + i * 4);
      const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
      return new DataView(t.buffer).getFloat32(0, true);
    });
    assert.deepEqual(got, expected, `aarch64 FMLA/FMLS 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // 浮点向量算术与比较：FADD/FSUB/FMUL/FDIV/FMAX/FMIN + FCMEQ/FCMGE/FCMGT。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const opsCode = 0x2003a000;
  const maxCode = 0x2003a080;
  const cmpCode = 0x2003a100;
  const outAddr = 0x2003a200;
  const aAddr = 0x2003a300;
  const bAddr = 0x2003a310;
  runtime.memory.writeBytes(opsCode, hexToBytes('2000c03d4100c03d00d4a14e0000803dc0035fd62000c03d4100c03d00dc216e0000803dc0035fd62000c03d4100c03d00fc216e0000803dc0035fd6'));
  runtime.memory.writeBytes(maxCode, hexToBytes('2000c03d4100c03d00f4214e0000803dc0035fd62000c03d4100c03d00f4a14e0000803dc0035fd62000c03d4100c03d00d4214e0000803dc0035fd6'));
  runtime.memory.writeBytes(cmpCode, hexToBytes('2000c03d4100c03d00e4214e0000803dc0035fd62000c03d4100c03d00e4a16e0000803dc0035fd62000c03d4100c03d00e4216e0000803dc0035fd6'));
  const writeF32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readF32 = () => Array.from({ length: 4 }, (_, i) => {
    const raw = runtime.memory.readU32(outAddr + i * 4);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  });
  const expectU32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0, true));
    return bytesToHex(buf);
  };
  const readHex = () => {
    const actual = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    return bytesToHex(actual);
  };
  writeF32(aAddr, [1, 2, 3, 4]);
  writeF32(bAddr, [2, 2, 2, 2]);
  const fpCases = [
    [opsCode + 0x00, [-1, 0, 1, 2]],
    [opsCode + 0x14, [2, 4, 6, 8]],
    [opsCode + 0x28, [0.5, 1, 1.5, 2]],
    [maxCode + 0x00, [2, 2, 3, 4]],
    [maxCode + 0x14, [1, 2, 2, 2]],
    [maxCode + 0x28, [3, 4, 5, 6]],
  ];
  for (const [addr, expected] of fpCases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readF32(), expected, `aarch64 浮点算术 0x${(addr & 0xff).toString(16)} 结果不符`);
  }
  const cmpCases = [
    [cmpCode + 0x00, [0, 0xffffffff, 0, 0]],
    [cmpCode + 0x14, [0, 0, 0xffffffff, 0xffffffff]],
    [cmpCode + 0x28, [0, 0xffffffff, 0xffffffff, 0xffffffff]],
  ];
  for (const [addr, expected] of cmpCases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.equal(readHex(), expectU32(expected), `aarch64 浮点比较 0x${(addr & 0xff).toString(16)} 结果不符`);
  }
}


{
  // ADDP：32 位与 16 位元素的两两相邻相加。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2003b000;
  const aAddr = 0x2003b200;
  const bAddr = 0x2003b210;
  const outAddr = 0x2003b080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00bca14e0000803dc0035fd62000c03d4100c03d00bc614e0000803dc0035fd6'));
  const writeI32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readI32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readI32(outAddr + i * 4));
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  writeI32(aAddr, [1, 2, 3, 4]);
  writeI32(bAddr, [10, 20, 30, 40]);
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr, [
    { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
  ], 'V');
  assert.deepEqual(readI32(), [3, 7, 30, 70], 'aarch64 ADDP 32 位结果不符');
  writeI16(aAddr, [1, 2, 3, 4, 5, 6, 7, 8]);
  writeI16(bAddr, [10, 20, 30, 40, 50, 60, 70, 80]);
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr + 0x14, [
    { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
  ], 'V');
  assert.deepEqual(readI16(), [3, 7, 11, 15, 30, 70, 110, 150], 'aarch64 ADDP 16 位结果不符');
}


{
  // FCVTZS/FCVTZU/SCVTF/UCVTF：32 位浮点与整数互转。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2003c000;
  const inAddr = 0x2003c200;
  const outAddr = 0x2003c080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d00b8a14e0000803dc0035fd62000c03d00b8a16e0000803dc0035fd62000c03d00d8214e0000803dc0035fd62000c03d00d8216e0000803dc0035fd6'));
  const writeF32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  const writeI32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  const readI32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readI32(outAddr + i * 4));
  const readF32 = () => Array.from({ length: 4 }, (_, i) => {
    const raw = runtime.memory.readU32(outAddr + i * 4);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  });
  const calls = [
    [0x00, () => writeF32([1.9, -2.9, 3.1, -4.8]), readI32, [1, -2, 3, -4]],
    [0x10, () => writeF32([1.9, 2.9, 3.1, 4.8]), readI32, [1, 2, 3, 4]],
    [0x20, () => writeI32([1, -2, 3, -4]), readF32, [1, -2, 3, -4]],
    [0x30, () => writeI32([1, 2, 3, 4]), readF32, [1, 2, 3, 4]],
  ];
  for (const [offset, prepare, read, expected] of calls) {
    prepare();
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 向量转换 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // FRINTN / FRINTP / FRINTM / FRINTZ / FRINTA（32 位浮点取整）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2003d000;
  const inAddr = 0x2003d200;
  const outAddr = 0x2003d080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d0088214e0000803dc0035fd62000c03d0088a14e0000803dc0035fd62000c03d0098214e0000803dc0035fd62000c03d0098a14e0000803dc0035fd62000c03d0088216e0000803dc0035fd6'));
  const writeF32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  const readF32 = () => Array.from({ length: 4 }, (_, i) => {
    const raw = runtime.memory.readU32(outAddr + i * 4);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  });
  const cases = [
    [0x00, [2.5, -2.5, 3.5, -3.5], [2, -2, 4, -4]],
    [0x10, [2.1, -2.1, 2.9, -2.9], [3, -2, 3, -2]],
    [0x20, [2.1, -2.1, 2.9, -2.9], [2, -3, 2, -3]],
    [0x30, [2.1, -2.1, 2.9, -2.9], [2, -2, 2, -2]],
    [0x40, [2.5, -2.5, 2.1, -2.9], [3, -3, 2, -3]],
  ];
  for (const [offset, values, expected] of cases) {
    writeF32(values);
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(readF32(), expected, `aarch64 FRINT 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SADDLP / UADDLP：相邻元素相加并扩展到 32 位。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2003e000;
  const inAddr = 0x2003e200;
  const outAddr = 0x2003e080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d0028604e0000803dc0035fd62000c03d0028606e0000803dc0035fd6'));
  const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
  [-2, 3, -4, 5, 6, -7, 8, 9].forEach((v, i) => dv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, buf);
  const readI32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readI32(outAddr + i * 4));
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr, [
    { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
  ], 'V');
  assert.deepEqual(readI32(), [1, 1, -1, 17], 'aarch64 SADDLP 结果不符');
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr + 0x10, [
    { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
  ], 'V');
  assert.deepEqual(readI32(), [65537, 65537, 65535, 17], 'aarch64 UADDLP 结果不符');
}


{
  // SMAXP / SMINP / UMAXP / UMINP：相邻两元素取最值。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2003f000;
  const aAddr = 0x2003f200;
  const bAddr = 0x2003f210;
  const outAddr = 0x2003f080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00a4614e0000803dc0035fd62000c03d4100c03d00ac614e0000803dc0035fd62000c03d4100c03d00a4616e0000803dc0035fd62000c03d4100c03d00ac616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, 5, 3, 2, -4, -1, 7, -8]);
  writeI16(bAddr, [2, 4, 6, -3, -5, 0, 8, -9]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [5, 3, -1, 7, 4, 6, 0, 8]],
    [0x14, readI16, [1, 2, -4, -8, 2, -3, -5, -9]],
    [0x28, readU16, [5, 3, 65535, 65528, 4, 65533, 65531, 65527]],
    [0x3c, readU16, [1, 2, 65532, 7, 2, 6, 0, 8]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 SMAXP/SMINP 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // ADDHN：16→8 与 32→16 相加后取高半窄化。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20040000;
  const aAddr = 0x20040200;
  const bAddr = 0x20040210;
  const outAddr = 0x20040080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d2040200e000000fdc0035fd62000c03d4100c03d2040600e000000fdc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const writeI32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readHex8 = () => {
    const actual = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    return bytesToHex(actual);
  };
  writeI16(aAddr, [0x1234, 0x0100, 0xffff, 0x8000, 0x7fff, 0x00ff, 0x0001, 0x4000]);
  writeI16(bAddr, [0x0100, 0x0200, 0x0002, 0x8000, 0x0001, 0x0001, 0xffff, 0x4000]);
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr, [
    { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
  ], 'V');
  assert.equal(readHex8(), '1303000080010080', 'aarch64 ADDHN 16→8 结果不符');
  writeI32(aAddr, [0x00012345, 0x80000000, 0x00010000, 0xffffffff]);
  writeI32(bAddr, [0x00010000, 0x80000000, 0x00020000, 0x00000002]);
  runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
  runtime.callNative(MACHINE.AARCH64, codeAddr + 0x14, [
    { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
  ], 'V');
  assert.equal(readHex8(), '0200000003000000', 'aarch64 ADDHN 32→16 结果不符');
}


{
  // SUBHN / RSUBHN / RADDHN（16→8 窄化）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20041000;
  const aAddr = 0x20041200;
  const bAddr = 0x20041210;
  const outAddr = 0x20041080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0060210e000000fdc0035fd62000c03d4100c03d0060212e000000fdc0035fd62000c03d4100c03d0040212e000000fdc0035fd6'));
  const writeU16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readHex8 = () => {
    const actual = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) actual[i] = runtime.memory.readU8(outAddr + i);
    return bytesToHex(actual);
  };
  writeU16(aAddr, [0x3000, 0x0001, 0x0000, 0x8000, 0x1234, 0x7fff, 0x0002, 0xffff]);
  writeU16(bAddr, [0x1000, 0x0002, 0x0001, 0x8000, 0x1111, 0x0001, 0x0003, 0xffff]);
  const cases = [
    [0x00, '20ffff00017fff00'],
    [0x14, '2000000001800000'],
    [0x28, '4000000023800000'],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.equal(readHex8(), expected, `aarch64 SUBHN/RSUBHN/RADDHN 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SQDMULH / SQRDMULH：16 位有符号饱和加倍乘高位。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20042000;
  const aAddr = 0x20042200;
  const bAddr = 0x20042210;
  const outAddr = 0x20042080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00b4614e0000803dc0035fd62000c03d4100c03d00b4616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [128, -128, 32767, -32768, 1000, 16384, 0, 32767]);
  writeI16(bAddr, [128, 128, 32767, -32768, -32768, 16384, 123, 1]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const cases = [
    [0x00, [0, -1, 32766, 32767, -1000, 8192, 0, 0]],
    [0x14, [1, 0, 32766, 32767, -1000, 8192, 0, 1]],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readI16(), expected, `aarch64 SQDMULH/SQRDMULH 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // FMAXP / FMINP / FMAXNMP / FMINNMP（32 位浮点相邻取最值）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20043000;
  const aAddr = 0x20043200;
  const bAddr = 0x20043210;
  const outAddr = 0x20043080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00f4216e0000803dc0035fd62000c03d4100c03d00f4a16e0000803dc0035fd62000c03d4100c03d00c4216e0000803dc0035fd62000c03d4100c03d00c4a16e0000803dc0035fd6'));
  const writeF32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readF32 = () => Array.from({ length: 4 }, (_, i) => {
    const raw = runtime.memory.readU32(outAddr + i * 4);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  });
  writeF32(aAddr, [1, 5, -4, -1]);
  writeF32(bAddr, [2, 4, -5, 0]);
  const cases = [
    [0x00, [5, -1, 4, 0]],
    [0x14, [1, -4, 2, -5]],
    [0x28, [5, -1, 4, 0]],
    [0x3c, [1, -4, 2, -5]],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readF32(), expected, `aarch64 FMAXP/FMINP 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // FADDP / FABD（32 位浮点）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20044000;
  const aAddr = 0x20044200;
  const bAddr = 0x20044210;
  const outAddr = 0x20044080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00d4216e0000803dc0035fd62000c03d4100c03d00d4a16e0000803dc0035fd6'));
  const writeF32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const readF32 = () => Array.from({ length: 4 }, (_, i) => {
    const raw = runtime.memory.readU32(outAddr + i * 4);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  });
  writeF32(aAddr, [1, 5, -4, -1]);
  writeF32(bAddr, [2, 4, -5, 0]);
  const cases = [
    [0x00, [6, -5, 6, -5]],
    [0x14, [1, 1, 1, 1]],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readF32(), expected, `aarch64 FADDP/FABD 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // FMAXV / FMINV / FMAXNMV / FMINNMV（32 位浮点归约）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20045000;
  const inAddr = 0x20045200;
  const outAddr = 0x20045080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d00f8306e000000bdc0035fd62000c03d00f8b06e000000bdc0035fd62000c03d00c8306e000000bdc0035fd62000c03d00c8b06e000000bdc0035fd6'));
  const writeF32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  const readF32 = () => {
    const raw = runtime.memory.readU32(outAddr);
    const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true);
    return new DataView(t.buffer).getFloat32(0, true);
  };
  writeF32([1, -4, 5, 2]);
  const cases = [
    [0x00, 5],
    [0x10, -4],
    [0x20, 5],
    [0x30, -4],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.equal(readF32(), expected, `aarch64 FMAXV/FMINV 0x${offset.toString(16)} 结果不符`);
  }
  // NaN 传播与忽略
  writeF32([1, NaN, 5, 2]);
  for (const [offset, expectNaN, expected] of [
    [0x00, true, 0],
    [0x10, true, 0],
    [0x20, false, 5],
    [0x30, false, 1],
  ]) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const got = readF32();
    if (expectNaN) assert.ok(Number.isNaN(got), `aarch64 FMAXV/FMINV NaN 0x${offset.toString(16)} 结果不符`);
    else assert.equal(got, expected, `aarch64 FMAXNMV/FMINNMV NaN 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SQABS / SQNEG：16 位有符号饱和绝对值与取反。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20046000;
  const inAddr = 0x20046200;
  const outAddr = 0x20046080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d0078604e0000803dc0035fd62000c03d0078606e0000803dc0035fd6'));
  const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
  [-2, 3, -32768, 32767, 0, -1, 5, -5].forEach((v, i) => dv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, buf);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const cases = [
    [0x00, [2, 3, 32767, 32767, 0, 1, 5, 5]],
    [0x10, [2, -3, 32767, -32767, 0, 1, -5, 5]],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(readI16(), expected, `aarch64 SQABS/SQNEG 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SRSHR / SRSRA / SSRA：16 位有符号舍入右移与累加。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const outAddr = 0x20047080;
  const inAddr = 0x20047200;
  const src = new Uint8Array(16); const sv = new DataView(src.buffer);
  [-2, 3, -4, 5, 6, -7, 8, 9].forEach((v, i) => sv.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, src);
  const accBuf = new Uint8Array(16); const av = new DataView(accBuf.buffer);
  [10, 20, 30, 40, 50, 60, 70, 80].forEach((v, i) => av.setInt16(i * 2, v, true));
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const cases = [
    [0x20047000, '2000c03d00241e4f0000803dc0035fd6', false, [0, 1, -1, 1, 2, -2, 2, 2]],
    [0x20047020, '0000c03d2100c03d20341e4f0000803dc0035fd6', true, [10, 21, 29, 41, 52, 58, 72, 82]],
    [0x20047040, '0000c03d2100c03d20141e4f0000803dc0035fd6', true, [9, 20, 29, 41, 51, 58, 72, 82]],
  ];
  for (const [codeAddr, hex, useAcc, expected] of cases) {
    runtime.memory.writeBytes(codeAddr, hexToBytes(hex));
    if (useAcc) runtime.memory.writeBytes(outAddr, accBuf);
    runtime.callNative(MACHINE.AARCH64, codeAddr, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(readI16(), expected, `aarch64 SRSHR/SRSRA/SSRA 0x${codeAddr.toString(16)} 结果不符`);
  }
}


{
  // SHADD / UHADD / SRHADD / URHADD（16 位减半相加）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20048000;
  const aAddr = 0x20048200;
  const bAddr = 0x20048210;
  const outAddr = 0x20048080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0004614e0000803dc0035fd62000c03d4100c03d0004616e0000803dc0035fd62000c03d4100c03d0014614e0000803dc0035fd62000c03d4100c03d0014616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, 3, -4, 7, 32767, -32768, 100, -100]);
  writeI16(bAddr, [2, 4, -5, 9, 32767, -32768, -200, -300]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [1, 3, -5, 8, 32767, -32768, -50, -200]],
    [0x14, readU16, [1, 3, 65531, 8, 32767, 32768, 32718, 65336]],
    [0x28, readI16, [2, 4, -4, 8, 32767, -32768, -50, -200]],
    [0x3c, readU16, [2, 4, 65532, 8, 32767, 32768, 32718, 65336]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 减半相加 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SHSUB / UHSUB（16 位减半相减）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x20049000;
  const aAddr = 0x20049200;
  const bAddr = 0x20049210;
  const outAddr = 0x20049080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0024614e0000803dc0035fd62000c03d4100c03d0024616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, 3, -4, 7, 32767, -32768, 100, -100]);
  writeI16(bAddr, [2, 4, -5, 9, 32767, -32768, -200, -300]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [-1, -1, 0, -1, 0, 0, 150, 100]],
    [0x14, readU16, [65535, 65535, 0, 65535, 0, 0, 32918, 100]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 减半相减 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SSHL / USHL：16 位按元素移位（负数表示右移）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2004a000;
  const aAddr = 0x2004a200;
  const bAddr = 0x2004a210;
  const outAddr = 0x2004a080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0044614e0000803dc0035fd62000c03d4100c03d0044616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, 2, -8, 3, 0x4000, -1, 0x7fff, -32768]);
  writeI16(bAddr, [0x0102, 0xff01, 1, 0, 1, 0x00fd, 15, 0x0202]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [4, 4, -16, 3, -32768, -1, -32768, 0]],
    [0x14, readU16, [4, 4, 65520, 3, 32768, 8191, 32768, 0]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 按元素移位 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SQSHL / UQSHL（寄存器形式，16 位饱和移位）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2004b000;
  const aAddr = 0x2004b200;
  const bAddr = 0x2004b210;
  const outAddr = 0x2004b080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d004c614e0000803dc0035fd62000c03d4100c03d004c616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, -1, 0x4000, -32768, 100, -100, 32767, 1]);
  writeI16(bAddr, [2, 1, 1, 15, -2, -2, 15, 16]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [4, -2, 32767, -32768, 25, -25, 32767, 32767]],
    [0x14, readU16, [4, 65535, 32768, 65535, 25, 16359, 65535, 65535]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 饱和按元素移位 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SRSHL / URSHL / SQRSHL / UQRSHL（16 位按元素舍入移位）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2004c000;
  const aAddr = 0x2004c200;
  const bAddr = 0x2004c210;
  const outAddr = 0x2004c080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d0054614e0000803dc0035fd62000c03d4100c03d0054616e0000803dc0035fd62000c03d4100c03d005c614e0000803dc0035fd62000c03d4100c03d005c616e0000803dc0035fd6'));
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(aAddr, [1, 2, -8, 3, 0x4000, -1, 0x7fff, -32768]);
  writeI16(bAddr, [-1, -2, -2, -3, -15, -4, 15, 16]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x00, readI16, [1, 1, -2, 0, 1, 0, -32768, 0]],
    [0x14, readU16, [1, 1, 16382, 0, 1, 4096, 32768, 0]],
  ];
  for (const [offset, read, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 舍入按元素移位 0x${offset.toString(16)} 结果不符`);
  }
  // SQRSHL / UQRSHL：左移饱和，负移位舍入右移。
  writeI16(aAddr, [1, -1, 0x4000, -32768, 100, -100, 32767, 1]);
  writeI16(bAddr, [2, 1, 1, 15, -3, -3, 15, 16]);
  const satCases = [
    [0x28, readI16, [4, -2, 32767, -32768, 13, -12, 32767, 32767]],
    [0x3c, readU16, [4, 65535, 32768, 65535, 13, 8180, 65535, 65535]],
  ];
  for (const [offset, read, expected] of satCases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 饱和舍入按元素移位 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // FACGE / FACGT（32 位浮点绝对比较）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const codeAddr = 0x2004d000;
  const aAddr = 0x2004d200;
  const bAddr = 0x2004d210;
  const outAddr = 0x2004d080;
  runtime.memory.writeBytes(codeAddr, hexToBytes('2000c03d4100c03d00ec216e0000803dc0035fd62000c03d4100c03d00eca16e0000803dc0035fd6'));
  const writeF32 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeF32(aAddr, [-3, 2, -1.5, 4]);
  writeF32(bAddr, [2, -2, 3, -4]);
  const readU32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const cases = [
    [0x00, [0xffffffff, 0xffffffff, 0, 0xffffffff]],
    [0x14, [0xffffffff, 0, 0, 0]],
  ];
  for (const [offset, expected] of cases) {
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, codeAddr + offset, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readU32(), expected, `aarch64 浮点绝对比较 0x${offset.toString(16)} 结果不符`);
  }
}


{
  // SQRDMLAH / SQRDMLSH：16 位有符号饱和舍入加倍乘加/乘减高位。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const accAddr = 0x2004e200;
  const aAddr = 0x2004e210;
  const bAddr = 0x2004e220;
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  writeI16(accAddr, [0, 10, 0, 5, 0, 0, 7, -10]);
  writeI16(aAddr, [128, 100, 32767, 0, -100, 1, 0, 50]);
  writeI16(bAddr, [128, 200, 32767, 1, 200, 1, 1, -50]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(accAddr + i * 2));
  const cases = [
    [0x2004e000, '0000c03d2100c03d4200c03d2084426e0000803dc0035fd6', [1, 11, 32766, 5, -1, 0, 7, -10]],
    [0x2004e040, '0000c03d2100c03d4200c03d208c426e0000803dc0035fd6', [0, 9, -32766, 5, 1, 0, 7, -10]],
  ];
  for (const [codeAddr, hex, expected] of cases) {
    runtime.memory.writeBytes(codeAddr, hexToBytes(hex));
    runtime.memory.writeBytes(accAddr, new Uint8Array(16));
    writeI16(accAddr, [0, 10, 0, 5, 0, 0, 7, -10]);
    runtime.callNative(MACHINE.AARCH64, codeAddr, [
      { size: 1, value: accAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readI16(), expected, `aarch64 SQRDMLAH/SQRDMLSH 0x${codeAddr.toString(16)} 结果不符`);
  }
}


{
  // SQDMULL/SQDMLAL/SQDMLSL 的 Q=0/1（低/高 64 位源半）形式，16→32 位宽化并饱和。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const aAddr = 0x2004f200;
  const bAddr = 0x2004f210;
  const outAddr = 0x2004f080;
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const writeI32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(outAddr, buf);
  };
  writeI16(aAddr, [32767, -32768, 100, -5, 1000, -2000, 3, -4]);
  writeI16(bAddr, [32767, -32768, 200, 7, -3000, 4000, 5, 6]);
  const readI32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readI32(outAddr + i * 4));
  const cases = [
    [0x20050000, '200040fd410040fd00d0610e0000803dc0035fd6', null, [2147352578, 2147483647, 40000, -70]],
    [0x20050040, '2000c03d4100c03d00d0614e0000803dc0035fd6', null, [-6000000, -16000000, 30, -48]],
    [0x20050080, '0000c03d210040fd420040fd2090620e0000803dc0035fd6', [10,20,30,40], [2147352588, 2147483647, 40030, -30]],
    [0x200500c0, '0000c03d2100c03d4200c03d2090624e0000803dc0035fd6', [50,60,70,80], [-5999950, -15999940, 100, 32]],
    [0x20050100, '0000c03d210040fd420040fd20b0620e0000803dc0035fd6', [10,20,30,40], [-2147352568, -2147483628, -39970, 110]],
    [0x20050140, '0000c03d2100c03d4200c03d20b0624e0000803dc0035fd6', [50,60,70,80], [6000050, 16000060, 40, 128]],
  ];
  let codeAddr = 0x2004f000;
  for (const [addr, hex, acc, expected] of cases) {
    runtime.memory.writeBytes(addr, hexToBytes(hex));
    if (acc) writeI32(acc);
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readI32(), expected, `aarch64 宽化乘 ${addr.toString(16)} 结果不符`);
  }
}


{
  // SMULL/SMLAL/SMLSL（有符号）与 UMULL（无符号）：16→32 位宽化，非饱和。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const aAddr = 0x20051300;
  const bAddr = 0x20051310;
  const outAddr = 0x20051200;
  const writeI16 = (addr, values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint16(i * 2, v, true));
    runtime.memory.writeBytes(addr, buf);
  };
  const writeI32 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(outAddr, buf);
  };
  writeI16(aAddr, [32767, -32768, 100, -5, 1000, -2000, 3, -4]);
  writeI16(bAddr, [32767, -32768, 200, 7, -3000, 4000, 5, 6]);
  const readI32 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const cases = [
    [0x20051000, '200040fd410040fd00c0610e0000803dc0035fd6', null, [1073676289, 1073741824, 20000, -35]],
    [0x20051040, '2000c03d4100c03d00c0614e0000803dc0035fd6', null, [-3000000, -8000000, 15, -24]],
    [0x20051080, '0000c03d210040fd420040fd2080620e0000803dc0035fd6', [10,20,30,40], [1073676299, 1073741844, 20030, 5]],
    [0x200510c0, '0000c03d2100c03d4200c03d2080624e0000803dc0035fd6', [50,60,70,80], [-2999950, -7999940, 85, 56]],
    [0x20051100, '0000c03d210040fd420040fd20a0620e0000803dc0035fd6', [10,20,30,40], [-1073676279, -1073741804, -19970, 75]],
    [0x20051140, '0000c03d2100c03d4200c03d20a0624e0000803dc0035fd6', [50,60,70,80], [3000050, 8000060, 55, 104]],
    [0x20051280, '200040fd410040fd00c0612e0000803dc0035fd6', null, [1073676289, 1073741824, 20000, 458717]],
  ];
  for (const [addr, hex, acc, expected] of cases) {
    runtime.memory.writeBytes(addr, hexToBytes(hex));
    if (acc) writeI32(acc);
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: aAddr }, { size: 1, value: bAddr },
    ], 'V');
    assert.deepEqual(readI32(), expected.map((v) => v >>> 0), `aarch64 非饱和宽化乘 ${addr.toString(16)} 结果不符`);
  }
}


{
  // SQSHRN/UQSHRN/SQRSHRN/SQSHRUN/SQRSHRUN：16→8 饱和窄化右移。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const inAddr = 0x20052200;
  const outAddr = 0x20052100;
  const writeI16 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  writeI16([1023, 1024, -1024, -1032, 32767, -32768, 7, -7]);
  const readU8 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU8(outAddr + i));
  const cases = [
    [0x20052000, '2000c03d00940d0f000000fdc0035fd6', false, [127,127,-128,-128,127,-128,0,-1]],
    [0x20052020, '2000c03d00940d2f000000fdc0035fd6', true, [127,128,255,255,255,255,0,255]],
    [0x20052040, '2000c03d009c0d0f000000fdc0035fd6', false, [127,127,-128,-128,127,-128,1,-1]],
    [0x20052060, '2000c03d00840d2f000000fdc0035fd6', true, [127,128,0,0,255,0,0,0]],
    [0x20052080, '2000c03d008c0d2f000000fdc0035fd6', true, [128,128,0,0,255,0,1,0]],
  ];
  for (const [addr, hex, unsigned, expected] of cases) {
    runtime.memory.writeBytes(addr, hexToBytes(hex));
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    const want = expected.map((v) => v & 0xff);
    assert.deepEqual(readU8(), want, `aarch64 饱和窄化移位 ${addr.toString(16)} 结果不符`);
  }
}


{
  // SQSHL/UQSHL/SQSHLU（立即数，16 位饱和左移）。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const inAddr = 0x20053200;
  const outAddr = 0x20053100;
  const writeI16 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  writeI16([1, -1, 0x4000, -32768, 8192, -8192, 0, -2]);
  const readI16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readI16(outAddr + i * 2));
  const readU16 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const cases = [
    [0x20053000, '2000c03d0074124f0000803dc0035fd6', readI16, [4, -4, 32767, -32768, 32767, -32768, 0, -8]],
    [0x20053020, '2000c03d0074126f0000803dc0035fd6', readU16, [4, 65535, 65535, 65535, 32768, 65535, 0, 65535]],
    [0x20053040, '2000c03d0064126f0000803dc0035fd6', readU16, [4, 0, 65535, 0, 32768, 0, 0, 0]],
  ];
  for (const [addr, hex, read, expected] of cases) {
    runtime.memory.writeBytes(addr, hexToBytes(hex));
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(read(), expected, `aarch64 饱和左移 ${addr.toString(16)} 结果不符`);
  }
}


{
  // SQXTN/UQXTN/SQXTUN：16→8 饱和截取窄化。
  const runtime = new NativeRuntime(null, { maxInstructions: 50000 });
  const inAddr = 0x20054200;
  const outAddr = 0x20054100;
  const writeI16 = (values) => {
    const buf = new Uint8Array(16); const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(inAddr, buf);
  };
  writeI16([127, 128, 255, 256, -128, -129, 32767, -32768]);
  const readU8 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU8(outAddr + i));
  const cases = [
    [0x20054000, '2000c03d0048210e000000fdc0035fd6', [127, 127, 127, 127, 128, 128, 127, 128]],
    [0x20054020, '2000c03d0048212e000000fdc0035fd6', [127, 128, 255, 255, 255, 255, 255, 255]],
    [0x20054040, '2000c03d0028212e000000fdc0035fd6', [127, 128, 255, 255, 0, 0, 255, 0]],
  ];
  for (const [addr, hex, expected] of cases) {
    runtime.memory.writeBytes(addr, hexToBytes(hex));
    runtime.memory.writeBytes(outAddr, new Uint8Array(16).fill(0xee));
    runtime.callNative(MACHINE.AARCH64, addr, [
      { size: 1, value: outAddr }, { size: 1, value: inAddr }, { size: 1, value: inAddr },
    ], 'V');
    assert.deepEqual(readU8(), expected, `aarch64 饱和截取窄化 ${addr.toString(16)} 结果不符`);
  }
}

console.log('native-arm64-simd: ok');
