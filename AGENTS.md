# AGENTS.md

给在本仓库工作的 AI Agent 的交接文档。**只读本文件 + README 即可接手**；历史轮次细节用 `git log` 查，不要恢复旧版的逐轮流水账。

## 仓库与分支

- 仓库：`https://github.com/caofangkuai/apk.js.git`（本地 `/workspace/apk.js`）
- 分支：**只用 `main`**，直接提交并 `git push origin main`。远端另有 `gh-pages`（CI 自动发布，不要手改）。
- 不要新建长期分支；如工具自动切出分支，先合并回 `main` 再删掉远端分支。
- 认证：GitHub 不接受 `用户名:token`，用 `x-access-token:<token>` 或 `~/.git-credentials`。
- 提交语言：中文 commit message，一条一个主题。

## 项目定位与硬约束

apk.js 在浏览器里用纯 JavaScript 运行 Android APK：解析 DEX/AXML/ARSC，解释执行 Dalvik 字节码，Canvas 版 Android Framework 负责渲染。

- 解压、解析、执行、渲染都在浏览器内完成，**不引入后端**。
- 浏览器产物不能依赖 `Buffer` / `process`；调试开关用 `debugFlag(name)`（`src/runtime/debug.js`），新开关同时加到 `webpack.config.js` 的 `debugFlags`。Node 专有能力先判断 `typeof process !== 'undefined' && process.versions?.node`，并给浏览器回退。
- **不要为具体应用写特判分支**；缺宿主方法就补通用实现。`src/` 里不允许出现 `androidx` / `com.google`（`npm run check:refs` 会查）。
- 未知指令/编码不要凭记忆猜：编译真实机器码 + qemu 对拍（见 `tests/native-arch.mjs`）。
- 改源码后补 `tests/` 真实状态断言，禁止空 stub；不要用调试脚本替代回归测试。

## 目录

| 路径 | 内容 |
| --- | --- |
| `src/entries/apk.js` | 核心引擎入口（dex/axml/arsc、VM、解释器、Xposed 数据层） |
| `src/entries/android-framework.js` | 模拟器入口：Android 宿主类 + `createSimulator` / `ApkSimulator` |
| `src/dex/`、`src/res/`、`src/core/` | DEX 解析、AXML/ARSC 解析、APK 装载 |
| `src/runtime/` | VM、解释器、类注册表、值模型、Xposed |
| `src/framework/` | Canvas 版 Android Framework 子集（`java-core.js`、`registry.js` 是大文件） |
| `src/native/` | 多架构 ELF/.so 运行器与 JNI（arm/arm64/x86/x86_64） |
| `apks/` | 入库的真实测试 APK（devinfo、ranfen、fossify-*） |
| `screenshots/apps.json` + `tools/capture-screenshots.mjs` | README「Tested apps」截图配置与抓图脚本 |
| `tests/` | 回归测试；`tests/debug/` 是历史调试脚本，不属于测试套件 |
| `tools/` | 构建、抓图、冒烟、渲染、诊断脚本 |
| `docs/` + `docs/zh/` | VitePress 中英双语文档 |
| `dist/`、`site/` | 构建产物，`.gitignore` 忽略，由 CI 生成，不要提交 |

## 常用命令

```bash
npm run build                 # 打包 dist/
npm run test:all              # 全量回归（含 docs 覆盖面、重复注册、API、native-arch 等）
npm run test:native-arch      # 多架构解释器夹具回归
npm run test:native-arm32     # ARM32 Thumb/ARM 双编码系统化回归
npm run test:native-arm64-simd # AArch64 Advanced SIMD（CMEQ/SABD/SABA/TBL/TBX/SDOT/SADALP）
npm run test:native-x86-sse   # x86 SSE/SSE2 打包整数（paddd/pcmpeqd/pshufd/pack* 等）
npm run test:native-x86-avx   # x86 AVX（VEX 编码：ymm 搬运/三操作数算术/广播）
npm run test:text-measure     # 文本测量缓存（Canvas measureText 不得重复调用）
npm run check:playground      # playground.html DOM id 与内联脚本语法
npm run site                  # 构建完整站点（会检查文档死链/资源路径）
node tools/capture-screenshots.mjs                 # 重抓全部截图并回写两份 README
xvfb-run -a node tools/capture-screenshots.mjs     # 装了 headless-gl 时走真实 WebGL 出图
node tools/capture-screenshots.mjs --app=hello-dex # 只抓单个应用，--no-readme 不回写表格
node tools/apk-smoke.mjs apks/devinfo.apk --out=devinfo-smoke --settle=3000
npm run smoke:gate            # 冒烟 + 视觉回归（对比 screenshots/smoke/devinfo 基线）
npm run shots:check           # 截图视觉回归（对比 screenshots/apps 里仓库自带截图）
npm run render -- apks/ranfen.apk demo        # 输出到 image-debug/
npm run profile:apk -- apks/ranfen.apk 20     # 方法热点剖析
node tools/bench-native.mjs                   # 原生解释器吞吐（3D 页，ns/指令，可复现）
```

## 每轮硬流程

1. 确认在 `main` 分支。
2. 改源码 + 补测试断言。
3. `npm run docs:coverage`（覆盖率表）。
4. `npm run test:all`。
5. `npm run build`。
6. `npm run site`。
7. 相关冒烟：`npm run smoke:gate`（= devinfo 全页面冒烟 + 与 `screenshots/smoke/devinfo` 基线逐像素对比）与 `npm run shots:check`（= 重抓 README 全部截图并与 `screenshots/apps/` 里已入库的图逐像素对比，不改文件）。
8. 改了原生解释器热路径（`src/native/arm.js`、`memory.js` 等）时，另外交替跑 ≥3 次 `node tools/bench-native.mjs`，把 ns/指令写进提交说明与「当前状态」。
9. 更新本文件「当前状态」。
10. `git add -A && git commit && git push origin main`。

## 当前状态（截至 2026-12-20）

- **测试用 APK 已入库**：`apks/devinfo.apk`（Device Info HW 5.4.1）、`apks/ranfen.apk`（360 跑分王）、`apks/fossify-notes.apk`（1.7.0）、`apks/fossify-calculator.apk`（1.4.0）、`apks/fossify-clock.apk`（1.6.0）；另有 `samples/hello-dex.apk`。优先用 `apks/`，不要依赖 `/tmp`。
- **入口迁移**：根目录 `apk.js` / `android-framework.js` 已移到 `src/entries/`，`webpack.config.js`、`tests/api.mjs`、`tests/hooks.mjs` 已同步；云端根目录不再有这两个文件。
- **playground.html**：已改为极简纯色风格（无渐变/极光/网格/毛玻璃），桌面两栏、手机单栏，画布在手机上限制为 `60vh` 高度，无重叠。保留全部元素 id 与交互，`npm run check:playground` 通过。**画布自适应**：模拟器（`SurfaceScreen.resize()` 与 `ApkSimulator.setDevice()`）会把 canvas 的显示尺寸写成内联 `style.width/height = <设备宽度>px`，手机上容器更窄时会被 `.screen-wrap` 的 `overflow:hidden` 裁掉右边（截图现象：界面只显示左半边）；`#screen` 的 CSS 因此用 `width: 100% !important; height: auto !important` 覆盖内联尺寸，高度按 canvas 自身宽高比自适应（别再写死 `aspect-ratio: 360 / 640`，切换 393×852/412×915 设备分辨率时比例要跟着变）。
- **Tested apps 截图**：README 顶部两张旧图已删；表格位于 `<!-- tested-apps:start -->` / `<!-- tested-apps:end -->` 之间，由 `tools/capture-screenshots.mjs` 按 `screenshots/apps.json` 抓取并自动回写中英文 README。表格按「应用 × 截图列」横向排列，每列一张 360×760 截图（width=160），不再纵向堆叠。新增页面/应用改 `apps.json`（支持 `click`、`input`、`wait` 步骤，`activity` 可直接启动某个 Activity 并在 `settle` 后截图，`extras` 透传 Intent extra，`frames` 表示再等多少帧「完整场景」才截图）后重跑脚本；`--no-capture` 只按现有图片回写表格。当前共 26 张：hello-dex 3、devinfo 8（常规/芯片/电池/内存/网络/左侧抽屉/设置/关于）、Fossify Notes 3（新建对话框 + 命名后的编辑器 + 搜索）、Fossify Calculator 5（初始/7+8=15/单位换算/温度换算/历史记录）、Fossify Clock 4（时钟/闹钟/秒表/定时器）、360 跑分王 3（首页/2D/3D）。
  - **对话框不在视图树里**：本框架的 Dialog 是 `screen` 的覆盖层，`decorView` 走不到。`dialogShow()` 的 overlay 现在暴露 `getButtons()/getItems()/getContentView()`，截图脚本先搜覆盖层（`getContentView()`）再搜 Activity，拿不到视图时按 `getButtons()/getItems()` 的矩形派发 `dispatchTouch`。自定义布局对话框（Fossify Notes 的「新建笔记」）按钮在 `contentView` 里，要用 `getContentView()` 这棵子树找。
  - 页面可以加 `"fresh": true` 表示开独立会话重头走：模态流程（先开对话框再进新页面）会在同一会话里残留上一个页面的对话框，导致截图里叠着旧弹窗（Fossify Notes 新建笔记必须先填标题再点确定，且要独立会话）。Fossify Notes 的搜索页在 settle=6000 时异步 adapter 已初始化，可新建独立会话点击“搜索”截图；编辑器页顶部标签动画有约 1.2% 抖动，单页设了 `threshold: 0.02`。
  - 按墙上时间渲染的页面用 app 级 `"freezeTime": "<ISO 时间>"`（见下面的视觉回归门禁）。
  - **ViewPager 类页面**：Scroller 在冻结时钟下会按 16ms 虚拟帧推进后，Fossify Clock 底部标签页（时钟/闹钟/秒表/定时器）已可通过点击正常切换并纳入截图；若后续遇到其他动画依赖 `performance.now` 的实现，仍需先确认虚拟帧推进是否覆盖。
  - 360 跑分王的 2D/3D 列都是 `ui.OpenGLTest`（2D 用 `is_2d=1`）：2D 页原生端有真实场景几何（约 3.4k 三角形），3D 页会加载 `res/raw` 里的 MS3D 模型与 BMP 贴图，出真实 3D 场景（草地/天空球/十只恐龙 + 雾）。3D 页的动画是**按帧推进**（相机每帧转一点、恐龙每帧往前走），软件光栅器一帧约 1.5s，所以 `3d` 页用 `"frames": 30`（完整场景帧，加载帧不算）让截图落在恐龙成群跑到镜头前的时刻，而不是首帧的空场景。这类评测页会自己起定时器并在几秒后回主界面，脚本为每页开独立会话，并等应用初始化（原生库加载）完成后再启动，否则会被首页延迟的 `onCreate` 顶掉。评测页依赖应用启动线程先把 `res/raw` 拷到内部目录并 `set_path`，抓图脚本在原生库加载后还要多等 2.5s 再启动评测页（起得太早原生场景只画天空和地面，永远不出恐龙）。
- **宿主补齐（由 Fossify Notes / Clock 冒烟日志驱动）**：
  - `Landroid/text/SpannedString;` 以前没注册，应用 `(Spanned) text` 再调 `getSpans` 会落到「未绑定方法，返回默认值」拿 null。现在注册了不可变 `SpannedString`（构造时拷文本与 span，`getSpans` 按区间过滤、`getSpanStart/End/Flags`、`nextSpanTransition`、`subSequence` 返回相对区间的子串、静态 `valueOf`）。
  - `SpannableString.getSpans` 原来把 spans 数组当成 `newArray` 的 length 参数（数组长度错），也不按区间过滤；现在按 AOSP 语义「与 [start,end) 有交集 + 起点升序/终点降序」。
  - 我们的资源文本/`getText()` 用 JS 字符串承载（真机上是 SpannedString），所以应用强转 Spanned 后调用落到 `Ljava/lang/String;`。给 String 补了五个 span 查询方法，返回空数组 / -1 / 0（「没有 span 的文本」的正确结果）。
  - 注册 `Landroid/appwidget/AppWidgetManager;`：`getInstance` 返回单例，`getAppWidgetIds` 空数组、`getInstalledProviders` 空列表、`updateAppWidget*` 空操作（模拟器没有桌面宿主）。回归在 `tests/system-service-typing.mjs`。
  - **`EditText.getText()` 现在返回绑定视图的可变 Editable**：以前返回 JS 字符串，应用调 `clear()/append()` 会记未绑定方法。现在返回缓存的 `SpannableStringBuilder`（缓存挂在 `view.$editableObject`），peer 上挂了两个钩子：`$refresh` 在读操作前从视图刷文本（键盘输入后 `length()/toString()` 能拿到最新内容），`$sync` 在 `append/insert/replace/delete/clear` 后回写视图 `setText` 并夹紧选区、重绘。`tests/framework-state.mjs` 断言同一个对象、回写、以及视图侧改动后读刷新。
  - **Markor（v2026.10.0，`/tmp` 下载验证，未入库）**：直接 `new ThreadPoolExecutor(core, max, keepAlive, unit, queue)` 走 5 参构造，之前只注册了 6/7 参版本 → 未绑定，文件浏览器不加载。补齐 5 参构造，并把 peer 的 `vm` 传入（`execute` 失败时要用 `self.vm.uncaughtThreadError`）；`tests/framework-state.mjs` 用 5 参构造 + execute/shutdown 断言锁住。补完后冒烟不再出现 `DataSetObservable.notifyChanged()`。另外 `check-cast` 到 `Integer` 等数值包装类会抛 ClassCastException（模拟器里 int/float/double/char 都是 JS number，没有独立装箱对象），现在 `I` 可转所有数值包装类、`J` 可转 Long，`tests/jdk-core.mjs` 有断言。补完后 MainActivity 仍打印「默认 onCreate（未覆写）」、decor 树为空：它的主界面是 ViewPager2 + FragmentStateAdapter，下一步要查这条链路。
