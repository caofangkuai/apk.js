import { XposedRuntime, MethodHookParam, XposedMethodInfo, parseProtoDescriptor } from './xposed.js';
import { DexFile, descriptorToName } from '../dex/dexfile.js';
import { ClassRegistry, RuntimeClass } from './class-registry.js';
import {
  JavaArray,
  JavaObject,
  defaultValueFor,
  hashCode,
  isJavaArray,
  isJavaObject,
  floatBitsToNumber,
  numberToFloatBits,
  isObjectType,
  isWideType,
  stringify,
  toInt,
  toLong,
} from './values.js';
import { DBG, debugFlag } from './debug.js';
import { ensureNativeRuntime } from '../native/runtime.js';

export class VMRuntimeError extends Error {
  constructor(javaException, message) {
    super(message || javaException?.$exceptionMessage || 'Java 异常');
    this.name = 'VMRuntimeError';
    this.javaException = javaException;
  }
}

globalThis.CAS_DBG = debugFlag('CAS_DBG');
globalThis.FV_DBG = debugFlag('FV_DBG');
function jsStringDump(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return typeof v + ':' + v;
  return (v.$descriptor || 'obj') + ':peer=' + JSON.stringify(v.$peer && v.$peer.value);
}

export class JavaVM {
  constructor(options = {}) {
    this.dexFiles = options.dexFiles || [];
    this.dex = options.dexFiles?.[0] || null;
    this.registry = new ClassRegistry(this, this.dex);
    this.logger = options.logger || (() => {});
    this.screen = options.screen || null;
    this.resources = options.resources || null;
    this.assets = options.assets || null;
    this.packageName = options.packageName || '';
    this.maxFrames = options.maxFrames || 512;
    this.debugCast = debugFlag('DBG_CAST');
    this.frameDepth = 0;
    this.mainLooper = null;
    this.pendingException = null;
    this.invocationCount = 0;
    this.nativeCallLog = [];
    this.hooks = options.hooks || null;
    this.glContextFactory = options.glContextFactory || null;
    this.glCanvasFactory = options.glCanvasFactory || null;
    this.xposed = options.xposed instanceof XposedRuntime ? options.xposed : new XposedRuntime(this);
    this.xposed.bind(this);
  }

  addDexFile(dexFile) {
    this.dexFiles.push(dexFile);
    if (!this.dex) this.dex = dexFile;
    this.registry.dexFile = this.dex;
    return this;
  }

  setSavedState(state) {
    this.savedState = state;
  }

  log(level, tag, message) {
    const entry = { level, tag, message, time: Date.now() };
    this.logger(entry);
    this.hooks?.emit('log', entry);
  }

  allocateObject(runtimeClass) {
    const object = new JavaObject(runtimeClass.dexClass, this);
    object.$runtimeClass = runtimeClass;
    let cursor = runtimeClass;
    const visited = new Set();
    for (;;) {
      if (!cursor || visited.has(cursor.descriptor)) break;
      visited.add(cursor.descriptor);
      if (cursor.dexClass) {
        for (const entry of cursor.dexClass.instanceFields) {
          object.$fields.set(this.fieldKey(cursor.descriptor, entry.field.name, entry.field.type), defaultValueFor(entry.field.type));
        }
      }
      cursor = cursor.superDescriptor ? this.registry.resolve(cursor.superDescriptor) : null;
    }
    return object;
  }

  currentThreadObject() {
    if (this.currentThreadOverride) return this.currentThreadOverride;
    if (!this.mainThreadObject) {
      this.mainThreadObject = this.wrapPeer({
        constructor: { $descriptor: 'Ljava/lang/Thread;' },
        threadName: 'main',
      });
    }
    return this.mainThreadObject;
  }

  /** 以主线程身份执行：Activity 启动等主线程受限操作必须回到主线程语义。 */
  runOnMainThread(fn) {
    const previous = this.currentThreadOverride;
    this.currentThreadOverride = null;
    try {
      return fn();
    } finally {
      this.currentThreadOverride = previous;
    }
  }

  allocateRawObject(descriptor) {
    const object = new JavaObject(null, this);
    object.$nativeClass = descriptor;
    return object;
  }

  makeFile(path) {
    const object = this.allocateRawObject('Ljava/io/File;');
    object.$peer = { path: String(path ?? '') };
    return object;
  }

  getSystemServiceByClass(clazz) {
    const descriptor = clazz?.$descriptor || clazz?.$peer?.$descriptor || '';
    const map = {
      'Landroid/os/BatteryManager;': 'battery',
      'Landroid/hardware/usb/UsbManager;': 'usb',
      'Landroid/view/LayoutInflater;': 'layout_inflater',
      'Landroid/view/WindowManager;': 'window',
      'Landroid/view/inputmethod/InputMethodManager;': 'input_method',
      'Landroid/app/NotificationManager;': 'notification',
      'Landroid/content/ClipboardManager;': 'clipboard',
      'Landroid/app/ActivityManager;': 'activity',
      'Landroid/net/ConnectivityManager;': 'connectivity',
      'Landroid/net/wifi/WifiManager;': 'wifi',
      'Landroid/media/AudioManager;': 'audio',
      'Landroid/os/Vibrator;': 'vibrator',
      'Landroid/os/PowerManager;': 'power',
      'Landroid/app/KeyguardManager;': 'keyguard',
      'Landroid/telephony/TelephonyManager;': 'telephony',
      'Landroid/view/accessibility/AccessibilityManager;': 'accessibility',
      'Landroid/app/DownloadManager;': 'download',
      'Landroid/app/UiModeManager;': 'uimode',
      'Landroid/hardware/display/DisplayManager;': 'display',
      'Landroid/hardware/SensorManager;': 'sensor',
      'Landroid/location/LocationManager;': 'location',
      'Landroid/hardware/camera2/CameraManager;': 'camera',
      'Landroid/bluetooth/BluetoothManager;': 'bluetooth',
      'Landroid/os/storage/StorageManager;': 'storage',
      'Landroid/os/UserManager;': 'user',
      'Landroid/content/pm/ShortcutManager;': 'shortcut',
    };
    const name = map[descriptor];
    return name ? this.getSystemService(name) : null;
  }

