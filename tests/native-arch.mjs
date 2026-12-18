/**
 * 原生解释器多架构回归：x86_64 / x86(32 位) / arm / arm64。
 *
 * 用例里的机器码是**真实编译产物**（gcc / clang），期望值由 qemu-user-static 在真机
 * 语义下跑出，测试本身不需要编译器或模拟器，直接把机器码塞进解释器比对返回值。
 *
 * 覆盖点：
 *   - x86_64：SysV 参数寄存器、imul、双精度 SHLD（0f a4）、shr、xor、64 位返回；
 *   - x86：cdecl 栈传参、x87 浮点栈（fild / fadd / fistp）、32 位 ABI 的 EDX:EAX 返回；
 *   - arm：ARM32 softfp 的返回值宽度（double 与 long long 都占 r1:r0，只有 32 位返回才只看 r0）；
 *   - arm64：AAPCS64 参数寄存器、Advanced SIMD（movi/dup/ldr/add/mla/addv/uzp1/zip1/
 *     trn1/smax/umin/ins/umov）、SIMD&FP 标量寄存器视图（V(n) 低位 + 写标量清零高位）。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
import { ArmCpu } from '../src/native/arm.js';
import { NativeMemory } from '../src/native/memory.js';
import { f32Bits } from '../src/native/libc.js';
import { MACHINE } from '../src/native/elf.js';

const CODE_ADDR = 0x20000000;
const DATA_ADDR = 0x20010000;

/**
 * x86_64 探针（gcc -O2 编译，qemu 真值 = 0xd3824f1824f18220）：
 *   movq (%rdi), %rax / movq %rsi, %rcx / add %rcx, %rax / imul $3, %rax
 *   shld $5, %rcx, %rax / shr $7, %rcx / xor %rcx, %rax / ret
 */
const X86_64_PROBE = '4889f84801f0486bc003480fa4f00548c1ee074831f0c3';
const X86_64_ARGS = [0x0123456789abcdefn, 0x1111111111111111n];
const X86_64_EXPECT = 0xd3824f1824f18220n;

/**
 * x86 探针（gcc -m32 -O2 编译，qemu 真值 = 0xa06d3a00a06d3a00）：
 *   mov 4(%esp),%eax / mov 12(%esp),%ecx / add %ecx,%eax / imul $3,%eax
 *   fildl (%esp) / fadd %st(0),%st / fistpl (%esp) / mov (%esp),%eax
 *   mov %eax,%edx / ret
 *   —— 32 位 ABI 的 64 位返回值放在 EDX:EAX。
 */
const X86_PROBE = '8b4424048b4c240c01c86bc00383ec08890424db0424d8c0db1c248b042483c40889c2c3';
const X86_EXPECT = 0xa06d3a00a06d3a00n;

/**
 * arm64 探针 1（clang --target=aarch64 编译，qemu 真值 = 489）：
 *   movi/dup/ldr/add(v16.4s)/add(v16.2d)/mla/addv/fmov/uzp1/addv/fmov/add
 */
const ARM64_PROBE1 = '00e4004f2104004fa204004f240c084e0500c03db084a14e1086e44ea784a24e0096a24e00b8b14e0000261ea618854ec4b8b14e8900261e0000090b007c40d3c0035fd6';
const ARM64_PROBE1_EXPECT = 489n;

/**
 * arm64 探针 2（clang --target=aarch64 编译，qemu 真值 = 84）：
 *   zip1/trn1/addv/smax/umin/addv/fmov/dup/umov/ins/addv/fmov/add
 */
const ARM64_PROBE2 = '00e4004f2104004f4204004f0500c03da638854ea728854ec0b8b14ee1b8b14e0000261e2100261e0000010ba864a14ea96ca26e04b9b14e25b9b14e8200261ea300261e0000020b0000030b0a0c044e443d040e8b1c144e66b9b14ec500261e0000050b007c40d3c0035fd6';
const ARM64_PROBE2_EXPECT = 84n;

