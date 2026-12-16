# 模拟器选项

`createSimulator(options)` 返回一个 `ApkSimulator`。除渲染目标外，所有选项都可以省略。

## 选项

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `element` | string \| Element | `null` | 渲染目标。CSS 选择器或 DOM 节点，会在其中创建 canvas。 |
| `canvas` | HTMLCanvasElement | `null` | 已有 canvas，优先于 `element`。 |
| `device.width` | number | `360` | 逻辑宽度（像素） |
| `device.height` | number | `640` | 逻辑高度（像素） |
| `device.dpr` | number | `window.devicePixelRatio`，上限 2 | 设备像素比 |
| `device.style` | string | `'default'` | 主题风格 |
| `device.nightMode` | boolean \| null | `null` | 强制夜间 / 日间模式；`null` 跟随系统主题 |
| `device.maxApkSize` | number | `Infinity` | APK 大小上限（字节），默认不限制 |
| `onLog` | `(entry) => void` | `null` | 日志回调，收到 `{ level, tag, message }` |
| `onFinished` | `() => void` | `null` | Activity 结束时触发 |
| `onError` | `(error) => void` | `null` | 加载或启动失败时触发 |
| `hooks` | HookBus | `null` | 可复用的外部事件总线，省略时新建 |
| `xposed` | XposedRuntime | `null` | 可复用的 Xposed 运行时 |

## 示例

```js
import { createSimulator } from 'https://caofangkuai.github.io/apk.js/dist/android-framework.min.js';

const sim = createSimulator({
  element: '#screen',
  device: { width: 390, height: 844, dpr: 2 },
  onLog: ({ level, tag, message }) => console.log(level, tag, message),
});
```

## 默认值

```js
const DEFAULT_DEVICE = {
  width: 360,
  height: 640,
  dpr: undefined,
  style: 'default',
  nightMode: null,
  maxApkSize: Infinity,
};
```

## 事件

`sim.on(event, handler)` 返回取消函数，另有 `sim.once`、`sim.off`、`sim.clearHooks`；`sim.hooks` 是原始 `HookBus`。

| 事件 | payload |
| --- | --- |
| `load:before` / `load:after` | `{ simulator, zip, apk?, result? }` |
| `start:before` / `start:after` | `{ engine, apk, vm? }` |
| `log` | `{ level, tag, message, time }` |
| `activity:finish` | `{ engine, vm, activity }` |

## 拦截方法

`sim.xposed` 提供 `XposedRuntime`，含 `bridge` 与 `helpers`。VM 还没创建时就能注册拦截，引擎启动时自动生效。

```js
import { createSimulator } from 'https://caofangkuai.github.io/apk.js/dist/android-framework.min.js';

const sim = createSimulator({ element: '#screen' });
const { bridge } = sim.xposed;

bridge.hookAllMethods('android.widget.TextView', 'setText', {
  beforeHookedMethod(param) {
    param.args[0] = '被改写了';
  },
});

await sim.loadFromFile(file);
```

完整 API（注册入口、`MethodHookParam`、字段读写、从 hook 里抛异常以及已知限制）见[拦截方法](./hooks.md)。

`ApkSimulator` 完整方法列表见[方法](./methods.md)；引擎层 `.so` / JNI 运行器见[原生运行器](./native.md)。
