# Methods

## Loading

| Method | Returns | Description |
| --- | --- | --- |
| `loadFromFile(file)` | `Promise<this>` | Load from a `File` object (reads it as an `ArrayBuffer`). |
| `loadFromUrl(url, options?)` | `Promise<this>` | Download with `fetch`, then load. Accepts `http:` / `https:` only; `options` is passed to `fetch`; the default timeout is 60 s (pass `options.signal` to handle cancellation yourself). |
| `loadFromArrayBuffer(buffer)` | `Promise<this>` | Load from raw bytes. |
| `loadFromZip(zip)` | `Promise<this>` | Load from a JSZip instance. |

Every loading method validates the archive before starting:

- `AndroidManifest.xml` must exist inside the archive.
- Archives containing files under `lib/` are rejected by the simulator facade with `APK 含原生库（lib/），无法模拟`. (The underlying Node engine can execute `.so` files; see [Native runtime](./native.md).)
- When `device.maxApkSize` is finite, the archive must stay within the limit.

All four reject on invalid input, network errors, oversized APKs or a start failure.

## Lifecycle

| Method | Returns | Description |
| --- | --- | --- |
| `start(apk)` | `Promise<this>` | Start the engine from an already parsed APK object. Called by the `loadFrom*` methods. |
| `setDevice(device)` | `this` | Merge device overrides (`width`, `height`, `dpr`, `style`, `nightMode`, `maxApkSize`) and resize the canvas / engine when width or height changed. |
| `stop()` | `this` | Stop the engine and timers; keep the canvas. |
| `destroy()` | `this` | Stop the engine and remove the generated canvas from its host element. |

## Rendering and capture

| Method | Returns | Description |
| --- | --- | --- |
| `capture(type = 'image/png', quality?)` | `string` | Return the current canvas as a data URL (`canvas.toDataURL`). Throws when no canvas is available. |
| `ensureCanvas()` | `HTMLCanvasElement` | Create the canvas inside `element` if needed and return it. |

## Properties

| Property | Type | Description |
| --- | --- | --- |
| `vm` | `JavaVM \| null` | Current VM instance, read-only. `null` until an APK starts. |
| `canvas` | `HTMLCanvasElement \| null` | The canvas in use. |
| `host` | `Element \| null` | Element that hosts a generated canvas. |
| `engine` | `EmulatorEngine \| null` | Underlying engine instance. |
| `running` | `boolean` | Whether an activity is running. |
| `device` | object | Effective device configuration. |
| `hooks` | `HookBus` | Lifecycle event bus. |
| `xposed` | `XposedRuntime` | Hooking runtime (`bridge` / `helpers`); usable before the first load. |

## Events

`sim.on(event, handler)` returns a disposer that removes the listener. `sim.once(event, handler)`
listens to the next occurrence, `sim.off(event, handler)` removes a specific handler, and
`sim.clearHooks(event?)` clears one event or all events.

| Event | Payload |
| --- | --- |
| `load:before` | `{ simulator, zip }` |
| `load:after` | `{ simulator, apk, result }` |
| `start:before` / `start:after` | `{ engine, apk, vm? }` |
| `log` | `{ level, tag, message, time }` |
| `activity:finish` | `{ engine, vm, activity }` |

## Example

```js
const sim = createSimulator({
  element: '#screen',
  device: { width: 390, height: 844, dpr: 2 },
  onLog: ({ level, tag, message }) => console.log(level, tag, message),
});

sim.on('activity:finish', () => console.log('finished'));

await sim.loadFromUrl('https://caofangkuai.github.io/apk.js/samples/hello-dex.apk');
console.log(sim.vm?.packageName);

const png = sim.capture('image/png');
sim.setDevice({ width: 360, height: 640 });
sim.destroy();
```

## Engine-level API

The simulator facade is a thin wrapper around the engine. Tests and Node tools use the
lower-level entry points directly:

```js
import { loadApkFiles, EmulatorEngine } from './src/framework/engine.js';

const apk = await loadApkFiles(zip);          // zip: JSZip instance
const engine = new EmulatorEngine({ width: 720, height: 1520, density: 2 });
engine.attachCanvas(canvas);                 // any canvas-like object with 2d context
await engine.start(apk);

const vm = engine.vm;                        // JavaVM
vm.getNativeRuntime();                       // NativeRuntime for .so loading / JNI (lazy)
```

`src/entries/apk.js` exports the framework-independent core (`loadApkFiles`, `DexFile`,
`JavaVM`, `DexInterpreter`, `ClassRegistry`, `NativeClassDef`, `XposedRuntime`, …).
`src/entries/android-framework.js` exports the Android host classes plus `createSimulator`,
`ApkSimulator`, `EmulatorEngine`, `loadApkFiles` and the Xposed helpers.

## Related

- [Simulator options](./simulator.md)
- [Hooking methods](./hooks.md)
- [Native runtime](./native.md)
