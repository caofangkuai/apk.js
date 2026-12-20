/**
 * ARM32 系统性回归：Thumb-2 与 ARM 两套编码跑同一份 C 夹具。
 *
 * 夹具用 clang 交叉编译（真实机器码，不是手写编码），期望值由 unicorn 2.1.4
 * 以 cortex-a15（VFP 需要先写 CPACR=0x00f00000、FPEXC=0x40000000）执行同一段
 * 机器码得到，测试本身不需要编译器或模拟器：
 *
 *   clang --target=armv7a-linux-gnueabihf -mcpu=cortex-a15 -mfloat-abi=softfp \
 *     -mfpu=vfpv3 -O2 -mthumb|-marm -ffreestanding -fno-builtin -c fx.c
 *   llvm-objcopy -O binary --only-section=.text fx.o blob.bin
 *
 * 覆盖点：
 *   - Thumb-16/Thumb-32 数据运算：移位、位清零 bic 立即数、clz、rev、
 *     sdiv/udiv、smlabb（半字乘法组）、it 块与条件跳转；
 *   - ARM 数据运算：movw/movt、寄存器与立即数移位、clz/rev、sdiv/udiv、
 *     SMLAxy 半字乘法；
 *   - 访存：ldr/str 立即数偏移、ldrb/strb、ldrh/strh、ldrd/strd、ldm/stm、
 *     uxtab/sxtab/sxtah（“扩展并相加”，Thumb 与 ARM 两套编码都要对）；
 *   - ABI：前 4 个整型参数进 r0..r3、其余进栈，64 位参数按 AAPCS 对齐到栈上
 *     8 字节边界；softfp 下 double 参数占 r0:r1 / r2:r3、返回值占 r1:r0。
 *
 * 这些用例曾经暴露出解释器的真实缺陷（均已修复）：Thumb 的 REV/REV16/RBIT/
 * REVSH/CLZ 整组被当成寄存器移位执行（`0xfa9x/0xfabx` 与 `0xfa0x~0xfa7x` 只差
 * bit7，原来只按 `hw1&0xf != 15` 区分，`clz r5,r5` 直接把 r5 移成 0）；Thumb 的
 * SXTAB/UXTAB/SXTAH 只做扩展不加 Rn，且被误判成移位；Thumb 的 SMLABB/SMULxy
 * 整组未实现；ARM 模式缺 SDIV/UDIV、SMLAxy 与 UXTAB/SXTAH（`sdiv` 被当成数据
 * 处理指令后把 pc 写坏，直接跳到 0 号地址死循环）。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
import { MACHINE } from '../src/native/elf.js';

const CODE_ADDR = 0x20000000;
const DATA_ADDR = 0x20010000;

/**
 * Thumb 夹具（-mthumb）。同一份 fx.c 的 ARM 版见下面 ARM_BLOB，函数偏移不同。
 *   fx_alu    int  fx_alu(int a, int b)
 *   fx_mem    int  fx_mem(int *p, int n)
 *   fx_i64    long long fx_i64(long long a, long long b)
 *   fx_args   int  fx_args(int a, int b, int c, int d, int e, int f, long long g)
 *   fx_loop   int  fx_loop(int n)
 *   fx_float  float fx_float(float a, float b)
 *   fx_double double fx_double(double a, double b)
 */