- **Thread.sleep 工作线程修复**：`Thread.start()` 的工作线程在 `performThreadSleep` 中使用 `workerSleepBudget`（常量 `WORKER_SLEEP_BURST = 16`）：一轮任务内前 16 次连续 sleep 直接虚拟推进时钟返回，超过预算才抛 `$apkjsThreadYield` 退栈重排队。这样顺序依赖多次 sleep 的线程（如 Fossify Notes）不会卡死在第一次 sleep 被反复重跑，死循环 sleep 的动画线程仍会让出事件循环。回归在 `tests/jdk-core.mjs` 末尾。
- **多架构原生运行器**：`src/native/` 支持 ELF32/64 加载与 `armeabi-v7a` / `arm64-v8a` / `x86` / `x86_64` 指令解释、JNI、`RegisterNatives`、`JNI_OnLoad`。360 跑分王 8/8 终态、总分 121045（8 项之和）。ARM32 softfp 的 `double` 返回值占 `r1:r0`、ARM 模式 `movw/movt` 已修复并有夹具回归；VFP `VNMLS` 的真实语义是 `Vd = Vn*Vm - Vd`（`VNMLA` 是 `-(Vd + Vn*Vm)`），两条都在 `tests/native-arch.mjs` 用真实编译夹具覆盖（期望值用 qemu/unicorn cortex-a15 对拍得到：`vnmls d0<3>,d1<5>,d2<7> = 32`、`vnmla = -38`）。
- **GLES 现状**：Node 下 `installGlesSymbols()` 已接到软件光栅器 `src/native/gles.js`：矩阵栈、颜色/深度缓冲、三角形/线段/点填充、简单光照/雾、纹理（含 RGB565/4444）、`glDrawTexiOES`、`glReadPixels` 与 `presentTo(canvas)`；原生 EGL 符号只提供尺寸/上屏。`npm run render:gles` 可直接给原生 3D 场景出图（360 跑分王星空场景：12792 三角形 / 2993904 像素，紫蓝背景 + 白色星点）。浏览器端 `opengl.js` 仍走真实 WebGL。
- **单精度 libm 的位模式（3D 页没有恐龙/天空的根因）**：`src/native/libc.js` 的 `mathUnaryF32` 把 float 参数寄存器的**原始位模式**直接交给了 `Math.sin`（1.0f 变成整数 1065353216），于是 `sinf/cosf/sqrtf/asinf/acosf` 全部返回垃圾值/NaN（`acosf(0.5)` → `0x7fe00000`）。跑分王 3D 页的天空球用 `asinf` 算纹理 v 坐标，整张贴图坐标变成 NaN、天空球采样不出颜色；恐龙动画也用三角函数，位置整个跑飞。现在按 IEEE754 解出参数再计算，回归在 `tests/native-arch.mjs`（ARM32 softfp 直接调 `sqrtf/sinf/cosf/asinf/acosf/expf`）。修复后 3D 页默认渲染就是「草地 + 天空球 + 十只恐龙成群跑向镜头」。
- **恐龙模型被拉成针状（VFP VNMLS 语义错）**：跑分王的骨骼动画走 `ModelMS3D::setupJoints`/`prepareFrame` → `Matrix::setRotationRadians`（欧拉角拼 3x3 旋转）→ `Matrix::postMultiply` 逐级相乘 → `Vector::transform` 批量变换顶点。`setRotationRadians` 用 `vnmls.f64` 算 `sx*sy*cz - cx*sz` 这类元素；解释器把 `VNMLS` 当成 `Vd - Vn*Vm`（实际是 `Vn*Vm - Vd`），两个非对角元素整体变号，骨骼矩阵列长 0.3~1.5、点积非 0，等于给每根骨头加了各向异性缩放，恐龙就被拉成长针。用 unicorn（cortex-a15，需先写 CPACR + FPEXC）对拍 `setRotationRadians(30,45,60)` 得到正交矩阵后确认并修正。复查方式：脚本 hook `pc=0x1000fa50`（`Vector::transform` 入口）读 r1 的 16 个 float，列长应全为 1.00、点积全为 0；顶点 bbox 应与模型一致（x −7.3..6.9、y −0.2..14.6、z −16.1..6.1）。
- **近平面裁剪顺序**：`clipTriangle()` 改为**先按近平面 `z + w` 裁**，再裁 `w > 0`、左右上下和远平面。按 `w - 1e-6` 先裁会造出 `w = 1e-6` 的交点：屏幕坐标 ±1e9 像素、裁剪深度 ±1e6，虽然重心权重极小，仍会把可见片元的深度整体拉偏。`tests/gles-software.mjs` 新增「跨近平面的三角形深度不能被拉近」用例。
- **原生解释器访存路径（页表缓存 + 对象形状）**：稀疏内存总线原来只有一个「上页」缓存槽，而解释器每执行一条访存指令都要在取指页和数据页之间切一次，缓存次次失效、每步都退化成 `Map.get`。现在改成 64 槽直接映射缓存（页号低 6 位做下标、槽里存原始页号做比较；同槽换页只改槽，不影响 `pages` Map），取指页/栈页/堆页同时驻留。`vldr/vstr` 与 `vldm/vstm` 的双精度只用位模式，改成在内存与 `s[]` 之间按两个 32 位字直接拷贝，不再走 `readF64/writeF64` 的 DataView 浮点往返。另外 `ArmCpu`/`Arm64Cpu`/`X86Cpu` 构造时就写 `_virtualCounted = 0`，避免 `advanceClock()` 首次结算给对象补字段换隐藏类、把 `step()` 里的属性访问 IC 退化成多态。360 跑分王 3D 页（10s，扣掉宿主桩耗时）指令吞吐 22.0M/s → 27.0M/s（45.4ns/指令 → 37.0ns），帧数 22 → 28。回归：`tests/native-arch.mjs` 的「稀疏内存总线的页表缓存」（130 页超槽替换、同槽不串页、跨页读写）与「虚拟时钟的指令计数」。定量基准统一用 `node tools/bench-native.mjs`（见下一条）。
- **`run()` 内联取指分派**：`step()` 只有 `run()` 一个调用方，已并进 `run()` 的循环体：每条指令少一次函数调用，`returnAddress`/`trace` 提到循环外，逐条 trace 快照拆到 `pushTrace()`（只在 `trace` 非空时进入）。再叠加页表缓存与对象形状两项后，3D 页吞吐 22.0M/s → 29.3M/s（45.4 → 34.1ns/指令）。按「循环体插 N 个 `nop` 取斜率」测出的纯分派地板是 15.3ns/指令 → 13.2ns。回归：`tests/native-arch.mjs` 的「trace 开关下的取指分派」（打开 trace 结果不变、按 `traceLimit` 截断、记录 pc/指令字/寄存器快照）。`step()` 已删除，不要在外面找它。
- **软件光栅器热路径**：`fillTriangle()` 里顶点属性在屏幕空间都是 x 的线性函数，现在逐行用边函数解出 `w_i >= 0` 的 x 区间（不在包围盒里空转），再按常量步进累加 `z / 1/w / 颜色 / uv / 雾`，每像素只剩一次除法；贴图采样直接内联（`GL_NEAREST`/`GL_LINEAR` 各一套，参数在循环外取好）。改之前每像素要 3 次除法、并在 `this.sampleTexture()` 上反复 deopt（`--trace-deopt` 能看到 `Insufficient type feedback for generic named access`），全屏贴图+雾填充 165ms → 80ms。雾坐标保持固定管线的 `|z_eye|`：曾试图改成到视点的欧氏距离，结果跑分王的草地（横跨全屏的大四边形，四个顶点都在远处）雾因子整体归零，草地被雾色抹平、只剩天空色——**不要改回径向距离**，`tests/gles-software.mjs` 的「雾浓度按视空间深度」用例锁住了这个语义（同 `|z_eye|` 上横向偏移不改变浓度，EXP2 比 EXP 浓、LINEAR 按 start/end 线性）。注意 GL 现在只占 3D 页一帧的不到一成，再优化光栅器收益很小。
- **Node GL 上屏**：`createGlState` 优先用 `vm.glContextFactory` 拿真实 WebGL 上下文（浏览器天然有；Node 侧 `tools/headless-gl.mjs` 封装可选的 `gl` 包），拿不到才用 `vm.glCanvasFactory`（node-canvas）建画布并挂软件光栅器 `softwareGles`。GLSurfaceView 每帧把原生 GL 绑到这个上下文，`present()` 时把帧合成到视图画布：软件光栅器走 `presentTo`，headless-gl 走 `readPixels` 回读（只对工具打上 `__apkjsBlit` 标记的上下文生效，浏览器不会逐帧回读）。软件上下文与 `NativeRuntime` 共享同一块内存（原生库晚于 GL 上下文创建时在 `drawFrame` 补齐），否则原生顶点数组全部读成 0、只出背景色；除了内存，**上下文对象本身也只有一个**：原生 `ensureGles()` 复用 `vm._glState.softwareGles`，`createGlState` 复用 `vm.nativeRuntime.gles`，两边谁先初始化都不会在 `attachGles` 时丢掉原生的投影矩阵/纹理状态。原生 GL 目前仍只在软件光栅器上光栅化，`present()` 会把原生帧额外合成到同一张 GL 画布，因此 Java 侧走真实 WebGL 时 3D 场景也不会丢失。
- **原生与 Java 共用文件系统**：`NativeRuntime` 的 `fopen/open/stat` 现在走 `NATIVE_VFS`（`src/framework/java-core.js`），它就是 Java 侧 `VIRTUAL_FS` 的 Map 适配器；`EmulatorEngine` 把 `vm.virtualFileSystem` 注入运行时。应用用 `getResources().openRawResource()` 把 `res/raw` 落到 `/data/data/<pkg>/raw/` 后，原生库就能用绝对路径打开模型/贴图。顺手修了 `FileOutputStream`/`FileInputStream`/`RandomAccessFile`/`PrintWriter` 以 `File` 对象构造时读 `file.path`（实际在 `$peer.path`）导致路径为空、写盘丢失的问题，`PrintWriter(路径/File)` 也会像真机一样截断文件。
- **GLSurfaceView 生命周期对齐 AOSP**：视图没有真实尺寸（0×0）时不触发 `onSurfaceCreated`/`onSurfaceChanged`、也不出帧；拿到布局尺寸后才创建 EGL surface 并绘制，避免原生把 0 宽高算进投影（`glFrustumf` 收到 NaN，投影矩阵被永久污染）。
- **headless-gl 可选后端**：`npm i gl` 后（需要 X11/GL 开发库，无显示环境用 `xvfb-run -a`），Java 侧 GL10/GLES20 直接跑真实 WebGL，不再需要手写桥接；没装或拿不到上下文时自动回退软件光栅器，行为不变。回归在 `tests/opengl-headless.mjs`（假 GL 覆盖工厂/回读/不误触发，真实 `gl` 可选）。
- **布局/主题保真（360 跑分王 UI 修复）**：`FrameLayout` 子项水平重力改按 `gravity & 0x07` 判定，`right|center_vertical(0x15)` 不再被误判成居中（标题与「设置」不再重叠）；背景 drawable 的 padding（9-patch npTc、shape）按 AOSP 语义只在未显式设置的方向并入 View padding，卡片内容不再压到边框；弹出菜单按根布局 `layout_width` 定宽并在越界时左移，菜单项恢复单行。Node 工具通过 `globalThis.__APKJS_IMAGE_LOADER`（node-canvas `loadImage`）解码资源图，标题栏/底栏/图标等不再是灰块。`screenshots/apps/360-benchmark/home.png` 已按修复后重抓。
- **模拟器门面（浏览器入口）**：`createSimulator`/`loadFromZip` 不再拒绝含 `lib/` 的 APK——门面把 APK 字节交给 `NativeRuntime` 在 JS 里解释执行 `.so`，JNI 入口照旧走 `RegisterNatives`/`JNI_OnLoad`。`resolveElement` 现在也接受 node-canvas 画布（有 `getContext` 没有 `appendChild`），Node 侧可以用 `new ApkSimulator({ canvas })` 直接跑；`start()` 会把 `glContextFactory`/`glCanvasFactory` 透传给 `EmulatorEngine`。验证：`/tmp/facade-native.mjs` 用门面加载 `apks/ranfen.apk`，日志出现 `lib/armeabi-v7a/libScore.so @0x10000000 (imports=129, exports=551)`，首页正常渲染。
- **文档**：`docs/api/`（中英）已补全模拟器方法/事件/引擎层 API 与 `native.md` 原生运行器说明；`docs/guide/limitations` 已同步原生库现状。
- **ARM32 Thumb/ARM 双编码回归（`tests/native-arm32.mjs`）**：同一份 C 夹具用 clang 交叉编译成 Thumb 与 ARM 两份机器码，另有 16 条单指令夹具（`lsl/lsr/asr/ror`、`clz/rev/rev16/revsh/rbit`、`uxtab/sxtah/smulbb/smlabb`、`sdiv/udiv`），逐条对拍 unicorn（cortex-a15，需先写 CPACR=0x00f00000 / FPEXC=0x40000000）的真值。建这套回归时挖出并修掉的真实缺陷：Thumb 的 `REV/REV16/RBIT/REVSH/CLZ` 整组被当成「寄存器移位」执行（`0xfa9x/0xfabx` 与 `0xfa0x~0xfa7x` 只差 bit7，原来只按 `hw1&0xf != 15` 区分，`clz r5,r5` 直接把 r5 移成 0）；Thumb 的 `SXTAB/UXTAB/SXTAH` 只做扩展不加 `Rn`，且 `hw1` 低半字节不是 15 时会被误判成移位；Thumb 的 `SMLABB/SMULxy` 整组没实现（`op=1`）；ARM 模式没有 `SDIV/UDIV`（`sdiv` 掉进数据处理分支后把 pc 写坏，跳到 0 号地址死循环）、没有 `SMLAxy`、没有「扩展并相加」`UXTAB/SXTAH`。两个容易搞反的编码：Thumb 寄存器移位里 `hw1` 低半字节是**被移位的值**、`hw2` 低半字节是**移位量**（`lsl.w r0, r0, r1` → `0xfa00 0xf001`；曾按反的写法改，结果跑分王草地整块消失，`pixels` 从 60.8M 掉到 35.7M）；RBIT 编码在 `0xfa9x` 且 `hw2[7:4]=0xa`，CLZ 是 `0xfabx` + `hw2[7:4]=8`。验证 3D 场景别只看抓图脚本跑完：可直接 `node` 起引擎、等 45 个完整帧后把画布存 PNG 对比（草地/恐龙是否还在、`gles.stats.pixels` 是否回到 60.8M 量级）。
- **AArch64 向量 NEG/ABS/MVN（`tests/native-arm64-simd.mjs`）**：两寄存器杂项中补齐 `NEG/ABS`（opcode6=0x17，U 区分）与按位取反 `MVN`（opcode6=0x0B）；夹具覆盖 16 位 NEG/ABS 与 16 字节 MVN。
- **AArch64 SSHL/USHL（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x08 实现按元素有符号移位量左移/负数右移，移位量只取 Rm 元素最低字节并按 8 位有符号解释（16/32/64 位元素同样只取低 8 位）；夹具覆盖 16 位两种及高位计数被忽略的情形。
- **AArch64 SQXTN/UQXTN/SQXTUN（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 op6=0x29/0x25 实现饱和截取窄化，支持 16→8、32→16、64→32，Q=0 写低半并清零高位、Q=1 写高半；夹具覆盖 16→8 三种。
- **AArch64 饱和左移立即数（`tests/native-arm64-simd.mjs`）**：立即数移位组补齐 `SQSHL/UQSHL`（op6=0x1D）与 `SQSHLU`（op6=0x19,U=1），左移后饱和到有/无符号目标范围，`SQSHLU` 将负数钳位到 0；夹具覆盖 16 位三种。
- **AArch64 饱和窄化移位（`tests/native-arm64-simd.mjs`）**：立即数移位组补齐 `SQSHRN/UQSHRN`（op6=0x25）、`SQRSHRN/UQRSHRN`（0x27）、`SQSHRUN/SQRSHRUN`（u=1 的 0x21/0x23），右移后饱和到 8/16/32 位目标范围，舍入版本加 `1<<(shift-1)`；夹具覆盖 16→8 五种。
- **AArch64 SMULL/SMLAL/SMLSL（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 opcode=0x18/0x10/0x14，U 选有/无符号，Q 选低/高 64 位源半，16→32 或 32→64 宽化；非饱和乘积与累加按目标宽度截断，先读全部源 lane 再写；夹具覆盖 16→32 的符号六种与无符号 UMULL。
- **AArch64 SQDMULL/SQDMLAL/SQDMLSL（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 opcode=0x1A/0x12/0x16（U=0），源为低/高 64 位半（Q 选择），16→32 或 32→64 宽化并饱和；目标为完整 128 位向量，先读全部源 lane 再写（Rd==Rn 时目标宽 lane 会覆盖后续源 lane）；夹具覆盖 16→32 的六种形式。
- **AArch64 SQRDMLAH/SQRDMLSH（`tests/native-arm64-simd.mjs`）**：bit21=0、bit10=1 的拷贝/扩展组中，opcode=0x10/0x11、U=1 实现有符号饱和舍入加倍乘加/乘减高位（`RShr((acc<<esize)±2ab, esize, true)` 后饱和）；夹具覆盖 16 位舍入与饱和。
- **AArch64 FACGE/FACGT（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x1D、U=1，按绝对值比较，bit23 选大于/大于等于，bit22 选 32/64 位；夹具覆盖 32 位两种比较。
- **AArch64 SRSHL/URSHL/SQRSHL/UQRSHL（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x0A/0x0B，移位量取低字节并按 8 位有符号解释；负移位执行舍入右移（`((v>>(s-1))+1)>>1`，s≥元素宽度时为 0），0x0B 还带左移饱和；夹具覆盖 16 位四种。
- **AArch64 SQSHL/UQSHL（寄存器，`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x09，左移溢出饱和到有/无符号范围，负移位量执行右移；夹具覆盖 16 位饱和与负移位。
- **AArch64 SHSUB/UHSUB（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x04 实现减去后右移一位，U 选有/无符号；无符号按 ISA 定义计算整数差后算术右移再截断；夹具覆盖 16 位两种。
- **AArch64 SHADD/UHADD/SRHADD/URHADD（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x00/0x02 实现减半相加与舍入减半相加，U 选有/无符号；夹具覆盖 16 位四种。
- **AArch64 舍入右移与累加（`tests/native-arm64-simd.mjs`）**：补齐 `SRSHR/URSHR`（op6=0x09）、`SSRA/USRA`（0x05）、`SRSRA/URSRA`（0x0D），U 选有/无符号，舍入版本加 `1<<(shift-1)`；夹具覆盖 16 位 SRSHR/SRSRA/SSRA。
- **AArch64 SQABS/SQNEG（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 op6=0x0F 实现有符号饱和绝对值/取反，最小负值钳位到最大正值；夹具覆盖 16 位边界。
- **AArch64 FMAXV/FMINV/FMAXNMV/FMINNMV（`tests/native-arm64-simd.mjs`）**：两寄存器杂项实现浮点向量归约到标量，`opcode=0x1F/0x19`、bit20=1、U=1，bit23 选最小、bit22 选 32/64 位；NM 变体忽略 NaN；夹具覆盖普通与 NaN 输入。
- **AArch64 FADDP/FABD（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x1A、U=1 区分 `FADDP`（bit23=0，相邻两元素相加）与 `FABD`（bit23=1，逐元素绝对差），支持 32/64 位；夹具覆盖 32 位两种运算。
- **AArch64 FMAXP/FMINP/FMAXNMP/FMINNMP（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x1E/0x18、U=1 实现浮点相邻两元素取最值（FMAX/FMIN/FMAXNM/FMINNM 的 pairwise 形式），支持 NaN 处理；夹具覆盖 32 位四种相邻最值。
- **AArch64 SQDMULH/SQRDMULH（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x16 实现有符号饱和加倍乘高位，U=1 为舍入版本（加 `1<<(elemBits-1)` 后右移）；夹具覆盖 16 位饱和与舍入边界。
- **AArch64 SUBHN/RSUBHN/RADDHN（`tests/native-arm64-simd.mjs`）**：同一两寄存器窄化相加组补齐 `SUBHN/RSUBHN`（opcode=0x0C）与 `RADDHN`（opcode=0x08,U=1），支持舍入常量 `1<<(srcBits/2-1)`；修正该组按 `opcode` bits15..11 判定（bit16 属于 Rm 字段，不能拼进 opcode）。夹具覆盖 16→8 的 SUBHN/RSUBHN/RADDHN。
- **AArch64 ADDHN/ADDHN2（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 op6=0x08 实现相加后取高半窄化（16→8/32→16/64→32），Q=0 写低半、Q=1 写高半；夹具覆盖 16→8 与 32→16。
- **AArch64 SMAXP/SMINP/UMAXP/UMINP（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x14（maxp）/0x15（minp），U 选择有/无符号，低半取 Vn 对、高半取 Vm 对；夹具覆盖 16 位四种相邻最值。
- **AArch64 ADDLP/UADDLP（`tests/native-arm64-simd.mjs`）**：两寄存器杂项 op6=0x05 实现相邻元素相加并扩展到宽一倍（有/无符号），支持 8→16/16→32/32→64；夹具覆盖 16 位有/无符号。
- **AArch64 浮点向量取整（`tests/native-arm64-simd.mjs`）**：两寄存器杂项补齐 `FRINTN/P/A`（op6=0x31）与 `FRINTM/Z/X/I`（op6=0x33），U/bit23 区分，bit22 选 32/64 位；夹具覆盖 32 位 FRINTN/P/M/Z/A（含就近取偶、正负方向取整）。
- **AArch64 浮点整数互转（`tests/native-arm64-simd.mjs`）**：两寄存器杂项中补齐 `FCVTZS/FCVTZU`（op6=0x37、bit20=0、bit22 选 64 位）与 `SCVTF/UCVTF`（op6=0x3B、bit22 选 64 位），避免与 `ADDV`（op6=0x37 且 bit20=1）冲突；夹具覆盖 32 位四种转换。
- **AArch64 ADDP（`tests/native-arm64-simd.mjs`）**：三同源 opcode=0x17 实现相邻元素两两相加（低半取 Vn 对、高半取 Vm 对），支持 8/16/32/64 位元素与 Q=0；夹具覆盖 32 位和 16 位。
- **AArch64 浮点向量算术与比较（`tests/native-arm64-simd.mjs`）**：修正三同源浮点分支：`FADD/FSUB` 用 opcode 0x1A + bit23 区分（原来误用 U 位），`FMUL` 0x1B、`FDIV` 0x1F、`FMAX/FMIN` 0x1E、`FMAXNM/FMINNM` 0x18，bit22 选 32/64 位；新增 `FCMEQ/FCMGE/FCMGT`（opcode 0x1C，U 与 bit23 区分），结果写成全 1/0 掩码。夹具覆盖 32 位四则、最大最小与三种比较。
- **AArch64 浮点乘加/乘减（`tests/native-arm64-simd.mjs`）**：三同源 `opcode=0x19` 实现 `FMLA/FMLS`，bit23 区分加减、bit22 选 32/64 位；夹具覆盖 32 位 FMLA/FMLS。
- **AArch64 位选择/插入（`tests/native-arm64-simd.mjs`）**：三同源中补齐 `BSL`（opcode=0x03,U=1,size=1）、`BIT`（size=2）、`BIF`（size=3），按位选择/插入；夹具覆盖 16 字节三种运算。
- **AArch64 浮点向量绝对值/取反/开方（`tests/native-arm64-simd.mjs`）**：两寄存器杂项中补齐 `FABS/FNEG`（op6=0x1F，U 区分）与 `FSQRT`（0x3F），支持 32/64 位浮点 lane；夹具覆盖 32 位三种运算（含 Q=0 高 64 位清零路径由 lanes 控制）。
- **AArch64 饱和加减（`tests/native-arm64-simd.mjs`）**：三同源中补齐 `SQADD/UQADD`（opcode=0x01）与 `SQSUB/UQSUB`（opcode=0x05），U 选择有/无符号并按元素宽度饱和；夹具覆盖 16 位四种饱和运算。
- **AArch64 EXT（`tests/native-arm64-simd.mjs`）**：补齐 `EXT`（三不同源中 `U=1`、opcode=0x05，imm4=bits14..11），从 Vn:Vm 拼接字节流中抽取 8/16 字节；修复此前 `U=1,opcode=0x05` 被误判为 TRN1 的问题。夹具覆盖 32 字节输入、imm=5 的 16 字节抽取。
- **AArch64 向量反转与计数（`tests/native-arm64-simd.mjs`）**：两寄存器杂项中补齐 `REV64`（op6=0x01,U=0）、`REV32`（0x01,U=1）、`REV16`（0x03）与 `CNT`（0x0B,U=0）；同时把原先归到 MVN 的 `op6=0x0B,U=0` 正确识别为 CNT（MVN 是 U=1）。夹具覆盖 16 字节 REV32/REV64/REV16/CNT。
- **AArch64 窄化右移（`tests/native-arm64-simd.mjs`）**：补齐 `SHRN/RSHRN`（bits15..10=0x21/0x23），支持 16→8、32→16、64→32；Q=0 写低 64 位并清零高位、Q=1 写高 64 位保持低位；`imm=源位数-移位量`，源位数由 imm 最高位推导。夹具覆盖 16→8 的 SHRN/RSHRN。
- **AArch64 向量立即数移位（`tests/native-arm64-simd.mjs`）**：补齐 `SHL`（bits15..10=21）与 `SSHR/USHR`（bits15..10=1），支持 8/16/32/64 位元素与 Q=0 低 64 位形式；`immh:immb` 对 SHL 为 `bits+shift`、对右移为 `2*bits-shift`，U 区分有符号/无符号右移；夹具覆盖 16 位 SHL/SSHR/USHR。
- **AArch64 向量长位移（`tests/native-arm64-simd.mjs`）**：补齐 `SSHLL/USHLL`（以及 `SSHLL2/USHLL2`，Q=0/1 选低/高 64 位源半）8→16/16→32/32→64 的立即数长位移；解码 `bits15..10=101001`，`immh:immb` 最高位定源元素宽度、低位为左移量。注意 Rd 可与 Rn 相同，必须先读完全部源 lane 再写目标（夹具的原地 `sshll v0.4s,v0.4h,#2` 就暴露了边读边写覆盖的问题）。
- **AArch64 Advanced SIMD（`tests/native-arm64-simd.mjs`）**：补上 CMEQ/CMGT/CMHI（比较）、SABD/SABA（绝对差/绝对差累加）、TBL/TBX（按索引查表，越界分别为 0/保留原值）、SDOT/UDOT（dotprod）、SADALP/UADALP（成对相加后累加到宽一倍 lane），以及结构访存 LD1/ST1（1~4 个寄存器、Q=0 的 8 字节形式、立即数/寄存器后变址）、LD2/ST2（按元素交错）、LD1R（元素广播）。夹具用 clang `-march=armv8.2-a+dotprod` 生成真实机器码，真值来自 unicorn 单步执行（`emu_start` 的 `until` 会执行到 UDF，要用 `count=1` 单步到 PC==until；unicorn 没有 dotprod，SDOT 期望值按 ISA 定义手算）。同一份夹具还锁住了两个真实缺陷的修复：`sub sp, sp, #imm` / `add xN, sp, #imm` 里 Rn/Rd=31 是 SP 不是 XZR（原来当 XZR 处理，栈帧不调整，函数什么都不写）；SMAX/SMIN/SMAXV/SMINV 原来按无符号比较，负元素取错。分派顺序上结构访存的 `0Q0011000L`/`0Q0011010L` 两组 bit24=1，**必须在 `immediateForm`（MOVI）之前判**，否则 LD1R 会被当成 MOVI 把寄存器清零。
- **x86 SSE/SSE2（`tests/native-x86-sse.mjs`）**：`execute0F` 补上打包整数运算 `padd/psub`（b/w/d/q 与饱和变体）、`pcmpeq/pcmpgt`、`punpck*`、`packsswb/packuswb/packssdw`、`pshufd/pshuflw/pshufhw`、立即数与寄存器形式的 `psrl/psra/psll`（含 `psrldq/pslldq`）、`pmax/min`（ub/sw）、`pmaddwd/pmullw/pmulhw/pmulhuw/pmuludq`、`pavgb/pavgw`、`pand/pandn/por`、`pmovmskb/movmskps`、`shufps/shufpd`、`unpcklps/hps/lpd/hpd`、`cvtdq2ps/cvtps2dq/cvttps2dq`、`movdqa/movdqu` 加载存储。顺手修掉 `movd/movq`（0F 6E/7E）与 `pxor`/`movq`（0F D6）在**寄存器形态**下误用 `info.addr`（mod=11 时 addr 是 0，会读写 0 号地址）；`movd` 还要按 x86 语义把 XMM 高位清零。夹具用 clang `--target=i386-none-elf -march=pentium4` 生成，真值取自 unicorn i386（注意压栈顺序要按 cdecl 反着来：先 b、a、o、返回地址，`[esp]` 才是返回地址）。**`andps/andnps/orps/xorps`（0F 54~57）原来走 `xmmF32/xmmF64` 浮点视图做按位与/或/异或**，浮点视图会把位模式当小数、`&` 时 ToInt32 丢掉符号位与尾数；现在按 `xmmU32` 四个 lane 做 32 位按位运算，夹具与 unicorn 真值在测试末尾。**三字节 opcode（0F 38 / 0F 3A）**也接上了：`pshufb/phaddw/phaddd/phsubw/phsubd/pmaddubsw/psign*/pmulhrsw/pabsb/pabsw/pabsd/pmulld/pblendw/palignr`，`tests/native-x86-sse.mjs` 第二段夹具逐条对 unicorn 真值。顺手修掉 `movups/movaps/movdqa/movdqu` 的**存储**形态把 `info.rm` 当源寄存器：只有源恰好是 xmm0 时才碰巧正确，从 xmm1 存储会写错（pmulld 夹具正好暴露了它）。
- **文本测量缓存（页面级最大热点，`tests/text-measure.mjs`）**：`measureTextWidth` 原来只把「字符宽度估算」这条兜底结果写进缓存，真正从 Canvas 量到的宽度直接 `return`，等于缓存从来没生效。Canvas 的 `measureText` 在 Node 侧走 Pango 整形，单次 40~75µs，而 `TextView.onMeasure` / `wrapText` 每帧都要重复量同一批文案——跑分王 3D 页 12 秒里量了 19.4 万次、光这一项占 13.8s。现在测量结果回填缓存，满了按插入顺序淘汰最旧 1024 条（`TEXT_MEASURE_CACHE_EVICT`）而不是整体 `clear()`，否则静态文案也会被周期性清掉重测。修复后同一页面只有 24 次 measureText。
- **ARM32 解释器热路径（地板 33.7→25ns/指令，顶点变换夹具 4.58→3.98ms）**：
  - Thumb-16 分派由 if 链改成分组 `switch (hw >> 12)`（V8 编译成跳转表），`thumb16Misc` 同样按 `bit15:8` 分派并把 IT/NOP 与 PUSH/POP 放最前；`thumb16Alu` 之外的常用格式（MOV/CMP 立即数、LDR/STR 立即数、条件分支、LDM/STM）都内联在 switch 里。
  - Thumb-32 取指改成一次 `readU32`（一次查页拿两个半字），且 `step()` 里直接把 VFP/协处理器（`0xec00~0xefff`）分派给 `execVfpWord`，省掉 `stepThumb32` 调用与它前面的位测试；两者编码区间不重叠（分支要求 `hw1 & 0xf800 == 0xf000`）。
  - VFP 寄存器数组上再挂 `Float32Array`/`Float64Array` 视图（小端下 `d(n)` 就是 `sf64[n]`），浮点读写不再走 DataView；`execVfpDataProc` 里的 `single/double` 寄存器号映射提到模块级（原来每条浮点指令新建两个箭头函数）；`NativeMemory.readF32/readF64` 不再每次 `new ArrayBuffer`；`NativeRuntime.isStub` 先判 `[0x70000000, nextStub)` 区间再查 Map（分支指令每条都要问一次）。
  - `run()` 不再每条指令都读 `instructionCount`/`maxInstructions`，改成每 1024 条查一次（死循环仍会抛，`tests/native-arm32.mjs` 用一个原地跳的死循环夹具钉住）；`step()` 里 IT 状态为 0（绝大多数指令）时跳过 `advanceIt` 调用。
  - VFP 二元运算（vmla/vmls/vnmul/vnmla/vnmls/vmul/vadd/vsub/vdiv）原来先拼操作名字符串再走 if/else 比较链，现在按 `opc1`+bit6 映射成数字 op 码交给模块级 `vfpBinary()` 的 switch；单/双精度只差取寄存器视图，代码合成一份。
  - **踩过的坑**：CBZ/CBNZ 的编码是 `1011 n i 01 imm5 Rn`，bit11 是「非零」标志、bit9 是偏移高位，因此有 `0xb1/0xb3`（bit9=0）与 `0xb9/0xbb`（bit9=1）两组前缀，`0xbb` 只在跳过 ≥64 字节时出现，编译器夹具碰不到。改 switch 时只写了 `0xb1/0xb3`，跑分王 3D 页立刻抛「未知 Thumb-16 杂项指令 0xbb58」。`tests/native-arm32.mjs` 现在用手工半字钉住四种前缀 + 条件不成立时不跳。
