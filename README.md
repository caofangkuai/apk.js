# apk.js

<p align="center">
  <img src="docs/public/android-eats-chrome.svg" width="120" alt="apk.js">
</p>

**English** | [简体中文](./README.zh-CN.md)

[Docs](https://caofangkuai.github.io/apk.js/) · [Playground](https://caofangkuai.github.io/apk.js/playground.html)

[![Deploy site](https://github.com/caofangkuai/apk.js/actions/workflows/deploy.yml/badge.svg)](https://github.com/caofangkuai/apk.js/actions/workflows/deploy.yml)
[![stars](https://img.shields.io/github/stars/caofangkuai/apk.js?style=social)](https://github.com/caofangkuai/apk.js/stargazers)
[![forks](https://img.shields.io/github/forks/caofangkuai/apk.js?style=social)](https://github.com/caofangkuai/apk.js/network/members)
[![visitors](https://visitor-badge.laobi.icu/badge?page_id=caofangkuai.apk.js)](https://github.com/caofangkuai/apk.js)
[![license](https://img.shields.io/github/license/caofangkuai/apk.js)](https://github.com/caofangkuai/apk.js/blob/main/LICENSE)

Run Android APKs in the browser with plain JavaScript. apk.js parses `classes.dex`, `AndroidManifest.xml` and `resources.arsc` straight from the APK, executes the application logic with a DEX bytecode interpreter, runs bundled `.so` libraries in a multi-architecture native interpreter, and paints the UI through a Canvas-based subset of the Android Framework. No device, no emulator, no native host.

> **一切开始，尽在 apk.js** — Everything starts with apk.js.

## Tested apps

These screenshots are rendered from real APKs through the framework with `tools/capture-screenshots.mjs` (node-canvas, 720×1520, scaled to 360×760). Each page is also checked for uncaught exceptions and unbound framework methods. The page steps live in `screenshots/apps.json`; running the script regenerates both the PNGs and the table below.

The committed PNGs double as visual baselines: `npm run shots:check` re-renders every page and compares it pixel by pixel with the images in `screenshots/apps/` (1% tolerance, diff images in `image-debug/diff/`), so a framework change that alters the UI is caught without refreshing the baseline. Pages that render the wall clock (e.g. the clock app) set a `freezeTime` in `apps.json` so the capture is reproducible.

<!-- tested-apps:start -->
| App | Screenshot 1 | Screenshot 2 | Screenshot 3 | Screenshot 4 | Screenshot 5 | Screenshot 6 | Screenshot 7 | Screenshot 8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **hello-dex**<br>`samples/hello-dex.apk` | <img src="screenshots/apps/hello-dex/main.png" width="160" alt="hello-dex Main screen"><br>Main screen | <img src="screenshots/apps/hello-dex/input-echo.png" width="160" alt="hello-dex Input echo"><br>Input echo | <img src="screenshots/apps/hello-dex/second-activity.png" width="160" alt="hello-dex Second Activity"><br>Second Activity |  |  |  |  |  |
| **Device Info HW** 5.4.1<br>`apks/devinfo.apk` | <img src="screenshots/apps/device-info-hw/general.png" width="160" alt="Device Info HW General"><br>General | <img src="screenshots/apps/device-info-hw/chipset.png" width="160" alt="Device Info HW CPU / GPU"><br>CPU / GPU | <img src="screenshots/apps/device-info-hw/battery.png" width="160" alt="Device Info HW Battery"><br>Battery | <img src="screenshots/apps/device-info-hw/memory.png" width="160" alt="Device Info HW Memory"><br>Memory | <img src="screenshots/apps/device-info-hw/network.png" width="160" alt="Device Info HW Network"><br>Network | <img src="screenshots/apps/device-info-hw/drawer.png" width="160" alt="Device Info HW Navigation drawer"><br>Navigation drawer | <img src="screenshots/apps/device-info-hw/settings.png" width="160" alt="Device Info HW Settings"><br>Settings | <img src="screenshots/apps/device-info-hw/about.png" width="160" alt="Device Info HW About"><br>About |
| **Fossify Notes** 1.7.0<br>`apks/fossify-notes.apk` | <img src="screenshots/apps/fossify-notes/new-note.png" width="160" alt="Fossify Notes New note dialog"><br>New note dialog | <img src="screenshots/apps/fossify-notes/editor.png" width="160" alt="Fossify Notes Note editor"><br>Note editor | <img src="screenshots/apps/fossify-notes/search.png" width="160" alt="Fossify Notes Search"><br>Search |  |  |  |  |  |
| **Fossify Calculator** 1.4.0<br>`apks/fossify-calculator.apk` | <img src="screenshots/apps/fossify-calculator/calculator.png" width="160" alt="Fossify Calculator Calculator"><br>Calculator | <img src="screenshots/apps/fossify-calculator/sum.png" width="160" alt="Fossify Calculator 7 + 8 ="><br>7 + 8 = | <img src="screenshots/apps/fossify-calculator/unit-converter.png" width="160" alt="Fossify Calculator Unit converter"><br>Unit converter | <img src="screenshots/apps/fossify-calculator/temperature.png" width="160" alt="Fossify Calculator Temperature conversion"><br>Temperature conversion | <img src="screenshots/apps/fossify-calculator/history.png" width="160" alt="Fossify Calculator History"><br>History |  |  |  |
| **Fossify Clock** 1.6.0<br>`apks/fossify-clock.apk` | <img src="screenshots/apps/fossify-clock/clock.png" width="160" alt="Fossify Clock Clock tab"><br>Clock tab | <img src="screenshots/apps/fossify-clock/alarm.png" width="160" alt="Fossify Clock Alarm tab"><br>Alarm tab | <img src="screenshots/apps/fossify-clock/stopwatch.png" width="160" alt="Fossify Clock Stopwatch tab"><br>Stopwatch tab | <img src="screenshots/apps/fossify-clock/timer.png" width="160" alt="Fossify Clock Timer tab"><br>Timer tab |  |  |  |  |
| **360 跑分王**<br>`apks/ranfen.apk` | <img src="screenshots/apps/360-benchmark/home.png" width="160" alt="360 跑分王 Home"><br>Home | <img src="screenshots/apps/360-benchmark/2d.png" width="160" alt="360 跑分王 2D runtime"><br>2D runtime | <img src="screenshots/apps/360-benchmark/3d.png" width="160" alt="360 跑分王 3D runtime"><br>3D runtime |  |  |  |  |  |
<!-- tested-apps:end -->

## Features

- **Pure frontend.** Unpacking, parsing, execution and rendering all happen inside the browser. There is no backend.
- **DEX interpreter.** Covers the bulk of the Dalvik instruction set, with exception handling, `switch`, arrays, fields and method dispatch.
- **Resource parsing.** Binary `AndroidManifest.xml` (AXML) and the `resources.arsc` resource table.
- **Framework subset.** `Activity` lifecycle, `View` tree with measure and layout, `LinearLayout` / `FrameLayout` / `RelativeLayout` / `ScrollView`, `TextView` / `Button` / `EditText` / `ImageView` / `ProgressBar` / `ListView` / `Spinner` / `CheckBox` / `RadioGroup` / `SeekBar` / `Dialog`, `ActionBar` / `Toolbar`, `Toast`, `Context` / `Intent` / `Bundle`, and more.
- **Drawables and themes.** `shape` / `vector` / `ripple` / `selector` rendering, `RippleDrawable` content unwrapping, `GradientDrawable`, `backgroundTint`, `@android:color/*` resolution, and `Context.setTheme` inheritance.
- **Soft keyboard input.** Tapping an `EditText` focuses it and raises the system keyboard through a hidden-input bridge. Supports `InputMethodManager`, a blinking caret, and `getSelectionStart` / `setSelection`.
- **System and reflection.** `android.os.Build` / `VERSION`, `Class.forName` / `getMethod` / `Method.invoke` (including primitive argument unboxing), and multi-`Activity` navigation through `startActivity` with `Intent` extras.
- **Runnable sample.** The repository ships `samples/hello-dex.apk`. Open the page and it runs: counters, input echo, dynamic view insertion, progress bars, shape-backed buttons, `Build` info, reflection calls, and a jump to a second `Activity`.

## Quick start

```bash
# Install dependencies
npm install

# Bundle into dist/
npm run build

# Serve the static site
npm run serve
```

Open <http://localhost:8080>, then click **Choose APK** or drop an APK onto the page.

`dist/` is git-ignored. CI runs `npm run build` on every push to `main` and deploys the bundles (with `playground.html`, `vendor/` and `samples/`) to the `gh-pages` branch, so you can also use the deployed site or run `npm run build` locally.

## Build output

`npm run build` runs webpack and produces two ES modules:

| Artifact | Contents |
| --- | --- |
| `dist/apk.min.js` | Core engine: DEX parser, AXML/ARSC parsers, APK file loader, VM and interpreter, Xposed hook runtime. No Android host classes, no DOM. |
| `dist/android-framework.min.js` | Java/Android host classes plus `ApkSimulator` / `EmulatorEngine`. Imports the core engine above. |

`dist/android-framework.min.js` imports `./apk.min.js`, so load the simulator bundle and the browser pulls in the engine. If you only parse APKs (DEX, manifest, resources) you can import `dist/apk.min.js` on its own. JSZip is provided as a global from `vendor/jszip.min.js`.

## Using it on a page

`android-framework.min.js` exports `createSimulator` and `ApkSimulator`. The caller supplies the device info and the render target:

```html
<script src="vendor/jszip.min.js"></script>
<script type="module">
  import { createSimulator } from './dist/android-framework.min.js';

  const sim = createSimulator({
    // Render target: a CSS selector, a DOM element, or an existing canvas
    element: '#phone-screen',
    // Device info
    device: {
      width: 360,
      height: 640,
      dpr: window.devicePixelRatio || 1,
      style: 'default',
      maxApkSize: Infinity,
    },
    onLog: (entry) => console.log(`[${entry.level}] ${entry.tag}: ${entry.message}`),
    onFinished: () => console.log('Activity finished'),
    onError: (error) => console.error(error),
  });

  // Load from a File object (for example from <input type="file">)
  await sim.loadFromFile(file);

  // URL, ArrayBuffer and an unpacked JSZip instance also work
  // await sim.loadFromUrl('samples/hello-dex.apk');
  // await sim.loadFromArrayBuffer(buffer);
  // await sim.loadFromZip(zip);

  sim.setDevice({ width: 280, height: 480 }); // Resize while running
  sim.destroy();                              // Stop and remove the canvas
</script>
```

| Option | Description |
| --- | --- |
| `element` | Render target. Accepts a CSS selector string or a DOM element; a canvas is created inside it. |
| `canvas` | Use an existing `<canvas>`. Takes precedence over `element`. |
| `device.width` / `device.height` | Logical resolution. Defaults to 360×640. |
| `device.dpr` | Device pixel ratio. Defaults to `window.devicePixelRatio` capped at 2. The canvas backing size is logical size × dpr. |
| `device.style` | Theme style. Defaults to `default`. |
| `device.maxApkSize` | APK size limit. Defaults to unlimited. |
| `onLog` / `onFinished` / `onError` | Log, finish and error callbacks. |

| Method | Description |
| --- | --- |
| `loadFromFile(file)` | Load from a browser `File`. |
| `loadFromUrl(url, options)` | Download with `fetch`, then load. |
| `loadFromArrayBuffer(buffer)` | Load from binary contents. |
| `loadFromZip(zip)` | Load from a JSZip instance. |
| `setDevice(device)` | Update device info and apply the new size immediately. |
| `capture(type, quality)` | Export the current frame as a dataURL (PNG by default). |
| `stop()` / `destroy()` | Stop running / stop and clean up the canvas. |
| `vm` | The current `JavaVM` instance (read-only). |

`sim.on(event, handler)` returns a disposer; `sim.once` and `sim.off` are also available. `sim.hooks` exposes the raw `HookBus`.

```js
import { createSimulator } from './dist/android-framework.min.js';
const sim = createSimulator({ element: '#screen' });

const off = sim.on('log', (entry) => console.log(entry.level, entry.message));
sim.on('activity:finish', () => console.log('done'));
off();
```

Events:

| Event | Payload |
| --- | --- |
| `load:before` / `load:after` | `{ simulator, zip, apk?, result? }` |
| `start:before` / `start:after` | `{ engine, apk, vm? }` |
| `log` | `{ level, tag, message, time }` |
| `activity:finish` | `{ engine, vm, activity }` |

## Hooking methods

Method interception uses the Xposed API. Hooks are matched on the resolved method, so DEX methods, host (`android.*` / `java.*`) methods and constructors all work.

```js
import { createSimulator } from './dist/android-framework.min.js';

const sim = createSimulator({ element: '#screen' });

// Hooks can be registered before the VM exists; they are applied on start.
const { bridge, helpers } = sim.xposed;

bridge.hookAllMethods('android.widget.TextView', 'setText', {
  beforeHookedMethod(param) {
    param.args[0] = 'rewritten';
  },
});

helpers.findAndHookMethod('java.lang.String', null, 'trim', {
  afterHookedMethod(param) {
    param.setResult(param.getResult() + '!');
  },
});

await sim.loadFromFile(file);
```

| API | Description |
| --- | --- |
| `XposedBridge.hookAllMethods(className, methodName, callback)` | Hook every overload declared on that class. Returns a set of `Unhook` handles. |
| `XposedBridge.hookAllConstructors(className, callback)` | Hook `<init>` overloads. |
| `XposedBridge.hookMethod(methodInfo, callback)` | Hook a method object returned by `XposedHelpers.findMethodExact`. |
| `XposedHelpers.findAndHookMethod(className, classLoader, methodName, ...paramTypes, callback)` | Hook one exact overload; `classLoader` is accepted for API parity and may be `null`. |
| `XposedHelpers.findClass(className)` | Class info (`getName`, `getDescriptor`). |
| `XposedHelpers.getObjectField` / `setObjectField` and the `Int`/`Long`/`Boolean`/`Float`/`Double` variants | Read and write fields directly. |
| `XposedHelpers.callMethod` / `callStaticMethod` / `newInstance` | Invoke methods and constructors from JS. |
| `unhook()` | Registered handles expose it to remove the hook. |

`beforeHookedMethod` / `afterHookedMethod` receive a `MethodHookParam` with `method`, `thisObject`, `args`, and `setResult(value)` / `getResult()` / `setThrowable(error)` / `getThrowable()`. Calling `setResult` in the "before" phase skips the original method entirely.

The callback may be an `XC_MethodHook` instance, a subclass of it, or a plain `{ beforeHookedMethod, afterHookedMethod }` object. `XC_MethodHook` is exported by the bundle if you prefer subclassing.

During development, `npm run build:dev` produces an unminified bundle with source maps.

## Project layout

```
.
├── playground.html           # Playground / demo page
├── webpack.config.js         # Build configuration
├── dist/                     # Build output (generated by `npm run build`, git-ignored, deployed by CI)
│   ├── apk.min.js
│   └── android-framework.min.js
├── samples/
│   ├── hello-dex.apk         # Runnable sample APK
│   └── apk-src/              # Sample APK source
├── src/
│   ├── entries/apk.js        # Core engine bundle entry (webpack base chunk)
│   ├── entries/android-framework.js  # Simulator bundle entry: host classes + ApkSimulator
│   ├── core/apk-file.js      # APK file loader (framework-free)
│   ├── core/binary.js        # Binary reading helpers
│   ├── dex/                  # DEX parsing and instruction definitions
│   ├── res/                  # AXML / ARSC parsing
│   ├── runtime/              # VM, interpreter, class registry, value model, hooks
│   └── framework/            # Canvas Android Framework subset
├── tests/                    # Regression tests
│   └── debug/                # Ad-hoc debugging scripts kept for reference
├── image-debug/              # Local node-canvas renders (generated, not committed)
├── tools/                    # Sample APK build script and render helper
├── docs/                     # VitePress documentation site
└── vendor/jszip.min.js       # JSZip (provided globally)
```

### What each `src` module does

| Directory | Responsibility |
| --- | --- |
| `core/` | Endian-safe binary reading, plus the framework-free APK loader (`apk-file.js`). |
| `dex/` | DEX header, string pool, types, methods, fields, class definitions and bytecode. |
| `res/` | Binary parsing of `AndroidManifest.xml` and `resources.arsc`. |
| `runtime/` | `JavaVM`, `DexInterpreter`, `ClassRegistry`, the `JavaObject` / `JavaArray` value model, `HookBus` and the Xposed hook runtime. |
| `framework/` | `Engine` orchestration, `View` hierarchy, layout, widgets, resources, windows, `Context` / `Intent`, and native implementations of Java core classes. |

## Rendering a real APK to an image

`tools/render-apk.mjs` runs an APK through node-canvas and writes a PNG to `image-debug/`:

```bash
npm run render -- /path/to/app.apk my-app
# writes image-debug/my-app.png
```

Set `RENDER_WIDTH`, `RENDER_HEIGHT` or `RENDER_DENSITY` to change the output size.

Native 2D/3D scenes render through the software GLES rasterizer (`src/native/gles.js`). `tools/render-gles.mjs` loads a `.so` from the APK, calls its exported functions in order, and writes the framebuffer to `image-debug/`:

```bash
npm run render:gles -- apks/ranfen.apk lib/armeabi-v7a/libScore.so --out=ranfen-stars \
  --call=G3dInit --call=_Z9StarsIniti:1 --call=G3dResize:720,1520 \
  --call=_Z11StarsRenderi:1 --call=_Z11DrawGLScenev
```

`tools/hook-apk.mjs` does the same with a hook module installed first, which is the quickest way to verify that a hook changes what the app renders:

```bash
npm run hook:apk -- samples/hello-dex.apk samples/hooks/rename-title.mjs demo-hooked
```

## Scope and limits

- **Partial framework coverage.** The Canvas framework implements a practical subset of the Android APIs; uncommon classes and methods fall back to defaults.
- **Native libraries are interpreted.** `.so` files under `lib/` run in a multi-architecture JavaScript interpreter (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`). Coverage of native instructions is still growing and the interpreter is much slower than real hardware.
- APK size is unlimited by default.
- The framework is a small subset of Android and keeps growing. Unimplemented framework classes or methods surface as log errors.
- `startActivity` only resolves activities inside the same app. Launching another app throws `ActivityNotFoundException`.
- The demo renders at 360×640.

## Tests

```bash
# Full regression: load the sample APK and simulate taps
npm test

# Verify the APK parse result
npm run check

# Everything, including the framework regressions below
npm run test:all
```

Framework behaviours each have a focused regression you can run on its own:

| Command | Covers |
| --- | --- |
| `npm run test:recyclerview` | Nested-scroll contract and scrolling through real touch dispatch |
| `npm run test:appbar` | Sub-view offsets feed container scroll position |
| `npm run test:elevation-overlay` | Material elevation overlay in dark themes |
| `npm run test:dialog-theme` | Dialog colours resolved from the theme |
| `npm run test:progress-animation` | ProgressBar visual progress interpolation |
| `npm run test:list-choices` | `CHOICE_MODE` selection sets |
| `npm run test:layout-flag` | `requestLayout` / `isLayoutRequested` semantics |
| `npm run test:list-callbacks` | Scroll and selection listener dispatch |

`npm test` parses `samples/hello-dex.apk`, builds the view tree, then simulates a counter tap, focusing the editor and echoing keyboard input, dynamic view insertion, progress advancement, a shape-backed button tap, reading `Build` info, a reflection call, and a `startActivity` jump to a second `Activity` with argument checks.

The scripts in `tests/debug/` are older exploratory probes from development. They are not part of the regression suite.


## Building the sample APK

`tools/build-sample-apk.sh` shows how to compile `samples/apk-src` into a runnable APK. It needs the Android SDK and build-tools installed locally.

## Known issues

- Some large third-party apps still fail during `onStart` because the framework coverage is incomplete.
- Debug switches (`DBG_INV`, `DBG_CAST`, `CAS_DBG`, `FV_DBG`) are replaced with `false` at build time.
- The elevation overlay only covers the built-in dark theme; an app-provided overlay colour is not honoured yet.
- `AppBarLayout` collapse and `TextInputLayout` floating labels run entirely from the APK DEX. The reference APK has no scrollable region and no `TextInputLayout`, so those two paths have no pixel-level regression yet.
- `tests/debug/` contains roughly 400 ad-hoc scripts from development. They are kept for reference and will be pruned.

## Documentation

The VitePress site lives in `docs/`:

```bash
npm run docs:dev      # Local dev server
npm run docs:build    # Static build
npm run docs:preview  # Preview the build
```

## License

[MIT](./LICENSE)
