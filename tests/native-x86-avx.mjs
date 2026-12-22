/**
 * x86 AVX（VEX 编码）回归：256 位向量搬运、三操作数浮点算术、位运算、打包整数、
 * 比较/混合与广播。
 *
 * 夹具用 clang `--target=i386-none-elf -mavx2 -O2` 编译（同一份 C 也用宿主 x86_64
 * 编译执行，输出作为真值——AVX 的元素语义与位宽无关，32/64 位模式下一致；
 * unicorn 2.1.4 的 i386 不支持 AVX，无法直接对拍）。
 *
 * 覆盖：vmovups/vmovdqu（128/256 位）、vaddps/vmulps/vsubps/vminps（含编译器为
 * NaN 语义生成的 vcmpps+vblendvps）、vandps/vxorps、vpaddd/vpsubd、vpcmpeqd、
 * vpermilps、vbroadcastss、vzeroupper。
 *
 * 这条回归也锁住 VEX 的两个易错点：两字节 VEX（C5）没有 W 位（bit7 是 R）；
 * VEX.128 指令会把目标寄存器的 YMM 高 128 位清零。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
import { X86Cpu } from '../src/native/x86.js';
import { MACHINE } from '../src/native/elf.js';

const CODE_ADDR = 0x20000000;
const OUT_ADDR = 0x20010000;
const IN_A = 0x20010040;
const IN_B = 0x20010080;
const STACK = 0x20020000;

const AVX_BLOB = ''
  + '5589e58b45108b4d0c8b5508c5fc1002c5fc5801c5fc11005dc5f877c30f1f005589e58b45108b4d0c8b5508c5fc1002c5fc'
  + '5901c5fc11005dc5f877c30f1f005589e58b45108b4d0c8b5508c5fc1002c5fc5c01c5fc11005dc5f877c30f1f005589e58b'
  + '45108b4d0c8b5508c5fc1002c5fc1009c5f45dd0c5fcc2c003c4e36d4ac100c5fc11005dc5f877c30f1f40005589e58b4510'
  + '8b4d0c8b5508c5f81002c5f85801c5f811005dc3660f1f4400005589e58b45108b4d088b550cc5fc1002c5fc5701c5fc1100'
  + '5dc5f877c30f1f005589e58b45108b4d088b550cc5fc1002c5fc5401c5fc11005dc5f877c30f1f005589e58b45108b4d088b'
  + '550cc5fe6f02c5fdfe01c5fe7f005dc5f877c30f1f005589e58b45108b4d0c8b5508c5fe6f02c5fdfa01c5fe7f005dc5f877'
  + 'c30f1f005589e58b45108b4d088b550cc5fa6f02c5f9fe01c5fa7f005dc3660f1f4400005589e58b45108b4d0c8b5508c5fa'
  + '6f02c5f97601c5fa7f005dc3660f1f4400005589e58b450c8b4d08c4e3790401c6c5f811005dc366662e0f1f840000000000'
  + '5589e58b450c8b4d08c4e27d1801c5fc11005dc5f877c3';

const SYMS = {
  addps256: 0x00, mulps256: 0x20, subps256: 0x40, minps256: 0x60, addps128: 0x90,
  xor256: 0xb0, and256: 0xd0, paddd256: 0xf0, psubd256: 0x110, paddd128: 0x130,
  cmpeqd128: 0x150, shufd128: 0x170, bcast256: 0x190,
};

const A_FLOATS = [1.5, -2.25, 3.125, -4.5, 5.75, -6.5, 7.25, -8.0];
const B_FLOATS = [0.5, 0.25, -1.125, 2.0, -0.75, 3.5, -2.5, 4.0];
const A_INTS = [2147483647, -1, 65536, -2147483647, 123456789, -123456789, 0x7ffffff0, 5];
const B_INTS = [1, 1, -65536, -1, 1000, -1000, 32, -5];
const A_UNSIGNED = [0xffffffff, 0x80000000, 0x0f0f0f0f, 0x12345678, 0xdeadbeef, 0, 0xaaaaaaaa, 0x55555555];
const B_UNSIGNED = [0x00ff00ff, 0x7fffffff, 0xf0f0f0f0, 0x87654321, 0xffffffff, 0xffffffff, 0x55555555, 0xaaaaaaaa];
const CMP_C = [1, 2, 3, 4];
const CMP_D = [1, 0, 3, 9];

const HEX = {
  addps256: '00000040000000c000000040000020c00000a040000040c000009840000080c0',
  mulps256: '0000403f000010bf000061c0000010c100008ac00000b6c1000091c1000000c2',
  subps256: '0000803f000020c0000088400000d0c00000d040000020c100001c41000040c1',
  minps256: '0000003f000010c0000090bf000090c0000040bf0000d0c0000020c0000000c1',
  addps128: '00000040000000c000000040000020c0',
  xor256: '00ff00ffffffffffffffffff5915519510415221ffffffffffffffffffffffff',
  and256: 'ff00ff00000000000000000020422402efbeadde000000000000000000000000',
  paddd256: '00000080000000000000000000000080fdd05b07032fa4f81000008000000000',
  psubd256: 'feffff7ffeffffff00000200020000802dc95b07d336a4f8d0ffff7f0a000000',
  paddd128: '00000080000000000000000000000080',
  cmpeqd128: 'ffffffff00000000ffffffff00000000',
  shufd128: '03000000020000000100000004000000',
  bcast256: '0000c03f0000c03f0000c03f0000c03f0000c03f0000c03f0000c03f0000c03f',
};

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function floatsBytes(list) {
  const bytes = new Uint8Array(list.length * 4);
  const view = new DataView(bytes.buffer);
  list.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return bytes;
}

function intsBytes(list) {
  const bytes = new Uint8Array(list.length * 4);
  const view = new DataView(bytes.buffer);
  list.forEach((v, i) => view.setInt32(i * 4, v, true));
  return bytes;
}

function unsignedBytes(list) {
  const bytes = new Uint8Array(list.length * 4);
  const view = new DataView(bytes.buffer);
  list.forEach((v, i) => view.setUint32(i * 4, v >>> 0, true));
  return bytes;
}

{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(AVX_BLOB));
  const run = (name, inA, inB, outLength) => {
    runtime.memory.writeBytes(IN_A, inA);
    runtime.memory.writeBytes(IN_B, inB);
    runtime.memory.writeBytes(OUT_ADDR, new Uint8Array(32).fill(0xee));
    runtime.callNative(MACHINE.I386, CODE_ADDR + SYMS[name], [
      { size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR },
    ], 'V');
    let actual = '';
    for (let i = 0; i < outLength; i += 1) {
      actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    }
    return actual;
  };

  const cases = [
    ['addps256', floatsBytes(A_FLOATS), floatsBytes(B_FLOATS), 32],
    ['mulps256', floatsBytes(A_FLOATS), floatsBytes(B_FLOATS), 32],
    ['subps256', floatsBytes(A_FLOATS), floatsBytes(B_FLOATS), 32],
    ['minps256', floatsBytes(A_FLOATS), floatsBytes(B_FLOATS), 32],
    ['addps128', floatsBytes(A_FLOATS), floatsBytes(B_FLOATS), 16],
    ['xor256', unsignedBytes(A_UNSIGNED), unsignedBytes(B_UNSIGNED), 32],
    ['and256', unsignedBytes(A_UNSIGNED), unsignedBytes(B_UNSIGNED), 32],
    ['paddd256', intsBytes(A_INTS), intsBytes(B_INTS), 32],
    ['psubd256', intsBytes(A_INTS), intsBytes(B_INTS), 32],
    ['paddd128', intsBytes(A_INTS), intsBytes(B_INTS), 16],
    ['cmpeqd128', intsBytes(CMP_C), intsBytes(CMP_D), 16],
  ];
  for (const [name, inA, inB, outLength] of cases) {
    const actual = run(name, inA, inB, outLength);
    assert.equal(actual, HEX[name], `x86 AVX ${name} 结果不符：实际 ${actual}`);
  }

  // vpermilps 与 vbroadcastss 只有一个数据参数。
  const oneArg = (name, inA, inB, outLength) => {
    runtime.memory.writeBytes(IN_A, inA);
    runtime.memory.writeBytes(IN_B, inB);
    runtime.memory.writeBytes(OUT_ADDR, new Uint8Array(32).fill(0xee));
    runtime.callNative(MACHINE.I386, CODE_ADDR + SYMS[name], [
      { size: 1, value: IN_A }, { size: 1, value: OUT_ADDR },
    ], 'V');
    let actual = '';
    for (let i = 0; i < outLength; i += 1) {
      actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    }
    return actual;
  };
  assert.equal(oneArg('shufd128', intsBytes(CMP_C), new Uint8Array(32), 16), HEX.shufd128, 'x86 AVX vpermilps 结果不符');
  assert.equal(oneArg('bcast256', floatsBytes(A_FLOATS), new Uint8Array(32), 32), HEX.bcast256, 'x86 AVX vbroadcastss 结果不符');
}

/**
 * VEX.128 清零 YMM 高半，VEX.256 写满高半。
 *
 * 用 X86Cpu 直接执行，先把 ymmHi 填成 0xaa：addps128 走的是 VEX.128，执行完
 * 目标寄存器的高 128 位必须是 0；addps256 则必须写进真实的高半数据。
 */
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(AVX_BLOB));
  runtime.memory.writeBytes(IN_A, floatsBytes(A_FLOATS));
  runtime.memory.writeBytes(IN_B, floatsBytes(B_FLOATS));

  const invoke = (name) => {
    const cpu = new X86Cpu(runtime.memory, runtime, { bits: 32 });
    cpu.ymmHi.fill(0xaa);
    // cdecl：ret 地址在最上面，往上依次是 a、b、o。
    runtime.memory.writeU32(STACK, 0xfffffff0);
    runtime.memory.writeU32(STACK + 4, IN_A);
    runtime.memory.writeU32(STACK + 8, IN_B);
    runtime.memory.writeU32(STACK + 12, OUT_ADDR);
    cpu.r[4] = BigInt(STACK);
    cpu.rip = CODE_ADDR + SYMS[name];
    cpu.run();
    return cpu;
  };

  const narrow = invoke('addps128');
  assert.deepEqual(
    Array.from(narrow.ymmHi.subarray(0, 16)),
    Array(16).fill(0),
    'VEX.128 应把目标寄存器的 YMM 高 128 位清零',
  );
  assert.deepEqual(
    Array.from(narrow.ymmHi.subarray(16, 32)),
    Array(16).fill(0xaa),
    'VEX.128 不应影响其他寄存器的高半',
  );

  // addps256 结尾有 vzeroupper（会把 ymmHi 全部清零），所以宽向量要看输出内存：
  // 高 16 字节必须是真的算出来的结果，而不是初始值 0xee。
  const wide = invoke('addps256');
  let highHex = '';
  for (let i = 16; i < 32; i += 1) highHex += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
  assert.equal(highHex, HEX.addps256.slice(32), 'VEX.256 应把结果的高 128 位写进内存');
  assert.deepEqual(Array.from(wide.ymmHi), Array(256).fill(0), 'vzeroupper 应清零所有 YMM 高半');
}

/**
 * AVX2 的 256 位子集：跨 lane 置换、按 lane 移位、整数/浮点转换、广播与
 * `vpmaddwd`。夹具同样来自 clang `-mavx2`，真值由同一份 C 在宿主原生执行。
 *
 * 注意 `vpsllvd/vpsrlvd/vpsravd` 与标量移位语义不同：计数 ≥ 32 时结果直接是
 * 0（算术右移是符号填充），不能用 `count & 31`。
 */
const AVX2_BLOB = ''
  + '5589e58b45108b4d088b550cc5fc1002c4e27d1601c5fc11005dc5f877c366905589e58b45108b4d0c8b5508c5fc1002c4e3'
  + '7d060131c5fc11005dc5f877c3905589e58b450c8b4d08c5fc5b01c5fc11005dc5f877c3662e0f1f8400000000005589e58b'
  + '450c8b4d08c5fd5b01c5fd11005dc5f877c3662e0f1f8400000000005589e58b45108b4d0c8b5508c5fe6f02c4e27d4701c5'
  + 'fe7f005dc5f877c366905589e58b45108b4d0c8b5508c5fe6f02c4e27d4601c5fe7f005dc5f877c366905589e58b450c8b4d'
  + '08c4e27d7801c5fe7f005dc5f877c3660f1f8400000000005589e58b45108b4d0c8b5508c5fc1002c4e37d180101c5fc1100'
  + '5dc5f877c3905589e58b450c8b4d08c5fc1001c4e37d1900015dc5f877c30f1f8400000000005589e58b45108b4d0c8b5508'
  + 'c5fe6f02c5fdf501c5fe7f005dc5f877c3';
const AVX2_CODE = 0x20030000;
const AVX2_SYMS = {
  permd256: 0x00, perm2i128: 0x20, cvtdq2ps: 0x40, cvtps2dq: 0x60, sllvd256: 0x80,
  sravd256: 0xa0, bcastb: 0xc0, insert128: 0xe0, extract128: 0x100, maddwd256: 0x120,
};
const AVX2_HEX = {
  permd256: '500000000a0000003c0000001e00000014000000460000002800000032000000',
  perm2i128: '320000003c0000004600000050000000690000006a0000006b0000006c000000',
  cvtdq2ps: '000020410000a0410000f04100002042000048420000704200008c420000a042',
  cvtps2dq: '02000000feffffff04000000fcffffff0000000000000080fcffffff00ca9a3b',
  sllvd256: '0a00000028000000780000004001000020030000000000000000000000280000',
  sravd256: '0a0000000a000000070000000500000003000000000000000000000000000000',
  bcastb: '9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c',
  insert128: '0a000000140000001e0000002800000065000000660000006700000068000000',
  extract128: '320000003c0000004600000050000000',
  maddwd256: '32000000fa000000620200006a040000ddffffffa1ffffff2003000088faffff',
};

function shortsBytes(list) {
  const bytes = new Uint8Array(list.length * 2);
  const view = new DataView(bytes.buffer);
  list.forEach((v, i) => view.setInt16(i * 2, v, true));
  return bytes;
}

{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(AVX2_CODE, hexToBytes(AVX2_BLOB));
  const call = (name, args, outLength) => {
    runtime.memory.writeBytes(OUT_ADDR, new Uint8Array(64).fill(0xee));
    runtime.callNative(MACHINE.I386, AVX2_CODE + AVX2_SYMS[name], args.map((v) => ({ size: 1, value: v })), 'V');
    let actual = '';
    for (let i = 0; i < outLength; i += 1) {
      actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    }
    return actual;
  };
  const put = (addr, bytes) => runtime.memory.writeBytes(addr, bytes);
  const IN3 = [IN_A, IN_B, OUT_ADDR];
  const IN2 = [IN_A, OUT_ADDR];

  const aInts = intsBytes([10, 20, 30, 40, 50, 60, 70, 80]);
  const bInts = intsBytes([101, 102, 103, 104, 105, 106, 107, 108]);
  const indices = intsBytes([7, 0, 5, 2, 1, 6, 3, 4]);
  const shifts = intsBytes([0, 1, 2, 3, 4, 31, 33, 7]);
  const floats = floatsBytes([1.5, -2.5, 3.5, -4.5, 0, 2147483648, -3.75, 1e9]);
  const s16a = shortsBytes([1, 2, 3, 4, 5, 6, 7, 8, -1, -2, -3, -4, 100, 200, -100, -200]);
  const s16b = shortsBytes([10, 20, 30, 40, 50, 60, 70, 80, 11, 12, 13, 14, 2, 3, 4, 5]);

  const check = (name, inA, inB, outLength, args) => {
    put(IN_A, inA);
    put(IN_B, inB);
    const actual = call(name, args, outLength);
    assert.equal(actual, AVX2_HEX[name], `x86 AVX2 ${name} 结果不符：实际 ${actual}`);
  };

  check('permd256', aInts, indices, 32, IN3);
  check('perm2i128', aInts, bInts, 32, IN3);
  check('cvtdq2ps', aInts, bInts, 32, IN2);
  check('cvtps2dq', floats, bInts, 32, IN2);
  check('sllvd256', aInts, shifts, 32, IN3);
  check('sravd256', aInts, shifts, 32, IN3);
  check('bcastb', new Uint8Array([0x9c]), bInts, 32, IN2);
  check('insert128', aInts, bInts, 32, IN3);
  check('extract128', aInts, bInts, 16, IN2);
  check('maddwd256', s16a, s16b, 32, IN3);
}