const THUMB_BLOB = ''
  + 'f0b54ff055324ff0333302ea500240f0010501fb00fc821a03ea920322f0cc324feaa1041a444ff0013302eb1212b5fa'
  + '85f50e1822f0f03205eb460602fb03fe41f0010390fbf3f284eac00402fb03f7b0fbf3f30ceb1e62264405ba6e403244'
  + '1a443b1a4feac0601a4440ea511080ea0200f0bd8a008b1c52fa81f24381017342fa81fc4a1c02814a1d0cfa83fc8368'
  + '42735cfa82fc0ceb030202fa83f201eb4103c0e900131046704710b512eb000c4fead20243eb010e4feac11141ea5064'
  + '8ceac01142ea43724ff0030c84ea0e04891880b2a1fb0c1244ebe30303eb4303081a1a4462f1000110bdb0b500eb4100'
  + '02eb4201049d0844ddf814c000eb83009df818e005eb85019df81d4008440ceb4c0100eb410070442044b0bd012806db'
  + '80b507d14ff0000e4ff0000c17e04ff0000c27e04ff6fe710022c7f6ff71032300ea010e4ff0000c0021aceb020c0232'
  + '194406339645f8d18c44864510d00eeb4e02cef100035feace7102f103010ef1010e08bf1a469444013b70450a46f2d1'
  + 'bde8804000f003000b2110fb01c00b307047b7ee080a01ee101a02ee100a02ee010abdeec21ab2ee043ab6ee002ab8ee'
  + 'c11ab4ee430a20ee022af1ee10fac8bfb0ee420a30ee410a10ee100a704741ec300b43ec312b40eea01bf7ee002b70ee'
  + 'a20bc1eea00bfdee001b70eea10b51ec300b7047';

const THUMB_SYMS = {
  alu: 0x0, mem: 0x74, i64: 0xaa, args: 0xea, loop: 0x11c, float: 0x192, double: 0x1ce,
};

const ARM_BLOB = ''
  + '70402de9552505e333c303e3552545e333c343e3a02002e0014080e3144f6fe1005081e0022040e0854084e022310ce0'
  + '0c2002e0032082e00f3f00e3222282e00f3f40e3910005e0032002e0013100e3013140e392030ee04131a0e180c123e0'
  + '013081e310f312e7920306e010f333e7802da0e12e5c85e0a11282e10c2084e0304fbfe6000046e0042022e0022085e0'
  + '032082e0000082e0010020e07080bde8a0482de90120a0e10111a0e1023082e20c20c0e57210e1e6827082e0ba30c0e1'
  + '7210a1e6840080e873c0b1e6013082e2b830c0e1053082e273c0ece6081090e50d30c0e501508ce07110b5e60100a0e1'
  + 'a088bde800482de9a2c1a0e1002092e080e322e08123a0e1a02c82e183ce8ce10110a3e07000ffe6021021e00c209ee0'
  + 'c311a1e00330a0e3922383e0811081e0000052e0011083e00010c1e20088bde800482de9810080e0821082e008c09de5'
  + '0ce09de5010080e0030180e00c218ce01030dde58e108ee0020080e0810080e01510dde5030080e0010080e00088bde8'
  + '010050e31d0000ba00482de90010a0e300c0a0e30c00000a0611c0e30020a0e30330a0e300e0a0e302c04ce0022082e2'
  + '0ee083e0063083e2020051e1f9ffff1a0cc08ee0000051e10a00000a812081e0003061e2010011e303e082e20320a001'
  + '011081e20cc082e0013043e2010050e10e20a0e1f6ffff1a0048bde8000000ea00c0a0e3030000e20b10a0e380c100e1'
  + '0b0080e21eff2fe1080ab7ee101a01ee100a02ee010a02eec21abdee043ab2ee002ab6eec11ab8ee430ab4ee022a20ee'
  + '10faf1ee420ab0ce410a30ee100a10ee1eff2fe1300b41ec312b43eca01b40ee002bf7eea20b70eea00bc1ee001bfdee'
  + 'a10b70ee300b51ec1eff2fe1';

const ARM_SYMS = {
  alu: 0x0, mem: 0xa0, i64: 0xf4, args: 0x140, loop: 0x180, float: 0x218, double: 0x254,
};

/** unicorn（cortex-a15）执行同一段机器码得到的返回值。 */
const EXPECT = {
  alu: 616208587,
  mem: 1507547,
  i64: -8465701277243796614n,
  args: 365,
  loop: 142,
  float: 3.875,
  double: 0.85,
};

/** fx_mem 写完后数据区的前四个字（strd/strh/strb 混合写入的结果）。 */
const MEM_WORDS = [0x15, 0x3f, 0x170016, 0x1a15];

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function i64Arg(value) {
  const v = BigInt.asUintN(64, BigInt(value));
  return { size: 2, lo: Number(v & 0xffffffffn), hi: Number((v >> 32n) & 0xffffffffn) };
}

