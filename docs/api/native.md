# Native runtime

`src/native/` contains a multi-architecture ELF / `.so` interpreter that runs native code
called through JNI from the Dalvik side. It is used by the Node engine, the CLI tools and the
browser simulator facade (`createSimulator`): APKs that ship `lib/` libraries are accepted and
the library bytes are read from the APK zip and interpreted in JavaScript.

## Supported targets

| ABI / ELF machine | Interpreter | Notes |
| --- | --- | --- |
| `armeabi-v7a` (ARM, EABI5) | `src/native/arm.js` | ARM + Thumb/Thumb-2; softfp ABI (`double` / `long long` returns in `r1:r0`). |
| `arm64-v8a` (AArch64) | `src/native/arm64.js` | Scalar integer / FP and a subset of Advanced SIMD. |
| `x86` (i386) | `src/native/x86.js` | cdecl, x87 FPU stack, 64-bit return in `EDX:EAX`. The x87 stack is carried as JS doubles: 80-bit operands are decoded/encoded correctly (`fldt` / `fstpt`), but accumulation keeps a 53-bit mantissa. |
| `x86_64` | `src/native/x86.js` | SysV calling convention. |

## How it fits together

| File | Role |
| --- | --- |
| `src/native/elf.js` | ELF32/ELF64 headers, program headers, dynamic section, `.dynsym` / `.dynstr`, REL/RELA relocations and `.init_array`. |
| `src/native/memory.js` | Flat address space, typed reads/writes and stack frames per ABI. |
| `src/native/arm.js` / `arm64.js` / `x86.js` | Instruction interpreters registered per `e_machine`. |
| `src/native/jni.js` | JNI environment, `RegisterNatives`, native method resolution, type conversions. |
| `src/native/libc.js` | Minimal libc / `android_log` / POSIX shims used by common `.so` files. |
| `src/native/process.js` | Cooperative thread scheduling, timers and timeouts for native code. |
| `src/native/runtime.js` | `NativeRuntime` facade: library search & loading, `callFunction` / `callNative`, JNI glue and `installGlesSymbols()`. |

## Loading and calling

`JavaVM.getNativeRuntime()` returns a lazily created `NativeRuntime` (`ensureNativeRuntime(vm)`).
`System.loadLibrary` / `System.load` / `Runtime.loadLibrary` are routed to it, so a normal APK
call loads the matching `.so` from the APK's `lib/<abi>/` directory. Libraries are resolved by
name; missing ones raise `UnsatisfiedLinkError`.

```js
import { loadApkFiles, EmulatorEngine } from './src/framework/engine.js';

const engine = new EmulatorEngine({ width: 720, height: 1520, density: 2 });
engine.attachCanvas(canvas);
await engine.start(await loadApkFiles(zip));
const runtime = engine.vm.getNativeRuntime(); // NativeRuntime
```

Native `JNI_OnLoad` is invoked automatically when a library is loaded, and `RegisterNatives`
binds `native` DEX methods to exported symbols.

## GLES in the Node sandbox

When a native library imports OpenGL ES 1.x symbols (`glDrawArrays`, `glDrawElements`,
`glClear`, `glViewport`, …), `installGlesSymbols()` routes them to a software rasterizer
(`src/native/gles.js`) instead of a no-op:

- The renderer keeps its own matrices, matrix stacks, color/depth buffers, textures, lights
  and fog, and fills triangles, lines and points into an RGBA framebuffer.
- `glDrawTexiOES` blits the bound texture rectangle, and `glReadPixels` reads the framebuffer back.
- Virtual time accounting is unchanged: clears are charged per viewport pixel and draws per
  call and vertex, and `beginGpuFrame()` still models 60 fps vertical sync.
- `present()` / `eglSwapBuffers` push the framebuffer to a canvas through
  `gles.presentTo(canvas)`; in Node the canvas comes from the `glCanvasFactory` option
  (`node-canvas`), while GLSurfaceView composes it into the view canvas.

```bash
# Render a native 3D scene straight to image-debug/
npm run render:gles -- apks/ranfen.apk lib/armeabi-v7a/libScore.so --out=ranfen-stars \
  --call=G3dInit --call=_Z9StarsIniti:1 --call=G3dResize:720,1520 \
  --call=_Z11StarsRenderi:1 --call=_Z11DrawGLScenev
```

The browser keeps using real WebGL through `document.createElement('canvas')` and the
`opengl.js` host layer; `tests/gles-software.mjs` covers the Node rasterizer.


## Native regression tests

`tests/native-arch.mjs` embeds machine-code fixtures produced by real compilers (clang / gcc)
with expected values captured from qemu-user-static, so the tests need neither toolchain nor
emulator. Run it with:

```bash
npm run test:native-arch
```

ARM32 fixtures cover the softfp return-width rules (`double`, `long long`, `int`) and ARM-mode
`movw` / `movt`.

