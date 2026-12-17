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

console.log('native-x86-avx: ok');