- **视觉回归门禁（`npm run smoke:gate` / `npm run shots:check`）**：`tools/image-diff.mjs` 导出 `diffImages(baseline, candidate, diffPath, threshold)`（单像素 RGB+A 差值和 > 12 记为变化，默认超过 1% 判失败，缺基线也算失败；差分图写 `image-debug/diff/`）。两条门禁共用这套口径：
  - `tools/apk-smoke.mjs` 的 `--baseline=<目录>` / `--threshold=<占比>`：devinfo 的 18 页基线在 `screenshots/smoke/devinfo/`，同一台机器两次冒烟字节级一致（已核对 md5）。
  - `tools/capture-screenshots.mjs --check`（`npm run shots:check`）：重抓 README 全部截图写到 `image-debug/capture/`，与仓库里的 `screenshots/apps/<app>/<slug>.png` 对比，不覆盖文件；18 个页面（含 360 跑分王 2D/3D，3D 页靠 `frames:30` 按帧推进）在本机稳定通过（2D/3D 仅 0.03~0.04%，是页面上的 FPS 文字）。仓库里的截图因此同时是 README 展示图和视觉基线，改界面后要重抓并**人工确认**再提交新图。单页可以用 `"threshold": 0.02` 单独放宽（360 跑分王首页「设置」按钮的渐变底色会随动画相位飘 ~1.5%，实测复跑又能 0.000%，不该为它调低全局阈值）。**评测页要冻结时间并按帧抓图**：3D 页的动画每帧推进一步，旧实现用「120ms 窗口里 draw call 增量」估算帧数，不同负载下累计帧数从 48 漂到 89，恐龙整帧错位（33% 像素差）；现在 360 跑分王 app 配了 `freezeTime`，`waitGlFrames` 改成逐帧渲染、用「单帧三角形增量 ≥ 2000」判定首帧完整场景（加载帧只有约 1.2k 三角形，draw call 数却和完整帧一样是 12，不能用它区分），之后只数固定帧数（3D 用 `"frames": 30`；2D 场景三角形很少，配 `"frames": 20, "minTriangles": 1`）。同一份代码在不同负载下抓图字节一致（累计帧 59/60 都能得到同一画面）。
  - 时钟类页面按墙上时间渲染，`apps.json` 里给 app 加 `"freezeTime": "<ISO 时间>"` 即可在启动前冻结时间：`capture-screenshots.mjs` 用 `Date` 子类替换 `Date.now`/`new Date()`（TextClock、Date、Calendar 走这条），同时把 `performance.now` 冻到 0——Fossify Clock 是「启动时刻 + `SystemClock.elapsedRealtime()` 增量」算当前时间，只冻 `Date` 不够，显示会继续按真实时间走。工具自身计时用保存的真值，不受冻结影响。
  - `tests/image-diff.mjs` 用 node-canvas 现画图钉住口径：同图 0 变化、低于单像素阈值忽略、占比等于阈值通过/超过失败、尺寸不一致直接失败、差分图落盘且变化像素标红。
