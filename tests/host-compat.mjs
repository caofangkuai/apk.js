/**
 * 宿主兼容性回归：由 Binary Eye 真机对拍挖出的一组通用宿主缺陷。
 * 覆盖：ComponentName(Context, Class)、PackageManager 组件信息 + meta-data、
 * ContextThemeWrapper 不污染全局主题、CompoundButton 不继承 Button 的实心背景、
 * ArrayMap、Throwable(Throwable)、DecorView 默认底色。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';
import { CheckBox, RadioButton, Switch } from '../src/framework/widgets.js';
import { DecorView } from '../src/framework/window.js';

const vm = new JavaVM({});
registerFrameworkNativeClasses(vm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);

const defOf = (descriptor) => vm.registry.resolve(descriptor).nativeDef;
const call = (descriptor, key, self, args = []) => defOf(descriptor).methods.get(key)(self, args, vm);

/* 1. ComponentName(Context, Class)：Class 对象用 $descriptor/$name，不是 $dexClass */
{
  const def = defOf('Landroid/content/ComponentName;');
  const state = { pkg: '', cls: '' };
  const fakeContext = { $peer: { getPackageName: () => 'com.example.app' } };
  const fakeClass = { $descriptor: 'Lcom/example/app/SyncService;', $name: 'com.example.app.SyncService' };
  def.methods.get('<init>(Landroid/content/Context;Ljava/lang/Class;)V')(state, [fakeContext, fakeClass], vm);
  assert.equal(state.pkg, 'com.example.app');
  assert.equal(state.cls, 'com.example.app.SyncService', 'ComponentName(Context, Class) 必须解出完整类名');
}

/* 2. PackageManager.getServiceInfo：读清单里的 service + meta-data；缺失抛 NameNotFoundException */
{
  const metadataNode = {
    name: 'meta-data',
    getAttribute: (name) => ({ 'name': 'provider', 'android:name': 'provider', value: 'com.example.Provider' }[name]),
  };
  const serviceNode = {
    name: 'service',
    getAttribute: (name) => ({ 'name': '.SyncService', 'android:name': '.SyncService', 'android:exported': 'false' }[name]),
    children: [metadataNode],
  };
  const application = {
    name: 'application',
    children: [serviceNode],
    findAll: (tag) => (tag === 'service' ? [serviceNode] : []),
    findChild: (tag) => (tag === 'meta-data' ? metadataNode : null),
  };
  vm.apk = { manifest: { packageName: 'com.example.app', findChild: (tag) => (tag === 'application' ? application : null) } };

  const component = vm.allocateRawObject('Landroid/content/ComponentName;');
  component.$peer = { pkg: 'com.example.app', cls: 'com.example.app.SyncService' };
  const PM = 'Landroid/content/pm/PackageManager;';
  const info = call(PM, 'getServiceInfo(Landroid/content/ComponentName;I)Landroid/content/pm/ServiceInfo;', null, [component, 1024]);
  assert.ok(info && info.$peer, '存在的 service 应返回 ServiceInfo');
  assert.equal(info.$peer.name, 'com.example.app.SyncService');
  assert.equal(info.$peer.exported, false);
  assert.ok(info.$peer.metaData?.$peer?.map, 'ServiceInfo.metaData 必须是 Bundle 且有 manifest meta-data');
  assert.equal(info.$peer.metaData.$peer.map.get('provider'), 'com.example.Provider');

  const missing = vm.allocateRawObject('Landroid/content/ComponentName;');
  missing.$peer = { pkg: 'com.example.app', cls: 'com.example.app.NoSuchService' };
  assert.throws(
    () => call(PM, 'getServiceInfo(Landroid/content/ComponentName;I)Landroid/content/pm/ServiceInfo;', null, [missing, 1024]),
    /Unable to find component/,
    '不存在的组件应抛 NameNotFoundException 而不是返回 null',
  );
  vm.apk = null;
}

/* 3. ContextThemeWrapper 不能把 overlay 主题灌进全局 themeAttributes */
{
  vm.themeAttributes = { isLightTheme: false, colorPrimary: 0xff112233, colorSurface: 0xff101010 };
  const wrapper = { base: null, theme: null };
  call('Landroid/content/ContextThemeWrapper;', '<init>(Landroid/content/Context;I)V', wrapper, [null, 0x7f1202fd]);
  assert.equal(vm.themeAttributes.colorPrimary, 0xff112233, 'ContextThemeWrapper 构造不应覆盖全局主题色');
  assert.equal(vm.themeAttributes.colorSurface, 0xff101010);
}

/* 5. CompoundButton 家族默认没有 Button 的实心背景 */
{
  const checkbox = new CheckBox(null);
  const radio = new RadioButton(null);
  const sw = new Switch(null);
  assert.equal(checkbox.background, null);
  assert.equal(radio.background, null);
  assert.equal(sw.background, null);
}

/* 6. ArrayMap：AndroidX/Material 常用的 put/get/keyAt/valueAt/removeAt */
{
  const AM = 'Landroid/util/ArrayMap;';
  const state = { map: new Map() };
  assert.equal(call(AM, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', state, ['a', 1]), null);
  assert.equal(call(AM, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', state, ['b', 2]), null);
  assert.equal(call(AM, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', state, ['a', 3]), 1);
  assert.equal(call(AM, 'get(Ljava/lang/Object;)Ljava/lang/Object;', state, ['a']), 3);
  assert.equal(call(AM, 'size()I', state), 2);
  assert.equal(call(AM, 'keyAt(I)Ljava/lang/Object;', state, [1]), 'b');
  assert.equal(call(AM, 'valueAt(I)Ljava/lang/Object;', state, [1]), 2);
  assert.equal(call(AM, 'indexOfKey(Ljava/lang/Object;)I', state, ['b']), 1);
  assert.equal(call(AM, 'removeAt(I)Ljava/lang/Object;', state, [0]), 3);
  assert.equal(call(AM, 'size()I', state), 1);
}

/* 7. Exception(Throwable)：消息来自 cause，不能只靠未绑定的默认构造 */
{
  const def = defOf('Ljava/lang/Throwable;');
  const state = {};
  def.methods.get('<init>(Ljava/lang/Throwable;)V')(state, [{ $peer: { message: 'boom' } }], vm);
  assert.equal(state.message, 'boom');
  assert.equal(state.cause.$peer.message, 'boom');
}

/* 8. DecorView 默认仍是旧的浅色底（浅色页面基线不变；深色主题由 ActivityHost 覆盖） */
{
  const decor = new DecorView(null, null);
  assert.equal(decor.background?.color, 0xfff8f9fa);
}

/* 9. Scroller：Date.now 被截图工具冻结时仍能按虚拟帧完成动画 */
{
  const SCROLLER = 'Landroid/widget/Scroller;';
  const state = {};
  call(SCROLLER, '<init>(Landroid/content/Context;)V', state, [null]);
  const realNow = Date.now;
  Date.now = () => 1000000;
  try {
    call(SCROLLER, 'startScroll(IIIII)V', state, [0, 0, 100, 0, 100]);
    let finished = false;
    for (let i = 0; i < 20 && !finished; i += 1) {
      call(SCROLLER, 'computeScrollOffset()Z', state, []);
      finished = !!call(SCROLLER, 'isFinished()Z', state, []);
    }
    assert.equal(finished, true, '冻结时钟下 Scroller 也应通过虚拟帧推进到结束');
    assert.equal(call(SCROLLER, 'getCurrX()I', state, []), 100);
  } finally {
    Date.now = realNow;
  }
}
console.log('host-compat: ok');
