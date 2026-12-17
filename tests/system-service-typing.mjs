/**
 * getSystemService 的类型正确性回归。
 *
 * 控件在构造期会取系统服务并 checkcast 到具体类型。宿主若返回裸对象，
 * checkcast 会直接抛 IllegalStateException、整个构造中断——实测表现是
 * 控件的内部成员场一直是 null，外层却只看到"没渲染"，极难定位。
 *
 * 这里验证 accessibility 服务返回的对象带正确的 descriptor。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { contextFacade } from '../src/framework/bridge.js';

const vm = new JavaVM({});
registerFrameworkNativeClasses(vm);
vm.contextObject = contextFacade(vm);

const service = vm.invokeByName(
  'getSystemService',
  '(Ljava/lang/String;)Ljava/lang/Object;',
  vm.contextObject,
  ['accessibility'],
);

assert.ok(service, 'accessibility 服务不能为空');
const descriptor =
  service?.$descriptor ||
  service?.$nativeClass ||
  service?.constructor?.$descriptor ||
  null;
assert.ok(descriptor, 'accessibility 服务必须带 descriptor，否则 checkcast 会失败');
assert.equal(
  descriptor,
  'Landroid/view/accessibility/AccessibilityManager;',
  `descriptor 应为 AccessibilityManager，实际 ${descriptor}`,
);

// 该服务应能被当作 AccessibilityManager 调用
const enabled = vm.invokeByName('isEnabled', '()Z', service, []);
assert.ok(enabled === 0 || enabled === false, 'isEnabled 应返回假值');

// AppWidgetManager：getInstance 必须是带 descriptor 的单例，没有小组件时 id 列表为空
{
  const widgetDef = vm.registry.resolve('Landroid/appwidget/AppWidgetManager;').nativeDef;
  assert.ok(widgetDef, 'AppWidgetManager 必须注册');
  const getInstance = widgetDef.staticMethods.get('getInstance(Landroid/content/Context;)Landroid/appwidget/AppWidgetManager;');
  const first = getInstance(null, [vm.contextObject], vm);
  const second = getInstance(null, [vm.contextObject], vm);
  assert.equal(first, second, 'getInstance 必须返回同一个实例');
  assert.equal(first.$nativeClass, 'Landroid/appwidget/AppWidgetManager;', '返回对象要带 descriptor，否则 checkcast 失败');
  const ids = widgetDef.methods.get('getAppWidgetIds(Landroid/content/ComponentName;)[I')(first, [null], vm);
  assert.equal(ids.$data.length, 0, '模拟器里没有小组件，id 列表应为空数组');
}

console.log('system service typing OK', { descriptor });