- **x86 x87 扩展精度（`tests/native-arch.mjs` 的 `runX87Extended`）**：80 位浮点仍用 JS double 承载，但读写两个方向都必须按真机语义展开，这轮修掉两个真实缺陷：
  - `readFpExtended` 原来把尾数 bit63 当符号位掩掉——它是 x87 的**显式整数位**（符号在 bit79），掩掉等于每个规格化数都小一半：`0.1L` 读成 `0.0375`，`fldt` 之后的累加型基准整体偏小一半以上。现在尾数整体参与 `m * 2^(e-16383-63)`，`BigInt.asUintN` 先归无符号。
  - `writeFpExtended` 的尾数缩放因子写错（`16382 - (e-16383)`），`fstpt` 存出的 10 字节是垃圾。现在从 double 的位模式精确展开：规格化数尾数 = `整数位 | (52 位小数 << 11)`、指数 `exp2-1023+16383`；double 次正规数左移到整数位；`Inf/NaN` 分别是 `0x8000000000000000`/`0xc000…`。
  - 顺带修的：缺 `FLDZ`（D9 EE）与 32 位 `INC/DEC r32`（0x40~0x4F）导致 `gcc -m32` 的循环直接抛「未实现的 x87 转义指令」/「未知指令」；`DC C0+i` 寄存器形式应写回 **ST(i)** 而不是 st(0)（`fadd st,st(1)` 累加循环的结果留在 st(0)）。注意 `0F 40..4F` 是 `CMOVcc`，不要和单字节 `INC/DEC` 混在一起。
  - **精度结论（保持 double 承载）**：能被 double 精确表示的值（`0.5L*4`、`-0.75L*3`）`fstpt` 的 10 字节与 unicorn 逐字节一致；`0.1L` 存回时低 11 位尾数是 0（`…d000` vs 真机 `…cccc`，即 double 的 53 位有效位）；1e6 次累加真机 `100000.00000000087`、模拟器 `100000.00000133288`（等价于 double 累加），相对误差约 `1.3e-11`。要再准需 double-double 模拟 64 位尾数，目前收益不值得。
- **x86 AVX（VEX 编码，`tests/native-x86-avx.mjs`）**：`decode()` 解析两字节 `C5` / 三字节 `C4` 前缀（R/X/B 取反、vvvv 取反、L 选 128/256 位、pp 映射原来的 66/F3/F2），`executeVex` 走 0F 表、`executeVexMap` 走 0F 38/0F 3A 表。已实现 `vmovups/vmovdqu/vmovss/vmovsd`、`vaddps/vsubps/vmulps/vdivps/vminps/vmaxps/vsqrtps`（ps/pd/ss/sd）、`vandps/vandnps/vorps/vxorps`、`vpaddd/vpsubd/vpaddq`、`vpcmpeqb/w/d`、`vcmpps`+`vblendvps/vblendvpd/vpblendvb`、`vpermilps`、`vpshufd`、`vbroadcastss/sd/f128`/`vpbroadcastd`、`vinsertf128/vextractf128`、`vzeroupper/vzeroall`。
  - YMM 高 128 位单独存 `ymmHi`（xmm 仍是 16 字节一行的老布局，SSE 路径不用改）：VEX.128 写目标时清零高半，老 SSE 不动它，`copyStateFrom` 一起复制。
  - **踩过的坑**：两字节 VEX 的第二个字节 bit7 是 **R 不是 W**，照 C4 的布局读 W 会把 `vaddps` 当 `vaddpd`（结果全是垃圾，且不报错）；`0F 3A` 的 imm8 在 **ModRM 之后**，提前 fetch 会把 ModRM 当 imm（`vpermilps` 静默读错寄存器）；`vpermilps` 的立即数形式是 `0F 3A 04`，`0F 38 0C` 是变量形式。
  - 真值来源：夹具（clang `-mavx2` 的 i386 机器码）同一份 C 在宿主原生编译执行取输出；unicorn 2.1.4 的 i386 不支持 AVX（`UC_ERR_INSN_INVALID`），不能像 SSE 那样对拍。
  - **AVX2 子集**（`tests/native-x86-avx.mjs` 第二段）：`vpermps/vpermd`（索引在 `vvvv`，`dst[i] = rm[src1[i] & (lanes-1)]`）、`vperm2f128`（imm 低 4 位选低半、高 4 位选高半，bit3/bit7 置零）、`vpsllvd/vpsrlvd/vpsravd`、`vpbroadcastb/w/q`、`vpmaddwd`、`vcvtdq2ps/vcvtps2dq/vcvttps2dq`、`vinsertf128/vextractf128`。
    - **踩过的坑**：`vpsllvd/vpsrlvd/vpsravd` 不是标量移位——计数 ≥ 32 时结果是 **0**（算术右移是符号填充），按 `count & 31` 写会把 `70<<33` 算成 `70<<1`（夹具里正好有 33）。
    - `vcvtps2dq` 用就近取偶（MXCSR 默认），`Math.round` 是「.5 向 +∞」会差一位；越界/NaN 写 `0x80000000`。回归里有 `3.5→4`、`-4.5→-4`、`2147483648.0→0x80000000`。
- **TypedArray 的 getIndex 语义 + LayoutParams 方向解析（Markor 引导页 0 宽的根因）**：
  - aapt 生成的 `R.styleable.X_foo` 常量是 **styleable 数组下标**，不是 attr id；AOSP 的 `getIndexCount()` 是「有值属性个数」、`getIndex(at)` 是第 at 个有值属性的**下标**（`extractThemeAttrs()` 也按 `length()` 下表）。宿主以前把 `getIndex` 直接返回 attr id、`getIndexCount` 返回数组全长，应用写的 `if (a.getIndex(i) == R.styleable.X_foo)` 永远不成立，所有自定义属性都被当成「未设置」（ConstraintLayout 的 `startToStart/endToEnd` 全 UNSET）。现在 `makeTypedArrayPeer` 维护 `presentIndices`，`length()` 返回 styleable 长度；`tests/typed-array-index.mjs` 有真实 TypedArray 的行为断言。
  - `View.measure()` 按 AOSP 先派发 `resolveLayoutParamsDirection()` → `LayoutParams.resolveLayoutDirection(getLayoutDirection())`。ConstraintLayout 的 `LayoutParams` 靠这次调用把 start/end 约束解析成 left/right；漏掉它，`0dp + start/end` 的控件会被 solver 算成 0 宽（约束字段本身已经是 0 也没用）。`MarginLayoutParams.resolveLayoutDirection` 按 AOSP 语义直接用传入方向覆盖（非法值忽略）。
  - 修复后 Markor 首屏 AppIntro 整页 720x1520：pager、三张幻灯片、跳过/完成按钮（左下/右下）、页码与右箭头都正常，能点「跳过」。回归在 `tests/framework-state.mjs`（探针 LayoutParams 的派发/去重 + MarginLayoutParams 方向固化）。
  - `TypedArray` 的 FLOAT 属性以前按 `attr.data`（IEEE754 位模式）返回：`layout_constraintVertical_weight="2"` 会被读成 1073741824，ConstraintLayout 的垂直链权重整体失效（Markor 关于页标题被压成 19px，只剩字形顶部）。现在优先用 AXML 解出的 `attr.value`（缺省时 `floatBitsToNumber(data)`），`tests/typed-array-index.mjs` 用 2.5f 的真实位模式断言 `getFloat` 返回 2.5。