  getSystemService(name) {
    const key = String(name ?? '');
    if (!this.$systemServices) this.$systemServices = new Map();
    const services = this.$systemServices;
    if (services.has(key)) return services.get(key);
    const descriptorByService = {
      'notification': 'Landroid/app/NotificationManager;',
      'clipboard': 'Landroid/content/ClipboardManager;',
      'activity': 'Landroid/app/ActivityManager;',
      'window': 'Landroid/view/WindowManager;',
      'layout_inflater': 'Landroid/view/LayoutInflater;',
      'input_method': 'Landroid/view/inputmethod/InputMethodManager;',
      'connectivity': 'Landroid/net/ConnectivityManager;',
      'wifi': 'Landroid/net/wifi/WifiManager;',
      'audio': 'Landroid/media/AudioManager;',
      'vibrator': 'Landroid/os/Vibrator;',
      'power': 'Landroid/os/PowerManager;',
      'keyguard': 'Landroid/app/KeyguardManager;',
      'telephony': 'Landroid/telephony/TelephonyManager;',
      'accessibility': 'Landroid/view/accessibility/AccessibilityManager;',
      'download': 'Landroid/app/DownloadManager;',
      'uimode': 'Landroid/app/UiModeManager;',
      'display': 'Landroid/hardware/display/DisplayManager;',
      'sensor': 'Landroid/hardware/SensorManager;',
      'location': 'Landroid/location/LocationManager;',
      'camera': 'Landroid/hardware/camera2/CameraManager;',
      'bluetooth': 'Landroid/bluetooth/BluetoothManager;',
      'storage': 'Landroid/os/storage/StorageManager;',
      'user': 'Landroid/os/UserManager;',
      'battery': 'Landroid/os/BatteryManager;',
      'batterymanager': 'Landroid/os/BatteryManager;',
      'usb': 'Landroid/hardware/usb/UsbManager;',
      'shortcut': 'Landroid/content/pm/ShortcutManager;',
      // Context.*_SERVICE 常量值与上面内部短名不同的别名（只映射框架已注册的类）
      'phone': 'Landroid/telephony/TelephonyManager;',
      'package': 'Landroid/content/pm/PackageManager;',
    };
    const descriptor = descriptorByService[key];
    if (!descriptor) {
      services.set(key, null);
      return null;
    }
    const object = this.allocateRawObject(descriptor);
    object.$peer = { vm: this };
    services.set(key, object);
    return object;
  }

  focusedEditable() {
    const decor = this.screen?.decorView;
    if (!decor) return null;
    const stack = [decor];
    while (stack.length) {
      const view = stack.pop();
      if (view?.editable && view.focused) return view;
      if (Array.isArray(view?.children)) {
        for (let i = view.children.length - 1; i >= 0; i--) stack.push(view.children[i]);
      }
      if (view?.child) stack.push(view.child);
    }
    return null;
  }

  newArray(typeDescriptor, length, initial) {
    if (length < 0) this.throwException('Ljava/lang/NegativeArraySizeException;', String(length));
    const reference = typeDescriptor.startsWith('[') || typeDescriptor.startsWith('L');
    const fallback = reference ? null : defaultValueFor(typeDescriptor);
    const data = new Array(length);
    const source = Array.isArray(initial)
      ? initial
      : (initial && Array.isArray(initial.$data) ? initial.$data : null);
    if (source) {
      for (let i = 0; i < length; i++) data[i] = i < source.length ? source[i] : fallback;
      return new JavaArray(typeDescriptor, data, this);
    }
    const fill = initial !== undefined && initial !== null ? initial : fallback;
    data.fill(fill);
    return new JavaArray(typeDescriptor, data, this);
  }

  fieldKey(classDescriptor, name, type) {
    return `${classDescriptor}->${name}:${type}`;
  }

  resolveFieldOwner(object, field) {
    let cursor = object.$runtimeClass || (object.$dexClass ? this.registry.resolve(object.$dexClass.descriptor) : null);
    const visited = new Set();
    let cursorAtDeclaring = null;
    while (cursor && !visited.has(cursor.descriptor)) {
      visited.add(cursor.descriptor);
      if (cursor.descriptor === field.classDesc) {
        cursorAtDeclaring = cursor;
        break;
      }
      cursor = cursor.superDescriptor ? this.registry.resolve(cursor.superDescriptor) : null;
    }
    const declaring = cursorAtDeclaring || this.registry.resolve(field.classDesc);
    if (declaring?.dexClass?.instanceFields?.some((e) => e.field.name === field.name && e.field.type === field.type)) {
      return declaring.descriptor;
    }
    cursor = object.$runtimeClass || (object.$dexClass ? this.registry.resolve(object.$dexClass.descriptor) : null);
    visited.clear();
    for (;;) {
      if (!cursor || visited.has(cursor.descriptor)) break;
      visited.add(cursor.descriptor);
      if (cursor.dexClass?.instanceFields?.some((e) => e.field.name === field.name && e.field.type === field.type)) {
        return cursor.descriptor;
      }
      cursor = cursor.superDescriptor ? this.registry.resolve(cursor.superDescriptor) : null;
    }
    return field.classDesc;
  }