function f32Bits(value) {
  return new Uint32Array(Float32Array.of(value).buffer)[0];
}

function f64Arg(value) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value, true);
  return { size: 2, lo: view.getUint32(0, true), hi: view.getUint32(4, true) };
}

function bitsToF32(bits) {
  return new Float32Array(Uint32Array.of(bits >>> 0).buffer)[0];
}

function bitsToF64(bits) {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, Number(bits & 0xffffffffn), true);
  view.setUint32(4, Number((bits >> 32n) & 0xffffffffn), true);
  return view.getFloat64(0, true);
}

function runSuite({ blob, syms, thumb }) {
  const label = thumb ? 'thumb' : 'arm';
  const runtime = new NativeRuntime(null, { maxInstructions: 200000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(blob));
  const entry = (offset) => (thumb ? ((CODE_ADDR + offset) | 1) >>> 0 : (CODE_ADDR + offset) >>> 0);
  const call = (name, args, retType) => runtime.callNative(MACHINE.ARM, entry(syms[name]), args, retType);

  const alu = call('alu', [{ size: 1, value: 0x12345678 }, { size: 1, value: 0x0f0f0f0f }], 'I');
  assert.equal(alu.r0 >>> 0, EXPECT.alu >>> 0, `${label} fx_alu 返回值不符：实际 0x${(alu.r0 >>> 0).toString(16)}`);

  const mem = call('mem', [{ size: 1, value: DATA_ADDR }, { size: 1, value: 21 }], 'I');
  assert.equal(mem.r0 >>> 0, EXPECT.mem, `${label} fx_mem 返回值不符：实际 ${mem.r0 | 0}`);
  const words = MEM_WORDS.map((_, index) => runtime.memory.readU32(DATA_ADDR + index * 4) >>> 0);
  assert.deepEqual(words, MEM_WORDS.map((value) => value >>> 0), `${label} fx_mem 的 strd/strh/strb 写入布局不符`);

  const wide = call('i64', [i64Arg(0x1122334455667788n), i64Arg(0x012345679abcdef0n)], 'J');
  const wideValue = BigInt.asIntN(64, (BigInt(wide.r1 >>> 0) << 32n) | BigInt(wide.r0 >>> 0));
  assert.equal(wideValue, EXPECT.i64, `${label} fx_i64（含 adc/sbc/umull）返回值不符：实际 ${wideValue}`);

  // 6 个整型 + 1 个 64 位参数：第 5、6 个参数与 g 都在栈上，g 还要 8 字节对齐。
  const args = call('args', [
    { size: 1, value: 1 }, { size: 1, value: 2 }, { size: 1, value: 3 }, { size: 1, value: 4 },
    { size: 1, value: 5 }, { size: 1, value: 6 }, i64Arg(0x0000cd0000012345n),
  ], 'I');
  assert.equal(args.r0 >>> 0, EXPECT.args, `${label} fx_args（栈参数/64 位对齐）返回值不符：实际 ${args.r0 | 0}`);

  const loop = call('loop', [{ size: 1, value: 17 }], 'I');
  assert.equal(loop.r0 | 0, EXPECT.loop, `${label} fx_loop（it 块/条件跳转）返回值不符：实际 ${loop.r0 | 0}`);

  const float = call('float', [{ size: 1, value: f32Bits(1.5) }, { size: 1, value: f32Bits(2.25) }], 'F');
  const floatValue = bitsToF32(float.cpu.readReturnF32Bits());
  assert.equal(floatValue, EXPECT.float, `${label} fx_float（softfp 单精度）返回值不符：实际 ${floatValue}`);

  const double = call('double', [f64Arg(1.5), f64Arg(0.5)], 'D');
  const doubleValue = bitsToF64(double.cpu.readReturnF64Bits());
  assert.ok(Math.abs(doubleValue - EXPECT.double) < 1e-12, `${label} fx_double（softfp 双精度 r1:r0）返回值不符：实际 ${doubleValue}`);
}

runSuite({ blob: THUMB_BLOB, syms: THUMB_SYMS, thumb: true });
runSuite({ blob: ARM_BLOB, syms: ARM_SYMS, thumb: false });

/* ------------------------------------------------------------------ */
/* 单指令夹具：每条指令一个函数，专门盯住易错的编码区分                  */
/* ------------------------------------------------------------------ */

/**
 * 同一份 C 文件里的内联汇编（Thumb 编码），每个函数只有一条目标指令 + `bx lr`：
 *   lsl/lsr/asr/ror (寄存器)  0x00 0x06 0x0c 0x12
 *   clz / rev / rev16 / revsh / rbit   0x18 0x1e 0x22 0x26 0x2a
 *   uxtab / sxtah / smulbb / smlabb    0x30 0x36 0x3c 0x42
 *   sdiv / udiv                        0x48 0x4e
 */
const ASM_BLOB = ''
  + '00fa01f0704720fa01f0704740fa01f0704760fa01f07047b0fa80f0704700ba704740ba7047c0ba704790faa0f07047'
  + '50fa81f0704700fa81f0704710fb01f0704710fb0120704790fbf1f07047b0fbf1f07047';

/** [函数名, 偏移, 参数, unicorn 得到的返回值（无符号 32 位）] */
const ASM_CASES = [
  ['shl', 0x00, [0x12345678, 5], 0x468acf00],
  ['lsr', 0x06, [0x12345678, 5], 0x0091a2b3],
  ['asr', 0x0c, [0x92345678, 5], 0xfc91a2b3],
  ['ror', 0x12, [0x12345678, 5], 0xc091a2b3],
  ['lsl #40', 0x00, [0x12345678, 40], 0],
  ['clz', 0x18, [0x0000f000], 16],
  ['rev', 0x1e, [0x12345678], 0x78563412],
  ['rev16', 0x22, [0x12345678], 0x34127856],
  ['revsh', 0x26, [0x0000f0f1], 0xfffff1f0],
  ['rbit', 0x2a, [0x00000001], 0x80000000],
  ['uxtab', 0x30, [10, 0xffffff05], 15],
  ['sxtah', 0x36, [10, 0xffff8000], 0xffff800a],
  ['smulbb', 0x3c, [3, 0x00040005], 15],
  ['smlabb', 0x42, [3, 5, 7], 22],
  ['sdiv', 0x48, [-7, 2], 0xfffffffd],
  ['udiv', 0x4e, [0xffffffff, 3], 0x55555555],
];

{
  const runtime = new NativeRuntime(null, { maxInstructions: 20000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ASM_BLOB));
  ASM_CASES.forEach(([name, offset, args, expected]) => {
    const spec = args.map((value) => ({ size: 1, value: value >>> 0 }));
    const result = runtime.callNative(MACHINE.ARM, (CODE_ADDR + offset) | 1, spec, 'I');
    assert.equal(
      result.r0 >>> 0,
      expected >>> 0,
      `thumb ${name} 返回值不符：实际 0x${(result.r0 >>> 0).toString(16)}，期望 0x${(expected >>> 0).toString(16)}`,
    );
  });
}

/* ------------------------------------------------------------------ */
/* 杂项格式（0xb1xx / 0xb3xx / 0xb9xx / 0xbbxx 的 CBZ·CBNZ）夹具          */
/* ------------------------------------------------------------------ */

/**
 * CBZ/CBNZ 的编码是 1011 n i 01 imm5 Rn：bit11 是「非零」标志，bit9 是偏移高位。
 * 所以同一个指令有 0xb1/0xb3（bit9=0）与 0xb9/0xbb（bit9=1）两组前缀，
 * 而 0xbb 这组只有在跳过 ≥64 字节时才会出现——编译器夹具碰不到，
 * 曾经在把 Thumb-16 杂项改成分组 switch 时漏掉，跑分王 3D 页直接抛
 * 「未知 Thumb-16 杂项指令 0xbb58」。这里用手工半字把四种前缀都钉住。
 */
function runHalfwordProgram(halfwords) {
  const base = CODE_ADDR + 0x4000;
  const bytes = new Uint8Array(halfwords.length * 2);
  halfwords.forEach((hw, i) => {
    bytes[i * 2] = hw & 0xff;
    bytes[i * 2 + 1] = (hw >>> 8) & 0xff;
  });
  const runtime = new NativeRuntime(null, { maxInstructions: 10000 });
  runtime.memory.writeBytes(base, bytes);
  return runtime.callNative(MACHINE.ARM, (base | 1) >>> 0, [], 'I');
}

{
  // CBZ（0xb1）：r0 == 0 时跳过紧随的那条；期望 r1 = 2 + 4 = 6。
  const r0 = runHalfwordProgram([
    0x2100, // movs r1, #0
    0x2000, // movs r0, #0
    0xb100, // cbz r0, +0（跳过下一条）
    0x3101, // adds r1, #1（应被跳过）
    0x3102, // adds r1, #2
    0x3104, // adds r1, #4
    0x1c08, // adds r0, r1, #0
    0x4770, // bx lr
  ]).r0 >>> 0;
  assert.equal(r0, 6, `CBZ（0xb1）分支不符：实际 ${r0}，期望 6`);

  // CBNZ（0xb9，bit9=1）：r0 != 0 时跳过紧随的那条；期望 r1 = 6。
  const r1 = runHalfwordProgram([
    0x2100, // movs r1, #0
    0x2001, // movs r0, #1
    0xb900, // cbnz r0, +0
    0x3101, // adds r1, #1（应被跳过）
    0x3102, // adds r1, #2
    0x3104, // adds r1, #4
    0x1c08, // adds r0, r1, #0
    0x4770, // bx lr
  ]).r0 >>> 0;
  assert.equal(r1, 6, `CBNZ（0xb9）分支不符：实际 ${r1}，期望 6`);

  // CBZ 条件不成立时要顺序执行：r0 = 1 时三条 adds 全做，期望 7。
  const r2 = runHalfwordProgram([
    0x2100, // movs r1, #0
    0x2001, // movs r0, #1
    0xb100, // cbz r0, +0（不应跳）
    0x3101, // adds r1, #1
    0x3102, // adds r1, #2
    0x3104, // adds r1, #4
    0x1c08, // adds r0, r1, #0
    0x4770, // bx lr
  ]).r0 >>> 0;
  assert.equal(r2, 7, `CBZ 条件不成立时不应跳转：实际 ${r2}，期望 7`);

  // CBNZ（0xbb，bit9=1 且偏移 66 字节）：跳过 34 条 adds；期望 r1 = 0。
  const fill = new Array(34).fill(0x3101);
  const r3 = runHalfwordProgram([
    0x2100, // movs r1, #0
    0x2001, // movs r0, #1
    0xbb08, // cbnz r0, +66
    ...fill, // 34 × adds r1, #1（全部应被跳过）
    0x1c08, // adds r0, r1, #0
    0x4770, // bx lr
  ]).r0 >>> 0;
  assert.equal(r3, 0, `CBNZ（0xbb，大偏移）分支不符：实际 ${r3}，期望 0`);
}

/* ------------------------------------------------------------------ */
/* 杂项控制（NOP.W / DSB·DMB·ISB / MRS / MSR）夹具                        */
/* ------------------------------------------------------------------ */

/**
 * clang（cortex-a15，-mthumb / -marm）编译的同一份 C 的内联汇编：
 *   fx_nop(a)     nop.w + dmb sy + isb sy 后返回 a+7（屏障/NOP 不得改状态）
 *   fx_mrs()      先 msr APSR_nzcvq,#0xf0000000，再 mrs APSR → 15
 *   fx_msr(a)     msr APSR_nzcvq, Rn 后 mrs APSR → a>>>28
 *   fx_apsr_g(a)  写 APSR_g（mask=4）不得动 N/Z/C/V，所以仍是 15+a
 *                （Thumb 里编译器会插一条 movs 清 N，故期望 7+a）
 *
 * 这两组编码以前都被解错：
 *   - Thumb-32 的 11110/bit15 空间整块按「条件 B.W T3」处理，NOP.W
 *     （0xF3AF 8000）被算成一条 +0x2f000 的跳转，MRS（0xF3EF 8000）同理，
 *     连 Thumb 的 dmb/isb 也走不到（杂项控制代码在 `if (true)` 之后，是死代码）；
 *   - ARM 的 DMB（0xF57FF05F）落进加载/存储解码，被当成 LDR 读 0 号地址并把
 *     pc 写飞；NOP（0xE320F000）与 MSR 都被当成 TEQ 执行、改掉标志位。
 */
const MISC_THUMB_BLOB = '0730aff30080bff35f8fbff36f8f70474ff0704080f30088eff300804fea1070704780f30088eff300804fea107070474ff0704181f30088002181f30084eff3008100eb11707047';
const MISC_ARM_BLOB = '070080e200f020e35ff07ff56ff07ff51eff2fe10f02a0e300f028e100000fe1200ea0e11eff2fe100f028e100000fe1200ea0e11eff2fe10f12a0e301f028e10010a0e301f024e100100fe1210e80e01eff2fe1';

for (const variant of [
  { label: 'thumb', blob: MISC_THUMB_BLOB, thumb: true, syms: { nop: 0x0, mrs: 0x10, msr: 0x22, g: 0x30 } },
  { label: 'arm', blob: MISC_ARM_BLOB, thumb: false, syms: { nop: 0x0, mrs: 0x14, msr: 0x28, g: 0x38 } },
]) {
  const runtime = new NativeRuntime(null, { maxInstructions: 5000 });
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(variant.blob));
  const entry = (offset) => (variant.thumb ? ((CODE_ADDR + offset) | 1) >>> 0 : (CODE_ADDR + offset) >>> 0);
  const call = (name, args = []) => runtime
    .callNative(MACHINE.ARM, entry(variant.syms[name]), args.map((value) => ({ size: 1, value: value >>> 0 })), 'I')
    .r0 >>> 0;
  assert.equal(call('nop', [5]), 12, `${variant.label} NOP.W/dmb/isb 必须无副作用`);
  assert.equal(call('mrs'), 15, `${variant.label} msr APSR_nzcvq + mrs APSR 应读回 0xf`);
  assert.equal(call('msr', [0x30000000]), 3, `${variant.label} msr APSR_nzcvq 应按 Rn 写 N/Z/C/V`);
  assert.equal(
    call('g', [5]),
    variant.thumb ? 12 : 20,
    `${variant.label} msr APSR_g（非 f 位）不应改写标志`,
  );
}