- **Markor 主界面（点「跳过」后）**：
  - `ViewGroup.measureChild(View, int, int)` 宿主以前没实现，注册表里却绑定了它 → 调用静默落空，`ViewPager2` 内部的 `RecyclerViewImpl` 永远不被测量（0×0，不建子项）。补成 AOSP 语义（转调 `measureChildWithMargins` 并让 used 为 0）后，RecyclerView 720×1296、ViewPager2 的 4 个页面 FrameLayout 正常排开，首屏 Documents 空状态、FAB、工具栏都出来了。`tests/measure-constraints.mjs` 有真实测量断言 + 宿主绑定检查。
  - `layout_height="?attr/actionBarSize"` 在主题里可能只剩 `?android:attr/actionBarSize`（0x010101eb）这个系统 attr 引用；app 的 resources.arsc 查不到系统条目，旧实现把 attr id 当像素 → AppBarLayout 高 66283px，把整页挤出屏幕。现在 `resolveThemeSize` 对解析不掉的 0x0101xxxx 引用返回 null，`toLayoutSize` 对 `actionBarSize` 回落 56dp（density 2 → 112px）；`loadThemeFromStyleId` 也会把该引用规范化成默认值。回归在 `tests/inflate-dispatch.mjs`。
  - `BottomNavigationView` 菜单已能建出 4 个 item（`NavigationBarMenuView` 720×100，标签「文件 / To-Do / QuickNote / 更多」可见）。根因是 `Drawable.getConstantState()` 把 `drawable` 存成 `self.$object`：`drawableObject()` 直接物化的 peer 没有 `$object` 回指时存成 null，`ConstantState.newDrawable()` 返回 null，Material 的 `NavigationBarItemView.setIcon()` 拿它 `mutate()` 直接 NPE，整条 `BottomNavigationView.<init>` 抛异常（menuView 也就没被 addView）。现在缺 `$object` 时用 `vm.wrapPeer(self)` 兜底，`tests/drawables.mjs` 有「删掉 `$object` 后 newDrawable 仍非空且可 mutate」的断言。
  - 主界面配色已修好（标签/图标可见）。四个真实缺陷：
    - `TypedArray.getColor` 把 `@color/xxx` 资源 id 当颜色返回（底栏标签存进 `TextView.textColor` 的是 `0x7f0603f5`，按位画成半透明蓝、压在暗底上几乎不可见）。现在颜色资源一律解到 ARGB（解析不掉再退 `getColorStateList().color`）。
    - 视图级 `android:theme` 以前把整个主题 store 拷成私有快照，主题随后切到 `values-night` 时早先 inflate 的视图仍停在浅色默认值（空状态 `¯\_(ツ)_/¯` 插图是黑色）。现在视图主题 = overlay 声明值 + 以全局 store 为原型（`Object.create`），全局主题刷新后自动跟随。
    - `loadThemeFromStyleId` 只在样式显式声明了颜色时才写；DayNight 主题的 `values-night` 通常只改 `windowBackground`/`isLightTheme`，Material 语义色（colorSurface/colorOnSurface/textColorPrimary…）没有声明。现在判定深色后为「未显式声明」的颜色补 `NIGHT_THEME_COLORS` 默认值。
    - `ImageView` 收到 Java 侧 Drawable（`type`/`xml` 挂在 peer 上，Material 的 `setImageDrawable(DrawableCompat.wrap(...))`）时拿不到固有尺寸 → 直接跳过绘制（底栏图标全空白）；`setImageTintList`（`itemIconTint`）也从未参与绘制。现在 peer 上的 resource/xml/bitmap/`intrinsicWidth` 都参与量算，`imageTintList` 按视图状态取色后传给矢量/位图绘制。
    - 回归：`tests/typed-array-index.mjs`（getColor 解 ARGB）、`tests/inflate-dispatch.mjs`（视图主题跟随全局）、`tests/style-precedence.mjs`（深色语义色兜底 + 显式颜色不覆盖）、`tests/widgets.mjs`（Java Drawable 固有尺寸 + imageTintList 着色）。
  - `android.os.FileObserver(Named)`（记录路径，启动/停止监听为空操作）与 `android.text.format.DateUtils.formatDateTime(Context,JI)`（按 flags 输出本地时间）已补齐，`tests/format.mjs` 有断言。
  - 引导页已完整修复并出图：`跳过` 按钮 `visibility=4` 是应用主动 `setSkipButtonEnabled(false)`（`isSkipButtonEnabled=0`），`完成` 只在最后一页显示、第一页只显示右箭头——与 AppIntro 语义一致，不是缺陷。插图不显示只是调试脚本没装 `__APKJS_IMAGE_LOADER`，装上后 `res/uC.jpg` 正常出图。真正的原因是解释器 `neg-float` 把 IEEE754 位模式当整数取负（0.4f → -11.2f，见下一条），修好后 `ou.xml` 的 2:5:3 垂直链解出 258/646/388，标题、插图、描述都落在正确位置。
  - **解释器 `neg-float`/`neg-double` 的位模式**（ConstraintLayout 链权重错乱的根因）：`neg-float` 以前是 `-value`，把 float 位模式当整数取负——0.4f(0x3ecccccd) 变成 -11.2f(0xc1333333)，`ArrayRow.createRowEqualMatchDimensions` 里所有负系数被污染；`neg-double` 同理应翻转 64 位 BigInt 的符号位。现在 `neg-float` 用 `value ^ 0x80000000`、`neg-double` 用 `value ^ (1n << 63n)`，回归在 `tests/interpreter-unary.mjs`（1.0f/0.4f/-1.0f/1.0d，已接入 `test:all`）。
- **Thumb-32 / ARM 杂项控制指令解码修复**：`stepThumb32` 的 `11110…`＋`hw2 bit15=1` 整块以前包在 `if (true)` 里一律按「条件 B.W T3」执行，后面的 NOP.W/MRS/MSR/DSB·DMB·ISB 处理全是死代码——NOP.W（`0xF3AF 8000`）被算成 +0x2f000 的跳转、MRS 同理，pc 直接飞出代码段（clang 夹具实测跳到 0x20047800 后死循环）。现在先按 hw1 bits9:6 分流：`<0xe` 才是条件分支，`111x` 是杂项控制，再按 0xF3AF/0xF3EF/0xF380/0xF3BF 分派；MSR 的 mask 取 hw2 bits11:8，只有 f 位（mask&8）才写 N/Z/C/V（以前只看 bit15，连 `msr APSR_g` 都会清标志）。ARM 模式同样三处错：DMB（`0xF57FF05F`）落进加载/存储解码被当成 LDR 读 0 号地址、NOP hint（`0xE320F000`）与 MSR 都被当成 TEQ 改标志。现在 `(word & 0xffffff00)>>>0 === 0xf57ff000` 认屏障、`(word & 0x0fb0f000) === 0x0120f000/0x0320f000` 认 MSR 寄存器/立即数。回归：`tests/native-arm32.mjs` 的「杂项控制」夹具（clang 编译的 `nop.w+dmb+isb`、`msr/mrs APSR`、`msr APSR_g` 四个函数，Thumb 与 ARM 两套编码各跑一遍）＋ Thumb-16 `nop`（0xbf00）。
- **原生解释器吞吐基准与已否决的优化**：`node tools/bench-native.mjs` 跑 360 跑分王 3D 页（`ui.OpenGLTest`，`is_2d=0`），累计固定 1.5 亿条原生指令后停，只统计 `ArmCpu.run()` 时间并扣掉宿主桩，输出 ns/指令（`BUDGET` 可调）；在原开发机上 28~29M 指令/s、34.0~35.2ns/指令。**同机单次波动约 ±2%**，A/B 必须交替跑 ≥3 次看中位数（`git stash push -- src/native/arm.js` 交替最省事），单次 1% 的差异不能当结论。20s cpuprofile（约 4.5 亿条指令）：`run` 自身 ≈14ns/指令，已到纯分派地板；`execVfpWord` 1.65s、`stepThumb32` 1.26s、`stepThumb16` 1.06s、`execVfpDataProc` 0.57s、`stepArm` 0.37s；指令分布 VFP 36%（其中 vldr/vstr 双精度 20.7%）、Thumb-32 28%、Thumb-16 34%、ARM 2%。Thumb-16 内部按 `hw>>12` 的分布（3D 页，`stepThumb16` 815 万次采样）：ALU（0x4）26.6%、MOV/CMP/ADD/SUB imm8（0x2/0x3）22.0%、SP 相对 LDR/STR（0x9）10.7%、ADD/SUB reg（0x1）9.5%、LDR/STR imm（0x6/0x7）11.3%、条件分支（0xd）4.9%。已试过并回退：① 把取指（`readU32`）内联进 `run()` 微循环——微基准快 10%，真实 3D 负载反而慢 3%（代码变长、分支变多）；② 在 `run()` 里把紧随的一条 Thumb-16 就地执行（复用同一次 `readU32` 的高半字）——约 1% 落在噪声内；③ **按 pc 的译码缓存（Map）**：Thumb-16 常用格式第一次执行时把 `[op, rd, rn, imm]` 解成小数组按 pc 存进 `Map`，并给 `NativeMemory` 加 `codeVersion`（只在写入 ELF 的 PF_X 段时递增，`elf.js` 登记 `codeRangeLo/Hi`）做自修改代码失效——功能正确、`native-arm32`/`native-arch` 全绿，但 3D 页慢 4~10%（121~127 → 128~135ns/指令）：每条 Thumb-16 多一次 `Map.get` + 版本比较 + 数组下标读取，比它省掉的 `switch(hw>>12)` 更贵；④ **把 MOV/CMP/ADD/SUB imm8 与 SP 相对 LDR/STR 直接内联进 `run()`**（占 Thumb-16 的 33%）：三轮交替结果不一致（BASE 108/119/115 vs NEW 120/132/110ns/指令），无稳定收益。结论：在 V8 上，逐条指令级缓存/内联都打不过现有的分组 switch，要收益只能做**基本块级**；后续已按这个方向实现并采用了 Thumb-16 基本块闭包数组（见下一条），收益 8%。
- **Thumb-16 基本块缓存（已采用，3D 页中位提速 8.1%）**：`run()` 在 Thumb 模式、IT 状态为 0、trace 关闭时先查 `_bb: Map<pc, {ops, end}>`；未命中就 `compileBlock(pc)`，用模块级 `compileThumb16Op(hw, pc)` 把从该 pc 开始的直线 Thumb-16 序列（到下一条分支/32 位/未收录格式为止，最多 64 条）译成**闭包数组**，每个闭包捕获预解码字段、执行语义与 `stepThumb16` 对应分支逐位一致（同一套 `addWithCarry/setFlags/immShiftCarry/thumb16Alu`），整块在一次 `execBlock()` 里循环执行。收录格式：移位立即数、ADD/SUB reg/imm3、MOV/CMP/ADD/SUB imm8、ALU（0x4 的 sub=0）、PC 相对 LDR literal（sub≥2）、LDR/STR 字/字节立即数、LDRH/STRH、SP 相对 LDR/STR、ADR；**不收录**会写 pc 的格式（高寄存器运算/BX/BLX、带 pc 的 LDM/STM）、IT/杂项（0xb）、条件分支（0xd）、寄存器偏移访存（0x5）、所有 32 位（Thumb-32/VFP/ARM 仍逐条解释）。缓存按 `NativeMemory.codeVersion` 失效：`writeU8` 只在写入 ELF **PF_X 段**（`elf.js::load()` 登记 `codeRangeLo/Hi`）时递增 `codeVersion`，所以写栈/堆/`.data` 不会误清缓存，自修改代码会触发整体重建；`memory.clone()` 一并复制这三个字段。采样（3D 页 15s、8164 万条指令）：平均直线块长 **10.29 条**、793 万块，59% 的指令落在 ≥8 条的块里；A/B 交替 4 轮（`git stash push -- src/native/arm.js src/native/memory.js src/native/elf.js`）：BASE 124.0/124.8/127.8/132.6ns、NEW 111.9/117.4/115.1/113.7ns，中位 **124.4 → 114.4ns/指令（−8.1%）**，四轮 NEW 全快过 BASE。**计数坑**：最初 `run()` 每条先 `instructionCount++`，`execBlock` 又 `+= n`，导致块内每条多算 1（一个 10 条的块算 11 条），而 bench 按 `instructionCount` 截断预算，会虚增 NEW 的吞吐约 8%；已改成 `+= n - 1`，`tests/native-arm32.mjs` 新增「基本块指令计数」断言（12 条程序结束后 `instructionCount === 12`），并重跑上面的 A/B 确认收益真实。其他回归：`native-arm32` 的「基本块缓存」「自修改代码」两条夹具（ADR 结果、二次命中缓存、改写代码页后块失效、写数据区不递增 version）。注意：`mmap` 出来的内存（`libc.js` 从堆分配）不在 `codeRange` 里，若将来有原生库在那里生成并执行机器码，需要把该范围也登记进 `codeRangeLo/Hi`。
- **Binary Eye 对拍与宿主补齐（1.77.3）**：从 GitHub Releases 取 `markusfisch/BinaryEye` 1.77.3 的 APK（`/tmp/binaryeye.apk`，未入库），官方截图是 `fastlane/metadata/android/en-US/images/phoneScreenshots/` 的 540×960 PNG；**截图最后更新于 2020 年**，UI 比 1.77.3 旧（当前表单多了十六进制/颜色等字段），只能比主题、工具栏、FAB 这类稳定元素。对拍口径：`width=1080,height=1920,density=2.625,nightMode=true,locale='en-US'`，再缩到 540×960 比官方图（`Resources` 新增 `engine.options.locale`；默认仍是 zh-CN）。跑 EncodeActivity（不必等相机）后修复并验证的通用缺陷（详见各源码注释与 `tests/host-compat.mjs`）：
  - CameraX 启动 NPE：`PackageManager.getServiceInfo/getReceiverInfo/getProviderInfo` 原来一律返回 null，应用读 `ServiceInfo.metaData` 崩溃；现在按清单 `<application>` 下的组件节点构造 ServiceInfo/ActivityInfo/ProviderInfo（name/packageName/exported/enabled/metaData Bundle/authority），缺失时抛 `PackageManager$NameNotFoundException`（`java-core.js` 新增异常类）。`ComponentName(Context, Class)` 以前读 `$dexClass.name` 得空串，现改读 `$descriptor/$name` 补全类名（CameraX 的 `new ComponentName(context, MetadataHolderService.class)` 依赖它）。
  - `SeekBar` 继承链：新增 `Landroid/widget/AbsSeekBar;`（extends ProgressBar），`SeekBar` 改为 extends AbsSeekBar，否则应用把 SeekBar 子类转 AbsSeekBar 时 ClassCastException、AppCompat Factory 丢控件。
  - 布局：`<include>` 二次 `applyAttributes` 不再重建默认 lp（以前把被包含布局根上的 `layout_height="?attr/actionBarSize"` 冲成 MATCH_PARENT，Toolbar 铺满全屏）；style 属性合并进 DEX 构造器看到的 AttributeSet（否则混淆后的 LayoutParams 字段读不到 style 的 layout_gravity，FAB 停在左上角/垂直居中）。
  - 主题/绘制：`ContextThemeWrapper(Context, styleId)` 不再调用全局 `loadThemeFromStyleId`（一个框架主题 store 会被 ThemeOverlay 盖掉 AppTheme 的绿 accent/#111 surface）；`loadThemeFromStyleId` 记录 `$explicitKeys`，并把 `@android:color/*` 引用按内置框架颜色表解开（`@android:color/transparent` → 0），末尾按最终 store 再解一次 `?attr/xxx` 引用（`windowBackground=?attr/colorSurface`）；`DecorView` 默认浅色底保留（避免浅色页面截图基线漂移），深色主题下只对样式**显式声明**的 `windowBackground/statusBarColor/navigationBarColor` 覆盖 DecorView；style 的 `backgroundTint`（含 app 命名空间的同 key 属性）解析主题值并传给宿主 Drawable；`drawDexObject` 把 `options.tint` 通过 DEX `setTint(I)` 传给 Java Drawable（FAB 的 Material shape 层从白色变主题绿）；`CheckBox/RadioButton/Switch` 及 DEX 复合按钮不再继承 Button 的实心圆角底（深色表单里不再出现整条亮灰块）。因为 RadioButton 的背景修正，`screenshots/apps/fossify-notes/new-note.png` 已按新渲染重抓（对话框里的“文本笔记/核对清单”不再是整条灰块）。
  - 复现结果：EncodeActivity 在深色主题下背景 `#111`、FAB 位置/尺寸/颜色 `#b6d46f` 与官方一致（`1080×1920` 缩到 540×960 后 FAB bbox 440..513 × 860..933；颜色均值 181/211/111 对官方 182/212/112）；与旧官方图的像素差异从 14.4% 降到约 6%，剩余差异主要是旧截图 UI 字段少、状态栏/导航栏系统图标与 insets 未模拟（见下一步）。
  - 另外补了 `android.util.ArrayMap`（mapMethods + keyAt/valueAt/indexOfKey/removeAt/append）、`java.util.logging.Logger`（getLogger + no-op 日志方法）、`ThreadPoolExecutor.setRejectedExecutionHandler`，以及 `Throwable(Throwable)` 构造器。