  getField(object, field) {
    if (object === null || object === undefined) {
      if (DBG.npe) console.error('NPE_GETFIELD', field.name, 'owner=' + field.classDesc, 'pc=' + (this.currentPc>>>0).toString(16), 'cur=' + (this.interpreter?.currentMethod ? this.interpreter.currentMethod.classDesc + '.' + this.interpreter.currentMethod.name + (this.interpreter.currentMethod.proto?.descriptor||'') : '?'), (this.methodStack||[]).slice(-6).join(' <- '));
      this.throwException('Ljava/lang/NullPointerException;', `读取字段 ${field.name} 时对象为空`);
    }
    if (!isJavaObject(object)) {
      if (typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, field.name)) {
        return object[field.name];
      }
      if (typeof object === 'object' && object.$peer && Object.prototype.hasOwnProperty.call(object.$peer, field.name)) {
        return object.$peer[field.name];
      }
      return defaultValueFor(field.type);
    }
    const peerAccessor = object.$peer && Object.getOwnPropertyDescriptor(object.$peer, field.name);
    if (peerAccessor && typeof peerAccessor.get === 'function') return object.$peer[field.name];
    const directKey = this.fieldKey(field.classDesc, field.name, field.type);
    const ownerKey = object.$fields.has(directKey) ? directKey : this.fieldKey(this.resolveFieldOwner(object, field), field.name, field.type);
    let key = ownerKey;
    let hasStored = object.$fields.has(key);
    if (!hasStored) {
      const suffix = `->${field.name}:${field.type}`;
      for (const candidate of object.$fields.keys()) {
        if (candidate.endsWith(suffix)) { key = candidate; hasStored = true; break; }
      }
    }
    const stored = hasStored ? object.$fields.get(key) : undefined;
    if (hasStored) return stored === undefined ? defaultValueFor(field.type) : stored;
    const lp = object.$layoutParams;
    if (lp && (field.name === 'width' || field.name === 'height' || /Margin$/.test(field.name))) {
      const lpKey = field.name === 'width' ? 'width' : field.name === 'height' ? 'height' : field.name;
      if (lp[lpKey] !== undefined) return lp[lpKey];
    }
    const peer = object.$peer;
    if (peer && Object.prototype.hasOwnProperty.call(peer, field.name)) {
      const peerValue = peer[field.name];
      if (peerValue !== undefined && peerValue !== null) return peerValue;
    }
    const fallback = defaultValueFor(field.type);
    if (fallback === null && field.type === 'Ljava/lang/ClassLoader;') {
      if (!this.classLoaderObject) {
        this.classLoaderObject = this.allocateRawObject('Ljava/lang/ClassLoader;');
        this.classLoaderObject.$peer = { vm: this, constructor: { $descriptor: 'Ljava/lang/ClassLoader;' } };
      }
      return this.classLoaderObject;
    }
    return fallback;
  }

  setField(object, field, value) {
    if (object === null || object === undefined) {
      this.throwException('Ljava/lang/NullPointerException;', `写入字段 ${field.name} 时对象为空`);
    }
    if (isObjectType(field.type) && typeof value === 'number') value = null;
    if (!isJavaObject(object)) {
      if (typeof object === 'object' && object !== null) {
        object[field.name] = value;
        return;
      }
      if (DBG.npe) console.error('NOFIELD', field.name, typeof object, object, (this.methodStack||[]).slice(-6).join(' <- '));
      this.throwException('Ljava/lang/IllegalAccessError;', `对象无字段 ${field.name}`);
    }
    const peer = object.$peer;
    const peerAccessor = peer && Object.getOwnPropertyDescriptor(peer, field.name);
    if (peerAccessor && typeof peerAccessor.set === 'function') {
      peer[field.name] = value;
      return;
    }
    const directKey = this.fieldKey(field.classDesc, field.name, field.type);
    let key = object.$fields.has(directKey) ? directKey : this.fieldKey(this.resolveFieldOwner(object, field), field.name, field.type);
    if (!object.$fields.has(key)) {
      const suffix = `->${field.name}:${field.type}`;
      for (const candidate of object.$fields.keys()) {
        if (candidate.endsWith(suffix)) { key = candidate; break; }
      }
    }
    object.$fields.set(key, value);
    const lp = object.$layoutParams;
    if (lp && (field.name === 'width' || field.name === 'height' || /Margin$/.test(field.name)) && typeof value === 'number') {
      lp[field.name] = value | 0;
    }
  }

  getSystemProperty(name) {
    const key = String(name);
    if (key === 'java.version') return '0';
    if (key === 'java.vendor') return 'apk.js';
    if (key === 'line.separator') return '\n';
    if (key === 'file.separator') return '/';
    if (key === 'os.name') return 'Linux';
    return null;
  }

  getStaticField(field) {
    const key = `${field.name}:${field.type}`;
    const visited = new Set();
    let descriptor = field.classDesc;
    while (descriptor && !visited.has(descriptor)) {
      visited.add(descriptor);
      const rc = this.registry.resolve(descriptor);
      if (!rc) break;
      this.ensureClassInitialized(rc);
      // 运行时写入的值优先：sput 与宿主 setStaticField 都落在这里，dex/native 类通用。
      if (rc.staticValues.has(key)) return rc.staticValues.get(key);
      if (rc.dexClass) {
        const entry = rc.dexClass.staticFields.find((e) => e.field.name === field.name && e.field.type === field.type);
        if (entry) {
          if (entry.value !== undefined) return entry.value;
          return defaultValueFor(field.type);
        }
      }
      const nativeEntry = this.nativeStaticField(rc, key, field.name);
      if (nativeEntry) return nativeEntry.value;
      descriptor = rc.superDescriptor;
    }
    return defaultValueFor(field.type);
  }

  /**
   * 读取原生类的静态字段表。框架里两种键都有：`名字:类型`（如 `VISIBLE:I`）与裸名，
   * 两种都认；`lazy` 值在首次读取时求值并回填。
   */
  nativeStaticField(rc, key, name) {
    const map = rc.nativeDef?.staticFields;
    if (!map) return null;
    const found = map.has(key) ? key : map.has(name) ? name : null;
    if (found === null) return null;
    const value = map.get(found);
    if (value && typeof value === 'object' && typeof value.lazy === 'function') {
      const created = value.lazy.call(null, this);
      map.set(found, created);
      return { value: created };
    }
    return { value };
  }

  _rcId(rc) {
    if (!this.__rcIds) this.__rcIds = new WeakMap();
    if (!this.__rcIds.has(rc)) this.__rcIds.set(rc, this.__rcIds.size ?? 0);
    return this.__rcIds.get(rc);
  }

  setStaticField(field, value) {
    const rc = this.registry.resolve(field.classDesc);
    this.ensureClassInitialized(rc);
    if (isObjectType(field.type) && typeof value === 'number') value = null;
    rc.staticValues.set(`${field.name}:${field.type}`, value);
  }

  getClassObject(descriptor) {
    if (!this.classObjects) this.classObjects = new Map();
    if (!this.classObjects.has(descriptor)) {
      // Class 对象描述的是“另一个类”，自身类型固定是 java.lang.Class。
      // dex 里解析出的类级注解要挂到 Class 对象上，Class.getAnnotation 依赖它。
      const runtimeClass = this.registry.resolve(descriptor);
      const peer = {
        $descriptor: descriptor,
        $nativeClass: 'Ljava/lang/Class;',
        $name: descriptorToName(descriptor),
        annotations: runtimeClass?.dexClass?.annotations || [],
      };
      this.classObjects.set(descriptor, peer);
    }
    return this.classObjects.get(descriptor);
  }

  ensureClassInitialized(runtimeClass) {
    if (!runtimeClass) return;
    if (runtimeClass.initialized || runtimeClass.initializing) return;
    runtimeClass.initializing = true;
    try {
      if (runtimeClass.superDescriptor) {
        const superClass = this.registry.resolve(runtimeClass.superDescriptor);
        this.ensureClassInitialized(superClass);
      }
      if (runtimeClass.dexClass) {
        const values = runtimeClass.dexClass.staticValues || [];
        runtimeClass.dexClass.staticFields.forEach((entry, index) => {
          const value = index < values.length ? this.convertStaticValue(values[index], entry.field.type) : undefined;
          runtimeClass.staticValues.set(`${entry.field.name}:${entry.field.type}`, value);
        });
        const clinit = runtimeClass.dexClass.findDeclaredMethod('<clinit>', '()V');
        if (clinit) this.executeMethod(clinit, null, []);
      }
      runtimeClass.initialized = true;
    } finally {
      runtimeClass.initializing = false;
    }
  }

  convertStaticValue(value, type) {
    if (value === null || value === undefined) return defaultValueFor(type);
    switch (type) {
      case 'J':
        return typeof value === 'bigint' ? value : BigInt(value);
      case 'F':
      case 'D':
        return Number(value);
      case 'Z':
        return Boolean(value);
      default:
        return value;
    }
  }

  seedActivityTitle(peer, descriptor) {
    if (!peer || peer.title) return;
    const manifest = this.apk?.manifest;
    if (!manifest) return;
    const application = manifest.findChild?.('application');
    if (!application) return;
    const desired = String(descriptor || '');
    const toFullName = (name) => (name && name.startsWith('.') ? `${this.packageName || ''}${name}` : name);
    let activityNode = null;
    for (const activity of application.findAll?.('activity') || []) {
      const name = toFullName(activity.getAttribute('android:name') || activity.getAttribute('name'));
      if (name && `L${String(name).replace(/\./g, '/')};` === desired) {
        activityNode = activity;
        break;
      }
    }
    const pick = (node) => {
      if (!node) return null;
      for (const key of ['android:label', 'label']) {
        const raw = node.getAttribute(key);
        if (raw !== null && raw !== undefined && raw !== '') return raw;
      }
      return null;
    };
    const raw = pick(activityNode) ?? pick(application);
    if (raw === null || raw === undefined) return;
    const resolveId = (id) => {
      try {
        const text = this.resources?.getString?.(id >>> 0);
        return text === undefined ? null : text;
      } catch (_) {
        return null;
      }
    };
    let title = null;
    if (typeof raw === 'object' && raw !== null && 'reference' in raw) {
      title = resolveId(raw.reference);
    } else if (typeof raw === 'number') {
      title = resolveId(raw);
    } else if (typeof raw === 'string') {
      const match = raw.match(/^@(0x[0-9a-f]+|\d+)$/i);
      title = match
        ? resolveId(match[1].startsWith('0x') ? parseInt(match[1], 16) : parseInt(match[1], 10))
        : raw;
    }
    if (title === null || title === undefined || String(title) === '') return;
    peer.title = String(title);
    peer.object?.$fields?.set?.('Landroid/app/Activity;->mTitle:Ljava/lang/CharSequence;', String(title));
  }

  presentActivity(activityObject, descriptor, intentObject) {
    const peer = this.registry.getPeer(activityObject, descriptor);
    if (!peer) return null;
    this.seedActivityTitle(peer, descriptor);
    if (intentObject) {
      peer.intent = intentObject;
      activityObject.$fields?.set('Landroid/app/Activity;->mIntent:Landroid/content/Intent;', intentObject);
    }
    peer.ensureWindow?.();
    const lifecycles = [
      ['onCreate', '(Landroid/os/Bundle;)V', [null]],
      ['onStart', '()V', []],
      ['onResume', '()V', []],
      ['onPostResume', '()V', []],
    ];
    for (const [name, proto, args] of lifecycles) {
      const resolution = this.findVirtual(descriptor, name, proto);
      if (!resolution) continue;
      try {
        this.invoke(
          { classDesc: descriptor, name, proto: { descriptor: proto, parameters: [], returnType: 'V' } },
          activityObject,
          args,
          'virtual'
        );
      } catch (err) {
        throw err;
      }
    }
    peer.relayout?.();
    this.screen?.invalidate?.();
    // 生命周期结束后记录 resumed：栈里其它 Activity 视为已离开前台。
    peer.$resumed = true;
    for (const other of this.activityStack || []) {
      if (other !== peer) other.$resumed = false;
    }
    return peer;
  }

  startActivity(intent, callerPeer = null, requestCode = -1, resultWho = null) {
    if (!intent) {
      this.throwException('Ljava/lang/NullPointerException;', 'startActivity 的 Intent 为空');
    }
    const target = intent.$peer || intent;
    const className = target.className || null;
    if (!className) {
      this.log('warn', 'Activity', 'startActivity 忽略未指定组件的 Intent');
      return null;
    }
    const targetPackage = target.packageName || this.packageName;
    if (targetPackage && this.packageName && targetPackage !== this.packageName) {
      this.throwException(
        'Landroid/content/ActivityNotFoundException;',
        `Unable to find explicit activity class {${targetPackage}/${className}}; have you declared this activity in your AndroidManifest.xml?`
      );
    }
    const descriptor = `L${className.replace(/\./g, '/')};`;
    const declaredClass = this.registry.findDexClass?.(descriptor) ?? (this.dex?.findClass ? this.dex.findClass(descriptor) : null);
    const isFrameworkClass = !!this.registry.nativeDefs?.has?.(descriptor);
    if (!declaredClass && !isFrameworkClass) {
      this.throwException(
        'Landroid/content/ActivityNotFoundException;',
        `Unable to find explicit activity class {${targetPackage}/${className}}; have you declared this activity in your AndroidManifest.xml?`
      );
    }
    const runtimeClass = this.registry.resolve(descriptor);
    if (typeof this.loadActivityTheme === 'function') {
      try {
        this.loadActivityTheme(descriptor);
      } catch {
        // 主题加载失败不影响 Activity 实例化
      }
    }
    if (!this.activityStack) this.activityStack = [];
    if (callerPeer) {
      this.savedState = callerPeer;
      if (this.activityStack[this.activityStack.length - 1] !== callerPeer) {
        this.activityStack.push(callerPeer);
      }
    }
    return this.runOnMainThread(() => {
      const activityObject = this.instantiate(descriptor, []);
      const peer = this.registry.getPeer(activityObject, descriptor);
      if (peer) {
        peer.$callerPeer = callerPeer || null;
        peer.$requestCode = requestCode | 0;
        peer.$resultWho = resultWho ?? null;
        peer.$resultCode = 0;
        peer.$resultData = null;
        peer.$resultDelivered = false;
        peer.$previousScreenDecor = this.screen?.decorView ?? null;
      }
      const previousActivity = this.activity;
      const previousDescriptor = this.activityDescriptor;
      this.activity = activityObject;
      this.activityDescriptor = descriptor;
      this.presentActivity(activityObject, descriptor, intent);
      if (previousActivity && previousActivity !== activityObject && this.registry.hasPeer(previousActivity)) {
        const previousPeer = this.registry.getPeer(previousActivity, previousDescriptor);
        if (previousPeer) previousPeer.$resumed = false;
      }
      return activityObject;
    });
  }

  throwException(descriptor, message) {
    const exception = this.allocateRawObject(descriptor);
    exception.$exceptionMessage = message;
    const rc = this.registry.resolve(descriptor);
    exception.$runtimeClass = rc;
    if (rc?.dexClass) {
      exception.$dexClass = rc.dexClass;
      const ctor = rc.dexClass.findDeclaredMethod('<init>', '(Ljava/lang/String;)V');
      if (ctor) {
        try {
          this.executeMethod(ctor, exception, [message]);
        } catch {
          // 构造异常对象失败时保留原始信息
        }
      }
    }
    throw new VMRuntimeError(exception, message);
  }

  throwJava(exception) {
    throw new VMRuntimeError(exception, exception?.$exceptionMessage || 'Java 异常');
  }

  resolveMethod(classDescriptor, name, proto, { isStatic = false } = {}) {
    const rc = this.registry.resolve(classDescriptor);
    if (!rc) return null;
    if (rc.dexClass) {
      const found = rc.dexClass.findDeclaredMethod(name, proto);
      if (found) return { kind: 'dex', method: found };
    }
    if (rc.nativeDef) {
      const fn = isStatic ? rc.nativeDef.findStaticMethod(name, proto) : rc.nativeDef.findInstanceMethod(name, proto);
      if (fn) return { kind: 'native', fn, def: rc.nativeDef };
    }
    return null;
  }

  findVirtual(classDescriptor, name, proto, { includeThis = true } = {}) {
    const visited = new Set();
    const walk = (descriptor) => {
      if (!descriptor || visited.has(descriptor)) return null;
      visited.add(descriptor);
      const rc = this.registry.resolve(descriptor);
      if (!rc) return null;
      if (rc.dexClass) {
        const found = rc.dexClass.findDeclaredMethod(name, proto);
        if (found && found.code) return { kind: 'dex', method: found };
      }
      if (rc.nativeDef) {
        const fn = rc.nativeDef.findInstanceMethod(name, proto);
        if (fn) return { kind: 'native', fn, def: rc.nativeDef };
      }
      if (includeThis) {
        for (const iface of rc.interfaces) {
          const result = this.findVirtual(iface, name, proto, { includeThis: false });
          if (result) return result;
        }
      }
      return rc.superDescriptor ? walk(rc.superDescriptor) : null;
    };
    return walk(classDescriptor);
  }

  findStatic(classDescriptor, name, proto) {
    const visited = new Set();
    const walk = (descriptor) => {
      if (!descriptor || visited.has(descriptor)) return null;
      visited.add(descriptor);
      const rc = this.registry.resolve(descriptor);
      if (!rc) return null;
      if (rc.dexClass) {
        const found = rc.dexClass.findDeclaredMethod(name, proto);
        if (found) return { kind: 'dex', method: found };
      }
      if (rc.nativeDef) {
        const fn = rc.nativeDef.findStaticMethod(name, proto);
        if (fn) return { kind: 'native', fn, def: rc.nativeDef };
      }
      return rc.superDescriptor ? walk(rc.superDescriptor) : null;
    };
    return walk(classDescriptor);
  }

  invoke(ref, receiver, args, mode = 'virtual', currentMethod = null) {
    return this._invoke(ref, receiver, args, mode, currentMethod);
  }

  /**
   * 方法调用主路径。Xposed 拦截挂在「解析完成之后、执行之前」，
   * 因此 dex 方法、native 方法、构造方法都能被 hook。
   */
  _invoke(ref, receiver, args, mode = 'virtual', currentMethod = null) {
    args = normalizeReferenceArgs(args, ref?.proto?.parameters);
    this.invocationCount++;
    // 调用计数只用于调试剖析（DBG_INVSTATS=1）；生产构建里这段会被摇掉。
    if (DBG.invokeStats) {
      if (!this._invokeStats) this._invokeStats = new Map();
      const statKey = (ref.classDesc || '?') + '.' + ref.name;
      this._invokeStats.set(statKey, (this._invokeStats.get(statKey) || 0) + 1);
    }
    if (this.invocationCount > 8_000_000) {
      const top = this._invokeStats
        ? [...this._invokeStats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k}=${v}`).join(', ')
        : '';
      throw new Error(`执行指令超限，疑似死循环: ${ref.classDesc}.${ref.name} | stack=${(this.methodStack || []).slice(-12).join(' <- ')} | top=${top}`);
    }
    let resolution = null;
    switch (mode) {
      case 'static':
        resolution = this.findStatic(ref.classDesc, ref.name, ref.proto.descriptor);
        break;
      case 'super': {
        const rc = currentMethod ? this.registry.resolve(currentMethod.classDesc) : null;
        const superDescriptor = rc?.superDescriptor;
        resolution = superDescriptor ? this.findVirtual(superDescriptor, ref.name, ref.proto.descriptor) : null;
        break;
      }
      case 'direct':
        resolution = this.resolveMethod(ref.classDesc, ref.name, ref.proto.descriptor, { isStatic: false });
        if (!resolution) {
          resolution = this.findVirtual(ref.classDesc, ref.name, ref.proto.descriptor);
        }
        break;
      case 'interface':
      case 'virtual':
      default: {
        if ((receiver === null || receiver === undefined) && ref.name !== '<init>' && ref.name !== '<clinit>') {
          if (DBG.npe) console.error('NPE530', ref.name, ref.classDesc, 'pc=' + this.currentPc, 'from', (this.methodStack||[]).slice(-3).join('<-'));
        this.throwException('Ljava/lang/NullPointerException;', `调用 ${ref.name} 时对象为空`);
        }
        let receiverDescriptor = receiver === null ? ref.classDesc : this.registry.classNameOf(receiver);
        if (!receiverDescriptor || receiverDescriptor === 'Ljava/lang/Object;') receiverDescriptor = ref.classDesc;
        resolution = this.findVirtual(receiverDescriptor, ref.name, ref.proto.descriptor);
        if (!resolution) {
          resolution = this.findVirtual(ref.classDesc, ref.name, ref.proto.descriptor);
        }
        break;
      }
    }
    if (!resolution) {
      const signature = `${descriptorToName(ref.classDesc)}.${ref.name}${ref.proto.descriptor}`;
      this._missingCount = (this._missingCount || 0) + 1;
      this.log('warn', 'vm', `未绑定方法，返回默认值: ${signature}`);
      if (DBG.missing && this.onMissingMethod) this.onMissingMethod(signature, ref, mode, receiver);
      return defaultValueFor(ref.proto.returnType);
    }
    if (this.xposed.active) {
      const entry = this.xposed.lookup(resolution, ref);
      if (entry) {
        const param = new MethodHookParam({
          method: methodInfoOf(resolution, mode, ref),
          thisObject: mode === 'static' ? null : receiver,
          args,
          isStatic: mode === 'static',
        });
        return this.xposed.run(entry, param, (nextArgs) => this._dispatchResolution(resolution, receiver, nextArgs, ref, mode));
      }
    }
    return this._dispatchResolution(resolution, receiver, args, ref, mode);
  }

  /** 真正执行一个已解析的方法（dex 解释执行或 native 宿主实现）。 */
  getNativeRuntime() {
    return ensureNativeRuntime(this);
  }

  _dispatchResolution(resolution, receiver, args, ref, mode) {
    let result;
    if (resolution.kind === 'dex') {
      const dexMethod = resolution.method;
      if ((dexMethod.accessFlags & 0x0100) !== 0 && !dexMethod.code) {
        if (mode === 'static') this.ensureClassInitialized(this.registry.resolve(dexMethod.classDesc));
        try {
          result = this.getNativeRuntime().invokeNativeMethod(dexMethod, receiver, args, mode);
        } catch (error) {
          if (error instanceof VMRuntimeError) throw error;
          if (error && error.nativeAbort) {
            throw new VMRuntimeError(null, `原生方法中止: ${dexMethod.name} (${error.message})`);
          }
          this.throwException('Ljava/lang/UnsatisfiedLinkError;', `原生方法执行失败 ${descriptorToName(dexMethod.classDesc)}.${dexMethod.name}: ${error.message}`);
        }
      } else {
        if (mode === 'static') this.ensureClassInitialized(this.registry.resolve(dexMethod.classDesc));
        result = this.executeMethod(dexMethod, mode === 'static' ? null : receiver, args);
      }
    } else {
      result = this.invokeNative(resolution, receiver, args, ref, mode);
    }
    // 构造 View 时记录传入的 Context，View.getContext() 必须返回它（而不是全局
    // contextObject），否则通过 getContext() 取 LayoutInflater 会拿不到
    // AppCompat/主题包装后的实例与 Factory2。
    if (ref?.name === '<init>' && receiver?.$peer?.view && args?.[0] && !receiver.$peer.context) {
      const contextDescriptor = this.registry.classNameOf(args[0]) || '';
      if (contextDescriptor.includes('Context') || contextDescriptor.includes('Activity;')) {
        receiver.$peer.context = args[0];
      }
    }
    return result;
  }

  decodeDoubleOperand(value) {
    if (typeof value !== 'bigint') return value;
    const raw = BigInt.asIntN(64, value);
    DOUBLE_BITS_VIEW.setBigInt64(0, raw);
    const decoded = DOUBLE_BITS_VIEW.getFloat64(0);
    if (Number.isFinite(decoded) && (decoded === 0 || Math.abs(decoded) >= 1e-300)) return decoded;
    return Number(raw);
  }

  decodeNativeArgs(ref, args) {
    const parameters = ref?.proto?.parameters;
    if (!Array.isArray(parameters) || !Array.isArray(args) || parameters.length !== args.length) return args;
    let changed = false;
    const out = args.slice();
    for (let i = 0; i < parameters.length; i++) {
      if (parameters[i] === 'D') {
        const value = out[i];
        if (typeof value !== 'bigint') continue;
        out[i] = this.decodeDoubleOperand(value);
        changed = true;
        continue;
      }
      if (parameters[i] !== 'F') continue;
      const value = out[i];
      if (typeof value !== 'number' || !Number.isInteger(value)) continue;
      out[i] = floatBitsToNumber(value);
      changed = true;
    }
    return changed ? out : args;
  }

  invokeNative(resolution, receiver, args, ref, mode) {
    const isStatic = mode === 'static';
    let self = null;
    if (!isStatic) {
      if (receiver === null || receiver === undefined) {
        if (DBG.npe) console.error('NPE', ref.name, 'ref=' + (ref.classDesc || '?'), 'args=' + (args?.length || 0), 'pc=' + this.currentPc, 'from', (this.methodStack||[]).slice(-8).join(' <- '));
        this.throwException('Ljava/lang/NullPointerException;', `调用 ${ref.name} 时对象为空`);
      }
      if (isJavaObject(receiver)) {
        self = this.registry.getPeer(receiver, resolution.def?.descriptor);
      } else {
        self = receiver;
      }
    }
    const themed = self?.$view?.$themeAttributes || self?.$themeAttributes || null;
    const swapTheme = themed && themed !== this.themeAttributes;
    const previousTheme = swapTheme ? this.themeAttributes : null;
    if (swapTheme) this.themeAttributes = themed;
    try {
      const decodedArgs = this.decodeNativeArgs(ref, args);
      const result = resolution.fn(self, decodedArgs, this, { ref, receiver, mode });
      return normalizeNativeResult(result, ref?.proto?.returnType);
    } catch (error) {
      if (error instanceof VMRuntimeError) throw error;
      if (error && (error.message === 'vm-thread-exit' || error.$apkjsThreadYield)) throw error;
      this.throwException('Ljava/lang/RuntimeException;', `${ref.name}: ${error.message}`);
    } finally {
      if (swapTheme) this.themeAttributes = previousTheme;
    }
  }

  invokeByName(name, proto, receiver, args, mode = 'virtual') {
    const descriptor = this.registry.classNameOf(receiver);
    const ref = { classDesc: descriptor, name, proto: { descriptor: proto, parameters: parseParameterDescriptors(proto), returnType: parseReturnDescriptor(proto) } };
    return this.invoke(ref, receiver, args, mode);
  }

  executeMethod(method, thisArg, args) {
    if (!method) throw new Error('方法不存在');
    if (!method.code) {
      this.throwException('Ljava/lang/AbstractMethodError;', `${descriptorToName(method.classDesc)}.${method.name}`);
    }
    if (this.frameDepth >= this.maxFrames) {
      this.throwException('Ljava/lang/StackOverflowError;', `调用层级超过 ${this.maxFrames}`);
    }
    this.frameDepth++;
    if (this.frameDepth === 1) this.invocationCount = 0;
    if (!this.methodStack) this.methodStack = [];
    this.methodStack.push(`${descriptorToName(method.classDesc)}.${method.name}`);
    const themed = thisArg?.$view?.$themeAttributes || thisArg?.$themeAttributes || null;
    const swapTheme = themed && themed !== this.themeAttributes;
    const previousTheme = swapTheme ? this.themeAttributes : null;
    if (swapTheme) this.themeAttributes = themed;
    try {
      return this.interpreter.execute(method, thisArg, args);
    } finally {
      if (swapTheme) this.themeAttributes = previousTheme;
      this.methodStack.pop();
      this.frameDepth--;
    }
  }

  instantiate(classDescriptor, args = []) {
    const rc = this.registry.resolve(classDescriptor);
    this.ensureClassInitialized(rc);
    const object = this.allocateObject(rc);
    const ctor = rc.dexClass?.findDeclaredMethod('<init>', descriptorOfArgs(args)) || null;
    if (ctor) {
      this.executeMethod(ctor, object, args);
    } else {
      const ref = {
        classDesc: classDescriptor,
        name: '<init>',
        proto: { descriptor: descriptorOfArgs(args), parameters: [], returnType: 'V' },
      };
      this.invoke(ref, object, args, 'direct');
    }
    return object;
  }

  displayObject() {
    if (!this._displayObject) {
      this._displayObject = this.wrapPeer({ constructor: { $descriptor: 'Landroid/view/Display;' } });
    }
    return this._displayObject;
  }

  wrapPeer(peer) {
    if (peer === null || peer === undefined) return null;
    if (isJavaObject(peer) || isJavaArray(peer)) return peer;
    if (peer.$object && isJavaObject(peer.$object)) return peer.$object;
    const descriptor = peer.constructor?.$descriptor || peer.$descriptor || 'Ljava/lang/Object;';
    const object = this.allocateObject(this.registry.resolve(descriptor));
    object.$peer = peer;
    object.$nativeClass = descriptor;
    peer.$object = object;
    return object;
  }

  toJavaString(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'string') return value;
    return stringify(value);
  }

  toStringValue(value) {
    return this.toJavaString(value);
  }

  identityHash(value) {
    return hashCode(value);
  }

  defaultValue(descriptor) {
    return defaultValueFor(descriptor);
  }

  isAssignable(from, to) {
    return this.registry.isAssignable(from, to);
  }

  invokeInterface(target, name, proto, args = []) {
    if (target === null || target === undefined) return null;
    if (typeof target === 'function') return target(...args);
    if (isJavaObject(target)) {
      const descriptor = target.$dexClass?.descriptor || target.$nativeClass || 'Ljava/lang/Object;';
      const ref = {
        classDesc: descriptor,
        name,
        proto: { descriptor: proto, parameters: parseParameterDescriptors(proto), returnType: parseReturnDescriptor(proto) },
      };
      return this.invoke(ref, target, args, 'interface');
    }
    if (typeof target[name] === 'function') return target[name](...args);
    return null;
  }

  runRunnable(runnable) {
    this.parkTicks = 0;
    if (runnable === null || runnable === undefined) return;
    if (typeof runnable === 'function') {
      runnable();
      return;
    }
    try {
      this.invokeInterface(runnable, 'run', '()V', []);
    } catch (error) {
      if (error && error.message === 'vm-thread-exit') return;
      throw error;
    } finally {
      this.__loopDepth = 0;
    }
  }

  invokeHandlerMessage(handler, message) {
    if (!handler) return;
    if (typeof handler === 'function') {
      handler(message);
      return;
    }
    this.invokeInterface(handler, 'handleMessage', '(Landroid/os/Message;)V', [message]);
  }

  get messageQueue() {
    return this._messageQueue || null;
  }

  set messageQueue(value) {
    this._messageQueue = value;
  }

  get handler() {
    return this._handler || null;
  }

  set handler(value) {
    this._handler = value;
  }

  get contextObject() {
    return this._contextObject || null;
  }

  set contextObject(value) {
    this._contextObject = value;
  }

  get applicationObject() {
    return this._applicationObject || null;
  }

  set applicationObject(value) {
    this._applicationObject = value;
  }

  get resourcesObject() {
    return this._resourcesObject || null;
  }

  set resourcesObject(value) {
    this._resourcesObject = value;
  }

  findMainActivity(manifest) {
    const application = manifest?.findChild('application');
    if (!application) return null;
    for (const activity of application.findAll('activity')) {
      const filters = activity.findAll('intent-filter');
      const isLauncher = filters.some((filter) => {
        const hasMain = filter.findAll('action').some((a) => (a.getAttribute('android:name') || a.getAttribute('name')) === 'android.intent.action.MAIN');
        const hasLauncher = filter.findAll('category').some((c) => (c.getAttribute('android:name') || c.getAttribute('name')) === 'android.intent.category.LAUNCHER');
        return hasMain && hasLauncher;
      });
      if (isLauncher) return activity;
    }
    return application.findAll('activity')[0] || null;
  }
}

function methodInfoOf(resolution, mode, ref) {
  if (resolution.kind === 'dex') {
    const method = resolution.method;
    return new XposedMethodInfo({
      descriptor: method.classDesc,
      name: method.name,
      proto: method.proto,
      isStatic: (method.accessFlags & 0x8) !== 0,
    });
  }
  const def = resolution.def;
  return new XposedMethodInfo({
    descriptor: def?.descriptor || ref?.classDesc || '',
    name: ref?.name || '',
    proto: ref?.proto || parseProtoDescriptor('()V'),
    isStatic: mode === 'static',
  });
}

function normalizeReferenceArgs(args, parameters) {
  if (!Array.isArray(args) || !Array.isArray(parameters) || args.length === 0) return args;
  let changed = false;
  const out = args.slice();
  for (let i = 0; i < out.length && i < parameters.length; i++) {
    const descriptor = parameters[i];
    if (!descriptor || (descriptor[0] !== 'L' && descriptor[0] !== '[')) continue;
    const value = out[i];
    if (typeof value === 'number' && value === 0) {
      out[i] = null;
      changed = true;
    }
  }
  return changed ? out : args;
}

const DOUBLE_BITS_VIEW = new DataView(new ArrayBuffer(8));

function normalizeNativeResult(result, returnType) {
  if (returnType === 'F') {
    if (typeof result === 'number') return numberToFloatBits(result);
    return 0;
  }
  if (returnType === 'Z') {
    if (result === true) return 1;
    if (result === false) return 0;
    return result;
  }
  return result;
}

export function descriptorOfArgs(args) {
  return `(${args.map((a) => descriptorOfValue(a)).join('')})V`;
}

export function descriptorOfValue(value) {
  if (value === null || value === undefined) return 'Ljava/lang/Object;';
  if (typeof value === 'string') return 'Ljava/lang/String;';
  if (typeof value === 'boolean') return 'Z';
  if (typeof value === 'bigint') return 'J';
  if (typeof value === 'number') return Number.isInteger(value) ? 'I' : 'F';
  if (isJavaArray(value)) return value.$type;
  if (isJavaObject(value)) return value.$dexClass?.descriptor || value.$nativeClass || 'Ljava/lang/Object;';
  return 'Ljava/lang/Object;';
}

export function parseParameterDescriptors(proto) {
  const inner = proto.slice(1, proto.lastIndexOf(')'));
  const result = [];
  let index = 0;
  while (index < inner.length) {
    const start = index;
    while (inner[index] === '[') index++;
    if (inner[index] === 'L') index = inner.indexOf(';', index) + 1;
    else index++;
    result.push(inner.slice(start, index));
  }
  return result;
}

export function parseReturnDescriptor(proto) {
  return proto.slice(proto.lastIndexOf(')') + 1);
}