/**
 * AVX2 的 64 位按 lane 变量移位（VPSLLVQ / VPSRLVQ，VEX.W=1，0F 38 45/47）。
 * 夹具来自 clang `-mavx2` 的 i386 向量类型写法；计数为 64 时按 ISA 规则得到 0。
 */
const AVXQ_BLOB = ''
  + '5589e58b45108b4d0c8b5508c5fd6f02c4e2fd4701c5fd7f005dc5f877c390905589e58b45108b4d0c8b5508c5fd6f02c4e2'
  + 'fd4501c5fd7f005dc5f877c39090';
const AVXQ_CODE = 0x20040000;
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  runtime.memory.writeBytes(AVXQ_CODE, hexToBytes(AVXQ_BLOB));
  const run = (offset) => {
    runtime.memory.writeBytes(OUT_ADDR, new Uint8Array(32).fill(0xee));
    runtime.callNative(MACHINE.I386, AVXQ_CODE + offset, [
      { size: 1, value: IN_A }, { size: 1, value: IN_B }, { size: 1, value: OUT_ADDR },
    ], 'V');
    let actual = '';
    for (let i = 0; i < 32; i += 1) actual += (runtime.memory.readU8(OUT_ADDR + i) >>> 0).toString(16).padStart(2, '0');
    return actual;
  };
  const writeLongs = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  writeLongs(IN_A, [10n, -20n, 0x0123456789abcdefn, 0x7fffffffffffffffn]);
  writeLongs(IN_B, [0n, 1n, 63n, 64n]);
  assert.equal(run(0x00), '0a00000000000000d8ffffffffffffff00000000000000800000000000000000', 'vpsllvq256 左移结果不符');
  assert.equal(run(0x20), '0a00000000000000f6ffffffffffff7f00000000000000000000000000000000', 'vpsrlvq256 逻辑右移结果不符');
}


/**
 * AVX2 gather：VPGATHERDD（0F 38 90 W=0）的 VSIB 向量索引寻址。
 * 夹具来自 clang `-mavx2` 的 i386 内联汇编（freestanding 编译）。
 */
const GATHER_BLOB = '57568b4424108b4c24148b54240c8b7424188b7c241cc5fe6f00c5fe6f09c5edefd2c4e275901482c5fe7f16c5fe7f0f5e5fc5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20050000;
  runtime.memory.writeBytes(code, hexToBytes(GATHER_BLOB));
  const baseAddr = 0x20060000;
  const idxAddr = 0x20060040;
  const maskAddr = 0x20060080;
  const outAddr = 0x200600c0;
  const moutAddr = 0x20060100;
  const ints = (addr, list) => {
    const bytes = new Uint8Array(list.length * 4);
    const view = new Int32Array(bytes.buffer);
    list.forEach((v, i) => { view[i] = v | 0; });
    runtime.memory.writeBytes(addr, bytes);
  };
  const base = Array.from({ length: 16 }, (_, i) => 100 + i);
  ints(baseAddr, base);
  ints(idxAddr, [15, 0, 5, 2, 1, 6, 3, 4]);
  ints(maskAddr, [0x80000001, 0x7fffffff, 0x80000003, 0x80000000, 0, 0x80000004, 0x80000000, 0x80000000].map((v) => v | 0));
  ints(outAddr, [9, 9, 9, 9, 9, 9, 9, 9]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: baseAddr }, { size: 1, value: idxAddr }, { size: 1, value: maskAddr },
    { size: 1, value: outAddr }, { size: 1, value: moutAddr },
  ], 'V');
  const readInts = (addr) => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(addr + i * 4) | 0);
  assert.deepEqual(readInts(outAddr), [115, 0, 105, 102, 0, 106, 103, 104], 'vpgatherdd 目标 lane 应按 mask 条件加载');
  assert.deepEqual(readInts(moutAddr), [0, 0, 0, 0, 0, 0, 0, 0], 'vpgatherdd 完成后 mask 应清零');
}


/**
 * AVX2 64 位 gather：VPGATHERDQ（0F 38 90 W=1，32 位索引）与
 * VPGATHERQQ（0F 38 91 W=1，64 位索引）。
 */
const GATHER64_BLOB = ''
  + '57568b4424108b4c24148b54240c8b7424188b7c241cc5fa6f00c5fe6f09c5edefd2c4e2f59014c2c5fe7f16c5fe7f0f5e5f'
  + 'c5f877c39090909090909090909057568b4424108b4c24148b54240c8b7424188b7c241cc5fe6f00c5fe6f09c5edefd2c4e2'
  + 'f59114c2c5fe7f16c5fe7f0f5e5fc5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20070000;
  runtime.memory.writeBytes(code, hexToBytes(GATHER64_BLOB));
  const baseAddr = 0x20080000;
  const idxAddr = 0x20080080;
  const maskAddr = 0x200800c0;
  const outAddr = 0x20080100;
  const moutAddr = 0x20080140;
  const writeLongs = (addr, values) => {
    const bytes = new Uint8Array(values.length * 8);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const readLongs = (addr, count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(addr + i * 8));
  const base = Array.from({ length: 16 }, (_, i) => 1000n + BigInt(i));
  writeLongs(baseAddr, base);
  const mask = [0x8000000000000001n, 0x7fffffffffffffffn, 0x8000000000000000n, 0x8000000000000003n]
    .map((v) => BigInt.asIntN(64, v));
  const call = (offset, idxWidth) => {
    runtime.memory.writeBytes(idxAddr, new Uint8Array(32).fill(0));
    const idxBytes = new Uint8Array(idxWidth * 4);
    const view = new DataView(idxBytes.buffer);
    [15, 0, 5, 2].forEach((v, i) => {
      if (idxWidth === 4) view.setInt32(i * 4, v, true); else view.setBigInt64(i * 8, BigInt(v), true);
    });
    runtime.memory.writeBytes(idxAddr, idxBytes);
    writeLongs(maskAddr, mask);
    runtime.memory.writeBytes(outAddr, new Uint8Array(32).fill(0xaa));
    runtime.callNative(MACHINE.I386, code + offset, [
      { size: 1, value: baseAddr }, { size: 1, value: idxAddr }, { size: 1, value: maskAddr },
      { size: 1, value: outAddr }, { size: 1, value: moutAddr },
    ], 'V');
    return readLongs(outAddr, 4);
  };
  assert.deepEqual(call(0x00, 4), [1015n, 0n, 1005n, 1002n], 'vpgatherdq 目标 lane 应按字索引/gather mask 加载');
  assert.deepEqual(call(0x40, 8), [1015n, 0n, 1005n, 1002n], 'vpgatherqq 目标 lane 应按 64 位索引/gather mask 加载');
  assert.deepEqual(readLongs(moutAddr, 4), [0n, 0n, 0n, 0n], 'gather 完成后 mask 应清零');
}


/** AVX2 VPGATHERQD：64 位索引加载 32 位数据（W=0，opcode 0x91，256 位形式用 xmm 目标）。 */
const GATHERQD_BLOB = '57568b4424108b4c24148b54240c8b7424188b7c241cc5fe6f00c5fa6f09c5e9efd2c4e275911482c5fa7f16c5fa7f0f5e5fc5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20090000;
  runtime.memory.writeBytes(code, hexToBytes(GATHERQD_BLOB));
  const baseAddr = 0x200a0000;
  const idxAddr = 0x200a0080;
  const maskAddr = 0x200a00c0;
  const outAddr = 0x200a0100;
  const moutAddr = 0x200a0140;
  const writeInts = (addr, list) => {
    const bytes = new Uint8Array(list.length * 4);
    const view = new Int32Array(bytes.buffer);
    list.forEach((v, i) => { view[i] = v | 0; });
    runtime.memory.writeBytes(addr, bytes);
  };
  const writeLongs = (addr, list) => {
    const bytes = new Uint8Array(list.length * 8);
    const view = new DataView(bytes.buffer);
    list.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  writeInts(baseAddr, Array.from({ length: 16 }, (_, i) => 200 + i));
  writeLongs(idxAddr, [15n, 0n, 5n, 2n]);
  writeInts(maskAddr, [0x80000001, 0x7fffffff, 0x80000003, 0x80000000].map((v) => v | 0));
  writeInts(outAddr, [9, 9, 9, 9]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: baseAddr }, { size: 1, value: idxAddr }, { size: 1, value: maskAddr },
    { size: 1, value: outAddr }, { size: 1, value: moutAddr },
  ], 'V');
  const readInts = (addr) => Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(addr + i * 4) | 0);
  assert.deepEqual(readInts(outAddr), [215, 0, 205, 202], 'vpgatherqd 应按 64 位索引/32 位 mask 加载');
  assert.deepEqual(readInts(moutAddr), [0, 0, 0, 0], 'vpgatherqd 完成后 mask 应清零');
}


/** AVX2 整数 128 位跨 lane：vperm2i128 / vinserti128 / vextracti128 的硬编码 opcode 回归。 */
const LANE_BLOB = ''
  + '8b4424088b4c24048b54240cc5fc1001c4e37d460021c5fc1102c5f877c390908b4424088b4c24048b54240cc5fc1001c4e3'
  + '7d380001c5fc1102c5f877c390908b4424048b4c2408c5fc1000c4e37d390101c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x200b0000;
  runtime.memory.writeBytes(code, hexToBytes(LANE_BLOB));
  const aAddr = 0x200c0000;
  const bAddr = 0x200c0040;
  const outAddr = 0x200c0080;
  const writeLongs = (addr, values) => {
    const bytes = new Uint8Array(values.length * 8);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const readLongs = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  writeLongs(aAddr, [1n, 2n, 3n, 4n]);
  writeLongs(bAddr, [5n, 6n, 7n, 8n]);
  runtime.memory.writeBytes(outAddr, new Uint8Array(32));
  const call = (offset, args, count) => {
    runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
    return readLongs(count);
  };
  assert.deepEqual(call(0x00, [aAddr, bAddr, outAddr], 4), [3n, 4n, 5n, 6n], 'vperm2i128 imm=0x21 结果不符');
  runtime.memory.writeBytes(outAddr, new Uint8Array(32));
  assert.deepEqual(call(0x20, [aAddr, bAddr, outAddr], 4), [1n, 2n, 5n, 6n], 'vinserti128 高半插入结果不符');
  runtime.memory.writeBytes(outAddr, new Uint8Array(32));
  assert.deepEqual(call(0x40, [aAddr, outAddr], 2), [3n, 4n], 'vextracti128 高半提取结果不符');
}


/** AVX2 vpalignr：每个 128 位通道拼接 src1(高)/src2(低) 后按 imm8 字节右移。 */
const PALIGNR_BLOB = '8b44240c8b4c24088b542404c5fe6f02c4e37d0f0103c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x200d0000;
  runtime.memory.writeBytes(code, hexToBytes(PALIGNR_BLOB));
  const aAddr = 0x200e0000;
  const bAddr = 0x200e0040;
  const outAddr = 0x200e0080;
  const writeLongs = (addr, values) => {
    const bytes = new Uint8Array(values.length * 8);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  writeLongs(aAddr, [1n, 2n, 3n, 4n]);
  writeLongs(bAddr, [5n, 6n, 7n, 8n]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  let actual = '';
  for (let i = 0; i < 32; i += 1) actual += (runtime.memory.readU8(outAddr + i) >>> 0).toString(16).padStart(2, '0');
  assert.equal(actual, '0000000000060000000000000001000000000000000800000000000000030000', 'vpalignr256 结果不符');
}


/** AVX2 掩码访存：VPMASKMOVD 加载（未选 lane 清零）与存储（未选 lane 不改内存）。 */
const MASK_BLOB = ''
  + '8b44240c8b4c24048b542408c5fe6f02c4e27d8c01c5fe7f00c5f877c3909090'
  + '8b4424048b4c240c8b542408c5fe6f02c5fe6f09c4e27d8e08c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x200f0000;
  runtime.memory.writeBytes(code, hexToBytes(MASK_BLOB));
  const baseAddr = 0x20100000;
  const maskAddr = 0x20100040;
  const outAddr = 0x20100080;
  const valAddr = 0x201000c0;
  const writeInts = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4);
    const view = new Int32Array(bytes.buffer);
    values.forEach((v, i) => { view[i] = v | 0; });
    runtime.memory.writeBytes(addr, bytes);
  };
  const readInts = (addr) => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(addr + i * 4) | 0);
  const mask = [0x80000000, 0, 0x80000000, 0x80000000, 0, 0x80000000, 0x80000000, 0x80000000].map((v) => v | 0);
  const base = [100, 101, 102, 103, 104, 105, 106, 107];
  const val = [200, 201, 202, 203, 204, 205, 206, 207];
  writeInts(baseAddr, base);
  writeInts(maskAddr, mask);
  writeInts(outAddr, [9, 9, 9, 9, 9, 9, 9, 9]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: baseAddr }, { size: 1, value: maskAddr }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(readInts(outAddr), [100, 0, 102, 103, 0, 105, 106, 107], 'vpmaskmovd 加载未选 lane 应清零');
  writeInts(baseAddr, base);
  writeInts(valAddr, val);
  runtime.callNative(MACHINE.I386, code + 0x20, [
    { size: 1, value: baseAddr }, { size: 1, value: maskAddr }, { size: 1, value: valAddr },
  ], 'V');
  assert.deepEqual(readInts(baseAddr), [200, 101, 202, 203, 104, 205, 206, 207], 'vpmaskmovd 存储未选 lane 应保持原内存');
}


/** AVX2 整数加减/乘法：qword add/sub、word add/sub/mullw、dword mulld。 */
const INT_BLOB = ''
  + '8b44240c8b4c24048b542408c5fe6f02c5fdd401c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdfb01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24048b542408c5fe6f02c5fdfd01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdf901c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24048b542408c5fe6f02c5fdd501c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24048b542408c5fe6f02c4e27d4001c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20110000;
  runtime.memory.writeBytes(code, hexToBytes(INT_BLOB));
  const aAddr = 0x20120000;
  const bAddr = 0x20120040;
  const outAddr = 0x20120080;
  const writeQ = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const readQ = (addr, count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(addr + i * 8));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const read16 = (addr, count) => Array.from({ length: count }, (_, i) => readInt16(runtime.memory, addr + i * 2));
  const readInt16 = (mem, addr) => {
    const lo = mem.readU16(addr);
    return (lo & 0x8000) ? lo - 0x10000 : lo;
  };
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4);
    const view = new Int32Array(bytes.buffer);
    values.forEach((v, i) => { view[i] = v | 0; });
    runtime.memory.writeBytes(addr, bytes);
  };
  const read32 = (addr, count) => Array.from({ length: count }, (_, i) => memInt32(runtime.memory, addr + i * 4));
  const memInt32 = (mem, addr) => mem.readU32(addr) | 0;
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  writeQ(aAddr, [1n, 2n, 3n, 4n]); writeQ(bAddr, [5n, 6n, 7n, 8n]);
  call(0x00, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readQ(outAddr, 4), [6n, 8n, 10n, 12n], 'vpaddq256 结果不符');
  call(0x20, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readQ(outAddr, 4), [0xfffffffffffffffcn, 0xfffffffffffffffcn, 0xfffffffffffffffcn, 0xfffffffffffffffcn], 'vpsubq256 结果不符');
  write16(aAddr, Array.from({ length: 16 }, (_, i) => i + 1));
  write16(bAddr, Array(16).fill(10));
  call(0x40, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(outAddr, 16), Array.from({ length: 16 }, (_, i) => i + 11), 'vpaddw256 结果不符');
  call(0x60, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(outAddr, 16), Array.from({ length: 16 }, (_, i) => i - 9), 'vpsubw256 结果不符');
  call(0x80, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(outAddr, 16), Array.from({ length: 16 }, (_, i) => (i + 1) * 10), 'vpmullw256 结果不符');
  write32(aAddr, [2, -3, 4, -5, 6, -7, 8, -9]); write32(bAddr, [3, 3, 3, 3, 3, 3, 3, 3]);
  call(0xa0, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read32(outAddr, 8), [6, -9, 12, -15, 18, -21, 24, -27], 'vpmulld256 结果不符');
}