{
  // Thumb-16 的 NOP（0xbf00，Format 13 hints）是编译器对齐填充的常客。
  const value = runHalfwordProgram([0xbf00, 0x2001, 0x4770]).r0 >>> 0;
  assert.equal(value, 1, `Thumb-16 NOP（0xbf00）必须是空操作：实际 ${value}`);
}

{
  // 基本块缓存：一段 ≥2 条的直线 Thumb-16 会被译成一个闭包数组整块执行。
  // 用一条 12 条指令的直线序列（移位/ALU/imm8/访存/ADR 混合）覆盖入块的各种格式，
  // 同一段程序跑两遍：第一遍编译并缓存，第二遍全部命中缓存。
  const prog = [
    0x2105, // movs r1, #5
    0x2003, // movs r0, #3
    0x1840, // adds r0, r0, r1        -> 8
    0x1a40, // subs r0, r0, r1        -> 3
    0x00c0, // lsls r0, r0, #3        -> 24
    0x0880, // lsrs r0, r0, #2        -> 6
    0x4048, // eors r0, r1            -> 3
    0x4308, // orrs r0, r1            -> 7
    0xa101, // add r1, pc, #4         -> pc+4（ADR 入块）
    0x1c48, // adds r0, r1, #1        -> r0 = r1+1
    0x1c08, // adds r0, r1, #0        -> r0 = r1
    0x4770, // bx lr
  ];
  const first = runHalfwordProgram(prog).r0 >>> 0;
  const second = runHalfwordProgram(prog).r0 >>> 0;
  // 块尾 pc = base+18，ADR 的基址 = (base+16+4)&~3 = base+20；add r1,pc,#4 → base+24
  const expectAdr = (0x20004000 + 24) >>> 0;
  assert.equal(first, expectAdr, `基本块：ADR 结果错，实际 0x${first.toString(16)}，期望 0x${expectAdr.toString(16)}`);
  assert.equal(second, expectAdr, `基本块：第二遍（全命中缓存）结果错，实际 0x${second.toString(16)}`);
  // 指令计数：整块执行后 instructionCount 必须等于实际执行的条数（不能多算 1）。
  // 同一段程序在块路径下跑，与手工逐条数出来的条数一致。
  const rt = new NativeRuntime(null, { maxInstructions: 10000 });
  const bytes = new Uint8Array(prog.length * 2);
  prog.forEach((hw, i) => { bytes[i * 2] = hw & 0xff; bytes[i * 2 + 1] = (hw >>> 8) & 0xff; });
  rt.memory.writeBytes(CODE_ADDR + 0x4000, bytes);
  const cpu = rt.createCpu(MACHINE.ARM, rt.memory, { thumb: true, sp: 0x7ff00000, returnAddress: 0xfffffff0, maxInstructions: 10000 });
  cpu.r[14] = 0xfffffff0; cpu.pc = CODE_ADDR + 0x4000; cpu.run();
  // 11 条入块（bx lr 不入块，单独一条）= 12 条
  assert.equal(cpu.instructionCount, prog.length, `基本块指令计数错：实际 ${cpu.instructionCount}，期望 ${prog.length}`);
}