- **Device Info HW 抽屉与跨 Activity（5.4.1，`apks/devinfo.apk`）**：左侧抽屉以前打开后整块深蓝/黑底、菜单文字看不见，`AboutActivity` 只显示标题且内容被推到屏幕外，`SettingsActivity` 直接抛 `We have not been given a Window`。修复的通用宿主路径：
  - 主题/XML 属性链：`resolveAttrValue` 返回主题字符串/drawable 值、`resolveThemedAttributeReference` 解 `?attr/*`（保留 textColor 系统 attr id 让 `TypedArray.getColor` 继续走 ColorStateList）、`resolveStyleReference` 解 `style="?attr/actionBarStyle"` 等主题样式引用；`TypedArray.getDrawable` 支持主题 drawable 路径，`?android:attr/windowBackground` 正确取主题背景色。
  - 抽屉菜单：`TextView` 复合 drawable 现在按固有尺寸绘制宿主 bitmap/vector（以前只认资源 bitmap，菜单图标和文本缩进全丢）；`resolveAttrValue` 修复 `foreground="?attr/selectableItemBackground"` 被当成颜色导致整条菜单覆盖半透明蓝；`DecorView`/ActionBar 主题色与 `TextView` 默认色继承当前视图主题，深色 ActionBar 标题自动用反色（不修改全局主题）。
  - 字符串/字体：`Resources.formatStringArgs` 支持宽度/精度（`%1d` 等），`AboutActivity` 版权年份恢复为 2026。
  - 设置页：`PreferenceActivity` 继承链补注册；`PreferenceManager` 的默认 SharedPreferences 可读写；新增 `Preference/PreferenceGroup/PreferenceCategory/PreferenceScreen/ListPreference/SwitchPreference/...` 宿主模型与 `PreferenceFragment` 视图，`FragmentTransaction` 的 `add/replace/commit` 会调用 Fragment 生命周期并把 `onCreateView` 的视图挂到 `android.R.id.content`（以前事务提交是 no-op）；TwoStatePreference 行可点击切换并写入默认 SharedPreferences（`preferencePersistBoolean`，有 listener 时先询问是否接受）；ListPreference 解析 `entries`/`entryValues` 数组（资源 bag 的 items 顺序），点击用 `dialogShow` 弹出可选项，选中后更新显示文本并 `putString` 持久化。
  - 回归：`tests/devinfo-ui.mjs`（真实 APK：打开抽屉断言浅色背景/#fff 头部标题/菜单图标；About 版权格式化与白色 ActionBar 标题；Settings 渲染“通用/使用Root”等偏好项并保留返回箭头；点击 i2c 开关后标题变 `[开]` 且默认 SharedPreferences 持久化为 true；点击语言项弹出选项并选 English，值变为 English 且 `language_list` 持久化为 `0`）。