/** AVX2 立即数打包移位：vpslld/vpsrlw/vpsrad 与 vpslldq/vpsrldq。 */
const SHIFT_BLOB = ''
  + '8b4424088b4c2404c5fe6f01c5fd72f003c5fe7f00c5f877c390909090909090'
  + '8b4424088b4c2404c5fe6f01c5fd71d003c5fe7f00c5f877c390909090909090'
  + '8b4424088b4c2404c5fe6f01c5fd72e003c5fe7f00c5f877c390909090909090'
  + '8b4424088b4c2404c5fe6f01c5fd73f803c5fe7f00c5f877c390909090909090'
  + '8b4424088b4c2404c5fe6f01c5fd73d803c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20130000;
  runtime.memory.writeBytes(code, hexToBytes(SHIFT_BLOB));
  const inAddr = 0x20140000;
  const outAddr = 0x20140040;
  const writeBytes = (addr, bytes) => runtime.memory.writeBytes(addr, bytes);
  const readBytes = (addr, count) => Array.from({ length: count }, (_, i) => runtime.memory.readU8(addr + i));
  const writeU32 = (values) => {
    const bytes = new Uint8Array(32);
    const view = new Uint32Array(bytes.buffer);
    values.forEach((v, i) => { view[i] = v >>> 0; });
    writeBytes(inAddr, bytes);
  };
  const readU32 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const src32 = [1, 0xffffffff, 3, 0xfffffffc, 0x12345678, 7, 8, 9];
  writeU32(src32);
  call(0x00);
  assert.deepEqual(readU32(), [8, 0xfffffff8, 24, 0xffffffe0, 0x91a2b3c0, 56, 64, 72], 'vpslld256 结果不符');
  const src16 = [1, 2, 3, 4, 5, 6, 7, 8, -1, -2, -3, -4, 100, 200, -100, -200];
  const bytes16 = new Uint8Array(32);
  const view16 = new DataView(bytes16.buffer);
  src16.forEach((v, i) => view16.setInt16(i * 2, v, true));
  writeBytes(inAddr, bytes16);
  call(0x20);
  const got16 = Array.from({ length: 16 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  assert.deepEqual(got16, src16.map((v) => (v & 0xffff) >>> 3), 'vpsrlw256 结果不符');
  writeU32([8, 0xfffffff8, 24, 0xffffffe0, 100, 0xffffff9c, 0x7fffffff, 0x80000000]);
  call(0x40);
  const expectedSra = [8, 0xfffffff8, 24, 0xffffffe0, 100, 0xffffff9c, 0x7fffffff, 0x80000000].map((v) => (v | 0) >> 3 >>> 0);
  assert.deepEqual(readU32(), expectedSra, 'vpsrad256 结果不符');
  const bytes = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));
  writeBytes(inAddr, bytes);
  call(0x60);
  const expectL = new Uint8Array(32);
  for (let h = 0; h < 2; h += 1) for (let i = 0; i < 16; i += 1) if (i >= 3) expectL[h * 16 + i] = bytes[h * 16 + i - 3];
  assert.deepEqual(readBytes(outAddr, 32), Array.from(expectL), 'vpslldq256 结果不符');
  call(0x80);
  const expectR = new Uint8Array(32);
  for (let h = 0; h < 2; h += 1) for (let i = 0; i < 16; i += 1) if (i + 3 < 16) expectR[h * 16 + i] = bytes[h * 16 + i + 3];
  assert.deepEqual(readBytes(outAddr, 32), Array.from(expectR), 'vpsrldq256 结果不符');
}


/** AVX2 高中/低半乘法：vpmulhw/vpmulhuw/vpmuludq/vpmuldq。 */
const MUL_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fde501c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fde401c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24048b542408c5fe6f02c5fdf401c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d2801c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20150000;
  runtime.memory.writeBytes(code, hexToBytes(MUL_BLOB));
  const aAddr = 0x20160000;
  const bAddr = 0x20160040;
  const outAddr = 0x20160080;
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const read16 = (addr) => Array.from({ length: 16 }, (_, i) => {
    const v = runtime.memory.readU16(addr + i * 2);
    return (v & 0x8000) ? v - 0x10000 : v;
  });
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const read64 = (addr) => Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(addr + i * 8));
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  const a16 = [0x4000, -0x4000, 12345, -23456, 32767, -32768, 100, -100, 1, 2, 3, 4, 5, 6, 7, 8];
  const b16 = [2, -2, 3, -3, 2, -2, -500, 500, 255, 256, 257, 258, 259, 260, 261, 262];
  const bytesA = new Uint8Array(32), bytesB = new Uint8Array(32);
  const viewA = new DataView(bytesA.buffer), viewB = new DataView(bytesB.buffer);
  a16.forEach((v, i) => viewA.setInt16(i * 2, v, true));
  b16.forEach((v, i) => viewB.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(aAddr, bytesA);
  runtime.memory.writeBytes(bAddr, bytesB);
  call(0x00, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(outAddr), a16.map((a, i) => { const v = (Math.imul(a, b16[i]) >> 16) & 0xffff; return (v & 0x8000) ? v - 0x10000 : v; }), 'vpmulhw256 结果不符');
  call(0x20, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(outAddr), a16.map((a, i) => [((a & 0xffff) * (b16[i] & 0xffff)) >>> 16].map((v) => (v & 0x8000) ? v - 0x10000 : v)[0]));
  const a32 = [0xffffffff, 1, 0x80000000, 3, 0x7fffffff, 5, 0xfffffffe, 7];
  const b32 = [2, 2, 3, 3, 4, 4, 5, 5];
  write32(aAddr, a32);
  write32(bAddr, b32);
  call(0x40, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read64(outAddr), [0x1fffffffen, 0x180000000n, 0x1fffffffcn, 0x4fffffff6n], 'vpmuludq256 结果不符');
  call(0x60, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read64(outAddr), [BigInt.asUintN(64, -2n), BigInt.asUintN(64, -3n * 0x80000000n), BigInt.asUintN(64, 0x7fffffffn * 4n), BigInt.asUintN(64, -2n * 5n)], 'vpmuldq256 结果不符');
}


/** AVX2 字节/字混合：vpshufb、vpmaddubsw、vpblendw、vpblendd。 */
const BYTE_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0001c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0401c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e37d0e01aac5fe7f00c5f877c39090'
  + '8b44240c8b4c24088b542404c5fc1002c4e37d0c01aac5fc1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20170000;
  runtime.memory.writeBytes(code, hexToBytes(BYTE_BLOB));
  const aAddr = 0x20180000;
  const bAddr = 0x20180040;
  const outAddr = 0x20180080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const writeInt16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const writeInt32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const readBytes = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU8(outAddr + i));
  const readInt16 = (count) => Array.from({ length: count }, (_, i) => {
    const v = runtime.memory.readU16(outAddr + i * 2);
    return (v & 0x8000) ? v - 0x10000 : v;
  });
  const readInt32 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU32(outAddr + i * 4) | 0);
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  const a = Array.from({ length: 32 }, (_, i) => i);
  const ctrl = Array.from({ length: 32 }, (_, i) => {
    const k = i % 16;
    return [0, 1, 15, 16, 0x80, 0x81, 2, 4, 6, 8, 10, 12, 14, 3, 5, 7][k];
  });
  writeBytes(aAddr, a); writeBytes(bAddr, ctrl);
  call(0x00, [aAddr, bAddr, outAddr]);
  assert.equal(readBytes(32).map((v) => v.toString(16).padStart(2, '0')).join(''), '00010f000000020406080a0c0e03050710111f100000121416181a1c1e131517', 'vpshufb256 结果不符');
  const ua = Array.from({ length: 32 }, (_, i) => i + 1);
  const sb = Array.from({ length: 32 }, (_, i) => (i % 16) - 8);
  writeBytes(aAddr, ua); writeBytes(bAddr, sb.map((v) => v & 0xff));
  call(0x20, [aAddr, bAddr, outAddr]);
  const expectedMadd = Array.from({ length: 16 }, (_, i) => {
    const sum = ua[i * 2] * sb[i * 2] + ua[i * 2 + 1] * sb[i * 2 + 1];
    return Math.max(-32768, Math.min(32767, sum));
  });
  assert.deepEqual(readInt16(16), expectedMadd, 'vpmaddubsw256 结果不符');
  writeInt16(aAddr, Array.from({ length: 16 }, (_, i) => i + 1));
  writeInt16(bAddr, Array.from({ length: 16 }, (_, i) => 101 + i));
  call(0x40, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readInt16(16), [1, 102, 3, 104, 5, 106, 7, 108, 9, 110, 11, 112, 13, 114, 15, 116], 'vpblendw256 结果不符');
  writeInt32(aAddr, Array.from({ length: 8 }, (_, i) => i + 1));
  writeInt32(bAddr, Array.from({ length: 8 }, (_, i) => 101 + i));
  call(0x60, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readInt32(8), [1, 102, 3, 104, 5, 106, 7, 108], 'vpblendps256 结果不符');
}


/** AVX2 半通道字重排与整数绝对值：vpshuflw/hw、vpabsb/w/d。 */
const SHUF_BLOB = ''
  + '8b4424088b4c2404c5fe70011bc5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c5ff70011bc5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d1c01c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d1d01c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d1e01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20190000;
  runtime.memory.writeBytes(code, hexToBytes(SHUF_BLOB));
  const inAddr = 0x201a0000;
  const outAddr = 0x201a0040;
  const write16 = (values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(inAddr, bytes);
  };
  const read16 = (count) => Array.from({ length: count }, (_, i) => {
    const v = runtime.memory.readU16(outAddr + i * 2);
    return (v & 0x8000) ? v - 0x10000 : v;
  });
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  write16(Array.from({ length: 16 }, (_, i) => i + 1));
  call(0x00);
  assert.deepEqual(read16(16), [1, 2, 3, 4, 8, 7, 6, 5, 9, 10, 11, 12, 16, 15, 14, 13], 'vpshufhw256 结果不符');
  call(0x20);
  assert.deepEqual(read16(16), [4, 3, 2, 1, 5, 6, 7, 8, 12, 11, 10, 9, 13, 14, 15, 16], 'vpshuflw256 结果不符');
  const bytes8 = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes8[i] = (i % 2 ? -1 : 1) * (i + 1) & 0xff;
  runtime.memory.writeBytes(inAddr, bytes8);
  call(0x40);
  for (let i = 0; i < 32; i += 1) {
    const signed = bytes8[i] & 0x80 ? bytes8[i] - 256 : bytes8[i];
    const expected = Math.abs(signed) & 0xff;
    assert.equal(runtime.memory.readU8(outAddr + i), expected, `vpabsb256 lane ${i} 结果不符`);
  }
  const bytes16 = new Uint8Array(32);
  const view16 = new DataView(bytes16.buffer);
  const s16 = Array.from({ length: 16 }, (_, i) => (i % 2 ? -1 : 1) * (i * 100 + 7));
  s16.forEach((v, i) => view16.setInt16(i * 2, v, true));
  runtime.memory.writeBytes(inAddr, bytes16);
  call(0x60);
  assert.deepEqual(read16(16), s16.map((v) => Math.abs(v)), 'vpabsw256 结果不符');
  const bytes32 = new Uint8Array(32);
  const view32 = new DataView(bytes32.buffer);
  const s32 = Array.from({ length: 8 }, (_, i) => (i % 2 ? -1 : 1) * (i * 1000 + 9));
  s32.forEach((v, i) => view32.setInt32(i * 4, v, true));
  runtime.memory.writeBytes(inAddr, bytes32);
  call(0x80);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4) | 0), s32.map((v) => Math.abs(v)), 'vpabsd256 结果不符');
}


/** AVX2 水平加减、符号乘、乘后舍入：vphadd/vphsub、vpsign*、vpmulhrsw。 */
const HADD_BLOB = ''
  + '8b4424088b4c2404c5fe6f01c4e27d01008b44240cc5fe7f00c5f877c3909090'
  + '8b4424088b4c2404c5fe6f01c4e27d02008b44240cc5fe7f00c5f877c3909090'
  + '8b4424088b4c2404c5fe6f01c4e27d05008b44240cc5fe7f00c5f877c3909090'
  + '8b4424088b4c2404c5fe6f01c4e27d06008b44240cc5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0801c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0901c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0a01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d0b01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x201b0000;
  runtime.memory.writeBytes(code, hexToBytes(HADD_BLOB));
  const aAddr = 0x201c0000;
  const bAddr = 0x201c0040;
  const outAddr = 0x201c0080;
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const read16 = (count) => Array.from({ length: count }, (_, i) => {
    const v = runtime.memory.readU16(outAddr + i * 2);
    return (v & 0x8000) ? v - 0x10000 : v;
  });
  const read32 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU32(outAddr + i * 4) | 0);
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  const a16 = Array.from({ length: 16 }, (_, i) => i + 1);
  const b16 = Array.from({ length: 16 }, (_, i) => 101 + i);
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x00, [aAddr, bAddr, outAddr]);
  const expectHaddW = [
    a16[0] + a16[1], a16[2] + a16[3], a16[4] + a16[5], a16[6] + a16[7],
    b16[0] + b16[1], b16[2] + b16[3], b16[4] + b16[5], b16[6] + b16[7],
    a16[8] + a16[9], a16[10] + a16[11], a16[12] + a16[13], a16[14] + a16[15],
    b16[8] + b16[9], b16[10] + b16[11], b16[12] + b16[13], b16[14] + b16[15],
  ];
  assert.deepEqual(read16(16), expectHaddW, 'vphaddw256 结果不符');
  call(0x20, [aAddr, bAddr, outAddr]);
  const a32 = Array.from({ length: 8 }, (_, i) => i + 1);
  const b32 = Array.from({ length: 8 }, (_, i) => 101 + i);
  // 复用同一段代码前先把 a32/b32 写回（调用前已写入 a16/b16，这里重新写）
  write32(aAddr, a32); write32(bAddr, b32);
  call(0x20, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read32(8), [
    a32[0] + a32[1], a32[2] + a32[3], b32[0] + b32[1], b32[2] + b32[3],
    a32[4] + a32[5], a32[6] + a32[7], b32[4] + b32[5], b32[6] + b32[7],
  ], 'vphaddd256 结果不符');
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x40, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(16), [
    a16[0] - a16[1], a16[2] - a16[3], a16[4] - a16[5], a16[6] - a16[7],
    b16[0] - b16[1], b16[2] - b16[3], b16[4] - b16[5], b16[6] - b16[7],
    a16[8] - a16[9], a16[10] - a16[11], a16[12] - a16[13], a16[14] - a16[15],
    b16[8] - b16[9], b16[10] - b16[11], b16[12] - b16[13], b16[14] - b16[15],
  ], 'vphsubw256 结果不符');
  write32(aAddr, a32); write32(bAddr, b32);
  call(0x60, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read32(8), [
    a32[0] - a32[1], a32[2] - a32[3], b32[0] - b32[1], b32[2] - b32[3],
    a32[4] - a32[5], a32[6] - a32[7], b32[4] - b32[5], b32[6] - b32[7],
  ], 'vphsubd256 结果不符');
  // vpsignb / vpsignw / vpsignd
  const signA = [1, -2, 3, -4, 5, 0, -7, 8, 9, -10, 11, -12, 13, 0, -15, 16];
  const signB = [2, -3, 0, 5, -6, 7, 8, -9, 0, 4, -5, 6, -7, 8, 9, -10];
  const bytesA = new Uint8Array(32), bytesB = new Uint8Array(32);
  for (let i = 0; i < 16; i += 1) {
    bytesA[i] = signA[i] & 0xff; bytesB[i] = signB[i] & 0xff;
    bytesA[16 + i] = (-signA[i]) & 0xff; bytesB[16 + i] = (signB[i] | 1) & 0xff;
  }
  runtime.memory.writeBytes(aAddr, bytesA); runtime.memory.writeBytes(bAddr, bytesB);
  call(0x80, [aAddr, bAddr, outAddr]);
  for (let i = 0; i < 32; i += 1) {
    const ai = bytesA[i] & 0x80 ? bytesA[i] - 256 : bytesA[i];
    const bi = bytesB[i] & 0x80 ? bytesB[i] - 256 : bytesB[i];
    const expected = (bi < 0 ? -ai : bi === 0 ? 0 : ai) & 0xff;
    assert.equal(runtime.memory.readU8(outAddr + i), expected, `vpsignb256 lane ${i} 结果不符`);
  }
  const signA16 = Array.from({ length: 16 }, (_, i) => (i % 3 === 0 ? 0 : (i % 2 ? -1 : 1) * (i * 7 + 3)));
  const signB16 = Array.from({ length: 16 }, (_, i) => (i % 4 === 0 ? 0 : (i % 3 ? -1 : 1) * (i + 1)));
  write16(aAddr, signA16); write16(bAddr, signB16);
  call(0xa0, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(16), signA16.map((a, i) => signB16[i] < 0 ? -a : signB16[i] === 0 ? 0 : a), 'vpsignw256 结果不符');
  const signA32 = Array.from({ length: 8 }, (_, i) => (i % 3 === 0 ? 0 : (i % 2 ? -1 : 1) * (i * 1000 + 5)));
  const signB32 = Array.from({ length: 8 }, (_, i) => (i % 4 === 0 ? 0 : (i % 3 ? -1 : 1) * (i + 1)));
  write32(aAddr, signA32); write32(bAddr, signB32);
  call(0xc0, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read32(8), signA32.map((a, i) => signB32[i] < 0 ? -a : signB32[i] === 0 ? 0 : a), 'vpsignd256 结果不符');
  // vpmulhrsw
  const mulA = [1000, -1000, 20000, -20000, 32767, -32768, 12345, -23456, 100, -100, 200, -200, 300, -300, 400, -400];
  const mulB = [2000, 2000, -30000, -30000, 16384, 16384, 7777, -7777, 1, -1, 1000, -1000, 16384, -16384, 3, -3];
  write16(aAddr, mulA); write16(bAddr, mulB);
  call(0xe0, [aAddr, bAddr, outAddr]);
  const expectMul = mulA.map((a, i) => {
    const v = (((a * mulB[i]) >> 14) + 1) >> 1;
    return Math.max(-32768, Math.min(32767, v));
  });
  assert.deepEqual(read16(16), expectMul, 'vpmulhrsw256 结果不符');
}