/** arm64 探针读入的 4 个 int32 lane：3、0、4、0。 */
const ARM64_LANES = [3, 0, 4, 0];

/**
 * arm（ARM32）返回值宽度探针，clang --target=armv7a-linux-gnueabihf -mfloat-abi=softfp -O2 编译。
 *
 * softfp ABI 下 double 返回值**与 long long 一样占 r1:r0**（编译器显式生成 `vmov r0, r1, d0`），
 * 只有 Z/B/S/C/I/F 这类 32 位返回才只有 r0 有效。硬浮点（-mfloat-abi=hard）则把 double 留在 d0，
 * Android 的 armeabi-v7a 走的是 softfp 约定。
 *
 * ret_double（24 字节，含文字池）：
 *   vldr d0, [pc, #8]   @ 文字池在 +0x10
 *   vmov r0, r1, d0
 *   bx   lr
 *   nop
 *   .word 0x49ba5e35 / 0x4030b20c   → 16.6955
 */
const ARM32_RET_DOUBLE = '020b9fed100b51ec1eff2fe100f020e3355eba490cb23040';
const ARM32_RET_DOUBLE_EXPECT = 16.6955;

/** ret_i64：movw/movt 拼出 0x0123456789abcdef 后 bx lr。 */
const ARM32_RET_I64 = 'ef0d0ce3671504e3ab0948e3231140e31eff2fe1';
const ARM32_RET_I64_EXPECT = 0x0123456789abcdefn;

/** ret_i32：movw/movt 拼出 0x12345678 后 bx lr（此时 r1 是脏值，不应被读）。 */
const ARM32_RET_I32 = '780605e3340241e31eff2fe1';
const ARM32_RET_I32_EXPECT = 0x12345678;

/**
 * ARM32 VFP 三元运算探针（clang --target=armv7a-linux-gnueabihf -mfloat-abi=softfp
 * -mthumb -mfpu=vfpv3 编译，含内联汇编）。三个函数依次是：
 *   cross3(a, b, out)         —— vmul + vmls 的叉积（out[0]=a2*b1-a1*b2 ...）
 *   probe_vnmls(p)            —— vnmls.f32 s0, s2, s4，即 Vd = Vn*Vm - Vd
 *   probe_vnmla(p)            —— vnmla.f32 s0, s2, s4，即 Vd = -(Vd + Vn*Vm)
 * 这两个指令曾经被解释器写反，导致 360 跑分王 3D 场景的相机 lookAt 矩阵退化。
 */
const ARM32_VFP_PROBE = '91ed010a90ed023a91ed021a23ee000a90ed012a01ee420a82ed000a91ed021a90ed002a'
  + '91ed000a22ee011a90ed023a00ee431a82ed011a91ed000a90ed013a91ed011a23ee000a90ed002a01ee420a'
  + '82ed020a704790ed000a90ed011a90ed022a11ee020a10ee100a704790ed000a90ed011a90ed022a11ee420a'
  + '10ee100a7047';
const ARM32_VFP_OFFSETS = [0, 0x56, 0x6c];

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function createRuntime() {
  return new NativeRuntime(null, { maxInstructions: 100000 });
}

/** 64 位整数参数（按 ABI 约定拆成低/高 32 位）。 */
function i64Arg(value) {
  const v = BigInt.asUintN(64, BigInt(value));
  return { size: 2, lo: Number(v & 0xffffffffn), hi: Number((v >> 32n) & 0xffffffffn) };
}

function runX86_64() {
  const runtime = createRuntime();
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(X86_64_PROBE));
  const args = X86_64_ARGS.map(i64Arg);
  const result = runtime.callNative(MACHINE.X86_64, CODE_ADDR, args, 'J');
  const value = BigInt(result.r0 >>> 0) | (BigInt(result.r1 >>> 0) << 32n);
  assert.equal(value, X86_64_EXPECT, `x86_64 探针返回值不符：实际 0x${value.toString(16)}`);
}