- **冻结时间下的 Scroller（`tests/host-compat.mjs`）**：`Date.now()` 被截图工具冻结时，`Scroller.computeScrollOffset()` 的 elapsed 恒为 0，ViewPager/滚动动画会永远停在起始帧。现在每次调用若检测到真实时钟未前进，就用 16ms 虚拟帧推进；Scroller 动画在冻结时间下也能到达终态（`getCurrX()` 等断言锁住）。
- **x86 AVX2 64 位按 lane 变量移位（`tests/native-x86-avx.mjs`）**：补上 `vpsllvq256` / `vpsrlvq256`（VEX.W=1，0F 38 47/45）：每条 64 位 lane 用自己的计数移位，计数 ≥64 时左移/逻辑右移结果为 0，不做标量移位的低 6 位掩码；128 位形式共用同一循环。`vpsravq` 属于 AVX-512/EVEX 编码（VEX.W=1 0F38 46 不是 AVX2 指令），等 EVEX 解码时一起补。
- **AVX2 整数跨 lane（`tests/native-x86-avx.mjs`）**：VEX 0F3A 的 `vperm2i128`（0x46）、`vinserti128`（0x38）、`vextracti128`（0x39）已与 `vperm2f128`/`vinsertf128`/`vextractf128` 共用实现；夹具用 clang i386 内联汇编强制整数 opcode，覆盖 `imm=0x21` 选择、高半插入/提取。
- **AVX2 其他常用指令（`tests/native-x86-avx.mjs`）**：`vpalignr`（0F3A 0x0F，按 128 位通道拼接高/低半后按 imm8 右移）与 `vpmaskmovd/q`（0F38 0x8C/0x8E，按 mask lane 符号位加载/存储、未选 lane 分别清零/保留内存）已实现；夹具与宿主 CPU 结果一致。
- **AVX2 整数算术（`tests/native-x86-avx.mjs`）**：VEX `vpsubq`（0xFB）、`vpaddb/w`（0xFC/0xFD）、`vpsubb/w`（0xF8/0xF9）、`vpmullw`（0xD5）与 `vpmulld`（0F38 0x40）已实现；测试覆盖 qword 加/减、word 加/减/乘与 dword 乘。
- **AVX2 打包立即数移位（`tests/native-x86-avx.mjs`）**：VEX 0x71/0x72/0x73 的 `vpsrl/vpsra/vpsll` 立即数（word/dword/qword lane，计数超过位宽时按逻辑 0 / 算术符号填充）与 `vpsrldq/vpslldq`（每个 128 位通道按字节移位）已实现；夹具覆盖 `vpslld`、`vpsrlw`、`vpsrad` 及字节通道移位。
- **AVX2 高位/宽乘法（`tests/native-x86-avx.mjs`）**：`vpmulhw`（0xE5）、`vpmulhuw`（0xE4）、`vpmuludq`（0xF4）、`vpmuldq`（0F38 0x28）已实现；测试覆盖有/无符号 16 位高半乘法与偶数 32 位 lane 的 64 位无/有符号乘积。
- **AVX2 字节/混合操作（`tests/native-x86-avx.mjs`）**：`vpshufb`（0F38 0x00，按 16 字节 lane 控制表选择/清零）、`vpmaddubsw`（0x04，无符号×有符号饱和成对相加）、`vpblendw`（0F3A 0x0E）、`vpblendd`/`vpblendps`（0F3A 0x02/0x0C，按 imm 位选 32 位元素）已实现；夹具与宿主结果一致。
- **AVX2 局部字重排与绝对值（`tests/native-x86-avx.mjs`）**：`vpshuflw`/`vpshufhw`（0x70，按 128 位 lane 只重排低/高 4 个 16 位元素；注意 VEX.pp 编码 F2=3 是 shuflw、F3=2 是 shufhw）与 `vpabsb/w/d`（0F38 0x1C/0x1D/0x1E）已实现；测试覆盖两半通道及整数绝对值。
- **AVX2 水平加减与符号运算（`tests/native-x86-avx.mjs`）**：`vphaddw/d`（0F38 0x01/0x02）、`vphsubw/d`（0x05/0x06，按 128 位 lane 把 src1/src2 的相邻元素和/差分别放入低/高半）、`vpsignb/w/d`（0x08~0x0A）与 `vpmulhrsw`（0x0B，饱和 `((a*b>>14)+1)>>1`）已实现；夹具覆盖水平成对运算、符号乘与乘后舍入。
- **AVX2 打包/解包与 VEX 前缀解码（`tests/native-x86-avx.mjs`）**：`vunpcklps/hps`、`vpunpcklbw/lwd/ldq/lqdq/hbw/hwd/hdq/hqdq`（按 128 位 lane 交错）与 `vpacksswb/vpackuswb/vpackssdw`（有/无符号饱和）已实现。修复 `decode()` 的 VEX 前缀循环：读完 C4/C5 后必须立即取 opcode，不能 `continue` 回 legacy 前缀扫描，否则 VEX opcode 0x67（`vpackuswb`）会被当作地址前缀吞掉、下个字节被误当 opcode（之前表现为「未实现的 AVX 指令 0F 1」）。
- **AVX2 饱和加减（`tests/native-x86-avx.mjs`）**：`vpaddsb/sw`（0xEC/0xED）、`vpsubsb/sw`（0xE8/0xE9）、`vpaddusb/w`（0xDC/0xDD）、`vpsubusb/w`（0xD8/0xD9）已实现，按有/无符号 saturate 到对应 lane 范围；夹具覆盖上下界饱和。
- **AVX2 最小值/最大值（`tests/native-x86-avx.mjs`）**：`vpminub/vpmaxub`（0xDA/0xDE）、`vpminsw/vpmaxsw`（0xEA/0xEE）、`vpminsd/vpmaxsd`（0F38 0x39/0x3D）、`vpminuw/vpmaxuw`（0x3A/0x3E）、`vpminud/vpmaxud`（0x3B/0x3F）已实现；夹具覆盖有/无符号 byte/word/dword 比较。
- **AVX2 qword 重排与 64 位比较（`tests/native-x86-avx.mjs`）**：`vpermq`/`vpermpd`（0F3A 0x00/0x01，按 imm 每 2 位选 64 位 lane）、`vpcmpeqq`（0F38 0x29）、`vpcmpgtq`（0x37，有符号比较）已实现；夹具覆盖反转置换与相等/大于掩码。
- **AVX2 字节掩码提取（`tests/native-x86-avx.mjs`）**：`vpmovmskb`（0xD7）已实现，收集 32 个字节最高位写入 GPR；夹具取每字节高位并对比期望掩码。
- **AVX2 扩展搬运（`tests/native-x86-avx.mjs`）**：`vpmovzxbw/bd/bq`、`vpmovzxwd/wq/dq`（0x30~0x35）与 `vpmovsxbw/bd/bq`、`vpmovsxwd/wq/dq`（0x20~0x25）已实现；按 128 位/256 位目标从内存或 xmm 低半读取源元素并零扩展/符号扩展，夹具覆盖全部 12 种。
- **AVX2 平均与 SAD（`tests/native-x86-avx.mjs`）**：`vpavgb/vpavgw`（0xE0/0xE3，无符号 `(a+b+1)>>1`）与 `vpsadbw`（0xF6，每 8 字节分组求绝对差之和，写入对应 64 位 qword 的低 16 位、高位清零）已实现；夹具覆盖边界平均与 SAD 分组结果。
- **最小 EVEX（AVX-512VL）支持**：`decode()` 识别 `0x62` EVEX 前缀（P0 bits3:2=0、P1 bit2=1，与 legacy BOUND 区分），解析 mm/W/vvvv/pp/L'L 与低 16 寄存器；当前仅接受无掩码（aaa=0）、无广播/置零/扩展寄存器（R' 与 V' 低位）的 128/256 位形式，其余明确抛「暂不支持」。已用 EVEX 0F38.W1 0x46 实现 `vpsravq`（64 位按 lane 算术右移，计数 ≥64 按符号填充），夹具覆盖 128/256 及边界计数。
- **AVX2 掩码测试（`tests/native-x86-avx.mjs`）**：`vptest`（0F38 0x17）已实现，按 `(src1 & src2)==0` 设置 ZF、按 `((~src1) & src2)==0` 设置 CF（src1 为 ModRM.reg、src2 为 rm）；夹具通过 `setz/setc` 验证四种结果，注意两个源操作数顺序会影响 CF。
- **AVX2 有符号 byte min/max 与 packusdw（`tests/native-x86-avx.mjs`）**：`vpminsb/vpmaxsb`（0F38 0x38/0x3C）与 `vpackusdw`（0x2B，有符号 32 位饱和打包为无符号 16 位）已实现；夹具覆盖有符号字节比较与 32→16 饱和边界。
- **AVX 通道复制（`tests/native-x86-avx.mjs`）**：`vmovddup`（VEX F2 0F 12，每个 128 位通道复制低 qword）、`vmovsldup`（F3 0F 12，[0,0,2,2] dword）与 `vmovshdup`（F3 0F 16，[1,1,3,3] dword）已实现；夹具验证 256 位与原始位模式。
- **AVX2 变量 lane 置换（`tests/native-x86-avx.mjs`）**：`vpermilps`（0F38 0x0C，控制 dword 低 2 位选 lane）与 `vpermilpd`（0x0D，控制 qword bit1 选 lane）已实现；同时保留原有立即数 `vpermilps`（0F3A 0x04）。夹具验证 256 位每 128 位通道独立选择。
- **AVX2 vpermilpd 立即数（`tests/native-x86-avx.mjs`）**：`vpermilpd`（0F3A 0x05）立即数形式已实现，`imm` 的每个 bit 对应一个 qword，在各自 128 位通道内选低/高 qword；夹具验证 `imm=4` 的 256 位结果。
- **AVX2 有符号比较（`tests/native-x86-avx.mjs`）**：`vpcmpgtb/w/d`（0x64/0x65/0x66）已实现，按有符号 lane 比较产生全 0/全 1 掩码；夹具覆盖字节/字/双字边界。
- **VEX vinsertps（`tests/native-x86-avx.mjs`）**：`vinsertps`（VEX 0F3A 0x21，仅 128 位）已实现；复制 src1 后按 `imm[5:4]` 选目标 dword、按 `imm[7:6]` 从 src2 选源 dword，`imm` 低 4 位逐 dword 清零；夹具验证 `imm=0x0A`。
- **VEX vextractps（`tests/native-x86-avx.mjs`）**：`vextractps`（VEX 0F3A 0x17，仅 128 位）已实现；从 xmm 按 `imm[1:0]` 取 dword 写入 GPR/内存，夹具验证 lane 2。
- **F16C 半精度转换（`tests/native-x86-avx.mjs`）**：`vcvtph2ps`（VEX 0F38 0x13）与 `vcvtps2ph`（VEX 0F3A 0x1D）已实现，含 half 的次正规数/Inf/NaN 与 float→half 的就近取偶/floor/ceil/截断四种舍入（imm[1:0]）；夹具覆盖 256 位往返、饱和溢出与 `vcvtps2ph` 内存存储。
- **AVX 符号位测试（`tests/native-x86-avx.mjs`）**：`vtestps/vtestpd`（0F38 0x0E/0x0F）已实现，只按各 lane 符号位设置 ZF（`src1 & src2` 符号位全 0）与 CF（`~src1 & src2` 符号位全 0）；夹具覆盖正负符号位组合。
- **VEX 浮点/双精度转换（`tests/native-x86-avx.mjs`）**：`vcvtps2pd`（0F 5A pp=0）与 `vcvtpd2ps`（pp=1）已实现，按 VEX.L 支持 128/256 位；另有标量 `vcvtss2sd`（pp=2）与 `vcvtsd2ss`（pp=3），保留 src1 高位；夹具覆盖 4 个 float↔double 往返、位模式与标量转换。
- **AVX 舍入指令（`tests/native-x86-avx.mjs`）**：`vroundps/vroundpd`（0F3A 0x08/0x09）与标量 `vroundss/vroundsd`（0x0A/0x0B）已实现，`imm[1:0]` 支持就近取偶/floor/ceil/截断；夹具覆盖 256 位最近偶舍入（含 ±0.5 与 -0）。
- **VEX 浮点符号掩码（`tests/native-x86-avx.mjs`）**：`vmovmskps/vmovmskpd`（VEX 0F 0x50，pp=0/1）已实现，按 4/8 字节 lane 收集符号位到 GPR；夹具验证 256 位掩码 0x55/0x5。
- **FMA3（`tests/native-x86-avx.mjs`）**：0F38 0x96~0xBF 的 `vfmadd/vfmsub/vfnmadd/vfnmsub/vfmaddsub/vfmsubadd` 已实现（132/213/231 三种操作数顺序、packed/scalar、W=0/1），`vfmaddsub` 偶数 lane 为 `a*b-c`、奇数 lane 为 `a*b+c`；夹具用 clang `-mfma` 验证 213 packed 五种运算。
- **AVX2 vbroadcasti128（`tests/native-x86-avx.mjs`）**：`vbroadcasti128`（0F38 0x5A）已与 `vbroadcastf128` 共用 16 字节双半广播实现；内联汇编夹具验证 4 个 dword 广播到 256 位。
- **AVX 水平加减与交替加减（`tests/native-x86-avx.mjs`）**：`vhaddps/pd`、`vhsubps/pd`（VEX 0F 0x7C/0x7D）与 `vaddsubps/pd`（0xD0）已实现；`vaddsub` 偶数 lane 相减、奇数 lane 相加；夹具覆盖 256 位 ps/pd。
- **VEX vpinsrd/q（`tests/native-x86-avx.mjs`）**：`vpinsrd`/`vpinsrq`（VEX 0F3A 0x22，W=0/1）已实现，从 GPR/内存插入 dword/qword，`imm[1:0]`（qword 用 imm[0]）选目标 lane；夹具验证 `vpinsrd` 插入 lane 2。
- **VEX vpextrd/q（`tests/native-x86-avx.mjs`）**：`vpextrd`/`vpextrq`（VEX 0F3A 0x16，W=0/1）已实现，按 `imm[1:0]`/`imm[0]` 从 xmm 取 dword/qword 写入 GPR 或内存；夹具验证 lane 2。
- **AVX 掩码访存（`tests/native-x86-avx.mjs`）**：`vmaskmovps/pd`（0F38 0x2C/0x2D 加载、0x2E/0x2F 存储）已实现，按 mask lane 符号位条件读/写，未选加载 lane 清零、未选存储 lane 保留内存；夹具覆盖 256 位 ps/pd。
- **VEX vmovd/q（`tests/native-x86-avx.mjs`）**：`vmovd`/`vmovq`（VEX.66.0F 0x6E/0x7E，W=0/1）已实现，低 32/64 位在 XMM 与 GPR/内存间搬运并清零 xmm 其余位；夹具验证加载 99 后高位为 0。
- **AVX 非临时/非对齐搬运（`tests/native-x86-avx.mjs`）**：`vlddqu`（0F 0xF0，pp=3）、`vmovntdqa`（0F38 0x2A）、`vmovntps/pd`（0F 0x2B）与 `vmovntdq`（0F 0xE7）已实现；夹具覆盖 vlddqu/vmovntdqa 加载与 vmovntps 存储。
- **VEX vcmp 修正（`tests/native-x86-avx.mjs`）**：`vcmpps/pd` 的 packed/scalar 与元素宽度改由 VEX.pp 判定（VEX 2 字节形式没有 W），修复 `vcmppd` 被当成标量且输出截断的问题；新增 packed double 夹具，验证比较掩码。
- **VEX 整数/双精度转换（`tests/native-x86-avx.mjs`）**：`vcvtdq2pd`（0F E6 pp=2）、`vcvtpd2dq`（pp=3）与 `vcvttpd2dq`（pp=1）已实现，按 VEX.L 支持 128/256 位；`vcvtpd2dq` 就近取偶、`vcvttpd2dq` 截断，越界/NaN 写 `0x80000000`；夹具覆盖四 lane。
- **VEX 标量整数/浮点转换（`tests/native-x86-avx.mjs`）**：`vcvtsi2ss/sd`（0F 0x2A，pp=2/3）、`vcvttss/sd2si` 与 `vcvtss/sd2si`（0x2C/0x2D）已实现，支持 W=0/1 的 32/64 位整数，标量舍入用就近取偶/截断，越界/NaN 写整数不定值；夹具覆盖 `3.5→4/3` 与 `42→42.0`。
- **VEX 混洗（`tests/native-x86-avx.mjs`）**：`vshufps`/`vshufpd`（VEX 0F 0xC6，pp=0/1）已实现；`vshufps` 每个 128 位通道按 imm 选 src1/src2 的 dword，`vshufpd` 每个通道用 imm bits0-1/bits2-3 分别选左右 qword；夹具验证 256 位。
- **SSE4.1 整数最小/最大值（`tests/native-x86-sse.mjs`）**：`pminsb/pminsd/pminuw/pminud`（0F38 0x38~0x3B）与 `pmaxsb/pmaxsd/pmaxuw/pmaxud`（0x3C~0x3F）已实现，按有/无符号 byte/word/dword 比较；夹具覆盖 8 条指令。
- **SSE4.1 扩展搬运（`tests/native-x86-sse.mjs`）**：`pmovsxbw/bd/bq/wd/wq/dq`（0F38 0x20~0x25）与 `pmovzxbw/bd/bq/wd/wq/dq`（0x30~0x35）已实现，按源元素提取低 8/4/2 个并符号/零扩展到 16 字节；夹具覆盖全部 12 条。
- **SSE4.1 隐式掩码混合（`tests/native-x86-sse.mjs`）**：`pblendvb`（0F38 0x10）、`blendvps`（0x14）与 `blendvpd`（0x15）已实现，按隐式 xmm0 掩码的最高位逐 byte/dword/qword 选择 dst 或 src；夹具覆盖 3 条指令。
- **SSE4.1 舍入（`tests/native-x86-sse.mjs`）**：`roundps/pd/ss/sd`（0F3A 0x08~0x0B）已实现，`imm[1:0]` 支持就近取偶/floor/ceil/截断，标量形式保留 dst 高位；夹具覆盖四种形式。
- **SSE4.1/4.2 杂项（`tests/native-x86-sse.mjs`）**：legacy `ptest`（0F38 0x17，设置 ZF/CF）、`pcmpgtq`（0x37）、`pmuldq`（0x28）、`packusdw`（0x2B）已实现；夹具覆盖标志位、64 位有符号比较、偶数 dword 乘法与饱和打包。
- **legacy SSE4.1 搬运/插入（`tests/native-x86-sse.mjs`）**：`insertps`（0F3A 0x21）、`extractps`（0x17）与 `movntdqa`（0F38 0x2A）已实现；夹具覆盖插入 lane2、提取 lane2 与非临时加载。
- **x86 位计数（`tests/native-x86-sse.mjs`）**：F3 0F 的 `popcnt`（0xB8）、`tzcnt`（0xBC）、`lzcnt`（0xBD）已实现，支持 32/64 位操作数；夹具覆盖计数、尾零、前导零与零输入。
- **x86 CRC32C（`tests/native-x86-sse.mjs`）**：F2 0F 38 `0xF0/0xF1` 的 `crc32b/w/l/q` 已实现，使用 Castagnoli 反射多项式 `0x82f63b78`，支持 byte/word/dword/qword 源与 32/64 位目标；夹具覆盖 3 种源宽度。
- **EVEX 掩码（`tests/native-x86-avx.mjs`）**：`kmovw`（VEX 0F 0x92/0x93）与 `vpaddd` 的 EVEX merge/zero 掩码已实现，k 寄存器保存在 `k[0..7]`；当前仅对 `vpaddd` 开放非零 aaa，其他带掩码的 EVEX 指令仍明确报错；夹具验证 `{k1}{z}`。
- **EVEX 掩码扩展（`tests/native-x86-avx.mjs`）**：掩码 EVEX 已覆盖 `vpaddd/vpsubd/vpaddq/vpsubq`（0F 0xFA/FB/D4/FE）与 `vpmulld`（0F38 0x40），支持 merge/zero；夹具验证 256 位 masked `vpsubd`/`vpmulld`。
- **EVEX 掩码位运算（`tests/native-x86-avx.mjs`）**：`vpandd/vpandnd/vpord/vpxord`（0F 0xDB/DF/EB/EF）支持 EVEX merge/zero 掩码；夹具验证 masked `vpandd`。
- **EVEX 掩码变量移位（`tests/native-x86-avx.mjs`）**：`vpsrlvd/vpsravd/vpsllvd` 及 64 位 `vpsrlvq/vpsravq/vpsllvq`（0F38 0x45/46/47）支持 EVEX merge/zero 掩码；夹具验证 masked `vpsravq`。
- **EVEX 掩码最值（`tests/native-x86-avx.mjs`）**：`vpminsd/vpminud/vpminsw/vpmaxsd/vpmaxud/vpmaxsw`（0F38 0x39~0x3F）支持 EVEX merge/zero 掩码；夹具验证 masked `vpminsd`。
- **EVEX 掩码重排（`tests/native-x86-avx.mjs`）**：`vpermps/vpermd`（0F38 0x16/0x36）与 `vpermq/vpermpd`（0F3A 0x00/0x01）支持 EVEX merge/zero 掩码；夹具验证 masked `vpermd` 与 `vpermq`。
- **EVEX 掩码洗牌（`tests/native-x86-avx.mjs`）**：`vpshufd`（VEX 0F 0x70）与 `vpshufb`（0F38 0x00）支持 EVEX merge/zero 掩码；`kmovd`（0x90/0x91 与 pp=3 的 0x92/0x93）补齐，支持 32 位掩码；夹具覆盖 masked `vpshufd`/`vpshufb`。
- **EVEX `vpternlogd/q`（`tests/native-x86-avx.mjs`）**：0F3A 0x25 已实现，imm8 按 `(A=dest,B=src1,C=src2)` 真值表逐位计算，支持 128/256 位与 EVEX merge/zero 掩码；夹具验证 masked 形式。
- **EVEX 掩码对齐（`tests/native-x86-avx.mjs`）**：`vpalignr`（0F3A 0x0F）支持 EVEX merge/zero 掩码，按字节应用；夹具验证 masked `vpalignr`。
- **VEX 立即数移位目标寄存器修复（`tests/native-x86-avx.mjs`）**：`vpsll/vpsrl/vpsra` 与 `vpslldq/vpsrldq` 的 VEX 目标寄存器在 `vvvv`，不是 rm；原来同寄存器夹具掩盖了该问题，新增不同源/目标寄存器的 `vpslld` 夹具。
- **EVEX 掩码立即数移位（`tests/native-x86-avx.mjs`）**：`vpsll/vpsrl/vpsra` 与 `vpslldq/vpsrldq` 的 EVEX merge/zero 掩码已支持；夹具验证 masked `vpslld $5`。
- **EVEX 掩码绝对值（`tests/native-x86-avx.mjs`）**：`vpabsb/vpabsw/vpabsd`（0F38 0x1C/0x1D/0x1E）支持 EVEX merge/zero 掩码；夹具验证 masked `vpabsd`。
- **AVX/EVEX 浮点算术修复与掩码（`tests/native-x86-avx.mjs`）**：VEX 浮点算术元素宽度原来按 W 判断，导致两字节 VEX 的 `vaddpd` 被当成标量单精度；现在按 `pp` 判定 ps/pd/ss/sd，并开放 `vadd/sub/mul/div/min/max/sqrt` 的 EVEX merge/zero 掩码（标量 EVEX 掩码仍明确报错）；夹具覆盖 masked `vaddps` 与 `vaddpd`。
- **EVEX 掩码乘加（`tests/native-x86-avx.mjs`）**：`vpmaddwd`（VEX 0F 0xF5）支持 EVEX merge/zero 掩码；夹具验证 masked 形式。
- **EVEX 掩码平均/字节乘加（`tests/native-x86-avx.mjs`）**：`vpavgb/vpavgw/vpsadbw`（0F 0xE0/0xE3/0xF6）与 `vpmaddubsw`（0F38 0x04）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpavgb` 与 `vpmaddubsw`。
- **EVEX 掩码高/宽乘法（`tests/native-x86-avx.mjs`）**：`vpmulhw/vpmulhuw/vpmuludq`（0F 0xE5/0xE4/0xF4）与 `vpmuldq`（0F38 0x28）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpmuludq`。
- **EVEX 掩码字节/字加减与乘法（`tests/native-x86-avx.mjs`）**：`vpaddb/w`、`vpsubb/w`（0F 0xFC/FD/F8/F9）与 `vpmullw`（0xD5）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpmullw`。
- **EVEX 掩码饱和加减（`tests/native-x86-avx.mjs`）**：`vpaddsb/sw`、`vpaddusb/w`、`vpsubsb/sw`、`vpsubusb/w`（0F 0xD8/0xD9/0xDC/0xDD/0xE8/0xE9/0xEC/0xED）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpaddusb`。
- **EVEX 掩码有符号字节最值（`tests/native-x86-avx.mjs`）**：`vpminsb/vpmaxsb`（0F38 0x38/0x3C）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpminsb`。
- **EVEX 掩码无符号字节/有符号字最值（`tests/native-x86-avx.mjs`）**：`vpminub/vpmaxub`（0F 0xDA/0xDE）与 `vpminsw/vpmaxsw`（0xEA/0xEE）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpminub`。
- **EVEX 掩码符号/舍入乘法（`tests/native-x86-avx.mjs`）**：`vpsignb/w/d`（0F38 0x08~0x0A）与 `vpmulhrsw`（0x0B）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpmulhrsw`。
- **EVEX 掩码打包（`tests/native-x86-avx.mjs`）**：`vpacksswb/vpackuswb/vpackssdw`（0F 0x63/0x67/0x6B）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpacksswb`。
- **EVEX 掩码解包（`tests/native-x86-avx.mjs`）**：`vpunpcklbw/lwd/ldq/lqdq` 与 `vpunpckhbw/hwd/hdq/hqdq`（0F 0x60/0x61/0x62/0x6C 与 0x68/0x69/0x6A/0x6D）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpunpcklbw`。
- **EVEX 掩码 lane 置换（`tests/native-x86-avx.mjs`）**：`vpermilps/vpermilpd` 的立即数与变量控制形式（0F3A 0x04/0x05 与 0F38 0x0C/0x0D）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vpermilps` 立即数。
- **EVEX 掩码 shufps/pd（`tests/native-x86-avx.mjs`）**：`vshufps/vshufpd`（0F 0xC6）支持 EVEX merge/zero 掩码；夹具覆盖 masked `vshufps`。
- **EVEX 掩码解包（`tests/native-x86-avx.mjs`）**：`vpunpckl/h*` 与 `vunpcklps/hps` 支持 EVEX 掩码；并修复 `vunpcklpd/hpd`（pp=1）被误按 32 位元素解包的问题，夹具覆盖 masked `vunpcklpd` 与未掩码双精度。
- **AVX2 gather（`tests/native-x86-avx.mjs`）**：`vpgatherdd`（0F 38 90 W=0）已支持 VSIB 向量索引寻址：`vsib()` 单独解析 SIB.index 的向量寄存器、scale、base+disp；按 mask lane 符号位条件读取并保留未选目标 lane，完成后清零 mask 寄存器；`vpgatherdq`（W=1、0x90）、`vpgatherqq`（W=1、0x91）与 `vpgatherqd`（W=0、0x91）也已实现，AVX2 四个 gather 变体齐全，只剩 EVEX 版本未实现。夹具来自 clang `-mavx2` i386 内联汇编，覆盖部分 mask/索引 0..15/out-of-line 目标以及 64 位索引/32 位数据。
- **基准机器的噪声口径**：本轮在 4 核容器里跑 `bench-native`，同一份代码连续两次能差 ±10%（108 vs 119ns/指令），比原开发机的 ±2% 大得多，而且绝对值慢 3~4 倍（~120ns vs ~34ns/指令）。在这种环境下 3% 的门槛无法用 3 轮判定；要么先把机器负载清干净（`uptime` 的 1 分钟负载 < 0.5、没有并行的 `capture-screenshots` / `smoke`）再跑，要么把轮数加到 ≥6 并只看中位数。
- **覆盖率基线**：599 个类 / 14848 个方法键（`npm run docs:coverage`；新增 Preference* 等宿主类）。
- **站点图标**：`docs/public/logo.svg`（旧的渐变手机图标）已替换为 `android-eats-chrome.svg`（Android 吃 Chrome）。`docs/.vitepress/config.mjs` 的 `head` favicon 用 `/apk.js/android-eats-chrome.svg`（**必须带 `/apk.js/` 前缀**：VitePress 不会给 `head` 里的绝对 URL 自动加 `base`，写成 `/android-eats-chrome.svg` 在 GitHub Pages 子路径下会 404）、`themeConfig.logo` 用 `/android-eats-chrome.svg`（VitePress 会给 logo 自动加 base）；`playground.html` 的 `<link rel="icon">` 指向 `https://caofangkuai.github.io/apk.js/android-eats-chrome.svg`，页头品牌图标改为内联的新 SVG（defs 的 id 已加 `ae-` 前缀避免和页面 id 冲突）；两份 README 顶部也加了同名图标（`docs/public/android-eats-chrome.svg`，宽 120）。`site/` 产物里不再有 `logo.svg`。
- **视觉门禁在无字体容器里的口径**：`smoke:gate` / `shots:check` 的基线是在装了 CJK 字体的机器上抓的。容器里没有 `/usr/share/fonts` 与 fontconfig 时，node-canvas 退回内置字体，所有带文字的页面都会偏 1%~38%（`Fontconfig error: Cannot load default config file`）。先跑 `bash tools/setup-fonts.sh`（需要能写 `/usr/share/fonts`）；写不了就把字体放到工作区并用 `FONTCONFIG_FILE=<工作区>/.fonts/fonts.conf` 指过去（`.fonts/` 已加入 `.gitignore`）。装好字体后仍有两类**环境性**偏差，不是回归：① devinfo 的常规/芯片/内存/网络/传感器/MOUNTS 等页面渲染的是**宿主**的 CPU/内存/网卡/挂载点信息，不同机器必然不同；② 360 跑分王首页「设置」按钮的渐变会随动画相位飘。判定回归的方法：同一环境连抓两次比对（两次之间 0.00%~0.03%，仅 FPS 文字），而不是拿容器渲染去比另一台机器抓的基线。③ 本容器 4 核且比原开发机慢约 4 倍时，360 跑分王 3D 页（`frames:30`）会在 300s 帧超时里只画到约 23 帧（日志「等 GL 帧超时（目标 30，实际 23）」），截图停在动画中途、与基线差 54%——这是超时而非回归；先看日志里有没有这行超时警告。
- **测试套件**：`test:all` 覆盖 coverage、duplicates、shadowing、playground、refs、run、check、parse、api、hooks、hooks-apk、bundles、layout-flag、layout-gravity、list-callbacks、recyclerview、appbar、elevation-overlay、dialog-theme、progress-animation、list-choices、appcompat-hosts、typed-array、measure-constraints、style-precedence、inflate-dispatch、system-service、class-object、linked-hash-set、material-input-color、zip、listview、format、text-measure、image-diff、diagnose、touch、interaction、widgets、drawables、scrollbars、java-io、animation、jdk-core、compat、browser-io、opengl、opengl-headless、gles、framework-state、native-arch、native-arm32、native-arm64-simd、native-x86-sse、native-x86-avx、host-compat、devinfo-ui。