/** AVX2 打包/解包与饱和：vpunpck*、vpacksswb/uswb/ssdw。 */
const UNPACK_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6001c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6801c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6101c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6901c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fc1002c5fc1401c5fc1100c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fc1002c5fc1501c5fc1100c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6301c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6701c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6b01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x201d0000;
  runtime.memory.writeBytes(code, hexToBytes(UNPACK_BLOB));
  const aAddr = 0x201e0000, bAddr = 0x201e0040, outAddr = 0x201e0080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read16 = (count) => Array.from({ length: count }, (_, i) => {
    const v = runtime.memory.readU16(outAddr + i * 2); return (v & 0x8000) ? v - 0x10000 : v;
  });
  const read32 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU32(outAddr + i * 4) | 0);
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const a8 = Array.from({ length: 32 }, (_, i) => i);
  const b8 = Array.from({ length: 32 }, (_, i) => 100 + i);
  writeBytes(aAddr, a8); writeBytes(bAddr, b8);
  call(0x00);
  const expectLbw = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 0; i < 8; i += 1) expectLbw.push(a8[lane * 16 + i], b8[lane * 16 + i]);
  assert.deepEqual(Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i)), expectLbw, 'vpunpcklbw256 结果不符');
  call(0x20);
  const expectHbw = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 8; i < 16; i += 1) expectHbw.push(a8[lane * 16 + i], b8[lane * 16 + i]);
  assert.deepEqual(Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i)), expectHbw, 'vpunpckhbw256 结果不符');
  const a16 = Array.from({ length: 16 }, (_, i) => i + 1), b16 = Array.from({ length: 16 }, (_, i) => 101 + i);
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x40);
  const expectLwd = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 0; i < 4; i += 1) expectLwd.push(a16[lane * 8 + i], b16[lane * 8 + i]);
  assert.deepEqual(read16(16), expectLwd, 'vpunpcklwd256 结果不符');
  call(0x60);
  const expectHwd = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 4; i < 8; i += 1) expectHwd.push(a16[lane * 8 + i], b16[lane * 8 + i]);
  assert.deepEqual(read16(16), expectHwd, 'vpunpckhwd256 结果不符');
  const a32 = Array.from({ length: 8 }, (_, i) => i + 1), b32 = Array.from({ length: 8 }, (_, i) => 101 + i);
  write32(aAddr, a32); write32(bAddr, b32);
  call(0x80);
  const expectLdq = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 0; i < 2; i += 1) expectLdq.push(a32[lane * 4 + i], b32[lane * 4 + i]);
  assert.deepEqual(read32(8), expectLdq, 'vunpcklps256 结果不符');
  call(0xa0);
  const expectHdq = [];
  for (let lane = 0; lane < 2; lane += 1) for (let i = 2; i < 4; i += 1) expectHdq.push(a32[lane * 4 + i], b32[lane * 4 + i]);
  assert.deepEqual(read32(8), expectHdq, 'vunpckhps256 结果不符');
  // pack
  const pa16 = [100, 200, 300, -300, -129, 128, 0, 32767, 1, -1, 255, 256, -255, -256, 10, 20];
  const pb16 = [101, 201, 301, -301, -128, 127, 5, 32766, 2, -2, 254, 257, -254, -257, 30, 40];
  write16(aAddr, pa16); write16(bAddr, pb16);
  call(0xc0);
  const sat = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const expectedPack = new Array(32).fill(0);
  for (let lane = 0; lane < 2; lane += 1) {
    for (let i = 0; i < 8; i += 1) {
      expectedPack[lane * 16 + i] = sat(pa16[lane * 8 + i], -128, 127) & 0xff;
      expectedPack[lane * 16 + 8 + i] = sat(pb16[lane * 8 + i], -128, 127) & 0xff;
    }
  }
  assert.deepEqual(Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i)), expectedPack, 'vpacksswb256 结果不符');
  call(0xe0);
  for (let lane = 0; lane < 2; lane += 1) {
    for (let i = 0; i < 8; i += 1) {
      expectedPack[lane * 16 + i] = sat(pa16[lane * 8 + i], 0, 255);
      expectedPack[lane * 16 + 8 + i] = sat(pb16[lane * 8 + i], 0, 255);
    }
  }
  assert.deepEqual(Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i)), expectedPack, 'vpackuswb256 结果不符');
  const pa32 = [1000, -1000, 40000, -40000, 32767, -32768, 123456, -123456];
  const pb32 = [-1, 1, 65536, -65536, 30000, -30000, 999999, -999999];
  write32(aAddr, pa32); write32(bAddr, pb32);
  call(0x100);
  const expectedPackDw = [];
  for (let lane = 0; lane < 2; lane += 1) {
    for (let i = 0; i < 4; i += 1) expectedPackDw.push(sat(pa32[lane * 4 + i], -32768, 32767));
    for (let i = 0; i < 4; i += 1) expectedPackDw.push(sat(pb32[lane * 4 + i], -32768, 32767));
  }
  assert.deepEqual(read16(16), expectedPackDw, 'vpackssdw256 结果不符');
}


/** AVX2 饱和加减：有/无符号 byte/word。 */
const SAT_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fdec01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fded01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fde801c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fde901c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fddc01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fddd01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdd801c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdd901c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x201f0000;
  runtime.memory.writeBytes(code, hexToBytes(SAT_BLOB));
  const aAddr = 0x20200000, bAddr = 0x20200040, outAddr = 0x20200080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read8 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU8(outAddr + i));
  const read16 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const sat = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const a8 = Array.from({ length: 32 }, (_, i) => [100, 100, -100, -100, 127, -128, 0, 50, -1, 1, 60, 90, -90, -60, 30, -30][i % 16]);
  const b8 = Array.from({ length: 32 }, (_, i) => [100, -100, -100, 100, 100, -100, 0, 100, 1, -1, 80, 90, -90, -80, 40, -40][i % 16]);
  writeBytes(aAddr, a8); writeBytes(bAddr, b8);
  call(0x00);
  assert.deepEqual(read8(32), a8.map((a, i) => sat(a + b8[i], -128, 127) & 0xff), 'vpaddsb256 结果不符');
  call(0x40);
  assert.deepEqual(read8(32), a8.map((a, i) => sat(a - b8[i], -128, 127) & 0xff), 'vpsubsb256 结果不符');
  const aw = Array.from({ length: 16 }, (_, i) => [30000, -30000, 20000, -20000, 32767, -32768, 100, -100, 12345, -12345, 5, -5, 25000, -25000, 1000, -1000][i]);
  const bw = Array.from({ length: 16 }, (_, i) => [10000, -10000, -30000, 30000, 20000, -20000, 500, -500, 10000, -10000, 50, -50, -20000, 20000, 30000, -30000][i]);
  write16(aAddr, aw); write16(bAddr, bw);
  call(0x20);
  assert.deepEqual(read16(16), aw.map((a, i) => sat(a + bw[i], -32768, 32767) & 0xffff), 'vpaddsw256 结果不符');
  call(0x60);
  assert.deepEqual(read16(16), aw.map((a, i) => sat(a - bw[i], -32768, 32767) & 0xffff), 'vpsubsw256 结果不符');
  const au8 = Array.from({ length: 32 }, (_, i) => [200, 250, 10, 10, 128, 0, 255, 100][i % 8]);
  const bu8 = Array.from({ length: 32 }, (_, i) => [100, 10, 200, 250, 128, 0, 1, 100][i % 8]);
  writeBytes(aAddr, au8); writeBytes(bAddr, bu8);
  call(0x80);
  assert.deepEqual(read8(32), au8.map((a, i) => sat(a + bu8[i], 0, 255)), 'vpaddusb256 结果不符');
  call(0xc0);
  assert.deepEqual(read8(32), au8.map((a, i) => sat(a - bu8[i], 0, 255)), 'vpsubusb256 结果不符');
  const au16 = Array.from({ length: 16 }, (_, i) => [60000, 50000, 100, 0, 65535, 40000][i % 6]);
  const bu16 = Array.from({ length: 16 }, (_, i) => [10000, 20000, 500, 0, 1, 50000][i % 6]);
  write16(aAddr, au16); write16(bAddr, bu16);
  call(0xa0);
  assert.deepEqual(read16(16), au16.map((a, i) => sat(a + bu16[i], 0, 65535)), 'vpaddusw256 结果不符');
  call(0xe0);
  assert.deepEqual(read16(16), au16.map((a, i) => sat(a - bu16[i], 0, 65535)), 'vpsubusw256 结果不符');
}


/** AVX2 min/max：无符号 byte、有符号 word、有符号/无符号 dword。 */
const MINMAX_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fdda01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdde01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdea01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdee01c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3901c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3d01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3a01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3e01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3b01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3f01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20210000;
  runtime.memory.writeBytes(code, hexToBytes(MINMAX_BLOB));
  const aAddr = 0x20220000, bAddr = 0x20220040, outAddr = 0x20220080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read8 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU8(outAddr + i));
  const read16 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const read32 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const a8 = Array.from({ length: 32 }, (_, i) => (i * 37) & 0xff);
  const b8 = Array.from({ length: 32 }, (_, i) => (250 - i * 29) & 0xff);
  writeBytes(aAddr, a8); writeBytes(bAddr, b8);
  call(0x00);
  assert.deepEqual(read8(32), a8.map((v, i) => Math.min(v, b8[i])), 'vpminub256 结果不符');
  call(0x20);
  assert.deepEqual(read8(32), a8.map((v, i) => Math.max(v, b8[i])), 'vpmaxub256 结果不符');
  const s16 = (v) => { v &= 0xffff; return (v & 0x8000) ? v - 0x10000 : v; };
  const a16 = Array.from({ length: 16 }, (_, i) => s16((i % 2 ? -1 : 1) * (i * 3000 + 7)));
  const b16 = Array.from({ length: 16 }, (_, i) => s16((i % 2 ? 1 : -1) * (i * 2500 + 13)));
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x40);
  assert.deepEqual(read16(16).map((v) => (v & 0x8000 ? v - 0x10000 : v)), a16.map((v, i) => Math.min(v, b16[i])), 'vpminsw256 结果不符');
  call(0x60);
  assert.deepEqual(read16(16).map((v) => (v & 0x8000 ? v - 0x10000 : v)), a16.map((v, i) => Math.max(v, b16[i])), 'vpmaxsw256 结果不符');
  const a32s = [1, -1, 30000, -30000, 0x7fffffff, -2147483648, 123456, -123456];
  const b32s = [-1, 1, -30000, 30000, -2147483648, 0x7fffffff, -123456, 123456];
  write32(aAddr, a32s); write32(bAddr, b32s);
  call(0x80);
  assert.deepEqual(read32(8).map((v) => v | 0), a32s.map((v, i) => Math.min(v, b32s[i])), 'vpminsd256 结果不符');
  call(0xa0);
  assert.deepEqual(read32(8).map((v) => v | 0), a32s.map((v, i) => Math.max(v, b32s[i])), 'vpmaxsd256 结果不符');
  const a16u = Array.from({ length: 16 }, (_, i) => (i * 4001 + 100) & 0xffff);
  const b16u = Array.from({ length: 16 }, (_, i) => (65000 - i * 3900) & 0xffff);
  write16(aAddr, a16u.map((v) => (v & 0x8000) ? v - 0x10000 : v));
  write16(bAddr, b16u.map((v) => (v & 0x8000) ? v - 0x10000 : v));
  call(0xc0);
  assert.deepEqual(read16(16), a16u.map((v, i) => Math.min(v, b16u[i])), 'vpminuw256 结果不符');
  call(0xe0);
  assert.deepEqual(read16(16), a16u.map((v, i) => Math.max(v, b16u[i])), 'vpmaxuw256 结果不符');
  const a32u = [0, 0xffffffff, 1, 0x80000000, 100, 0x7fffffff, 0xfffffffe, 42];
  const b32u = [0xffffffff, 0, 0x80000000, 1, 0x7fffffff, 100, 42, 0xfffffffe];
  write32(aAddr, a32u); write32(bAddr, b32u);
  call(0x100);
  assert.deepEqual(read32(8), a32u.map((v, i) => Math.min(v, b32u[i])), 'vpminud256 结果不符');
  call(0x120);
  assert.deepEqual(read32(8), a32u.map((v, i) => Math.max(v, b32u[i])), 'vpmaxud256 结果不符');
}