function runX86() {
  const runtime = createRuntime();
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(X86_PROBE));
  const args = X86_64_ARGS.map(i64Arg);
  const result = runtime.callNative(MACHINE.I386, CODE_ADDR, args, 'J');
  const value = BigInt(result.r0 >>> 0) | (BigInt(result.r1 >>> 0) << 32n);
  assert.equal(value, X86_EXPECT, `x86 探针返回值不符：实际 0x${value.toString(16)}`);
}

function runArm64() {
  const runtime = createRuntime();
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ARM64_PROBE1));
  runtime.memory.writeBytes(CODE_ADDR + ARM64_PROBE1.length / 2, hexToBytes(ARM64_PROBE2));
  runtime.memory.writeBytes(DATA_ADDR, new Uint8Array(ARM64_LANES.flatMap((v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff])));
  const args = [i64Arg(DATA_ADDR), i64Arg(42)];
  const first = runtime.callNative(MACHINE.AARCH64, CODE_ADDR, args, 'J');
  const firstValue = BigInt(first.r0 >>> 0) | (BigInt(first.r1 >>> 0) << 32n);
  assert.equal(firstValue, ARM64_PROBE1_EXPECT, `arm64 探针 1 返回值不符：实际 ${firstValue}`);
  const second = runtime.callNative(MACHINE.AARCH64, CODE_ADDR + ARM64_PROBE1.length / 2, args, 'J');
  const secondValue = BigInt(second.r0 >>> 0) | (BigInt(second.r1 >>> 0) << 32n);
  assert.equal(secondValue, ARM64_PROBE2_EXPECT, `arm64 探针 2 返回值不符：实际 ${secondValue}`);
}

function bitsToF64(bits) {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, Number(BigInt(bits) & 0xffffffffn), true);
  view.setUint32(4, Number((BigInt(bits) >> 32n) & 0xffffffffn), true);
  return view.getFloat64(0, true);
}

/**
 * ARM32 softfp 的返回值宽度：'D' 与 'J' 必须读满 r1:r0，32 位返回只看 r0。
 *
 * 这条回归对应一个真实缺陷：readReturnU64 曾经把「非 'J' 的返回类型」一律截断成 r0，
 * 导致 double 返回丢掉高 32 位，360 跑分王的 get_cpu (III)D 恒返回 0。
 */
function runArm32Return() {
  const runtime = createRuntime();
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ARM32_RET_DOUBLE));
  const d = runtime.callNative(MACHINE.ARM, CODE_ADDR, [], 'D');
  const dValue = bitsToF64(d.cpu.readReturnF64Bits());
  assert.equal(dValue, ARM32_RET_DOUBLE_EXPECT, `arm32 double 返回值不符：实际 ${dValue}`);

  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ARM32_RET_I64));
  const j = runtime.callNative(MACHINE.ARM, CODE_ADDR, [], 'J');
  const jValue = BigInt(j.r0 >>> 0) | (BigInt(j.r1 >>> 0) << 32n);
  assert.equal(jValue, ARM32_RET_I64_EXPECT, `arm32 long long 返回值不符：实际 0x${jValue.toString(16)}`);

  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ARM32_RET_I32));
  const i = runtime.callNative(MACHINE.ARM, CODE_ADDR, [], 'I');
  assert.equal(i.r0 >>> 0, ARM32_RET_I32_EXPECT, `arm32 int 返回值不符：实际 0x${(i.r0 >>> 0).toString(16)}`);
}

/**
 * ARM32 VFP 的 VNMLS / VNMLA 语义，以及用它们算出来的叉积。
 *
 * VNMLS: Vd = Vn*Vm - Vd；VNMLA: Vd = -(Vd + Vn*Vm)。
 * 这两个指令的语义用 qemu（unicorn, cortex-a15）对拍确认：vnmls d0<3>,d1<5>,d2<7> → 32，
 * vnmla → -38。早前把 VNMLS 当成 Vd - Vn*Vm，360 跑分王的 setRotationRadians 用它拼
 * 欧拉角旋转矩阵，结果骨骼矩阵行列式不为 1（列长 0.3~1.5、点积非 0），恐龙模型被拉成针状。
 */