## 下一步（按优先级）

1. **原生解释器继续提速**：Thumb-16 基本块缓存已实现（见「当前状态」：中位 −8.1%，还原机器上基线约 34→31ns/指令量级，按本容器数字 BASE 124→114ns）。下一步可以：① 把基本块扩展到 **Thumb-32 常用格式**（`vldr/vstr` 之外的数据处理、LDR/STR、`MOVW/MOVT` 等，注意 32 位取指与 VFP 路径现在 36%+28% 的占比）；② 用 `new Function` 把直线块直接生成整段 JS（而不是闭包数组循环），进一步消掉每个闭包调用；③ 对 VFP 热点块做同样的闭包缓存。**不要再试逐条指令级的 Map 缓存或把单个格式内联进 `run()`**（已实测否决，数字见「当前状态」）；也**不要再优化 `fillTriangle`**。定量对比一律用 `node tools/bench-native.mjs`，跑前确认机器安静（1 分钟负载 < 0.5，无并行抓图/冒烟），交替 ≥3 轮取中位数，改动 `instructionCount` 统计时要核对计数口径。硬要求不变：`tests/native-arm32.mjs`、`tests/native-arch.mjs` 全绿，bench 证明 ≥3%。
2. **x86 其余 SIMD**：AVX（VEX）与 AVX2 常用子集已补（见「当前状态」），还缺其他 AVX/AVX2 指令（`vperm2i128` 等已补）与 AVX512/EVEX（含 64 位变量算术右移 `vpsravq`）；AVX2 的 `vpsllvq/vpsrlvq` 与 `vpgatherdd/qd/dq/qq` 已补（见当前状态）。遇到真实 `.so` 用到再按夹具补。
3. **未排查应用缺陷**：Binary Eye（`de.markusfisch.android.binaryeye`，1.77.3，`/tmp/binaryeye.apk` 未入库）的 CameraX provider 崩溃已修（见「当前状态」），EncodeActivity 深色主题、Toolbar、FAB 已对齐官方截图；仍未覆盖：真机相机 HAL/CameraX 在无相机环境下会持续 `Retry init`（`CameraCharacteristics` 为空导致 `equals` NPE，不阻塞 EncodeActivity），系统状态栏/导航栏图标与 WindowInsets 分发（`fitsSystemWindows`、`ViewCompat.setOnApplyWindowInsetsListener`）还没做——所以内容整体比官方靠上约 31px、底部 FAB 比官方低约 63px。Markor（v2026.10.0，`/tmp` 下载验证，未入库）主界面与「关于」引导页均已完整出图，`跳过` 按钮隐藏是应用主动关闭，不是缺陷。Device Info HW 5.4.1 的左侧抽屉、AboutActivity、SettingsActivity 也已在 `tests/devinfo-ui.mjs` 中覆盖并修复（见「当前状态」）。
4. **扩展截图集**：在 `screenshots/apps.json` 中给各 app 增加更多页面/交互步骤，重跑 `tools/capture-screenshots.mjs`；保持 README 表格与图片同步，并确认 `npm run shots:check` 仍通过。当前 26 张（devinfo 8 页、Calculator 5 页、Clock 4 页、Notes 3 页）。再扩时优先 Fossify Calculator 的历史记录，避开需要 ViewPager 平滑滚动的页面（见「Tested apps 截图」里的说明），也避开 devinfo 的「系统」页——整页空白（`/proc`、Build 版本字段还没补全）。
5. **设备/宿主继续补齐**：Framework 覆盖仍有限，按真实 APK 冒烟的未绑定/异常日志逐个补通用宿主方法，不要加无意义 stub。设备信息优先取 `navigator.*`，回退固定值。`EditText.getText()` 已改为绑定视图的 Editable（见「当前状态」）；ViewPager/Scroller 在冻结时间下已改为按虚拟帧推进（见「当前状态」）。`PreferenceFragment` 已支持开关点击持久化和 ListPreference 选择弹窗。

## 已知限制与排错

- APK 默认不限大小，受浏览器内存约束；`startActivity` 只支持应用内部跳转。
- 构建产物 `dist/`、`site/` 不入库；文档与 playground 引用资源用 `https://caofangkuai.github.io/apk.js/...` 绝对地址。
- README 英文/中文、`docs/` 中英必须同步修改。
- 历史记录都在 `git log`；不要重新膨胀本文件，新增交接只更新「当前状态」「下一步」。