/** AVX2 qword permute 与 64 位比较。 */
const PERM_BLOB = ''
  + '8b4424088b4c2404c4e3fd01011bc5fc1100c5f877c390909090909090909090'
  + '8b4424088b4c2404c4e3fd01011bc5fc1100c5f877c390909090909090909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d2901c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3701c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20230000;
  runtime.memory.writeBytes(code, hexToBytes(PERM_BLOB));
  const aAddr = 0x20240000, bAddr = 0x20240040, outAddr = 0x20240080;
  const writeQ = (addr, values) => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true));
    runtime.memory.writeBytes(addr, bytes);
  };
  const readQ = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  writeQ(aAddr, [1n, 2n, 3n, 4n]);
  call(0x00, [aAddr, outAddr]);
  assert.deepEqual(readQ(4), [4n, 3n, 2n, 1n], 'vpermpd256 结果不符');
  call(0x20, [aAddr, outAddr]);
  assert.deepEqual(readQ(4), [4n, 3n, 2n, 1n], 'vpermpd256(2) 结果不符');
  writeQ(aAddr, [1n, 2n, 3n, 4n]);
  writeQ(bAddr, [1n, 9n, 3n, 9n]);
  call(0x40, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readQ(4), [0xffffffffffffffffn, 0n, 0xffffffffffffffffn, 0n], 'vpcmpeqq256 结果不符');
  writeQ(aAddr, [-1n, 5n, 3n, -7n]);
  writeQ(bAddr, [0n, 5n, 4n, -8n]);
  call(0x60, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readQ(4), [0n, 0n, 0n, 0xffffffffffffffffn], 'vpcmpgtq256 结果不符');
}


/** AVX2 vpmovmskb：32 个字节最高位打包进 GPR。 */
const MOVEMASK_BLOB = '8b4424088b4c2404c5fe6f01c5fdd7c88908c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20250000;
  runtime.memory.writeBytes(code, hexToBytes(MOVEMASK_BLOB));
  const inAddr = 0x20260000, outAddr = 0x20260040;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes[i] = (i % 3 === 0 || i === 31) ? 0x80 : (i % 3 === 1 ? 0x7f : 0);
  runtime.memory.writeBytes(inAddr, bytes);
  let expected = 0;
  for (let i = 0; i < 32; i += 1) if (bytes[i] & 0x80) expected |= 1 << i;
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  assert.equal(runtime.memory.readU32(outAddr), expected >>> 0, 'vpmovmskb256 结果不符');
}


/** AVX2 扩展搬运：vpmovsx 与 vpmovzx 的 byte/word/dword 加宽。 */
const WIDEN_BLOB = ''
  + '8b4424088b4c2404c4e27d3001c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d3101c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d3201c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d3301c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d3401c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d3501c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2001c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2101c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2201c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2301c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2401c5fe7f00c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e27d2501c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20270000;
  runtime.memory.writeBytes(code, hexToBytes(WIDEN_BLOB));
  const inAddr = 0x20280000, outAddr = 0x20280040;
  const writeBytes = (values) => runtime.memory.writeBytes(inAddr, new Uint8Array(values));
  const write16 = (values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true)); runtime.memory.writeBytes(inAddr, bytes);
  };
  const write32 = (values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true)); runtime.memory.writeBytes(inAddr, bytes);
  };
  const readU16 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const readU32 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const readU64 = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const src8 = [0, 1, 127, 128, 255, 0x80, 0x7f, 42, 250, 10, 20, 30, 40, 50, 60, 70];
  writeBytes(src8);
  call(0x00);
  assert.deepEqual(readU16(16), src8.map((v) => v & 0xff), 'vpmovzxbw256 结果不符');
  call(0x20);
  assert.deepEqual(readU32(8), src8.slice(0, 8), 'vpmovzxbd256 结果不符');
  call(0x40);
  assert.deepEqual(readU64(4), src8.slice(0, 4).map((v) => BigInt(v)), 'vpmovzxbq256 结果不符');
  const src8signed16 = src8.map((v) => (v & 0x80) ? v - 256 : v);
  const src8signed = src8signed16.slice(0, 8);
  const src16 = [0, 1, 0x7fff, 0x8000, 0xffff, 0x1234, 0xfffe, 0x7ffe, 0, 1, 2, 3, 4, 5, 6, 7];
  write16(src16);
  call(0x60);
  assert.deepEqual(readU32(8), src16.slice(0, 8), 'vpmovzxwd256 结果不符');
  call(0x80);
  assert.deepEqual(readU64(4), [src16[0], src16[1], src16[2], src16[3]].map((v) => BigInt(v)), 'vpmovzxwq256 结果不符');
  const src32 = [0, 1, 0x7fffffff, 0x80000000];
  write32(src32);
  call(0xa0);
  assert.deepEqual(readU64(4), src32.map((v) => BigInt(v)), 'vpmovzxdq256 结果不符');
  // signed variants
  writeBytes(src8.map((v) => v & 0xff));
  call(0xc0);
  assert.deepEqual(readU16(16).map((v) => (v & 0x8000 ? v - 0x10000 : v)), src8signed16, 'vpmovsxbw256 结果不符');
  writeBytes(src8.slice(0, 8).map((v) => v & 0xff));
  call(0xe0);
  assert.deepEqual(readU32(8).map((v) => v | 0), src8signed, 'vpmovsxbd256 结果不符');
  writeBytes(src8.slice(0, 4).map((v) => v & 0xff));
  call(0x100);
  assert.deepEqual(readU64(4).map((v) => BigInt.asIntN(64, v)), src8.slice(0, 4).map((v) => BigInt((v & 0x80) ? v - 256 : v)), 'vpmovsxbq256 结果不符');
}


/** AVX2 平均与 SAD：vpavgb/vpavgw（无符号四舍五入平均）与 vpsadbw（按 8 字节分组绝对差之和）。 */
const AVG_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fde001c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fde301c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fdf601c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20290000;
  runtime.memory.writeBytes(code, hexToBytes(AVG_BLOB));
  const aAddr = 0x202a0000, bAddr = 0x202a0040, outAddr = 0x202a0080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read8 = () => Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  const read16 = () => Array.from({ length: 16 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const read64 = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  const a8 = Array.from({ length: 32 }, (_, i) => (i * 53 + 17) & 0xff);
  const b8 = Array.from({ length: 32 }, (_, i) => (i * 29 + 200) & 0xff);
  writeBytes(aAddr, a8); writeBytes(bAddr, b8);
  call(0x00, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read8(), a8.map((a, i) => (a + b8[i] + 1) >>> 1), 'vpavgb256 结果不符');
  const a16 = [0, 1, 65535, 32768, 100, 65534, 12345, 54321, 2, 3, 4, 5, 6, 7, 8, 9];
  const b16 = [65535, 0, 1, 32768, 200, 1, 54321, 12345, 3, 2, 5, 4, 7, 6, 9, 8];
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x20, [aAddr, bAddr, outAddr]);
  assert.deepEqual(read16(), a16.map((a, i) => (a + b16[i] + 1) >>> 1), 'vpavgw256 结果不符');
  writeBytes(aAddr, a8); writeBytes(bAddr, b8);
  call(0x40, [aAddr, bAddr, outAddr]);
  const expectedSad = [];
  for (let group = 0; group < 4; group += 1) {
    let sum = 0;
    for (let j = 0; j < 8; j += 1) sum += Math.abs(a8[group * 8 + j] - b8[group * 8 + j]);
    expectedSad.push(BigInt(sum));
  }
  assert.deepEqual(read64(), expectedSad, 'vpsadbw256 结果不符');
}


/** AVX-512VL EVEX vpsravq（64 位按 lane 算术右移）。 */
const SRAVQ_BLOB = '8b44240c8b4c24088b542404c5fe6f0262f2fd284601c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x202b0000;
  runtime.memory.writeBytes(code, hexToBytes(SRAVQ_BLOB));
  const aAddr = 0x202c0000, bAddr = 0x202c0040, outAddr = 0x202c0080;
  const writeQ = (addr, values) => {
    const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true)); runtime.memory.writeBytes(addr, bytes);
  };
  const readQ = (count) => Array.from({ length: count }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const a = [-1n, -2n, -8n, 16n];
  const counts = [1n, 63n, 64n, 3n];
  writeQ(aAddr, a); writeQ(bAddr, counts);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const expected = a.map((v, i) => {
    const c = counts[i];
    if (c > 63n) return v < 0n ? 0xffffffffffffffffn : 0n;
    return BigInt.asUintN(64, v >> c);
  });
  assert.deepEqual(readQ(4), expected, 'vpsravq256 结果不符');
}


/** AVX2 vptest：ZF 与 CF 掩码测试。 */
const PTEST_BLOB = ''
  + '8b4424048b4c2408c5fe6f0131c9c4e27d17008b44240c0f94c18908c5f877c3'
  + '8b4424088b4c2404c5fe6f0131c9c4e27d17008b44240c0f92c18908c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x202d0000;
  runtime.memory.writeBytes(code, hexToBytes(PTEST_BLOB));
  const aAddr = 0x202e0000, bAddr = 0x202e0040, outAddr = 0x202e0080;
  const writeQ = (addr, values) => {
    const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigInt64(i * 8, BigInt(v), true)); runtime.memory.writeBytes(addr, bytes);
  };
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  writeQ(aAddr, [1n, 0n, 0n, 0n]); writeQ(bAddr, [1n, 2n, 0n, 0n]);
  call(0x00);
  assert.equal(runtime.memory.readU32(outAddr), 0, 'vptest ZF 结果不符');
  call(0x20);
  assert.equal(runtime.memory.readU32(outAddr), 0, 'vptest CF 结果不符');
  writeQ(aAddr, [0n, 0n, 0n, 0n]); writeQ(bAddr, [1n, 2n, 0n, 0n]);
  call(0x00);
  assert.equal(runtime.memory.readU32(outAddr), 1, 'vptest 全零 ZF 结果不符');
  call(0x20);
  assert.equal(runtime.memory.readU32(outAddr), 0, 'vptest 全零 CF 结果不符');
}


/** AVX2 有符号 byte min/max 与 packusdw（s32->u16 饱和）。 */
const MORE_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3801c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d3c01c5fe7f00c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fe6f02c4e27d2b01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x202f0000;
  runtime.memory.writeBytes(code, hexToBytes(MORE_BLOB));
  const aAddr = 0x20300000, bAddr = 0x20300040, outAddr = 0x20300080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read8 = () => Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  const read16 = () => Array.from({ length: 16 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const a = Array.from({ length: 32 }, (_, i) => (i % 2 ? 1 : -1) * ((i * 17) % 128));
  const b = Array.from({ length: 32 }, (_, i) => (i % 2 ? -1 : 1) * ((i * 23) % 128));
  writeBytes(aAddr, a.map((v) => v & 0xff)); writeBytes(bAddr, b.map((v) => v & 0xff));
  call(0x00);
  assert.deepEqual(read8().map((v) => (v & 0x80 ? v - 256 : v)), a.map((v, i) => Math.min(v, b[i]) + 0), 'vpminsb256 结果不符');
  call(0x20);
  assert.deepEqual(read8().map((v) => (v & 0x80 ? v - 256 : v)), a.map((v, i) => Math.max(v, b[i]) + 0), 'vpmaxsb256 结果不符');
  const a32 = [-1, 0, 65535, 65536, 100000, -100000, 32768, -32768];
  const b32 = [1, 70000, -5, 32767, 32768, 65535, -65536, 123456];
  write32(aAddr, a32); write32(bAddr, b32);
  call(0x40);
  const clamp = (v) => Math.max(0, Math.min(65535, v));
  const expected = [];
  for (let lane = 0; lane < 2; lane += 1) {
    for (let i = 0; i < 4; i += 1) expected.push(clamp(a32[lane * 4 + i]));
    for (let i = 0; i < 4; i += 1) expected.push(clamp(b32[lane * 4 + i]));
  }
  assert.deepEqual(read16(), expected, 'vpackusdw256 结果不符');
}


/** AVX/AVX2 通道复制：vmovddup、vmovsldup、vmovshdup。 */
const DUP_BLOB = ''
  + '8b4424088b4c2404c5ff1201c5fd1100c5f877c390909090909090909090909090'
  + '8b4424088b4c2404c5fe1201c5fc1100c5f877c390909090909090909090909090'
  + '8b4424088b4c2404c5fe1601c5fc1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20310000;
  runtime.memory.writeBytes(code, hexToBytes(DUP_BLOB));
  const inAddr = 0x20320000, outAddr = 0x20320040;
  const writeQ = (values) => {
    const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigUint64(i * 8, BigInt(v), true)); runtime.memory.writeBytes(inAddr, bytes);
  };
  const writeU32 = (values) => {
    const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v, true)); runtime.memory.writeBytes(inAddr, bytes);
  };
  const readU32 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const readQ = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  writeQ([1n, 2n, 3n, 4n]);
  call(0x00);
  assert.deepEqual(readQ(), [1n, 1n, 3n, 3n], 'vmovddup256 结果不符');
  writeU32([1, 2, 3, 4, 5, 6, 7, 8]);
  call(0x20);
  assert.deepEqual(readU32(), [1, 1, 3, 3, 5, 5, 7, 7], 'vmovsldup256 结果不符');
  call(0x40);
  assert.deepEqual(readU32(), [2, 2, 4, 4, 6, 6, 8, 8], 'vmovshdup256 结果不符');
}


/** AVX2 变量 permute：vpermilps（控制低 2 位）与 vpermilpd（控制 bit1）。 */
const PERMIL_BLOB = ''
  + '8b44240c8b4c24088b542404c5fc1002c4e27d0c01c5fc1100c5f877c3909090'
  + '8b44240c8b4c24088b542404c5fd1002c4e27d0d01c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20330000;
  runtime.memory.writeBytes(code, hexToBytes(PERMIL_BLOB));
  const aAddr = 0x20340000, bAddr = 0x20340040, outAddr = 0x20340080;
  const writeU32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const writeQ = (addr, values) => {
    const bytes = new Uint8Array(values.length * 8); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setBigUint64(i * 8, BigInt(v), true)); runtime.memory.writeBytes(addr, bytes);
  };
  const readU32 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const readQ = () => Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const call = (offset, args) => runtime.callNative(MACHINE.I386, code + offset, args.map((v) => ({ size: 1, value: v })), 'V');
  writeU32(aAddr, [0, 1, 2, 3, 4, 5, 6, 7]);
  writeU32(bAddr, [3, 2, 1, 0, 7, 6, 5, 4]);
  call(0x00, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readU32(), [3, 2, 1, 0, 7, 6, 5, 4], 'vpermilps256 结果不符');
  writeQ(aAddr, [10n, 20n, 30n, 40n]); writeQ(bAddr, [2n, 0n, 2n, 0n]);
  call(0x20, [aAddr, bAddr, outAddr]);
  assert.deepEqual(readQ(), [20n, 10n, 40n, 30n], 'vpermilpd256 结果不符');
}


/** AVX2 vpermilpd 立即数。 */
const PERMILPD_IMM_BLOB = '8b4424088b4c2404c4e37d050104c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20350000;
  runtime.memory.writeBytes(code, hexToBytes(PERMILPD_IMM_BLOB));
  const inAddr = 0x20360000, outAddr = 0x20360040;
  const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
  [10n, 20n, 30n, 40n].forEach((v, i) => view.setBigUint64(i * 8, v, true));
  runtime.memory.writeBytes(inAddr, bytes);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  assert.deepEqual(got, [10n, 10n, 40n, 30n], 'vpermilpd 立即数 256 结果不符');
}