function runArm32Vfp() {
  const runtime = createRuntime();
  runtime.memory.writeBytes(CODE_ADDR, hexToBytes(ARM32_VFP_PROBE));
  const data = 0x20020000;
  const writeFloats = (address, values) => values.forEach((v, i) => runtime.memory.writeF32(address + i * 4, v));
  const readFloats = (address, count) => Array.from({ length: count }, (_, i) => +runtime.memory.readF32(address + i * 4).toFixed(5));

  const a = data;
  const b = data + 0x20;
  const out = data + 0x40;
  writeFloats(a, [1, 2, 3]);
  writeFloats(b, [4, 5, 6]);
  runtime.callNative(MACHINE.ARM, (CODE_ADDR + ARM32_VFP_OFFSETS[0]) | 1, [
    { size: 1, value: a },
    { size: 1, value: b },
    { size: 1, value: out },
  ], 'V');
  assert.deepEqual(readFloats(out, 3), [3, -6, 3], 'vmls 叉积结果不符');

  const p = data + 0x60;
  writeFloats(p, [7, 2, 3]);
  const readFloatReturn = (result) => new Float32Array(Uint32Array.of(result.cpu.readReturnF32Bits() >>> 0).buffer)[0];
  const mls = runtime.callNative(MACHINE.ARM, (CODE_ADDR + ARM32_VFP_OFFSETS[1]) | 1, [{ size: 1, value: p }], 'F');
  assert.equal(readFloatReturn(mls), -1, 'VNMLS 应为 Vn*Vm - Vd');
  const mla = runtime.callNative(MACHINE.ARM, (CODE_ADDR + ARM32_VFP_OFFSETS[2]) | 1, [{ size: 1, value: p }], 'F');
  assert.equal(readFloatReturn(mla), -13, 'VNMLA 应为 -(Vd + Vn*Vm)');
}

/**
 * ARM32 softfp 下的单精度 libm：float 参数同样走通用寄存器，但寄存器里是
 * IEEE754 位模式而不是数值本身。
 *
 * 这条回归对应一个真实缺陷：mathUnaryF32 曾把参数位模式直接交给 Math.sin，
 * 360 跑分王的星空球用 asinf 算纹理 v 坐标，于是整张贴图坐标变成 NaN
 * （0x7fe00000），天空球采样不出任何颜色。
 */
function runArm32FloatLibm() {
  const runtime = createRuntime();
  const cpu = new ArmCpu(runtime.memory, runtime);
  cpu.r[13] = runtime.memory.alloc(0x1000, 8);
  const callF32 = (name, value) => {
    cpu.r[0] = f32Bits(value) >>> 0;
    runtime.invokeStub(runtime.resolveSymbol(name), cpu);
    return new Float32Array(Uint32Array.of(cpu.r[0] >>> 0).buffer)[0];
  };
  const close = (actual, expected, label) => assert.ok(
    Math.abs(actual - expected) < 1e-6,
    `${label}：实际 ${actual}，期望 ${expected}`,
  );
  close(callF32('sqrtf', 2), Math.SQRT2, 'sqrtf(2)');
  close(callF32('sinf', 1), Math.sin(1), 'sinf(1)');
  close(callF32('cosf', 1), Math.cos(1), 'cosf(1)');
  close(callF32('asinf', 0.5), Math.asin(0.5), 'asinf(0.5)');
  close(callF32('acosf', 0.5), Math.acos(0.5), 'acosf(0.5)');
  close(callF32('expf', 1), Math.exp(1), 'expf(1)');
}

