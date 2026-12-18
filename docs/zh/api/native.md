# 原生运行器

`src/native/` 提供多架构 ELF / `.so` 解释器，用来执行 Dalvik 侧通过 JNI 调用的原生代码。Node 引擎、命令行工具与浏览器模拟器门面（`createSimulator`）都会用到它。含 `lib/` 的 APK 现在也能交给门面：原生库字节直接从 APK zip 读取，由 JavaScript 解释执行，不需要任何原生宿主。

## 支持的架构

| ABI / ELF machine | 解释器 | 说明 |
| --- | --- | --- |
| `armeabi-v7a`（ARM，EABI5） | `src/native/arm.js` | ARM + Thumb/Thumb-2；softfp ABI（`double` / `long long` 返回值占 `r1:r0`） |
| `arm64-v8a`（AArch64） | `src/native/arm64.js` | 标量整数 / 浮点与部分 Advanced SIMD |
| `x86`（i386） | `src/native/x86.js` | cdecl、x87 浮点栈、64 位返回在 `EDX:EAX`。x87 栈用 JS double 承载：读写 80 位操作数（`fldt` / `fstpt`）语义正确，但累加只有 53 位尾数。 |
| `x86_64` | `src/native/x86.js` | SysV 调用约定 |

## 模块分工

| 文件 | 职责 |
| --- | --- |
| `src/native/elf.js` | ELF32/ELF64 头、程序头、动态段、`.dynsym` / `.dynstr`、REL/RELA 重定位与 `.init_array` |
| `src/native/memory.js` | 平坦地址空间、按类型读写与各 ABI 栈帧 |
| `src/native/arm.js` / `arm64.js` / `x86.js` | 按 `e_machine` 注册的指令解释器 |
| `src/native/jni.js` | JNI 环境、`RegisterNatives`、native 方法解析与类型转换 |
| `src/native/libc.js` | 常见 `.so` 需要的最小 libc / `android_log` / POSIX 桩 |
| `src/native/process.js` | 原生代码的协作式线程调度、定时器与超时 |
| `src/native/runtime.js` | `NativeRuntime` 门面：库查找与加载、`callFunction` / `callNative`、JNI 胶水与 `installGlesSymbols()` |

## 加载与调用

`JavaVM.getNativeRuntime()` 返回懒创建的 `NativeRuntime`（`ensureNativeRuntime(vm)`）。`System.loadLibrary` / `System.load` / `Runtime.loadLibrary` 都会转给它，因此普通 APK 调用会从 APK 的 `lib/<abi>/` 中找到对应 `.so`。找不到时会抛 `UnsatisfiedLinkError`。

```js
import { loadApkFiles, EmulatorEngine } from './src/framework/engine.js';

const engine = new EmulatorEngine({ width: 720, height: 1520, density: 2 });
engine.attachCanvas(canvas);
await engine.start(await loadApkFiles(zip));
const runtime = engine.vm.getNativeRuntime(); // NativeRuntime
```

库加载后会自动调用 `JNI_OnLoad`，`RegisterNatives` 会把 DEX 里的 `native` 方法绑定到导出符号。

## Node 沙箱里的 GLES

原生库导入 OpenGL ES 1.x 符号（`glDrawArrays`、`glDrawElements`、`glClear`、`glViewport` 等）时，`installGlesSymbols()` 会把调用接到软件光栅器（`src/native/gles.js`），不再只是空桩：

- 渲染器自带矩阵栈、颜色/深度缓冲、纹理、光照与雾，把三角形、线段、点真正填进 RGBA 帧缓冲。
- `glDrawTexiOES` 直接铺当前纹理矩形，`glReadPixels` 可回读帧缓冲。
- 虚拟耗时口径不变：清屏按视口像素计费，绘制按 draw call 与顶点数计费，`beginGpuFrame()` 仍模拟 60fps 垂直同步。
- `present()` / `eglSwapBuffers` 通过 `gles.presentTo(canvas)` 把帧缓冲写到画布；Node 下画布来自 `glCanvasFactory` 选项（node-canvas），GLSurfaceView 会把它合成到视图画布。

```bash
# 原生 3D 场景直接出图到 image-debug/
npm run render:gles -- apks/ranfen.apk lib/armeabi-v7a/libScore.so --out=ranfen-stars \
  --call=G3dInit --call=_Z9StarsIniti:1 --call=G3dResize:720,1520 \
  --call=_Z11StarsRenderi:1 --call=_Z11DrawGLScenev
```

浏览器端继续走 `document.createElement('canvas')` 与 `opengl.js` 宿主层的真实 WebGL；Node 光栅器由 `tests/gles-software.mjs` 覆盖。


## 原生回归测试

`tests/native-arch.mjs` 内嵌真实编译器（clang / gcc）生成的机器码夹具，期望值取自 qemu-user-static，测试本身不依赖编译器或模拟器。运行：

```bash
npm run test:native-arch
```

ARM32 夹具覆盖 softfp 的返回值宽度规则（`double`、`long long`、`int`）与 ARM 模式 `movw` / `movt`。