/** AVX2 有符号比较：vpcmpgtb/w/d。 */
const CMPGT_BLOB = ''
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6401c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6501c5fe7f00c5f877c390909090'
  + '8b44240c8b4c24088b542404c5fe6f02c5fd6601c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20370000;
  runtime.memory.writeBytes(code, hexToBytes(CMPGT_BLOB));
  const aAddr = 0x20380000, bAddr = 0x20380040, outAddr = 0x20380080;
  const writeBytes = (addr, values) => runtime.memory.writeBytes(addr, new Uint8Array(values));
  const write16 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 2); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const write32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setInt32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const read8 = () => Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  const read16 = () => Array.from({ length: 16 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  const read32 = () => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const a8 = Array.from({ length: 32 }, (_, i) => ((i * 37) % 256) - 128);
  const b8 = Array.from({ length: 32 }, (_, i) => ((i * 29 + 50) % 256) - 128);
  writeBytes(aAddr, a8.map((v) => v & 0xff)); writeBytes(bAddr, b8.map((v) => v & 0xff));
  call(0x00);
  assert.deepEqual(read8(), a8.map((v, i) => v > b8[i] ? 0xff : 0), 'vpcmpgtb256 结果不符');
  const s16 = (v) => { v &= 0xffff; return (v & 0x8000) ? v - 0x10000 : v; };
  const a16 = Array.from({ length: 16 }, (_, i) => s16(i * 6000 - 40000));
  const b16 = Array.from({ length: 16 }, (_, i) => s16(i * -3000 + 10000));
  write16(aAddr, a16); write16(bAddr, b16);
  call(0x20);
  assert.deepEqual(read16(), a16.map((v, i) => v > b16[i] ? 0xffff : 0), 'vpcmpgtw256 结果不符');
  const a32 = [-2147483648, -1, 0, 1, 100000, -100000, 2147483647, 500];
  const b32 = [-2147483648, 0, 0, -1, 99999, -99999, 2147483646, 501];
  write32(aAddr, a32); write32(bAddr, b32);
  call(0x40);
  assert.deepEqual(read32(), a32.map((v, i) => v > b32[i] ? 0xffffffff : 0), 'vpcmpgtd256 结果不符');
}


/** AVX/SSE4.1 vinsertps（VEX 128 位）。 */
const INSERTPS_BLOB = '8b44240c8b4c24088b542404c5f81002c4e3792141040ac5f81100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20390000;
  runtime.memory.writeBytes(code, hexToBytes(INSERTPS_BLOB));
  const aAddr = 0x203a0000, bAddr = 0x203a0040, outAddr = 0x203a0080;
  const writeU32 = (addr, values) => {
    const bytes = new Uint8Array(values.length * 4); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  writeU32(aAddr, [1, 2, 3, 4]); writeU32(bAddr, [5, 6, 7, 8]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [6, 0, 3, 0], 'vinsertps 结果不符');
}


/** VEX vextractps（128 位，写入 GPR）。 */
const EXTRACTPS_BLOB = '8b4424088b4c2404c5f81001c4e37917c1028908c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x203b0000;
  runtime.memory.writeBytes(code, hexToBytes(EXTRACTPS_BLOB));
  const aAddr = 0x203c0000, outAddr = 0x203c0040;
  const bytes = new Uint8Array(16); const view = new DataView(bytes.buffer);
  [1, 2, 3, 4].forEach((v, i) => view.setUint32(i * 4, v, true));
  runtime.memory.writeBytes(aAddr, bytes);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: outAddr },
  ], 'V');
  assert.equal(runtime.memory.readU32(outAddr), 3, 'vextractps 结果不符');
}


/** F16C：vcvtph2ps 与 vcvtps2ph（就近取偶）。 */
const F16C_BLOB = ''
  + '8b4424088b4c2404c4e27d1301c5fc1100c5f877c390909090909090909090909090'
  + '8b4424088b4c2404c5fc1001c4e37d1d0000c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x203d0000;
  runtime.memory.writeBytes(code, hexToBytes(F16C_BLOB));
  const inAddr = 0x203e0000, outAddr = 0x203e0040;
  const writeU16s = (addr, vals) => {
    const bytes = new Uint8Array(vals.length * 2); const view = new DataView(bytes.buffer);
    vals.forEach((v, i) => view.setUint16(i * 2, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const writeF32s = (addr, vals) => {
    const bytes = new Uint8Array(vals.length * 4); const view = new DataView(bytes.buffer);
    vals.forEach((v, i) => view.setFloat32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  writeU16s(inAddr, [0x0000, 0x3c00, 0xc000, 0x7c00, 0xfc00, 0x7e00, 0x3555, 0x0001]);
  call(0x00);
  const gotF32 = Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  assert.deepEqual(gotF32, [0, 0x3f800000, 0xc0000000, 0x7f800000, 0xff800000, 0x7fc00000, 0x3eaaa000, 0x33800000], 'vcvtph2ps256 结果不符');
  writeF32s(inAddr, [1, -2, 0, 65504, 65520, 1 / 16777216, 1 / 33554432, 0.333251953125]);
  call(0x20);
  const gotH = Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2));
  assert.deepEqual(gotH, [0x3c00, 0xc000, 0x0000, 0x7bff, 0x7c00, 0x0001, 0x0000, 0x3555], 'vcvtps2ph256 结果不符');
}


/** AVX vtestps：只测试符号位，设置 ZF/CF。 */
const VTESTPS_BLOB = ''
  + '8b44240c8b4c24048b542408c5fc100231d2c4e27d0e010f94c28910c5f877c3'
  + '8b44240c8b4c24088b542404c5fc100231d2c4e27d0e010f92c28910c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x203f0000;
  runtime.memory.writeBytes(code, hexToBytes(VTESTPS_BLOB));
  const aAddr = 0x20400000, bAddr = 0x20400040, outAddr = 0x20400080;
  const writeU32 = (addr, values) => {
    const bytes = new Uint8Array(32); const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v, true)); runtime.memory.writeBytes(addr, bytes);
  };
  const neg = 0xbf800000, pos = 0x3f800000;
  const call = (offset) => runtime.callNative(MACHINE.I386, code + offset, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const cases = [
    [Array(8).fill(neg), Array(8).fill(neg), 0, 0, 1],
    [Array(8).fill(neg), Array(8).fill(pos), 1, 1, 1],
    [Array(8).fill(pos), Array(8).fill(neg), 2, 1, 0],
  ];
  for (const [a, b, idx, ez, ec] of cases) {
    writeU32(aAddr, a); writeU32(bAddr, b);
    call(0x00);
    assert.equal(runtime.memory.readU32(outAddr), ez, `vtestps ZF 用例 ${idx} 不符`);
    call(0x20);
    assert.equal(runtime.memory.readU32(outAddr), ec, `vtestps CF 用例 ${idx} 不符`);
  }
}


/** AVX vcvtps2pd / vcvtpd2ps（256 位）。 */
const CVT_PD_BLOB = ''
  + '8b4424088b4c2404c5fc5a01c5fc1100c5f877c390909090909090909090909090'
  + '8b4424088b4c2404c5fd5a01c5f91100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20410000;
  runtime.memory.writeBytes(code, hexToBytes(CVT_PD_BLOB));
  const inAddr = 0x20420000, outAddr = 0x20420040;
  const f32 = [1.5, -2.25, 3.0, 0.5];
  const bytes = new Uint8Array(16); const view = new DataView(bytes.buffer);
  f32.forEach((v, i) => view.setFloat32(i * 4, v, true)); runtime.memory.writeBytes(inAddr, bytes);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const gotD = Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const expBytes = new Uint8Array(32); const ev = new DataView(expBytes.buffer);
  f32.forEach((v, i) => ev.setFloat64(i * 8, v, true));
  const expectedD = Array.from({ length: 4 }, (_, i) => new DataView(expBytes.buffer).getBigUint64(i * 8, true));
  assert.deepEqual(gotD, expectedD, 'vcvtps2pd256 结果不符');
  const d = [0.25, -3.5, 12.75, 100.125];
  const db = new Uint8Array(32); const dv = new DataView(db.buffer);
  d.forEach((v, i) => dv.setFloat64(i * 8, v, true)); runtime.memory.writeBytes(inAddr, db);
  runtime.callNative(MACHINE.I386, code + 0x20, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const gotF = Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  const expF = d.map((v) => { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); return new DataView(b).getUint32(0, true); });
  assert.deepEqual(gotF, expF, 'vcvtpd2ps256 结果不符');
}


/** AVX 标量 float/double 转换：vcvtss2sd / vcvtsd2ss。 */
const CVT_SCALAR_BLOB = ''
  + '8b4424088b4c2404c5fa1001c5fa5ac0c5fb1100c3909090909090909090909090'
  + '8b4424088b4c2404c5f857c0c5fb5a01c5fa1100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20430000;
  runtime.memory.writeBytes(code, hexToBytes(CVT_SCALAR_BLOB));
  const inAddr = 0x20440000, outAddr = 0x20440040;
  const writeF32 = (addr, v) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); runtime.memory.writeBytes(addr, b); };
  const writeF64 = (addr, v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); runtime.memory.writeBytes(addr, b); };
  writeF32(inAddr, 1.5);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const expD = new Uint8Array(8); new DataView(expD.buffer).setFloat64(0, 1.5, true);
  assert.equal(runtime.memory.readU64(outAddr), new DataView(expD.buffer).getBigUint64(0, true), 'vcvtss2sd 结果不符');
  writeF64(inAddr, -2.25);
  runtime.callNative(MACHINE.I386, code + 0x20, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const expF = new Uint8Array(4); new DataView(expF.buffer).setFloat32(0, -2.25, true);
  assert.equal(runtime.memory.readU32(outAddr), new DataView(expF.buffer).getUint32(0, true), 'vcvtsd2ss 结果不符');
}


/** AVX vroundps / vroundpd（就近取偶）。 */
const ROUND_BLOB = ''
  + '8b4424088b4c2404c4e37d080100c5fc1100c5f877c39090909090909090909090'
  + '8b4424088b4c2404c4e37d090100c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20450000;
  runtime.memory.writeBytes(code, hexToBytes(ROUND_BLOB));
  const inAddr = 0x20460000, outAddr = 0x20460040;
  const writeF32s = (vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(inAddr, b); };
  const writeF64s = (vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(inAddr, b); };
  writeF32s([1.5, -1.5, 2.5, -2.5, 3.4, -3.4, 4.5, -4.5]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const gotF = Array.from({ length: 8 }, (_, i) => { const b = new Uint8Array(4); b.set([0,0,0,0]); const dv = new DataView(b.buffer); return runtime.memory.readU32(outAddr + i * 4); });
  const toF = (x) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, x, true); return new DataView(b.buffer).getUint32(0, true); };
  assert.deepEqual(gotF, [2, -2, 2, -2, 3, -3, 4, -4].map(toF), 'vroundps256 结果不符');
  writeF64s([1.5, -1.5, 2.5, -2.5]);
  runtime.callNative(MACHINE.I386, code + 0x20, [
    { size: 1, value: inAddr }, { size: 1, value: outAddr },
  ], 'V');
  const gotD = Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  const toD = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x, true); return new DataView(b.buffer).getBigUint64(0, true); };
  assert.deepEqual(gotD, [2, -2, 2, -2].map(toD), 'vroundpd256 结果不符');
}


/** AVX vmovmskps / vmovmskpd。 */
const MOVMSK_BLOB = ''
  + '8b4424088b4c2404c5fc1001c5fc50c88908c5f877c39090909090909090909090'
  + '8b4424088b4c2404c5fd1001c5fd50c88908c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20470000;
  runtime.memory.writeBytes(code, hexToBytes(MOVMSK_BLOB));
  const inAddr = 0x20480000, outAddr = 0x20480040;
  const writeU32 = (vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(inAddr, b); };
  const writeU64 = (vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setBigUint64(i * 8, BigInt(x), true)); runtime.memory.writeBytes(inAddr, b); };
  writeU32([0xbf800000, 0x3f800000, 0xc0000000, 0x40000000, 0xbf800000, 0x3f800000, 0xc0000000, 0x40000000]);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: inAddr }, { size: 1, value: outAddr }], 'V');
  assert.equal(runtime.memory.readU32(outAddr), 0x55, 'vmovmskps256 结果不符');
  writeU64([0xbff0000000000000n, 0x3ff0000000000000n, 0xc000000000000000n, 0x4000000000000000n]);
  runtime.callNative(MACHINE.I386, code + 0x20, [{ size: 1, value: inAddr }, { size: 1, value: outAddr }], 'V');
  assert.equal(runtime.memory.readU32(outAddr), 0x5, 'vmovmskpd256 结果不符');
}


/** FMA3：packed 213 形式的 add/sub/nmadd/nmsub/addsub。 */
const FMA_BLOB = '568b4424148b4c24108b54240c8b742408c5fc1006c5fc100ac4e27da809c5fc11085ec5f877c3909090909090909090568b4424148b4c24108b54240c8b742408c5fc1006c5fc100ac4e27daa09c5fc11085ec5f877c3909090909090909090568b4424148b4c24108b54240c8b742408c5fc1006c5fc100ac4e27dac09c5fc11085ec5f877c3909090909090909090568b4424148b4c24108b54240c8b742408c5fc1006c5fc100ac4e27dae09c5fc11085ec5f877c3909090909090909090568b4424148b4c24108b54240c8b742408c5fc1006c5fc100ac4e27da609c5fc11085ec5f877c39090909090909090905756e8000000005881c0030000008b4c24188b5424108b7424148b7c240cc4e27d188000000000c5fc5706c5fc100fc4e275b602c5fc11015e5fc5f877c390908b442410c5fa10442404c5fa104c2408c4e279a94c240cc5fa1108c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20490000;
  runtime.memory.writeBytes(code, hexToBytes(FMA_BLOB));
  const aAddr = 0x204a0000, bAddr = 0x204a0040, cAddr = 0x204a0080, outAddr = 0x204a00c0;
  const writeF32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const readF32 = () => Array.from({ length: 8 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  const b = [2, 3, 4, 5, 6, 7, 8, 9];
  const c = [10, 20, 30, 40, 50, 60, 70, 80];
  writeF32(aAddr, a); writeF32(bAddr, b); writeF32(cAddr, c);
  const call = (off) => runtime.callNative(MACHINE.I386, code + off, [{ size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: cAddr }, { size: 1, value: outAddr }], 'V');
  call(0x00); assert.deepEqual(readF32(), a.map((v, i) => v * b[i] + c[i]), 'vfmadd213ps 结果不符');
  call(0x30); assert.deepEqual(readF32(), a.map((v, i) => v * b[i] - c[i]), 'vfmsub213ps 结果不符');
  call(0x60); assert.deepEqual(readF32(), a.map((v, i) => -v * b[i] + c[i]), 'vfnmadd213ps 结果不符');
  call(0x90); assert.deepEqual(readF32(), a.map((v, i) => -v * b[i] - c[i]), 'vfnmsub213ps 结果不符');
  call(0xc0); assert.deepEqual(readF32(), a.map((v, i) => (i & 1) ? v * b[i] + c[i] : v * b[i] - c[i]), 'vfmaddsub213ps 结果不符');
}


/** AVX2 vbroadcasti128。 */
const BCASTI_BLOB = '8b4424048b4c2408c4e27d5a00c5fc1101c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x204b0000;
  runtime.memory.writeBytes(code, hexToBytes(BCASTI_BLOB));
  const inAddr = 0x204c0000, outAddr = 0x204c0040;
  const b = new Uint8Array(16); const v = new DataView(b.buffer);
  [1, 2, 3, 4].forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(inAddr, b);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: inAddr }, { size: 1, value: outAddr }], 'V');
  const got = Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  assert.deepEqual(got, [1, 2, 3, 4, 1, 2, 3, 4], 'vbroadcasti128 结果不符');
}