/**
 * x86 x87 的 80 位扩展精度：`fldt` / `fadd st,st(1)` / `fstpt`。
 *
 * 夹具用 clang `--target=i386-none-elf -march=pentium4 -O2` 编译（三个函数依次是
 * `ext_to_double(p, out)`、`acc_ext(p, n, out)`、`acc_dbl(p, n, out)`），真值来自
 * unicorn i386 执行同一段机器码。
 *
 * 这条回归钉住两个真实缺陷：
 *   1. `readFpExtended` 把尾数 bit63 当符号位掩掉——它是 x87 的**显式整数位**，
 *      掩掉等于每个规格化数都小一半（`0.1L` 读成 0.0375），累加型基准整体偏小；
 *   2. `writeFpExtended` 的尾数缩放因子写错（`16382 - (e-16383)`），`fstpt` 存出去
 *      的 10 字节完全是垃圾。
 *
 * 精度仍然是 double 承载（见 AGENTS.md「x87 扩展精度」）：`0.1L` 存回时低 11 位尾数
 * 是 double 补的 0（真机 `…cccc`、模拟器 `…d000`），1e6 次累加相对误差约 1.3e-11。
 */
const X87_EXT_PROBE = '5589e58b4d088b450cdb29dd185dc390'
  + '5589e58b55088b4d0c8b4510db2a85c9d9ee7e11ddd8d9ee0f1f84000000000049d8c175fbddd9db385dc30f1f44'
  + '00005589e58b4d0c8b451085c97e1c8b5508660f57c0f20f100a0f1f840000000000f20f58c14975f9eb04660f'
  + '57c0f20f11005dc3';
const X87_EXT_SYMS = { extToDouble: 0x00, accExt: 0x10, accDbl: 0x40 };

/** 80 位编码：0.1L（`cccccccccccccccc fb3f`，含显式整数位）、0.5L、-0.75L。 */
const EXT_01 = 'ccccccccccccccccfb3f';
const EXT_05 = '0000000000000080fe3f';
const EXT_M075 = '00000000000000c0febf';

/** 把 10 字节 80 位扩展精度解成 number（与解释器内部的公式一致，用于比对数值）。 */
function decodeExtended(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, 10);
  const mantissa = view.getBigUint64(0, true);
  const hi = view.getUint16(8, true);
  const exponent = hi & 0x7fff;
  const value = exponent === 0 && mantissa === 0n
    ? 0
    : Number(mantissa) * Math.pow(2, (exponent === 0 ? 1 : exponent) - 16383 - 63);
  return (hi >> 15) & 1 ? -value : value;
}