`tests/native-arm32.mjs` 把同一份 C 夹具分别按 Thumb 与 ARM 编码编译，逐个子函数对拍真实机器码的执行结果（真值同样来自模拟器）：数据运算（移位、`clz`、`rev`、`sdiv`/`udiv`、半字乘法 `smlabb`/`smla?`）、访存（`ldr/str` 偏移、`ldrh/strh`、`ldrd/strd`、`ldm/stm`、`uxtab`/`sxtah`）、`it` 块与条件跳转，以及 AAPCS 的参数落位（第 5 个及之后的整型/64 位参数进栈并按 8 字节对齐）与 softfp 的 `r1:r0` 返回值。运行：

```bash
npm run test:native-arm32
```

`tests/native-arm64-simd.mjs` 覆盖真实 APK 会用到的 AArch64 Advanced SIMD 指令：`CMEQ` / `CMGT` / `CMHI`、`SABD` / `SABA`、`TBL` / `TBX`、`SDOT`、`SADALP`。每个夹具读两块 16 字节输入、写一块 16 字节结果，期望值由 unicorn 执行同一段机器码得到（`SDOT` 因为 unicorn 的 CPU 模型不支持点积，按 ISA 定义手算）。同一份夹具还锁住了 `sub sp, sp, #imm` / `add xN, sp, #imm` 的 `SP`/`XZR` 编码：A64 里编码 31 是 SP 而不是 XZR，早先按 XZR 处理导致栈帧根本不调整。运行：

```bash
npm run test:native-arm64-simd
```

`tests/native-x86-sse.mjs` 覆盖编译器常用的 SSE/SSE2 打包整数指令：`paddd`/`psubd`、`pcmpeqd`、`punpcklbw`/`punpckhdq`、`pshufd`、立即数与寄存器移位、`pmaxsw`/`pminsw`、`pmaddwd`/`pmullw`、`cvtdq2ps`/`cvttps2dq`、`movd`/`movdqu`、`shufps`、`movmskps`/`pmovmskb`、`packsswb`/`packuswb`、饱和 `psubusb`、`pxor` 与 `psrldq`。夹具是 clang 生成的 i386 机器码（`-march=pentium4`），真值来自 unicorn。运行：

```bash
npm run test:native-x86-sse
```

同一个文件还覆盖 `andps`/`andnps`/`orps`/`xorps` 与三字节 `0F 38` / `0F 3A` 编码（`pshufb`、`phaddw/d`、`pmaddubsw`、`pabsb`、`pmulld`、`pblendw`、`palignr`）。`tests/native-arch.mjs` 里还有一段 C 编译出来的 x87 夹具（`ext_to_double`、`acc_ext`、`acc_dbl`）钉住 `fldt` / `fstpt` 语义：能被 double 精确表示的值与 unicorn 逐字节一致；1e6 次 `long double` 累加与真机相差约 1.3e-11，因为 x87 栈是用 double 承载的。

## AVX（VEX 编码）

`src/native/x86.js` 还解析 VEX 前缀（两字节 `C5`、三字节 `C4`），实现了编译器在 256 位代码里常用的子集：`vmovups`/`vmovdqu`/`vmovss`/`vmovsd`、`vaddps`/`vsubps`/`vmulps`/`vdivps`/`vminps`/`vmaxps`/`vsqrtps`（ps/pd/ss/sd）、`vandps`/`vandnps`/`vorps`/`vxorps`、`vpaddd`/`vpsubd`/`vpaddq`、`vpcmpeqb/w/d`、`vcmpps` + `vblendvps`/`vblendvpd`/`vpblendvb`、`vpermilps`、`vpermps`/`vpermd`/`vperm2f128`、`vpshufd`、`vpbroadcastb/w/d/q`/`vbroadcastss`/`vbroadcastsd`/`vbroadcastf128`、`vinsertf128`/`vextractf128`、`vpmaddwd`、`vcvtdq2ps`/`vcvtps2dq`/`vcvttps2dq`、`vpsllvd`/`vpsrlvd`/`vpsravd` 与 `vzeroupper`/`vzeroall`。

注意 `vpsllvd`/`vpsrlvd`/`vpsravd` 与标量移位不同：**移位数 ≥ 32 时结果是 0**（算术右移为符号填充），不能按标量那样只取低 5 位。


有两个容易写错的点，`tests/native-x86-avx.mjs` 都钉住了：

- 两字节 VEX **没有 W 位**（第二个字节的 bit7 是 `R`）；把它当 W 读会让 `vaddps` 变成 `vaddpd`，结果全是垃圾。
- VEX.128 指令会把目标寄存器的高 128 位**清零**，而老 SSE 指令保持原值。解释器把高半单独存在 `ymmHi` 里，两种语义互不干扰。

```bash
npm run test:native-x86-avx
```

夹具是 clang（`-mavx2`）生成的 i386 机器码，真值来自把同一份 C 在宿主上原生编译执行（AVX 的元素语义与 32/64 位模式无关）；unicorn 2.1.4 的 i386 不支持 AVX，没法直接对拍。


## 相关工具

- `npm run render -- <apk>` / `node tools/render-apk.mjs <apk>` — 用 Node 引擎把 APK 渲染成 PNG。
- `node tools/apk-smoke.mjs <apk> --out=<name> --settle=3000` — 点击冒烟测试。
- `node tools/capture-screenshots.mjs` — 依据 `screenshots/apps.json` 重新生成 README「已测试应用」截图。
- `npm run check:duplicates` — 防止宿主框架重复注册 native 类。