/** AVX vhaddps/hsubps/haddpd/hsubpd 与 vaddsubps/pd。 */
const HORIZ_BLOB = '8b4424088b4c2404c5fc1001c5ff7c008b44240cc5fc1100c5f877c3909090908b4424088b4c2404c5fc1001c5ff7d008b44240cc5fc1100c5f877c3909090908b4424088b4c2404c5fd1001c5fd7c008b44240cc5fd1100c5f877c3909090908b4424088b4c2404c5fd1001c5fd7d008b44240cc5fd1100c5f877c3909090908b44240c8b4c24088b542404c5fc1002c5ffd001c5fc1100c5f877c3909090908b44240c8b4c24088b542404c5fd1002c5fdd001c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x204d0000;
  runtime.memory.writeBytes(code, hexToBytes(HORIZ_BLOB));
  const aAddr = 0x204e0000, bAddr = 0x204e0040, outAddr = 0x204e0080;
  const writeF32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const writeF64 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  const readF32 = () => Array.from({ length: 8 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  const readF64 = () => Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU64(outAddr + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  const a = [1,2,3,4,5,6,7,8], b = [10,20,30,40,50,60,70,80];
  writeF32(aAddr, a); writeF32(bAddr, b);
  const call = (off) => runtime.callNative(MACHINE.I386, code + off, [{ size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr }], 'V');
  call(0x00); assert.deepEqual(readF32(), [3,7,30,70,11,15,110,150], 'vhaddps 结果不符');
  call(0x20); assert.deepEqual(readF32(), [-1,-1,-10,-10,-1,-1,-10,-10], 'vhsubps 结果不符');
  call(0x80); assert.deepEqual(readF32(), [-9,22,-27,44,-45,66,-63,88], 'vaddsubps 结果不符');
  const da=[1,2,3,4], db=[10,20,30,40];
  writeF64(aAddr, da); writeF64(bAddr, db);
  call(0x40); assert.deepEqual(readF64(), [3,30,7,70], 'vhaddpd 结果不符');
  call(0x60); assert.deepEqual(readF64(), [-1,-10,-1,-10], 'vhsubpd 结果不符');
  call(0xa0); assert.deepEqual(readF64(), [-9,22,-27,44], 'vaddsubpd 结果不符');
}


/** VEX vpinsrd。 */
const PINSRD_BLOB = '8b44240c8b4c24048b542408c5f810028b09c4e37922c102c5f81100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x204f0000;
  runtime.memory.writeBytes(code, hexToBytes(PINSRD_BLOB));
  const srcAddr = 0x20500000, aAddr = 0x20500040, outAddr = 0x20500080;
  const w32 = (addr, vals) => { const b = new Uint8Array(vals.length * 4); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(srcAddr, [99]); w32(aAddr, [1, 2, 3, 4]);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: srcAddr }, { size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [1, 2, 99, 4], 'vpinsrd 结果不符');
}


/** VEX vpextrd。 */
const PEXTRD_BLOB = '8b4424088b4c2404c5f81001c4e37916c1028908c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20510000;
  runtime.memory.writeBytes(code, hexToBytes(PEXTRD_BLOB));
  const inAddr = 0x20520000, outAddr = 0x20520040;
  const b = new Uint8Array(16); const v = new DataView(b.buffer);
  [1, 2, 3, 4].forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(inAddr, b);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: inAddr }, { size: 1, value: outAddr }], 'V');
  assert.equal(runtime.memory.readU32(outAddr), 3, 'vpextrd 结果不符');
}


/** AVX vmaskmovps/pd 加载/存储。 */
const VMASKMOV_BLOB = '8b44240c8b4c24048b542408c5fc1002c4e27d2c01c5fc1100c5f877c39090908b4424048b4c240c8b542408c5fc1002c5fc1009c4e27d2e08c5f877c39090908b44240c8b4c24048b542408c5fd1002c4e27d2d01c5fd1100c5f877c39090908b4424048b4c240c8b542408c5fd1002c5fd1009c4e27d2f08c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20530000;
  runtime.memory.writeBytes(code, hexToBytes(VMASKMOV_BLOB));
  const aAddr = 0x20540000, mAddr = 0x20540040, outAddr = 0x20540080;
  const w32 = (addr, vals) => { const b = new Uint8Array(vals.length * 4); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const w64 = (addr, vals) => { const b = new Uint8Array(vals.length * 8); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setBigUint64(i * 8, BigInt(x), true)); runtime.memory.writeBytes(addr, b); };
  const r32 = (addr, n) => Array.from({ length: n }, (_, i) => runtime.memory.readU32(addr + i * 4));
  const r64 = (addr, n) => Array.from({ length: n }, (_, i) => runtime.memory.readU64(addr + i * 8));
  const call = (off, args) => runtime.callNative(MACHINE.I386, code + off, args.map((v) => ({ size: 1, value: v })), 'V');
  w32(aAddr, [1,2,3,4,5,6,7,8]); w32(mAddr, [0x80000000,0,0x80000000,0,0,0x80000000,0,0x80000000]);
  call(0x00, [aAddr, mAddr, outAddr]);
  assert.deepEqual(r32(outAddr, 8), [1,0,3,0,0,6,0,8], 'vmaskmovps load 结果不符');
  w32(aAddr, [10,20,30,40,50,60,70,80]); w32(outAddr, [1,2,3,4,5,6,7,8]);
  call(0x20, [aAddr, mAddr, outAddr]);
  assert.deepEqual(r32(aAddr, 8), [1,20,3,40,50,6,70,8], 'vmaskmovps store 结果不符');
  w64(aAddr, [1n,2n,3n,4n]); w64(mAddr, [0x8000000000000000n,0n,0x8000000000000000n,0n]);
  call(0x40, [aAddr, mAddr, outAddr]);
  assert.deepEqual(r64(outAddr, 4), [1n,0n,3n,0n], 'vmaskmovpd load 结果不符');
  w64(aAddr, [10n,20n,30n,40n]); w64(outAddr, [1n,2n,3n,4n]);
  call(0x60, [aAddr, mAddr, outAddr]);
  assert.deepEqual(r64(aAddr, 4), [1n,20n,3n,40n], 'vmaskmovpd store 结果不符');
}


/** VEX vmovd。 */
const VMOVD_BLOB = '8b4424048b4c2408c5f96ec0c5f81101c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20550000;
  runtime.memory.writeBytes(code, hexToBytes(VMOVD_BLOB));
  const outAddr = 0x20560000;
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: 99 }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [99, 0, 0, 0], 'vmovd 结果不符');
}


/** AVX 非临时/非对齐搬运：vlddqu、vmovntdqa、vmovntps。 */
const NT_BLOB = '8b4424088b4c2404c5fff001c5fd1100c5f877c39090909090909090909090908b4424088b4c2404c4e27d2a01c5fe7f00c5f877c390909090909090909090908b4424048b4c2408c5fc1001c5fc2b00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20570000;
  runtime.memory.writeBytes(code, hexToBytes(NT_BLOB));
  const aAddr = 0x20580000, outAddr = 0x20580040;
  const writeU32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const readU32 = (addr) => Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(addr + i * 4));
  const vals = [1,2,3,4,5,6,7,8];
  writeU32(aAddr, vals);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(readU32(outAddr), vals, 'vlddqu 结果不符');
  runtime.callNative(MACHINE.I386, code + 0x20, [{ size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(readU32(outAddr), vals, 'vmovntdqa 结果不符');
  writeU32(aAddr, [0,0,0,0,0,0,0,0]); writeU32(outAddr, vals);
  runtime.callNative(MACHINE.I386, code + 0x40, [{ size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(readU32(aAddr), vals, 'vmovntps 结果不符');
}


/** AVX vcmppd（packed double）。 */
const VCMPPD_BLOB = '8b44240c8b4c24088b542404c5fd1002c5fdc20101c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20590000;
  runtime.memory.writeBytes(code, hexToBytes(VCMPPD_BLOB));
  const aAddr = 0x205a0000, bAddr = 0x205a0040, outAddr = 0x205a0080;
  const w = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  w(aAddr, [1, 2, 3, 4]); w(bAddr, [0, 2.5, 2, 5]);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr }], 'V');
  const got = Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8));
  assert.deepEqual(got, [0n, 0xffffffffffffffffn, 0n, 0xffffffffffffffffn], 'vcmppd 结果不符');
}


/** AVX vcvtdq2pd / vcvtpd2dq / vcvttpd2dq。 */
const VCVTINT_BLOB = '8b4424088b4c2404c5fee601c5fc1100c5f877c39090909090909090909090908b4424088b4c2404c5ffe601c5f81100c39090909090909090909090909090908b4424088b4c2404c5fde601c5f91100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x205b0000;
  runtime.memory.writeBytes(code, hexToBytes(VCVTINT_BLOB));
  const aAddr = 0x205c0000, outAddr = 0x205c0040;
  const writeI32 = (vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setInt32(i * 4, x, true)); runtime.memory.writeBytes(aAddr, b); };
  const writeF64 = (vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(aAddr, b); };
  const readI32 = () => Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getInt32(0, true); });
  const call = (off) => runtime.callNative(MACHINE.I386, code + off, [{ size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  writeI32([1, -2, 3, -4]); call(0x00);
  const dbl = Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU64(outAddr + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  assert.deepEqual(dbl, [1, -2, 3, -4], 'vcvtdq2pd 结果不符');
  writeF64([1.5, -2.5, 3.5, -4.5]); call(0x20);
  assert.deepEqual(readI32(), [2, -2, 4, -4], 'vcvtpd2dq 结果不符');
  writeF64([1.5, -2.5, 3.5, -4.5]); call(0x40);
  assert.deepEqual(readI32(), [1, -2, 3, -4], 'vcvttpd2dq 结果不符');
}


/** VEX 标量 int/double 转换：vcvtsd2si / vcvttsd2si / vcvtsi2sd。 */
const VCVTS_BLOB = '8b4424088b4c2404c5fb2d098908c3908b4424088b4c2404c5fb2c098908c3908b442408c5fb2a442404c5fb1100c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x205d0000;
  runtime.memory.writeBytes(code, hexToBytes(VCVTS_BLOB));
  const aAddr = 0x205e0000, outAddr = 0x205e0040;
  const wf = (vals) => { const b = new Uint8Array(16); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(aAddr, b); };
  const call2 = (off) => runtime.callNative(MACHINE.I386, code + off, [{ size: 1, value: aAddr }, { size: 1, value: outAddr }], 'V');
  wf([3.5]); call2(0x00); assert.equal(runtime.memory.readU32(outAddr), 4, 'vcvtsd2si 结果不符');
  wf([3.5]); call2(0x10); assert.equal(runtime.memory.readU32(outAddr), 3, 'vcvttsd2si 结果不符');
  runtime.callNative(MACHINE.I386, code + 0x20, [{ size: 1, value: 42 }, { size: 1, value: outAddr }], 'V');
  const raw = runtime.memory.readU64(outAddr); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true);
  assert.equal(new DataView(t.buffer).getFloat64(0, true), 42, 'vcvtsi2sd 结果不符');
}


/** AVX vshufps / vshufpd。 */
const VSHUF_BLOB = '8b44240c8b4c24088b542404c5fc1002c5fcc6011bc5fc1100c5f877c39090908b44240c8b4c24088b542404c5fd1002c5fdc60105c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x205f0000;
  runtime.memory.writeBytes(code, hexToBytes(VSHUF_BLOB));
  const aAddr = 0x20600000, bAddr = 0x20600040, outAddr = 0x20600080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  const w64 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  const r32 = () => Array.from({ length: 8 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  const r64 = () => Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU64(outAddr + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  const call = (off) => runtime.callNative(MACHINE.I386, code + off, [{ size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr }], 'V');
  w32(aAddr, [1,2,3,4,5,6,7,8]); w32(bAddr, [10,20,30,40,50,60,70,80]);
  call(0x00); assert.deepEqual(r32(), [4,3,20,10,8,7,60,50], 'vshufps 结果不符');
  w64(aAddr, [1,2,3,4]); w64(bAddr, [10,20,30,40]);
  call(0x20); assert.deepEqual(r64(), [2,10,4,30], 'vshufpd 结果不符');
}


/** EVEX 掩码：kmovw + 掩码 vpaddd（零化）。 */
const EVEXMASK_BLOB = '8b4424108b4c24048b542408c5fe6f020fb654240cc5f892ca62f17da9fe01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20610000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK_BLOB));
  const aAddr = 0x20620000, bAddr = 0x20620040, outAddr = 0x20620080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [1,2,3,4,5,6,7,8]); w32(bAddr, [10,20,30,40,50,60,70,80]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  assert.deepEqual(got, [11,0,33,0,0,0,0,0], 'EVEX 掩码 vpaddd 结果不符');
}


/** EVEX 掩码 vpsubd / vpmulld。 */
const EVEXMASK2_BLOB = '8b4424108b4c24088b542404c5fe6f020fb654240cc5f892ca62f17da9fa01c5fe7f00c5f877c39090909090909090908b4424108b4c24048b542408c5fe6f020fb654240cc5f892ca62f27da94001c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20630000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK2_BLOB));
  const aAddr = 0x20640000, bAddr = 0x20640040, outAddr = 0x20640080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [1,2,3,4,5,6,7,8]); w32(bAddr, [10,20,30,40,50,60,70,80]);
  const call = (off) => runtime.callNative(MACHINE.I386, code + off, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const get = () => Array.from({ length: 8 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getInt32(0, true); });
  call(0x00); assert.deepEqual(get(), [-9,0,-27,0,0,0,0,0], 'EVEX 掩码 vpsubd 结果不符');
  call(0x30); assert.deepEqual(get(), [10,0,90,0,0,0,0,0], 'EVEX 掩码 vpmulld 结果不符');
}


/** EVEX 掩码 vpandd。 */
const EVEXMASK3_BLOB = '8b4424108b4c24048b542408c5fe6f020fb654240cc5f892ca62f17da9db01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20650000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK3_BLOB));
  const aAddr = 0x20660000, bAddr = 0x20660040, outAddr = 0x20660080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [0xf,0xf0,0xff,0x1234,0,0,0,0]); w32(bAddr, [0x3c,0x0f,0x0f,0xffff,0,0,0,0]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4) >>> 0);
  assert.deepEqual(got, [0xc,0,0xf,0,0,0,0,0], 'EVEX 掩码 vpandd 结果不符');
}


/** EVEX 掩码 vpsravq。 */
const EVEXMASK4_BLOB = '8b4424108b4c24088b542404c5fe6f020fb654240cc5f892ca62f2fda94601c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20670000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK4_BLOB));
  const aAddr = 0x20680000, bAddr = 0x20680040, outAddr = 0x20680080;
  const w64 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setBigInt64(i * 8, BigInt(x), true)); runtime.memory.writeBytes(addr, b); };
  w64(aAddr, [-8,-8,-8,-8]); w64(bAddr, [1,1,1,1]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU64(outAddr + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getBigInt64(0, true); });
  assert.deepEqual(got, [-4n,0n,-4n,0n], 'EVEX 掩码 vpsravq 结果不符');
}


/** EVEX 掩码 vpminsd。 */
const EVEXMASK5_BLOB = '8b4424108b4c24088b542404c5fe6f020fb654240cc5f892ca62f27da93901c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20690000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK5_BLOB));
  const aAddr = 0x206a0000, bAddr = 0x206a0040, outAddr = 0x206a0080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [5,6,7,8,0,0,0,0]); w32(bAddr, [3,10,1,20,0,0,0,0]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4));
  assert.deepEqual(got, [3,0,1,0,0,0,0,0], 'EVEX 掩码 vpminsd 结果不符');
}


/** EVEX 掩码 vpermd / vpermq。 */
const EVEXMASK6_BLOB = '8b4424108b4c24048b542408c5fe6f020fb654240cc5f892ca62f27da93601c5fe7f00c5f877c39090909090909090908b44240c8b4c24040fb6542408c5f892ca62f3fda900011bc5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x206b0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK6_BLOB));
  const aAddr = 0x206c0000, idxAddr = 0x206c0040, outAddr = 0x206c0080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [10,20,30,40,50,60,70,80]); w32(idxAddr, [0,1,2,3,4,5,6,7]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: idxAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [10,0,30,0,0,0,0,0], 'EVEX 掩码 vpermd 结果不符');
  const w64 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setBigInt64(i * 8, BigInt(x), true)); runtime.memory.writeBytes(addr, b); };
  w64(aAddr, [1n,2n,3n,4n]);
  runtime.callNative(MACHINE.I386, code + 0x30, [
    { size: 1, value: aAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8)), [4n,0n,2n,0n], 'EVEX 掩码 vpermq 结果不符');
}