function runX87Extended() {
  const hexToBuffer = (hex) => {
    const out = Buffer.alloc(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  const data = DATA_ADDR;
  const out = DATA_ADDR + 0x100;
  const call = (name, args, dataBytes, outLength) => {
    const runtime = new NativeRuntime(null, { maxInstructions: 200_000_000 });
    const code = hexToBuffer(X87_EXT_PROBE);
    runtime.memory.writeBytes(CODE_ADDR, new Uint8Array(code));
    if (dataBytes) runtime.memory.writeBytes(data, new Uint8Array(dataBytes));
    runtime.callNative(MACHINE.I386, CODE_ADDR + X87_EXT_SYMS[name], args.map((v) => ({ size: 1, value: v })), 'V');
    const result = Buffer.alloc(outLength);
    for (let i = 0; i < outLength; i += 1) result[i] = runtime.memory.readU8(out + i);
    return result;
  };

  // fldt + fstpl：80 位读出来的数值必须与真机转 double 的结果逐字节一致。
  const doubleCases = [
    [EXT_01, '9a9999999999b93f', '0.1L'],
    [EXT_05, '000000000000e03f', '0.5L'],
    [EXT_M075, '000000000000e8bf', '-0.75L'],
    ['01000000000000000000', '0000000000000000', '80 位次正规数'],
    ['00000000000000000000', '0000000000000000', '0L'],
  ];
  for (const [ext, expected, label] of doubleCases) {
    const actual = call('extToDouble', [data, out], hexToBuffer(ext), 8).toString('hex');
    assert.equal(actual, expected, `fldt ${label} 转 double 不符：实际 ${actual}`);
  }

  // fldz / fadd st,st(1) / fstpt：能被 double 精确表示的值，存回的 10 字节应与真机完全相同。
  assert.equal(
    call('accExt', [data, 4, out], hexToBuffer(EXT_05), 10).toString('hex'),
    '00000000000000800040',
    '0.5L 累加 4 次应精确等于 2.0L',
  );
  assert.equal(
    call('accExt', [data, 3, out], hexToBuffer(EXT_M075), 10).toString('hex'),
    '000000000000009000c0',
    '-0.75L 累加 3 次应精确等于 -2.25L',
  );

  // 0.1L 只有 double 精度：数值等于 double 0.1，尾数低位是 double 补的 0。
  const one = call('accExt', [data, 1, out], hexToBuffer(EXT_01), 10);
  assert.equal(decodeExtended(one), 0.1, `0.1L 读入后应等于 double 0.1：实际 ${decodeExtended(one)}`);
  assert.equal(one.readUInt16LE(8), 0x3ffb, '0.1L 的指数应保持 0x3ffb');
  // 真机尾数 0xcccccccccccccccc；double 只有 53 位有效位，补零后是 0xccccccccccccd000。
  const mantissa = one.readBigUInt64LE(0);
  assert.equal(mantissa, 0xccccccccccccd000n, `0.1L 存回尾数应为 double 精度：实际 ${mantissa.toString(16)}`);
  assert.equal(mantissa & 0x7ffn, 0n, '0.1L 存回尾数的低 11 位应是 double 精度补的 0');

  // 1e6 次累加：模拟器等价于 double 累加（真机 x87 为 100000.00000000087，相对误差 1.3e-11）。
  const accExt = decodeExtended(call('accExt', [data, 1000000, out], hexToBuffer(EXT_01), 10));
  const dblBytes = Buffer.alloc(8);
  dblBytes.writeDoubleLE(0.1);
  const accDbl = call('accDbl', [data, 1000000, out], dblBytes, 8).readDoubleLE(0);
  assert.equal(accExt, accDbl, `80 位累加应等价于 double 累加：ext ${accExt} / dbl ${accDbl}`);
  assert.ok(Math.abs(accExt - 100000.00000000087) / 100000 < 2e-11, `80 位累加与真机相对误差过大：${accExt}`);
}

/**
 * trace 开关下的取指分派：run() 把 step() 的取指/分派内联进循环后，逐条快照
 * 改走 pushTrace()。打开 trace 必须仍然逐条记录（pc、指令字、寄存器），
 * 并按 traceLimit 从旧到新丢弃，且不影响执行结果。
 */
function runArm32Trace() {
  const trace = [];
  const runtime = new NativeRuntime(null, { maxInstructions: 100000, trace, traceLimit: 4 });
  const code = hexToBytes(ARM32_RET_I64);
  runtime.memory.writeBytes(CODE_ADDR, code);
  // 这段夹具是 ARM 模式（movw/movt 拼 64 位后 bx lr），所以不置 Thumb 位。
  const result = runtime.callNative(MACHINE.ARM, CODE_ADDR, [], 'J');
  const value = BigInt(result.r0 >>> 0) | (BigInt(result.r1 >>> 0) << 32n);
  assert.equal(value, ARM32_RET_I64_EXPECT, '打开 trace 不应改变执行结果');
  assert.equal(trace.length, 4, 'trace 应按 traceLimit 截断');
  // 5 条 ARM 指令只留最后 4 条，pc 依次是 +4/+8/+12/+16。
  const pcs = trace.map((entry) => entry.pc);
  assert.deepEqual(pcs, [CODE_ADDR + 4, CODE_ADDR + 8, CODE_ADDR + 12, CODE_ADDR + 16], 'trace 应记录被保留指令的 pc');
  for (let i = 0; i < trace.length; i += 1) {
    const offset = pcs[i] - CODE_ADDR;
    const word = (code[offset] | (code[offset + 1] << 8) | (code[offset + 2] << 16) | (code[offset + 3] << 24)) >>> 0;
    assert.equal(trace[i].value, word, `trace[${i}] 应记录该 pc 的指令字`);
    assert.equal(trace[i].thumb, false, 'ARM 模式下 trace 不应标记 thumb');
    assert.ok(Array.isArray(trace[i].regs) && trace[i].regs.length === 7, 'trace 应记录 r0/r1/r2/r3/r4/r12/sp 快照');
  }
  assert.equal(trace[trace.length - 1].regs[0], 0x89abcdef, 'trace 中 r0 应是 movw/movt 拼好的低 32 位');
}

/**
 * 稀疏内存总线的页表缓存。
 *
 * 解释器每执行一条访存指令都要在「取指页」和「数据页」之间来回切，原来的单槽
 * 缓存因此次次失效、每步都退化成 Map.get。改成 64 槽直接映射后，必须保证
 * 「同槽替换不丢数据」和「同槽不同页不串内容」。
 */
function runMemoryPageCache() {
  const memory = new NativeMemory();
  const PAGE = 1 << 16;
  const BASE = 0x20000000;
  const pages = 130; // 超过 64 槽，必然发生同槽替换
  for (let i = 0; i < pages; i += 1) {
    memory.writeU32(BASE + i * PAGE + 8, (0x1000 + i) >>> 0);
  }
  for (let i = pages - 1; i >= 0; i -= 1) {
    assert.equal(memory.readU32(BASE + i * PAGE + 8), 0x1000 + i, `第 ${i} 页在被挤出缓存后仍应读到原值`);
  }
  // 页号相差 64 的整数倍会落到同一个槽：交替访问不能串页。
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < pages; i += 64) {
      memory.writeU8(BASE + i * PAGE + 3, i & 0xff);
      assert.equal(memory.readU8(BASE + i * PAGE + 3), i & 0xff, `同槽页 ${i} 不应读到别的页`);
    }
  }
  assert.equal(memory.readU32(0x30000000), 0, '未映射页读 0');
  const edge = 0x30000000 + PAGE - 2;
  memory.writeU32(edge, 0xa1b2c3d4);
  assert.equal(memory.readU32(edge), 0xa1b2c3d4, '跨页 32 位读写应一致');
  assert.equal(memory.readU16(edge), 0xc3d4, '跨页半字应是小端低半字');
  assert.equal(memory.readU8(edge), 0xd4, '跨页低字节');
  assert.equal(memory.readU8(edge + 3), 0xa1, '跨页高字节应落在下一页');
}

/**
 * 虚拟时钟的指令计数：CPU 构造时就要带 `_virtualCounted`（值为 0），
 * 否则 advanceClock 首次结算会给对象补一个字段、换掉隐藏类，热函数里的
 * 属性访问内联缓存退化成多态。
 */
function runClockAccounting() {
  const runtime = createRuntime();
  const cpu = new ArmCpu(runtime.memory, runtime, {});
  assert.equal(cpu._virtualCounted, 0, 'CPU 构造时就应带虚拟时钟计数字段');
  cpu.instructionCount = 250;
  runtime.advanceClock(cpu);
  assert.equal(runtime.virtualTimeNs, 250 * runtime.virtualNsPerInstruction, '按新增指令数推进虚拟时钟');
  runtime.advanceClock(cpu);
  assert.equal(runtime.virtualTimeNs, 250 * runtime.virtualNsPerInstruction, '没有新指令时不重复计费');
}

runX86_64();
runX86();
runArm32Return();
runArm32Vfp();
runArm64();
runArm32FloatLibm();
runX87Extended();
runMemoryPageCache();
runArm32Trace();
runClockAccounting();

console.log('native-arch: ok');
