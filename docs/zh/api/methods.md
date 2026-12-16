# 方法

## 加载

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `loadFromFile(file)` | `Promise<this>` | 从 `File` 对象加载（按 `ArrayBuffer` 读取） |
| `loadFromUrl(url, options?)` | `Promise<this>` | 用 `fetch` 下载后加载。仅支持 `http:` / `https:`；`options` 透传给 `fetch`；默认超时 60 秒（需要自定义取消时传 `options.signal`） |
| `loadFromArrayBuffer(buffer)` | `Promise<this>` | 从原始字节加载 |
| `loadFromZip(zip)` | `Promise<this>` | 从 JSZip 实例加载 |

加载前会做校验：

- 压缩包内必须有 `AndroidManifest.xml`。
- 含 `lib/` 原生库的 APK 会被模拟器门面拒绝，报 `APK 含原生库（lib/），无法模拟`。（底层 Node 引擎可以执行 `.so`，见[原生运行器](./native.md)。）
- `device.maxApkSize` 为有限值时，APK 不能超过该大小。

四种方式在文件无效、网络错误、超出体积上限或启动失败时都会 reject。

## 生命周期

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `start(apk)` | `Promise<this>` | 用已解析的 APK 对象启动引擎，`loadFrom*` 内部会调用 |
| `setDevice(device)` | `this` | 合并设备覆盖项（`width`、`height`、`dpr`、`style`、`nightMode`、`maxApkSize`）；宽高变化时同步调整 canvas 与引擎尺寸 |
| `stop()` | `this` | 停止引擎与定时器，保留 canvas |
| `destroy()` | `this` | 停止引擎并从宿主元素移除自动创建的 canvas |

## 渲染与截图

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `capture(type = 'image/png', quality?)` | `string` | 返回当前 canvas 的 data URL（`canvas.toDataURL`），无 canvas 时抛错 |
| `ensureCanvas()` | `HTMLCanvasElement` | 必要时在 `element` 内创建 canvas 并返回 |

## 属性

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `vm` | `JavaVM \| null` | 当前 VM 实例，只读；未启动前为 `null` |
| `canvas` | `HTMLCanvasElement \| null` | 正在使用的 canvas |
| `host` | `Element \| null` | 自动创建的 canvas 的宿主元素 |
| `engine` | `EmulatorEngine \| null` | 底层引擎实例 |
| `running` | `boolean` | 是否有 Activity 在运行 |
| `device` | object | 实际生效的设备配置 |
| `hooks` | `HookBus` | 生命周期事件总线 |
| `xposed` | `XposedRuntime` | 拦截运行时（`bridge` / `helpers`），首次加载前即可使用 |

## 事件

`sim.on(event, handler)` 返回取消函数；`sim.once(event, handler)` 只监听下一次；`sim.off(event, handler)` 移除指定处理函数；`sim.clearHooks(event?)` 清空单个或全部事件。

| 事件 | payload |
| --- | --- |
| `load:before` | `{ simulator, zip }` |
| `load:after` | `{ simulator, apk, result }` |
| `start:before` / `start:after` | `{ engine, apk, vm? }` |
| `log` | `{ level, tag, message, time }` |
| `activity:finish` | `{ engine, vm, activity }` |

## 示例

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

## 引擎层 API

模拟器门面只是引擎的薄封装；测试与 Node 工具直接使用底层入口：

```js
import { loadApkFiles, EmulatorEngine } from './src/framework/engine.js';

const apk = await loadApkFiles(zip);          // zip: JSZip 实例
const engine = new EmulatorEngine({ width: 720, height: 1520, density: 2 });
engine.attachCanvas(canvas);                 // 任意带 2d context 的 canvas 对象
await engine.start(apk);

const vm = engine.vm;                        // JavaVM
vm.getNativeRuntime();                       // NativeRuntime，懒加载，用于 .so / JNI
```

`src/entries/apk.js` 导出与 Android Framework 无关的核心（`loadApkFiles`、`DexFile`、`JavaVM`、`DexInterpreter`、`ClassRegistry`、`NativeClassDef`、`XposedRuntime` 等）；`src/entries/android-framework.js` 导出 Android 宿主类以及 `createSimulator`、`ApkSimulator`、`EmulatorEngine`、`loadApkFiles` 与 Xposed 辅助函数。

## 相关

- [模拟器选项](./simulator.md)
- [拦截方法](./hooks.md)
- [原生运行器](./native.md)