/** EVEX 掩码 vpshufd / vpshufb。 */
const EVEXMASK7_BLOB = '8b44240c8b4c24040fb6542408c5fb92ca62f17da970011bc5fe7f00c5f877c38b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f27da90001c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x206d0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK7_BLOB));
  const aAddr = 0x206e0000, bAddr = 0x206e0040, outAddr = 0x206e0080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [1,2,3,4,5,6,7,8]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [4,0,2,0,0,0,0,0], 'EVEX 掩码 vpshufd 结果不符');
  const aBytes = new Uint8Array(32); for (let i = 0; i < 32; i += 1) aBytes[i] = i;
  runtime.memory.writeBytes(aAddr, aBytes); runtime.memory.writeBytes(bAddr, new Uint8Array(32));
  runtime.callNative(MACHINE.I386, code + 0x20, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 0, 'EVEX 掩码 vpshufb byte0 不符');
  assert.equal(got[16], 16, 'EVEX 掩码 vpshufb byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpshufb 未选 byte 未清零');
}


/** EVEX 掩码 vpternlogd。 */
const EVEXMASK8_BLOB = '568b4424188b4c24108b54240c8b742408c5fe6f06c5fe6f0a0fb6542414c5f892ca62f37da9250904c5fe7f085ec5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x206f0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK8_BLOB));
  const aAddr = 0x20700000, bAddr = 0x20700040, cAddr = 0x20700080, outAddr = 0x207000c0;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x >>> 0, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff]);
  w32(bAddr, [0,0,0,0,0,0,0,0]); w32(cAddr, [0,0,0,0,0,0,0,0]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: cAddr },
    { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [0xffffffff,0,0xffffffff,0,0,0,0,0], 'EVEX 掩码 vpternlogd 结果不符');
}


/** EVEX 掩码 vpalignr。 */
const EVEXMASK9_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f37da90f0103c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20710000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK9_BLOB));
  const aAddr = 0x20720000, bAddr = 0x20720040, outAddr = 0x20720080;
  const aBytes = new Uint8Array(32), bBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) { aBytes[i] = i; bBytes[i] = 100 + i; }
  runtime.memory.writeBytes(aAddr, aBytes); runtime.memory.writeBytes(bAddr, bBytes);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 103, 'EVEX 掩码 vpalignr byte0 不符');
  assert.equal(got[16], 119, 'EVEX 掩码 vpalignr byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpalignr 未选 byte 未清零');
}


/** VEX 立即数移位的目标寄存器来自 vvvv（与源 rm 不同时应写 vvvv）。 */
const SHIFTIMM_DISTINCT_BLOB = '8b4424088b4c2404c5fc1001c5f572f001c5fc1108c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20730000;
  runtime.memory.writeBytes(code, hexToBytes(SHIFTIMM_DISTINCT_BLOB));
  const inAddr = 0x20740000, outAddr = 0x20740040;
  const b = new Uint8Array(32); const v = new DataView(b.buffer);
  [1,2,3,4,5,6,7,8].forEach((x, i) => v.setUint32(i * 4, x, true));
  runtime.memory.writeBytes(inAddr, b);
  runtime.callNative(MACHINE.I386, code, [{ size: 1, value: inAddr }, { size: 1, value: outAddr }], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [2,4,6,8,10,12,14,16], 'vpslld 不同源/目标寄存器结果不符');
}


/** EVEX 掩码 vpslld 立即数。 */
const EVEXMASK10_BLOB = '8b44240c8b4c24040fb6542408c5f892ca62f17da9723105c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20750000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK10_BLOB));
  const aAddr = 0x20760000, outAddr = 0x20760040;
  const b = new Uint8Array(32); const v = new DataView(b.buffer);
  [1,2,3,4,5,6,7,8].forEach((x, i) => v.setUint32(i * 4, x, true));
  runtime.memory.writeBytes(aAddr, b);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [32,0,96,0,0,0,0,0], 'EVEX 掩码 vpslld 结果不符');
}


/** EVEX 掩码 vpabsd。 */
const EVEXMASK11_BLOB = '8b44240c8b4c24040fb6542408c5f892ca62f27da91e01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20770000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK11_BLOB));
  const aAddr = 0x20780000, outAddr = 0x20780040;
  const b = new Uint8Array(32); const v = new DataView(b.buffer);
  [1,-2,3,-4,5,6,7,8].forEach((x, i) => v.setInt32(i * 4, x, true));
  runtime.memory.writeBytes(aAddr, b);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [1,0,3,0,0,0,0,0], 'EVEX 掩码 vpabsd 结果不符');
}


/** EVEX 掩码 vaddps 与 pp=1 双精度 vaddpd。 */
const EVEXMASK12_BLOB = '8b4424108b4c24088b542404c5fc10020fb654240cc5f892ca62f17ca95801c5fc1100c5f877c39090909090909090908b44240c8b4c24088b542404c5fd1002c5fd5801c5fd1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20790000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK12_BLOB));
  const aAddr = 0x207a0000, bAddr = 0x207a0040, outAddr = 0x207a0080;
  const wf32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat32(i * 4, x, true)); runtime.memory.writeBytes(addr, b); };
  wf32(aAddr, [1,2,3,4,5,6,7,8]); wf32(bAddr, [10,20,30,40,50,60,70,80]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const g32 = Array.from({ length: 8 }, (_, i) => { const raw = runtime.memory.readU32(outAddr + i * 4); const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, raw, true); return new DataView(t.buffer).getFloat32(0, true); });
  assert.deepEqual(g32, [11,0,33,0,0,0,0,0], 'EVEX 掩码 vaddps 结果不符');
  const wf64 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setFloat64(i * 8, x, true)); runtime.memory.writeBytes(addr, b); };
  wf64(aAddr, [1.5,2.5,3.5,4.5]); wf64(bAddr, [10.25,20.25,30.25,40.25]);
  runtime.callNative(MACHINE.I386, code + 0x30, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const g64 = Array.from({ length: 4 }, (_, i) => { const raw = runtime.memory.readU64(outAddr + i * 8); const t = new Uint8Array(8); new DataView(t.buffer).setBigUint64(0, raw, true); return new DataView(t.buffer).getFloat64(0, true); });
  assert.deepEqual(g64, [11.75,22.75,33.75,44.75], 'vaddpd 双精度结果不符');
}


/** EVEX 掩码 vpmaddwd。 */
const EVEXMASK13_BLOB = '8b4424108b4c24088b542404c5fe6f020fb654240cc5fb92ca62f17da9f501c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x207b0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK13_BLOB));
  const aAddr = 0x207c0000, bAddr = 0x207c0040, outAddr = 0x207c0080;
  const w16 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setInt16(i * 2, x, true)); runtime.memory.writeBytes(addr, b); };
  w16(aAddr, [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16]);
  w16(bAddr, [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4)), [3,0,11,0,0,0,0,0], 'EVEX 掩码 vpmaddwd 结果不符');
}


/** EVEX 掩码 vpavgb / vpmaddubsw。 */
const EVEXMASK14_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f17da9e001c5fe7f00c5f877c390909090909090909090908b4424108b4c24088b542404c5fe6f02c5f8904c240c62f27da90401c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x207d0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK14_BLOB));
  const aAddr = 0x207e0000, bAddr = 0x207e0040, outAddr = 0x207e0080;
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(10));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(20));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const gbytes = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(gbytes[0], 15, 'EVEX 掩码 vpavgb byte0 不符');
  assert.equal(gbytes[16], 15, 'EVEX 掩码 vpavgb byte16 不符');
  assert.equal(gbytes[1], 0, 'EVEX 掩码 vpavgb 未选 byte 未清零');
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(1));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(2));
  runtime.callNative(MACHINE.I386, code + 0x30, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2)), [4,0,4,0,0,0,0,0], 'EVEX 掩码 vpmaddubsw 结果不符');
}


/** EVEX 掩码 vpmuludq。 */
const EVEXMASK15_BLOB = '8b4424108b4c24048b542408c5fe6f020fb654240cc5f892ca62f1fda9f401c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x207f0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK15_BLOB));
  const aAddr = 0x20800000, bAddr = 0x20800040, outAddr = 0x20800080;
  const w32 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setUint32(i * 4, x >>> 0, true)); runtime.memory.writeBytes(addr, b); };
  w32(aAddr, [2,999,3,999,4,999,5,999]); w32(bAddr, [5,999,6,999,7,999,8,999]);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8)), [10n,0n,28n,0n], 'EVEX 掩码 vpmuludq 结果不符');
}


/** EVEX 掩码 vpmullw。 */
const EVEXMASK16_BLOB = '8b4424108b4c24048b542408c5fe6f02c5f8904c240c62f17da9d501c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20810000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK16_BLOB));
  const aAddr = 0x20820000, bAddr = 0x20820040, outAddr = 0x20820080;
  const w16 = (addr, vals) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); vals.forEach((x, i) => v.setInt16(i * 2, x, true)); runtime.memory.writeBytes(addr, b); };
  const a = Array.from({ length: 16 }, (_, i) => i + 1);
  w16(aAddr, a); w16(bAddr, new Array(16).fill(2));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2)), [2,0,6,0,0,0,0,0], 'EVEX 掩码 vpmullw 结果不符');
}


/** EVEX 掩码 vpaddusb。 */
const EVEXMASK17_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f17da9dc01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20830000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK17_BLOB));
  const aAddr = 0x20840000, bAddr = 0x20840040, outAddr = 0x20840080;
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(250));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(10));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 255, 'EVEX 掩码 vpaddusb byte0 不符');
  assert.equal(got[16], 255, 'EVEX 掩码 vpaddusb byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpaddusb 未选 byte 未清零');
}


/** EVEX 掩码 vpminsb。 */
const EVEXMASK18_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f27da93801c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20850000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK18_BLOB));
  const aAddr = 0x20860000, bAddr = 0x20860040, outAddr = 0x20860080;
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(5));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(3));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 3, 'EVEX 掩码 vpminsb byte0 不符');
  assert.equal(got[16], 3, 'EVEX 掩码 vpminsb byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpminsb 未选 byte 未清零');
}


/** EVEX 掩码 vpminub。 */
const EVEXMASK19_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f17da9da01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20870000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK19_BLOB));
  const aAddr = 0x20880000, bAddr = 0x20880040, outAddr = 0x20880080;
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(10));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(20));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 10, 'EVEX 掩码 vpminub byte0 不符');
  assert.equal(got[16], 10, 'EVEX 掩码 vpminub byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpminub 未选 byte 未清零');
}


/** EVEX 掩码 vpmulhrsw。 */
const EVEXMASK20_BLOB = '8b4424108b4c24088b542404c5fe6f02c5f8904c240c62f27da90b01c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20890000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK20_BLOB));
  const aAddr = 0x208a0000, bAddr = 0x208a0040, outAddr = 0x208a0080;
  const w16 = (addr, value) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); for (let i = 0; i < 16; i += 1) v.setInt16(i * 2, value, true); runtime.memory.writeBytes(addr, b); };
  w16(aAddr, 16384); w16(bAddr, 16384);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU16(outAddr + i * 2)), [8192,0,8192,0,0,0,0,0], 'EVEX 掩码 vpmulhrsw 结果不符');
}


/** EVEX 掩码 vpacksswb。 */
const EVEXMASK21_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f17da96301c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x208b0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK21_BLOB));
  const aAddr = 0x208c0000, bAddr = 0x208c0040, outAddr = 0x208c0080;
  const w16 = (addr, value) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); for (let i = 0; i < 16; i += 1) v.setInt16(i * 2, value, true); runtime.memory.writeBytes(addr, b); };
  w16(aAddr, 300); w16(bAddr, -300);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 127, 'EVEX 掩码 vpacksswb byte0 不符');
  assert.equal(got[16], 127, 'EVEX 掩码 vpacksswb byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpacksswb 未选 byte 未清零');
}


/** EVEX 掩码 vpunpcklbw。 */
const EVEXMASK22_BLOB = '8b4424108b4c24088b542404c5fe6f02c4e1f9904c240c62f17da96001c5fe7f00c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x208d0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK22_BLOB));
  const aAddr = 0x208e0000, bAddr = 0x208e0040, outAddr = 0x208e0080;
  runtime.memory.writeBytes(aAddr, new Uint8Array(32).fill(7));
  runtime.memory.writeBytes(bAddr, new Uint8Array(32).fill(9));
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 0x10001 }, { size: 1, value: outAddr },
  ], 'V');
  const got = Array.from({ length: 32 }, (_, i) => runtime.memory.readU8(outAddr + i));
  assert.equal(got[0], 7, 'EVEX 掩码 vpunpcklbw byte0 不符');
  assert.equal(got[16], 7, 'EVEX 掩码 vpunpcklbw byte16 不符');
  assert.equal(got[1], 0, 'EVEX 掩码 vpunpcklbw 未选 byte 未清零');
}


/** EVEX 掩码 vpermilps 立即数。 */
const EVEXMASK23_BLOB = '8b44240c8b4c24040fb6542408c5f892ca62f37da904011bc5fc1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x208f0000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK23_BLOB));
  const aAddr = 0x20900000, outAddr = 0x20900080;
  const inb = new Uint8Array(32); const inv = new DataView(inb.buffer);
  [1,2,3,4,5,6,7,8].forEach((x, i) => inv.setFloat32(i * 4, x, true));
  runtime.memory.writeBytes(aAddr, inb);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const expected = new Uint32Array(new Float32Array([4,0,2,0,0,0,0,0]).buffer);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4) >>> 0), Array.from(expected), 'EVEX 掩码 vpermilps 结果不符');
}


/** EVEX 掩码 vshufps。 */
const EVEXMASK24_BLOB = '8b4424108b4c24088b542404c5fc10020fb654240cc5f892ca62f17ca9c6011bc5fc1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20910000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK24_BLOB));
  const aAddr = 0x20920000, bAddr = 0x20920040, outAddr = 0x20920080;
  const wf = (addr, base) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); for (let i = 0; i < 8; i += 1) v.setFloat32(i * 4, base + i, true); runtime.memory.writeBytes(addr, b); };
  wf(aAddr, 1); wf(bAddr, 11);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const expected = new Uint32Array(new Float32Array([4,0,12,0,0,0,0,0]).buffer);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => runtime.memory.readU32(outAddr + i * 4) >>> 0), Array.from(expected), 'EVEX 掩码 vshufps 结果不符');
}


/** EVEX 掩码 vunpcklpd 与双精度 pp=1 修复。 */
const EVEXMASK25_BLOB = '8b4424108b4c24088b542404c5fd1002c5f9904c240c62f1fda91401c5fd1100c5f877c39090909090909090909090908b44240c8b4c24088b542404c5fc1002c5fd1401c5fc1100c5f877c3';
{
  const runtime = new NativeRuntime(null, { maxInstructions: 100000 });
  const code = 0x20930000;
  runtime.memory.writeBytes(code, hexToBytes(EVEXMASK25_BLOB));
  const aAddr = 0x20940000, bAddr = 0x20940040, outAddr = 0x20940080;
  const w64 = (addr, base) => { const b = new Uint8Array(32); const v = new DataView(b.buffer); [0,1,2,3].forEach((i) => v.setFloat64(i * 8, base + i, true)); runtime.memory.writeBytes(addr, b); };
  w64(aAddr, 1); w64(bAddr, 11);
  runtime.callNative(MACHINE.I386, code, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: 5 }, { size: 1, value: outAddr },
  ], 'V');
  const expected = new BigUint64Array(new Float64Array([1,0,3,0]).buffer);
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8)), Array.from(expected), 'EVEX 掩码 vunpcklpd 结果不符');
  w64(aAddr, 1); w64(bAddr, 11);
  runtime.callNative(MACHINE.I386, code + 0x30, [
    { size: 1, value: aAddr }, { size: 1, value: bAddr }, { size: 1, value: outAddr },
  ], 'V');
  const expected2 = new BigUint64Array(new Float64Array([1,11,3,13]).buffer);
  assert.deepEqual(Array.from({ length: 4 }, (_, i) => runtime.memory.readU64(outAddr + i * 8)), Array.from(expected2), 'vunpcklpd 双精度结果不符');
}

console.log('native-x86-avx: ok');