`tests/native-arm32.mjs` compiles the same C fixture twice (Thumb and ARM encodings) and checks
each function against the values produced by emulating the real machine code: data processing
(shifts, `clz`, `rev`, `sdiv`/`udiv`, halfword multiplies), memory access (`ldr`/`str` offsets,
`ldrh`/`strh`, `ldrd`/`strd`, `ldm`/`stm`, `uxtab`/`sxtah`), `it` blocks and conditional
branches, plus AAPCS argument placement (5th and later integer / 64-bit arguments go on the
stack, 8-byte aligned) and softfp `r1:r0` returns:

```bash
npm run test:native-arm32
```

`tests/native-arm64-simd.mjs` covers the AArch64 Advanced SIMD instructions real APKs hit:
`CMEQ` / `CMGT` / `CMHI`, `SABD` / `SABA`, `TBL` / `TBX`, `SDOT`, and `SADALP`. Each fixture
reads two 16-byte inputs, writes one 16-byte result, and is checked against unicorn's execution
of the same machine code (`SDOT`'s expected value is derived from the ISA definition because
unicorn's CPU model has no dot-product support). The same fixture also pins the `SP` vs `XZR`
encoding of `sub sp, sp, #imm` / `add xN, sp, #imm`, which earlier read register 31 as XZR and
left every stack frame unadjusted:

```bash
npm run test:native-arm64-simd
```

`tests/native-x86-sse.mjs` covers the SSE/SSE2 subset compilers emit for packed integer work:
`paddd`/`psubd`, `pcmpeqd`, `punpcklbw`/`punpckhdq`, `pshufd`, immediate and register shifts,
`pmaxsw`/`pminsw`, `pmaddwd`/`pmullw`, `cvtdq2ps`/`cvttps2dq`, `movd`/`movdqu`, `shufps`,
`movmskps`/`pmovmskb`, `packsswb`/`packuswb`, saturating `psubusb`, `pxor`, and `psrldq`.
Fixtures are i386 machine code from clang (`-march=pentium4`) checked against unicorn:

```bash
npm run test:native-x86-sse
```

The same file also covers `andps`/`andnps`/`orps`/`xorps` and the three-byte `0F 38` / `0F 3A`
opcodes (`pshufb`, `phaddw/d`, `pmaddubsw`, `pabsb`, `pmulld`, `pblendw`, `palignr`).
`tests/native-arch.mjs` embeds an x87 fixture (`ext_to_double`, `acc_ext`, `acc_dbl`) compiled
from C that pins `fldt` / `fstpt` semantics: exact values round-trip byte-for-byte against
unicorn, and a 1e6-step `long double` accumulation differs from real hardware by ~1.3e-11
because the x87 stack is carried as doubles.

## AVX (VEX encoding)

`src/native/x86.js` also decodes VEX prefixes (2-byte `C5`, 3-byte `C4`) and implements the
subset compilers emit for 256-bit code: `vmovups`/`vmovdqu`/`vmovss`/`vmovsd`,
`vaddps`/`vsubps`/`vmulps`/`vdivps`/`vminps`/`vmaxps`/`vsqrtps` (ps/pd/ss/sd), `vandps`/
`vandnps`/`vorps`/`vxorps`, `vpaddd`/`vpsubd`/`vpaddq`, `vpcmpeqb/w/d`, `vcmpps` + `vblendvps`/
`vblendvpd`/`vpblendvb`, `vpermilps`, `vpermps`/`vpermd`/`vperm2f128`, `vpshufd`,
`vpbroadcastb/w/d/q`/`vbroadcastss`/`vbroadcastsd`/`vbroadcastf128`,
`vinsertf128`/`vextractf128`, `vpmaddwd`, `vcvtdq2ps`/`vcvtps2dq`/`vcvttps2dq`,
`vpsllvd`/`vpsrlvd`/`vpsravd` and `vzeroupper`/`vzeroall`.

Note that `vpsllvd`/`vpsrlvd`/`vpsravd` differ from scalar shifts: a count of 32 or more
**zeroes** the element (sign fill for the arithmetic variant) instead of using only the low
5 bits.

Two details are easy to get wrong and are pinned by `tests/native-x86-avx.mjs`:

- The 2-byte VEX form has **no W bit** (bit 7 of the second byte is `R`); reading it as W turns
  `vaddps` into `vaddpd` and yields garbage.
- A VEX.128 instruction **zeroes the upper 128 bits** of its destination register, while legacy
  SSE preserves them. The interpreter stores the upper halves separately (`ymmHi`), so both
  behaviours coexist.

```bash
npm run test:native-x86-avx
```

Fixtures are i386 machine code from clang (`-mavx2`) with expected values produced by building
and running the same C source natively on the host (AVX element semantics do not depend on the
mode); unicorn 2.1.4 has no AVX support on i386, so it cannot be used as the reference here.

## Related tools

- `npm run render -- <apk>` / `node tools/render-apk.mjs <apk>` — render an APK to PNG with the
  Node engine (the editor-style canvas used by tests).
- `node tools/apk-smoke.mjs <apk> --out=<name> --settle=3000` — click-through smoke test.
- `node tools/capture-screenshots.mjs` — regenerate the README "Tested apps" screenshots from
  `screenshots/apps.json`.
- `npm run check:duplicates` — guard against duplicate native class registrations in the host
  framework.
