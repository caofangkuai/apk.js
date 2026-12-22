# apk.js

<p align="center">
  <img src="docs/public/android-eats-chrome.svg" width="120" alt="apk.js">
</p>

[English](./README.md) | **简体中文**

[文档站](https://caofangkuai.github.io/apk.js/) · [Playground](https://caofangkuai.github.io/apk.js/playground.html)

[![Deploy site](https://github.com/caofangkuai/apk.js/actions/workflows/deploy.yml/badge.svg)](https://github.com/caofangkuai/apk.js/actions/workflows/deploy.yml)
[![stars](https://img.shields.io/github/stars/caofangkuai/apk.js?style=social)](https://github.com/caofangkuai/apk.js/stargazers)
[![forks](https://img.shields.io/github/forks/caofangkuai/apk.js?style=social)](https://github.com/caofangkuai/apk.js/network/members)
[![visitors](https://visitor-badge.laobi.icu/badge?page_id=caofangkuai.apk.js)](https://github.com/caofangkuai/apk.js)
[![license](https://img.shields.io/github/license/caofangkuai/apk.js)](https://github.com/caofangkuai/apk.js/blob/main/LICENSE)

在浏览器里运行 Android APK 的纯 JavaScript 模拟器。apk.js 直接解析 APK 里的 `classes.dex`、`AndroidManifest.xml` 和 `resources.arsc`，用 DEX 字节码解释器执行应用逻辑，用多架构原生解释器执行 APK 里的 `.so`，再用一套 Canvas 版 Android Framework 把界面画出来。整个过程不依赖设备、模拟器或原生宿主。

> **一切开始，尽在 apk.js**

## 已测试应用

下表中的效果图由 `tools/capture-screenshots.mjs` 用真实 APK 渲染（node-canvas，720×1520，缩放到 360×760）。每个页面同时检查未捕获异常与未绑定的 Framework 方法。各应用的页面步骤定义在 `screenshots/apps.json`，运行脚本会自动重新生成图片与下面的表格。

已入库的图片同时充当视觉基线：`npm run shots:check` 会重抓每个页面并与 `screenshots/apps/` 里的图逐像素对比（容差 1%，差分图写到 `image-debug/diff/`），框架改动导致界面变化时会被拦下，而不需要刷新基线。按墙上时间渲染的页面（如时钟）在 `apps.json` 里设置了 `freezeTime`，保证截图可复现。

<!-- tested-apps:start -->
| 应用 | 截图 1 | 截图 2 | 截图 3 | 截图 4 | 截图 5 | 截图 6 | 截图 7 | 截图 8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **hello-dex**<br>`samples/hello-dex.apk` | <img src="screenshots/apps/hello-dex/main.png" width="160" alt="hello-dex 主界面"><br>主界面 | <img src="screenshots/apps/hello-dex/input-echo.png" width="160" alt="hello-dex 输入回显"><br>输入回显 | <img src="screenshots/apps/hello-dex/second-activity.png" width="160" alt="hello-dex 第二个 Activity"><br>第二个 Activity |  |  |  |  |  |
| **Device Info HW** 5.4.1<br>`apks/devinfo.apk` | <img src="screenshots/apps/device-info-hw/general.png" width="160" alt="Device Info HW 常规"><br>常规 | <img src="screenshots/apps/device-info-hw/chipset.png" width="160" alt="Device Info HW 芯片"><br>芯片 | <img src="screenshots/apps/device-info-hw/battery.png" width="160" alt="Device Info HW 电池"><br>电池 | <img src="screenshots/apps/device-info-hw/memory.png" width="160" alt="Device Info HW 内存"><br>内存 | <img src="screenshots/apps/device-info-hw/network.png" width="160" alt="Device Info HW 网络"><br>网络 | <img src="screenshots/apps/device-info-hw/drawer.png" width="160" alt="Device Info HW 左侧抽屉"><br>左侧抽屉 | <img src="screenshots/apps/device-info-hw/settings.png" width="160" alt="Device Info HW 设置"><br>设置 | <img src="screenshots/apps/device-info-hw/about.png" width="160" alt="Device Info HW 关于"><br>关于 |
| **Fossify Notes** 1.7.0<br>`apks/fossify-notes.apk` | <img src="screenshots/apps/fossify-notes/new-note.png" width="160" alt="Fossify Notes 新建笔记"><br>新建笔记 | <img src="screenshots/apps/fossify-notes/editor.png" width="160" alt="Fossify Notes 笔记编辑器"><br>笔记编辑器 | <img src="screenshots/apps/fossify-notes/search.png" width="160" alt="Fossify Notes 搜索"><br>搜索 |  |  |  |  |  |
| **Fossify Calculator** 1.4.0<br>`apks/fossify-calculator.apk` | <img src="screenshots/apps/fossify-calculator/calculator.png" width="160" alt="Fossify Calculator 计算器"><br>计算器 | <img src="screenshots/apps/fossify-calculator/sum.png" width="160" alt="Fossify Calculator 7 + 8 ="><br>7 + 8 = | <img src="screenshots/apps/fossify-calculator/unit-converter.png" width="160" alt="Fossify Calculator 单位换算"><br>单位换算 | <img src="screenshots/apps/fossify-calculator/temperature.png" width="160" alt="Fossify Calculator 温度换算"><br>温度换算 | <img src="screenshots/apps/fossify-calculator/history.png" width="160" alt="Fossify Calculator 历史记录"><br>历史记录 |  |  |  |
| **Fossify Clock** 1.6.0<br>`apks/fossify-clock.apk` | <img src="screenshots/apps/fossify-clock/clock.png" width="160" alt="Fossify Clock 时钟页"><br>时钟页 | <img src="screenshots/apps/fossify-clock/alarm.png" width="160" alt="Fossify Clock 闹钟页"><br>闹钟页 | <img src="screenshots/apps/fossify-clock/stopwatch.png" width="160" alt="Fossify Clock 秒表页"><br>秒表页 | <img src="screenshots/apps/fossify-clock/timer.png" width="160" alt="Fossify Clock 定时器页"><br>定时器页 |  |  |  |  |
| **360 跑分王**<br>`apks/ranfen.apk` | <img src="screenshots/apps/360-benchmark/home.png" width="160" alt="360 跑分王 首页"><br>首页 | <img src="screenshots/apps/360-benchmark/2d.png" width="160" alt="360 跑分王 2D 运行时"><br>2D 运行时 | <img src="screenshots/apps/360-benchmark/3d.png" width="160" alt="360 跑分王 3D 运行时"><br>3D 运行时 |  |  |  |  |  |
<!-- tested-apps:end -->

## 特性

- **纯前端。** 解压、解析、执行、渲染都在浏览器内完成，没有后端服务。
- **DEX 解释器。** 覆盖 Dalvik 指令集的主要部分，支持异常处理、`switch`、数组、字段和方法调用。
- **资源解析。** 读取二进制 `AndroidManifest.xml`（AXML）和 `resources.arsc` 资源表。
- **Framework 子集。** `Activity` 生命周期、`View` 树的测量与布局、`LinearLayout` / `FrameLayout` / `RelativeLayout` / `ScrollView`、`TextView` / `Button` / `EditText` / `ImageView` / `ProgressBar` / `ListView` / `Spinner` / `CheckBox` / `RadioGroup` / `SeekBar` / `Dialog`、`ActionBar` / `Toolbar`、`Toast`、`Context` / `Intent` / `Bundle` 等。
- **可绘制资源与主题。** 绘制 `shape` / `vector` / `ripple` / `selector`，解包 `RippleDrawable` 内容，处理 `GradientDrawable`、`backgroundTint`、`@android:color/*` 解析，以及 `Context.setTheme` 的主题继承链。
- **软键盘输入。** 点击 `EditText` 会聚焦并弹出系统键盘（通过隐藏输入框桥接），支持 `InputMethodManager`、光标闪烁，以及 `getSelectionStart` / `setSelection`。
- **系统与反射。** `android.os.Build` / `VERSION`、`Class.forName` / `getMethod` / `Method.invoke`（含基本类型参数拆箱），以及带 `Intent` 参数的 `startActivity` 多 Activity 跳转。
- **可运行示例。** 仓库自带 `samples/hello-dex.apk`，打开页面即可运行，涵盖计数、输入回显、动态添加视图、进度条、形状背景按钮、Build 信息、反射调用，以及跳到第二个 Activity。

## 快速开始

```bash
# 安装依赖
npm install

# 打包到 dist/
npm run build

# 启动本地静态服务器
npm run serve
```

浏览器打开 <http://localhost:8080>，点击「选择 APK」或把 APK 拖进页面。

`dist/` 不纳入版本库：CI 会在每次推送到 `main` 时运行 `npm run build`，并把产物连同 `playground.html`、`vendor/`、`samples/` 部署到 `gh-pages` 分支。本地运行 `npm run build` 也能生成同样的产物。

## 产物说明

`npm run build` 由 webpack 生成两个 ES Module：

| 产物 | 内容 |
| --- | --- |
| `dist/apk.min.js` | 核心引擎：DEX 解析器、AXML/ARSC 解析器、APK 文件装载、VM 与解释器、Xposed 拦截层。不含 Android 宿主类，不含任何页面或 DOM 逻辑。 |
| `dist/android-framework.min.js` | Java/Android 宿主类模拟，以及 `ApkSimulator` / `EmulatorEngine`。依赖上面的核心引擎。 |

`dist/android-framework.min.js` 会 `import` 同目录的 `apk.min.js`，所以页面引用模拟器包即可，核心引擎由浏览器自动加载。只做 APK 解析（DEX、清单、资源）时，可以单独引用 `dist/apk.min.js`。JSZip 以全局变量形式由 `vendor/jszip.min.js` 提供。

## 在页面中使用

`android-framework.min.js` 对外暴露 `createSimulator` 和 `ApkSimulator`，由调用方指定设备信息和渲染目标：

```html
<script src="vendor/jszip.min.js"></script>
<script type="module">
  import { createSimulator } from './dist/android-framework.min.js';

  const sim = createSimulator({
    // 渲染目标：CSS 选择器、DOM 元素，或已有的 canvas
    element: '#phone-screen',
    // 设备信息
    device: {
      width: 360,
      height: 640,
      dpr: window.devicePixelRatio || 1,
      style: 'default',
      maxApkSize: Infinity,
    },
    onLog: (entry) => console.log(`[${entry.level}] ${entry.tag}: ${entry.message}`),
    onFinished: () => console.log('Activity 已结束'),
    onError: (error) => console.error(error),
  });

  // 从 File 对象加载，例如 <input type="file">
  await sim.loadFromFile(file);

  // 也支持 URL、ArrayBuffer 或已解压的 JSZip 实例
  // await sim.loadFromUrl('samples/hello-dex.apk');
  // await sim.loadFromArrayBuffer(buffer);
  // await sim.loadFromZip(zip);

  sim.setDevice({ width: 280, height: 480 }); // 运行中调整尺寸
  sim.destroy();                              // 停止并从目标元素移除 canvas
</script>
```

| 选项 | 说明 |
| --- | --- |
| `element` | 渲染目标。接受 CSS 选择器字符串或 DOM 元素，自动在其中创建 canvas。 |
| `canvas` | 直接使用已有的 `<canvas>`，优先于 `element`。 |
| `device.width` / `device.height` | 逻辑分辨率，默认 360×640。 |
| `device.dpr` | 设备像素比，默认取 `window.devicePixelRatio` 且上限为 2。canvas 物理尺寸为逻辑尺寸乘 dpr。 |
| `device.style` | 主题风格，默认 `default`。 |
| `device.maxApkSize` | APK 大小上限，默认不限制。 |
| `onLog` / `onFinished` / `onError` | 日志、结束、错误回调。 |

| 方法 | 说明 |
| --- | --- |
| `loadFromFile(file)` | 从浏览器 `File` 对象加载。 |
| `loadFromUrl(url, options)` | 用 `fetch` 下载后加载。 |
| `loadFromArrayBuffer(buffer)` | 从二进制内容加载。 |
| `loadFromZip(zip)` | 从 JSZip 实例加载。 |
| `setDevice(device)` | 更新设备信息并立即应用新尺寸。 |
| `capture(type, quality)` | 导出当前画面为 dataURL（默认 PNG）。 |
| `stop()` / `destroy()` | 停止运行 / 停止并清理 canvas。 |
| `vm` | 当前 `JavaVM` 实例（只读）。 |

`sim.on(event, handler)` 返回取消函数，另有 `sim.once`、`sim.off` 和原始 `sim.hooks`（`HookBus`）。

```js
import { createSimulator } from './dist/android-framework.min.js';
const sim = createSimulator({ element: '#screen' });

const off = sim.on('log', (entry) => console.log(entry.level, entry.message));
sim.on('activity:finish', () => console.log('done'));
off();
```

事件：

| 事件 | payload |
| --- | --- |
| `load:before` / `load:after` | `{ simulator, zip, apk?, result? }` |
| `start:before` / `start:after` | `{ engine, apk, vm? }` |
| `log` | `{ level, tag, message, time }` |
| `activity:finish` | `{ engine, vm, activity }` |

## 拦截方法

方法拦截使用 Xposed 风格 API。拦截挂在「方法解析完成之后、执行之前」，所以 DEX 方法、宿主（`android.*` / `java.*`）方法以及构造方法都能拦。

```js
import { createSimulator } from './dist/android-framework.min.js';

const sim = createSimulator({ element: '#screen' });

// VM 还没创建时就能注册，启动时自动生效
const { bridge, helpers } = sim.xposed;

bridge.hookAllMethods('android.widget.TextView', 'setText', {
  beforeHookedMethod(param) {
    param.args[0] = '被改写了';
  },
});

helpers.findAndHookMethod('java.lang.String', null, 'trim', {
  afterHookedMethod(param) {
    param.setResult(param.getResult() + '!');
  },
});

await sim.loadFromFile(file);
```

| API | 说明 |
| --- | --- |
| `XposedBridge.hookAllMethods(className, methodName, callback)` | 拦截该类声明的同名全部重载，返回一组 `Unhook`。 |
| `XposedBridge.hookAllConstructors(className, callback)` | 拦截 `<init>` 重载。 |
| `XposedBridge.hookMethod(methodInfo, callback)` | 拦截 `XposedHelpers.findMethodExact` 返回的方法对象。 |
| `XposedHelpers.findAndHookMethod(className, classLoader, methodName, ...参数类型, callback)` | 精确拦截单个重载；`classLoader` 仅为对齐 Xposed 签名，可传 `null`。 |
| `XposedHelpers.findClass(className)` | 类信息（`getName`、`getDescriptor`）。 |
| `XposedHelpers.getObjectField` / `setObjectField` 及 `Int`/`Long`/`Boolean`/`Float`/`Double` 变体 | 直接读写字段。 |
| `XposedHelpers.callMethod` / `callStaticMethod` / `newInstance` | 从 JS 调用方法和构造。 |
| `unhook()` | 已注册的句柄调用它可摘除拦截。 |

`beforeHookedMethod` / `afterHookedMethod` 收到 `MethodHookParam`：`method`、`thisObject`、`args`，以及 `setResult(value)` / `getResult()` / `setThrowable(error)` / `getThrowable()`。在 before 阶段调用 `setResult` 会完全跳过原方法。

回调可以传 `XC_MethodHook` 实例、它的子类，或 `{ beforeHookedMethod, afterHookedMethod }` 对象；`XC_MethodHook` 也由包里导出。

开发时用 `npm run build:dev` 生成带 source map 的未压缩版本。

## 目录结构

```
.
├── playground.html           # Playground / 演示页面
├── webpack.config.js         # 打包配置
├── dist/                     # 打包产物（`npm run build` 生成，不入库，由 CI 部署）
│   ├── apk.min.js
│   └── android-framework.min.js
├── samples/
│   ├── hello-dex.apk         # 可运行示例 APK
│   └── apk-src/              # 示例 APK 源码
├── src/
│   ├── entries/apk.js        # 核心引擎打包入口（webpack 基础 chunk）
│   ├── entries/android-framework.js  # 模拟器打包入口：宿主类 + ApkSimulator
│   ├── core/apk-file.js      # APK 文件装载（不依赖框架）
│   ├── core/binary.js        # 二进制读取工具
│   ├── dex/                  # DEX 解析与指令定义
│   ├── res/                  # AXML / ARSC 解析
│   ├── runtime/              # VM、解释器、类注册表、值模型、拦截层
│   └── framework/            # Canvas 版 Android Framework 子集
├── tests/                    # 回归测试
│   └── debug/                # 开发期调试脚本，留作参考
├── image-debug/              # 本地 node-canvas 出图（生成物，不提交）
├── tools/                    # 示例 APK 构建脚本与渲染工具
├── docs/                     # VitePress 文档站
└── vendor/jszip.min.js       # JSZip（全局提供）
```

### `src` 各模块职责

| 目录 | 职责 |
| --- | --- |
| `core/` | 字节序安全的二进制读取，以及不依赖框架的 APK 装载器（`apk-file.js`）。 |
| `dex/` | DEX 头、字符串池、类型、方法、字段、类定义与字节码解析。 |
| `res/` | `AndroidManifest.xml` 和 `resources.arsc` 的二进制格式解析。 |
| `runtime/` | `JavaVM`、`DexInterpreter`、`ClassRegistry`、`JavaObject` / `JavaArray` 值模型、`HookBus` 与 Xposed 拦截层。 |
| `framework/` | `Engine` 编排、`View` 体系、布局、控件、资源、窗口、`Context` / `Intent`，以及 Java 核心类的 native 实现。 |

## 把真实 APK 渲染成图片

`tools/render-apk.mjs` 用 node-canvas 跑一遍 APK，把 PNG 写进 `image-debug/`：

```bash
npm run render -- /path/to/app.apk my-app
# 输出 image-debug/my-app.png
```

改 `RENDER_WIDTH`、`RENDER_HEIGHT` 或 `RENDER_DENSITY` 可以调整输出尺寸。

原生 2D/3D 场景由软件 GLES 光栅器（`src/native/gles.js`）出图。`tools/render-gles.mjs` 会加载 APK 里的 `.so`，按顺序调用导出函数，并把帧缓冲写到 `image-debug/`：

```bash
npm run render:gles -- apks/ranfen.apk lib/armeabi-v7a/libScore.so --out=ranfen-stars \
  --call=G3dInit --call=_Z9StarsIniti:1 --call=G3dResize:720,1520 \
  --call=_Z11StarsRenderi:1 --call=_Z11DrawGLScenev
```

`tools/hook-apk.mjs` 在此基础上先装一个 hook 模块再渲染，是确认 hook 真的改变界面最快的办法：

```bash
npm run hook:apk -- samples/hello-dex.apk samples/hooks/rename-title.mjs demo-hooked
```

## 支持范围与限制

- **Framework 覆盖有限。** Canvas 版 Framework 实现了常用 API 子集，少见的类/方法会回退到默认值。
- **原生库走解释执行。** `lib/` 下的 `.so` 由多架构 JavaScript 解释器（`armeabi-v7a`、`arm64-v8a`、`x86`、`x86_64`）执行，原生指令覆盖仍在扩充，速度也远慢于真机。
- APK 大小默认不限制。
- Framework 只覆盖 Android 的一小部分，还在持续扩充。未实现的类或方法会以日志形式报错。
- `startActivity` 只能解析应用内部的 Activity，启动其他应用会抛 `ActivityNotFoundException`。
- 演示页面按 360×640 渲染。

## 测试

```bash
# 完整回归：加载示例 APK 并模拟点击
npm test

# 校验 APK 解析结果
npm run check

# 全部回归（含下面这些 Framework 专项）
npm run test:all
```

Framework 的每项行为都有一个可单独运行的专项回归：

| 命令 | 覆盖内容 |
| --- | --- |
| `npm run test:recyclerview` | 嵌套滚动契约与走真实触摸分发的滚动 |
| `npm run test:appbar` | 子项平移计入容器滚动量 |
| `npm run test:elevation-overlay` | 暗色主题下的 Material elevation overlay |
| `npm run test:dialog-theme` | Dialog 配色从主题解析 |
| `npm run test:progress-animation` | ProgressBar 的 VisualProgress 插值 |
| `npm run test:list-choices` | `CHOICE_MODE` 选中集合 |
| `npm run test:layout-flag` | `requestLayout` / `isLayoutRequested` 语义 |
| `npm run test:list-callbacks` | 滚动与选中监听器派发 |

`npm test` 会解析 `samples/hello-dex.apk`、构建 View 树，然后依次模拟：点击计数按钮、聚焦编辑框并用键盘输入回显、动态添加视图、推进进度条、点击形状背景按钮、读取 `Build` 信息、跑一次反射调用、`startActivity` 跳到第二个 Activity 并校验传参，最后检查各项事件回调是否生效。

`tests/debug/` 里的脚本是开发期留下的探索性探针，不属于回归测试。


## 构建示例 APK

`tools/build-sample-apk.sh` 演示怎么把 `samples/apk-src` 编译打包成可运行的 APK，需要本机安装 Android SDK 和 build-tools。

## 已知问题

- 部分大型第三方应用在生命周期 `onStart` 阶段仍会失败，原因是 Framework 覆盖不全。
- 调试开关（`DBG_INV`、`DBG_CAST`、`CAS_DBG`、`FV_DBG`）在打包时会被编译期替换成 `false`。
- elevation overlay 目前只覆盖内置暗色主题；应用自定义的 overlay 颜色尚未支持。
- `AppBarLayout` collapse 与 `TextInputLayout` 浮动标签完全由 APK 的 DEX 驱动。参考 APK 里没有可滚动区域、也没有 `TextInputLayout`，这两条路径**仍缺像素级回归**。
- `tests/debug/` 下约有 400 个开发期临时脚本，留作参考，后续会逐步清理。

## 文档站

VitePress 站点在 `docs/`：

```bash
npm run docs:dev      # 本地开发服务器
npm run docs:build    # 静态构建
npm run docs:preview  # 预览构建产物
```

## 许可

[MIT](./LICENSE)
