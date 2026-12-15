/**
 * 原生解释器多架构回归：x86_64 / x86(32 位) / arm64。
 *
 * 用例里的机器码是**真实编译产物**（gcc / clang），期望值由 qemu-user-static 在真机
 * 语义下跑出，测试本身不需要编译器或模拟器，直接把机器码塞进解释器比对返回值。
 *
 * 覆盖点：
 *   - x86_64：SysV 参数寄存器、imul、双精度 SHLD（0f a4）、shr、xor、64 位返回；
 *   - x86：cdecl 栈传参、x87 浮点栈（fild / fadd / fistp）、32 位 ABI 的 EDX:EAX 返回；
 *   - arm64：AAPCS64 参数寄存器、Advanced SIMD（movi/dup/ldr/add/mla/addv/uzp1/zip1/
 *     trn1/smax/umin/ins/umov）、SIMD&FP 标量寄存器视图（V(n) 低位 + 写标量清零高位）。
 */
import assert from 'node:assert/strict';
import { NativeRuntime } from '../src/native/runtime.js';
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

runX86_64();
runX86();
runArm64();

console.log('native-arch: ok');
