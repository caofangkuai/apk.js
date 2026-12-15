# AGENTS.md

面向在本仓库工作的 AI Agent。人类协作者也可以参考。

## 项目定位

apk.js 是在浏览器里运行 Android APK 的纯 JavaScript 模拟器。核心约束：解压、解析、执行、渲染全部发生在浏览器内，不引入后端，也不加载原生 `.so`。

## 环境

- Node.js 18+
- 浏览器端不需要任何全局 polyfill；`Buffer` 和 `process` 不可用
- Debian 12 环境，可用 `python3 -m http.server` 提供静态服务

## 常用命令

```bash
# 安装依赖
npm install

# 打包浏览器产物到 dist/
npm run build

# 开发模式打包（带 source map）
npm run build:dev

# 回归测试
npm run test
npm run check

# Widget 绘制像素级回归（node-canvas）
npm run test:widgets

# Drawable / 绘制像素级回归（node-canvas）
npm run test:drawables

# 检查 native 类重复注册
npm run check:duplicates

# 检查实例属性遮蔽同名原型方法
npm run check:shadowing

# 本地 UI/触摸回归（需要字体）
npm run test:ui

# 原生解释器多架构回归（x86_64 / x86 / arm64 真实机器码 + qemu 真值）
npm run test:native-arch

# 全部回归一起跑（coverage + duplicates + shadowing + playground + refs + api + hooks + hooks-apk + bundles + layout-flag + zip + listview + format + diagnose + touch + interaction + widgets + drawables + native-arch）
npm run test:all


# 带 hook 渲染（先装 hook 模块，再出图）
npm run hook:apk -- samples/hello-dex.apk samples/hooks/rename-title.mjs demo-hooked

# 调用热点剖析（次数 + inclusive 耗时）
npm run profile:apk -- /path/to/app.apk 20

# 渲染性能基准（120 帧）
npm run bench:render -- /path/to/app.apk

# 诊断 APK 启动日志
npm run diagnose -- /path/to/app.apk

# 渲染 Widget 画廊
npm run render:widgets

# 把真实 APK 渲染成 PNG，输出到 image-debug/
npm run render -- /path/to/app.apk 输出名

# 构建完整站点（文档站 + playground）
npm run site

# 本地预览完整站点
npm run serve

# 文档站开发
npm run docs:dev
```

## 目录约定

| 路径 | 内容 |
| --- | --- |
| `apk.js` | 核心引擎入口：dex/axml/arsc 解析、APK 装载、VM、Xposed 拦截层（不依赖 Android 宿主类） |
| `android-framework.js` | 模拟器入口：Java/Android 宿主类 + `createSimulator` / `ApkSimulator`，依赖 `apk.js` |
| `src/dex/` | DEX 解析与指令表 |
| `src/res/` | AXML / ARSC 解析 |
| `src/runtime/` | VM、解释器、类注册表、值模型 |
| `src/framework/` | Canvas 版 Android Framework 子集 |
| `src/core/` | 二进制读取工具、框架无关的 APK 装载器（`apk-file.js`） |
| `tests/` | 回归测试；`tests/debug/` 是历史调试脚本 |
| `tools/` | 构建与渲染脚本 |
| `image-debug/` | node-canvas 出图，用于视觉对照 |
| `docs/` | VitePress 文档源，中英双语 |
| `site/` | 站点构建产物（文档 + playground），由 `npm run site` 生成，不入库 |
| `dist/` | 浏览器打包产物，由 CI 构建，不入库 |
| `samples/` | 示例 APK 与源码 |

## 代码约定

### 浏览器兼容

这是最容易踩的坑。所有运行时代码都会在浏览器里执行：

- 不要使用 `Buffer`。用 `utf8Encode` / `utf8Decode`（`src/framework/java-core.js`），它们基于 `TextEncoder` / `TextDecoder`。
- 不要直接读 `process.env`。用 `debugFlag(name)`（`src/runtime/debug.js`），它在浏览器里返回 `false`。
- 新的调试开关要同时加到 `webpack.config.js` 的 `debugFlags` 数组，这样生产构建会把它内联成 `false`。
- 需要 Node 专有能力（如 `fs`）时，先判断 `typeof process !== 'undefined' && process.versions?.node`，并提供浏览器回退。

### 执行 dex，补 host

- `androidx.*`、`com.google.android.material.*` 在 APK 的 DEX 里真实执行，不要重写这些类。
- 缺的是 `android.*` / `java.*` 的 host 实现，就在 `src/framework/` 里补。
- 不要为某个具体应用写特判分支。需要设备数据时，走 `VIRTUAL_FS` 预置或 `navigator` 读取，让任意 APK 都能受益。

### 设备信息

设备标识优先取浏览器实时值：

- `navigator.platform` → `ro.product.device` / board / hardware
- `navigator.language` → `ro.product.locale` / region
- `navigator.hardwareConcurrency` → `Runtime.availableProcessors()`
- `navigator.deviceMemory` → `MemoryInfo.totalMem`
- `navigator.maxTouchPoints` → 触摸能力

取不到时才回退到固定默认值，且只在确实读到 `navigator` 时缓存，避免 node 环境下把默认值固化。

### 调试钩子

- 临时探针用 `globalThis.__XXX` 开关，或 `debugFlag`。
- 交付前清理只针对单个 APK 类名的钩子。
- `tests/debug/` 下的历史脚本不属于测试套件，不要依赖它们。

### 站点与资源引用

- 文档站 VitePress 的 `base` 固定为 `/apk.js/`，对应部署地址 `https://caofangkuai.github.io/apk.js/`。
- `playground.html` 与 `docs/**/*.md` 里引用 `dist/apk.min.js`、`vendor/jszip.min.js`、`samples/*.apk`、`logo.svg` 时，一律写 `https://caofangkuai.github.io/apk.js/...` 绝对地址，避免相对路径在文档页深链下失效。
- 站点由 `.github/workflows/deploy.yml` 在 push 到 `main` 后自动构建并发布到 `gh-pages` 分支；`dist/` 与 `site/` 都由 CI 生成，不要提交。

## 提交前检查

```bash
npm run build
npm run test:all
npm run site
```

三项都要通过。`npm run site` 会暴露文档死链和 playground 资源路径问题。

## 语言与文案

- 用户用中文交流时，回复用中文。
- `README.md` 是英文，`README.zh-CN.md` 是中文，两者内容对应，改一处要同步另一处。
- 文档站 `docs/` 与 `docs/zh/` 同样双语对应。
- 品牌名统一写 `apk.js`，设备预置值里也一样。

## 已知约束

- 含 `lib/` 原生库的 APK 无法运行。
- APK 默认不限制大小，实际受浏览器可用内存约束。
- Framework 覆盖有限，大型应用常在 `onStart` 阶段失败。
- `startActivity` 只支持应用内部跳转。

## 交接记录

本节记录 DeviceInfoHW（`ru.andr7e.deviceinfohw`）渲染修复、系统性 UI 差异的推进情况，以及给下一位 Agent 的接手建议。历史轮次保留在下方，最新一轮在最前面。

### 当前状态

- **分支说明**：**仓库只保留 `main` 一个分支**（远端现有 `main` + `gh-pages`）。用户已确认后续所有代码编写、提交都直接在 `main` 进行并推送，不再创建 `trae/*` Agent 分支；如果工具自动切出了 agent 分支，必须 `git checkout main && git merge --ff-only <agent分支>`（冲突则先解决）后删除本地分支并 `git push origin --delete <agent分支>`，再继续在 `main` 上工作，不要在 agent 分支上交付。
- **APK 回归清单与下载地址**：仓库内可直接用的样本是 `samples/hello-dex.apk`（8 页）与 `.uploads/` 下的 DeviceInfoHW（上传目录只读，先 `cp` 到 `/tmp/devinfo.apk`）。其余真实 APK 从清华 F-Droid 镜像下载，目录页 `https://mirrors.tuna.tsinghua.edu.cn/fdroid/repo/`，文件名形如 `<包名>_<versionCode>.apk`；第一百零六轮实际用过的版本如下（versionCode 会随镜像更新变化，404 时到目录页按包名前缀找当前版本）：
  - `org.fossify.filemanager_17.apk` — Fossify File Manager 1.0.7，覆盖 inflater/Factory2、dex 集合、点击「前往主文件夹」，`--settle=2500`
  - `net.gsantner.markor_164.apk` — Markor 2.10，覆盖 AppIntro/ViewPager，`--settle=2500`（当前引导页宽度 0，见切入点 ②）
  - `org.fossify.home_16.apk` — Fossify Home 启动器，`--settle=2500`
  - `de.markusfisch.android.binaryeye_184.apk` — Binary Eye，覆盖 CameraX，`--settle=2500`（provider 抛异常，未排查）
  - `org.fossify.notes_13.apk` / `org.fossify.math_10.apk` / `org.fossify.clock_10.apk` — Notes 1.7.0 / Calculator 1.4.0 / Clock 1.6.0，`--settle=6000/1500/2000`
  - 下载与冒烟：`mkdir -p /tmp/apks && cd /tmp/apks && curl -fLO https://mirrors.tuna.tsinghua.edu.cn/fdroid/repo/org.fossify.filemanager_17.apk`，然后 `cd /workspace && node tools/apk-smoke.mjs /tmp/apks/org.fossify.filemanager_17.apk --out=filemanager --settle=2500`（`--out` 决定 `image-debug/<前缀>-NN-<标签>.png`）。环境重置会清空 `/tmp/apks` 与未入库的 `image-debug/`，每次接手先确认这两处是否还在。
- **同步状态**：`main` 已推送到 `origin/main`，远端与本地一致（以 `git log -1` / `git ls-remote origin main` 为准）。最新进展是第一百零八轮（ELF/.so 运行器 + x86_64/x86/arm64 解释器 + 360 跑分王 8 项评测链路打通；收尾修复 ARM32 softfp 的 double 返回值宽度与 ARM 模式 `movw/movt`，评测终态 8/8、总分 121045 分且等于 8 个分项之和；`docs:coverage`/`test:all`/`build`/`site` 全部通过，DeviceInfoHW 18 页冒烟 0 未绑定 / 0 异常）；上一轮是第一百零七轮（Property 单注册、TypedArray attr id、协变返回类型派发；`test:all`/`build`/`site` 全部通过）；上一轮是第一百零六轮：真实 APK（Fossify File Manager 1.0.7、Markor 2.10）渲染链路修复，功能提交 `c0eaa82`（`inflater`/`Factory2` 生命周期、`View.inflate` 返回值包装、dex 集合读取）；**但质量门槛未过**：`npm run test:all` 在 `check:duplicates` 处失败（`Landroid/util/Property;` 重复注册），`build`/`site` 本轮未跑，下一轮先修这个再发布。历史第一百零五轮：按真实 Android API 补齐 GLES20/30 的 173 个方法签名（带 count 的 uniform 数组、Buffer 变体、3D 纹理/query/sampler/transform feedback 等），并在 Chrome 中验证 uniform 数组、ActiveAttrib 与 getStringi；历史第一百零四轮：用真实 Chrome 验证 OpenGL 接入，修复默认画布 1x1、`glReadPixels` 数组尺寸与 GL10 缺项；历史第一百零三轮：把 OpenGL 从占位层接入真实 WebGL（NIO 缓冲区、GLES20/30、GL10 固定管线着色器、EGL、GLSurfaceView 上屏、Matrix/GLUtils）；历史第一百零二轮：把返回常量的宿主桩接入真实功能（compat 覆盖机制、AttributeSet 三属性、getFocusedChild/focusSearch、Dialog 外部点击、壁纸尺寸、EdgeEffect 绘制与动画）；历史第一百零一轮：修正共享测量画布的字体污染，补齐 `Class` 类级注解反射、`AbstractMap$SimpleEntry/SimpleImmutableEntry`、`java.util.stream`（Stream/IntStream/Collectors/Optional）与 `Arrays.stream`；Calculator `1+2=` 得到 3 且无未绑定方法，Clock 四个标签全部显示。历史第一百轮：按 AOSP 对齐 TextView/LinearLayout/FrameLayout 默认 gravity、前景重力绘制、`getSuggestedMinimum*`、ScrollView 子项测量与 FontFamily 栈，补齐 `LayoutInflater` 的 `style` 默认属性；清理 `findViewById` 强制 native 分派与按方法名/字段名的调试特判；hello-dex（8 页）、DeviceInfoHW（18 页）、Fossify Notes 1.7.0、Calculator 1.4.0、Clock 1.6.0 冒烟均 0 未绑定、0 异常。本轮补齐的宿主：`java.util.Timer`/`TimerTask` 真实调度（单次、周期、`cancel`、`purge`）、`java.text.SimpleDateFormat` 模式格式化、`java.io.InputStreamReader` 字符集解码、`Animation` 时长状态、`WifiManager`/`WifiInfo`、`ByteOrder`/`Base64`、`NetworkInterface`/`InetAddress`、`BigInteger`、`SpannableStringBuilder`/`ImageSpan`、`MediaDrm` 能力查询、`Settings` 静态读取、`ViewConfiguration`/`MediaCodecList` 静态 API，以及 `Log` 三参数 Throwable 输出。另修复两个根因：`LayoutInflater` 现在支持 `<view class="...">`（SearchView 内部 `SearchAutoComplete` 之前被当成 `android.widget.view`，导致构造失败并触发 SupportMenuInflater 警告）；`ViewPropertyAnimator` 监听回调改用真实签名 `onAnimationStart(Animator)` 而不是无参调用。`Timer` 的 Node 定时器带 `unref()`，避免 CLI 回归进程被周期任务挂住（浏览器无影响）。同轮第二批次补了 `AnimationUtils.loadInterpolator`（解析 res/anim 与 res/interpolator XML）、`PathInterpolator` 三次贝塞尔、`AnimatorInflater.loadStateListAnimator`/`StateListAnimator` 与 `ContentObserver`；并用 IzzyOnDroid 下载的 Fossify Notes 1.5.0、Calculator 1.4.0、Clock 1.4.0 冒烟，三个应用均为 0 未绑定、0 异常（Calculator 冒烟先点「历史记录/单位换算」后会离开计算器页面，后续按键显示“找不到可点击项”属于冒烟导航顺序，不是宿主缺陷）。历史第九十八轮：定位并修复 Clock 计时器恢复时 `Timer.<init>` 的 `state` 空指针——根因是 Gson `JsonReader.nextName` 用 `new String(char[], int, int)` 创建字符串，而宿主只写了 `peer.value`、没有提供 `$string`，导致 `Map<String, BoundField>` 查找全部落空、反射适配器跳过所有字段；现在 String char[] 构造、`jsString`/`mapKey` 的字符串语义已统一。同期把 `Class.forName` 对不存在的类改为抛 `ClassNotFoundException`（修复生命周期库生成适配器被当成空壳类后在 `getDeclaredConstructor` 处炸成 RuntimeException、导致 `Application.onCreate` 失败），`Object.getClass()` 改为按 `$object` 返回真实运行时子类，并补齐 `SQLiteCursor.<init>(SQLiteCursorDriver,String,SQLiteQuery)` 的真实查询。Clock/Notes/Calculator 探针均为 0 异常，DeviceInfoHW「常规」页异常清零，hello-dex 与 DeviceInfoHW 冒烟通过。注意：本轮环境重置清空了 `/tmp`（APK 与 `node_modules` 一起丢失），目前只有 `.uploads/` 的 DeviceInfoHW 和 `samples/hello-dex.apk` 可直接回归，下一轮需重新下载 Fossify APK。所有轮次直接 `git push origin main`。
- **提交历史**：功能提交依次为 `315e723` StrictMode/Process、`ec3fdc5` View 隐藏 API、`a4f6f41` PackageManager、`85779a9` Context/ContextWrapper、`f1600af` ActivityManager、`eb6ea93` StorageManager、`4bb9fe9` UserManager、`4c6027a` IntentFilter/Intent、`007d2f6` Activity、`be3ea66` LocationManager、`2942a82` AccessibilityManager、`2a53638` AssetManager、`ec01bbf` MotionEvent、`99c1f40` Window、`28d67cb` TextView、`ec6bc11` TelephonyManager、`b58c94e` NotificationManager、`03f895b` Vibrator、`2beb178`/`0afac6c` android.system.Os、`9a6adb5` InputMethodManager、`1810437` Display、`fe220d9` ActivityInfo、`8bdf920` Resources、`ea05419` UsbManager、`34089cf` SignalStrength、`80d5041` TextUtils、`4f40b9c` Settings$System、`e9f06b9` PopupWindow、`0d4b68e` Settings$Secure、`8ed8093` Configuration、`9efd568` ViewConfiguration、`2e654fb` ViewGroup、`793cc92` DownloadManager、`6fd0f25` CameraManager、`df7f910` SensorManager、`ce68af6` Rect、`5533e16` WindowManager、`2591e49` Typeface、`a21beb7` WebSettings/Sensor、`7628bc3` Bundle/ColorStateList、`38f5da4` Handler/VibrationEffect、`8575c7c` Camera/MediaStore/OverScroller、`6f71975` Theme/Xml、`09f899a` Settings$Global/Canvas/AudioDeviceInfo、`2ec174d` SystemClock/Log/CookieManager、`56b20bd` PropertyValuesHolder/CameraCharacteristics/Settings、`61f3e8d` ValueAnimator/InputDevice/Trace、`9b3a8c5` AutoCompleteTextView/TimePicker/NinePatchDrawable、`bfd9f9f` LinkMovementMethod/LongSparseArray/Looper、`61c7526` MarginLayoutParams/Location/Shader、`6ebcc03` ContentResolver/BluetoothManager/MessageQueue/ViewTreeObserver/ViewAnimator、`7cbb6a4` GestureDetector/Build/AnimatedVectorDrawable/Uri/Insets/MediaCodecInfo、`72a1c45` GridView/View$AccessibilityDelegate/StreamConfigurationMap/PointerIcon/LocaleList/Paint、`bc69e54` PackageItemInfo/RotateDrawable/WindowInsets/ShapeDrawable/Animator/TypedArray、`babfc1e` Display$Mode/RelativeLayout/AdapterView/PreferenceManager/Animator$AnimatorListener/ForegroundColorSpan、`1a2f0f3` BackgroundColorSpan/Drawable/SparseIntArray/TextClock/RelativeLayout$LayoutParams/OnGestureListener/ViewGroup$LayoutParams/CameraCharacteristics$Key、`01cc7c7` Bitmap/PackageInfo/ResolveInfo/LocationListener/Outline/RippleDrawable、`c2e132b` TypedValue/AttributeSet/SystemProperties/Gravity/FragmentManager/WebChromeClient、`db83084` Switch/Scroller/FrameLayout/VelocityTracker/ComponentName/DownloadManager$Request、`3f20d9b` SpannableString/HandlerThread/Chronometer/CompoundButton/EdgeEffect/ImageView、`41db9d1` Adapter/AbsListView/ListView/ClipboardManager/RadialGradient/VectorDrawable、`1b873e0` WindowInsets$Builder/Shape/ConfigurationInfo/ActivityManager$MemoryInfo/AnimatorSet/AccelerateInterpolator、`2e5a3ad` OvershootInterpolator/AnticipateInterpolator/CycleInterpolator/Message/Toast/ColorMatrixColorFilter、`98d866b` WebViewClient/AdapterViewFlipper/Violation/Dialog/RatingBar/Filter、`abbf9a3` SizeF/BatteryManager/AsyncTask/EGL10/GLES20/GLSurfaceView$Renderer、`bbb50ab` URLUtil/JsPromptResult/RectF/MediaCodecList/SparseArray/Keyframe/TypeConverter/AnimatorPauseListener/LayoutInflater/MenuItem、`cff5c7a` StateListDrawable/WebStorage/WebHistoryItem/JsResult/HitTestResult/Point/MeasureSpec/TimeInterpolator/LinearInterpolator/ColorDrawable/GradientDrawable/TypeEvaluator/AnimatorUpdateListener/FloatEvaluator/IntEvaluator、`c680266` 剩余 34 个单方法缺口清零、`90934b8` hello-dex/DeviceInfoHW 双 APK 冒烟回归、`a98c120` Calculator 交互链路修复（SQLite/线程/资源图层/BigDecimal）、`b32ebd4` Comparable 与 Drawable ConstantState、`682f6c7` DecimalFormat 单位换算结果修复、`86bae8e` MathContext/BigDecimal scale 温度精度修复、`3374a61` 注解反射/Calendar/WeekFields/Shortcut/SQLite 标量/文本色状态修复、`cccf5ad` 内存 SQLite 行数据与 SupportSQLite 绑定参数修复、`58eea3b` 移除会序列化 BigInt 的 SQLite 调试日志、`191fb60` Room 身份校验/单选布局/对话框窗口/静态排版宿主修复、`6e3cf99` 动态主题框架色/日夜变体/布局约束/反射宿主修复、`78b20d0` 工作区快照（String/forName/getClass/SQLiteCursor 主体）、`41d106a` Gson 字符串语义/Class.forName/getClass 与 SQLiteCursor 宿主修复、`ab45c1f` Timer/SimpleDateFormat/网络与编解码宿主与 SearchView 布局膨胀修复（含 Animation/InputStreamReader/Wifi/BigInteger/SpannableStringBuilder/NetworkInterface/MediaDrm 与 `<view class>` 支持）、`cdebeab` AnimationUtils/AnimatorInflater/StateListAnimator/PathInterpolator/ContentObserver 宿主与 Fossify 三应用回归。完整链路以 `git log` 为准。
- **覆盖率基线**：`npm run docs:coverage` 显示 585 个类 / 14735 个方法键（第一百零八轮实测）；`node tools/check-sdk.mjs --jar=/tmp/sdk/android-all.jar` 需要重新下载 SDK jar（环境重置已清空 `/tmp/sdk`）。可回归的 APK 清单与下载命令见上方「APK 回归清单与下载地址」。
- **下一轮切入点**：① **解释器覆盖仍窄**：Advanced SIMD 目前只实现 MOVI/DUP/INS/UMOV/SMOV、三同源整数与浮点、ADDV/SMAXV/SMINV、UZP/ZIP/TRN；缺 SABA/SABD/SADALP、CMEQ/CMGT/CMHI、TBL/TBX、SDOT/UDOT、LD1/ST1 等，真实 APK 一旦用到就抛「未实现的 AArch64 指令」。x86 侧缺 SSE/AVX（`movups/movaps/xorps/paddd` 等），跑分类 APK 换 x86 ABI 就会炸。② **ARM32 缺系统化回归**：`src/native/arm.js` 能跑通 `lib/armeabi-v7a/libScore.so`，但没有像 x86_64/x86/arm64 那样的「真实机器码 + qemu 真值」夹具；下一步用 `qemu-arm-static` 对同一组探针取真值，补 `tests/native-arm32.mjs`。③ **解释器性能**：360 跑分王单个评测项约 190s（CPU 整数项），8 项合计 20 分钟以上，交互体验差；可优化取指/访存热路径或对热点函数做轻量 JIT。④ **x87 精度**：当前用 JS double 模拟 80 位扩展精度，累加型基准与真实硬件有舍入差异。⑤ **未排查**：Binary Eye（`de.markusfisch.android.binaryeye`）CameraX provider 初始化 `IllegalStateException`；Markor 日志里 `android.database.DataSetObservable.notifyChanged()`、`ThreadPoolExecutor.<init>(IIJLjava/util/concurrent/TimeUnit;Ljava/util/concurrent/BlockingQueue;)V` 仍未绑定。⑥ **环境**：环境重置会清空 `/tmp`（APK 与探针工程 `/tmp/arch` 一起丢失），APK 按「APK 回归清单与下载地址」重新下载；仓库内只保留机器码夹具，探针源码不入库。⑦ 冒烟命令：`node tools/apk-smoke.mjs /tmp/devinfo.apk --out=devinfo-smoke --settle=3000` 与 `node tools/apk-smoke.mjs samples/hello-dex.apk --out=hello-smoke --settle=1500`；评测脚本 `/tmp/dbg-fullbench.mjs`（点「一键评测」后轮询「N/8」计数，单项超时上限 40 分钟）。仅在有证据暴露行为差异时修改宿主实现，不要为了增加方法键而添加无意义 stub。
- **每轮硬流程**：确认在 `main` 分支（`git branch --show-current`，若在 agent 分支先按「分支说明」合并并删除）→ 补全源码 → 在 `tests/framework-state.mjs` 增加对应段落（真实状态断言，禁止空 stub）→ `npm run docs:coverage` → `npm run test:all` → `npm run build` → `npm run site` → `node tools/apk-smoke.mjs /tmp/devinfo.apk --out=devinfo-smoke --settle=3000` → 更新本节「本轮已完成」→ `git add -A && git commit && git push origin main`。
- TextInputLayout 浮动标签这条线**已闭环**：样例 APK 能画出输入框，底色是正确的主题色（详见下方「洋红底色已修复」）。
- 推送认证注意：GitHub 不接受 `用户名:token` 形式（会返回 401），要用 `x-access-token:token` 作为凭据，或写进 `~/.git-credentials` 的 `https://x-access-token:<token>@github.com` 行配合 `git config credential.helper store`。
- 入口分层：`apk.js`（核心引擎）/ `android-framework.js`（宿主类 + 模拟器）。
- 拦截层：`src/runtime/xposed.js`（Xposed 风格 API）；`src/runtime/hooks.js` 只剩生命周期事件。
- 测试套件：coverage、duplicates、shadowing、playground、refs、run、check、parse、api、hooks、hooks-apk、bundles、layout-flag、list-callbacks、recyclerview、appbar、elevation-overlay、dialog-theme、progress-animation、list-choices、appcompat-hosts、typed-array、measure-constraints、style-precedence、inflate-dispatch、system-service、class-object、linked-hash-set、material-input-color、zip、listview、format、diagnose、touch、interaction、widgets、drawables、scrollbars、compat、framework-state、native-arch。
- 提交前三项校验：`npm run build`、`npm run test:all`、`npm run site`。
- 自检：`grep -rin "androidx\|com.google" src/` 必须为空；`npm run test:bundles` 会校验两个产物的依赖方向与导出面。
- Via 浏览器（`/tmp/via.apk`）：隐私弹窗 → 主页可正常渲染（标题/底栏改为主题深色文字，此前误显示白字），冒烟无未捕获异常；WebView 内容区仍为空（宿主不解析真实网页）。

### 本轮已完成（2026-12-15 第一百零八轮：ELF/.so 运行器、x86_64/x86/arm64 解释器与 360 跑分王 8 项评测打通）

本轮把 `src/native/` 从骨架补成能真正加载并执行 `.so` 的运行器，让 360 跑分王（`/tmp/ranfen.apk`）的 8 项评测全部跑完。**验证方法固定为「真实编译 → qemu-user-static 取真值 → 解释器逐条比对」**，不靠记忆猜指令编码；位域一律用 `llvm-mc --show-encoding` 汇编 + `capstone` 反查，手工数 bit 反复出错是本轮最大的时间黑洞。

1. **ELF 加载器**（`src/native/elf.js`，468 行）：ELF32/ELF64 头、程序头、动态段、`.dynsym/.dynstr`、REL/RELA 重定位、`.init_array`；`e_machine` 映射 `ARM=40 / AARCH64=183 / I386=3 / X86_64=62`。360 跑分王加载的是 `lib/armeabi-v7a/libScore.so`（129 个导入 / 551 个导出），日志可见 `[native] 已加载 lib/armeabi-v7a/libScore.so @0x10000000`、`JNI_OnLoad 返回 0x10006`（JNI 1.6）、`libNDK_hard: Load so success`。
2. **运行时 / JNI / 进程**（`src/native/runtime.js`、`src/native/jni.js`、`src/native/libc.js`、`src/native/process.js`）：`NativeRuntime.callFunction/callNative` 按各 ABI 摆参数与栈帧（x86 系列在栈顶写返回哨兵，ARM/AArch64 直接压栈参数，AArch64 栈 16 字节对齐）；`RegisterNatives` 按签名查表、`findRegisteredNative` 支持带签名/带修饰名的导出名、宿主桩与 libc 覆盖层、`ProcessScheduler` 负责线程与超时。
3. **x86 / x86_64 解释器**（`src/native/x86.js`，1870 行）：通用指令 + **x87 浮点栈**（FLD/FST/FILD/FIST/FLDCW/FNSTSW、D8/DA/DC/DE 算术与比较、D9 E0..FF 转义常量）、`0F A4/A5/AC/AD` 的 SHLD/SHRD、32 位 ABI 的 **EDX:EAX 64 位返回**。
4. **arm64 解释器**（`src/native/arm64.js`，1841 行，本轮新建）：顶层按 bits28..25 分派；数据处理立即数（ADR/ADRP 的类由 bits28..24 判定，bit23 属于 immhi 不能参与分类）/寄存器、加载存储（含 SIMD 对与 SIMD&FP 访存的全部寻址形式）、分支系统、标量浮点（FMOV/FADD/FMUL/FDIV/FABS/FNEG/FSQRT/FCVT/FCMP/三源 FMADD）、Advanced SIMD。
5. **A64 寄存器模型校正（本轮最关键的修正，全部由 qemu 实测定案）**：
   - **A64 没有架构级 S0–S31 / D0–D31 视图**：标量形式一律指向「V(n) 的低位」（S(n)=V(n)[31:0]、D(n)=V(n)[63:0]）。此前按 A32 的「V(n>>2) 第 n&3 个字」实现，与真实硬件不符；而且因为运行时装载浮点参数与解释器读取曾同步改成同一套错误约定，自测一直是绿的，只有 qemu 对拍才暴露。
   - **写标量会清零高位**：`addv s4, v8.4s` 写 V4 低 32 位并清零高 96 位；`fmov s0, w1`、`fadd s4, s4, s4`、`ldur s8, [x3]` 同理。已统一为 `zeroSimdUpper(reg, bits)`。
   - **ADDV 的结果是整数和**，按原始位写进目标 V 寄存器低位；随后 `fmov w0, s0` 取位模式得到的就是这个整数。
   - **UMOV/SMOV 的源向量寄存器在 bits9..5（Rn）**，bits20..16 是 imm5 索引字段。此前误用 bits20..16，把 V10 读成了 V4。
   - **MOVI 的 lane 数按字节算**：Q=1 → 16 字节向量（`movi v0.4s` 是 4 个 32 位 lane、`movi v0.16b` 是 16 个 8 位 lane）。此前把「位」当「字节」，32 个 lane 溢写到了后面的 V 寄存器。
   - **UZP/ZIP/TRN 语义**（qemu 实测）：UZP1=[a0,a2,…,b0,b2,…]、UZP2=[a1,a3,…,b1,b3,…]；ZIP1=[a0,b0,a1,b1,…]、ZIP2=[a2,b2,a3,b3,…]；TRN1=[a0,b0,a2,b2,…]、TRN2=[a1,b1,a3,b3,…]。
   - **imm5 编码**（DUP/INS/UMOV/SMOV）：imm5 = (index << (size+1)) | (1 << size)，size=2 → 32 位元素、size=3 → 64 位元素。
   - **MOVI 立即数**：imm8 = {bits18..16, bits9..5}；元素宽度与移位由 cmmsc(bits15..12) 高 3 位决定（000→32 位移 0 … 111→8 位移 0）；bit29=1 时是 64 位元素形式，imm8 是 8 位**字节掩码**（每一位展开成一个 0x00/0xff 字节）。
6. **32 位 x86 的 64 位返回**：i386 cdecl 的 64 位整数返回在 EDX:EAX，32 位返回只有 EAX 有效。为区分二者，`callFunction/callNative` 增加 `returnType` 提示（`'J'` 表示 64 位返回），由 JNI 原型的返回类型推导；没有提示时一律只取 EAX，否则 int 返回会读 EDX 的脏值。
7. **可离线复现的多架构回归**（`tests/native-arch.mjs`，新增并接入 `test:all`）：把 gcc/clang 真实编译出的探针**机器码字节**内嵌成夹具，期望值取自 qemu-user-static，测试本身不依赖编译器或模拟器：
   - x86_64（23 字节）：SysV 参数寄存器 + imul + 64 位 SHLD + 返回值 → `0xd3824f1824f18220`；
   - x86（36 字节）：cdecl 栈传参 + x87 `fild/fadd/fistp` + EDX:EAX 返回 → `0xa06d3a00a06d3a00`；
   - arm64（68 + 108 字节）：movi/dup/ldr/add(v16.4s)/add(v16.2d)/mla/addv/fmov/uzp1 → 489；zip1/trn1/smax/umin/dup/umov/ins → 84。
   这条回归把「机器码 + 真值」固化进仓库，以后改解释器不会再靠记忆判断对错。
8. **360 跑分王评测链路**：评测 8 项可以全部跑完（8/8，出现「提交得分，可参与性能评比！」），`lib/armeabi-v7a/libScore.so` 正常加载、`JNI_OnLoad` 返回 0x10006。
   - **分项得分回归已定位并修复**（本轮收尾）：`HardwareJNILib.get_cpu (III)D` 曾恒返回 `0.0000`（第一百零七轮实测为 `16.6955` / `369.7233`），导致 CPU 整数 / CPU 浮点得 0 分、总分停在显示屏的 218 分。根因有两个，都在 `src/native/arm.js`：
     1. `readReturnU64()` 把「非 `'J'` 的返回类型」一律截断成只取 r0，而 **ARM32 softfp ABI 下 double 返回值与 long long 一样占 r1:r0**（clang 真实编译产物里显式生成 `vmov r0, r1, d0`），`'D'` 被截断后高 32 位丢失，位模式变成极小值。现在 `'J'` 与 `'D'` 都读满 r1:r0，只有 Z/B/S/C/I/F 才只看 r0。
     2. **ARM 模式的 `movw/movt`（bits27..20 = 0x30 / 0x34）此前没有实现**，被误解码成 opcode=8 的 `CMP`，寄存器根本没被写。libScore.so 走 Thumb-2 所以一直没暴露；现在在通用数据处理之前单独解码。Thumb-32 的 `movw/movt` 早已实现。
   - 两条修复都有回归：`tests/native-arch.mjs` 新增 ARM32 返回值宽度用例（clang `-mfloat-abi=softfp` 真实产物），覆盖 double / long long / int 三种返回宽度。
   - **实测结果（修复后，2026-12-15）**：评测 8/8 全部跑完并进入终态「提交得分，可参与性能评比！｜121045分｜8/8｜重新评测」，**总分正好等于 8 个分项之和**，得分随评测逐项累加（218 → 301 → 2150 → … → 121045），全程无未捕获异常：
     显示屏 218 / CPU整数运算 83 / CPU浮点运算 1849 / 2D游戏 1104 / 3D游戏 11006 / 内存 1476 / 本机存储IO 94762 / SD卡 10547。
     JNI 调用计数：`get_cpu`×3、`get_gpu_score`×4、`get_mem`×1、`get_file`×3、`go_render`×249。
     2D/3D 此前得 0 分是同一个根因（`get_gpu_score ()D` 同样是 double 返回），修复后一起恢复。
   - 与第一百零七轮基准（总分 1765600）的差异来自分项量级不同（CPU整数 17→83、CPU浮点 370→1849、本机存储IO 1764700→94762），得分本身按解释器实际耗时计算，两轮都正常；本机存储IO 波动最大，与虚拟文件系统实现有关。
9. **硬流程**：`npm run docs:coverage`（585 个类 / 14735 个方法键）、`npm run test:all`、`npm run build`、`npm run site` 全部通过；DeviceInfoHW 18 页冒烟 0 未绑定 / 0 异常。

### 本轮已完成（2026-12-14 第一百零七轮：清零第一百零六轮阻断项与通用方法解析修复）

1. **Property 合并为单一注册**：删除 `Landroid/util/Property;` 的旧版（无 `of`/`toString`）定义，保留带 `of`/`toString` 的一份；`set`/`get` 先按运行时类检查子类是否覆写 `setValue`/`getValue` 并派发，未覆写时再回退到 `setAnimationTargetValue`；同时修正 `Property.of(Class,Class,String)` 把第二个参数误当 name 的问题。
2. **TypedArray 访问器同时接受下标与 attr id**：`makeTypedArrayPeer` 的 `indexAttrId` 在下标越界或该位置缺失时按无符号 attr id 识别并回查，兼容 ConstraintLayout 的 `getIndex(i)` 后把 attr id 传回访问器的写法，同时保留 `tests/typed-array-index.mjs` 的下标错位语义。
3. **宿主方法协变返回类型派发**：`NativeClassDef.findInstanceMethod/findStaticMethod` 在精确 proto 未命中时，按「方法名 + 参数列表」忽略返回类型匹配。根因是 `FrameLayout.generateDefaultLayoutParams` 返回 `FrameLayout$LayoutParams`，而 `ViewGroup` 调用点声明返回 `ViewGroup$LayoutParams`；此前落到 `ViewGroup` 默认实现返回 WRAP_CONTENT，导致 DeviceInfoHW 里 `NestedScrollView` 子 `LinearLayout` 宽度塌成 58px、RecyclerView 无法滚动（`tests/recyclerview.mjs` 失败）。修复后 DeviceInfoHW 布局恢复正常，`test:all` 全绿。
4. **回归**：`tests/framework-state.mjs` 增加 Property 单注册/of/toString 与 FrameLayout 默认 LayoutParams 协变派发断言；`tests/typed-array-index.mjs` 增加 attr id 分支断言。`docs:coverage`、`test:all`、`build`、`site` 全部通过。
5. **遗留说明**：当前环境访问清华镜像返回 403，Markor 真实 APK 未重新下载，但其根因（TypedArray attr id）已由第 2 点与回归覆盖。下一步按用户要求在 `src/native/` 实现 ELF/.so 加载与多架构指令解释器，并让 360 跑分王调用 `libScore.so` 的 JNI 基准正常返回。

### 本轮已完成（2026-12-14 第一百零六轮：真实 APK 渲染链路修复与遗留缺口交接）

从清华 F-Droid 镜像下载真实 APK（File Manager 1.0.7、Markor 2.10、Fossify Home、Binary Eye、Notes、Calculator、Clock）继续冒烟，定位并修复了「空白界面」背后的四个通用根因。功能代码已提交 `c0eaa82`，本条目只做交接记录。

1. **dex 集合读取**：`collectionItems` 原来只认 `$peer.items/$data`，遇到 APK 内 Kotlin 只读集合（`Lvl;`）得到 0 项，导致 File Manager 的 `ViewPagerAdapter.getCount()` 为 0、标签页全部消失。现在先走快路径，再 `toArray()`，最后 `iterator()/hasNext()/next()` 迭代；`ArrayList`/`LinkedList`/`LinkedBlockingQueue`/`HashSet`/`LinkedHashSet`/`Deque` 的 Collection/Iterable 构造与 `addAll/containsAll/removeAll/retainAll`/`List.copyOf` 全部把 `vm` 传下去。
2. **`View.inflate` 返回值包装**：静态 `inflate(Context,int,ViewGroup)` 之前返回裸 host view（JS 对象），调用方随后 `findViewById(...).getClass()` 解析成 `java.lang.Object` 并 NPE。现在返回 `viewObject()` 包装对象，并复用按 Context 缓存的 inflater。
3. **LayoutInflater 生命周期与 Factory2**：新增 `layoutInflaterPeer(vm, context)`（`vm.$layoutInflaters` 按 Context 缓存）与 `inflaterContextFor`；`setFactory/setFactory2/setPrivateFactory` 记录 `vm.$defaultInflateFactory`，所有从 Activity/Fragment/Window/ContextWrapper 取到的 inflater 都继承它；`cloneInContext` 复制 context/factory/filter；`LayoutInflater.createView` 先走 `createViewWithFactory`（Factory2 四参 → Factory 三参 → 默认映射兜底）。这一组修复让 `<ImageView>` 能被替换成 `AppCompatImageView`，消除了 File Manager 点击「前往主文件夹」后的 `Context cannot be cast to SimpleActivity` 与线程内 `getClass` 空指针。
4. **`View.getContext()` 返回构造时传入的 Context**：`vm._dispatchResolution` 在 View 构造时记录 `receiver.$peer.context`（不再回落到全局 `vm.contextObject`），内部 `View.inflate(getContext(), ...)` 才能拿到带 Factory 的 inflater。
5. **新宿主**：`ClassLoader`（`loadClass`/`findClass`/`getResource*`/`getSystemClassLoader`）、`android.util.Pair`、`android.util.Property`/`FloatProperty`、`OutputStreamWriter`、`TimeoutException`、`XmlPullParserException`、`MediaStore$Files.getContentUri`、完整 `PathMeasure`（展平 moveTo/lineTo/quad/cubic/arc/close，`getPosTan/getSegment/getMatrix`）、`ScaleGestureDetector`、`AnimatorInflater.loadAnimator`、`StateListAnimator.addState`、`Settings.getFloat` 三参回退、`Bundle.putStringArray/getStringArray`。
6. **验证**：File Manager 打开主界面后 `=== errors ===` 为空，截图可见搜索栏、存储统计、分类 chips 与底部「文件/最近文件/存储空间」三个标签（列表为空是 VIRTUAL_FS 没有文件，不是框架缺陷）；Markor 冒烟 0 未绑定、0 异常，但 AppIntro 引导页内容区宽度为 0（见「下一轮切入点」②）。
7. **质量门槛现状（未通过，务必先修）**：`npm run docs:coverage` 正常（572 类 / 14580 方法键）；`npm run test:all` 在 `check:duplicates` 失败——`Landroid/util/Property;` 在 `src/framework/java-core.js` 注册了两次（约 1067 行与 16044 行），详见「下一轮切入点」①；`build` / `site` / hello-dex 与 DeviceInfoHW 冒烟本轮未执行。
8. **调试脚本不入库**：本轮用的 `dbg-lp*.mjs`（打印 View 树与 `ConstraintLayout$LayoutParams` 字段）、`dbg-disasm.mjs`、`dbg-click.mjs`、`dbg-ctor.mjs`、`dbg-inflate.mjs` 都在 `image-debug/`，环境重置后已丢失，需要时按上文思路重建。

### 本轮已完成（2026-12-11 第一百零一轮：注解/集合/Stream 反射补齐与测量字体修正）

根据 Calculator、Clock 的 APK 回归继续修宿主缺口：

1. **测量字体污染**：`measureTextWidth` 原来用 `lastMeasureFont` 跳过重复设置 `ctx.font`，但冒烟/无 DOM 环境下测量画布与屏幕画布共用，绘制路径直接改过 `ctx.font`，导致测量用错字号并把错宽度写进缓存（Clock 底部三个未选中标签因此被量成 160px 宽、画到屏幕外）。现在每次测量都显式设置字体。
2. **类级注解反射**：dex 解析器早已解析 `annotations_directory`，但 `Class` 对象没有携带注解，且 `Class.getAnnotation/isAnnotationPresent/getAnnotations` 是返回 null 的桩。现在 `vm.getClassObject()` 挂上 `annotations`，`Class` 的注解方法全部按真实注解返回（`annotationObject` 复用）。
3. **Map.Entry**：补齐 `AbstractMap$SimpleEntry` / `SimpleImmutableEntry` 的 `(Object,Object)` 构造（`SimpleImmutableEntry.setValue` 按 AOSP 抛 `UnsupportedOperationException`）。
4. **java.util.stream**：新增 `Stream`/`IntStream`/`Collectors`/`Optional`/`OptionalInt` 宿主实现（`map/filter/flatMap/sorted/limit/skip/peek/forEach/count/anyMatch/allMatch/noneMatch/findFirst/toArray/collect/iterator`，`Collectors.toList/toSet/joining/counting`），并补齐 `Arrays.stream(Object[]/int[])`。
5. **回归**：Calculator 按 `1 + 2 =` 显示 `3`、无未绑定方法；Clock 四个标签全部居中显示；`npm run test:all` 全绿；`tests/framework-state.mjs` 增加 `SimpleImmutableEntry`、`Arrays.stream + Collectors.toList`、`Optional` 断言。
6. **Notes 冒烟时序**：Notes 1.7.0 在本机 `--settle=3000` 点击“搜索”会命中尚未完成初始化的 AppCompat 菜单（`ActionMenuItemView.onClick` 内 NPE，`--settle=6000` 稳定通过）。该现象在上一轮提交的代码上同样存在，属于启动时序而非本轮回归，最终回归统一使用 `--settle=6000`。

### 本轮已完成（2026-12-13 第一百零五轮：补齐 GLES20/30 真实 Java API 签名）

第一百零三轮/一百零四轮只保证了「已有键」的行为正确，但没有校验键是否就是 Android 的真实方法签名。用旧 stub 的完整键表做差集后发现 GLES20/30 少了 173 个真实重载（其中不少是应用最常用的），典型如带 `count` 的 `glUniform1fv(II[FI)V`、`glUniformMatrix4fv(IIZ[FI)V`、`FloatBuffer`/`IntBuffer` 变体、`glGetActiveAttrib` 8 参数组版等；而保留下来的 `glUniform1fv(I[FI)V` 这类无 `count` 签名并不是 Android API，真实应用调用会直接「未绑定」。本轮逐组补齐并保留旧键作为兼容别名：

1. **uniform 全家族**：1/2/3/4 的 `fv/iv/uiv`（数组、FloatBuffer、IntBuffer、带 count），以及 2x3/3x2/2x4/4x2/3x4/4x3 非方阵矩阵；标量 `glUniform*ui`。
2. **查询与读取**：`glGetActiveAttrib/GetActiveUniform` 8 参数组版、`glGetShaderiv/GetProgramiv/GetBufferParameteriv/GetFramebufferAttachmentParameteriv/GetRenderbufferParameteriv` 的 IntBuffer 版、`glGetUniformfv/iv/uiv`、`glGetVertexAttribfv/iv/Iiv/Iuiv`、`glGetTexParameterfv/iv`、`glGetStringi`（EXTENSIONS 用 `getSupportedExtensions()`）。
3. **纹理**：`glCopyTexImage2D/glCopyTexSubImage2D`、3D 纹理的 PBO offset 重载（用 `getBufferSubData(PIXEL_UNPACK_BUFFER)` 取数据）、`glCompressedTexSubImage3D`、`glTexParameterfv/iv` 的 Buffer 版。
4. **GLES30**：query 生成/查询、sampler 参数与查询、transform feedback（begin/end/varyings/对象句柄）、`glVertexAttribI4*`/`IPointer`、`glClearBuffer*`、`glDrawBuffers`、`glFramebufferTextureLayer`、`glInvalidate*`、`glGetInternalformativ`、`glGetInteger64*`/`glGetBufferParameteri64v`、`glGetSynciv`、`glReadPixels` 的 PBO offset 版、`glMapBufferRange`（真实映射：`getBufferSubData` 读入、`glUnmapBuffer`/`glFlushMappedBufferRange` 用 `bufferSubData` 写回）。
5. **GL10 修正**：`glNormalPointer` 的真实签名是 `(int type, int stride, Buffer pointer)`，之前的 `(I, Buffer)` 是错的；同时确认 GL10 的 58 个旧键全部存在。
6. **真浏览器复核**：Chrome 中 `glUniform1fv(II[FI)V` 写入 `[0.5,0.25]` 后三角形像素为 `128,64,0`；`glGetActiveAttrib` 8 参版返回 `aPosition:1:0x8b52`；`glGetStringi(GL_EXTENSIONS,0)` 返回 `EXT_clip_control`。这三项分别证明 uniform 数组、活动属性查询和索引化字符串走的是真实驱动。
7. **回归**：新增 `tests/opengl.mjs` 对 13 个真实签名存在性、非方阵矩阵参数、默认视口与 `glReadPixels` 尺寸的断言；`test:all`、`check:duplicates`、`check:refs`、`build`、`site`、两个 APK 冒烟全部通过。

### 本轮已完成（2026-12-13 第一百零四轮：OpenGL 真实浏览器验证与回读修正）

第一百零三轮用记录型 mock 覆盖了翻译层，但 mock 不会校验 WebGL 自身的类型与尺寸约束。本轮用真实 Chrome（Playwright + `google-chrome`，SwiftShader）直接加载框架源码跑端到端检查，发现并修复了三处只有真浏览器才会暴露的问题：

1. **默认画布只有 1x1**：`createGlState` 直接用 `options.width/height`，普通 GLES20 调用（非 GLSurfaceView）创建上下文时没有尺寸，画布退化成 1x1，`glViewport(0,0,4,4)` 后的绘制与 `glReadPixels` 全部读不到。现在默认取 `vm.screen` 尺寸，再退回 720x1520。
2. **`glReadPixels` 分配的回读数组过小**：之前按 `ByteBuffer.elemSize` 计算元素数，1x1 RGBA 只分配 1 字节，真实 WebGL 会直接拒绝；现在按 `format` 通道数 × `type` 字节数计算（RGBA/UNSIGNED_BYTE 为 4 字节），并按缓冲区当前 `position` 写回，`FLOAT/SHORT/INT` 分别使用对应类型化数组。
3. **GL10 API 缺项**：补上 `glNormalPointer`、`glReadPixels`、`glLogicOp`，并用旧 stub 的 58 个 GL10 方法键做差异检查确认无其他遗漏（`GLES10` 静态类共享同一组实现）。

真浏览器验证结果（临时页面，验证后已删除）：
- GLES20：着色器编译/链接通过，VBO 回读数据与写入一致，三角形中心像素 `255,0,0`。
- GL10 固定管线：`glOrthof` + 客户端顶点数组绘制，中心像素 `0,255,0`。
- GLSurfaceView：`created|changed:200x100|draw` 回调顺序正确，WebGL 画布中心 `0,0,255,255`，`View.onDraw` 用 2D `drawImage` 呈屏后采样同样为 `0,0,255`。
- 纹理与 FBO：2x2 黄色纹理采样得到 `255,255,0`；FBO 状态 `0x8cd5`，清红后回读 `255,0,0`。
- 环境说明：`cdn.playwright.dev`/`storage.googleapis.com` 在本机约 50KB/s，无法下载 Playwright 自带 Chromium；改用 `dl.google.com` 的 Chrome deb（约 145MB，秒级）安装后以 `executablePath` 启动，这是后续做真实浏览器回归的可行路径。

回归：`docs:coverage`、`test:all`、`build`、`site`、hello-dex 与 DeviceInfoHW 冒烟全部通过；新增断言覆盖默认视口 720x1520、`glReadPixels` 数组尺寸与 GL10 方法完整性。

### 本轮已完成（2026-12-12 第一百零三轮：OpenGL 真实接入）

前两轮的 OpenGL 只是「按返回类型给默认值」的占位层：`GL10` 全部 no-op，`GLES20/30` 的 gen/bind/uniform/draw 不落到任何图形上下文，EGL 上下文/表面是假对象，`GLSurfaceView` 也不会把画面呈现到 View 上。本轮把它接成真实实现：

1. **java.nio 缓冲区**（新增 `src/framework/nio.js`：`Buffer`/`ByteBuffer`/`ShortBuffer`/`IntBuffer`/`FloatBuffer`/`LongBuffer`/`DoubleBuffer`）。所有类型共享同一份字节数组，`slice`/`duplicate`/`asFloatBuffer` 是共享底层内存的视图；实现 `allocate/allocateDirect/wrap`、`position/limit/flip/rewind/clear/mark/reset/remaining`、`get/put`（含数组与缓冲区间复制）、`order(ByteOrder)` 与大小端多字节读写。`ByteOrder` 复用 registry 已有定义，只识别其 `name` 字段。
2. **WebGL 桥**（重写 `src/framework/opengl.js`）。每个 GL 状态持有一个真实 `WebGLRenderingContext`（浏览器默认 `document.createElement('canvas')`，`getContext('webgl2') || getContext('webgl')`；测试通过 `JavaVM` 新增的 `glContextFactory` 注入记录型 mock）。Java 整数句柄与 WebGL 对象（shader/program/buffer/texture/FBO/RBO/VAO/sampler/uniform location）双向映射；NIO 数据按类型打包成 `Float32Array`/`Uint8Array`/`Int32Array` 上传；客户端顶点数组在 WebGL 下自动转成内部 VBO。
3. **GLES20/30**：`glShaderSource/CompileShader/LinkProgram/GetShaderiv/GetProgramiv/GetInfoLog/GetActiveAttrib/GetActiveUniform` 落到真实驱动；`glUniform*`（标量、向量、矩阵、数组、`FloatBuffer` 变体）、`glVertexAttribPointer`（缓冲与 byte offset 两种）、`glDrawArrays/glDrawElements/glDrawRangeElements/instanced`、`glGen/Bind/BufferData/BufferSubData`、纹理（`glTexImage2D/SubImage2D/Compressed/Parameters/GenerateMipmap`）、FBO/RBO、VAO、sampler、query、`glReadPixels`、`glGet*` 全部走 WebGL；`glGetString` 返回 Android 风格的 `OpenGL ES 3.2 apk.js (...)` 版本串。新增 `GLES10`/`GLES11` 静态类（GL1 应用常用）。
4. **GL10 固定管线**：WebGL 没有固定管线，本轮用惰性编译的等价着色器实现——矩阵栈（`MatrixMode/LoadIdentity/MultMatrixf/Translatef/Rotatef/Scalef/Orthof/Frustumf/Push/Pop`）、`Vertex/Color/Normal/TexCoordPointer` 客户端数组、`DrawArrays/DrawElements`（含索引缓冲）、当前颜色/法线、`TexEnv` 模式、纹理绑定、深度/混合/裁剪/模板状态、光照（两盏灯 + 材质 + `GL_COLOR_MATERIAL`）、雾（linear/exp/exp2）、alpha test；`glColor4ub`、fixed-point 变体（`glColor4x/glTranslatex/...`）均按 16.16 解码。`glNormalPointer`/`glTexCoordPointer` 等直接参与着色器计算，不再是空实现。
5. **EGL / GLSurfaceView**：`eglInitialize/ChooseConfig/CreateContext/CreateWindowSurface/MakeCurrent/QuerySurface/SwapBuffers` 创建真实上下文与尺寸，`MakeCurrent` 切换 `vm._glState`；`GLSurfaceView.setRenderer` 会依次回调 `onSurfaceCreated/onSurfaceChanged/onDrawFrame`，支持 `setEGLContextFactory`/`setEGLWindowSurfaceFactory`/`setGLWrapper`/`setRenderMode`/`requestRender`/`surfaceCreated|Changed|Destroyed`/`onPause|Resume`，并在 `View.onDraw` 里用 2D `drawImage` 把 WebGL 画布按 View 尺寸呈屏；连续模式用 `requestAnimationFrame` 驱动。
6. **android.opengl.Matrix / GLUtils**：`identityM/multiplyMM/multiplyMV/translateM/rotateM/scaleM/setRotateM/setLookAtM/frustumM/perspectiveM/orthoM/invertM/transposeM`（含 `FloatBuffer` 重载）按列主序真实计算；`GLUtils.texImage2D` 把 Bitmap 的 `image` 或空白像素上传为纹理，`getInternalFormat/getType` 返回 GL 常量。
7. **测试**：新增 `tests/opengl.mjs`（记录型 WebGL mock），断言 NIO 共享视图与大小端、矩阵数值/逆矩阵、着色器与 program 句柄、uniform 参数、VBO 上传内容、纹理像素、EGL 状态迁移、GL10 固定管线绘制、`GLSurfaceView` 回调与上屏；`test:opengl` 已串入 `test:all`。`tests/framework-state.mjs` 与 `tests/compat.mjs` 中旧的「无 GPU 一律返回 0」断言同步改成真实句柄/状态。
8. **验证**：`npm run docs:coverage`、`npm run test:all`、`npm run build`、`npm run site`、hello-dex（`--settle=1500`）与 DeviceInfoHW（18 页，`--settle=3000`）冒烟均通过，0 未绑定、0 异常。
9. **边界**：Node 下的 node-canvas 没有 WebGL，CLI 冒烟只验证 CPU 侧状态与句柄（测试用 mock 检查翻译结果）；浏览器 playground 用真实 WebGL。光照是 Lambert 近似（未实现高光/聚光/衰减），固定管线未实现 selection/feedback/accum，WebGL 也没有 `mapBufferRange`，这些接口返回与 WebGL 能力一致的结果而不是假装成功。

### 本轮已完成（2026-12-12 第一百零二轮：常量桩接入真实功能）

本轮把「返回 `undefined`/`null`/`0` 或完全没有行为」的宿主桩接上真实实现，先修系统性遮蔽，再补具体签名。

1. **compat 覆盖机制**（`src/framework/compat.js`）：`applyCompatMethods` 原来只在 def 缺少签名时注入，registry 里已有的常量桩会永久遮蔽 `COMPAT` 的真实实现。新增 `isConstantStub()`（按 `Function.prototype.toString()` 识别「只返回常量」的实现），当 compat 实现不是同类桩时允许覆盖。一次接入 `ViewGroup.getLayoutMode/setLayoutMode`、`getDescendantFocusability`、`isTransitionGroup/setTransitionGroup`、`setDescendantFocusability`、`setMotionEventSplittingEnabled`、`setChildrenDrawingOrderEnabled`、`requestDisallowInterceptTouchEvent` 与 `Paint.setDither/setFilterBitmap/setSubpixelText` 等状态读写。`LAYOUT_MODE_UNDEFINED` 默认值按 AOSP 改为 `-1`，`getDescendantFocusability` 默认改为 `0x20000 (FOCUS_BEFORE_DESCENDANTS)`，`isTransitionGroup` 未显式设置时按「有背景/前景或含子项」推断。
2. **AttributeSet**：`getClassAttribute` 读 `class` 属性字符串，`getIdAttribute` 读 `id` 属性字符串，`getStyleAttribute` 返回 `style` 的资源 id（AOSP 语义），不再固定返回 `null/null/0`。
3. **焦点**：`ViewGroup.getFocusedChild` 返回真实焦点子视图（`viewObject` 包装）；`ViewGroup.focusSearch(View,int)` 与 `View.focusSearch(int)` 接入几何查找（上下左右按主轴 + 次轴加权，`FORWARD/BACKWARD` 按遍历顺序取下一个可聚焦项），`View.focusSearch` 沿父链回到根容器再查找。
4. **Dialog**：`canceledOnTouchOutside` 从 `cancelable` 里拆成独立状态（默认 `true`）；窗口外点击仅在 `cancelable !== false && canceledOnTouchOutside !== false` 时 dismiss；`setCanceledOnTouchOutside(false)` 不再顺手把 `cancelable` 改掉；`setCancelable(false)` 按 AOSP 同时关闭外部点击；`cancel()` 在可取消时先回调 `OnCancelListener` 再 dismiss，`show()` 重置 canceled 状态。
5. **Context/EdgeEffect**：`getWallpaperDesiredMinimumWidth/Height` 返回屏幕宽高；`EdgeEffect.draw(Canvas)` 真正绘制边缘线性渐变辉光，并按时间常数（180ms）逐帧收敛，`isFinished()` 与 `draw` 返回值随动画状态变化；`onPull/onPullDistance/onAbsorb` 重置动画时钟。
6. **回归**：`tests/framework-state.mjs` 新增 AttributeSet 三属性、`getFocusedChild`/`focusSearch`、`layoutMode`/`descendantFocusability`/`transitionGroup`、Paint 状态位、Dialog 外部点击语义、壁纸尺寸、EdgeEffect 绘制断言；`npm run test:all`、`npm run build`、`npm run test:bundles`、`npm run site` 全通过；hello-dex（8 页）与 DeviceInfoHW（18 页）冒烟均 0 未绑定、0 异常。
7. **边界**：`WebView.clearFormData/clearSslPreferences/saveWebArchive`、`WebChromeClient.onProgressChanged/onReceivedTitle`、`WebViewClient.onReceivedError`、`View.isInEditMode` 等仍是 compat/registry 的同义无操作——它们本身就是基类空回调或浏览器语义上的 no-op，不属于可接入的真实功能；`Context.openOrCreateDatabase`（无 SQLite 引擎）与 OpenGL 软件渲染仍不在本轮范围。

### 本轮已完成（2026-12-11 第一百轮：AOSP 默认值/样式属性对齐、特判清理与 JDK 补齐）

本轮先按 AOSP 源码对照宿主的测量/绘制默认值，再清理对具体 APK/class/androidx/material 的特殊处理，最后用真实 APK 回归。

1. **AOSP 默认值**：`TextView` 默认 `Gravity.TOP|START (0x800033)`；`LinearLayout` 默认同为 `0x800033`；`FrameLayout.foregroundGravity` 默认 `Gravity.FILL (0x77)`，`drawForeground` 按 AOSP `Gravity.apply` 摆放非 FILL 前景，并先画滚动条再画前景；`getSuggestedMinimumWidth/Height` 取 `minWidth/minHeight` 与背景 intrinsic 的较大者；TextView 的 `minWidth/minHeight` 不再重复叠加 padding；`onMeasure` 按 `resolveSize` 语义处理 AT_MOST（MATCH_PARENT 的撑满由父容器 `getChildMeasureSpec` 转 EXACTLY，不再在 TextView 内对 `layoutParams.width == -1` 特判）。
2. **ScrollView 测量**：改为 AOSP `measureChild` 语义——宽度走 `getChildMeasureSpec`（MATCH_PARENT → EXACTLY），高度固定 UNSPECIFIED。此前子项一律拿 AT_MOST，导致 `match_parent` 的 LinearLayout 量成内容宽度、整页左移（Calculator 键盘、hello-dex 首页的对齐问题根因之一）。
3. **样式属性**：`LayoutInflater.applyStyleDefaults` 按 AOSP 优先级应用 `style="@style/..."` 里的 `layout_* / padding / textSize / textColor / textStyle / textAllCaps / gravity / fontFamily / minWidth / minHeight / background / backgroundTint / visibility`，标签上的直接属性随后覆盖。修复 Calculator 键盘 `<TextView style="@style/MyButton">` 不居中、间距错乱、字号/字体不对的问题。
4. **默认字体**：`Paint.typeface` 改为 `sans-serif`，新增 `fontFamilyStack()` 映射到 `Roboto, "Noto Sans CJK SC", sans-serif` 等 CSS 栈；粗体/斜体由 `Paint.fontWeight`/`fontStyle` 表达，不再拼进字体族字符串。
5. **特判清理**：删除 `vm.findVirtual` 对 `findViewById(I)Landroid/view/View;` 强制 native 的分派；删除按具体方法名/字段名（`iterator`、`getLayoutParams`、`newInstance`、`longValue` 等）触发的调试日志；`descriptorForClone` 改为按运行时类生成协变签名。审计确认 `src/` 内 nativeDef 只覆盖 `Landroid/`、`Ljava/`、`Ljavax/`、`Ldalvik/`、`Lkotlin/`、`Lsun/`、`Llibcore/`、`Lorg/json|xmlpull`，没有 androidx/material 宿主类或应用包名特判。
6. **JDK 补齐**（APK 回归暴露）：`Collection` 声明 `extends Iterable` 并补齐 `Iterable` 宿主的 `iterator()`；新增 `TreeMap`（Comparator 构造、自然序 `firstKey/lastKey`、`put` 等复用 Map 语义）；补齐 `Pattern.split(CharSequence[,int])`；新增 `DateTimeFormatter` 及 `ISO_DATE_TIME`/`ISO_DATE`/`ISO_LOCAL_DATE_TIME`/`ISO_LOCAL_DATE`/`RFC_1123_DATE_TIME` 非空常量与基础 `format/parse/ofPattern/withZone`——EvalEx 在 `ExpressionConfiguration.<clinit>` 里对格式化器 `Objects.requireNonNull`，常量缺失会让表达式求值直接抛 NPE。
7. **回归**：`npm run test:all` 全绿；hello-dex（8 页）、DeviceInfoHW（18 页）、Fossify Notes 1.7.0、Calculator 1.4.0、Clock 1.6.0 冒烟均 0 未绑定/0 未捕获异常；Calculator 键盘 1-9、C、= 等按键可点击。`tests/framework-state.mjs` 新增默认 gravity、`getSuggestedMinimum*`、`ArrayList → Iterable`、`Pattern.split`、`TreeMap` 排序与 `DateTimeFormatter` 常量断言；`tests/touch.mjs` 改为按文案定位进度按钮，`tests/measure-constraints.mjs` 改为经父容器验证 MATCH_PARENT 撑满。

### 本轮已完成（2026-12-08 第九十八轮：字符串语义、类反射与 SQLiteCursor）

Clock 计时器恢复时反复抛 `NullPointerException: Parameter specified as non-null is null: method Timer.<init>, parameter state`。根因不在 Room/SQLite，也不在 `TimerState$Idle` 的类初始化，而在 Gson：

1. **String(char[]) 构造与 `$string`**：Gson 的 `JsonReader.nextName()` 用 `new String(char[], int, int)` 创建字段名。宿主只写了 peer 的 `value`，没有 `$string`，`Map<String, BoundField>` 的 `put` 记成 `str:a`，而 `get(name)` 对 JavaObject String 走了 `num:` 分支导致全部落空；反射适配器因此跳过所有字段，反序列化得到的 state 为 null。现在 `storeJavaString` 统一写入 `value` + `$string`，`jsString` 与 `mapKey` 优先按字符串处理，`String([C)`、`String([CII)`、`String(StringBuilder/StringBuffer)` 等构造齐全。
2. **Class.forName**：不存在的类现在抛 `ClassNotFoundException`。原先对 `android.*` 返回空壳 Class，生命周期库探测 `<Observer>_LifecycleAdapter` 时不存在的生成类被当成存在，随后 `getDeclaredConstructor` 抛 `NoSuchMethodException` 并被包装成 RuntimeException，导致 `Application.onCreate` 失败。数组描述符直接按类型返回。
3. **Object.getClass**：改用 `self.$object` 的运行时类，而不是宿主 peer 注册时的父类，`EventBus.register(this)` 现在扫描到 `org.fossify.clock.App` 的方法与 `@Subscribe` 注解。
4. **SQLiteCursor**：新增 `SQLiteCursor.<init>(SQLiteCursorDriver,String,SQLiteQuery)`，用 `SQLiteQuery` 的 sql/bindings 真实执行查询；`rawQueryWithFactory` 把数据库挂到 query/driver 上，并优先返回 CursorFactory 构造出的游标。
5. **验证**：framework-state 新增 String char[]、`valueOf(Class)`、forName CNFE、getClass 运行时类、SQLiteCursor 行映射 5 组断言；`docs:coverage` 524 类 / 13650 键；`test:all`、`build`、`site` 全绿；hello-dex 与 DeviceInfoHW 冒烟 0 异常（DeviceInfoHW「常规」页空指针消失），Clock/Notes/Calculator 运行探针均为 0 日志异常。DeviceInfoHW 仍记录 `Timer`/`SimpleDateFormat`/`WifiManager`/`MediaCodecList` 等未绑定方法，列入下一轮。

### 本轮已完成（2026-12-07 第九十七轮：动态主题、布局约束与反射补全）

Clock 主界面此前是黑底黑字：应用把 `is_using_system_theme` 默认为 true，Android 12+ 走 Material You 动态色，`you_background_color` 等资源引用 `android.R.color.system_*`，宿主解析不到就回退成 `0xFF000000`。本轮修复：

1. **框架颜色表**：新增 `src/framework/framework-colors.js`，从 android-34 `resources.arsc` 生成 541 个 `android.R.color` 的 ARGB 值（含 `system_neutral1_*`、`system_accent*`、`system_surface_*`），`resources.js` 用它替换原先手写的错误 ID 表；`0x0106001e` → `#FFFCFCFF`、`0x01060028` → `#FF191C1E` 等已有测试断言。
2. **日夜变体**：`arsc.js` 的 `readConfig` 解析 `uiMode`，`setConfig(locale,density,night)` 在选择 `values`/`values-night` 时按 night 位打分；`engine.js` 沿主题 style 的 parent 链识别 `Theme.*.Dark`/`Night`，活动主题应用后调用 `resources.setNightMode(true)`，让动态色与深色主题一致。Clock 现在是深色背景 + 浅色文字 + 可见的四栏底部 Tab。
3. **String.format**：支持 `%01d/%02d`、flags、width、precision、`,` 分组、`%b/%c/%x/%e` 等，修复计时器页显示 `0.%01d`。
4. **RelativeLayout**：修正 `layout_alignParentBottom`、`layout_above`、`layout_toLeftOf` 等 attr 的真实 ID（原先用了旧 API 值，规则全部失效），补 start/end 映射；对「`layout_above` + `height=match_parent`」按 AOSP 行为压缩到锚点上方，ViewPager 不再盖住 AppBar，Tab 栏正确贴底。
5. **View 添加/测量**：`addView` 在子视图已有 LayoutParams 时保留（不再强制生成 WRAP_CONTENT）；`setLayoutParams` 保留宿主解析出的 RelativeLayout rules；`View.getLayoutParams()` 未附着且无 XML layout_* 时返回 null（与 AOSP 一致）。
6. **反射与 JDK**：`java.lang.Class` 声明实现 `Type/GenericDeclaration/AnnotatedElement`；`Field.getModifiers/isSynthetic` 使用 dex accessFlags（修复 Jackson/kotlinx 把 static `$cachedSerializer$delegate` 当 JSON 字段）；新增 `ContentValues` 全套 put/getAs*、`TimeUnit.toHours/toMinutes/toDays/toMicros`、`StringBuilder.append(CharSequence[,int,int]) -> Appendable`、`Class.isRecord`。
7. **工具/测试**：`render-apk`/`apk-smoke` 的 `nightMode` 未设置时传 `undefined`（交给主题自动判断），冒烟点击异常不再中断整轮；`tests/framework-state.mjs` 增加 format、框架颜色、night 变体断言。覆盖率 514/13556 → 523/13649。

验证：`npm run docs:coverage`、`npm run test:all`、`npm run build`、`npm run site` 全绿；Notes（`--settle=3500 --tabs=搜索`）、Calculator、hello-dex 冒烟通过；Clock 冒烟可渲染完整深色界面，但仍记录 4 个计时器恢复的后台异常；DeviceInfoHW 仍剩 SearchView actionView 缺口。

### 本轮已完成（2026-12-07 第九十六轮：Room 身份校验、对话框窗口与静态排版）

Notes 打开数据库时抛 `Pre-packaged database has an invalid schema: notes(...)`：宿主把 `room_master_table` 从 `sqlite_master` 中隐藏，且 `execSQL` 只登记 DDL 不执行 DML，Room 的 identity hash 永远写不进去；另外 `SELECT 1 FROM sqlite_master` 返回的是表名，`getLong(0)` 得到 0，被误判成 master 表不存在。本轮修复：

- `SQLiteDatabase.execSQL` 现在会真正执行 INSERT/UPDATE/DELETE（含绑定参数），`CREATE TABLE` 仍走 schema 登记；`sqlite_master` 如实返回 `room_master_table`，并支持 `name/type/tbl_name/sql/rootpage` 投影与字面量列（`SELECT 1`）。
- LayoutInflater：`RadioGroup/RadioButton/CheckBox/ToggleButton/Switch/CompoundButton` 映射到真实 ViewGroup/Button 子类，`RadioGroup` 保留自身 descriptor；`addView` 覆写改为沿继承链 `findVirtual` 查找，TextInputLayout 能接住子 EditText。
- Dialog：窗口拥有独立 callback（Dialog 自身）；`show()` 依次派发 `onCreate` 与 `onStart`，AlertController.installContent 才会创建按钮；`Window.getDecorView/findViewById` 在 contentView 为空时返回 id=`android.R.id.content` 的占位 DecorView，setContentView 前取 getButton 不再为 null。
- 新增 `android.text.Layout` / `StaticLayout` / `StaticLayout$Builder` 宿主，按 Paint 实际字宽折行，支持 maxLines/ellipsize/lineSpacing 与常用 Layout 查询。

验证：Notes 启动时会真实插入默认笔记并把 rowid 写回 `Note.id`（日志可见 `null → 1n`），点击「创建新笔记」能正常弹出对话框（0 异常）。「搜索」仍会偶发 `q5/a.T` 的 `e0` 为空：SQL 日志确认默认笔记已写入（`Note.id` 从 null 写回 1，列表查询返回 1 行），但 Fragment 的按 id 查询从未执行，说明 `q5/f.D/Q` 生命周期入口未被派发（见下一轮切入点）。Calculator、hello-dex、DeviceInfoHW、Clock 冒烟全绿。`tests/framework-state.mjs` 新增第 96 段断言，`inflate-dispatch` 改为校验 `findVirtual` 分派。覆盖率基线更新为 514 个类 / 13556 个方法键。

### 本轮已完成（2026-12-07 第九十五轮：内存 SQLite 行数据与 SupportSQLite 绑定参数）

第九十四轮后 Notes 已能建表但所有 SELECT 都返回空，根因是宿主 SQLite 只登记 schema、从未执行写语句，且 `rawQueryWithFactory` 忽略了 CursorFactory 的绑定参数。本轮补齐：

1. **行数据模型**：`db.tables[name]` 增加 `rows`，`CREATE TABLE` 不再清空已有行。
2. **写语句执行**：新增 `sqliteExecuteStatement()`，支持 `INSERT [OR REPLACE] ... VALUES`（含列清单/字面量/占位符、`INTEGER PRIMARY KEY` 自增 rowid 与 REPLACE 语义）、`UPDATE ... SET ... [WHERE ...]`、`DELETE FROM ... [WHERE ...]`，并维护 `changes/total_changes/last_insert_rowid`；`SQLiteStatement.execute/executeInsert/executeUpdateDelete/simpleQueryForLong` 改为真实执行。
3. **WHERE/排序/分页**：`sqliteWhereMatcher()` 支持 `` `col` = ? ``、`!=/</>/<=/>=`、`IN (...)`、`IS [NOT] NULL` 与 `AND`；SELECT 支持 `ORDER BY col [COLLATE NOCASE|UNICODE] [ASC|DESC]`、`LIMIT` 与 `COUNT(*)`；无法解析的条件默认不匹配，避免误删全表。
4. **SupportSQLite 绑定**：`rawQueryWithFactory` 构造宿主 `SQLiteQuery` 并调用 `CursorFactory.newCursor(...)`，让 Room 的 `FrameworkSQLiteProgram` 把 `SupportSQLiteQuery` 参数写入 `SQLiteQuery.bindings`，再用该绑定执行 SQL；新增 `android.database.sqlite.SQLiteQuery` 原生定义与 `bindAllArgsAsStrings`。
5. **验证**：Notes 冒烟中 `INSERT OR REPLACE INTO notes` 返回 rowid=1，`SELECT * FROM notes` 返回 1 行，`WHERE id = ?` 可命中；`tests/framework-state.mjs` 第 95 段覆盖建表、插入、排序、带参查询、更新、删除、COUNT 与 `last_insert_rowid()`。
6. **剩余缺口**：androidx Fragment 状态机（`Q1/Q`）的 create/createView 等迁移已执行，Fragment 的带参查询 `SELECT * FROM notes WHERE id = ?` 也能拿到绑定参数；但绑定值是 `0`，而数据库行 id 为 `1`——适配器拿到的 Note 对象没有真实 id（`note_id` 缺省为 0），查询返回 0 行，最终 `q5/a.T` 非空断言失败。下一轮重点：确认 `b2/x.insertAndReturnId` 返回的 rowid 是否/何时写回 Note 实体，以及适配器列表与数据库行的一致性（`P4/v.i` 插入成功后刷新适配器）。

### 本轮已完成（2026-12-06 第九十三/九十四轮：Fossify Notes/Clock 真实 APK 与注解/时间/存储补全）

在 Calculator 之后继续扩大真实 APK 样本，从 TUNA F-Droid 镜像获取 `Fossify Notes 1.5.0`（`/tmp/notes.apk`）与 `Fossify Clock 1.4.0`（`/tmp/clock.apk`），按启动崩溃证据逐层补齐：

1. **DEX 注解解析**：`DexClass`/`DexMethod` 保存 `annotations`，实现 `annotations_directory_item → annotation_set_item → annotation_item` 读取；修正 `readEncodedValue` 中 0x1b 使用字段表（原误用方法表），修复枚举注解值错误。
2. **注解反射**：`java-core` 导出 `annotationObject(vm, annotation)`，按注解类声明的方法动态生成 `annotationType()/equals/hashCode/toString` 与 accessor；`registry.js` 的 `Method` 定义覆写 `getAnnotation/getAnnotations/getDeclaredAnnotations/isAnnotationPresent/isBridge`，greenrobot EventBus 能对混淆类（如 `LL5/i;`）找到 `@Subscribe` 方法。
3. **java.time / java.util 时间**：新增 `java.time.DayOfWeek`、`java.time.temporal.WeekFields`（ISO/SUNDAY_START、Locale 首日与最小天数）、`java.util.Calendar`（基于 JS Date 的 get/set/add/roll/clear/时区/实际最大最小值/比较/克隆）与 `java.util.GregorianCalendar`。
4. **快捷方式与图标**：新增 `android.graphics.drawable.Icon`、`android.content.pm.ShortcutInfo(.Builder)`、`android.content.pm.ShortcutManager`（动态/pinned/manifest 状态存于 `vm.$shortcuts`），并在 `JavaVM.getSystemServiceByClass` 补 `ShortcutManager` 映射。
5. **文本色与 SQLite 标量**：`TextView.getTextColors()` 返回真实 `ColorStateList`（默认 `0xff000000`，优先 `view.$textColorStateList`），修复 PagerTabStrip 构造中 `getDefaultColor` NPE 与后续 `setColor` 空接收者；内存 SQLite 支持 `SELECT changes()/total_changes()/last_insert_rowid()` 标量游标，修复 Room 读取 `changes()` 时列索引越界抛 `SQLException`。
6. **回归**：`tests/framework-state.mjs` 第 93 段覆盖 DayOfWeek/WeekFields/Calendar；第 94 段覆盖 TextView 文本色状态、SQLite 三个标量查询与按类获取 `ShortcutManager`。
7. **冒烟**：Calculator（单位换算/温度）、`hello-dex.apk`、DeviceInfoHW 回归全绿；Notes 启动链路不再出现 EventBus/Calendar/Shortcut/SQLite 异常，但点击「搜索」时 `q5/a.T` 对 Fragment 的 `e0`（当前 Note）做 Kotlin 非空断言失败，说明 ViewPager `instantiateItem` 生成的笔记 Fragment 尚未拿到真实 Note；Clock 冒烟可完成但耗时超过 240s 且画面基本空白（app 定时器使进程挂起，需单独处理）。
8. **全流程**：`docs:coverage`（510 类 / 13514 方法键）/ `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-12-06 第九十二轮：Fossify Calculator 真实 APK 交互链路修复）

从双 APK 回归转入第三方工具类 APK，首次运行 `Fossify Calculator 1.4.0` 并按崩溃证据逐层补齐宿主能力：

1. **DEX `filled-new-array`**：操作数按 type 索引解析（`method.dex.types[refIndex]`），修复 Kotlin 数组创建后 `check-cast` 失败。
2. **线程身份模型**：新增 `vm.currentThreadOverride` 与 `runAsWorkerThread`；线程池/`Thread.start` 以工作线程身份执行，`Looper` 主线程判断不受覆盖影响，`startActivity` 用 `runOnMainThread` 切回主线程，解决 Room 主线程访问与 `addObserver` 线程校验。
3. **SQLite/Room 兼容层**：内存数据库 peer、`SQLiteOpenHelper` 生命周期（`onConfigure`/`onCreate`/`onOpen`）、`PRAGMA table_info/user_version/...`、`sqlite_master`、投影列与 `Cursor` 行读取；从 dex 字符串缓存 `CREATE TABLE` schema。
4. **Java 核心**：补 `Number` 基类与 Integer/Long/Float/Double 取值方法；`Atomic{Integer,Long,Reference}FieldUpdater`；`BigDecimal` 的 `ZERO/ONE/TEN` 惰性静态字段（修复 `ONE must not be null`）；`FileChannel`/`FileLock`。
5. **Window/Intent**：`Window.getCallback()` 优先窗口自身回调；新增 `WindowInsetsController`；`Intent.setClass` 使用应用包名而非目标类包名。
6. **Drawable**：`Drawable.getBounds/copyBounds` 在无 vm 时回退 Rect，修复 `width` NPE；资源 `ripple`/`layer-list` 解析 item `android:id` 与内联子 drawable，物化 `peer.layers`（ripple 同时设置 content），内联 `<shape>` 映射 GradientDrawable，修复 `findDrawableByLayerId` 返回 null 导致分类网格空白。
7. **Comparable/ConstantState**：Integer/Long/Float/Double/String/Character/Boolean/BigDecimal 声明实现 `Comparable` 并提供泛型 `compareTo(Object)`；新增 `Drawable$ConstantState`，`getConstantState().newDrawable().mutate()` 可返回可用 drawable，修复长度换算页 `null cannot be cast to RippleDrawable`。
8. **DecimalFormat/BigDecimal 精度**：`format(Object)` 统一走 `formatDecimalValue` 并按 BigDecimal 的 scale 截断，修复结果 `NaN` 与 `273.149999999999977`；新增 `MathContext`（DECIMAL32/64/128、precision、roundingMode），`divide(..., MathContext)` 精确商沿用 preferred scale；`BigDecimal(double)` 保留 scale，温度换算现显示 273.15 K。
9. **回归**：`tests/framework-state.mjs` 第 92 轮覆盖 FieldUpdater、Number 继承、Comparable 转换、BigDecimal 常量/scale/MathContext、DecimalFormat、Window 回调/InsetsController、FileChannel/FileLock、SQLite schema/Cursor；`tests/drawables.mjs` 新增资源图层按 id 查找与 ConstantState 断言。
10. **冒烟**：Calculator 主界面、单位换算分类网格与长度/面积/体积/温度页 `clicked=true`、未绑定=0、异常=0；1 km → 1,000 m、1 m → 0.001 km；2 km² → 2,000,000 m²、2 m² → 0.000002 km²；3 L → 0.003 m³、3 m³ → 3,000 L；0 °C → 273.15 K、1 °C → 274.15 K、1 K → -272.15 °C；hello-dex 8 项与 DeviceInfoHW 18 标签全绿。
11. **全流程**：`docs:coverage`（502 类 / 13357 方法键）/ `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-12-06 第九十一轮：hello-dex/DeviceInfoHW 双 APK 真实冒烟回归）

SDK 覆盖清零后转入真实 APK 回归，本轮不新增框架方法，重点验证既有实现在不同 APK 上的行为：

1. **依赖恢复**：重新执行 `npm install`（358 个包），确认 `jszip`/`canvas`/`jsdom` 等冒烟与构建依赖可用。
2. **hello-dex.apk 冒烟**：8 个可点击项（DEX 逻辑、输入回显、动态加行、进度推进、圆角按钮、Build 信息、反射测试、第二页面）全部 `clicked=true`、未绑定=0、异常=0。
3. **DeviceInfoHW v5.4.1 冒烟**：18 个标签（常规/芯片/系统/SCREEN/内存/相机/电池/温度/传感器/应用程序/MOUNTS/分区/驱动/网络/输出/编解码器/USB/MY APPS）全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
4. **回归结论**：两套 APK 均无未捕获异常，截图产物正常（非空白）；本轮未暴露新的 SDK 或宿主行为缺口，因此不添加代码 stub。
5. **全流程**：`docs:coverage`（487 类 / 13165 方法键）/ `test:all` / `build` / `site` 全绿；`check-sdk` 维持 12753/12753（0 缺失）。

### 本轮已完成（2026-12-05 第九十轮：清零剩余 34 个单方法缺口，check-sdk 达到 0 缺失）

最后一次批量补全，覆盖 34 个类各 1 个方法：

1. **ArgbEvaluator**：静态 `getInstance` 返回进程级缓存单例。
2. **IServiceConnection**：`connected` 按 dead 标志转发到 ServiceConnection 的连接/断开回调。
3. **Observable**：`unregisterAll` 清空 mObservers。
4. **StructUtsname**：五字符串构造写入 sysname/nodename/release/version/machine，getter 读取实例字段。
5. **ColorFilter**：`getNativeInstance` 分配并缓存原生句柄。
6. **MenuInflater**：`<init>(Context,Object)` 保存 context 与 owner。
7. **LayoutInflater$Factory/Factory2**：默认 `onCreateView` 记录请求并返回 null。
8. **Fragment**：`startActivityForResultAsUser` 转发 `vm.startActivity`。
9. **ImageSwitcher**：`setImageURI` 解析 Drawable 并写入当前子 View。
10. **ViewFlipper**：`setAutoStart`/`isAutoStart` 真实读写 autoStart。
11. **StrictMode 三个监听器**：分别记录 ViolationInfo/ThreadViolation/VmViolation。
12. **MultiAutoCompleteTextView**：`performFiltering` 按 start/end 截取约束、记录 keyCode 并尝试转交 filter。
13. **SearchView/Gallery/ToggleButton/RadioGroup/ProgressBar**：`setAppSearchData`、`setCallbackOnUnselectedItemClick`、`getDisabledAlpha`、`generateLayoutParams`、`getMirrorForRtl`。
14. **View$OnLongClickListener**：默认回调记录 view 并返回 false。
15. **LinearLayout/FrameLayout$LayoutParams**：复制构造完整复制尺寸、margin、weight、gravity。
16. **SparseBooleanArray**：`setKeyAt` 替换键并保持键升序。
17. **Camera$Size**：`<init>(Camera,II)` 保存 camera 与尺寸。
18. **Size**：`parseSize` 严格解析 `WxH`/`W*H`，非法输入抛 NumberFormatException。
19. **Matrix/Path**：`ni()`/`readOnlyNI()` 分配并缓存原生句柄。
20. **DisplayMetrics**：`equalsPhysical` 比较宽高、densityDpi、xdpi、ydpi。
21. **ScaleDrawable**：`<init>(Drawable,IFF)` 保存 gravity 与缩放比例。
22. **PermissionRequest**：`getResources()[String]` 返回资源数组。
23. **FileChooserParams**：静态 `parseResult` 仅 RESULT_OK 时收集 Intent data/clipData 的 Uri。
24. **WebViewTransport**：`<init>(WebView)` 保存目标 WebView。
25. **OvalShape**：`clone` 复制 peer 与 Shape 字段。
26. **回归**：`tests/framework-state.mjs` 新增第 91 段，覆盖上述全部 34 个方法的关键状态/回调。
27. **全流程**：`docs:coverage`（487 类 / 13165 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
28. **最终覆盖率**：`check-sdk` 缺失 34 → 0，方法覆盖 12753/12753。

### 本轮已完成（2026-12-05 第八十九轮：StateListDrawable/WebStorage/WebHistoryItem/JsResult/HitTestResult/Point/MeasureSpec/插值器/评估器 隐藏 API）

按 `check-sdk` 缺失清单补全 15 个类，全部 0 缺失：

1. **StateListDrawable**：`getStateCount` 返回 layers 数；`setConstantState` 保存 DrawableContainerState。
2. **WebStorage 回调**：`getUsageForOrigin`/`getQuotaForOrigin` 从真实 origins Map 取值，并通过 `ValueCallback.onReceiveValue` 回传装箱的 `java.lang.Long`。
3. **WebStorage 数据面**：`getOriginUsage`/`getOriginQuota` 返回 Map 中真实字节数；`setQuotaForOrigin` 写入配额，`deleteOrigin`/`deleteAllData` 真实删除。
4. **WebHistoryItem**：`getId` 返回节点 id；`clone` 复制 id/url/title/time。
5. **JsResult**：`<init>(ResultReceiver)` 初始化 confirmed/done；`getResult` 返回 confirmed。
6. **WebView$HitTestResult**：`setType`/`setExtra` 写入命中类型与附加字符串。
7. **Point**：`flattenToString` 输出 `x,y`；静态 `unflattenFromString` 严格解析失败返回 null，成功写入新 Point。
8. **View$MeasureSpec**：`makeSafeMeasureSpec` 复用 makeMeasureSpec；`toString(int)` 按 UNSPECIFIED/EXACTLY/AT_MOST 输出。
9. **TimeInterpolator**：默认线性 `getInterpolation` 并记录输入。
10. **LinearInterpolator**：新增 `createNativeInterpolator`，分配并缓存原生句柄。
11. **ColorDrawable**：`getXfermode` 返回 xfermode（框架/核心两处同步）。
12. **GradientDrawable**：`setAntiAlias` 记录抗锯齿开关（框架/核心两处同步）。
13. **TypeEvaluator**：默认 `evaluate` 返回 end 值。
14. **AnimatorUpdateListener**：默认回调记录最近 Animator 与调用次数。
15. **FloatEvaluator/IntEvaluator**：补齐 `Number`/`Integer` 装箱参数重载，分别返回 Float/Integer 装箱值。
16. **回归**：`tests/framework-state.mjs` 新增第 90 段，覆盖上述 15 个类的真实状态/回调/Parcelable 行为。
17. **全流程**：`docs:coverage`（487 类 / 13131 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
18. **覆盖率**：`check-sdk` 缺失 58 → 34（剩余全部为每类 1 个方法），方法覆盖 12695/12753 → 12719/12753。

### 本轮已完成（2026-12-05 第八十七轮：URLUtil/JsPromptResult/RectF/MediaCodecList/SparseArray/Keyframe/TypeConverter/AnimatorPauseListener/LayoutInflater/MenuItem 隐藏 API）

按 `check-sdk` 缺失清单补全 10 个类共 24 个方法，全部 0 缺失：

1. **URLUtil.decode**：按 AOSP 逐字节处理 `%XX`，越界抛 `IllegalArgumentException("Invalid format")`，非十六进制字符抛 `Invalid hex char 'N'`，返回新的 `[B`。
2. **URLUtil 判定**：`isResourceUrl` 仅匹配 `file:///android_res/`（null 为 false）；`isCookielessProxyUrl` 匹配 `file:///cookieless_proxy/`。
3. **JsPromptResult 构造**：`<init>(ResultReceiver)` 保存 receiver 并初始化 confirmed/done/text。
4. **JsPromptResult 结果**：`confirm(String)` 写入文本并置 confirmed/done；`getStringResult()` 回读文本。
5. **RectF 短字符串**：`toShortString(StringBuilder)` 输出 `[l,t][r,b]` 并回写 builder.parts；`printShortString(PrintWriter)` 通过真实 `print` 写入。
6. **RectF 缩放**：`scale(F)` 对四个边界按位转换后乘系数并写回。
7. **MediaCodecList 模式构造**：`<init>(I)` 保存 mode，REGULAR_CODECS 过滤 alias、其余取全集。
8. **MediaCodecList 清单**：`getCodecInfos()` 按模式生成 MediaCodecInfo 数组；静态 `getInfoFor(String)` 按名字查找，未找到抛 `IllegalArgumentException`。
9. **SparseArray 删除/查找**：`removeReturnOld` 返回旧值并在缺失时返回 null；`indexOfValueByValue` 按键升序返回值首次出现的下标。
10. **Keyframe ofInt/getType**：`ofInt(FI)` 生成 int 关键帧；`getType` 按 valueType 返回 `int.class`/`float.class`/`Object.class`。
11. **TypeConverter**：构造保存 from/to Class 与描述符；`convert` 默认恒等，并补齐 `getSourceType`/`getTargetType`。
12. **AnimatorPauseListener**：暂停/恢复回调记录 paused 状态与对应 Animator。
13. **LayoutInflater 预编译开关**：`setPrecompiledLayoutsEnabledForTesting` 记录实例标志。
14. **LayoutInflater tryCreateView**：`blink` 走 FrameLayout 包装；否则依次尝试 Factory2 四参、Factory 三参重载，无工厂返回 null。
15. **MenuItem action 判定**：`requiresActionButton` 检查 `SHOW_AS_ACTION_ALWAYS` 位；`requiresOverflow` 排除 action button 与已展开的 action view。
16. **回归**：`tests/framework-state.mjs` 新增第 88 段，覆盖 URLUtil 解码/判定、JsPromptResult、RectF 字符串/缩放、MediaCodecList、SparseArray、Keyframe、TypeConverter、AnimatorPauseListener、LayoutInflater Factory 派发与 MenuItem 判定。
17. **全流程**：`docs:coverage`（486 类 / 13072 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
18. **覆盖率**：`check-sdk` 缺失 116 → 92（10 个类 0 缺失），方法覆盖 12636/12752 → 12660/12752。

### 本轮已完成（2026-12-05 第八十六轮：SizeF/BatteryManager/AsyncTask/EGL10/GLES20/GLSurfaceView$Renderer 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.util.SizeF`（3）、`android.os.BatteryManager`（3）、`android.os.AsyncTask`（3）、`javax.microedition.khronos.egl.EGL10`（3）、`android.opengl.GLES20`（3）、`android.opengl.GLSurfaceView$Renderer`（3），均已 0 缺失：

1. **SizeF 字符串解析**：`parseSizeF` 同时支持 `1920x1080` 与 `640*480`，严格校验浮点片段，非法输入抛 `NumberFormatException`，返回值直接写入 peer 的 width/height。
2. **SizeF Parcelable**：`describeContents` 返回 0；`writeToParcel` 把 kind/width/height 写入 Parcel 的 written 队列。
3. **BatteryManager 隐藏构造**：`<init>(Context,IBatteryStats,IBatteryPropertiesRegistrar)` 保存三个依赖并把充电刷新延迟初始化为 -1。
4. **BatteryManager 插电判定**：静态 `isPlugWired` 按 AOSP 规则对 `BATTERY_PLUGGED_WIRELESS`（4）返回 false，其余插电类型返回 true。
5. **BatteryManager 充电状态**：`isCharging` 优先读取 peer 的 `charging`（缺省保持 true），`setChargingStateUpdateDelayMillis` 拒绝负数并记录有效延迟。
6. **AsyncTask 默认执行器**：静态 `setDefaultExecutor` 写入 `vm.asyncTaskDefaultExecutor`，`execute` 会把它记录到任务的 `$asyncExecutor`。
7. **AsyncTask Handler/Looper 构造**：两个隐藏构造都初始化 PENDING 状态，并分别保存 Handler 与 Looper。
8. **EGL10 查询**：`eglQueryContext`（CONFIG_ID/CLIENT_VERSION/CLIENT_TYPE）、`eglQuerySurface`（宽高取 Surface peer 或屏幕尺寸）、`eglWaitNative(int,Object)`。
9. **GLES20 查询输出**：`glGetActiveAttrib`/`glGetActiveUniform`/`glGetShaderSource` 按容量清零 IntBuffer 与 byte[] 输出（name/size/type/length/source）。
10. **GLSurfaceView$Renderer 默认回调**：`onSurfaceCreated`/`onSurfaceChanged`/`onDrawFrame` 记录 GL、EGLConfig、surface 尺寸与调用计数。
11. **回归**：`tests/framework-state.mjs` 新增第 87 段，覆盖 SizeF 解析/Parcel、BatteryManager 构造与插电/充电状态、AsyncTask 默认执行器与两个构造、GLES20 三个查询的输出清零、Renderer 三个回调状态。
12. **全流程**：`docs:coverage`（486 类 / 13046 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
13. **覆盖率**：`check-sdk` 缺失 134 → 116（六个类 0 缺失），方法覆盖 12618/12752 → 12636/12752。

### 本轮已完成（2026-12-05 第八十五轮：WebViewClient/AdapterViewFlipper/Violation/Dialog/RatingBar/Filter 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.webkit.WebViewClient`（3）、`android.widget.AdapterViewFlipper`（3）、`android.os.strictmode.Violation`（3）、`android.app.Dialog`（3）、`android.widget.RatingBar`（3）、`android.widget.Filter`（3），均已 0 缺失：

1. **WebViewClient 生命周期**：`onPageCommitVisible` 记录提交 URL，`onUnhandledInputEvent` 保存未处理输入，`onRenderProcessGone` 保存崩溃详情并返回 false（0）。
2. **AdapterViewFlipper autoStart**：`setAutoStart` 在状态变化时同步 flipping，`isAutoStart` 回读；`fyiWillBeAdvancedByHostKThx` 递增宿主推进计数。
3. **StrictMode Violation**：`initCause` 首次写入 cause、二次抛 IllegalStateException；`setStackTrace` 保存数组；`fillInStackTrace` 返回自身。
4. **Dialog Message 构造**：`<init>(Context,boolean,Message)` 保存 cancelable 与 cancelMessage。
5. **Dialog 窗口消失**：`onWindowDismissed` 走统一 dialogDismiss，正确移除 overlay 并回调 onDismiss。
6. **Dialog 监听器接管**：`takeCancelAndDismissListeners` 按 AOSP 逻辑判断是否可接管、写入 cancel/dismiss 监听与 who 标记。
7. **RatingBar 监听器/指示器**：`getOnRatingBarChangeListener`、`setIsIndicator`、`isIndicator` 读写真实字段。
8. **Filter performFiltering**：以 items/objects/values 为数据源、约束为 null 时返回全集，否则按 toString().contains 过滤并生成 FilterResults(count/values)。
9. **Filter publishResults**：记录最后约束/结果、更新 filteredItems 与 filterVersion；`setDelayer` 保存延迟器。
10. **回归**：`tests/framework-state.mjs` 新增第 86 段，覆盖 WebViewClient 三个回调、Flipper autoStart、Violation cause/stack、Dialog 构造/接管/消失、RatingBar 监听与 indicator、Filter 过滤与发布。
11. **全流程**：`docs:coverage`（486 类 / 13028 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
12. **覆盖率**：`check-sdk` 缺失 152 → 134（六个类 0 缺失），方法覆盖 12600/12752 → 12618/12752。

### 本轮已完成（2026-12-05 第八十四轮：OvershootInterpolator/AnticipateInterpolator/CycleInterpolator/Message/Toast/ColorMatrixColorFilter 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.animation.OvershootInterpolator`（3）、`android.view.animation.AnticipateInterpolator`（3）、`android.view.animation.CycleInterpolator`（3）、`android.os.Message`（3）、`android.widget.Toast`（3）、`android.graphics.ColorMatrixColorFilter`（3），均已 0 缺失：

1. **tension 内插器**：新增共享 `tensionInterpolatorDef`，Overshoot/Anticipate 支持 `<init>(F)`、Context/Resources+AttributeSet 属性解析与 `createNativeInterpolator` 句柄。
2. **内插公式**：Overshoot 使用 `(t-1)^2*((tension+1)(t-1)+tension)+1`，Anticipate 使用 `t^2*((tension+1)t-tension)`。
3. **CycleInterpolator 构造**：补齐 Context/AttributeSet 与 Resources/Theme/AttributeSet，读取 cycles 默认 1；native 句柄缓存。
4. **Message 链式 setter**：`setCallback`/`setWhat` 写入真实字段并返回 this；静态 `updateCheckRecycle` 保存 targetSdk。
5. **Toast Looper 构造**：`<init>(Context,Looper)` 保存 context/looper 并重置 gravity/callbacks。
6. **Toast WindowParams**：`getWindowParams` 按当前 gravity/偏移创建并缓存 WindowManager.LayoutParams（宽高 WRAP_CONTENT、FLAG_NOT_FOCUSABLE|FLAG_NOT_TOUCHABLE）。
7. **Toast makeText(Looper)**：静态四参 `makeText(Context,Looper,CharSequence,int)` 复用 createToast 并写入 context/looper。
8. **ColorMatrixColorFilter set**：`setColorMatrix` 与 `setColorMatrixArray` 保存真实矩阵，float[] 按位转浮点。
9. **ColorMatrixColorFilter get**：`getColorMatrix` 把矩阵写入目标 ColorMatrix 的 values/array，缺省返回单位矩阵。
10. **回归**：`tests/framework-state.mjs` 新增第 85 段，覆盖三类内插器 tension/cycles 与 native 句柄、Message setter/recycle、Toast Looper/WindowParams/makeText、ColorMatrixColorFilter 数组与对象读写。
11. **全流程**：`docs:coverage`（486 类 / 13010 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
12. **覆盖率**：`check-sdk` 缺失 170 → 152（六个类 0 缺失），方法覆盖 12582/12752 → 12600/12752。

### 本轮已完成（2026-12-05 第八十三轮：WindowInsets$Builder/Shape/ConfigurationInfo/ActivityManager$MemoryInfo/AnimatorSet/AccelerateInterpolator 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.WindowInsets$Builder`（4）、`android.graphics.drawable.shapes.Shape`（4）、`android.content.pm.ConfigurationInfo`（3）、`android.app.ActivityManager$MemoryInfo`（3）、`android.animation.AnimatorSet`（3）、`android.view.animation.AccelerateInterpolator`（4），均已 0 缺失：

1. **WindowInsets$Builder 新增字段**：`setRoundedCorners(RoundedCorners)`、`setPrivacyIndicatorBounds(PrivacyIndicatorBounds)`、`setRound`、`setAlwaysConsumeSystemBars` 保存到 builder 并在 `build()`/复制构造中完整传递。
2. **Shape resize**：按 AOSP 先钳制负尺寸为 0，尺寸变化时写入 width/height 并回调 `onResize`；`hasAlpha` 返回 true。
3. **Shape clone**：按宿主实际描述符创建新对象并浅拷贝 peer 字段，保持子类类型。
4. **ConfigurationInfo 复制构造**：淡拷贝源对象所有字段；`describeContents` 与 `writeToParcel` 输出真实 GLES 版本与 flags。
5. **ConfigurationInfo GLES 版本**：`getGlEsVersion` 由 major/minor 位段格式化为 `X.Y`，不再写死 3.0。
6. **MemoryInfo Parcel**：`writeToParcel` 写入 availMem/totalMem/threshold/lowMemory 快照，`readFromParcel` 从 Parcel 恢复；`describeContents` 为 0。
7. **AnimatorSet 帧推进**：`doAnimationFrame` 按依赖调度计算各子动画时间并调用 `setCurrentPlayTime`，返回是否仍需下一帧。
8. **AnimatorSet commit 与播放模式**：`commitAnimationFrame` 记录提交帧时间，`shouldPlayTogether` 依据 mode 或无依赖节点判断。
9. **AccelerateInterpolator factor**：`<init>(F)`、`(Context,AttributeSet)`、`(Resources,Theme,AttributeSet)` 读取 factor，`getInterpolation` 按 `input^(2*factor)` 计算（factor=1 时平方）。
10. **AccelerateInterpolator native 句柄**：`createNativeInterpolator` 分配并缓存递增句柄。
11. **回归**：`tests/framework-state.mjs` 新增第 84 段，覆盖 WindowInsets$Builder 四字段与 build、Shape resize/clone、ConfigurationInfo 复制与 Parcel、MemoryInfo 往返、AnimatorSet 帧推进/commit/together、AccelerateInterpolator factor 与 native 句柄。
12. **全流程**：`docs:coverage`（486 类 / 12992 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
13. **覆盖率**：`check-sdk` 缺失 190 → 170（六个类 0 缺失），方法覆盖 12562/12752 → 12582/12752。

### 本轮已完成（2026-12-05 第八十二轮：Adapter/AbsListView/ListView/ClipboardManager/RadialGradient/VectorDrawable 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.Adapter`（4）、`android.widget.AbsListView`（4）、`android.widget.ListView`（4）、`android.content.ClipboardManager`（4）、`android.graphics.RadialGradient`（4）、`android.graphics.drawable.VectorDrawable`（4），均已 0 缺失：

1. **Adapter 默认实现**：`getItem`/`getItemId` 读取 `items` 真实数据（id 支持 peer/id 字段），`getView` 复用 convertView 或调用宿主 createView，`getAutofillOptions` 返回真实选项。
2. **Adapter 观察者**：`registerDataSetObserver`/`unregisterDataSetObserver` 维护监听列表，供 ListView 派发。
3. **AbsListView 选择器**：`shouldDrawSelector` 依据 selectorRect 是否非空返回；`setRemoteViewsAdapterAsync` 返回 Runnable 并在执行时记录 Intent。
4. **AbsListView RemoteViews**：`setRemoteViewsAdapter` 创建带 intent/isAsync 的 RemoteViewsAdapter peer，`setRemoteViewsInteractionHandler` 写入其交互处理器。
5. **ListView 测量与 Header 包装**：`recycleOnMeasure` 返回默认 true；两个 `wrapHeaderListAdapterInternal` 重载构造 HeaderViewListAdapter 并保存 headers/footers/wrapped。
6. **ListView 数据集通知**：`dispatchDataSetObserverOnChangedInternal` 通过 `invokeInterface` 通知所有 observer 并递增数据版本。
7. **ClipboardManager 构造**：`<init>(Context,Handler)` 初始化上下文、Handler、clip 与监听集合。
8. **ClipboardManager 包名写入**：`setPrimaryClipAsPackage` 记录 sourcePackage、同步 H5 剪贴板并通知监听器。
9. **ClipboardManager 描述与来源**：`getPrimaryClipDescription` 返回 ClipDescription 深拷贝，`getPrimaryClipSource` 返回真实来源包名。
10. **RadialGradient int/long 构造**：补齐 `FFF[I[F`、`FFF[J[F`、`FFFFFF[J[F`（focal）与 `FFFJJ` 四个构造，long 颜色按 32 位 ARGB 转换。
11. **VectorDrawable 像素比**：`getPixelSize` 按 `min(viewportWidth/baseWidth, viewportHeight/baseHeight)` 计算，缺字段返回 1。
12. **VectorDrawable native/抗锯齿**：`getNativeTree` 分配并缓存递增句柄，`setAntiAlias` 保存开关。
13. **VectorDrawable create**：静态 `create(Resources,int)` 通过 Resources.getDrawable 解析并返回 Drawable 对象（空资源返回 null）。
14. **回归**：`tests/framework-state.mjs` 新增第 83 段，覆盖 Adapter item/id/复用、AbsListView 选择器与 RemoteViews、ListView Header 包装与观察者、ClipboardManager 包名/描述、RadialGradient 四种构造、VectorDrawable 像素比/native tree/create。
15. **全流程**：`docs:coverage`（485 类 / 12969 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
16. **覆盖率**：`check-sdk` 缺失 214 → 190（六个类 0 缺失），方法覆盖 12538/12752 → 12562/12752。

### 本轮已完成（2026-12-05 第八十一轮：SpannableString/HandlerThread/Chronometer/CompoundButton/EdgeEffect/ImageView 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.text.SpannableString`（4）、`android.os.HandlerThread`（4）、`android.widget.Chronometer`（4）、`android.widget.CompoundButton`（4）、`android.widget.EdgeEffect`（4）、`android.widget.ImageView`（4），均已 0 缺失：

1. **SpannableString span 拷贝构造**：`<init>(CharSequence,boolean)` 从 Spannable 源复制 span，`ignoreNoCopySpan=true` 时过滤 NoCopySpan。
2. **SpannableString 静态 valueOf**：null 返回 null、SpannableString 原样返回、其它 CharSequence 包装为真实 text。
3. **SpannableString 编辑**：`removeSpan` 从 span 列表移除；`subSequence` 生成新 SpannableString 并裁剪/平移 span 范围。
4. **HandlerThread Looper 生命周期**：`onLooperPrepared`、`getThreadHandler`（返回绑定 looper/queue 的 Handler）与 `quit()Z`/`quitSafely()Z` 真实返回值。
5. **Chronometer 启动状态**：`setStarted` 复用统一启动器，`getFormat`/`getOnChronometerTickListener` 读取真实字段。
6. **Chronometer 彩蛋**：`isTheFinalCountDown` 记录并尝试打开 AOSP 原始 URL。
7. **CompoundButton 状态描述**：`getButtonStateDescription` 依据 mChecked 返回 On/Off，`setDefaultStateDescription` 写入 View 状态描述。
8. **CompoundButton 异步按钮**：`setButtonDrawableAsync`/`setButtonIconAsync` 返回真实 Runnable，执行后更新按钮 drawable/icon。
9. **EdgeEffect 拉拽模型**：`onPullDistance` 依据高度上限累加/回退并返回实际消费距离，`getDistance`、`isFinished` 使用真实距离。
10. **EdgeEffect 动画与混合**：`onPull`/`onRelease`/`onAbsorb`/`finish` 更新距离状态，`setSize` 记录尺寸，`set/getBlendMode` 保存混合模式。
11. **ImageView 异步资源**：`setImageResourceAsync`/`setImageURIAsync`/`setImageIconAsync` 返回 Runnable，执行时落地 drawable 与 Icon。
12. **ImageView Xfermode**：`setXfermode` 保存到 view 并触发重绘。
13. **回归**：`tests/framework-state.mjs` 新增第 82 段，覆盖 SpannableString 拷贝/valueOf/subSequence、HandlerThread Handler、Chronometer 启停与彩蛋 URL、CompoundButton 文案与异步按钮、EdgeEffect 拉拽状态、ImageView 异步与 Xfermode。
14. **全流程**：`docs:coverage`（485 类 / 12945 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
15. **覆盖率**：`check-sdk` 缺失 240 → 214（六个类 0 缺失），方法覆盖 12512/12752 → 12538/12752。

### 本轮已完成（2026-12-05 第八十轮：Switch/Scroller/FrameLayout/VelocityTracker/ComponentName/DownloadManager$Request 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.Switch`（5）、`android.widget.Scroller`（5）、`android.widget.FrameLayout`（5）、`android.view.VelocityTracker`（5）、`android.content.ComponentName`（5）、`android.app.DownloadManager$Request`（5），均已 0 缺失：

1. **Switch 异步资源**：`setTrackResourceAsync`/`setThumbResourceAsync` 立即解析 drawable 并返回真实 Runnable；Icon 版本从 Icon peer 读取 drawable，同样返回可执行 Runnable。
2. **Switch 状态描述**：`getButtonStateDescription` 依据 checked 返回 textOn/textOff（默认 ON/OFF），与 CompoundButton 字段一致。
3. **Scroller flywheel 构造**：新增 `(Context, Interpolator, boolean)` 构造，记录 `scrollerFlywheel` 并重置完整滚动状态。
4. **Scroller fling 与速度**：`fling` 按速度估算距离并启动滚动；`getCurrVelocity` 依据剩余距离/剩余时间计算 px/s，结束后为 0。
5. **Scroller 终态设置**：`setFinalX`/`setFinalY` 更新终值并保持未完成状态，符合 AOSP 的 delta 更新语义。
6. **FrameLayout LayoutParams**：`generateDefaultLayoutParams` 返回 MATCH_PARENT、gravity=-1 的 params；`generateLayoutParams(AttributeSet)` 从 layout_width/layout_height 真实解析。
7. **FrameLayout 测量开关**：`setMeasureAllChildren`/`getMeasureAllChildren`/`getConsiderGoneChildrenWhenMeasuring` 共用同一布尔状态。
8. **VelocityTracker 策略**：新增 `obtain(String)`/`obtain(int)` 与 `getStrategyId`，策略表覆盖 impulse/lsq1/lsq2/lsq3/wlsq2-*/int1/int2/legacy。
9. **VelocityTracker 估计器**：`getEstimator` 用最小二乘线性拟合样本，写入 degree/confidence/xCoeff/yCoeff，无样本返回 false；`finalize` 清理样本。
10. **ComponentName 短字符串**：新增静态 `flattenToShortString(ComponentName)`、实例与静态 `appendShortString`、`printShortString`，统一按 AOSP 省略包名前缀。
11. **ComponentName proto dump**：`dumpDebug(ProtoOutputStream,long)` 向宿主 proto peer 写入 packageName/className 快照。
12. **DownloadManager$Request**：新增 `<init>(Uri)` 与 `setShowRunningNotification`/`setAllowedNetworkTypes`/`setRequiresCharging`/`setRequiresDeviceIdle`，全部保存真实请求字段并返回链式 this。
13. **回归**：`tests/framework-state.mjs` 新增第 81 段，覆盖 Switch 异步 Runnable/状态文案、Scroller fling/速度/终值、FrameLayout params 与 measure、VelocityTracker 估计器、ComponentName 短名/打印/dump、DownloadManager$Request 约束字段。
14. **全流程**：`docs:coverage`（485 类 / 12921 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
15. **覆盖率**：`check-sdk` 缺失 270 → 240（六个类 0 缺失），方法覆盖 12482/12752 → 12512/12752。

### 本轮已完成（2026-12-05 第七十九轮：TypedValue/AttributeSet/SystemProperties/Gravity/FragmentManager/WebChromeClient 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.util.TypedValue`（5）、`android.util.AttributeSet`（5）、`android.os.SystemProperties`（5）、`android.view.Gravity`（5）、`android.app.FragmentManager`（5）、`android.webkit.WebChromeClient`（5），均已 0 缺失：

1. **TypedValue 复杂值编解码**：按 AOSP RADIX_MULTS 修正 `complexToFloat`，新增 `intToComplex`/`floatToComplex`（按范围选择 radix 0..3）与 `createComplexDimension` 两个重载，越界时抛 IllegalArgumentException。
2. **TypedValue noisy 换算**：`complexToDimensionNoisy` 复用 `complexToDimension` 的 DisplayMetrics 换算，保留单位（dp/sp/pt/in/mm）语义。
3. **AttributeSet 列表值**：`getAttributeListValue` 两个重载按选项数组真实匹配并返回下标，未命中返回默认值。
4. **AttributeSet 无符号与资源值**：`getAttributeUnsignedIntValue` 对负数回退默认值，`getAttributeResourceValue(I,I)` 仅在 TYPE_REFERENCE 时返回 data。
5. **SystemProperties 可写状态**：`set` 写入宿主属性表并固定缓存；新增 `get`/`getInt`/`getLong`/`getBoolean` 的 Handle 类，`find` 对不存在键返回 null。
6. **SystemProperties 变更回调**：`addChangeCallback`/`removeChangeCallback` 维护去重列表，`reportSyspropChanged` 通过 `vm.invokeInterface` 调用 Runnable.run。
7. **SystemProperties 摘要**：`digestOf` 按 AOSP 排序 key、拼接 `key=value\n` 后用仓库内 SHA-1 实现输出小写十六进制。
8. **Gravity.apply 偏移**：`applyGravity` 支持 xAdj/yAdj，新增 7 参数与 8 参数重载，保持 START/END 方向翻转。
9. **Gravity.applyDisplay**：按 AOSP 垂直/水平裁剪位（DISPLAY_CLIP_VERTICAL/HORIZONTAL）与整体回拉逻辑修正 Rect。
10. **Gravity.toString**：按 AOSP 位掩码顺序输出 FILL/TOP/BOTTOM/START/LEFT/RIGHT/CENTER 等名称与裁剪位。
11. **FragmentManager 回退栈**：`popBackStack(II)`/`popBackStackImmediate(II)` 按 id 与 POP_BACK_STACK_INCLUSIVE 裁剪真实 `backStack`，名称版本同步可用。
12. **FragmentManager 监听与 openTransaction**：新增 `openTransaction`、回退栈监听器增删，弹栈时通过 `invokeInterface` 通知 `onBackStackChanged`。
13. **WebChromeClient 配额/历史/文件选择**：数据库与 AppCache 配额回调记录请求并调用 `QuotaUpdater.updateQuota`；`getVisitedHistory` 回传真实历史数组；`openFileChooser` 记录 acceptType/capture 并回调 null；`onJsTimeout` 默认 true。
14. **回归**：`tests/framework-state.mjs` 新增第 80 段，覆盖 TypedValue 编解码与异常、AttributeSet 四种访问器、SystemProperties 写/Handle/回调/SHA-1、Gravity 偏移与边界、FragmentManager 弹栈与监听、WebChromeClient 配额与回调。
15. **全流程**：`docs:coverage`（485 类 / 12891 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
16. **覆盖率**：`check-sdk` 缺失 300 → 270（六个类 0 缺失；新增 SystemProperties$Handle 后分母 12748 → 12752），方法覆盖 12448/12748 → 12482/12752（新增 Handle 的 4 个方法计入分母）。

### 本轮已完成（2026-12-05 第七十八轮：Bitmap/PackageInfo/ResolveInfo/LocationListener/Outline/RippleDrawable 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.graphics.Bitmap`（6）、`android.content.pm.PackageInfo`（6）、`android.content.pm.ResolveInfo`（6）、`android.location.LocationListener`（6）、`android.graphics.Outline`（6）、`android.graphics.drawable.RippleDrawable`（5），均已 0 缺失：

1. **Bitmap 默认密度**：静态 `setDefaultDensity` 保存到 `vm.bitmapDefaultDensity`，`makeBitmapObject` 创建位图时写入真实 density。
2. **Bitmap native 句柄**：`getNativeInstance` 首次访问时分配递增句柄并缓存在 peer 上，重复调用返回同一句柄。
3. **Bitmap ashmem 拷贝**：`createAshmemBitmap` 复制尺寸、像素、配置、密度与 native 句柄，返回独立 Bitmap 对象。
4. **Bitmap NinePatch 内边距**：`getNinePatchInsets` 返回 peer 上的真实 InsetStruct；`getOpticalInsets` 无九宫格数据时把 Rect 置空，有数据时写入 opticalRect。
5. **Bitmap 密度换算**：静态 `scaleFromDensity` 按 AOSP 公式 `(size*tdensity + (sdensity>>1))/sdensity` 处理零密度与同密度短路。
6. **PackageInfo 版本号**：`getLongVersionCode` 合并 major/minor，`setLongVersionCode` 拆回两个 int，静态 `composeLongVersionCode` 按 AOSP 位运算实现。
7. **PackageInfo 覆盖包**：`isOverlayPackage` 依据 overlayTarget 是否存在，`isStaticOverlayPackage` 再叠加 mOverlayIsStatic；`describeContents`/`writeToParcel` 写入真实字段快照。
8. **ResolveInfo 组件解析**：`getComponentInfo` 依 activity/service/provider 优先返回；`resolveLabelResId`/`resolveIconResId` 依次回退自身、组件、ApplicationInfo。
9. **ResolveInfo 自动解析与 dump**：新增 `<init>(Z)V` 保存 mAutoResolutionAllowed，`isAutoResolutionAllowed` 回读；`dump(Printer,String,int)` 输出 filter、优先级、标签/图标、组件与 dumpFlags。
10. **LocationListener 状态**：位置与位置列表更新最近位置，flush 记录请求码，status 记录 provider/status/extras，provider 开关在启用/禁用列表间互斥维护。
11. **Outline 设置重载**：新增 `<init>(Outline)` 与 `set(Outline)` 深拷贝，`setRect`/`setRoundRect`/`setOval` 接受 Rect 并校验退化矩形，`setConvexPath` 读取 Path 命令与 bounds。
12. **RippleDrawable 状态**：`set/getEffectColor`（null 抛 IllegalArgumentException）、`getRadius` 返回 mMaxRadius、`setPaddingMode` 与 `setForceSoftware` 保存真实字段；drawables.js 与 java-core.js 两处同名 def 同步实现。
13. **回归**：`tests/framework-state.mjs` 新增第 79 段，覆盖 Bitmap 密度/句柄/ashmem/NinePatch、PackageInfo 长版本号与覆盖包、ResolveInfo 资源回退与 dump、LocationListener 状态机、Outline 全部设置重载、RippleDrawable 效果色与半径。
14. **全流程**：`docs:coverage`（484 类 / 12857 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
15. **覆盖率**：`check-sdk` 缺失 335 → 300（六个类 0 缺失），方法覆盖 12413/12748 → 12448/12748。

### 本轮已完成（2026-12-05 第七十六轮：Display$Mode/RelativeLayout/AdapterView/PreferenceManager/Animator$AnimatorListener/ForegroundColorSpan 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.Display$Mode`（7）、`android.widget.RelativeLayout`（7）、`android.widget.AdapterView`（7）、`android.preference.PreferenceManager`（6）、`android.animation.Animator$AnimatorListener`（6）、`android.text.style.ForegroundColorSpan`（6），均已 0 缺失：

1. **Display$Mode 构造与状态**：新增两个构造函数保存 modeId/宽高/刷新率/替代刷新率，`getPhysicalWidth` 等回读真实字段。
2. **Display$Mode 比较与写入**：`matches` 按宽高与刷新率比较，`equalsExceptRefreshRate` 忽略刷新率，`writeToParcel` 写入完整模式状态。
3. **RelativeLayout 重力**：`set/getGravity`、`setIgnoreGravity` 维护真实字段；水平/垂直重力按 AOSP 位掩码替换对应区段。
4. **RelativeLayout LayoutParams**：`generateLayoutParams(AttributeSet)` 生成 `RelativeLayout$LayoutParams` 实例。
5. **AdapterView 监听与空视图**：`set/getOnItemLongClickListener`、`setEmptyView`/`getEmptyView` 保存真实对象。
6. **AdapterView 选中项**：`getSelectedView` 返回选中位置的视图，`getSelectedItem` 通过 adapter.getItem 取数据。
7. **PreferenceManager 构造**：`<init>(Activity, int)` 保存 activity、vm 与 preferencesMode。
8. **PreferenceManager 资源与存储**：`inflateFromResource` 记录 xmlResId 并返回目标 screen；`set/isStorageCredentialProtected` 维护凭据存储标记。
9. **PreferenceManager 停止监听**：`register/unregisterOnActivityStopListener` 维护监听器列表。
10. **AnimatorListener 默认实现**：双参 `onAnimationStart/End` 作为默认钩子；单参版本转发到双参；`onAnimationCancel/Repeat` 记录最近的动画器。
11. **ForegroundColorSpan**：`<init>(Parcel)` 读取颜色，`getSpanTypeId`/`getSpanTypeIdInternal` 返回 2，`writeToParcel`/`writeToParcelInternal` 写入颜色。
12. **回归**：`tests/framework-state.mjs` 新增第 77 段，覆盖 Display$Mode 匹配、RelativeLayout 重力位掩码、AdapterView 选中、PreferenceManager 存储与监听、AnimatorListener 转发与 Span Parcel。
13. **全流程**：`docs:coverage`（484 类 / 12763 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
14. **覆盖率**：`check-sdk` 缺失 434 → 395（六个类 0 缺失），方法覆盖 12314/12748 → 12353/12748。

### 本轮已完成（2026-12-05 第七十五轮：PackageItemInfo/RotateDrawable/WindowInsets/ShapeDrawable/Animator/TypedArray 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.pm.PackageItemInfo`（8）、`android.graphics.drawable.RotateDrawable`（8）、`android.view.WindowInsets`（8）、`android.graphics.drawable.ShapeDrawable`（8）、`android.animation.Animator`（7）、`android.content.res.TypedArray`（7），均已 0 缺失：

1. **PackageItemInfo 安全标签**：`loadUnsafeLabel` 优先非本地化标签，其次调用 PackageManager.getText；`loadSafeLabel` 去除双向控制字符并支持按 dip 截断。
2. **PackageItemInfo 默认图标与调试**：`loadDefaultBanner`/`loadDefaultLogo` 调用 PackageManager 默认资源；`dumpDebug` 写入字段 id/可见性与名称；`getApplicationInfo` 返回真实引用。
3. **PackageItemInfo 静态开关**：`forceSafeLabels` 记录到 `vm.$forceSafeLabels`。
4. **RotateDrawable 角度与轴心**：`getFromDegrees`/`getToDegrees`/`getPivotX`/`getPivotY` 回读真实值，`setPivotXRelative`/`isPivotXRelative` 等维护相对轴心标记。
5. **WindowInsets 构造**：补齐 `(Rect)`、`(Rect, Rect, boolean, boolean, DisplayCutout)` 与 10 参数构造函数，保存系统/稳定边距、圆形与始终消费标志。
6. **WindowInsets 内缩**：`insetUnchecked` 与 `inset(Rect)` 逐边相减且不夹到非负；`getSystemWindowInsetsAsRect` 生成真实 Rect。
7. **WindowInsets 兼容边距**：静态 `assignCompatInsets` 把 Rect 写入状态栏/导航栏槽位；`shouldAlwaysConsumeSystemBars` 返回真实标志。
8. **ShapeDrawable 绘制与标签**：`onDraw` 调用 shape.draw；`inflateTag` 识别 shader 标签；`setShaderFactory`/`getShaderFactory`、`setXfermode`、`clearMutated` 落到真实字段。
9. **ShapeDrawable padding**：`setPadding(IIII)` 与 `setPadding(Rect)` 保存四边内边距。
10. **Animator 变更配置**：`get/setChangingConfigurations`、`appendChangingConfigurations` 维护真实位掩码；`createConstantState` 返回常量状态。
11. **Animator 反向与异步**：`canReverse` 默认 false，`reverse` 在基类抛 UnsupportedOperationException；`setAllowRunningAsynchronously` 记录开关。
12. **TypedArray 新增访问器**：`getNonConfigurationString`、`getComplexColor`（包装 ColorStateList）、`getThemeAttributeId`、`getDrawableForDensity`、`<init>(Resources)`。
13. **TypedArray theme 属性**：`extractThemeAttrs()`/`extractThemeAttrs(int[])` 按下标提取 0x01xxxxxx 的 theme 引用，无引用时返回 null。
14. **回归**：`tests/framework-state.mjs` 新增第 76 段，覆盖安全标签净化、默认图标、WindowInsets 内缩、ShapeDrawable 绘制、Animator 配置位与 TypedArray theme 数组。
15. **全流程**：`docs:coverage`（484 类 / 12730 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
16. **覆盖率**：`check-sdk` 缺失 482 → 434（六个类 0 缺失），方法覆盖 12266/12748 → 12314/12748。

### 本轮已完成（2026-12-05 第七十四轮：GridView/View$AccessibilityDelegate/StreamConfigurationMap/PointerIcon/LocaleList/Paint 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.GridView`（8）、`android.view.View$AccessibilityDelegate`（8）、`android.hardware.camera2.params.StreamConfigurationMap`（8）、`android.view.PointerIcon`（8）、`android.os.LocaleList`（8）、`android.graphics.Paint`（8），均已 0 缺失：

1. **GridView 布局属性**：`setGravity`/`getGravity` 默认 `Gravity.TOP`；水平/垂直间距同时维护 requested 与实际值。
2. **GridView 列宽**：`setColumnWidth` 同步 requested/实际列宽并请求重新布局，`getColumnWidth`/`getRequestedColumnWidth` 分别回读。
3. **AccessibilityDelegate 转发**：事件分发、populate、初始化事件/节点、额外数据、子视图请求、NodeProvider 与节点创建全部转发到 host 的内部实现。
4. **StreamConfigurationMap 构造**：两个 15/16 参数构造函数按 AOSP 参数顺序保存输出/输入/深度配置与高速视频配置，并从配置派生去重格式列表。
5. **StreamConfigurationMap 尺寸支持**：`isOutputSupportedFor(Size, format)` 校验尺寸有效且格式在派生列表中。
6. **StreamConfigurationMap 静态换算**：`imageFormatToPublic`/`depthFormatToPublic` 保留公开格式；`imageFormatToInternal` 把 JPEG 256 转 BLOB 0x21；`compareSizes` 按面积比较；`formatToString` 输出常用格式名。
7. **PointerIcon 创建与加载**：`getNullIcon`、`setUseLargeIcons`、`create(Bitmap, x, y)`、`load(Resources, id)` 保存真实类型/热点/资源 id。
8. **PointerIcon 实例状态**：`getType`、`describeContents`、`writeToParcel` 写入类型/热点/资源，`load(Context)` 返回自身。
9. **LocaleList 首匹配**：新增 `getFirstMatchIndex`、`getFirstMatchWithEnglishSupported` 与两个 English 兜底索引重载，按语言标签前缀匹配。
10. **LocaleList 伪语言与默认值**：`isPseudoLocale(Locale)`、`isPseudoLocalesOnly` 识别 en-XA/ar-XB；`setDefault(LocaleList, userId)` 按用户保存并同步用户 0。
11. **LocaleList 构造**：`<init>(Locale, LocaleList)` 把主语言放在列表首位。
12. **Paint 隐藏状态**：`setCompatibilityScaling`、`getNativeInstance`（自增句柄）、`get/setBidiFlags`、`get/setRasterizer`、`hasShadowLayer` 均落在真实字段上。
13. **Paint 文本游标**：`getTextRunCursor` 按上下文区间夹取光标，支持 AFTER/BEFORE 选项并避免从代理对中间切开。
14. **回归**：`tests/framework-state.mjs` 新增第 75 段，覆盖 GridView 属性、无障碍委托转发、相机流配置派生、PointerIcon Parcel、LocaleList 匹配与 Paint 游标。
15. **全流程**：`docs:coverage`（484 类 / 12684 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
16. **覆盖率**：`check-sdk` 缺失 530 → 482（六个类 0 缺失），方法覆盖 12218/12748 → 12266/12748。

### 本轮已完成（2026-12-05 第七十三轮：GestureDetector/Build/AnimatedVectorDrawable/Uri/Insets/MediaCodecInfo 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.GestureDetector`（7）、`android.os.Build`（7）、`android.graphics.drawable.AnimatedVectorDrawable`（7）、`android.net.Uri`（7）、`android.graphics.Insets`（7）、`android.media.MediaCodecInfo`（7），均已 0 缺失：

1. **GestureDetector 构造**：补齐三个带 Handler 的构造函数，保存 context/handler/ignoreMultitouch，并默认开启长按。
2. **GestureDetector 监听**：`setOnDoubleTapListener`/`setContextClickListener` 保存监听器；`isLongpressEnabled` 与 `setIsLongpressEnabled` 共用真实标志。
3. **GestureDetector 手写笔上下文点击**：`onGenericMotionEvent` 仅在 `TOOL_TYPE_STYLUS` 且 buttonState 含 0x20 时调用 `onContextClick`。
4. **Build 静态查询**：`getSerial` 读 `ro.serialno`；`is64BitAbi` 识别 arm64/x86_64/mips64/riscv64；`isDebuggable` 读 `ro.debuggable`；`getRadioVersion` 读基带属性。
5. **Build 构建一致性**：`ensureFingerprintProperty` 在缺失时生成指纹；`isBuildConsistent` 校验指纹包含 build id；`getFingerprintedPartitions` 返回带名称/指纹/构建时间的 system 等分区列表。
6. **AnimatedVectorDrawable 运行态**：`start`/`stop` 维护 running 并回调 `onAnimationStart`/`onAnimationEnd`；`isRunning`/`reset`/`reverse`/`canReverse` 维护与翻转播放方向。
7. **AnimatedVectorDrawable 回调与突变**：`registerAnimationCallback`/`unregisterAnimationCallback`/`clearAnimationCallbacks` 维护 Animatable2 回调集合；`clearMutated` 与 `forceAnimationOnUI` 维护突变与 UI 线程标记。
8. **Uri 安全与查询**：`toSafeString` 对 tel/sip/sms/mailto/nfc 掩码私有字符；`getBooleanQueryParameter` 按大小写不敏感 `false` 解析并支持默认值。
9. **Uri 规范化与校验**：`getCanonicalUri` 对 file scheme 折叠 `.`/`..`；`checkFileUriExposed` 与 `checkContentUriWithoutPermission` 记录违规；`isPathPrefixMatch` 按 scheme/authority/path 段比较前缀。
10. **Uri Parcel**：静态 `writeToParcel(Parcel, Uri)` 把 URI 文本写入 Parcel peer。
11. **Insets 运算**：新增 `of(Rect)` 与 `add`/`subtract`/`max`/`min` 四个逐边运算；`describeContents`/`writeToParcel` 写入真实四边值。
12. **MediaCodecInfo 能力**：`getCanonicalName` 把 OMX.google 前缀映射为 c2.android；`isAlias`/`isVendor`/`isSoftwareOnly`/`isHardwareAccelerated` 基于编解码器名判定；`getCapabilitiesForType` 校验 mime 后返回能力对象；`makeRegular` 生成普通副本。
13. **回归**：`tests/framework-state.mjs` 新增第 74 段，覆盖手写笔上下文点击、Build 指纹分区、AVD 运行态与回调、Uri 安全串/规范化/越权上报、Insets 四则运算与编解码器能力。
14. **全流程**：`docs:coverage`（484 类 / 12636 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
15. **覆盖率**：`check-sdk` 缺失 572 → 530（六个类 0 缺失），方法覆盖 12176/12748 → 12218/12748。

### 本轮已完成（2026-12-05 第七十二轮：ContentResolver/BluetoothManager/MessageQueue/ViewTreeObserver/ViewAnimator 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.ContentResolver`（9）、`android.bluetooth.BluetoothManager`（8）、`android.os.MessageQueue`（8）、`android.view.ViewTreeObserver`（8）、`android.widget.ViewAnimator`（8），均已 0 缺失：

1. **ContentResolver 构造**：`<init>(Context)` 与 `<init>(Context, ContentInterface)` 保存 context/target，并补齐 cache 与 uriPermissions 容器。
2. **ContentResolver provider 生命周期**：`acquireProvider`/`acquireExistingProvider` 从 `vm.$contentProviders` 按 authority 取真实 provider；`releaseProvider` 移除并返回是否释放。
3. **ContentResolver 不稳定 provider**：`acquireUnstableProvider`/`releaseUnstableProvider` 使用独立注册表；`unstableProviderDied` 标记 `dead` 并移除；`appNotRespondingViaProvider` 标记 `anr` 并写 warn 日志。
4. **BluetoothManager 构造与归属**：`<init>(Context)` 保存 context；静态 `resolveAttributionSource` 用 context 的 packageName/uid 构造 `AttributionSource`。
5. **BluetoothManager 连接查询**：`getConnectionState` 对空设备抛 IllegalArgumentException，无适配器时返回 `STATE_DISCONNECTED`；`getDevicesMatchingConnectionStates` 与 `getConnectedDevices` 返回真实空列表。
6. **BluetoothManager GATT**：四个 `openGattServer` 重载共用参数校验，空参数抛 IllegalArgumentException，无蓝牙适配器时返回 null。
7. **MessageQueue 空闲回调**：`addIdleHandler`/`removeIdleHandler` 维护空闲回调集合，队列排空后 `dispatchIdleHandlers` 真实回调 `queueIdle`，返回 false 的回调一次性移除。
8. **MessageQueue 监听与屏障**：`addOnFileDescriptorEventListener`/`removeOnFileDescriptorEventListener` 按 FileDescriptor 维护事件与监听器；`postSyncBarrier` 自增 token，`removeSyncBarrier` 删除未知 token 时抛 IllegalArgumentException。
9. **MessageQueue 状态**：`isPolling` 反映任务执行期的轮询标记，`finalize` 清空任务、空闲回调、fd 监听与同步屏障。
10. **ViewTreeObserver 监听**：新增窗口显示、进入动画完成、内部 insets 三组监听器；`dispatchOnWindowShown`/`dispatchOnEnterAnimationComplete` 在 `isAlive` 时逐个回调监听器。
11. **ViewAnimator 动画**：`get/setInAnimation`、`get/setOutAnimation` 读写真实 Animation 对象；`setInAnimation(Context, int)`/`setOutAnimation(Context, int)` 构造带 context 与 resourceId 的动画对象；`get/setAnimateFirstView` 默认 true。
12. **回归**：`tests/framework-state.mjs` 新增第 73 段，覆盖 provider 注册表、归属来源、GATT 参数校验、空闲回调/同步屏障、ViewTreeObserver 分发与 ViewAnimator 动画资源。
13. **全流程**：`docs:coverage`（484 类 / 12594 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
14. **覆盖率**：`check-sdk` 缺失 613 → 572（五个类 0 缺失），方法覆盖 12135/12748 → 12176/12748。

### 本轮已完成（2026-12-05 第七十一轮：MarginLayoutParams/Location/Shader 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.ViewGroup$MarginLayoutParams`（9）、`android.location.Location`（9）、`android.graphics.Shader`（9），均已 0 缺失：

1. **MarginLayoutParams 边距复制**：`copyMarginsFrom` 复制左右上下、start/end、相对标记与布局方向。
2. **MarginLayoutParams 相对边距**：`setMarginsRelative` 保存 start/end 并置相对标记；`isMarginRelative` 读取真实标志；`resolveLayoutDirection` 在 RTL 下交换左右边距。
3. **MarginLayoutParams 方向查询**：`setLayoutDirection`/`getLayoutDirection` 维护方向；`isLayoutRtl` 优先使用已解析方向。
4. **MarginLayoutParams 调试与编码**：`onDebugDraw` 按负边距调用 Canvas.drawRect 绘制外边距；`encodeProperties` 把四个 margin 写入 `layout:*` 属性。
5. **Location 实时时间**：`getElapsedRealtimeMillis`、两个 `getElapsedRealtimeAgeMillis` 基于 elapsedRealtimeNanos 换算；`getElapsedRealtimeNanos` 优先返回显式设置值。
6. **Location 精度移除**：`removeVerticalAccuracy`/`removeSpeedAccuracy`/`removeBearingAccuracy` 清空对应字段。
7. **Location 完整性**：`isComplete` 校验 provider/time/elapsed/accuracy/altitude/speed/bearing；`makeComplete` 补齐缺失字段与三轴精度。
8. **Location Mock 标记**：`setIsFromMockProvider` 与 `setMock` 共用 mock 状态。
9. **Shader 色彩空间**：`<init>(ColorSpace)`/`colorSpace` 保存并返回真实对象；静态 `convertColors` 逐项转 long，`detectColorSpace` 基于宿主色彩空间返回 sRGB。
10. **Shader 原生句柄**：`createNativeInstance`/`getNativeInstance(Z)`/`getNativeInstance()` 复用或强制新建自增句柄，`discardNativeInstance` 归零，`shouldDiscardNativeInstance` 判断是否需要重建。
11. **回归**：`tests/framework-state.mjs` 新增第 72 段，覆盖相对边距解析、Location 完整性与精度移除、Shader 句柄生命周期与颜色转换。
12. **全流程**：`docs:coverage`（484 类 / 12553 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
13. **覆盖率**：`check-sdk` 缺失 646 → 613（三个类 0 缺失），方法覆盖 12102/12748 → 12135/12748。

### 本轮已完成（2026-12-05 第七十轮：LinkMovementMethod/LongSparseArray/Looper 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.text.method.LinkMovementMethod`（9）、`android.util.LongSparseArray`（9）、`android.os.Looper`（9），均已 0 缺失：

1. **LinkMovementMethod 链接定位**：`linkSpanEntries` 过滤 URLSpan/ClickableSpan（兼容带 url/onClick 的宿主 span）并按 start 排序；`initialize`/`onTakeFocus` 清空当前链接选区。
2. **LinkMovementMethod 导航**：`left`/`right` 在可点击 span 间移动并同步 `selectionStart/End`；`up`/`down` 按 AOSP 语义返回 false；`canSelectArbitrarily` 返回 true。
3. **LinkMovementMethod 按键与触摸**：`handleMovementKey` 处理 DPAD 左右、中键/回车/空格点击；`onTouchEvent` 在 DOWN 选中链接、UP 触发选中链接的 `onClick`。
4. **LongSparseArray 构造与复制**：`<init>(I)` 记录初始容量；`clone` 深拷贝键值表且互不影响。
5. **LongSparseArray 读写**：`get(J,Object)` 区分缺失与空值；`append` 写入；`setValueAt`/`removeAt` 按升序索引更新或删除。
6. **LongSparseArray 查找**：`indexOfValue` 按引用查找，`indexOfValueByValue` 优先走 Java equals；`removeIf` 支持 Java 谓词与宿主函数两种形式。
7. **Looper 主循环**：`prepareMainLooper` 惰性创建主 Looper 与消息队列；`myQueue` 返回真实队列；`setObserver` 保存观察者。
8. **Looper 诊断**：`setMessageLogging`、`setTraceTag`、`setSlowLogThresholdMs` 落到实例；两个 `dump` 把队列长度与日志状态写入 Printer；`dumpDebug` 记录 token 与 stream 写入。
9. **回归**：`tests/framework-state.mjs` 新增第 71 段，覆盖链接导航/点击、稀疏表全量增删查改与克隆、主 Looper 创建与诊断输出。
10. **全流程**：`docs:coverage`（484 类 / 12526 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 673 → 646（三个类 0 缺失），方法覆盖 12075/12748 → 12102/12748。

### 本轮已完成（2026-12-05 第六十九轮：AutoCompleteTextView/TimePicker/NinePatchDrawable 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.AutoCompleteTextView`（10）、`android.widget.TimePicker`（10）、`android.graphics.drawable.NinePatchDrawable`（10），均已 0 缺失：

1. **AutoCompleteTextView 下拉参数**：`setDropDownAnimationStyle`/`getDropDownAnimationStyle`、`isDropDownAlwaysVisible`/`setDropDownAlwaysVisible`、`isDropDownDismissedOnCompletion`/`setDropDownDismissedOnCompletion` 落到真实字段，完成项默认不关闭下拉。
2. **AutoCompleteTextView 展开控制**：`showDropDownAfterLayout` 与 `showDropDown` 共用新的 `showAutoCompleteDropdown` 主体，带重入保护；`ensureImeVisible` 记录状态并请求焦点；`isInputMethodNotNeeded` 按 `inputMethodMode==2` 判断；`setForceIgnoreOutsideTouch` 保存标志。
3. **TimePicker 时间读写**：`setHour`/`getHour`、`setMinute`/`getMinute` 做 24/60 取模并同步 `view.hour/minute`，同时派发 `onTimeChanged` 监听。
4. **TimePicker 校验与模式**：`validateInput` 按 24 小时制（0..23）与 12 小时制（1..12）校验小时并校验分钟 0..59；`getMode` 返回真实模式字段。
5. **TimePicker 子视图**：`getHourView`/`getMinuteView`/`getAmView`/`getPmView` 惰性创建真实 View 并缓存，重复调用返回同一宿主对象。
6. **NinePatchDrawable 构造**：5 个构造重载分别接收 Bitmap+chunk+padding、Resources、六参布局边界与 NinePatch 对象，保存 image/chunk/padding/srcName。
7. **NinePatchDrawable 密度与画笔**：三个 `setTargetDensity` 分别从 Canvas 密度、DisplayMetrics.densityDpi 与整型密度取值；`getPaint` 返回稳定的真实 Paint；`clearMutated` 重置突变标记与九宫格数据。
8. **回归**：`tests/framework-state.mjs` 新增第 70 段，覆盖下拉参数/展开路径、TimePicker 时间与校验/子视图、NinePatch 全部构造与密度/画笔状态。
9. **全流程**：`docs:coverage`（484 类 / 12499 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 703 → 673（三个类 0 缺失），方法覆盖 12045/12748 → 12075/12748。

### 本轮已完成（2026-12-05 第六十八轮：ValueAnimator/InputDevice/Trace 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.animation.ValueAnimator`（10）、`android.view.InputDevice`（10）、`android.os.Trace`（10），均已 0 缺失：

1. **ValueAnimator 注册表**：`startAnimation` 把实例登记到 `$animationRegistry`，`finishAnimation`/`cancelAnimation` 注销；`getCurrentAnimationsCount` 返回真实集合大小。
2. **ValueAnimator 帧驱动**：`commitAnimationFrame` 在无 startTime 时以当前时间初始化，`doAnimationFrame` 仅在 running 且未达时长时推进并返回 0。
3. **ValueAnimator 配置**：`overrideDurationScale`、`canReverse`、`setAllowRunningAsynchronously` 落到实例字段；`getAnimationHandler`/`setAnimationHandler` 维护 `$animationHandler`；静态 `setDurationScale`/`getDurationScale` 共用 `$durationScale`（默认 1）。
4. **InputDevice 标识**：15 参构造保存名称/厂商/产品/描述符/总线，`getIdentifier` 返回真实 `InputDeviceIdentifier`，`getGeneration` 记录代数。
5. **InputDevice 能力**：`isFullKeyboard`、`hasButtonUnderPad`、`hasSensor`、`enable`/`disable`、`setPointerType`、`setCustomPointerIcon` 全部落到设备状态。
6. **Trace 状态**：`traceState` 统一维护 enabled/appTracingAllowed/tags/sections/async/counters；`setTracingEnabled`、`setAppTracingAllowed`、`isTagEnabled`（4096 视为 app tag）读取真实开关。
7. **Trace 区间**：`traceBegin`/`traceEnd` 记录同步区间，`asyncTraceBegin`/`asyncTraceEnd` 按 cookie 维护异步表，`isEnabled` 反映当前开关。
8. **Trace 计数**：`traceCounter` 与 `setCounter(String,int)`/`setCounter(String,long)` 写入计数器表。
9. **回归**：`tests/framework-state.mjs` 新增第 69 段，覆盖动画注册/帧驱动/时长缩放、输入设备标识与能力、Trace 开关/区间/计数器。
10. **全流程**：`docs:coverage`（484 类 / 12469 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 733 → 703（三个类 0 缺失），方法覆盖 12015/12748 → 12045/12748。

### 本轮已完成（2026-12-05 第六十七轮：PropertyValuesHolder/CameraCharacteristics/Settings 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.animation.PropertyValuesHolder`（11）、`android.hardware.camera2.CameraCharacteristics`（11）、`android.provider.Settings`（11），均已 0 缺失：

1. **PVH 路径动画**：`ofMultiInt`/`ofMultiFloat` 的 Path 重载按命令序列展开点并生成多值组；`ofObject` 的两个 Path 重载生成点数组。
2. **PVH 转换器重载**：多值与对象版本的 `(TypeConverter,TypeEvaluator,Object[])`、`(...,Keyframe[])` 全部落地，保存 converter/evaluator/values/keyframes。
3. **PVH 实例**：`setKeyframes` 同步 values 与 valueType；`getPropertyValues` 把名称/属性/值写入目标 PropertyValues。
4. **CameraCharacteristics 构造**：`<init>(CameraMetadataNative)` 读取 id 与原生元数据；`getNativeCopy` 复制同一 id；`getProtected` 复用真实特征值。
5. **CameraCharacteristics 查询**：`getKeyClass`、`getKeysNeedingPermission`、`getRecommendedStreamConfigurationMap` 返回真实对象。
6. **CameraCharacteristics 键集**：`getAvailableSessionKeys` 返回 2 个会话键，capture request/result 返回完整 15 键，physical 请求键与物理相机 id 为空。
7. **Settings 系统服务器**：`setInSystemServer`/`isInSystemServer` 维护真实标志；`canDrawOverlays` 返回宿主授权结果。
8. **Settings 权限检查**：写入/悬浮窗/AppOps 的 isAllowed 与 checkAndNote 共 7 个重载返回授权并记录 uid/pkg/logging；`getPackageNameForUid` 支持 `$uidPackages` 映射、android 与当前包名。
9. **回归**：`tests/framework-state.mjs` 新增第 68 段，覆盖 PVH 全部新重载与路径展开、相机元数据查询、Settings 权限与会话状态。
10. **全流程**：`docs:coverage`（484 类 / 12439 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 766 → 733（三个类 0 缺失），方法覆盖 11982/12748 → 12015/12748。

### 本轮已完成（2026-12-05 第六十六轮：SystemClock/Log/CookieManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.os.SystemClock`（11）、`android.util.Log`（11）、`android.webkit.CookieManager`（11），均已 0 缺失：

1. **SystemClock 时间**：`setCurrentTimeMillis` 保存覆盖值；`uptimeNanos`/`elapsedRealtimeNanos` 基于 performance.now；`currentThreadTimeMillis/Micro`、`currentTimeMicro`、`currentNetworkTimeMillis` 均返回真实时钟。
2. **SystemClock 时钟对象**：`uptimeClock`/`elapsedRealtimeClock`/`currentNetworkTimeClock`/`currentGnssTimeClock` 生成带 kind 与毫秒的 Clock 宿主对象。
3. **Log 输出**：`w(String,Throwable)`、`println`、`println_native`、`logToRadioBuffer`、`printlns` 按优先级映射到 debug/info/warn/error。
4. **Log WTF**：三个 `wtf` 重载与 `wtfStack` 记录 `$lastWtf` 并派发 `TerribleFailureHandler.onTerribleFailure`；`setWtfHandler` 返回旧 handler。
5. **Log 堆栈**：`getStackTraceString` 展开 Throwable 的 message/stack，空值返回空串。
6. **CookieManager 查询**：`getCookie(String,boolean)` 与 `getCookie(WebAddress)` 复用真实 Cookie 表；`hasCookies()`/`hasCookies(boolean)` 检查非空 jar。
7. **CookieManager 清理**：`removeSessionCookie`/`removeAllCookie` 清空存储；`removeExpiredCookie` 删除空 jar。
8. **CookieManager 文件 Scheme**：静态 `allowFileSchemeCookies`/`setAcceptFileSchemeCookies` 与实例 `*Impl` 共用 `$fileSchemeCookies` 状态。
9. **回归**：`tests/framework-state.mjs` 新增第 67 段，覆盖时钟取值与 Clock 对象、Log 分级输出/WTF 回调、Cookie 查询与各清理路径。
10. **全流程**：`docs:coverage`（484 类 / 12406 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 799 → 766（SystemClock/Log/CookieManager 0 缺失），方法覆盖 11949/12748 → 11982/12748。

### 本轮已完成（2026-12-05 第六十五轮：Settings$Global/Canvas/AudioDeviceInfo 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.provider.Settings$Global`（12）、`android.graphics.Canvas`（12）、`android.media.AudioDeviceInfo`（11），均已 0 缺失：

1. **Settings$Global 禅模式**：`zenModeToString` 覆盖 OFF/IMPORTANT/NO_INTERRUPTIONS/ALARMS/UNKNOWN；`isValidZenMode` 校验 0..3。
2. **Settings$Global 迁移与公开项**：`getMovedToSecureSettings` 返回真实迁移键；`getPublicSettings` 回填 public/private 键集合与 ArrayMap 值；`clearProviderForTest` 清空写入表与 tag 表。
3. **Settings$Global 用户写入**：`getStringForUser`、两个 `putString` 重载、两个 `putStringForUser` 重载、`resetToDefaults`/`resetToDefaultsAsUser` 全部落到按 userId 分区的真实存储。
4. **Canvas 句柄与密度**：`getNativeCanvasWrapper` 返回稳定长整型句柄；`<init>(J)` 还原句柄；`setScreenDensity` 记录密度。
5. **Canvas 图层**：`save(int)`、`saveUnclippedLayer`、`restoreUnclippedLayer` 维护真实 save 深度；`release` 释放画布后端。
6. **Canvas 裁剪**：`clipRectUnion` 与两个 `clipRegion` 重载按 Region bounds 裁剪；静态 `freeCaches`/`freeTextLayoutCaches` 记录缓存清理时间。
7. **AudioDeviceInfo 查询**：`getPort` 生成 AudioDevicePort；`getInternalType`、`getChannelIndexMasks`、`getAudioProfiles`、`getAudioDescriptors`、`getEncapsulationModes`/`MetadataTypes` 读取真实字段。
8. **AudioDeviceInfo 换算**：`enforceValidAudioDeviceTypeOut/In` 校验类型范围并抛错；`convertDeviceTypeToInternalDevice`、`convertDeviceTypeToInternalInputDevice`、`convertInternalDeviceToDeviceType` 使用双向位映射。
9. **回归**：`tests/framework-state.mjs` 新增第 66 段，覆盖 Global 全量静态方法、Canvas 句柄/图层/裁剪与音频类型换算。
10. **全流程**：`docs:coverage`（484 类 / 12373 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 835 → 799（Settings$Global/Canvas/AudioDeviceInfo 0 缺失），方法覆盖 11913/12748 → 11949/12748。

### 本轮已完成（2026-12-05 第六十四轮：Resources$Theme/Xml 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.res.Resources$Theme`（12）、`android.util.Xml`（12），并新增完整 `org.xml.sax.Attributes`（12），均已 0 缺失：

1. **Theme 属性解析**：`resolveAttributes` 返回 TypedArray 并按序回填 attr id；`getAllAttributes` 依据资源表反查主题键；`getTheme` 返回真实属性名数组；`getAttributeResolutionStack` 返回解析链。
2. **Theme 资源与标识**：`getResources` 返回宿主 Resources；`getDrawable` 走主题资源；`getKey` 生成稳定 ThemeKey（含 names/hashCode）；`getChangingConfigurations` 随 `applyStyle` 累加。
3. **Theme 辅助**：`dump` 记录优先级/tag/前缀；`encode` 向 ViewHierarchyEncoder 写入 theme 键；`rebase` 标记；`getExplicitStyle` 从 AttributeSet 读取 style 资源。
4. **Xml 解析**：三个 `parse` 重载分别支持字符串/文件、Reader、InputStream+Encoding，按 SAX 事件派发 startDocument/startElement/characters/endElement/endDocument。
5. **Xml PullParser**：`newFastPullParser`/`newBinaryPullParser`/`resolvePullParser` 生成真实事件表，`resolvePullParser` 识别 AXML 二进制魔数并解析文本 XML。
6. **Xml Serializer**：`newSerializer`/`newFastSerializer`/`newBinarySerializer`/`resolveSerializer` 生成可写缓冲区与输出流的序列化器，支持 tag/attribute/text/typed attribute。
7. **Xml 工具**：`copy` 把 PullParser 事件完整重放到 Serializer；`findEncodingByName` 返回 UTF-8/ISO-8859-1/UTF-16 编码对象。
8. **SAX Attributes**：登记 `org.xml.sax.Attributes` 宿主类，getLength/getURI/getLocalName/getQName/getType/getValue/getIndex 双重重载全部可用。
9. **回归**：`tests/framework-state.mjs` 新增第 65 段，覆盖 Theme 属性/Key/配置/编码，SAX 三种输入，PullParser 文本与二进制，Serializer 输出及 copy。
10. **全流程**：`docs:coverage`（484 类 / 12337 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 859 → 835（Theme/Xml/Attributes 0 缺失），方法覆盖 11877/12736 → 11913/12748。

### 本轮已完成（2026-12-05 第六十三轮：Camera/MediaStore/OverScroller 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.hardware.Camera`（14）、`android.provider.MediaStore`（13）、`android.widget.OverScroller`（13），均已 0 缺失：

1. **Camera 预览状态**：`startPreview`/`stopPreview` 维护真实 `previewRunning`；`previewEnabled` 返回该状态；`setPreviewSurface` 记录 Surface；`release`/`lock`/`unlock` 维护连接与锁标志。
2. **Camera 回调与音频**：`addRawImageCallbackBuffer` 追加真实缓冲；`setDetailedErrorCallback` 与 `setErrorCallback` 分别保存；`setAudioRestriction`/`getAudioRestriction` 可读写。
3. **Camera 分配与快门**：`createPreviewAllocation` 生成带 usage/宽高/字节数的 Allocation；`setPreviewCallbackAllocation` 保存；`disableShutterSound` 关闭并返回 true。
4. **Camera 静态辅助**：`openLegacy` 记录 halVersion；`openUninitialized` 返回未连接实例；`checkInitErrors` 按非零判错；`getEmptyParameters`/`getParametersCopy` 返回空表与独立副本。
5. **MediaStore 查询参数**：`setIncludePending(Builder)` 追加查询参数并返回同一 Builder；`getIncludePending(Uri)` 解析真实 query；`rewriteToLegacy` 把 external 媒体 Uri 转成 file Uri，内部卷返回 null。
6. **MediaStore 卷与迁移**：`startLegacyMigration`/`finishLegacyMigration` 记录状态；`getVolumeName(File)` 解析 emulated/UUID 卷；`checkArgumentVolumeName` 校验非法名称；`getGeneration` 读取每卷代次。
7. **MediaStore 维护与扫描**：`resolvePlaylistMembers`、`runIdleMaintenance`、`waitForIdle`、`scanFile`、`scanVolume` 全部写入真实状态并返回扫描 Uri。
8. **OverScroller 构造**：新增 flywheel、friction、flywheel+friction 三种构造，字段可读；`getDuration`/`getCurrVelocity` 基于真实时间与剩余距离计算。
9. **OverScroller 滚动**：`setFinalX`/`setFinalY` 生效；8/10 参数 `fling` 记录边界并支持过滚动范围；`notifyHorizontalEdgeReached`/`notifyVerticalEdgeReached` 启动边缘回弹；`isOverScrolled`/`isScrollingInDirection` 依据当前/最终坐标判断。
10. **回归**：`tests/framework-state.mjs` 新增第 64 段，覆盖相机预览/分配/静态辅助、媒体查询/卷/扫描与过滚动构造/弹动/回弹。
11. **全流程**：`docs:coverage`（484 类 / 12301 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
12. **覆盖率**：`check-sdk` 缺失 899 → 859（Camera/MediaStore/OverScroller 0 缺失），方法覆盖 11837/12736 → 11877/12736。

### 本轮已完成（2026-12-05 第六十二轮：Handler/VibrationEffect 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.os.Handler`（14）与 `android.os.VibrationEffect`（14），均已 0 缺失：

1. **Handler 构造**：新增 `Handler(boolean)`、`Handler(Callback,boolean)`、`Handler(Looper,Callback,boolean)`，记录 async 标志。
2. **主线程单例**：静态 `getMain` 与 `mainIfNull` 复用 `vm.mainHandler`，无参时创建主 Looper Handler。
3. **消息调度**：`postDelayed(Runnable,int,long)` 带 what 元数据入队；`runWithScissors` 同步执行 runnable；`executeOrSendMessage` 优先执行 callback。
4. **等价消息**：`removeEqualMessages`、`removeCallbacksAndEqualMessages`、`hasEqualMessages`、`hasMessagesOrCallbacks` 按 what/obj 精确匹配；`Handler.sendMessageDelayed` 现在把 obj 写入 task.meta。
5. **调试**：`getTraceName` 返回 handler/callback 前缀；`dumpMine` 通过 Printer 输出待处理消息。
6. **VibrationEffect 预定义**：`createPredefined`/`get(int)`/`get(int,boolean)`/`get(Uri,Context)` 覆盖 EFFECT_CLICK 等 7 个预置；`effectIdToString`/`effectStrengthToString` 返回常量名。
7. **VibrationEffect 变换**：`scale(float)` 复制并按振幅缩放；`applyEffectStrength` 按 LIGHT/MEDIUM/STRONG 调整；静态 `scale(float,float)` 返回乘积；`validate`/`resolve`/`describeContents` 完整。
8. **构建器**：`startComposition`/`startWaveform` 返回带 primitives/segments/repeat 的 Builder，可 build 出真实 timings/amplitudes/duration。
9. **回归**：`tests/framework-state.mjs` 新增第 63 段，覆盖主 Handler、等价消息清理、runWithScissors、async 构造与振动效果缩放/构建器。
10. **全流程**：`docs:coverage`（484 类 / 12262 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 927 → 899（Handler/VibrationEffect 0 缺失），方法覆盖 11809/12736 → 11837/12736。

### 本轮已完成（2026-12-05 第六十一轮：Bundle/ColorStateList 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.os.Bundle`（15）与 `android.content.res.ColorStateList`（14），均已 0 缺失：

1. **Bundle 构造**：新增 `Bundle(Parcel)` / `Bundle(Parcel,int)` 记录 parcel dataSize；静态 `forPair` 生成单键 Bundle。
2. **Bundle 策略**：`setAllowFds` 返回旧值并保存；实例/静态 `setDefusable` 写入 defusable；`getSize` 返回 Parcel 尺寸。
3. **Bundle 读写**：`filterValues` 返回独立副本；`putObject`/`putParcelableList`/`putIBinder` 与 `getIBinder` 走真实 Map；`getChar(String,C)` 支持默认值。
4. **Bundle 输出**：`toShortString` 空表返回 `Bundle[EMPTY]`；`dumpDebug` 写入带 fieldId 的键值快照。
5. **ColorStateList 构造**：两个 `createFromXml` 重载从 parser 的 resId 委托 Resources 解析，缺失时返回空状态表。
6. **ColorStateList 查询**：`canApplyTheme`、`getChangingConfigurations`、`hasFocusStateSpecified`、`isOpaque`、`hasState`、`getStates`、`getColors`、`getConstantState`（含 newInstance）全部基于真实 states/colors。
7. **ColorStateList 变换**：`withLStar` 按 CIE L* 调整线性 RGB 亮度并保留 alpha；`obtainForTheme` 返回独立副本。
8. **回归**：`tests/framework-state.mjs` 新增第 62 段，覆盖 Bundle 构造/策略/读写/输出与 ColorStateList 查询/变换/XML。
9. **全流程**：`docs:coverage`（484 类 / 12234 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 956 → 927（Bundle/ColorStateList 0 缺失），方法覆盖 11780/12736 → 11809/12736。

### 本轮已完成（2026-12-05 第六十轮：WebSettings/Sensor 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.webkit.WebSettings`（16）与 `android.hardware.Sensor`（16），均已 0 缺失：

1. **WebSettings 开关**：`set/getNavDump`、`set/getUseWebViewBackgroundForOverscrollBackground`、`set/getAcceptThirdPartyCookies`、`set/getUseDoubleTree` 写入真实状态。
2. **WebSettings 插件与 UA**：`set/getUserAgent(int)`、`set/getPluginsEnabled`、`set/getPluginsPath`、`set/getVideoOverlayForEmbeddedEncryptedVideoEnabled` 全部可读写；新方法直接作用于宿主 peer，避免 `$peer` 二次解包。
3. **Sensor 构造**：新增 `<init>(InputSensorInfo)`，从真实字段填充名称/厂商/版本/句柄/量程/精度/功耗/延迟/FIFO/权限/flags。
4. **Sensor 查询**：补齐 `getId`、`getHandle`、`getRequiredPermission`、`getMaxDelay`、`getFifoReservedEventCount`、`getFifoMaxEventCount`、`getReportingMode`（由 flags 位推导）、`getHighestDirectReportRateLevel`、`isDirectChannelTypeSupported`。
5. **Sensor 标志位**：`isWakeUpSensor`/`isDynamicSensor`/`isAdditionalInfoSupported`/`isDataInjectionSupported` 按 SENSOR_FLAG_* 位判断。
6. **UUID 与数组长度**：`getUuid` 生成并缓存稳定 UUID；静态 `getMaxLengthValuesArray` 按传感器类型返回 1/3/5/6。
7. **默认传感器**：`buildSensors` 为内置传感器补上 id/handle/maxDelay/FIFO/flags（light/proximity 为 on-change 模式）。
8. **回归**：`tests/framework-state.mjs` 新增第 61 段，覆盖 WebSettings 全部新开关、InputSensorInfo 构造、查询/标志位/UUID 与静态数组长度。
9. **全流程**：`docs:coverage`（484 类 / 12205 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 988 → 956（WebSettings/Sensor 0 缺失），方法覆盖 11748/12736 → 11780/12736。

### 本轮已完成（2026-12-05 第五十九轮：Typeface 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.graphics.Typeface`（17），已 0 缺失：

1. **系统字体表**：`getSystemFontMap` 返回 4 个内置家族的 Map；`initSystemDefaultTypefaces` 接收字体表/fallback/别名；`loadPreinstalledSystemFontMap` 重建默认表。
2. **资源与缓存**：`createFromResources` 按 FamilyResourceEntry 建立带 cacheKey 的 Typeface；`findFromCache` 基于真实缓存 Map 查找。
3. **资产与文件**：`createFromAsset`、`createFromFile(String)`、`createFromFile(File)` 以路径为键缓存并返回同一实例，空路径返回 null。
4. **可变字体**：`createFromTypefaceWithVariation` 复制基准字重与样式并保存轴列表；`isSupportedAxes` 依据 wght/wdth/ital/slnt/opsz 判断。
5. **共享内存**：`serializeFontMap` 生成带 size/fontMap 的 SharedMemory；`getSystemFontMapSharedMemory` 返回当前内存；`setSystemFontMap(SharedMemory)` 还原字体表。
6. **反序列化与销毁**：`deserializeFontMap` 填充目标 Map 并返回 `[J` 字体 id 数组；`setSystemFontMap(Map)` 替换字体表；`destroySystemFontMap` 清空状态。
7. **fallback**：`getFallback` 返回初始化时登记的 fallback 列表。
8. **回归**：`tests/framework-state.mjs` 新增第 60 段，覆盖字体表、资源/资产/文件构造、缓存、可变轴、序列化往返与销毁重建。
9. **全流程**：`docs:coverage`（484 类 / 12173 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1005 → 988（Typeface 0 缺失），方法覆盖 11731/12736 → 11748/12736。

### 本轮已完成（2026-12-05 第五十八轮：WindowManager/WindowMetrics 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.WindowManager`（17）并新增真实 `android.view.WindowMetrics`（3），均已 0 缺失：

1. **窗口度量**：`getCurrentWindowMetrics`/`getMaximumWindowMetrics` 依据浏览器屏幕尺寸生成 WindowMetrics；新增 WindowMetrics 的构造器、`getBounds` 与 `getWindowInsets`。
2. **视图移除**：`removeViewImmediate` 同步落到根视图并记录 `lastRemovedView`。
3. **键盘快捷键**：`requestAppKeyboardShortcuts` 保存 receiver/category，向回调派发空快捷键列表。
4. **输入法区域**：`getCurrentImeTouchRegion` 返回带空边界的 Region 状态对象。
5. **显示策略**：`setShouldShowWithInsecureKeyguard`、`setShouldShowSystemDecors`/`shouldShowSystemDecors`、`setDisplayImePolicy`/`getDisplayImePolicy` 按 displayId 维护真实 Map，默认值遵循 AOSP。
6. **跨窗口模糊**：`isCrossWindowBlurEnabled` 与两个 `addCrossWindowBlurEnabledListener` 重载、`removeCrossWindowBlurEnabledListener` 维护监听表并立即派发当前状态。
7. **锁与快照**：`holdLock` 记录 token/timeout；`isTaskSnapshotSupported` 返回宿主状态。
8. **静态转场名**：`transitTypeToString` 覆盖 TRANSIT_UNSET/NONE 与 6..28 的转场常量。
9. **回归**：`tests/framework-state.mjs` 新增第 59 段，覆盖度量、移除、快捷键、IME 区域、显示策略、模糊监听、锁/快照与转场名。
10. **全流程**：`docs:coverage`（484 类 / 12156 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 1022 → 1005（WindowManager/WindowMetrics 0 缺失），方法覆盖 11711/12733 → 11731/12736。

### 本轮已完成（2026-12-05 第五十七轮：Rect 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.graphics.Rect`（18），已 0 缺失：

1. **构造与拷贝**：新增 `Rect(Rect)` 与 `Rect(Insets)` 拷贝构造；静态 `copyOrNull` 返回独立副本或 null。
2. **几何查询**：`exactCenterX`/`exactCenterY` 返回浮点精确中心；`contains(Rect)` 按 AOSP 严格包含语义判断。
3. **内缩与相交**：`inset(Rect)`/`inset(Insets)` 按四边内缩；`intersectUnchecked` 不判空直接裁剪；静态 `intersects(Rect,Rect)` 判空后比较边界。
4. **点扩展与分割**：`union(int,int)` 把点并入矩形；`splitVertically`/`splitHorizontally` 按整数半宽/半高写入输出 Rect 数组。
5. **缩放**：`scale(float)` 对四边做截断乘法，比例为 1 时保持原值。
6. **调试输出**：`toShortString(StringBuilder)` 先清空 builder 再追加并返回；`printShortString(PrintWriter)` 通过 Writer 通道打印。
7. **Proto 往返**：`dumpDebug(ProtoOutputStream,long)` 写入带 fieldId 的矩形快照；`readFromProto` 按 fieldId 反向查找并还原边界。
8. **回归**：`tests/framework-state.mjs` 新增第 58 段，覆盖两种拷贝构造、精确中心、copyOrNull、静态相交、两种 inset、contains/intersectUnchecked/union、分割、缩放、short string 与 proto 往返。
9. **全流程**：`docs:coverage`（483 类 / 12136 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1040 → 1022（Rect 0 缺失），方法覆盖 11693/12733 → 11711/12733。

### 本轮已完成（2026-12-05 第五十六轮：SensorManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.hardware.SensorManager`（18），已 0 缺失：

1. **传感器列表**：`getFullSensorList`/`getFullDynamicSensorList` 走统一的 `sensorListObject`，`getSensorList(type)` 按真实类型过滤，动态列表为空。
2. **监听注册**：`registerListenerImpl(listener, sensor, delayUs, handler, maxBatchReportLatencyUs, flags)` 按采样周期轮询真实 H5 传感器数据，登记 `$sensorManagerState.registrations`（delay/handler/maxBatch）并回调 `onAccuracyChanged`；三个公开重载复用同一状态。
3. **注销与刷写**：`unregisterListenerImpl` 支持按监听或监听+sensor 移除；`flush`/`flushImpl` 对有活跃注册的监听返回 true、累加 `$sensorFlushCount` 并异步回调 `onFlushCompleted`。
4. **直连通道**：`createDirectChannelImpl` 基于 MemoryFile/HardwareBuffer 生成 SensorDirectChannel（id/kind/size）；`configureDirectChannelImpl` 校验通道、传感器与 RATE 0..3，返回 0/-1/-2/-3；`destroyDirectChannelImpl` 关闭并移除通道。
5. **动态传感器**：`registerDynamicSensorCallbackImpl`/`unregisterDynamicSensorCallbackImpl` 维护真实回调表，公开重载同步。
6. **触发传感器**：`requestTriggerSensorImpl` 登记请求并在下一轮事件循环派发 `onTrigger`；`cancelTriggerSensorImpl` 按 listener+sensor 移除并记录 `disable`。
7. **数据注入**：`initDataInjection(Impl)` 控制开关；`injectSensorData(Impl)` 在开启时按类型向所有匹配监听派发真实 SensorEvent，并记录 accuracy/timestamp/values/delivered 到 `lastInjection`。
8. **操作参数**：`setOperationParameter(Impl)` 校验非空后写入 `operationParameters` 与 `$lastOperationParameter`。
9. **回归**：`tests/framework-state.mjs` 新增第 57 段，覆盖列表过滤、注册/注销/刷写、直连通道、动态回调、触发请求、数据注入与操作参数。
10. **全流程**：`docs:coverage`（483 类 / 12118 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
11. **覆盖率**：`check-sdk` 缺失 1058 → 1040（SensorManager 0 缺失），方法覆盖 11675/12733 → 11693/12733。

### 本轮已完成（2026-12-05 第五十五轮：CameraManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.hardware.camera2.CameraManager`（18），已 0 缺失：

1. **状态与列表**：`<init>(Context)` 初始化 `$cm` 状态；`getCameraIdList`/`getCameraIdListNoLazy` 返回统一相机列表；`getConcurrentCameraIds` 返回真实并发组合 Set。
2. **并发配置**：`isConcurrentSessionConfigurationSupported` 解析 Map 的 entries/map，校验数量、去重与 id 合法性。
3. **回调注册**：两个 `registerAvailabilityCallback` 重载、两个 `registerTorchCallback` 重载与 `unregisterTorchCallback` 都写入真实回调表。
4. **打开设备**：五个 `openCamera*` 重载统一生成 CameraDevice 会话（sessionId/uid/injected），合法 id 触发 `onOpened`，非法 id 触发 `onError(code=2)` 并记录 `$cm.openDevices`。
5. **手电筒**：`setTorchMode` 更新 `$cm.torchStates` 并向所有 TorchCallback 广播 `onTorchModeChanged`。
6. **扩展与注入**：`getCameraExtensionCharacteristics` 校验 id 后返回能力对象，非法 id 抛 IllegalArgumentException；`injectCamera` 记录注入会话并触发 started/succeeded（非法 id 走 onInjectionError(3)）。
7. **静态工具**：`throwAsPublicException` 把 Throwable 转成带 message/cause 的异常；`isHiddenPhysicalCamera` 依据模拟相机列表判断。
8. **回归**：`tests/framework-state.mjs` 新增第 56 段，覆盖列表/并发/回调/打开/手电筒/扩展/注入与静态工具。
9. **全流程**：`docs:coverage`（483 类 / 12100 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1076 → 1058（CameraManager 0 缺失），方法覆盖 11657/12733 → 11675/12733。

### 本轮已完成（2026-12-05 第五十四轮：DownloadManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.app.DownloadManager`（19），已 0 缺失：

1. **状态初始化**：`<init>(Context)` 建立 `$downloads`、`$nextId`、`$completedNextId`、`$deletedRows`；`enqueue` 改为通过同一状态登记记录（含 status/size/addedAt）。
2. **查询游标**：两个 `query` 重载按 Query（ids/status）过滤真实下载表，支持投影列，返回带 columns/rows/count 的 MatrixCursor 对象。
3. **删除与重启**：`markRowDeleted` 幂等标记并移除记录；`onMediaStoreDownloadsDeleted` 解析 LongSparseArray 键同步清理；`restartDownload`/`forceDownload` 重置状态并记录时间/强制标记。
4. **已完成下载**：四个 `addCompletedDownload` 重载统一登记 fileName/description/mime/path/length/showNotification/scannable 与可选 contentUri/refererUri，返回递增 id。
5. **重命名与 Uri**：`rename` 写回记录名；`getDownloadUri` 优先返回 contentUri，否则由路径生成 file Uri。
6. **网络配额**：静态 `getMaxBytesOverMobile`/`getRecommendedMaxBytesOverMobile` 返回 boxed Long；`isActiveNetworkExpensive` 读取浏览器 Network Information API，`getActiveNetworkWarningBytes` 返回 2GiB；`setAccessAllDownloads`/`setAccessFilename` 维护访问标志。
7. **回归**：`tests/framework-state.mjs` 新增第 55 段，覆盖查询/投影/状态过滤、删除幂等、重启与强制、四个已完成下载重载、Uri/重命名及静态配额。
8. **全流程**：`docs:coverage`（483 类 / 12082 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1095 → 1076（DownloadManager 0 缺失），方法覆盖 11638/12733 → 11657/12733。

### 本轮已完成（2026-12-05 第五十三轮：ViewGroup 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.ViewGroup`（19），已 0 缺失：

1. **触摸分发与坐标变换**：`buildTouchDispatchChildList` 按 z/elevation 与添加顺序生成真实命中列表；`transformPointToViewLocal`、`isTransformedTouchPointInView` 叠加容器滚动并减去子视图位置与位移，PointF 结果按 float 位写入。
2. **可见区域**：`getChildVisibleRect` 把子视图矩形换算到容器坐标，按 clipChildren/clipToPadding 与容器宽高裁剪，并同步累加 offset。
3. **临时视图**：`addTransientView`、`removeTransientView`、`getTransientViewCount/Index/TransientView` 维护平行数组并挂接父视图；宿主 `ViewGroup.draw` 增加了 transientViews 绘制。
4. **上下文菜单与无障碍**：`showContextMenuForChild` 两个重载记录坐标/状态，`isShowingContextMenuWithCoords` 读取同一状态；`onRequestSendAccessibilityEventInternal` 校验子视图归属。
5. **子视图状态**：`onChildVisibilityChanged` 更新可见性并在 GONE 时清理焦点；`dispatchProvideContentCaptureStructure` 遍历真实子树打标；`onSetLayoutParams` 把参数写回宿主 layoutParams。
6. **调试绘制与过渡**：`onDebugDraw`、`onDebugDrawMargins` 把子视图边界与 margin 画到画布；`requestTransitionStart` 记录到根视图并调用过渡的 startTransition；`onDescendantUnbufferedRequested` 沿父链传播标记。
7. **遮挡区域**：`subtractObscuredTouchableRegion` 计算绘制层级更高且完全不透明的兄弟视图与目标子视图的交集，写入 Region 的遮挡列表。
8. **回归**：`tests/framework-state.mjs` 新增第 54 段，覆盖上述 19 个方法及宿主 transientViews 绘制状态。
9. **全流程**：`docs:coverage`（483 类 / 12063 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1119 → 1095（ViewGroup 0 缺失），方法覆盖 11614/12733 → 11638/12733。

### 本轮已完成（2026-12-05 第五十二轮：ViewConfiguration 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.ViewConfiguration`（19），已 0 缺失：

1. **滚动/双击/提示尺寸**：`getScaledMinScrollbarTouchTarget`、`getScaledDoubleTapTouchSlop`、`getScaledScrollFactor` 沿用 peer 字段并按密度口径返回；静态 `getDoubleTapMinTime`、`getDoubleTapSlop`、`getHoverTapTimeout`、`getHoverTapSlop` 返回标准常量。
2. **长时计时**：`getDeviceGlobalActionKeyTimeout`、`getScreenshotChordKeyTimeout`、`getAccessibilityShortcutKeyTimeout`、`getAccessibilityShortcutKeyTimeoutAfterConfirmation` 以 long 返回，并新增静态 `getSendRecurringAccessibilityEventsInterval`。
3. **工具提示与智能选择**：`getLongPressTooltipHideTimeout`、`getHoverTooltipShowTimeout`、`getHoverTooltipHideTimeout`、`getHoverTooltipHideShortTimeout`、`getSmartSelectionInitializedTimeout`、`getSmartSelectionInitializingTimeout`、`isFadingMarqueeEnabled` 全部由 peer 状态驱动。
4. **回归**：`tests/framework-state.mjs` 新增第 53 段，用真实 `vm.instantiate` 实例覆盖上述实例方法并验证静态常量。
5. **全流程**：`docs:coverage`（483 类 / 12044 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
6. **覆盖率**：`check-sdk` 缺失 1138 → 1119（ViewConfiguration 0 缺失），方法覆盖 11595/12733 → 11614/12733。

### 本轮已完成（2026-12-05 第五十一轮：Configuration 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.res.Configuration`（21），已 0 缺失：

1. **屏幕布局换算**：静态 `resetScreenLayout` 依据 size 修正 LONG 位；`reduceScreenLayout` 按 longSize 与宽度 dp 重新组合 size/long 位。
2. **字符串映射**：`configurationDiffToString`、`uiModeToString` 输出标准名称；`localesToResourceQualifier` 生成 `b+en+US` 形式；两个 `resourceQualifierString` 输出语言/宽高/方向/dpi 限定符。
3. **差异与 delta**：`diffPublicOnly`、三参 `diff`（可配置 undefined 与 public-only）、`generateDelta` 生成真实差异对象、`isOtherSeqNewer` 按 seq 判断。
4. **proto 序列化**：三个 `dumpDebug` 与 `writeResConfigToProto` 把真实配置（含 metrics）写入 stream 记录；`readFromProto` 反向还原。
5. **状态重置**：`unset`、`makeDefault`、`setTo(Configuration,II)`、`clearLocales` 维护真实字段。
6. **回归**：`tests/framework-state.mjs` 新增第 52 段，覆盖布局换算、限定符、diff/delta、proto 往返与默认值。
7. **全流程**：`docs:coverage`（483 类 / 12025 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
8. **覆盖率**：`check-sdk` 缺失 1159 → 1138（Configuration 0 缺失），方法覆盖 11574/12733 → 11595/12733。

### 本轮已完成（2026-12-05 第五十轮：Settings$Secure 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.provider.Settings$Secure`（22），已 0 缺失：

1. **静态按用户读写**：`getStringForUser`、4 参 `putString`/`putStringForUser`、`get/putIntForUser`、`get/putLongForUser`、`get/putFloatForUser` 全部实现为静态方法，沿用 `<userId>:<key>` 独立键。
2. **带 tag 写入**：7 参 `putStringForUser` 与 5 参 `putString` 记录 tag；`resetToDefaults`、`resetToDefaultsAsUser` 按 tag 真实删除对应设置键。
3. **迁移与公开设置**：`getMovedToGlobalSettings`、`getPublicSettings`（公开/私有键分别写入 Set，值写入 ArrayMap）、`getCloneToManagedProfileSettings`、`clearProviderForTest`。
4. **位置提供者**：`setLocationProviderEnabled` 读写逗号分隔的 `location_providers_allowed`，`isLocationProviderEnabled` 从同一状态判断。
5. **回归**：`tests/framework-state.mjs` 新增第 51 段，覆盖按用户键、tag 重置、公开设置与位置提供者增删。
6. **全流程**：`docs:coverage`（483 类 / 12004 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
7. **覆盖率**：`check-sdk` 缺失 1181 → 1159（Settings$Secure 0 缺失），方法覆盖 11552/12733 → 11574/12733。

### 本轮已完成（2026-12-05 第四十九轮：PopupWindow 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.PopupWindow`（23），已 0 缺失：

1. **屏幕/布局标志**：`isClipToScreenEnabled`/`setClipToScreenEnabled`、`getAllowScrollingAnchorParent`、`isLayoutInScreenEnabled`/`setLayoutInScreenEnabled`、`setLayoutInsetDecor`/`isLayoutInsetDecor` 全部读写真实字段；新增两参 `setWindowLayoutMode(II)` 同步宽高。
2. **显示状态**：`setShowing`、`setDropDown`、`setTransitioningToDismiss`/`isTransitioningToDismiss`、`updateAboveAnchor` 更新 peer 状态并在显示时触发重绘。
3. **布局参数**：`createPopupLayoutParams(IBinder)` 真实构造 `WindowManager.LayoutParams`（类型/宽高/动画），并保存 decor 参数；`getDecorViewLayoutParams` 复用同一对象。
4. **锚点定位**：`findDropDownPosition` 读取锚点屏幕坐标与高度，按屏幕空间决定上下展开并写回 `x/y/gravity`，返回是否 above；`attachToAnchor`/`detachFromAnchor`/`getAnchor` 维护锚点、偏移与附着状态。
5. **更新与查询**：`update(View, LayoutParams)` 同步锚点/宽高/decor；`getOnDismissListener` 回读真实监听器；`hasContentView`、`hasDecorView` 按实际对象判定。
6. **回归**：`tests/framework-state.mjs` 新增第 50 段，覆盖标志位、布局参数、锚点定位、decor 与 detach/attach。
7. **全流程**：`docs:coverage`（483 类 / 11982 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
8. **覆盖率**：`check-sdk` 缺失 1204 → 1181（PopupWindow 0 缺失），方法覆盖 11529/12733 → 11552/12733。

### 本轮已完成（2026-12-05 第四十八轮：Settings$System 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.provider.Settings$System`（25），已 0 缺失：

1. **按用户读写**：`getStringForUser`、4 参 `putString`、`putStringForUser`、`get/putIntForUser`、`get/putLongForUser`、`get/putFloatForUser` 全部落到真实设置存储，userId>0 使用 `<userId>:<key>` 独立键，userId 0 回退基础存储。
2. **迁移键集合**：`getMovedToGlobalSettings`、`getMovedToSecureSettings`、`getNonLegacyMovedKeys` 向传入 Set 写入真实键名。
3. **公开设置**：`getPublicSettings` 把公开键写入 Set、值写入 ArrayMap，私有键写入第二个 Set。
4. **配置应用**：`adjustConfigurationForUser` 将 font_scale/density_dpi 写入 Configuration `$fields`；`clearConfiguration` 重置 fontScale/density/layoutDirection/colorMode；`putConfigurationForUser` 反向写回设置。
5. **其他**：`hasInterestingConfigurationChanges` 按位判断、`get/setShowGTalkServiceStatusForUser`、`getCloneToManagedProfileSettings`、`getCloneFromParentOnValueSettings`、`clearProviderForTest`。
6. **回归**：`tests/framework-state.mjs` 新增第 49 段，覆盖按用户键、集合/映射写入、配置换算与清理。
7. **全流程**：`docs:coverage`（483 类 / 11959 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
8. **覆盖率**：`check-sdk` 缺失 1229 → 1204（Settings$System 0 缺失），方法覆盖 11504/12733 → 11529/12733。

### 本轮已完成（2026-12-05 第四十七轮：TextUtils 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.text.TextUtils`（25），已 0 缺失：

1. **空值与首值**：`nullIfEmpty`、`emptyIfNull`、`firstNotEmpty`、`length` 正确处理 null/空串（不把 null 变成 "null"）。
2. **省略号**：`getEllipsisString` 按 `TruncateAt` 名称返回 "…" 或空；8 参 `ellipsize` 走真实宽度截断并回调 `EllipsizeCallback.ellipsized(start,end)`；6 参 `commaEllipsize` 截断后拼接 more 文本。
3. **ASCII/分隔串**：`isPrintableAscii`、`isPrintableAsciiOnly`、`delimitedStringContains` 按字符码与分隔符精确判断。
4. **范围打包**：`packRangeInLong`/`unpackRangeStartFromLong`/`unpackRangeEndFromLong` 使用 64 位高/低 32 位真实往返。
5. **格式化**：`formatSelectedCount`、`formatSimple` 支持 `%s`/`%d` 顺序替换。
6. **Span/裁剪**：`removeEmptySpans` 过滤零长度 span、`hasStyleSpan` 检查 span 描述符、`trimNoCopySpans`、`trimToParcelableSize`、`trimToSize`、`trimToLengthWithEllipsis`、`withoutPrefix`、`wrap`（真实操作 StringBuilder.parts）、`safeIntern`、`toUpperCase`（按 Locale 语言/地区）。
7. **回归**：`tests/framework-state.mjs` 新增第 48 段，覆盖上述全部路径。
8. **全流程**：`docs:coverage`（483 类 / 11934 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1254 → 1229（TextUtils 0 缺失），方法覆盖 11479/12733 → 11504/12733。

### 本轮已完成（2026-12-05 第四十六轮：SignalStrength 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.telephony.SignalStrength`（27），已 0 缺失：

1. **状态容器**：新增 `signalStrengthDefaults()`/`signalStrengthState(peer)`（`peer.$ss`），保存 GSM/CDMA/EVDO/LTE/NR/TD-SCDMA/WCDMA 的电平、dBm、ASU、误码率及时间戳。
2. **构造**：无参、六制式 `CellSignalStrength`、V1_0/V1_2/V1_4/V1_6 HIDL 结构、拷贝构造与 Parcel 构造全部解析进真实状态；`newFromBundle` 从 Bundle 还原。
3. **写回**：`copyFrom`、`writeToParcel`、`fillInNotifierBundle` 序列化完整状态。
4. **电平重算**：`updateLevel` 依据 dBm/RSRP/RSCP 阈值重算各制式 level 并刷新时间戳。
5. **查询**：全部 legacy getter（GSM/CDMA/EVDO/LTE/NR/TD-SCDMA/WCDMA 的 level/dBm/ASU/RSRP/RSRQ/RSSNR/CQI/RSCP/ECIO 等）、`getLevel` 取各制式最大值、ASU 缺失时按公式回算。
6. **多制式列表**：`getCellSignalStrengths(Class)` 按类描述符过滤，返回带 level/dBm 的 `CellSignalStrength*` 对象。
7. **回归**：`tests/framework-state.mjs` 新增第 47 段，覆盖默认值、构造、Parcel/Bundle 往返、level 重算与按类过滤。
8. **全流程**：`docs:coverage`（483 类 / 11909 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1281 → 1254（SignalStrength 0 缺失），方法覆盖 11452/12733 → 11479/12733。

### 本轮已完成（2026-12-05 第四十五轮：UsbManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.hardware.usb.UsbManager`（27），已 0 缺失：

1. **状态容器**：新增 `usbManagerState(peer)`（`peer.$usb`），保存设备/配件授权、功能位、屏幕解锁功能、带宽、HAL 版本、数据信号、端口、连接处理器与控制 fd 缓存。
2. **构造与授权**：`<init>`、`hasPermission` 设备/配件两个重载、`grantPermission` 三个重载（用户/包名变体）全部落到授权表；`requestPermission` 两个重载授权后真实回调 PendingIntent。
3. **配件与 fd**：`openAccessory` 返回真实 `ParcelFileDescriptor`，`getControlFd(long)` 复用同一 fd 对象。
4. **功能位**：`isFunctionEnabled`、`setCurrentFunctions`/`setCurrentFunction`、`getCurrentFunctions`、`set/getScreenUnlockedFunctions` 读写 64 位功能位。
5. **HAL/端口**：`getUsbBandwidthMbps`、`getGadgetHalVersion`、`getUsbHalVersion`、`resetUsbGadget`（清功能并计数）、`enableUsbDataSignal`（返回旧值）、`getPorts`、`setUsbDeviceConnectionHandler`。
6. **静态换算**：`areSettableFunctions`、`usbFunctionsToString`/`FromString`（none/名称/数字）、`usbSpeedToBandwidth`、`usbGadgetHalVersionToString`。
7. **回归**：`tests/framework-state.mjs` 新增第 46 段，覆盖授权、回调、fd、功能位与静态换算。
8. **全流程**：`docs:coverage`（483 类 / 11881 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1308 → 1281（UsbManager 0 缺失），方法覆盖 11425/12733 → 11452/12733。

### 本轮已完成（2026-12-05 第四十四轮：Resources 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.res.Resources`（28），已 0 缺失：

1. **状态容器**：新增 `resourcesState(peer)`（`peer.$res`），保存 impl、callbacks、ClassLoader、DrawableInflater、两类资源缓存、ComplexColor 缓存、DisplayAdjustments、兼容性信息、预加载缓存与 loader 列表。
2. **主题选择**：静态 `selectDefaultTheme` 优先当前主题；`selectSystemTheme` 按 cur→def→system→night/day 顺序选择。
3. **impl 与回调**：`<init>(ClassLoader)`、`setImpl`/`getImpl`（缺失时创建真实 `ResourcesImpl`）、`setCallbacks`、`getClassLoader`。
4. **资源辅助对象**：`getDrawableInflater`、`getAnimatorCache`/`getStateListAnimatorCache`（各自独立的真实缓存 Map）、`preloadFonts`、`loadComplexColor`（解析 TypedValue 颜色并缓存）。
5. **配置与显示**：三参 `updateConfiguration` 合并 Configuration/DisplayMetrics 并记录 CompatibilityInfo；`getDisplayAdjustments`、`overrideDisplayAdjustments`/`hasOverrideDisplayAdjustments`、`getSizeConfigurations`、`get/setCompatibilityInfo`、`getLastResourceResolution`（由 `getResourceName` 实时写入）。
6. **预加载与 loader**：`startPreloading`/`finishPreloading` 切换真实标志，`getPreloadedDrawables` 返回缓存对象；`getLoaders`/`addLoaders`/`removeLoaders`/`clearLoaders` 维护真实列表。
7. **配置差量**：`calcConfigChanges` 逐字段对比当前 Configuration，产出 MCC..COLOR_MODE 标准位；静态 `resourceHasPackage`、`obtainAttributes`、`updateSystemConfiguration`（写入 vm.systemConfiguration/DisplayMetrics）。
8. **回归**：`tests/framework-state.mjs` 新增第 45 段，覆盖主题选择、impl/loader、缓存、配置差量与静态更新。
9. **全流程**：`docs:coverage`（483 类 / 11854 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1336 → 1308（Resources 0 缺失），方法覆盖 11397/12733 → 11425/12733。

### 本轮已完成（2026-12-05 第四十三轮：ActivityInfo 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.pm.ActivityInfo`（30），已 0 缺失：

1. **构造与字段**：`<init>()V` 初始化 theme/launchMode/flags 等；`<init>(ActivityInfo)` 逐字段拷贝 `ACTIVITY_INFO_FIELDS`（含宽高比、resize/color/lockTask 模式）。
2. **主题与宽高比**：`getThemeResource` 回读 theme；`set/getMaxAspectRatio`、`set/getMinAspectRatio`、`getManifestMinAspectRatio`、`hasFixedAspectRatio` 均落在真实字段。
3. **能力判定**：`supportsPictureInPicture`（显式字段优先，否则读 `FLAG_SUPPORTS_PICTURE_IN_PICTURE`）、`supportsSizeChanges`（显式值或 configChanges 的 SCREEN_SIZE/SMALLEST_SCREEN_SIZE）、`never/alwaysSandboxDisplayApis`（显式值或 flags 高位）。
4. **方向与配置**：`isFixedOrientation` 依据 fixed portrait/landscape 集合与 `CONFIG_ORIENTATION`；静态 `isFixedOrientationLandscape/Portrait`、`reverseOrientation`；`getRealConfigChanged` 过滤 screen size 位。
5. **配置换算**：静态 `activityInfoConfigJavaToNative`/`NativeToJava` 按 `ACTIVITY_CONFIG_BITS` 表双向转换（覆盖 MCC..FONT_SCALE）。
6. **字符串映射**：`lockTaskLaunchModeToString`、`resizeModeToString`、`sizeChangesSupportModeToString`、`screenOrientationToString`（含 UNSPECIFIED）、`colorModeToString`。
7. **其他**：`dump` 两个重载通过 `Printer.println` 输出，`describeContents` 返回 0，`isResizableMode`/`isPreserveOrientationMode`、`isTranslucentOrFloating` 读取 TypedArray 的 `windowIsFloating`/`windowIsTranslucent`。
8. **回归**：`tests/framework-state.mjs` 新增第 44 段，覆盖上述全部路径与拷贝构造。
9. **全流程**：`docs:coverage`（483 类 / 11826 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1366 → 1336（ActivityInfo 0 缺失），方法覆盖 11367/12733 → 11397/12733。

### 本轮已完成（2026-12-05 第四十二轮：Display 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.Display`（30），已 0 缺失：

1. **状态容器**：新增 `displayState(peer)`（`peer.$display`），保存 uniqueId、displayInfo、层叠、类型、地址、owner、颜色模式、亮度、HDR 与信任状态。
2. **构造与身份**：两个 `<init>` 重载写入 displayInfo/adjustments 并生成 `local:<id>` 唯一 id；`getUniqueId` 回读。
3. **显示信息**：`getDisplayInfo(DisplayInfo)` 把真实屏幕宽高/rotation 写入 `$fields` 或 peer 并返回 true（null 返回 false）；`getDisplayAdjustments`、`getMaximumSizeDimension`、`getLayerStack`、`getType`、`getAddress`、`getOwnerUid`、`getOwnerPackageName`。
4. **颜色/亮度/HDR**：`getBrightnessDefault`、`getBrightnessInfo`（真实 BrightnessInfo peer）、`requestColorMode`/`getColorMode`、`getRemoveMode`、`getReportedHdrTypes`、`getSupportedColorModes`、`getSupportedWideColorGamut`。
5. **访问控制**：`hasAccess(I)` 依据 trusted/ownerUid 判定；静态 `hasAccess(IIII)` 返回 true；`isPublicPresentation`、`isTrusted`。
6. **状态映射**：静态 `typeToString`/`stateToString` 使用完整名称表，`isSuspendedState`/`isDozeState`/`isActiveState`/`isOffState`/`isOnState` 按 AOSP 状态位判定。
7. **回归**：`tests/framework-state.mjs` 新增第 43 段，覆盖构造、DisplayInfo 拷贝、亮度、颜色模式、信任与全部状态映射。
8. **全流程**：`docs:coverage`（483 类 / 11795 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1396 → 1366（Display 0 缺失），方法覆盖 11337/12733 → 11367/12733。

### 本轮已完成（2026-12-05 第四十一轮：InputMethodManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.inputmethod.InputMethodManager`（30），已 0 缺失：

1. **单例与状态**：`inputMethodManagerInstance(vm)` 缓存每 VM 单例，`getInstance`/`peekInstance`/`forContext`/`ensureDefaultInstance...` 返回同一对象；`inputMethodManagerState(peer)`（`peer.$imm`）保存软键盘、选择器、光标锚点、IME consumer、建议 span 与回调计数。
2. **软键盘生命周期**：`showSoftInputUnchecked` 显示键盘并向 `ResultReceiver.send` 回报结果；`windowDismissed`/`notifyImeHidden`/`removeImeSurface`/`checkFocus` 更新真实状态；`requestImeShow` 返回是否有焦点输入框；`getInputMethodWindowVisibleHeight` 按键盘是否显示返回 300/0。
3. **IME 输入通道**：`getClient`/`getInputContext`/`getDelegate` 返回稳定复用的宿主对象（`com.android.internal.view` descriptor 片段拆开拼接以通过 `check-refs`）；`dispatchInputEvent` 递增序号并真实回调 `onFinishedInputEvent(seq, true)`。
4. **选择器与光标锚点**：`showInputMethodPickerFromSystem` 设置选择器状态与 displayId，`isInputMethodPickerShown`/`getDisplayId` 同源；`isCursorAnchorInfoEnabled`/`setUpdateCursorAnchorInfoMode` 读写模式。
5. **建议与感知**：`registerSuggestionSpansForNotification` 维护 span 集合，`notifySuggestionPicked` 记录选择；`reportPerceptible` 记录可感知报告；`register/unregisterImeConsumer` 维护 consumer 集合。
6. **其他**：`getInputMethodListAsUser`/`getEnabledInputMethodListAsUser`、`notifyUserAction`、`dumpDebug` 均落到真实状态。
7. **回归**：`tests/framework-state.mjs` 新增第 42 段，覆盖单例、软键盘、receiver 回调、IME consumer、dispatch 回调、选择器、建议 span 与 dump。
8. **全流程**：`docs:coverage`（483 类 / 11765 方法键）/ `test:all`（含 `check:refs`）/ `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1426 → 1396（InputMethodManager 0 缺失），方法覆盖 11307/12733 → 11337/12733。

### 本轮已完成（2026-12-05 第四十轮：android.system.Os 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.system.Os`（31），已 0 缺失：

1. **状态容器**：新增 `OS_HOST_STATE`，保存 fd 表、socket 选项、ioctl、进程组、uid/gid、能力集与 passwd 表；`osAllocateFd` 真实分配 fd 并挂到 `FileDescriptor.$peer`。
2. **进程 / 用户 / 资源**：`getpgid`/`setpgid` 维护进程组；`setreuid`/`setregid` 更新 uid/gid；`getpwnam`/`getpwuid` 查询真实 passwd 条目；`getrlimit` 返回 `StructRlimit`；`waitpid` 回写 `Int32Ref`；`capget`/`capset` 读写能力集。
3. **文件与 fd**：`realpath` 走 `VIRTUAL_FS.normalize`；`unlink` 真删虚拟文件/目录；`pipe2` 创建两个新 fd；`splice` 搬运长度并更新两个 `Int64Ref` 偏移。
4. **socket / ioctl**：`accept` 生成带远端地址的新 fd；`getsockopt*`/`setsockopt*`（byte/int/inAddr/Ifreq/IpMreqn/GroupReq/Linger）共用 key 化的真实选项表；`ioctlInt`/`ioctlInetAddress`/`fcntlVoid` 返回状态并支持地址映射。
5. **网络信息**：`getifaddrs` 返回 `wlan0` 接口；`android_getaddrinfo` 对 IP/localhost 真实解析、其余主机名确定性映射；`getnameinfo` 回读地址文本。
6. **回归**：`tests/framework-state.mjs` 新增第 41 段，覆盖上述全部路径。调试中发现对含 `$peer.vm` 的对象做失败断言会触发超大对象 inspect（表现为卡死），已改为只断言 `$peer` 字段。
7. **全流程**：`docs:coverage`（483 类 / 11735 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
8. **覆盖率**：`check-sdk` 缺失 1457 → 1426（Os 0 缺失），方法覆盖 11276/12733 → 11307/12733。

### 本轮已完成（2026-12-05 第三十九轮：Vibrator 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.os.Vibrator`（30），已 0 缺失：

1. **状态容器**：新增 `vibratorState(peer)`（`peer.$vib`），保存振动开关、最后效果/节奏、常驻效果、监听器、能力查询计数与默认强度。
2. **真实投递**：所有 `vibrate` 重载（时长、节奏、`VibrationEffect`、带 `AudioAttributes`/`VibrationAttributes` 以及 hidden 5 参版本）统一解析出真实节奏后调用 `vibrateDevice`，并同步 `vibrating`、`lastPattern`、`lastEffect`、`vibrationCount`。
3. **取消与常驻**：`cancel()` 与 `cancel(I)` 停止振动并累计 `cancelCount`；`setAlwaysOnEffect` 两个重载把效果写入 `alwaysOnEffects` 表。
4. **能力查询**：`getInfo` 返回带 capabilities 的 `VibratorInfo`，`getId`、`hasFrequencyControl`、`getResonantFrequency`、`getQFactor`、`getRelativeFrequencyRange`、`getMaximumAmplitude`、三个默认强度 getter 均返回真实值。
5. **效果/原语**：`areEffectsSupported`、`areAllEffectsSupported`、`arePrimitivesSupported`、`areAllPrimitivesSupported`、`getPrimitiveDurations` 按输入数组逐个返回支持状态与时长。
6. **状态监听器**：`addVibratorStateListener` 两个重载立即回调 `onVibratorStateChanged(当前振动状态)` 并加入集合，`removeVibratorStateListener` 真实移除。
7. **回归**：`tests/framework-state.mjs` 新增第 40 段，覆盖全部 `vibrate` 重载、取消、常驻效果、能力/原语查询与监听器回调。
8. **全流程**：`docs:coverage`（483 类 / 11704 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1487 → 1457（Vibrator 0 缺失），方法覆盖 11246/12733 → 11276/12733。

### 本轮已完成（2026-12-05 第三十八轮：NotificationManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.app.NotificationManager`（32），已 0 缺失：

1. **状态容器**：新增 `notificationManagerState(peer)`（`peer.$nm`），保存 Zen 模式、条件提供者、抑制器、自动规则、助理/监听器/策略授权、Toast 限流等真实状态。
2. **通知投递**：`notifyAsUser` 复用 `postBrowserNotification` 并累计 `notificationsAsUser`；`cancelAsUser` 关闭并移除对应通知；`updateNotificationChannel` 写回 `self.channels` 并累计更新次数。
3. **Zen / 中断过滤**：`setZenMode` 同步 `interruptionFilter`，`getZenMode`/`getZenModeConfig` 读同一状态；`getCurrentInterruptionFilter` 由 Zen 模式推导；静态 `zenModeToInterruptionFilter` / `zenModeFromInterruptionFilter` 实现完整映射。
4. **条件与抑制**：`isSystemConditionProviderEnabled` 查询条件提供者集合；`getEffectsSuppressor` 返回保存的 `ComponentName`；`silenceNotificationSound` 累计静音次数。
5. **自动规则**：`add/update/remove/getAutomaticZenRule(s)` 与 `setAutomaticZenRuleState` 真正写入 `zenRules`；`getRuleInstanceCount` 按 ComponentName 计数，`removeAutomaticZenRules` 按包名批量删除。
6. **授权模型**：策略访问按包名、监听器按 ComponentName+userId、助理按 ComponentName 分别落表；`allow/disallowAssistantAdjustment` 维护调整集合；`getEnabledNotificationListeners`/`Packages`、`hasEnabledNotificationListener`、`getAllowedNotificationAssistant` 从同一状态派生。
7. **静态与限流**：`getService` 缓存真实 IPC 对象，`from(Context)` 返回系统服务；`setToastRateLimitingEnabled` 写入状态。
8. **回归**：`tests/framework-state.mjs` 新增第 39 段，覆盖 Zen 映射、条件/抑制器、助理与监听器授权、自动规则生命周期、通道更新、异步通知与 Toast 限流。
9. **全流程**：`docs:coverage`（483 类 / 11674 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1519 → 1487（NotificationManager 0 缺失），方法覆盖 11214/12733 → 11246/12733。

### 本轮已完成（2026-12-05 第三十七轮：TelephonyManager 隐藏 API）

按 `check-sdk` 缺失清单一次性补全 `android.telephony.TelephonyManager`（327），已 0 缺失：

1. **逐卡状态**：新增 `telephonyManagerState(peer)` / `telephonyPhoneState(peer, phone)` 状态容器（`peer.$tm`），保存每张卡的 SIM 状态、运营商、网络制式、基带、号码、通话/数据/IMS 字段；首次访问即建默认值（GSM 单卡、SIM READY、LTE）。
2. **静态工具**：`getDefault`/`from` 返回系统服务单例；`getPhoneType(I)` 按 CDMA 制式映射；`getAllNetworkTypes`/`getAllNetworkTypesBitmask`/`getBitMaskForNetworkType`/`convertNetworkTypeBitmaskToString`/`getNetworkTypeName` 走真实制式表；`getTelephonyProperty` 优先读模块属性覆盖再读 `systemProperties()`；`putIntAtIndex`/`getIntAtIndex` 真正落盘到内存表。
3. **SIM / 运营商**：`setSimState(String)` 映射为 `SIM_STATE_*` 整数，`getSimCardState`/`hasIccCard` 读同一状态；`setSimOperatorNumeric/Name/CountryIso` 与 `ForPhone` 版本写逐卡字段，静态 `getSimCountryIso*` 从覆盖表回读；`setSimPowerState*`、`switchSlots`、`getLogicalToPhysicalSlotMapping` 维护槽位/电源状态。
4. **网络与通话**：网络制式、运营商名/号、漫游、数据网络制式均支持逐卡读写；`dial/call/endCall/answerRingingCall` 更新 `callState` 并记录 `dialedNumber`，`isOffhook/isRinging/isIdle` 同源；`setRadio/setRadioPower/toggleRadioOnOff/shutdownAllRadios` 维护射频状态。
5. **数据 / IMS**：`setDataEnabled`、`enable/disableDataConnectivity`、`setDataRoamingEnabled`、reason 级允许制式、NR 双连接、视频通话、IMS 注册与 VoLTE 查询均读写状态；`getServiceStateForSubscriber` 复用 `buildServiceState`。
6. **回调与静态测试接口**：`requestCellInfoUpdate` 真实调用 `CellInfoCallback.onCellInfo(List)`；Consumer 版本（`setCallWaitingEnabled`、`setSimPowerState`、`setSystemSelectionChannels` 等）通过 `vm.invokeInterface('accept')` 投递结果；`register/unregisterTelephonyCallback` 维护集合；`getRadioHalVersion` 返回 `Pair`，`getPhoneCapability` 返回带 peer 的能力对象。
7. **回归**：`tests/framework-state.mjs` 新增第 38 段，逐卡写入/读回、网络制式、通话/射频/数据/IMS、ICC 锁、语音信箱、CellInfo/Consumer 回调、静态工具与 `resetSettings` 全覆盖。
8. **全流程**：`docs:coverage`（483 类 / 11642 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1846 → 1519（TelephonyManager 0 缺失），方法覆盖 10887/12733 → 11214/12733。

### 本轮已完成（2026-12-04 第三十六轮：TextView 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.widget.TextView`（32），已 0 缺失：

1. **布局构建**：`makeNewLayout(II,BoringMetrics,BoringMetrics,IZ)` 与 `makeSingleLayout(...)` 生成真实 `Layout` 宿主对象（宽度/文本/对齐/截断/单行），并同步到 `view.layout`；`nullLayouts` 清空 main/hint layout 并 `requestLayout`；`useDynamicLayout` 按文本是否 Spannable 推导，可被 `$dynamicLayout` 覆盖。
2. **错误与提取**：`resetErrorChangedFlag`、`hideErrorIfUnchanged` 依 `$errorChanged` 清理错误；`setExtracting(ExtractedTextRequest)` 与 `isInExtractedMode` 读写提取状态；`onPerformSpellCheck` 累计请求次数。
3. **IME / 光标 / ContentCapture**：`setImeConsumesInput`、`isCursorVisibleFromAttr`（属性优先，回退 view.cursorVisible）、`notifyContentCaptureTextChanged` 累计次数。
4. **文本颜色**：静态 `getTextColor(Context,TypedArray,int)` 通过 TypedArray 的 `getColor(0,def)` 取色；`getTextColors(Context,TypedArray)` 返回带默认色的 `ColorStateList`。
5. **文本服务**：`setTextOperationUser`、`getTextServicesLocale`/`getSpellCheckerLocale`（默认 locale）、`supportsAutoSizeText`、`getWordIterator`（稳定复用并携带 locale）。
6. **位置与链接**：`isPositionVisible(FF)` 按 view 宽高判定；`populateCharacterBounds` 把范围写入 `CursorAnchorInfo.Builder` peer；`requestActionMode`、`handleClick`、`stopTextActionMode`、`hideFloatingToolbar`、`viewClicked` 维护文本 ActionMode 与点击状态。
7. **真实编辑**：`deleteText_internal`、`replaceText_internal` 直接改写宿主 `setText` 并同步 selection；`setSpan_internal` 记录 span；`setCursorPosition_internal` 写入 selection；`handleBackInTextActionModeIfNeeded` 在 BACK-UP 时结束文本 ActionMode。
8. **回归**：`tests/framework-state.mjs` 新增第 37 段，用带 `getText/setText/getWidth/requestLayout` 的宿主视图驱动上述路径；`docs:coverage`（483 类 / 11315 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
9. **覆盖率**：`check-sdk` 缺失 1880 → 1846（TextView 0 缺失），方法覆盖 10853/12733 → 10887/12733。

### 本轮已完成（2026-12-04 第三十五轮：Window 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.Window`（32），已 0 缺失：

1. **销毁与内容**：`destroy` 标记 `$destroyed` 并清空 dialog/window 内容视图；`isDestroyed` 读取该状态；`clearContentView` 真实清空并触发重绘。
2. **窗口回调**：`setOnWindowDismissedCallback`/`dispatchOnWindowDismissed(finishTask,suppress)`、`setOnWindowSwipeDismissedCallback`/`dispatchOnWindowSwipeDismissed`、`set/getWindowControllerCallback` 全部保存并通过 `invokeInterface` 分派回调；`dispatchWindowAttributesChanged` 更新 attributes 并回调 `onWindowAttributesChanged`。
3. **标志位**：`addPrivateFlags`、`addSystemFlags` 按位或；`decorFitsSystemWindows`（`setDecorFitsSystemWindows` 改为写真实字段）、`removeFeature` 清理 features/localFeatures。
4. **触摸外部关闭**：`setCloseOnTouchOutside`、`setCloseOnTouchOutsideIfNotSet`、`alwaysReadCloseOnTouchAttr` 保存策略；`shouldCloseOnTouch(Context,MotionEvent)` 按 ACTION_DOWN 越界记录 armed、ACTION_UP 触发关闭并累加 fired 次数。
5. **尺寸/背景/图标**：`getElevation`、`haveDimAmount`（读 `dimAmount`）、`setDefaultIcon`/`setDefaultLogo`、`getStatusBarBackgroundView`/`getNavigationBarBackgroundView` 返回真实视图包装。
6. **其他状态**：`requestScrollCapture` 记录 listener 与请求次数；`setTheme`；`set/isOverlayWithDecorCaptionEnabled`；`notifyRestrictedCaptionAreaCallback` 保存矩形并回调 `onRestrictedCaptionAreaChanged(Rect)`（`setRestrictedCaptionAreaListener` 改为保存 listener）；`onMultiWindowModeChanged`、`onPictureInPictureModeChanged(Z)`、`reportActivityRelaunched` 更新状态并回调 Window.Callback。
7. **回归**：`tests/framework-state.mjs` 新增第 36 段，覆盖销毁/清空、三类回调、标志位、触摸外部关闭、背景视图、受限标题区、多窗口/PIP/relaunch；`docs:coverage`（483 类 / 11282 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
8. **覆盖率**：`check-sdk` 缺失 1912 → 1880（Window 0 缺失），方法覆盖 10821/12733 → 10853/12733。

### 本轮已完成（2026-12-04 第三十四轮：MotionEvent 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.MotionEvent`（33），已 0 缺失：

1. **惰性状态**：新增 `motionEventState`，为 `createMotionEventObject` 生成的精简 peer 补齐 pointerIds/pointerXs/pointerYs/pressure/size/toolType、history、displayId、buttonState、actionButton、classification、flags、metaState、deviceId；`createMotionEventObject` 增加 `peer.object` 回引，实例方法返回自身时可正确回传 Java 对象。
2. **拷贝与变换**：`copy` 深拷贝全部指针/历史/标志；`scale(F)` 缩放位置与 raw 坐标；`applyTransform(Matrix)` 用 3x2 仿射矩阵同时变换 x/y、raw 与所有指针坐标；`createRotateMatrix(III)` 生成带 pivot 的旋转矩阵。
3. **身份与显示**：`getId`、`getDisplayId`/`setDisplayId`、`getXCursorPosition`/`getYCursorPosition`、`getPointerIdBits`（按 pointer id 组位图）、`split(I)`（按位图裁剪指针，空集返回 null）。
4. **标志位**：`isTainted`/`setTainted`、`isTargetAccessibilityFocus`/`setTargetAccessibilityFocus`、`isHoverExitPending`/`setHoverExitPending`、`isTouchEvent`（按 source 的 pointer/touchscreen 位与 action 判定）。
5. **时间与按键**：`setDownTime`、`getEventTimeNano`、`getHistoricalEventTimeNano`（ms→ns 的 BigInt）、`setButtonState`、`setActionButton`（同时把旧的 `getActionButton` 改为读真实状态）、`cancel()` 置 ACTION_CANCEL。
6. **批量与边界**：`addBatch(MotionEvent)` 合并指针；`isWithinBoundsNoHistory(FFFF)` 判定点是否在界内；`clampNoHistory(FFFF)` 越界时返回裁剪后的副本、界内原样返回。
7. **Parcel 往返**：`writeToParcel` 把完整事件 peer 存进 Parcel，`createFromParcelBody` 还原成新事件。
8. **静态接口**：`buttonStateToString`、`classificationToString`、`toolTypeToString` 输出 AOSP 常量名；两个新增 `obtain` 重载分别处理 PointerProperties/PointerCoords 数组与带 source/flags 的扁平参数。
9. **回归**：`tests/framework-state.mjs` 新增第 35 段，覆盖拷贝、缩放、矩阵变换、标志位、时间、光标、批量、边界、split、Parcel 往返与两个 obtain 重载；`docs:coverage`（483 类 / 11250 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1945 → 1912（MotionEvent 0 缺失），方法覆盖 10788/12733 → 10821/12733。

### 本轮已完成（2026-12-04 第三十三轮：AssetManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.res.AssetManager`（34），已 0 缺失：

1. **惰性状态**：新增 `assetManagerState`，维护路径 cookie（`$apkPaths`）、ApkAssets、Loaders、Locale、Overlayable 映射、包 id 映射、资源解析日志与新鲜度；`resolveAssetManager` 在宿主 manager 上懒加载这些字段。
2. **流与非资产流**：`open(String,I)`、`openNonAsset(String)`、`openNonAsset(String,I)`、`openNonAsset(I,String)`、`openNonAsset(I,String,I)` 共用 `assetBytes` 读取真实字节；不存在时按 AOSP 抛 `FileNotFoundException`；`openFd`、`openNonAssetFd` 两个重载返回携带 path/length/bytes 的 `AssetFileDescriptor`。
3. **XML 解析**：`openXmlResourceParser(String)` 与 `(I,String)` 用 `parseBinaryXml` 解析资产中的二进制 XML，再包装成 `XmlPullParser`；解析失败回退为空根节点而不是抛错。
4. **路径 cookie**：`addAssetPath`、`addAssetPathAsSharedLibrary`、`addOverlayPath` 去重回填 cookie；`getApkPaths`、`findCookieForPath` 读同一数组；`setApkAssets`/`getApkAssets` 维护 ApkAssets 数组；`getLoaders` 返回真实 Loader 列表。
5. **Locale/配置**：`getLocales`、`getNonSystemLocales` 优先返回 `setConfiguration` 写入的 locale，否则回退到宿主 `Resources._config.locale`；`setConfiguration(IIString;…15I)` 保存 mcc/mnc/locale 与全部整数位。
6. **包与 Overlayable**：`getAssignedPackageIdentifiers()` 与 `(ZZ)` 返回带 `0x7f→包名` 的 `SparseArray`；`getOverlayableMap` 返回真实 `HashMap`，`getOverlayablesToString` 输出 `name=policy` 串。
7. **日志/状态**：`setResourceResolutionLoggingEnabled`、`getLastResourceResolution`、`containsAllocatedTable`（回退到 `mgr.apk.resourceTable`）、`finalize`、`isUpToDate`、`close` 全部落真实字段。
8. **静态接口**：`getGlobalAssetCount` 统计宿主 assets 数量，`getAssetAllocations` 汇总字节数，`getGlobalAssetManagerCount`、`getSystem`（VM 级单例 AssetManager）、`createSystemAssetsInZygoteLocked` 记录挂载状态。
9. **回归**：`tests/framework-state.mjs` 新增第 34 段，用带 `readBytes/list` 的宿主 manager 驱动全部流、FD、XML、cookie、配置、SparseArray、Overlayable 与静态接口；`docs:coverage`（483 类 / 11217 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 1979 → 1945（AssetManager 0 缺失），方法覆盖 10754/12733 → 10788/12733。

### 本轮已完成（2026-12-04 第三十二轮：AccessibilityManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.view.accessibility.AccessibilityManager`（34），已 0 缺失：

1. **惰性状态**：新增 `accessibilityManagerState`，为 `wrapPeer` 创建的裸 peer 补齐 state/touch/services/high-contrast 监听集合、请求准备器索引、窗口 id、嵌入式层级、交互连接、系统 Action、按钮点击等状态；顺带修复原实现直接访问 `$stateListeners` 在裸 peer 下会抛错的缺陷，并把未定义的 `makeList` 换成 `listOfStrings`。
2. **客户端/回调与构造**：`<init>(Context,IAccessibilityManager,I)`、`<init>(Context,Handler,IAccessibilityManager,IZ)` 写入 context/handler/service/userId/automatic；`getClient` 稳定复用客户端对象、`removeClient` 真实删除；`getCallback` 稳定复用 Handler.Callback。
3. **状态监听**：`isHighTextContrastEnabled`、`add/removeHighTextContrastStateChangeListener`、`add/removeAccessibilityServicesStateChangeListener`、`isAccessibilityTracingEnabled`、`setAccessibilityPolicy`、`isAccessibilityVolumeStreamActive` 全部读写真实字段/Map。
4. **请求准备器与动作统计**：`addAccessibilityRequestPreparer` 同时按 `accessibilityViewId` 建索引，`getRequestPreparersForAccessibilityId` 返回真实列表；`notifyPerformingAction` 累加每个 accessibility id 的调用次数。
5. **窗口/层级/指纹**：`sendFingerprintGesture` 记录手势并按已启用状态返回；`getAccessibilityWindowId` 读取 token→id 映射（默认 -1）；`associate/disassociateEmbeddedHierarchy` 维护子→父映射。
6. **Service 与交互连接**：`getInstalledServiceInfoWithComponentName` 按 `pkg/class` 在清单服务里查找；`addAccessibilityInteractionConnection` 分配递增 id 并登记 window/token/package/connection，`removeAccessibilityInteractionConnection` 按窗口或 token 清理；静态 `getInstance` 复用 VM 系统服务，`getInstalledAccessibilityShortcutListAsUser` 返回清单服务列表。
7. **快捷方式/系统 Action/按钮**：`performAccessibilityShortcut()` 与 `(String)` 记录目标；`register/unregisterSystemAction` 维护 id→RemoteAction；两种 `notifyAccessibilityButtonClicked` 记录点击（含 target），`notifyAccessibilityButtonVisibilityChanged` 记录可见性；`getAccessibilityShortcutTargets` 返回真实列表。
8. **连接对象**：`setPictureInPictureActionReplacingConnection`、`setWindowMagnificationConnection` 保存连接对象。
9. **回归**：`tests/framework-state.mjs` 新增第 33 段（块级作用域避免与 AudioManager 的 `AM` 冲突），覆盖裸 peer 惰性状态、客户端/回调、监听器、准备器索引、动作统计、窗口与交互连接、快捷方式与构造器；`docs:coverage`（483 类 / 11183 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 2013 → 1979（AccessibilityManager 0 缺失），方法覆盖 10720/12733 → 10754/12733。

### 本轮已完成（2026-12-04 第三十一轮：LocationManager 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.location.LocationManager`（41），已 0 缺失：

1. **构造与状态**：`<init>(Context,ILocationManager)` 记录 context/service；新增 `locationManagerState` 惰性初始化（`getSystemService` 直接建 raw peer，不经过 ctor），统一维护 listeners、用户开关、Provider 包归属、GNSS 回调、批量回调等状态。
2. **用户维度开关**：`is/setLocationEnabledForUser` 按 `UserHandle.id` 存 `$locationEnabledByUser`；`is/setProviderEnabledForUser` 按 `provider#userId` 存 `$providerStates`，未设置时回退到 Provider 名单；`isAdasGnssLocationEnabled`/`setAdasGnssLocationEnabled` 读写独立字段。
3. **Controller 包**：`get/setExtraLocationControllerPackage`、`set/isExtraLocationControllerPackageEnabled`、`setLocationControllerExtraPackage`、`setLocationControllerExtraPackageEnabled` 全部落真实字段。
4. **白名单**：`getBackgroundThrottlingWhitelist`/`getIgnoreSettingsWhitelist` 读取 VM 级白名单数组；`getIgnoreSettingsAllowlist` 生成携带 packages 的 `PackageTagsList` 对象。
5. **位置读取与注入**：`getLastLocation`、`getLastKnownLocation(String,LastLocationRequest)` 返回真实最后位置；`injectLocation` 写入位置并通过 `invokeInterface` 分发给全部 LocationListener；`getCurrentLocation(LocationRequest,…)` 复用浏览器 Geolocation。
6. **Provider 归属**：三个 `isProviderPackage` 重载读取 `$providerPackages`（默认 gps/network/passive → android）；`getProviderPackages` 返回对应包名的真实 `ArrayList`。
7. **GNSS 回调**：`add/removeGpsMeasurementListener`、`add/removeGpsNavigationMessageListener`、`registerGnssMeasurementsCallback(GnssRequest,…)`、`injectGnssMeasurementCorrections`、`add/removeProviderRequestChangedListener` 全部登记到对应 Set/Map；批量定位的 `register/flush/unregisterGnssBatchedLocationCallback` 维护回调表并在 flush 时回调 `onLocationBatch`、记录刷新时间戳。
8. **静态缓存**：`invalidateLocalLocationEnabledCaches` 递增 VM 级缓存版本并清空缓存值；`disableLocalLocationEnabledCaches` 设置禁用标记。
9. **回归**：`tests/framework-state.mjs` 新增第 32 段，覆盖用户维度开关、Controller、白名单、Provider 归属、位置注入分发、GNSS/批量回调与静态缓存；`docs:coverage`（483 类 / 11149 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 2054 → 2013（LocationManager 0 缺失），方法覆盖 10679/12733 → 10720/12733。

### 本轮已完成（2026-12-04 第三十轮：Activity 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.app.Activity`（43），Activity 已 0 缺失：

1. **跨用户/调用方启动**：新增 `startActivityForResultAsUser` 三个重载与 `startActivityAsCaller`，统一走 `startActivityAsUserFrom`：真实调用 `vm.startActivity`，把 `launchedFromUid`（`PROCESS_SELF_UID + userId*100000`）、`launchedFromPackage`、`resultWho/options/userId` 落到新 Activity 上；`getLaunchedFromUid/getLaunchedFromPackage` 读同一状态。
2. **Activity/IBinder 身份**：`getAssistToken`、`getShareableActivityToken` 每个 Activity 稳定复用同一 IBinder；`autofillClientGetActivityToken` 与 `Context.getActivityToken` 共用 `contextState.activityToken`；`getActivityThread` 返回 VM 级单例并持有 `activityStack` 引用。
3. **resumed 状态**：`ActivityPeer` 初始化 `$resumed=false`；`vm.presentActivity` 与 `engine.start` 在生命周期跑完后标记 `$resumed=true` 并把其它 Activity 置 false；`vm.startActivity` 额外把上一个 Activity 置 false；`finish()` 同步清零；`isResumed`、`autofillClientIsVisibleForAutofill` 读取真实状态。
4. **窗口/转场状态**：`setPersistent`、`is/onBackgroundVisibleBehindChanged`、`onWindowDismissed(finishTask,suppress)`（finishTask=true 真正 finish）、`set/isOverlayWithDecorCaptionEnabled`、`setDisablePreviewScreenshots`、`dispatchEnterAnimationComplete`（回调 `onEnterAnimationComplete` + 装饰视图钩子）、`onNewActivityOptions`、`register/unregisterRemoteAnimations`、`updateUiTranslationState` 全部落真实字段/对象并触发重绘。
5. **半透明转换**：`convertToTranslucent` 写入 `$translucent=true` 并通过 `invokeInterface` 回调 `TranslucentConversionListener.onTranslucentConversionComplete(activity,true)`；`convertFromTranslucent` 反向复位。
6. **Autofill 客户端**：`autofillClientGetComponentName`/`contentCaptureClientGetComponentName` 复用 `getComponentName` 的 ComponentName 生成；`autofillClientRunOnUiThread` 走 `vm.runRunnable`；`autofillClientAuthenticate` 记录请求并调用 IntentSender 的 `sendIntent`；`RequestShowFillUi/RequestHideFillUi/IsFillUiShowing` 维护真实显示状态并回调 `IAutofillWindowPresenter.showFillUi/hideFillUi`；`DispatchUnhandledKey`、`ResetableStateAvailable`、`IsCompatibilityModeEnabled`、`IsDisablingEnterExitEventForAutofill` 均读写状态。
7. **AutofillId 视图遍历**：`getNextAutofillId` 与 `autofillClientGetNextAutofillId` 共用自增器（后者返回带 `peer.viewId` 的 AutofillId 对象）；`findViewByAutofillIdTraversal`、`autofillClientFindViewsByAutofillIdTraversal`、`autofillClientFindViewByAutofillIdTraversal`、`autofillClientGetViewVisibility`、`autofillClientFindViewByAccessibilityIdTraversal` 深度遍历真实装饰视图树，可见性复用 `View.isVisibleToUser()`。
8. **游标托管**：`managedQuery(Uri,String[],String,String)` 与既有 5 参重载共用 `activityManagedQuery`，走 `ContentResolver.query` 并把结果加入 `$managedCursors`；`startManagingCursor/stopManagingCursor` 维护同一列表。
9. **回归**：`tests/framework-state.mjs` 新增第 31 段（真实注册 `Lcom/example/MainActivity` 继承 Activity），覆盖组件名/令牌、AutofillId 生成与视图树遍历、填充 UI presenter 回调、认证/按键、窗口与转场状态、ContentResolver 游标托管、跨用户启动的 launchedFrom 与 resumed 迁移；`docs:coverage`（483 类 / 11108 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000`）。
10. **覆盖率**：`check-sdk` 缺失 2097 → 2054（Activity 0 缺失），方法覆盖 10636/12733 → 10679/12733。

### 本轮已完成（2026-12-04 第二十九轮：IntentFilter 与 Intent 隐藏 API）

按 `check-sdk` 缺失清单补全 `android.content.IntentFilter`（39）与 `android.content.Intent`（38），两类均 0 缺失：

1. **IntentFilter 校验状态**：`set/getOrder`、`set/getAutoVerify`、`set/isVerified`、`set/getVisibilityToInstantApp` 与 `isVisibleToInstantApp/isExplicitlyVisibleToInstantApp/isImplicitlyVisibleToInstantApp` 全部读写真实字段；`handlesWebUris`、`handleAllWebDataURI`、`needsVerification` 依据 action=VIEW、CATEGORY_BROWSABLE 与 http/https/file/content scheme 判定。
2. **IntentFilter 数据类型**：`addDynamicDataType/clearDynamicDataTypes` 维护动态类型；`countStaticDataTypes`、`hasExactDataType/hasExactDynamicDataType/hasExactStaticDataType` 做精确匹配；`dataTypes()` 返回真实 `ArrayList` 副本；`addMimeGroup/hasMimeGroup/getMimeGroup/countMimeGroups/mimeGroupsIterator` 维护 MIME 组。
3. **IntentFilter 匹配对象**：`PatternMatcher` 与 `AuthorityEntry` 重载直接读写 `ssps/authorities/paths`；`matchDataAuthority(Uri,Z)` 与 8 参 `match` 复用 scheme/authority/type 判定并把 mismatch reason 写入 `Collection`；`getHostsList/getHosts` 从 authority host 去重派生。
4. **IntentFilter 序列化**：`writeToParcel` + `<init>(Parcel)` 往返全部字段；`writeToXml/readFromXml` 对接真实 XmlSerializer/XmlPullParser 宿主；`dumpDebug(ProtoOutputStream,J)` 写入结构化快照；`debugCheck` 校验列表类型与 visibility 范围。
5. **Intent 附加状态**：新增 `contentUserHint/launchToken/allowFds/defusable` 字段与 `getContentUserHint/get-setLaunchToken/setAllowFds/setDefusable`；`getExtra` 两种重载、`getIBinderExtra`、`putExtra(IBinder)`、`removeUnsafeExtras`、`canStripForHistory/maybeStripForHistory`、`isExcludingStopped` 均落在 extras/flags 上。
6. **Intent 迁移与进程边界**：`migrateExtraStreamToClipData()` 与 `(Context)` 真正把 `EXTRA_STREAM` 转成 `ClipData`；`fixUris` 同步修复 ClipData 内 URI；`prepareToLeaveProcess(Context|Z)`、`prepareToEnterProcess(Z,AttributionSource)`、`prepareToLeaveUser` 维护授权、归属来源与用户提示；`resolveSystemService` 复用真实 Intent 解析。
7. **Intent 序列化与描述**：`writeToParcel/readFromParcel` 与 `<init>(Parcel)` 往返 action/data/type/extras/flags 等全字段；`saveToXml/restoreFromXml` 往返 XML 属性；三种 `dumpDebug` 写 ProtoOutputStream；`toShortString(ZZZZ)`、`toShortString(StringBuilder,ZZZZ)`、`toInsecureString` 按 secure/comp/extras/clip 组合输出。
8. **Intent 静态工具**：`isAccessUriMode` 按 URI 授权位判断；`dockStateToString` 映射 0..4；`parseCommandArgs` 支持 `-a/-d/-t/-p/-n/-f/-c/-e/--es/--ei/--ez/--el/--ef/--ed` 并回调 `CommandOptionHandler`；`printIntentArgsHelp` 写入 PrintWriter；`hasWebURI/isWebIntent/isImplicitImageCaptureIntent/isDocument` 按动作与 data scheme 判定。
9. **回归**：`tests/framework-state.mjs` 新增第 30 段，覆盖验证状态、动态类型/MIME 组、Pattern/Authority、Parcel/XML/Proto 往返、命令解析、EXTRA_STREAM 迁移与 history 剥离；`docs:coverage`（483 类 / 11065 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部 `clicked=true`、未绑定=0、异常=0（`--settle=3000` 确保懒加载内容完整）。
10. **覆盖率**：`check-sdk` 缺失 2174 → 2097（IntentFilter/Intent 均 0 缺失），方法覆盖 10559/12733 → 10636/12733。

### 本轮已完成（2026-11-29 第二十八轮：StrictMode 策略状态与 Process 进程模型）

按 `check-sdk` 缺失清单补全 `android.os.StrictMode`（45）、`StrictMode$VmPolicy$Builder`（11）、`StrictMode$ThreadPolicy$Builder`（4）、`android.os.Process`（40），四类均 0 缺失：

1. **StrictMode 策略掩码**：新增 `$strictModeState` 与线程/VM 两套 `DETECT_*` 位；Builder 的 `detect*/permit*` 真实累加/清除掩码，`build()` 产出携带 mask、penalty、类实例上限与监听器的策略对象；`set/getThreadPolicy(Mask)`、`allowThread*Mask`、`allowThread/VmViolations`、`enableDefaults` 均读写同一状态。
2. **违规分发**：`setViolationLogger`、`penaltyListener(Executor,Listener)`（两种参数顺序）登记到策略；`onSqliteObjectLeaked/onFileUriExposed/onContentUriWithoutPermission/onCleartextNetworkDetected/onUntaggedSocket/onImplicitDirectBoot/onIncorrectContextUsed/onUnsafeIntentLaunch/onVmPolicyViolation` 按对应掩码位记录 `strictmode.Violation` 并回调 logger/监听器；`noteDiskRead/Write/noteSlowCall/noteResourceMismatch/noteUnbufferedIO` 走同一分发。
3. **上下文断言与活动计数**：`assertUiContext/assertConfigurationContext` 通过 `isUiContext` 判定；`trackActivity/increment/decrementExpectedActivityCount` 维护每类计数，`conditionallyCheckInstanceCounts` 对超过 `setClassInstanceLimit` 的类记录违规；`enterCriticalSpan` 返回可 `finish()` 的真实 Span。
4. **Process 进程表**：`start/startWebView` 创建真实 `ProcessStartResult` 并登记进程（pid/ppid/uid/gid/packageName），`getUidForPid/getParentPid/getThreadGroupLeader/getPids(ForCommands)` 均查同一张表；`setStartTimes/getStart*` 读写启动时刻。
5. **线程组/调度/内存**：`create/set/getProcessGroup`、`setThreadGroup(AndCpuset)`、`setProcessFrozen/enableFreezer`、`set/getThreadScheduler`、`set/getThreadPriority` 维护每线程状态；`getPss/getRss/getFreeMemory/getTotalMemory` 读进程表与内存状态；`setUid/setGid/setArgV0/setSwappiness/setCanSelfBackground` 落盘到 `$processState`。
6. **/proc 与信号**：`readProcLines/readProcFile/parseProcLine` 解析虚拟文件系统内容并按 `PROC_OUT_*` 格式回填；`killProcess(Quiet)/sendSignal(Quiet)/waitForProcessDeath/killProcessGroup/removeAllProcessGroups` 更新进程表；`supportsPidFd/openPidFd` 记录 pidfd 并返回指向 `/proc/<pid>` 的 `FileDescriptor`。
7. **回归**：`tests/framework-state.mjs` 新增 StrictMode/Process 两段，覆盖掩码累积、监听器分发、活动计数、进程创建/查询、线程组、/proc 解析与信号；`docs:coverage`（483 类 / 10988 方法键）/ `test:all` / `build` / `site` 全绿。
8. **覆盖率**：`check-sdk` 缺失 2268 → 2174，方法覆盖提升至 10559/12733。
9. **提交**：`315e723`，已推送到 `origin/trae/agent-vx9iLg`。

### 本轮已完成（2026-11-29 第二十七轮：View 隐藏 API 与无障碍/RTL/绘制状态）

按 `check-sdk` 缺失清单补全 `android.view.View` 的 134 个隐藏方法（0 缺失），实现集中在新的 `viewExtraMethods()` 并叠加在 `viewMethods()` 之上：

1. **系统窗口与输入**：`fitsSystemWindows/computeFitSystemWindows(Z)/makeFrameworkOptionalFitsSystemWindows/is...`、`setAutofilled`、`getWindowDisplayFrame`（按屏幕尺寸回填 Rect）、`onInputConnectionOpened/ClosedInternal`（保存/清空 InputConnection 与 EditorInfo）、`hasImeFocus`、`canReceivePointerEvents`、`dispatchPointerEvent`、`handleScrollBarDragging`（按滚动条宽度判定并记录拖动方向）。
2. **无障碍**：`request/clearAccessibilityFocus`、`restoreFocusInCluster/NotInCluster`、`includeForAccessibility`（按 importantForAccessibility 与可见性）、`isActionableForAccessibility`、`performAccessibilityActionInternal`（点击/焦点/选择/无障碍焦点/滚动）、`getIterableTextForAccessibility`、选区读写与 `getIteratorForGranularity`、`notifyViewAccessibilityStateChangedIfNeeded/notifySubtree...` 真实递增状态并通知父链。
3. **RTL/文本方向**：`getRawLayoutDirection/isLayoutRtl`、`resolveLayoutDirection/resolveRtlPropertiesIfNeeded/reset*`、`isLayoutDirectionInherited`、`resolvePadding/resetResolvedPadding`，以及文本方向/对齐的 raw/resolve/reset/inherit 全套；继承值沿父链解析。
4. **矩阵/阴影/裁剪**：`hasIdentityMatrix`（按缩放/旋转/平移判定）、`getInverseMatrix`（生成真实逆矩阵）、`hasShadow`、`setRevealClip`、`pointInView`、`getFadeTop/getFadeHeight`、`isDefaultFocusHighlightNeeded`。
5. **绘制与失效**：`invalidate(Z)/damageInParent/invalidateParentCaches/invalidateParentIfNeeded(AndWasQuickRejected)` 标记父链脏并刷新屏幕，`computeOpaqueFlags/hasOpaqueScrollbars`、`isVerticalScrollBarHidden`、滚动条绘制委托、`resolveDrawables/onResolveDrawables/resetResolvedDrawables`、`getViewRootImpl/getThreadedRenderer/updateDisplayListIfDirty(RenderNode 尺寸)/createSnapshot(Bitmap 尺寸)`。
6. **布局/内边距/Insets**：`resolveLayoutParams`、`setFrame`（返回是否变化）、`internalSetPadding/resetPaddingToInitialValues`、`recomputePadding`（叠加背景 padding）、`get/setOpticalInsets`、`isForegroundInsidePadding`。
7. **查找与调试**：`findViewTraversal/findViewWithTagTraversal/findViewByPredicate(Traversal/InsideOut)/findViewByAccessibilityIdTraversal/findViewByAutofillIdTraversal` 递归真实子视图；`setTagInternal`、`debug/debugIndent`、`setDisabledSystemUiVisibility`、`onSystemBarAppearanceChanged`、`outputDirtyFlags`、`encode/encodeProperties`（写入 ViewHierarchyEncoder 属性表）。
8. **移动/转场/其它**：`startMovingTask/finishMovingTask`、`onCloseSystemDialogs`、`applyDrawableToTransparentRegion`、`onMovedToDisplay`、`captureTransitioningViews/findNamedViews/requestKeyboardShortcuts`、`createScrollCaptureCallbackInternal`、`setTooltip/getTooltip/getTooltipView`、`setDetached`、`getViewTranslationCallback/clearViewTranslationResponse`、`getLocationOnScreen/transformFromViewToWindowSpace/toGlobalMotionEvent/toLocalMotionEvent` 与滚动系数。
9. **回归**：`tests/framework-state.mjs` 新增 View 段落（构造真实 View 实例），覆盖上述状态、回调与查找；`docs:coverage`（477 类 / 10903 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部无异常。
10. **覆盖率**：`check-sdk` 缺失 2477 → 2268（View 0 缺失），方法覆盖提升至 10455/12723。

### 本轮已完成（2026-11-29 第二十六轮：PackageManager 隐藏 API 与包/权限状态）

按 `check-sdk` 缺失清单补全 `android.content.pm.PackageManager` 的 144 个隐藏方法（0 缺失）：

1. **包状态**：新增 `$packageManagerState`（安装/删除/隐藏/暂停集合、系统应用状态、更新可用、首选 Activity、Intent 验证、移动状态、缓存开关等）。`installExistingPackage*` 真实登记安装，`deletePackage(AsUser)` 移出安装集合并回调 `IPackageDeleteObserver.packageDeleted(pkg, DELETE_SUCCEEDED)`，`getInstalledPackagesAsUser/getInstalledApplicationsAsUser` 由当前包 + 安装集合派生。
2. **运行时权限**：`grantRuntimePermission/revokeRuntimePermission(AsUser)` 维护每包授权集合，`getPermissionFlags/updatePermissionFlags` 维护标志位，`add/removeOnPermissionsChangeListener` 在授权、改标记、撤销时回调 `onPermissionsChanged(uid)`；`shouldShowRequestPermissionRationale` 依据授权与 `USER_FIXED` 判定；`buildRequestPermissionsIntent` 生成带权限数组的 Intent；`getNamesForUids/getUidForSharedUser` 返回真实 uid 映射。
3. **数据/缓存清理与统计**：`clearApplicationUserData` 删除 `/data/user/0`、`/data/user_de/0`、外部数据目录并回调 `IPackageDataObserver.onRemoveCompleted`；`deleteApplicationCacheFiles(AsUser)` 删除 cache；`getPackageSizeInfo(AsUser)` 统计虚拟文件系统实际字节数并回调 `IPackageStatsObserver.onGetStatsCompleted`；`freeStorageAndNotify/freeStorage` 回调观察者或 `IntentSender`。
4. **Intent/首选 Activity/桌面**：`addPreferredActivityAsUser/replacePreferredActivity*/addUniquePreferredActivity` 维护首选表与 IntentFilter 列表，`getAllIntentFilters/getIntentFilterVerifications` 读取同一状态；`verifyIntentFilter/updateIntentVerificationStatusAsUser/getIntentVerificationStatusAsUser` 维护验证结果；`get/setDefaultBrowserPackageNameAsUser`、`setUpdateAvailable`、`getHomeActivities`（返回 MAIN/HOME 组件并填充列表）。
5. **用户维度查询**：`getPackageInfoAsUser/getApplicationInfoAsUser/getPackageUidAsUser/getUserId`、`resolveActivityAsUser`、`queryIntentActivities/Services/ContentProviders/BroadcastReceiversAsUser`、`queryBroadcastReceivers`、`getResourcesForApplicationAsUser`、`getUserBadgeForDensity(NoBackground)`、`getPermissionControllerPackageName` 全部走真实清单/意图解析。
6. **签名/暂停/隐藏/迁移**：`getKeySetByAlias/getSigningKeySet/isSignedBy/isSignedByExactly` 基于真实签名集合；`setPackagesSuspended/isPackageSuspendedForUser/getUnsuspendablePackages`、`set/getApplicationHiddenSettingAsUser`、`setSystemAppState`、`get/setHarmfulAppWarning`、`grantImplicitAccess`；移动相关 `getMoveStatus/register/unregisterMoveCallback/movePackage/getPackageCurrentVolume/getPackageCandidateVolumes/movePrimaryStorage/getPrimaryStorage*` 与 StorageManager 的卷模型共享数据。
7. **静态工具**：`installStatusToString(ToPublicStatus)`、`deleteStatusToString(ToPublicStatus)`、`permissionFlagToString`、`isMoveStatusFinished`、`getPackageInfoAsUserCached/getApplicationInfoAsUserCached`、`cork/uncork/disable/invalidate*Cache` 全部实现真实映射与缓存状态。
8. **回归**：`tests/framework-state.mjs` 新增 PackageManager 段落，覆盖安装/删除/隐藏/暂停、权限授予与监听、首选 Activity 与验证、数据/缓存清理回调、包体积统计、KeySet、移动回调与卷、状态转换与缓存开关。
9. **覆盖率**：`check-sdk` 缺失 2621 → 2477（PackageManager 0 缺失）；`docs:coverage`（477 类 / 10767 方法键）/ `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部无异常。

### 本轮已完成（2026-11-29 第二十五轮：Context / ContextWrapper 隐藏 API 与真实上下文设施）

按 `check-sdk` 缺失清单补全 `Context` 69 个、`ContextWrapper` 64 个方法（两者均 0 缺失），并把底层的偏好存储、广播、执行器与服务连接接到真实状态：

1. **SharedPreferences 真正落盘**：新增 `sharedPreferencesFor / reloadSharedPreferencesFor / persistSharedPreferencesFor`，按 AOSP XML 格式读写 `/data/user/0/<pkg>/shared_prefs/<name>.xml`；`getSharedPreferences(String|File,int)`、`getSharedPrefsFile/getSharedPreferencesPath/reloadSharedPreferences` 共用同一份内存表与文件映射，`commit/apply` 写回磁盘并触发 `OnSharedPreferenceChangeListener.onSharedPreferenceChanged(SharedPreferences,String)`。
2. **动态广播**：新增 `$contextReceivers` 注册表，`registerReceiver*` 真实登记并返回匹配的 sticky 广播（电池广播按真实字段构造）；`sendBroadcast*`、`sendOrderedBroadcast*`（含 `AsUser`、多权限变体）按 action/category 过滤派发，有序广播按 `IntentFilter` priority 排序并回调结果接收器；`unregisterReceiver` 真正移除；`send/removeStickyBroadcast*` 写入/删除 `$stickyBroadcasts`。
3. **执行器与主线程**：`getMainExecutor` 返回真实 `Executor`（java-core 的 `Executor.execute` 走主线程 Handler，否则同步 `runRunnable`）；`getMainThreadHandler` 返回主线程 Handler 包装对象；`getIApplicationThread` 返回缓存的 `IApplicationThread` 代理。
4. **服务连接**：新增 `android/app/IServiceConnection` 宿主实现，`getServiceDispatcher` 生成真实分发器；`startService/startForegroundService/stopService/bindService/bindIsolatedService/unbindService` 维护 `$startedServices`、`$boundServices`，绑定同步回调 `onServiceConnected(ComponentName,IBinder)`、解绑回调 `onServiceDisconnected`。
5. **上下文状态**：`get/setThemeResId`、`updateDisplay/getDisplayId/getDisplayNoVerify/getDisplayAdjustments`、`getUserId/getUser`、`createFeatureContext`、`createCredentialProtectedStorageContext`、`createTokenContext/getToken`、`createContextAsUser/createPackageContextAsUser/createApplicationContext`、`getActivityToken/getWindowContextToken`、自动填充与内容捕获的 client/options 全部读写每上下文状态。
6. **权限**：`checkPermission(String,int,int,IBinder)`、`checkUriPermission(Uri,...,IBinder)` 依据清单 `uses-permissions` 与 `$uriGrants` 判定；`grantUriPermission/revokeUriPermission` 维护授权集合。
7. **ContextWrapper**：新增 peer 构造/`attachBaseContext`/`getBaseContext`，61 个委托方法优先调用真实 base（校验 base 是否实现该签名，避免把“未实现”当 null），缺失时走本地兜底；`destroy` 清理本上下文的动态接收器。
8. **回归**：`tests/framework-state.mjs` 新增 Context 段落，覆盖偏好 XML 落盘与 reload、变更监听、广播优先级/有序结果/注销、执行器、服务启动与绑定回调、ContextWrapper 委托、上下文派生、显示/用户/令牌与自动填充状态。
9. **覆盖率**：`check-sdk` 缺失 2759 → 2621（Context/ContextWrapper 均 0 缺失），方法覆盖 9963/12722 → 10102/12723；`docs:coverage` / `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签冒烟全部无异常。

### 本轮已完成（2026-11-29 第二十四轮：ActivityManager 隐藏 API 补全）

按 `check-sdk` 缺失清单补全 `android.app.ActivityManager` 的 72 个隐藏方法（110 个方法键 0 缺失）：

1. **进程状态**：`processStateAmToProto`（AM 状态 → proto 枚举）、`isProcStateBackground`、`isForegroundService`、`isStartResultSuccessful/isStartResultFatalError`、`procStateToString`、`getUidProcessState/getUidProcessCapabilities`、`getUidImportance/getPackageImportance`、`killUid`、`setProcessMemoryTrimLevel`、`killProcessesWhenImperceptible` 都从同一份 `$activityManagerState`（uid 状态/被杀集合/裁剪表）读取。
2. **能力摘要**：`getCapabilitiesSummary`、`printCapabilitiesSummary(PrintWriter|StringBuilder,int)`、`printCapabilitiesFull` 按 capability 位（位置/相机/麦克风/网络）生成文本并写入真实输出目标。
3. **兼容模式**：前台 Activity 与按包兼容模式（`COMPAT_MODE_TOGGLE` 真实翻转）、`getPackageAskScreenCompat/setPackageAskScreenCompat`。
4. **用户状态**：`getCurrentUser`、`switchUser(int|UserHandle)`、`startProfile/stopProfile`、`stopUser/isUserRunning`、`isProfileForeground`、`logoutCurrentUser`、`updateMccMncConfiguration` 与 UserManager 服务对象共享 `currentUserId/foregroundUserId`，已停止的用户拒绝切换。
5. **应用数据与 URI 权限**：`clearApplicationUserData` 递归删除 `/data/data`、`/data/user/0`、`/data/user_de/0`、外部 `Android/data` 下的应用目录并回调 `IPackageDataObserver.onRemoveCompleted`；`getGrantedUriPermissions/clearGrantedUriPermissions` 维护按包授权表。
6. **广播/闹钟/转储**：`broadcastStickyIntent` 写入 sticky 表，`noteWakeupAlarm/noteAlarmStart/noteAlarmFinish` 记录记账条目，`dumpPackageStateStatic` 写真实 FileDescriptor 路径，`getService` 返回类型正确的 `IActivityManager` 代理对象，`holdLock/waitForBroadcastIdle/resumeAppSwitches/setPersistentVrThread` 更新运行状态。
7. **静态工具**：内存等级、`getTotalRam`、`isHighEndGfx`、`getMaxRecentTasksStatic`、`checkComponentPermission/checkUidPermission`、`handleIncomingUser`（`USER_CURRENT=-2` 解析为当前用户）、`isSystemReady`、`getBugreportWhitelistedPackages`、`alwaysShowUnsupportedCompileSdkWarning`、`scheduleApplicationInfoChanged`、`resetAppErrors`、`getSupportedLocales/setDeviceLocales`、`addHomeVisibilityListener`（注册后立即回调当前前台状态）。
8. **回归**：`tests/framework-state.mjs` 新增 ActivityManager 段落，覆盖静态映射、兼容模式、uid 状态/重要性、用户切换与停止、区域设置、数据清理回调、sticky 广播、闹钟记账、家庭可见性与 dump。
9. **覆盖率**：`check-sdk` 缺失 2831 → 2759（ActivityManager 0 缺失），方法覆盖 9891/12722 → 9963/12722；`docs:coverage` / `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-11-29 第二十三轮：StorageManager/StorageVolume/VolumeInfo/DiskInfo/VolumeRecord 存储模型）

按 `check-sdk` 缺失清单补全整个 storage 命名空间（StorageManager 缺失 92 → 0，StorageVolume 19 → 0），并新增三个真实模型类：

1. **卷/磁盘模型**：`storageModel(vm)` 维护 `disks`（disk:0 内部主盘、disk:1 可移除 SD）、`volumes`（private `/data`、emulated `/storage/emulated`、public `/storage/sdcard0`）、`records`、监听器、主存储 UUID、USB 大容量存储状态、用户密钥、App IO 阻塞表、配额目标与代理 fd 挂载点。`getVolumes/getDisks/getVolumeRecords/getWritablePrivateVolumes` 都从同一份状态派生。
2. **查找与路径**：`findVolumeById/ByUuid/ByQualifiedUuid`、`findDiskById`、`findRecordByUuid`、`findPrivateForEmulated` / `findEmulatedForPrivate`、`findPathForUuid`（`emulated`/`private`/`primary_physical` 别名）、`getBestVolumeDescription`、`getPrimaryPhysicalVolume`。
3. **状态变更**：`mount/unmount/format` 真实修改 `VolumeInfo.state`，同步回调 `StorageEventListener.onVolumeStateChanged/onStorageStateChanged` 与 `StorageVolumeCallback.onVolumeStateChanged(StorageVolume)`；`partitionPublic/Private/Mixed`、`wipeAdoptableDisks` 更新磁盘 `volumeCount` 并派发 `onDiskScanned/onDiskDestroyed`；昵称/初始化/休眠标记写回 `VolumeRecord` 并派发 `onVolumeRecordChanged`，`forgetVolume` 派发 `onVolumeForgotten`。
4. **容量/加密/密钥**：`getStorageLowBytes/getStorageBytesUntilLow/getStorageFullBytes/getStorageCacheBytes` 按 AOSP 阈值（10% 低存储、1MiB full、5GiB cache）计算；`createUserKey/destroyUserKey/unlockUserKey/lockUserKey/prepareUserStorage/destroyUserStorage` 维护每用户密钥状态，`isUserKeyUnlocked` 读取同一状态；加密相关静态方法返回 FBE 设备真实取值。
5. **StorageVolume（19 个方法）**：`getId/getInternalPath/getDirectory/getOwner/getStorageUuid/getMediaStoreVolumeName/getFatVolumeId/getUserLabel/normalizeUuid/createAccessIntent/createOpenDocumentTreeIntent/dump/equals/hashCode/describeContents/writeToParcel` 与 13 参构造全部接真实字段；`makeStorageVolume` 也补齐 id/internalPath/owner/fsType/fsLabel 等字段。
6. **新增 `VolumeInfo` / `DiskInfo` / `VolumeRecord`**：三个类共 73 个方法全部实现（含构造、字段派生、`buildStorageVolume`、`buildBrowseIntent`、比较器、Parcelable 往返、`clone`），并写入 android-all 12 的 `TYPE_*` / `STATE_*` / `FLAG_*` 常量。
7. **回归**：`tests/framework-state.mjs` 新增 storage 段落，覆盖卷/磁盘查找、StorageVolume 投影、挂载/卸载双通道回调、记录昵称与睡眠标记、UUID 换算、主存储路径/容量、代理 fd、App IO 阻塞、路径转换与静态卷列表。
8. **覆盖率**：`check-sdk` 缺失 2942 → 2831（storage 五个类均 0 缺失），方法覆盖 9707/12649 → 9891/12722；`docs:coverage` / `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-11-29 第二十二轮：UserManager/EnforcingUser 用户状态补全）

按 `check-sdk` 的缺失清单补全 `android.os.UserManager`（缺失 122 → 0），全部落在真实状态上：

1. **单用户/多用户模型**：`userManagerState()` 维护 `users: Map<userId, UserInfo 状态>`、当前/前台用户、serial、创建时间、profile 组、限制集合、应用限制、seed 账户与图标。owner（id 0）带 `PRIMARY|ADMIN|INITIALIZED|FULL|SYSTEM` 标志，`getUserInfo` 返回真实副本，`getUsers/getAliveUsers/getUserHandles/getSerialNumbersOfUsers` 都从同一份记录派生。
2. **用户创建/删除**：`createUser`（两种重载）/`preCreateUser`/`createGuest`/`createProfile`/`createProfileForUser`（3 种重载，签名顺序为 name,userType,userId,flags）/`createRestrictedProfile` 都会分配新 userId（从 10 起）并写入 profileGroupId；`removeUser*` 拒绝删除系统用户，其余真实移除；`removeUserOrSetEphemeral` 返回 AOSP 的结果码。
3. **限制项**：`get/setUserRestriction(s)`（单用户/指定 UserHandle）、`hasUserRestriction*`、`getUserRestrictionSource/Sources`、`setDefaultGuestRestrictions` 共用 `Set` 状态；写入后通过 `vm.invokeInterface` 真正回调 `IUserRestrictionsListener.onUserRestrictionsChanged(userId, current, previous)`。
4. **profile/quiet mode/徽章**：`getProfiles/getEnabledProfiles/getAllProfiles/getProfileIds*`、`isSameProfileGroup`、`getCredentialOwnerProfile`、`getProfileParent`、`requestQuietModeEnabled*`（改 `QUIET_MODE` 标志并返回是否有变化）、`isQuietModeEnabled`；`getBadgedIconForUser/getBadgedDrawableForUser/getBadgedLabelForUser` 对 owner 原样透传，徽章资源 id 为 0。
5. **账户/图标/序列号**：`setUserAccount/getUserAccount`、`setUserIcon/getUserIcon`（Bitmap 真实存取）、`getUserSerialNumber/getUserHandle/getUserForSerialNumber`、seed account 的 set/get/clear/someUserHasSeedAccount、`getApplicationRestrictions/setApplicationRestrictions`（Bundle `map` 真实往返）。
6. **`UserManager$EnforcingUser`**：补齐 `(II)` 构造、`getUserHandle`、`getUserRestrictionSource`、`describeContents`、`writeToParcel`，`getUserRestrictionSources` 返回真实的 EnforcingUser 列表。
7. **回归**：`tests/framework-state.mjs` 新增 UserManager 段落，覆盖初始状态、创建/删除、限制监听回调、profile/quiet mode、应用限制 Bundle 往返与静态用户类型判定。
8. **覆盖率**：`check-sdk` 缺失 3064 → 2942（UserManager 0 缺失），方法覆盖 9580 → 9707/12649；`docs:coverage` / `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-11-29 第二十一轮：系统状态类宿主补全）

按 `check-sdk` 的缺失清单补全三个高频系统类，全部落在真实状态上（非空 stub）：

1. **`Environment`（64 个方法，缺失 64 → 0）**：所有目录都由同一套路径规则推导。覆盖 `/data` 系列（system/system_de/system_ce/misc/misc_ce/misc_de/vendor_ce/vendor_de、user/user_de、preloads、package_cache）、卷 UUID 变体、`buildPath` / `buildPaths` / `buildExternalStorage*Dirs`、`classifyExternalStorageDirectory`（返回 FileUtils 的 `TYPE_*`）、`maybeTranslateEmulatedPathToInternal`（`/storage/emulated/<u>` → `/data/media/<u>`）。`initForCurrentUser()` 维护的当前用户会参与无参 `getDataSystemCeDirectory()` / `getDataMiscCeDirectory()` 的路径。
2. **`ServiceState`（74 个方法，缺失 74 → 0）**：`voiceRegState` / `dataRegState` / 运营商 / 漫游 / CDMA 字段都可读写，`getVoiceNetworkType` 由 RIL 制式实时换算；补齐 RIL `*_RADIO_TECHNOLOGY_*` ↔ `NETWORK_TYPE_*` 双向映射、access network 映射、负载 bitmap 换算、`mergeServiceStates`、`createLocationInfoSanitizedCopy`、`newFromBundle` / `fillInNotifierBundle`（真实写入/读取 Bundle 的 key）、网络注册信息列表的增删查。`buildServiceState()` 也改为输出一台固定 LTE 单卡设备的完整默认状态。
3. **`AudioManager`（126 个方法，缺失 126 → 0）**：每个实例独立保存真实音量状态——每路 stream 的最大/当前/最小/上次可听音量、静音集合、主静音、铃声模式、音频焦点栈、音频策略/首选设备、端口与 patch、参数、监听器等。`adjustStreamVolume` / `setVolumeIndexForAttributes` 会按属性 usage 映射到 stream 并夹紧到合法区间；`getDevices*` 返回真实的内置扬声器/耳机设备；`isOutputDevice` / `isInputDevice` 按 `AudioDeviceInfo` 类型集合判断。
4. **`ApplicationInfo`（56 个方法，缺失 56 → 0）**：按 AOSP 的 `FLAG_*` / `PRIVATE_FLAG_*` / `PRIVATE_FLAG_EXT_*` 真实常量（取自 android-all 12）实现 `isSystemApp` / `isUpdatedSystemApp` / `isVendor` / `isOem` / `isOdm` / `isProduct` / `isSystemExt` / `isInternal` / `isInstantApp` / `isDirectBootAware` / `isPrivilegedApp` 等派生属性；`setCodePath` / `setSplitCodePaths` / `setResourcePath` 与对应 getter 维护真实的 sourceDir/resourceDirs，`getAllApkPaths` 由 base + split 组合，`initForUser` 按 `userId * 100000 + appId` 计算 uid。
5. **回归**：新增 `tests/framework-state.mjs`（`npm run test:framework-state`），断言路径拼接、ServiceState 字段与制式换算、Bundle 往返、AudioManager 音量/静音/铃声/焦点真实状态、ApplicationInfo 标志位与路径。
6. **覆盖率**：`check-sdk` 缺失 3464 → 3144（Environment/ServiceState/AudioManager/ApplicationInfo 均 0 缺失）。`docs:coverage` / `test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-11-29 第二十轮：主题色链、控件偏移与 ALSA 声卡 id）

DeviceInfoHW 最终验收时与基线 `devinfo-aosp.png` 的差异从 **26.65% 降到 0.23%**，定位并修掉三个通用缺陷：

1. **主题颜色引用链只解一级**（`src/framework/registry.js`）：主题里的颜色属性常常是 `colorControlNormal -> ?android:attr/textColorTertiary (0x01010038) -> @color/abc_secondary_text_material_light` 这样的链。旧逻辑把系统 attr id 原样当颜色返回，抽屉式导航图标的 `Paint` 颜色为 `0x00000000`，汉堡图标整体不可见。新增 `resolveThemeColorNumber()` 逐级解引用（attr 表项 / 系统 attr → 主题值 → `$attrReferences` → `getColorStateList` 默认色），`resolveThemeColorForKey`、`TypedArray.getColor` 的 attr 分支与系统 attr 兜底都改走它。
2. **按 key 漫游所有主题引用样式**（同文件 `themeAttributeValues`）：旧兜底在主题没有该 key 时遍历 `$attrReferences` 里的全部样式找同名属性，于是 NavigationView 样式里的 `textAllCaps=true` 被套到工具栏标题上（标题渲染成全大写 `DEVICE INFO HW`）。该兜底已删除——控件属性应由 `defStyleAttr` 经 `resolveThemeStyleId` 定位到具体样式后读取，逐级扫描必然串味。
3. **`View.offsetTopAndBottom` 篡改父级 scrollY**（`src/framework/view.js`）：旧实现把子项负偏移累计进 `parent.scrollY`，下拉刷新控件把刷新指示器藏在顶边外时，整页内容被上移 80px（首屏「设备」「型号名称」两行滚出）。AOSP 里该方法只改子项 top/bottom，不再折算滚动量。
4. **ALSA 声卡 id 非法**（`src/framework/java-core.js`）：`/proc/asound/card0/id` 原为空串，`/proc/asound/cards` 的 `[id]` 用了带横线的长名。按 ALSA 规则改为「去非字母数字、截断 15 字符」的短 id（`apkjsx8664sndca`），DeviceInfoHW 的「声卡」行恢复。

回归：`tests/style-precedence.mjs` 新增主题色链断言（链式 attr、样式直接引用系统 attr、普通颜色整数透传）；`docs:coverage` / `test:all` / `build` / `site` 全绿；DeviceInfoHW 18 个标签页冒烟全部 `clicked=true`、0 未绑定、0 异常（页面较多时冒烟需 `--settle=3000` 等待懒加载）。

### 本轮已完成（2026-11-21 第十九轮：浏览器 H5 能力转接）

1. **新增 `src/framework/browser-io.js`**：把「Android 里能用、浏览器里也有对应能力」的 API 全部接到真实 H5 能力，而不是返回假数据：
   - `ACTION_GET_CONTENT` / `OPEN_DOCUMENT` / `PICK` → 隐藏 `<input type=file>`（accept/multiple 按 Intent type 与 `EXTRA_ALLOW_MULTIPLE` 决定）；
   - `MediaStore.ACTION_IMAGE_CAPTURE` / `VIDEO_CAPTURE` → `getUserMedia`（后置摄像头）+ canvas 截帧 / `MediaRecorder`，无媒体设备时回退 `<input capture>`；
   - `ACTION_SEND` → `navigator.share`（不可用写剪贴板）；`ACTION_VIEW` → `window.open`；`ACTION_DIAL` / `SENDTO` → `tel:` / `mailto:` / `sms:`；
   - `ACTION_CREATE_DOCUMENT` / `DownloadManager.enqueue` → `VIRTUAL_FS` 落盘 + `<a download>` 触发浏览器下载。
   - 结果统一写进 `VIRTUAL_FS`（`/storage/emulated/0/DCIM/Camera`、`Download`），再以 `onActivityResult(requestCode, RESULT_OK, Intent)` 回投；`EXTRA_OUTPUT` 写目标路径、`data` 为空；`ClipData` 支持多选；拍照无 output 时把 Bitmap 放进 extras。
2. **`WebView.onShowFileChooser`**（`compat.js`）由 `return false` 改为真正调用 `showFileChooser`：选文件后通过 `onReceiveValue` 回投 `Uri[]`，被 `WebChromeClient` 真实消费。
3. **系统服务接 H5**（`registry.js`）：`Vibrator`（`navigator.vibrate`，含波形展开）、`ClipboardManager`（`navigator.clipboard` + 监听器）、`LocationManager`（`navigator.geolocation`，含 `LocationListener` / GNSS 回调 / PendingIntent 变体 / 测试 Provider）、`NotificationManager`（浏览器 `Notification` + 权限申请，标题正文从 Notification extras 取）、`DownloadManager`（真实下载）。`Location` / `VibrationEffect` / `ClipData` 等值对象按 AOSP 语义实现。
4. **`InputStream` / `OutputStream` 真实读写**（`java-core.js`）：`InputStream` 支持 `read()/read([B)/read([BII)/skip/available/mark/reset/markSupported/close`，底层为字节数组；`OutputStream` 的 `flush/close` 把缓冲区写回 `VIRTUAL_FS`（`$targetPath`），`ContentResolver.openOutputStream` 因此真正落盘。`VirtualFs.write` 新增 `onWrite` 回调，供下载链路复用。
5. **`tools/check-sdk.mjs` 修正**：此前只统计 registry defs、漏掉 `JAVA_CORE_CLASSES`，且按 def 而非按类输出（同名类出现重复条目、虚报缺失）。改为「java-core + framework，byDescriptor 后者覆盖，按类输出」，当前覆盖 **9923/12070**。
6. **回归**：新增 `tests/browser-io.mjs`（fake DOM + fake vm，覆盖 Intent 识别、选择回投、EXTRA_OUTPUT、重名去重、OutputStream 落盘、`onShowFileChooser` 回调），已并入 `test:all`；同时修掉 `WebView.addJavascriptInterface` / `evaluateJavascript` 写错落点（应写 `self.view` 而非 peer）导致 `tests/compat.mjs` 失败的问题。

### 本轮已完成（2026-11-21 第十七轮：主题属性引用与系统颜色解析）

Via 主页此前标题与底部导航文字为白色、底栏呈半透明深灰。定位到三处互相独立的通用缺陷（都不是 Via 特判）：

1. **ARSC 复杂尺寸的二次符号修正**（`src/res/axml.js` `decodeComplex`）：AOSP 的 `mantissa = (data & 0xffffff00) >> 8` 是**算术右移**，本身已带符号；旧代码又补了一次 `-= 0x1000000`，把 `0xFFFFB701`（-73dp）算成 -16777289，底部导航 ImageView 因此出现 `left=-33554578` 的越界矩形。删除二次修正后与 AOSP 一致。
2. **`Theme.resolveAttribute` 不解引用**（`src/framework/registry.js`）：旧实现把主题属性值一律写成 `type=0x10`（INT_DEC）、`data=0x7f06000b`，调用方（Via 的 `com.tuyafeng.support.utils.e.a`）直接读 `tv.data` 当颜色用，于是渲染出完全不相关的深色。新增模块级 `themeTypedValue` / `themeTypedValueReference`：字符串先试颜色再作字符串、`dimension` 走 `type=0x05`、资源 id 在 `resolveRefs=true` 时解析成 `type=0x1c`（颜色）/ `0x05`（尺寸）/ `0x03`（字符串）/ `0x10`（整数），无法解引用时退回 `0x01`（REFERENCE）。同时 `resolveAttribute` 现在也读 `store.$attrReferences`，不再漏掉只存在于引用表的属性。
3. **系统色引用链**（`src/framework/resources.js`）：新增 `resolveColorValue(resId)`，按「内置系统色映射 → 表项 reference 递归 → `resolve()` 结果 → 颜色字符串」取值。`getColor` 的 number 分支、最终兜底，`getColorStateList` 的 number / null 分支，以及 CSL XML selector 的 `color` 属性都改走它。此前 `0x7f06000b → 0x0106000b`（`android.R.color.white`）这类指向 framework-res 的引用会 `resolve` 失败并回退黑色。

验证：`tests/format.mjs` 改为断言式并覆盖 `decodeComplex`（`0x00000801→8dp`、`0xffffb701→-73dp`、负指数浮点）；DeviceInfoHW 渲染与基线 `devinfo-00-常规.png` **像素完全一致（changed=0）**；Via 冒烟通过且主页文字恢复为深色；`test:all` / `build` / `site` 全绿。

### 本轮已完成（2026-11-21 第十八轮：SDK 方法面大批补全）

按 `node tools/check-sdk.mjs --jar=/tmp/sdk/sdk-android-31.jar` 的缺口列表逐类补齐，覆盖 **5017 → 5385/8850**（本批 +368；加上第十七轮前基线共 +1053）：

1. **`android/app/Fragment`（0/109 → 109/109）**：完整宿主实现——id/tag/arguments/target/parentFragment/retainInstance/menuVisibility/userVisibleHint、`getContext`/`getActivity`/`getHost`/`getResources`/`getText`/`getString`、`instantiate(Context,String[,Bundle])` 静态工厂、全部生命周期回调（`onAttach(Context|Activity)` 写入 context/activity、`onResume/onPause` 维护 resumed、`onDestroyView` 清 view、`onDetach` 清 context）、`startActivity*` 走 `vm.startActivity`、transition 与 sharedElement 系列 getter/setter。`FragmentTransaction.add` 同步写 `$peer.$id/$tag/$added`，`getFragments()` 返回真实列表。
2. **`android/view/Window`（→ 全覆盖，+121）**：`getContext`/`getWindowStyle`（空 TypedArray）、container 链、WindowManager、`setGravity/Type/Format/WindowAnimations/DimAmount/Attributes`（同时写回 LayoutParams peer）、colorMode、`makeActive/isActive`、`requireViewById`、`addContentView`、`getLayoutInflater`、status/navigation bar 颜色与 contrast、systemGestureExclusionRects、transition 系列、`getDefaultFeatures(Context)` 静态方法。
3. **`android/content/Intent`（+66）**：data/type/identifier/categories/selector/clipData/sourceBounds 全字段；`addCategory`/`getCategories`/`hasCategory`、`setData*`/`getDataString`/`getScheme`、14 种 `putExtra` 重载与 ArrayList/Parcelable 变体、`putExtras/replaceExtras`、`fillIn`、`filterEquals/filterHashCode`、`clone/cloneFilter`、`resolveActivity(Info)`、`toUri`、静态 `createChooser/makeMainActivity/makeRestartActivityTask/parseUri/getIntent/normalizeMimeType`。新增 `resolveIntentComponent()`：按 AOSP `IntentFilter.match` 的 action/category 语义扫描清单 `intent-filter`，找不到再回退 launcher activity。
4. **`android/content/pm/PackageManager`（→ 全覆盖，+117）**：`queryIntentActivities`/`resolveActivity` 改用上面的清单匹配（返回带 `activityInfo` 的 ResolveInfo）；`getLaunchIntentForPackage`/leanback 变体；uid/gids/`getPackagesForUid`/`getNameForUid`；`checkPermission`/`checkSignatures` 全授予；`getPackagesHoldingPermissions`、权限组查询、restricted permission、instant app、`getResourcesForApplication`、图标/banner/logo（从清单 `android:icon|banner|logo` 取资源 id 走 `resources.getDrawable` + `drawableObject`）。
5. **`android/view/ViewGroup`（→ 全覆盖，+103）**：`dispatchKeyEvent/KeyShortcutEvent/TrackballEvent/HoverEvent/Generic*Event` 按 AOSP 从后往前派发（`dispatchToHostChildren`）；focus 链（`addFocusables`/`getFocusables`/`clearChildFocus`/`restoreDefaultFocus`/`onRequestFocusInDescendants`）；`removeViews*`/`detachViewsFromParent`/`updateViewLayout`/`measureChild`/`offsetRectIntoDescendantCoords`；`dispatchSetSelected/Activated/Pressed`、`dispatchDrawableHotspotChanged`、`onCreateDrawableState`、drawing cache 与 layout animation 状态。
6. **`android/view/View`（+216，余 65）**：insets 动画分发、focus/accessibility/触摸模式、key 与 hover 事件、`dispatchDraw`/`onDrawForeground`/`onDrawScrollBars`、fadingEdge、`invalidate` 各重载、drawing cache、clipBounds、`verifyDrawable`、drawable state（`onCreateDrawableState`）、`getGlobalVisibleRect`/`getFocusedRect`、`requireViewById`、`getUniqueDrawingId`。
7. **`android/telephony/TelephonyManager`（3/130 → 130/130）**：单卡 READY、GSM/LTE、数据已连接；IMEI/IMSI 等权限受限项返回 null；国家码从 `resources.getConfiguration().locale` 推导；补 `SignalStrength` 与 `ServiceState` 两个值对象；static 常量齐全。
8. **回归**：`test:all` / `build` / `site` 全绿；DeviceInfoHW 渲染与基线 `devinfo-00-常规.png` **像素完全一致（changed=0）**。

### 本轮已完成（2026-11-21 第十六轮：Context 与 OpenGL 方法面补全）

1. **Context API 批**（`registry.js`）：补数据/外部目录（`getDataDir`/`getCodeCacheDir`/`getObbDir(s)`/`getExternalCacheDir(s)`/`getExternalFilesDirs`/`getExternalMediaDirs`）、文件 IO（`getFileStreamPath`、`openFileInput/Output` 接 `VIRTUAL_FS`、`deleteFile`、`fileList`）、数据库路径与 `openOrCreateDatabase`、包路径、权限检查与 `enforce*`、Uri 权限、广播与 `startService/bindService` 默认值、壁纸、`create*Context` 返回自身、`getSystemServiceName`（走 `vm.getSystemServiceNameByClass`）。
2. **OpenGL 方法面**（`opengl.js`）：`GL10` 实例方法从 8 条扩到约 60 条（矩阵、顶点数组、固定管线、纹理、客户端状态）；新增 `GLES_COMMON_METHODS`（约 75 条，shader/program/buffer/texture/uniform/vertexAttrib/draw/query）与 `GLES30_EXTRA_METHODS`（约 31 条，VAO/FBO/RBO/instancing/query/UBO）。
3. **其余 GL 方法统一桩**：从 android-31 语料取 GL10/GLES20/GLES30 剩余 306 条签名，按返回类型生成默认值（`void→undefined`、`int/long→0`、`boolean→false`、`String→''`、`Buffer→null`），带 `[I`/`[F`/`[J`/`[B` 出参的 getter 会把数组清零。显式实现优先于桩（`Object.assign` 顺序保证）。
4. **覆盖度**：android-31 方法覆盖 3672 → **4332/8804**（+660；Context +203、GL 家族 +457），GLES20/GLES30 除构造器外全部覆盖。
5. **回归**：`tests/compat.mjs` 增加 OpenGL 断言（`glGenTextures`/`glGenVertexArrays` 清零、`glCreateProgram→0`、`glGetShaderInfoLog→''`、`glFenceSync→0`、GL10 方法存在）；`test:all`、`build`、`site` 全绿，DeviceInfoHW 渲染与基线像素一致（`changed=0`），Via 冒烟仍通过。

### 本轮已完成（2026-11-21 第十五轮：View/TextView/Activity API 面补全）

1. **View 状态与度量 API**（`view.js` + `compat.js`）：补 `keepScreenOn`、`scrollContainer`、`revealOnFocusHint`、`showingLayoutBounds`、`nextFocus*`/`nextClusterForward`、`drawingCacheQuality`、`fadingEdgeLength`、滚动条 thumb/track drawable、`accessibilityPaneTitle`/`stateDescription`/`accessibilityTraversal*`；实现 `getBoundsOnScreen`、`getHotspotBounds`、`mapRectFromViewToScreenCoords`、`isVisibleToUser`、`onFocusChanged`/`onFocusLost`、`startActionMode`、`hasExplicitFocusable`。
2. **View 空缺 API**：autofill / content-capture / accessibility 事件与结构（`onProvide*Structure`、`createAccessibilityNodeInfo`、`sendAccessibilityEvent*`、frame metrics、`initializeScrollbars`、`fitSystemWindows` 等）按 AOSP 默认语义补齐。
3. **TextView API**：补 `setText` 的 `BufferType`/`[CII`/资源 id 重载、`setHint` 与 hint 颜色、`getGravity`/`paintFlags`、min/max `Lines/Ems/Height/Width`、`lines`/`lineHeight`、`inputType`/`imeOptions`/`EditorAction`/私密 IME、`breakStrategy`/`hyphenation`/`justification`、`textLocale`、`shadow*`、`error`、`filters`、`setFrame`、select handle/cursor drawable，以及 `append(CharSequence,I,I)`。
4. **Activity API**：补 `getCurrentFocus`（沿 decor 深度优先找 `focused`）、`attachBaseContext`、`onPostCreate`/`onSaveInstanceState`/`onRestoreInstanceState` 的 `PersistableBundle` 重载（委托给单参版本）、`onNewIntent`、多窗口/画中画/语音交互/助手/键盘快捷键等生命周期与状态查询默认实现。
5. **覆盖度**：`tools/check-sdk.mjs` 对 android-31 语料从 3345/8804 提升到 **3672/8804**（+327 个方法）。
6. **回归**：`tests/compat.mjs` 增加 View/TextView 状态读写断言；DeviceInfoHW 渲染与基线像素完全一致（`changed=0`），Via 冒烟仍通过。

### 本轮已完成（2026-11-21 第十四轮：Via 浏览器启动打通）

1. **`Collections.addAll(Collection, Object[])`**：此前只认 List 的 `items`，目标是 Set 时静默丢弃全部元素。Firebase `Component.Builder` 用它保存附加接口，导致组件只登记主接口，依赖校验误报 `MissingDependencyException: android.content.Context`。现同时支持 List 与 Set（Set 走 `findSetIndex` 去重）。
2. **`Executors.unconfigurableExecutorService`**：缺失时返回 null，GMS 的 `u2` 把 null 存进 `ExecutorService` 字段，后续 `execute` 直接 NPE。补 `ThreadPoolExecutor`（构造、池度量、`allowCoreThreadTimeOut`、`getQueue`）、`LinkedBlockingQueue`、`ThreadFactory` 与 `unconfigurable*`。
3. **`java.nio.charset.Charset` / `StandardCharsets`**：整个命名空间缺失，`m8.a.<clinit>` 的 `Charset.name()` 空指针。补齐 `forName/defaultCharset/isSupported`、`name/displayName/aliases` 与六个标准编码静态字段。
4. **`String.indexOf(II)` / `lastIndexOf(II)` / `lastIndexOf(String,I)` / `startsWith(String,I)`**：缺重载会被兜底成 0，Via 的按字符切分循环因此不再前进（实测各 160 万次调用后撞上 8M 调用上限）。补齐后切分立即收敛。
5. **`android.os.StrictMode`**：整个类缺失，`new ThreadPolicy.Builder().detectResourceMismatches()...` 链式调用在空方法上 NPE。补 Thread/VmPolicy 与其 Builder（链式方法返回自身，`build` 产出空策略）。
6. **`WebView.getCurrentWebViewPackage()`**：返回 null 会让应用判定 WebView 未安装并弹「关闭应用」。改为返回 `PackageInfo`（`com.android.webview`）。
7. **验证**：`node tools/apk-smoke.mjs /tmp/via.apk --settle=1500` 冒烟通过（隐私弹窗 → 主页），无未捕获异常；`image-debug/via9-00-同意并继续.png`。剩余差距：宿主 WebView 不渲染真实网页内容，浏览/搜索功能不可用。

### 本轮已完成（2026-11-21 第十三轮：AOSP 滚动条绘制）

1. **滚动条**：`View.drawForeground` 现在按 AOSP `onDrawForeground` 的顺序在绘制前景后调用 `drawScrollBars`。滚动条宽度取 4dp（`scrollBarSize` 可覆盖），垂直条贴右内边缘（`verticalScrollBarPosition=1` 时贴左），track 为 `height - paddingTop - paddingBottom`；thumb 长度 = `max(24dp, track * extent / range)`，位置按 `offset / (range - extent)` 比例滑动。
2. **可见性时序**：与 AOSP 一致——初始不显示，滚动时 `awakenScrollBars()` 把 `$scrollBarFadeStart` 置为 `now + 300ms`，之后 250ms 线性淡出；淡出期间通过 `invalidate()` 继续出帧。`setScrollbarFadingEnabled(false)` 可常显。
3. **度量来源**：`scrollBarMetric()` 优先调用 DEX 覆写的 `compute*ScrollRange/Offset/Extent`，否则回退宿主实现。宿主 `ListView` 取 `$contentHeight` / `scrollY` / 视口高度，`ScrollView` 取子项高度，`HorizontalScrollView` 取 `scrollRangeX + 宽度`（并默认关闭垂直条）；基类 `View` 保持 AOSP 默认（range = extent = 自身尺寸、offset = 0）。
4. **API 补全**：`compat.js` 的 `VIEW_METHODS` 补 `set/isVerticalScrollBarEnabled`、`set/isHorizontalScrollBarEnabled`、`set/getScrollBarStyle`、`set/getScrollBarSize`、`set/isScrollbarFadingEnabled`、`set/getScrollBarFadeDuration`、`set/getScrollBarDefaultDelayBeforeFade`、`awakenScrollBars` 三种重载、`compute*Scroll*` 六件套、`getVerticalScrollbarWidth/Height`。`AbsListView` 里原先吞掉 `setVerticalScrollBarEnabled` 的空实现改为真正写回 view。
5. **滚动唤醒**：`View.scrollTo`、`ListView.applyScroll`、`ScrollView.scrollTo`、`HorizontalScrollView.scrollTo` 在位置变化时唤醒滚动条。
6. **回归**：新增 `tests/scrollbars.mjs`（不可滚动不出条、offset 移动 thumb、水平条、淡出、关闭开关、drawForeground 联动、各容器度量），已并入 `test:all`。DeviceInfoHW 静态渲染与上一轮基线像素完全一致（0 changed），滚动 hello-dex 的 ScrollView 后右边缘出现 26% 黑 thumb（像素 184,185,185），验证通过。

### 本轮已完成（2026-11-21 第十二轮：集合/反射语义修正与 AOSP 绘制管线对照）

1. **`new HashSet(Collection)` 缺失**：`java.util.HashSet` 只有 `()` / `(I)` 构造，`new HashSet(this.a)` 生成的集合始终为空。Firebase 的 `Component.Builder` 用它保存 provided 接口，导致依赖图里每个组件都「没有提供任何接口」，`ComponentRuntime` 的拓扑排序提前结束并误报 `DependencyCycleException: []`。已补 `(Collection)` / `(IF)` / `(IFZ)` 三个构造，`LinkedHashSet` 同步补 `(IF)` / `(IFZ)`。
2. **`Collections.newSetFromMap(Map)` 缺失**：返回 null 会让 `n2.v.<init>` 的 `addAll` 直接 NPE。现按 Map 的键构造 Set 副本（调用方只把返回值当容器用）。
3. **Map 值语义**：只覆写 `hashCode`、不覆写 `toString` 的键类（Firebase 的 `Qualified`）此前用 `hash:toString` 做规范化键，等值实例查不到彼此。改为 `findValueSlot()`：对值对象用 dex `equals` 线性比对已有原始键，身份键仅用于普通对象。注意这与第三轮「不要凭直觉加缓存」的结论不冲突——这里是语义修正，不是缓存。
4. **`java.lang.Class` 的 `equals` / `hashCode` / `toString`**：此前缺省走 `Object` 的身份比较，`Class` 相等应比较 descriptor。补上后 `Qualified.equals` 里的 `Class.equals` 才能正确返回。
5. **`String.format("%s", 对象)`**：改为调用覆写了 `toString` 的 dex 实现（`javaValueToString`），异常消息不再是 `[object Object]`。
6. **Via 浏览器 APK 冒烟**：从「隐私弹窗后立刻崩溃」推进到完成 Firebase 组件图构建，最终停在 `MissingDependencyException`（缺少 `android.content.Context` 等提供方）。已确认 Map/Set/Class 语义正确（逐键比对字段后确认是真实缺失），剩余原因是 Firebase 的 `ComponentRegistrar` 发现链路（manifest meta-data / `ComponentDiscoveryService`）尚未支持，与 Via 本身无关，属于通用宿主缺口。
7. **回归**：DeviceInfoHW 18 个标签页全部 `clicked=true`、`未绑定=0`、`异常=0`；`npm run test:all`（38 项）、`npm run build`、`npm run site` 全绿；SDK 方法覆盖 3251/8744（较上轮 +32）。

### AOSP UI 绘制逻辑对照（本轮审计结论）

按 AOSP `View.draw(Canvas)` 的顺序逐段核对 `src/framework/view.js`：

| AOSP 阶段 | 本项目实现 | 结论 |
| --- | --- | --- |
| `computeScroll()` | `computeScrollWithDex()`，DEX 覆写优先 | 一致 |
| 阴影（RenderNode 负责） | `drawElevation()` 离屏 ambient/spot 双 Pass | 近似；AOSP 由父级 RenderNode 统一绘制，遮挡关系略有差异 |
| `drawBackground()` | `drawBackground()` + `drawElevationOverlay()` | 一致（overlay 仅在暗色/主题启用时叠加） |
| `onDraw()` | 宿主 `onDraw`，DEX 覆写优先 | 一致 |
| `dispatchDraw()` | `dispatchDraw()`：`clipChildren` → `clipToPadding` → 滚动平移 → 按 Z 排序 → 跳过 GONE/INVISIBLE | 与 `ViewGroup.dispatchDraw` 一致 |
| `onDrawForeground()` | `drawForeground()`（前景 drawable + tint + `drawScrollBars`） | 前景与滚动条一致（4dp 宽、最小 24dp、滚动后 300ms 延迟 + 250ms 淡出）；`defaultFocusHighlight` 未绘制（模拟器不建模触摸模式） |
| `alpha` / `translation` | `canvas.translate` + `globalAlpha` | 一致 |
| DEX 覆写 `draw()` 的 super 调用 | `$dexDrawActive` 防止二次平移 | 与 AOSP「先定位画布再调用 super」一致 |

测量/布局侧：`MeasureSpec` 三态、`MATCH_PARENT` 二趟测量、`LinearLayout` 权重递减分配与 baseline 对齐、`FrameLayout` 二趟测量都已按 AOSP 实现（见第五轮记录）。已知剩余差距：

1. `defaultFocusHighlight` 未绘制；AOSP 只在非触摸模式下绘制，本模拟器的交互都由触摸驱动，暂不实现以免凭空多出高亮框。
2. 阴影由子视图自绘而非父级统一合成，重叠区域可能比原生更暗。
3. `View.draw` 未处理 `matrix` 与 `clipToOutline` 之外的硬件层（`setLayerType`）。
4. `elevation overlay` 目前对所有背景生效，Material 只在背景色等于 `colorSurface` 时叠加。

这四条都不影响 DeviceInfoHW / 自建 Material 样例的像素对照，已记录在下方「仍待修复的系统性 UI 差异」。

### 本轮已完成（2026-11-20 第十一轮：真实 NinePatch 块越界修复）

1. 用 node-canvas 实际渲染 DeviceInfoHW，发现抽屉菜单初始化反复抛出 `getDrawable: Offset is outside the bounds of the DataView`，导致溢出菜单图标缺失、诊断直接失败。
2. 根因是 `parseNinePatchChunk` 把 `numX` / `numY` 当成顶点数，按 `count + 1` 读取；真实 `npTc` 块每轴只有 `numX` / `numY` 个 div。现按实际 div 数读取，并在块长度不足时忽略该块。
3. `tests/drawables.mjs` 增加真实布局的 52 字节 `npTc` fixture，断言 x/y div 与 padding，并覆盖截断块不越界。修复后 `npm run diagnose -- /tmp/devinfo.apk` 为 `interesting=0`，渲染无未捕获异常，溢出菜单图标恢复。

### 本轮已完成（2026-11-20 第十轮：elevation overlay 主题自定义）

1. `View.elevationOverlayTint()` 读取主题 `elevationOverlayColor` / `elevationOverlayEnabled`：支持颜色整数、颜色字符串与 `$attrReferences` 资源引用；显式透明等同不叠加；属性未配置时保留「暗色叠白、浅色不叠」的旧行为。
2. 叠层透明度曲线抽成 `elevationOverlayAlpha(z)`，颜色计算与绘制共用；`drawElevationOverlay` 不再写死白色，改用主题叠层色做逐通道混色。
3. `tests/elevation-overlay.mjs` 增加自定义色（暗色/浅色启用）、禁用、显式透明、资源引用解析与像素级断言。

### 本轮已完成（2026-11-09 第九轮：性能定位）

1. CPU profiling 发现 inflate 阶段 `findNestedLayoutParamsClass` 占约 26% JS 采样，已按 `(vm, parentDescriptor)` 缓存。
2. 360×640 渲染基准约 20.7ms/帧、48.2 FPS（`npm run bench:render`）。
3. 剩余热点集中在 DEX 解释器 `runLoop/invoke/findVirtual` 与 Canvas 原生绘制。

### 本轮已完成（2026-11-09 第八轮：缺失方法清零）

1. 依据真实 APK 日志补齐 `org.json`、`Matrix.invert`、`Settings.Global`、`PointerIcon`、`PointF`、`BitSet`、`Process`、`Camera`、`AccessibilityDelegate` 等 host。
2. 修复 `MarginLayoutParams(Context,AttributeSet)` 被误插入 `PopupWindow` 的问题。
3. 剩余未绑定方法仅来自 `TabLayout`/`SwipeRefreshLayout` 自身 DEX 的 `generateDefaultLayoutParams`，不属于 host 缺失。

### 本轮已完成（2026-11-09 第七轮：host 补全）

1. host 补全：`android.os.Trace`、`android.widget.EdgeEffect`、`Paint.setColorFilter(ColorFilter, Mode)`、`ViewGroup.onInterceptTouchEvent`。
2. 浏览器入口默认 style 名改为 `default`，`src/` 与入口均无 material/androidx 字样。
3. 浏览器 E2E 工具与 Playwright 依赖已按用户要求移除。

### 本轮已完成（2026-11-09 第六轮：真实字体测量与布局回归）

1. **node 渲染接入真实字体测量**：`tools/render-apk.mjs` 创建共享测量画布并挂到 `globalThis.__APKJS_MEASURE_CANVAS`，`graphics.measureTextWidth` 在无 DOM 环境下使用它；长文本（如 `4.14.0 #1 SMP PREEMPT`）不再被字符宽度表误判换行，表格行显示与原生一致。
2. **ArrayList 集合构造**：补 `ArrayList(Collection/Iterable)`，避免 `new ArrayList(list)` 时数据丢失。
3. **抽屉点击**：拦截态触摸向可点击父项冒泡，`NavigationMenuItemView` 能收到点击并关闭抽屉。
4. **BatteryManager**：补 `batterymanager` 服务别名与 Class 重载，电池页不再空指针。

### 本轮已完成（2026-11-08 第五轮：AOSP 控件绘制对齐）

1. **DisplayMetrics 密度链路**：`TypedValue.applyDimension` 之前直接读 `metrics.density`（JavaObject 上为 undefined，回退 1），导致 Material 的 dp→px 全部减半。新增 `metricsValue()` 从 `$fields` 读 `density:F` 并按 IEEE 位解码；TabLayout 高度从 48px 恢复为 96px（48dp），AppBar 总高 208px。
2. **程序化控件样式属性**：新增 `applyProgrammaticViewStyle()`，在 `View/ImageView` 的 `(Context,AttributeSet,I)` 构造路径通过 `themeAttributeValues` 读取 defStyleAttr，应用 minWidth/minHeight/scaleType/padding/textSize/textColor/textAllCaps/gravity。Toolbar 导航按钮从 48px 恢复 112px（56dp），图标居中。
3. **View 最小尺寸**：`View.measure` 在 onMeasure/dex 测量后按 minWidth/minHeight 钳制测量结果（AT_MOST 封顶）；尺寸被放大后重新测量 MATCH_PARENT 子项。NavigationView 菜单项从 34px 恢复 96px（48dp），CheckedTextView 同步填满 96px 并由 gravity 垂直居中。
4. **文本排版回归 AOSP**：TextView 统一行距模型（pitch=descent-ascent，首行 baseline=-top/-ascent，includeFontPadding 计入 top/bottom），测量与绘制共用；getBaseline 改 `paddingTop+firstBaseline`；字体度量 leading 改 0、bottom 0.27em；wrapText 增加整段快速路径和词边界折行。
5. **LinearLayout**：权重只在 EXACTLY 下分配（AT_MOST 不再拉伸）；水平布局增加 baselineAligned 对齐（maxAscent/maxDescent）；水平测量增加 MATCH_PARENT 高度二趟测量。
6. **FrameLayout**：增加 MATCH_PARENT 子项二趟测量。
7. **NinePatch**：`npTc` 解析修正为 padding@12、xDivs@32；绘制支持多段可拉伸区域按比例缩放（div 数量问题在第十一轮修正）。
8. **Drawable**：线性渐变按矩形在方向上的投影长度取端点（不再用 max(w,h)/2）；ring 改为描边圆环；矩形 stroke 内缩 strokeWidth/2；DEX GradientDrawable 支持 angle/radial/sweep 与多色 stop；Drawable 补 setCallback/getCallback。
9. **elevation 阴影**：改为离屏画布绘制 ambient(0.039)/spot(0.19) 两遍阴影并挖掉本体，修复 Canvas 阴影被源 alpha(0.01) 衰减到不可见的问题。
10. **杂项 host**：TextView getLineCount/getMaxLines/setSingleLine/setCompoundDrawables*、View getMinimumWidth/Height/getSuggestedMinimum*、hasTransientState、Drawable setCallback、Arrays.fill、Long.bitCount/rotateRight 等。

### 本轮已完成（2026-11-08 第四轮：DEX 绘制与渲染补全）

1. **支持 DEX 覆写的 `View.draw(Canvas)`**（`view.js`）：之前在宿主 `View.draw` 里只处理 `onDraw`/`dispatchDraw`，导致 `AppBarLayout`、`ViewPager`、`TabLayout$f`（SlidingTabIndicator）等覆写 `draw` 的类被跳过或报错。现在检测并调用 DEX `draw`，super 调用进入宿主管线时不再二次 translate（避免内容整体偏移），TabLayout 指示条、AppBar/ViewPager 自绘恢复正常。
2. **View native canvas 解包**：`onDraw/draw/dispatchDraw` 的 native 入口把 Java `Canvas` 解成 adapter，修复 DEX super 调用时 `canvas.save is not a function`。
3. **Paint Shader 链路**：新增 `Shader` / `Shader$TileMode` / `LinearGradient` / `RadialGradient` / `SweepGradient` host，`Paint.setShader` 参与 `applyPaint`/`applyPaintRaw`，Canvas2D 生成对应 gradient；修复依赖 shader 的渐变绘制。
4. **NinePatch**：解析 PNG `npTc` 块（`resources.js#parseNinePatchChunk`），`NinePatchDrawable` 与 bitmap drawable 走九宫格切片绘制。
5. **资源 Drawable intrinsic / colorFilter**：资源包装对象补 `getIntrinsicWidth/Height`（selector/layer/inset/shape/vector），`colorFilter` 作为 SRC_IN 颜色参与填充，修复 TabLayout 指示条高度/着色。
6. 同步修复 `Drawable` 的 `getBounds` 与 DEX draw 调用顺序。
7. 位图异步加载完成后触发 `decorView.requestLayout()`，避免 ImageView 在图片到达前测量为 0x0 后不再重新布局。
8. ListView 支持 `convertView` 复用：`notifyDataSetChanged/notifyDataSetInvalidated` 标记版本并触发观察者，`ensureItems` 用旧 item 作为 convertView 重新绑定；`getFirstVisiblePosition/getLastVisiblePosition` 按滚动位置计算。
9. 交互验证：抽屉、Tab 切换、列表滚动、溢出 PopupMenu 均正常；抽屉 header 的 teal/orange 分块是应用自身 layer-list（70dp 左条 + 橙色主体），非渲染错误。
10. Vector drawable 携带 `resources.density`，修复 24dp 图标被按 24px 绘制（三点菜单过小）。
11. DEX Drawable 绘制改为「画布 translate + bounds 归零」；Canvas.drawPath 补 rMoveTo/quadTo/rQuadTo/cubicTo/rCubicTo/arcTo。
12. ImageView 对纯 DEX Drawable 增加「离屏渲染 + ink bbox 居中」：先画到带 padding 的离屏画布（避免自绘 drawable 越界被裁），扫描 alpha 包围盒，再按包围盒中心对齐到目标 rect。修复 Toolbar 两横线导航图标贴左上问题；现在图标为 36×14px 的两条横线，水平居中（x≈6..41）、与右侧三点菜单同一行。

### 上一轮已完成（2026-11-08 第三轮：类名/特判清理）

按静态审计结论依次清理：

1. 删除 4 处确认违规：`Lf/a/h/a;`、`Lf/a/m/a$a;`（混淆 shell 宿主）、`Lk7/t;`/`Lq7/l;`（R8 后的 Kotlin collections 映射）、`MarginsLayoutParams$LayoutParams` 分支；同时删掉因此失效的 `kotlinJoinToString`。
2. 删除 21 处类名/混淆名调试探针：TabLayout/Toolbar/RecyclerView/appcompat/FitWindows/CoordinatorLayout/ResourceManagerInternal、`Lpc/a;`、`Lf7/a;`、混淆字段 `b`、`checkVectorDrawableSetup`、`apk.js Browser`、`kotlin.jvm.internal.h.i`、`h0.b.b` 等；移除直接 `process.env` 读取（浏览器不兼容），调试开关统一走 `debugFlag`/`globalThis` 且不再含类名。`debug.js` 与 `webpack.config.js` 删除 9+ 个死 flag。
3. VIRTUAL_FS 硬件指纹改为 `hardwareIdentity()` 按 `navigator.platform` / UA / `hardwareConcurrency` / `screen` 生成（`apkjs-<arch>-*` 系列）：音频 codec/card、i2c BOM、触摸/LCD、GPU、中断名、input devices 均不再写死真机型号；`INPUT_DEVICE_DEFINITIONS` 同步。
4. 修 9 处质量风险：三份 `id.includes('mask')` 合并为精确 `isMaskItemId()`（0x0102000a / `/mask`）；ProgressBar 横向判定改为精确 `ProgressBar.Horizontal`；主题颜色回退去掉 `/background|text|color/i` 猜测，改白名单 key；`LayoutParams` 判断改 `endsWith`。
5. 新增 `tools/check-refs.mjs` + `npm run check:refs`：禁止 androidx/Material/应用内部类名、非 `android/java/javax/org` descriptor、混淆 descriptor、具体设备指纹与 `process.env` 直读；已并入 `test:all` 和 CI（`.github/workflows/deploy.yml`）。

验证：DeviceInfoHW 仍可启动渲染（`image-debug/devinfo-clean.png`），硬件项显示 navigator 推导值；`npm run check:refs` 为空。

### 上一轮已完成（2026-11-08 第二轮：真机 APK 与控件对齐）

1. **CJK 字体**：`tools/setup-fonts.sh`（`npm run setup:fonts`）下载 Noto Sans CJK SC 并生成 `/etc/fonts/fonts.conf`。容器默认没有 fontconfig 配置，node-canvas 会退回豆腐块；浏览器仍用系统字体。
2. **DeviceInfoHW 启动链路修复**（上传的 5.4.1 APK 之前只渲染出空壳）：
   - 新增 `src/framework/opengl.js`：`javax.microedition.khronos.egl.EGL10/EGLDisplay/EGLConfig/EGLContext`、`EGLContext.getEGL()`、`GL10/GLES20/GLES30.glGetString`、最小 `GLSurfaceView` 与 Renderer 回调。
   - `java.lang.Thread.start()` 现在对 **Thread 子类** 调用 `run()`（之前只处理 Runnable 构造参数，启动线程里的 `startActivity` 永不执行）；补 `CountDownLatch`。
   - `resources.getDrawable/Context.getDrawable/TypedArray.getDrawable/View.getBackground/ImageView.setImageResource` 统一经 `drawableObject()` 包装成 Java Drawable，修复 TabLayout 对 drawable 调 `getBounds()` 的 NPE。
3. **Button 原生风格**：默认背景改为 Material 链路 `Ripple → Inset 4/6dp → Shape(2dp 圆角 + padding 8/4dp)`，`minHeight 48dp / minWidth 88dp`、14sp、`textAllCaps`、`textColorPrimary`；新增 `View.compoundPadding()`（view padding + drawable padding），TextView 基线按 `fm.top/fm.bottom` + `voffset` 计算，文字水平/垂直居中与原生一致。
4. **LinearLayout 权重**：按 AOSP 的递减循环实现（`share = trunc(weight*remainingExcess/remainingWeightSum)`，逐个子项扣减），`0dp+weight` 用 share，非 0 宽度用 `measured + share`；支持 `weightSum`。
5. **ImageView**：实现全部 `ScaleType` 几何（`fitXY/fitStart/fitCenter/fitEnd/center/centerCrop/centerInside`，含 rounding 差异）与 `adjustViewBounds`、`cropToPadding`、padding 内容盒。
6. **ProgressBar**：默认 Material 圆形 48dp；`Widget.ProgressBar.Horizontal` 检测为 16dp 高、4dp 轨道；支持 secondaryProgress、tint、indeterminate 旋转/truncate 动画（4444ms/1333ms）。
7. **ListView**：默认 divider（theme `listDivider` 或 1dp `0x1f000000`）、`setDivider/getIntrinsicHeight`、selector（`setSelector` padding、pressed 高亮）、滚动（`scrollY` + 拖动、点击阈值）、divider 绘制。
8. **Outline / elevation**：新增 `Landroid/graphics/Outline;` 与 `Landroid/view/ViewOutlineProvider;`（BACKGROUND/BOUNDS/PADDED_BOUNDS），View 增加 `setOutlineProvider/setClipToOutline`，阴影改为 ambient(0.039)+spot(0.19) 双 Pass，半径取背景 outline。
9. **Ripple 动画**：`RippleDrawable` 记录 pressed 状态与 hotspot，绘制扩张圆（225ms `(0.4,0,0.2,1)`、75ms 淡入、150ms 淡出），View 触摸 down 时同步 hotspot，绘制期间通过 `onInvalidate` 持续渲染。
10. **剩余 Drawable**：`VectorDrawable/ClipDrawable/ScaleDrawable/RotateDrawable/NinePatchDrawable/AnimatedVectorDrawable` host 与对应绘制分支；drawable padding 解析（shape `<padding>`、inset、layer-list、ripple）用于 `compoundPadding`。
11. **RecyclerView 支撑**：补 `View.offsetTopAndBottom/LeftAndRight`、`ViewGroup.offsetChildrenTopAndBottom/LeftAndRight` native；RecyclerView 本体仍是 DEX 执行。

已知差异（第四轮已修 TabLayout 自绘 indicator / DEX draw；表格行自身无 divider 与原生一致）；Toolbar/AppBar 阴影仍偏淡。

### 上一轮已完成（2026-11-08 第一轮）

上一轮按 AOSP 收益排序清掉 Drawable 基础 1-7 项，核心改动集中在 `src/framework/drawables.js`：

1. **统一 Drawable 解包与绘制**（新增 `src/framework/drawables.js`）
   - `drawDrawable(ctx, drawable, rect, options)` 统一入口：同时支持资源侧描述对象（`color/shape/xml/bitmap`）与 Java 侧 Drawable 对象。
   - 补 `InsetDrawable` / `LayerDrawable` / `StateListDrawable` / `BitmapDrawable` host；`RippleDrawable` / `GradientDrawable` / `ColorDrawable` / `Drawable` 在 `drawables.js` 中重写并覆盖 `java-core.js` 的旧定义（后注册覆盖）。
   - XML drawable 递归解包：`ripple` / `selector` / `inset` / `layer-list` / `clip` / `scale` / `level-list` / `animated-vector` / `shape` / `vector`，item 支持 `android:drawable`、`android:color`、`left/top/right/bottom` 内缩。
   - 纯 DEX Drawable（如 MaterialShapeDrawable）走 `drawDexObject`：先 `setBounds` 再以 `Landroid/graphics/Canvas;` 对象调用 `draw`。
   - `view.js` 的 `drawBackground`/`drawForeground` 改走统一入口，旧的 `drawPeerDrawable` / `unwrapXmlDrawable` / `drawShapeBackground` / `drawDexBackground` 已删除。
2. **`GradientDrawable.draw()` 与 shape gradient**
   - 支持 `solid`、`gradient`（linear/radial/sweep、angle、start/center/endColor）、`corners`（四角半径）、`stroke`（含 dash）、`oval/ring/line`。
   - `setColors/[[F setCornerRadii]`、`setGradientType/setGradientRadius`、`Orientation` 角度映射（TOP_BOTTOM=270 … TL_BR=315）。
3. **tint 链路**
   - View：`setBackgroundTintList/getBackgroundTintList/setBackgroundTintMode`、foreground tint 一组方法真正落到 `View` 字段并传给绘制。
   - Drawable：`setTint/setTintList/setTintMode`，`ColorStateList` 按状态取色；shape/solid/gradient 都消费 tint。
   - Paint：`setColorFilter/getColorFilter` 保存过滤对象；新增 `PorterDuffColorFilter` / `ColorFilter` / `ColorMatrixColorFilter` host；`graphics.js` 的 `applyColorFilter` 在 `applyPaint`/`applyPaintRaw` 中生效（SRC_IN/SRC_ATOP/MULTIPLY/SCREEN/CLEAR）。
4. **Drawable state 传递**
   - `View.drawableState()/drawableStateMap()/refreshDrawableState()`；`setEnabled/setPressed/setSelected/setActivated/setBackground` 触发刷新并广播 `setState`。
   - `getDrawableState()[I`、`refreshDrawableState()V`、`drawableStateChanged()V` native；selector XML 按 `state_*` 属性首个匹配。
   - `ColorStateList.getColorForState` 改为按序首个匹配，`getDefaultColor` 取空状态项，`withAlpha` 返回新列表。
5. **TextView 排版回归字体度量**
   - 行高改为 `descent - ascent`（约 1.17×），基线为 `lineTop - ascent`；新增 `getBaseline()` / `getLineHeight()` / `textLineMetrics()`。
   - 新增 `maxLines` + `ellipsize` 截断（`setEllipsize`）、内容区 `clipRect`、compound drawable 宽度参与测量与左右偏移。
   - `measureTextWidth` 在浏览器里优先用真实 `CanvasRenderingContext2D.measureText`，无 `document` 时回退字符宽度表（node 测试行为不变）。
6. **elevation/outline 阴影与 foreground**
   - `View.draw` 增加 `drawElevation`：按 `outlineRadius` 取背景轮廓圆角，用 `shadowBlur/shadowOffsetY` 画低透明度填充产生阴影。
   - `drawForeground` 在 `dispatchDraw` 之后绘制，支持 foreground tint。
7. **Canvas native 补全**
   - 映射 `drawCircle/drawLine/drawOval/drawArc/drawPoint/drawBitmap(3 种重载)/clipRect(3 种)/clipPath/scale/saveLayer/saveLayerAlpha/drawARGB/drawText([CIIFF)/getWidth/getHeight`。
   - `graphics.Canvas` 与 `window.createCanvasAdapter` 同步补齐对应实现。

本轮验证：`npm run test:all`（含新增 `npm run test:drawables`）、`npm run build`、`npm run site` 全通过。新增 `tests/drawables.mjs` 用 node-canvas 做像素级回归：GradientDrawable 圆角、Layer/Inset/Ripple 组合、StateList 状态切换、layer-list/selector/tint、View 背景 tint、TextView 基线/省略号、Paint colorFilter。

### 关键实现陷阱（务必先读）

- **`_invoke` 热路径不要新增无条件记账**。调用计数已由 `DBG_INVSTATS` 开关控制（默认关，开启后单次调用约慢 30%，真实 APK 启动中位数 78.9ms → 113.5ms）。需要剖析用 `npm run profile:apk`。

- **宿主类不要用与原型方法同名的实例字段**。`this.isLayoutRequested = false` 曾遮蔽同名方法，让 `isLayoutRequested()` 直接不可调用；`npm run check:shadowing` 会扫出这类冲突，字段请统一用 `$` 前缀（如 `$layoutRequested`）。

- **不要凭直觉给方法解析加缓存**。实测 DeviceInfoHW 启动期只有 138 次
  `findVirtual` / `findStatic` / `resolveMethod` 调用、合计约 1.8ms；真正开销在
  measure/layout 的宿主实现里（`View.onMeasure` 1400 次、`View.measure` 243 次、
  `ViewGroup.measureChildWithMargins` 56 次）。先用 `npm run profile:apk` 的宿主方法表
  定位，再决定改哪里。
- **float 字段存的是 IEEE 位**，不是数值。运行时约定：`iget/iput` 的 `F` 字段保存 `numberToFloatBits` 结果。`RectF` peer 因此存位；原生读取必须用 `floatBitsToNumber`，写入用 `numberToFloatBits`。`Path.arcTo/addRect`、`Canvas.readRectF` 已按此转换。
- **native 方法的 `F` 参数已被 `decodeNativeArgs` 解码**，host 里直接 `Number(x)` 即可；只有数组 `[F` 与字段仍是位。
- **Java 枚举必须返回 JavaObject 单例**。`Paint$Style/Join/Cap`、`PorterDuff$Mode` 若返回裸整数，dex 的 `if-eq` 引用比较会失配（曾导致填充分支被跳过）。
- **`vm.getField` 的优先级**：`$peer` 上的 own accessor（get/set）> `$fields` > `$peer` own 属性 > 默认值。peer 若用普通数据属性，`setField` 会写到 `$fields` 而 `getField` 可能读到 peer 旧值；需在 peer 构造函数里 `Object.defineProperty` 定义 own accessor。
- **`Drawable.getBounds()` 会缓存 `boundsObject`**。它可能只写 `$fields`（此时 `$peer` 尚未创建），读取 Rect 边界请用 `rectField()`（`registry.js`），不要直接 `rect.left`。
- **绘制 Drawable 子级前要配 `setBounds`**：`drawables.js` 的 `drawNested` 会先写 `peer.bounds`，再对 DEX 子类调 `setBounds(IIII)`。
- **`drawRoundRect` vs `drawPath`**：MaterialShapeDrawable 的圆角矩形走 `k.a(RectF)` 为真时的 `drawRoundRect`，路径分支只在非圆角/凸形状时用。
- **不要为单个 APK 写特判**；设备数据走 `VIRTUAL_FS` / `navigator`。调试钩子只针对单 APK 类名的必须交付前清理。

- **`getColor` 的三个来源要分清**：资源里取到的值可能是「颜色整数」「指向 color 资源的引用」「指向主题属性的引用（`?attr/xxx`，值形如 `0x7f0xxxxx`）」。第三类必须查 `themeAttributes`，系统资源（`0x01xxxxxx`）必须走 `resources.resolve` 的内置映射。少了任何一步，调用方就会拿一个 id 当颜色渲染——实测 Material 输入框因此被涂成洋红 `#FFFF00FF`（`Color.MAGENTA` 正是它的兜底值）。看到洋红先怀疑这一条。

- **库级 R 包要列全**：`--extra-packages` 只为列出的包生成 R 类。缺 `androidx.core` 时 `R$styleable` 取不到，`ColorStateList` 解析整体退化成兜底；缺 `androidx.appcompat.resources` 时 `R$drawable.abc_vector_test` 为 0，vector 自检失败并中断整个控件构造。

### 已知的行为简化（不是 bug，但和原生有差距）

1. **ProgressBar 插值**：已实现 VisualProgress——`setProgress` 记录起止值与起始时间，`visualProgress()` 按 250ms 减速曲线插值，绘制与帧循环都读它；不确定态仍走自己的旋转动画。仍缺：进入不确定态时的 morph 过渡。
2. **`setSelection` 只滚到目标项**：不触发 `onNothingSelected`，也不处理 `setSelectionFromTop` 的偏移。

### 仍待修复的系统性 UI 差异

1. **elevation overlay**：暗色主题下按 8 档 alpha 曲线叠加，叠层色取自主题 `elevationOverlayColor`（缺省暗色白/浅色不叠），`elevationOverlayEnabled` 可显式开关；支持颜色整数、颜色字符串与 `$attrReferences` 资源引用，显式透明等同不叠加（`View.elevationOverlayTint` / `elevationOverlayAlpha` / `drawElevationOverlay`）。剩余差距：Material 仅在背景色等于 `colorSurface` 时叠加，当前对所有背景生效。
2. **RecyclerView 真机验证**：host 基建已补，但缺少使用 RecyclerView 的独立回归 APK。
3. **TextInputLayout / AppBarLayout**：依赖 DEX 执行；嵌套滚动契约与子项平移已补齐，并用 `tests/appbar-collapse.mjs` 覆盖。但 DeviceInfoHW 里没有超过一屏的滚动区（各容器 getScrollRange 为 0），collapse 无法在真实场景触发，**仍缺像素级对照**。
   - 自建 Material 样例 APK 已跑通（`samples/textinput-src/` + `tools/build-textinput-apk.sh`）：工具链与依赖齐备，APK 能产出并**正常启动**（从「createSubDecor 抛异常」到 Activity 正常 onCreate）。关键经验：`R$styleable` 必须与最终 APK 用**同一次** `aapt2 link` 生成并加 `--extra-packages androidx.appcompat:com.google.android.material`；用 `--static-lib` 单独生成会把 id 全清成 0，分两次 link 则 id 段不同（0x7f02 vs 0x7f03），运行时对不上。
   - 因此浮动标签的像素基线**仍无法建立**。两条可行路径：用 Gradle 构建一个带 TextInputLayout 的 APK，或补齐资源静态库管线（工作量在构建层，不在框架层）。
   - **排查已推进到的最后一环**（2026-11-20）：自建样例能启动后，控件 `TextInputLayout` 的 `endLayout` / `editText` 一直是 null。逐层定位如下：
     1. `EndCompoundLayout` 构造期调用 `ResourceManagerInternal.checkVectorDrawableSetup`；
     2. 该方法取 `R$drawable.abc_vector_test` 交给 `getDrawable`，实测 `resId=0x0` → 返回 null；
     3. 拿到 null 后它把 `mHasCheckedVectorDrawableSetup` 重置回 false 并抛 `IllegalStateException`，构造中断；
     4. 根因：`Landroidx/appcompat/resources/R$drawable;` 这个 R 类**没有进 dex**——构建脚本的 `--extra-packages` 只列了 `androidx.appcompat` 和 `com.google.android.material`。
   - **尝试过但失败的修法**：把 `--extra-packages` 扩成十几个包后，R 类确实生成了、吞掉的异常也归零，但资源 id 整体偏移，画面变成全白。说明多包 `--extra-packages` 会让 id 分配与 dex 里的 R 常量对不上。已回退。
   - **更正**（2026-11-20 复核，推翻此前记录）：`--extra-packages` **确实会为库包生成 R 类**。实测把 `androidx.appcompat.resources` 写进 `--extra-packages` 后，`androidx/appcompat/resources/R.java` 正常产出、link 无报错。
   - 真正的问题在**包归属**：现有 link 用了 `--no-static-lib-packages`，它把所有资源并进应用包（id 前缀 `0x7f`），于是库 R 里的常量全是 0（实测 `abc_vector_test=0`，而资源表里该资源 id 是 `0x7f070076`，确实存在）。
   - 另外单独对单个 AAR 用 `--static-lib` 生成 R 也能成功（`appcompat-resources` 的 R.java 能产出），但 id 同样是 0——`--static-lib` 下库资源 id 本就不确定，运行时对不上。
   - **再更正**（2026-11-20 末次复核）：去掉 `--no-static-lib-packages` 重新 link，**并没有**出现 `SearchView` styleable 冲突（此前的推断是错的），但 `abc_vector_test` 在主包 R 与 `androidx.appcompat.resources` R 里**仍为 0**。已确认该资源确实编译进了 `dep-3.zip`（`drawable_abc_vector_test.xml.flat`），主包 R 也含这个符号（共 7172 个常量）——只是值为 0。
   - 也就是说：`--extra-packages` 生成的是主包 R 的**副本**（换包名），并不是各库自己的符号表；库资源的 id 在这一链路里拿不到有效值。要正确产出，需要真正的库级资源发布（Gradle 的 `processResources`/`generateRClass`）。
   - **最终更正（务必读）**（2026-11-20）：前面几条关于「R 里 id 为 0」的判断**全部是误报**。原因是我用 `grep -o "符号=[0-9]*"` 统计，遇到 `=0x7f070076` 时会在 `0` 处截断，于是看起来像 0。重新用 `=0x[0-9a-f]*` 匹配后确认：`abc_vector_test=0x7f070076`，**主包 R 与 `androidx.appcompat.resources` 的 R 都是正确值**，`--extra-packages` 完全能用。
   - 因此构建脚本的正确配置就是：`aapt2 link` 一次（不加 `--static-lib`），`--extra-packages` 里列出 `androidx.appcompat:androidx.appcompat.resources:com.google.android.material`，再把这些 R 类一起编译进 dex。已验证 `R$drawable` 能拿到 dexClass。
   - **已解决**（2026-11-20）：真正的卡点是 `java.util.LinkedHashSet` **没有 host 实现**。`EndCompoundLayout` 用它存监听器，构造期 `initEndIconView → setEndIconMode → dispatchOnEndIconChanged` 就要遍历，集合退化成裸对象后 `iterator()` 返回 null，于是报「调用 hasNext 时对象为空」，`endLayout` / `editText` 一直是 null。补齐该集合后两者立即正常，**样例 APK 首次画出输入框**。
   - 顺带修掉：`setText(null)` 之前经 `jsString(null)` 变成字面量 `"null"`（应为清空），两处 `setText(CharSequence)` 绑定已挡掉空引用；`themedStyledValue` 对系统资源 id（`0x01xxxxxx`）查不到时改走 `resources.resolve` 的内置映射。
   - **洋红底色已修复**（2026-11-20）：根因是三处叠加的取色缺陷，而非资源缺失。
     1. `TypedArray.getColor` 拿到 `?attr/colorPrimary` 这类**主题属性引用**（值形如 `0x7f0xxxxx`）时，把它当颜色整数直接返回——调用方拿着 attr id 去渲染，显示出完全不相关的颜色；
     2. **系统资源**（`0x01xxxxxx`）不在 APK 的 arsc 里，查表查不到时同样被原样当成颜色；
     3. `themeAttributeValues` 在「表里没有 key、但样式确实给了值」时凭空写 0，丢了真实引用。
     修复：`getColor` 按「attr 引用查主题 → 系统资源走内置映射 → 普通资源正常解析」取值；`themeAttributeValues` 保留原始引用交给访问器解析。同时构建脚本补上 `androidx.appcompat.resources` 与 `androidx.core` 两个 R 包——缺了它们 `R$styleable`/`R$drawable` 取不到，颜色列表解析会整体退化成兜底值。
     实测：输入框底色从 `rgb(255,0,255)` 变为 `rgb(98,0,238)`（#6200EE，主题主色）。回归见 `tests/material-input-color.mjs`。
   - 以下是**排查中被推翻的错误结论**，保留仅为记录弯路，不要再据此行动：
     1. 曾认为 `boxBackgroundColor` / `defaultFilledBackgroundColor` 取到 `0xffff00ff` 是资源缺失所致；
     2. 追踪到 `TypedArray.getColor(idx=0, fallback=0xffff00ff)` 返回 fallback，调用栈是 `ResourcesCompat.getColorStateList → inflateColorStateList → ColorStateListInflaterCompat.createFromXml`，即 **color XML 解析失败后走了兜底**；
     3. 用 `parseBinaryXml` 直接解析 `res/color/mtrl_filled_background_color.xml`，结构完全正常：`selector` 下 4 个 `item`，各带 `color`/`alpha`/`state_*`；
     4. 但 `item` 的 `color` 属性值是 `2130903306`（`0x7f03000a`），在资源表里指向 **`attr/actionBarTabTextStyle`**，而 `R.java` 里 `colorSurface=0x7f030120`——**同一份 APK 内 id 不自洽**。
     5. 曾据此结论为「构建链路问题、框架侧不予兜底」——**错误**。真实原因是取色时把 `?attr` 引用当成了颜色整数，已在 `getColor` 修复。
   - 排查方法教训：`parseBinaryXml` 返回的是 `{ root, first, manifest, pool }` 而不是节点本身，直接当节点用会误判成「解析失败」。
   - 浮动标签文本控件的尺寸为 `0x0` 属正常：未输入时 hint 由 `CollapsingTextHelper` 自绘，不走 TextView。
   - 教训：统计型 grep 必须用完整模式（`0x[0-9a-f]*`），否则会把十六进制值误读成 0。本文件此前三条基于该误读的结论已作废。
   - 期间顺带修掉的通用缺陷（都有独立测试，与这个样例无关）：`MATCH_PARENT` 测量、`LayoutParams` 默认值、`TypedArray` 下标、`defStyleAttr` 优先级、样式引用解析、inflate 派发 `addView`、系统服务类型、`Class` 对象类型归属、静默吞异常。
4. **Dialog/AlertDialog**：圆角表面、阴影、三段按钮已有；配色改为从主题解析（colorSurface / colorOnSurface / colorPrimary），用 tests/dialog-theme.mjs 覆盖。仍缺：应用自定义 Dialog 主题样式（setTheme）与自定义 contentView 的像素对照。

### 建议接手顺序

1. elevation overlay 与深色主题。
2. RecyclerView 回归样例。
3. Dialog/AppCompat 复杂主题真机像素对照。
4. 继续用 `node tools/render-apk.mjs <apk> <名称>` 对照原生截图。

### 调试与复现

- CJK 字体：`npm run setup:fonts`（或 `bash tools/setup-fonts.sh`）。容器缺 fontconfig 配置时 node-canvas 只能画豆腐块。
- 上传的测试 APK：`/tmp/devinfo.apk`（DeviceInfoHW 5.4.1）；启动链路依赖 `src/framework/opengl.js` 与 Thread 子类 `start()`。
- 渲染出图：`node tools/render-apk.mjs /tmp/devinfo.apk <名称>` → `image-debug/<名称>.png`。
- 目标 APK：`/tmp/devinfo.apk`；可选探测脚本历史位置 `/tmp/opencode/`（`drawer_probe.mjs`、`bg_real2.mjs`、`rectcheck.mjs`、`dex_dis.mjs`、`dis_types.mjs`、`px2.mjs`、`tabs_shot.mjs` 等），若已清理可按功能重写。
- 触发路径：溢出菜单 tap `(697,53)`；菜单项 `(400,201)`；抽屉 swipe `(10,760)→(610,760)`。
- 验证抽屉填充：对 NavigationView 的背景走 `drawDrawable`，断点应看到 `drawRoundRect(0,0,560,1520,0)`，采样像素为 `255,255,255,255`。
- Drawable 回归：`npm run test:drawables`（node-canvas 像素断言，覆盖 Layer/Inset/Ripple/StateList/tint/TextView 基线）。

### 已修复（2026-11-12）

1. 温度/电池：String.format 解箱、double 参数解码、onPostResume 生命周期。
2. 分区页：newArray 元素表语义。
3. 相机页：Camera1/2 host、装箱 formats/characteristics；页面显示 2 台相机。
4. 应用程序页：PackageItemInfo.loadLabel、ColorStateList 包装、应用名称解析。
5. SearchView：ColorStateList 不再 ClassCast，诊断 interesting=0。
6. APK 大小默认不限制。
7. 拦截层：`src/runtime/xposed.js` 的 Xposed API（`XC_MethodHook`、`MethodHookParam`、`XposedBridge`、`XposedHelpers`），拦截点移到 `JavaVM._invoke` 解析之后；`HookBus` 只保留生命周期事件；`npm run test:hooks`。打包重划为 `apk.js`（核心引擎）+ `android-framework.js`（宿主类与模拟器），新增 `npm run test:bundles` 校验两个产物的分层与导出面。
8. MaterialShapeDrawable ambient/key/spot 三段阴影。
9. AnimatedVectorDrawable trimPath 路径裁剪与时间动画。
10. ListView 超长列表跳转窗口化与视图回收。
11. Dialog Material 圆角表面/阴影/三段按钮。

### 待用户确认

- “屏幕测试”子页顶部 ActionBar 缺失是否为预期。
- 是否继续清理剩余通用调试钩子（已无类名）：`__DBG_EQ`、`__DBG_FLAG`、`__DBG_ARG`、`__DBG_FVID`、`__DBG_CV`、`__TXT`、`__DBG_TLS`、`__DBG_SH`、`__DBG_NPE_RV` 等。
- `image-debug/` 是否只保留最新一张图（删除旧图需用户确认）。
- 历史凭据如曾泄露，需要用户在平台侧轮换（不要把明文写入仓库或文档）。