{
  // 自修改代码：写入落在可执行段里时必须让基本块缓存失效，否则一直执行旧块。
  const base = CODE_ADDR + 0x8000;
  const runtime = new NativeRuntime(null, { maxInstructions: 10000 });
  runtime.memory.codeRangeLo = base;
  runtime.memory.codeRangeHi = base + 0x100;
  runtime.memory.writeBytes(base, new Uint8Array([
    0x01, 0x20, // movs r0, #1
    0x01, 0x30, // adds r0, #1      -> 2
    0x70, 0x47, // bx lr
  ]));
  const runOnce = () => {
    const cpu = runtime.createCpu(MACHINE.ARM, runtime.memory, {
      thumb: true, sp: 0x7ff00000, returnAddress: 0xfffffff0, maxInstructions: 10000,
    });
    cpu.r[14] = 0xfffffff0;
    cpu.pc = base;
    cpu.run();
    return cpu.r[0] >>> 0;
  };
  assert.equal(runOnce(), 2, '自修改代码：初始 movs r0,#1; adds r0,#1 应返回 2');
  // 第一条已被编进块；直接改写代码页把 #1 改成 #2
  runtime.memory.writeU8(base, 0x02);
  assert.equal(runOnce(), 3, '自修改代码：改写后必须执行新指令（返回 3），说明块缓存已失效');
  // 写入数据区不能让缓存失效
  const verMid = runtime.memory.codeVersion;
  runtime.memory.writeU32(DATA_ADDR, 0xdeadbeef);
  assert.equal(runtime.memory.codeVersion, verMid, '写入数据区不应递增 codeVersion');
}

{
  // 死循环必须被 maxInstructions 拦住。run() 现在每 1024 条指令才查一次上限
  // （省掉每条指令两次属性访问），这里钉住「放宽检查频率后仍然会抛」。
  const base = CODE_ADDR + 0x6000;
  const runtime = new NativeRuntime(null, { maxInstructions: 5000 });
  runtime.memory.writeBytes(base, new Uint8Array([0xfe, 0xe7])); // b .（原地跳）
  const cpu = runtime.createCpu(MACHINE.ARM, runtime.memory, {
    thumb: true,
    sp: 0x7ff00000,
    returnAddress: 0xfffffff0,
    maxInstructions: 5000,
  });
  cpu.r[14] = 0xfffffff0;
  cpu.pc = base;
  let threw = null;
  try {
    cpu.run();
  } catch (error) {
    threw = error;
  }
  assert.ok(threw, '死循环应被 maxInstructions 拦截');
  assert.match(String(threw?.message ?? threw), /指令数超限/);
  assert.ok(cpu.instructionCount > 5000, '超限后 instructionCount 应大于上限');
}

console.log('native-arm32: ok');
