import { NativeClassDef } from '../runtime/class-registry.js';
import {
  defaultValueFor,
  floatBitsToNumber,
  hashCode,
  isJavaArray,
  isJavaObject,
  numberToFloatBits,
  stringify,
  toInt,
  toLong,
} from '../runtime/values.js';
import { descriptorToName, nameToDescriptor } from '../dex/dexfile.js';
import { parseBinaryXml } from '../res/axml.js';
import { matchesStateSpec } from './drawables.js';

export function nativeDef(descriptor, options = {}) {
  return new NativeClassDef(descriptor, options);
}

function collectionItems(value) {
  if (!value) return [];
  if (Array.isArray(value.items)) return value.items;
  if (Array.isArray(value.setItems)) return value.setItems;
  if (isJavaObject(value)) {
    const peer = value.$peer;
    if (peer) {
      if (Array.isArray(peer.items)) return peer.items;
      if (Array.isArray(peer.setItems)) return peer.setItems;
      if (Array.isArray(peer.list)) return peer.list;
    }
  }
  if (isJavaObject(value) && Array.isArray(value.$data)) return value.$data;
  return [];
}

function decodeUtf8Bytes(value, charset) {
  if (value === null || value === undefined) return '';
  const raw = Array.isArray(value.$data) ? value.$data : (Array.isArray(value) ? value : []);
  const bytes = Uint8Array.from(raw.map((b) => (typeof b === 'number' ? b : 0) & 0xff));
  const name = charset === null || charset === undefined ? 'UTF-8' : jsString(charset).toUpperCase();
  if (name.includes('ASCII') || name.includes('8859') || name.includes('LATIN')) {
    return Array.from(bytes).map((b) => String.fromCharCode(b)).join('');
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function jsString(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.$string === 'string') return value.$string;
  if (typeof value === 'object' && value.$nativeClass === 'Ljava/lang/Class;' && typeof value.$descriptor === 'string') {
    return `class ${value.$name || descriptorToName(value.$descriptor)}`;
  }
  if (isJavaObject(value)) {
    if (value.$string !== undefined) return value.$string;
    if (Array.isArray(value.$peer?.parts)) return value.$peer.parts.join('');
    if (value.$peer && typeof value.$peer.text === 'string') return value.$peer.text;
    if (value.$peer && typeof value.$peer.toString === 'function' && value.$peer.toString !== Object.prototype.toString) {
      const result = value.$peer.toString();
      if (typeof result === 'string') return result;
    }
  }
  if (isJavaArray(value)) {
    if (value.$type === '[C') return value.$data.map((c) => String.fromCharCode(c & 0xffff)).join('');
    return stringify(value);
  }
  if (value && typeof value === 'object' && typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
    const result = value.toString();
    if (typeof result === 'string') return result;
  }
  return String(value);
}


function typeDescriptorOf(klass) {
  if (klass === null || klass === undefined) return null;
  if (typeof klass === 'string') return klass;
  return klass.$descriptor || klass.$peer?.descriptor || null;
}

function paramDescriptorList(paramTypes) {
  if (!isJavaArray(paramTypes)) return [];
  return paramTypes.$data.map((item) => typeDescriptorOf(item)).filter(Boolean);
}

function protoDescriptorOf(name, paramTypes) {
  const params = paramDescriptorList(paramTypes).join('');
  return `(${params})V`;
}

function matchParameters(method, paramTypes) {
  const expected = paramDescriptorList(paramTypes);
  if (!expected.length) return true;
  const actual = method.proto?.parameters || [];
  if (actual.length !== expected.length) return false;
  return expected.every((descriptor, index) => descriptor === actual[index]);
}

function matchParametersLoose(method, expected) {
  if (!expected.length) return true;
  const actual = method.proto?.parameters || [];
  if (actual.length !== expected.length) return false;
  return expected.every((descriptor, index) => descriptor === actual[index]);
}

function reflectArray(vm, elementDescriptor, arrayDescriptor, items) {
  const array = vm.newArray(arrayDescriptor, items.length, null);
  items.forEach((item, index) => {
    array.$data[index] = item;
  });
  return array;
}

function makeMethodObject(vm, classDescriptor, method) {
  const object = vm.allocateRawObject('Ljava/lang/reflect/Method;');
  object.$peer = {
    name: method.name,
    classDesc: method.classDesc || classDescriptor,
    proto: method.proto,
    $target: method,
    isNative: !!method.nativeFn,
    annotations: method.annotations || [],
    accessible: false,
  };
  return object;
}

/** 把注解项转成运行时对象：accessor 由注解类的 decl 方法签名动态生成。 */
export function annotationObject(vm, annotation) {
  const descriptor = annotation.type;
  const rc = vm.registry.resolve(descriptor);
  if (!rc?.nativeDef) {
    const methods = {
      'annotationType()Ljava/lang/Class;': (_self, _args, innerVm) => innerVm.getClassObject(descriptor),
      'toString()Ljava/lang/String;': () => `${descriptorToName(descriptor)}(${JSON.stringify(annotation.values)})`,
      'hashCode()I': () => 0,
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return peer?.annotationType === descriptor ? 1 : 0;
      },
    };
    const declared = [...(rc?.dexClass?.directMethods || []), ...(rc?.dexClass?.virtualMethods || [])];
    for (const method of declared) {
      if (!method.proto || method.name.startsWith('<')) continue;
      const key = `${method.name}${method.proto.descriptor}`;
      if (methods[key]) continue;
      methods[key] = (_self, _args, innerVm) => {
        const value = annotation.values?.[method.name];
        if (typeof value === 'string') {
          const match = /^(L[^;]+;)->([^:]+):(.+)$/.exec(value);
          if (match) {
            return innerVm.getStaticField({ classDesc: match[1], name: match[2], type: match[3] });
          }
        }
        return value === undefined ? defaultValueFor(method.proto.returnType) : value;
      };
    }
    vm.registry.registerNative(nativeDef(descriptor, { super: 'Ljava/lang/Object;', methods }));
  }
  const object = vm.allocateRawObject(descriptor);
  object.$peer = { annotationType: descriptor, values: annotation.values || {} };
  return object;
}

function makeFieldObject(vm, field, classDescriptor, isStatic, accessFlags) {
  const object = vm.allocateRawObject('Ljava/lang/reflect/Field;');
  const flags = typeof accessFlags === 'number' ? accessFlags : field.accessFlags;
  object.$peer = {
    name: field.name,
    classDesc: field.classDesc || classDescriptor,
    type: field.type,
    isStatic: !!isStatic,
    // 反射库（kotlinx.serialization 等）依赖 Modifier 判断 static/transient/synthetic。
    modifiers: typeof flags === 'number' ? flags : (0x1 | (isStatic ? 0x8 : 0)),
    accessible: false,
  };
  return object;
}

function makeConstructorObject(vm, classDescriptor, method) {
  const object = vm.allocateRawObject('Ljava/lang/reflect/Constructor;');
  object.$peer = {
    name: '<init>',
    classDesc: classDescriptor,
    proto: method.proto,
    $target: method,
    accessible: false,
  };
  return object;
}

function walkClassChain(vm, classDescriptor, declaredOnly, visit) {
  const visited = new Set();
  let current = classDescriptor;
  let first = true;
  while (current && !visited.has(current)) {
    visited.add(current);
    const rc = vm.registry.resolve(current);
    if (!rc) break;
    if (visit(rc, current) === false) break;
    if (declaredOnly) break;
    if (first) {
      first = false;
      for (const iface of rc.interfaces || []) {
        const ifaceRc = vm.registry.resolve(iface);
        if (ifaceRc?.dexClass) {
          for (const method of ifaceRc.dexClass.methods || []) visit(ifaceRc, iface, method);
        }
      }
    }
    current = rc.superDescriptor;
  }
}

function collectFields(vm, classDescriptor, { declaredOnly }) {
  const result = [];
  const seen = new Set();
  walkClassChain(vm, classDescriptor, declaredOnly, (rc, descriptor) => {
    if (rc.dexClass) {
      for (const entry of rc.dexClass.staticFields || []) {
        const field = entry.field || entry;
        const key = `${field.name}:${field.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(makeFieldObject(vm, field, descriptor, true, entry.accessFlags));
      }
      for (const entry of rc.dexClass.instanceFields || []) {
        const field = entry.field || entry;
        const key = `${field.name}:${field.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(makeFieldObject(vm, field, descriptor, false, entry.accessFlags));
      }
    }
    if (rc.nativeDef) {
      for (const key of rc.nativeDef.staticFields?.keys?.() || []) {
        const [name, type] = key.split(':');
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(makeFieldObject(vm, { classDesc: descriptor, name, type }, descriptor, true));
      }
      for (const key of rc.nativeDef.instanceFields?.keys?.() || []) {
        const [name, type] = key.split(':');
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(makeFieldObject(vm, { classDesc: descriptor, name, type }, descriptor, false));
      }
    }
  });
  return result;
}

function splitNativeKey(key) {
  const index = key.indexOf('(');
  if (index < 0) return { name: key, proto: '()V' };
  return { name: key.slice(0, index), proto: key.slice(index) };
}

function collectMethods(vm, classDescriptor, { declaredOnly }) {
  const result = [];
  const seen = new Set();
  walkClassChain(vm, classDescriptor, declaredOnly, (rc, descriptor) => {
    if (rc.dexClass) {
      const declared = [...(rc.dexClass.virtualMethods || []), ...(rc.dexClass.directMethods || [])];
      for (const method of declared) {
        if (method.name === '<init>' || method.name === '<clinit>') continue;
        const key = `${method.name}${method.proto?.descriptor || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(makeMethodObject(vm, descriptor, method));
      }
    }
    if (rc.nativeDef) {
      for (const [rawKey, fn] of rc.nativeDef.methods || []) {
        const { name, proto } = splitNativeKey(rawKey);
        if (name === '<init>' || name === '<clinit>') continue;
        const key = `${name}${proto}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const synthetic = {
          classDesc: descriptor,
          name,
          proto: { descriptor: proto, parameters: parseProtoParameters(proto), returnType: parseProtoReturn(proto) },
          accessFlags: 1,
          nativeFn: fn,
        };
        result.push(makeMethodObject(vm, descriptor, synthetic));
      }
      for (const [rawKey, fn] of rc.nativeDef.staticMethods || []) {
        const { name, proto } = splitNativeKey(rawKey);
        if (name === '<init>' || name === '<clinit>') continue;
        const key = `${name}${proto}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const synthetic = {
          classDesc: descriptor,
          name,
          proto: { descriptor: proto, parameters: parseProtoParameters(proto), returnType: parseProtoReturn(proto) },
          accessFlags: 1,
          nativeFn: fn,
          isStatic: true,
        };
        result.push(makeMethodObject(vm, descriptor, synthetic));
      }
    }
  });
  return result;
}

function parseProtoParameters(descriptor) {
  const inner = descriptor.slice(1, descriptor.lastIndexOf(')'));
  const params = [];
  let index = 0;
  while (index < inner.length) {
    const start = index;
    while (inner[index] === '[') index += 1;
    if (inner[index] === 'L') {
      const end = inner.indexOf(';', index);
      index = end < 0 ? inner.length : end + 1;
    } else {
      index += 1;
    }
    params.push(inner.slice(start, index));
  }
  return params;
}

function parseProtoReturn(descriptor) {
  const tail = descriptor.slice(descriptor.lastIndexOf(')') + 1);
  return tail || 'V';
}

function collectConstructors(vm, classDescriptor, { declaredOnly }) {
  const result = [];
  walkClassChain(vm, classDescriptor, declaredOnly, (rc, descriptor) => {
    if (!rc.dexClass) return;
    for (const method of rc.dexClass.directMethods || []) {
      if (method.name !== '<init>') continue;
      result.push(makeConstructorObject(vm, descriptor, method));
    }
  });
  return result;
}

function findMethod(vm, classDescriptor, name, paramTypes, { declaredOnly }) {
  const methodName = jsString(name);
  const expected = paramDescriptorList(paramTypes);
  const candidates = collectMethods(vm, classDescriptor, { declaredOnly });
  for (const candidate of candidates) {
    const peer = candidate.$peer;
    if (peer.name !== methodName) continue;
    if (!matchParametersLoose(peer.$target, expected)) continue;
    return candidate;
  }
  return null;
}

function findField(vm, classDescriptor, name, { declaredOnly }) {
  const fieldName = jsString(name);
  const fields = collectFields(vm, classDescriptor, { declaredOnly });
  return fields.find((field) => field.$peer?.name === fieldName) || null;
}

function findConstructor(vm, classDescriptor, paramTypes, { declaredOnly }) {
  const expected = paramDescriptorList(paramTypes);
  const constructors = collectConstructors(vm, classDescriptor, { declaredOnly });
  for (const candidate of constructors) {
    if (matchParametersLoose(candidate.$peer?.$target, expected)) return candidate;
  }
  return null;
}

function javaArrayToJs(array) {
  if (!isJavaArray(array)) return [];
  return array.$data.map((item) => jsString(item));
}

function peerClass(fn, fields = {}) {
  return class {
    constructor(vm, object) {
      this.vm = vm;
      this.$object = object;
      Object.assign(this, fields);
      fn.call(this, vm, object);
    }
  };
}

/** 组装 FieldUpdater 反射字段描述符（owner 来自 Class 参数）。 */
function updaterField(self, type) {
  return { classDesc: self.$owner ?? 'Ljava/lang/Object;', name: self.$fieldName, type: self.$fieldType ?? type };
}

/** 读取 FieldUpdater 绑定的实例字段（目标对象为空时按 AOSP 抛 NPE）。 */
function updaterReadField(vm, self, object, type) {
  if (object === null || object === undefined) {
    vm.throwException('Ljava/lang/NullPointerException;', 'updater target is null');
  }
  return vm.getField(object, updaterField(self, type));
}

/** 写入 FieldUpdater 绑定的实例字段。 */
function updaterWriteField(vm, self, object, value, type) {
  if (object === null || object === undefined) {
    vm.throwException('Ljava/lang/NullPointerException;', 'updater target is null');
  }
  vm.setField(object, updaterField(self, type), value);
}

/** 创建 FieldUpdater 宿主对象，记录目标类与字段名。 */
function makeFieldUpdater(vm, descriptor, tclass, fieldName, valueType = null) {
  const updater = vm.allocateRawObject(descriptor);
  updater.$peer = {
    $owner: tclass?.$descriptor ?? tclass?.$peer?.$descriptor ?? 'Ljava/lang/Object;',
    $fieldName: jsString(fieldName),
    $fieldType: valueType,
  };
  return updater;
}

function refsEqual(a, b) {
  if (a === b) return true;
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return true;
  if (aNull || bNull) {
    const other = aNull ? b : a;
    if (typeof other === 'number') return (other | 0) === 0 && !Number.isInteger(other) === false && (other === 0 || other === 0.0);
    if (isJavaObject(other) && other.$peer && (other.$peer.value === 0 || other.$peer.value === undefined || other.$peer.value === null)) return true;
    return false;
  }
  if (isJavaObject(a) && isJavaObject(b)) {
    if (a === b) return true;
    const av = a.$peer && a.$peer.value;
    const bv = b.$peer && b.$peer.value;
    if (av !== undefined || bv !== undefined) return av === bv;
    return false;
  }
  if (isJavaObject(a) || isJavaObject(b)) {
    const obj = isJavaObject(a) ? a : b;
    const raw = isJavaObject(a) ? b : a;
    if (obj.$peer && obj.$peer.value !== undefined) return obj.$peer.value === raw;
    return false;
  }
  return false;
}

function describeV(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undef';
  if (typeof v !== 'object') return typeof v + ':' + v;
  return (v.$descriptor || 'obj') + '#' + (v.__id ??= ++describeV.c);
}
describeV.c = 0;

function classOverridesMethod(vm, value, name, proto) {
  const descriptor = vm?.registry?.classNameOf?.(value);
  if (!descriptor || descriptor.length === 1) return false;
  const visited = new Set();
  let current = descriptor;
  while (current && current !== 'Ljava/lang/Object;' && !visited.has(current)) {
    visited.add(current);
    const rc = vm.registry.resolve(current);
    if (!rc) return false;
    if (rc.dexClass) {
      const methods = [...(rc.dexClass.virtualMethods || []), ...(rc.dexClass.directMethods || [])];
      if (methods.some((method) => method.name === name && method.proto?.descriptor === proto)) return true;
    }
    if (rc.nativeDef?.methods?.has(name + proto)) return true;
    current = rc.superDescriptor;
  }
  return false;
}

function mapKey(value, vm) {
  if (value === null || value === undefined) return 'null:';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int:' + (value | 0) : 'num:' + value;
  if (typeof value === 'string') return 'str:' + value;
  if (typeof value === 'boolean') return 'bool:' + value;
  if (isJavaObject(value)) {
    const peer = value.$peer;
    if (value.$string !== undefined) return 'str:' + value.$string;
    if (peer && peer.$string !== undefined) return 'str:' + peer.$string;
    if (peer && peer.value !== undefined && typeof peer.value !== 'object') return 'num:' + peer.value;
    // 覆写了 hashCode 的类需要按 Java 值语义比较（equals），不能靠身份键，
    // 也不能靠 toString（很多等值类并不覆写 toString，默认实现带身份哈希）。
    // mapKey 只给出身份槽位，真正的等值查找由 findValueSlot 用 equals 完成。
    if (peer && typeof peer.toString === 'function') {
      const text = peer.toString();
      if (typeof text === 'string' && text !== '[object Object]') return 'str:' + text;
    }
    return 'ref:' + (value.__mapId ??= ++mapKeyCounter);
  }
  if (isJavaArray(value)) return 'array:' + stringify(value);
  if (typeof value === 'object') {
    const text = String(value);
    if (text !== '[object Object]') return 'str:' + text;
    return 'ref:' + (value.__mapId ??= ++mapKeyCounter);
  }
  return 'str:' + String(value);
}
let mapKeyCounter = 0;

/**
 * 值语义对象的等值查找：Java 的 HashMap 用 hashCode + equals 定位键。
 * 只覆写 hashCode 不覆写 toString 的类（Firebase 的 Qualified 就是典型）
 * 用身份键会查不到「本应相等」的另一个实例，表现为依赖边丢失、
 * 拓扑排序提前结束、最后被误判成循环依赖。
 */
function findValueSlot(self, key, vm) {
  if (!vm || !isJavaObject(key) || !self.rawKeys || self.rawKeys.size === 0) return null;
  const overrides = classOverridesMethod(vm, key, 'hashCode', '()I');
  if (!overrides) return null;
  for (const [slot, raw] of self.rawKeys) {
    if (raw === key) return slot;
    if (!isJavaObject(raw)) continue;
    try {
      // dex 里返回 Z 的方法给的是数字 1/0，不能只认布尔 true。
      if (vm.invokeByName('equals', '(Ljava/lang/Object;)Z', key, [raw])) return slot;
    } catch (_error) {
      // equals 抛错按不相等处理，避免把宿主异常带进 Map 语义。
    }
  }
  return null;
}

/**
 * Set 与 Map 一样要按 Java 语义比较：只覆写 hashCode/equals 的值对象（如
 * Firebase 的 Qualified）必须用 dex 的 equals 查找，否则「同一个接口的另一个实例」
 * 会被当成新元素，依赖解析就会误报缺依赖。
 */
function findSetIndex(self, value, vm) {
  const items = self.setItems || [];
  if (!vm || !isJavaObject(value) || !classOverridesMethod(vm, value, 'hashCode', '()I')) {
    return items.indexOf(value);
  }
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item === value) return index;
    if (!isJavaObject(item)) continue;
    try {
      // 同上：dex 的 equals 返回 1/0，按真假判断。
      if (vm.invokeByName('equals', '(Ljava/lang/Object;)Z', value, [item])) return index;
    } catch (_error) {
      // equals 抛错按不相等处理
    }
  }
  return -1;
}


/**
 * Class.forName：不存在的类必须抛 ClassNotFoundException。否则依赖「反射探测可选类」的库
 * （如生命周期库生成的 `<Observer>_LifecycleAdapter`、RxJava/AutoDispose 的反射适配器）
 * 会把不存在的类当成空壳类，随后在 getDeclaredConstructor 处拿到 NoSuchMethodException，
 * 被库包装成 RuntimeException 抛出。数组类型直接按描述符返回。
 */
function forNameClass(vm, name) {
  const text = typeof name === 'string' ? name : name?.$value ?? String(name ?? '');
  const descriptor = text.startsWith('L') || text.startsWith('[') ? text : `L${text.replace(/\./g, '/')};`;
  if (descriptor.startsWith('[')) return vm.getClassObject(descriptor);
  const known = vm.registry.findDexClass(descriptor) || vm.registry.nativeDefs.get(descriptor);
  if (!known) vm.throwException('Ljava/lang/ClassNotFoundException;', descriptorToName(descriptor));
  return vm.getClassObject(descriptor);
}

export const JAVA_CORE_CLASSES = {
  'Ljava/lang/Object;': nativeDef('Ljava/lang/Object;', {
    super: null,
    methods: {
      '<init>()V': () => undefined,
      'toString()Ljava/lang/String;': (self) => (isJavaObject(self) ? `${self.$dexClass?.name || 'Object'}@${hashCode(self).toString(16)}` : String(self)),
      'equals(Ljava/lang/Object;)Z': (self, [other], _vm, ctx) => {
        const receiver = ctx?.receiver;
        const rv = receiver?.$view;
        const ov = other?.$view;
        const r = receiver === other || self === other
          || (!!receiver && !!receiver.$peer && receiver.$peer === other)
          || (!!rv && !!ov && rv === ov)
          || (!!self?.$object && self.$object === other)
          || (!!other?.$object && self === other.$object);
        return r;
      },
      'hashCode()I': (self) => hashCode(self),
      'getClass()Ljava/lang/Class;': (self, _args, vm) => vm.getClassObject(vm.registry.classNameOf(self.$object || self)),
      'clone()Ljava/lang/Object;': (self, _args, vm) => {
        if (isJavaArray(self)) {
          return vm.newArray(self.$type, self.$data.length, [...self.$data]);
        }
        if (isJavaObject(self)) {
          const copy = vm.allocateObject(self.$runtimeClass);
          if (self.$fields) for (const [key, value] of self.$fields) copy.$fields.set(key, value);
          copy.$nativeClass = self.$nativeClass;
          if (self.$peer) copy.$peer = { ...self.$peer };
          return copy;
        }
        return self;
      },
    },
  }),

  'Ljava/lang/reflect/Modifier;': nativeDef('Ljava/lang/reflect/Modifier;', {
    super: 'Ljava/lang/Object;',
    staticMethods: {
      'isPublic(I)Z': (_self, [flags]) => (toInt(flags) & 0x0001) !== 0,
      'isPrivate(I)Z': (_self, [flags]) => (toInt(flags) & 0x0002) !== 0,
      'isProtected(I)Z': (_self, [flags]) => (toInt(flags) & 0x0004) !== 0,
      'isStatic(I)Z': (_self, [flags]) => (toInt(flags) & 0x0008) !== 0,
      'isFinal(I)Z': (_self, [flags]) => (toInt(flags) & 0x0010) !== 0,
      'isSynchronized(I)Z': (_self, [flags]) => (toInt(flags) & 0x0020) !== 0,
      'isVolatile(I)Z': (_self, [flags]) => (toInt(flags) & 0x0040) !== 0,
      'isTransient(I)Z': (_self, [flags]) => (toInt(flags) & 0x0080) !== 0,
      'isNative(I)Z': (_self, [flags]) => (toInt(flags) & 0x0100) !== 0,
      'isInterface(I)Z': (_self, [flags]) => (toInt(flags) & 0x0200) !== 0,
      'isAbstract(I)Z': (_self, [flags]) => (toInt(flags) & 0x0400) !== 0,
      'isStrict(I)Z': (_self, [flags]) => (toInt(flags) & 0x0800) !== 0,
      'toString(I)Ljava/lang/String;': (_self, [flags]) => String(toInt(flags)),
    },
  }),
  'Ljava/lang/reflect/Constructor;': nativeDef('Ljava/lang/reflect/Constructor;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'newInstance([Ljava/lang/Object;)Ljava/lang/Object;': (self, [args], vm) => {
        const peer = self.$peer || self;
        if (!peer || !peer.classDesc) return null;
        const values = args?.$data ? [...args.$data] : [];
        const made = vm.instantiate(peer.classDesc, values);
        return made;
      },
      'getName()Ljava/lang/String;': (self) => descriptorToName((self.$peer || self)?.classDesc || ''),
      'getParameterTypes()[Ljava/lang/Class;': (self, _args, vm) => {
        const params = (self.$peer || self)?.proto?.parameters || [];
        const array = vm.newArray('[Ljava/lang/Class;', params.length, null);
        params.forEach((descriptor, index) => {
          array.$data[index] = vm.getClassObject(descriptor);
        });
        return array;
      },
      'setAccessible(Z)V': (self, [flag]) => {
        const peer = self.$peer || self;
        if (peer) peer.accessible = !!flag;
      },
      'isAccessible()Z': (self) => !!(self.$peer || self)?.accessible,
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        const a = self.$peer || self;
        const b = other?.$peer || other;
        return !!b && a?.classDesc === b?.classDesc && (a?.proto?.descriptor || '') === (b?.proto?.descriptor || '');
      },
    },
  }),
  'Ljava/lang/reflect/Method;': nativeDef('Ljava/lang/reflect/Method;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'invoke(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;': (self, [target, args], vm) => {
        const peer = self.$peer || self;
        if (!peer) return null;
        const values = args?.$data ? [...args.$data] : [];
        const targetMethod = peer.$target;
        if (!targetMethod) return null;
        if (targetMethod.nativeFn) {
          return targetMethod.nativeFn(targetMethod.isStatic ? null : (target ?? null), values, vm);
        }
        if (targetMethod.isStatic) return vm.executeMethod(targetMethod, null, values);
        return vm.executeMethod(targetMethod, target === null || target === undefined ? peer : target, values);
      },
      'getName()Ljava/lang/String;': (self) => (self.$peer || self)?.name || '',
      'getReturnType()Ljava/lang/Class;': (self, _args, vm) =>
        vm.getClassObject((self.$peer || self)?.proto?.returnType || 'Ljava/lang/Object;'),
      'getParameterTypes()[Ljava/lang/Class;': (self, _args, vm) => {
        const params = (self.$peer || self)?.proto?.parameters || [];
        const array = vm.newArray('[Ljava/lang/Class;', params.length, null);
        params.forEach((descriptor, index) => {
          array.$data[index] = vm.getClassObject(descriptor);
        });
        return array;
      },
      'setAccessible(Z)V': (self, [flag]) => {
        const peer = self.$peer || self;
        if (peer) peer.accessible = !!flag;
      },
      'isAccessible()Z': (self) => !!(self.$peer || self)?.accessible,
      'getModifiers()I': (self) => {
        const target = (self.$peer || self)?.$target;
        if (target?.accessFlags !== undefined) return target.accessFlags | 0;
        return 1;
      },
      'isBridge()Z': (self) => {
        const target = (self.$peer || self)?.$target;
        return ((target?.accessFlags || 0) & 0x40) !== 0 ? 1 : 0;
      },
      'getDeclaringClass()Ljava/lang/Class;': (self, _args, vm) =>
        vm.getClassObject((self.$peer || self)?.classDesc || 'Ljava/lang/Object;'),
      'getAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;': (self, [type], vm) => {
        const descriptor = type?.$descriptor || type?.$peer?.descriptor;
        const found = ((self.$peer || self)?.annotations || []).find((entry) => entry.type === descriptor);
        return found ? annotationObject(vm, found) : null;
      },
      'getAnnotations()[Ljava/lang/annotation/Annotation;': (self, _args, vm) => {
        const annotations = (self.$peer || self)?.annotations || [];
        return reflectArray(vm, 'Ljava/lang/annotation/Annotation;', '[Ljava/lang/annotation/Annotation;',
          annotations.map((entry) => annotationObject(vm, entry)));
      },
      'getDeclaredAnnotations()[Ljava/lang/annotation/Annotation;': (self, _args, vm) => {
        const annotations = (self.$peer || self)?.annotations || [];
        return reflectArray(vm, 'Ljava/lang/annotation/Annotation;', '[Ljava/lang/annotation/Annotation;',
          annotations.map((entry) => annotationObject(vm, entry)));
      },
      'isAnnotationPresent(Ljava/lang/Class;)Z': (self, [type]) => {
        const descriptor = type?.$descriptor || type?.$peer?.descriptor;
        return ((self.$peer || self)?.annotations || []).some((entry) => entry.type === descriptor) ? 1 : 0;
      },
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        const a = self.$peer || self;
        const b = other?.$peer || other;
        return !!b && a?.name === b?.name && (a?.classDesc || '') === (b?.classDesc || '');
      },
    },
  }),
  'Ljava/lang/reflect/Field;': nativeDef('Ljava/lang/reflect/Field;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'getName()Ljava/lang/String;': (self) => (self.$peer || self)?.name || '',
      'getType()Ljava/lang/Class;': (self, _args, vm) => vm.getClassObject((self.$peer || self)?.type || 'Ljava/lang/Object;'),
      'get(Ljava/lang/Object;)Ljava/lang/Object;': (self, [target], vm) => {
        const peer = self.$peer || self;
        if (!peer?.classDesc) return null;
        if (peer.isStatic) {
          return vm.getStaticField({ classDesc: peer.classDesc, name: peer.name, type: peer.type });
        }
        return vm.getField(target, { classDesc: peer.classDesc, name: peer.name, type: peer.type });
      },
      'set(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [target, value], vm) => {
        const peer = self.$peer || self;
        if (!peer?.classDesc) return;
        if (peer.isStatic) {
          vm.setStaticField({ classDesc: peer.classDesc, name: peer.name, type: peer.type }, value);
          return;
        }
        vm.setField(target, { classDesc: peer.classDesc, name: peer.name, type: peer.type }, value);
      },
      'setAccessible(Z)V': (self, [flag]) => {
        const peer = self.$peer || self;
        if (peer) peer.accessible = !!flag;
      },
      'isAccessible()Z': (self) => !!(self.$peer || self)?.accessible,
      'getModifiers()I': (self) => (self.$peer || self)?.modifiers ?? 1,
    },
  }),
  'Ljava/lang/Package;': nativeDef('Ljava/lang/Package;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'getName()Ljava/lang/String;': (self) => self?.$name || '',
    },
  }),
  'Ljava/lang/Class;': nativeDef('Ljava/lang/Class;', {
    super: 'Ljava/lang/Object;',
    // java.lang.Class 实现了 Type/GenericDeclaration/AnnotatedElement，反射代码依赖这些接口。
    interfaces: ['Ljava/lang/reflect/Type;', 'Ljava/lang/reflect/GenericDeclaration;', 'Ljava/lang/reflect/AnnotatedElement;'],
    staticMethods: {
      'forName(Ljava/lang/String;)Ljava/lang/Class;': (self, [name], vm) => forNameClass(vm, name),
      'forName(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;': (self, [name], vm) => forNameClass(vm, name),
    },
    methods: {
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        if (self === other) return true;
        if (!other || typeof other !== 'object') return false;
        const left = self.$descriptor;
        const right = other.$descriptor;
        return !!left && left === right;
      },
      'hashCode()I': (self) => hashCode(self.$descriptor || ''),
      'toString()Ljava/lang/String;': (self) => `class ${self.$name || descriptorToName(self.$descriptor || '')}`,
      'getName()Ljava/lang/String;': (self) => self.$name || descriptorToName(self.$descriptor || ''),
      'getCanonicalName()Ljava/lang/String;': (self) => self.$name || descriptorToName(self.$descriptor || ''),
      'getSimpleName()Ljava/lang/String;': (self) => {
        const full = self.$name || descriptorToName(self.$descriptor || '');
        const simple = full.split('.').filter(Boolean).pop() || full;
        return simple.split('$').pop();
      },
      'getTypeName()Ljava/lang/String;': (self) => self.$name || descriptorToName(self.$descriptor || ''),
      'getClassLoader()Ljava/lang/ClassLoader;': (_self, _args, vm) => {
        if (!vm) return null;
        if (!vm.__classLoaderPeer) {
          vm.__classLoaderPeer = { $descriptor: 'Ljava/lang/ClassLoader;', $name: 'java.lang.ClassLoader' };
        }
        return vm.__classLoaderPeer;
      },
      'asSubclass(Ljava/lang/Class;)Ljava/lang/Class;': (self) => self,
      'getPackage()Ljava/lang/Package;': (self, _args, vm) => {
        if (!vm?.allocateRawObject) return null;
        const full = self.$name || descriptorToName(self.$descriptor || '');
        const index = full.lastIndexOf('.');
        const pkg = vm.allocateRawObject('Ljava/lang/Package;');
        if (pkg) pkg.$name = index < 0 ? '' : full.slice(0, index);
        return pkg;
      },
      'getPackageName()Ljava/lang/String;': (self) => {
        const full = self.$name || descriptorToName(self.$descriptor || '');
        const index = full.lastIndexOf('.');
        return index < 0 ? '' : full.slice(0, index);
      },
      'getModifiers()I': (self, _args, vm) => {
        const rc = vm?.registry?.resolve(self.$descriptor);
        if (rc?.dexClass && typeof rc.dexClass.accessFlags === 'number') return rc.dexClass.accessFlags;
        return 1;
      },
      'isInterface()Z': (self, _args, vm) => {
        const rc = vm?.registry?.resolve(self.$descriptor);
        return !!(rc?.dexClass && (rc.dexClass.accessFlags & 0x0200) !== 0);
      },
      'isAnnotation()Z': (self, _args, vm) => {
        const rc = vm?.registry?.resolve(self.$descriptor);
        return !!(rc?.dexClass && (rc.dexClass.accessFlags & 0x2000) !== 0);
      },
      'isArray()Z': (self) => (self.$descriptor || '').startsWith('['),
      'isPrimitive()Z': () => false,
      'isEnum()Z': () => false,
      'isAnonymousClass()Z': (self) => /^\d+$/.test((self.$name || '').split('$').pop() || ''),
      'isLocalClass()Z': () => false,
      'isMemberClass()Z': (self) => (self.$name || '').includes('$'),
      'getSuperclass()Ljava/lang/Class;': (self, _args, vm) => {
        const rc = vm.registry.resolve(self.$descriptor);
        return rc?.superDescriptor ? vm.getClassObject(rc.superDescriptor) : null;
      },
      'getInterfaces()[Ljava/lang/Class;': (self, _args, vm) => {
        const rc = vm.registry.resolve(self.$descriptor);
        const descriptors = rc?.interfaces || [];
        const array = vm.newArray('[Ljava/lang/Class;', descriptors.length, null);
        descriptors.forEach((descriptor, index) => {
          array.$data[index] = vm.getClassObject(descriptor);
        });
        return array;
      },
      'getDeclaredFields()[Ljava/lang/reflect/Field;': (self, _args, vm) => {
        const fields = collectFields(vm, self.$descriptor, { declaredOnly: true });
        return reflectArray(vm, 'Ljava/lang/reflect/Field;', '[Ljava/lang/reflect/Field;', fields);
      },
      'getFields()[Ljava/lang/reflect/Field;': (self, _args, vm) => {
        const fields = collectFields(vm, self.$descriptor, { declaredOnly: false });
        return reflectArray(vm, 'Ljava/lang/reflect/Field;', '[Ljava/lang/reflect/Field;', fields);
      },
      'getDeclaredMethods()[Ljava/lang/reflect/Method;': (self, _args, vm) => {
        const methods = collectMethods(vm, self.$descriptor, { declaredOnly: true });
        return reflectArray(vm, 'Ljava/lang/reflect/Method;', '[Ljava/lang/reflect/Method;', methods);
      },
      'getMethods()[Ljava/lang/reflect/Method;': (self, _args, vm) => {
        const methods = collectMethods(vm, self.$descriptor, { declaredOnly: false });
        return reflectArray(vm, 'Ljava/lang/reflect/Method;', '[Ljava/lang/reflect/Method;', methods);
      },
      'getDeclaredConstructors()[Ljava/lang/reflect/Constructor;': (self, _args, vm) => {
        const constructors = collectConstructors(vm, self.$descriptor, { declaredOnly: true });
        return reflectArray(vm, 'Ljava/lang/reflect/Constructor;', '[Ljava/lang/reflect/Constructor;', constructors);
      },
      'getConstructors()[Ljava/lang/reflect/Constructor;': (self, _args, vm) => {
        const constructors = collectConstructors(vm, self.$descriptor, { declaredOnly: false });
        return reflectArray(vm, 'Ljava/lang/reflect/Constructor;', '[Ljava/lang/reflect/Constructor;', constructors);
      },
      'getConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;': (self, [paramTypes], vm) => {
        const result = findConstructor(vm, self.$descriptor, paramTypes, { declaredOnly: true });
        if (!result) {
          vm.throwException('Ljava/lang/NoSuchMethodException;',
            `${descriptorToName(self.$descriptor || '')}${protoDescriptorOf('<init>', paramTypes)}`);
        }
        return result;
      },
      'getDeclaredConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;': (self, [paramTypes], vm) => {
        const result = findConstructor(vm, self.$descriptor, paramTypes, { declaredOnly: true });
        if (!result) {
          vm.throwException('Ljava/lang/NoSuchMethodException;',
            `${descriptorToName(self.$descriptor || '')}${protoDescriptorOf('<init>', paramTypes)}`);
        }
        return result;
      },
      'getMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;': (self, [name, paramTypes], vm) => {
        const found = findMethod(vm, self.$descriptor, name, paramTypes, { declaredOnly: false, isStatic: false });
        if (!found) {
          vm.throwException('Ljava/lang/NoSuchMethodException;',
            `${descriptorToName(self.$descriptor || '')}.${jsString(name)}${protoDescriptorOf(name, paramTypes)}`);
        }
        return found;
      },
      'getDeclaredMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;': (self, [name, paramTypes], vm) => {
        const found = findMethod(vm, self.$descriptor, name, paramTypes, { declaredOnly: true, isStatic: false });
        if (!found) {
          vm.throwException('Ljava/lang/NoSuchMethodException;',
            `${descriptorToName(self.$descriptor || '')}.${jsString(name)}${protoDescriptorOf(name, paramTypes)}`);
        }
        return found;
      },
      'getField(Ljava/lang/String;)Ljava/lang/reflect/Field;': (self, [name], vm) => {
        const found = findField(vm, self.$descriptor, name, { declaredOnly: false });
        if (!found) {
          vm.throwException('Ljava/lang/NoSuchFieldException;',
            `${descriptorToName(self.$descriptor || '')}.${jsString(name)}`);
        }
        return found;
      },
      'getDeclaredField(Ljava/lang/String;)Ljava/lang/reflect/Field;': (self, [name], vm) => {
        const found = findField(vm, self.$descriptor, name, { declaredOnly: true });
        if (!found) {
          vm.throwException('Ljava/lang/NoSuchFieldException;',
            `${descriptorToName(self.$descriptor || '')}.${jsString(name)}`);
        }
        return found;
      },
      'newInstance()Ljava/lang/Object;': (self, _args, vm) => {
        if (!self.$descriptor) return null;
        return vm.instantiate(self.$descriptor, []);
      },
      'isAssignableFrom(Ljava/lang/Class;)Z': (self, [other], vm) => {
        const otherDescriptor = other?.$descriptor;
        if (!self.$descriptor || !otherDescriptor) return false;
        return vm.registry.isAssignable(otherDescriptor, self.$descriptor);
      },
      'isInstance(Ljava/lang/Object;)Z': (self, [value], vm) => {
        if (!self.$descriptor) return false;
        return vm.registry.instanceOf(value, self.$descriptor);
      },
      'cast(Ljava/lang/Object;)Ljava/lang/Object;': (self, [value], vm) => {
        if (value === null) return null;
        if (!self.$descriptor) return value;
        return vm.registry.checkCast(value, self.$descriptor);
      },
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        if (other === null || other === undefined) return false;
        return (self.$descriptor || '') === (other.$descriptor || '');
      },
      'hashCode()I': (self) => hashCode(self.$name || self.$descriptor || ''),
      'toString()Ljava/lang/String;': (self) => `class ${self.$name || descriptorToName(self.$descriptor || '')}`,
    },
  }),

  'Ljava/lang/CharSequence;': nativeDef('Ljava/lang/CharSequence;', { super: null }),

  'Ljava/lang/Runnable;': nativeDef('Ljava/lang/Runnable;', { super: null }),

  'Ljava/lang/Throwable;': nativeDef('Ljava/lang/Throwable;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function (vm, object) {
      this.message = object.$exceptionMessage || null;
    }),
    methods: {
      '<init>()V': (self) => undefined,
      '<init>(Ljava/lang/String;)V': (self, [message]) => {
        const text = message === null || message === undefined ? null : jsString(message);
        self.message = text;
        self.$exceptionMessage = text;
        if (self.object) self.object.$exceptionMessage = text;
      },
      'getMessage()Ljava/lang/String;': (self) => (self.message === null || self.message === undefined ? null : self.message),
      'getLocalizedMessage()Ljava/lang/String;': (self) => self.message ?? null,
      'toString()Ljava/lang/String;': (self) => self.message ?? 'Throwable',
      'printStackTrace()V': (self, _args, vm) => vm.log('error', 'java', self.message || 'Throwable'),
      'printStackTrace(Ljava/io/PrintWriter;)V': (self, [writer], vm) => {
        const text = self.message || 'Throwable';
        if (writer?.$peer?.writer !== undefined) {
          writeThrough(writer.$peer, text);
        }
        vm.log('error', 'java', text);
      },
      'printStackTrace(Ljava/io/PrintStream;)V': (self, [_stream], vm) => {
        vm.log('error', 'java', self.message || 'Throwable');
      },
      'getStackTrace()[Ljava/lang/StackTraceElement;': (self, _args, vm) => {
        const frames = (vm.methodStack || []).slice().reverse();
        const array = vm.newArray('[Ljava/lang/StackTraceElement;', frames.length);
        for (let i = 0; i < frames.length; i++) {
          const element = vm.allocateRawObject('Ljava/lang/StackTraceElement;');
          const full = frames[i];
          const dot = full.lastIndexOf('.');
          const className = dot < 0 ? full : full.slice(0, dot);
          const methodName = dot < 0 ? '' : full.slice(dot + 1);
          element.$peer = { className, methodName, fileName: null, lineNumber: -1 };
          array.$data[i] = element;
        }
        return array;
      },
      'setStackTrace([Ljava/lang/StackTraceElement;)V': (self, [stack]) => {
        self.stackTrace = stack;
      },
      'fillInStackTrace()Ljava/lang/Throwable;': (self) => self,
      'getCause()Ljava/lang/Throwable;': (self) => self.cause ?? null,
      'initCause(Ljava/lang/Throwable;)Ljava/lang/Throwable;': (self, [cause]) => {
        self.cause = cause;
        return self;
      },
      'addSuppressed(Ljava/lang/Throwable;)V': (self, [other]) => {
        if (!self.suppressed) self.suppressed = [];
        self.suppressed.push(other);
      },
      'getSuppressed()[Ljava/lang/Throwable;': (self, _args, vm) => {
        const list = self.suppressed || [];
        const array = vm.newArray('[Ljava/lang/Throwable;', list.length);
        for (let i = 0; i < list.length; i++) array.$data[i] = list[i];
        return array;
      },
    },
  }),
  'Ljava/lang/StackTraceElement;': nativeDef('Ljava/lang/StackTraceElement;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.className = '';
      this.methodName = '';
      this.fileName = null;
      this.lineNumber = -1;
    }),
    methods: {
      'getClassName()Ljava/lang/String;': (self) => self.className || '',
      'getMethodName()Ljava/lang/String;': (self) => self.methodName || '',
      'getFileName()Ljava/lang/String;': (self) => self.fileName ?? null,
      'getLineNumber()I': (self) => self.lineNumber ?? -1,
      'toString()Ljava/lang/String;': (self) => `${self.className || ''}.${self.methodName || ''}`,
    },
  }),

  'Ljava/lang/Exception;': nativeDef('Ljava/lang/Exception;', { super: 'Ljava/lang/Throwable;' }),
  'Ljava/lang/RuntimeException;': nativeDef('Ljava/lang/RuntimeException;', { super: 'Ljava/lang/Exception;' }),
  'Ljava/lang/IllegalStateException;': nativeDef('Ljava/lang/IllegalStateException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Landroid/content/ActivityNotFoundException;': nativeDef('Landroid/content/ActivityNotFoundException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/NoSuchMethodException;': nativeDef('Ljava/lang/NoSuchMethodException;', { super: 'Ljava/lang/ReflectiveOperationException;' }),
  'Ljava/lang/NoSuchFieldException;': nativeDef('Ljava/lang/NoSuchFieldException;', { super: 'Ljava/lang/ReflectiveOperationException;' }),
  'Ljava/lang/ReflectiveOperationException;': nativeDef('Ljava/lang/ReflectiveOperationException;', { super: 'Ljava/lang/Exception;' }),
  'Ljava/lang/IllegalArgumentException;': nativeDef('Ljava/lang/IllegalArgumentException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/NullPointerException;': nativeDef('Ljava/lang/NullPointerException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/IndexOutOfBoundsException;': nativeDef('Ljava/lang/IndexOutOfBoundsException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/ArrayIndexOutOfBoundsException;': nativeDef('Ljava/lang/ArrayIndexOutOfBoundsException;', { super: 'Ljava/lang/IndexOutOfBoundsException;' }),
  'Ljava/lang/ClassCastException;': nativeDef('Ljava/lang/ClassCastException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/NumberFormatException;': nativeDef('Ljava/lang/NumberFormatException;', { super: 'Ljava/lang/IllegalArgumentException;' }),
  'Ljava/lang/ArithmeticException;': nativeDef('Ljava/lang/ArithmeticException;', { super: 'Ljava/lang/RuntimeException;' }),
  'Ljava/lang/UnsupportedOperationException;': nativeDef('Ljava/lang/UnsupportedOperationException;', { super: 'Ljava/lang/RuntimeException;' }),

  'Ljava/io/IOException;': nativeDef('Ljava/io/IOException;', { super: 'Ljava/lang/Exception;' }),
  'Ljava/io/FileNotFoundException;': nativeDef('Ljava/io/FileNotFoundException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/io/EOFException;': nativeDef('Ljava/io/EOFException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/io/InterruptedIOException;': nativeDef('Ljava/io/InterruptedIOException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/io/UnsupportedEncodingException;': nativeDef('Ljava/io/UnsupportedEncodingException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/net/MalformedURLException;': nativeDef('Ljava/net/MalformedURLException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/net/UnknownHostException;': nativeDef('Ljava/net/UnknownHostException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/net/SocketException;': nativeDef('Ljava/net/SocketException;', { super: 'Ljava/io/IOException;' }),
  'Ljava/net/ConnectException;': nativeDef('Ljava/net/ConnectException;', { super: 'Ljava/net/SocketException;' }),
  'Ljava/net/SocketTimeoutException;': nativeDef('Ljava/net/SocketTimeoutException;', { super: 'Ljava/io/InterruptedIOException;' }),
  'Ljava/net/URISyntaxException;': nativeDef('Ljava/net/URISyntaxException;', { super: 'Ljava/lang/Exception;' }),
  'Ljavax/net/ssl/SSLException;': nativeDef('Ljavax/net/ssl/SSLException;', { super: 'Ljava/io/IOException;' }),

  'Ljava/lang/String;': nativeDef('Ljava/lang/String;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/lang/Comparable;', 'Ljava/lang/CharSequence;', 'Ljava/io/Serializable;'],
    ctor: peerClass(function (vm, object) {
      if (object.$string === undefined) this.value = '';
    }, { value: '' }),
    methods: {
      '<init>()V': (self) => {
        self.value = '';
        self.$string = '';
        if (self.$object) self.$object.$string = '';
      },
      '<init>(Ljava/lang/String;)V': (self, [value]) => {
        const text = jsString(value);
        self.value = text;
        self.$string = text;
        if (self.$object) self.$object.$string = text;
      },
      '<init>([B)V': (self, [bytes]) => {
        const text = decodeUtf8Bytes(bytes);
        self.value = text;
        self.$string = text;
        if (self.$object) self.$object.$string = text;
      },
      '<init>([BLjava/lang/String;)V': (self, [bytes, charset]) => {
        const text = decodeUtf8Bytes(bytes, charset);
        self.value = text;
        self.$string = text;
        if (self.$object) self.$object.$string = text;
      },
      'length()I': (self) => jsString(self).length,
      'charAt(I)C': (self, [index]) => jsString(self).charCodeAt(toInt(index)),
      'isEmpty()Z': (self) => jsString(self).length === 0,
      'isBlank()Z': (self) => jsString(self).trim().length === 0,
      'equals(Ljava/lang/Object;)Z': (self, [other]) => jsString(self) === jsString(other),
      'equalsIgnoreCase(Ljava/lang/String;)Z': (self, [other]) => jsString(self).toLowerCase() === jsString(other).toLowerCase(),
      'hashCode()I': (self) => hashCode(jsString(self)),
      'toString()Ljava/lang/String;': (self) => jsString(self),
      'intern()Ljava/lang/String;': (self) => jsString(self),
      'substring(I)Ljava/lang/String;': (self, [start]) => jsString(self).slice(toInt(start)),
      'substring(II)Ljava/lang/String;': (self, [start, end]) => jsString(self).slice(toInt(start), toInt(end)),
      'concat(Ljava/lang/String;)Ljava/lang/String;': (self, [other]) => jsString(self) + jsString(other),
      'indexOf(I)I': (self, [ch]) => jsString(self).indexOf(String.fromCharCode(toInt(ch))),
      'indexOf(Ljava/lang/String;)I': (self, [text]) => jsString(self).indexOf(jsString(text)),
      'indexOf(Ljava/lang/String;I)I': (self, [text, from]) => jsString(self).indexOf(jsString(text), toInt(from)),
      'indexOf(II)I': (self, [ch, from]) => jsString(self).indexOf(String.fromCharCode(toInt(ch)), toInt(from)),
      'lastIndexOf(I)I': (self, [ch]) => jsString(self).lastIndexOf(String.fromCharCode(toInt(ch))),
      'lastIndexOf(Ljava/lang/String;)I': (self, [text]) => jsString(self).lastIndexOf(jsString(text)),
      'lastIndexOf(Ljava/lang/String;I)I': (self, [text, from]) => jsString(self).lastIndexOf(jsString(text), toInt(from)),
      'lastIndexOf(II)I': (self, [ch, from]) => jsString(self).lastIndexOf(String.fromCharCode(toInt(ch)), toInt(from)),
      'startsWith(Ljava/lang/String;I)Z': (self, [text, offset]) => jsString(self).startsWith(jsString(text), toInt(offset)),
      'contains(Ljava/lang/CharSequence;)Z': (self, [text]) => jsString(self).includes(jsString(text)),
      'startsWith(Ljava/lang/String;)Z': (self, [text]) => jsString(self).startsWith(jsString(text)),
      'endsWith(Ljava/lang/String;)Z': (self, [text]) => jsString(self).endsWith(jsString(text)),
      'replace(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/String;': (self, [from, toLog]) =>
        jsString(self).split(jsString(from)).join(jsString(toLog)),
      'replace(CC)Ljava/lang/String;': (self, [from, toLog]) =>
        jsString(self).split(String.fromCharCode(toInt(from))).join(String.fromCharCode(toInt(toLog))),
      'toUpperCase()Ljava/lang/String;': (self) => jsString(self).toUpperCase(),
      'toLowerCase()Ljava/lang/String;': (self) => jsString(self).toLowerCase(),
      'toUpperCase(Ljava/util/Locale;)Ljava/lang/String;': (self) => jsString(self).toUpperCase(),
      'toLowerCase(Ljava/util/Locale;)Ljava/lang/String;': (self) => jsString(self).toLowerCase(),
      'trim()Ljava/lang/String;': (self) => jsString(self).trim(),
      'split(Ljava/lang/String;)[Ljava/lang/String;': (self, [pattern], vm) => {
        const parts = javaSplit(jsString(self), jsString(pattern), 0);
        return vm.newArray('[Ljava/lang/String;', parts.length, parts);
      },
      'split(Ljava/lang/String;I)[Ljava/lang/String;': (self, [pattern, limit], vm) => {
        const parts = javaSplit(jsString(self), jsString(pattern), toInt(limit));
        return vm.newArray('[Ljava/lang/String;', parts.length, parts);
      },
      'replaceAll(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (self, [regex, replacement]) =>
        jsString(self).replace(new RegExp(jsString(regex), 'g'), javaRegexReplacement(jsString(replacement))),
      'replaceFirst(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (self, [regex, replacement]) =>
        jsString(self).replace(new RegExp(jsString(regex)), javaRegexReplacement(jsString(replacement))),
      'matches(Ljava/lang/String;)Z': (self, [pattern]) => {
        try {
          return new RegExp(`^(?:${jsString(pattern)})$`).test(jsString(self));
        } catch {
          return false;
        }
      },
      'toCharArray()[C': (self, _args, vm) => {
        const text = jsString(self);
        const array = vm.newArray('[C', text.length);
        for (let i = 0; i < text.length; i++) array.$data[i] = text.charCodeAt(i);
        return array;
      },
      'getBytes()[B': (self, _args, vm) => {
        const encoded = new TextEncoder().encode(jsString(self));
        const bytes = Array.from(encoded);
        if (vm) {
          const array = vm.newArray('[B', bytes.length);
          for (let i = 0; i < bytes.length; i++) array.$data[i] = bytes[i];
          return array;
        }
        return { $type: '[B', $data: bytes };
      },
      'compareTo(Ljava/lang/String;)I': (self, [other]) => {
        const a = jsString(self);
        const b = jsString(other);
        return a < b ? -1 : a > b ? 1 : 0;
      },
    },
    staticMethods: {
      'valueOf(I)Ljava/lang/String;': (_self, [value]) => String(toInt(value)),
      'valueOf(J)Ljava/lang/String;': (_self, [value]) => toLong(value).toString(),
      'valueOf(F)Ljava/lang/String;': (_self, [value]) => String(Number(value)),
      'valueOf(D)Ljava/lang/String;': (_self, [value]) => String(Number(value)),
      'valueOf(Z)Ljava/lang/String;': (_self, [value]) => (value ? 'true' : 'false'),
      'valueOf(C)Ljava/lang/String;': (_self, [value]) => String.fromCharCode(toInt(value)),
      'valueOf(Ljava/lang/Object;)Ljava/lang/String;': (_self, [value]) => (value === null ? 'null' : jsString(value)),
      'format(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;': (_self, [locale, format, args], vm) => formatJavaString(format, args, vm),
      'format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;': (_self, [format, args], vm) => formatJavaString(format, args, vm),
      'join(Ljava/lang/CharSequence;[Ljava/lang/CharSequence;)Ljava/lang/String;': (_self, [separator, parts]) =>
        (isJavaArray(parts) ? parts.$data : []).map(jsString).join(jsString(separator)),
    },
  }),

  'Ljava/lang/StringBuilder;': nativeDef('Ljava/lang/StringBuilder;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.parts = [];
    }, { parts: [] }),
    methods: {
      '<init>()V': (self) => {
        self.parts = [];
      },
      '<init>(Ljava/lang/String;)V': (self, [value]) => {
        self.parts = [jsString(value)];
      },
      '<init>(I)V': (self, [capacity]) => {
        self.parts = [];
        self.capacityValue = Math.max(0, toInt(capacity));
      },
      '<init>(Ljava/lang/CharSequence;)V': (self, [value]) => {
        self.parts = [jsString(value)];
      },
      'append(Ljava/lang/String;)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(jsString(value));
        return self.object || self;
      },
      'append(Ljava/lang/Object;)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(value === null ? 'null' : jsString(value));
        return self.object || self;
      },
      'append(Ljava/lang/CharSequence;)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(jsString(value));
        return self.object || self;
      },
      'append(C)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(String.fromCharCode(toInt(value)));
        return self.object || self;
      },
      'append(C)Ljava/lang/Appendable;': (self, [value]) => {
        self.parts.push(String.fromCharCode(toInt(value)));
        return self.object || self;
      },
      'append(Ljava/lang/CharSequence;)Ljava/lang/Appendable;': (self, [value]) => {
        self.parts.push(jsString(value) ?? '');
        return self.object || self;
      },
      'append(Ljava/lang/CharSequence;II)Ljava/lang/Appendable;': (self, [value, start, end]) => {
        self.parts.push((jsString(value) ?? '').slice(toInt(start), toInt(end)));
        return self.object || self;
      },
      'append(I)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(String(toInt(value)));
        return self.object || self;
      },
      'append(J)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(toLong(value).toString());
        return self.object || self;
      },
      'append(F)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(String(Number(value)));
        return self.object || self;
      },
      'append(D)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(String(Number(value)));
        return self.object || self;
      },
      'append(Z)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(value ? 'true' : 'false');
        return self.object || self;
      },
      'toString()Ljava/lang/String;': (self) => self.parts.join(''),
      'length()I': (self) => self.parts.join('').length,
      'reverse()Ljava/lang/StringBuilder;': (self) => {
        self.parts = [self.parts.join('').split('').reverse().join('')];
        return self.object || self;
      },
      'setLength(I)V': (self, [length]) => {
        const size = Math.max(0, toInt(length));
        const text = self.parts.join('');
        self.parts = [size <= text.length ? text.slice(0, size) : text + '\u0000'.repeat(size - text.length)];
      },
      'charAt(I)C': (self, [index]) => self.parts.join('').charCodeAt(toInt(index)),
      'insert(ILjava/lang/String;)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        self.parts = [text.slice(0, toInt(index)) + jsString(value) + text.slice(toInt(index))];
        return self.object || self;
      },
      'append(Ljava/lang/StringBuffer;)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(jsString(value));
        return self.object || self;
      },
      'append([C)Ljava/lang/StringBuilder;': (self, [chars]) => {
        self.parts.push(charArrayText(chars, 0, charArrayLength(chars)));
        return self.object || self;
      },
      'append([CII)Ljava/lang/StringBuilder;': (self, [chars, offset, length]) => {
        const start = toInt(offset);
        self.parts.push(charArrayText(chars, start, start + toInt(length)));
        return self.object || self;
      },
      'append(Ljava/lang/CharSequence;II)Ljava/lang/StringBuilder;': (self, [value, start, end]) => {
        self.parts.push(jsString(value).slice(toInt(start), toInt(end)));
        return self.object || self;
      },
      'appendCodePoint(I)Ljava/lang/StringBuilder;': (self, [value]) => {
        self.parts.push(String.fromCodePoint(toInt(value)));
        return self.object || self;
      },
      'delete(II)Ljava/lang/StringBuilder;': (self, [start, end]) => {
        const text = self.parts.join('');
        const from = Math.max(0, toInt(start));
        const to = Math.min(text.length, toInt(end));
        self.parts = [from >= to ? text : text.slice(0, from) + text.slice(to)];
        return self.object || self;
      },
      'deleteCharAt(I)Ljava/lang/StringBuilder;': (self, [index]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [at < 0 || at >= text.length ? text : text.slice(0, at) + text.slice(at + 1)];
        return self.object || self;
      },
      'replace(IILjava/lang/String;)Ljava/lang/StringBuilder;': (self, [start, end, value]) => {
        const text = self.parts.join('');
        const from = Math.max(0, toInt(start));
        const to = Math.min(text.length, toInt(end));
        self.parts = [text.slice(0, from) + jsString(value) + text.slice(to)];
        return self.object || self;
      },
      'insert(I[C)Ljava/lang/StringBuilder;': (self, [index, chars]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + charArrayText(chars, 0, charArrayLength(chars)) + text.slice(at)];
        return self.object || self;
      },
      'insert(I[CII)Ljava/lang/StringBuilder;': (self, [index, chars, offset, length]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        const from = toInt(offset);
        self.parts = [text.slice(0, at) + charArrayText(chars, from, from + toInt(length)) + text.slice(at)];
        return self.object || self;
      },
      'insert(ILjava/lang/CharSequence;)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + jsString(value) + text.slice(at)];
        return self.object || self;
      },
      'insert(ILjava/lang/CharSequence;II)Ljava/lang/StringBuilder;': (self, [index, value, start, end]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + jsString(value).slice(toInt(start), toInt(end)) + text.slice(at)];
        return self.object || self;
      },
      'insert(ILjava/lang/Object;)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + (value === null ? 'null' : jsString(value)) + text.slice(at)];
        return self.object || self;
      },
      'insert(IZ)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + (value ? 'true' : 'false') + text.slice(at)];
        return self.object || self;
      },
      'insert(IC)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + String.fromCharCode(toInt(value)) + text.slice(at)];
        return self.object || self;
      },
      'insert(II)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + String(toInt(value)) + text.slice(at)];
        return self.object || self;
      },
      'insert(IJ)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + toLong(value).toString() + text.slice(at)];
        return self.object || self;
      },
      'insert(IF)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + String(Number(value)) + text.slice(at)];
        return self.object || self;
      },
      'insert(ID)Ljava/lang/StringBuilder;': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        self.parts = [text.slice(0, at) + String(Number(value)) + text.slice(at)];
        return self.object || self;
      },
      'indexOf(Ljava/lang/String;)I': (self, [value]) => self.parts.join('').indexOf(jsString(value)),
      'indexOf(Ljava/lang/String;I)I': (self, [value, from]) => self.parts.join('').indexOf(jsString(value), Math.max(0, toInt(from))),
      'lastIndexOf(Ljava/lang/String;)I': (self, [value]) => self.parts.join('').lastIndexOf(jsString(value)),
      'lastIndexOf(Ljava/lang/String;I)I': (self, [value, from]) => self.parts.join('').lastIndexOf(jsString(value), Math.max(0, toInt(from))),
      'capacity()I': (self) => Math.max(self.capacityValue || 16, self.parts.join('').length),
      'ensureCapacity(I)V': (self, [capacity]) => {
        self.capacityValue = Math.max(self.capacityValue || 16, toInt(capacity), self.parts.join('').length);
      },
      'trimToSize()V': (self) => {
        self.capacityValue = self.parts.join('').length;
      },
      'codePointAt(I)I': (self, [index]) => codePointAtText(self.parts.join(''), toInt(index)),
      'codePointBefore(I)I': (self, [index]) => codePointBeforeText(self.parts.join(''), toInt(index)),
      'codePointCount(II)I': (self, [begin, end]) => countCodePointsText(self.parts.join(''), toInt(begin), toInt(end)),
      'offsetByCodePoints(II)I': (self, [index, offset]) => offsetByCodePoint(self.parts.join(''), toInt(index), toInt(offset)),
      'getChars(II[CI)V': (self, [start, end, target, targetStart]) => {
        const data = charArrayData(target);
        const text = self.parts.join('');
        const from = Math.max(0, toInt(start));
        const to = Math.min(text.length, toInt(end));
        let cursor = toInt(targetStart);
        for (let index = from; index < to; index++) data[cursor++] = text.charCodeAt(index);
      },
      'setCharAt(IC)V': (self, [index, value]) => {
        const text = self.parts.join('');
        const at = toInt(index);
        if (at < 0 || at >= text.length) return undefined;
        self.parts = [text.slice(0, at) + String.fromCharCode(toInt(value)) + text.slice(at + 1)];
        return undefined;
      },
      'subSequence(II)Ljava/lang/CharSequence;': (self, [start, end]) => self.parts.join('').slice(toInt(start), toInt(end)),
      'substring(I)Ljava/lang/String;': (self, [start]) => self.parts.join('').slice(toInt(start)),
      'substring(II)Ljava/lang/String;': (self, [start, end]) => self.parts.join('').slice(toInt(start), toInt(end)),
    },
  }),

  'Ljava/lang/Number;': nativeDef('Ljava/lang/Number;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'intValue()I': () => 0,
      'longValue()J': () => 0n,
      'floatValue()F': () => 0,
      'doubleValue()D': () => 0,
      'byteValue()B': () => 0,
      'shortValue()S': () => 0,
    },
  }),
  'Ljava/lang/Integer;': integerDef('Ljava/lang/Integer;', 32),
  'Ljava/lang/Long;': integerDef('Ljava/lang/Long;', 64),
  'Ljava/lang/Boolean;': nativeDef('Ljava/lang/Boolean;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/lang/Comparable;'],
    ctor: peerClass(function (vm, object) {
      this.value = false;
    }, { value: false }),
    methods: {
      '<init>(Z)V': (self, [value]) => {
        self.value = !!value;
      },
      'booleanValue()Z': (self) => !!self.value,
      'compareTo(Ljava/lang/Boolean;)I': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return (self.value ? 1 : 0) - (peer?.value ? 1 : 0);
      },
      'compareTo(Ljava/lang/Object;)I': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return (self.value ? 1 : 0) - (peer?.value ? 1 : 0);
      },
      'toString()Ljava/lang/String;': (self) => (self.value ? 'true' : 'false'),
    },
    staticMethods: {
      'valueOf(Z)Ljava/lang/Boolean;': (_self, [value], vm) =>
        vm.wrapPeer({ value: !!value, constructor: { $descriptor: 'Ljava/lang/Boolean;' } }),
      'toString(Z)Ljava/lang/String;': (_self, [value]) => (value ? 'true' : 'false'),
      'parseBoolean(Ljava/lang/String;)Z': (_self, [value]) => jsString(value).toLowerCase() === 'true',
      'getBoolean(Ljava/lang/String;)Z': (_self, [name], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        return String(system ?? 'false').toLowerCase() === 'true';
      },
    },
    staticFields: new Map([
      ['TRUE:Ljava/lang/Boolean;', { lazy: (vm) => vm.wrapPeer({ value: true, constructor: { $descriptor: 'Ljava/lang/Boolean;' } }) }],
      ['FALSE:Ljava/lang/Boolean;', { lazy: (vm) => vm.wrapPeer({ value: false, constructor: { $descriptor: 'Ljava/lang/Boolean;' } }) }],
      ['TYPE:Ljava/lang/Class;', { lazy: (vm) => vm.getClassObject('Z') }],
    ]),
  }),
  'Ljava/lang/Float;': floatDef('Ljava/lang/Float;', 'F'),
  'Ljava/lang/Double;': floatDef('Ljava/lang/Double;', 'D'),
  'Ljava/lang/Character;': nativeDef('Ljava/lang/Character;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/lang/Comparable;'],
    ctor: peerClass(function () {
      this.value = 0;
    }, { value: 0 }),
    methods: {
      '<init>(C)V': (self, [value]) => {
        self.value = toInt(value) & 0xffff;
      },
      'charValue()C': (self) => (self.value | 0) & 0xffff,
      'toString()Ljava/lang/String;': (self) => String.fromCharCode((self.value | 0) & 0xffff),
      'hashCode()I': (self) => (self.value | 0) & 0xffff,
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return peer && typeof peer.value === 'number' && (peer.value | 0) === (self.value | 0) ? 1 : 0;
      },
      'compareTo(Ljava/lang/Character;)I': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return ((self.value | 0) - (Number(peer?.value) | 0)) | 0;
      },
      'compareTo(Ljava/lang/Object;)I': (self, [other]) => {
        const peer = other?.$peer ?? other;
        return ((self.value | 0) - (Number(peer?.value) | 0)) | 0;
      },
    },
    staticMethods: {
      'valueOf(C)Ljava/lang/Character;': (_self, [value], vm) =>
        vm.wrapPeer({ value: toInt(value) & 0xffff, constructor: { $descriptor: 'Ljava/lang/Character;' } }),
      'toString(C)Ljava/lang/String;': (_self, [value]) => String.fromCharCode(toInt(value) & 0xffff),
      'hashCode(C)I': (_self, [value]) => toInt(value) & 0xffff,
      'compare(CC)I': (_self, [left, right]) => ((toInt(left) & 0xffff) - (toInt(right) & 0xffff)) | 0,
      'reverseBytes(C)C': (_self, [value]) => (((toInt(value) & 0xff) << 8) | ((toInt(value) >> 8) & 0xff)) & 0xffff,
      'isValidCodePoint(I)Z': (_self, [value]) => (toInt(value) >= 0 && toInt(value) <= 0x10ffff ? 1 : 0),
      'isBmpCodePoint(I)Z': (_self, [value]) => (toInt(value) >>> 16 === 0 && toInt(value) >= 0 ? 1 : 0),
      'isSupplementaryCodePoint(I)Z': (_self, [value]) => (toInt(value) >= 0x10000 && toInt(value) <= 0x10ffff ? 1 : 0),
      'isHighSurrogate(C)Z': (_self, [value]) => ((toInt(value) & 0xffff) >= 0xd800 && (toInt(value) & 0xffff) <= 0xdbff ? 1 : 0),
      'isLowSurrogate(C)Z': (_self, [value]) => ((toInt(value) & 0xffff) >= 0xdc00 && (toInt(value) & 0xffff) <= 0xdfff ? 1 : 0),
      'isSurrogate(C)Z': (_self, [value]) => ((toInt(value) & 0xffff) >= 0xd800 && (toInt(value) & 0xffff) <= 0xdfff ? 1 : 0),
      'isSurrogatePair(CC)Z': (_self, [high, low]) =>
        ((toInt(high) & 0xffff) >= 0xd800 && (toInt(high) & 0xffff) <= 0xdbff
          && (toInt(low) & 0xffff) >= 0xdc00 && (toInt(low) & 0xffff) <= 0xdfff ? 1 : 0),
      'charCount(I)I': (_self, [value]) => (toInt(value) >= 0x10000 ? 2 : 1),
      'toCodePoint(CC)I': (_self, [high, low]) =>
        ((((toInt(high) & 0xffff) - 0xd800) << 10) + ((toInt(low) & 0xffff) - 0xdc00) + 0x10000) | 0,
      'highSurrogate(I)C': (_self, [value]) => (((toInt(value) >>> 10) + 0xd7c0) & 0xffff),
      'lowSurrogate(I)C': (_self, [value]) => (((toInt(value) & 0x3ff) + 0xdc00) & 0xffff),
      'toChars(I[CI)I': (_self, [value, target, index]) => {
        const code = toInt(value);
        const data = Array.isArray(target?.$data) ? target.$data : [];
        const at = toInt(index);
        if (code >= 0x10000) {
          data[at] = (code >>> 10) + 0xd7c0;
          data[at + 1] = (code & 0x3ff) + 0xdc00;
          return 2;
        }
        data[at] = code & 0xffff;
        return 1;
      },
      'toChars(I)[C': (_self, [value], vm) => {
        const code = toInt(value);
        const chars = code >= 0x10000
          ? [(code >>> 10) + 0xd7c0, (code & 0x3ff) + 0xdc00]
          : [code & 0xffff];
        return vm.newArray('[C', chars.length, chars);
      },
      'codePointAt(Ljava/lang/CharSequence;I)I': (_self, [text, index]) => codePointAtText(jsString(text), toInt(index)),
      'codePointAt([CI)I': (_self, [chars, index]) => codePointAtChars(chars, toInt(index), charArrayLength(chars)),
      'codePointAt([CII)I': (_self, [chars, index, limit]) => codePointAtChars(chars, toInt(index), toInt(limit)),
      'codePointBefore(Ljava/lang/CharSequence;I)I': (_self, [text, index]) => codePointBeforeText(jsString(text), toInt(index)),
      'codePointBefore([CI)I': (_self, [chars, index]) => codePointBeforeChars(chars, toInt(index)),
      'codePointBefore([CII)I': (_self, [chars, index, start]) => codePointBeforeChars(chars, toInt(index), toInt(start)),
      'codePointCount(Ljava/lang/CharSequence;II)I': (_self, [text, begin, end]) =>
        countCodePointsText(jsString(text), toInt(begin), toInt(end)),
      'codePointCount([CII)I': (_self, [chars, begin, end]) => countCodePointsChars(chars, toInt(begin), toInt(end)),
      'offsetByCodePoints(Ljava/lang/CharSequence;II)I': (_self, [text, index, offset]) =>
        offsetByCodePoint(jsString(text), toInt(index), toInt(offset)),
      'offsetByCodePoints([CIIII)I': (_self, [chars, start, count, index, offset]) =>
        offsetByCodePoint(charArrayText(chars, toInt(start), toInt(start) + toInt(count)), toInt(index) - toInt(start), toInt(offset)) + toInt(start),
      'isLowerCase(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{Ll}/u),
      'isLowerCase(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{Ll}/u),
      'isUpperCase(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{Lu}/u),
      'isUpperCase(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{Lu}/u),
      'isTitleCase(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{Lt}/u),
      'isTitleCase(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{Lt}/u),
      'isDigit(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{Nd}/u),
      'isDigit(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{Nd}/u),
      'isDefined(C)Z': (_self, [value]) => (isDefinedCodePoint(toInt(value)) ? 1 : 0),
      'isDefined(I)Z': (_self, [value]) => (isDefinedCodePoint(toInt(value)) ? 1 : 0),
      'isLetter(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{L}/u),
      'isLetter(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{L}/u),
      'isLetterOrDigit(C)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nd}]/u),
      'isLetterOrDigit(I)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nd}]/u),
      'isJavaLetter(C)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}$_]/u),
      'isJavaLetterOrDigit(C)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}$_\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}]/u),
      'isAlphabetic(I)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}]/u),
      'isIdeographic(I)Z': (_self, [value]) => (isIdeographicCodePoint(toInt(value)) ? 1 : 0),
      'isJavaIdentifierStart(C)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}$_]/u),
      'isJavaIdentifierStart(I)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}$_]/u),
      'isJavaIdentifierPart(C)Z': (_self, [value]) => (isJavaIdentifierPartCodePoint(toInt(value)) ? 1 : 0),
      'isJavaIdentifierPart(I)Z': (_self, [value]) => (isJavaIdentifierPartCodePoint(toInt(value)) ? 1 : 0),
      'isUnicodeIdentifierStart(C)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}]/u),
      'isUnicodeIdentifierStart(I)Z': (_self, [value]) => charMatches(toInt(value), /[\p{L}\p{Nl}]/u),
      'isUnicodeIdentifierPart(C)Z': (_self, [value]) => (isUnicodeIdentifierPartCodePoint(toInt(value)) ? 1 : 0),
      'isUnicodeIdentifierPart(I)Z': (_self, [value]) => (isUnicodeIdentifierPartCodePoint(toInt(value)) ? 1 : 0),
      'isIdentifierIgnorable(C)Z': (_self, [value]) => (isIdentifierIgnorableCodePoint(toInt(value)) ? 1 : 0),
      'isIdentifierIgnorable(I)Z': (_self, [value]) => (isIdentifierIgnorableCodePoint(toInt(value)) ? 1 : 0),
      'toLowerCase(C)C': (_self, [value]) => charTransform(toInt(value), (text) => text.toLowerCase()),
      'toLowerCase(I)I': (_self, [value]) => charTransform(toInt(value), (text) => text.toLowerCase()),
      'toUpperCase(C)C': (_self, [value]) => charTransform(toInt(value), (text) => text.toUpperCase()),
      'toUpperCase(I)I': (_self, [value]) => charTransform(toInt(value), (text) => text.toUpperCase()),
      'toTitleCase(C)C': (_self, [value]) => charTransform(toInt(value), (text) => text.toUpperCase()),
      'toTitleCase(I)I': (_self, [value]) => charTransform(toInt(value), (text) => text.toUpperCase()),
      'digit(CI)I': (_self, [value, radix]) => digitValueOf(toInt(value) & 0xffff, toInt(radix)),
      'digit(II)I': (_self, [value, radix]) => digitValueOf(toInt(value), toInt(radix)),
      'getNumericValue(C)I': (_self, [value]) => numericValueOf(toInt(value) & 0xffff),
      'getNumericValue(I)I': (_self, [value]) => numericValueOf(toInt(value)),
      'isSpace(C)Z': (_self, [value]) => (toInt(value) === 0x20 ? 1 : 0),
      'isSpaceChar(C)Z': (_self, [value]) => charMatches(toInt(value), /\p{Z}/u),
      'isSpaceChar(I)Z': (_self, [value]) => charMatches(toInt(value), /\p{Z}/u),
      'isWhitespace(C)Z': (_self, [value]) => (isWhitespaceCodePoint(toInt(value)) ? 1 : 0),
      'isWhitespace(I)Z': (_self, [value]) => (isWhitespaceCodePoint(toInt(value)) ? 1 : 0),
      'isISOControl(C)Z': (_self, [value]) => (isIsoControl(toInt(value)) ? 1 : 0),
      'isISOControl(I)Z': (_self, [value]) => (isIsoControl(toInt(value)) ? 1 : 0),
      'getType(C)I': (_self, [value]) => charTypeOf(toInt(value) & 0xffff),
      'getType(I)I': (_self, [value]) => charTypeOf(toInt(value)),
      'forDigit(II)C': (_self, [digit, radix]) => {
        const value = toInt(digit);
        const base = toInt(radix);
        if (base < 2 || base > 36 || value < 0 || value >= base) return 0;
        return (value < 10 ? 0x30 + value : 0x61 + value - 10) & 0xffff;
      },
      'getDirectionality(C)B': (_self, [value]) => directionalityOf(toInt(value) & 0xffff),
      'getDirectionality(I)B': (_self, [value]) => directionalityOf(toInt(value)),
      'isMirrored(C)Z': (_self, [value]) => (isMirroredCodePoint(toInt(value) & 0xffff) ? 1 : 0),
      'isMirrored(I)Z': (_self, [value]) => (isMirroredCodePoint(toInt(value)) ? 1 : 0),
      'getName(I)Ljava/lang/String;': (_self, [value]) => characterName(toInt(value)),
    },
    staticFields: new Map([
      ['TYPE:Ljava/lang/Class;', { lazy: (vm) => vm.getClassObject('C') }],
      ['MIN_VALUE:C', 0],
      ['MAX_VALUE:C', 0xffff],
      ['MIN_RADIX:I', 2],
      ['MAX_RADIX:I', 36],
      ['SIZE:B', 16],
      ['BYTES:B', 2],
      ['MIN_CODE_POINT:I', 0],
      ['MAX_CODE_POINT:I', 0x10ffff],
      ['MIN_SUPPLEMENTARY_CODE_POINT:I', 0x10000],
      ['MIN_HIGH_SURROGATE:C', 0xd800],
      ['MAX_HIGH_SURROGATE:C', 0xdbff],
      ['MIN_LOW_SURROGATE:C', 0xdc00],
      ['MAX_LOW_SURROGATE:C', 0xdfff],
      ['MIN_SURROGATE:C', 0xd800],
      ['MAX_SURROGATE:C', 0xdfff],
    ]),
  }),

  'Ljava/lang/System;': nativeDef('Ljava/lang/System;', {
    super: 'Ljava/lang/Object;',
    staticMethods: {
      'currentTimeMillis()J': (_self, _args, vm) => BigInt(Date.now() + Math.round(vm?.clockOffset || 0)),
      // 虚拟时间：每次读取推进 1ms，使 Future.get(timeout) 这类纯自旋等待能按截止时间退出，
      // 而不是在协作式 VM 里把整个 JS 线程卡到指令上限。
      'nanoTime()J': (_self, _args, vm) => {
        if (vm) vm.nanoTick = (vm.nanoTick || 0) + 1;
        const virtualMs = (vm?.clockOffset || 0) + (vm?.nanoTick || 0);
        return BigInt(Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) + virtualMs) * 1e6));
      },
      'lineSeparator()Ljava/lang/String;': () => '\n',
      'exit(I)V': (_self, [code], vm) => vm.log('warn', 'System', `exit(${code}) 被忽略`),
      'gc()V': () => undefined,
      'getProperty(Ljava/lang/String;)Ljava/lang/String;': (_self, [key]) => {
        const name = jsString(key);
        if (name === 'java.version') return '0';
        if (name === 'line.separator') return '\n';
        return null;
      },
      'getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (_self, [key, fallback]) => {
        const name = jsString(key);
        if (name === 'java.version') return '0';
        if (name === 'line.separator') return '\n';
        return fallback ?? null;
      },
      'setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (_self, [key, value]) => {
        return value ?? null;
      },
      'getenv(Ljava/lang/String;)Ljava/lang/String;': () => null,
      'identityHashCode(Ljava/lang/Object;)I': (_self, [value], vm) => vm.identityHash(value),
      'arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V': (_self, [src, srcPos, dst, dstPos, length]) => {
        if (!isJavaArray(src) || !isJavaArray(dst)) return;
        const from = toInt(srcPos);
        const to = toInt(dstPos);
        const count = toInt(length);
        const same = src === dst || src.$data === dst.$data;
        if (same && to > from && to < from + count) {
          for (let i = count - 1; i >= 0; i--) dst.$data[to + i] = src.$data[from + i];
        } else {
          for (let i = 0; i < count; i++) dst.$data[to + i] = src.$data[from + i];
        }
      },
    },
    staticFields: new Map([
      ['out:Ljava/io/PrintStream;', { $descriptor: 'Ljava/io/PrintStream;' }],
      ['err:Ljava/io/PrintStream;', { $descriptor: 'Ljava/io/PrintStream;' }],
    ]),
  }),

  'Ljava/io/PrintStream;': nativeDef('Ljava/io/PrintStream;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'println(Ljava/lang/String;)V': (self, [value], vm) => vm.log('info', 'System.out', jsString(value)),
      'println(Ljava/lang/Object;)V': (self, [value], vm) => vm.log('info', 'System.out', jsString(value)),
      'println(I)V': (self, [value], vm) => vm.log('info', 'System.out', String(toInt(value))),
      'println(J)V': (self, [value], vm) => vm.log('info', 'System.out', toLong(value).toString()),
      'println(Z)V': (self, [value], vm) => vm.log('info', 'System.out', value ? 'true' : 'false'),
      'println(D)V': (self, [value], vm) => vm.log('info', 'System.out', String(Number(value))),
      'println(F)V': (self, [value], vm) => vm.log('info', 'System.out', String(Number(value))),
      'println()V': (self, _args, vm) => vm.log('info', 'System.out', ''),
      'print(Ljava/lang/String;)V': (self, [value], vm) => vm.log('info', 'System.out', jsString(value)),
      'print(Ljava/lang/Object;)V': (self, [value], vm) => vm.log('info', 'System.out', jsString(value)),
      'print(I)V': (self, [value], vm) => vm.log('info', 'System.out', String(toInt(value))),
    },
  }),

  'Ljava/lang/Math;': nativeDef('Ljava/lang/Math;', {
    super: 'Ljava/lang/Object;',
    staticMethods: {
      'abs(I)I': (_self, [v]) => Math.abs(toInt(v)),
      'abs(J)J': (_self, [v]) => (toLong(v) < 0n ? -toLong(v) : toLong(v)),
      'abs(F)F': (_self, [v]) => Math.abs(Number(v)),
      'abs(D)D': (_self, [v]) => Math.abs(Number(v)),
      'max(II)I': (_self, [a, b]) => Math.max(toInt(a), toInt(b)),
      'max(JJ)J': (_self, [a, b]) => (toLong(a) > toLong(b) ? toLong(a) : toLong(b)),
      'max(FF)F': (_self, [a, b]) => Math.max(Number(a), Number(b)),
      'max(DD)D': (_self, [a, b]) => Math.max(Number(a), Number(b)),
      'min(II)I': (_self, [a, b]) => Math.min(toInt(a), toInt(b)),
      'min(JJ)J': (_self, [a, b]) => (toLong(a) < toLong(b) ? toLong(a) : toLong(b)),
      'min(FF)F': (_self, [a, b]) => Math.min(Number(a), Number(b)),
      'min(DD)D': (_self, [a, b]) => Math.min(Number(a), Number(b)),
      'sqrt(D)D': (_self, [v]) => Math.sqrt(Number(v)),
      'pow(DD)D': (_self, [a, b]) => Math.pow(Number(a), Number(b)),
      'floor(D)D': (_self, [v]) => Math.floor(Number(v)),
      'ceil(D)D': (_self, [v]) => Math.ceil(Number(v)),
      'round(D)J': (_self, [v]) => BigInt(Math.round(Number(v))),
      'round(F)I': (_self, [v]) => Math.round(Number(v)),
      'random()D': () => Math.random(),
      'sin(D)D': (_self, [v]) => Math.sin(Number(v)),
      'cos(D)D': (_self, [v]) => Math.cos(Number(v)),
      'tan(D)D': (_self, [v]) => Math.tan(Number(v)),
      'log(D)D': (_self, [v]) => Math.log(Number(v)),
      'log10(D)D': (_self, [v]) => Math.log10(Number(v)),
      'exp(D)D': (_self, [v]) => Math.exp(Number(v)),
      'toRadians(D)D': (_self, [v]) => (Number(v) * Math.PI) / 180,
      'toDegrees(D)D': (_self, [v]) => (Number(v) * 180) / Math.PI,
      'atan(D)D': (_self, [v]) => Math.atan(Number(v)),
      'atan2(DD)D': (_self, [a, b]) => Math.atan2(Number(a), Number(b)),
      'asin(D)D': (_self, [v]) => Math.asin(Number(v)),
      'acos(D)D': (_self, [v]) => Math.acos(Number(v)),
      'hypot(DD)D': (_self, [a, b]) => Math.hypot(Number(a), Number(b)),
      'cbrt(D)D': (_self, [v]) => Math.cbrt(Number(v)),
      'signum(D)D': (_self, [v]) => Math.sign(Number(v)),
      'signum(F)F': (_self, [v]) => Math.sign(Number(v)),
      'IEEEremainder(DD)D': (_self, [a, b]) => ieeeRemainder(Number(a), Number(b)),
      'rint(D)D': (_self, [v]) => roundHalfEven(Number(v)),
      'sinh(D)D': (_self, [v]) => Math.sinh(Number(v)),
      'cosh(D)D': (_self, [v]) => Math.cosh(Number(v)),
      'tanh(D)D': (_self, [v]) => Math.tanh(Number(v)),
      'expm1(D)D': (_self, [v]) => Math.expm1(Number(v)),
      'log1p(D)D': (_self, [v]) => Math.log1p(Number(v)),
      'addExact(II)I': (_self, [a, b], vm) => exactInt(vm, toInt(a) + toInt(b)),
      'addExact(JJ)J': (_self, [a, b]) => BigInt.asIntN(64, toLong(a) + toLong(b)),
      'subtractExact(II)I': (_self, [a, b], vm) => exactInt(vm, toInt(a) - toInt(b)),
      'subtractExact(JJ)J': (_self, [a, b]) => BigInt.asIntN(64, toLong(a) - toLong(b)),
      'multiplyExact(II)I': (_self, [a, b], vm) => exactInt(vm, toInt(a) * toInt(b)),
      'multiplyExact(JI)J': (_self, [a, b]) => BigInt.asIntN(64, toLong(a) * BigInt(toInt(b))),
      'multiplyExact(JJ)J': (_self, [a, b]) => BigInt.asIntN(64, toLong(a) * toLong(b)),
      'incrementExact(I)I': (_self, [a], vm) => exactInt(vm, toInt(a) + 1),
      'incrementExact(J)J': (_self, [a]) => BigInt.asIntN(64, toLong(a) + 1n),
      'decrementExact(I)I': (_self, [a], vm) => exactInt(vm, toInt(a) - 1),
      'decrementExact(J)J': (_self, [a]) => BigInt.asIntN(64, toLong(a) - 1n),
      'negateExact(I)I': (_self, [a], vm) => exactInt(vm, -toInt(a)),
      'negateExact(J)J': (_self, [a]) => BigInt.asIntN(64, -toLong(a)),
      'toIntExact(J)I': (_self, [a], vm) => {
        const value = toLong(a);
        if (value < -2147483648n || value > 2147483647n) {
          vm.throwException?.('Ljava/lang/ArithmeticException;', 'integer overflow');
          return 0;
        }
        return Number(value);
      },
      'multiplyFull(II)J': (_self, [a, b]) => toLong(toInt(a)) * toLong(toInt(b)),
      'multiplyHigh(JJ)J': (_self, [a, b]) => BigInt.asIntN(64, (toLong(a) * toLong(b)) >> 64n),
      'floorDiv(II)I': (_self, [a, b]) => Math.floor(toInt(a) / toInt(b)),
      'floorDiv(JI)J': (_self, [a, b]) => floorDivLong(toLong(a), toLong(toInt(b))),
      'floorDiv(JJ)J': (_self, [a, b]) => floorDivLong(toLong(a), toLong(b)),
      'floorMod(II)I': (_self, [a, b]) => {
        const divisor = toInt(b);
        return ((toInt(a) % divisor) + divisor) % divisor;
      },
      'floorMod(JI)I': (_self, [a, b]) => Number(floorModLong(toLong(a), toLong(toInt(b)))),
      'floorMod(JJ)J': (_self, [a, b]) => floorModLong(toLong(a), toLong(b)),
      'ulp(D)D': (_self, [v]) => ulpDouble(Number(v)),
      'ulp(F)F': (_self, [v]) => ulpFloat(Number(v)),
      'copySign(DD)D': (_self, [magnitude, sign]) => Math.abs(Number(magnitude)) * (Number(sign) < 0 || Object.is(Number(sign), -0) ? -1 : 1),
      'copySign(FF)F': (_self, [magnitude, sign]) => Math.abs(Number(magnitude)) * (Number(sign) < 0 || Object.is(Number(sign), -0) ? -1 : 1),
      'getExponent(F)I': (_self, [v]) => exponentOf(Number(v), 23, 8),
      'getExponent(D)I': (_self, [v]) => exponentOf(Number(v), 52, 11),
      'nextAfter(DD)D': (_self, [start, direction]) => nextAfterNumber(Number(start), Number(direction), false),
      'nextAfter(FD)F': (_self, [start, direction]) => nextAfterNumber(Number(start), Number(direction), true),
      'nextUp(D)D': (_self, [v]) => nextAfterNumber(Number(v), Infinity, false),
      'nextUp(F)F': (_self, [v]) => nextAfterNumber(Number(v), Infinity, true),
      'nextDown(D)D': (_self, [v]) => nextAfterNumber(Number(v), -Infinity, false),
      'nextDown(F)F': (_self, [v]) => nextAfterNumber(Number(v), -Infinity, true),
      'scalb(DI)D': (_self, [value, scale]) => Number(value) * Math.pow(2, toInt(scale)),
      'scalb(FI)F': (_self, [value, scale]) => Number(value) * Math.pow(2, toInt(scale)),
    },
    staticFields: new Map([['PI:D', Math.PI], ['E:D', Math.E]]),
  }),

  'Ljava/math/BigDecimal;': nativeDef('Ljava/math/BigDecimal;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/lang/Comparable;'],
    ctor: peerClass(function () {
      this.value = 0;
    }, { value: 0 }),
    methods: {
      '<init>(D)V': (self, [v]) => {
        self.value = Number(v) || 0;
      },
      '<init>(I)V': (self, [v]) => {
        self.value = toInt(v);
      },
      '<init>(J)V': (self, [v]) => {
        self.value = Number(toLong(v));
      },
      '<init>(Ljava/lang/String;)V': (self, [v]) => {
        self.value = Number(jsString(v)) || 0;
      },
      '<init>(Ljava/math/BigInteger;)V': (self, [v]) => {
        self.value = Number(v?.$peer?.value ?? v?.value ?? 0) || 0;
      },
      'setScale(I)Ljava/math/BigDecimal;': (self) => self.object || self,
      'setScale(ILjava/math/RoundingMode;)Ljava/math/BigDecimal;': (self) => self.object || self,
      'setScale(ILjava/lang/Object;)Ljava/math/BigDecimal;': (self) => self.object || self,
      'setScale(ILjava/math/RoundingMode;Z)Ljava/math/BigDecimal;': (self) => self.object || self,
      'multiply(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (self, [other]) => {
        self.value = self.value * (other?.$peer?.value ?? other?.value ?? 0);
        return self.object || self;
      },
      'divide(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (self, [other]) => {
        const d = other?.$peer?.value ?? other?.value ?? 0;
        self.value = d === 0 ? 0 : self.value / d;
        return self.object || self;
      },
      'add(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (self, [other]) => {
        self.value = self.value + (other?.$peer?.value ?? other?.value ?? 0);
        return self.object || self;
      },
      'subtract(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (self, [other]) => {
        self.value = self.value - (other?.$peer?.value ?? other?.value ?? 0);
        return self.object || self;
      },
      'doubleValue()D': (self) => Number(self.value) || 0,
      'floatValue()F': (self) => Number(self.value) || 0,
      'intValue()I': (self) => self.value | 0,
      'longValue()J': (self) => BigInt(Math.trunc(Number(self.value) || 0)),
      'toString()Ljava/lang/String;': (self) => String(self.value),
      'toPlainString()Ljava/lang/String;': (self) => String(self.value),
      'compareTo(Ljava/math/BigDecimal;)I': (self, [other]) => {
        const o = other?.$peer?.value ?? other?.value ?? 0;
        return self.value > o ? 1 : self.value < o ? -1 : 0;
      },
      'equals(Ljava/lang/Object;)Z': (self, [other]) => {
        const o = other?.$peer?.value ?? other?.value;
        return o !== undefined && self.value === o;
      },
      'intValueExact()I': (self) => self.value | 0,
      'longValueExact()J': (self) => BigInt(Math.trunc(Number(self.value) || 0)),
    },
    staticFields: new Map([
      ['ZERO:Ljava/math/BigDecimal;', { lazy: (vm) => makeBigDecimal(vm, 0, 0) }],
      ['ONE:Ljava/math/BigDecimal;', { lazy: (vm) => makeBigDecimal(vm, 1, 0) }],
      ['TEN:Ljava/math/BigDecimal;', { lazy: (vm) => makeBigDecimal(vm, 10, 0) }],
    ]),
  }),

  'Ljava/lang/ref/Reference;': nativeDef('Ljava/lang/ref/Reference;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.referent = null;
    }, { referent: null }),
    methods: {
      '<init>(Ljava/lang/Object;)V': (self, [referent]) => {
        self.referent = referent ?? null;
      },
      'get()Ljava/lang/Object;': (self) => self.referent ?? null,
      'clear()V': (self) => {
        self.referent = null;
      },
      'isEnqueued()Z': () => false,
    },
  }),
  'Ljava/lang/ref/WeakReference;': nativeDef('Ljava/lang/ref/WeakReference;', {
    super: 'Ljava/lang/ref/Reference;',
    ctor: peerClass(function () {
      this.referent = null;
    }, { referent: null }),
    methods: {
      '<init>(Ljava/lang/Object;)V': (self, [referent]) => {
        self.referent = referent ?? null;
      },
      'get()Ljava/lang/Object;': (self) => self.referent ?? null,
    },
  }),
  'Ljava/lang/ref/SoftReference;': nativeDef('Ljava/lang/ref/SoftReference;', {
    super: 'Ljava/lang/ref/Reference;',
    ctor: peerClass(function () {
      this.referent = null;
    }, { referent: null }),
    methods: {
      '<init>(Ljava/lang/Object;)V': (self, [referent]) => {
        self.referent = referent ?? null;
      },
      'get()Ljava/lang/Object;': (self) => self.referent ?? null,
    },
  }),
  'Ljava/lang/Enum;': nativeDef('Ljava/lang/Enum;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.name = '';
      this.ordinal = 0;
    }, { name: '', ordinal: 0 }),
    methods: {
      '<init>(Ljava/lang/String;I)V': (self, [name, ordinal]) => {
        self.name = jsString(name);
        self.ordinal = toInt(ordinal);
      },
      'name()Ljava/lang/String;': (self) => self.name ?? '',
      'ordinal()I': (self) => toInt(self.ordinal),
      'toString()Ljava/lang/String;': (self) => self.name ?? '',
      'compareTo(Ljava/lang/Enum;)I': (self, [other], vm) => {
        const otherOrdinal = (() => {
          if (other === null || other === undefined) return 0;
          if (typeof other === 'object') {
            if (other.$peer && other.$peer !== other) return toInt(other.$peer.ordinal);
            if (other.ordinal !== undefined) return toInt(other.ordinal);
          }
          return 0;
        })();
        return toInt(self.ordinal) - otherOrdinal;
      },
      'equals(Ljava/lang/Object;)Z': (self, [other]) => self.$object === other,
      'hashCode()I': (self) => hashCode(self.$object),
    },
  }),
  'Ljava/lang/Thread$UncaughtExceptionHandler;': nativeDef('Ljava/lang/Thread$UncaughtExceptionHandler;', { super: null }),
  'Ljava/lang/Thread;': nativeDef('Ljava/lang/Thread;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.runnable = null;
      this.threadName = '';
    }, { runnable: null, threadName: '' }),
    methods: {
      '<init>()V': () => {},
      '<init>(Ljava/lang/Runnable;)V': (self, [runnable]) => {
        self.runnable = runnable ?? null;
      },
      '<init>(Ljava/lang/Runnable;Ljava/lang/String;)V': (self, [runnable, name]) => {
        self.runnable = runnable ?? null;
        self.threadName = jsString(name);
      },
      '<init>(Ljava/lang/String;)V': (self, [name]) => {
        self.threadName = jsString(name);
      },
      'run()V': (self, _args, vm) => {
        if (self.runnable) vm.runRunnable(self.runnable);
      },
      'start()V': (self, _args, vm) => {
        const task = () => {
          try {
            // start() 意味着新线程，任务运行期间应表现为非主线程。
            runAsWorkerThread(vm, () => {
              if (self.runnable) {
                vm.runRunnable(self.runnable);
                return;
              }
              const object = self.$object || self.object || null;
              if (object && typeof vm.invokeByName === 'function') {
                vm.invokeByName('run', '()V', object, []);
              }
            });
          } catch (error) {
            if (error && error.message === 'vm-thread-exit') return;
            // 独立 Java 线程的未捕获异常不会回卷调用 start() 的线程栈。
            vm.uncaughtThreadError = vm.uncaughtThreadError || error;
            vm.log?.('error', 'thread', `未捕获的线程异常: ${error?.message || error}`);
          }
        };
        const queue = vm.messageQueue;
        if (queue && typeof queue.post === 'function') queue.post(task, 0);
        else setTimeout(task, 0);
      },
      'startAsync()V': (self, _args, vm) => {
        const object = self.$object || self.object || null;
        if (object && typeof vm.invokeByName === 'function') vm.invokeByName('run', '()V', object, []);
      },
      'getName()Ljava/lang/String;': (self) => self.threadName || 'main',
      'setName(Ljava/lang/String;)V': (self, [name]) => {
        self.threadName = jsString(name);
      },
      'join()V': () => {},
      'interrupt()V': () => {},
      'isAlive()Z': () => false,
      'getStackTrace()[Ljava/lang/StackTraceElement;': (self, _args, vm) => {
        const frames = (vm.methodStack || []).slice().reverse();
        const array = vm.newArray('[Ljava/lang/StackTraceElement;', frames.length);
        for (let i = 0; i < frames.length; i++) {
          const element = vm.allocateRawObject('Ljava/lang/StackTraceElement;');
          const full = frames[i];
          const dot = full.lastIndexOf('.');
          const className = dot < 0 ? full : full.slice(0, dot);
          const methodName = dot < 0 ? '' : full.slice(dot + 1);
          element.$peer = { className, methodName, fileName: null, lineNumber: -1 };
          array.$data[i] = element;
        }
        return array;
      },
    },
    staticMethods: {
      'currentThread()Ljava/lang/Thread;': (_self, _args, vm) => vm.currentThreadObject?.() ?? vm.wrapPeer({
        constructor: { $descriptor: 'Ljava/lang/Thread;' },
        threadName: 'main',
      }),
      'sleep(J)V': () => {},
      'getDefaultUncaughtExceptionHandler()Ljava/lang/Thread$UncaughtExceptionHandler;': () => null,
      'setDefaultUncaughtExceptionHandler(Ljava/lang/Thread$UncaughtExceptionHandler;)V': () => {},
    },
  }),
  'Ljava/util/Objects;': nativeDef('Ljava/util/Objects;', {
    super: 'Ljava/lang/Object;',
    staticMethods: {
      'equals(Ljava/lang/Object;Ljava/lang/Object;)Z': (_self, [a, b]) => a === b,
      'hashCode(Ljava/lang/Object;)I': (_self, [v]) => hashCode(v),
      'requireNonNull(Ljava/lang/Object;)Ljava/lang/Object;': (_self, [v], vm) => {
        if (v === null) vm.throwException('Ljava/lang/NullPointerException;', 'requireNonNull');
        return v;
      },
      'requireNonNull(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;': (_self, [v, message], vm) => {
        if (v === null) vm.throwException('Ljava/lang/NullPointerException;', jsString(message));
        return v;
      },
      'requireNonNull(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;': (_self, [v, _supplier], vm) => {
        if (v === null) vm.throwException('Ljava/lang/NullPointerException;', 'requireNonNull');
        return v;
      },
      'toString(Ljava/lang/Object;)Ljava/lang/String;': (_self, [v]) => (v === null ? 'null' : jsString(v)),
    },
  }),

  'Ljava/util/ArrayList;': nativeDef('Ljava/util/ArrayList;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/List;', 'Ljava/util/Collection;'],
    ctor: peerClass(function () {
      this.items = [];
    }, { items: [] }),
    methods: Object.assign(listMethods(), {
      '<init>(I)V': (self, [capacity]) => { self.items = new Array(Math.max(0, toInt(capacity) | 0)).fill(undefined); self.items.length = 0; },
      '<init>(Ljava/util/Collection;)V': (self, [collection]) => {
        const source = collection?.$peer?.items || collection?.items || collection?.$data || [];
        self.items = Array.from(source);
      },
      '<init>(Ljava/lang/Iterable;)V': (self, [iterable]) => {
        const source = iterable?.$peer?.items || iterable?.items || iterable?.$data || [];
        self.items = Array.from(source);
      },
    }),
  }),
  'Ljava/util/HashMap;': nativeDef('Ljava/util/HashMap;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/Map;'],
    ctor: peerClass(function () {
      this.map = new Map();
    }, { map: new Map() }),
    methods: mapMethods(),
  }),
  'Ljava/util/LinkedHashMap;': nativeDef('Ljava/util/LinkedHashMap;', {
    super: 'Ljava/util/HashMap;',
    ctor: peerClass(function () {
      this.map = new Map();
    }, { map: new Map() }),
    methods: mapMethods(),
  }),
  'Ljava/util/WeakHashMap;': nativeDef('Ljava/util/WeakHashMap;', {
    super: 'Ljava/util/HashMap;',
    ctor: peerClass(function () {
      this.map = new Map();
    }, { map: new Map() }),
    methods: mapMethods(),
  }),
  // AOSP 的 TreeMap 按键排序；计算器等应用用它保存符号表。
  'Ljava/util/TreeMap;': nativeDef('Ljava/util/TreeMap;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/Map;'],
    ctor: peerClass(function () {
      this.map = new Map();
    }, { map: new Map() }),
    methods: Object.assign(mapMethods(), {
      '<init>(Ljava/util/Comparator;)V': (self, [comparator]) => {
        self.map = new Map();
        self.comparator = comparator ?? null;
      },
      'comparator()Ljava/util/Comparator;': (self) => self.comparator ?? null,
      'firstKey()Ljava/lang/Object;': (self, _args, vm) => treeKeys(self, vm)[0] ?? null,
      'lastKey()Ljava/lang/Object;': (self, _args, vm) => {
        const keys = treeKeys(self, vm);
        return keys.length ? keys[keys.length - 1] : null;
      },
    }),
  }),
  'Ljava/util/Map;': nativeDef('Ljava/util/Map;', { super: null }),
};

JAVA_CORE_CLASSES['Ljava/util/LinkedList;'] = nativeDef('Ljava/util/LinkedList;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/List;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.items = [];
  }, { items: [] }),
  methods: Object.assign(listMethods(), {
    'addFirst(Ljava/lang/Object;)V': (self, [value]) => { self.items.unshift(value); },
    'addLast(Ljava/lang/Object;)V': (self, [value]) => { self.items.push(value); },
    'offer(Ljava/lang/Object;)Z': (self, [value]) => { self.items.push(value); return true; },
    'offerFirst(Ljava/lang/Object;)Z': (self, [value]) => { self.items.unshift(value); return true; },
    'offerLast(Ljava/lang/Object;)Z': (self, [value]) => { self.items.push(value); return true; },
    'peek()Ljava/lang/Object;': (self) => self.items[0] ?? null,
    'peekFirst()Ljava/lang/Object;': (self) => self.items[0] ?? null,
    'peekLast()Ljava/lang/Object;': (self) => self.items[self.items.length - 1] ?? null,
    'poll()Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'pollFirst()Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'pollLast()Ljava/lang/Object;': (self) => (self.items.length ? self.items.pop() : null),
    'removeFirst()Ljava/lang/Object;': (self) => { const v = self.items.shift(); if (v === undefined) throw new Error('NoSuchElementException'); return v; },
    'removeLast()Ljava/lang/Object;': (self) => { const v = self.items.pop(); if (v === undefined) throw new Error('NoSuchElementException'); return v; },
    'element()Ljava/lang/Object;': (self) => { if (!self.items.length) throw new Error('NoSuchElementException'); return self.items[0]; },
    'push(Ljava/lang/Object;)V': (self, [value]) => { self.items.unshift(value); },
    'pop()Ljava/lang/Object;': (self) => { const v = self.items.shift(); if (v === undefined) throw new Error('NoSuchElementException'); return v; },
  }),
});

JAVA_CORE_CLASSES['Ljava/util/List;'] = nativeDef('Ljava/util/List;', {
  super: null,
  methods: {
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items || []),
    'listIterator()Ljava/util/ListIterator;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/util/ListIterator;');
      object.$peer = { cursor: 0, abstractList: self.$object ?? self };
      return object;
    },
    'listIterator(I)Ljava/util/ListIterator;': (self, [index], vm) => {
      const object = vm.allocateRawObject('Ljava/util/ListIterator;');
      object.$peer = { cursor: toInt(index), abstractList: self.$object ?? self };
      return object;
    },
    'size()I': (self) => (self.items || []).length,
    'isEmpty()Z': (self) => (self.items || []).length === 0,
    'contains(Ljava/lang/Object;)Z': (self, [value]) => (self.items || []).some((item) => refsEqual(item, value)),
    'indexOf(Ljava/lang/Object;)I': (self, [value]) => (self.items || []).findIndex((item) => refsEqual(item, value)),
    'lastIndexOf(Ljava/lang/Object;)I': (self, [value]) => {
      const items = self.items || [];
      for (let i = items.length - 1; i >= 0; i -= 1) if (refsEqual(items[i], value)) return i;
      return -1;
    },
    'get(I)Ljava/lang/Object;': (self, [index]) => (self.items || [])[toInt(index)] ?? null,
    'set(ILjava/lang/Object;)Ljava/lang/Object;': (self, [index, value]) => {
      const list = self.items || [];
      const previous = list[toInt(index)];
      list[toInt(index)] = value;
      return previous ?? null;
    },
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => vm.newArray('[Ljava/lang/Object;', [...(self.items || [])]),
    'subList(II)Ljava/util/List;': (self, [from, to], vm) => makeList(vm, (self.items || []).slice(toInt(from), toInt(to))),
  },
});
JAVA_CORE_CLASSES['Ljava/util/Set;'] = nativeDef('Ljava/util/Set;', { super: 'Ljava/util/Collection;' });
// AOSP 的 Collection 继承 Iterable；集合实例必须能转成 Iterable 才能被 for-each 消费。
JAVA_CORE_CLASSES['Ljava/lang/Iterable;'] = nativeDef('Ljava/lang/Iterable;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items || self.setItems || []),
  },
});
JAVA_CORE_CLASSES['Ljava/util/Collection;'] = nativeDef('Ljava/util/Collection;', {
  super: null,
  interfaces: ['Ljava/lang/Iterable;'],
  methods: {
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items || self.setItems || []),
    'size()I': (self) => (self.items || self.setItems || []).length,
    'isEmpty()Z': (self) => (self.items || self.setItems || []).length === 0,
    'remove(Ljava/lang/Object;)Z': (self, [value]) => {
      const list = self.items || self.setItems || [];
      const index = list.findIndex((item) => refsEqual(item, value));
      if (index < 0) return false;
      list.splice(index, 1);
      return true;
    },
    'removeAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const list = self.items || self.setItems || [];
      const otherItems = collectionItems(other);
      let changed = false;
      for (let i = list.length - 1; i >= 0; i--) {
        if (otherItems.some((item) => refsEqual(item, list[i]))) {
          list.splice(i, 1);
          changed = true;
        }
      }
      return changed;
    },
    'addAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const list = self.items || self.setItems || [];
      const otherItems = collectionItems(other);
      list.push(...otherItems);
      return otherItems.length > 0;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value]) => (self.items || self.setItems || []).some((item) => refsEqual(item, value)),
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => {
      const list = self.items || self.setItems || [];
      const array = vm.newArray('[Ljava/lang/Object;', list.length);
      for (let i = 0; i < list.length; i++) array.$data[i] = list[i];
      return array;
    },
    'toArray([Ljava/lang/Object;)[Ljava/lang/Object;': (self, [target], vm) => {
      const list = self.items || self.setItems || [];
      const descriptor = target?.$type || target?.$descriptor || '[Ljava/lang/Object;';
      if (target && target.$data && target.$data.length >= list.length) {
        for (let i = 0; i < list.length; i++) target.$data[i] = list[i];
        if (target.$data.length > list.length) target.$data[list.length] = null;
        return target;
      }
      const array = vm.newArray(descriptor, list.length);
      for (let i = 0; i < list.length; i++) array.$data[i] = list[i];
      return array;
    },
    'clear()V': (self) => {
      const list = self.items || self.setItems;
      if (list) list.length = 0;
    },
  },
});
JAVA_CORE_CLASSES['Ljava/util/AbstractList;'] = nativeDef('Ljava/util/AbstractList;', {
  super: 'Ljava/util/AbstractCollection;',
  interfaces: ['Ljava/util/List;'],
  methods: {
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/util/Iterator;');
      object.$peer = { cursor: 0, abstractList: self };
      return object;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Iterator;'] = nativeDef('Ljava/util/Iterator;', {
  super: null,
  methods: {
    'hasNext()Z': (self, _args, vm) => {
      if (self.abstractList) {
        const size = Number(vm.invokeByName('size', '()I', self.abstractList, [])) | 0;
        return self.cursor < size;
      }
      return self.cursor < self.snapshot.length;
    },
    'next()Ljava/lang/Object;': (self, _args, vm) => {
      if (self.abstractList) {
        const size = Number(vm.invokeByName('size', '()I', self.abstractList, [])) | 0;
        if (self.cursor >= size) return null;
        return vm.invokeByName('get', '(I)Ljava/lang/Object;', self.abstractList, [self.cursor++]) ?? null;
      }
      if (self.cursor >= self.snapshot.length) return null;
      return self.snapshot[self.cursor++] ?? null;
    },
    'remove()V': () => undefined,
  },
});
JAVA_CORE_CLASSES['Ljava/util/ListIterator;'] = nativeDef('Ljava/util/ListIterator;', {
  super: null,
  methods: {
    'hasNext()Z': (self, _args, vm) => {
      const size = Number(vm.invokeByName('size', '()I', self.abstractList, [])) | 0;
      return self.cursor < size;
    },
    'next()Ljava/lang/Object;': (self, _args, vm) => {
      const size = Number(vm.invokeByName('size', '()I', self.abstractList, [])) | 0;
      if (self.cursor >= size) return null;
      return vm.invokeByName('get', '(I)Ljava/lang/Object;', self.abstractList, [self.cursor++]) ?? null;
    },
    'hasPrevious()Z': (self) => (self.cursor | 0) > 0,
    'previous()Ljava/lang/Object;': (self, _args, vm) => {
      if ((self.cursor | 0) <= 0) return null;
      self.cursor -= 1;
      return vm.invokeByName('get', '(I)Ljava/lang/Object;', self.abstractList, [self.cursor]) ?? null;
    },
    'nextIndex()I': (self) => self.cursor | 0,
    'previousIndex()I': (self) => (self.cursor | 0) - 1,
    'remove()V': () => undefined,
    'set(Ljava/lang/Object;)V': () => undefined,
    'add(Ljava/lang/Object;)V': () => undefined,
  },
});
function readNavigator() {
  try {
    if (typeof navigator !== 'undefined' && navigator) return navigator;
  } catch (error) {
    void error;
  }
  return null;
}

const DEVICE_CAPABILITY_FALLBACK = {
  cores: 4,
  memoryBytes: 4 * 1024 * 1024 * 1024,
  availBytes: 2 * 1024 * 1024 * 1024,
};

let cachedDeviceCapabilities = null;

export function deviceCapabilities() {
  if (cachedDeviceCapabilities) return cachedDeviceCapabilities;
  const nav = readNavigator();
  const reportedCores = Number(nav?.hardwareConcurrency);
  const cores = Number.isFinite(reportedCores) && reportedCores > 0
    ? Math.floor(reportedCores)
    : DEVICE_CAPABILITY_FALLBACK.cores;
  const reportedMemoryGb = Number(nav?.deviceMemory);
  const memoryBytes = Number.isFinite(reportedMemoryGb) && reportedMemoryGb > 0
    ? Math.round(reportedMemoryGb * 1024 * 1024 * 1024)
    : DEVICE_CAPABILITY_FALLBACK.memoryBytes;
  const capabilities = {
    cores,
    memoryBytes,
    availBytes: Math.round(memoryBytes / 2),
    touchPoints: Number.isFinite(Number(nav?.maxTouchPoints)) ? Number(nav.maxTouchPoints) : 0,
  };
  if (nav) cachedDeviceCapabilities = capabilities;
  return capabilities;
}


function sharedPrefsStore(vm, name) {
  if (!vm.$sharedPrefs) vm.$sharedPrefs = new Map();
  const store = vm.$sharedPrefs;
  if (!store.has(name)) store.set(name, new Map());
  return store.get(name);
}

/** 转义 XML 文本节点与属性值，保证 SharedPreferences 文件可被真实解析。 */
function prefsXmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function prefsXmlUnescape(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 把内存中的偏好表序列化成 AOSP 兼容的 XML 文本。 */
function serializeSharedPrefs(store) {
  const lines = ["<?xml version='1.0' encoding='utf-8' standalone='yes' ?>", '<map>'];
  for (const [key, value] of store) {
    const name = prefsXmlEscape(key);
    if (typeof value === 'string') {
      lines.push(`    <string name="${name}">${prefsXmlEscape(value)}</string>`);
    } else if (typeof value === 'bigint') {
      lines.push(`    <long name="${name}" value="${value}" />`);
    } else if (typeof value === 'boolean') {
      lines.push(`    <boolean name="${name}" value="${value}" />`);
    } else if (typeof value === 'number') {
      if (Number.isInteger(value)) lines.push(`    <int name="${name}" value="${value}" />`);
      else lines.push(`    <float name="${name}" value="${value}" />`);
    } else if (value && Array.isArray(value.$peer?.setItems ?? value.$peer?.items)) {
      lines.push(`    <set name="${name}">`);
      for (const item of (value.$peer.setItems ?? value.$peer.items)) {
        lines.push(`        <string>${prefsXmlEscape(jsString(item))}</string>`);
      }
      lines.push('    </set>');
    }
  }
  lines.push('</map>');
  return lines.join('\n');
}

/** 解析 SharedPreferences XML（AOSP 写入的格式），恢复键值表的真实类型。 */
function parseSharedPrefs(text) {
  const store = new Map();
  if (!text) return store;
  let rest = String(text);
  const setPattern = /<set\s+name="([^"]*)"[^>]*>([\s\S]*?)<\/set>/g;
  let setMatch;
  while ((setMatch = setPattern.exec(rest)) !== null) {
    const items = [];
    const itemPattern = /<string>([\s\S]*?)<\/string>/g;
    let itemMatch;
    while ((itemMatch = itemPattern.exec(setMatch[2])) !== null) items.push(prefsXmlUnescape(itemMatch[1]));
    store.set(prefsXmlUnescape(setMatch[1]), { $peer: { setItems: items } });
  }
  rest = rest.replace(setPattern, '');
  const entryPattern = /<(string|int|long|float|boolean|double)\s+name="([^"]*)"(?:\s+value="([^"]*)")?\s*(?:\/>|>([\s\S]*?)<\/\1>)/g;
  let match;
  while ((match = entryPattern.exec(rest)) !== null) {
    const [, kind, rawKey, rawValue, rawText] = match;
    const key = prefsXmlUnescape(rawKey);
    if (kind === 'string') {
      store.set(key, prefsXmlUnescape(rawText ?? ''));
    } else if (kind === 'long') {
      store.set(key, BigInt(rawValue ?? '0'));
    } else if (kind === 'boolean') {
      store.set(key, rawValue === 'true' ? 1 : 0);
    } else if (kind === 'float' || kind === 'double') {
      store.set(key, Number(rawValue ?? 0) || 0);
    } else {
      store.set(key, Number.parseInt(rawValue ?? '0', 10) || 0);
    }
  }
  return store;
}

/** 从磁盘 XML 重新载入某个偏好的内存表；文件不存在时保留现有内容。 */
export function reloadSharedPreferencesFor(vm, name) {
  const path = vm.$sharedPrefsPaths?.get(name);
  if (!path) return false;
  const bytes = VIRTUAL_FS.read(path);
  if (!bytes) return false;
  const text = new TextDecoder('utf-8').decode(bytes);
  if (!vm.$sharedPrefs) vm.$sharedPrefs = new Map();
  vm.$sharedPrefs.set(name, parseSharedPrefs(text));
  return true;
}

/** 把内存表写回磁盘 XML，真实落盘到虚拟文件系统。 */
export function persistSharedPreferencesFor(vm, name) {
  const path = vm.$sharedPrefsPaths?.get(name);
  if (!path) return false;
  const store = sharedPrefsStore(vm, name);
  VIRTUAL_FS.write(path, new TextEncoder().encode(serializeSharedPrefs(store)));
  return true;
}

/** 创建与文件绑定的 SharedPreferences 对象；首次创建时从磁盘载入已有内容。 */
export function sharedPreferencesFor(vm, name, filePath = null) {
  const object = vm.allocateRawObject('Landroid/content/SharedPreferences;');
  object.$peer = { name: String(name ?? 'default'), path: filePath ?? null };
  if (!vm.$prefsObjects) vm.$prefsObjects = new Map();
  vm.$prefsObjects.set(object.$peer.name, object);
  if (filePath) {
    if (!vm.$sharedPrefsPaths) vm.$sharedPrefsPaths = new Map();
    vm.$sharedPrefsPaths.set(object.$peer.name, filePath);
    reloadSharedPreferencesFor(vm, object.$peer.name);
  }
  return object;
}

function sharedPrefsListeners(vm, name) {
  if (!vm.$prefsListeners) vm.$prefsListeners = new Map();
  if (!vm.$prefsListeners.has(name)) vm.$prefsListeners.set(name, new Set());
  return vm.$prefsListeners.get(name);
}

/** 向已注册的监听者派发 onSharedPreferenceChanged，回调在写入完成后触发。 */
function notifySharedPrefsChanged(vm, name, keys) {
  const listeners = vm.$prefsListeners?.get(name);
  if (!listeners || listeners.size === 0 || keys.length === 0) return;
  const prefs = vm.$prefsObjects?.get(name) ?? null;
  for (const key of keys) {
    for (const listener of [...listeners]) {
      try {
        vm.invokeInterface(listener, 'onSharedPreferenceChanged',
          '(Landroid/content/SharedPreferences;Ljava/lang/String;)V', [prefs, key]);
      } catch (_) {
        // 单个监听器异常不影响其他监听器和持久化结果。
      }
    }
  }
}

JAVA_CORE_CLASSES['Landroid/content/SharedPreferences;'] = nativeDef('Landroid/content/SharedPreferences;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, name) {
    this.name = String(name ?? 'default');
  }, { name: 'default' }),
  methods: {
    'getString(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? (fallback ?? null) : value;
    },
    'getInt(Ljava/lang/String;I)I': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? toInt(fallback) : toInt(value);
    },
    'getLong(Ljava/lang/String;J)J': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? toLong(fallback) : toLong(value);
    },
    'getFloat(Ljava/lang/String;F)F': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? Number(fallback) || 0 : Number(value) || 0;
    },
    'getBoolean(Ljava/lang/String;Z)Z': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? (fallback ? 1 : 0) : (value ? 1 : 0);
    },
    'getStringSet(Ljava/lang/String;Ljava/util/Set;)Ljava/util/Set;': (self, [key, fallback], vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const value = store.get(jsString(key));
      return value === undefined ? (fallback ?? null) : value;
    },
    'contains(Ljava/lang/String;)Z': (self, [key], vm) => (sharedPrefsStore(vm, self.name).has(jsString(key)) ? 1 : 0),
    'getAll()Ljava/util/Map;': (self, _args, vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const map = makeMap(vm);
      for (const [k, v] of store) map.$peer.map.set(k, v);
      return map;
    },
    'edit()Landroid/content/SharedPreferences$Editor;': (self, _args, vm) => {
      const editor = vm.allocateRawObject('Landroid/content/SharedPreferences$Editor;');
      editor.$peer = { name: self.name, pending: new Map(), clear: false };
      return editor;
    },
    'registerOnSharedPreferenceChangeListener(Landroid/content/SharedPreferences$OnSharedPreferenceChangeListener;)V': (self, [listener], vm) => {
      if (listener) sharedPrefsListeners(vm, self.name).add(listener);
    },
    'unregisterOnSharedPreferenceChangeListener(Landroid/content/SharedPreferences$OnSharedPreferenceChangeListener;)V': (self, [listener], vm) => {
      if (listener) sharedPrefsListeners(vm, self.name).delete(listener);
    },
  },
});

JAVA_CORE_CLASSES['Landroid/content/SharedPreferences$Editor;'] = nativeDef('Landroid/content/SharedPreferences$Editor;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.name = 'default';
    this.pending = new Map();
    this.clear = false;
  }, { name: 'default', pending: null, clear: false }),
  methods: {
    'putString(Ljava/lang/String;Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), value ?? null);
      return self.$object ?? self;
    },
    'putInt(Ljava/lang/String;I)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), toInt(value));
      return self.$object ?? self;
    },
    'putLong(Ljava/lang/String;J)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), toLong(value));
      return self.$object ?? self;
    },
    'putFloat(Ljava/lang/String;F)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), Number(value) || 0);
      return self.$object ?? self;
    },
    'putBoolean(Ljava/lang/String;Z)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), value ? 1 : 0);
      return self.$object ?? self;
    },
    'putStringSet(Ljava/lang/String;Ljava/util/Set;)Landroid/content/SharedPreferences$Editor;': (self, [key, value]) => {
      self.pending.set(jsString(key), value ?? null);
      return self.$object ?? self;
    },
    'remove(Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;': (self, [key]) => {
      self.pending.set(jsString(key), undefined);
      return self.$object ?? self;
    },
    'clear()Landroid/content/SharedPreferences$Editor;': (self) => {
      self.clear = true;
      return self.$object ?? self;
    },
    'commit()Z': (self, _args, vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const changed = new Set(self.pending.keys());
      if (self.clear) for (const key of store.keys()) changed.add(key);
      if (self.clear) store.clear();
      for (const [key, value] of self.pending) {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      }
      self.pending.clear();
      self.clear = false;
      persistSharedPreferencesFor(vm, self.name);
      notifySharedPrefsChanged(vm, self.name, [...changed]);
      return 1;
    },
    'apply()V': (self, _args, vm) => {
      const store = sharedPrefsStore(vm, self.name);
      const changed = new Set(self.pending.keys());
      if (self.clear) for (const key of store.keys()) changed.add(key);
      if (self.clear) store.clear();
      for (const [key, value] of self.pending) {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      }
      self.pending.clear();
      self.clear = false;
      persistSharedPreferencesFor(vm, self.name);
      notifySharedPrefsChanged(vm, self.name, [...changed]);
    },
  },
});

function preferenceDefaultValue(vm, attr) {
  if (!attr || !attr.name) return undefined;
  const value = attr.value;
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'object') {
    if ('reference' in value) return undefined;
    if (typeof value.string === 'string') return value.string;
    return undefined;
  }
  return value;
}

function collectPreferenceDefaults(vm, node, out) {
  if (!node) return;
  const attrs = Array.isArray(node.attrs) ? node.attrs : [];
  const keyAttr = attrs.find((a) => a?.name === 'key');
  const defaultAttr = attrs.find((a) => a?.name === 'defaultValue');
  if (keyAttr && typeof keyAttr.value === 'string' && defaultAttr && defaultAttr.value !== undefined && defaultAttr.value !== null) {
    const normalized = preferenceDefaultValue(vm, defaultAttr);
    if (normalized !== undefined) out.set(keyAttr.value, normalized);
  }
  for (const child of node.children || []) collectPreferenceDefaults(vm, child, out);
}

function applyPreferenceDefaults(vm, resId) {
  const apk = vm?.apk;
  if (!apk || !apk.resourceTable || typeof apk.zipEntry !== 'function') return;
  const entry = apk.resourceTable.getEntry(resId);
  if (!entry || typeof entry.value !== 'string') return;
  const path = String(entry.value);
  let xml = apk.xmlCache?.get(path);
  if (!xml) {
    try {
      xml = parseBinaryXml(apk.zipEntry(path));
      apk.xmlCache?.set(path, xml);
    } catch (error) {
      void error;
      return;
    }
  }
  const root = xml?.root?.children?.find((c) => c.type === 'element') || null;
  if (!root) return;
  const defaults = new Map();
  collectPreferenceDefaults(vm, root, defaults);
  if (!defaults.size) return;
  const storeName = `${vm.packageName || 'app'}_preferences`;
  const store = sharedPrefsStore(vm, storeName);
  for (const [key, value] of defaults) {
    if (!store.has(key)) store.set(key, value);
  }
}

function makeSharedPreferences(vm, name) {
  const object = vm.allocateRawObject('Landroid/content/SharedPreferences;');
  object.$peer = { name: String(name ?? 'default') };
  const key = String(name ?? 'default');
  return object;
}

JAVA_CORE_CLASSES['Landroid/preference/PreferenceManager;'] = nativeDef('Landroid/preference/PreferenceManager;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.preferencesMode = 0;
    this.storageType = 'default';
  }, { vm: null, preferencesMode: 0, storageType: 'default' }),
  staticFields: new Map([
    ['KEY_HAS_SET_DEFAULT_VALUES:Ljava/lang/String;', '_has_set_default_values'],
    ['METADATA_KEY_PREFERENCES:Ljava/lang/String;', 'android.preference'],
  ]),
  staticMethods: {
    'getDefaultSharedPreferences(Landroid/content/Context;)Landroid/content/SharedPreferences;': (_self, _args, vm) =>
      makeSharedPreferences(vm, (vm.packageName || 'app') + '_preferences'),
    'getDefaultSharedPreferencesName(Landroid/content/Context;)Ljava/lang/String;': (_self, _args, vm) =>
      (vm.packageName || 'app') + '_preferences',
    'setDefaultValues(Landroid/content/Context;ILjava/lang/Boolean;)V': (_self, args, vm) => {
      const [, resId] = args;
      applyPreferenceDefaults(vm, resId);
    },
  },
});

JAVA_CORE_CLASSES['Landroid/content/pm/ConfigurationInfo;'] = nativeDef('Landroid/content/pm/ConfigurationInfo;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.reqGlEsVersion = 0x00030000;
    this.glEsVersion = 0x00030000;
  }, {}),
  instanceFields: [
    ['reqGlEsVersion:I', 0x00030000],
    ['glEsVersion:I', 0x00030000],
  ],
  methods: {
    '<init>(Landroid/content/pm/ConfigurationInfo;)V': (self, [other]) => {
      const peer = other?.$peer ?? other;
      if (!peer) return;
      Object.assign(self, peer);
    },
    'getGlEsVersion()Ljava/lang/String;': (self) => {
      const version = Number(self.glEsVersion ?? self.reqGlEsVersion) || 0;
      return `${(version >> 16) & 0xffff}.${version & 0xffff}`;
    },
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel, flags]) => {
      const parcelPeer = parcel?.$peer ?? parcel;
      if (!parcelPeer || typeof parcelPeer !== 'object') return;
      (parcelPeer.written ||= []).push({
        kind: 'ConfigurationInfo',
        reqGlEsVersion: Number(self.reqGlEsVersion) | 0,
        glEsVersion: Number(self.glEsVersion) | 0,
        flags: toInt(flags),
      });
    },
  },
});

JAVA_CORE_CLASSES['Landroid/bluetooth/BluetoothManager;'] = nativeDef('Landroid/bluetooth/BluetoothManager;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
  }, {}),
  methods: {
    '<init>(Landroid/content/Context;)V': (self, [context]) => {
      self.context = context ?? null;
    },
    'getAdapter()Landroid/bluetooth/BluetoothAdapter;': () => null,
    'getConnectedDevices(I)Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
    'getDevicesMatchingConnectionStates(I[I)Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
    'getConnectionState(Landroid/bluetooth/BluetoothDevice;I)I': (_self, [device, _profile], vm) => {
      if (device === null || device === undefined) {
        vm.throwException('Ljava/lang/IllegalArgumentException;', 'BluetoothDevice is null');
      }
      // 宿主没有蓝牙适配器，按 BluetoothProfile.STATE_DISCONNECTED 返回。
      return 0;
    },
    'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;)Landroid/bluetooth/BluetoothGattServer;':
      (_self, [context, callback], vm) => openGattServer(vm, context, callback),
    'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;Z)Landroid/bluetooth/BluetoothGattServer;':
      (_self, [context, callback], vm) => openGattServer(vm, context, callback),
    'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;I)Landroid/bluetooth/BluetoothGattServer;':
      (_self, [context, callback], vm) => openGattServer(vm, context, callback),
    'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;IZ)Landroid/bluetooth/BluetoothGattServer;':
      (_self, [context, callback], vm) => openGattServer(vm, context, callback),
  },
  staticMethods: {
    'resolveAttributionSource(Landroid/content/Context;)Landroid/content/AttributionSource;': (_self, [context], vm) => {
      const contextPeer = context?.$peer ?? context ?? {};
      const source = vm.allocateRawObject('Landroid/content/AttributionSource;');
      source.$peer = {
        packageName: typeof contextPeer.packageName === 'string' ? contextPeer.packageName : (vm.packageName ?? ''),
        attributionTag: contextPeer.attributionTag ?? null,
        uid: Number(contextPeer.uid) || 0,
        pid: 0,
        deviceId: 0,
        token: null,
      };
      return source;
    },
  },
});

/** BluetoothManager.openGattServer 公共入口：参数校验后因宿主无蓝牙适配器返回 null。 */
function openGattServer(vm, context, callback) {
  if (context === null || context === undefined || callback === null || callback === undefined) {
    vm.throwException('Ljava/lang/IllegalArgumentException;', 'null parameter');
  }
  return null;
}

JAVA_CORE_CLASSES['Landroid/app/ActivityManager;'] = nativeDef('Landroid/app/ActivityManager;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
  }, {}),
  methods: {
    'getDeviceConfigurationInfo()Landroid/content/pm/ConfigurationInfo;': (_self, _args, vm) =>
      vm.instantiate('Landroid/content/pm/ConfigurationInfo;', []),
    'getMemoryClass()I': () => 256,
    'getLargeMemoryClass()I': () => 512,
    'isLowRamDevice()Z': () => 0,
    'getMemoryInfo(Landroid/app/ActivityManager$MemoryInfo;)V': (_self, [info]) => {
      const peer = info?.$peer || info;
      if (peer) {
        const caps = deviceCapabilities();
        peer.availMem = caps.availBytes;
        peer.totalMem = caps.memoryBytes;
        peer.threshold = 256 * 1024 * 1024;
      }
    },
    'getRunningAppProcesses()Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
    'getRunningServices(I)Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
  },
});

JAVA_CORE_CLASSES['Landroid/app/ActivityManager$MemoryInfo;'] = nativeDef('Landroid/app/ActivityManager$MemoryInfo;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    const caps = deviceCapabilities();
    this.availMem = caps.availBytes;
    this.totalMem = caps.memoryBytes;
    this.threshold = 256 * 1024 * 1024;
  }, {}),
  instanceFields: [
    ['availMem:J', 2 * 1024 * 1024 * 1024],
    ['totalMem:J', 4 * 1024 * 1024 * 1024],
    ['threshold:J', 256 * 1024 * 1024],
  ],
  methods: {
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel, flags]) => {
      const parcelPeer = parcel?.$peer ?? parcel;
      if (!parcelPeer || typeof parcelPeer !== 'object') return;
      (parcelPeer.written ||= []).push({
        kind: 'ActivityManager.MemoryInfo',
        availMem: BigInt(self.availMem ?? 0),
        totalMem: BigInt(self.totalMem ?? 0),
        threshold: BigInt(self.threshold ?? 0),
        lowMemory: !!self.lowMemory,
        flags: toInt(flags),
      });
    },
    'readFromParcel(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const parcelPeer = parcel?.$peer ?? parcel;
      const written = parcelPeer?.written;
      const snapshot = Array.isArray(written)
        ? [...written].reverse().find((entry) => entry?.kind === 'ActivityManager.MemoryInfo')
        : null;
      if (!snapshot) return;
      self.availMem = snapshot.availMem;
      self.totalMem = snapshot.totalMem;
      self.threshold = snapshot.threshold;
      self.lowMemory = snapshot.lowMemory;
    },
  },
});

function makeExecutor(vm, descriptor = 'Ljava/util/concurrent/ExecutorService;') {
  const object = vm.allocateRawObject(descriptor);
  object.$peer = { vm, shutdown: false };
  return object;
}

/**
 * 线程池任务在真实设备上运行于工作线程。模拟器没有真正并发，
 * 但需要让 Thread.currentThread()/Looper.isMainThread() 在任务期间表现为非主线程，
 * 否则 Room 等库的 main-thread 断言会误报。
 */
function runAsWorkerThread(vm, fn) {
  if (!vm) return fn();
  const previous = vm.currentThreadOverride;
  if (!vm.workerThreadObject) {
    vm.workerThreadObject = vm.wrapPeer({
      constructor: { $descriptor: 'Ljava/lang/Thread;' },
      threadName: 'pool-worker',
    });
  }
  vm.currentThreadOverride = vm.workerThreadObject;
  try {
    return fn();
  } finally {
    vm.currentThreadOverride = previous;
  }
}

function executorDef(descriptor) {
  return nativeDef(descriptor, {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/concurrent/Executor;'],
    ctor: peerClass(function (vm) {
      this.vm = vm;
      this.shutdown = false;
    }, { shutdown: false }),
    methods: {
      'execute(Ljava/lang/Runnable;)V': (self, [runnable]) => {
        if (self.shutdown || !runnable) return;
        try {
          runAsWorkerThread(self.vm, () => self.vm.runRunnable(runnable));
        } catch (error) {
          // Executor.execute 是异步提交，任务异常不应回卷调用者。
          self.vm.uncaughtThreadError = self.vm.uncaughtThreadError || error;
          self.vm.log?.('error', 'thread', `线程池任务未捕获异常: ${error?.message || error}`);
        }
      },
      'submit(Ljava/lang/Runnable;)Ljava/util/concurrent/Future;': (self, [runnable], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/Future;');
        future.$peer = { done: true, cancelled: false, result: null };
        if (!self.shutdown && runnable) {
          try { runAsWorkerThread(vm, () => vm.runRunnable(runnable)); } catch (_) {}
        }
        return future;
      },
      'submit(Ljava/lang/Runnable;Ljava/lang/Object;)Ljava/util/concurrent/Future;': (self, [runnable, result], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/Future;');
        future.$peer = { done: true, cancelled: false, result: result ?? null };
        if (!self.shutdown && runnable) {
          try { runAsWorkerThread(vm, () => vm.runRunnable(runnable)); } catch (_) {}
        }
        return future;
      },
      'submit(Ljava/util/concurrent/Callable;)Ljava/util/concurrent/Future;': (self, [callable], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/Future;');
        future.$peer = { done: true, cancelled: false, result: null };
        if (!self.shutdown && callable) {
          try { future.$peer.result = runAsWorkerThread(vm, () => vm.invokeInterface(callable, 'call', '()Ljava/lang/Object;', [])); } catch (_) {}
        }
        return future;
      },
      'shutdown()V': (self) => { self.shutdown = true; },
      'shutdownNow()Ljava/util/List;': (self, _args, vm) => {
        self.shutdown = true;
        return makeList(vm, []);
      },
      'isShutdown()Z': (self) => (self.shutdown ? 1 : 0),
      'isTerminated()Z': (self) => (self.shutdown ? 1 : 0),
      'awaitTermination(JLjava/util/concurrent/TimeUnit;)Z': () => 1,
      'schedule(Ljava/lang/Runnable;JLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/ScheduledFuture;': (self, [runnable], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/ScheduledFuture;');
        future.$peer = { done: true, cancelled: false };
        if (!self.shutdown && runnable) { try { runAsWorkerThread(self.vm, () => self.vm.runRunnable(runnable)); } catch (_) {} }
        return future;
      },
      'scheduleAtFixedRate(Ljava/lang/Runnable;JJLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/ScheduledFuture;': (self, [runnable], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/ScheduledFuture;');
        future.$peer = { done: false, cancelled: false, periodic: true };
        return future;
      },
      'scheduleWithFixedDelay(Ljava/lang/Runnable;JJLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/ScheduledFuture;': (self, [runnable], vm) => {
        const future = vm.allocateRawObject('Ljava/util/concurrent/ScheduledFuture;');
        future.$peer = { done: false, cancelled: false, periodic: true };
        return future;
      },
    },
  });
}

JAVA_CORE_CLASSES['Ljava/util/concurrent/Executor;'] = nativeDef('Ljava/util/concurrent/Executor;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'execute(Ljava/lang/Runnable;)V': (self, [runnable], vm) => {
      if (vm.handler) vm.handler.post(runnable);
      else vm.runRunnable(runnable);
    },
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/ExecutorService;'] = executorDef('Ljava/util/concurrent/ExecutorService;');
JAVA_CORE_CLASSES['Ljava/util/concurrent/ScheduledExecutorService;'] = nativeDef('Ljava/util/concurrent/ScheduledExecutorService;', {
  super: 'Ljava/util/concurrent/ExecutorService;',
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/ScheduledFuture;'] = nativeDef('Ljava/util/concurrent/ScheduledFuture;', {
  super: 'Ljava/util/concurrent/Future;',
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/Future;'] = nativeDef('Ljava/util/concurrent/Future;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.done = true;
    this.cancelled = false;
    this.result = null;
  }, { done: true, cancelled: false, result: null }),
  methods: {
    'get()Ljava/lang/Object;': (self) => self.result ?? null,
    'get(JLjava/util/concurrent/TimeUnit;)Ljava/lang/Object;': (self) => self.result ?? null,
    'cancel(Z)Z': (self) => { self.cancelled = true; return 1; },
    'isCancelled()Z': (self) => (self.cancelled ? 1 : 0),
    'isDone()Z': (self) => (self.done ? 1 : 0),
  },
});

/** 把时间值从 Unit 换算到目标单位（整数除法，与 java.util.concurrent.TimeUnit 一致）。 */
function convertTimeUnit(value, fromName, toName) {
  const nanos = { NANOSECONDS: 1n, MICROSECONDS: 1000n, MILLISECONDS: 1000000n, SECONDS: 1000000000n, MINUTES: 60000000000n, HOURS: 3600000000000n, DAYS: 86400000000000n };
  const amount = toLong(value) * (nanos[fromName] ?? 1n);
  return amount / (nanos[toName] ?? 1n);
}

JAVA_CORE_CLASSES['Ljava/util/concurrent/TimeUnit;'] = nativeDef('Ljava/util/concurrent/TimeUnit;', {
  super: 'Ljava/lang/Enum;',
  ctor: peerClass(function (vm, object, name, ordinal) {
    this.name = String(name ?? 'NANOSECONDS');
    this.ordinal = toInt(ordinal);
  }, { name: 'NANOSECONDS', ordinal: 0 }),
  methods: {
    'toNanos(J)J': (self, [value]) => {
      const scale = { NANOSECONDS: 1n, MICROSECONDS: 1000n, MILLISECONDS: 1000000n, SECONDS: 1000000000n, MINUTES: 60000000000n, HOURS: 3600000000000n, DAYS: 86400000000000n };
      return toLong(value) * (scale[self.name] ?? 1n);
    },
    'toMillis(J)J': (self, [value]) => {
      const scale = { NANOSECONDS: 0n, MICROSECONDS: 0n, MILLISECONDS: 1n, SECONDS: 1000n, MINUTES: 60000n, HOURS: 3600000n, DAYS: 86400000n };
      return toLong(value) * (scale[self.name] ?? 1n);
    },
    'toHours(J)J': (self, [value]) => convertTimeUnit(value, self.name, 'HOURS'),
    'toMinutes(J)J': (self, [value]) => convertTimeUnit(value, self.name, 'MINUTES'),
    'toDays(J)J': (self, [value]) => convertTimeUnit(value, self.name, 'DAYS'),
    'toMicros(J)J': (self, [value]) => convertTimeUnit(value, self.name, 'MICROSECONDS'),
    'toSeconds(J)J': (self, [value]) => toLong(value),
    'name()Ljava/lang/String;': (self) => self.name || '',
  },
  staticFields: new Map(
    ['NANOSECONDS', 'MICROSECONDS', 'MILLISECONDS', 'SECONDS', 'MINUTES', 'HOURS', 'DAYS'].map((n, i) => [
      n + ':Ljava/util/concurrent/TimeUnit;',
      {
        lazy: (vm) => {
          const object = vm.allocateRawObject('Ljava/util/concurrent/TimeUnit;');
          object.$peer = { name: n, ordinal: i };
          return object;
        },
      },
    ])
  ),
  staticMethods: {
    'values()[Ljava/util/concurrent/TimeUnit;': (_self, _args, vm) => {
      const names = ['NANOSECONDS', 'MICROSECONDS', 'MILLISECONDS', 'SECONDS', 'MINUTES', 'HOURS', 'DAYS'];
      const def = vm.registry.resolve('Ljava/util/concurrent/TimeUnit;');
      const items = names.map((n, i) => {
        const key = n + ':Ljava/util/concurrent/TimeUnit;';
        let object = def?.staticValues?.get(key);
        if (!object) {
          object = vm.allocateRawObject('Ljava/util/concurrent/TimeUnit;');
          object.$peer = { name: n, ordinal: i };
          def?.staticValues?.set(key, object);
        }
        return object;
      });
      return vm.newArray('[Ljava/util/concurrent/TimeUnit;', items.length, items);
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/Executors;'] = nativeDef('Ljava/util/concurrent/Executors;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'newSingleThreadExecutor()Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newSingleThreadExecutor(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newCachedThreadPool()Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newCachedThreadPool(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newFixedThreadPool(I)Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newFixedThreadPool(ILjava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'newSingleThreadScheduledExecutor()Ljava/util/concurrent/ScheduledExecutorService;': (_self, _args, vm) => makeExecutor(vm, 'Ljava/util/concurrent/ScheduledExecutorService;'),
    'newSingleThreadScheduledExecutor(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ScheduledExecutorService;': (_self, _args, vm) => makeExecutor(vm, 'Ljava/util/concurrent/ScheduledExecutorService;'),
    'newScheduledThreadPool(I)Ljava/util/concurrent/ScheduledExecutorService;': (_self, _args, vm) => makeExecutor(vm, 'Ljava/util/concurrent/ScheduledExecutorService;'),
    'newScheduledThreadPool(ILjava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ScheduledExecutorService;': (_self, _args, vm) => makeExecutor(vm, 'Ljava/util/concurrent/ScheduledExecutorService;'),
    'newWorkStealingPool()Ljava/util/concurrent/ExecutorService;': (_self, _args, vm) => makeExecutor(vm),
    'defaultThreadFactory()Ljava/util/concurrent/ThreadFactory;': (_self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/util/concurrent/ThreadFactory;');
      object.$peer = { vm };
      return object;
    },
    // 「不可配置」只是封装语义，模拟器不需要禁止 setter，原样返回即可。
    'unconfigurableExecutorService(Ljava/util/concurrent/ExecutorService;)Ljava/util/concurrent/ExecutorService;': (_self, [executor]) => executor ?? null,
    'unconfigurableScheduledExecutorService(Ljava/util/concurrent/ScheduledExecutorService;)Ljava/util/concurrent/ScheduledExecutorService;': (_self, [executor]) => executor ?? null,
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/ThreadFactory;'] = nativeDef('Ljava/util/concurrent/ThreadFactory;', {
  super: 'Ljava/lang/Object;',
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/BlockingQueue;'] = nativeDef('Ljava/util/concurrent/BlockingQueue;', {
  super: 'Ljava/util/Collection;',
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/LinkedBlockingQueue;'] = nativeDef('Ljava/util/concurrent/LinkedBlockingQueue;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/concurrent/BlockingQueue;'],
  ctor: peerClass(function () {
    this.items = [];
    this.capacity = 0x7fffffff;
  }, { items: [], capacity: 0x7fffffff }),
  methods: {
    '<init>()V': () => undefined,
    '<init>(I)V': (self, [capacity]) => { self.capacity = toInt(capacity) || 0x7fffffff; },
    '<init>(Ljava/util/Collection;)V': (self, [collection]) => { self.items = [...collectionItems(collection)]; },
    'offer(Ljava/lang/Object;)Z': (self, [value]) => {
      if (self.items.length >= self.capacity) return false;
      self.items.push(value);
      return true;
    },
    'offer(Ljava/lang/Object;JLjava/util/concurrent/TimeUnit;)Z': (self, [value]) => {
      if (self.items.length >= self.capacity) return false;
      self.items.push(value);
      return true;
    },
    'put(Ljava/lang/Object;)V': (self, [value]) => { self.items.push(value); },
    'take()Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'poll()Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'poll(JLjava/util/concurrent/TimeUnit;)Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'peek()Ljava/lang/Object;': (self) => (self.items.length ? self.items[0] : null),
    'size()I': (self) => self.items.length,
    'isEmpty()Z': (self) => (self.items.length ? 0 : 1),
    'clear()V': (self) => { self.items.length = 0; },
    'add(Ljava/lang/Object;)Z': (self, [value]) => { self.items.push(value); return true; },
    'remove(Ljava/lang/Object;)Z': (self, [value]) => {
      const index = self.items.indexOf(value);
      if (index < 0) return false;
      self.items.splice(index, 1);
      return true;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value]) => (self.items.includes(value) ? 1 : 0),
    'remainingCapacity()I': (self) => Math.max(0, self.capacity - self.items.length),
    'drainTo(Ljava/util/Collection;)I': (self, [collection]) => drainQueueTo(self, collection),
    'drainTo(Ljava/util/Collection;I)I': (self, [collection, max]) => drainQueueTo(self, collection, toInt(max)),
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => vm.newArray('[Ljava/lang/Object;', self.items.length, [...self.items]),
  },
});

function drainQueueTo(self, collection, max = Infinity) {
  const target = collection?.$peer ?? collection;
  if (!Array.isArray(target?.items)) return 0;
  const values = self.items.splice(0, Math.max(0, max));
  target.items.push(...values);
  return values.length;
}

JAVA_CORE_CLASSES['Ljava/util/concurrent/ThreadPoolExecutor;'] = nativeDef('Ljava/util/concurrent/ThreadPoolExecutor;', {
  super: 'Ljava/util/concurrent/ExecutorService;',
  ctor: peerClass(function () {
    this.shutdown = false;
    this.queue = null;
  }, { shutdown: false, queue: null }),
  methods: {
    '<init>(IIJLjava/util/concurrent/TimeUnit;Ljava/util/concurrent/BlockingQueue;Ljava/util/concurrent/ThreadFactory;)V': (self, args) => {
      self.queue = args?.[5] ?? null;
    },
    '<init>(IIJLjava/util/concurrent/TimeUnit;Ljava/util/concurrent/BlockingQueue;Ljava/util/concurrent/ThreadFactory;Ljava/util/concurrent/RejectedExecutionHandler;)V': (self, args) => {
      self.queue = args?.[5] ?? null;
    },
    'allowCoreThreadTimeOut(Z)V': (self, [value]) => { self.allowCoreTimeOut = !!value; },
    'prestartAllCoreThreads()I': () => 0,
    'prestartCoreThread()Z': () => 0,
    'getPoolSize()I': () => 0,
    'getActiveCount()I': () => 0,
    'getLargestPoolSize()I': () => 0,
    'getCorePoolSize()I': () => 0,
    'getMaximumPoolSize()I': () => 1,
    'getTaskCount()J': () => 0n,
    'getCompletedTaskCount()J': () => 0n,
    'setCorePoolSize(I)V': () => undefined,
    'setMaximumPoolSize(I)V': () => undefined,
    'setKeepAliveTime(JLjava/util/concurrent/TimeUnit;)V': () => undefined,
    'getQueue()Ljava/util/concurrent/BlockingQueue;': (self) => self.queue ?? null,
    'purge()V': () => undefined,
  },
});

function normalizeCharsetName(value, fallback = 'UTF-8') {
  const name = String(jsString(value) || '').trim().toUpperCase();
  if (!name) return fallback;
  if (name === 'UTF8' || name === 'UTF-8') return 'UTF-8';
  if (name === 'US-ASCII' || name === 'ASCII' || name === '646') return 'US-ASCII';
  if (name === 'ISO-8859-1' || name === 'ISO8859-1' || name === 'LATIN1') return 'ISO-8859-1';
  if (name === 'UTF-16') return 'UTF-16';
  if (name === 'UTF-16BE') return 'UTF-16BE';
  if (name === 'UTF-16LE') return 'UTF-16LE';
  return String(jsString(value));
}

function makeCharset(vm, name) {
  const object = vm.allocateRawObject('Ljava/nio/charset/Charset;');
  object.$peer = { vm, name: normalizeCharsetName(name) };
  return object;
}

JAVA_CORE_CLASSES['Ljava/nio/charset/Charset;'] = nativeDef('Ljava/nio/charset/Charset;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (_vm, _object, name) {
    this.name = normalizeCharsetName(name);
  }, { name: 'UTF-8' }),
  methods: {
    'name()Ljava/lang/String;': (self) => self.name ?? 'UTF-8',
    'displayName()Ljava/lang/String;': (self) => self.name ?? 'UTF-8',
    'displayName(Ljava/util/Locale;)Ljava/lang/String;': (self) => self.name ?? 'UTF-8',
    'aliases()Ljava/util/Set;': (_self, _args, vm) => makeSet(vm, []),
    'canEncode()Z': () => 1,
    'isRegistered()Z': () => 1,
    'equals(Ljava/lang/Object;)Z': (self, [other]) => ((other?.$peer?.name ?? other?.name ?? '') === (self.name ?? '') ? 1 : 0),
    'hashCode()I': (self) => hashCode(self.name ?? 'UTF-8'),
    'compareTo(Ljava/nio/charset/Charset;)I': (self, [other]) =>
      String(self.name ?? '').localeCompare(String(other?.$peer?.name ?? '')),
    'toString()Ljava/lang/String;': (self) => self.name ?? 'UTF-8',
  },
  staticMethods: {
    'forName(Ljava/lang/String;)Ljava/nio/charset/Charset;': (_self, [name], vm) => makeCharset(vm, name),
    'isSupported(Ljava/lang/String;)Z': () => 1,
    'defaultCharset()Ljava/nio/charset/Charset;': (_self, _args, vm) => makeCharset(vm, 'UTF-8'),
    'availableCharsets()Ljava/util/SortedMap;': (_self, _args, vm) => makeMap(vm),
  },
  staticFields: new Map(
    ['UTF-8', 'US-ASCII', 'ISO-8859-1', 'UTF-16', 'UTF-16BE', 'UTF-16LE'].map((name) => [
      name.replace(/-/g, '_') + ':Ljava/nio/charset/Charset;',
      { lazy: (vm) => makeCharset(vm, name) },
    ])
  ),
});

JAVA_CORE_CLASSES['Ljava/nio/charset/StandardCharsets;'] = nativeDef('Ljava/nio/charset/StandardCharsets;', {
  super: 'Ljava/lang/Object;',
  staticFields: new Map(
    ['UTF-8', 'US-ASCII', 'ISO-8859-1', 'UTF-16', 'UTF-16BE', 'UTF-16LE'].map((name) => [
      name.replace(/-/g, '_') + ':Ljava/nio/charset/Charset;',
      { lazy: (vm) => makeCharset(vm, name) },
    ])
  ),
});

JAVA_CORE_CLASSES['Landroid/animation/TimeInterpolator;'] = nativeDef('Landroid/animation/TimeInterpolator;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getInterpolation(F)F': (self, [input]) => {
      const value = Number(input) || 0;
      self.lastInterpolation = value;
      return value;
    },
  },
});
JAVA_CORE_CLASSES['Landroid/view/animation/Interpolator;'] = nativeDef('Landroid/view/animation/Interpolator;', { super: 'Ljava/lang/Object;' });
JAVA_CORE_CLASSES['Landroid/view/animation/LinearInterpolator;'] = nativeDef('Landroid/view/animation/LinearInterpolator;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/view/animation/Interpolator;'],
  ctor: peerClass(function () {}, {}),
});
JAVA_CORE_CLASSES['Landroid/animation/Animator$AnimatorListener;'] = nativeDef('Landroid/animation/Animator$AnimatorListener;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'onAnimationStart(Landroid/animation/Animator;Z)V': () => undefined,
    'onAnimationEnd(Landroid/animation/Animator;Z)V': () => undefined,
    'onAnimationStart(Landroid/animation/Animator;)V': (self, [animator], vm) => {
      vm.invokeByName('onAnimationStart', '(Landroid/animation/Animator;Z)V', self.$object ?? self, [animator, false]);
    },
    'onAnimationEnd(Landroid/animation/Animator;)V': (self, [animator], vm) => {
      vm.invokeByName('onAnimationEnd', '(Landroid/animation/Animator;Z)V', self.$object ?? self, [animator, false]);
    },
    'onAnimationCancel(Landroid/animation/Animator;)V': (self, [animator]) => {
      self.cancelledAnimator = animator ?? null;
    },
    'onAnimationRepeat(Landroid/animation/Animator;)V': (self, [animator]) => {
      self.repeatedAnimator = animator ?? null;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Locale;'] = nativeDef('Ljava/util/Locale;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, language, country) {
    this.language = String(language ?? 'en').toLowerCase();
    this.country = String(country ?? 'US').toUpperCase();
  }, { language: 'en', country: 'US' }),
  methods: {
    'getLanguage()Ljava/lang/String;': (self) => self.language || 'en',
    'getCountry()Ljava/lang/String;': (self) => self.country || 'US',
    'toString()Ljava/lang/String;': (self) => (self.language || 'en') + '_' + (self.country || 'US'),
  },
  staticMethods: {
    'getDefault()Ljava/util/Locale;': (_self, _args, vm) => getDefaultLocale(vm),
    'forLanguageTag(Ljava/lang/String;)Ljava/util/Locale;': (_self, [tag], vm) => {
      const raw = String(jsString(tag) || '').replace(/_/g, '-');
      const [lang, country] = raw.split('-');
      const object = vm.allocateRawObject('Ljava/util/Locale;');
      object.$peer = { language: (lang || 'en').toLowerCase(), country: (country || '').toUpperCase() };
      return object;
    },
  },
  staticFields: new Map([['US:Ljava/util/Locale;', null], ['ENGLISH:Ljava/util/Locale;', null], ['ROOT:Ljava/util/Locale;', null]]),
});

function decimalFormatOptions(pattern) {
  const text = String(pattern ?? '#.##');
  const halves = text.split(';');
  const positive = analyzeDecimalSubpattern(halves[0] ?? '#.##');
  const negative = halves.length > 1 ? analyzeDecimalSubpattern(halves[1]) : null;
  const percent = positive.core.includes('%') || positive.suffix.includes('%');
  const permille = positive.core.includes('\u2030') || positive.suffix.includes('\u2030');
  const multiplier = percent ? 100 : (permille ? 1000 : 1);
  const options = {
    pattern: text,
    maxFractionDigits: positive.maxFractionDigits,
    minFractionDigits: positive.minFractionDigits,
    minIntegerDigits: Math.max(1, positive.minIntegerDigits),
    grouping: positive.grouping,
    groupingSize: positive.groupingSize || 3,
    multiplier,
    positivePrefix: positive.prefix,
    positiveSuffix: positive.suffix,
    negativePrefix: negative ? negative.prefix : `-${positive.prefix}`,
    negativeSuffix: negative ? negative.suffix : positive.suffix,
    decimalSeparatorAlwaysShown: false,
    parseBigDecimal: false,
    parseIntegerOnly: false,
    explicitMaxIntegerDigits: false,
    maxIntegerDigits: 0,
    roundingMode: null,
  };
  if (percent) {
    options.positiveSuffix = options.positiveSuffix || '%';
    options.negativeSuffix = options.negativeSuffix || '%';
  } else if (permille) {
    options.positiveSuffix = options.positiveSuffix || '\u2030';
    options.negativeSuffix = options.negativeSuffix || '\u2030';
  }
  return options;
}

function analyzeDecimalSubpattern(source) {
  const part = String(source ?? '');
  const first = part.search(/[0#.,]/);
  const last = part.length - 1 - [...part].reverse().join('').search(/[0#.,]/);
  const prefix = first > 0 ? part.slice(0, first) : '';
  const suffix = last >= 0 && last + 1 < part.length ? part.slice(last + 1) : '';
  const core = first >= 0 && last >= first ? part.slice(first, last + 1) : '';
  const dot = core.indexOf('.');
  let maxFractionDigits = 0;
  let minFractionDigits = 0;
  if (dot >= 0) {
    for (let index = dot + 1; index < core.length; index++) {
      const ch = core[index];
      if (ch !== '0' && ch !== '#') break;
      maxFractionDigits++;
      if (ch === '0') minFractionDigits++;
    }
  }
  const integerPart = dot >= 0 ? core.slice(0, dot) : core;
  const commas = [];
  let minIntegerDigits = 0;
  for (let index = 0; index < integerPart.length; index++) {
    const ch = integerPart[index];
    if (ch === ',') commas.push(index);
    else if (ch === '0') minIntegerDigits++;
  }
  const grouping = commas.length > 0;
  const groupingSize = grouping ? Math.max(1, integerPart.length - commas[commas.length - 1] - 1) : 3;
  return { prefix, suffix, core, maxFractionDigits, minFractionDigits, minIntegerDigits, grouping, groupingSize };
}

function groupDecimalDigits(text, size = 3) {
  const negative = text.startsWith('-');
  const body = negative ? text.slice(1) : text;
  const [integer, fraction] = body.split('.');
  const group = Math.max(1, size | 0);
  let grouped = '';
  for (let index = 0; index < integer.length; index++) {
    if (index > 0 && (integer.length - index) % group === 0) grouped += ',';
    grouped += integer[index];
  }
  return (negative ? '-' : '') + grouped + (fraction !== undefined ? '.' + fraction : '');
}

function formatDecimalNumber(value, options) {
  const opt = options || {};
  const number = Number(value) * (opt.multiplier === undefined ? 1 : Number(opt.multiplier) || 0);
  if (Number.isNaN(number)) return opt.positivePrefix ? `${opt.positivePrefix}NaN${opt.positiveSuffix ?? ''}` : 'NaN';
  if (number === Infinity) return '\u221e';
  if (number === -Infinity) return '-\u221e';
  const negative = number < 0 || Object.is(number, -0);
  const fixed = Math.abs(number).toFixed(opt.maxFractionDigits ?? 2);
  let [integer, fraction] = fixed.split('.');
  const minInt = Math.max(0, opt.minIntegerDigits ?? 1);
  while (integer.length < minInt) integer = '0' + integer;
  if (opt.explicitMaxIntegerDigits && opt.maxIntegerDigits >= 0 && integer.length > opt.maxIntegerDigits) {
    integer = integer.slice(integer.length - opt.maxIntegerDigits);
  }
  if (fraction !== undefined) {
    while (fraction.length > (opt.minFractionDigits ?? 0) && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  }
  const dot = fraction ? '.' + fraction : (opt.decimalSeparatorAlwaysShown ? '.' : '');
  let body = integer + dot;
  if (opt.grouping) body = groupDecimalDigits(body, opt.groupingSize || 3);
  const prefix = negative ? (opt.negativePrefix ?? '-') : (opt.positivePrefix ?? '');
  const suffix = negative ? (opt.negativeSuffix ?? '') : (opt.positiveSuffix ?? '');
  return prefix + body + suffix;
}

function parseDecimalValue(text, options) {
  const opt = options || {};
  let source = String(jsString(text) ?? '').trim();
  let negative = false;
  const negPrefix = opt.negativePrefix ?? '-';
  const negSuffix = opt.negativeSuffix ?? '';
  if (negPrefix && source.startsWith(negPrefix)) {
    negative = true;
    source = source.slice(negPrefix.length);
  } else {
    const posPrefix = opt.positivePrefix ?? '';
    if (posPrefix && source.startsWith(posPrefix)) source = source.slice(posPrefix.length);
    if (source.startsWith('-')) {
      negative = true;
      source = source.slice(1);
    }
  }
  if (negSuffix && source.endsWith(negSuffix)) source = source.slice(0, -negSuffix.length);
  const posSuffix = opt.positiveSuffix ?? '';
  if (posSuffix && source.endsWith(posSuffix)) source = source.slice(0, -posSuffix.length);
  source = source.replace(/,/g, '');
  const parsed = parseFloat(source);
  if (Number.isNaN(parsed)) return null;
  const multiplier = Number(opt.multiplier) || 1;
  return (negative ? -parsed : parsed) / multiplier;
}

function appendToCharBuffer(buffer, text) {
  const peer = buffer?.$peer ?? buffer;
  if (peer && Array.isArray(peer.parts)) {
    peer.parts.push(text);
    return buffer;
  }
  if (peer) {
    peer.parts = [String(text)];
    return buffer;
  }
  return buffer;
}

function updateFieldPosition(position, begin, end) {
  const peer = position?.$peer;
  if (!peer) return;
  peer.beginIndex = begin;
  peer.endIndex = end;
}


JAVA_CORE_CLASSES['Ljava/text/DecimalFormatSymbols;'] = nativeDef('Ljava/text/DecimalFormatSymbols;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.decimalSeparator = '.';
    this.groupingSeparator = ',';
    this.zeroDigit = '0';
  }, { decimalSeparator: '.', groupingSeparator: ',', zeroDigit: '0' }),
  methods: {
    '<init>()V': () => undefined,
    '<init>(Ljava/util/Locale;)V': () => undefined,
    'getDecimalSeparator()C': (self) => (self.decimalSeparator || '.').charCodeAt(0),
    'getGroupingSeparator()C': (self) => (self.groupingSeparator || ',').charCodeAt(0),
    'getZeroDigit()C': (self) => (self.zeroDigit || '0').charCodeAt(0),
    'setDecimalSeparator(C)V': (self, [value]) => { self.decimalSeparator = String.fromCharCode(toInt(value)); },
    'setGroupingSeparator(C)V': (self, [value]) => { self.groupingSeparator = String.fromCharCode(toInt(value)); },
    'setZeroDigit(C)V': (self, [value]) => { self.zeroDigit = String.fromCharCode(toInt(value)); },
  },
  staticMethods: {
    'getInstance()Ljava/text/DecimalFormatSymbols;': (_self, _args, vm) =>
      vm.allocateRawObject('Ljava/text/DecimalFormatSymbols;'),
    'getInstance(Ljava/util/Locale;)Ljava/text/DecimalFormatSymbols;': (_self, _args, vm) =>
      vm.allocateRawObject('Ljava/text/DecimalFormatSymbols;'),
  },
});

JAVA_CORE_CLASSES['Ljava/text/DecimalFormat;'] = nativeDef('Ljava/text/DecimalFormat;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.options = decimalFormatOptions('#.##');
    this.symbols = null;
  }, { options: null, symbols: null }),
  methods: {
    '<init>()V': (self) => { self.options = decimalFormatOptions('#.##'); },
    '<init>(Ljava/lang/String;)V': (self, [pattern]) => {
      self.options = decimalFormatOptions(jsString(pattern));
    },
    '<init>(Ljava/lang/String;Ljava/text/DecimalFormatSymbols;)V': (self, [pattern, symbols]) => {
      self.options = decimalFormatOptions(jsString(pattern));
      self.symbols = symbols;
    },
    'format(D)Ljava/lang/String;': (self, [value]) => formatDecimalNumber(Number(value), self.options),
    'format(J)Ljava/lang/String;': (self, [value]) => formatDecimalNumber(Number(value), self.options),
    'format(Ljava/lang/Object;)Ljava/lang/String;': (self, [value]) => formatDecimalValue(self, value),
    'applyPattern(Ljava/lang/String;)V': (self, [pattern]) => {
      self.options = decimalFormatOptions(jsString(pattern));
    },
    'setMaximumFractionDigits(I)V': (self, [value]) => {
      self.options.maxFractionDigits = Math.max(0, toInt(value));
    },
    'setMinimumFractionDigits(I)V': (self, [value]) => {
      self.options.minFractionDigits = Math.max(0, toInt(value));
    },
    'setGroupingUsed(Z)V': (self, [value]) => {
      self.options.grouping = !!value;
    },
    'setDecimalSeparatorAlwaysShown(Z)V': () => undefined,
    'setRoundingMode(Ljava/math/RoundingMode;)V': () => undefined,
    'getDecimalFormatSymbols()Ljava/text/DecimalFormatSymbols;': (self, _args, vm) =>
      self.symbols ?? vm.allocateRawObject('Ljava/text/DecimalFormatSymbols;'),
  },
});

JAVA_CORE_CLASSES['Ljava/lang/ThreadLocal;'] = nativeDef('Ljava/lang/ThreadLocal;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.hasValue = false;
    this.value = null;
  }, { hasValue: false, value: null }),
  methods: {
    'get()Ljava/lang/Object;': (self) => (self.hasValue ? self.value : null),
    'set(Ljava/lang/Object;)V': (self, [value]) => {
      self.hasValue = true;
      self.value = value;
    },
    'remove()V': (self) => {
      self.hasValue = false;
      self.value = null;
    },
    'initialValue()Ljava/lang/Object;': () => null,
  },
});

JAVA_CORE_CLASSES['Landroid/text/SpannableString;'] = nativeDef('Landroid/text/SpannableString;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/text/Spannable;', 'Ljava/lang/CharSequence;'],
  ctor: peerClass(function (vm, object, source) {
    this.text = jsString(source);
    this.spans = [];
  }, { text: '', spans: [] }),
  methods: {
    '<init>()V': (self) => {
      self.text = '';
      self.spans = [];
    },
    '<init>(Ljava/lang/CharSequence;)V': (self, [source]) => {
      self.text = jsString(source);
      self.spans = [];
    },
    '<init>(Ljava/lang/String;)V': (self, [source]) => {
      self.text = jsString(source);
      self.spans = [];
    },
    '<init>(Ljava/lang/CharSequence;Z)V': (self, [source, ignoreNoCopySpan]) => {
      self.text = jsString(source);
      const sourcePeer = source?.$peer;
      const spans = Array.isArray(sourcePeer?.spans) ? sourcePeer.spans : [];
      self.spans = spans
        .filter((entry) => !ignoreNoCopySpan || !spannableIsNoCopySpan(entry.span))
        .map((entry) => ({ ...entry }));
    },
    'toString()Ljava/lang/String;': (self) => self.text || '',
    'length()I': (self) => (self.text || '').length,
    'setSpan(Ljava/lang/Object;III)V': (self, [span, start, end, flags]) => {
      self.spans.push({ span, start: toInt(start), end: toInt(end), flags: toInt(flags) });
    },
    'removeSpan(Ljava/lang/Object;)V': (self, [span]) => {
      self.spans = (self.spans || []).filter((entry) => entry.span !== span);
    },
    'getSpanStart(Ljava/lang/Object;)I': (self, [span]) => self.spans.find((s) => s.span === span)?.start ?? -1,
    'getSpanEnd(Ljava/lang/Object;)I': (self, [span]) => self.spans.find((s) => s.span === span)?.end ?? -1,
    'getSpans(IILjava/lang/Class;)[Ljava/lang/Object;': (self, [start, end, cls], vm) => {
      const items = self.spans.map((s) => s.span);
      return vm.newArray('[Ljava/lang/Object;', items);
    },
    'subSequence(II)Ljava/lang/CharSequence;': (self, [start, end], vm) => {
      const text = self.text || '';
      const from = Math.max(0, Math.min(text.length, toInt(start)));
      const to = Math.max(from, Math.min(text.length, toInt(end)));
      const object = vm.allocateRawObject('Landroid/text/SpannableString;');
      object.$peer = {
        text: text.slice(from, to),
        spans: (self.spans || [])
          .filter((entry) => entry.end > from && entry.start < to)
          .map((entry) => ({
            ...entry,
            start: Math.max(0, entry.start - from),
            end: Math.min(to - from, entry.end - from),
          })),
      };
      return object;
    },
  },
  staticMethods: {
    'valueOf(Ljava/lang/CharSequence;)Landroid/text/SpannableString;': (_self, [source], vm) => {
      if (source === null || source === undefined) return null;
      if (vm.registry.classNameOf(source) === 'Landroid/text/SpannableString;') return source;
      const object = vm.allocateRawObject('Landroid/text/SpannableString;');
      object.$peer = { text: jsString(source), spans: [] };
      return object;
    },
  },
});

JAVA_CORE_CLASSES['Landroid/text/SpannableStringBuilder;'] = nativeDef('Landroid/text/SpannableStringBuilder;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/text/Spannable;', 'Landroid/text/Editable;', 'Ljava/lang/CharSequence;', 'Ljava/lang/Appendable;'],
  ctor: peerClass(function (vm, object, source) {
    this.text = jsString(source ?? '');
    this.spans = [];
  }, { text: '', spans: [] }),
  methods: {
    '<init>()V': (self) => { self.text = ''; self.spans = []; },
    '<init>(Ljava/lang/CharSequence;)V': (self, [source]) => {
      self.text = jsString(source ?? '');
      self.spans = [];
    },
    'toString()Ljava/lang/String;': (self) => self.text || '',
    'length()I': (self) => (self.text || '').length,
    'charAt(I)C': (self, [index]) => (self.text || '').charCodeAt(toInt(index) | 0) || 0,
    'subSequence(II)Ljava/lang/CharSequence;': (self, [start, end], vm) => {
      const text = self.text || '';
      const from = Math.max(0, Math.min(text.length, toInt(start)));
      const to = Math.max(from, Math.min(text.length, toInt(end)));
      const object = vm.allocateRawObject('Landroid/text/SpannableString;');
      object.$peer = {
        text: text.slice(from, to),
        spans: (self.spans || [])
          .filter((entry) => entry.end > from && entry.start < to)
          .map((entry) => ({
            ...entry,
            start: Math.max(0, entry.start - from),
            end: Math.min(to - from, entry.end - from),
          })),
      };
      return object;
    },
    'append(Ljava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;': (self, [value]) => {
      self.text = (self.text || '') + jsString(value ?? '');
      return self.$object ?? self;
    },
    'append(Ljava/lang/CharSequence;II)Landroid/text/SpannableStringBuilder;': (self, [value, start, end]) => {
      const text = jsString(value ?? '');
      self.text = (self.text || '') + text.slice(toInt(start), toInt(end));
      return self.$object ?? self;
    },
    'append(C)Landroid/text/SpannableStringBuilder;': (self, [code]) => {
      self.text = (self.text || '') + String.fromCharCode(toInt(code));
      return self.$object ?? self;
    },
    'insert(ILjava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;': (self, [where, value]) => {
      const text = self.text || '';
      const index = Math.max(0, Math.min(text.length, toInt(where)));
      self.text = text.slice(0, index) + jsString(value ?? '') + text.slice(index);
      return self.$object ?? self;
    },
    'replace(IILjava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;': (self, [start, end, value]) => {
      const text = self.text || '';
      const from = Math.max(0, Math.min(text.length, toInt(start)));
      const to = Math.max(from, Math.min(text.length, toInt(end)));
      self.text = text.slice(0, from) + jsString(value ?? '') + text.slice(to);
      return self.$object ?? self;
    },
    'delete(II)Landroid/text/SpannableStringBuilder;': (self, [start, end]) => {
      const text = self.text || '';
      const from = Math.max(0, Math.min(text.length, toInt(start)));
      const to = Math.max(from, Math.min(text.length, toInt(end)));
      self.text = text.slice(0, from) + text.slice(to);
      return self.$object ?? self;
    },
    'clear()V': (self) => { self.text = ''; self.spans = []; },
    'clearSpans()V': (self) => { self.spans = []; },
    'setSpan(Ljava/lang/Object;III)V': (self, [span, start, end, flags]) => {
      self.spans = (self.spans || []).filter((entry) => entry.span !== span);
      self.spans.push({ span, start: toInt(start), end: toInt(end), flags: toInt(flags) });
    },
    'removeSpan(Ljava/lang/Object;)V': (self, [span]) => {
      self.spans = (self.spans || []).filter((entry) => entry.span !== span);
    },
    'getSpanStart(Ljava/lang/Object;)I': (self, [span]) => self.spans?.find((s) => s.span === span)?.start ?? -1,
    'getSpanEnd(Ljava/lang/Object;)I': (self, [span]) => self.spans?.find((s) => s.span === span)?.end ?? -1,
    'getSpanFlags(Ljava/lang/Object;)I': (self, [span]) => self.spans?.find((s) => s.span === span)?.flags ?? 0,
    'getSpans(IILjava/lang/Class;)[Ljava/lang/Object;': (self, [start, end], vm) => {
      const from = toInt(start);
      const to = toInt(end);
      const items = (self.spans || [])
        .filter((entry) => entry.end > from && entry.start < to)
        .sort((left, right) => (left.start - right.start) || (right.end - left.end))
        .map((entry) => entry.span);
      return vm.newArray('[Ljava/lang/Object;', items.length, items);
    },
    'nextSpanTransition(IILjava/lang/Class;)I': (self, [start, limit]) => {
      const from = toInt(start);
      const to = toInt(limit);
      let next = to;
      for (const entry of self.spans || []) {
        if (entry.start > from && entry.start < next) next = entry.start;
        if (entry.end > from && entry.end < next) next = entry.end;
      }
      return next;
    },
    'getChars(II[CI)V': (self, [start, end, dest, destStart]) => {
      const text = self.text || '';
      const from = Math.max(0, Math.min(text.length, toInt(start)));
      const to = Math.max(from, Math.min(text.length, toInt(end)));
      const target = dest?.$data || dest || [];
      let index = toInt(destStart);
      for (let i = from; i < to; i += 1) target[index++] = text.charCodeAt(i);
    },
  },
});

JAVA_CORE_CLASSES['Landroid/text/style/ImageSpan;'] = nativeDef('Landroid/text/style/ImageSpan;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, drawable) {
    this.drawable = drawable ?? null;
    this.source = null;
  }, { drawable: null, source: null }),
  methods: {
    '<init>(Landroid/graphics/drawable/Drawable;)V': (self, [drawable]) => {
      self.drawable = drawable ?? null;
      self.source = null;
    },
    '<init>(Landroid/graphics/drawable/Drawable;Ljava/lang/String;)V': (self, [drawable, source]) => {
      self.drawable = drawable ?? null;
      self.source = jsString(source);
    },
    '<init>(Landroid/graphics/drawable/Drawable;I)V': (self, [drawable]) => {
      self.drawable = drawable ?? null;
    },
    'getDrawable()Landroid/graphics/drawable/Drawable;': (self) => self.drawable ?? null,
    'getSource()Ljava/lang/String;': (self) => self.source ?? null,
    'toString()Ljava/lang/String;': (self) => `ImageSpan{${self.source ?? ''}}`,
  },
});

/** NoCopySpan 标记判断（宿主按描述符识别，避免依赖具体 span 实现）。 */
function spannableIsNoCopySpan(span) {
  const descriptor = span?.$descriptor || span?.$peer?.descriptor || span?.$dexClass?.descriptor || '';
  return typeof descriptor === 'string' && descriptor.includes('NoCopySpan');
}

JAVA_CORE_CLASSES['Landroid/text/style/ForegroundColorSpan;'] = nativeDef('Landroid/text/style/ForegroundColorSpan;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, color) {
    this.color = toInt(color) >>> 0;
  }, { color: 0 }),
  methods: {
    '<init>(I)V': (self, [color]) => {
      self.color = toInt(color) >>> 0;
    },
    '<init>(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel ?? {};
      self.color = Number(peer.color ?? peer.int ?? peer.readIntResult ?? 0) >>> 0;
    },
    'getForegroundColor()I': (self) => self.color | 0,
    'getSpanTypeId()I': () => 2,
    'getSpanTypeIdInternal()I': () => 2,
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel;
      if (!peer) return;
      peer.int = self.color | 0;
      if (Array.isArray(peer.written)) peer.written.push({ kind: 'ForegroundColorSpan', color: self.color | 0 });
    },
    'writeToParcelInternal(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel;
      if (!peer) return;
      peer.int = self.color | 0;
      if (Array.isArray(peer.written)) peer.written.push({ kind: 'int', value: self.color | 0 });
    },
    'updateDrawState(Landroid/text/TextPaint;)V': () => undefined,
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/CountDownLatch;'] = nativeDef('Ljava/util/concurrent/CountDownLatch;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (count) {
    this.count = Number(count) || 0;
  }, { count: 0 }),
  methods: {
    '<init>(I)V': (self, [count]) => { self.count = Number(count) || 0; },
    'await()V': () => undefined,
    'await(JLjava/util/concurrent/TimeUnit;)Z': () => true,
    'countDown()V': (self) => { self.count = Math.max(0, (self.count | 0) - 1); },
    'getCount()J': (self) => self.count | 0,
    'toString()Ljava/lang/String;': (self) => 'CountDownLatch(' + (self.count | 0) + ')',
  },
});

JAVA_CORE_CLASSES['Landroid/text/style/BackgroundColorSpan;'] = nativeDef('Landroid/text/style/BackgroundColorSpan;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, color) {
    this.color = toInt(color) >>> 0;
  }, { color: 0 }),
  methods: {
    '<init>(I)V': (self, [color]) => {
      self.color = toInt(color) >>> 0;
    },
    '<init>(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel ?? {};
      self.color = Number(peer.color ?? peer.int ?? peer.readIntResult ?? 0) >>> 0;
    },
    'getBackgroundColor()I': (self) => self.color | 0,
    'getSpanTypeId()I': () => 12,
    'getSpanTypeIdInternal()I': () => 12,
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel;
      if (!peer) return;
      peer.int = self.color | 0;
      if (Array.isArray(peer.written)) peer.written.push({ kind: 'BackgroundColorSpan', color: self.color | 0 });
    },
    'writeToParcelInternal(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel;
      if (!peer) return;
      peer.int = self.color | 0;
      if (Array.isArray(peer.written)) peer.written.push({ kind: 'int', value: self.color | 0 });
    },
    'updateDrawState(Landroid/text/TextPaint;)V': () => undefined,
  },
});

/** 取出 Spannable 中可点击的 span（URLSpan/ClickableSpan 或带 url/onClick 的宿主 span）。 */
function linkSpanEntries(spannable) {
  const spans = spannable?.$peer?.spans ?? spannable?.spans ?? [];
  return spans
    .filter((entry) => {
      const span = entry?.span ?? entry;
      const descriptor = span?.$descriptor || span?.$peer?.descriptor || '';
      return /URLSpan|ClickableSpan/.test(descriptor) || !!(span?.$peer?.url || span?.$peer?.onClick);
    })
    .sort((left, right) => (left.start | 0) - (right.start | 0));
}

/** 在可点击 span 之间移动选区，返回是否发生移动（对应 AOSP 的 Selection 更新）。 */
function moveLinkSelection(spannable, delta) {
  const entries = linkSpanEntries(spannable);
  if (!entries.length) return false;
  const peer = spannable?.$peer ?? spannable;
  if (!peer || typeof peer !== 'object') return false;
  const current = Number(peer.linkSelection ?? -1);
  let next;
  if (current < 0 || current >= entries.length) next = delta > 0 ? 0 : entries.length - 1;
  else next = Math.max(0, Math.min(entries.length - 1, current + delta));
  peer.linkSelection = next;
  peer.selectionStart = entries[next].start | 0;
  peer.selectionEnd = entries[next].end | 0;
  return true;
}

/** 触发当前选中链接的点击回调。 */
function clickSelectedLink(textview, spannable, vm) {
  const entries = linkSpanEntries(spannable);
  const peer = spannable?.$peer ?? spannable;
  const index = Number(peer?.linkSelection ?? -1);
  if (index < 0 || index >= entries.length) return false;
  const span = entries[index].span ?? entries[index];
  if (typeof span?.$peer?.onClick === 'function') {
    span.$peer.onClick(textview);
    return true;
  }
  try {
    vm.invokeInterface(span, 'onClick', '(Landroid/view/View;)V', [textview ?? null]);
    return true;
  } catch (_) {
    return false;
  }
}

function keyEventNumbers(event) {
  const peer = event?.$peer ?? event ?? {};
  return { action: Number(peer.action ?? 0), repeatCount: Number(peer.repeatCount ?? 0) };
}

JAVA_CORE_CLASSES['Landroid/text/method/LinkMovementMethod;'] = nativeDef('Landroid/text/method/LinkMovementMethod;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  methods: {
    'canSelectArbitrarily()Z': () => 1,
    'initialize(Landroid/widget/TextView;Landroid/text/Spannable;)V': (_self, [_textview, spannable]) => {
      const peer = spannable?.$peer ?? spannable;
      if (peer && typeof peer === 'object') {
        peer.linkSelection = -1;
        peer.selectionStart = -1;
        peer.selectionEnd = -1;
      }
    },
    'onTakeFocus(Landroid/widget/TextView;Landroid/text/Spannable;I)V': (_self, [_textview, spannable]) => {
      const peer = spannable?.$peer ?? spannable;
      if (peer && typeof peer === 'object') {
        peer.linkSelection = -1;
        peer.selectionStart = -1;
        peer.selectionEnd = -1;
      }
    },
    'handleMovementKey(Landroid/widget/TextView;Landroid/text/Spannable;IILandroid/view/KeyEvent;)Z': (_self, [textview, spannable, keyCode, _metaState, event], vm) => {
      const code = toInt(keyCode);
      const movement = {
        21: () => moveLinkSelection(spannable, -1),
        22: () => moveLinkSelection(spannable, 1),
        19: () => false,
        20: () => false,
      };
      if (movement[code]) return movement[code]() ? 1 : 0;
      if (code === 23 || code === 66 || code === 62) {
        const { action, repeatCount } = keyEventNumbers(event);
        if (action === 0 && repeatCount === 0 && clickSelectedLink(textview, spannable, vm)) return 1;
      }
      return 0;
    },
    'up(Landroid/widget/TextView;Landroid/text/Spannable;)Z': () => 0,
    'down(Landroid/widget/TextView;Landroid/text/Spannable;)Z': () => 0,
    'left(Landroid/widget/TextView;Landroid/text/Spannable;)Z': (_self, [_textview, spannable]) => (moveLinkSelection(spannable, -1) ? 1 : 0),
    'right(Landroid/widget/TextView;Landroid/text/Spannable;)Z': (_self, [_textview, spannable]) => (moveLinkSelection(spannable, 1) ? 1 : 0),
    'onTouchEvent(Landroid/widget/TextView;Landroid/text/Spannable;Landroid/view/MotionEvent;)Z': (_self, [textview, spannable, event], vm) => {
      if (!linkSpanEntries(spannable).length) return 0;
      const { action } = keyEventNumbers(event);
      if (action === 0) {
        const peer = spannable?.$peer ?? spannable;
        if (Number(peer?.linkSelection ?? -1) < 0) moveLinkSelection(spannable, 1);
        return 1;
      }
      if (action === 1) return clickSelectedLink(textview, spannable, vm) ? 1 : 0;
      return 1;
    },
  },
  staticFields: new Map([['instance:Landroid/text/method/MovementMethod;', null]]),
  staticMethods: {
    'getInstance()Landroid/text/method/MovementMethod;': (_self, _args, vm) => {
      const def = vm.registry.resolve('Landroid/text/method/LinkMovementMethod;');
      let instance = def?.staticValues?.get('instance:Landroid/text/method/MovementMethod;');
      if (!instance) {
        instance = vm.allocateRawObject('Landroid/text/method/LinkMovementMethod;');
        def?.staticValues?.set('instance:Landroid/text/method/MovementMethod;', instance);
      }
      return instance;
    },
  },
});

JAVA_CORE_CLASSES['Landroid/graphics/drawable/Drawable;'] = nativeDef('Landroid/graphics/drawable/Drawable;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.bounds = { left: 0, top: 0, right: 0, bottom: 0 };
    this.alpha = 255;
  }, { bounds: null, alpha: 255 }),
  methods: {
    'setBounds(IIII)V': (self, [l, t, r, b]) => {
      self.bounds = { left: toInt(l), top: toInt(t), right: toInt(r), bottom: toInt(b) };
      if (self.boundsObject) {
        const rect = self.boundsObject;
        const set = (name, value) => {
          if (rect.$peer) rect.$peer[name] = value | 0;
          if (rect.$fields) rect.$fields.set('Landroid/graphics/Rect;->' + name + ':I', value | 0);
        };
        set('left', toInt(l)); set('top', toInt(t)); set('right', toInt(r)); set('bottom', toInt(b));
      }
    },
    'getBounds()Landroid/graphics/Rect;': (self, _args, vm) => {
      if (!self) return null;
      if (self.boundsObject) return self.boundsObject;
      const rect = vm?.allocateRawObject ? vm.allocateRawObject('Landroid/graphics/Rect;') : null;
      if (rect) {
        self.boundsObject = rect;
        const b = self.bounds || { left: 0, top: 0, right: 0, bottom: 0 };
        const set = (name, value) => {
          if (rect.$peer) rect.$peer[name] = value | 0;
          if (rect.$fields) rect.$fields.set('Landroid/graphics/Rect;->' + name + ':I', value | 0);
        };
        set('left', b.left | 0); set('top', b.top | 0); set('right', b.right | 0); set('bottom', b.bottom | 0);
      }
      return rect;
    },
    'setBounds(Landroid/graphics/Rect;)V': (self, [rect]) => {
      self.bounds = {
        left: toInt(rect?.left),
        top: toInt(rect?.top),
        right: toInt(rect?.right),
        bottom: toInt(rect?.bottom),
      };
    },
    'setAlpha(I)V': (self, [alpha]) => { self.alpha = toInt(alpha) & 0xff; },
    'getAlpha()I': (self) => self.alpha ?? 255,
    'setColorFilter(Landroid/graphics/ColorFilter;)V': () => undefined,
    'getIntrinsicWidth()I': () => -1,
    'getIntrinsicHeight()I': () => -1,
    'isStateful()Z': () => 0,
    'mutate()Landroid/graphics/drawable/Drawable;': (self) => self.$object ?? self,
    'invalidateSelf()V': () => undefined,
    'setXfermode(Landroid/graphics/Xfermode;)V': (self, [xfermode]) => { self.xfermode = xfermode ?? null; },
    'clearMutated()V': (self) => { self.mutated = false; },
  },
  staticMethods: {
    'createFromXmlForDensity(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;ILandroid/content/res/Resources$Theme;)Landroid/graphics/drawable/Drawable;': () => null,
    'obtainAttributes(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;':
      (_self, [resources], vm) => vm.instantiate('Landroid/content/res/TypedArray;', [resources]),
    'parseTintMode(ILandroid/graphics/PorterDuff$Mode;)Landroid/graphics/PorterDuff$Mode;': (_self, [value, defaultMode]) => {
      const names = { 3: 'SRC_OVER', 5: 'SRC_IN', 9: 'SRC_ATOP', 14: 'MULTIPLY', 15: 'SCREEN', 16: 'ADD' };
      const name = names[toInt(value)];
      return name ? { $descriptor: 'Landroid/graphics/PorterDuff$Mode;', name } : (defaultMode ?? null);
    },
    'parseBlendMode(ILandroid/graphics/BlendMode;)Landroid/graphics/BlendMode;': (_self, [value, defaultMode]) => {
      const names = {
        0: 'CLEAR', 1: 'SRC', 2: 'DST', 3: 'SRC_OVER', 4: 'DST_OVER', 5: 'SRC_IN', 6: 'DST_IN',
        7: 'SRC_OUT', 8: 'DST_OUT', 9: 'SRC_ATOP', 10: 'DST_ATOP', 11: 'XOR', 12: 'PLUS',
        13: 'MODULATE', 14: 'SCREEN', 15: 'OVERLAY', 16: 'DARKEN', 17: 'LIGHTEN',
      };
      const name = names[toInt(value)];
      return name ? { $descriptor: 'Landroid/graphics/BlendMode;', name } : (defaultMode ?? null);
    },
  },
});

JAVA_CORE_CLASSES['Landroid/graphics/drawable/ColorDrawable;'] = nativeDef('Landroid/graphics/drawable/ColorDrawable;', {
  super: 'Landroid/graphics/drawable/Drawable;',
  ctor: peerClass(function (color) { this.color = toInt(color) >>> 0; }, { color: 0 }),
  methods: {
    'getColor()I': (self) => self.color | 0,
    'setColor(I)V': (self, [color]) => { self.color = toInt(color) >>> 0; },
    'getAlpha()I': (self) => (self.alpha ?? 255),
    'setAlpha(I)V': (self, [alpha]) => { self.alpha = toInt(alpha) & 0xff; },
    'getOpacity()I': () => -1,
    'draw(Landroid/graphics/Canvas;)V': () => undefined,
    'setColorFilter(Landroid/graphics/ColorFilter;)V': () => undefined,
    'getXfermode()Landroid/graphics/Xfermode;': (self) => self.xfermode ?? null,
  },
});

JAVA_CORE_CLASSES['Landroid/graphics/drawable/GradientDrawable;'] = nativeDef('Landroid/graphics/drawable/GradientDrawable;', {
  super: 'Landroid/graphics/drawable/Drawable;',
  ctor: peerClass(function () {
    this.shape = 0;
    this.color = 0;
    this.strokeColor = 0;
    this.strokeWidth = 0;
    this.cornerRadii = null;
    this.cornerRadius = 0;
  }, { shape: 0, color: 0, strokeColor: 0, strokeWidth: 0, cornerRadii: null, cornerRadius: 0 }),
  methods: {
    'setShape(I)V': (self, [shape]) => { self.shape = toInt(shape); },
    'setColor(I)V': (self, [color]) => { self.color = toInt(color) >>> 0; },
    'setColor(Landroid/content/res/ColorStateList;)V': (self, [csl]) => { const c=csl&&(csl.defaultColor!==undefined?csl.defaultColor:csl.color); if(typeof c==='number') self.color = c>>>0; },
    'setStroke(ILandroid/content/res/ColorStateList;)V': (self, [width]) => { self.strokeWidth = toInt(width); },
    'setStroke(II)V': (self, [width, color]) => {
      self.strokeWidth = toInt(width);
      self.strokeColor = toInt(color) >>> 0;
    },
    'setCornerRadius(F)V': (self, [radius]) => { self.cornerRadius = Number(radius) || 0; },
    'setCornerRadii([F)V': (self, [radii]) => { self.cornerRadii = arrayValues(radii) || null; },
    'setGradientType(I)V': () => undefined,
    'setAntiAlias(Z)V': (self, [value]) => { self.antiAlias = !!value; },
  },
});

JAVA_CORE_CLASSES['Landroid/graphics/drawable/RippleDrawable;'] = nativeDef('Landroid/graphics/drawable/RippleDrawable;', {
  super: 'Landroid/graphics/drawable/Drawable;',
  ctor: peerClass(function () {
    this.content = null;
    this.mask = null;
    this.rippleColor = null;
    this.radius = -1;
    this.paddingMode = 0;
    this.forceSoftware = false;
  }, { content: null, mask: null, rippleColor: null, radius: -1, paddingMode: 0, forceSoftware: false }),
  methods: {
    '<init>(Landroid/content/res/ColorStateList;)V': (self, [colorStateList]) => {
      self.rippleColor = colorStateList;
    },
    '<init>(Landroid/content/res/ColorStateList;Landroid/graphics/drawable/Drawable;Landroid/graphics/drawable/Drawable;)V': (self, [colorStateList, content, mask]) => {
      self.rippleColor = colorStateList;
      self.content = content;
      self.mask = mask;
    },
    'setDrawableByLayerId(ILandroid/graphics/drawable/Drawable;)Z': (self, [_id, drawable]) => {
      self.content = drawable;
      return true;
    },
    'setEffectColor(Landroid/content/res/ColorStateList;)V': (self, [colorStateList], vm) => {
      if (colorStateList === null || colorStateList === undefined) {
        vm?.throwException?.('Ljava/lang/IllegalArgumentException;', 'color cannot be null');
        return;
      }
      self.rippleColor = colorStateList;
    },
    'getEffectColor()Landroid/content/res/ColorStateList;': (self) => self.rippleColor ?? null,
    'getRadius()I': (self) => toInt(self.radius),
    'setPaddingMode(I)V': (self, [mode]) => {
      self.paddingMode = toInt(mode);
    },
    'setForceSoftware(Z)V': (self, [force]) => {
      self.forceSoftware = !!force;
    },
  },
});

const ARRAY_PRIMITIVE_TYPES = ['I', 'J', 'S', 'C', 'B', 'F', 'D', 'Z'];
const ARRAYS_SORT_METHODS = {};
const ARRAYS_BINARY_SEARCH_METHODS = {};
const ARRAYS_EQUALS_METHODS = {};
const ARRAYS_FILL_METHODS = {};
const ARRAYS_COPY_RANGE_METHODS = {};
const ARRAYS_HASH_METHODS = {};
const ARRAYS_TO_STRING_METHODS = {};
for (const type of ARRAY_PRIMITIVE_TYPES) {
  ARRAYS_SORT_METHODS[`sort([${type})V`] = (_self, [array]) => sortArrayRange(array, 0, undefined, defaultArrayCompare);
  ARRAYS_SORT_METHODS[`sort([${type}II)V`] = (_self, [array, from, to]) => sortArrayRange(array, from, to, defaultArrayCompare);
  ARRAYS_SORT_METHODS[`parallelSort([${type})V`] = (_self, [array]) => sortArrayRange(array, 0, undefined, defaultArrayCompare);
  ARRAYS_SORT_METHODS[`parallelSort([${type}II)V`] = (_self, [array, from, to]) => sortArrayRange(array, from, to, defaultArrayCompare);
  ARRAYS_BINARY_SEARCH_METHODS[`binarySearch([${type}${type})I`] = (_self, [array, key]) => binarySearchRange(array, 0, undefined, normalizeArrayValue(type, key), defaultArrayCompare);
  ARRAYS_BINARY_SEARCH_METHODS[`binarySearch([${type}II${type})I`] = (_self, [array, from, to, key]) => binarySearchRange(array, from, to, normalizeArrayValue(type, key), defaultArrayCompare);
  ARRAYS_EQUALS_METHODS[`equals([${type}[${type})Z`] = (_self, [left, right]) => arraysEqual(left, right, false);
  ARRAYS_FILL_METHODS[`fill([${type}${type})V`] = (_self, [array, value]) => fillArrayRange(array, 0, undefined, normalizeArrayValue(type, value));
  ARRAYS_FILL_METHODS[`fill([${type}II${type})V`] = (_self, [array, from, to, value]) => fillArrayRange(array, from, to, normalizeArrayValue(type, value));
  ARRAYS_COPY_RANGE_METHODS[`copyOfRange([${type}II)[${type}`] = (_self, [source, from, to], vm) => copyArrayRange(vm, source, from, to);
  ARRAYS_HASH_METHODS[`hashCode([${type})I`] = (_self, [array]) => arraysHashCode(array, type);
  ARRAYS_TO_STRING_METHODS[`toString([${type})Ljava/lang/String;`] = (_self, [array]) => arraysToString(array, type);
}

JAVA_CORE_CLASSES['Ljava/util/Arrays;'] = nativeDef('Ljava/util/Arrays;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'copyOf([Ljava/lang/Object;I)[Ljava/lang/Object;': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([II)[I': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([JI)[J': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([BI)[B': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([CI)[C': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([SI)[S': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([ZI)[Z': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([FI)[F': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([DI)[D': (_self, [source, length], vm) => copyArrayOf(vm, source, length),
    'copyOf([Ljava/lang/Object;ILjava/lang/Class;)[Ljava/lang/Object;': (_self, [source, length, newType], vm) =>
      copyArrayOfTyped(vm, source, length, newType),
    'copyOfRange([Ljava/lang/Object;II)[Ljava/lang/Object;': (_self, [source, from, to], vm) => copyArrayRange(vm, source, from, to),
    'copyOfRange([Ljava/lang/Object;IILjava/lang/Class;)[Ljava/lang/Object;': (_self, [source, from, to, newType], vm) =>
      copyArrayRangeTyped(vm, source, from, to, newType),
    ...ARRAYS_COPY_RANGE_METHODS,
    'toString([Ljava/lang/Object;)Ljava/lang/String;': (_self, [source]) => `[${arrayValues(source).map((value) => (value === null || value === undefined ? 'null' : jsString(value))).join(', ')}]`,
    'deepToString([Ljava/lang/Object;)Ljava/lang/String;': (_self, [source]) => deepArrayToString(source),
    ...ARRAYS_TO_STRING_METHODS,
    'equals([Ljava/lang/Object;[Ljava/lang/Object;)Z': (_self, [a, b], vm) => arraysEqual(a, b, false, vm),
    'deepEquals([Ljava/lang/Object;[Ljava/lang/Object;)Z': (_self, [a, b], vm) => arraysEqual(a, b, true, vm),
    ...ARRAYS_EQUALS_METHODS,
    'hashCode([Ljava/lang/Object;)I': (_self, [source]) => {
      let result = 1;
      for (const value of arrayValues(source)) result = ((31 * result) + (value === null ? 0 : (hashCode(value) | 0))) | 0;
      return result;
    },
    'deepHashCode([Ljava/lang/Object;)I': (_self, [source]) => deepArraysHashCode(source),
    ...ARRAYS_HASH_METHODS,
    'asList([Ljava/lang/Object;)Ljava/util/List;': (_self, [source], vm) => makeList(vm, arrayValues(source).slice()),
    ...ARRAYS_FILL_METHODS,
    'fill([Ljava/lang/Object;Ljava/lang/Object;)V': (_self, [array, value]) => fillArrayRange(array, 0, undefined, value),
    'fill([Ljava/lang/Object;IILjava/lang/Object;)V': (_self, [array, from, to, value]) => fillArrayRange(array, from, to, value),
    'sort([Ljava/lang/Object;)V': (_self, [source]) => sortArrayRange(source, 0, undefined, defaultArrayCompare),
    'sort([Ljava/lang/Object;II)V': (_self, [source, from, to]) => sortArrayRange(source, from, to, defaultArrayCompare),
    'sort([Ljava/lang/Comparable;)V': (_self, [source]) => sortArrayRange(source, 0, undefined, defaultArrayCompare),
    'sort([Ljava/lang/Comparable;II)V': (_self, [source, from, to]) => sortArrayRange(source, from, to, defaultArrayCompare),
    'sort([Ljava/lang/Object;Ljava/util/Comparator;)V': (_self, [source, comparator], vm) =>
      sortArrayRange(source, 0, undefined, comparatorFor(comparator, vm)),
    'sort([Ljava/lang/Object;IILjava/util/Comparator;)V': (_self, [source, from, to, comparator], vm) =>
      sortArrayRange(source, from, to, comparatorFor(comparator, vm)),
    'parallelSort([Ljava/lang/Comparable;)V': (_self, [source]) => sortArrayRange(source, 0, undefined, defaultArrayCompare),
    'parallelSort([Ljava/lang/Comparable;II)V': (_self, [source, from, to]) => sortArrayRange(source, from, to, defaultArrayCompare),
    'parallelSort([Ljava/lang/Object;Ljava/util/Comparator;)V': (_self, [source, comparator], vm) =>
      sortArrayRange(source, 0, undefined, comparatorFor(comparator, vm)),
    'parallelSort([Ljava/lang/Object;IILjava/util/Comparator;)V': (_self, [source, from, to, comparator], vm) =>
      sortArrayRange(source, from, to, comparatorFor(comparator, vm)),
    ...ARRAYS_SORT_METHODS,
    'binarySearch([Ljava/lang/Object;Ljava/lang/Object;)I': (_self, [array, key]) => binarySearchRange(array, 0, undefined, key, defaultArrayCompare),
    'binarySearch([Ljava/lang/Object;IILjava/lang/Object;)I': (_self, [array, from, to, key]) => binarySearchRange(array, from, to, key, defaultArrayCompare),
    'binarySearch([Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I': (_self, [array, key, comparator], vm) =>
      binarySearchRange(array, 0, undefined, key, comparatorFor(comparator, vm)),
    'binarySearch([Ljava/lang/Object;IILjava/lang/Object;Ljava/util/Comparator;)I': (_self, [array, from, to, key, comparator], vm) =>
      binarySearchRange(array, from, to, key, comparatorFor(comparator, vm)),
    ...ARRAYS_BINARY_SEARCH_METHODS,
    'parallelPrefix([Ljava/lang/Object;Ljava/util/function/BinaryOperator;)V': (_self, [array, operator], vm) =>
      parallelPrefixRange(array, 0, undefined, operator, vm, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;'),
    'parallelPrefix([Ljava/lang/Object;IILjava/util/function/BinaryOperator;)V': (_self, [array, from, to, operator], vm) =>
      parallelPrefixRange(array, from, to, operator, vm, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;'),
    'parallelPrefix([JLjava/util/function/LongBinaryOperator;)V': (_self, [array, operator], vm) =>
      parallelPrefixRange(array, 0, undefined, operator, vm, 'applyAsLong', '(JJ)J'),
    'parallelPrefix([JIILjava/util/function/LongBinaryOperator;)V': (_self, [array, from, to, operator], vm) =>
      parallelPrefixRange(array, from, to, operator, vm, 'applyAsLong', '(JJ)J'),
    'parallelPrefix([DLjava/util/function/DoubleBinaryOperator;)V': (_self, [array, operator], vm) =>
      parallelPrefixRange(array, 0, undefined, operator, vm, 'applyAsDouble', '(DD)D'),
    'parallelPrefix([DIILjava/util/function/DoubleBinaryOperator;)V': (_self, [array, from, to, operator], vm) =>
      parallelPrefixRange(array, from, to, operator, vm, 'applyAsDouble', '(DD)D'),
    'parallelPrefix([ILjava/util/function/IntBinaryOperator;)V': (_self, [array, operator], vm) =>
      parallelPrefixRange(array, 0, undefined, operator, vm, 'applyAsInt', '(II)I'),
    'parallelPrefix([IIILjava/util/function/IntBinaryOperator;)V': (_self, [array, from, to, operator], vm) =>
      parallelPrefixRange(array, from, to, operator, vm, 'applyAsInt', '(II)I'),
    'setAll([Ljava/lang/Object;Ljava/util/function/IntFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'apply', '(I)Ljava/lang/Object;'),
    'parallelSetAll([Ljava/lang/Object;Ljava/util/function/IntFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'apply', '(I)Ljava/lang/Object;'),
    'setAll([ILjava/util/function/IntUnaryOperator;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsInt', '(I)I'),
    'parallelSetAll([ILjava/util/function/IntUnaryOperator;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsInt', '(I)I'),
    'setAll([JLjava/util/function/IntToLongFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsLong', '(I)J'),
    'parallelSetAll([JLjava/util/function/IntToLongFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsLong', '(I)J'),
    'setAll([DLjava/util/function/IntToDoubleFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsDouble', '(I)D'),
    'parallelSetAll([DLjava/util/function/IntToDoubleFunction;)V': (_self, [array, generator], vm) =>
      setAllArray(array, generator, vm, 'applyAsDouble', '(I)D'),
  },
});

function arrayData(array) {
  if (!array) return null;
  if (Array.isArray(array.$data)) return array.$data;
  const peer = array.$peer ?? array;
  if (Array.isArray(peer.items)) return peer.items;
  if (Array.isArray(peer.setItems)) return peer.setItems;
  return null;
}

function arrayValues(array) {
  return arrayData(array) ?? [];
}

function normalizeArrayValue(type, value) {
  switch (type) {
    case 'J': return toLong(value);
    case 'F':
    case 'D': return Number(value) || 0;
    case 'Z': return !!value;
    default: return toInt(value);
  }
}

function defaultArrayCompare(a, b) {
  if (a === null || a === undefined) return (b === null || b === undefined) ? 0 : -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    const left = BigInt(a);
    const right = BigInt(b);
    return left < right ? -1 : (left > right ? 1 : 0);
  }
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : (a > b ? 1 : 0);
  const left = jsString(a);
  const right = jsString(b);
  return left < right ? -1 : (left > right ? 1 : 0);
}

function comparatorFor(comparator, vm) {
  if (!comparator) return defaultArrayCompare;
  return (a, b) => Number(vm.invokeInterface(comparator, 'compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', [a, b])) | 0;
}

function sortArrayRange(array, from, to, compare) {
  const data = arrayData(array);
  if (!data) return undefined;
  const start = Math.max(0, toInt(from) | 0);
  const end = to === undefined ? data.length : Math.min(data.length, toInt(to) | 0);
  if (end - start < 2) return undefined;
  const slice = data.slice(start, end).sort(compare);
  for (let i = 0; i < slice.length; i++) data[start + i] = slice[i];
  return undefined;
}

function binarySearchRange(array, from, to, key, compare) {
  const data = arrayData(array);
  if (!data) return -1;
  let low = Math.max(0, toInt(from) | 0);
  let high = (to === undefined ? data.length : Math.min(data.length, toInt(to) | 0)) - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const order = compare(data[mid], key);
    if (order < 0) low = mid + 1;
    else if (order > 0) high = mid - 1;
    else return mid;
  }
  return -(low + 1);
}

function arraysEqual(left, right, deep, vm) {
  if (left === right) return 1;
  const a = arrayData(left);
  const b = arrayData(right);
  if (!a || !b || a.length !== b.length) return 0;
  for (let i = 0; i < a.length; i++) {
    if (isJavaArray(a[i]) && isJavaArray(b[i])) {
      if (deep) {
        if (!arraysEqual(a[i], b[i], true, vm)) return 0;
        continue;
      }
    }
    if (!valuesEqual(a[i], b[i], vm)) return 0;
  }
  return 1;
}

function valuesEqual(left, right, vm) {
  if (left === right) return true;
  if (left && right && typeof left === 'object' && typeof right === 'object' && typeof vm?.invokeByName === 'function') {
    try {
      return !!vm.invokeByName('equals', '(Ljava/lang/Object;)Z', left, [right]);
    } catch (_error) {
      return false;
    }
  }
  return Object.is(left, right);
}

function fillArrayRange(array, from, to, value) {
  const data = arrayData(array);
  if (!data) return undefined;
  const start = Math.max(0, toInt(from) | 0);
  const end = to === undefined ? data.length : Math.min(data.length, toInt(to) | 0);
  for (let i = start; i < end; i++) data[i] = value;
  return undefined;
}

const ARRAY_FLOAT_SCRATCH = new Float32Array(1);
const ARRAY_INT_SCRATCH = new Int32Array(ARRAY_FLOAT_SCRATCH.buffer);
const ARRAY_DOUBLE_SCRATCH = new Float64Array(1);
const ARRAY_DOUBLE_WORDS = new Uint32Array(ARRAY_DOUBLE_SCRATCH.buffer);

function arraysHashCode(array, type) {
  const data = arrayData(array);
  if (!data) return 0;
  let result = 1;
  for (const value of data) {
    let element;
    switch (type) {
      case 'J': {
        const wide = BigInt(value ?? 0);
        element = Number(BigInt.asIntN(32, wide ^ (wide >> 32n)));
        break;
      }
      case 'F':
        ARRAY_FLOAT_SCRATCH[0] = Number(value) || 0;
        element = ARRAY_INT_SCRATCH[0];
        break;
      case 'D':
        ARRAY_DOUBLE_SCRATCH[0] = Number(value) || 0;
        element = (ARRAY_DOUBLE_WORDS[0] ^ ARRAY_DOUBLE_WORDS[1]) | 0;
        break;
      case 'Z': element = value ? 1231 : 1237; break;
      default: element = toInt(value) | 0; break;
    }
    result = ((31 * result) + element) | 0;
  }
  return result;
}

function deepArraysHashCode(value) {
  if (value === null || value === undefined) return 0;
  if (isJavaArray(value)) {
    let result = 1;
    for (const item of arrayValues(value)) result = ((31 * result) + deepArraysHashCode(item)) | 0;
    return result;
  }
  return hashCode(value) | 0;
}

function arraysToString(array, type) {
  const data = arrayData(array);
  if (!data) return 'null';
  const parts = data.map((value) => {
    if (type === 'C') return String.fromCharCode(toInt(value) & 0xffff);
    if (typeof value === 'bigint') return value.toString();
    if (value === null || value === undefined) return 'null';
    return String(value);
  });
  return `[${parts.join(', ')}]`;
}

function deepArrayToString(value, seen = new Set()) {
  if (value === null || value === undefined) return 'null';
  if (!isJavaArray(value)) return jsString(value);
  if (seen.has(value)) return '[...]';
  seen.add(value);
  const text = `[${arrayValues(value).map((item) => deepArrayToString(item, seen)).join(', ')}]`;
  seen.delete(value);
  return text;
}

function parallelPrefixRange(array, from, to, operator, vm, method, proto) {
  const data = arrayData(array);
  if (!data) return undefined;
  const start = Math.max(0, toInt(from) | 0);
  const end = to === undefined ? data.length : Math.min(data.length, toInt(to) | 0);
  if (end - start < 2) return undefined;
  let accumulator = data[start];
  for (let i = start + 1; i < end; i++) {
    accumulator = vm.invokeInterface(operator, method, proto, [accumulator, data[i]]);
    data[i] = accumulator;
  }
  return undefined;
}

function setAllArray(array, generator, vm, method, proto) {
  const data = arrayData(array);
  if (!data || !generator) return undefined;
  for (let i = 0; i < data.length; i++) data[i] = vm.invokeInterface(generator, method, proto, [i]);
  return undefined;
}

function copyArrayOf(vm, source, length) {
  const values = arrayValues(source);
  const size = toInt(length);
  const descriptor = source?.$type || source?.$descriptor || '[Ljava/lang/Object;';
  const result = vm.newArray(descriptor, size);
  for (let i = 0; i < size && i < values.length; i++) result.$data[i] = values[i];
  return result;
}

function copyArrayRange(vm, source, from, to) {
  const values = arrayValues(source);
  const start = Math.max(0, toInt(from));
  const end = Math.min(values.length, toInt(to));
  const descriptor = source?.$type || source?.$descriptor || '[Ljava/lang/Object;';
  const size = Math.max(0, end - start);
  const result = vm.newArray(descriptor, size);
  for (let i = 0; i < size; i++) result.$data[i] = values[start + i];
  return result;
}

function componentDescriptorFor(newType) {
  const descriptor = typeDescriptorOf(newType);
  return descriptor ? `[${descriptor}` : null;
}

function copyArrayOfTyped(vm, source, length, newType) {
  const values = arrayValues(source);
  const size = Math.max(0, toInt(length));
  const descriptor = componentDescriptorFor(newType) || source?.$type || '[Ljava/lang/Object;';
  const result = vm.newArray(descriptor, size);
  for (let i = 0; i < size && i < values.length; i++) result.$data[i] = values[i];
  return result;
}

function copyArrayRangeTyped(vm, source, from, to, newType) {
  const values = arrayValues(source);
  const start = Math.max(0, toInt(from));
  const end = Math.min(values.length, toInt(to));
  const size = Math.max(0, end - start);
  const descriptor = componentDescriptorFor(newType) || source?.$type || '[Ljava/lang/Object;';
  const result = vm.newArray(descriptor, size);
  for (let i = 0; i < size; i++) result.$data[i] = values[start + i];
  return result;
}

function shuffleList(list, vm, random) {
  const items = arrayData(list);
  if (!items || items.length < 2) return undefined;
  for (let i = items.length - 1; i > 0; i--) {
    const bound = i + 1;
    let index = -1;
    if (random) {
      try {
        index = Number(vm.invokeByName('nextInt', '(I)I', random, [bound])) | 0;
      } catch (_error) {
        index = -1;
      }
    }
    if (index < 0 || index >= bound) index = Math.floor(Math.random() * bound);
    const swap = items[i];
    items[i] = items[index];
    items[index] = swap;
  }
  return undefined;
}

function extremumOf(collection, compare) {
  const items = arrayValues(collection);
  if (!items.length) return null;
  let best = items[0];
  for (let i = 1; i < items.length; i++) {
    if (compare(items[i], best) < 0) best = items[i];
  }
  return best;
}

function rotateList(list, distance) {
  const items = arrayData(list);
  if (!items || items.length < 2) return undefined;
  const size = items.length;
  const shift = ((toInt(distance) % size) + size) % size;
  if (!shift) return undefined;
  const tail = items.splice(size - shift, shift);
  items.unshift(...tail);
  return undefined;
}

function subListIndex(source, target, fromEnd, vm) {
  const outer = arrayValues(source);
  const inner = arrayValues(target);
  if (!inner.length) return fromEnd ? outer.length : 0;
  const last = outer.length - inner.length;
  if (last < 0) return -1;
  const matches = (start) => {
    for (let i = 0; i < inner.length; i++) if (!valuesEqual(outer[start + i], inner[i], vm)) return false;
    return true;
  };
  if (fromEnd) {
    for (let start = last; start >= 0; start--) if (matches(start)) return start;
  } else {
    for (let start = 0; start <= last; start++) if (matches(start)) return start;
  }
  return -1;
}

JAVA_CORE_CLASSES['Ljava/util/Comparator;'] = nativeDef('Ljava/util/Comparator;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'compare(Ljava/lang/Object;Ljava/lang/Object;)I': (self, [left, right]) => {
      const peer = self.compare ? self : (self.$peer ?? self);
      return typeof peer.compare === 'function' ? Number(peer.compare(left, right)) | 0 : 0;
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (self === other || self.$peer === other?.$peer ? 1 : 0),
    'reversed()Ljava/util/Comparator;': (self, _args, vm) => {
      const peer = self.compare ? self : (self.$peer ?? self);
      return makeComparator(vm, (left, right) => -Number(peer.compare(left, right)));
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Enumeration;'] = nativeDef('Ljava/util/Enumeration;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'hasMoreElements()Z': (self) => {
      const peer = self.$peer ?? self;
      return (peer.cursor | 0) < (peer.items?.length || 0) ? 1 : 0;
    },
    'nextElement()Ljava/lang/Object;': (self) => {
      const peer = self.$peer ?? self;
      const items = peer.items || [];
      if ((peer.cursor | 0) >= items.length) return null;
      return items[peer.cursor++] ?? null;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Collections;'] = nativeDef('Ljava/util/Collections;', {
  super: 'Ljava/lang/Object;',
  staticFields: new Map([
    ['EMPTY_LIST:Ljava/util/List;', { lazy: (vm) => makeList(vm, []) }],
    ['EMPTY_SET:Ljava/util/Set;', { lazy: (vm) => makeSet(vm, []) }],
    ['EMPTY_MAP:Ljava/util/Map;', { lazy: (vm) => makeMap(vm) }],
  ]),
  staticMethods: {
    'emptyList()Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
    'emptySet()Ljava/util/Set;': (_self, _args, vm) => makeSet(vm, []),
    'emptyMap()Ljava/util/Map;': (_self, _args, vm) => makeMap(vm),
    'singleton(Ljava/lang/Object;)Ljava/util/Set;': (_self, [value], vm) => makeSet(vm, [value]),
    'singletonList(Ljava/lang/Object;)Ljava/util/List;': (_self, [value], vm) => makeList(vm, [value]),
    'unmodifiableList(Ljava/util/List;)Ljava/util/List;': (_self, [list]) => list,
    'unmodifiableSet(Ljava/util/Set;)Ljava/util/Set;': (_self, [set]) => set,
    'unmodifiableMap(Ljava/util/Map;)Ljava/util/Map;': (_self, [map]) => map,
    'sort(Ljava/util/List;)V': (_self, [list]) => sortArrayRange(list, 0, undefined, defaultArrayCompare),
    'reverse(Ljava/util/List;)V': (_self, [list]) => {
      arrayData(list)?.reverse?.();
    },
    'sort(Ljava/util/List;Ljava/util/Comparator;)V': (_self, [list, comparator], vm) => {
      if (!comparator) return sortArrayRange(list, 0, undefined, defaultArrayCompare);
      return sortArrayRange(list, 0, undefined, comparatorFor(comparator, vm));
    },
    'binarySearch(Ljava/util/List;Ljava/lang/Object;)I': (_self, [list, key]) => binarySearchRange(list, 0, undefined, key, defaultArrayCompare),
    'binarySearch(Ljava/util/List;Ljava/lang/Object;Ljava/util/Comparator;)I': (_self, [list, key, comparator], vm) =>
      binarySearchRange(list, 0, undefined, key, comparatorFor(comparator, vm)),
    'shuffle(Ljava/util/List;)V': (_self, [list], vm) => shuffleList(list, vm, null),
    'shuffle(Ljava/util/List;Ljava/util/Random;)V': (_self, [list, random], vm) => shuffleList(list, vm, random),
    'swap(Ljava/util/List;II)V': (_self, [list, first, second]) => {
      const items = arrayData(list);
      if (!items) return undefined;
      const a = toInt(first);
      const b = toInt(second);
      if (a < 0 || b < 0 || a >= items.length || b >= items.length) return undefined;
      const swap = items[a];
      items[a] = items[b];
      items[b] = swap;
      return undefined;
    },
    'fill(Ljava/util/List;Ljava/lang/Object;)V': (_self, [list, value]) => fillArrayRange(list, 0, undefined, value),
    'copy(Ljava/util/List;Ljava/util/List;)V': (_self, [destination, source]) => {
      const from = arrayValues(source);
      const to = arrayData(destination);
      if (!to || to.length < from.length) return undefined;
      for (let i = 0; i < from.length; i++) to[i] = from[i];
      return undefined;
    },
    'min(Ljava/util/Collection;)Ljava/lang/Object;': (_self, [collection]) => extremumOf(collection, defaultArrayCompare),
    'min(Ljava/util/Collection;Ljava/util/Comparator;)Ljava/lang/Object;': (_self, [collection, comparator], vm) =>
      extremumOf(collection, comparatorFor(comparator, vm)),
    'max(Ljava/util/Collection;)Ljava/lang/Object;': (_self, [collection]) => extremumOf(collection, (a, b) => defaultArrayCompare(b, a)),
    'max(Ljava/util/Collection;Ljava/util/Comparator;)Ljava/lang/Object;': (_self, [collection, comparator], vm) =>
      extremumOf(collection, (a, b) => comparatorFor(comparator, vm)(b, a)),
    'rotate(Ljava/util/List;I)V': (_self, [list, distance]) => rotateList(list, distance),
    'replaceAll(Ljava/util/List;Ljava/lang/Object;Ljava/lang/Object;)Z': (_self, [list, oldValue, newValue], vm) => {
      const items = arrayData(list);
      if (!items) return false;
      let replaced = false;
      for (let i = 0; i < items.length; i++) {
        if (!valuesEqual(items[i], oldValue, vm)) continue;
        items[i] = newValue;
        replaced = true;
      }
      return replaced;
    },
    'indexOfSubList(Ljava/util/List;Ljava/util/List;)I': (_self, [source, target], vm) => subListIndex(source, target, false, vm),
    'lastIndexOfSubList(Ljava/util/List;Ljava/util/List;)I': (_self, [source, target], vm) => subListIndex(source, target, true, vm),
    'unmodifiableSortedSet(Ljava/util/SortedSet;)Ljava/util/SortedSet;': (_self, [set]) => set ?? null,
    'unmodifiableNavigableSet(Ljava/util/NavigableSet;)Ljava/util/NavigableSet;': (_self, [set]) => set ?? null,
    'unmodifiableSortedMap(Ljava/util/SortedMap;)Ljava/util/SortedMap;': (_self, [map]) => map ?? null,
    'unmodifiableNavigableMap(Ljava/util/NavigableMap;)Ljava/util/NavigableMap;': (_self, [map]) => map ?? null,
    'synchronizedSortedSet(Ljava/util/SortedSet;)Ljava/util/SortedSet;': (_self, [set]) => set ?? null,
    'synchronizedNavigableSet(Ljava/util/NavigableSet;)Ljava/util/NavigableSet;': (_self, [set]) => set ?? null,
    'synchronizedSortedMap(Ljava/util/SortedMap;)Ljava/util/SortedMap;': (_self, [map]) => map ?? null,
    'synchronizedNavigableMap(Ljava/util/NavigableMap;)Ljava/util/NavigableMap;': (_self, [map]) => map ?? null,
    'unmodifiableCollection(Ljava/util/Collection;)Ljava/util/Collection;': (_self, [collection]) => collection ?? null,
    'checkedCollection(Ljava/util/Collection;Ljava/lang/Class;)Ljava/util/Collection;': (_self, [collection]) => collection ?? null,
    'checkedQueue(Ljava/util/Queue;Ljava/lang/Class;)Ljava/util/Queue;': (_self, [queue]) => queue ?? null,
    'checkedSet(Ljava/util/Set;Ljava/lang/Class;)Ljava/util/Set;': (_self, [set]) => set ?? null,
    'checkedList(Ljava/util/List;Ljava/lang/Class;)Ljava/util/List;': (_self, [list]) => list ?? null,
    'checkedSortedSet(Ljava/util/SortedSet;Ljava/lang/Class;)Ljava/util/SortedSet;': (_self, [set]) => set ?? null,
    'checkedNavigableSet(Ljava/util/NavigableSet;Ljava/lang/Class;)Ljava/util/NavigableSet;': (_self, [set]) => set ?? null,
    'checkedMap(Ljava/util/Map;Ljava/lang/Class;Ljava/lang/Class;)Ljava/util/Map;': (_self, [map]) => map ?? null,
    'checkedSortedMap(Ljava/util/SortedMap;Ljava/lang/Class;Ljava/lang/Class;)Ljava/util/SortedMap;': (_self, [map]) => map ?? null,
    'checkedNavigableMap(Ljava/util/NavigableMap;Ljava/lang/Class;Ljava/lang/Class;)Ljava/util/NavigableMap;': (_self, [map]) => map ?? null,
    'emptyIterator()Ljava/util/Iterator;': (_self, _args, vm) => makeIterator(vm, []),
    'emptyListIterator()Ljava/util/ListIterator;': (_self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/util/ListIterator;');
      object.$peer = { cursor: 0, snapshot: [], abstractList: makeList(vm, []) };
      return object;
    },
    'emptyEnumeration()Ljava/util/Enumeration;': (_self, _args, vm) => makeEnumeration(vm, []),
    'emptySortedSet()Ljava/util/SortedSet;': (_self, _args, vm) => makeSet(vm, []),
    'emptyNavigableSet()Ljava/util/NavigableSet;': (_self, _args, vm) => makeSet(vm, []),
    'emptySortedMap()Ljava/util/SortedMap;': (_self, _args, vm) => makeMap(vm),
    'emptyNavigableMap()Ljava/util/NavigableMap;': (_self, _args, vm) => makeMap(vm),
    'singletonMap(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': (_self, [key, value], vm) => {
      const map = makeMap(vm);
      map.$peer.map.set(key, value);
      return map;
    },
    'nCopies(ILjava/lang/Object;)Ljava/util/List;': (_self, [count, value], vm) => makeList(vm, new Array(Math.max(0, toInt(count))).fill(value)),
    'reverseOrder()Ljava/util/Comparator;': (_self, _args, vm) => makeComparator(vm, (left, right) => defaultArrayCompare(right, left)),
    'reverseOrder(Ljava/util/Comparator;)Ljava/util/Comparator;': (_self, [comparator], vm) => {
      const forward = comparatorFor(comparator, vm);
      return makeComparator(vm, (left, right) => forward(right, left));
    },
    'enumeration(Ljava/util/Collection;)Ljava/util/Enumeration;': (_self, [collection], vm) => makeEnumeration(vm, arrayValues(collection).slice()),
    'list(Ljava/util/Enumeration;)Ljava/util/ArrayList;': (_self, [enumeration], vm) => {
      const items = [];
      let guard = 0;
      while (guard++ < 1000000 && Number(vm.invokeByName('hasMoreElements', '()Z', enumeration, [])) === 1) {
        items.push(vm.invokeByName('nextElement', '()Ljava/lang/Object;', enumeration, []));
      }
      const list = makeList(vm, items);
      const object = vm.allocateRawObject('Ljava/util/ArrayList;');
      object.$peer = list.$peer;
      return object;
    },
    'frequency(Ljava/util/Collection;Ljava/lang/Object;)I': (_self, [collection, value], vm) => {
      let count = 0;
      for (const item of arrayValues(collection)) if (valuesEqual(item, value, vm)) count += 1;
      return count;
    },
    'disjoint(Ljava/util/Collection;Ljava/util/Collection;)Z': (_self, [left, right], vm) => {
      const other = arrayValues(right);
      for (const item of arrayValues(left)) {
        for (const candidate of other) {
          if (valuesEqual(item, candidate, vm)) return 0;
        }
      }
      return 1;
    },
    'asLifoQueue(Ljava/util/Deque;)Ljava/util/Queue;': (_self, [deque]) => deque ?? null,
    'synchronizedMap(Ljava/util/Map;)Ljava/util/Map;': (_self, [map]) => map ?? null,
    // Set 视图以 Map 的键为内容；这里返回独立副本，调用方（Firebase 的
    // ComponentRuntime）只把返回的 Set 当作容器使用，不再回读原 Map。
    'newSetFromMap(Ljava/util/Map;)Ljava/util/Set;': (_self, [map], vm) => {
      const peer = map?.$peer ?? map;
      if (!peer || (!peer.map && !peer.rawKeys)) return makeSet(vm, []);
      const keys = peer.rawKeys ? [...peer.rawKeys.values()] : [...peer.map.keys()];
      return makeSet(vm, keys);
    },
    'synchronizedList(Ljava/util/List;)Ljava/util/List;': (_self, [list]) => list ?? null,
    'synchronizedSet(Ljava/util/Set;)Ljava/util/Set;': (_self, [set]) => set ?? null,
    'synchronizedCollection(Ljava/util/Collection;)Ljava/util/Collection;': (_self, [collection]) => collection ?? null,
    // 目标既可能是 List 也可能是 Set：Set 要走 equals 去重，
    // 否则 Firebase 的 Component.Builder 会把额外接口丢掉。
    'addAll(Ljava/util/Collection;[Ljava/lang/Object;)Z': (_self, [collection, values], vm) => {
      const target = collection?.$peer ?? collection;
      const items = arrayValues(values) || [];
      if (!items.length || !target) return false;
      if (Array.isArray(target.items)) {
        target.items.push(...items);
        return true;
      }
      if (Array.isArray(target.setItems)) {
        let added = false;
        for (const item of items) {
          if (findSetIndex(target, item, vm) >= 0) continue;
          target.setItems.push(item);
          added = true;
        }
        return added;
      }
      return false;
    },
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/ThreadLocalRandom;'] = nativeDef('Ljava/util/concurrent/ThreadLocalRandom;', {
  super: 'Ljava/util/Random;',
  staticFields: new Map([['instance:Ljava/util/concurrent/ThreadLocalRandom;', null]]),
  staticMethods: {
    'current()Ljava/util/concurrent/ThreadLocalRandom;': (_self, _args, vm) => {
      const def = vm.registry.resolve('Ljava/util/concurrent/ThreadLocalRandom;');
      const existing = vm.getStaticField2 ? null : null;
      let instance = def.staticValues.get('instance:Ljava/util/concurrent/ThreadLocalRandom;');
      if (!instance) {
        instance = vm.allocateObject(def);
        if (!instance.$peer) instance.$peer = {};
        instance.$peer.seed = (Math.random() * 0x100000000) | 0;
        def.staticValues.set('instance:Ljava/util/concurrent/ThreadLocalRandom;', instance);
      }
      return instance;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Random;'] = nativeDef('Ljava/util/Random;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.seed = (Math.random() * 0x100000000) | 0;
  }, { seed: 0 }),
  methods: {
    '<init>()V': (self) => {
      self.seed = (Math.random() * 0x100000000) | 0;
    },
    '<init>(J)V': (self, [seed]) => {
      self.seed = Number(toLong(seed) & 0xffffn);
    },
    'setSeed(J)V': (self, [seed]) => {
      self.seed = Number(toLong(seed) & 0xffffn);
    },
    'next(I)I': (self, [bits]) => {
      const n = toInt(bits);
      if (n <= 32) {
        self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
        return (self.seed >>> (32 - n)) & (n === 32 ? 0xffffffff : ((1 << n) - 1));
      }
      return Math.floor(Math.random() * Math.pow(2, n));
    },
    'nextInt()I': (self) => {
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return self.seed & 0x7fffffff;
    },
    'nextInt(I)I': (self, [bound], vm) => {
      const n = toInt(bound);
      if (n <= 0) vm.throwException('Ljava/lang/IllegalArgumentException;', 'bound must be positive');
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return (self.seed >>> 0) % n;
    },
    'nextLong()J': (self) => {
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return self.seed;
    },
    'nextBoolean()Z': (self) => {
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return (self.seed & 0x80000000) !== 0;
    },
    'nextFloat()F': (self) => {
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return ((self.seed >>> 8) & 0xffffff) / 0x1000000;
    },
    'nextDouble()D': (self) => {
      self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
      return ((self.seed >>> 0) % 0x100000000) / 0x100000000;
    },
    'nextGaussian()D': (self) => {
      const u1 = Math.random(), u2 = Math.random();
      return Math.sqrt(-2 * Math.log(u1 || 1e-12)) * Math.cos(2 * Math.PI * u2);
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicReferenceArray;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicReferenceArray;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.slots = [];
  }, { slots: [] }),
  methods: {
    '<init>(I)V': (self, [length]) => {
      self.slots = new Array(Math.max(0, toInt(length))).fill(null);
    },
    '<init>([Ljava/lang/Object;)V': (self, [array]) => {
      self.slots = array?.$data ? [...array.$data] : [];
    },
    'length()I': (self) => self.slots.length,
    'get(I)Ljava/lang/Object;': (self, [index]) => {
      const i = toInt(index);
      return i >= 0 && i < self.slots.length ? (self.slots[i] === undefined ? null : self.slots[i]) : null;
    },
    'set(ILjava/lang/Object;)V': (self, [index, value]) => {
      const i = toInt(index);
      if (i >= 0 && i < self.slots.length) self.slots[i] = value ?? null;
    },
    'lazySet(ILjava/lang/Object;)V': (self, [index, value]) => {
      const i = toInt(index);
      if (i >= 0 && i < self.slots.length) self.slots[i] = value ?? null;
    },
    'getAndSet(ILjava/lang/Object;)Ljava/lang/Object;': (self, [index, value]) => {
      const i = toInt(index);
      if (i < 0 || i >= self.slots.length) return null;
      const previous = self.slots[i] === undefined ? null : self.slots[i];
      self.slots[i] = value ?? null;
      return previous;
    },
    'compareAndSet(ILjava/lang/Object;Ljava/lang/Object;)Z': (self, [index, expected, update]) => {
      const i = toInt(index);
      if (i < 0 || i >= self.slots.length) return false;
      const current = self.slots[i] === undefined ? null : self.slots[i];
      if (current !== expected) return false;
      self.slots[i] = update ?? null;
      return true;
    },
    'weakCompareAndSet(ILjava/lang/Object;Ljava/lang/Object;)Z': (self, [index, expected, update]) => {
      const i = toInt(index);
      if (i < 0 || i >= self.slots.length) return false;
      const current = self.slots[i] === undefined ? null : self.slots[i];
      if (current !== expected) return false;
      self.slots[i] = update ?? null;
      return true;
    },
    'toString()Ljava/lang/String;': (self) => self.slots.map((v) => String(v ?? null)).join(','),
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/ConcurrentLinkedQueue;'] = nativeDef('Ljava/util/concurrent/ConcurrentLinkedQueue;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Queue;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.items = [];
  }, { items: [] }),
  methods: {
    '<init>()V': (self) => {
      self.items = [];
    },
    '<init>(Ljava/util/Collection;)V': (self, [other]) => {
      self.items = [...collectionItems(other)];
    },
    'offer(Ljava/lang/Object;)Z': (self, [value]) => {
      self.items.push(value);
      return true;
    },
    'add(Ljava/lang/Object;)Z': (self, [value]) => {
      self.items.push(value);
      return true;
    },
    'poll()Ljava/lang/Object;': (self) => (self.items.length === 0 ? null : self.items.shift()),
    'peek()Ljava/lang/Object;': (self) => (self.items.length === 0 ? null : self.items[0]),
    'remove()Ljava/lang/Object;': (self, _args, vm) => {
      if (self.items.length === 0) vm.throwException('Ljava/util/NoSuchElementException;', 'queue empty');
      return self.items.shift();
    },
    'element()Ljava/lang/Object;': (self, _args, vm) => {
      if (self.items.length === 0) vm.throwException('Ljava/util/NoSuchElementException;', 'queue empty');
      return self.items[0];
    },
    'size()I': (self) => self.items.length,
    'isEmpty()Z': (self) => self.items.length === 0,
    'clear()V': (self) => {
      self.items = [];
    },
    'contains(Ljava/lang/Object;)Z': (self, [value]) => self.items.includes(value),
    'remove(Ljava/lang/Object;)Z': (self, [value]) => {
      const index = self.items.indexOf(value);
      if (index < 0) return false;
      self.items.splice(index, 1);
      return true;
    },
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items || []),
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => {
      const array = vm.newArray('[Ljava/lang/Object;', self.items.length);
      for (let i = 0; i < self.items.length; i++) array.$data[i] = self.items[i];
      return array;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicReference;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicReference;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.value = null;
  }, { value: null }),
  methods: {
    '<init>()V': (self) => {
      self.value = null;
    },
    '<init>(Ljava/lang/Object;)V': (self, [value]) => {
      self.value = value ?? null;
    },
    'get()Ljava/lang/Object;': (self) => (self.value === undefined ? null : self.value),
    'set(Ljava/lang/Object;)V': (self, [value]) => {
      self.value = value ?? null;
    },
    'lazySet(Ljava/lang/Object;)V': (self, [value]) => {
      self.value = value ?? null;
    },
    'getAndSet(Ljava/lang/Object;)Ljava/lang/Object;': (self, [value]) => {
      const previous = self.value === undefined ? null : self.value;
      self.value = value ?? null;
      return previous;
    },
    'compareAndSet(Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [expected, update]) => {
      const current = self.value === undefined ? null : self.value;
      if (globalThis.CAS_DBG) console.error('CAS cur=' + describeV(current) + ' exp=' + describeV(expected) + ' eq=' + refsEqual(current, expected));
      if (!refsEqual(current, expected)) return false;
      self.value = update === undefined ? null : update;
      return true;
    },
    'weakCompareAndSet(Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [expected, update]) => {
      const current = self.value === undefined ? null : self.value;
      if (!refsEqual(current, expected)) return false;
      self.value = update === undefined ? null : update;
      return true;
    },
    'toString()Ljava/lang/String;': (self) => String(self.value ?? null),
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'get(Ljava/lang/Object;)Ljava/lang/Object;': (self, [object], vm) => updaterReadField(vm, self, object, 'Ljava/lang/Object;'),
    'set(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, value === undefined ? null : value, 'Ljava/lang/Object;');
    },
    'lazySet(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, value === undefined ? null : value, 'Ljava/lang/Object;');
    },
    'getAndSet(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [object, value], vm) => {
      const previous = updaterReadField(vm, self, object, 'Ljava/lang/Object;');
      updaterWriteField(vm, self, object, value === undefined ? null : value, 'Ljava/lang/Object;');
      return previous;
    },
    'compareAndSet(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [object, expected, update], vm) => {
      const current = updaterReadField(vm, self, object, 'Ljava/lang/Object;');
      if (!refsEqual(current, expected)) return false;
      updaterWriteField(vm, self, object, update === undefined ? null : update, 'Ljava/lang/Object;');
      return true;
    },
    'weakCompareAndSet(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [object, expected, update], vm) => {
      const current = updaterReadField(vm, self, object, 'Ljava/lang/Object;');
      if (!refsEqual(current, expected)) return false;
      updaterWriteField(vm, self, object, update === undefined ? null : update, 'Ljava/lang/Object;');
      return true;
    },
  },
  staticMethods: {
    'newUpdater(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;':
      (_self, [tclass, vclass, fieldName], vm) => makeFieldUpdater(vm,
        'Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;', tclass, fieldName,
        vclass?.$descriptor ?? vclass?.$peer?.$descriptor ?? 'Ljava/lang/Object;'),
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'get(Ljava/lang/Object;)I': (self, [object], vm) => toInt(updaterReadField(vm, self, object, 'I')),
    'set(Ljava/lang/Object;I)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, value | 0, 'I');
    },
    'lazySet(Ljava/lang/Object;I)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, value | 0, 'I');
    },
    'getAndSet(Ljava/lang/Object;I)I': (self, [object, value], vm) => {
      const previous = toInt(updaterReadField(vm, self, object, 'I'));
      updaterWriteField(vm, self, object, value | 0, 'I');
      return previous;
    },
    'compareAndSet(Ljava/lang/Object;II)Z': (self, [object, expected, update], vm) => {
      const current = toInt(updaterReadField(vm, self, object, 'I'));
      if (current !== (expected | 0)) return false;
      updaterWriteField(vm, self, object, update | 0, 'I');
      return true;
    },
    'weakCompareAndSet(Ljava/lang/Object;II)Z': (self, [object, expected, update], vm) => {
      const current = toInt(updaterReadField(vm, self, object, 'I'));
      if (current !== (expected | 0)) return false;
      updaterWriteField(vm, self, object, update | 0, 'I');
      return true;
    },
    'getAndIncrement(Ljava/lang/Object;)I': (self, [object], vm) => {
      const previous = toInt(updaterReadField(vm, self, object, 'I'));
      updaterWriteField(vm, self, object, (previous + 1) | 0, 'I');
      return previous;
    },
    'getAndDecrement(Ljava/lang/Object;)I': (self, [object], vm) => {
      const previous = toInt(updaterReadField(vm, self, object, 'I'));
      updaterWriteField(vm, self, object, (previous - 1) | 0, 'I');
      return previous;
    },
    'getAndAdd(Ljava/lang/Object;I)I': (self, [object, delta], vm) => {
      const previous = toInt(updaterReadField(vm, self, object, 'I'));
      updaterWriteField(vm, self, object, (previous + (delta | 0)) | 0, 'I');
      return previous;
    },
    'incrementAndGet(Ljava/lang/Object;)I': (self, [object], vm) => {
      const next = (toInt(updaterReadField(vm, self, object, 'I')) + 1) | 0;
      updaterWriteField(vm, self, object, next, 'I');
      return next;
    },
    'decrementAndGet(Ljava/lang/Object;)I': (self, [object], vm) => {
      const next = (toInt(updaterReadField(vm, self, object, 'I')) - 1) | 0;
      updaterWriteField(vm, self, object, next, 'I');
      return next;
    },
    'addAndGet(Ljava/lang/Object;I)I': (self, [object, delta], vm) => {
      const next = (toInt(updaterReadField(vm, self, object, 'I')) + (delta | 0)) | 0;
      updaterWriteField(vm, self, object, next, 'I');
      return next;
    },
  },
  staticMethods: {
    'newUpdater(Ljava/lang/Class;Ljava/lang/String;)Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;':
      (_self, [tclass, fieldName], vm) => makeFieldUpdater(vm,
        'Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;', tclass, fieldName),
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'get(Ljava/lang/Object;)J': (self, [object], vm) => toLong(updaterReadField(vm, self, object, 'J')),
    'set(Ljava/lang/Object;J)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, toLong(value), 'J');
    },
    'lazySet(Ljava/lang/Object;J)V': (self, [object, value], vm) => {
      updaterWriteField(vm, self, object, toLong(value), 'J');
    },
    'getAndSet(Ljava/lang/Object;J)J': (self, [object, value], vm) => {
      const previous = toLong(updaterReadField(vm, self, object, 'J'));
      updaterWriteField(vm, self, object, toLong(value), 'J');
      return previous;
    },
    'compareAndSet(Ljava/lang/Object;JJ)Z': (self, [object, expected, update], vm) => {
      const current = toLong(updaterReadField(vm, self, object, 'J'));
      if (current !== toLong(expected)) return false;
      updaterWriteField(vm, self, object, toLong(update), 'J');
      return true;
    },
    'weakCompareAndSet(Ljava/lang/Object;JJ)Z': (self, [object, expected, update], vm) => {
      const current = toLong(updaterReadField(vm, self, object, 'J'));
      if (current !== toLong(expected)) return false;
      updaterWriteField(vm, self, object, toLong(update), 'J');
      return true;
    },
    'getAndIncrement(Ljava/lang/Object;)J': (self, [object], vm) => {
      const previous = toLong(updaterReadField(vm, self, object, 'J'));
      updaterWriteField(vm, self, object, previous + 1n, 'J');
      return previous;
    },
    'getAndDecrement(Ljava/lang/Object;)J': (self, [object], vm) => {
      const previous = toLong(updaterReadField(vm, self, object, 'J'));
      updaterWriteField(vm, self, object, previous - 1n, 'J');
      return previous;
    },
    'getAndAdd(Ljava/lang/Object;J)J': (self, [object, delta], vm) => {
      const previous = toLong(updaterReadField(vm, self, object, 'J'));
      updaterWriteField(vm, self, object, previous + toLong(delta), 'J');
      return previous;
    },
    'incrementAndGet(Ljava/lang/Object;)J': (self, [object], vm) => {
      const next = toLong(updaterReadField(vm, self, object, 'J')) + 1n;
      updaterWriteField(vm, self, object, next, 'J');
      return next;
    },
    'decrementAndGet(Ljava/lang/Object;)J': (self, [object], vm) => {
      const next = toLong(updaterReadField(vm, self, object, 'J')) - 1n;
      updaterWriteField(vm, self, object, next, 'J');
      return next;
    },
    'addAndGet(Ljava/lang/Object;J)J': (self, [object, delta], vm) => {
      const next = toLong(updaterReadField(vm, self, object, 'J')) + toLong(delta);
      updaterWriteField(vm, self, object, next, 'J');
      return next;
    },
  },
  staticMethods: {
    'newUpdater(Ljava/lang/Class;Ljava/lang/String;)Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;':
      (_self, [tclass, fieldName], vm) => makeFieldUpdater(vm,
        'Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;', tclass, fieldName),
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicInteger;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicInteger;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.value = 0;
  }, { value: 0 }),
  methods: {
    '<init>()V': (self) => {
      self.value = 0;
    },
    '<init>(I)V': (self, [value]) => {
      self.value = value | 0;
    },
    'get()I': (self) => self.value | 0,
    'set(I)V': (self, [value]) => {
      self.value = value | 0;
    },
    'getAndSet(I)I': (self, [value]) => {
      const previous = self.value | 0;
      self.value = value | 0;
      return previous;
    },
    'incrementAndGet()I': (self) => {
      self.value = (self.value | 0) + 1;
      return self.value;
    },
    'getAndIncrement()I': (self) => {
      const previous = self.value | 0;
      self.value = previous + 1;
      return previous;
    },
    'decrementAndGet()I': (self) => {
      self.value = (self.value | 0) - 1;
      return self.value;
    },
    'getAndDecrement()I': (self) => {
      const previous = self.value | 0;
      self.value = previous - 1;
      return previous;
    },
    'addAndGet(I)I': (self, [delta]) => {
      self.value = (self.value | 0) + (delta | 0);
      return self.value;
    },
    'getAndAdd(I)I': (self, [delta]) => {
      const previous = self.value | 0;
      self.value = previous + (delta | 0);
      return previous;
    },
    'compareAndSet(II)Z': (self, [expected, value]) => {
      if ((self.value | 0) !== (expected | 0)) return false;
      self.value = value | 0;
      return true;
    },
    'intValue()I': (self) => self.value | 0,
    'toString()Ljava/lang/String;': (self) => String(self.value | 0),
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/atomic/AtomicBoolean;'] = nativeDef('Ljava/util/concurrent/atomic/AtomicBoolean;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.value = false;
  }, { value: false }),
  methods: {
    '<init>()V': (self) => {
      self.value = false;
    },
    '<init>(Z)V': (self, [value]) => {
      self.value = !!value;
    },
    'get()Z': (self) => !!self.value,
    'set(Z)V': (self, [value]) => {
      self.value = !!value;
    },
    'lazySet(Z)V': (self, [value]) => {
      self.value = !!value;
    },
    'getAndSet(Z)Z': (self, [value]) => {
      const previous = !!self.value;
      self.value = !!value;
      return previous;
    },
    'compareAndSet(ZZ)Z': (self, [expected, value]) => {
      if (!!self.value !== !!expected) return false;
      self.value = !!value;
      return true;
    },
    'weakCompareAndSet(ZZ)Z': (self, [expected, value]) => {
      if (!!self.value !== !!expected) return false;
      self.value = !!value;
      return true;
    },
    'compareAndExchange(ZZ)Z': (self, [expected, value]) => {
      const previous = !!self.value;
      if (previous === !!expected) self.value = !!value;
      return previous;
    },
    'toString()Ljava/lang/String;': (self) => String(!!self.value),
  },
});
JAVA_CORE_CLASSES['Ljava/lang/Runtime;'] = nativeDef('Ljava/lang/Runtime;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.cached = new Map();
  }, { cached: new Map() }),
  staticMethods: {
    'getRuntime()Ljava/lang/Runtime;': (_self, _args, vm) => getRuntimeSingleton(vm),
  },
  methods: {
    'availableProcessors()I': () => deviceCapabilities().cores,
    'maxMemory()J': () => BigInt(deviceCapabilities().memoryBytes),
    'totalMemory()J': () => BigInt(deviceCapabilities().memoryBytes),
    'freeMemory()J': () => BigInt(deviceCapabilities().availBytes),
    'gc()V': () => undefined,
    'runFinalization()V': () => undefined,
    'exit(I)V': () => undefined,
    'halt(I)V': () => undefined,
    'addShutdownHook(Ljava/lang/Thread;)V': () => undefined,
    'removeShutdownHook(Ljava/lang/Thread;)Z': () => false,
    'loadLibrary(Ljava/lang/String;)V': () => undefined,
    'load(Ljava/lang/String;)V': () => undefined,
  },
});
JAVA_CORE_CLASSES['Ljava/io/Writer;'] = nativeDef('Ljava/io/Writer;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Closeable;', 'Ljava/io/Flushable;', 'Ljava/lang/Appendable;'],
  ctor: peerClass(function () {
    this.buffer = '';
    this.lock = this;
  }, { buffer: '', lock: null }),
  methods: {
    'write(I)V': (self, [code]) => {
      self.buffer = (self.buffer || '') + String.fromCharCode(code | 0);
    },
    'write([C)V': (self, [chars]) => {
      const values = Array.isArray(chars) ? chars : (chars?.$data || []);
      self.buffer = (self.buffer || '') + values.map((c) => String.fromCharCode(c | 0)).join('');
    },
    'write([CII)V': (self, [chars, offset, length]) => {
      const values = Array.isArray(chars) ? chars : (chars?.$data || []);
      self.buffer = (self.buffer || '') + values.slice(offset | 0, (offset | 0) + (length | 0)).map((c) => String.fromCharCode(c | 0)).join('');
    },
    'write(Ljava/lang/String;)V': (self, [text]) => {
      self.buffer = (self.buffer || '') + jsString(text);
    },
    'write(Ljava/lang/String;II)V': (self, [text, offset, length]) => {
      self.buffer = (self.buffer || '') + jsString(text).substr(offset | 0, length | 0);
    },
    'append(Ljava/lang/CharSequence;)Ljava/io/Writer;': (self, [text]) => {
      self.buffer = (self.buffer || '') + jsString(text);
      return self.$object ?? self;
    },
    'append(Ljava/lang/CharSequence;II)Ljava/io/Writer;': (self, [text, start, end]) => {
      self.buffer = (self.buffer || '') + jsString(text).slice(start | 0, end | 0);
      return self.$object ?? self;
    },
    'append(C)Ljava/io/Writer;': (self, [code]) => {
      self.buffer = (self.buffer || '') + String.fromCharCode(code | 0);
      return self.$object ?? self;
    },
    'flush()V': () => undefined,
    'close()V': () => undefined,
  },
});
JAVA_CORE_CLASSES['Ljava/io/FileWriter;'] = nativeDef('Ljava/io/FileWriter;', {
  super: 'Ljava/io/Writer;',
  ctor: peerClass(function () {
    this.path = '';
    this.buffer = '';
    this.append = false;
  }, { path: '', buffer: '', append: false }),
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [path]) => {
      self.path = jsString(path);
      self.buffer = '';
      self.append = false;
    },
    '<init>(Ljava/lang/String;Z)V': (self, [path, append]) => {
      self.path = jsString(path);
      self.buffer = '';
      self.append = !!append;
    },
    '<init>(Ljava/io/File;)V': (self, [file]) => {
      self.path = file?.path ?? '';
      self.buffer = '';
      self.append = false;
    },
    '<init>(Ljava/io/File;Z)V': (self, [file, append]) => {
      self.path = file?.path ?? '';
      self.buffer = '';
      self.append = !!append;
    },
    '<init>(Ljava/io/FileDescriptor;)V': (self) => {
      self.path = '';
      self.buffer = '';
      self.append = false;
    },
    'write(I)V': (self, [code]) => {
      self.buffer = (self.buffer || '') + String.fromCharCode(code | 0);
    },
    'write([C)V': (self, [chars]) => {
      const values = Array.isArray(chars) ? chars : (chars?.$data || []);
      self.buffer = (self.buffer || '') + values.map((c) => String.fromCharCode(c | 0)).join('');
    },
    'write([CII)V': (self, [chars, offset, length]) => {
      const values = Array.isArray(chars) ? chars : (chars?.$data || []);
      self.buffer = (self.buffer || '') + values.slice(offset | 0, (offset | 0) + (length | 0)).map((c) => String.fromCharCode(c | 0)).join('');
    },
    'write(Ljava/lang/String;)V': (self, [text]) => {
      self.buffer = (self.buffer || '') + jsString(text);
    },
    'write(Ljava/lang/String;II)V': (self, [text, offset, length]) => {
      self.buffer = (self.buffer || '') + jsString(text).substr(offset | 0, length | 0);
    },
    'append(Ljava/lang/CharSequence;)Ljava/io/Writer;': (self, [text]) => {
      self.buffer = (self.buffer || '') + jsString(text);
      return self.$object ?? self;
    },
    'append(C)Ljava/io/Writer;': (self, [code]) => {
      self.buffer = (self.buffer || '') + String.fromCharCode(code | 0);
      return self.$object ?? self;
    },
    'flush()V': (self) => flushFileWriter(self),
    'close()V': (self) => flushFileWriter(self),
  },
});
JAVA_CORE_CLASSES['Ljava/io/Reader;'] ??= nativeDef('Ljava/io/Reader;', { super: 'Ljava/lang/Object;', interfaces: ['Ljava/io/Closeable;'] });

const TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const TEXT_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

function utf8Encode(text) {
  const value = String(text ?? '');
  if (TEXT_ENCODER) return TEXT_ENCODER.encode(value);
  const bytes = [];
  for (let i = 0; i < value.length; i++) {
    let code = value.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(bytes);
}

function utf8Decode(bytes) {
  if (!bytes) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (TEXT_DECODER) return TEXT_DECODER.decode(view);
  let out = '';
  for (let i = 0; i < view.length; i++) out += String.fromCharCode(view[i]);
  return out;
}

function readFsText(path) {
  const name = String(path || '');
  const virtual = VIRTUAL_FS.read(name);
  if (virtual) return utf8Decode(virtual);
  try {
    if (typeof process !== 'undefined' && process.versions?.node) {
      const fs = globalThis.__nodeFs;
      if (fs && name) return fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : '';
    }
  } catch (error) {
    void error;
  }
  return '';
}

function javaRegexReplacement(replacement) {
  return replacement.replace(/\\(.)/g, '$1').replace(/\$(\d)/g, '$$$$$1');
}

function javaSplit(text, pattern, limit) {
  const input = String(text ?? '');
  const expression = String(pattern);
  if (limit > 0) {
    const parts = input.split(new RegExp(expression));
    if (parts.length <= limit) return parts;
    const head = parts.slice(0, limit - 1);
    head.push(parts.slice(limit - 1).join(expression));
    return head;
  }
  const parts = input.split(new RegExp(expression));
  if (limit === 0) {
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  }
  return parts;
}

function readerText(source) {
  if (source === null || source === undefined) return '';
  if (typeof source === 'string') return source;
  if (source.text !== undefined) return String(source.text ?? '');
  if (source.$peer && source.$peer.text !== undefined) return String(source.$peer.text ?? '');
  const bytes = source.data || source.$bytes;
  if (bytes) return utf8Decode(bytes);
  return '';
}

JAVA_CORE_CLASSES['Ljava/io/FileReader;'] = nativeDef('Ljava/io/FileReader;', {
  super: 'Ljava/io/Reader;',
  ctor: peerClass(function () {
    this.path = '';
    this.text = '';
    this.cursor = 0;
    this.closed = false;
  }, { path: '', text: '', cursor: 0, closed: false }),
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [path], vm) => {
      self.path = jsString(path);
      self.text = readFsText(self.path);
      self.cursor = 0;
      self.closed = false;
    },
    '<init>(Ljava/io/File;)V': (self, [file], vm) => {
      self.path = file?.path ?? '';
      self.text = readFsText(self.path);
      self.cursor = 0;
      self.closed = false;
    },
    '<init>(Ljava/io/FileDescriptor;)V': (self) => {
      self.path = '';
      self.text = '';
      self.cursor = 0;
      self.closed = false;
    },
    'read()I': (self) => (self.closed || self.cursor >= self.text.length ? -1 : self.text.charCodeAt(self.cursor++)),
    'read([C)I': (self, [buffer]) => readCharsInto(self, buffer, 0, 0),
    'read([CII)I': (self, [buffer, offset, length]) => readCharsInto(self, buffer, offset, length),
    'ready()Z': (self) => !self.closed && self.cursor < self.text.length,
    'skip(J)J': (self, [count]) => {
      const step = Math.max(0, Number(count) || 0);
      const before = self.cursor;
      self.cursor = Math.min(self.text.length, self.cursor + step);
      return self.cursor - before;
    },
    'close()V': (self) => { self.closed = true; },
  },
});

/** 按字符集解码字节流；未指定时按 UTF-8。 */
function decodeStreamBytes(bytes, charset) {
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
  const name = charset === null || charset === undefined ? 'UTF-8' : String(jsString(charset)).toUpperCase();
  if (name.includes('ASCII') || name.includes('ISO-8859') || name.includes('LATIN')) {
    return Array.from(view).map((byte) => String.fromCharCode(byte)).join('');
  }
  try {
    return new TextDecoder(name.toLowerCase()).decode(view);
  } catch (_error) {
    return new TextDecoder('utf-8').decode(view);
  }
}

/** InputStreamReader 构造：读取 InputStream 剩余字节并转成 Reader 的字符缓冲。 */
function readInputStreamAsText(self, stream, charset) {
  const source = stream?.$peer ?? stream ?? {};
  const data = inputStreamData(source);
  const cursor = inputStreamCursor(source);
  const remaining = data.subarray ? data.subarray(cursor) : Array.from(data).slice(cursor);
  source.$streamCursor = data.length;
  self.text = decodeStreamBytes(remaining, charset);
  self.cursor = 0;
  self.closed = false;
}

JAVA_CORE_CLASSES['Ljava/io/InputStreamReader;'] = nativeDef('Ljava/io/InputStreamReader;', {
  super: 'Ljava/io/Reader;',
  ctor: peerClass(function () {
    this.text = '';
    this.cursor = 0;
    this.closed = false;
  }, { text: '', cursor: 0, closed: false }),
  methods: {
    '<init>(Ljava/io/InputStream;)V': (self, [stream]) => {
      readInputStreamAsText(self, stream, null);
    },
    '<init>(Ljava/io/InputStream;Ljava/lang/String;)V': (self, [stream, charset]) => {
      readInputStreamAsText(self, stream, charset);
    },
    '<init>(Ljava/io/InputStream;Ljava/nio/charset/Charset;)V': (self, [stream, charset]) => {
      readInputStreamAsText(self, stream, charset ? jsString(charset) : null);
    },
    'read()I': (self) => (self.closed || self.cursor >= self.text.length ? -1 : self.text.charCodeAt(self.cursor++)),
    'read([C)I': (self, [buffer]) => readCharsInto(self, buffer, 0, 0),
    'read([CII)I': (self, [buffer, offset, length]) => readCharsInto(self, buffer, offset, length),
    'ready()Z': (self) => !self.closed && self.cursor < self.text.length,
    'skip(J)J': (self, [count]) => {
      const step = Math.max(0, Number(count) || 0);
      const before = self.cursor;
      self.cursor = Math.min(self.text.length, self.cursor + step);
      return BigInt(self.cursor - before);
    },
    'close()V': (self) => { self.closed = true; },
  },
});

JAVA_CORE_CLASSES['Ljava/io/BufferedReader;'] = nativeDef('Ljava/io/BufferedReader;', {
  super: 'Ljava/io/Reader;',
  ctor: peerClass(function () {
    this.text = '';
    this.cursor = 0;
    this.closed = false;
    this.source = null;
  }, { text: '', cursor: 0, closed: false, source: null }),
  methods: {
    '<init>(Ljava/io/Reader;)V': (self, [reader]) => {
      self.source = reader || null;
      self.text = readerText(reader);
      self.cursor = 0;
      self.closed = false;
    },
    '<init>(Ljava/io/Reader;I)V': (self, [reader]) => {
      self.source = reader || null;
      self.text = readerText(reader);
      self.cursor = 0;
      self.closed = false;
    },
    'readLine()Ljava/lang/String;': (self) => {
      if (self.closed || self.cursor >= self.text.length) return null;
      let end = self.text.indexOf('\n', self.cursor);
      if (end < 0) end = self.text.length;
      let line = self.text.slice(self.cursor, end);
      self.cursor = end < self.text.length ? end + 1 : end;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      return line;
    },
    'read()I': (self) => (self.closed || self.cursor >= self.text.length ? -1 : self.text.charCodeAt(self.cursor++)),
    'read([C)I': (self, [buffer]) => readCharsInto(self, buffer, 0, 0),
    'read([CII)I': (self, [buffer, offset, length]) => readCharsInto(self, buffer, offset, length),
    'ready()Z': (self) => !self.closed && self.cursor < self.text.length,
    'skip(J)J': (self, [count]) => {
      const step = Math.max(0, Number(count) || 0);
      const before = self.cursor;
      self.cursor = Math.min(self.text.length, self.cursor + step);
      return self.cursor - before;
    },
    'close()V': (self) => {
      self.closed = true;
      if (self.source && typeof self.source === 'object') self.source.closed = true;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/io/StringReader;'] = nativeDef('Ljava/io/StringReader;', {
  super: 'Ljava/io/Reader;',
  ctor: peerClass(function () {
    this.text = '';
    this.cursor = 0;
  }, { text: '', cursor: 0 }),
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [text]) => {
      self.text = jsString(text);
      self.cursor = 0;
    },
    'read()I': (self) => (self.cursor >= self.text.length ? -1 : self.text.charCodeAt(self.cursor++)),
    'read([C)I': (self, [buffer]) => readCharsInto(self, buffer, 0, 0),
    'read([CII)I': (self, [buffer, offset, length]) => readCharsInto(self, buffer, offset, length),
    'close()V': () => undefined,
  },
});

JAVA_CORE_CLASSES['Ljava/io/StringWriter;'] = nativeDef('Ljava/io/StringWriter;', {
  super: 'Ljava/io/Writer;',
  ctor: peerClass(function () {
    this.buffer = '';
    this.lock = this;
  }, { buffer: '', lock: null }),
  methods: {
    '<init>()V': (self) => {
      self.buffer = '';
    },
    '<init>(I)V': (self) => {
      self.buffer = '';
    },
    'write(Ljava/lang/String;)V': (self, [text]) => {
      self.buffer += jsString(text);
    },
    'write(Ljava/lang/String;II)V': (self, [text, offset, length]) => {
      self.buffer += jsString(text).substr(offset | 0, length | 0);
    },
    'write(I)V': (self, [code]) => {
      self.buffer += String.fromCharCode(code | 0);
    },
    'write([CII)V': (self, [chars, offset, length]) => {
      const values = Array.isArray(chars) ? chars : (chars?.$data || []);
      self.buffer += values.slice(offset | 0, (offset | 0) + (length | 0)).map((c) => String.fromCharCode(c | 0)).join('');
    },
    'append(Ljava/lang/CharSequence;)Ljava/io/StringWriter;': (self, [text]) => {
      self.buffer += jsString(text);
      return self.$object ?? self;
    },
    'append(C)Ljava/io/StringWriter;': (self, [code]) => {
      self.buffer += String.fromCharCode(code | 0);
      return self.$object ?? self;
    },
    'getBuffer()Ljava/lang/StringBuffer;': (self, _args, vm) => vm.instantiate('Ljava/lang/StringBuffer;', [self.buffer]),
    'toString()Ljava/lang/String;': (self) => self.buffer,
    'flush()V': () => undefined,
    'close()V': () => undefined,
  },
});
JAVA_CORE_CLASSES['Ljava/io/PrintWriter;'] = nativeDef('Ljava/io/PrintWriter;', {
  super: 'Ljava/io/Writer;',
  ctor: peerClass(function () {
    this.writer = null;
    this.autoFlush = false;
  }, { writer: null, autoFlush: false }),
  methods: {
    '<init>(Ljava/io/Writer;)V': (self, [writer]) => {
      self.writer = writer;
      self.autoFlush = false;
    },
    '<init>(Ljava/io/Writer;Z)V': (self, [writer, autoFlush]) => {
      self.writer = writer;
      self.autoFlush = !!autoFlush;
    },
    '<init>(Ljava/io/OutputStream;)V': (self, [stream]) => {
      self.writer = stream;
      self.autoFlush = false;
    },
    '<init>(Ljava/io/OutputStream;Z)V': (self, [stream, autoFlush]) => {
      self.writer = stream;
      self.autoFlush = !!autoFlush;
    },
    'print(Ljava/lang/String;)V': (self, [text]) => writeThrough(self, jsString(text)),
    'print(Ljava/lang/Object;)V': (self, [value]) => writeThrough(self, value === null || value === undefined ? 'null' : String(value)),
    'print(C)V': (self, [code]) => writeThrough(self, String.fromCharCode(code | 0)),
    'print(I)V': (self, [value]) => writeThrough(self, String(value | 0)),
    'print(J)V': (self, [value]) => writeThrough(self, String(Number(value))),
    'print(Z)V': (self, [value]) => writeThrough(self, String(!!value)),
    'println()V': (self) => writeThrough(self, '\n'),
    'println(Ljava/lang/String;)V': (self, [text]) => writeThrough(self, `${jsString(text)}\n`),
    'println(Ljava/lang/Object;)V': (self, [value]) => writeThrough(self, `${value === null || value === undefined ? 'null' : String(value)}\n`),
    'println(I)V': (self, [value]) => writeThrough(self, `${value | 0}\n`),
    'println(J)V': (self, [value]) => writeThrough(self, `${Number(value)}\n`),
    'println(Z)V': (self, [value]) => writeThrough(self, `${!!value}\n`),
    'println(C)V': (self, [code]) => writeThrough(self, `${String.fromCharCode(code | 0)}\n`),
    'write(Ljava/lang/String;)V': (self, [text]) => writeThrough(self, jsString(text)),
    'flush()V': (self, _args, vm) => {
      if (self.writer) vm.invokeByName?.('flush', '()V', self.writer, []);
    },
    'close()V': (self, _args, vm) => {
      if (self.writer) vm.invokeByName?.('close', '()V', self.writer, []);
    },
    'checkError()Z': () => false,
  },
});
JAVA_CORE_CLASSES['Ljava/util/Date;'] = nativeDef('Ljava/util/Date;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.time = Date.now();
  }, { time: 0 }),
  methods: {
    '<init>()V': (self) => {
      self.time = Date.now();
    },
    '<init>(J)V': (self, [time]) => {
      self.time = Number(time) || 0;
    },
    'getTime()J': (self) => self.time || 0,
    'setTime(J)V': (self, [time]) => {
      self.time = Number(time) || 0;
    },
    'before(Ljava/util/Date;)Z': (self, [other]) => ((self.time || 0) < (other?.$peer?.time ?? 0) ? 1 : 0),
    'after(Ljava/util/Date;)Z': (self, [other]) => ((self.time || 0) > (other?.$peer?.time ?? 0) ? 1 : 0),
    'equals(Ljava/lang/Object;)Z': (self, [other]) => ((self.time || 0) === (other?.$peer?.time ?? NaN) ? 1 : 0),
    'compareTo(Ljava/util/Date;)I': (self, [other]) => Math.sign((self.time || 0) - (other?.$peer?.time ?? 0)) | 0,
    'toString()Ljava/lang/String;': (self) => new Date(self.time || 0).toISOString(),
  },
});

JAVA_CORE_CLASSES['Ljava/util/TimeZone;'] = nativeDef('Ljava/util/TimeZone;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.id = 'UTC';
  }, { id: 'UTC' }),
  methods: {
    'getID()Ljava/lang/String;': (self) => self.id || 'UTC',
    'setID(Ljava/lang/String;)V': (self, [id]) => {
      self.id = jsString(id) || 'UTC';
    },
    'getOffset(J)I': () => 0,
    'getRawOffset()I': () => 0,
    'inDaylightTime(Ljava/util/Date;)Z': () => 0,
    'useDaylightTime()Z': () => 0,
    'getDisplayName()Ljava/lang/String;': (self) => self.id || 'UTC',
    'getDisplayName(ZI)Ljava/lang/String;': (self) => self.id || 'UTC',
    'getDisplayName(Ljava/util/Locale;)Ljava/lang/String;': (self) => self.id || 'UTC',
  },
  staticMethods: {
    'getDefault()Ljava/util/TimeZone;': (_self, _args, vm) => vm.instantiate('Ljava/util/TimeZone;', []),
    'getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;': (_self, [id], vm) => {
      const tz = vm.instantiate('Ljava/util/TimeZone;', []);
      const peer = vm.registry.getPeer(tz, 'Ljava/util/TimeZone;');
      if (peer) peer.id = jsString(id) || 'UTC';
      return tz;
    },
    'getAvailableIDs()[Ljava/lang/String;': (_self, _args, vm) => {
      const array = vm.newArray('[Ljava/lang/String;', 1);
      array.$data[0] = 'UTC';
      return array;
    },
  },
});

const CALENDAR_FIELDS = {
  ERA: 0, YEAR: 1, MONTH: 2, WEEK_OF_YEAR: 3, WEEK_OF_MONTH: 4, DATE: 5, DAY_OF_MONTH: 5,
  DAY_OF_YEAR: 6, DAY_OF_WEEK: 7, DAY_OF_WEEK_IN_MONTH: 8, AM_PM: 9, HOUR: 10,
  HOUR_OF_DAY: 11, MINUTE: 12, SECOND: 13, MILLISECOND: 14, ZONE_OFFSET: 15, DST_OFFSET: 16,
};

function calendarPeer(self) {
  return self?.$peer ?? self ?? {};
}
function calendarDate(self) {
  return new Date(Number(calendarPeer(self).millis) || 0);
}
function calendarSetDate(self, date) {
  const peer = calendarPeer(self);
  peer.millis = Number(date.getTime()) || 0;
}
function makeCalendar(vm, millis) {
  const object = vm.allocateRawObject('Ljava/util/Calendar;');
  object.$peer = {
    vm,
    millis: millis === undefined ? Date.now() : Number(millis) || 0,
    firstDayOfWeek: 1,
    minimalDays: 4,
    lenient: true,
    timeZone: null,
  };
  return object;
}
function calendarDayOfYear(date) {
  const start = new Date(date.getFullYear(), 0, 1);
  return Math.floor((date.getTime() - start.getTime()) / 86400000) + 1;
}
function calendarWeekOfYear(self, date) {
  const peer = calendarPeer(self);
  const firstDay = Math.min(7, Math.max(1, Number(peer.firstDayOfWeek) || 1));
  const minimal = Math.max(1, Number(peer.minimalDays) || 1);
  const day = date.getDay() + 1;
  const diff = (day - firstDay + 7) % 7;
  const dayOfYear = calendarDayOfYear(date);
  const week = Math.floor((dayOfYear - 1 - diff) / 7) + 1;
  if (week === 0) {
    const previous = new Date(date.getFullYear() - 1, 11, 31);
    return calendarWeekOfYear(self, previous);
  }
  if (week > 52) {
    const nextYearStart = new Date(date.getFullYear() + 1, 0, 1);
    const nextDiff = ((nextYearStart.getDay() + 1) - firstDay + 7) % 7;
    if (calendarDayOfYear(nextYearStart) - nextDiff >= (minimal - 1)) return 1;
  }
  return week;
}

JAVA_CORE_CLASSES['Ljava/util/Calendar;'] = nativeDef('Ljava/util/Calendar;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.millis = Date.now();
    this.firstDayOfWeek = 1;
    this.minimalDays = 4;
    this.lenient = true;
    this.timeZone = null;
  }, { vm: null, millis: 0, firstDayOfWeek: 1, minimalDays: 4, lenient: true, timeZone: null }),
  methods: {
    'getTimeInMillis()J': (self) => BigInt(Math.trunc(Number(calendarPeer(self).millis) || 0)),
    'setTimeInMillis(J)V': (self, [millis]) => {
      calendarPeer(self).millis = Number(toLong(millis)) || 0;
    },
    'getTime()Ljava/util/Date;': (self, _args, vm) =>
      vm.instantiate('Ljava/util/Date;', [BigInt(Math.trunc(Number(calendarPeer(self).millis) || 0))]),
    'setTime(Ljava/util/Date;)V': (self, [date]) => {
      const peer = date?.$peer ?? date;
      calendarPeer(self).millis = Number(peer?.time ?? peer?.millis ?? 0) || 0;
    },
    'get(I)I': (self, [field]) => {
      const key = toInt(field);
      const date = calendarDate(self);
      switch (key) {
        case CALENDAR_FIELDS.ERA: return date.getFullYear() > 0 ? 1 : 0;
        case CALENDAR_FIELDS.YEAR: return date.getFullYear();
        case CALENDAR_FIELDS.MONTH: return date.getMonth();
        case CALENDAR_FIELDS.WEEK_OF_YEAR: return calendarWeekOfYear(self, date);
        case CALENDAR_FIELDS.WEEK_OF_MONTH: return Math.floor((date.getDate() - 1 + new Date(date.getFullYear(), date.getMonth(), 1).getDay()) / 7) + 1;
        case CALENDAR_FIELDS.DATE: return date.getDate();
        case CALENDAR_FIELDS.DAY_OF_YEAR: return calendarDayOfYear(date);
        case CALENDAR_FIELDS.DAY_OF_WEEK: return date.getDay() + 1;
        case CALENDAR_FIELDS.DAY_OF_WEEK_IN_MONTH: return Math.floor((date.getDate() - 1) / 7) + 1;
        case CALENDAR_FIELDS.AM_PM: return date.getHours() < 12 ? 0 : 1;
        case CALENDAR_FIELDS.HOUR: return date.getHours() % 12;
        case CALENDAR_FIELDS.HOUR_OF_DAY: return date.getHours();
        case CALENDAR_FIELDS.MINUTE: return date.getMinutes();
        case CALENDAR_FIELDS.SECOND: return date.getSeconds();
        case CALENDAR_FIELDS.MILLISECOND: return date.getMilliseconds();
        case CALENDAR_FIELDS.ZONE_OFFSET: return -date.getTimezoneOffset() * 60000;
        case CALENDAR_FIELDS.DST_OFFSET: return 0;
        default: return 0;
      }
    },
    'set(II)V': (self, [field, value]) => {
      const key = toInt(field);
      const date = calendarDate(self);
      const number = toInt(value);
      switch (key) {
        case CALENDAR_FIELDS.YEAR: date.setFullYear(number); break;
        case CALENDAR_FIELDS.MONTH: date.setMonth(number); break;
        case CALENDAR_FIELDS.DATE: date.setDate(number); break;
        case CALENDAR_FIELDS.HOUR_OF_DAY: date.setHours(number); break;
        case CALENDAR_FIELDS.HOUR: date.setHours((date.getHours() >= 12 ? 12 : 0) + number); break;
        case CALENDAR_FIELDS.AM_PM: {
          const hour = date.getHours() % 12;
          date.setHours(number === 1 ? hour + 12 : hour);
          break;
        }
        case CALENDAR_FIELDS.MINUTE: date.setMinutes(number); break;
        case CALENDAR_FIELDS.SECOND: date.setSeconds(number); break;
        case CALENDAR_FIELDS.MILLISECOND: date.setMilliseconds(number); break;
        case CALENDAR_FIELDS.DAY_OF_WEEK: {
          const current = date.getDay() + 1;
          date.setDate(date.getDate() + ((number - current + 7) % 7));
          break;
        }
        case CALENDAR_FIELDS.DAY_OF_YEAR: {
          const first = new Date(date.getFullYear(), 0, 1);
          const time = first.getTime() + (number - 1) * 86400000;
          date.setTime(time);
          break;
        }
        case CALENDAR_FIELDS.ZONE_OFFSET:
        case CALENDAR_FIELDS.DST_OFFSET:
          return;
        default: return;
      }
      calendarSetDate(self, date);
    },
    'set(III)V': (self, [year, month, day]) => {
      const date = calendarDate(self);
      date.setFullYear(toInt(year), toInt(month), toInt(day));
      calendarSetDate(self, date);
    },
    'set(IIIII)V': (self, [year, month, day, hour, minute]) => {
      const date = calendarDate(self);
      date.setFullYear(toInt(year), toInt(month), toInt(day));
      date.setHours(toInt(hour), toInt(minute), 0, 0);
      calendarSetDate(self, date);
    },
    'set(IIIIII)V': (self, [year, month, day, hour, minute, second]) => {
      const date = calendarDate(self);
      date.setFullYear(toInt(year), toInt(month), toInt(day));
      date.setHours(toInt(hour), toInt(minute), toInt(second), 0);
      calendarSetDate(self, date);
    },
    'add(II)V': (self, [field, amount]) => {
      const key = toInt(field);
      const date = calendarDate(self);
      const delta = toInt(amount);
      switch (key) {
        case CALENDAR_FIELDS.YEAR: date.setFullYear(date.getFullYear() + delta); break;
        case CALENDAR_FIELDS.MONTH: date.setMonth(date.getMonth() + delta); break;
        case CALENDAR_FIELDS.DATE:
        case CALENDAR_FIELDS.DAY_OF_MONTH:
        case CALENDAR_FIELDS.DAY_OF_YEAR: date.setDate(date.getDate() + delta); break;
        case CALENDAR_FIELDS.DAY_OF_WEEK: date.setDate(date.getDate() + delta); break;
        case CALENDAR_FIELDS.WEEK_OF_YEAR:
        case CALENDAR_FIELDS.WEEK_OF_MONTH: date.setDate(date.getDate() + delta * 7); break;
        case CALENDAR_FIELDS.HOUR:
        case CALENDAR_FIELDS.HOUR_OF_DAY: date.setHours(date.getHours() + delta); break;
        case CALENDAR_FIELDS.MINUTE: date.setMinutes(date.getMinutes() + delta); break;
        case CALENDAR_FIELDS.SECOND: date.setSeconds(date.getSeconds() + delta); break;
        case CALENDAR_FIELDS.MILLISECOND: date.setMilliseconds(date.getMilliseconds() + delta); break;
        case CALENDAR_FIELDS.AM_PM: date.setHours(date.getHours() + delta * 12); break;
        default: return;
      }
      calendarSetDate(self, date);
    },
    'roll(II)V': (self, [field, amount]) => {
      const peer = calendarPeer(self);
      const key = toInt(field);
      const max = defOfCalendarMethods.get('getActualMaximum(I)I')(self, [key], peer.vm);
      const current = defOfCalendarMethods.get('get(I)I')(self, [key]);
      let next = current + toInt(amount);
      if (next > max) next = ((next - 1) % max) + 1;
      defOfCalendarMethods.get('set(II)V')(self, [key, next]);
    },
    'clear()V': (self) => {
      const peer = calendarPeer(self);
      peer.millis = 0;
    },
    'clear(I)V': (self, [field]) => {
      defOfCalendarMethods.get('set(II)V')(self, [toInt(field), 0]);
    },
    'getTimeZone()Ljava/util/TimeZone;': (self, _args, vm) => {
      const peer = calendarPeer(self);
      if (!peer.timeZone) peer.timeZone = vm.instantiate('Ljava/util/TimeZone;', []);
      return peer.timeZone;
    },
    'setTimeZone(Ljava/util/TimeZone;)V': (self, [zone]) => {
      calendarPeer(self).timeZone = zone ?? null;
    },
    'getFirstDayOfWeek()I': (self) => Math.min(7, Math.max(1, Number(calendarPeer(self).firstDayOfWeek) || 1)),
    'setFirstDayOfWeek(I)V': (self, [day]) => {
      calendarPeer(self).firstDayOfWeek = Math.min(7, Math.max(1, toInt(day)));
    },
    'getMinimalDaysInFirstWeek()I': (self) => Math.max(1, Number(calendarPeer(self).minimalDays) || 1),
    'setMinimalDaysInFirstWeek(I)V': (self, [days]) => {
      calendarPeer(self).minimalDays = Math.max(1, toInt(days));
    },
    'getActualMaximum(I)I': (self, [field]) => {
      const key = toInt(field);
      const date = calendarDate(self);
      if (key === CALENDAR_FIELDS.DATE) return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
      if (key === CALENDAR_FIELDS.MONTH) return 11;
      if (key === CALENDAR_FIELDS.DAY_OF_YEAR) {
        return (date.getFullYear() % 4 === 0 && (date.getFullYear() % 100 !== 0 || date.getFullYear() % 400 === 0)) ? 366 : 365;
      }
      if (key === CALENDAR_FIELDS.WEEK_OF_YEAR) return 53;
      if (key === CALENDAR_FIELDS.WEEK_OF_MONTH) return 6;
      if (key === CALENDAR_FIELDS.DAY_OF_WEEK) return 7;
      if (key === CALENDAR_FIELDS.DAY_OF_WEEK_IN_MONTH) return 5;
      if (key === CALENDAR_FIELDS.HOUR || key === CALENDAR_FIELDS.HOUR_OF_DAY) return 23;
      if (key === CALENDAR_FIELDS.MINUTE || key === CALENDAR_FIELDS.SECOND) return 59;
      if (key === CALENDAR_FIELDS.MILLISECOND) return 999;
      if (key === CALENDAR_FIELDS.AM_PM) return 1;
      return 0;
    },
    'getActualMinimum(I)I': (self, [field]) => {
      const key = toInt(field);
      if (key === CALENDAR_FIELDS.MONTH || key === CALENDAR_FIELDS.HOUR || key === CALENDAR_FIELDS.MINUTE
        || key === CALENDAR_FIELDS.SECOND || key === CALENDAR_FIELDS.MILLISECOND || key === CALENDAR_FIELDS.AM_PM
        || key === CALENDAR_FIELDS.ERA || key === CALENDAR_FIELDS.DAY_OF_WEEK) return 0;
      return 1;
    },
    'isLenient()Z': (self) => (calendarPeer(self).lenient === false ? 0 : 1),
    'setLenient(Z)V': (self, [value]) => { calendarPeer(self).lenient = !!value; },
    'before(Ljava/lang/Object;)Z': (self, [other]) =>
      (Number(calendarPeer(self).millis) || 0) < (Number(calendarPeer(other).millis) || 0) ? 1 : 0,
    'after(Ljava/lang/Object;)Z': (self, [other]) =>
      (Number(calendarPeer(self).millis) || 0) > (Number(calendarPeer(other).millis) || 0) ? 1 : 0,
    'compareTo(Ljava/util/Calendar;)I': (self, [other]) => {
      const left = Number(calendarPeer(self).millis) || 0;
      const right = Number(calendarPeer(other).millis) || 0;
      return left === right ? 0 : (left < right ? -1 : 1);
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const peer = other?.$peer ?? other;
      return peer && (Number(peer.millis) || 0) === (Number(calendarPeer(self).millis) || 0) ? 1 : 0;
    },
    'hashCode()I': (self) => Number(calendarPeer(self).millis) | 0,
    'toString()Ljava/lang/String;': (self) => calendarDate(self).toString(),
    'clone()Ljava/lang/Object;': (self, _args, vm) => {
      const copy = makeCalendar(vm, calendarPeer(self).millis);
      const peer = calendarPeer(self);
      copy.$peer.firstDayOfWeek = peer.firstDayOfWeek;
      copy.$peer.minimalDays = peer.minimalDays;
      copy.$peer.lenient = peer.lenient;
      copy.$peer.timeZone = peer.timeZone;
      return copy;
    },
  },
  staticMethods: {
    'getInstance()Ljava/util/Calendar;': (_self, _args, vm) => makeCalendar(vm),
    'getInstance(Ljava/util/TimeZone;)Ljava/util/Calendar;': (_self, [zone], vm) => {
      const calendar = makeCalendar(vm);
      calendar.$peer.timeZone = zone ?? null;
      return calendar;
    },
    'getInstance(Ljava/util/Locale;)Ljava/util/Calendar;': (_self, _args, vm) => makeCalendar(vm),
    'getInstance(Ljava/util/TimeZone;Ljava/util/Locale;)Ljava/util/Calendar;': (_self, [zone], vm) => {
      const calendar = makeCalendar(vm);
      calendar.$peer.timeZone = zone ?? null;
      return calendar;
    },
  },
  staticFields: new Map(Object.entries(CALENDAR_FIELDS).map(([name, value]) => [`${name}:I`, value])
    .concat([['SUNDAY:I', 1], ['MONDAY:I', 2], ['TUESDAY:I', 3], ['WEDNESDAY:I', 4], ['THURSDAY:I', 5], ['FRIDAY:I', 6], ['SATURDAY:I', 7]])
    .concat(['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER']
      .map((name, index) => [`${name}:I`, index]))
    .concat([['AM:I', 0], ['PM:I', 1]])),
});

const defOfCalendarMethods = JAVA_CORE_CLASSES['Ljava/util/Calendar;'].methods;

JAVA_CORE_CLASSES['Ljava/util/GregorianCalendar;'] = nativeDef('Ljava/util/GregorianCalendar;', {
  super: 'Ljava/util/Calendar;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.millis = Date.now();
    this.firstDayOfWeek = 1;
    this.minimalDays = 4;
    this.lenient = true;
    this.timeZone = null;
  }, { vm: null, millis: 0, firstDayOfWeek: 1, minimalDays: 4, lenient: true, timeZone: null }),
  methods: {
    '<init>()V': (self) => { self.millis = Date.now(); },
    '<init>(Ljava/util/TimeZone;)V': (self, [zone]) => { self.millis = Date.now(); self.timeZone = zone ?? null; },
    '<init>(Ljava/util/Locale;)V': (self) => { self.millis = Date.now(); },
    '<init>(Ljava/util/TimeZone;Ljava/util/Locale;)V': (self, [zone]) => { self.millis = Date.now(); self.timeZone = zone ?? null; },
    '<init>(III)V': (self, [year, month, day]) => {
      self.millis = new Date(toInt(year), toInt(month), toInt(day)).getTime();
    },
    '<init>(IIIII)V': (self, [year, month, day, hour, minute]) => {
      self.millis = new Date(toInt(year), toInt(month), toInt(day), toInt(hour), toInt(minute)).getTime();
    },
    '<init>(IIIIII)V': (self, [year, month, day, hour, minute, second]) => {
      self.millis = new Date(toInt(year), toInt(month), toInt(day), toInt(hour), toInt(minute), toInt(second)).getTime();
    },
    'isLeapYear(I)Z': (_self, [year]) => {
      const y = toInt(year);
      return (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 1 : 0;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/sql/Timestamp;'] = nativeDef('Ljava/sql/Timestamp;', {  super: 'Ljava/util/Date;',
  ctor: peerClass(function () {
    this.time = 0;
    this.nanos = 0;
  }, { time: 0, nanos: 0 }),
  methods: {
    '<init>(J)V': (self, [time]) => {
      self.time = Number(time) | 0;
      self.nanos = 0;
    },
    'getTime()J': (self) => self.time,
    'setTime(J)V': (self, [time]) => {
      self.time = Number(time) | 0;
    },
    'getNanos()I': (self) => self.nanos | 0,
    'setNanos(I)V': (self, [nanos]) => {
      self.nanos = nanos | 0;
    },
    'toString()Ljava/lang/String;': (self) => new Date(self.time).toISOString().replace('T', ' ').replace('Z', ''),
  },
  staticMethods: {
    'valueOf(Ljava/lang/String;)Ljava/sql/Timestamp;': (self) => self,
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock;'] = nativeDef('Ljava/util/concurrent/locks/ReentrantReadWriteLock;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/concurrent/locks/ReadWriteLock;'],
  ctor: peerClass(function () {
    this.readLockObject = null;
    this.writeLockObject = null;
  }, { readLockObject: null, writeLockObject: null }),
  methods: {
    '<init>()V': () => undefined,
    '<init>(Z)V': () => undefined,
    'readLock()Ljava/util/concurrent/locks/Lock;': (self, _args, vm) => getNamedLock(vm, self, 'read'),
    'writeLock()Ljava/util/concurrent/locks/Lock;': (self, _args, vm) => getNamedLock(vm, self, 'write'),
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/Lock;'] = nativeDef('Ljava/util/concurrent/locks/Lock;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.owner = null;
    this.held = false;
  }, { owner: null, held: false }),
  methods: {
    'lock()V': () => undefined,
    'lockInterruptibly()V': () => undefined,
    'tryLock()Z': () => true,
    'tryLock(JLjava/util/concurrent/TimeUnit;)Z': () => true,
    'unlock()V': () => undefined,
    'newCondition()Ljava/util/concurrent/locks/Condition;': () => null,
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/CopyOnWriteArrayList;'] = nativeDef('Ljava/util/concurrent/CopyOnWriteArrayList;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/List;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.items = [];
  }, { items: [] }),
  methods: listMethods(),
});
JAVA_CORE_CLASSES['Ljava/util/ArrayDeque;'] = nativeDef('Ljava/util/ArrayDeque;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.items = [];
  }, { items: [] }),
  methods: {
    '<init>()V': (self) => {
      self.items = [];
    },
    'add(Ljava/lang/Object;)Z': (self, [value]) => {
      self.items.push(value);
      return true;
    },
    'addFirst(Ljava/lang/Object;)V': (self, [value]) => {
      self.items.unshift(value);
    },
    'addLast(Ljava/lang/Object;)V': (self, [value]) => {
      self.items.push(value);
    },
    'offer(Ljava/lang/Object;)Z': (self, [value]) => {
      self.items.push(value);
      return true;
    },
    'poll()Ljava/lang/Object;': (self) => (self.items.length ? self.items.shift() : null),
    'peek()Ljava/lang/Object;': (self) => (self.items.length ? self.items[0] : null),
    'size()I': (self) => self.items.length,
    'isEmpty()Z': (self) => self.items.length === 0,
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items || []),
  },
});
JAVA_CORE_CLASSES['Ljava/util/HashSet;'] = nativeDef('Ljava/util/HashSet;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Set;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.setItems = [];
  }, { setItems: [] }),
  methods: {
    '<init>()V': (self) => {
      self.setItems = [];
    },
    '<init>(I)V': (self) => {
      self.setItems = [];
    },
    '<init>(IF)V': (self) => {
      self.setItems = [];
    },
    '<init>(IFZ)V': (self) => {
      self.setItems = [];
    },
    // new HashSet(collection)：漏掉这个构造会让集合保持空，
    // 依赖它的组件注册（Firebase Component.Builder）直接看不到任何接口。
    '<init>(Ljava/util/Collection;)V': (self, [source], vm) => {
      self.setItems = [];
      for (const item of collectionItems(source)) {
        if (findSetIndex(self, item, vm) < 0) self.setItems.push(item);
      }
    },
    'add(Ljava/lang/Object;)Z': (self, [value], vm) => {
      if (!self.setItems) self.setItems = [];
      if (findSetIndex(self, value, vm) >= 0) return false;
      self.setItems.push(value);
      return true;
    },
    'remove(Ljava/lang/Object;)Z': (self, [value], vm) => {
      const index = findSetIndex(self, value, vm);
      if (index < 0) return false;
      self.setItems.splice(index, 1);
      return true;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value], vm) => findSetIndex(self, value, vm) >= 0,
    'size()I': (self) => (self.setItems || []).length,
    'isEmpty()Z': (self) => (self.setItems || []).length === 0,
    'clear()V': (self) => {
      self.setItems = [];
    },
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.setItems || []),
  },
});
// 保持插入顺序的 Set。Material 的监听器集合普遍用它，
// 缺了它这些集合会退化成裸对象，iterator() 返回 null，
// 表现为「调用 hasNext 时对象为空」，而报错点离真正的缺失很远。
JAVA_CORE_CLASSES['Ljava/util/LinkedHashSet;'] = nativeDef('Ljava/util/LinkedHashSet;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Set;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.setItems = [];
  }, { setItems: [] }),
  methods: {
    '<init>()V': (self) => {
      self.setItems = [];
    },
    '<init>(I)V': (self) => {
      self.setItems = [];
    },
    '<init>(IF)V': (self) => {
      self.setItems = [];
    },
    '<init>(IFZ)V': (self) => {
      self.setItems = [];
    },
    '<init>(Ljava/util/Collection;)V': (self, [source], vm) => {
      const items = source?.$peer?.setItems || source?.$peer?.items || source?.$data || source?.setItems || source?.items || [];
      self.setItems = [];
      for (const item of items) if (findSetIndex(self, item, vm) < 0) self.setItems.push(item);
    },
    'add(Ljava/lang/Object;)Z': (self, [value], vm) => {
      if (!self.setItems) self.setItems = [];
      if (findSetIndex(self, value, vm) >= 0) return false;
      self.setItems.push(value);
      return true;
    },
    'remove(Ljava/lang/Object;)Z': (self, [value], vm) => {
      const index = findSetIndex(self, value, vm);
      if (index < 0) return false;
      self.setItems.splice(index, 1);
      return true;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value], vm) => findSetIndex(self, value, vm) >= 0,
    'size()I': (self) => (self.setItems || []).length,
    'isEmpty()Z': (self) => (self.setItems || []).length === 0,
    'clear()V': (self) => {
      self.setItems = [];
    },
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.setItems || []),
  },
});
JAVA_CORE_CLASSES['Ljava/util/concurrent/CopyOnWriteArraySet;'] = nativeDef('Ljava/util/concurrent/CopyOnWriteArraySet;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Set;', 'Ljava/util/Collection;'],
  ctor: peerClass(function () {
    this.setItems = [];
  }, { setItems: [] }),
  methods: {
    '<init>()V': (self) => {
      self.setItems = [];
    },
    '<init>(Ljava/util/Collection;)V': (self, [other], vm) => {
      self.setItems = [];
      for (const item of collectionItems(other)) if (findSetIndex(self, item, vm) < 0) self.setItems.push(item);
    },
    'add(Ljava/lang/Object;)Z': (self, [value], vm) => {
      if (findSetIndex(self, value, vm) >= 0) return false;
      self.setItems = [...self.setItems, value];
      return true;
    },
    'addIfAbsent(Ljava/lang/Object;)Z': (self, [value], vm) => {
      if (findSetIndex(self, value, vm) >= 0) return false;
      self.setItems = [...self.setItems, value];
      return true;
    },
    'remove(Ljava/lang/Object;)Z': (self, [value], vm) => {
      const index = findSetIndex(self, value, vm);
      if (index < 0) return false;
      self.setItems = self.setItems.filter((_item, i) => i !== index);
      return true;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value], vm) => findSetIndex(self, value, vm) >= 0,
    'size()I': (self) => self.setItems.length,
    'isEmpty()Z': (self) => self.setItems.length === 0,
    'clear()V': (self) => {
      self.setItems = [];
    },
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.setItems || []),
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => {
      const array = vm.newArray('[Ljava/lang/Object;', self.setItems.length);
      for (let i = 0; i < self.setItems.length; i++) array.$data[i] = self.setItems[i];
      return array;
    },
  },
});
JAVA_CORE_CLASSES['Ljava/util/Map$Entry;'] = nativeDef('Ljava/util/Map$Entry;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getKey()Ljava/lang/Object;': (self) => mapEntryPeer(self)?.key ?? null,
    'getValue()Ljava/lang/Object;': (self) => mapEntryPeer(self)?.value ?? null,
    'setValue(Ljava/lang/Object;)Ljava/lang/Object;': (self, [value]) => {
      const peer = mapEntryPeer(self);
      if (!peer) return null;
      const previous = peer.value ?? null;
      peer.value = value ?? null;
      if (peer.map instanceof Map) peer.map.set(peer.key, peer.value);
      return previous;
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const left = mapEntryPeer(self);
      const right = mapEntryPeer(other);
      if (!left || !right) return self === other ? 1 : 0;
      return Object.is(left.key, right.key) && Object.is(left.value, right.value) ? 1 : 0;
    },
    'hashCode()I': (self) => {
      const peer = mapEntryPeer(self);
      if (!peer) return 0;
      return ((peer.key === null ? 0 : hashCode(peer.key)) ^ (peer.value === null ? 0 : hashCode(peer.value))) | 0;
    },
    'comparingByKey()Ljava/util/Comparator;': (_self, _args, vm) => makeComparator(vm, (a, b) => defaultArrayCompare(mapEntryPeer(a)?.key, mapEntryPeer(b)?.key)),
    'comparingByValue()Ljava/util/Comparator;': (_self, _args, vm) => makeComparator(vm, (a, b) => defaultArrayCompare(mapEntryPeer(a)?.value, mapEntryPeer(b)?.value)),
    'comparingByKey(Ljava/util/Comparator;)Ljava/util/Comparator;': (_self, [comparator], vm) => {
      const compare = comparatorFor(comparator, vm);
      return makeComparator(vm, (a, b) => compare(mapEntryPeer(a)?.key, mapEntryPeer(b)?.key));
    },
    'comparingByValue(Ljava/util/Comparator;)Ljava/util/Comparator;': (_self, [comparator], vm) => {
      const compare = comparatorFor(comparator, vm);
      return makeComparator(vm, (a, b) => compare(mapEntryPeer(a)?.value, mapEntryPeer(b)?.value));
    },
  },
});

function setMapEntryFields(self, key, value) {
  const peer = self?.$peer ?? self;
  if (!peer) return;
  peer.key = key ?? null;
  peer.value = value ?? null;
}

// AOSP 的 AbstractMap.SimpleEntry / SimpleImmutableEntry：dex 里常直接 new 它们。
JAVA_CORE_CLASSES['Ljava/util/AbstractMap$SimpleEntry;'] = nativeDef('Ljava/util/AbstractMap$SimpleEntry;', {
  super: 'Ljava/util/Map$Entry;',
  ctor: peerClass(function () {
    this.key = null;
    this.value = null;
  }, { key: null, value: null }),
  methods: {
    '<init>(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [key, value]) => setMapEntryFields(self, key, value),
  },
});

JAVA_CORE_CLASSES['Ljava/util/AbstractMap$SimpleImmutableEntry;'] = nativeDef('Ljava/util/AbstractMap$SimpleImmutableEntry;', {
  super: 'Ljava/util/Map$Entry;',
  ctor: peerClass(function () {
    this.key = null;
    this.value = null;
  }, { key: null, value: null }),
  methods: {
    '<init>(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [key, value]) => setMapEntryFields(self, key, value),
    'setValue(Ljava/lang/Object;)Ljava/lang/Object;': (self, _args, vm) => {
      vm.throwException('Ljava/lang/UnsupportedOperationException;', 'SimpleImmutableEntry 不支持 setValue');
      return null;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/Map;'] = nativeDef('Ljava/util/Map;', {
  super: null,
  methods: {
    'size()I': (self) => mapPeer(self)?.size ?? 0,
    'isEmpty()Z': (self) => ((mapPeer(self)?.size ?? 0) === 0 ? 1 : 0),
    'containsKey(Ljava/lang/Object;)Z': (self, [key]) => (mapPeer(self)?.has(key) ? 1 : 0),
    'containsValue(Ljava/lang/Object;)Z': (self, [value], vm) => {
      for (const current of mapPeer(self)?.values() ?? []) if (valuesEqual(current, value, vm)) return 1;
      return 0;
    },
    'get(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key]) => mapPeer(self)?.get(key) ?? null,
    'getOrDefault(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, fallback]) => {
      const map = mapPeer(self);
      return map?.has(key) ? map.get(key) : (fallback ?? null);
    },
    'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value]) => {
      const map = mapPeer(self);
      if (!map) return null;
      const previous = map.has(key) ? map.get(key) : null;
      map.set(key, value ?? null);
      return previous;
    },
    'putAll(Ljava/util/Map;)V': (self, [source]) => {
      const target = mapPeer(self);
      const other = mapPeer(source);
      if (!target || !other) return undefined;
      for (const [key, value] of other) target.set(key, value);
      return undefined;
    },
    'remove(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key]) => {
      const map = mapPeer(self);
      if (!map) return null;
      const previous = map.has(key) ? map.get(key) : null;
      map.delete(key);
      return previous;
    },
    'remove(Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [key, value], vm) => {
      const map = mapPeer(self);
      if (!map?.has(key) || !valuesEqual(map.get(key), value, vm)) return 0;
      map.delete(key);
      return 1;
    },
    'clear()V': (self) => {
      mapPeer(self)?.clear();
      return undefined;
    },
    'keySet()Ljava/util/Set;': (self, _args, vm) => makeSet(vm, [...(mapPeer(self)?.keys() ?? [])]),
    'values()Ljava/util/Collection;': (self, _args, vm) => makeList(vm, [...(mapPeer(self)?.values() ?? [])]),
    'entrySet()Ljava/util/Set;': (self, _args, vm) => {
      const map = mapPeer(self);
      if (!map) return makeSet(vm, []);
      const entries = [];
      for (const [key, value] of map) {
        const entry = vm.allocateRawObject('Ljava/util/Map$Entry;');
        entry.$peer = { key, value, map };
        entries.push(entry);
      }
      return makeSet(vm, entries);
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const left = mapPeer(self);
      const right = mapPeer(other);
      if (!left || !right) return self === other ? 1 : 0;
      if (left.size !== right.size) return 0;
      for (const [key, value] of left) {
        if (!right.has(key) || !Object.is(right.get(key), value)) return 0;
      }
      return 1;
    },
    'hashCode()I': (self) => {
      let result = 0;
      for (const [key, value] of mapPeer(self) ?? []) {
        result = (result + ((key === null ? 0 : hashCode(key)) ^ (value === null ? 0 : hashCode(value)))) | 0;
      }
      return result;
    },
    'forEach(Ljava/util/function/BiConsumer;)V': (self, [consumer], vm) => {
      for (const [key, value] of mapPeer(self) ?? []) {
        vm.invokeInterface(consumer, 'accept', '(Ljava/lang/Object;Ljava/lang/Object;)V', [key, value]);
      }
      return undefined;
    },
    'replaceAll(Ljava/util/function/BiFunction;)V': (self, [fn], vm) => {
      const map = mapPeer(self);
      if (!map) return undefined;
      for (const [key, value] of [...map]) {
        map.set(key, vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, value]));
      }
      return undefined;
    },
    'putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value]) => {
      const map = mapPeer(self);
      if (!map) return null;
      if (map.has(key) && map.get(key) !== null) return map.get(key);
      const previous = map.has(key) ? map.get(key) : null;
      map.set(key, value ?? null);
      return previous;
    },
    'replace(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value]) => {
      const map = mapPeer(self);
      if (!map?.has(key)) return null;
      const previous = map.get(key);
      map.set(key, value ?? null);
      return previous;
    },
    'replace(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [key, oldValue, newValue], vm) => {
      const map = mapPeer(self);
      if (!map?.has(key) || !valuesEqual(map.get(key), oldValue, vm)) return 0;
      map.set(key, newValue ?? null);
      return 1;
    },
    'computeIfAbsent(Ljava/lang/Object;Ljava/util/function/Function;)Ljava/lang/Object;': (self, [key, fn], vm) => {
      const map = mapPeer(self);
      if (!map) return null;
      const current = map.get(key);
      if (current !== null && current !== undefined) return current;
      const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', [key]);
      if (computed !== null && computed !== undefined) map.set(key, computed);
      return computed ?? null;
    },
    'computeIfPresent(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, fn], vm) => {
      const map = mapPeer(self);
      if (!map?.has(key) || map.get(key) === null) return null;
      const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, map.get(key)]);
      if (computed === null || computed === undefined) map.delete(key);
      else map.set(key, computed);
      return computed ?? null;
    },
    'compute(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, fn], vm) => {
      const map = mapPeer(self);
      if (!map) return null;
      const current = map.has(key) ? map.get(key) : null;
      const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, current]);
      if (computed === null || computed === undefined) map.delete(key);
      else map.set(key, computed);
      return computed ?? null;
    },
    'merge(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, value, fn], vm) => {
      const map = mapPeer(self);
      if (!map) return null;
      const current = map.get(key);
      let merged;
      if (current === null || current === undefined) merged = value;
      else if (value === null || value === undefined) merged = current;
      else merged = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [current, value]);
      if (merged === null || merged === undefined) map.delete(key);
      else map.set(key, merged);
      return merged ?? null;
    },
  },
  staticMethods: {
    'of()Ljava/util/Map;': (_self, _args, vm) => makeMap(vm),
    'of(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': (_self, [key, value], vm) => {
      const map = makeMap(vm);
      map.$peer.map.set(key, value);
      return map;
    },
    'of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': (_self, [k1, v1, k2, v2], vm) => {
      const map = makeMap(vm);
      map.$peer.map.set(k1, v1);
      map.$peer.map.set(k2, v2);
      return map;
    },
    'of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': (_self, [k1, v1, k2, v2, k3, v3], vm) => {
      const map = makeMap(vm);
      map.$peer.map.set(k1, v1);
      map.$peer.map.set(k2, v2);
      map.$peer.map.set(k3, v3);
      return map;
    },
    'of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': (
      _self, [k1, v1, k2, v2, k3, v3, k4, v4], vm,
    ) => {
      const map = makeMap(vm);
      map.$peer.map.set(k1, v1);
      map.$peer.map.set(k2, v2);
      map.$peer.map.set(k3, v3);
      map.$peer.map.set(k4, v4);
      return map;
    },
    'ofEntries([Ljava/util/Map$Entry;)Ljava/util/Map;': (_self, [entries], vm) => {
      const map = makeMap(vm);
      for (const entry of arrayValues(entries)) {
        const peer = mapEntryPeer(entry);
        if (peer) map.$peer.map.set(peer.key, peer.value);
      }
      return map;
    },
    'entry(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map$Entry;': (_self, [key, value], vm) => {
      const entry = vm.allocateRawObject('Ljava/util/Map$Entry;');
      entry.$peer = { key, value };
      return entry;
    },
    'copyOf(Ljava/util/Map;)Ljava/util/Map;': (_self, [source], vm) => {
      const map = makeMap(vm);
      const other = mapPeer(source);
      if (other) for (const [key, value] of other) map.$peer.map.set(key, value);
      return map;
    },
  },
});

function mapPeer(self) {
  if (!self) return null;
  if (self.map instanceof Map) return self.map;
  if (self.$peer?.map instanceof Map) return self.$peer.map;
  return null;
}

function mapEntryPeer(self) {
  if (!self) return null;
  if (typeof self === 'object' && 'key' in self && 'value' in self && !self.$peer) return self;
  return self.$peer ?? null;
}

/** 从 XmlPullParser（或它携带的 resId）构造 ColorStateList。 */
function colorStateListFromXml(vm, resources, parser) {
  const source = parser?.$peer ?? parser;
  const resId = source?.resId ?? source?.resourceId ?? null;
  const info = resId ? resources?.getColorStateList?.(resId >>> 0) : null;
  const resolved = info || { states: [[]], colors: [0], color: 0 };
  const object = vm.allocateRawObject('Landroid/content/res/ColorStateList;');
  const peer = vm.registry.getPeer(object, 'Landroid/content/res/ColorStateList;');
  peer.states = resolved.states || [[]];
  peer.colors = resolved.colors || [resolved.color ?? 0];
  if (resolved.color !== undefined) object.color = resolved.color;
  return object;
}

/** 把 ColorStateList 的 states/colors 复制到新的 Java 对象。 */
function cloneColorStateList(vm, self) {
  const object = vm.allocateRawObject('Landroid/content/res/ColorStateList;');
  const peer = vm.registry.getPeer(object, 'Landroid/content/res/ColorStateList;');
  if (peer) {
    peer.states = self.states || [];
    peer.colors = [...(self.colors || [])];
  }
  return object;
}

/** 按 CIE L* 调整颜色亮度，保持色相与透明度。 */
function colorWithLStar(argb, lstar) {
  const color = argb >>> 0;
  const alpha = (color >>> 24) & 0xff;
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const encode = (value) => {
    const c = Math.max(0, Math.min(1, value));
    const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(v * 255);
  };
  const red = channel((color >>> 16) & 0xff);
  const green = channel((color >>> 8) & 0xff);
  const blue = channel(color & 0xff);
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  const target = lstar > 8 ? Math.pow((lstar + 16) / 116, 3) : lstar / 903.3;
  const scale = luminance > 0 ? target / luminance : 0;
  return ((alpha << 24) | (encode(red * scale) << 16) | (encode(green * scale) << 8) | encode(blue * scale)) >>> 0;
}

JAVA_CORE_CLASSES['Landroid/content/res/ColorStateList;'] = nativeDef('Landroid/content/res/ColorStateList;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.states = [];
    this.colors = [];
  }, { states: [], colors: [] }),
  methods: {
    '<init>([[I[I)V': (self, [states, colors]) => {
      self.states = states?.$data || states || [];
      self.colors = colors?.$data || colors || [];
    },
    'getDefaultColor()I': (self) => {
      const states = self.states || [];
      const colors = self.colors || [];
      for (let i = 0; i < states.length; i++) {
        const spec = states[i]?.$data || states[i] || [];
        if (!spec.length && colors[i] !== undefined) return colors[i] | 0;
      }
      return Array.isArray(colors) && colors.length ? colors[0] | 0 : 0;
    },
    'getColorForState([II)I': (self, [stateSet, fallback]) => {
      const states = self.states || [];
      const colors = self.colors || [];
      for (let i = 0; i < states.length; i++) {
        if (!matchesStateSpec(states[i], stateSet)) continue;
        if (colors[i] !== undefined) return colors[i] | 0;
      }
      return fallback | 0;
    },
    'isStateful()Z': (self) => (self.states || []).some((s) => (s?.$data || s || []).length > 0),
    'withAlpha(I)Landroid/content/res/ColorStateList;': (self, [alpha], vm) => {
      const colors = (self.colors || []).map((color) => (((toInt(color) >>> 24) * (toInt(alpha) & 0xff) / 255) << 24 | (color & 0xffffff)) >>> 0);
      const wrapper = vm?.wrapPrimitiveArray ? vm.wrapPrimitiveArray(self.states || [], '[[I') : { $data: self.states };
      const colorArray = vm?.wrapPrimitiveArray ? vm.wrapPrimitiveArray(colors, '[I') : { $data: colors };
      void wrapper;
      const object = vm.allocateRawObject('Landroid/content/res/ColorStateList;');
      const peer = vm.registry.getPeer(object, 'Landroid/content/res/ColorStateList;');
      if (peer) {
        peer.states = self.states;
        peer.colors = colors;
      }
      return object;
    },
    'withLStar(F)Landroid/content/res/ColorStateList;': (self, [lstar], vm) => {
      const value = Number(lstar) || 0;
      const object = cloneColorStateList(vm, self);
      const peer = object.$peer || {};
      peer.colors = (self.colors || []).map((color) => colorWithLStar(toInt(color), value));
      peer.lStar = value;
      return object;
    },
    'canApplyTheme()Z': (self) => (self.theme ? 1 : 0),
    'obtainForTheme(Landroid/content/res/Resources$Theme;)Landroid/content/res/ColorStateList;': (self, [_theme], vm) => cloneColorStateList(vm, self),
    'getChangingConfigurations()I': () => 0,
    'hasFocusStateSpecified()Z': (self) => {
      const focus = 0x01010020;
      return (self.states || []).some((spec) => {
        const values = spec?.$data || spec || [];
        return Array.from(values).includes(focus);
      }) ? 1 : 0;
    },
    'isOpaque()Z': (self) => {
      const colors = self.colors || [];
      return colors.length > 0 && (((toInt(colors[0]) >>> 24) & 0xff) === 0xff) ? 1 : 0;
    },
    'getStates()[[I': (self, _args, vm) => {
      const states = self.states || [];
      const out = vm.newArray('[[I', states.length, null);
      for (let i = 0; i < states.length; i++) {
        const values = Array.from(states[i]?.$data || states[i] || [], (value) => toInt(value));
        out.$data[i] = vm.newArray('[I', values.length, values);
      }
      return out;
    },
    'getColors()[I': (self, _args, vm) => {
      const colors = Array.from(self.colors || [], (value) => toInt(value) >>> 0);
      return vm.newArray('[I', colors.length, colors);
    },
    'hasState(I)Z': (self, [state]) => {
      const wanted = toInt(state);
      return (self.states || []).some((spec) => Array.from(spec?.$data || spec || []).includes(wanted)) ? 1 : 0;
    },
    'getConstantState()Landroid/content/res/ConstantState;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/content/res/ColorStateList$ConstantState;');
      object.$peer = {
        vm,
        getChangingConfigurations: () => 0,
        canApplyTheme: () => false,
        newInstance: () => cloneColorStateList(vm, self),
      };
      return object;
    },
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': () => undefined,
  },
  staticMethods: {
    'createFromXml(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;)Landroid/content/res/ColorStateList;': (_self, [resources, parser], vm) =>
      colorStateListFromXml(vm, resources, parser),
    'createFromXml(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;Landroid/content/res/Resources$Theme;)Landroid/content/res/ColorStateList;': (_self, [resources, parser], vm) =>
      colorStateListFromXml(vm, resources, parser),
    'valueOf(I)Landroid/content/res/ColorStateList;': (self, [color], vm) => {
      const value = toInt(color) >>> 0;
      const existing = vm?._colorStateListCache?.get?.(value);
      if (existing) return existing;
      const object = vm.allocateRawObject('Landroid/content/res/ColorStateList;');
      const peer = vm.registry.getPeer(object, 'Landroid/content/res/ColorStateList;');
      if (peer) {
        peer.states = [[]];
        peer.colors = [value];
      }
      object.color = value;
      if (!vm._colorStateListCache) vm._colorStateListCache = new Map();
      vm._colorStateListCache.set(value, object);
      return object;
    },
  },
});

JAVA_CORE_CLASSES['Landroid/util/SparseArray;'] = nativeDef('Landroid/util/SparseArray;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.entries = new Map();
  }, { entries: new Map() }),
  methods: {
    'put(ILjava/lang/Object;)V': (self, [key, value]) => {
      self.entries.set(key | 0, value);
    },
    'get(I)Ljava/lang/Object;': (self, [key]) => {
      const v = self.entries.get(key | 0);
      return v === undefined ? null : v;
    },
    'get(ILjava/lang/Object;)Ljava/lang/Object;': (self, [key, fallback]) => {
      const v = self.entries.get(key | 0);
      return v === undefined ? fallback : v;
    },
    'delete(I)V': (self, [key]) => {
      self.entries.delete(key | 0);
    },
    'remove(I)V': (self, [key]) => {
      self.entries.delete(key | 0);
    },
    'removeAt(I)V': (self, [index]) => {
      const keys = Array.from(self.entries.keys());
      if (index >= 0 && index < keys.length) self.entries.delete(keys[index | 0]);
    },
    'size()I': (self) => self.entries.size,
    'clear()V': (self) => {
      self.entries.clear();
    },
    'keyAt(I)I': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return 0;
      return keys[index | 0];
    },
    'valueAt(I)Ljava/lang/Object;': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return null;
      const v = self.entries.get(keys[index | 0]);
      return v === undefined ? null : v;
    },
    'indexOfKey(I)I': (self, [key]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      return keys.indexOf(key | 0);
    },
    'indexOfValue(Ljava/lang/Object;)I': (self, [value]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      for (let i = 0; i < keys.length; i++) {
        if (self.entries.get(keys[i]) === value) return i;
      }
      return -1;
    },
    'containsKey(I)Z': (self, [key]) => self.entries.has(key | 0),
    'removeReturnOld(I)Ljava/lang/Object;': (self, [key]) => {
      const index = key | 0;
      if (!self.entries.has(index)) return null;
      const previous = self.entries.get(index);
      self.entries.delete(index);
      return previous === undefined ? null : previous;
    },
    'indexOfValueByValue(Ljava/lang/Object;)I': (self, [value]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      for (let i = 0; i < keys.length; i++) {
        if (self.entries.get(keys[i]) === value) return i;
      }
      return -1;
    },
    'clone()Landroid/util/SparseArray;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/util/SparseArray;');
      object.$peer = { entries: new Map(self.entries) };
      return object;
    },
    'toString()Ljava/lang/String;': (self) => {
      const parts = [];
      for (const [k, v] of self.entries) parts.push(k + '=' + String(v));
      return '{' + parts.join(', ') + '}';
    },
  },
});

JAVA_CORE_CLASSES['Landroid/util/SparseIntArray;'] = nativeDef('Landroid/util/SparseIntArray;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.entries = new Map();
  }, { entries: new Map() }),
  methods: {
    'put(II)V': (self, [key, value]) => {
      self.entries.set(key | 0, value | 0);
    },
    'get(I)I': (self, [key]) => {
      const v = self.entries.get(key | 0);
      return v === undefined ? 0 : v;
    },
    'get(II)I': (self, [key, fallback]) => {
      const v = self.entries.get(key | 0);
      return v === undefined ? (fallback | 0) : v;
    },
    'delete(I)V': (self, [key]) => {
      self.entries.delete(key | 0);
    },
    'removeAt(I)V': (self, [index]) => {
      const keys = Array.from(self.entries.keys());
      if (index >= 0 && index < keys.length) self.entries.delete(keys[index | 0]);
    },
    'size()I': (self) => self.entries.size,
    'clear()V': (self) => {
      self.entries.clear();
    },
    'keyAt(I)I': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return 0;
      return keys[index | 0];
    },
    'valueAt(I)I': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return 0;
      const v = self.entries.get(keys[index | 0]);
      return v === undefined ? 0 : v;
    },
    'indexOfKey(I)I': (self, [key]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      return keys.indexOf(key | 0);
    },
    'containsKey(I)Z': (self, [key]) => self.entries.has(key | 0),
    '<init>(I)V': (self) => {
      if (!(self.entries instanceof Map)) self.entries = new Map();
    },
    'clone()Landroid/util/SparseIntArray;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/util/SparseIntArray;');
      object.$peer = { entries: new Map(self.entries) };
      return object;
    },
    'setValueAt(II)V': (self, [index, value]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      const position = index | 0;
      if (position < 0 || position >= keys.length) return;
      self.entries.set(keys[position], value | 0);
    },
    'indexOfValue(I)I': (self, [value]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      const target = value | 0;
      for (let index = 0; index < keys.length; index++) {
        if ((self.entries.get(keys[index]) | 0) === target) return index;
      }
      return -1;
    },
    'append(II)V': (self, [key, value]) => {
      self.entries.set(key | 0, value | 0);
    },
    'copyKeys()[I': (self, _args, vm) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      return vm.newArray('[I', keys.length, keys);
    },
  },
});

/** LongSparseArray 的升序键列表（插入顺序与 AOSP 的排序语义对齐）。 */
function longSparseKeys(self) {
  return Array.from(self.entries.keys()).sort((a, b) => a - b);
}

/** 按对象相等性查找：优先走 Java equals，退化时用严格相等。 */
function longSparseValueEquals(vm, candidate, value) {
  if (candidate === value) return true;
  if (!candidate || !value) return false;
  try {
    return !!vm.invokeByName('equals', '(Ljava/lang/Object;)Z', candidate, [value]);
  } catch (_) {
    return false;
  }
}

JAVA_CORE_CLASSES['Landroid/util/LongSparseArray;'] = nativeDef('Landroid/util/LongSparseArray;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.entries = new Map();
    this.initialCapacity = 0;
  }, { entries: new Map() }),
  methods: {
    '<init>(I)V': (self, [capacity]) => {
      self.initialCapacity = toInt(capacity);
    },
    'clone()Landroid/util/LongSparseArray;': (self, _args, vm) => {
      const copy = vm.allocateRawObject('Landroid/util/LongSparseArray;');
      copy.$peer = {
        entries: new Map(self.entries),
        initialCapacity: self.initialCapacity | 0,
      };
      return copy;
    },
    'put(JLjava/lang/Object;)V': (self, [key, value]) => {
      self.entries.set(Number(key), value);
    },
    'append(JLjava/lang/Object;)V': (self, [key, value]) => {
      self.entries.set(Number(key), value);
    },
    'get(JLjava/lang/Object;)Ljava/lang/Object;': (self, [key, fallback]) => {
      const numeric = Number(key);
      return self.entries.has(numeric) ? self.entries.get(numeric) : (fallback ?? null);
    },
    'removeIf(Lcom/android/internal/util/function/LongObjPredicate;)V': (self, [predicate], vm) => {
      for (const [key, value] of [...self.entries.entries()]) {
        let matched = false;
        if (typeof predicate === 'function') {
          matched = !!predicate(key, value);
        } else {
          try {
            matched = !!vm.invokeInterface(predicate, 'test', '(JLjava/lang/Object;)Z', [BigInt(key), value]);
          } catch (_) {
            matched = false;
          }
        }
        if (matched) self.entries.delete(key);
      }
    },
    'removeAt(I)V': (self, [index]) => {
      const keys = longSparseKeys(self);
      const at = toInt(index);
      if (at >= 0 && at < keys.length) self.entries.delete(keys[at]);
    },
    'setValueAt(ILjava/lang/Object;)V': (self, [index, value]) => {
      const keys = longSparseKeys(self);
      const at = toInt(index);
      if (at >= 0 && at < keys.length) self.entries.set(keys[at], value);
    },
    'indexOfValue(Ljava/lang/Object;)I': (self, [value]) => {
      const keys = longSparseKeys(self);
      for (let index = 0; index < keys.length; index += 1) {
        if (self.entries.get(keys[index]) === value) return index;
      }
      return -1;
    },
    'indexOfValueByValue(Ljava/lang/Object;)I': (self, [value], vm) => {
      const keys = longSparseKeys(self);
      for (let index = 0; index < keys.length; index += 1) {
        if (longSparseValueEquals(vm, self.entries.get(keys[index]), value)) return index;
      }
      return -1;
    },
    'get(J)Ljava/lang/Object;': (self, [key]) => {
      const v = self.entries.get(Number(key));
      return v === undefined ? null : v;
    },
    'delete(J)V': (self, [key]) => {
      self.entries.delete(Number(key));
    },
    'remove(J)V': (self, [key]) => {
      self.entries.delete(Number(key));
    },
    'size()I': (self) => self.entries.size,
    'clear()V': (self) => {
      self.entries.clear();
    },
    'keyAt(I)J': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return BigInt(0);
      return BigInt(keys[index | 0]);
    },
    'valueAt(I)Ljava/lang/Object;': (self, [index]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      if (index < 0 || index >= keys.length) return null;
      const v = self.entries.get(keys[index | 0]);
      return v === undefined ? null : v;
    },
    'indexOfKey(J)I': (self, [key]) => {
      const keys = Array.from(self.entries.keys()).sort((a, b) => a - b);
      return keys.indexOf(Number(key));
    },
    'containsKey(J)Z': (self, [key]) => self.entries.has(Number(key)),
  },
});

function makeIterator(vm, source) {
  const object = vm.allocateRawObject('Ljava/util/Iterator;');
  object.$peer = { cursor: 0, snapshot: [...source] };
  return object;
}

function makeComparator(vm, compare) {
  const object = vm.allocateRawObject('Ljava/util/Comparator;');
  object.$peer = { compare };
  return object;
}

function makeEnumeration(vm, items) {
  const object = vm.allocateRawObject('Ljava/util/Enumeration;');
  object.$peer = { cursor: 0, items: [...items] };
  return object;
}

function makeList(vm, items) {
  const object = vm.allocateRawObject('Ljava/util/ArrayList;');
  object.$peer = { items: [...items] };
  return object;
}

// ---- java.util.stream：EvalEx 等库用 Arrays.stream + Collectors 组装词典 ----
function streamItems(self) {
  const peer = self?.$peer ?? self;
  return Array.isArray(peer?.items) ? peer.items : [];
}

function makeStream(vm, items, descriptor = 'Ljava/util/stream/Stream;') {
  const object = vm.allocateRawObject(descriptor);
  object.$peer = { items: [...items] };
  return object;
}

function makeCollector(vm, kind, extra = {}) {
  const object = vm.allocateRawObject('Ljava/util/stream/Collector;');
  object.$peer = { kind, ...extra };
  return object;
}

function collectorPeer(self) {
  return self?.$peer ?? self;
}

const STREAM_METHODS = {
  'map(Ljava/util/function/Function;)Ljava/util/stream/Stream;': (self, [mapper], vm) =>
    makeStream(vm, streamItems(self).map((item) => vm.invokeByName('apply', '(Ljava/lang/Object;)Ljava/lang/Object;', mapper, [item]))),
  'mapToObj(Ljava/util/function/IntFunction;)Ljava/util/stream/Stream;': (self, [mapper], vm) =>
    makeStream(vm, streamItems(self).map((item) => vm.invokeByName('apply', '(I)Ljava/lang/Object;', mapper, [Number(item) | 0]))),
  'mapToInt(Ljava/util/function/ToIntFunction;)Ljava/util/stream/IntStream;': (self, [mapper], vm) =>
    makeStream(vm, streamItems(self).map((item) => Number(vm.invokeByName('applyAsInt', '(Ljava/lang/Object;)I', mapper, [item])) | 0), 'Ljava/util/stream/IntStream;'),
  'flatMap(Ljava/util/function/Function;)Ljava/util/stream/Stream;': (self, [mapper], vm) => {
    const result = [];
    for (const item of streamItems(self)) {
      const nested = vm.invokeByName('apply', '(Ljava/lang/Object;)Ljava/lang/Object;', mapper, [item]);
      result.push(...streamItems(nested));
    }
    return makeStream(vm, result);
  },
  'filter(Ljava/util/function/Predicate;)Ljava/util/stream/Stream;': (self, [predicate], vm) =>
    makeStream(vm, streamItems(self).filter((item) => vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [item]))),
  'distinct()Ljava/util/stream/Stream;': (self) => {
    const seen = new Set();
    const result = [];
    for (const item of streamItems(self)) {
      const key = mapKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
    }
    return makeStream(self?.$vm || self?.vm, result);
  },
  'sorted()Ljava/util/stream/Stream;': (self, _args, vm) =>
    makeStream(vm, [...streamItems(self)].sort((a, b) => defaultArrayCompare(a, b))),
  'sorted(Ljava/util/Comparator;)Ljava/util/stream/Stream;': (self, [comparator], vm) => {
    const compare = comparatorFor(comparator, vm);
    return makeStream(vm, [...streamItems(self)].sort(compare));
  },
  'limit(J)Ljava/util/stream/Stream;': (self, [limit], vm) =>
    makeStream(vm, streamItems(self).slice(0, Math.max(0, Number(limit) | 0))),
  'skip(J)Ljava/util/stream/Stream;': (self, [count], vm) =>
    makeStream(vm, streamItems(self).slice(Math.max(0, Number(count) | 0))),
  'peek(Ljava/util/function/Consumer;)Ljava/util/stream/Stream;': (self, [consumer], vm) => {
    streamItems(self).forEach((item) => vm.invokeByName('accept', '(Ljava/lang/Object;)V', consumer, [item]));
    return self;
  },
  'forEach(Ljava/util/function/Consumer;)V': (self, [consumer], vm) => {
    streamItems(self).forEach((item) => vm.invokeByName('accept', '(Ljava/lang/Object;)V', consumer, [item]));
  },
  'forEachOrdered(Ljava/util/function/Consumer;)V': (self, [consumer], vm) => {
    streamItems(self).forEach((item) => vm.invokeByName('accept', '(Ljava/lang/Object;)V', consumer, [item]));
  },
  'count()J': (self) => streamItems(self).length,
  'anyMatch(Ljava/util/function/Predicate;)Z': (self, [predicate], vm) =>
    streamItems(self).some((item) => vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [item])) ? 1 : 0,
  'allMatch(Ljava/util/function/Predicate;)Z': (self, [predicate], vm) =>
    streamItems(self).every((item) => vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [item])) ? 1 : 0,
  'noneMatch(Ljava/util/function/Predicate;)Z': (self, [predicate], vm) =>
    streamItems(self).some((item) => vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [item])) ? 0 : 1,
  'findFirst()Ljava/util/Optional;': (self, _args, vm) => makeOptional(vm, streamItems(self)[0] ?? null),
  'findAny()Ljava/util/Optional;': (self, _args, vm) => makeOptional(vm, streamItems(self)[0] ?? null),
  'toArray()[Ljava/lang/Object;': (self, _args, vm) => {
    const items = streamItems(self);
    return vm.newArray('[Ljava/lang/Object;', items.length, items.slice());
  },
  'toArray(Ljava/util/function/IntFunction;)[Ljava/lang/Object;': (self, [generator], vm) => {
    const items = streamItems(self);
    const array = vm.invokeByName('apply', '(I)Ljava/lang/Object;', generator, [items.length]);
    if (array && Array.isArray(array.$data)) {
      items.forEach((item, index) => { array.$data[index] = item; });
      return array;
    }
    return vm.newArray('[Ljava/lang/Object;', items.length, items.slice());
  },
  'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, streamItems(self).slice()),
  'collect(Ljava/util/stream/Collector;)Ljava/lang/Object;': (self, [collector], vm) => {
    const items = streamItems(self);
    const peer = collectorPeer(collector);
    switch (peer?.kind) {
      case 'set':
        return makeSet(vm, items);
      case 'join':
        return items.map((item) => String(item ?? '')).join(peer.prefix ?? '');
      case 'join3':
        return (peer.prefix ?? '') + items.map((item) => String(item ?? '')).join(peer.delimiter ?? '') + (peer.suffix ?? '');
      case 'count':
        return items.length;
      default:
        return makeList(vm, items);
    }
  },
};

JAVA_CORE_CLASSES['Ljava/util/stream/Stream;'] = nativeDef('Ljava/util/stream/Stream;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.items = []; }, { items: [] }),
  staticMethods: {
    'empty()Ljava/util/stream/Stream;': (_self, _args, vm) => makeStream(vm, []),
    'of([Ljava/lang/Object;)Ljava/util/stream/Stream;': (_self, [items], vm) =>
      makeStream(vm, Array.isArray(items?.$data) ? items.$data : (Array.isArray(items) ? items : [])),
    'of(Ljava/lang/Object;)Ljava/util/stream/Stream;': (_self, [item], vm) => makeStream(vm, [item]),
    'of(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/stream/Stream;': (_self, [a, b], vm) => makeStream(vm, [a, b]),
    'concat(Ljava/util/stream/Stream;Ljava/util/stream/Stream;)Ljava/util/stream/Stream;': (_self, [a, b], vm) =>
      makeStream(vm, [...streamItems(a), ...streamItems(b)]),
  },
  methods: STREAM_METHODS,
});

JAVA_CORE_CLASSES['Ljava/util/stream/IntStream;'] = nativeDef('Ljava/util/stream/IntStream;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.items = []; }, { items: [] }),
  staticMethods: {
    'of([I)Ljava/util/stream/IntStream;': (_self, [items], vm) =>
      makeStream(vm, Array.isArray(items?.$data) ? items.$data : [], 'Ljava/util/stream/IntStream;'),
    'range(II)Ljava/util/stream/IntStream;': (_self, [start, end], vm) => {
      const result = [];
      for (let value = Number(start) | 0; value < (Number(end) | 0); value += 1) result.push(value);
      return makeStream(vm, result, 'Ljava/util/stream/IntStream;');
    },
  },
  methods: {
    ...STREAM_METHODS,
    'map(Ljava/util/function/IntUnaryOperator;)Ljava/util/stream/IntStream;': (self, [mapper], vm) =>
      makeStream(vm, streamItems(self).map((item) => Number(vm.invokeByName('applyAsInt', '(I)I', mapper, [item])) | 0), 'Ljava/util/stream/IntStream;'),
    'boxed()Ljava/util/stream/Stream;': (self, _args, vm) => makeStream(vm, streamItems(self).slice()),
    'sum()I': (self) => streamItems(self).reduce((sum, item) => sum + (Number(item) | 0), 0) | 0,
    'max()Ljava/util/OptionalInt;': (self, _args, vm) =>
      makeOptional(vm, streamItems(self).length ? Math.max(...streamItems(self).map(Number)) : null, 'Ljava/util/OptionalInt;'),
    'min()Ljava/util/OptionalInt;': (self, _args, vm) =>
      makeOptional(vm, streamItems(self).length ? Math.min(...streamItems(self).map(Number)) : null, 'Ljava/util/OptionalInt;'),
    'toArray()[I': (self, _args, vm) => vm.newArray('[I', streamItems(self).length, streamItems(self).slice()),
  },
});

JAVA_CORE_CLASSES['Ljava/util/stream/Collectors;'] = nativeDef('Ljava/util/stream/Collectors;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'toList()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'list'),
    'toUnmodifiableList()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'list'),
    'toSet()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'set'),
    'toUnmodifiableSet()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'set'),
    'joining()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'join'),
    'joining(Ljava/lang/CharSequence;)Ljava/util/stream/Collector;': (_self, [delimiter], vm) =>
      makeCollector(vm, 'join', { prefix: String(delimiter ?? '') }),
    'joining(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/util/stream/Collector;': (_self, [delimiter, prefix, suffix], vm) =>
      makeCollector(vm, 'join3', { delimiter: String(delimiter ?? ''), prefix: String(prefix ?? ''), suffix: String(suffix ?? '') }),
    'counting()Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'count'),
    'toMap(Ljava/util/function/Function;Ljava/util/function/Function;)Ljava/util/stream/Collector;': (_self, _args, vm) => makeCollector(vm, 'list'),
  },
});

function optionalPeer(self) {
  return self?.$peer ?? self;
}

function makeOptional(vm, value, descriptor = 'Ljava/util/Optional;') {
  const object = vm.allocateRawObject(descriptor);
  const present = value !== null && value !== undefined;
  object.$peer = { present, value: present ? value : null };
  return object;
}

function optionalMethods(numeric) {
  const getter = numeric ? 'getAsInt()I' : 'get()Ljava/lang/Object;';
  return {
    'isPresent()Z': (self) => (optionalPeer(self)?.present ? 1 : 0),
    'isEmpty()Z': (self) => (optionalPeer(self)?.present ? 0 : 1),
    [getter]: (self) => optionalPeer(self)?.value ?? (numeric ? 0 : null),
    'toString()Ljava/lang/String;': (self) => {
      const peer = optionalPeer(self);
      return peer?.present ? `Optional[${peer.value}]` : 'Optional.empty';
    },
  };
}

JAVA_CORE_CLASSES['Ljava/util/Optional;'] = nativeDef('Ljava/util/Optional;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.present = false; this.value = null; }, { present: false, value: null }),
  staticMethods: {
    'empty()Ljava/util/Optional;': (_self, _args, vm) => makeOptional(vm, null),
    'of(Ljava/lang/Object;)Ljava/util/Optional;': (_self, [value], vm) => makeOptional(vm, value),
    'ofNullable(Ljava/lang/Object;)Ljava/util/Optional;': (_self, [value], vm) => makeOptional(vm, value),
  },
  methods: {
    ...optionalMethods(false),
    'orElse(Ljava/lang/Object;)Ljava/lang/Object;': (self, [fallback]) => {
      const peer = optionalPeer(self);
      return peer?.present ? peer.value : fallback;
    },
    'orElseGet(Ljava/util/function/Supplier;)Ljava/lang/Object;': (self, [supplier], vm) => {
      const peer = optionalPeer(self);
      return peer?.present ? peer.value : vm.invokeByName('get', '()Ljava/lang/Object;', supplier, []);
    },
    'orElseThrow()Ljava/lang/Object;': (self, _args, vm) => {
      const peer = optionalPeer(self);
      if (peer?.present) return peer.value;
      vm.throwException('Ljava/util/NoSuchElementException;', 'Optional 为空');
      return null;
    },
    'ifPresent(Ljava/util/function/Consumer;)V': (self, [consumer], vm) => {
      const peer = optionalPeer(self);
      if (peer?.present) vm.invokeByName('accept', '(Ljava/lang/Object;)V', consumer, [peer.value]);
    },
    'map(Ljava/util/function/Function;)Ljava/util/Optional;': (self, [mapper], vm) => {
      const peer = optionalPeer(self);
      return peer?.present
        ? makeOptional(vm, vm.invokeByName('apply', '(Ljava/lang/Object;)Ljava/lang/Object;', mapper, [peer.value]))
        : makeOptional(vm, null);
    },
    'filter(Ljava/util/function/Predicate;)Ljava/util/Optional;': (self, [predicate], vm) => {
      const peer = optionalPeer(self);
      if (!peer?.present) return makeOptional(vm, null);
      return vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [peer.value]) ? makeOptional(vm, peer.value) : makeOptional(vm, null);
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/OptionalInt;'] = nativeDef('Ljava/util/OptionalInt;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.present = false; this.value = 0; }, { present: false, value: 0 }),
  staticMethods: {
    'empty()Ljava/util/OptionalInt;': (_self, _args, vm) => makeOptional(vm, null, 'Ljava/util/OptionalInt;'),
    'of(I)Ljava/util/OptionalInt;': (_self, [value], vm) => makeOptional(vm, Number(value) | 0, 'Ljava/util/OptionalInt;'),
  },
  methods: {
    ...optionalMethods(true),
    'orElse(I)I': (self, [fallback]) => {
      const peer = optionalPeer(self);
      return peer?.present ? peer.value : Number(fallback) | 0;
    },
  },
});



function getRuntimeSingleton(vm) {
  if (!vm.__runtimeSingleton) {
    vm.__runtimeSingleton = vm.instantiate('Ljava/lang/Runtime;', []);
  }
  return vm.__runtimeSingleton;
}

function writeThrough(writer, text) {
  const target = writer.writer;
  if (!target) {
    // 文件后端的 Writer/PrintWriter：没有委托对象时直接落到虚拟文件系统。
    if (writer.path) {
      const previous = VIRTUAL_FS.read(writer.path) || new Uint8Array(0);
      const chunk = new TextEncoder().encode(text ?? '');
      const merged = new Uint8Array(previous.length + chunk.length);
      merged.set(previous);
      merged.set(chunk, previous.length);
      VIRTUAL_FS.write(writer.path, merged);
    }
    return;
  }
  if (typeof target.write === 'function') {
    target.write(text);
  } else if (target.buffer !== undefined) {
    target.buffer += text;
  }
}

function getNamedLock(vm, owner, kind) {
  const key = kind === 'read' ? 'readLockObject' : 'writeLockObject';
  if (!owner[key]) {
    owner[key] = vm.instantiate('Ljava/util/concurrent/locks/Lock;', []);
  }
  return owner[key];
}

function makeSet(vm, items) {
  const object = vm.allocateRawObject('Ljava/util/HashSet;');
  object.$peer = { setItems: [...items] };
  return object;
}

function iterableValues(source, vm) {
  if (!source) return [];
  if (Array.isArray(source.$data)) return [...source.$data];
  const peer = source.$peer || source;
  if (Array.isArray(peer.items)) return [...peer.items];
  if (Array.isArray(peer.setItems)) return [...peer.setItems];
  if (Array.isArray(peer.snapshot)) return [...peer.snapshot];
  if (source.$data !== undefined && typeof source.$data?.[Symbol.iterator] === 'function') return [...source.$data];
  if (typeof source.forEach === 'function' && !Array.isArray(peer)) return peer;
  return [];
}

function collectionValues(collection) {
  if (!collection) return [];
  if (Array.isArray(collection.$data)) return [...collection.$data];
  const peer = collection.$peer || collection;
  if (Array.isArray(peer.items)) return [...peer.items];
  if (Array.isArray(peer.setItems)) return [...peer.setItems];
  return [];
}

function appendIterable(vm, builder, iterable) {
  for (const item of iterableValues(iterable, vm)) builder.add(item);
  return builder;
}

function getDefaultLocale(vm) {
  const def = vm.registry.resolve('Ljava/util/Locale;');
  let instance = def?.staticValues?.get('DEFAULT:Ljava/util/Locale;');
  if (!instance) {
    instance = vm.allocateRawObject('Ljava/util/Locale;');
    instance.$peer = { language: 'zh', country: 'CN' };
    def?.staticValues?.set('DEFAULT:Ljava/util/Locale;', instance);
  }
  return instance;
}

function makeMap(vm) {
  const object = vm.allocateRawObject('Ljava/util/HashMap;');
  object.$peer = { map: new Map() };
  return object;
}

function integerDef(descriptor, bits) {
  const isLong = bits === 64;
  const wrap = (value, vm) => vm.wrapPeer({ value: isLong ? toLong(value) : toInt(value), constructor: { $descriptor: descriptor } });
  const throwNumberFormat = (vm, text) => vm.throwException('Ljava/lang/NumberFormatException;', `For input string: "${text}"`);
  const digitValue = (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 97 && code <= 122) return code - 87;
    if (code >= 65 && code <= 90) return code - 55;
    return -1;
  };
  const parseIntChecked = (value, radix, vm) => {
    const text = String(jsString(value) ?? '').trim();
    const base = toInt(radix);
    if (base < 2 || base > 36) throwNumberFormat(vm, text);
    const negative = text[0] === '-';
    const body = text[0] === '-' || text[0] === '+' ? text.slice(1) : text;
    if (!body) throwNumberFormat(vm, text);
    let acc = 0;
    for (const ch of body) {
      const digit = digitValue(ch);
      if (digit < 0 || digit >= base) throwNumberFormat(vm, text);
      acc = acc * base + digit;
    }
    const signed = negative ? -acc : acc;
    if (signed < -2147483648 || signed > 2147483647) throwNumberFormat(vm, text);
    return signed | 0;
  };
  const parseLongChecked = (value, vm) => {
    const text = String(jsString(value) ?? '').trim();
    const body = text[0] === '-' || text[0] === '+' ? text.slice(1) : text;
    if (!body || !/^[0-9]+$/.test(body)) throwNumberFormat(vm, text);
    const result = BigInt(text);
    if (result < -(1n << 63n) || result > (1n << 63n) - 1n) throwNumberFormat(vm, text);
    return result;
  };
  return nativeDef(descriptor, {
    super: 'Ljava/lang/Number;',
    interfaces: ['Ljava/lang/Comparable;'],
    ctor: peerClass(function (vm, object) {
      this.value = isLong ? 0n : 0;
    }, { value: isLong ? 0n : 0 }),
    methods: {
      '<init>(I)V': (self, [value]) => {
        self.value = toInt(value);
      },
      '<init>(J)V': (self, [value]) => {
        self.value = toLong(value);
      },
      '<init>(Ljava/lang/String;)V': (self, [value], vm) => {
        self.value = isLong ? parseLongChecked(value, vm) : parseIntChecked(value, 10, vm);
      },
      'intValue()I': (self) => toInt(self.value),
      'longValue()J': (self) => toLong(self.value),
      'floatValue()F': (self) => Number(self.value) || 0,
      'doubleValue()D': (self) => Number(self.value) || 0,
      'byteValue()B': (self) => toInt(self.value) & 0xff,
      'shortValue()S': (self) => toInt(self.value) & 0xffff,
      'toString()Ljava/lang/String;': (self) => (isLong ? toLong(self.value).toString() : String(toInt(self.value))),
    },
    staticMethods: {
      'parseInt(Ljava/lang/String;)I': (_self, [value], vm) => parseIntChecked(value, 10, vm),
      'parseInt(Ljava/lang/String;I)I': (_self, [value, radix], vm) => parseIntChecked(value, radix, vm),
      'decode(Ljava/lang/String;)Ljava/lang/Integer;': (_self, [value], vm) => {
        const text = jsString(value).trim();
        const parsed = /^[-+]?0[xX]/.test(text) ? parseInt(text.replace(/^[-+]?0[xX]/, (m) => (m.startsWith('-') ? '-' : '')), 16)
          : /^[-+]?0/.test(text) && text.length > 1 ? parseInt(text, 8)
          : /^[-+]?#/.test(text) ? parseInt(text.replace('#', ''), 16)
          : parseInt(text, 10);
        return wrap(parsed | 0, vm);
      },
      'parseLong(Ljava/lang/String;)J': (_self, [value], vm) => parseLongChecked(value, vm),
      'valueOf(I)Ljava/lang/Integer;': (_self, [value], vm) => wrap(value, vm),
      'valueOf(J)Ljava/lang/Long;': (_self, [value], vm) => wrap(value, vm),
      'valueOf(Ljava/lang/String;)Ljava/lang/Integer;': (_self, [value], vm) => wrap(parseIntChecked(value, 10, vm), vm),
      'toString(I)Ljava/lang/String;': (_self, [value]) => String(toInt(value)),
      'toString(J)Ljava/lang/String;': (_self, [value]) => toLong(value).toString(),
      'toHexString(I)Ljava/lang/String;': (_self, [value]) => (toInt(value) >>> 0).toString(16),
      'toBinaryString(I)Ljava/lang/String;': (_self, [value]) => (toInt(value) >>> 0).toString(2),
      'toOctalString(I)Ljava/lang/String;': (_self, [value]) => (toInt(value) >>> 0).toString(8),
      'numberOfLeadingZeros(I)I': (_self, [value]) => Math.clz32(toInt(value)) | 0,
      'numberOfTrailingZeros(I)I': (_self, [value]) => {
        const v = toInt(value) >>> 0;
        return v === 0 ? 32 : (31 - Math.clz32(v & -v)) | 0;
      },
      ...(isLong ? {
        'bitCount(J)I': (_self, [value]) => {
          let v = BigInt.asUintN(64, toLong(value));
          let count = 0;
          while (v > 0n) { count += Number(v & 1n); v >>= 1n; }
          return count;
        },
        'rotateRight(JI)J': (_self, [value, distance]) => {
          const v = BigInt.asUintN(64, toLong(value));
          const d = ((toInt(distance) % 64) + 64) % 64;
          const shifted = (v >> BigInt(d)) | (v << BigInt(64 - d || 64));
          return BigInt.asIntN(64, BigInt.asUintN(64, shifted));
        },
        'rotateLeft(JI)J': (_self, [value, distance]) => {
          const v = BigInt.asUintN(64, toLong(value));
          const d = ((toInt(distance) % 64) + 64) % 64;
          const shifted = (v << BigInt(d)) | (v >> BigInt(64 - d || 64));
          return BigInt.asIntN(64, BigInt.asUintN(64, shifted));
        },
      } : {}),
      'bitCount(I)I': (_self, [value]) => {
        let v = toInt(value) >>> 0;
        let count = 0;
        while (v) { count += v & 1; v >>>= 1; }
        return count;
      },
      'highestOneBit(I)I': (_self, [value]) => {
        const v = toInt(value) >>> 0;
        return v === 0 ? 0 : (1 << (31 - Math.clz32(v))) | 0;
      },
      'lowestOneBit(I)I': (_self, [value]) => (toInt(value) & -toInt(value)) | 0,
      'compare(II)I': (_self, [a, b]) => (toInt(a) < toInt(b) ? -1 : toInt(a) > toInt(b) ? 1 : 0),
      'reverse(I)I': (_self, [value]) => {
        let v = toInt(value) >>> 0;
        let out = 0;
        for (let i = 0; i < 32; i += 1) { out = (out << 1) | (v & 1); v >>>= 1; }
        return out | 0;
      },
      'getInteger(Ljava/lang/String;)Ljava/lang/Integer;': (_self, [name], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return null;
        const parsed = parseInt(String(system), 10);
        return Number.isNaN(parsed) ? null : wrap(parsed, vm);
      },
      'getInteger(Ljava/lang/String;I)Ljava/lang/Integer;': (_self, [name, fallback], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return wrap(fallback, vm);
        const parsed = parseInt(String(system), 10);
        return wrap(Number.isNaN(parsed) ? fallback : parsed, vm);
      },
      'getInteger(Ljava/lang/String;Ljava/lang/Integer;)Ljava/lang/Integer;': (_self, [name, fallback], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return fallback ?? null;
        const parsed = parseInt(String(system), 10);
        return Number.isNaN(parsed) ? (fallback ?? null) : wrap(parsed, vm);
      },
      'getLong(Ljava/lang/String;)Ljava/lang/Long;': (_self, [name], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return null;
        const parsed = parseInt(String(system), 10);
        return Number.isNaN(parsed) ? null : wrap(parsed, vm);
      },
      'getLong(Ljava/lang/String;J)Ljava/lang/Long;': (_self, [name, fallback], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return wrap(fallback, vm);
        const parsed = parseInt(String(system), 10);
        return wrap(Number.isNaN(parsed) ? fallback : parsed, vm);
      },
      'getLong(Ljava/lang/String;Ljava/lang/Long;)Ljava/lang/Long;': (_self, [name, fallback], vm) => {
        const system = vm.getSystemProperty ? vm.getSystemProperty(jsString(name)) : null;
        if (system === null || system === undefined) return fallback ?? null;
        const parsed = parseInt(String(system), 10);
        return Number.isNaN(parsed) ? (fallback ?? null) : wrap(parsed, vm);
      },
    },
    staticFields: new Map([
      ['MAX_VALUE:I', isLong ? 0x7fffffff : 0x7fffffff],
      ['MIN_VALUE:I', -0x80000000],
      ['MAX_VALUE:J', 0x7fffffffffffffffn],
      ['MIN_VALUE:J', -0x8000000000000000n],
      ['TYPE:Ljava/lang/Class;', { lazy: (vm) => vm.getClassObject(isLong ? 'J' : 'I') }],
    ]),
  });
}

function floatDef(descriptor, type) {
  return nativeDef(descriptor, {
    super: 'Ljava/lang/Number;',
    interfaces: ['Ljava/lang/Comparable;'],
    ctor: peerClass(function () {
      this.value = 0;
    }, { value: 0 }),
    methods: {
      '<init>(F)V': (self, [value]) => {
        self.value = Number(value);
      },
      '<init>(D)V': (self, [value]) => {
        self.value = Number(value);
      },
      'intValue()I': (self) => Number(self.value) | 0,
      'longValue()J': (self) => BigInt(Math.trunc(Number(self.value) || 0)),
      'floatValue()F': (self) => Number(self.value),
      'doubleValue()D': (self) => Number(self.value),
      'toString()Ljava/lang/String;': (self) => String(Number(self.value)),
    },
    staticMethods: {
      'parseFloat(Ljava/lang/String;)F': (_self, [value]) => parseFloat(jsString(value)) || 0,
      'parseDouble(Ljava/lang/String;)D': (_self, [value]) => parseDouble(jsString(value)),
      'valueOf(F)Ljava/lang/Float;': (_self, [value], vm) => vm.wrapPeer({ value: Number(value) }),
      'valueOf(D)Ljava/lang/Double;': (_self, [value], vm) => vm.wrapPeer({ value: Number(value) }),
      'toString(F)Ljava/lang/String;': (_self, [value]) => String(Number(value)),
      'toString(D)Ljava/lang/String;': (_self, [value]) => String(Number(value)),
      'isNaN(D)Z': (_self, [value]) => (Number.isNaN(Number(value)) ? 1 : 0),
      'isInfinite(D)Z': (_self, [value]) => (Number.isFinite(Number(value)) ? 0 : 1),
    },
    staticFields: new Map([['MAX_VALUE:F', 3.4028235e38], ['MIN_VALUE:F', 1.4e-45], ['TYPE:Ljava/lang/Class;', { lazy: (vm) => vm.getClassObject(type) }]]),
  });
}

function listMethods() {
  return {
    '<init>()V': (self) => {
      self.items = [];
    },
    '<init>(I)V': (self) => {
      self.items = [];
    },
    '<init>(Ljava/util/Collection;)V': (self, [other]) => {
      self.items = [...collectionItems(other)];
    },
    'add(Ljava/lang/Object;)Z': (self, [value]) => {
      self.items.push(value);
      return true;
    },
    'add(ILjava/lang/Object;)V': (self, [index, value]) => {
      self.items.splice(toInt(index), 0, value);
    },
    'get(I)Ljava/lang/Object;': (self, [index], vm) => {
      const i = toInt(index);
      if (i < 0 || i >= self.items.length) {
        vm.throwException('Ljava/lang/IndexOutOfBoundsException;', `Index: ${i}, Size: ${self.items.length}`);
      }
      return self.items[i] ?? null;
    },
    'set(ILjava/lang/Object;)Ljava/lang/Object;': (self, [index, value]) => {
      const previous = self.items[toInt(index)];
      self.items[toInt(index)] = value;
      return previous ?? null;
    },
    'size()I': (self) => self.items.length,
    'isEmpty()Z': (self) => self.items.length === 0,
    'clear()V': (self) => {
      self.items = [];
    },
    'remove(I)Ljava/lang/Object;': (self, [index]) => {
      const removed = self.items.splice(toInt(index), 1);
      return removed.length ? removed[0] : null;
    },
    'remove(Ljava/lang/Object;)Z': (self, [value]) => {
      const index = self.items.findIndex((item) => refsEqual(item, value));
      if (index >= 0) {
        self.items.splice(index, 1);
        return true;
      }
      return false;
    },
    'contains(Ljava/lang/Object;)Z': (self, [value]) => self.items.some((item) => refsEqual(item, value)),
    'indexOf(Ljava/lang/Object;)I': (self, [value]) => self.items.findIndex((item) => refsEqual(item, value)),
    'lastIndexOf(Ljava/lang/Object;)I': (self, [value]) => {
      for (let index = self.items.length - 1; index >= 0; index -= 1) {
        if (refsEqual(self.items[index], value)) return index;
      }
      return -1;
    },
    'trimToSize()V': () => undefined,
    'ensureCapacity(I)V': () => undefined,
    'toArray()[Ljava/lang/Object;': (self, _args, vm) => vm.newArray('[Ljava/lang/Object;', [...self.items]),
    'toArray([Ljava/lang/Object;)[Ljava/lang/Object;': (self, [target], vm) => {
      const targetData = target?.$data;
      const descriptor = target?.$type || '[Ljava/lang/Object;';
      if (Array.isArray(targetData) && targetData.length >= self.items.length) {
        self.items.forEach((item, index) => { targetData[index] = item; });
        if (targetData.length > self.items.length) targetData[self.items.length] = null;
        return target;
      }
      const array = vm.newArray(descriptor, self.items.length, null);
      self.items.forEach((item, index) => { array.$data[index] = item; });
      return array;
    },
    'addAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const source = collectionItems(other);
      if (!source.length) return false;
      self.items.push(...source);
      return true;
    },
    'addAll(ILjava/util/Collection;)Z': (self, [index, other]) => {
      const source = collectionItems(other);
      if (!source.length) return false;
      self.items.splice(Math.max(0, toInt(index)), 0, ...source);
      return true;
    },
    'addAllAbsent(Ljava/util/Collection;)I': (self, [other]) => {
      const source = collectionItems(other);
      let added = 0;
      for (const item of source) {
        if (self.items.some((existing) => refsEqual(existing, item))) continue;
        self.items.push(item);
        added++;
      }
      return added;
    },
    'addIfAbsent(Ljava/lang/Object;)Z': (self, [value]) => {
      if (self.items.some((item) => refsEqual(item, value))) return false;
      self.items.push(value);
      return true;
    },
    'containsAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const source = collectionItems(other);
      return source.every((item) => self.items.some((existing) => refsEqual(existing, item)));
    },
    'removeRange(II)V': (self, [from, to]) => {
      self.items.splice(Math.max(0, toInt(from)), Math.max(0, toInt(to) - toInt(from)));
    },
    'removeAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const source = collectionItems(other);
      const before = self.items.length;
      for (let index = self.items.length - 1; index >= 0; index -= 1) {
        if (source.some((item) => refsEqual(item, self.items[index]))) self.items.splice(index, 1);
      }
      return self.items.length !== before;
    },
    'retainAll(Ljava/util/Collection;)Z': (self, [other]) => {
      const source = collectionItems(other);
      const before = self.items.length;
      for (let index = self.items.length - 1; index >= 0; index -= 1) {
        if (!source.some((item) => refsEqual(item, self.items[index]))) self.items.splice(index, 1);
      }
      return self.items.length !== before;
    },
    'iterator()Ljava/util/Iterator;': (self, _args, vm) => makeIterator(vm, self.items),
    'listIterator()Ljava/util/ListIterator;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/util/ListIterator;');
      object.$peer = { cursor: 0, abstractList: self.$object ?? self };
      return object;
    },
    'listIterator(I)Ljava/util/ListIterator;': (self, [index], vm) => {
      const object = vm.allocateRawObject('Ljava/util/ListIterator;');
      object.$peer = { cursor: toInt(index), abstractList: self.$object ?? self };
      return object;
    },
    'subList(II)Ljava/util/List;': (self, [from, to], vm) => makeList(vm, self.items.slice(toInt(from), toInt(to))),
    'forEach(Ljava/util/function/Consumer;)V': (self, [consumer], vm) => {
      for (const item of [...self.items]) {
        vm.invokeByName('accept', '(Ljava/lang/Object;)V', consumer, [item]);
      }
    },
    'removeIf(Ljava/util/function/Predicate;)Z': (self, [predicate], vm) => {
      let changed = false;
      for (let index = self.items.length - 1; index >= 0; index -= 1) {
        const matched = vm.invokeByName('test', '(Ljava/lang/Object;)Z', predicate, [self.items[index]]);
        if (matched) {
          self.items.splice(index, 1);
          changed = true;
        }
      }
      return changed;
    },
    'replaceAll(Ljava/util/function/UnaryOperator;)V': (self, [operator], vm) => {
      for (let index = 0; index < self.items.length; index += 1) {
        self.items[index] = vm.invokeByName('apply', '(Ljava/lang/Object;)Ljava/lang/Object;', operator, [self.items[index]]);
      }
    },
    'sort(Ljava/util/Comparator;)V': (self, [comparator], vm) => {
      const compare = comparator
        ? (a, b) => vm.invokeByName('compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', comparator, [a, b]) | 0
        : (a, b) => defaultArrayCompare(a, b);
      self.items.sort(compare);
    },
    'spliterator()Ljava/util/Spliterator;': (self, _args, vm) => makeSpliterator(vm, self.items),
    'toString()Ljava/lang/String;': (self) => `[${self.items.map(jsString).join(', ')}]`,
  };
}

/** TreeMap 的键按 Comparator（若有）或自然序排序，返回可回查的规范键。 */
function treeKeys(self, vm) {
  const raw = (key) => (self.rawKeys && self.rawKeys.has(key) ? self.rawKeys.get(key) : key);
  const keys = [...self.map.keys()];
  const comparator = self.comparator;
  keys.sort((a, b) => {
    const left = raw(a);
    const right = raw(b);
    if (comparator && vm?.invokeByName) {
      try {
        const result = vm.invokeByName('compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', comparator, [left, right]);
        if (typeof result === 'number') return result | 0;
      } catch {
        // 回退到自然序
      }
    }
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    const l = String(mapKey(left));
    const r = String(mapKey(right));
    return l < r ? -1 : l > r ? 1 : 0;
  });
  return keys.map(raw);
}

function mapMethods() {
  return {
    '<init>()V': (self) => {
      self.map = new Map();
    },
    '<init>(I)V': (self) => {
      self.map = new Map();
    },
    '<init>(IF)V': (self) => {
      self.map = new Map();
    },
    '<init>(IFZ)V': (self) => {
      self.map = new Map();
    },
    '<init>(Ljava/util/Map;)V': (self, [other]) => {
      self.map = new Map(other?.map || []);
    },
    'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value], vm) => {
      const k = findValueSlot(self, key, vm) ?? mapKey(key, vm);
      if (!self.rawKeys) self.rawKeys = new Map();
      const previous = self.map.get(k);
      self.map.set(k, value);
      self.rawKeys.set(k, key);
      return previous ?? null;
    },
    'putAll(Ljava/util/Map;)V': (self, [other], vm) => {
      if (!other || !other.map) return;
      if (!self.rawKeys) self.rawKeys = new Map();
      if (other.rawKeys) {
        for (const [k, v] of other.map) {
          const raw = other.rawKeys.get(k) ?? k;
          const slot = findValueSlot(self, raw, vm) ?? k;
          self.map.set(slot, v);
          self.rawKeys.set(slot, raw);
        }
        return;
      }
      for (const [k, v] of other.map) {
        const canonical = findValueSlot(self, k, vm) ?? mapKey(k, vm);
        self.map.set(canonical, v);
        self.rawKeys.set(canonical, k);
      }
    },
    'putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value], vm) => {
      const k = findValueSlot(self, key, vm) ?? mapKey(key, vm);
      if (self.map.has(k) && self.map.get(k) != null) return self.map.get(k);
      if (!self.rawKeys) self.rawKeys = new Map();
      self.map.set(k, value);
      self.rawKeys.set(k, key);
      return null;
    },
    'getOrDefault(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, fallback], vm) => {
      const value = self.map.get(findValueSlot(self, key, vm) ?? mapKey(key, vm));
      return value == null ? fallback : value;
    },
    'get(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key], vm) => {
      const slot = findValueSlot(self, key, vm) ?? mapKey(key, vm);
      return self.map.get(slot) ?? null;
    },
    'containsKey(Ljava/lang/Object;)Z': (self, [key], vm) => {
      const slot = findValueSlot(self, key, vm) ?? mapKey(key, vm);
      return self.map.has(slot);
    },
    'containsValue(Ljava/lang/Object;)Z': (self, [value], vm) => {
      const target = mapKey(value, vm);
      for (const v of self.map.values()) if (mapKey(v, vm) === target) return true;
      return false;
    },
    'keySet()Ljava/util/Set;': (self, _args, vm) => {
      const values = [...self.map.keys()].map((k) => (self.rawKeys && self.rawKeys.has(k) ? self.rawKeys.get(k) : k));
      return vm.wrapPeer({
        items: values,
        constructor: { $descriptor: 'Ljava/util/Set;' },
        size: () => values.length,
        iterator: () => ({ hasNext: () => values.length > 0, next: () => values.shift() }),
        toArray: () => values.slice(),
      });
    },
    'values()Ljava/util/Collection;': (self, _args, vm) => {
      const values = [...self.map.values()];
      return vm.wrapPeer({
        items: values,
        constructor: { $descriptor: 'Ljava/util/Collection;' },
        size: () => values.length,
        iterator: () => ({ hasNext: () => values.length > 0, next: () => values.shift() }),
        toArray: () => values.slice(),
      });
    },
    'entrySet()Ljava/util/Set;': (self, _args, vm) => {
      const entries = [...self.map.entries()].map(([key, value]) => {
        const entry = vm.allocateRawObject('Ljava/util/Map$Entry;');
        entry.$peer = {
          key: self.rawKeys && self.rawKeys.has(key) ? self.rawKeys.get(key) : key,
          value,
          owner: self,
          mapKey: key,
        };
        return entry;
      });
      return vm.wrapPeer({
        items: entries,
        constructor: { $descriptor: 'Ljava/util/Set;' },
        size: () => entries.length,
        iterator: () => ({ hasNext: () => entries.length > 0, next: () => entries.shift() }),
        toArray: () => entries.slice(),
      });
    },
    'remove(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key], vm) => {
      const k = findValueSlot(self, key, vm) ?? mapKey(key, vm);
      const previous = self.map.get(k);
      self.map.delete(k);
      self.rawKeys?.delete(k);
      return previous ?? null;
    },
    'size()I': (self) => self.map.size,
    'isEmpty()Z': (self) => self.map.size === 0,
    'clear()V': (self) => {
      self.map = new Map();
      self.rawKeys = new Map();
    },
  };
}

function parseDouble(text) {
  const value = parseFloat(text);
  return Number.isFinite(value) ? value : 0;
}

const VIRTUAL_FS = {
  files: new Map(),
  dirs: new Set(['/']),
  normalize(path) {
    if (!path) return '/';
    let out = String(path).replace(/\\/g, '/');
    if (!out.startsWith('/')) out = '/' + out;
    const parts = [];
    for (const part of out.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    return '/' + parts.join('/');
  },
  mkdirs(path) {
    const normalized = this.normalize(path);
    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += '/' + part;
      this.dirs.add(current);
    }
    return true;
  },
  exists(path) {
    const normalized = this.normalize(path);
    return this.files.has(normalized) || this.dirs.has(normalized);
  },
  isFile(path) {
    return this.files.has(this.normalize(path));
  },
  isDirectory(path) {
    return this.dirs.has(this.normalize(path));
  },
  write(path, bytes) {
    const normalized = this.normalize(path);
    const parent = normalized.slice(0, normalized.lastIndexOf('/')) || '/';
    this.mkdirs(parent);
    this.files.set(normalized, Uint8Array.from(bytes || []));
    if (typeof this.onWrite === 'function') {
      try {
        this.onWrite(normalized, this.files.get(normalized));
      } catch (_) {
        // 写入回调失败不应影响文件本身。
      }
    }
    return true;
  },
  read(path) {
    return this.files.get(this.normalize(path)) || null;
  },
  length(path) {
    return this.files.get(this.normalize(path))?.length ?? 0;
  },
  list(path) {
    const normalized = this.normalize(path);
    const names = new Set();
    for (const file of this.files.keys()) {
      if (file.startsWith(normalized + '/') || normalized === '/') {
        const rest = normalized === '/' ? file.slice(1) : file.slice(normalized.length + 1);
        if (rest) names.add(rest.split('/')[0]);
      }
    }
    for (const dir of this.dirs) {
      if (dir === normalized) continue;
      if (dir.startsWith(normalized + '/') || normalized === '/') {
        const rest = normalized === '/' ? dir.slice(1) : dir.slice(normalized.length + 1);
        if (rest) names.add(rest.split('/')[0]);
      }
    }
    return [...names];
  },
};

const STORAGE_CAPACITY_FALLBACK = {
  internalTotalBytes: 64 * 1024 * 1024 * 1024,
  internalFreeBytes: 32 * 1024 * 1024 * 1024,
  externalTotalBytes: 32 * 1024 * 1024 * 1024,
  externalFreeBytes: 16 * 1024 * 1024 * 1024,
};

const STORAGE_BLOCK_SIZE = 4096;

function isExternalStoragePath(path) {
  const normalized = VIRTUAL_FS.normalize(path || '/');
  if (normalized.startsWith('/mnt/media_rw/') || normalized.startsWith('/mnt/extsd')) return true;
  const match = /^\/storage\/([^/]+)/.exec(normalized);
  if (!match) return false;
  const name = match[1];
  return name !== 'emulated' && name !== 'self' && name !== 'sdcard0';
}

function storageCapacityForPath(path) {
  const external = isExternalStoragePath(path);
  return external
    ? {
      totalBytes: STORAGE_CAPACITY_FALLBACK.externalTotalBytes,
      availableBytes: STORAGE_CAPACITY_FALLBACK.externalFreeBytes,
    }
    : {
      totalBytes: STORAGE_CAPACITY_FALLBACK.internalTotalBytes,
      availableBytes: STORAGE_CAPACITY_FALLBACK.internalFreeBytes,
    };
}

function storageVolumePaths() {
  const paths = ['/storage/emulated/0', '/storage/sdcard0'];
  for (const dir of VIRTUAL_FS.dirs) {
    const match = /^\/storage\/([^/]+)$/.exec(dir);
    if (!match) continue;
    const name = match[1];
    if (name === 'emulated' || name === 'self') continue;
    if (!paths.includes(dir)) paths.push(dir);
  }
  return paths;
}

function filePathOf(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value.path === 'string') return value.path;
  if (typeof value.$peer?.path === 'string') return value.$peer.path;
  return jsString(value);
}

function makeStorageVolume(vm, path, options = {}) {
  const normalized = VIRTUAL_FS.normalize(path || '/storage/emulated/0');
  const external = isExternalStoragePath(normalized);
  const uuid = options.uuid ?? (external ? '1234-5678' : 'emulated');
  const object = vm.allocateRawObject('Landroid/os/storage/StorageVolume;');
  object.$peer = {
    id: options.id ?? (external ? String(uuid) : 'emulated:0'),
    path: normalized,
    internalPath: options.internalPath ?? (external ? `/mnt/media_rw/${uuid}` : '/mnt/user/0/emulated'),
    uuid,
    state: options.state ?? 'mounted',
    primary: options.primary ?? !external,
    removable: options.removable ?? external,
    emulated: options.emulated ?? !external,
    description: options.description ?? (external ? 'SD card' : 'Internal shared storage'),
    allowMassStorage: options.allowMassStorage ?? false,
    maxFileSize: options.maxFileSize ?? 0n,
    owner: options.owner ?? null,
    fsType: options.fsType ?? (external ? 'vfat' : 'sdcardfs'),
    fsLabel: options.fsLabel ?? null,
    userLabel: options.userLabel ?? null,
  };
  return object;
}

function volumeForStoragePath(vm, path, options = {}) {
  const normalized = VIRTUAL_FS.normalize(path || '/storage/emulated/0');
  const external = isExternalStoragePath(normalized);
  return makeStorageVolume(vm, normalized, {
    primary: options.primary ?? !external,
    removable: options.removable ?? external,
    emulated: options.emulated ?? !external,
  });
}

const sodiumSwapTotalKb = 2097148;

function describeMemory() {
  const nav = readNavigator();
  const reported = Number(nav?.deviceMemory);
  const gigabytes = Number.isFinite(reported) && reported > 0
    ? Math.round(reported)
    : Math.round(DEVICE_CAPABILITY_FALLBACK.memoryBytes / (1024 * 1024 * 1024));
  const type = gigabytes >= 8 ? 'LPDDR5' : (gigabytes >= 4 ? 'LPDDR4X' : 'LPDDR3');
  const maxFreqHz = type === 'LPDDR5' ? 3200000000 : (type === 'LPDDR4X' ? 2133000000 : 1600000000);
  const agent = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  let vendor = 'Micron';
  if (/samsung/i.test(agent)) vendor = 'Samsung';
  else if (/google|pixel/i.test(agent)) vendor = 'Hynix';
  return { type, vendor, maxFreqHz, gigabytes };
}

export function hardwareIdentity() {
  const nav = readNavigator();
  const platform = String(nav?.platform || 'Linux x86_64');
  const ua = String(nav?.userAgent || '');
  const combined = platform + ' ' + ua;
  const arch = /aarch64|arm64/i.test(combined) ? 'arm64' : (/arm/i.test(combined) ? 'arm' : 'x86_64');
  const cores = deviceCapabilities().cores;
  const tag = 'apkjs-' + arch;
  let panelSize = '';
  try {
    if (typeof screen !== 'undefined' && screen && screen.width && screen.height) {
      panelSize = ' ' + Math.round(screen.width) + 'x' + Math.round(screen.height);
    }
  } catch (error) {
    void error;
  }
  return {
    platform,
    arch,
    cores,
    tag,
    model: tag + ' browser',
    touch: tag + '-touch',
    panel: tag + ' panel' + panelSize,
    codec: tag + '-codec',
    soundCard: tag + '-sndcard',
    gpu: tag + '-gpu',
    charger: tag + '-charger',
    sensorAccel: tag + '-accel',
    sensorMagn: tag + '-magn',
    sensorAls: tag + '-als',
    sensorProx: tag + '-prox',
    fingerprint: tag + '-fp',
  };
}

const HARDWARE_FS_SEEDED = { done: false };

function seedHardwareFs() {
  if (HARDWARE_FS_SEEDED.done) return;
  HARDWARE_FS_SEEDED.done = true;
  const identity = hardwareIdentity();
  const write = (path, value) => {
    const bytes = typeof value === 'string' ? utf8Encode(value) : Uint8Array.from(value || []);
    VIRTUAL_FS.write(path, bytes);
  };
  write('/proc/version', 'Linux version 4.14.0 #1 SMP PREEMPT Thu Jan 1 00:00:00 UTC 2026\n');
  write('/proc/cpuinfo', [
    'processor\t: 0',
    'model name\t: ' + identity.platform + ' Processor',
    'Hardware\t: ' + identity.tag + ' SoC',
    'Features\t: fp asimd evtstrm aes pmull sha1 sha2 crc32',
    '',
  ].join('\n'));
  write('/proc/cmdline', 'console=ttyS0,115200n8 androidboot.hardware=' + identity.arch + ' androidboot.soc=' + identity.tag + '\n');
  write('/proc/meminfo', [
    'MemTotal:        7956184 kB',
    'MemFree:         3021448 kB',
    'MemAvailable:    5123456 kB',
    'Buffers:          132456 kB',
    'Cached:          2145678 kB',
    'SwapTotal:       2097148 kB',
    'SwapFree:        2097148 kB',
    '',
  ].join('\n'));
  write('/proc/partitions', [
    'major minor  #blocks  name',
    '',
    ' 259        0    3145728 dm-0',
    ' 259        1    2097152 dm-1',
    ' 259        2    1048576 dm-2',
    ' 259        3   52428800 dm-3',
    ' 259        4    2097152 dm-4',
    ' 179        0   61071360 mmcblk0',
    ' 179        1       8192 mmcblk0p1',
    ' 179        2      65536 mmcblk0p2',
    ' 179        3   52428800 mmcblk0p3',
    '   8        0   61071360 sda',
    '',
  ].join('\n'));
  const mountTable = [
    '/dev/block/dm-0 / ext4 ro,seclabel,relatime 0 0',
    '/dev/block/dm-1 /system ext4 ro,seclabel,relatime 0 0',
    '/dev/block/dm-2 /vendor ext4 ro,seclabel,relatime 0 0',
    '/dev/block/dm-3 /data ext4 rw,seclabel,nosuid,nodev,noatime 0 0',
    '/dev/block/dm-4 /cache ext4 rw,seclabel,nosuid,nodev,noatime 0 0',
    '/dev/block/by-name/userdata /data/media emulated rw,nosuid,nodev,noatime 0 0',
    'tmpfs /dev tmpfs rw,seclabel,nosuid,relatime 0 0',
    'tmpfs /mnt tmpfs rw,seclabel,nosuid,nodev,noexec,relatime 0 0',
    'proc /proc proc rw,relatime 0 0',
    'sysfs /sys sysfs rw,seclabel,relatime 0 0',
    '/dev/block/mmcblk0p1 /vendor ext4 ro,seclabel,relatime 0 0',
    '',
  ].join('\n');
  write('/proc/mounts', mountTable);
  write('/proc/self/mounts', mountTable);
  write('/proc/bootdevice/type', 'ufs\n');
  // ALSA 的声卡 id 是全小写字母数字、最长 15 字符的短名。
  const soundCardId = identity.soundCard.replace(/[^A-Za-z0-9]/g, '').slice(0, 15);
  write('/proc/asound/card0/id', soundCardId + '\n');
  write('/proc/scsi/scsi', 'Host: scsi0 Channel: 00 Id: 00 Lun: 00\n  Vendor: Linux    Model: UFS 128GB        Rev: 0001\n');
  write('/proc/bus/input/devices', [
    'I: Bus=0018 Vendor=0000 Product=0000 Version=0000',
    'N: Name="apk.js-touchscreen"',
    'P: Phys=',
    'S: Sysfs=/devices/virtual/input/input2',
    'U: Uniq=',
    'H: Handlers=event2',
    'B: PROP=2',
    '',
    'I: Bus=0019 Vendor=0000 Product=0000 Version=0000',
    'N: Name="' + identity.soundCard + '"',
    'P: Phys=i2c-6-0023',
    'E: ABS=0',
    'X: ' + identity.soundCard,
    'Y: ' + identity.soundCard,
    'S: Sysfs=/devices/platform/soc/soc:qcom,sound/input0',
    'U: Uniq=',
    'H: Handlers=event3',
    'B: PROP=0',
    '',
  ].join('\n'));
  write('/proc/device-tree/model', identity.model + '\0');
  write('/proc/device-tree/compatible', identity.tag + ',browser\0' + identity.tag + ',soc\0');
  write('/proc/hardware', identity.tag + ',browser\n');
  write('/proc/interrupts', [
    '           CPU0       CPU1       CPU2       CPU3',
    ' 11:      12345      12000      11800      11600     GICv3  30 Level     arch_timer',
    ' 22:        456        432        410        399     GICv3 321 Level     i2c_geni',
    ' 45:       7890       7800       7700       7650     GICv3  45 Level     ' + identity.touch,
    ' 67:       2222       2100       2050       2010     GICv3  67 Level     ' + identity.touch + '-alt',
    '',
  ].join('\n'));
  write('/proc/driver/tp_info', identity.touch + '\n');
  write('/proc/driver/tpd_info', identity.touch + '\n');
  write('/proc/tp_info', identity.touch + '\n');
  write('/proc/driver/lcm_info', identity.panel + '\n');
  write('/proc/hw_info/lcd_info', identity.panel + '\n');
  write('/proc/hw_info/tp_info', identity.touch + '\n');
  write('/proc/hw_info/camera_info', identity.tag + ' camera\n');
  write('/proc/AllHWList/LCM', identity.panel + '\n');
  write('/proc/AllHWList/LCM0', identity.panel + '\n');
  write('/proc/devicesinfo', 'apk.js Browser\n');
  write('/proc/app_info', 'apk.js Browser\n');
  write('/proc/hctinfo', 'apk.js Browser\n');
  write('/proc/device-tree/chosen/atag,videolfb-lcmname', identity.panel + '\0');
  write('/proc/device-tree/chosen/atag,videolfb-islcmfound', '1\0');
  write('/proc/device-tree/amlogic-dt-id', 'apkjs\0');
  write('/proc/dumchar_info', 'apk.js Storage\n');
  write('/proc/mtd', 'dev:    size   erasesize  name\n');
  write('/proc/rknand', 'apk.js Storage\n');
  write('/proc/partinfo', 'mmcblk0p1 262144\nmmcblk0p2 60807168\n');
  write('/proc/devicesinfo', 'apk.js Browser\n');
  write('/proc/gt9xx_config', identity.touch + '\n');
  write('/proc/gt1x_debug', identity.touch + '\n');
  write('/proc/hwinfo', 'apk.js Browser\n');

  write('/sys/class/graphics/fb0/lcd_model', identity.panel + '\n');
  write('/sys/class/lcd/panel/lcd_type', 'TFT\n');
  write('/sys/class/lcdkit/lcd_model', identity.panel + '\n');
  write('/sys/class/graphics/fb0/panel_info', identity.panel + '\n');
  write('/sys/class/block/mmcblk0/size', '122142720\n');
  write('/sys/class/block/mmcblk0/queue/rotational', '0\n');
  write('/sys/class/mmc_host/mmc0/mmc0:0001/name', 'UFS 128GB\n');
  write('/sys/block/mmcblk0/size', '122142720\n');
  write('/sys/block/mmcblk0/device/model', 'apk.js Storage\n');
  write('/sys/block/sda/size', '122142720\n');
  write('/sys/block/sda/device/model', 'apk.js Storage\n');
  write('/sys/block/sda/device/vendor', 'apk.js\n');
  write('/sys/block/sda/device/rev', '0100\n');
  write('/proc/scsi/scsi', 'Attached devices:\nHost: scsi0 Channel: 00 Id: 00 Lun: 00\n  Vendor: apk.js Model: Storage          Rev: 0100\n  Type:   Direct-Access                    ANSI  SCSI revision: 06\n');
  write('/sys/devices/system/cpu/present', '0-7\n');
  write('/sys/devices/system/cpu/cpu0/cache/index3/size', '2048K\n');
  write('/sys/class/thermal/thermal_zone0/temp', '36000\n');
  write('/sys/class/net/wlan0/address', '02:00:00:00:00:01\n');
  write('/sys/class/fingerprint/fingerprint/name', identity.fingerprint + '\n');
  write('/sys/class/nfc/nfc_chip_type', identity.tag + '-nfc\n');
  write('/dev/block/by-name/boot', 'mmcblk0p1\n');
  write('/dev/block/by-name/system', 'mmcblk0p2\n');
  write('/dev/block/by-name/userdata', 'mmcblk0p3\n');
  write('/dev/block/by-name/recovery', 'mmcblk0p4\n');
  for (const [bus, addr, chip] of [
    [1, '0018', identity.sensorAccel], [2, '0019', identity.sensorMagn], [3, '0020', identity.sensorAls],
    [4, '0021', identity.touch], [5, '0022', identity.charger], [6, '0023', identity.codec],
  ]) {
    write(`/sys/bus/i2c/drivers/${chip}/${bus}-${addr}/name`, `${chip}\n`);
    write(`/sys/bus/i2c/devices/${bus}-${addr}/name`, `${chip}\n`);
    write(`/sys/bus/i2c/devices/${bus}-${addr}/modalias`, `i2c:${chip}\n`);
    write(`/sys/bus/i2c/devices/${bus}-${addr}/uevent`, [
      `DRIVER=${chip}`,
      `MODALIAS=i2c:${chip}`,
      '',
    ].join('\n'));
    write(`/sys/bus/i2c/drivers/${chip}/uevent`, [
      `DRIVER=${chip}`,
      `MODALIAS=i2c:${chip}`,
      '',
    ].join('\n'));
  }
  write('/dev/block/mmcblk0/device/type', 'MMC\n');
  write('/sys/class/mmc_host/mmc0/mmc0:0001/type', 'MMC\n');
  write('/sys/block/mmcblk0/device/type', 'MMC\n');
  const { memoryBytes, availBytes } = deviceCapabilities();
  const memTotalKb = Math.max(1, Math.round(memoryBytes / 1024));
  const memAvailKb = Math.max(1, Math.round(availBytes / 1024));
  const memFreeKb = Math.round(memAvailKb * 0.62);
  const memBuffersKb = Math.round(memAvailKb * 0.04);
  const memCachedKb = Math.round(memAvailKb * 0.28);
  write('/proc/meminfo', [
    `MemTotal:        ${memTotalKb} kB`,
    `MemFree:         ${memFreeKb} kB`,
    `MemAvailable:    ${memAvailKb} kB`,
    `Buffers:         ${memBuffersKb} kB`,
    `Cached:          ${memCachedKb} kB`,
    `SwapTotal:       ${sodiumSwapTotalKb} kB`,
    `SwapFree:        ${sodiumSwapTotalKb} kB`,
    '',
  ].join('\n'));
  const thermalZones = [
    ['cpu-0-0', 42000], ['cpu-1-0', 41500], ['gpu-0-0', 38000],
    ['battery', 30000], ['xo-therm', 36000], ['quiet-therm', 34000],
  ];
  thermalZones.forEach(([type, temp], index) => {
    const base = '/sys/class/thermal/thermal_zone' + index;
    write(base + '/type', type + '\n');
    write(base + '/temp', String(temp));
    write('/sys/devices/virtual/thermal/thermal_zone' + index + '/temp', String(temp));
    write(base + '/uevent', 'TEMP=' + temp + '\nTYPE=' + type + '\n');
  });
  write('/sys/module/msm_thermal/sensor_info', thermalZones.map(([type, temp]) => type + ':' + temp).join(' ') + '\n');
  write('/sys/class/power_supply/battery/manufacturer', 'apk.js\n');
  write('/sys/class/power_supply/battery/batt_capacity_max', '4500000\n');
  write('/sys/class/power_supply/battery/capacity', '87\n');
  write('/sys/class/power_supply/battery/voltage_now', '4200000\n');
  write('/sys/class/power_supply/battery/current_now', '-420000\n');
  write('/sys/class/power_supply/battery/current_avg', '-400000\n');
  write('/sys/class/power_supply/battery/temp', '300\n');
  write('/sys/class/power_supply/battery/status', 'Charging\n');
  write('/sys/class/power_supply/battery/health', 'Good\n');
  write('/sys/class/power_supply/battery/technology', 'Li-ion\n');
  write('/sys/class/power_supply/battery/present', '1\n');
  write('/sys/class/power_supply/battery/online', '1\n');
  write('/sys/class/power_supply/battery/charge_counter', '3200000\n');
  write('/sys/class/power_supply/battery/charge_full', '4500000\n');
  write('/sys/class/power_supply/battery/cycle_count', '120\n');
  write('/sys/class/power_supply/battery/battery_cycle', '120\n');
  write('/sys/class/power_supply/charge_full', '4500000\n');
  write('/sys/class/power_supply/bms/capacity', '87\n');
  write('/sys/class/power_supply/bms/voltage_now', '4200000\n');
  write('/sys/class/power_supply/bms/current_now', '-420000\n');
  write('/sys/class/power_supply/bms/temp', '300\n');
  write('/sys/class/power_supply/bms/status', 'Charging\n');
  write('/sys/class/power_supply/bms/health', 'Good\n');
  write('/sys/class/power_supply/bms/charge_counter', '3200000\n');
  write('/sys/class/power_supply/bms/charge_full', '4500000\n');
  write('/sys/class/power_supply/bms/charge_full_design', '4800000\n');
  write('/sys/class/power_supply/bms/battery_type', 'Li-ion\n');
  write('/sys/class/power_supply/bms/battery_cycle', '120\n');
  write('/sys/class/power_supply/battery/battery_type', 'Li-ion\n');
  write('/sys/class/power_supply/battery/battery_id', '1\n');
  write('/sys/class/power_supply/battery/battery_name', 'battery\n');
  write('/sys/class/power_supply/battery/battery_meter', 'battery\n');
  write('/sys/class/power_supply/bms/uevent', [
    'POWER_SUPPLY_NAME=bms',
    'POWER_SUPPLY_STATUS=Charging',
    'POWER_SUPPLY_PRESENT=1',
    'POWER_SUPPLY_TECHNOLOGY=Li-ion',
    'POWER_SUPPLY_CYCLE_COUNT=120',
    'POWER_SUPPLY_VOLTAGE_NOW=4200000',
    'POWER_SUPPLY_CURRENT_NOW=-420000',
    'POWER_SUPPLY_CHARGE_COUNTER=3200000',
    'POWER_SUPPLY_CAPACITY=87',
    'POWER_SUPPLY_TEMP=300',
    'POWER_SUPPLY_HEALTH=Good',
    '',
  ].join('\n'));
  write('/sys/class/power_supply/battery/uevent', [
    'POWER_SUPPLY_NAME=battery',
    'POWER_SUPPLY_STATUS=Charging',
    'POWER_SUPPLY_PRESENT=1',
    'POWER_SUPPLY_TECHNOLOGY=Li-ion',
    'POWER_SUPPLY_CYCLE_COUNT=120',
    'POWER_SUPPLY_VOLTAGE_MIN_DESIGN=4200000',
    'POWER_SUPPLY_VOLTAGE_NOW=4200000',
    'POWER_SUPPLY_CURRENT_NOW=-420000',
    'POWER_SUPPLY_CHARGE_COUNTER=3200000',
    'POWER_SUPPLY_CAPACITY=87',
    'POWER_SUPPLY_TEMP=300',
    'POWER_SUPPLY_HEALTH=Good',
    '',
  ].join('\n'));
  write('/sys/class/sensors/accelerometer_sensor/name', identity.sensorAccel + '\n');
  write('/sys/class/sensors/magnetic_sensor/name', identity.sensorMagn + '\n');
  write('/sys/class/sensors/acc_sensor/info', identity.sensorAccel + '\n');
  write('/sys/class/hw_info', identity.model + '\n');
  write('/sys/touchscreen/touch_chip_info', identity.touch + '\n');
  write('/sys/devices/platform/huawei_touch/touch_chip_info', identity.touch + '\n');
  write('/sys/module/mali/version', identity.gpu + '\n');
  write('/sys/class/kgsl/kgsl-3d0/gpu_available_frequencies', '800000000 600000000 400000000\n');
  write('/sys/bus/soc/devices/soc0/chip_name', identity.tag + ' SoC\n');
  write('/sys/bus/soc/devices/soc0/machine', identity.model + '\n');
  write('/sys/bus/soc/devices/soc0/soc_id', '1\n');
  const memoryDescriptor = describeMemory();
  const memoryGb = Math.max(1, Math.round(memoryBytes / (1024 * 1024 * 1024)));

  write('/system/build.prop', [
    'ro.product.model=Browser',
    'ro.product.manufacturer=apk.js',
    `ro.boot.hardware.ddrVendor=${memoryDescriptor.vendor}`,
    `ro.boot.ddr_type=${memoryDescriptor.type}`,
    'ro.hardware.fingerprint=apk.js',
    '',
  ].join('\n'));
  write('/proc/AllHWList/draminfo', `${memoryDescriptor.vendor} ${memoryDescriptor.type} ${memoryGb}GB\n`);
  write('/proc/ddr_rod', `${memoryDescriptor.type} ${memoryDescriptor.vendor}\n`);
  write('/proc/device-tree/memory/ddr_device_type', `${memoryDescriptor.type}\0`);
  write('/sys/bus/platform/drivers/ddr_type/ddr_type', `${memoryDescriptor.type}\n`);
  write('/sys/bus/platform/drivers/ddr_type/ddr_vendor', `${memoryDescriptor.vendor}\n`);
  write('/sys/bus/platform/drivers/ddr_type/ddr_size', `${memoryGb}GB\n`);
  write('/sys/bus/platform/drivers/ddr_type/uevent', [
    'DRIVER=ddr_type',
    `DRIVER_TYPE=${memoryDescriptor.type}`,
    `DRIVER_VENDOR=${memoryDescriptor.vendor}`,
    '',
  ].join('\n'));
  write('/sys/class/sec/sec_hw_param/ddr_info', `${memoryGb}GB ${memoryDescriptor.type} ${memoryDescriptor.vendor}\n`);
  write('/sys/class/devfreq/ddrfreq/max_freq', `${memoryDescriptor.maxFreqHz}\n`);

  const audioCodec = identity.codec;
  const audioDriverPath = '/sys/bus/i2c/drivers/' + audioCodec;
  write(audioDriverPath + '/6-0023/of_node/compatible', identity.tag + ',codec\0');
  write(audioDriverPath + '/6-0023/of_node/status', 'okay\n');
  write(audioDriverPath + '/6-0023/driver_name', audioCodec + '\n');
  write(audioDriverPath + '/6-0023/codec_name', audioCodec + '\n');
  write('/sys/bus/i2c/devices/6-0023/CID', audioCodec + '\n');
  write('/sys/bus/i2c/devices/6-0023/of_node/name', audioCodec + '\0');
  VIRTUAL_FS.mkdirs('/sys/bus/i2c/devices/i2c-6');
  write('/sys/bus/i2c/devices/i2c-6/name', 'i2c-6\n');
  write('/sys/bus/i2c/devices/i2c-6/6-0023/name', `${audioCodec}\n`);
  write('/sys/bus/i2c/devices/i2c-6/6-0023/of_node/name', `${audioCodec}\0`);
  write('/sys/bus/i2c/devices/i2c-6/6-0023/of_node/compatible', identity.tag + ',codec\0');
  VIRTUAL_FS.mkdirs('/sys/bus/i2c/devices/6-0023/of_node');
  VIRTUAL_FS.mkdirs('/sys/bus/i2c/devices/6-0023');
  write('/sys/bus/i2c/devices/6-0023/of_node/name', `${audioCodec}\0`);
  write('/sys/bus/i2c/devices/6-0023/of_node/compatible', identity.tag + ',codec\0');
  write('/sys/bus/i2c/devices/6-0023/of_node/status', 'okay\0');
  write(audioDriverPath + '/6-0023/of_node/name', audioCodec + '\n');
  write('/proc/asound/card0/codec#0', `Codec: ${audioCodec}\n`);
  write('/proc/asound/card0/codec#1', `Codec: ${audioCodec}\n`);
  write('/proc/asound/card0/pcm0p/info', `card: 0\ndevice: 0\nsubdevice: 0\nstream: PLAYBACK\nid: MultiMedia1\nname: MultiMedia1\nsubname: subdevice #0\nclass: 0\nsubclass: 0\nsubdevices_count: 1\nsubdevices_avail: 1\n`);
  write('/proc/asound/cards', ' 0 [' + soundCardId + ']: ' + identity.platform + ' - ' + identity.platform + '\n                      ' + identity.tag + ' SoC - ' + identity.soundCard + '\n');
  write('/proc/asound/devices', '  0: [ 0]   : control\n 16: [ 0- 0]: digital audio playback\n 24: [ 0- 0]: digital audio capture\n');
  write('/sys/class/sound/card0/id', identity.soundCard + '\n');

  const fingerprintDescriptor = identity.fingerprint;
  for (const driver of ['fpc1020', 'fpc1145', 'fpc1022_irq', 'goodix_fp', 'cdfinger_fp']) {
    write(`/sys/bus/platform/drivers/${driver}/uevent`, [
      `DRIVER=${driver}`,
      `MODALIAS=platform:${driver}`,
      '',
    ].join('\n'));
    write(`/sys/bus/platform/drivers/${driver}/name`, `${driver}\n`);
  }
  write('/sys/bus/platform/drivers/goodix_fp/goodix_fp.0/name', 'goodix_fp.0\n');
  write('/sys/bus/platform/drivers/mi2s/uevent', 'DRIVER=mi2s\nMODALIAS=platform:mi2s\n');
  write('/sys/bus/platform/drivers/mi2s/name', 'mi2s\n');
  VIRTUAL_FS.mkdirs(audioDriverPath);
  write(audioDriverPath + '/uevent', 'DRIVER=' + audioCodec + '\nMODALIAS=platform:' + audioCodec + '\n');
  write(audioDriverPath + '/name', audioCodec + '\n');
  for (let codecIndex = 0; codecIndex < 2; codecIndex++) {
    const dir = audioDriverPath + '/' + audioCodec + '.' + codecIndex;
    write(`${dir}/name`, `${audioCodec}\n`);
    write(`${dir}/uevent`, `DRIVER=${audioCodec}\nMODALIAS=platform:${audioCodec}\n`);
    VIRTUAL_FS.mkdirs(dir);
  }
  write('/sys/class/fingerprint/fingerprint/name', `${fingerprintDescriptor}\n`);
  write('/sys/class/fpsensor/fingerprint/module_id', `${fingerprintDescriptor}\n`);
  write('/sys/class/fpsensor/fingerprint_chip_info', `${fingerprintDescriptor}\n`);
  write('/sys/class/fpsensor/fingerprint/fingerprint_chip_info', `${fingerprintDescriptor}\n`);
  write('/sys/devices/platform/fingerprint/fingerprint_chip_info', `${fingerprintDescriptor}\n`);
  write('/sys/bus/i2c/devices/8-0025/name', `${fingerprintDescriptor}\n`);
}

function filePeerClass() {
  return peerClass(function (path) {
    this.path = typeof path === 'string' ? path : String(path ?? '');
  }, { path: '' });
}

function readCharsInto(self, buffer, offset, length) {
  if (!self || self.closed) return -1;
  const arr = buffer?.$data || buffer;
  if (!arr) return -1;
  const remaining = self.text.length - self.cursor;
  if (remaining <= 0) return -1;
  const start = offset | 0;
  const count = (length | 0) > 0 ? Math.min(length | 0, remaining) : remaining;
  for (let i = 0; i < count; i++) arr[start + i] = self.text.charCodeAt(self.cursor++);
  return count;
}

function flushFileWriter(self) {
  const text = self.buffer || '';
  self.buffer = '';
  if (!self.path) return;
  const encoded = new TextEncoder().encode(text);
  const existing = self.append ? VIRTUAL_FS.read(self.path) : null;
  if (existing) {
    const merged = new Uint8Array(existing.length + encoded.length);
    merged.set(existing, 0);
    merged.set(encoded, existing.length);
    VIRTUAL_FS.write(self.path, merged);
  } else {
    VIRTUAL_FS.write(self.path, encoded);
  }
  self.append = true;
}

JAVA_CORE_CLASSES['Ljava/io/Serializable;'] ??= nativeDef('Ljava/io/Serializable;', { super: null });
JAVA_CORE_CLASSES['Ljava/io/Closeable;'] ??= nativeDef('Ljava/io/Closeable;', { super: null });
JAVA_CORE_CLASSES['Ljava/io/InputStream;'] ??= nativeDef('Ljava/io/InputStream;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Closeable;'],
  ctor: peerClass(function () {
    this.$streamData = null;
    this.$streamCursor = 0;
    this.$streamMark = 0;
    this.$streamMarkLimit = 0;
  }),
  methods: {
    '<init>()V': (self) => { self.$streamData = null; self.$streamCursor = 0; self.$streamMark = 0; self.$streamMarkLimit = 0; },
    'read()I': (self) => {
      const data = inputStreamData(self);
      const cursor = inputStreamCursor(self);
      if (cursor >= data.length) return -1;
      self.$streamCursor = cursor + 1;
      return data[cursor];
    },
    'read([B)I': (self, [buffer]) => readInputStreamInto(self, buffer, 0, -1),
    'read([BII)I': (self, [buffer, offset, length]) => readInputStreamInto(self, buffer, offset | 0, length | 0),
    'skip(J)J': (self, [count]) => {
      const data = inputStreamData(self);
      const cursor = inputStreamCursor(self);
      const step = Math.max(0, Number(count) || 0);
      const target = Math.min(data.length, cursor + step);
      self.$streamCursor = target;
      return BigInt(target - cursor);
    },
    'available()I': (self) => Math.max(0, inputStreamData(self).length - inputStreamCursor(self)),
    'mark(I)V': (self, [limit]) => {
      self.$streamMark = inputStreamCursor(self);
      self.$streamMarkLimit = Math.max(0, Number(limit) | 0);
    },
    'reset()V': (self) => { self.$streamCursor = Math.max(0, Number(self.$streamMark) || 0); },
    'markSupported()Z': () => 1,
    'close()V': () => undefined,
  },
});
/** OutputStream 落盘：带 $targetPath 的流在 flush/close 时把缓冲写入 VIRTUAL_FS。 */
function flushOutputStreamSink(self) {
  if (!self?.$targetPath || !Array.isArray(self.$buffer)) return;
  VIRTUAL_FS.write(self.$targetPath, Uint8Array.from(self.$buffer));
  self.$buffer = [];
}

JAVA_CORE_CLASSES['Ljava/io/OutputStream;'] ??= nativeDef('Ljava/io/OutputStream;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Closeable;', 'Ljava/io/Flushable;'],
  methods: {
    'write(I)V': (self, [value]) => {
      if (!Array.isArray(self.$buffer)) self.$buffer = [];
      self.$buffer.push(value & 0xff);
    },
    'write([B)V': (self, [bytes]) => {
      if (!Array.isArray(self.$buffer)) self.$buffer = [];
      const data = bytes?.$data || bytes?._items || bytes?.items || [];
      for (const b of data) self.$buffer.push(b & 0xff);
    },
    'write([BII)V': (self, [bytes, offset, length]) => {
      if (!Array.isArray(self.$buffer)) self.$buffer = [];
      const data = bytes?.$data || bytes?._items || bytes?.items || [];
      const start = Number(offset) || 0;
      const end = start + (Number(length) || 0);
      for (let i = start; i < end && i < data.length; i += 1) self.$buffer.push(data[i] & 0xff);
    },
    'flush()V': (self) => flushOutputStreamSink(self),
    'close()V': (self) => flushOutputStreamSink(self),
  },
});
JAVA_CORE_CLASSES['Ljava/io/Flushable;'] ??= nativeDef('Ljava/io/Flushable;', { super: null });

JAVA_CORE_CLASSES['Ljava/io/File;'] = nativeDef('Ljava/io/File;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Serializable;', 'Ljava/lang/Comparable;'],
  ctor: filePeerClass(),
  methods: {
    '<init>()V': (self) => { self.path = ''; },
    '<init>(Ljava/lang/String;)V': (self, [path]) => { self.path = jsString(path); },
    '<init>(Ljava/lang/String;Ljava/lang/String;)V': (self, [parent, child], vm) => {
      const left = jsString(parent);
      const right = jsString(child);
      self.path = joinPaths(left, right);
    },
    '<init>(Ljava/io/File;Ljava/lang/String;)V': (self, [parent, child], vm) => {
      const left = parent ? (parent.path ?? vm.getField(parent, { name: 'path', type: 'Ljava/lang/String;', classDesc: 'Ljava/io/File;' })) : '';
      self.path = joinPaths(String(left ?? ''), jsString(child));
    },
    'getPath()Ljava/lang/String;': (self) => self.path,
    'getAbsolutePath()Ljava/lang/String;': (self) => VIRTUAL_FS.normalize(self.path),
    'getCanonicalPath()Ljava/lang/String;': (self) => VIRTUAL_FS.normalize(self.path),
    'getName()Ljava/lang/String;': (self) => self.path.split('/').pop() || '',
    'getParent()Ljava/lang/String;': (self) => {
      const normalized = VIRTUAL_FS.normalize(self.path);
      const idx = normalized.lastIndexOf('/');
      return idx <= 0 ? (idx === 0 ? '/' : null) : normalized.slice(0, idx);
    },
    'getParentFile()Ljava/io/File;': (self, _args, vm) => {
      const normalized = VIRTUAL_FS.normalize(self.path);
      const idx = normalized.lastIndexOf('/');
      if (idx < 0) return null;
      return wrapFilePath(vm, idx === 0 ? '/' : normalized.slice(0, idx));
    },
    'exists()Z': (self) => VIRTUAL_FS.exists(self.path),
    'isFile()Z': (self) => VIRTUAL_FS.isFile(self.path),
    'isDirectory()Z': (self) => VIRTUAL_FS.isDirectory(self.path),
    'length()J': (self) => VIRTUAL_FS.length(self.path),
    'getTotalSpace()J': (self) => BigInt(storageCapacityForPath(self.path).totalBytes),
    'getFreeSpace()J': (self) => BigInt(storageCapacityForPath(self.path).availableBytes),
    'getUsableSpace()J': (self) => BigInt(storageCapacityForPath(self.path).availableBytes),
    'mkdir()Z': (self) => VIRTUAL_FS.mkdirs(self.path),
    'mkdirs()Z': (self) => VIRTUAL_FS.mkdirs(self.path),
    'delete()Z': (self) => {
      const normalized = VIRTUAL_FS.normalize(self.path);
      VIRTUAL_FS.dirs.delete(normalized);
      return VIRTUAL_FS.files.delete(normalized);
    },
    'list()[Ljava/lang/String;': (self, _args, vm) => {
      const names = VIRTUAL_FS.list(self.path);
      if (!vm) return names;
      const array = vm.newArray('[Ljava/lang/String;', names.length, null);
      names.forEach((name, index) => { array.$data[index] = name; });
      return array;
    },
    'listFiles()[Ljava/io/File;': (self, _args, vm) => {
      const names = VIRTUAL_FS.list(self.path);
      if (!vm) return names;
      const array = vm.newArray('[Ljava/io/File;', names.length, null);
      names.forEach((name, index) => { array.$data[index] = wrapFilePath(vm, joinPaths(self.path, name)); });
      return array;
    },
    'createNewFile()Z': (self) => {
      if (VIRTUAL_FS.exists(self.path)) return false;
      VIRTUAL_FS.write(self.path, []);
      return true;
    },
    'canRead()Z': () => true,
    'canWrite()Z': () => true,
    'setReadable(Z)Z': () => true,
    'setWritable(Z)Z': () => true,
    'setLastModified(J)Z': () => true,
    'lastModified()J': () => Date.now(),
    'toString()Ljava/lang/String;': (self) => self.path,
    'equals(Ljava/lang/Object;)Z': (self, [other], vm) => {
      if (!other) return false;
      const otherPath = other.path ?? other.$fields?.get?.('Ljava/io/File;->path:Ljava/lang/String;');
      return VIRTUAL_FS.normalize(self.path) === VIRTUAL_FS.normalize(String(otherPath ?? ''));
    },
    'hashCode()I': (self) => hashString(VIRTUAL_FS.normalize(self.path)),
    'compareTo(Ljava/io/File;)I': (self, [other]) => {
      const left = VIRTUAL_FS.normalize(self.path);
      const right = VIRTUAL_FS.normalize(other?.path ?? '');
      return left < right ? -1 : left > right ? 1 : 0;
    },
  },
  staticFields: new Map([
    ['separator:Ljava/lang/String;', '/'],
    ['pathSeparator:Ljava/lang/String;', ':'],
  ]),
});

function parseUrlParts(text) {
  const raw = String(text ?? '');
  const match = /^([a-zA-Z][a-zA-Z0-9+.\-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(raw);
  if (!match) {
    return { protocol: '', authority: '', host: '', port: -1, path: raw, file: raw, query: null, fragment: null };
  }
  const protocol = match[1].toLowerCase();
  const authority = match[2] || '';
  const path = match[3] || '';
  const query = match[4] === undefined ? null : match[4];
  const fragment = match[5] === undefined ? null : match[5];
  let host = authority;
  let port = -1;
  const at = authority.lastIndexOf('@');
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  const colon = hostPort.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(hostPort.slice(colon + 1))) {
    host = hostPort.slice(0, colon);
    port = parseInt(hostPort.slice(colon + 1), 10);
  } else {
    host = hostPort;
  }
  const file = query === null ? path : `${path}?${query}`;
  return { protocol, authority, host, port, path, file, query, fragment };
}

function urlTextOf(url) {
  if (url === null || url === undefined) return '';
  if (typeof url === 'string') return url;
  if (typeof url.text === 'string') return url.text;
  return jsString(url);
}

function makeUrlConnection(vm, url) {
  const text = urlTextOf(url);
  const parts = parseUrlParts(text);
  const secure = parts.protocol === 'https';
  const object = vm.allocateRawObject(secure ? 'Ljavax/net/ssl/HttpsURLConnection;' : 'Ljava/net/HttpURLConnection;');
  object.$peer = {
    vm,
    url: text,
    parts,
    method: 'GET',
    headers: new Map(),
    connected: false,
  };
  return object;
}

JAVA_CORE_CLASSES['Ljava/net/URL;'] = nativeDef('Ljava/net/URL;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Serializable;'],
  ctor: class URLPeer {
    constructor(vm) {
      this.vm = vm;
      this.text = '';
      this.parts = parseUrlParts('');
    }
  },
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [text]) => {
      self.text = jsString(text);
      self.parts = parseUrlParts(self.text);
    },
    '<init>(Ljava/lang/String;Ljava/lang/String;ILjava/lang/String;)V': (self, [protocol, host, port, file]) => {
      const suffix = Number(port) > 0 ? `:${port | 0}` : '';
      self.text = `${jsString(protocol)}://${jsString(host)}${suffix}/${String(jsString(file)).replace(/^\/+/, '')}`;
      self.parts = parseUrlParts(self.text);
    },
    '<init>(Ljava/net/URL;Ljava/lang/String;)V': (self, [base, file]) => {
      const text = urlTextOf(base);
      self.text = jsString(file).startsWith('/')
        ? `${text.replace(/^(https?:\/\/[^/]+).*$/, '$1')}${jsString(file)}`
        : `${text.replace(/\/[^/]*$/, '/')}${jsString(file)}`;
      self.parts = parseUrlParts(self.text);
    },
    'openConnection()Ljava/net/URLConnection;': (self, _args, vm) => makeUrlConnection(vm, self),
    'openStream()Ljava/io/InputStream;': (self, _args, vm) => {
      vm.throwException('Ljava/io/IOException;', `Unable to open stream: ${self.text}`);
      return null;
    },
    'getProtocol()Ljava/lang/String;': (self) => self.parts.protocol,
    'getHost()Ljava/lang/String;': (self) => self.parts.host,
    'getAuthority()Ljava/lang/String;': (self) => self.parts.authority,
    'getPort()I': (self) => self.parts.port,
    'getDefaultPort()I': (self) => (self.parts.protocol === 'https' ? 443 : self.parts.protocol === 'http' ? 80 : -1),
    'getPath()Ljava/lang/String;': (self) => self.parts.path,
    'getFile()Ljava/lang/String;': (self) => self.parts.file,
    'getQuery()Ljava/lang/String;': (self) => self.parts.query,
    'getRef()Ljava/lang/String;': (self) => self.parts.fragment,
    'getUserInfo()Ljava/lang/String;': (self) => {
      const at = String(self.parts.authority).lastIndexOf('@');
      return at >= 0 ? self.parts.authority.slice(0, at) : null;
    },
    'toURI()Ljava/net/URI;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/net/URI;');
      object.$peer = { vm, text: self.text, parts: self.parts, $object: object };
      return object;
    },
    'toString()Ljava/lang/String;': (self) => self.text,
    'toExternalForm()Ljava/lang/String;': (self) => self.text,
    'hashCode()I': (self) => hashString(self.text),
    'equals(Ljava/lang/Object;)Z': (self, [other]) => jsString(other?.text ?? other) === self.text,
  },
});

JAVA_CORE_CLASSES['Ljava/net/URI;'] = nativeDef('Ljava/net/URI;', {
  super: 'Ljava/lang/Object;',
  ctor: class URIPeer {
    constructor(vm) {
      this.vm = vm;
      this.text = '';
      this.parts = parseUrlParts('');
    }
  },
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [text]) => {
      self.text = jsString(text);
      self.parts = parseUrlParts(self.text);
    },
    'toString()Ljava/lang/String;': (self) => self.text,
    'toASCIIString()Ljava/lang/String;': (self) => self.text,
    'toURL()Ljava/net/URL;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/net/URL;');
      object.$peer = { vm, text: self.text, parts: self.parts };
      return object;
    },
    'getScheme()Ljava/lang/String;': (self) => self.parts.protocol || null,
    'getHost()Ljava/lang/String;': (self) => self.parts.host || null,
    'getPort()I': (self) => self.parts.port,
    'getPath()Ljava/lang/String;': (self) => self.parts.path,
    'getRawPath()Ljava/lang/String;': (self) => self.parts.path,
    'getQuery()Ljava/lang/String;': (self) => self.parts.query,
    'getFragment()Ljava/lang/String;': (self) => self.parts.fragment,
    'isAbsolute()Z': (self) => !!self.parts.protocol,
    'hashCode()I': (self) => hashString(self.text),
    'equals(Ljava/lang/Object;)Z': (self, [other]) => jsString(other?.text ?? other) === self.text,
  },
});

JAVA_CORE_CLASSES['Ljava/net/URLConnection;'] = nativeDef('Ljava/net/URLConnection;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'setDoInput(Z)V': (self, [value]) => { self.doInput = !!value; },
    'setDoOutput(Z)V': (self, [value]) => { self.doOutput = !!value; },
    'getDoInput()Z': (self) => self.doInput !== false,
    'getDoOutput()Z': (self) => !!self.doOutput,
    'setUseCaches(Z)V': (self, [value]) => { self.useCaches = !!value; },
    'getUseCaches()Z': (self) => !!self.useCaches,
    'setConnectTimeout(I)V': (self, [value]) => { self.connectTimeout = value | 0; },
    'getConnectTimeout()I': (self) => self.connectTimeout | 0,
    'setReadTimeout(I)V': (self, [value]) => { self.readTimeout = value | 0; },
    'getReadTimeout()I': (self) => self.readTimeout | 0,
    'setRequestProperty(Ljava/lang/String;Ljava/lang/String;)V': (self, [key, value]) => {
      self.headers?.set(jsString(key), jsString(value));
    },
    'addRequestProperty(Ljava/lang/String;Ljava/lang/String;)V': (self, [key, value]) => {
      self.headers?.set(jsString(key), jsString(value));
    },
    'getRequestProperty(Ljava/lang/String;)Ljava/lang/String;': (self, [key]) => self.headers?.get(jsString(key)) ?? null,
    'connect()V': (_self, _args, vm) => {
      vm.throwException('Ljava/io/IOException;', 'Unable to resolve host: no network in simulator');
    },
    'disconnect()V': () => undefined,
    'getOutputStream()Ljava/io/OutputStream;': (_self, _args, vm) => {
      vm.throwException('Ljava/io/IOException;', 'Unable to resolve host: no network in simulator');
      return null;
    },
    'getInputStream()Ljava/io/InputStream;': (_self, _args, vm) => {
      vm.throwException('Ljava/io/IOException;', 'Unable to resolve host: no network in simulator');
      return null;
    },
    'getErrorStream()Ljava/io/InputStream;': () => null,
    'getHeaderField(Ljava/lang/String;)Ljava/lang/String;': (self, [key]) => self.headers?.get(jsString(key)) ?? null,
    'getHeaderFields()Ljava/util/Map;': (_self, _args, vm) => makeMap(vm),
    'getContentLength()I': () => -1,
    'getContentLengthLong()J': () => BigInt(-1),
    'getContentType()Ljava/lang/String;': () => null,
    'getContentEncoding()Ljava/lang/String;': () => null,
    'getURL()Ljava/net/URL;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/net/URL;');
      object.$peer = { vm, text: self.url || '', parts: self.parts || parseUrlParts(self.url || '') };
      return object;
    },
    'usingProxy()Z': () => false,
    'getPermission()Ljava/security/Permission;': () => null,
  },
});

JAVA_CORE_CLASSES['Ljava/net/HttpURLConnection;'] = nativeDef('Ljava/net/HttpURLConnection;', {
  super: 'Ljava/net/URLConnection;',
  methods: {
    'setRequestMethod(Ljava/lang/String;)V': (self, [method]) => { self.method = jsString(method).toUpperCase(); },
    'getRequestMethod()Ljava/lang/String;': (self) => self.method || 'GET',
    'getResponseCode()I': (_self, _args, vm) => {
      vm.throwException('Ljava/io/IOException;', 'Unable to resolve host: no network in simulator');
      return -1;
    },
    'getResponseMessage()Ljava/lang/String;': () => null,
    'getInstanceFollowRedirects()Z': (self) => self.followRedirects !== false,
    'setInstanceFollowRedirects(Z)V': (self, [value]) => { self.followRedirects = !!value; },
    'setFixedLengthStreamingMode(I)V': (self, [value]) => { self.fixedLength = value | 0; },
    'setFixedLengthStreamingMode(J)V': (self, [value]) => { self.fixedLength = Number(value) || 0; },
    'setChunkedStreamingMode(I)V': (self, [value]) => { self.chunkedLength = value | 0; },
  },
  staticFields: new Map([
    ['HTTP_OK:I', 200],
    ['HTTP_CREATED:I', 201],
    ['HTTP_NO_CONTENT:I', 204],
    ['HTTP_MOVED_PERM:I', 301],
    ['HTTP_MOVED_TEMP:I', 302],
    ['HTTP_NOT_MODIFIED:I', 304],
    ['HTTP_BAD_REQUEST:I', 400],
    ['HTTP_UNAUTHORIZED:I', 401],
    ['HTTP_FORBIDDEN:I', 403],
    ['HTTP_NOT_FOUND:I', 404],
    ['HTTP_INTERNAL_ERROR:I', 500],
  ]),
});

JAVA_CORE_CLASSES['Ljavax/net/ssl/HttpsURLConnection;'] = nativeDef('Ljavax/net/ssl/HttpsURLConnection;', {
  super: 'Ljava/net/HttpURLConnection;',
  methods: {
    'getCipherSuite()Ljava/lang/String;': () => 'TLS_AES_256_GCM_SHA384',
    'getServerCertificates()[Ljava/security/cert/Certificate;': (_self, _args, vm) =>
      vm.newArray('[Ljava/security/cert/Certificate;', 0, null),
    'getSSLSocketFactory()Ljavax/net/ssl/SSLSocketFactory;': () => null,
    'setSSLSocketFactory(Ljavax/net/ssl/SSLSocketFactory;)V': () => undefined,
    'setHostnameVerifier(Ljavax/net/ssl/HostnameVerifier;)V': () => undefined,
    'getHostnameVerifier()Ljavax/net/ssl/HostnameVerifier;': () => null,
    'setDefaultHostnameVerifier(Ljavax/net/ssl/HostnameVerifier;)V': () => undefined,
    'getDefaultHostnameVerifier()Ljavax/net/ssl/HostnameVerifier;': () => null,
  },
});

JAVA_CORE_CLASSES['Landroid/os/storage/StorageManager;'] = nativeDef('Landroid/os/storage/StorageManager;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
  }, { vm: null }),
  methods: {
    'getVolumePaths()[Ljava/lang/String;': (_self, _args, vm) => {
      const paths = storageVolumePaths();
      const array = vm.newArray('[Ljava/lang/String;', paths.length, null);
      paths.forEach((path, index) => { array.$data[index] = path; });
      return array;
    },
    'getVolumeList()[Landroid/os/storage/StorageVolume;': (_self, _args, vm) => {
      const paths = storageVolumePaths();
      const array = vm.newArray('[Landroid/os/storage/StorageVolume;', paths.length, null);
      paths.forEach((path, index) => {
        array.$data[index] = volumeForStoragePath(vm, path, { primary: index === 0 });
      });
      return array;
    },
    'getStorageVolumes()Ljava/util/List;': (_self, _args, vm) => {
      const volumes = storageVolumePaths().map((path, index) =>
        volumeForStoragePath(vm, path, { primary: index === 0 }));
      return makeList(vm, volumes);
    },
    'getPrimaryStorageVolume()Landroid/os/storage/StorageVolume;': (_self, _args, vm) =>
      volumeForStoragePath(vm, '/storage/emulated/0', { primary: true }),
    'getStorageVolume(Ljava/io/File;)Landroid/os/storage/StorageVolume;': (_self, [file], vm) => {
      const target = VIRTUAL_FS.normalize(filePathOf(file) || '/');
      const match = storageVolumePaths()
        .filter((path) => target === path || target.startsWith(path + '/'))
        .sort((left, right) => right.length - left.length)[0];
      if (match) return volumeForStoragePath(vm, match, { primary: match === '/storage/emulated/0' });
      if (target === '/data' || target.startsWith('/data/')) {
        return volumeForStoragePath(vm, '/storage/emulated/0', { primary: true });
      }
      return null;
    },
    'getVolumeState(Ljava/lang/String;)Ljava/lang/String;': () => 'mounted',
  },
});

JAVA_CORE_CLASSES['Landroid/os/storage/StorageVolume;'] = nativeDef('Landroid/os/storage/StorageVolume;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getPath()Ljava/lang/String;': (self) => self.path ?? '',
    'getPathFile()Ljava/io/File;': (self, _args, vm) => wrapFilePath(vm, self.path ?? ''),
    'getUuid()Ljava/lang/String;': (self) => self.uuid ?? null,
    'getState()Ljava/lang/String;': (self) => self.state ?? 'mounted',
    'getDescription()Ljava/lang/String;': (self) => self.description ?? '',
    'getDescription(Landroid/content/Context;)Ljava/lang/String;': (self) => self.description ?? '',
    'isPrimary()Z': (self) => (self.primary ? 1 : 0),
    'isRemovable()Z': (self) => (self.removable ? 1 : 0),
    'isEmulated()Z': (self) => (self.emulated ? 1 : 0),
    'getTotalBytes()J': (self) => BigInt(storageCapacityForPath(self.path).totalBytes),
    'getAvailableBytes()J': (self) => BigInt(storageCapacityForPath(self.path).availableBytes),
    'toString()Ljava/lang/String;': (self) => `StorageVolume:${self.path ?? ''}`,
  },
});

/** 模拟器只有 USER_SYSTEM 一个用户；initForCurrentUser 负责把它归位。 */
let environmentCurrentUser = 0;

const STANDARD_DIRECTORY_NAMES = new Set([
  'Music', 'Podcasts', 'Ringtones', 'Alarms', 'Notifications',
  'Pictures', 'Movies', 'Download', 'DCIM', 'Documents', 'Screenshots', 'Audiobooks',
]);

// 与 AOSP FileUtils 的 TYPE_* 常量保持一致，classifyExternalStorageDirectory 会返回这些值。
const EXTERNAL_DIRECTORY_TYPES = {
  Music: 2,
  Podcasts: 3,
  Ringtones: 4,
  Alarms: 5,
  Notifications: 6,
  Pictures: 7,
  Movies: 8,
  Download: 9,
  DCIM: 10,
  Documents: 11,
  Screenshots: 12,
  Audiobooks: 13,
};

/** 把 Java String[]（或 JS 数组）里的元素转成路径片段列表。 */
function fileSegments(value) {
  const raw = Array.isArray(value?.$data) ? value.$data : (Array.isArray(value) ? value : []);
  return raw.map((entry) => (entry === null || entry === undefined ? '' : jsString(entry)));
}

/** 把若干片段依次拼到基础路径上，空片段跳过（对应 AOSP Environment.buildPath）。 */
function environmentBuildPath(base, segments) {
  let path = filePathOf(base);
  for (const segment of segments) {
    const text = segment === null || segment === undefined ? '' : String(segment);
    if (!text) continue;
    path = joinPaths(path, text);
  }
  return path;
}

/** 构造 File[]（对应 Environment.buildPaths 的返回类型）。 */
function environmentFileArray(vm, paths) {
  const array = vm.newArray('[Ljava/io/File;', paths.length, null);
  paths.forEach((path, index) => {
    array.$data[index] = vm.makeFile(path);
  });
  return array;
}

/** 模拟器里 /storage/emulated/<user> 实际落在 /data/media/<user>。 */
function translateEmulatedPath(path) {
  const normalized = VIRTUAL_FS.normalize(path || '/');
  const match = /^\/storage\/emulated\/(\d+)(\/.*)?$/.exec(normalized);
  if (!match) return normalized;
  return `/data/media/${match[1]}${match[2] || ''}`;
}

JAVA_CORE_CLASSES['Landroid/os/Environment;'] = nativeDef('Landroid/os/Environment;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'initForCurrentUser()V': () => {
      environmentCurrentUser = 0;
    },
    'getExternalStorageDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, '/storage/emulated/0'),
    'getExternalStoragePublicDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [type], vm) =>
      wrapFilePath(vm, joinPaths('/storage/emulated/0', jsString(type))),
    'getDataDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data'),
    'getDataDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [volumeUuid], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid)])),
    'getDataDirectoryPath()Ljava/lang/String;': () => '/data',
    'getDataDirectoryPath(Ljava/lang/String;)Ljava/lang/String;': (_self, [volumeUuid]) =>
      environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid)]),
    'getRootDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/system'),
    'getDownloadCacheDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/cache'),
    'getStorageDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/storage'),
    'getOemDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/oem'),
    'getOdmDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/odm'),
    'getVendorDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/vendor'),
    'getProductDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/product'),
    'getProductServicesDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/product_services'),
    'getSystemExtDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/system_ext'),
    'getApexDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/apex'),
    'getExpandDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/app/expand'),
    'getUserSystemDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/system/users/${toInt(userId) >>> 0}`),
    'getUserConfigDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/misc/user/${toInt(userId) >>> 0}`),
    'getDataSystemDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/system'),
    'getDataSystemDeDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, `/data/system_de/${environmentCurrentUser}`),
    'getDataSystemDeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/system_de/${toInt(userId) >>> 0}`),
    'getDataSystemCeDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, `/data/system_ce/${environmentCurrentUser}`),
    'getDataSystemCeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/system_ce/${toInt(userId) >>> 0}`),
    'getDataMiscDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/misc'),
    'getDataMiscCeDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, `/data/misc_ce/${environmentCurrentUser}`),
    'getDataMiscCeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/misc_ce/${toInt(userId) >>> 0}`),
    'getDataMiscDeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/misc_de/${toInt(userId) >>> 0}`),
    'getDataVendorCeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/vendor_ce/${toInt(userId) >>> 0}`),
    'getDataVendorDeDirectory(I)Ljava/io/File;': (_self, [userId], vm) =>
      wrapFilePath(vm, `/data/vendor_de/${toInt(userId) >>> 0}`),
    'getDataRefProfilesDePackageDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [pkg], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data/misc/profiles/ref', [jsString(pkg)])),
    'getDataProfilesDePackageDirectory(ILjava/lang/String;)Ljava/io/File;': (_self, [userId, pkg], vm) =>
      wrapFilePath(vm, environmentBuildPath(`/data/misc_de/${toInt(userId) >>> 0}/profiles`, [jsString(pkg)])),
    'getDataAppDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [volumeUuid], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid), 'app'])),
    'getDataStagingDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [volumeUuid], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid), 'app-staging'])),
    'getDataUserCeDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [volumeUuid], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid), 'user'])),
    'getDataUserCeDirectory(Ljava/lang/String;I)Ljava/io/File;': (_self, [volumeUuid, userId], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [
        volumeUuid === null ? '' : jsString(volumeUuid), 'user', String(toInt(userId) >>> 0),
      ])),
    'getDataUserCePackageDirectory(Ljava/lang/String;ILjava/lang/String;)Ljava/io/File;': (_self, [volumeUuid, userId, pkg], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [
        volumeUuid === null ? '' : jsString(volumeUuid), 'user', String(toInt(userId) >>> 0), jsString(pkg),
      ])),
    'getDataUserDeDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [volumeUuid], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [volumeUuid === null ? '' : jsString(volumeUuid), 'user_de'])),
    'getDataUserDeDirectory(Ljava/lang/String;I)Ljava/io/File;': (_self, [volumeUuid, userId], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [
        volumeUuid === null ? '' : jsString(volumeUuid), 'user_de', String(toInt(userId) >>> 0),
      ])),
    'getDataUserDePackageDirectory(Ljava/lang/String;ILjava/lang/String;)Ljava/io/File;': (_self, [volumeUuid, userId, pkg], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data', [
        volumeUuid === null ? '' : jsString(volumeUuid), 'user_de', String(toInt(userId) >>> 0), jsString(pkg),
      ])),
    'getDataPreloadsDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/preloads'),
    'getDataPreloadsDemoDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/preloads/demo'),
    'getDataPreloadsAppsDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/preloads/apps'),
    'getDataPreloadsMediaDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/preloads/media'),
    'getDataPreloadsFileCacheDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/preloads/file_cache'),
    'getDataPreloadsFileCacheDirectory(Ljava/lang/String;)Ljava/io/File;': (_self, [pkg], vm) =>
      wrapFilePath(vm, environmentBuildPath('/data/preloads/file_cache', [jsString(pkg)])),
    'getPackageCacheDirectory()Ljava/io/File;': (_self, _args, vm) => wrapFilePath(vm, '/data/package_cache'),
    'getInternalMediaDirectories()Ljava/util/Collection;': (_self, _args, vm) =>
      makeList(vm, [vm.makeFile('/data/media'), vm.makeFile('/data/media/0')]),
    'getLegacyExternalStorageDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, '/storage/emulated/0'),
    'getLegacyExternalStorageObbDirectory()Ljava/io/File;': (_self, _args, vm) =>
      wrapFilePath(vm, '/storage/emulated/0/Android/obb'),
    'isStandardDirectory(Ljava/lang/String;)Z': (_self, [name]) => (STANDARD_DIRECTORY_NAMES.has(jsString(name)) ? 1 : 0),
    'classifyExternalStorageDirectory(Ljava/io/File;)I': (_self, [dir]) => {
      const path = VIRTUAL_FS.normalize(filePathOf(dir) || '/');
      const match = /^\/(?:storage\/emulated\/\d+|storage\/[^/]+|mnt\/media_rw\/[^/]+|mnt\/extsd)(?:\/(.*))?$/.exec(path);
      if (!match) return 0;
      const relative = (match[1] || '').split('/')[0];
      if (!relative) return 1;
      return EXTERNAL_DIRECTORY_TYPES[relative] ?? 1;
    },
    'buildExternalStorageAndroidDataDirs()[Ljava/io/File;': (_self, _args, vm) =>
      environmentFileArray(vm, ['/storage/emulated/0/Android/data']),
    'buildExternalStorageAndroidObbDirs()[Ljava/io/File;': (_self, _args, vm) =>
      environmentFileArray(vm, ['/storage/emulated/0/Android/obb']),
    'buildExternalStorageAppDataDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [pkg], vm) =>
      environmentFileArray(vm, [environmentBuildPath('/storage/emulated/0/Android/data', [jsString(pkg)])]),
    'buildExternalStorageAppMediaDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [pkg], vm) =>
      environmentFileArray(vm, [environmentBuildPath('/storage/emulated/0/Android/media', [jsString(pkg)])]),
    'buildExternalStorageAppObbDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [pkg], vm) =>
      environmentFileArray(vm, [environmentBuildPath('/storage/emulated/0/Android/obb', [jsString(pkg)])]),
    'buildExternalStorageAppFilesDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [pkg], vm) =>
      environmentFileArray(vm, [environmentBuildPath('/storage/emulated/0/Android/data', [jsString(pkg), 'files'])]),
    'buildExternalStorageAppCacheDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [pkg], vm) =>
      environmentFileArray(vm, [environmentBuildPath('/storage/emulated/0/Android/data', [jsString(pkg), 'cache'])]),
    'buildExternalStoragePublicDirs(Ljava/lang/String;)[Ljava/io/File;': (_self, [type], vm) =>
      environmentFileArray(vm, [joinPaths('/storage/emulated/0', jsString(type))]),
    'isExternalStorageLegacy()Z': () => 0,
    'isExternalStorageLegacy(Ljava/io/File;)Z': () => 0,
    'isExternalStorageManager()Z': () => 0,
    'isExternalStorageManager(Ljava/io/File;)Z': () => 0,
    'setUserRequired(Z)V': () => undefined,
    'buildPath(Ljava/io/File;[Ljava/lang/String;)Ljava/io/File;': (_self, [base, segments], vm) =>
      wrapFilePath(vm, environmentBuildPath(base, fileSegments(segments))),
    'buildPaths([Ljava/io/File;[Ljava/lang/String;)[Ljava/io/File;': (_self, [bases, segments], vm) => {
      const baseList = Array.isArray(bases?.$data) ? bases.$data : (Array.isArray(bases) ? bases : []);
      const parts = fileSegments(segments);
      return environmentFileArray(vm, baseList.map((base) => environmentBuildPath(base, parts)));
    },
    'maybeTranslateEmulatedPathToInternal(Ljava/io/File;)Ljava/io/File;': (_self, [file], vm) =>
      wrapFilePath(vm, translateEmulatedPath(filePathOf(file))),
    'getExternalStorageState()Ljava/lang/String;': () => 'mounted',
    'getExternalStorageState(Ljava/io/File;)Ljava/lang/String;': () => 'mounted',
    'getStorageState(Ljava/io/File;)Ljava/lang/String;': () => 'mounted',
    'isExternalStorageEmulated()Z': () => 1,
    'isExternalStorageEmulated(Ljava/io/File;)Z': () => 1,
    'isExternalStorageRemovable()Z': () => 0,
    'isExternalStorageRemovable(Ljava/io/File;)Z': () => 0,
  },
  staticFields: new Map([
    ['MEDIA_MOUNTED:Ljava/lang/String;', 'mounted'],
    ['MEDIA_UNMOUNTED:Ljava/lang/String;', 'unmounted'],
    ['MEDIA_REMOVED:Ljava/lang/String;', 'removed'],
    ['MEDIA_BAD_REMOVAL:Ljava/lang/String;', 'bad_removal'],
    ['MEDIA_SHARED:Ljava/lang/String;', 'shared'],
    ['MEDIA_CHECKING:Ljava/lang/String;', 'checking'],
    ['MEDIA_UNMOUNTABLE:Ljava/lang/String;', 'unmountable'],
    ['MEDIA_EJECTING:Ljava/lang/String;', 'ejecting'],
    ['DIRECTORY_MUSIC:Ljava/lang/String;', '/storage/emulated/0/Music'],
    ['DIRECTORY_PODCASTS:Ljava/lang/String;', '/storage/emulated/0/Podcasts'],
    ['DIRECTORY_RINGTONES:Ljava/lang/String;', '/storage/emulated/0/Ringtones'],
    ['DIRECTORY_ALARMS:Ljava/lang/String;', '/storage/emulated/0/Alarms'],
    ['DIRECTORY_NOTIFICATIONS:Ljava/lang/String;', '/storage/emulated/0/Notifications'],
    ['DIRECTORY_PICTURES:Ljava/lang/String;', '/storage/emulated/0/Pictures'],
    ['DIRECTORY_MOVIES:Ljava/lang/String;', '/storage/emulated/0/Movies'],
    ['DIRECTORY_DOWNLOADS:Ljava/lang/String;', '/storage/emulated/0/Download'],
    ['DIRECTORY_DCIM:Ljava/lang/String;', '/storage/emulated/0/DCIM'],
    ['DIRECTORY_DOCUMENTS:Ljava/lang/String;', '/storage/emulated/0/Documents'],
    ['DIRECTORY_SCREENSHOTS:Ljava/lang/String;', '/storage/emulated/0/Screenshots'],
    ['DIRECTORY_AUDIOBOOKS:Ljava/lang/String;', '/storage/emulated/0/Audiobooks'],
  ]),
});

JAVA_CORE_CLASSES['Landroid/os/StatFs;'] = nativeDef('Landroid/os/StatFs;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.path = '/data';
  }, { path: '/data' }),
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [path]) => {
      self.path = jsString(path) || '/data';
    },
    '<init>(Ljava/io/File;)V': (self, [file]) => {
      self.path = filePathOf(file) || '/data';
    },
    'restat(Ljava/lang/String;)V': (self, [path]) => {
      self.path = jsString(path) || self.path;
    },
    'restat(Ljava/io/File;)V': (self, [file]) => {
      self.path = filePathOf(file) || self.path;
    },
    'getBlockSize()I': () => STORAGE_BLOCK_SIZE,
    'getBlockSizeLong()J': () => BigInt(STORAGE_BLOCK_SIZE),
    'getBlockCount()I': (self) => Math.floor(storageCapacityForPath(self.path).totalBytes / STORAGE_BLOCK_SIZE),
    'getBlockCountLong()J': (self) => BigInt(Math.floor(storageCapacityForPath(self.path).totalBytes / STORAGE_BLOCK_SIZE)),
    'getFreeBlocks()I': (self) => Math.floor(storageCapacityForPath(self.path).availableBytes / STORAGE_BLOCK_SIZE),
    'getFreeBlocksLong()J': (self) => BigInt(Math.floor(storageCapacityForPath(self.path).availableBytes / STORAGE_BLOCK_SIZE)),
    'getAvailableBlocks()I': (self) => Math.floor(storageCapacityForPath(self.path).availableBytes / STORAGE_BLOCK_SIZE),
    'getAvailableBlocksLong()J': (self) => BigInt(Math.floor(storageCapacityForPath(self.path).availableBytes / STORAGE_BLOCK_SIZE)),
    'getFreeBytes()J': (self) => BigInt(storageCapacityForPath(self.path).availableBytes),
    'getAvailableBytes()J': (self) => BigInt(storageCapacityForPath(self.path).availableBytes),
    'getTotalBytes()J': (self) => BigInt(storageCapacityForPath(self.path).totalBytes),
  },
});

JAVA_CORE_CLASSES['Ljava/io/FileInputStream;'] = nativeDef('Ljava/io/FileInputStream;', {
  super: 'Ljava/io/InputStream;',
  ctor: peerClass(function () { this.data = new Uint8Array(0); this.cursor = 0; }, { data: null, cursor: 0 }),
  methods: {
    '<init>(Ljava/io/File;)V': (self, [file]) => { resetStream(self, file?.path); },
    '<init>(Ljava/lang/String;)V': (self, [path]) => { resetStream(self, jsString(path)); },
    'read()I': (self) => (self.cursor < self.data.length ? self.data[self.cursor++] : -1),
    'read([B)I': (self, [buffer]) => readIntoBuffer(self, buffer),
    'read([BII)I': (self, [buffer, offset, length]) => readIntoBuffer(self, buffer, offset | 0, length | 0),
    'available()I': (self) => Math.max(0, self.data.length - self.cursor),
    'skip(J)J': (self, [count]) => { const step = Math.max(0, Number(count) || 0); self.cursor = Math.min(self.data.length, self.cursor + step); return step; },
    'close()V': (self) => { self.data = new Uint8Array(0); },
    'getChannel()Ljava/nio/channels/FileChannel;': (self, _args, vm) => makeFileChannel(vm, self.path),
  },
});

JAVA_CORE_CLASSES['Ljava/io/FileOutputStream;'] = nativeDef('Ljava/io/FileOutputStream;', {
  super: 'Ljava/io/OutputStream;',
  ctor: peerClass(function () { this.path = ''; this.chunks = []; }, { path: '', chunks: [] }),
  methods: {
    '<init>(Ljava/io/File;)V': (self, [file]) => { self.path = file?.path ?? ''; self.chunks = []; },
    '<init>(Ljava/io/File;Z)V': (self, [file, append]) => { self.path = file?.path ?? ''; self.chunks = append && VIRTUAL_FS.read(self.path) ? [VIRTUAL_FS.read(self.path)] : []; },
    '<init>(Ljava/lang/String;)V': (self, [path]) => { self.path = jsString(path); self.chunks = []; },
    '<init>(Ljava/lang/String;Z)V': (self, [path, append]) => { self.path = jsString(path); self.chunks = append && VIRTUAL_FS.read(self.path) ? [VIRTUAL_FS.read(self.path)] : []; },
    'write(I)V': (self, [byte]) => { self.chunks.push(Uint8Array.of(byte & 0xff)); },
    'write([B)V': (self, [buffer]) => { self.chunks.push(Uint8Array.from(buffer?.$data ?? buffer ?? [])); },
    'write([BII)V': (self, [buffer, offset, length]) => {
      const data = Uint8Array.from(buffer?.$data ?? buffer ?? []);
      self.chunks.push(data.subarray(offset | 0, (offset | 0) + (length | 0)));
    },
    'flush()V': (self) => flushOutput(self),
    'close()V': (self) => flushOutput(self),
    'getFD()Ljava/io/FileDescriptor;': (self) => fileDescriptorOf(self.path),
    'getChannel()Ljava/nio/channels/FileChannel;': (self, _args, vm) => makeFileChannel(vm, self.path),
  },
});

JAVA_CORE_CLASSES['Ljava/io/RandomAccessFile;'] = nativeDef('Ljava/io/RandomAccessFile;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Closeable;'],
  ctor: peerClass(function () { this.path = ''; this.data = new Uint8Array(0); this.cursor = 0; }, { path: '', data: null, cursor: 0 }),
  methods: {
    '<init>(Ljava/io/File;Ljava/lang/String;)V': (self, [file]) => { openRandom(self, file?.path); },
    '<init>(Ljava/lang/String;Ljava/lang/String;)V': (self, [path]) => { openRandom(self, jsString(path)); },
    'length()J': (self) => self.data.length,
    'seek(J)V': (self, [position]) => { self.cursor = Math.max(0, Number(position) || 0); },
    'getFilePointer()J': (self) => self.cursor,
    'read()I': (self) => (self.cursor < self.data.length ? self.data[self.cursor++] : -1),
    'read([B)I': (self, [buffer]) => readIntoBuffer(self, buffer),
    'read([BII)I': (self, [buffer, offset, length]) => readIntoBuffer(self, buffer, offset | 0, length | 0),
    'readFully([B)V': (self, [buffer]) => { readIntoBuffer(self, buffer); },
    'readFully([BII)V': (self, [buffer, offset, length]) => { readIntoBuffer(self, buffer, offset | 0, length | 0); },
    'readLine()Ljava/lang/String;': (self) => {
      if (self.cursor >= self.data.length) return null;
      let end = self.cursor;
      while (end < self.data.length && self.data[end] !== 0x0a && self.data[end] !== 0x0d) end += 1;
      const line = utf8Decode(self.data.subarray(self.cursor, end));
      while (end < self.data.length && (self.data[end] === 0x0a || self.data[end] === 0x0d)) end += 1;
      self.cursor = end;
      return line;
    },
    'write(I)V': (self, [byte]) => { writeRandom(self, self.cursor, Uint8Array.of(byte & 0xff)); self.cursor += 1; },
    'write([B)V': (self, [buffer]) => { const data = Uint8Array.from(buffer?.$data ?? buffer ?? []); writeRandom(self, self.cursor, data); self.cursor += data.length; },
    'write([BII)V': (self, [buffer, offset, length]) => {
      const data = Uint8Array.from(buffer?.$data ?? buffer ?? []).subarray(offset | 0, (offset | 0) + (length | 0));
      writeRandom(self, self.cursor, data);
      self.cursor += data.length;
    },
    'setLength(J)V': (self, [length]) => {
      const size = Math.max(0, Number(length) || 0);
      const next = new Uint8Array(size);
      next.set(self.data.subarray(0, Math.min(size, self.data.length)));
      self.data = next;
      randomFiles.set(VIRTUAL_FS.normalize(self.path), next);
    },
    'close()V': (self) => { randomFiles.set(VIRTUAL_FS.normalize(self.path), self.data); VIRTUAL_FS.write(self.path, self.data); },
    'getFD()Ljava/io/FileDescriptor;': (self) => fileDescriptorOf(self.path),
  },
});

JAVA_CORE_CLASSES['Ljava/io/FileDescriptor;'] = nativeDef('Ljava/io/FileDescriptor;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (path) { this.path = path ?? ''; }, { path: '' }),
  methods: {
    'valid()Z': () => true,
    'sync()V': () => undefined,
  },
  staticFields: new Map([
    ['in:Ljava/io/FileDescriptor;', null],
    ['out:Ljava/io/FileDescriptor;', null],
    ['err:Ljava/io/FileDescriptor;', null],
  ]),
});

const randomFiles = new Map();

function hashString(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return hash;
}

function joinPaths(parent, child) {
  const left = String(parent ?? '');
  const right = String(child ?? '');
  if (!left) return right;
  if (!right) return left;
  return left.endsWith('/') ? left + right : `${left}/${right}`;
}

function wrapFilePath(vm, path) {
  const object = vm.allocateRawObject('Ljava/io/File;');
  object.$peer = { path };
  return object;
}

function fileDescriptorOf(path) {
  return { $descriptor: 'Ljava/io/FileDescriptor;', path };
}

function resetStream(self, path) {
  const data = VIRTUAL_FS.read(String(path ?? ''));
  self.data = data ? Uint8Array.from(data) : new Uint8Array(0);
  self.cursor = 0;
}

function openRandom(self, path) {
  self.path = String(path ?? '');
  const normalized = VIRTUAL_FS.normalize(self.path);
  const cached = randomFiles.get(normalized);
  self.data = cached ? Uint8Array.from(cached) : (VIRTUAL_FS.read(self.path) ? Uint8Array.from(VIRTUAL_FS.read(self.path)) : new Uint8Array(0));
  randomFiles.set(normalized, self.data);
  self.cursor = 0;
}

function writeRandom(self, position, chunk) {
  const start = Math.max(0, position | 0);
  const needed = start + chunk.length;
  if (needed > self.data.length) {
    const next = new Uint8Array(needed);
    next.set(self.data);
    self.data = next;
  }
  self.data.set(chunk, start);
  randomFiles.set(VIRTUAL_FS.normalize(self.path), self.data);
  VIRTUAL_FS.write(self.path, self.data);
}

/** InputStream 的底层字节来源：兼容 FileInputStream 的 data/cursor 与 openInputStream 的 bytes/offset。 */
function inputStreamData(self) {
  if (self.$streamData instanceof Uint8Array) return self.$streamData;
  const raw = self.data instanceof Uint8Array ? self.data
    : self.bytes instanceof Uint8Array ? self.bytes
      : self.$bytes instanceof Uint8Array ? self.$bytes : null;
  self.$streamData = raw || new Uint8Array(0);
  return self.$streamData;
}

/** 读取并缓存 InputStream 的当前读取位置。 */
function inputStreamCursor(self) {
  if (typeof self.$streamCursor !== 'number' || !Number.isFinite(self.$streamCursor)) {
    const cursor = Number.isFinite(self.cursor) ? self.cursor : (Number.isFinite(self.offset) ? self.offset : 0);
    self.$streamCursor = Math.max(0, cursor | 0);
  }
  return self.$streamCursor;
}

/** read([B) / read([BII) 的真实实现：写入调用方数组并返回读取字节数（EOF 返回 -1）。 */
function readInputStreamInto(self, buffer, offset = 0, length = -1) {
  if (buffer === null || buffer === undefined) throw new Error('NullPointerException: buffer');
  const target = buffer?.$data || buffer?._items || buffer?.items || buffer;
  if (!target) return -1;
  const start = Math.max(0, offset | 0);
  const size = length < 0 ? target.length - start : Math.max(0, length | 0);
  if (size === 0) return 0;
  const data = inputStreamData(self);
  let cursor = inputStreamCursor(self);
  let count = 0;
  for (let i = 0; i < size && cursor < data.length; i += 1) {
    target[start + i] = data[cursor++];
    count += 1;
  }
  self.$streamCursor = cursor;
  return count > 0 ? count : -1;
}

function readIntoBuffer(self, buffer, offset = 0, length = -1) {
  const target = buffer?.$data ?? buffer;
  if (!target) return 0;
  const size = length < 0 ? target.length - offset : length;
  let count = 0;
  for (let i = 0; i < size && self.cursor < self.data.length; i++) {
    target[offset + i] = self.data[self.cursor++];
    count++;
  }
  return count || -1;
}

function flushOutput(self) {
  if (!self.path) return;
  const total = self.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of self.chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  VIRTUAL_FS.write(self.path, merged);
  self.chunks = [];
}

export { VIRTUAL_FS, wrapFilePath, joinPaths, seedHardwareFs, readFsText, inputStreamData, inputStreamCursor, readInputStreamInto };

JAVA_CORE_CLASSES['Ljava/util/UUID;'] = nativeDef('Ljava/util/UUID;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.text = '00000000-0000-0000-0000-000000000000';
  }, { text: '' }),
  methods: {
    '<init>(JJ)V': (self) => {
      const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
      self.text = [hex(), hex(), '-' + hex(), '-' + hex(), '-' + hex(), '-' + hex() + hex() + hex()].join('');
      self.text = self.text.replace(/^-/, '');
    },
    'randomUUID()Ljava/util/UUID;': null,
    'toString()Ljava/lang/String;': (self) => self.text,
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (other && other.$peer ? other.$peer.text === self.text : false),
    'hashCode()I': (self) => {
      let hash = 0;
      for (let i = 0; i < self.text.length; i++) hash = (Math.imul(hash, 31) + self.text.charCodeAt(i)) | 0;
      return hash;
    },
  },
  staticMethods: {
    'randomUUID()Ljava/util/UUID;': (_self, _args, vm) => {
      const definition = vm.registry.resolve('Ljava/util/UUID;');
      const object = vm.allocateObject(definition);
      const hex = (n) => Math.floor(Math.random() * Math.pow(16, n)).toString(16).padStart(n, '0');
      object.$peer = {
        text: `${hex(8)}-${hex(4)}-4${hex(3)}-${hex(4)}-${hex(4)}${hex(8)}`,
      };
      return object;
    },
    'fromString(Ljava/lang/String;)Ljava/util/UUID;': (_self, [text], vm) => {
      const definition = vm.registry.resolve('Ljava/util/UUID;');
      const object = vm.allocateObject(definition);
      object.$peer = { text: jsString(text) };
      return object;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/regex/Pattern;'] = nativeDef('Ljava/util/regex/Pattern;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'compile(Ljava/lang/String;)Ljava/util/regex/Pattern;': (_self, [regex], vm) => makeRegexPattern(vm, regex, 0),
    'compile(Ljava/lang/String;I)Ljava/util/regex/Pattern;': (_self, [regex, flags], vm) => makeRegexPattern(vm, regex, flags | 0),
    'matches(Ljava/lang/String;Ljava/lang/CharSequence;)Z': (_self, [regex, input]) => {
      try { return new RegExp(`^(?:${jsString(regex)})$`).test(jsString(input)); } catch { return false; }
    },
    'quote(Ljava/lang/String;)Ljava/lang/String;': (_self, [input]) => jsString(input).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  },
  methods: {
    'matcher(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;': (self, [input], vm) => makeRegexMatcher(vm, self.regex, jsString(input)),
    'split(Ljava/lang/CharSequence;)[Ljava/lang/String;': (self, [input], vm) => {
      const parts = javaSplit(jsString(input), self.regex || '', 0);
      return vm.newArray('[Ljava/lang/String;', parts.length, parts);
    },
    'split(Ljava/lang/CharSequence;I)[Ljava/lang/String;': (self, [input, limit], vm) => {
      const parts = javaSplit(jsString(input), self.regex || '', toInt(limit));
      return vm.newArray('[Ljava/lang/String;', parts.length, parts);
    },
    'pattern()Ljava/lang/String;': (self) => self.regex || '',
    'toString()Ljava/lang/String;': (self) => self.regex || '',
    'flags()I': (self) => self.flags | 0,
  },
});

JAVA_CORE_CLASSES['Ljava/util/regex/Matcher;'] = nativeDef('Ljava/util/regex/Matcher;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'matches()Z': (self) => {
      self.last = String(self.input ?? '').match(new RegExp(`^(?:${self.regex})$`));
      self.groups = self.last;
      return !!self.last;
    },
    'find()Z': (self) => {
      const re = new RegExp(self.regex, 'g');
      re.lastIndex = self.cursor | 0;
      const m = re.exec(String(self.input ?? ''));
      if (!m) { self.last = null; self.cursor = String(self.input ?? '').length; return false; }
      self.last = m;
      self.cursor = m.index + (m[0].length || 1);
      return true;
    },
    'group()Ljava/lang/String;': (self) => (self.last ? (self.last[0] ?? '') : null),
    'group(I)Ljava/lang/String;': (self, [index]) => (self.last ? (self.last[index | 0] ?? null) : null),
    'groupCount()I': (self) => (self.last ? Math.max(0, self.last.length - 1) : 0),
    'start()I': (self) => (self.last ? self.last.index : -1),
    'end()I': (self) => (self.last ? self.last.index + (self.last[0]?.length ?? 0) : -1),
    'reset()Ljava/util/regex/Matcher;': (self) => { self.cursor = 0; self.last = null; return self.object ?? null; },
    'reset(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;': (self, [input]) => { self.input = jsString(input); self.cursor = 0; self.last = null; return self.object ?? null; },
    'replaceAll(Ljava/lang/String;)Ljava/lang/String;': (self, [replacement]) => String(self.input ?? '').replace(new RegExp(self.regex, 'g'), (jsString(replacement) || '').replace(/\$(\d)/g, '$$$$$1')),
    'replaceFirst(Ljava/lang/String;)Ljava/lang/String;': (self, [replacement]) => String(self.input ?? '').replace(new RegExp(self.regex), (jsString(replacement) || '').replace(/\$(\d)/g, '$$$$$1')),
  },
});

function makeRegexPattern(vm, regex, flags) {
  const object = vm.allocateRawObject('Ljava/util/regex/Pattern;');
  object.$peer = { regex: jsString(regex), flags: flags | 0 };
  return object;
}

function makeRegexMatcher(vm, regex, input) {
  const object = vm.allocateRawObject('Ljava/util/regex/Matcher;');
  object.$peer = { regex: regex || '', input: input ?? '', cursor: 0, last: null };
  return object;
}

function unboxJavaValue(value) {
  if (!value || typeof value !== 'object') return value;
  const peer = value.$peer || null;
  if (peer && Object.prototype.hasOwnProperty.call(peer, 'value')) return peer.value;
  const fields = value.$fields;
  if (fields && typeof fields.get === 'function') {
    for (const key of ['value:I', 'value:J', 'value:D', 'value:F', 'value:S', 'value:B', 'value:C']) {
      if (fields.has(key)) return fields.get(key);
    }
  }
  return value;
}

/** 按 Java Formatter 语法处理 %[index$][flags][width][.precision]conversion。 */
function formatJavaString(format, args, vm) {
  const values = Array.isArray(args) ? args : (isJavaArray(args) ? args.$data : []);
  let index = 0;
  let previous = -1;
  const text = jsString(format);
  return text.replace(/%(\d+\$)?([-#+ 0,(<]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g, (match, positional, flags, widthText, precisionText, type) => {
    if (type === '%') return '%';
    if (type === 'n') return '\n';
    const flag = flags || '';
    const at = flag.includes('<') ? (previous >= 0 ? previous : 0) : (positional ? parseInt(positional, 10) - 1 : index++);
    previous = at;
    const value = unboxJavaValue(values[at]);
    const width = widthText ? parseInt(widthText, 10) : 0;
    const precision = precisionText === undefined ? undefined : Math.min(100, parseInt(precisionText, 10));
    const raw = value === null || value === undefined ? null : value;
    let body;
    let negative = false;
    if (type === 'd' || type === 'i') {
      let digits = typeof raw === 'bigint' ? raw.toString() : String(Math.trunc(Number(raw) || 0));
      negative = digits.startsWith('-');
      if (negative) digits = digits.slice(1);
      if (precision !== undefined) digits = digits.padStart(precision, '0');
      if (flag.includes(',')) digits = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      body = (negative ? '-' : (flag.includes('+') ? '+' : (flag.includes(' ') ? ' ' : ''))) + digits;
    } else if (type === 'f' || type === 'F') {
      const number = Number(raw) || 0;
      negative = number < 0;
      body = Math.abs(number).toFixed(precision === undefined ? 6 : precision);
      if (flag.includes(',')) {
        const [intPart, frac] = body.split('.');
        body = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? '.' + frac : '');
      }
      body = (negative ? '-' : (flag.includes('+') ? '+' : (flag.includes(' ') ? ' ' : ''))) + body;
    } else if (type === 'e' || type === 'E') {
      const number = Number(raw) || 0;
      negative = number < 0;
      body = Math.abs(number).toExponential(precision === undefined ? 6 : precision);
      if (type === 'E') body = body.toUpperCase();
      body = (negative ? '-' : (flag.includes('+') ? '+' : (flag.includes(' ') ? ' ' : ''))) + body;
    } else if (type === 'x' || type === 'X' || type === 'o') {
      const digits = typeof raw === 'bigint' ? raw.toString(16) : (Number(raw) || 0).toString(16);
      body = digits;
      if (type === 'X') body = body.toUpperCase();
      if (precision !== undefined) body = body.padStart(precision, '0');
      if (flag.includes('#')) body = (type === 'o' ? '0' : (type === 'X' ? '0X' : '0x')) + body;
    } else if (type === 'b' || type === 'B') {
      const bool = raw === null ? 'false' : (typeof raw === 'boolean' ? String(raw) : 'true');
      body = type === 'B' ? bool.toUpperCase() : bool;
    } else if (type === 'c' || type === 'C') {
      body = typeof raw === 'number' ? String.fromCharCode(raw) : String(jsString(raw) ?? '').charAt(0);
      if (type === 'C') body = body.toUpperCase();
    } else if (type === 'h' || type === 'H') {
      body = (typeof raw === 'bigint' ? raw.toString(16) : (Number(raw) || 0).toString(16));
      if (type === 'H') body = body.toUpperCase();
    } else {
      body = javaValueToString(raw, vm);
      if (precision !== undefined) body = body.slice(0, precision);
      if (type === 'S') body = body.toUpperCase();
    }
    if (width <= body.length) return body;
    const pad = width - body.length;
    if (flag.includes('-')) return body + ' '.repeat(pad);
    if (flag.includes('0') && !negative) return body.slice(0, 1) === '-' ? '-' + '0'.repeat(pad) + body.slice(1) : body.padStart(width, '0');
    if (flag.includes('0') && negative) return '-' + '0'.repeat(pad) + body.slice(1);
    return ' '.repeat(pad) + body;
  });
}

/** %s / String.valueOf：覆写了 toString 的 Java 对象必须走它。 */
function javaValueToString(value, vm) {
  if (value === null || value === undefined) return 'null';
  if (vm && isJavaObject(value) && classOverridesMethod(vm, value, 'toString', '()Ljava/lang/String;')) {
    try {
      return jsString(vm.invokeByName('toString', '()Ljava/lang/String;', value, []));
    } catch (error) {
      // toString 抛错时退回普通字符串化。
    }
  }
  return jsString(value);
}

export { formatJavaString };

// ---- java.lang.Long 扩展（真实 64 位语义，全部基于 BigInt） ----
Object.assign(JAVA_CORE_CLASSES['Ljava/lang/Long;'].staticMethods, {});
const LONG_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Long;'].staticMethods;
const LONG_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Long;'].methods;
LONG_STATIC.set('toString(JI)Ljava/lang/String;', (_self, [value, radix]) => toLong(value).toString(toInt(radix) || 10));
LONG_STATIC.set('toUnsignedString(JI)Ljava/lang/String;', (_self, [value, radix]) => BigInt.asUintN(64, toLong(value)).toString(toInt(radix) || 10));
LONG_STATIC.set('toUnsignedString(J)Ljava/lang/String;', (_self, [value]) => BigInt.asUintN(64, toLong(value)).toString(10));
LONG_STATIC.set('toHexString(J)Ljava/lang/String;', (_self, [value]) => BigInt.asUintN(64, toLong(value)).toString(16));
LONG_STATIC.set('toOctalString(J)Ljava/lang/String;', (_self, [value]) => BigInt.asUintN(64, toLong(value)).toString(8));
LONG_STATIC.set('toBinaryString(J)Ljava/lang/String;', (_self, [value]) => BigInt.asUintN(64, toLong(value)).toString(2));
LONG_STATIC.set('parseLong(Ljava/lang/String;I)J', (_self, [text, radix], vm) => parseIntegerText(vm, jsString(text), toInt(radix), false, 64));
LONG_STATIC.set('parseUnsignedLong(Ljava/lang/String;I)J', (_self, [text, radix], vm) => parseIntegerText(vm, jsString(text), toInt(radix), true, 64));
LONG_STATIC.set('parseUnsignedLong(Ljava/lang/String;)J', (_self, [text], vm) => parseIntegerText(vm, jsString(text), 10, true, 64));
LONG_STATIC.set('valueOf(Ljava/lang/String;I)Ljava/lang/Long;', (_self, [text, radix], vm) =>
  vm.wrapPeer({ value: parseIntegerText(vm, jsString(text), toInt(radix), false, 64), constructor: { $descriptor: 'Ljava/lang/Long;' } }));
LONG_STATIC.set('valueOf(Ljava/lang/String;)Ljava/lang/Long;', (_self, [text], vm) =>
  vm.wrapPeer({ value: parseIntegerText(vm, jsString(text), 10, false, 64), constructor: { $descriptor: 'Ljava/lang/Long;' } }));
LONG_STATIC.set('decode(Ljava/lang/String;)Ljava/lang/Long;', (_self, [text], vm) => {
  const raw = String(jsString(text) ?? '').trim();
  let radix = 10;
  let digits = raw;
  if (/^[+-]?0[xX]/.test(raw)) {
    radix = 16;
    digits = raw.replace(/^([+-]?)0[xX]/, '$1');
  } else if (/^[+-]?#/.test(raw)) {
    radix = 16;
    digits = raw.replace(/^([+-]?)#/, '$1');
  } else if (/^[+-]?0[0-7]+$/.test(raw)) {
    radix = 8;
    digits = raw.replace(/^([+-]?)0/, '$1');
  }
  const value = parseIntegerText(vm, digits, radix, false, 64);
  return vm.wrapPeer({ value, constructor: { $descriptor: 'Ljava/lang/Long;' } });
});
LONG_STATIC.set('hashCode(J)I', (_self, [value]) => Number(BigInt.asIntN(32, toLong(value) ^ (toLong(value) >> 32n))));
LONG_STATIC.set('compare(JJ)I', (_self, [left, right]) => compareLong(toLong(left), toLong(right)));
LONG_STATIC.set('compareUnsigned(JJ)I', (_self, [left, right]) => compareLong(BigInt.asUintN(64, toLong(left)), BigInt.asUintN(64, toLong(right))));
LONG_STATIC.set('divideUnsigned(JJ)J', (_self, [left, right]) => (toLong(right) === 0n ? 0n : BigInt.asUintN(64, toLong(left)) / BigInt.asUintN(64, toLong(right))));
LONG_STATIC.set('remainderUnsigned(JJ)J', (_self, [left, right]) => (toLong(right) === 0n ? 0n : BigInt.asUintN(64, toLong(left)) % BigInt.asUintN(64, toLong(right))));
LONG_STATIC.set('highestOneBit(J)J', (_self, [value]) => {
  let bits = BigInt.asUintN(64, toLong(value));
  if (bits === 0n) return 0n;
  let shift = 0n;
  while ((bits >> 1n) > 0n) {
    bits >>= 1n;
    shift += 1n;
  }
  return 1n << shift;
});
LONG_STATIC.set('lowestOneBit(J)J', (_self, [value]) => {
  const bits = BigInt.asUintN(64, toLong(value));
  return bits === 0n ? 0n : bits & -bits;
});
LONG_STATIC.set('numberOfLeadingZeros(J)I', (_self, [value]) => {
  const bits = BigInt.asUintN(64, toLong(value));
  if (bits === 0n) return 64;
  return 64 - (bits.toString(2).length);
});
LONG_STATIC.set('numberOfTrailingZeros(J)I', (_self, [value]) => {
  const bits = BigInt.asUintN(64, toLong(value));
  if (bits === 0n) return 64;
  return bits.toString(2).replace(/0+$/, '').length === 64 ? 0 : 64 - bits.toString(2).replace(/0+$/, '').length;
});
LONG_STATIC.set('reverse(J)J', (_self, [value]) => {
  let bits = BigInt.asUintN(64, toLong(value));
  let result = 0n;
  for (let index = 0; index < 64; index++) {
    result = (result << 1n) | (bits & 1n);
    bits >>= 1n;
  }
  return BigInt.asIntN(64, result);
});
LONG_STATIC.set('reverseBytes(J)J', (_self, [value]) => {
  let bits = BigInt.asUintN(64, toLong(value));
  let result = 0n;
  for (let index = 0; index < 8; index++) {
    result = (result << 8n) | (bits & 0xffn);
    bits >>= 8n;
  }
  return BigInt.asIntN(64, result);
});
LONG_STATIC.set('signum(J)I', (_self, [value]) => (toLong(value) === 0n ? 0 : (toLong(value) > 0n ? 1 : -1)));
LONG_STATIC.set('sum(JJ)J', (_self, [left, right]) => BigInt.asIntN(64, toLong(left) + toLong(right)));
LONG_STATIC.set('max(JJ)J', (_self, [left, right]) => (toLong(left) >= toLong(right) ? toLong(left) : toLong(right)));
LONG_STATIC.set('min(JJ)J', (_self, [left, right]) => (toLong(left) <= toLong(right) ? toLong(left) : toLong(right)));
LONG_METHODS.set('byteValue()B', (self) => Number(BigInt.asIntN(8, toLong(self.value))));
LONG_METHODS.set('shortValue()S', (self) => Number(BigInt.asIntN(16, toLong(self.value))));
LONG_METHODS.set('floatValue()F', (self) => Number(toLong(self.value)));
LONG_METHODS.set('doubleValue()D', (self) => Number(toLong(self.value)));
LONG_METHODS.set('compareTo(Ljava/lang/Long;)I', (self, [other]) => {
  const peer = other?.$peer ?? other;
  return compareLong(toLong(self.value), toLong(peer?.value ?? 0));
});
LONG_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) => {
  const peer = other?.$peer ?? other;
  return compareLong(toLong(self.value), toLong(peer?.value ?? 0));
});

function compareLong(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0);
}

function parseIntegerText(vm, text, radix, unsigned, bits) {
  const base = radix === 0 ? 10 : radix;
  if (base < 2 || base > 36) {
    vm?.throwException?.('Ljava/lang/NumberFormatException;', `radix ${radix}`);
    return 0n;
  }
  const raw = String(text ?? '').trim();
  if (!raw.length) {
    vm?.throwException?.('Ljava/lang/NumberFormatException;', 'empty string');
    return 0n;
  }
  let sign = 1n;
  let digits = raw;
  if (digits[0] === '-' || digits[0] === '+') {
    if (digits[0] === '-') sign = -1n;
    digits = digits.slice(1);
  }
  if (!digits.length) {
    vm?.throwException?.('Ljava/lang/NumberFormatException;', raw);
    return 0n;
  }
  let value = 0n;
  const radixBig = BigInt(base);
  for (const ch of digits) {
    const code = ch.codePointAt(0);
    const digit = digitValueOf(code, base);
    if (digit < 0) {
      vm?.throwException?.('Ljava/lang/NumberFormatException;', raw);
      return 0n;
    }
    value = value * radixBig + BigInt(digit);
  }
  value *= sign;
  if (unsigned) return BigInt.asUintN(bits, value);
  return BigInt.asIntN(bits, value);
}

// ---- java.lang.String 扩展 ----
const STRING_METHODS = JAVA_CORE_CLASSES['Ljava/lang/String;'].methods;
const STRING_STATIC = JAVA_CORE_CLASSES['Ljava/lang/String;'].staticMethods;
/**
 * 写入 java.lang.String 实例内容。宿主里字符串通常用 JS 原始字符串表示，但 `new String(...)`
 * 会创建 JavaObject；同时写入 $string，保证 jsString、HashMap 等按字符串语义处理。
 */
function storeJavaString(self, text) {
  const value = text === null || text === undefined ? '' : String(text);
  self.value = value;
  self.$string = value;
  if (self.$object) self.$object.$string = value;
}
STRING_METHODS.set('<init>([C)V', (self, [chars]) => {
  storeJavaString(self, charArrayText(chars, 0, charArrayLength(chars)));
});
STRING_METHODS.set('<init>([CII)V', (self, [chars, offset, count]) => {
  const start = toInt(offset);
  storeJavaString(self, charArrayText(chars, start, start + toInt(count)));
});
STRING_METHODS.set('<init>([III)V', (self, [points, offset, count]) => {
  const data = Array.isArray(points?.$data) ? points.$data : [];
  const start = toInt(offset);
  storeJavaString(self, data.slice(start, start + toInt(count)).map((code) => String.fromCodePoint(toInt(code))).join(''));
});
STRING_METHODS.set('<init>([BII)V', (self, [bytes, offset, length]) => {
  storeJavaString(self, decodeUtf8Bytes({ $data: sliceBytes(bytes, toInt(offset), toInt(length)) }));
});
STRING_METHODS.set('<init>([BIII)V', (self, [bytes, high, offset, length]) => {
  storeJavaString(self, decodeUtf8Bytes({ $data: sliceBytes(bytes, toInt(offset), toInt(length)) }));
});
STRING_METHODS.set('<init>([BI)V', (self, [bytes, high]) => {
  storeJavaString(self, decodeUtf8Bytes({ $data: sliceBytes(bytes, 0, toInt(high)) }));
});
STRING_METHODS.set('<init>([BIILjava/lang/String;)V', (self, [bytes, offset, length, charset]) => {
  storeJavaString(self, decodeUtf8Bytes({ $data: sliceBytes(bytes, toInt(offset), toInt(length)) }, charset));
});
STRING_METHODS.set('<init>([BLjava/nio/charset/Charset;)V', (self, [bytes, charset]) => {
  storeJavaString(self, decodeUtf8Bytes(bytes, charset));
});
STRING_METHODS.set('<init>([BIILjava/nio/charset/Charset;)V', (self, [bytes, offset, length, charset]) => {
  storeJavaString(self, decodeUtf8Bytes({ $data: sliceBytes(bytes, toInt(offset), toInt(length)) }, charset));
});
STRING_METHODS.set('<init>(Ljava/lang/StringBuffer;)V', (self, [buffer]) => {
  storeJavaString(self, jsString(buffer));
});
STRING_METHODS.set('<init>(Ljava/lang/StringBuilder;)V', (self, [builder]) => {
  storeJavaString(self, jsString(builder));
});
STRING_METHODS.set('codePointAt(I)I', (self, [index]) => codePointAtText(jsString(self), toInt(index)));
STRING_METHODS.set('codePointBefore(I)I', (self, [index]) => codePointBeforeText(jsString(self), toInt(index)));
STRING_METHODS.set('codePointCount(II)I', (self, [begin, end]) => countCodePointsText(jsString(self), toInt(begin), toInt(end)));
STRING_METHODS.set('offsetByCodePoints(II)I', (self, [index, offset]) => offsetByCodePoint(jsString(self), toInt(index), toInt(offset)));
STRING_METHODS.set('getChars(II[CI)V', (self, [start, end, target, targetStart]) => {
  const data = charArrayData(target);
  const text = jsString(self);
  const from = Math.max(0, toInt(start));
  const to = Math.min(text.length, toInt(end));
  let cursor = toInt(targetStart);
  for (let index = from; index < to; index++) data[cursor++] = text.charCodeAt(index);
});
STRING_METHODS.set('getBytes(II[BI)V', (self, [start, end, target, targetStart]) => {
  const data = Array.isArray(target?.$data) ? target.$data : [];
  const bytes = utf8EncodeBytes(jsString(self).slice(toInt(start), toInt(end)));
  let cursor = toInt(targetStart);
  for (const byte of bytes) data[cursor++] = byte;
});
STRING_METHODS.set('getBytes(Ljava/lang/String;)[B', (self, [charset], vm) => vm.newArray('[B', ...bytesArray(jsString(self), charset)));
STRING_METHODS.set('getBytes(Ljava/nio/charset/Charset;)[B', (self, [charset], vm) => vm.newArray('[B', ...bytesArray(jsString(self), charset)));
STRING_METHODS.set('contentEquals(Ljava/lang/StringBuffer;)Z', (self, [buffer]) => (jsString(self) === jsString(buffer) ? 1 : 0));
STRING_METHODS.set('contentEquals(Ljava/lang/CharSequence;)Z', (self, [value]) => (jsString(self) === jsString(value) ? 1 : 0));
STRING_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) => {
  const a = jsString(self);
  const b = jsString(other);
  return a < b ? -1 : a > b ? 1 : 0;
});
STRING_METHODS.set('compareToIgnoreCase(Ljava/lang/String;)I', (self, [other]) => {
  const left = jsString(self).toLowerCase();
  const right = jsString(other).toLowerCase();
  return compareLong(BigInt(left.length), BigInt(right.length)) === 0
    ? (left < right ? -1 : (left > right ? 1 : 0))
    : (left < right ? -1 : 1);
});
STRING_METHODS.set('regionMatches(ILjava/lang/String;II)Z', (self, [offset, other, otherOffset, length]) =>
  regionMatchesText(jsString(self), toInt(offset), jsString(other), toInt(otherOffset), toInt(length), false));
STRING_METHODS.set('regionMatches(ZILjava/lang/String;II)Z', (self, [ignoreCase, offset, other, otherOffset, length]) =>
  regionMatchesText(jsString(self), toInt(offset), jsString(other), toInt(otherOffset), toInt(length), !!ignoreCase));
STRING_METHODS.set('subSequence(II)Ljava/lang/CharSequence;', (self, [start, end]) => jsString(self).slice(toInt(start), toInt(end)));
STRING_STATIC.set('join(Ljava/lang/CharSequence;Ljava/lang/Iterable;)Ljava/lang/String;', (_self, [delimiter, values], vm) =>
  iterableItemList(vm, values).map((item) => jsString(item)).join(jsString(delimiter)));
STRING_STATIC.set('valueOf([C)Ljava/lang/String;', (_self, [chars]) => charArrayText(chars, 0, charArrayLength(chars)));
STRING_STATIC.set('valueOf([CII)Ljava/lang/String;', (_self, [chars, offset, count]) => {
  const start = toInt(offset);
  return charArrayText(chars, start, start + toInt(count));
});
STRING_STATIC.set('copyValueOf([CII)Ljava/lang/String;', (_self, [chars, offset, count]) => {
  const start = toInt(offset);
  return charArrayText(chars, start, start + toInt(count));
});
STRING_STATIC.set('copyValueOf([C)Ljava/lang/String;', (_self, [chars]) => charArrayText(chars, 0, charArrayLength(chars)));

function sliceBytes(bytes, offset, length) {
  const data = Array.isArray(bytes?.$data) ? bytes.$data : [];
  return data.slice(offset, offset + length).map((value) => toInt(value) & 0xff);
}

function utf8EncodeBytes(text) {
  if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(String(text ?? '')));
  return Array.from(String(text ?? '')).map((ch) => ch.codePointAt(0) & 0xff);
}

function bytesArray(text, charset) {
  const bytes = utf8EncodeBytes(text);
  return [bytes, bytes.length];
}

function regionMatchesText(source, offset, other, otherOffset, length, ignoreCase) {
  if (offset < 0 || otherOffset < 0 || length < 0) return 0;
  if (offset + length > source.length || otherOffset + length > other.length) return 0;
  const left = source.slice(offset, offset + length);
  const right = other.slice(otherOffset, otherOffset + length);
  return (ignoreCase ? left.toLowerCase() === right.toLowerCase() : left === right) ? 1 : 0;
}

function iterableItemList(vm, iterable) {
  const direct = arrayData(iterable);
  if (direct) return direct;
  if (!iterable) return [];
  try {
    const iterator = vm.invokeByName('iterator', '()Ljava/util/Iterator;', iterable, []);
    const items = [];
    let guard = 0;
    while (guard++ < 1000000 && Number(vm.invokeByName('hasNext', '()Z', iterator, [])) === 1) {
      items.push(vm.invokeByName('next', 'Ljava/lang/Object;', iterator, []));
    }
    return items;
  } catch (_error) {
    return [];
  }
}

// ---- java.math.MathContext ----
JAVA_CORE_CLASSES['Ljava/math/MathContext;'] = nativeDef('Ljava/math/MathContext;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.precision = 34;
    this.roundingMode = null;
  }, { precision: 34, roundingMode: null }),
  methods: {
    '<init>(I)V': (self, [precision]) => {
      self.precision = Math.max(0, toInt(precision));
      self.roundingMode = null;
    },
    '<init>(ILjava/math/RoundingMode;)V': (self, [precision, mode]) => {
      self.precision = Math.max(0, toInt(precision));
      self.roundingMode = mode ?? null;
    },
    '<init>(Ljava/lang/String;)V': (self, [text]) => {
      const name = String(jsString(text) || '').toUpperCase();
      self.precision = name === 'DECIMAL32' ? 7 : name === 'DECIMAL64' ? 16 : name === 'DECIMAL128' ? 34 : 0;
      self.roundingMode = null;
    },
    'getPrecision()I': (self) => Math.max(0, Number(self.precision) | 0),
    'getRoundingMode()Ljava/math/RoundingMode;': (self, _args, vm) => self.roundingMode
      ?? vm.getStaticField({ classDesc: 'Ljava/math/RoundingMode;', name: 'HALF_UP', type: 'Ljava/math/RoundingMode;' }),
    'toString()Ljava/lang/String;': (self) => `precision=${self.precision ?? 0}`,
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const peer = other?.$peer ?? other;
      return peer && peer.precision === self.precision && (peer.roundingMode ?? null) === (self.roundingMode ?? null) ? 1 : 0;
    },
    'hashCode()I': (self) => (Number(self.precision) | 0) * 31 + 7,
  },
  staticFields: new Map([
    ['DECIMAL32:Ljava/math/MathContext;', { lazy: (vm) => makeMathContext(vm, 7) }],
    ['DECIMAL64:Ljava/math/MathContext;', { lazy: (vm) => makeMathContext(vm, 16) }],
    ['DECIMAL128:Ljava/math/MathContext;', { lazy: (vm) => makeMathContext(vm, 34) }],
    ['UNLIMITED:Ljava/math/MathContext;', { lazy: (vm) => makeMathContext(vm, 0) }],
  ]),
});

function makeMathContext(vm, precision) {
  const object = vm.allocateRawObject('Ljava/math/MathContext;');
  object.$peer = { precision, roundingMode: null };
  return object;
}

// ---- java.math.BigDecimal 真实运算（返回新对象，保留标度） ----
const BIGDECIMAL_METHODS = JAVA_CORE_CLASSES['Ljava/math/BigDecimal;'].methods;
const BIGDECIMAL_STATIC = JAVA_CORE_CLASSES['Ljava/math/BigDecimal;'].staticMethods;
function bigDecimalPeer(self) {
  return self?.$peer ?? self ?? {};
}
function bigDecimalNumber(self) {
  return Number(bigDecimalPeer(self).value) || 0;
}
function bigDecimalScale(self) {
  return Math.max(0, Number(bigDecimalPeer(self).scale) | 0);
}
function makeBigDecimal(vm, value, scale = 0) {
  const object = vm.allocateRawObject('Ljava/math/BigDecimal;');
  object.$peer = { value: Number(value) || 0, scale: Math.max(0, Number(scale) | 0) };
  return object;
}
function scaleOfText(text) {
  const raw = String(text).trim();
  const match = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) return 0;
  const fraction = match[2] ? match[2].length : 0;
  return Math.max(0, fraction - Number(match[3] || 0));
}
function decimalPrecision(value, scale) {
  const text = Math.abs(Number(value)).toFixed(Math.max(0, scale));
  const digits = text.replace(/[^0-9]/g, '').replace(/^0+/, '');
  return Math.max(1, digits.length);
}
function mathContextPrecision(context) {
  const peer = context?.$peer ?? context;
  return Math.max(0, Number(peer?.precision) | 0);
}
function roundToPrecision(value, precision) {
  if (!precision || !Number.isFinite(value)) return Number(value) || 0;
  return Number(Number(value).toPrecision(Math.min(21, precision)));
}
BIGDECIMAL_METHODS.set('<init>(D)V', (self, [value]) => {
  const number = Number(value) || 0;
  self.value = number;
  self.scale = scaleOfText(String(number));
});
BIGDECIMAL_METHODS.set('<init>([C)V', (self, [chars]) => {
  const text = charArrayText(chars, 0, charArrayLength(chars));
  self.value = Number(text) || 0;
  self.scale = scaleOfText(text);
});
BIGDECIMAL_METHODS.set('<init>([CII)V', (self, [chars, offset, count]) => {
  const start = toInt(offset);
  const text = charArrayText(chars, start, start + toInt(count));
  self.value = Number(text) || 0;
  self.scale = scaleOfText(text);
});
BIGDECIMAL_METHODS.set('<init>([CLjava/math/MathContext;)V', (self, [chars, context]) => {
  const text = charArrayText(chars, 0, charArrayLength(chars));
  self.value = roundToPrecision(Number(text) || 0, mathContextPrecision(context));
  self.scale = scaleOfText(text);
});
BIGDECIMAL_METHODS.set('<init>([CIILjava/math/MathContext;)V', (self, [chars, offset, count, context]) => {
  const start = toInt(offset);
  const text = charArrayText(chars, start, start + toInt(count));
  self.value = roundToPrecision(Number(text) || 0, mathContextPrecision(context));
  self.scale = scaleOfText(text);
});
BIGDECIMAL_METHODS.set('<init>(Ljava/lang/String;Ljava/math/MathContext;)V', (self, [text, context]) => {
  const raw = jsString(text);
  self.value = roundToPrecision(Number(raw) || 0, mathContextPrecision(context));
  self.scale = scaleOfText(raw);
});
BIGDECIMAL_METHODS.set('<init>(DLjava/math/MathContext;)V', (self, [value, context]) => {
  self.value = roundToPrecision(Number(value) || 0, mathContextPrecision(context));
  self.scale = 0;
});
BIGDECIMAL_METHODS.set('<init>(ILjava/math/MathContext;)V', (self, [value, context]) => {
  self.value = roundToPrecision(toInt(value), mathContextPrecision(context));
  self.scale = 0;
});
BIGDECIMAL_METHODS.set('<init>(JLjava/math/MathContext;)V', (self, [value, context]) => {
  self.value = roundToPrecision(Number(toLong(value)), mathContextPrecision(context));
  self.scale = 0;
});
BIGDECIMAL_METHODS.set('<init>(Ljava/math/BigInteger;Ljava/math/MathContext;)V', (self, [value, context]) => {
  self.value = roundToPrecision(Number(bigIntegerValue(value)), mathContextPrecision(context));
  self.scale = 0;
});
BIGDECIMAL_METHODS.set('<init>(Ljava/math/BigInteger;I)V', (self, [value, scale]) => {
  self.value = Number(bigIntegerValue(value)) / Math.pow(10, toInt(scale));
  self.scale = Math.max(0, toInt(scale));
});
BIGDECIMAL_METHODS.set('<init>(Ljava/math/BigInteger;ILjava/math/MathContext;)V', (self, [value, scale, context]) => {
  self.value = roundToPrecision(Number(bigIntegerValue(value)) / Math.pow(10, toInt(scale)), mathContextPrecision(context));
  self.scale = Math.max(0, toInt(scale));
});
BIGDECIMAL_METHODS.set('<init>(Ljava/lang/String;)V', (self, [text]) => {
  const raw = jsString(text);
  self.value = Number(raw) || 0;
  self.scale = scaleOfText(raw);
});
BIGDECIMAL_STATIC.set('valueOf(J)Ljava/math/BigDecimal;', (_self, [value], vm) => makeBigDecimal(vm, Number(toLong(value)), 0));
BIGDECIMAL_STATIC.set('valueOf(JI)Ljava/math/BigDecimal;', (_self, [value, scale], vm) =>
  makeBigDecimal(vm, Number(toLong(value)) / Math.pow(10, toInt(scale)), toInt(scale)));
BIGDECIMAL_STATIC.set('valueOf(D)Ljava/math/BigDecimal;', (_self, [value], vm) => {
  const text = String(Number(value));
  return makeBigDecimal(vm, Number(value), scaleOfText(text));
});
BIGDECIMAL_METHODS.set('add(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) + bigDecimalNumber(other), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('add(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) =>
  makeBigDecimal(vm, roundToPrecision(bigDecimalNumber(self) + bigDecimalNumber(other), mathContextPrecision(context)), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('subtract(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) - bigDecimalNumber(other), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('subtract(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) =>
  makeBigDecimal(vm, roundToPrecision(bigDecimalNumber(self) - bigDecimalNumber(other), mathContextPrecision(context)), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('multiply(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) * bigDecimalNumber(other), bigDecimalScale(self) + bigDecimalScale(other)));
BIGDECIMAL_METHODS.set('multiply(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) =>
  makeBigDecimal(vm, roundToPrecision(bigDecimalNumber(self) * bigDecimalNumber(other), mathContextPrecision(context)), bigDecimalScale(self) + bigDecimalScale(other)));
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : bigDecimalNumber(self) / divisor, Math.max(10, bigDecimalScale(self)));
});
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;I)Ljava/math/BigDecimal;', (self, [other, scale], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : Number((bigDecimalNumber(self) / divisor).toFixed(Math.max(0, toInt(scale)))), toInt(scale));
});
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;II)Ljava/math/BigDecimal;', (self, [other, scale, mode], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : roundValue(bigDecimalNumber(self) / divisor, toInt(scale), toInt(mode)), toInt(scale));
});
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;ILjava/math/RoundingMode;)Ljava/math/BigDecimal;', (self, [other, scale, mode], vm) => {
  const divisor = bigDecimalNumber(other);
  const modeValue = Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 6);
  return makeBigDecimal(vm, divisor === 0 ? 0 : roundValue(bigDecimalNumber(self) / divisor, toInt(scale), modeValue), toInt(scale));
});
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;Ljava/math/RoundingMode;)Ljava/math/BigDecimal;', (self, [other, mode], vm) => {
  const divisor = bigDecimalNumber(other);
  const modeValue = Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 6);
  return makeBigDecimal(vm, divisor === 0 ? 0 : roundValue(bigDecimalNumber(self) / divisor, 10, modeValue), 10);
});
BIGDECIMAL_METHODS.set('divide(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) => {
  const divisor = bigDecimalNumber(other);
  const precision = mathContextPrecision(context);
  const quotient = divisor === 0 ? 0 : bigDecimalNumber(self) / divisor;
  const preferred = Math.max(0, bigDecimalScale(self) - bigDecimalScale(other));
  const scaled = quotient * Math.pow(10, preferred);
  const exact = Number.isFinite(scaled) && Math.abs(scaled - Math.round(scaled)) < 1e-6;
  const scale = exact ? preferred : (precision || Math.max(10, preferred));
  return makeBigDecimal(vm, roundToPrecision(quotient, precision), scale);
});
BIGDECIMAL_METHODS.set('divideToIntegralValue(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : Math.trunc(bigDecimalNumber(self) / divisor), 0);
});
BIGDECIMAL_METHODS.set('divideToIntegralValue(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : roundToPrecision(Math.trunc(bigDecimalNumber(self) / divisor), mathContextPrecision(context)), 0);
});
BIGDECIMAL_METHODS.set('remainder(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : bigDecimalNumber(self) % divisor, Math.max(bigDecimalScale(self), bigDecimalScale(other)));
});
BIGDECIMAL_METHODS.set('remainder(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [other, context], vm) => {
  const divisor = bigDecimalNumber(other);
  return makeBigDecimal(vm, divisor === 0 ? 0 : roundToPrecision(bigDecimalNumber(self) % divisor, mathContextPrecision(context)), Math.max(bigDecimalScale(self), bigDecimalScale(other)));
});
BIGDECIMAL_METHODS.set('divideAndRemainder(Ljava/math/BigDecimal;)[Ljava/math/BigDecimal;', (self, [other], vm) => {
  const divisor = bigDecimalNumber(other);
  const quotient = divisor === 0 ? 0 : Math.trunc(bigDecimalNumber(self) / divisor);
  const remainder = divisor === 0 ? 0 : bigDecimalNumber(self) % divisor;
  return vm.newArray('[Ljava/math/BigDecimal;', [makeBigDecimal(vm, quotient, 0), makeBigDecimal(vm, remainder, Math.max(bigDecimalScale(self), bigDecimalScale(other)))]);
});
BIGDECIMAL_METHODS.set('divideAndRemainder(Ljava/math/BigDecimal;Ljava/math/MathContext;)[Ljava/math/BigDecimal;', (self, [other, context], vm) => {
  const divisor = bigDecimalNumber(other);
  const precision = mathContextPrecision(context);
  const quotient = divisor === 0 ? 0 : roundToPrecision(Math.trunc(bigDecimalNumber(self) / divisor), precision);
  const remainder = divisor === 0 ? 0 : roundToPrecision(bigDecimalNumber(self) % divisor, precision);
  return vm.newArray('[Ljava/math/BigDecimal;', [makeBigDecimal(vm, quotient, 0), makeBigDecimal(vm, remainder, Math.max(bigDecimalScale(self), bigDecimalScale(other)))]);
});
BIGDECIMAL_METHODS.set('pow(I)Ljava/math/BigDecimal;', (self, [exponent], vm) =>
  makeBigDecimal(vm, Math.pow(bigDecimalNumber(self), toInt(exponent)), bigDecimalScale(self) * Math.max(0, toInt(exponent))));
BIGDECIMAL_METHODS.set('pow(ILjava/math/MathContext;)Ljava/math/BigDecimal;', (self, [exponent, context], vm) =>
  makeBigDecimal(vm, roundToPrecision(Math.pow(bigDecimalNumber(self), toInt(exponent)), mathContextPrecision(context)), bigDecimalScale(self) * Math.max(0, toInt(exponent))));
BIGDECIMAL_METHODS.set('abs()Ljava/math/BigDecimal;', (self, _args, vm) => makeBigDecimal(vm, Math.abs(bigDecimalNumber(self)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('abs(Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [context], vm) =>
  makeBigDecimal(vm, roundToPrecision(Math.abs(bigDecimalNumber(self)), mathContextPrecision(context)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('negate()Ljava/math/BigDecimal;', (self, _args, vm) => makeBigDecimal(vm, -bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('negate(Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [context], vm) =>
  makeBigDecimal(vm, roundToPrecision(-bigDecimalNumber(self), mathContextPrecision(context)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('plus()Ljava/math/BigDecimal;', (self, _args, vm) => makeBigDecimal(vm, bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('plus(Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [context], vm) =>
  makeBigDecimal(vm, roundToPrecision(bigDecimalNumber(self), mathContextPrecision(context)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('signum()I', (self) => Math.sign(bigDecimalNumber(self)) | 0);
BIGDECIMAL_METHODS.set('scale()I', (self) => bigDecimalScale(self));
BIGDECIMAL_METHODS.set('precision()I', (self) => decimalPrecision(bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('unscaledValue()Ljava/math/BigInteger;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/math/BigInteger;');
  object.$peer = { value: BigInt(Math.round(bigDecimalNumber(self) * Math.pow(10, bigDecimalScale(self)))) };
  return object;
});
BIGDECIMAL_METHODS.set('round(Ljava/math/MathContext;)Ljava/math/BigDecimal;', (self, [context], vm) =>
  makeBigDecimal(vm, roundToPrecision(bigDecimalNumber(self), mathContextPrecision(context)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('setScale(I)Ljava/math/BigDecimal;', (self, [scale], vm) =>
  makeBigDecimal(vm, Number(bigDecimalNumber(self).toFixed(Math.max(0, toInt(scale)))), toInt(scale)));
BIGDECIMAL_METHODS.set('setScale(ILjava/math/RoundingMode;)Ljava/math/BigDecimal;', (self, [scale, mode], vm) =>
  makeBigDecimal(vm, roundValue(bigDecimalNumber(self), toInt(scale), Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 6)), toInt(scale)));
BIGDECIMAL_METHODS.set('setScale(II)Ljava/math/BigDecimal;', (self, [scale, mode], vm) =>
  makeBigDecimal(vm, roundValue(bigDecimalNumber(self), toInt(scale), toInt(mode)), toInt(scale)));
BIGDECIMAL_METHODS.set('setScale(ILjava/math/RoundingMode;Z)Ljava/math/BigDecimal;', (self, [scale, mode], vm) =>
  makeBigDecimal(vm, roundValue(bigDecimalNumber(self), toInt(scale), Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 6)), toInt(scale)));
BIGDECIMAL_METHODS.set('movePointLeft(I)Ljava/math/BigDecimal;', (self, [digits], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) / Math.pow(10, toInt(digits)), bigDecimalScale(self) + toInt(digits)));
BIGDECIMAL_METHODS.set('movePointRight(I)Ljava/math/BigDecimal;', (self, [digits], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) * Math.pow(10, toInt(digits)), Math.max(0, bigDecimalScale(self) - toInt(digits))));
BIGDECIMAL_METHODS.set('scaleByPowerOfTen(I)Ljava/math/BigDecimal;', (self, [digits], vm) =>
  makeBigDecimal(vm, bigDecimalNumber(self) * Math.pow(10, toInt(digits)), Math.max(0, bigDecimalScale(self) - toInt(digits))));
BIGDECIMAL_METHODS.set('stripTrailingZeros()Ljava/math/BigDecimal;', (self, _args, vm) => {
  let value = bigDecimalNumber(self);
  let scale = bigDecimalScale(self);
  while (scale > 0 && Math.abs(value * Math.pow(10, scale)) % 10 === 0) {
    value /= 10;
    scale -= 1;
  }
  return makeBigDecimal(vm, value, scale);
});
BIGDECIMAL_METHODS.set('min(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) =>
  makeBigDecimal(vm, Math.min(bigDecimalNumber(self), bigDecimalNumber(other)), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('max(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', (self, [other], vm) =>
  makeBigDecimal(vm, Math.max(bigDecimalNumber(self), bigDecimalNumber(other)), Math.max(bigDecimalScale(self), bigDecimalScale(other))));
BIGDECIMAL_METHODS.set('toEngineeringString()Ljava/lang/String;', (self) => formatBigDecimalText(bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('toString()Ljava/lang/String;', (self) => formatBigDecimalText(bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('toPlainString()Ljava/lang/String;', (self) => formatBigDecimalText(bigDecimalNumber(self), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('toBigInteger()Ljava/math/BigInteger;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/math/BigInteger;');
  object.$peer = { value: BigInt(Math.trunc(bigDecimalNumber(self))) };
  return object;
});
BIGDECIMAL_METHODS.set('toBigIntegerExact()Ljava/math/BigInteger;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/math/BigInteger;');
  object.$peer = { value: BigInt(Math.trunc(bigDecimalNumber(self))) };
  return object;
});
BIGDECIMAL_METHODS.set('shortValueExact()S', (self) => Number(BigInt.asIntN(16, BigInt(Math.trunc(bigDecimalNumber(self))))));
BIGDECIMAL_METHODS.set('byteValueExact()B', (self) => Number(BigInt.asIntN(8, BigInt(Math.trunc(bigDecimalNumber(self))))));
BIGDECIMAL_METHODS.set('ulp()Ljava/math/BigDecimal;', (self, _args, vm) => makeBigDecimal(vm, Math.pow(10, -bigDecimalScale(self)), bigDecimalScale(self)));
BIGDECIMAL_METHODS.set('compareTo(Ljava/math/BigDecimal;)I', (self, [other]) => {
  const left = bigDecimalNumber(self);
  const right = bigDecimalNumber(other);
  return left < right ? -1 : (left > right ? 1 : 0);
});
BIGDECIMAL_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) => {
  const left = bigDecimalNumber(self);
  const right = bigDecimalNumber(other);
  return left < right ? -1 : (left > right ? 1 : 0);
});
BIGDECIMAL_METHODS.set('equals(Ljava/lang/Object;)Z', (self, [other]) => {
  const peer = other?.$peer ?? other;
  if (!peer || peer.value === undefined) return 0;
  return (bigDecimalNumber(self) === Number(peer.value) && bigDecimalScale(self) === Math.max(0, Number(peer.scale) | 0)) ? 1 : 0;
});
BIGDECIMAL_METHODS.set('hashCode()I', (self) => {
  const unscaled = BigInt(Math.round(bigDecimalNumber(self) * Math.pow(10, bigDecimalScale(self))));
  return Number(BigInt.asIntN(32, unscaled ^ BigInt(bigDecimalScale(self)))) | 0;
});

function bigIntegerValue(value) {
  const peer = value?.$peer ?? value;
  return peer?.value ?? 0n;
}

function makeBigInteger(vm, value) {
  const object = vm.allocateRawObject('Ljava/math/BigInteger;');
  object.$peer = { value: BigInt(value) };
  return object;
}

function javaByteValues(value) {
  const data = value?.$data || (Array.isArray(value) ? value : []);
  return Array.from(data).map((byte) => toInt(byte) & 0xff);
}

/** 大端二进制补码 → BigInt。 */
function bigIntFromTwosComplement(bytes) {
  if (!bytes.length) return 0n;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  if ((bytes[0] & 0x80) !== 0) value -= 1n << BigInt(bytes.length * 8);
  return value;
}

/** BigInt → 大端二进制补码（AOSP BigInteger.toByteArray 语义）。 */
function bigIntToTwosComplement(value) {
  const number = BigInt(value);
  if (number === 0n) return [0];
  const negative = number < 0n;
  let magnitude = negative ? -number : number;
  const bytes = [];
  while (magnitude > 0n) {
    bytes.unshift(Number(magnitude & 0xffn));
    magnitude >>= 8n;
  }
  if (negative) {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = 0xff - bytes[i];
    let carry = 1;
    for (let i = bytes.length - 1; i >= 0 && carry; i -= 1) {
      const sum = bytes[i] + carry;
      bytes[i] = sum & 0xff;
      carry = sum >> 8;
    }
    if ((bytes[0] & 0x80) === 0) bytes.unshift(0xff);
  } else if ((bytes[0] & 0x80) !== 0) {
    bytes.unshift(0);
  }
  return bytes;
}

function bigIntBitLength(value) {
  if (value === 0n) return 0;
  let current = value < 0n ? ~value : value;
  let bits = 0;
  while (current > 0n) {
    current >>= 1n;
    bits += 1;
  }
  return bits;
}

function bigIntBitCount(value) {
  let current = value < 0n ? ~value : value;
  let count = 0;
  while (current > 0n) {
    count += Number(current & 1n);
    current >>= 1n;
  }
  return count;
}

function bigIntModPow(base, exponent, modulus) {
  if (modulus === 0n) throw new Error('BigInteger: modulus not positive');
  let result = 1n;
  let value = ((base % modulus) + modulus) % modulus;
  let power = exponent;
  while (power > 0n) {
    if ((power & 1n) === 1n) result = (result * value) % modulus;
    value = (value * value) % modulus;
    power >>= 1n;
  }
  return result;
}

function bigIntIsProbablePrime(value) {
  if (value < 2n) return false;
  const smallPrimes = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];
  for (const prime of smallPrimes) {
    if (value === prime) return true;
    if (value % prime === 0n) return false;
  }
  let d = value - 1n;
  let s = 0n;
  while ((d & 1n) === 0n) {
    d >>= 1n;
    s += 1n;
  }
  for (const base of smallPrimes) {
    let x = bigIntModPow(base, d, value);
    if (x === 1n || x === value - 1n) continue;
    let composite = true;
    for (let r = 1n; r < s; r += 1n) {
      x = (x * x) % value;
      if (x === value - 1n) {
        composite = false;
        break;
      }
    }
    if (composite) return false;
  }
  return true;
}

function bigIntegerDivide(self, other, vm, modulo) {
  const divisor = bigIntegerValue(other);
  if (divisor === 0n) {
    vm?.throwException('Ljava/lang/ArithmeticException;', 'BigInteger divide by zero');
  }
  const value = bigIntegerValue(self);
  return modulo ? value % divisor : value / divisor;
}

JAVA_CORE_CLASSES['Ljava/math/BigInteger;'] = nativeDef('Ljava/math/BigInteger;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/lang/Comparable;'],
  ctor: peerClass(function () {
    this.value = 0n;
  }, { value: 0n }),
  methods: {
    '<init>(Ljava/lang/String;)V': (self, [text]) => {
      self.value = BigInt(String(jsString(text)).trim() || '0');
    },
    '<init>([B)V': (self, [bytes]) => {
      self.value = bigIntFromTwosComplement(javaByteValues(bytes));
    },
    '<init>(ILjava/util/Random;)V': (self) => { self.value = 0n; },
    'add(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) + bigIntegerValue(other)),
    'subtract(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) - bigIntegerValue(other)),
    'multiply(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) * bigIntegerValue(other)),
    'divide(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerDivide(self, other, vm, false)),
    'remainder(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerDivide(self, other, vm, true)),
    'mod(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) => {
      const divisor = bigIntegerValue(other);
      if (divisor === 0n) vm?.throwException('Ljava/lang/ArithmeticException;', 'BigInteger: modulus not positive');
      const value = bigIntegerValue(self);
      return makeBigInteger(vm, ((value % divisor) + divisor) % divisor);
    },
    'pow(I)Ljava/math/BigInteger;': (self, [exponent], vm) => {
      const power = toInt(exponent);
      return makeBigInteger(vm, bigIntegerValue(self) ** BigInt(Math.max(0, power)));
    },
    'gcd(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) => {
      let left = bigIntegerValue(self);
      let right = bigIntegerValue(other);
      if (left < 0n) left = -left;
      if (right < 0n) right = -right;
      while (right !== 0n) {
        const next = left % right;
        left = right;
        right = next;
      }
      return makeBigInteger(vm, left);
    },
    'abs()Ljava/math/BigInteger;': (self, _args, vm) => {
      const value = bigIntegerValue(self);
      return makeBigInteger(vm, value < 0n ? -value : value);
    },
    'negate()Ljava/math/BigInteger;': (self, _args, vm) => makeBigInteger(vm, -bigIntegerValue(self)),
    'signum()I': (self) => {
      const value = bigIntegerValue(self);
      return value === 0n ? 0 : (value < 0n ? -1 : 1);
    },
    'compareTo(Ljava/math/BigInteger;)I': (self, [other]) => {
      const left = bigIntegerValue(self);
      const right = bigIntegerValue(other);
      return left < right ? -1 : (left > right ? 1 : 0);
    },
    'compareTo(Ljava/lang/Object;)I': (self, [other]) => {
      const left = bigIntegerValue(self);
      const right = bigIntegerValue(other);
      return left < right ? -1 : (left > right ? 1 : 0);
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (bigIntegerValue(other) === bigIntegerValue(self) ? 1 : 0),
    'hashCode()I': (self) => Number(BigInt.asIntN(32, bigIntegerValue(self))) | 0,
    'toString()Ljava/lang/String;': (self) => bigIntegerValue(self).toString(),
    'toString(I)Ljava/lang/String;': (self, [radix]) => bigIntegerValue(self).toString(Math.max(2, toInt(radix))),
    'toByteArray()[B': (self, _args, vm) => {
      const bytes = bigIntToTwosComplement(bigIntegerValue(self));
      return vm.newArray('[B', bytes.length, bytes);
    },
    'intValue()I': (self) => Number(BigInt.asIntN(32, bigIntegerValue(self))),
    'longValue()J': (self) => BigInt.asIntN(64, bigIntegerValue(self)),
    'doubleValue()D': (self) => Number(bigIntegerValue(self)),
    'floatValue()F': (self) => Number(bigIntegerValue(self)),
    'shortValue()S': (self) => Number(BigInt.asIntN(16, bigIntegerValue(self))),
    'byteValue()B': (self) => Number(BigInt.asIntN(8, bigIntegerValue(self))),
    'bitLength()I': (self) => bigIntBitLength(bigIntegerValue(self)),
    'bitCount()I': (self) => bigIntBitCount(bigIntegerValue(self)),
    'shiftLeft(I)Ljava/math/BigInteger;': (self, [count], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) << BigInt(Math.max(0, toInt(count)))),
    'shiftRight(I)Ljava/math/BigInteger;': (self, [count], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) >> BigInt(Math.max(0, toInt(count)))),
    'and(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) & bigIntegerValue(other)),
    'or(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) | bigIntegerValue(other)),
    'xor(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) ^ bigIntegerValue(other)),
    'not()Ljava/math/BigInteger;': (self, _args, vm) => makeBigInteger(vm, ~bigIntegerValue(self)),
    'testBit(I)Z': (self, [index]) => ((bigIntegerValue(self) >> BigInt(toInt(index))) & 1n) !== 0n ? 1 : 0,
    'setBit(I)Ljava/math/BigInteger;': (self, [index], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) | (1n << BigInt(toInt(index)))),
    'clearBit(I)Ljava/math/BigInteger;': (self, [index], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) & ~(1n << BigInt(toInt(index)))),
    'flipBit(I)Ljava/math/BigInteger;': (self, [index], vm) =>
      makeBigInteger(vm, bigIntegerValue(self) ^ (1n << BigInt(toInt(index)))),
    'min(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) => {
      const left = bigIntegerValue(self);
      const right = bigIntegerValue(other);
      return makeBigInteger(vm, left < right ? left : right);
    },
    'max(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [other], vm) => {
      const left = bigIntegerValue(self);
      const right = bigIntegerValue(other);
      return makeBigInteger(vm, left > right ? left : right);
    },
    'modPow(Ljava/math/BigInteger;Ljava/math/BigInteger;)Ljava/math/BigInteger;': (self, [exponent, modulus], vm) =>
      makeBigInteger(vm, bigIntModPow(bigIntegerValue(self), bigIntegerValue(exponent), bigIntegerValue(modulus))),
    'isProbablePrime(I)Z': (self) => (bigIntIsProbablePrime(bigIntegerValue(self)) ? 1 : 0),
    'nextProbablePrime()Ljava/math/BigInteger;': (self, _args, vm) => {
      let current = bigIntegerValue(self) + 1n;
      while (!bigIntIsProbablePrime(current)) current += 1n;
      return makeBigInteger(vm, current);
    },
  },
  staticMethods: {
    'valueOf(J)Ljava/math/BigInteger;': (_self, [value], vm) => makeBigInteger(vm, BigInt(value)),
    'probablePrime(ILjava/util/Random;)Ljava/math/BigInteger;': (_self, [bits], vm) => {
      const width = Math.max(2, toInt(bits));
      const candidate = (1n << BigInt(width - 1)) | 1n;
      return makeBigInteger(vm, candidate);
    },
  },
  staticFields: new Map([
    ['ZERO:Ljava/math/BigInteger;', { lazy: (vm) => makeBigInteger(vm, 0n) }],
    ['ONE:Ljava/math/BigInteger;', { lazy: (vm) => makeBigInteger(vm, 1n) }],
    ['TWO:Ljava/math/BigInteger;', { lazy: (vm) => makeBigInteger(vm, 2n) }],
    ['TEN:Ljava/math/BigInteger;', { lazy: (vm) => makeBigInteger(vm, 10n) }],
  ]),
});

function formatBigDecimalText(value, scale) {
  if (!Number.isFinite(value)) return String(value);
  return Number(value).toFixed(Math.max(0, scale));
}

function roundValue(value, scale, mode) {
  const factor = Math.pow(10, Math.max(0, scale));
  const scaled = value * factor;
  let rounded;
  switch (mode) {
    case 0: rounded = Math.ceil(scaled); break;
    case 1: rounded = Math.floor(scaled); break;
    case 2: rounded = Math.abs(scaled % 1) >= 0.5 ? scaled + Math.sign(scaled) : Math.trunc(scaled); break;
    case 3: rounded = Math.trunc(scaled); break;
    case 4: rounded = Math.round(scaled); break;
    case 7: rounded = scaled < 0 ? Math.floor(scaled) : Math.ceil(scaled); break;
    default: rounded = roundHalfEven(scaled); break;
  }
  return rounded / factor;
}

// ---- java.util.Locale 扩展 ----
const LOCALE_METHODS = JAVA_CORE_CLASSES['Ljava/util/Locale;'].methods;
const LOCALE_STATIC = JAVA_CORE_CLASSES['Ljava/util/Locale;'].staticMethods;
LOCALE_METHODS.set('<init>(Ljava/lang/String;)V', (self, [language]) => {
  self.language = String(jsString(language) || '').toLowerCase();
  self.country = '';
  self.variant = '';
});
LOCALE_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;)V', (self, [language, country]) => {
  self.language = String(jsString(language) || '').toLowerCase();
  self.country = String(jsString(country) || '').toUpperCase();
  self.variant = '';
});
LOCALE_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', (self, [language, country, variant]) => {
  self.language = String(jsString(language) || '').toLowerCase();
  self.country = String(jsString(country) || '').toUpperCase();
  self.variant = String(jsString(variant) || '');
});
LOCALE_METHODS.set('getScript()Ljava/lang/String;', (self) => self.script || '');
LOCALE_METHODS.set('getVariant()Ljava/lang/String;', (self) => self.variant || '');
LOCALE_METHODS.set('hasExtensions()Z', (self) => (self.extensions && Object.keys(self.extensions).length ? 1 : 0));
LOCALE_METHODS.set('stripExtensions()Ljava/util/Locale;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/util/Locale;');
  object.$peer = { language: self.language || 'en', country: self.country || '', variant: self.variant || '' };
  return object;
});
LOCALE_METHODS.set('getExtension(C)Ljava/lang/String;', (self, [key]) => self.extensions?.[String.fromCharCode(toInt(key))] ?? null);
LOCALE_METHODS.set('getExtensionKeys()Ljava/util/Set;', (self, _args, vm) => makeSet(vm, Object.keys(self.extensions || {})));
LOCALE_METHODS.set('getUnicodeLocaleAttributes()Ljava/util/Set;', (self, _args, vm) => makeSet(vm, self.unicodeAttributes || []));
LOCALE_METHODS.set('getUnicodeLocaleType(Ljava/lang/String;)Ljava/lang/String;', (self, [key]) => self.unicodeTypes?.[jsString(key)] ?? null);
LOCALE_METHODS.set('getUnicodeLocaleKeys()Ljava/util/Set;', (self, _args, vm) => makeSet(vm, Object.keys(self.unicodeTypes || {})));
LOCALE_METHODS.set('toLanguageTag()Ljava/lang/String;', (self) => localeTag(self));
LOCALE_METHODS.set('getISO3Language()Ljava/lang/String;', (self) => ISO3_LANGUAGES[self.language] || '');
LOCALE_METHODS.set('getISO3Country()Ljava/lang/String;', (self) => ISO3_COUNTRIES[self.country] || '');
LOCALE_METHODS.set('getDisplayLanguage()Ljava/lang/String;', (self) => displayNameOf(self.language, 'language', self.language || 'en'));
LOCALE_METHODS.set('getDisplayLanguage(Ljava/util/Locale;)Ljava/lang/String;', (self, [display]) => displayNameOf(self.language, 'language', localePeer(display).language || 'en'));
LOCALE_METHODS.set('getDisplayScript()Ljava/lang/String;', (self) => self.script || '');
LOCALE_METHODS.set('getDisplayScript(Ljava/util/Locale;)Ljava/lang/String;', (self) => self.script || '');
LOCALE_METHODS.set('getDisplayCountry()Ljava/lang/String;', (self) => displayNameOf(self.country, 'region', self.language || 'en'));
LOCALE_METHODS.set('getDisplayCountry(Ljava/util/Locale;)Ljava/lang/String;', (self, [display]) => displayNameOf(self.country, 'region', localePeer(display).language || 'en'));
LOCALE_METHODS.set('getDisplayVariant()Ljava/lang/String;', (self) => self.variant || '');
LOCALE_METHODS.set('getDisplayVariant(Ljava/util/Locale;)Ljava/lang/String;', (self) => self.variant || '');
LOCALE_METHODS.set('getDisplayName()Ljava/lang/String;', (self) => localeDisplayName(self, self.language || 'en'));
LOCALE_METHODS.set('getDisplayName(Ljava/util/Locale;)Ljava/lang/String;', (self, [display]) => localeDisplayName(self, localePeer(display).language || 'en'));
LOCALE_METHODS.set('getLanguage()Ljava/lang/String;', (self) => self.language || '');
LOCALE_METHODS.set('getCountry()Ljava/lang/String;', (self) => self.country || '');
LOCALE_METHODS.set('toString()Ljava/lang/String;', (self) => localeTag(self));
LOCALE_METHODS.set('equals(Ljava/lang/Object;)Z', (self, [other]) => (localeTag(self) === localeTag(other) ? 1 : 0));
LOCALE_METHODS.set('hashCode()I', (self) => hashCode(localeTag(self)));
LOCALE_STATIC.set('getDefault(Ljava/util/Locale$Category;)Ljava/util/Locale;', (_self, _args, vm) => getDefaultLocale(vm));
LOCALE_STATIC.set('setDefault(Ljava/util/Locale;)V', (_self, [locale], vm) => {
  vm.defaultLocale = locale;
  return undefined;
});
LOCALE_STATIC.set('setDefault(Ljava/util/Locale$Category;Ljava/util/Locale;)V', (_self, [_category, locale], vm) => {
  vm.defaultLocale = locale;
  return undefined;
});
LOCALE_STATIC.set('getAvailableLocales()[Ljava/util/Locale;', (_self, _args, vm) => {
  const tags = typeof Intl !== 'undefined' && Intl.supportedValuesOf ? Intl.supportedValuesOf('language') : ['en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'ar', 'pt'];
  return vm.newArray('[Ljava/util/Locale;', tags.length, tags.map((tag) => localeObject(vm, tag)));
});
LOCALE_STATIC.set('getISOCountries()[Ljava/lang/String;', (_self, _args, vm) => vm.newArray('[Ljava/lang/String;', ISO_COUNTRY_CODES.length, ISO_COUNTRY_CODES.slice()));
LOCALE_STATIC.set('getISOLanguages()[Ljava/lang/String;', (_self, _args, vm) => vm.newArray('[Ljava/lang/String;', ISO_LANGUAGE_CODES.length, ISO_LANGUAGE_CODES.slice()));
LOCALE_STATIC.set('filter(Ljava/util/List;Ljava/util/Collection;)Ljava/util/List;', (_self, [tags, priorities], vm) =>
  localeFilterList(vm, tags, priorities, false));
LOCALE_STATIC.set('filter(Ljava/util/List;Ljava/util/Collection;Ljava/util/Locale$FilteringMode;)Ljava/util/List;', (_self, [tags, priorities, mode], vm) =>
  localeFilterList(vm, tags, priorities, Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 1) === 1));
LOCALE_STATIC.set('filterTags(Ljava/util/List;Ljava/util/Collection;)Ljava/util/List;', (_self, [tags, priorities], vm) =>
  localeFilterList(vm, tags, priorities, false));
LOCALE_STATIC.set('filterTags(Ljava/util/List;Ljava/util/Collection;Ljava/util/Locale$FilteringMode;)Ljava/util/List;', (_self, [tags, priorities, mode], vm) =>
  localeFilterList(vm, tags, priorities, Number(mode?.$peer?.ordinal ?? mode?.ordinal ?? 1) === 1));
LOCALE_STATIC.set('lookup(Ljava/util/List;Ljava/util/Collection;)Ljava/util/Locale;', (_self, [tags, priorities], vm) =>
  localeLookup(vm, tags, priorities, false));
LOCALE_STATIC.set('lookupTag(Ljava/util/List;Ljava/util/Collection;)Ljava/lang/String;', (_self, [tags, priorities], vm) =>
  localeLookup(vm, tags, priorities, true));

function localePeer(self) {
  const peer = self?.$peer ?? self ?? {};
  return {
    language: peer.language ?? '',
    country: peer.country ?? '',
    variant: peer.variant ?? '',
    script: peer.script ?? '',
    extensions: peer.extensions ?? null,
    unicodeAttributes: peer.unicodeAttributes ?? null,
    unicodeTypes: peer.unicodeTypes ?? null,
  };
}

function localeObject(vm, tag) {
  const raw = String(tag ?? '').replace(/_/g, '-');
  const parts = raw.split('-');
  const object = vm.allocateRawObject('Ljava/util/Locale;');
  object.$peer = {
    language: (parts[0] || 'en').toLowerCase(),
    country: (parts[1] || '').toUpperCase(),
    variant: parts.slice(2).join('_'),
  };
  return object;
}

function localeTag(self) {
  const peer = localePeer(self);
  let tag = peer.language || 'en';
  if (peer.script) tag += `-${peer.script}`;
  if (peer.country) tag += `-${peer.country}`;
  if (peer.variant) tag += `-${peer.variant}`;
  return tag;
}

function displayNameOf(code, type, displayLanguage) {
  if (!code) return '';
  try {
    if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
      const names = new Intl.DisplayNames([displayLanguage || 'en'], { type });
      const label = names.of(code);
      if (label && label !== code) return label;
    }
  } catch (_error) {
    // 浏览器不支持该语言标签时退回原始代码，等价于 Java 的 fallback 行为。
  }
  return code;
}

function localeDisplayName(self, displayLanguage) {
  const peer = localePeer(self);
  let name = displayNameOf(peer.language, 'language', displayLanguage);
  if (peer.country) name += ` (${displayNameOf(peer.country, 'region', displayLanguage)})`;
  if (peer.variant) name += `, ${peer.variant}`;
  return name;
}

function localeFilterList(vm, tags, priorities, matchAll) {
  const candidates = arrayValues(tags).map((tag) => String(jsString(tag)).replace(/_/g, '-').toLowerCase());
  const preferred = arrayValues(priorities).map((tag) => String(jsString(tag)).replace(/_/g, '-').toLowerCase());
  const result = [];
  for (const preferredTag of preferred) {
    for (const candidate of candidates) {
      const matches = matchAll ? candidate.split('-')[0] === preferredTag.split('-')[0] : true;
      if (matches && !result.includes(candidate)) result.push(candidate);
    }
  }
  return makeList(vm, result);
}

function localeLookup(vm, tags, priorities, asString) {
  const candidates = arrayValues(tags).map((tag) => String(jsString(tag)).replace(/_/g, '-'));
  const preferred = arrayValues(priorities).map((tag) => String(jsString(tag)).replace(/_/g, '-'));
  for (const want of preferred) {
    const lowered = want.toLowerCase();
    const scored = candidates
      .map((candidate) => ({ candidate, score: localeMatchScore(candidate.toLowerCase(), lowered) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length) return asString ? scored[0].candidate : localeObject(vm, scored[0].candidate);
  }
  return asString ? '' : localeObject(vm, 'en');
}

function localeMatchScore(candidate, wanted) {
  if (candidate === wanted) return 3;
  if (candidate.startsWith(`${wanted}-`) || wanted.startsWith(`${candidate}-`)) return 2;
  if (candidate.split('-')[0] === wanted.split('-')[0]) return 1;
  return 0;
}

const ISO3_LANGUAGES = {
  en: 'eng', zh: 'zho', ja: 'jpn', ko: 'kor', fr: 'fra', de: 'deu', es: 'spa', ru: 'rus',
  ar: 'ara', pt: 'por', it: 'ita', nl: 'nld', pl: 'pol', tr: 'tur', th: 'tha', vi: 'vie',
  id: 'ind', hi: 'hin', he: 'heb', el: 'ell', sv: 'swe', da: 'dan', fi: 'fin', no: 'nor',
  cs: 'ces', hu: 'hun', uk: 'ukr', ro: 'ron', ms: 'msa', tl: 'tgl',
};

const ISO3_COUNTRIES = {
  US: 'USA', CN: 'CHN', JP: 'JPN', KR: 'KOR', GB: 'GBR', DE: 'DEU', FR: 'FRA', IT: 'ITA',
  ES: 'ESP', RU: 'RUS', CA: 'CAN', AU: 'AUS', IN: 'IND', BR: 'BRA', MX: 'MEX', NL: 'NLD',
  SE: 'SWE', CH: 'CHE', SG: 'SGP', HK: 'HKG', TW: 'TWN', TH: 'THA', VN: 'VNM', ID: 'IDN',
  MY: 'MYS', PH: 'PHL', TR: 'TUR', PL: 'POL', UA: 'UKR', SA: 'SAU', AE: 'ARE', IL: 'ISR',
};

const ISO_COUNTRY_CODES = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');

const ISO_LANGUAGE_CODES = 'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'.split(' ');

// ---- java.lang.Thread 扩展 ----
const THREAD_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Thread;'].methods;
const THREAD_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Thread;'].staticMethods;
for (const [key, runnableIndex, nameIndex] of [
  ['<init>(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;)V', 1, -1],
  ['<init>(Ljava/lang/ThreadGroup;Ljava/lang/String;)V', -1, 1],
  ['<init>(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;Ljava/lang/String;)V', 1, 2],
  ['<init>(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;Ljava/lang/String;J)V', 1, 2],
]) {
  THREAD_METHODS.set(key, (self, args) => {
    self.threadGroup = args[0] ?? null;
    if (runnableIndex >= 0) self.runnable = args[runnableIndex] ?? null;
    if (nameIndex >= 0) self.threadName = jsString(args[nameIndex]);
    if (args.length > 3) self.stackSize = toLong(args[3]);
  });
}
THREAD_STATIC.set('yield()V', () => undefined);
THREAD_STATIC.set('sleep(J)V', (_self, [duration], vm) => performThreadSleep(vm, Number(toLong(duration))));
THREAD_STATIC.set('sleep(JI)V', (_self, [duration], vm) => performThreadSleep(vm, Number(toLong(duration))));
THREAD_STATIC.set('interrupted()Z', (_self, _args, vm) => {
  const current = vm.currentThreadObject?.();
  const peer = current?.$peer ?? current;
  if (!peer) return 0;
  const flag = peer.interrupted === true;
  peer.interrupted = false;
  return flag ? 1 : 0;
});
THREAD_STATIC.set('activeCount()I', () => 1);
THREAD_STATIC.set('enumerate([Ljava/lang/Thread;)I', (_self, [target], vm) => {
  const data = Array.isArray(target?.$data) ? target.$data : [];
  if (data.length) data[0] = vm.currentThreadObject?.() ?? null;
  return data.length ? 1 : 0;
});
THREAD_STATIC.set('dumpStack()V', () => undefined);
THREAD_STATIC.set('holdsLock(Ljava/lang/Object;)Z', (_self, [object]) => (object?.$monitorOwner ? 1 : 0));
THREAD_STATIC.set('getAllStackTraces()Ljava/util/Map;', (_self, _args, vm) => {
  const map = makeMap(vm);
  const current = vm.currentThreadObject?.();
  if (current) {
    const frames = (vm.methodStack || []).slice().reverse();
    const elements = vm.newArray('[Ljava/lang/StackTraceElement;', frames.length);
    frames.forEach((full, index) => {
      const element = vm.allocateRawObject('Ljava/lang/StackTraceElement;');
      const dot = full.lastIndexOf('.');
      element.$peer = {
        className: dot < 0 ? full : full.slice(0, dot),
        methodName: dot < 0 ? '' : full.slice(dot + 1),
        fileName: null,
        lineNumber: -1,
      };
      elements.$data[index] = element;
    });
    map.$peer.map.set(current, elements);
  }
  return map;
});
THREAD_METHODS.set('stop()V', (self) => {
  self.stopped = true;
});
THREAD_METHODS.set('stop(Ljava/lang/Throwable;)V', (self) => {
  self.stopped = true;
});
THREAD_METHODS.set('interrupt()V', (self) => {
  self.interrupted = true;
});
THREAD_METHODS.set('isInterrupted()Z', (self) => (self.interrupted ? 1 : 0));
THREAD_METHODS.set('destroy()V', (self) => {
  self.stopped = true;
});
THREAD_METHODS.set('suspend()V', (self) => {
  self.suspended = true;
});
THREAD_METHODS.set('resume()V', (self) => {
  self.suspended = false;
});
THREAD_METHODS.set('setPriority(I)V', (self, [priority]) => {
  self.priority = Math.max(1, Math.min(10, toInt(priority)));
});
THREAD_METHODS.set('getPriority()I', (self) => (self.priority || 5));
THREAD_METHODS.set('getThreadGroup()Ljava/lang/ThreadGroup;', (self, _args, vm) => {
  if (!self.threadGroup) {
    const group = vm.allocateRawObject('Ljava/lang/ThreadGroup;');
    group.$peer = { name: 'main' };
    self.threadGroup = group;
  }
  return self.threadGroup;
});
THREAD_METHODS.set('countStackFrames()I', (self, _args, vm) => (self === (vm.currentThreadObject?.()?.$peer ?? null) ? (vm.methodStack?.length || 0) : 0));
THREAD_METHODS.set('join(J)V', () => undefined);
THREAD_METHODS.set('join(JI)V', () => undefined);
THREAD_METHODS.set('setDaemon(Z)V', (self, [daemon]) => {
  self.daemon = !!daemon;
});
THREAD_METHODS.set('isDaemon()Z', (self) => (self.daemon ? 1 : 0));
THREAD_METHODS.set('checkAccess()V', () => undefined);
THREAD_METHODS.set('getContextClassLoader()Ljava/lang/ClassLoader;', (self) => self.contextClassLoader ?? null);
THREAD_METHODS.set('setContextClassLoader(Ljava/lang/ClassLoader;)V', (self, [loader]) => {
  self.contextClassLoader = loader ?? null;
});
THREAD_METHODS.set('getId()J', (self, _args, vm) => {
  if (self.threadId === undefined) self.threadId = BigInt(++THREAD_ID_SEQUENCE);
  return self.threadId;
});
THREAD_METHODS.set('getState()Ljava/lang/Thread$State;', (self) => threadStateObject(self));
THREAD_METHODS.set('getUncaughtExceptionHandler()Ljava/lang/Thread$UncaughtExceptionHandler;', (self) => self.uncaughtExceptionHandler ?? null);
THREAD_METHODS.set('setUncaughtExceptionHandler(Ljava/lang/Thread$UncaughtExceptionHandler;)V', (self, [handler]) => {
  self.uncaughtExceptionHandler = handler ?? null;
});

let THREAD_ID_SEQUENCE = 0;

function performThreadSleep(vm, milliseconds) {
  const duration = Number(milliseconds) || 0;
  if (duration <= 0) return undefined;
  const canBlock = typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined'
    && typeof window === 'undefined';
  if (canBlock) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(duration, 60000));
    return undefined;
  }
  // 浏览器主线程不能阻塞：推进模拟器虚拟时钟，让依赖 sleep 的时间计算仍然前进。
  if (vm) vm.clockOffset = (vm.clockOffset || 0) + duration;
  return undefined;
}

function threadStateObject(thread) {
  const state = thread?.stopped ? 'TERMINATED' : (thread?.suspended ? 'WAITING' : 'RUNNABLE');
  const object = { $peer: { name: state, ordinal: THREAD_STATES.indexOf(state) } };
  return object;
}

const THREAD_STATES = ['NEW', 'RUNNABLE', 'BLOCKED', 'WAITING', 'TIMED_WAITING', 'TERMINATED'];

function exactInt(vm, value) {
  if (!Number.isFinite(value) || value < -2147483648 || value > 2147483647) {
    vm?.throwException?.('Ljava/lang/ArithmeticException;', 'integer overflow');
    return 0;
  }
  return value | 0;
}

function roundHalfEven(value) {
  if (!Number.isFinite(value)) return value;
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction < 0.5) return floor;
  if (fraction > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

function ieeeRemainder(left, right) {
  if (!Number.isFinite(left) || !Number.isFinite(right) || right === 0) return NaN;
  return left - roundHalfEven(left / right) * right;
}

function floorDivLong(left, right) {
  const quotient = left / right;
  return (left % right !== 0n && ((left < 0n) !== (right < 0n))) ? quotient - 1n : quotient;
}

function floorModLong(left, right) {
  const remainder = left % right;
  return (remainder !== 0n && ((remainder < 0n) !== (right < 0n))) ? remainder + right : remainder;
}

const MATH_FLOAT_BITS = new Float32Array(1);
const MATH_FLOAT_INT = new Int32Array(MATH_FLOAT_BITS.buffer);
const MATH_DOUBLE_BITS = new Float64Array(1);

function nextAfterNumber(start, direction, single) {
  if (Number.isNaN(start) || Number.isNaN(direction)) return NaN;
  if (start === direction) return direction;
  const minimum = single ? 1.401298464324817e-45 : Number.MIN_VALUE;
  if (start === 0) return direction > 0 ? minimum : -minimum;
  if (single) {
    MATH_FLOAT_BITS[0] = start;
    let bits = MATH_FLOAT_INT[0];
    bits += ((direction > start) === (start > 0)) ? 1 : -1;
    MATH_FLOAT_INT[0] = bits;
    return MATH_FLOAT_BITS[0];
  }
  MATH_DOUBLE_BITS[0] = start;
  const view = new DataView(MATH_DOUBLE_BITS.buffer);
  let bits = view.getBigInt64(0, true);
  bits += ((direction > start) === (start > 0)) ? 1n : -1n;
  view.setBigInt64(0, bits, true);
  return MATH_DOUBLE_BITS[0];
}

function ulpDouble(value) {
  if (Number.isNaN(value)) return NaN;
  const magnitude = Math.abs(value);
  if (!Number.isFinite(magnitude)) return Infinity;
  return nextAfterNumber(magnitude, Infinity, false) - magnitude;
}

function ulpFloat(value) {
  if (Number.isNaN(value)) return NaN;
  const magnitude = Math.abs(value);
  if (!Number.isFinite(magnitude)) return Infinity;
  return nextAfterNumber(magnitude, Infinity, true) - magnitude;
}

function exponentOf(value, mantissaBits, exponentBits) {
  if (Number.isNaN(value) || !Number.isFinite(value)) return Math.pow(2, exponentBits - 1) + 1;
  if (mantissaBits === 23) {
    MATH_FLOAT_BITS[0] = value;
    const raw = (MATH_FLOAT_INT[0] >>> 23) & 0xff;
    return raw === 0 ? -126 : raw - 127;
  }
  MATH_DOUBLE_BITS[0] = value;
  const view = new DataView(MATH_DOUBLE_BITS.buffer);
  const raw = Number((view.getBigInt64(0, true) >> 52n) & 0x7ffn);
  return raw === 0 ? -1022 : raw - 1023;
}

function charMatches(code, pattern) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return 0;
  try {
    return pattern.test(String.fromCodePoint(code)) ? 1 : 0;
  } catch (_error) {
    return 0;
  }
}

function charTransform(code, transform) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return code;
  const text = transform(String.fromCodePoint(code));
  return text.length ? text.codePointAt(0) : code;
}

function charArrayData(chars) {
  return Array.isArray(chars?.$data) ? chars.$data : [];
}

function charArrayLength(chars) {
  return charArrayData(chars).length;
}

function charArrayText(chars, from, to) {
  return charArrayData(chars)
    .slice(from, to)
    .map((value) => String.fromCharCode(toInt(value) & 0xffff))
    .join('');
}

function isHighSurrogateCode(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCode(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function codePointAtText(text, index) {
  if (index < 0 || index >= text.length) return 0;
  return text.codePointAt(index) ?? 0;
}

function codePointAtChars(chars, index, limit) {
  const data = charArrayData(chars);
  const at = index;
  const end = Math.min(limit, data.length);
  if (at < 0 || at >= end) return 0;
  const high = toInt(data[at]) & 0xffff;
  if (isHighSurrogateCode(high) && at + 1 < end) {
    const low = toInt(data[at + 1]) & 0xffff;
    if (isLowSurrogateCode(low)) return ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
  }
  return high;
}

function codePointBeforeText(text, index) {
  if (index <= 0 || index > text.length) return 0;
  const low = text.charCodeAt(index - 1);
  if (isLowSurrogateCode(low) && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (isHighSurrogateCode(high)) return ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
  }
  return low;
}

function codePointBeforeChars(chars, index, start = 0) {
  const data = charArrayData(chars);
  if (index <= start || index > data.length) return 0;
  const low = toInt(data[index - 1]) & 0xffff;
  if (isLowSurrogateCode(low) && index - 2 >= start) {
    const high = toInt(data[index - 2]) & 0xffff;
    if (isHighSurrogateCode(high)) return ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
  }
  return low;
}

function countCodePointsText(text, begin, end) {
  let count = 0;
  for (let index = begin; index < end;) {
    const code = text.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

function countCodePointsChars(chars, begin, end) {
  const data = charArrayData(chars);
  let count = 0;
  for (let index = begin; index < end && index < data.length;) {
    const code = toInt(data[index]) & 0xffff;
    index += isHighSurrogateCode(code) && index + 1 < end ? 2 : 1;
    count += 1;
  }
  return count;
}

function offsetByCodePoint(text, index, offset) {
  let cursor = index;
  if (offset >= 0) {
    for (let step = 0; step < offset && cursor < text.length; step++) {
      const code = text.codePointAt(cursor) ?? 0;
      cursor += code > 0xffff ? 2 : 1;
    }
  } else {
    for (let step = 0; step < -offset && cursor > 0; step++) {
      cursor -= 1;
      if (cursor > 0 && isLowSurrogateCode(text.charCodeAt(cursor))) cursor -= 1;
    }
  }
  return cursor;
}

function isDefinedCodePoint(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return false;
  if (code >= 0xd800 && code <= 0xdfff) return false;
  if (code >= 0xfdd0 && code <= 0xfdef) return false;
  return (code & 0xfffe) !== 0xfffe;
}

function isIdeographicCodePoint(code) {
  return (code >= 0x3006 && code <= 0x3007)
    || (code >= 0x3021 && code <= 0x3029)
    || (code >= 0x3038 && code <= 0x303a)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x20000 && code <= 0x2fa1f);
}

function isJavaIdentifierPartCodePoint(code) {
  if (charMatches(code, /[\p{L}\p{Nl}$_]/u)) return true;
  return !!charMatches(code, /[\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}]/u) || isIdentifierIgnorableCodePoint(code);
}

function isUnicodeIdentifierPartCodePoint(code) {
  if (charMatches(code, /[\p{L}\p{Nl}]/u)) return true;
  return !!charMatches(code, /[\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}]/u) || isIdentifierIgnorableCodePoint(code);
}

function isIdentifierIgnorableCodePoint(code) {
  if ((code >= 0 && code <= 8) || (code >= 0x0e && code <= 0x1b) || (code >= 0x7f && code <= 0x9f)) return true;
  return !!charMatches(code, /\p{Cf}/u);
}

function isWhitespaceCodePoint(code) {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x1f);
}

function isIsoControl(code) {
  return (code >= 0 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
}

function digitValueOf(code, radix) {
  if (radix < 2 || radix > 36 || !Number.isFinite(code) || code < 0) return -1;
  let value = -1;
  if (code >= 0x30 && code <= 0x39) value = code - 0x30;
  else if (code >= 0x61 && code <= 0x7a) value = code - 0x61 + 10;
  else if (code >= 0x41 && code <= 0x5a) value = code - 0x41 + 10;
  else if (code >= 0xff10 && code <= 0xff19) value = code - 0xff10;
  else if (code >= 0xff21 && code <= 0xff3a) value = code - 0xff21 + 10;
  else if (code >= 0xff41 && code <= 0xff5a) value = code - 0xff41 + 10;
  return value >= 0 && value < radix ? value : -1;
}

function numericValueOf(code) {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x5a) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 10;
  if (code >= 0xff10 && code <= 0xff19) return code - 0xff10;
  if (code === 0x00bc) return -2;
  if (code === 0x00bd) return -2;
  if (code === 0x00be) return -2;
  return -1;
}

function charTypeOf(code) {
  const categories = [
    [1, /\p{Lu}/u], [2, /\p{Ll}/u], [3, /\p{Lt}/u], [4, /\p{Lm}/u], [5, /\p{Lo}/u],
    [6, /\p{Mn}/u], [7, /\p{Me}/u], [8, /\p{Mc}/u], [9, /\p{Nd}/u], [10, /\p{Nl}/u],
    [11, /\p{No}/u], [12, /\p{Zs}/u], [13, /\p{Zl}/u], [14, /\p{Zp}/u], [15, /\p{Cc}/u],
    [16, /\p{Cf}/u], [18, /\p{Co}/u], [19, /\p{Cs}/u], [20, /\p{Pd}/u], [21, /\p{Ps}/u],
    [22, /\p{Pe}/u], [23, /\p{Pc}/u], [24, /\p{Po}/u], [25, /\p{Sm}/u], [26, /\p{Sc}/u],
    [27, /\p{Sk}/u], [28, /\p{So}/u],
  ];
  for (const [value, pattern] of categories) {
    if (charMatches(code, pattern)) return value;
  }
  return 0;
}

function directionalityOf(code) {
  if ((code >= 0x0590 && code <= 0x05ff)) return 1;
  if ((code >= 0x0600 && code <= 0x07bf) || (code >= 0x08a0 && code <= 0x08ff)) return 1;
  if (code >= 0xfb1d && code <= 0xfdff) return 1;
  if (code >= 0xfe70 && code <= 0xfeff) return 2;
  return 0;
}

function isMirroredCodePoint(code) {
  return (code >= 0x28 && code <= 0x29)
    || (code >= 0x3c && code <= 0x3e)
    || (code >= 0x5b && code <= 0x5d)
    || code === 0x7b || code === 0x7d
    || (code >= 0xab && code <= 0xab)
    || (code >= 0xbb && code <= 0xbb)
    || (code >= 0x2018 && code <= 0x201f)
    || (code >= 0x2039 && code <= 0x203a)
    || (code >= 0x2045 && code <= 0x2046)
    || (code >= 0x207d && code <= 0x207e)
    || (code >= 0x208d && code <= 0x208e)
    || (code >= 0x2200 && code <= 0x22ff);
}

const CHARACTER_ASCII_NAMES = {
  0x09: 'CHARACTER TABULATION',
  0x0a: 'LINE FEED (LF)',
  0x0d: 'CARRIAGE RETURN (CR)',
  0x20: 'SPACE',
  0x21: 'EXCLAMATION MARK',
  0x22: 'QUOTATION MARK',
  0x23: 'NUMBER SIGN',
  0x24: 'DOLLAR SIGN',
  0x25: 'PERCENT SIGN',
  0x26: 'AMPERSAND',
  0x27: 'APOSTROPHE',
  0x28: 'LEFT PARENTHESIS',
  0x29: 'RIGHT PARENTHESIS',
  0x2a: 'ASTERISK',
  0x2b: 'PLUS SIGN',
  0x2c: 'COMMA',
  0x2d: 'HYPHEN-MINUS',
  0x2e: 'FULL STOP',
  0x2f: 'SOLIDUS',
  0x3a: 'COLON',
  0x3b: 'SEMICOLON',
  0x3c: 'LESS-THAN SIGN',
  0x3d: 'EQUALS SIGN',
  0x3e: 'GREATER-THAN SIGN',
  0x3f: 'QUESTION MARK',
  0x40: 'COMMERCIAL AT',
  0x5b: 'LEFT SQUARE BRACKET',
  0x5c: 'REVERSE SOLIDUS',
  0x5d: 'RIGHT SQUARE BRACKET',
  0x5e: 'CIRCUMFLEX ACCENT',
  0x5f: 'LOW LINE',
  0x60: 'GRAVE ACCENT',
  0x7b: 'LEFT CURLY BRACKET',
  0x7c: 'VERTICAL LINE',
  0x7d: 'RIGHT CURLY BRACKET',
  0x7e: 'TILDE',
};

const CHARACTER_DIGIT_NAMES = ['ZERO', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE'];

function characterName(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
  if (code >= 0x30 && code <= 0x39) return `DIGIT ${CHARACTER_DIGIT_NAMES[code - 0x30]}`;
  if (code >= 0x41 && code <= 0x5a) return `LATIN CAPITAL LETTER ${String.fromCharCode(code)}`;
  if (code >= 0x61 && code <= 0x7a) return `LATIN SMALL LETTER ${String.fromCharCode(code).toUpperCase()}`;
  return CHARACTER_ASCII_NAMES[code] ?? null;
}

// ---- Integer / Float / Double 数值语义补全 ----
const INTEGER_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Integer;'].methods;
const INTEGER_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Integer;'].staticMethods;
const FLOAT_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Float;'].methods;
const FLOAT_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Float;'].staticMethods;
const DOUBLE_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Double;'].methods;
const DOUBLE_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Double;'].staticMethods;

const FLOAT_VIEW = new Float32Array(1);
const FLOAT_INT_VIEW = new Int32Array(FLOAT_VIEW.buffer);
const DOUBLE_VIEW = new Float64Array(1);
const DOUBLE_LONG_VIEW = new BigInt64Array(DOUBLE_VIEW.buffer);

function floatToRawIntBitsValue(value) {
  FLOAT_VIEW[0] = Number(value);
  return FLOAT_INT_VIEW[0] | 0;
}

function intBitsToFloatValue(bits) {
  FLOAT_INT_VIEW[0] = toInt(bits);
  return FLOAT_VIEW[0];
}

function doubleToRawLongBitsValue(value) {
  DOUBLE_VIEW[0] = Number(value);
  return DOUBLE_LONG_VIEW[0];
}

function longBitsToDoubleValue(bits) {
  DOUBLE_LONG_VIEW[0] = BigInt.asIntN(64, toLong(bits));
  return DOUBLE_VIEW[0];
}

function parseRadixDigits(text, radix, vm) {
  const source = String(jsString(text) ?? '').trim();
  const base = toInt(radix);
  if (base < 2 || base > 36) {
    if (vm?.throwException) vm.throwException('Ljava/lang/NumberFormatException;', `radix ${base}`);
    return null;
  }
  const negative = source.startsWith('-');
  const body = source[0] === '-' || source[0] === '+' ? source.slice(1) : source;
  if (!body) {
    if (vm?.throwException) vm.throwException('Ljava/lang/NumberFormatException;', `For input string: "${source}"`);
    return null;
  }
  let acc = 0n;
  for (const ch of body) {
    const code = ch.codePointAt(0);
    let digit = -1;
    if (code >= 48 && code <= 57) digit = code - 48;
    else if (code >= 97 && code <= 122) digit = code - 87;
    else if (code >= 65 && code <= 90) digit = code - 55;
    if (digit < 0 || digit >= base) {
      if (vm?.throwException) vm.throwException('Ljava/lang/NumberFormatException;', `For input string: "${source}"`);
      return null;
    }
    acc = acc * BigInt(base) + BigInt(digit);
  }
  return negative ? -acc : acc;
}

function integerRadixText(value, radix) {
  return (toInt(value) >>> 0).toString(toInt(radix));
}

function unsignedIntegerText(value, radix) {
  const base = toInt(radix);
  if (base < 2 || base > 36) return (toInt(value) >>> 0).toString();
  return (toInt(value) >>> 0).toString(base);
}

function compareFloatNumbers(a, b) {
  const left = Number(a);
  const right = Number(b);
  if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : 1;
  if (Number.isNaN(right)) return -1;
  if (left < right) return -1;
  if (left > right) return 1;
  if (left === 0 && right === 0) return Object.is(left, -0) && !Object.is(right, -0) ? -1 : (Object.is(right, -0) && !Object.is(left, -0) ? 1 : 0);
  return 0;
}

INTEGER_STATIC.set('toString(II)Ljava/lang/String;', (_self, [value, radix]) => integerRadixText(value, radix));
INTEGER_STATIC.set('toUnsignedString(I)Ljava/lang/String;', (_self, [value]) => unsignedIntegerText(value, 10));
INTEGER_STATIC.set('toUnsignedString(II)Ljava/lang/String;', (_self, [value, radix]) => unsignedIntegerText(value, radix));
INTEGER_STATIC.set('parseUnsignedInt(Ljava/lang/String;)I', (_self, [value], vm) => {
  const parsed = parseRadixDigits(value, 10, vm);
  return parsed === null ? 0 : Number(BigInt.asIntN(32, parsed));
});
INTEGER_STATIC.set('parseUnsignedInt(Ljava/lang/String;I)I', (_self, [value, radix], vm) => {
  const parsed = parseRadixDigits(value, radix, vm);
  return parsed === null ? 0 : Number(BigInt.asIntN(32, parsed));
});
INTEGER_STATIC.set('valueOf(Ljava/lang/String;I)Ljava/lang/Integer;', (_self, [value, radix], vm) => {
  const parsed = parseRadixDigits(value, radix, vm);
  return vm.wrapPeer({ value: parsed === null ? 0 : Number(BigInt.asIntN(32, parsed)) });
});
INTEGER_STATIC.set('hashCode(I)I', (_self, [value]) => toInt(value));
INTEGER_STATIC.set('compareUnsigned(II)I', (_self, [a, b]) => {
  const left = toInt(a) >>> 0;
  const right = toInt(b) >>> 0;
  return left < right ? -1 : left > right ? 1 : 0;
});
INTEGER_STATIC.set('toUnsignedLong(I)J', (_self, [value]) => BigInt(toInt(value) >>> 0));
INTEGER_STATIC.set('divideUnsigned(II)I', (_self, [a, b]) => {
  const divisor = toInt(b) >>> 0;
  if (divisor === 0) return 0;
  return Number(BigInt.asIntN(32, BigInt(Math.floor((toInt(a) >>> 0) / divisor))));
});
INTEGER_STATIC.set('remainderUnsigned(II)I', (_self, [a, b]) => {
  const divisor = toInt(b) >>> 0;
  if (divisor === 0) return 0;
  return Number(BigInt.asIntN(32, BigInt((toInt(a) >>> 0) % divisor)));
});
INTEGER_STATIC.set('rotateLeft(II)I', (_self, [value, distance]) => {
  const v = toInt(value);
  const d = ((toInt(distance) % 32) + 32) % 32;
  return ((v << d) | (v >>> (32 - d))) | 0;
});
INTEGER_STATIC.set('rotateRight(II)I', (_self, [value, distance]) => {
  const v = toInt(value);
  const d = ((toInt(distance) % 32) + 32) % 32;
  return ((v >>> d) | (v << (32 - d))) | 0;
});
INTEGER_STATIC.set('signum(I)I', (_self, [value]) => {
  const v = toInt(value);
  return v > 0 ? 1 : (v < 0 ? -1 : 0);
});
INTEGER_STATIC.set('reverseBytes(I)I', (_self, [value]) => {
  const v = toInt(value) >>> 0;
  return (((v >>> 24) & 0xff) | ((v >>> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24)) | 0;
});
INTEGER_STATIC.set('sum(II)I', (_self, [a, b]) => (toInt(a) + toInt(b)) | 0);
INTEGER_STATIC.set('max(II)I', (_self, [a, b]) => (toInt(a) >= toInt(b) ? toInt(a) : toInt(b)));
INTEGER_STATIC.set('min(II)I', (_self, [a, b]) => (toInt(a) <= toInt(b) ? toInt(a) : toInt(b)));
INTEGER_METHODS.set('byteValue()B', (self) => (toInt(self.value) << 24) >> 24);
INTEGER_METHODS.set('shortValue()S', (self) => (toInt(self.value) << 16) >> 16);
INTEGER_METHODS.set('floatValue()F', (self) => Number(toInt(self.value)));
INTEGER_METHODS.set('doubleValue()D', (self) => Number(toInt(self.value)));
INTEGER_METHODS.set('compareTo(Ljava/lang/Integer;)I', (self, [other]) => {
  const value = toInt(self.value);
  const target = toInt(other?.$peer?.value ?? other?.value ?? 0);
  return value < target ? -1 : value > target ? 1 : 0;
});
INTEGER_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) => {
  const value = toInt(self.value);
  const target = toInt(other?.$peer?.value ?? other?.value ?? 0);
  return value < target ? -1 : value > target ? 1 : 0;
});

FLOAT_STATIC.set('toHexString(F)Ljava/lang/String;', (_self, [value]) => {
  const number = Number(value);
  if (Number.isNaN(number)) return 'NaN';
  if (!Number.isFinite(number)) return number > 0 ? 'Infinity' : '-Infinity';
  const text = number.toString(16);
  return `0x${text}p0`;
});
FLOAT_STATIC.set('valueOf(Ljava/lang/String;)Ljava/lang/Float;', (_self, [value], vm) =>
  vm.wrapPeer({ value: parseFloat(jsString(value)) || 0 }));
FLOAT_STATIC.set('isNaN(F)Z', (_self, [value]) => (Number.isNaN(Number(value)) ? 1 : 0));
FLOAT_STATIC.set('isInfinite(F)Z', (_self, [value]) => (Number.isFinite(Number(value)) ? 0 : 1));
FLOAT_STATIC.set('isFinite(F)Z', (_self, [value]) => (Number.isFinite(Number(value)) ? 1 : 0));
FLOAT_STATIC.set('hashCode(F)I', (_self, [value]) => floatToRawIntBitsValue(value));
FLOAT_STATIC.set('floatToIntBits(F)I', (_self, [value]) => floatToRawIntBitsValue(value));
FLOAT_STATIC.set('floatToRawIntBits(F)I', (_self, [value]) => floatToRawIntBitsValue(value));
FLOAT_STATIC.set('intBitsToFloat(I)F', (_self, [bits]) => intBitsToFloatValue(bits));
FLOAT_STATIC.set('compare(FF)I', (_self, [a, b]) => compareFloatNumbers(a, b));
FLOAT_STATIC.set('sum(FF)F', (_self, [a, b]) => Number(a) + Number(b));
FLOAT_STATIC.set('max(FF)F', (_self, [a, b]) => (compareFloatNumbers(a, b) >= 0 ? Number(a) : Number(b)));
FLOAT_STATIC.set('min(FF)F', (_self, [a, b]) => (compareFloatNumbers(a, b) <= 0 ? Number(a) : Number(b)));
FLOAT_METHODS.set('<init>(Ljava/lang/String;)V', (self, [value]) => {
  self.value = parseFloat(jsString(value)) || 0;
});
FLOAT_METHODS.set('isNaN()Z', (self) => (Number.isNaN(Number(self.value)) ? 1 : 0));
FLOAT_METHODS.set('isInfinite()Z', (self) => (Number.isFinite(Number(self.value)) ? 0 : 1));
FLOAT_METHODS.set('byteValue()B', (self) => ((Number(self.value) | 0) << 24) >> 24);
FLOAT_METHODS.set('shortValue()S', (self) => ((Number(self.value) | 0) << 16) >> 16);
FLOAT_METHODS.set('intValue()I', (self) => Math.trunc(Number(self.value)) | 0);
FLOAT_METHODS.set('longValue()J', (self) => BigInt(Math.trunc(Number(self.value) || 0)));
FLOAT_METHODS.set('compareTo(Ljava/lang/Float;)I', (self, [other]) =>
  compareFloatNumbers(self.value, other?.$peer?.value ?? other?.value ?? 0));
FLOAT_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) =>
  compareFloatNumbers(self.value, other?.$peer?.value ?? other?.value ?? 0));

DOUBLE_STATIC.set('toHexString(D)Ljava/lang/String;', (_self, [value]) => {
  const number = Number(value);
  if (Number.isNaN(number)) return 'NaN';
  if (!Number.isFinite(number)) return number > 0 ? 'Infinity' : '-Infinity';
  return `0x${number.toString(16)}p0`;
});
DOUBLE_STATIC.set('valueOf(Ljava/lang/String;)Ljava/lang/Double;', (_self, [value], vm) =>
  vm.wrapPeer({ value: parseDouble(jsString(value)) }));
DOUBLE_STATIC.set('isFinite(D)Z', (_self, [value]) => (Number.isFinite(Number(value)) ? 1 : 0));
DOUBLE_STATIC.set('hashCode(D)I', (_self, [value]) => {
  const bits = doubleToRawLongBitsValue(value);
  return Number(BigInt.asIntN(32, bits ^ (bits >> 32n)));
});
DOUBLE_STATIC.set('doubleToLongBits(D)J', (_self, [value]) => doubleToRawLongBitsValue(value));
DOUBLE_STATIC.set('doubleToRawLongBits(D)J', (_self, [value]) => doubleToRawLongBitsValue(value));
DOUBLE_STATIC.set('longBitsToDouble(J)D', (_self, [bits]) => longBitsToDoubleValue(bits));
DOUBLE_STATIC.set('compare(DD)I', (_self, [a, b]) => compareFloatNumbers(a, b));
DOUBLE_STATIC.set('sum(DD)D', (_self, [a, b]) => Number(a) + Number(b));
DOUBLE_STATIC.set('max(DD)D', (_self, [a, b]) => (compareFloatNumbers(a, b) >= 0 ? Number(a) : Number(b)));
DOUBLE_STATIC.set('min(DD)D', (_self, [a, b]) => (compareFloatNumbers(a, b) <= 0 ? Number(a) : Number(b)));
DOUBLE_METHODS.set('<init>(Ljava/lang/String;)V', (self, [value]) => {
  self.value = parseDouble(jsString(value));
});
DOUBLE_METHODS.set('isNaN()Z', (self) => (Number.isNaN(Number(self.value)) ? 1 : 0));
DOUBLE_METHODS.set('isInfinite()Z', (self) => (Number.isFinite(Number(self.value)) ? 0 : 1));
DOUBLE_METHODS.set('byteValue()B', (self) => ((Number(self.value) | 0) << 24) >> 24);
DOUBLE_METHODS.set('shortValue()S', (self) => ((Number(self.value) | 0) << 16) >> 16);
DOUBLE_METHODS.set('intValue()I', (self) => Math.trunc(Number(self.value)) | 0);
DOUBLE_METHODS.set('longValue()J', (self) => BigInt(Math.trunc(Number(self.value) || 0)));
DOUBLE_METHODS.set('compareTo(Ljava/lang/Double;)I', (self, [other]) =>
  compareFloatNumbers(self.value, other?.$peer?.value ?? other?.value ?? 0));
DOUBLE_METHODS.set('compareTo(Ljava/lang/Object;)I', (self, [other]) =>
  compareFloatNumbers(self.value, other?.$peer?.value ?? other?.value ?? 0));

// ---- java.lang.StringBuffer（复用 StringBuilder 的真实缓冲语义）----
(() => {
  const builder = JAVA_CORE_CLASSES['Ljava/lang/StringBuilder;'];
  if (!builder) return;
  const buffer = nativeDef('Ljava/lang/StringBuffer;', {
    super: 'Ljava/lang/Object;',
    ctor: peerClass(function () {
      this.parts = [];
    }, { parts: [] }),
    methods: {},
    staticMethods: {},
  });
  for (const [key, fn] of builder.methods) {
    buffer.methods.set(key.split('Ljava/lang/StringBuilder;').join('Ljava/lang/StringBuffer;'), fn);
  }
  JAVA_CORE_CLASSES['Ljava/lang/StringBuffer;'] = buffer;
})();

// ---- java.text.FieldPosition / ParsePosition / AttributedCharacterIterator ----
JAVA_CORE_CLASSES['Ljava/text/FieldPosition;'] = nativeDef('Ljava/text/FieldPosition;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, field) {
    this.field = field ?? 0;
    this.beginIndex = 0;
    this.endIndex = 0;
  }, { field: 0, beginIndex: 0, endIndex: 0 }),
  methods: {
    '<init>(I)V': (self, [field]) => { self.field = toInt(field); },
    '<init>(Ljava/text/Format$Field;)V': (self, [field]) => { self.field = field ?? null; },
    'getField()I': (self) => toInt(self.field) | 0,
    'getFieldAttribute()Ljava/text/Format$Field;': (self) => self.fieldAttribute ?? null,
    'getBeginIndex()I': (self) => toInt(self.beginIndex),
    'getEndIndex()I': (self) => toInt(self.endIndex),
    'setBeginIndex(I)V': (self, [value]) => { self.beginIndex = toInt(value); },
    'setEndIndex(I)V': (self, [value]) => { self.endIndex = toInt(value); },
    'toString()Ljava/lang/String;': (self) => `java.text.FieldPosition[field=${toInt(self.field)},beginIndex=${toInt(self.beginIndex)},endIndex=${toInt(self.endIndex)}]`,
  },
});

JAVA_CORE_CLASSES['Ljava/text/ParsePosition;'] = nativeDef('Ljava/text/ParsePosition;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm, object, index) {
    this.index = index ?? 0;
    this.errorIndex = -1;
  }, { index: 0, errorIndex: -1 }),
  methods: {
    '<init>(I)V': (self, [index]) => { self.index = toInt(index); },
    'getIndex()I': (self) => toInt(self.index),
    'setIndex(I)V': (self, [index]) => { self.index = toInt(index); },
    'getErrorIndex()I': (self) => toInt(self.errorIndex),
    'setErrorIndex(I)V': (self, [index]) => { self.errorIndex = toInt(index); },
    'toString()Ljava/lang/String;': (self) => `java.text.ParsePosition[index=${toInt(self.index)},errorIndex=${toInt(self.errorIndex)}]`,
  },
});

JAVA_CORE_CLASSES['Ljava/text/AttributedCharacterIterator;'] = nativeDef('Ljava/text/AttributedCharacterIterator;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/text/CharacterIterator;'],
  ctor: peerClass(function (vm, object, text) {
    this.text = String(text ?? '');
    this.index = 0;
    this.attributes = [];
  }, { text: '', index: 0, attributes: [] }),
  methods: {
    'getText()Ljava/lang/String;': (self) => self.text,
    'getBeginIndex()I': () => 0,
    'getEndIndex()I': (self) => self.text.length,
    'getIndex()I': (self) => toInt(self.index),
    'setIndex(I)C': (self, [index]) => {
      self.index = Math.max(0, Math.min(self.text.length, toInt(index)));
      return self.text.charCodeAt(self.index) || 0xffff;
    },
    'current()C': (self) => self.text.charCodeAt(toInt(self.index)) || 0xffff,
    'first()C': (self) => {
      self.index = 0;
      return self.text.charCodeAt(0) || 0xffff;
    },
    'last()C': (self) => {
      self.index = Math.max(0, self.text.length - 1);
      return self.text.charCodeAt(self.index) || 0xffff;
    },
    'next()C': (self) => {
      if (self.index >= self.text.length) {
        self.index = self.text.length;
        return 0xffff;
      }
      self.index += 1;
      return self.index >= self.text.length ? 0xffff : self.text.charCodeAt(self.index);
    },
    'previous()C': (self) => {
      if (self.index <= 0) return 0xffff;
      self.index -= 1;
      return self.text.charCodeAt(self.index);
    },
    'getRunStart()I': (self) => toInt(self.index),
    'getRunLimit()I': (self) => self.text.length,
    'getRunStart(Ljava/util/Set;)I': (self) => toInt(self.index),
    'getRunLimit(Ljava/util/Set;)I': (self) => self.text.length,
    'getAttributes()Ljava/util/Set;': (self, _args, vm) => makeSet(vm, self.attributes ?? []),
    'getAllAttributeKeys()Ljava/util/Set;': (self, _args, vm) => makeSet(vm, self.attributes ?? []),
    'getAttribute(Ljava/lang/Object;)Ljava/lang/Object;': () => null,
    'clone()Ljava/lang/Object;': (self, _args, vm) => {
      const copy = vm.allocateRawObject('Ljava/text/AttributedCharacterIterator;');
      copy.$peer = { text: self.text, index: toInt(self.index), attributes: [...(self.attributes ?? [])] };
      return copy;
    },
  },
});

// ---- java.text.DecimalFormatSymbols 补全 ----
const DFS_METHODS = JAVA_CORE_CLASSES['Ljava/text/DecimalFormatSymbols;'].methods;
const DFS_STATIC = JAVA_CORE_CLASSES['Ljava/text/DecimalFormatSymbols;'].staticMethods;
function symbolChar(self, key, fallback) {
  const value = self[key];
  return (typeof value === 'string' ? value : fallback).charCodeAt(0);
}
function setSymbolChar(self, key, value) {
  self[key] = String.fromCharCode(toInt(value));
}
DFS_STATIC.set('getAvailableLocales()[Ljava/util/Locale;', (_self, _args, vm) => {
  const tags = ['zh-CN', 'zh-TW', 'en-US', 'en-GB', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU'];
  const array = vm.newArray('[Ljava/util/Locale;', tags.length, null);
  tags.forEach((tag, index) => { array.$data[index] = localeObject(vm, tag); });
  return array;
});
DFS_METHODS.set('getPerMill()C', (self) => symbolChar(self, 'perMill', '\u2030'));
DFS_METHODS.set('setPerMill(C)V', (self, [value]) => setSymbolChar(self, 'perMill', value));
DFS_METHODS.set('getPercent()C', (self) => symbolChar(self, 'percent', '%'));
DFS_METHODS.set('setPercent(C)V', (self, [value]) => setSymbolChar(self, 'percent', value));
DFS_METHODS.set('getDigit()C', (self) => symbolChar(self, 'digit', '#'));
DFS_METHODS.set('setDigit(C)V', (self, [value]) => setSymbolChar(self, 'digit', value));
DFS_METHODS.set('getPatternSeparator()C', (self) => symbolChar(self, 'patternSeparator', ';'));
DFS_METHODS.set('setPatternSeparator(C)V', (self, [value]) => setSymbolChar(self, 'patternSeparator', value));
DFS_METHODS.set('getInfinity()Ljava/lang/String;', (self) => self.infinity ?? '\u221e');
DFS_METHODS.set('setInfinity(Ljava/lang/String;)V', (self, [value]) => { self.infinity = jsString(value); });
DFS_METHODS.set('getNaN()Ljava/lang/String;', (self) => self.nan ?? 'NaN');
DFS_METHODS.set('setNaN(Ljava/lang/String;)V', (self, [value]) => { self.nan = jsString(value); });
DFS_METHODS.set('getMinusSign()C', (self) => symbolChar(self, 'minusSign', '-'));
DFS_METHODS.set('setMinusSign(C)V', (self, [value]) => setSymbolChar(self, 'minusSign', value));
DFS_METHODS.set('getCurrencySymbol()Ljava/lang/String;', (self) => self.currencySymbol ?? '\u00a4');
DFS_METHODS.set('setCurrencySymbol(Ljava/lang/String;)V', (self, [value]) => { self.currencySymbol = jsString(value); });
DFS_METHODS.set('getInternationalCurrencySymbol()Ljava/lang/String;', (self) => self.internationalCurrencySymbol ?? '');
DFS_METHODS.set('setInternationalCurrencySymbol(Ljava/lang/String;)V', (self, [value]) => {
  self.internationalCurrencySymbol = jsString(value);
});
DFS_METHODS.set('getCurrency()Ljava/util/Currency;', (self) => self.currency ?? null);
DFS_METHODS.set('setCurrency(Ljava/util/Currency;)V', (self, [value]) => { self.currency = value ?? null; });
DFS_METHODS.set('getMonetaryDecimalSeparator()C', (self) => symbolChar(self, 'monetaryDecimalSeparator', self.decimalSeparator || '.'));
DFS_METHODS.set('setMonetaryDecimalSeparator(C)V', (self, [value]) => setSymbolChar(self, 'monetaryDecimalSeparator', value));
DFS_METHODS.set('getExponentSeparator()Ljava/lang/String;', (self) => self.exponentSeparator ?? 'E');
DFS_METHODS.set('setExponentSeparator(Ljava/lang/String;)V', (self, [value]) => { self.exponentSeparator = jsString(value); });

// ---- java.text.DecimalFormat 补全 ----
const DF_METHODS = JAVA_CORE_CLASSES['Ljava/text/DecimalFormat;'].methods;
function decimalOptions(self) {
  if (!self.options) self.options = decimalFormatOptions('#.##');
  return self.options;
}
function formatDecimalValue(self, value) {
  const peer = typeof value === 'object' && value !== null ? (value.$peer ?? value) : null;
  let number = peer ? Number(peer.value) : Number(value);
  const options = decimalOptions(self);
  if (peer && peer.value !== undefined && Number.isFinite(number) && Number.isFinite(peer.scale)) {
    // BigDecimal 的 scale 就是它精确的十进制位数：按 scale 截断，避免 toFixed(max) 暴露 double 尾数噪声。
    const scale = Math.min(20, Math.max(0, Math.trunc(Number(peer.scale))));
    number = Number(number.toFixed(scale));
    options.maxFractionDigits = Math.min(options.maxFractionDigits ?? 2, scale);
  }
  return formatDecimalNumber(number, options);
}
function decimalNumberObject(vm, value, self) {
  if (self.options?.parseBigDecimal) return makeBigDecimal(vm, value, scaleOfText(String(value)));
  if (self.options?.parseIntegerOnly) {
    const object = vm.allocateRawObject('Ljava/lang/Long;');
    object.$peer = { value: BigInt(Math.trunc(value)) };
    return object;
  }
  const object = vm.allocateRawObject('Ljava/lang/Double;');
  object.$peer = { value: Number(value) };
  return object;
}
DF_METHODS.set('format(Ljava/lang/Object;Ljava/lang/StringBuffer;Ljava/text/FieldPosition;)Ljava/lang/StringBuffer;', (self, [value, buffer, position]) => {
  const text = formatDecimalValue(self, value);
  const start = (buffer?.$peer?.parts || []).join('').length;
  updateFieldPosition(position, start, start + text.length);
  return appendToCharBuffer(buffer, text);
});
DF_METHODS.set('format(DLjava/lang/StringBuffer;Ljava/text/FieldPosition;)Ljava/lang/StringBuffer;', (self, [value, buffer, position]) => {
  const text = formatDecimalNumber(Number(value), decimalOptions(self));
  const start = (buffer?.$peer?.parts || []).join('').length;
  updateFieldPosition(position, start, start + text.length);
  return appendToCharBuffer(buffer, text);
});
DF_METHODS.set('format(JLjava/lang/StringBuffer;Ljava/text/FieldPosition;)Ljava/lang/StringBuffer;', (self, [value, buffer, position]) => {
  const text = formatDecimalNumber(Number(toLong(value)), decimalOptions(self));
  const start = (buffer?.$peer?.parts || []).join('').length;
  updateFieldPosition(position, start, start + text.length);
  return appendToCharBuffer(buffer, text);
});
DF_METHODS.set('formatToCharacterIterator(Ljava/lang/Object;)Ljava/text/AttributedCharacterIterator;', (self, [value], vm) => {
  const text = formatDecimalValue(self, value);
  const iterator = vm.allocateRawObject('Ljava/text/AttributedCharacterIterator;');
  iterator.$peer = { text, index: 0, attributes: [] };
  return iterator;
});
DF_METHODS.set('parse(Ljava/lang/String;Ljava/text/ParsePosition;)Ljava/lang/Number;', (self, [text, position], vm) => {
  const parsed = parseDecimalValue(text, decimalOptions(self));
  const peer = position?.$peer;
  if (parsed === null) {
    if (peer) peer.errorIndex = toInt(peer.index);
    return null;
  }
  if (peer) {
    peer.index = String(jsString(text) ?? '').length;
    peer.errorIndex = -1;
  }
  return decimalNumberObject(vm, parsed, self);
});
DF_METHODS.set('setDecimalFormatSymbols(Ljava/text/DecimalFormatSymbols;)V', (self, [symbols]) => { self.symbols = symbols ?? null; });
DF_METHODS.set('getPositivePrefix()Ljava/lang/String;', (self) => String(decimalOptions(self).positivePrefix ?? ''));
DF_METHODS.set('setPositivePrefix(Ljava/lang/String;)V', (self, [value]) => { decimalOptions(self).positivePrefix = jsString(value); });
DF_METHODS.set('getNegativePrefix()Ljava/lang/String;', (self) => String(decimalOptions(self).negativePrefix ?? ''));
DF_METHODS.set('setNegativePrefix(Ljava/lang/String;)V', (self, [value]) => { decimalOptions(self).negativePrefix = jsString(value); });
DF_METHODS.set('getPositiveSuffix()Ljava/lang/String;', (self) => String(decimalOptions(self).positiveSuffix ?? ''));
DF_METHODS.set('setPositiveSuffix(Ljava/lang/String;)V', (self, [value]) => { decimalOptions(self).positiveSuffix = jsString(value); });
DF_METHODS.set('getNegativeSuffix()Ljava/lang/String;', (self) => String(decimalOptions(self).negativeSuffix ?? ''));
DF_METHODS.set('setNegativeSuffix(Ljava/lang/String;)V', (self, [value]) => { decimalOptions(self).negativeSuffix = jsString(value); });
DF_METHODS.set('getMultiplier()I', (self) => toInt(decimalOptions(self).multiplier));
DF_METHODS.set('setMultiplier(I)V', (self, [value]) => { decimalOptions(self).multiplier = toInt(value); });
DF_METHODS.set('isGroupingUsed()Z', (self) => (decimalOptions(self).grouping ? 1 : 0));
DF_METHODS.set('getGroupingSize()I', (self) => toInt(decimalOptions(self).groupingSize ?? 3));
DF_METHODS.set('setGroupingSize(I)V', (self, [value]) => { decimalOptions(self).groupingSize = Math.max(1, toInt(value)); });
DF_METHODS.set('isDecimalSeparatorAlwaysShown()Z', (self) => (decimalOptions(self).decimalSeparatorAlwaysShown ? 1 : 0));
DF_METHODS.set('isParseBigDecimal()Z', (self) => (decimalOptions(self).parseBigDecimal ? 1 : 0));
DF_METHODS.set('setParseBigDecimal(Z)V', (self, [value]) => { decimalOptions(self).parseBigDecimal = !!value; });
DF_METHODS.set('isParseIntegerOnly()Z', (self) => (decimalOptions(self).parseIntegerOnly ? 1 : 0));
DF_METHODS.set('setParseIntegerOnly(Z)V', (self, [value]) => { decimalOptions(self).parseIntegerOnly = !!value; });
DF_METHODS.set('toPattern()Ljava/lang/String;', (self) => String(decimalOptions(self).pattern ?? '#.##'));
DF_METHODS.set('toLocalizedPattern()Ljava/lang/String;', (self) => String(decimalOptions(self).pattern ?? '#.##'));
DF_METHODS.set('applyLocalizedPattern(Ljava/lang/String;)V', (self, [pattern]) => {
  self.options = decimalFormatOptions(jsString(pattern));
});
DF_METHODS.set('setMaximumIntegerDigits(I)V', (self, [value]) => {
  const options = decimalOptions(self);
  options.explicitMaxIntegerDigits = true;
  options.maxIntegerDigits = Math.max(0, toInt(value));
});
DF_METHODS.set('setMinimumIntegerDigits(I)V', (self, [value]) => {
  decimalOptions(self).minIntegerDigits = Math.max(0, toInt(value));
});
DF_METHODS.set('getMaximumIntegerDigits()I', (self) => {
  const options = decimalOptions(self);
  return options.explicitMaxIntegerDigits ? toInt(options.maxIntegerDigits) : 40;
});
DF_METHODS.set('getMinimumIntegerDigits()I', (self) => toInt(decimalOptions(self).minIntegerDigits ?? 1));
DF_METHODS.set('getMaximumFractionDigits()I', (self) => toInt(decimalOptions(self).maxFractionDigits));
DF_METHODS.set('getMinimumFractionDigits()I', (self) => toInt(decimalOptions(self).minFractionDigits));
DF_METHODS.set('getCurrency()Ljava/util/Currency;', (self) => self.currency ?? null);
DF_METHODS.set('setCurrency(Ljava/util/Currency;)V', (self, [value]) => { self.currency = value ?? null; });
DF_METHODS.set('getRoundingMode()Ljava/math/RoundingMode;', (self) => decimalOptions(self).roundingMode ?? null);

// ---- 集合：List 接口委托、CopyOnWriteArrayList/LinkedList/ArrayDeque 补全 ----
function listBacking(self) {
  if (!self || typeof self !== 'object') return null;
  if (Array.isArray(self.items)) return self.items;
  if (Array.isArray(self.setItems)) return self.setItems;
  if (Array.isArray(self.$data)) return self.$data;
  const peer = self.$peer;
  if (peer) {
    if (Array.isArray(peer.items)) return peer.items;
    if (Array.isArray(peer.setItems)) return peer.setItems;
  }
  return null;
}

function collectionArrayOf(other) {
  const items = collectionItems(other);
  if (items.length) return items;
  const backing = listBacking(other);
  return backing ? [...backing] : [];
}

function makeSpliterator(vm, items) {
  const object = vm.allocateRawObject('Ljava/util/Spliterator;');
  object.$peer = { items: [...(items || [])], cursor: 0 };
  return object;
}

JAVA_CORE_CLASSES['Ljava/util/Spliterator;'] = nativeDef('Ljava/util/Spliterator;', {
  super: 'Ljava/lang/Object;',
  staticFields: {
    'ORDERED:I': 16,
    'DISTINCT:I': 1,
    'SORTED:I': 4,
    'SIZED:I': 64,
    'NONNULL:I': 256,
    'IMMUTABLE:I': 1024,
    'CONCURRENT:I': 4096,
    'SUBSIZED:I': 16384,
  },
  methods: {
    'tryAdvance(Ljava/util/function/Consumer;)Z': (self, [consumer], vm) => {
      if (self.cursor >= self.items.length) return false;
      const value = self.items[self.cursor++];
      if (consumer) vm.invokeInterface(consumer, 'accept', '(Ljava/lang/Object;)V', [value]);
      return true;
    },
    'forEachRemaining(Ljava/util/function/Consumer;)V': (self, [consumer], vm) => {
      while (self.cursor < self.items.length) {
        const value = self.items[self.cursor++];
        if (consumer) vm.invokeInterface(consumer, 'accept', '(Ljava/lang/Object;)V', [value]);
      }
    },
    'trySplit()Ljava/util/Spliterator;': (self, _args, vm) => {
      const remaining = self.items.length - self.cursor;
      if (remaining < 2) return null;
      const half = self.cursor + Math.floor(remaining / 2);
      const head = self.items.slice(self.cursor, half);
      const split = makeSpliterator(vm, head);
      self.cursor = half;
      return split;
    },
    'estimateSize()J': (self) => BigInt(self.items.length - self.cursor),
    'getExactSizeIfKnown()J': (self) => BigInt(self.items.length - self.cursor),
    'characteristics()I': () => 16464,
    'hasCharacteristics(I)Z': (_self, [flags]) => ((16464 & toInt(flags)) === toInt(flags) ? 1 : 0),
    'getComparator()Ljava/util/Comparator;': () => null,
  },
});

const LIST_METHODS = JAVA_CORE_CLASSES['Ljava/util/List;'].methods;
const LIST_STATIC = JAVA_CORE_CLASSES['Ljava/util/List;'].staticMethods;
LIST_METHODS.set('add(Ljava/lang/Object;)Z', (self, [value]) => {
  const list = listBacking(self);
  if (!list) return false;
  list.push(value);
  return true;
});
LIST_METHODS.set('add(ILjava/lang/Object;)V', (self, [index, value]) => {
  const list = listBacking(self);
  if (list) list.splice(toInt(index), 0, value);
});
LIST_METHODS.set('remove(Ljava/lang/Object;)Z', (self, [value]) => {
  const list = listBacking(self);
  if (!list) return false;
  const index = list.findIndex((item) => refsEqual(item, value));
  if (index < 0) return false;
  list.splice(index, 1);
  return true;
});
LIST_METHODS.set('remove(I)Ljava/lang/Object;', (self, [index]) => {
  const list = listBacking(self);
  if (!list) return null;
  const removed = list.splice(toInt(index), 1);
  return removed.length ? removed[0] : null;
});
LIST_METHODS.set('clear()V', (self) => {
  const list = listBacking(self);
  if (list) list.length = 0;
});
LIST_METHODS.set('containsAll(Ljava/util/Collection;)Z', (self, [other]) => {
  const list = listBacking(self) || [];
  const source = collectionArrayOf(other);
  return source.every((item) => list.some((existing) => refsEqual(existing, item)));
});
LIST_METHODS.set('addAll(Ljava/util/Collection;)Z', (self, [other]) => {
  const list = listBacking(self);
  const source = collectionArrayOf(other);
  if (!list || !source.length) return false;
  list.push(...source);
  return true;
});
LIST_METHODS.set('addAll(ILjava/util/Collection;)Z', (self, [index, other]) => {
  const list = listBacking(self);
  const source = collectionArrayOf(other);
  if (!list || !source.length) return false;
  list.splice(Math.max(0, toInt(index)), 0, ...source);
  return true;
});
LIST_METHODS.set('removeAll(Ljava/util/Collection;)Z', (self, [other]) => {
  const list = listBacking(self);
  if (!list) return false;
  const source = collectionArrayOf(other);
  const before = list.length;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (source.some((item) => refsEqual(item, list[index]))) list.splice(index, 1);
  }
  return list.length !== before;
});
LIST_METHODS.set('retainAll(Ljava/util/Collection;)Z', (self, [other]) => {
  const list = listBacking(self);
  if (!list) return false;
  const source = collectionArrayOf(other);
  const before = list.length;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (!source.some((item) => refsEqual(item, list[index]))) list.splice(index, 1);
  }
  return list.length !== before;
});
LIST_METHODS.set('toArray([Ljava/lang/Object;)[Ljava/lang/Object;', (self, [target], vm) => {
  const list = listBacking(self) || [];
  const data = target?.$data;
  if (Array.isArray(data) && data.length >= list.length) {
    list.forEach((item, index) => { data[index] = item; });
    if (data.length > list.length) data[list.length] = null;
    return target;
  }
  const array = vm.newArray(target?.$type || '[Ljava/lang/Object;', list.length, null);
  list.forEach((item, index) => { array.$data[index] = item; });
  return array;
});
LIST_METHODS.set('replaceAll(Ljava/util/function/UnaryOperator;)V', (self, [operator], vm) => {
  const list = listBacking(self);
  if (!list) return;
  for (let index = 0; index < list.length; index += 1) {
    list[index] = vm.invokeByName('apply', '(Ljava/lang/Object;)Ljava/lang/Object;', operator, [list[index]]);
  }
});
LIST_METHODS.set('sort(Ljava/util/Comparator;)V', (self, [comparator], vm) => {
  const list = listBacking(self);
  if (!list) return;
  list.sort(comparator
    ? (a, b) => vm.invokeByName('compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', comparator, [a, b]) | 0
    : (a, b) => defaultArrayCompare(a, b));
});
LIST_METHODS.set('spliterator()Ljava/util/Spliterator;', (self, _args, vm) => makeSpliterator(vm, listBacking(self) || []));
const listOf = (vm, args) => makeList(vm, args);
LIST_STATIC.set('of()Ljava/util/List;', (_self, _args, vm) => listOf(vm, []));
LIST_STATIC.set('of(Ljava/lang/Object;)Ljava/util/List;', (_self, [a], vm) => listOf(vm, [a]));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;', (_self, args, vm) => listOf(vm, args));
LIST_STATIC.set('of([Ljava/lang/Object;)Ljava/util/List;', (_self, [array], vm) => listOf(vm, array?.$data ? [...array.$data] : []));
LIST_STATIC.set('copyOf(Ljava/util/Collection;)Ljava/util/List;', (_self, [other], vm) => listOf(vm, collectionArrayOf(other)));

const COWAL_METHODS = JAVA_CORE_CLASSES['Ljava/util/concurrent/CopyOnWriteArrayList;'].methods;
COWAL_METHODS.set('<init>([Ljava/lang/Object;)V', (self, [array]) => { self.items = array?.$data ? [...array.$data] : []; });
COWAL_METHODS.set('indexOf(Ljava/lang/Object;I)I', (self, [value, from]) => {
  const start = Math.max(0, toInt(from));
  for (let index = start; index < self.items.length; index += 1) {
    if (refsEqual(self.items[index], value)) return index;
  }
  return -1;
});
COWAL_METHODS.set('lastIndexOf(Ljava/lang/Object;)I', (self, [value]) => {
  for (let index = self.items.length - 1; index >= 0; index -= 1) {
    if (refsEqual(self.items[index], value)) return index;
  }
  return -1;
});
COWAL_METHODS.set('lastIndexOf(Ljava/lang/Object;I)I', (self, [value, from]) => {
  for (let index = Math.min(toInt(from), self.items.length - 1); index >= 0; index -= 1) {
    if (refsEqual(self.items[index], value)) return index;
  }
  return -1;
});

const LINKED_LIST_METHODS = JAVA_CORE_CLASSES['Ljava/util/LinkedList;'].methods;
LINKED_LIST_METHODS.set('getFirst()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items[0] ?? null;
});
LINKED_LIST_METHODS.set('getLast()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items[self.items.length - 1] ?? null;
});
LINKED_LIST_METHODS.set('remove()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items.shift();
});
LINKED_LIST_METHODS.set('removeFirstOccurrence(Ljava/lang/Object;)Z', (self, [value]) => {
  const index = self.items.findIndex((item) => refsEqual(item, value));
  if (index < 0) return false;
  self.items.splice(index, 1);
  return true;
});
LINKED_LIST_METHODS.set('removeLastOccurrence(Ljava/lang/Object;)Z', (self, [value]) => {
  for (let index = self.items.length - 1; index >= 0; index -= 1) {
    if (refsEqual(self.items[index], value)) {
      self.items.splice(index, 1);
      return true;
    }
  }
  return false;
});
LINKED_LIST_METHODS.set('descendingIterator()Ljava/util/Iterator;', (self, _args, vm) => makeIterator(vm, [...self.items].reverse()));

const DEQUE_METHODS = JAVA_CORE_CLASSES['Ljava/util/ArrayDeque;'].methods;
DEQUE_METHODS.set('<init>(I)V', (self) => { self.items = []; });
DEQUE_METHODS.set('<init>(Ljava/util/Collection;)V', (self, [other]) => { self.items = collectionArrayOf(other); });
DEQUE_METHODS.set('offerFirst(Ljava/lang/Object;)Z', (self, [value]) => { self.items.unshift(value); return true; });
DEQUE_METHODS.set('offerLast(Ljava/lang/Object;)Z', (self, [value]) => { self.items.push(value); return true; });
DEQUE_METHODS.set('removeFirst()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items.shift();
});
DEQUE_METHODS.set('removeLast()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items.pop();
});
DEQUE_METHODS.set('pollFirst()Ljava/lang/Object;', (self) => (self.items.length ? self.items.shift() : null));
DEQUE_METHODS.set('pollLast()Ljava/lang/Object;', (self) => (self.items.length ? self.items.pop() : null));
DEQUE_METHODS.set('getFirst()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items[0];
});
DEQUE_METHODS.set('getLast()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items[self.items.length - 1];
});
DEQUE_METHODS.set('peekFirst()Ljava/lang/Object;', (self) => self.items[0] ?? null);
DEQUE_METHODS.set('peekLast()Ljava/lang/Object;', (self) => self.items[self.items.length - 1] ?? null);
DEQUE_METHODS.set('removeFirstOccurrence(Ljava/lang/Object;)Z', (self, [value]) => {
  const index = self.items.findIndex((item) => refsEqual(item, value));
  if (index < 0) return false;
  self.items.splice(index, 1);
  return true;
});
DEQUE_METHODS.set('removeLastOccurrence(Ljava/lang/Object;)Z', (self, [value]) => {
  for (let index = self.items.length - 1; index >= 0; index -= 1) {
    if (refsEqual(self.items[index], value)) {
      self.items.splice(index, 1);
      return true;
    }
  }
  return false;
});
DEQUE_METHODS.set('remove()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items.shift();
});
DEQUE_METHODS.set('element()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items[0];
});
DEQUE_METHODS.set('push(Ljava/lang/Object;)V', (self, [value]) => { self.items.unshift(value); });
DEQUE_METHODS.set('pop()Ljava/lang/Object;', (self, _args, vm) => {
  if (!self.items.length) vm.throwException('Ljava/util/NoSuchElementException;', '');
  return self.items.shift();
});
DEQUE_METHODS.set('descendingIterator()Ljava/util/Iterator;', (self, _args, vm) => makeIterator(vm, [...self.items].reverse()));
DEQUE_METHODS.set('contains(Ljava/lang/Object;)Z', (self, [value]) => (self.items.some((item) => refsEqual(item, value)) ? 1 : 0));
DEQUE_METHODS.set('remove(Ljava/lang/Object;)Z', (self, [value]) => {
  const index = self.items.findIndex((item) => refsEqual(item, value));
  if (index < 0) return false;
  self.items.splice(index, 1);
  return true;
});
DEQUE_METHODS.set('clear()V', (self) => { self.items = []; });
DEQUE_METHODS.set('toArray()[Ljava/lang/Object;', (self, _args, vm) => vm.newArray('[Ljava/lang/Object;', [...self.items]));
DEQUE_METHODS.set('toArray([Ljava/lang/Object;)[Ljava/lang/Object;', (self, [target], vm) => {
  const data = target?.$data;
  if (Array.isArray(data) && data.length >= self.items.length) {
    self.items.forEach((item, index) => { data[index] = item; });
    if (data.length > self.items.length) data[self.items.length] = null;
    return target;
  }
  const array = vm.newArray(target?.$type || '[Ljava/lang/Object;', self.items.length, null);
  self.items.forEach((item, index) => { array.$data[index] = item; });
  return array;
});
DEQUE_METHODS.set('clone()Ljava/util/ArrayDeque;', (self, _args, vm) => {
  const copy = vm.allocateRawObject('Ljava/util/ArrayDeque;');
  copy.$peer = { items: [...self.items] };
  return copy;
});
DEQUE_METHODS.set('spliterator()Ljava/util/Spliterator;', (self, _args, vm) => makeSpliterator(vm, self.items));

// ---- java.time.Instant 与 java.util.Date 补全 ----
JAVA_CORE_CLASSES['Ljava/time/Instant;'] = nativeDef('Ljava/time/Instant;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.epochMilli = 0n;
  }, { epochMilli: 0n }),
  methods: {
    'toEpochMilli()J': (self) => BigInt(self.epochMilli ?? 0n),
    'getEpochSecond()J': (self) => BigInt(Number(self.epochMilli ?? 0n) / 1000 | 0),
    'getNano()I': (self) => (Number(self.epochMilli ?? 0n) % 1000) * 1000000,
    'toString()Ljava/lang/String;': (self) => new Date(Number(self.epochMilli ?? 0n)).toISOString(),
    'isBefore(Ljava/time/Instant;)Z': (self, [other]) => (BigInt(self.epochMilli ?? 0n) < BigInt(other?.$peer?.epochMilli ?? 0n) ? 1 : 0),
    'isAfter(Ljava/time/Instant;)Z': (self, [other]) => (BigInt(self.epochMilli ?? 0n) > BigInt(other?.$peer?.epochMilli ?? 0n) ? 1 : 0),
    'compareTo(Ljava/time/Instant;)I': (self, [other]) => {
      const left = BigInt(self.epochMilli ?? 0n);
      const right = BigInt(other?.$peer?.epochMilli ?? 0n);
      return left < right ? -1 : (left > right ? 1 : 0);
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (BigInt(self.epochMilli ?? 0n) === BigInt(other?.$peer?.epochMilli ?? 0n) ? 1 : 0),
    'plusMillis(J)Ljava/time/Instant;': (self, [amount], vm) => {
      const copy = vm.allocateRawObject('Ljava/time/Instant;');
      copy.$peer = { epochMilli: BigInt(self.epochMilli ?? 0n) + BigInt(amount) };
      return copy;
    },
    'minusMillis(J)Ljava/time/Instant;': (self, [amount], vm) => {
      const copy = vm.allocateRawObject('Ljava/time/Instant;');
      copy.$peer = { epochMilli: BigInt(self.epochMilli ?? 0n) - BigInt(amount) };
      return copy;
    },
  },
  staticMethods: {
    'now()Ljava/time/Instant;': (_self, _args, vm) => {
      const object = vm.allocateRawObject('Ljava/time/Instant;');
      object.$peer = { epochMilli: BigInt(Date.now()) };
      return object;
    },
    'ofEpochMilli(J)Ljava/time/Instant;': (_self, [milli], vm) => {
      const object = vm.allocateRawObject('Ljava/time/Instant;');
      object.$peer = { epochMilli: BigInt(milli) };
      return object;
    },
    'ofEpochSecond(J)Ljava/time/Instant;': (_self, [seconds], vm) => {
      const object = vm.allocateRawObject('Ljava/time/Instant;');
      object.$peer = { epochMilli: BigInt(seconds) * 1000n };
      return object;
    },
  },
});

// ---- java.time.format.DateTimeFormatter ----
// EvalEx 等表达式库在静态初始化里直接引用 ISO_* 常量，宿主必须给出非空实例。
function makeDateTimeFormatter(vm, pattern, kind = 'pattern') {
  const object = vm.allocateRawObject('Ljava/time/format/DateTimeFormatter;');
  object.$peer = { pattern: String(pattern ?? ''), kind };
  return object;
}

function temporalEpochMilli(value) {
  if (value === null || value === undefined) return null;
  const peer = value.$peer || value;
  if (peer.epochMilli !== undefined && peer.epochMilli !== null) return Number(peer.epochMilli);
  if (peer.time !== undefined && peer.time !== null) return Number(peer.time);
  if (peer.date instanceof Date) return peer.date.getTime();
  if (typeof peer.$formatted === 'string') {
    const parsed = Date.parse(peer.$formatted);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

JAVA_CORE_CLASSES['Ljava/time/format/DateTimeFormatter;'] = nativeDef('Ljava/time/format/DateTimeFormatter;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.pattern = '';
    this.kind = 'pattern';
  }, { pattern: '', kind: 'pattern' }),
  staticFields: new Map([
    ['ISO_DATE_TIME:Ljava/time/format/DateTimeFormatter;', { lazy: (vm) => makeDateTimeFormatter(vm, 'iso-date-time', 'iso') }],
    ['ISO_DATE:Ljava/time/format/DateTimeFormatter;', { lazy: (vm) => makeDateTimeFormatter(vm, 'iso-date', 'iso') }],
    ['ISO_LOCAL_DATE_TIME:Ljava/time/format/DateTimeFormatter;', { lazy: (vm) => makeDateTimeFormatter(vm, 'iso-local-date-time', 'iso') }],
    ['ISO_LOCAL_DATE:Ljava/time/format/DateTimeFormatter;', { lazy: (vm) => makeDateTimeFormatter(vm, 'iso-local-date', 'iso') }],
    ['RFC_1123_DATE_TIME:Ljava/time/format/DateTimeFormatter;', { lazy: (vm) => makeDateTimeFormatter(vm, 'rfc-1123', 'rfc1123') }],
  ]),
  staticMethods: {
    'ofPattern(Ljava/lang/String;)Ljava/time/format/DateTimeFormatter;': (_self, [pattern], vm) => makeDateTimeFormatter(vm, jsString(pattern)),
    'ofPattern(Ljava/lang/String;Ljava/util/Locale;)Ljava/time/format/DateTimeFormatter;': (_self, [pattern], vm) => makeDateTimeFormatter(vm, jsString(pattern)),
  },
  methods: {
    'format(Ljava/time/temporal/TemporalAccessor;)Ljava/lang/String;': (self, [value]) => {
      const formatted = value?.$peer?.$formatted;
      const milli = temporalEpochMilli(value);
      if (milli === null) return typeof formatted === 'string' ? formatted : '';
      const date = new Date(milli);
      return self.kind === 'rfc1123' ? date.toUTCString() : date.toISOString();
    },
    'parse(Ljava/lang/CharSequence;)Ljava/time/temporal/TemporalAccessor;': (self, [text], vm) => {
      const raw = jsString(text);
      const parsed = Date.parse(raw);
      const object = vm.allocateRawObject('Ljava/time/temporal/TemporalAccessor;');
      object.$peer = { $formatted: raw, epochMilli: Number.isNaN(parsed) ? 0 : parsed, kind: self.kind };
      return object;
    },
    'withZone(Ljava/time/ZoneId;)Ljava/time/format/DateTimeFormatter;': (self, [_zone], vm) => {
      const copy = vm.allocateRawObject('Ljava/time/format/DateTimeFormatter;');
      copy.$peer = { pattern: self.pattern, kind: self.kind };
      return copy;
    },
    'toString()Ljava/lang/String;': (self) => self.pattern || '',
  },
});

const DATE_METHODS = JAVA_CORE_CLASSES['Ljava/util/Date;'].methods;
const DATE_STATIC = JAVA_CORE_CLASSES['Ljava/util/Date;'].staticMethods;
function datePeer(self) {
  return { date: new Date(Number(self.time ?? 0)) };
}
function storeDate(self, date) {
  self.time = date.getTime();
}
DATE_METHODS.set('<init>(III)V', (self, [year, month, day]) => {
  storeDate(self, new Date(Number(year) + 1900, toInt(month), toInt(day)));
});
DATE_METHODS.set('<init>(IIIII)V', (self, [year, month, day, hour, minute]) => {
  storeDate(self, new Date(Number(year) + 1900, toInt(month), toInt(day), toInt(hour), toInt(minute)));
});
DATE_METHODS.set('<init>(IIIIII)V', (self, [year, month, day, hour, minute, second]) => {
  storeDate(self, new Date(Number(year) + 1900, toInt(month), toInt(day), toInt(hour), toInt(minute), toInt(second)));
});
DATE_METHODS.set('<init>(Ljava/lang/String;)V', (self, [text]) => {
  const parsed = Date.parse(jsString(text));
  self.time = Number.isNaN(parsed) ? 0 : parsed;
});
DATE_METHODS.set('getYear()I', (self) => datePeer(self).date.getFullYear() - 1900);
DATE_METHODS.set('setYear(I)V', (self, [year]) => {
  const { date } = datePeer(self);
  const value = toInt(year);
  date.setFullYear(value >= 0 && value <= 99 ? value + 1900 : value);
  storeDate(self, date);
});
DATE_METHODS.set('getMonth()I', (self) => datePeer(self).date.getMonth());
DATE_METHODS.set('setMonth(I)V', (self, [month]) => {
  const { date } = datePeer(self);
  date.setMonth(toInt(month));
  storeDate(self, date);
});
DATE_METHODS.set('getDate()I', (self) => datePeer(self).date.getDate());
DATE_METHODS.set('setDate(I)V', (self, [day]) => {
  const { date } = datePeer(self);
  date.setDate(toInt(day));
  storeDate(self, date);
});
DATE_METHODS.set('getDay()I', (self) => datePeer(self).date.getDay());
DATE_METHODS.set('getHours()I', (self) => datePeer(self).date.getHours());
DATE_METHODS.set('setHours(I)V', (self, [hour]) => {
  const { date } = datePeer(self);
  date.setHours(toInt(hour));
  storeDate(self, date);
});
DATE_METHODS.set('getMinutes()I', (self) => datePeer(self).date.getMinutes());
DATE_METHODS.set('setMinutes(I)V', (self, [minute]) => {
  const { date } = datePeer(self);
  date.setMinutes(toInt(minute));
  storeDate(self, date);
});
DATE_METHODS.set('getSeconds()I', (self) => datePeer(self).date.getSeconds());
DATE_METHODS.set('setSeconds(I)V', (self, [second]) => {
  const { date } = datePeer(self);
  date.setSeconds(toInt(second));
  storeDate(self, date);
});
DATE_METHODS.set('toLocaleString()Ljava/lang/String;', (self) => datePeer(self).date.toLocaleString());
DATE_METHODS.set('toGMTString()Ljava/lang/String;', (self) => datePeer(self).date.toUTCString());
DATE_METHODS.set('getTimezoneOffset()I', (self) => -datePeer(self).date.getTimezoneOffset());
DATE_METHODS.set('toInstant()Ljava/time/Instant;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/time/Instant;');
  object.$peer = { epochMilli: BigInt(Math.trunc(Number(self.time ?? 0))) };
  return object;
});
DATE_STATIC.set('UTC(IIIIII)J', (_self, [year, month, day, hour, minute, second]) =>
  BigInt(Date.UTC(Number(year) + 1900, toInt(month), toInt(day), toInt(hour), toInt(minute), toInt(second))));
DATE_STATIC.set('parse(Ljava/lang/String;)J', (_self, [text]) => {
  const parsed = Date.parse(jsString(text));
  return BigInt(Number.isNaN(parsed) ? 0 : parsed);
});
DATE_STATIC.set('from(Ljava/time/Instant;)Ljava/util/Date;', (_self, [instant], vm) => {
  const object = vm.allocateRawObject('Ljava/util/Date;');
  object.$peer = { time: Number(instant?.$peer?.epochMilli ?? 0) };
  return object;
});

/* ===== java.util.Timer / TimerTask 与 java.text.SimpleDateFormat 真实语义 ===== */

function timerTaskPeerOf(task, vm) {
  if (task === null || task === undefined) return null;
  if (task.$peer) return task.$peer;
  if (vm?.registry?.getPeer) {
    try {
      return vm.registry.getPeer(task);
    } catch (_error) {
      return task;
    }
  }
  return task;
}

/** 把任务挂到 Timer 的调度表：period>0 时按固定间隔重复，否则单次执行。 */
function scheduleTimerTask(self, task, delayMillis, periodMillis, fixedRate, vm) {
  const peer = timerTaskPeerOf(task, vm);
  if (!peer) {
    vm?.throwException('Ljava/lang/IllegalArgumentException;', 'task is null');
    return;
  }
  if (self.cancelled) {
    vm?.throwException('Ljava/lang/IllegalStateException;', 'Timer already cancelled.');
    return;
  }
  if (peer.cancelled || peer.$timer) {
    vm?.throwException('Ljava/lang/IllegalStateException;', 'Task already scheduled or cancelled');
    return;
  }
  const delay = Math.max(0, Number(delayMillis) || 0);
  const period = Math.max(0, Number(periodMillis) || 0);
  const entry = {
    task,
    peer,
    period,
    fixedRate: !!fixedRate,
    cancelled: false,
    timer: null,
    executionTime: Date.now() + delay,
  };
  peer.$timer = self;
  peer.scheduledExecutionTime = entry.executionTime;
  self.scheduled = self.scheduled || [];
  self.scheduled.push(entry);
  const run = () => {
    entry.timer = null;
    if (entry.cancelled || self.cancelled || peer.cancelled) return;
    peer.scheduledExecutionTime = entry.executionTime;
    try {
      vm?.runRunnable ? vm.runRunnable(task) : undefined;
    } catch (error) {
      vm?.log?.('warn', 'Timer', `TimerTask 未捕获异常: ${error?.message || error}`);
    }
    if (!peer.cancelled && !self.cancelled && period > 0) {
      entry.executionTime = fixedRate
        ? entry.executionTime + period
        : Date.now() + period;
      const wait = Math.max(0, entry.executionTime - Date.now());
      entry.timer = scheduleTimerCallback(run, wait);
    } else {
      const index = self.scheduled?.indexOf(entry) ?? -1;
      if (index >= 0 && self.scheduled) {
        // 单次任务执行完即从调度表移除，purge 不再统计。
        self.scheduled.splice(index, 1);
      }
      peer.$timer = null;
    }
  };
  entry.timer = scheduleTimerCallback(run, delay);
}

/** Node CLI 下让线程池定时器不阻塞进程退出；浏览器里 setTimeout 返回数字，无 unref。 */
function scheduleTimerCallback(callback, delay) {
  const handle = setTimeout(callback, delay);
  handle?.unref?.();
  return handle;
}

JAVA_CORE_CLASSES['Ljava/util/TimerTask;'] = nativeDef('Ljava/util/TimerTask;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.cancelled = false;
    this.$timer = null;
    this.scheduledExecutionTime = 0;
  }, { cancelled: false, $timer: null, scheduledExecutionTime: 0 }),
  methods: {
    'run()V': () => undefined,
    'cancel()Z': (self) => {
      const first = !self.cancelled;
      self.cancelled = true;
      if (self.$timer?.scheduled) {
        const entry = self.$timer.scheduled.find((item) => item.peer === self);
        if (entry && !entry.cancelled) {
          entry.cancelled = true;
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
        }
      }
      return first ? 1 : 0;
    },
    'scheduledExecutionTime()J': (self) => BigInt(self.scheduledExecutionTime || 0),
  },
});

JAVA_CORE_CLASSES['Ljava/util/Timer;'] = nativeDef('Ljava/util/Timer;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.cancelled = false;
    this.scheduled = [];
  }, { cancelled: false, scheduled: [] }),
  methods: {
    '<init>()V': (self) => { self.cancelled = false; self.scheduled = []; },
    '<init>(Z)V': (self) => { self.cancelled = false; self.scheduled = []; },
    '<init>(Ljava/lang/String;)V': (self, [name]) => { self.name = jsString(name) || ''; self.cancelled = false; self.scheduled = []; },
    '<init>(Ljava/lang/String;Z)V': (self, [name]) => { self.name = jsString(name) || ''; self.cancelled = false; self.scheduled = []; },
    'schedule(Ljava/util/TimerTask;J)V': (self, [task, delay], vm) => {
      scheduleTimerTask(self, task, delay, 0, false, vm);
    },
    'schedule(Ljava/util/TimerTask;JJ)V': (self, [task, delay, period], vm) => {
      scheduleTimerTask(self, task, delay, period, false, vm);
    },
    'schedule(Ljava/util/TimerTask;Ljava/util/Date;)V': (self, [task, date], vm) => {
      const target = Number(date?.$peer?.time ?? date?.time ?? Date.now());
      scheduleTimerTask(self, task, target - Date.now(), 0, false, vm);
    },
    'schedule(Ljava/util/TimerTask;Ljava/util/Date;J)V': (self, [task, date, period], vm) => {
      const target = Number(date?.$peer?.time ?? date?.time ?? Date.now());
      scheduleTimerTask(self, task, target - Date.now(), period, false, vm);
    },
    'scheduleAtFixedRate(Ljava/util/TimerTask;JJ)V': (self, [task, delay, period], vm) => {
      scheduleTimerTask(self, task, delay, period, true, vm);
    },
    'scheduleAtFixedRate(Ljava/util/TimerTask;Ljava/util/Date;J)V': (self, [task, date, period], vm) => {
      const target = Number(date?.$peer?.time ?? date?.time ?? Date.now());
      scheduleTimerTask(self, task, target - Date.now(), period, true, vm);
    },
    'cancel()V': (self) => {
      self.cancelled = true;
      for (const entry of self.scheduled || []) {
        entry.cancelled = true;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
      }
    },
    'purge()I': (self) => {
      const kept = [];
      let purged = 0;
      for (const entry of self.scheduled || []) {
        if (entry.cancelled || entry.peer?.cancelled) {
          purged += 1;
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          if (entry.peer) entry.peer.$timer = null;
        } else {
          kept.push(entry);
        }
      }
      self.scheduled = kept;
      return purged;
    },
  },
});

/** SimpleDateFormat 的 Locale → BCP-47 标签。 */
function dateFormatLocaleTag(locale) {
  const peer = locale?.$peer ?? locale;
  if (!peer) return 'en-US';
  const language = peer.language || 'en';
  return peer.country ? `${language}-${peer.country}` : language;
}

function intlDatePart(date, localeTag, options, type) {
  try {
    const parts = new Intl.DateTimeFormat(localeTag, options).formatToParts(date);
    return parts.find((part) => part.type === type)?.value ?? '';
  } catch (_error) {
    return '';
  }
}

/** 按 Java SimpleDateFormat 的 pattern 语义格式化本地时间。 */
function javaDateFormatText(pattern, date, locale) {
  const text = String(pattern ?? '');
  const localeTag = dateFormatLocaleTag(locale);
  const pad = (value, width) => String(value).padStart(width, '0');
  const hours24 = date.getHours();
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const dayOfYear = Math.floor(
    (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / 86400000,
  ) + 1;
  const offsetMinutes = -date.getTimezoneOffset();
  const offsetSign = offsetMinutes < 0 ? '-' : '+';
  const absOffset = Math.abs(offsetMinutes);
  const offsetHours = pad(Math.floor(absOffset / 60), 2);
  const offsetMins = pad(absOffset % 60, 2);
  const dayOfWeek = ((date.getDay() + 6) % 7) + 1;
  const weekOfYear = Math.ceil((dayOfYear + new Date(date.getFullYear(), 0, 1).getDay()) / 7);
  const weekOfMonth = Math.ceil((date.getDate() + new Date(date.getFullYear(), date.getMonth(), 1).getDay()) / 7);
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === "'") {
      if (text[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < text.length && text[j] !== "'") out += text[j++];
      i = j + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    let run = 1;
    while (text[i + run] === ch) run += 1;
    switch (ch) {
      case 'G':
        out += run >= 4 ? (date.getFullYear() > 0 ? 'Anno Domini' : 'Before Christ') : (date.getFullYear() > 0 ? 'AD' : 'BC');
        break;
      case 'y': {
        const year = date.getFullYear();
        out += run === 2 ? pad(((year % 100) + 100) % 100, 2) : (run === 1 ? String(year) : pad(year, run));
        break;
      }
      case 'M':
      case 'L':
        out += run >= 4
          ? intlDatePart(date, localeTag, { month: 'long' }, 'month')
          : (run === 3
            ? intlDatePart(date, localeTag, { month: 'short' }, 'month')
            : pad(date.getMonth() + 1, run));
        break;
      case 'd':
        out += pad(date.getDate(), run);
        break;
      case 'D':
        out += pad(dayOfYear, run >= 3 ? run : 3);
        break;
      case 'E':
        out += intlDatePart(date, localeTag, { weekday: run >= 4 ? 'long' : 'short' }, 'weekday');
        break;
      case 'u':
        out += pad(dayOfWeek, run);
        break;
      case 'a': {
        const period = intlDatePart(date, localeTag, { hour: 'numeric', hour12: true }, 'dayPeriod');
        out += period || (hours24 < 12 ? 'AM' : 'PM');
        break;
      }
      case 'H':
        out += pad(hours24, run);
        break;
      case 'k':
        out += pad(hours24 === 0 ? 24 : hours24, run);
        break;
      case 'K':
        out += pad(hours24 % 12, run);
        break;
      case 'h':
        out += pad(hours12, run);
        break;
      case 'm':
        out += pad(date.getMinutes(), run);
        break;
      case 's':
        out += pad(date.getSeconds(), run);
        break;
      case 'S':
        out += pad(date.getMilliseconds(), run >= 3 ? run : 3);
        break;
      case 'Q':
        out += pad(Math.floor(date.getMonth() / 3) + 1, run);
        break;
      case 'w':
        out += pad(weekOfYear, run);
        break;
      case 'W':
        out += pad(weekOfMonth, run);
        break;
      case 'z': {
        const zone = intlDatePart(date, localeTag, { timeZoneName: 'short' }, 'timeZoneName');
        out += zone || `GMT${offsetSign}${offsetHours}:${offsetMins}`;
        break;
      }
      case 'Z':
        out += `${offsetSign}${offsetHours}${offsetMins}`;
        break;
      case 'X':
        if (absOffset === 0) out += 'Z';
        else if (run === 3) out += `${offsetSign}${offsetHours}:${offsetMins}`;
        else out += `${offsetSign}${offsetHours}${run >= 4 ? offsetMins : ''}`;
        break;
      default:
        out += text.slice(i, i + run);
        break;
    }
    i += run;
  }
  return out;
}

JAVA_CORE_CLASSES['Ljava/text/SimpleDateFormat;'] = nativeDef('Ljava/text/SimpleDateFormat;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.pattern = 'yyyy-MM-dd HH:mm:ss';
    this.locale = null;
  }, { pattern: 'yyyy-MM-dd HH:mm:ss', locale: null }),
  methods: {
    '<init>()V': (self) => { self.pattern = 'yyyy-MM-dd HH:mm:ss'; self.locale = null; },
    '<init>(Ljava/lang/String;)V': (self, [pattern]) => { self.pattern = jsString(pattern); self.locale = null; },
    '<init>(Ljava/lang/String;Ljava/util/Locale;)V': (self, [pattern, locale]) => {
      self.pattern = jsString(pattern);
      self.locale = locale ?? null;
    },
    'format(Ljava/util/Date;)Ljava/lang/String;': (self, [value]) => {
      const time = Number(value?.$peer?.time ?? value?.time ?? Date.now());
      return javaDateFormatText(self.pattern, new Date(time), self.locale);
    },
    'format(Ljava/lang/Object;)Ljava/lang/String;': (self, [value]) => {
      const time = Number(value?.$peer?.time ?? value?.time ?? Date.now());
      return javaDateFormatText(self.pattern, new Date(time), self.locale);
    },
    'format(J)Ljava/lang/String;': (self, [value]) => javaDateFormatText(self.pattern, new Date(Number(value)), self.locale),
    'applyPattern(Ljava/lang/String;)V': (self, [pattern]) => { self.pattern = jsString(pattern); },
    'toPattern()Ljava/lang/String;': (self) => self.pattern || '',
    'setLenient(Z)V': (self, [lenient]) => { self.lenient = !!lenient; },
    'isLenient()Z': (self) => (self.lenient === false ? 0 : 1),
    'setTimeZone(Ljava/util/TimeZone;)V': (self, [zone]) => { self.timeZone = zone ?? null; },
    'getTimeZone()Ljava/util/TimeZone;': (self, _args, vm) => self.timeZone ?? vm.instantiate('Ljava/util/TimeZone;', []),
  },
});

// ---- java.io.PrintStream 真实字节输出 ----
function printStreamTarget(self) {
  return self?.$target ?? null;
}
function emitPrintBytes(self, bytes) {
  const target = printStreamTarget(self);
  const peer = target?.$peer ?? target;
  if (peer && Array.isArray(peer.$buffer)) {
    for (const byte of bytes) peer.$buffer.push(byte & 0xff);
    return true;
  }
  if (peer && peer.$targetPath) {
    VIRTUAL_FS.write(peer.$targetPath, Uint8Array.from(bytes));
    return true;
  }
  return false;
}
function printStreamEmit(self, text, vm, newline = false) {
  const payload = String(text) + (newline ? '\n' : '');
  const bytes = Array.from(new TextEncoder().encode(payload));
  if (emitPrintBytes(self, bytes)) return;
  vm.log('info', 'System.out', payload.replace(/\n$/, ''));
}
function printStreamForPath(vm, path) {
  const stream = vm.allocateRawObject('Ljava/io/OutputStream;');
  stream.$peer = { $targetPath: VIRTUAL_FS.normalize(path), $buffer: [] };
  return stream;
}
function printValueText(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value);
  if (value && typeof value === 'object' && value.$type === '[C' && Array.isArray(value.$data)) {
    return value.$data.map((c) => String.fromCharCode(c & 0xffff)).join('');
  }
  if (isJavaArray(value) && value.$type === '[C') return value.$data.map((c) => String.fromCharCode(c & 0xffff)).join('');
  return jsString(value);
}
const PRINT_METHODS = JAVA_CORE_CLASSES['Ljava/io/PrintStream;'].methods;
PRINT_METHODS.set('<init>(Ljava/io/OutputStream;)V', (self, [stream]) => { self.$target = stream ?? null; self.autoFlush = false; });
PRINT_METHODS.set('<init>(Ljava/io/OutputStream;Z)V', (self, [stream, autoFlush]) => { self.$target = stream ?? null; self.autoFlush = !!autoFlush; });
PRINT_METHODS.set('<init>(Ljava/io/OutputStream;ZLjava/lang/String;)V', (self, [stream, autoFlush, encoding]) => {
  self.$target = stream ?? null;
  self.autoFlush = !!autoFlush;
  self.encoding = jsString(encoding);
});
PRINT_METHODS.set('<init>(Ljava/lang/String;)V', (self, [path], vm) => { self.$target = printStreamForPath(vm, jsString(path)); });
PRINT_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;)V', (self, [path, encoding], vm) => {
  self.$target = printStreamForPath(vm, jsString(path));
  self.encoding = jsString(encoding);
});
PRINT_METHODS.set('<init>(Ljava/io/File;)V', (self, [file], vm) => {
  self.$target = printStreamForPath(vm, file?.path ?? file?.$peer?.path ?? '/tmp/printstream.txt');
});
PRINT_METHODS.set('<init>(Ljava/io/File;Ljava/lang/String;)V', (self, [file, encoding], vm) => {
  self.$target = printStreamForPath(vm, file?.path ?? file?.$peer?.path ?? '/tmp/printstream.txt');
  self.encoding = jsString(encoding);
});
PRINT_METHODS.set('flush()V', (self) => {
  const target = printStreamTarget(self);
  const peer = target?.$peer ?? target;
  if (peer) flushOutputStreamSink(peer);
});
PRINT_METHODS.set('close()V', (self) => {
  const target = printStreamTarget(self);
  const peer = target?.$peer ?? target;
  if (peer) flushOutputStreamSink(peer);
  self.closed = true;
});
PRINT_METHODS.set('checkError()Z', (self) => (self.errorFlag ? 1 : 0));
PRINT_METHODS.set('setError()V', (self) => { self.errorFlag = true; });
PRINT_METHODS.set('clearError()V', (self) => { self.errorFlag = false; });
PRINT_METHODS.set('write(I)V', (self, [value], vm) => { printStreamEmit(self, String.fromCharCode(toInt(value) & 0xff), vm); });
PRINT_METHODS.set('write([BII)V', (self, [bytes, offset, length]) => {
  const data = bytes?.$data || [];
  const start = toInt(offset);
  const count = toInt(length);
  const target = printStreamTarget(self);
  const peer = target?.$peer ?? target;
  if (peer && Array.isArray(peer.$buffer)) {
    for (let index = start; index < start + count && index < data.length; index++) peer.$buffer.push(data[index] & 0xff);
  }
});
PRINT_METHODS.set('print(Z)V', (self, [value], vm) => printStreamEmit(self, value ? 'true' : 'false', vm));
PRINT_METHODS.set('print(C)V', (self, [value], vm) => printStreamEmit(self, String.fromCharCode(toInt(value)), vm));
PRINT_METHODS.set('print(J)V', (self, [value], vm) => printStreamEmit(self, String(toLong(value)), vm));
PRINT_METHODS.set('print(F)V', (self, [value], vm) => printStreamEmit(self, String(Number(value)), vm));
PRINT_METHODS.set('print(D)V', (self, [value], vm) => printStreamEmit(self, String(Number(value)), vm));
PRINT_METHODS.set('print([C)V', (self, [value], vm) => printStreamEmit(self, printValueText(value), vm));
PRINT_METHODS.set('println(C)V', (self, [value], vm) => printStreamEmit(self, String.fromCharCode(toInt(value)), vm, true));
PRINT_METHODS.set('println([C)V', (self, [value], vm) => printStreamEmit(self, printValueText(value), vm, true));
PRINT_METHODS.set('printf(Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintStream;', (self, [format, args], vm) => {
  printStreamEmit(self, formatJavaString(format, args, vm), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('printf(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintStream;', (self, [_locale, format, args], vm) => {
  printStreamEmit(self, formatJavaString(format, args, vm), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintStream;', (self, [format, args], vm) => {
  printStreamEmit(self, formatJavaString(format, args, vm), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('format(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintStream;', (self, [_locale, format, args], vm) => {
  printStreamEmit(self, formatJavaString(format, args, vm), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('append(Ljava/lang/CharSequence;)Ljava/io/PrintStream;', (self, [text], vm) => {
  printStreamEmit(self, jsString(text), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('append(Ljava/lang/CharSequence;II)Ljava/io/PrintStream;', (self, [text, start, end], vm) => {
  printStreamEmit(self, jsString(text).slice(toInt(start), toInt(end)), vm);
  return self.$object ?? self;
});
PRINT_METHODS.set('append(C)Ljava/io/PrintStream;', (self, [value], vm) => {
  printStreamEmit(self, String.fromCharCode(toInt(value)), vm);
  return self.$object ?? self;
});

// ---- java.net.URLConnection / FileNameMap 补全 ----
const MIME_BY_EXTENSION = {
  txt: 'text/plain', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'application/javascript',
  json: 'application/json', xml: 'application/xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf',
  zip: 'application/zip', gz: 'application/gzip', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm',
  wav: 'audio/wav', apk: 'application/vnd.android.package-archive', ttf: 'font/ttf', otf: 'font/otf',
};
JAVA_CORE_CLASSES['Ljava/net/FileNameMap;'] = nativeDef('Ljava/net/FileNameMap;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getContentTypeFor(Ljava/lang/String;)Ljava/lang/String;': (self, [name]) => {
      const table = self.map || MIME_BY_EXTENSION;
      const key = String(jsString(name)).split('.').pop().toLowerCase();
      return table[key] ?? null;
    },
  },
});
let DEFAULT_FILE_NAME_MAP = null;
function defaultFileNameMap(vm) {
  if (!DEFAULT_FILE_NAME_MAP) {
    DEFAULT_FILE_NAME_MAP = vm.allocateRawObject('Ljava/net/FileNameMap;');
    DEFAULT_FILE_NAME_MAP.$peer = { map: MIME_BY_EXTENSION };
  }
  return DEFAULT_FILE_NAME_MAP;
}
function mimeTypeForName(name) {
  const key = String(name ?? '').split('.').pop().toLowerCase();
  return MIME_BY_EXTENSION[key] ?? null;
}
const URL_CONNECTION_DEFAULTS = {
  allowUserInteraction: false,
  useCaches: true,
  ifModifiedSince: 0n,
  requestProperties: new Map(),
  contentHandlerFactory: null,
  fileNameMap: null,
};
function connectionPeer(self) {
  if (self?.$peer) return self.$peer;
  if (!self || typeof self !== 'object') return {};
  if (!(self.headers instanceof Map)) self.headers = new Map();
  if (!Array.isArray(self.headerOrder)) self.headerOrder = [];
  return self;
}
const CONN_METHODS = JAVA_CORE_CLASSES['Ljava/net/URLConnection;'].methods;
const CONN_STATIC = JAVA_CORE_CLASSES['Ljava/net/URLConnection;'].staticMethods;
CONN_METHODS.set('<init>(Ljava/net/URL;)V', (self, [url], vm) => {
  const text = urlTextOf(url);
  self.vm = vm;
  self.url = text;
  self.parts = parseUrlParts(text);
  self.headers = new Map();
  self.headerOrder = [];
});
CONN_METHODS.set('setRequestProperty(Ljava/lang/String;Ljava/lang/String;)V', (self, [key, value]) => {
  const peer = connectionPeer(self);
  peer.headers.set(jsString(key), jsString(value));
  if (!peer.headerOrder.includes(jsString(key))) peer.headerOrder.push(jsString(key));
});
CONN_METHODS.set('addRequestProperty(Ljava/lang/String;Ljava/lang/String;)V', (self, [key, value]) => {
  const peer = connectionPeer(self);
  peer.headers.set(jsString(key), jsString(value));
  if (!peer.headerOrder.includes(jsString(key))) peer.headerOrder.push(jsString(key));
});
CONN_METHODS.set('getRequestProperty(Ljava/lang/String;)Ljava/lang/String;', (self, [key]) => {
  const peer = connectionPeer(self);
  return peer.headers.get(jsString(key)) ?? null;
});
CONN_METHODS.set('getRequestProperties()Ljava/util/Map;', (self, _args, vm) => {
  const peer = connectionPeer(self);
  const map = makeMap(vm);
  const storage = mapPeer(map);
  if (storage) for (const [key, value] of peer.headers) storage.set(key, value);
  return map;
});
CONN_METHODS.set('getHeaderField(Ljava/lang/String;)Ljava/lang/String;', (self, [key]) => {
  const peer = connectionPeer(self);
  return peer.headers.get(jsString(key)) ?? null;
});
CONN_METHODS.set('getHeaderFields()Ljava/util/Map;', (self, _args, vm) => {
  const peer = connectionPeer(self);
  const map = makeMap(vm);
  const storage = mapPeer(map);
  if (storage) for (const [key, value] of peer.headers) storage.set(key, value);
  return map;
});
CONN_METHODS.set('getHeaderField(I)Ljava/lang/String;', (self, [index]) => {
  const peer = connectionPeer(self);
  const key = peer.headerOrder[toInt(index)];
  return key ? (peer.headers.get(key) ?? null) : null;
});
CONN_METHODS.set('getHeaderFieldKey(I)Ljava/lang/String;', (self, [index]) => {
  const peer = connectionPeer(self);
  return peer.headerOrder[toInt(index)] ?? null;
});
CONN_METHODS.set('getHeaderFieldInt(Ljava/lang/String;I)I', (self, [key, fallback]) => {
  const peer = connectionPeer(self);
  const text = peer.headers.get(jsString(key));
  const parsed = parseInt(text, 10);
  return Number.isNaN(parsed) ? toInt(fallback) : parsed;
});
CONN_METHODS.set('getHeaderFieldLong(Ljava/lang/String;J)J', (self, [key, fallback]) => {
  const peer = connectionPeer(self);
  const text = peer.headers.get(jsString(key));
  const parsed = parseInt(text, 10);
  return BigInt(Number.isNaN(parsed) ? toLong(fallback) : parsed);
});
CONN_METHODS.set('getHeaderFieldDate(Ljava/lang/String;J)J', (self, [key, fallback]) => {
  const peer = connectionPeer(self);
  const text = peer.headers.get(jsString(key));
  const parsed = Date.parse(text);
  return BigInt(Number.isNaN(parsed) ? toLong(fallback) : parsed);
});
CONN_METHODS.set('getExpiration()J', (self) => BigInt(Date.parse(connectionPeer(self).headers.get('expires')) || 0));
CONN_METHODS.set('getDate()J', (self) => BigInt(Date.parse(connectionPeer(self).headers.get('date')) || 0));
CONN_METHODS.set('getLastModified()J', (self) => BigInt(Date.parse(connectionPeer(self).headers.get('last-modified')) || 0));
CONN_METHODS.set('getContent()Ljava/lang/Object;', (self, _args, vm) => urlConnectionContent(self, null, vm));
CONN_METHODS.set('getContent([Ljava/lang/Class;)Ljava/lang/Object;', (self, [types], vm) => urlConnectionContent(self, types, vm));
CONN_METHODS.set('setAllowUserInteraction(Z)V', (self, [value]) => { connectionPeer(self).allowUserInteraction = !!value; });
CONN_METHODS.set('getAllowUserInteraction()Z', (self) => (connectionPeer(self).allowUserInteraction ? 1 : 0));
CONN_METHODS.set('setIfModifiedSince(J)V', (self, [value]) => { connectionPeer(self).ifModifiedSince = BigInt(value); });
CONN_METHODS.set('getIfModifiedSince()J', (self) => BigInt(connectionPeer(self).ifModifiedSince ?? 0n));
CONN_METHODS.set('getDefaultUseCaches()Z', () => (URL_CONNECTION_DEFAULTS.useCaches ? 1 : 0));
CONN_METHODS.set('setDefaultUseCaches(Z)V', (_self, [value]) => { URL_CONNECTION_DEFAULTS.useCaches = !!value; });
CONN_METHODS.set('setDefaultRequestProperty(Ljava/lang/String;Ljava/lang/String;)V', (_self, [key, value]) => {
  URL_CONNECTION_DEFAULTS.requestProperties.set(jsString(key), jsString(value));
});
CONN_METHODS.set('getDefaultRequestProperty(Ljava/lang/String;)Ljava/lang/String;', (_self, [key]) =>
  URL_CONNECTION_DEFAULTS.requestProperties.get(jsString(key)) ?? null);
CONN_STATIC.set('getFileNameMap()Ljava/net/FileNameMap;', (_self, _args, vm) =>
  URL_CONNECTION_DEFAULTS.fileNameMap ?? defaultFileNameMap(vm));
CONN_STATIC.set('setFileNameMap(Ljava/net/FileNameMap;)V', (_self, [map]) => { URL_CONNECTION_DEFAULTS.fileNameMap = map ?? null; });
CONN_STATIC.set('setDefaultAllowUserInteraction(Z)V', (_self, [value]) => { URL_CONNECTION_DEFAULTS.allowUserInteraction = !!value; });
CONN_STATIC.set('getDefaultAllowUserInteraction()Z', () => (URL_CONNECTION_DEFAULTS.allowUserInteraction ? 1 : 0));
CONN_STATIC.set('setContentHandlerFactory(Ljava/net/ContentHandlerFactory;)V', (_self, [factory]) => {
  URL_CONNECTION_DEFAULTS.contentHandlerFactory = factory ?? null;
});
CONN_STATIC.set('guessContentTypeFromName(Ljava/lang/String;)Ljava/lang/String;', (_self, [name], vm) => {
  const map = URL_CONNECTION_DEFAULTS.fileNameMap;
  if (map) {
    try {
      const result = vm.invokeInterface?.(map, 'getContentTypeFor', '(Ljava/lang/String;)Ljava/lang/String;', [jsString(name)]);
      if (result) return result;
    } catch (_) {
      // 用户 FileNameMap 失败时回退内置表。
    }
  }
  return mimeTypeForName(jsString(name));
});
CONN_STATIC.set('guessContentTypeFromStream(Ljava/io/InputStream;)Ljava/lang/String;', (_self, [stream]) => {
  if (!stream) return null;
  const peer = stream.$peer ?? stream;
  const data = inputStreamData(peer);
  const start = inputStreamCursor(peer);
  const at = (offset) => data[start + offset] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8) return 'image/jpeg';
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return 'image/gif';
  if (at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) return 'application/pdf';
  if (at(0) === 0x50 && at(1) === 0x4b) return 'application/zip';
  return null;
});
function urlConnectionContent(self, types, vm) {
  const peer = connectionPeer(self);
  const text = String(peer.url ?? self?.url ?? '');
  if (text.startsWith('file:')) {
    const path = VIRTUAL_FS.normalize(text.replace(/^file:\/*/, '/'));
    const bytes = VIRTUAL_FS.read(path);
    if (!bytes) return null;
    const wantString = types?.$data?.some((type) => (type?.$name || type?.$descriptor) === 'java.lang.String');
    if (wantString) return new TextDecoder('utf-8').decode(bytes);
    const stream = vm.allocateRawObject('Ljava/io/InputStream;');
    stream.$peer = { $streamData: bytes, $streamCursor: 0, $streamMark: 0, $streamMarkLimit: 0 };
    return stream;
  }
  throw new Error('Unable to resolve host: no network in simulator');
}

// ---- java.lang.Class 反射补充 ----
const CLASS_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Class;'].methods;
function nestedClassDescriptors(vm, descriptor) {
  const base = descriptor.endsWith(';') ? descriptor.slice(0, -1) : descriptor;
  const prefix = `${base}$`;
  const found = new Set();
  for (const key of vm.registry?.nativeDefs?.keys?.() || []) {
    if (key.startsWith(prefix)) found.add(key);
  }
  for (const dex of vm.dexFiles || []) {
    for (const key of dex.classesByDescriptor?.keys?.() || []) {
      if (key.startsWith(prefix)) found.add(key);
    }
  }
  return [...found];
}
CLASS_METHODS.set('toGenericString()Ljava/lang/String;', (self) => {
  const modifiers = CLASS_METHODS.get('getModifiers()I')(self, [], null);
  const keyword = CLASS_METHODS.get('isInterface()Z')(self, [], null) ? 'interface' : 'class';
  return `public ${keyword} ${self.$name || descriptorToName(self.$descriptor || '')}`.replace(/^public(?= )/, modifiers ? 'public' : '');
});
CLASS_METHODS.set('isRecord()Z', () => 0);
CLASS_METHODS.set('isSynthetic()Z', (self, _args, vm) => {
  const rc = vm?.registry?.resolve(self.$descriptor);
  return rc?.dexClass && (rc.dexClass.accessFlags & 0x1000) ? 1 : 0;
});
CLASS_METHODS.set('getTypeParameters()[Ljava/lang/reflect/TypeVariable;', (_self, _args, vm) =>
  vm.newArray('[Ljava/lang/reflect/TypeVariable;', 0, null));
CLASS_METHODS.set('getGenericSuperclass()Ljava/lang/reflect/Type;', (self, _args, vm) => {
  const rc = vm.registry.resolve(self.$descriptor);
  return rc?.superDescriptor ? vm.getClassObject(rc.superDescriptor) : null;
});
CLASS_METHODS.set('getGenericInterfaces()[Ljava/lang/reflect/Type;', (self, _args, vm) => {
  const rc = vm.registry.resolve(self.$descriptor);
  const descriptors = rc?.interfaces || [];
  const array = vm.newArray('[Ljava/lang/reflect/Type;', descriptors.length, null);
  descriptors.forEach((descriptor, index) => { array.$data[index] = vm.getClassObject(descriptor); });
  return array;
});
CLASS_METHODS.set('getComponentType()Ljava/lang/Class;', (self, _args, vm) => {
  const descriptor = String(self.$descriptor ?? '');
  if (!descriptor.startsWith('[')) return null;
  const component = descriptor.slice(1);
  try {
    return vm.getClassObject(component);
  } catch (_) {
    const object = vm.allocateRawObject('Ljava/lang/Class;');
    const primitives = { I: 'int', J: 'long', S: 'short', B: 'byte', C: 'char', F: 'float', D: 'double', Z: 'boolean' };
    object.$descriptor = component;
    object.$name = primitives[component] || descriptorToName(component);
    return object;
  }
});
CLASS_METHODS.set('getSigners()[Ljava/lang/Object;', () => null);
CLASS_METHODS.set('getEnclosingMethod()Ljava/lang/reflect/Method;', () => null);
CLASS_METHODS.set('getEnclosingConstructor()Ljava/lang/reflect/Constructor;', () => null);
CLASS_METHODS.set('getDeclaringClass()Ljava/lang/Class;', (self, _args, vm) => {
  const name = self.$name || descriptorToName(self.$descriptor || '');
  const index = name.lastIndexOf('$');
  if (index <= 0) return null;
  const outerName = name.slice(0, index);
  const descriptor = nameToDescriptor(outerName);
  try {
    return vm.getClassObject(descriptor);
  } catch (_) {
    const object = vm.allocateRawObject('Ljava/lang/Class;');
    object.$descriptor = descriptor;
    object.$name = outerName;
    return object;
  }
});
CLASS_METHODS.set('getEnclosingClass()Ljava/lang/Class;', (self, _args, vm) =>
  CLASS_METHODS.get('getDeclaringClass()Ljava/lang/Class;')(self, [], vm));
CLASS_METHODS.set('getClasses()[Ljava/lang/Class;', (self, _args, vm) => {
  const descriptors = nestedClassDescriptors(vm, self.$descriptor);
  const array = vm.newArray('[Ljava/lang/Class;', descriptors.length, null);
  descriptors.forEach((descriptor, index) => { array.$data[index] = vm.getClassObject(descriptor); });
  return array;
});
CLASS_METHODS.set('getDeclaredClasses()[Ljava/lang/Class;', (self, _args, vm) =>
  CLASS_METHODS.get('getClasses()[Ljava/lang/Class;')(self, [], vm));
CLASS_METHODS.set('getResourceAsStream(Ljava/lang/String;)Ljava/io/InputStream;', (self, [name], vm) => {
  const text = String(jsString(name) ?? '');
  const path = VIRTUAL_FS.normalize(text.startsWith('/') ? text : `/${text}`);
  const bytes = VIRTUAL_FS.read(path);
  if (!bytes) return null;
  const stream = vm.allocateRawObject('Ljava/io/InputStream;');
  stream.$peer = { $streamData: bytes, $streamCursor: 0, $streamMark: 0, $streamMarkLimit: 0 };
  return stream;
});
CLASS_METHODS.set('getResource(Ljava/lang/String;)Ljava/net/URL;', (self, [name], vm) => {
  const text = String(jsString(name) ?? '');
  const path = VIRTUAL_FS.normalize(text.startsWith('/') ? text : `/${text}`);
  if (!VIRTUAL_FS.exists(path)) return null;
  const object = vm.allocateRawObject('Ljava/net/URL;');
  const urlText = `file://${path}`;
  object.$peer = { vm, text: urlText, parts: parseUrlParts(urlText) };
  return object;
});
JAVA_CORE_CLASSES['Ljava/security/ProtectionDomain;'] = nativeDef('Ljava/security/ProtectionDomain;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'implies(Ljava/security/Permission;)Z': () => 1,
    'getCodeSource()Ljava/security/CodeSource;': () => null,
    'getPermissions()Ljava/security/PermissionCollection;': () => null,
    'getPrincipals()[Ljava/security/Principal;': (_self, _args, vm) => vm.newArray('[Ljava/security/Principal;', 0, null),
    'toString()Ljava/lang/String;': () => 'ProtectionDomain  (apk.js)',
  },
});
CLASS_METHODS.set('getProtectionDomain()Ljava/security/ProtectionDomain;', (_self, _args, vm) => {
  const domain = vm.allocateRawObject('Ljava/security/ProtectionDomain;');
  domain.$peer = { implies: true };
  return domain;
});
CLASS_METHODS.set('desiredAssertionStatus()Z', () => 0);
CLASS_METHODS.set('getEnumConstants()[Ljava/lang/Object;', (self, _args, vm) => {
  if (!CLASS_METHODS.get('isEnum()Z')(self, [], vm)) return null;
  const fields = collectFields(vm, self.$descriptor, { declaredOnly: true })
    .filter((field) => field.$peer?.type === self.$descriptor);
  if (!fields.length) return null;
  const array = vm.newArray('[Ljava/lang/Object;', fields.length, null);
  fields.forEach((field, index) => {
    array.$data[index] = vm.getStaticField({
      name: field.$peer.name,
      type: field.$peer.type,
      classDesc: field.$peer.classDesc,
    }) ?? null;
  });
  return array;
});
// Class 的类级注解来自 dex annotations_directory，挂在 Class peer 的 annotations 上。
function classAnnotationList(self) {
  const peer = self?.$peer || self;
  return Array.isArray(peer?.annotations) ? peer.annotations : [];
}
function classAnnotationDescriptor(type) {
  return type?.$descriptor || type?.$peer?.$descriptor || type?.$peer?.descriptor;
}
function findClassAnnotation(self, type) {
  const descriptor = classAnnotationDescriptor(type);
  if (!descriptor) return null;
  return classAnnotationList(self).find((entry) => entry.type === descriptor) || null;
}
CLASS_METHODS.set('getAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;', (self, [type], vm) => {
  const found = findClassAnnotation(self, type);
  return found ? annotationObject(vm, found) : null;
});
CLASS_METHODS.set('getDeclaredAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;', (self, [type], vm) => {
  const found = findClassAnnotation(self, type);
  return found ? annotationObject(vm, found) : null;
});
CLASS_METHODS.set('isAnnotationPresent(Ljava/lang/Class;)Z', (self, [type]) => (findClassAnnotation(self, type) ? 1 : 0));
CLASS_METHODS.set('getAnnotations()[Ljava/lang/annotation/Annotation;', (self, _args, vm) =>
  vm.newArray('[Ljava/lang/annotation/Annotation;', classAnnotationList(self).length,
    classAnnotationList(self).map((entry) => annotationObject(vm, entry))));
CLASS_METHODS.set('getDeclaredAnnotations()[Ljava/lang/annotation/Annotation;', (self, _args, vm) =>
  vm.newArray('[Ljava/lang/annotation/Annotation;', classAnnotationList(self).length,
    classAnnotationList(self).map((entry) => annotationObject(vm, entry))));
CLASS_METHODS.set('getAnnotationsByType(Ljava/lang/Class;)[Ljava/lang/annotation/Annotation;', (self, [type], vm) => {
  const found = findClassAnnotation(self, type);
  return vm.newArray('[Ljava/lang/annotation/Annotation;', found ? 1 : 0, found ? [annotationObject(vm, found)] : []);
});

// ---- android.app.ActivityManager 补全 ----
const ACT_METHODS = JAVA_CORE_CLASSES['Landroid/app/ActivityManager;'].methods;
const ACT_STATIC = JAVA_CORE_CLASSES['Landroid/app/ActivityManager;'].staticMethods;
// ---- android.os.Debug.MemoryInfo：按设备内存折算的分项统计 ----
const MEMORY_INFO_FIELDS = [
  'dalvikPss', 'dalvikPrivateDirty', 'dalvikSharedDirty', 'dalvikPrivateClean', 'dalvikSharedClean',
  'nativePss', 'nativePrivateDirty', 'nativeSharedDirty', 'nativePrivateClean', 'nativeSharedClean',
  'otherPss', 'otherPrivateDirty', 'otherSharedDirty', 'otherPrivateClean', 'otherSharedClean',
  'codePss', 'stackPss', 'graphicsPss', 'systemPss', 'privateOtherPss',
  'totalPss', 'totalRss', 'totalPrivateDirty', 'totalSharedDirty', 'totalPrivateClean', 'totalSharedClean',
  'totalSwappablePss', 'totalSwappedOut', 'totalSwappedOutPss',
];

/** MemoryInfo 的 summary.* 键值（与 AOSP Debug.getMemoryStat 的名称一致）。 */
function memoryInfoStatEntries(self) {
  const value = (key) => toInt(self[key] ?? 0);
  return [
    ['summary.java-heap', value('dalvikPss')],
    ['summary.native-heap', value('nativePss')],
    ['summary.code', value('codePss')],
    ['summary.stack', value('stackPss')],
    ['summary.graphics', value('graphicsPss')],
    ['summary.private-other', value('privateOtherPss')],
    ['summary.system', value('systemPss')],
    ['summary.total-pss', value('totalPss')],
    ['summary.total-swap', value('totalSwappedOut')],
  ];
}

/** 按 AOSP 语义把 RSS 估算为 PSS 加上共享页的额外占用。 */
function memoryInfoRssOf(self, key) {
  return Math.round(toInt(self[key] ?? 0) * 1.2);
}

JAVA_CORE_CLASSES['Landroid/os/Debug$MemoryInfo;'] = nativeDef('Landroid/os/Debug$MemoryInfo;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    const caps = deviceCapabilities();
    const totalKb = Math.max(1, Math.round(caps.memoryBytes / 1024));
    this.dalvikPss = Math.round(totalKb * 0.08);
    this.nativePss = Math.round(totalKb * 0.04);
    this.otherPss = Math.round(totalKb * 0.02);
    this.codePss = Math.round(totalKb * 0.03);
    this.stackPss = Math.round(totalKb * 0.005);
    this.graphicsPss = Math.round(totalKb * 0.02);
    this.systemPss = Math.round(totalKb * 0.02);
    this.privateOtherPss = this.otherPss;
    this.totalPss = this.dalvikPss + this.nativePss + this.otherPss + this.codePss
      + this.stackPss + this.graphicsPss + this.systemPss;
    this.dalvikPrivateDirty = Math.round(this.dalvikPss * 0.7);
    this.dalvikSharedDirty = this.dalvikPss - this.dalvikPrivateDirty;
    this.nativePrivateDirty = Math.round(this.nativePss * 0.6);
    this.nativeSharedDirty = this.nativePss - this.nativePrivateDirty;
    this.totalPrivateDirty = this.dalvikPrivateDirty + this.nativePrivateDirty;
    this.totalSharedDirty = this.totalPss - this.totalPrivateDirty;
    this.totalPrivateClean = Math.round(this.totalPrivateDirty * 0.2);
    this.totalSharedClean = Math.round(this.totalSharedDirty * 0.2);
    this.totalRss = Math.round(this.totalPss * 1.2);
    this.totalSwappablePss = 0;
    this.totalSwappedOut = 0;
    this.totalSwappedOutPss = 0;
    this.otherLabels = new Map();
    this.otherStats = new Map();
  }, { dalvikPss: 0, nativePss: 0, otherPss: 0, totalPss: 0 }),
  methods: {
    'getTotalPss()I': (self) => toInt(self.totalPss),
    'getTotalUss()I': (self) => toInt(self.totalPss),
    'getTotalPrivateDirty()I': (self) => toInt(self.totalPrivateDirty),
    'getTotalSharedDirty()I': (self) => toInt(self.totalSharedDirty),
    'getTotalPrivateClean()I': (self) => toInt(self.totalPrivateClean ?? 0),
    'getTotalSharedClean()I': (self) => toInt(self.totalSharedClean ?? 0),
    'getTotalSwappablePss()I': (self) => toInt(self.totalSwappablePss ?? 0),
    'getTotalSwappedOutPss()I': (self) => toInt(self.totalSwappedOutPss ?? 0),
    'getDalvikPss()I': (self) => toInt(self.dalvikPss),
    'getDalvikPrivateDirty()I': (self) => toInt(self.dalvikPrivateDirty),
    'getDalvikSharedDirty()I': (self) => toInt(self.dalvikSharedDirty),
    'getNativePss()I': (self) => toInt(self.nativePss),
    'getNativePrivateDirty()I': (self) => toInt(self.nativePrivateDirty),
    'getNativeSharedDirty()I': (self) => toInt(self.nativeSharedDirty),
    'getOtherPss(I)I': (self, [type]) => (toInt(type) === -1 ? toInt(self.otherPss) : 0),
    'getOtherPrivateDirty(I)I': () => 0,
    'getOtherSharedDirty(I)I': () => 0,
    'getOtherLabel(I)Ljava/lang/String;': (self, [index]) => self.otherLabels?.get(toInt(index)) ?? null,
    'getOtherLabelCount()I': (self) => self.otherLabels?.size ?? 0,
    'setOtherLabel(ILjava/lang/String;)V': (self, [index, label]) => {
      if (!self.otherLabels) self.otherLabels = new Map();
      self.otherLabels.set(toInt(index), jsString(label));
    },
    'getMemoryStat(Ljava/util/Map;)Z': (self, [map], vm) => {
      if (!map) return false;
      const storage = mapPeer(map);
      if (!storage) return false;
      for (const [key, value] of memoryInfoStatEntries(self)) storage.set(key, String(toInt(value)));
      return true;
    },
    'set(Landroid/os/Debug$MemoryInfo;)V': (self, [other]) => {
      const source = other?.$peer ?? other;
      if (!source) return;
      for (const key of MEMORY_INFO_FIELDS) self[key] = toInt(source[key] ?? 0);
      if (source.otherLabels instanceof Map) self.otherLabels = new Map(source.otherLabels);
      if (source.otherStats instanceof Map) self.otherStats = new Map(source.otherStats);
    },
    'getTotalRss()I': (self) => toInt(self.totalRss ?? Math.round(toInt(self.totalPss) * 1.2)),
    'getTotalSwappedOut()I': (self) => toInt(self.totalSwappedOut ?? 0),
    'getOtherSwappablePss(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.swappablePss ?? 0),
    'getOtherRss(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.rss ?? memoryInfoRssOf(self, 'otherPss')),
    'getOtherPrivateClean(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.privateClean ?? 0),
    'getOtherPrivate(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.privateDirty ?? 0),
    'getOtherSharedClean(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.sharedClean ?? 0),
    'getOtherSwappedOut(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.swappedOut ?? 0),
    'getOtherSwappedOutPss(I)I': (self, [type]) => toInt(self.otherStats?.get(toInt(type))?.swappedOutPss ?? 0),
    'getMemoryStat(Ljava/lang/String;)Ljava/lang/String;': (self, [name]) => {
      const key = jsString(name);
      const entry = memoryInfoStatEntries(self).find(([entryKey]) => entryKey === key);
      return entry ? String(entry[1]) : null;
    },
    'getMemoryStats()Ljava/util/Map;': (self, _args, vm) => {
      const map = makeMap(vm);
      const storage = mapPeer(map);
      if (storage) {
        for (const [key, value] of memoryInfoStatEntries(self)) storage.set(key, String(value));
      }
      return map;
    },
    'getSummaryJavaHeap()I': (self) => toInt(self.dalvikPss),
    'getSummaryNativeHeap()I': (self) => toInt(self.nativePss),
    'getSummaryCode()I': (self) => toInt(self.codePss),
    'getSummaryStack()I': (self) => toInt(self.stackPss),
    'getSummaryGraphics()I': (self) => toInt(self.graphicsPss),
    'getSummaryPrivateOther()I': (self) => toInt(self.privateOtherPss ?? self.otherPss),
    'getSummarySystem()I': (self) => toInt(self.systemPss),
    'getSummaryJavaHeapRss()I': (self) => memoryInfoRssOf(self, 'dalvikPss'),
    'getSummaryNativeHeapRss()I': (self) => memoryInfoRssOf(self, 'nativePss'),
    'getSummaryCodeRss()I': (self) => memoryInfoRssOf(self, 'codePss'),
    'getSummaryStackRss()I': (self) => memoryInfoRssOf(self, 'stackPss'),
    'getSummaryGraphicsRss()I': (self) => memoryInfoRssOf(self, 'graphicsPss'),
    'getSummaryUnknownRss()I': (self) => {
      const known = ['dalvikPss', 'nativePss', 'codePss', 'stackPss', 'graphicsPss'].reduce((sum, key) => sum + memoryInfoRssOf(self, key), 0);
      return Math.max(0, toInt(self.totalRss ?? 0) - known);
    },
    'getSummaryTotalPss()I': (self) => toInt(self.totalPss),
    'getSummaryTotalSwap()I': (self) => toInt(self.totalSwappedOut ?? 0),
    'getSummaryTotalSwapPss()I': (self) => toInt(self.totalSwappedOutPss ?? 0),
    'hasSwappedOutPss()Z': (self) => (toInt(self.totalSwappedOutPss ?? 0) > 0 ? 1 : 0),
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      const peer = parcel?.$peer ?? parcel;
      if (!peer) return;
      const stats = {};
      for (const key of MEMORY_INFO_FIELDS) stats[key] = toInt(self[key] ?? 0);
      peer.memoryInfo = stats;
      if (Array.isArray(peer.written)) peer.written.push({ kind: 'Debug$MemoryInfo', stats });
    },
    'readFromParcel(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const stats = (parcel?.$peer ?? parcel)?.memoryInfo;
      if (!stats) return;
      for (const key of MEMORY_INFO_FIELDS) self[key] = toInt(stats[key] ?? 0);
    },
  },
});
function activityManagerMemoryInfo(vm) {
  const object = vm.allocateRawObject('Landroid/os/Debug$MemoryInfo;');
  const rc = vm.registry.resolve('Landroid/os/Debug$MemoryInfo;');
  object.$peer = rc?.nativeDef?.ctor ? new rc.nativeDef.ctor(vm) : { totalPss: 0 };
  return object;
}
ACT_METHODS.set('getRecentTasks(II)Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('getAppTasks()Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('getRunningTasks(I)Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('getProcessesInErrorState()Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('getHistoricalProcessExitReasons(Ljava/lang/String;II)Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('getAppTaskThumbnailSize()Landroid/util/Size;', (_self, _args, vm) => {
  const size = vm.allocateRawObject('Landroid/util/Size;');
  const density = vm.resources?.density ?? 1;
  size.$peer = { width: Math.round(48 * density), height: Math.round(48 * density) };
  return size;
});
ACT_METHODS.set('addAppTask(Landroid/app/Activity;Landroid/content/Intent;Landroid/app/ActivityManager$TaskDescription;Landroid/graphics/Bitmap;)I', () => 0);
ACT_METHODS.set('moveTaskToFront(II)V', () => undefined);
ACT_METHODS.set('moveTaskToFront(IILandroid/os/Bundle;)V', () => undefined);
ACT_METHODS.set('isActivityStartAllowedOnDisplay(Landroid/content/Context;ILandroid/content/Intent;)Z', () => 1);
ACT_METHODS.set('getRunningServiceControlPanel(Landroid/content/ComponentName;)Landroid/app/PendingIntent;', () => null);
ACT_METHODS.set('clearApplicationUserData()Z', (_self, _args, vm) => {
  const pkg = vm.packageName || 'app';
  const prefixes = [`/data/user/0/${pkg}`, `/data/data/${pkg}`];
  for (const key of [...VIRTUAL_FS.files.keys()]) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}/`))) VIRTUAL_FS.files.delete(key);
  }
  for (const key of [...VIRTUAL_FS.dirs]) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}/`))) VIRTUAL_FS.dirs.delete(key);
  }
  if (vm.__sharedPreferencesStores instanceof Map) {
    for (const key of [...vm.__sharedPreferencesStores.keys()]) {
      if (String(key).startsWith(pkg)) vm.__sharedPreferencesStores.delete(key);
    }
  }
  return true;
});
ACT_METHODS.set('isBackgroundRestricted()Z', () => 0);
ACT_METHODS.set('setProcessStateSummary([B)V', (_self, [bytes], vm) => { vm.__processStateSummary = bytes ?? null; });
ACT_METHODS.set('getProcessMemoryInfo([I)[Landroid/os/Debug$MemoryInfo;', (_self, [pids], vm) => {
  const count = Math.max(1, pids?.$data?.length || 0);
  const array = vm.newArray('[Landroid/os/Debug$MemoryInfo;', count, null);
  for (let index = 0; index < count; index++) array.$data[index] = activityManagerMemoryInfo(vm);
  return array;
});
ACT_METHODS.set('restartPackage(Ljava/lang/String;)V', (_self, [_packageName], vm) => {
  vm.log?.('info', 'ActivityManager', 'restartPackage is not supported for the current process');
});
ACT_METHODS.set('killBackgroundProcesses(Ljava/lang/String;)V', () => undefined);
ACT_METHODS.set('getLauncherLargeIconDensity()I', (_self, _args, vm) => {
  const density = vm.resources?.densityDpi ?? 160;
  return density <= 120 ? 160 : density <= 160 ? 240 : density <= 240 ? 320 : 480;
});
ACT_METHODS.set('getLauncherLargeIconSize()I', (_self, _args, vm) => {
  const density = vm.resources?.density ?? 1;
  return Math.round(48 * density);
});
ACT_METHODS.set('dumpPackageState(Ljava/io/FileDescriptor;Ljava/lang/String;)V', (_self, [fd, packageName], vm) => {
  const peer = fd?.$peer ?? fd;
  const text = `Package [${jsString(packageName)}] (apk.js)\n  userId=10000\n`;
  if (peer && Array.isArray(peer.$buffer)) {
    for (const byte of new TextEncoder().encode(text)) peer.$buffer.push(byte);
    return;
  }
  vm.log?.('info', 'ActivityManager', text.trim());
});
ACT_METHODS.set('setWatchHeapLimit(J)V', (self, [limit]) => { self.watchHeapLimit = BigInt(limit); });
ACT_METHODS.set('clearWatchHeapLimit()V', (self) => { self.watchHeapLimit = 0n; });
ACT_METHODS.set('isInLockTaskMode()Z', () => 0);
ACT_METHODS.set('getLockTaskModeState()I', () => 0);
ACT_METHODS.set('appNotResponding(Ljava/lang/String;)V', (_self, [reason], vm) => {
  vm.log?.('warn', 'ActivityManager', `appNotResponding: ${jsString(reason)}`);
});
ACT_STATIC.set('isLowMemoryKillReportSupported()Z', () => 0);
ACT_STATIC.set('getMyMemoryState(Landroid/app/ActivityManager$RunningAppProcessInfo;)V', (_self, [info], vm) => {
  const peer = info?.$peer ?? info;
  if (!peer) return;
  peer.pid = 1000;
  peer.uid = 10000;
  peer.importance = 100;
  peer.importanceReasonCode = 0;
  peer.lru = 0;
  peer.lastTrimLevel = 5;
  peer.processName = vm.packageName || 'app';
});
ACT_STATIC.set('isUserAMonkey()Z', () => 0);
ACT_STATIC.set('isRunningInTestHarness()Z', () => 0);
ACT_STATIC.set('isRunningInUserTestHarness()Z', () => 0);
ACT_STATIC.set('setVrThread(I)V', (_self, [tid]) => { ACT_STATIC.__vrThread = toInt(tid); });

/* ==== ActivityManager 隐藏 API 补全：进程状态/兼容模式/用户切换/广播记账 ==== */

const ACTIVITY_PROCESS_STATE_NAMES = [
  'PERSISTENT', 'PERSISTENT_UI', 'TOP', 'BOUND_TOP', 'FOREGROUND_SERVICE',
  'BOUND_FOREGROUND_SERVICE', 'IMPORTANT_FOREGROUND', 'IMPORTANT_BACKGROUND',
  'TRANSIENT_BACKGROUND', 'BACKUP', 'SERVICE', 'RECEIVER', 'TOP_SLEEPING',
  'HEAVY_WEIGHT', 'HOME', 'LAST_ACTIVITY', 'CACHED_ACTIVITY', 'CACHED_ACTIVITY_CLIENT',
  'CACHED_RECENT', 'CACHED_EMPTY', 'NONEXISTENT',
];

function activityManagerState(vm) {
  if (!vm.$activityManagerState) {
    vm.$activityManagerState = {
      compatMode: -3,
      packageCompat: new Map(),
      packageAsk: new Map(),
      importanceListeners: [],
      stoppedPackages: new Set(),
      killedUids: new Set(),
      uidStates: new Map(),
      memoryTrim: new Map(),
      grantedUris: new Map(),
      deviceLocales: [],
      compileSdkWarnings: new Set(),
      appInfoChanges: [],
      homeListeners: [],
      appErrors: new Map(),
      heldLocks: new Map(),
      stoppedUsers: new Set(),
      bugreportWhitelist: null,
      dumpText: null,
      stickyBroadcasts: new Map(),
      wakeupAlarms: [],
      alarmStarts: [],
      alarmFinishes: [],
      appUid: vm.appUid ?? 10000,
    };
  }
  return vm.$activityManagerState;
}

function activityUserServicePeer(vm) {
  try {
    return vm.getSystemService?.('user')?.$peer ?? null;
  } catch (_error) {
    return null;
  }
}

function activityCurrentUser(vm) {
  const peer = activityUserServicePeer(vm);
  if (peer && typeof peer.currentUserId === 'number') return peer.currentUserId;
  return vm.$activityCurrentUser | 0;
}

function activitySwitchUser(vm, userId) {
  const id = userId | 0;
  const peer = activityUserServicePeer(vm);
  if (activityManagerState(vm).stoppedUsers.has(id)) return false;
  if (peer?.users instanceof Map && !peer.users.has(id)) return false;
  if (id === activityCurrentUser(vm)) return false;
  vm.$activityCurrentUser = id;
  activityManagerState(vm).stoppedUsers.delete(id);
  if (peer?.users instanceof Map) {
    peer.currentUserId = id;
    peer.foregroundUserId = id;
  }
  return true;
}

function activityIsUserRunning(vm, userId) {
  const id = userId | 0;
  const state = activityManagerState(vm);
  if (state.stoppedUsers.has(id)) return false;
  const peer = activityUserServicePeer(vm);
  if (peer?.users instanceof Map) return peer.users.has(id);
  return id === 0;
}

function activityUserHandleId(userHandle) {
  const peer = userHandle?.$peer ?? userHandle;
  if (typeof peer === 'number') return peer | 0;
  if (typeof peer?.id === 'number') return peer.id | 0;
  if (typeof peer?.identifier === 'number') return peer.identifier | 0;
  return 0;
}

function activityCapabilitiesSummary(capabilities) {
  const caps = capabilities | 0;
  const names = [];
  if (caps & 1) names.push('FOREGROUND_LOCATION');
  if (caps & 2) names.push('FOREGROUND_CAMERA');
  if (caps & 4) names.push('FOREGROUND_MICROPHONE');
  if (caps & 8) names.push('NETWORK');
  return names.length ? names.join(' ') : 'NONE';
}

function activityRemoveVirtualTree(root) {
  const prefix = VIRTUAL_FS.normalize(root);
  for (const path of [...VIRTUAL_FS.files.keys()]) {
    if (path === prefix || path.startsWith(`${prefix}/`)) VIRTUAL_FS.files.delete(path);
  }
  for (const dir of [...VIRTUAL_FS.dirs]) {
    if (dir === prefix || dir.startsWith(`${prefix}/`)) VIRTUAL_FS.dirs.delete(dir);
  }
}

function activityComponentKey(component) {
  const peer = component?.$peer ?? component;
  if (!peer) return null;
  const pkg = peer.pkg ?? peer.mPackage ?? null;
  const cls = peer.cls ?? peer.mClass ?? null;
  if (!pkg && !cls) return null;
  return `${pkg ?? ''}/${cls ?? ''}`;
}

ACT_METHODS.set('getFrontActivityScreenCompatMode()I', (_self, _args, vm) =>
  activityManagerState(vm).compatMode | 0);
ACT_METHODS.set('setFrontActivityScreenCompatMode(I)V', (_self, [mode], vm) => {
  activityManagerState(vm).compatMode = toInt(mode);
});
ACT_METHODS.set('getPackageScreenCompatMode(Ljava/lang/String;)I', (_self, [packageName], vm) =>
  activityManagerState(vm).packageCompat.get(jsString(packageName)) ?? -3);
ACT_METHODS.set('setPackageScreenCompatMode(Ljava/lang/String;I)V', (_self, [packageName, compatMode], vm) => {
  const state = activityManagerState(vm);
  const key = jsString(packageName);
  const requested = toInt(compatMode);
  let mode = requested;
  if (requested === -1) mode = 1;
  else if (requested === -2) mode = 0;
  else if (requested === 2) mode = (state.packageCompat.get(key) ?? 0) === 1 ? 0 : 1;
  state.packageCompat.set(key, mode);
});
ACT_METHODS.set('getPackageAskScreenCompat(Ljava/lang/String;)Z', (_self, [packageName], vm) =>
  (activityManagerState(vm).packageAsk.get(jsString(packageName)) ? 1 : 0));
ACT_METHODS.set('setPackageAskScreenCompat(Ljava/lang/String;Z)V', (_self, [packageName, ask], vm) => {
  activityManagerState(vm).packageAsk.set(jsString(packageName), !!ask);
});
ACT_METHODS.set('clearApplicationUserData(Ljava/lang/String;Landroid/content/pm/IPackageDataObserver;)Z',
  (_self, [packageName, observer], vm) => {
    const name = jsString(packageName);
    activityRemoveVirtualTree(`/data/data/${name}`);
    activityRemoveVirtualTree(`/data/user/0/${name}`);
    activityRemoveVirtualTree(`/data/user_de/0/${name}`);
    activityRemoveVirtualTree(`/storage/emulated/0/Android/data/${name}`);
    if (observer) {
      try {
        vm.invokeInterface(observer, 'onRemoveCompleted', '(Ljava/lang/String;Z)V', [name, true]);
      } catch (_error) {
        // 观察者异常不影响清理结果。
      }
    }
    return true;
  });
ACT_METHODS.set('getGrantedUriPermissions(Ljava/lang/String;)Landroid/content/pm/ParceledListSlice;',
  (_self, [packageName], vm) => {
    const slice = vm.allocateRawObject('Landroid/content/pm/ParceledListSlice;');
    slice.$peer = { items: [...(activityManagerState(vm).grantedUris.get(jsString(packageName)) ?? [])] };
    return slice;
  });
ACT_METHODS.set('clearGrantedUriPermissions(Ljava/lang/String;)V', (_self, [packageName], vm) => {
  activityManagerState(vm).grantedUris.delete(jsString(packageName));
});
ACT_METHODS.set('getRunningExternalApplications()Ljava/util/List;', (_self, _args, vm) => makeList(vm, []));
ACT_METHODS.set('setProcessMemoryTrimLevel(Ljava/lang/String;II)Z', (_self, [packageName, uid, level], vm) => {
  activityManagerState(vm).memoryTrim.set(jsString(packageName), { uid: uid | 0, level: level | 0 });
  return true;
});
ACT_METHODS.set('getUidProcessState(I)I', (_self, [uid], vm) => {
  const state = activityManagerState(vm);
  const id = uid | 0;
  if (state.killedUids.has(id)) return 20;
  const recorded = state.uidStates.get(id);
  if (recorded !== undefined) return recorded | 0;
  return id === state.appUid ? 2 : 19;
});
ACT_METHODS.set('getUidProcessCapabilities(I)I', (_self, [uid], vm) => {
  const id = uid | 0;
  return id === activityManagerState(vm).appUid ? 15 : 0;
});
ACT_METHODS.set('getPackageImportance(Ljava/lang/String;)I', (_self, [packageName], vm) => {
  const state = activityManagerState(vm);
  const name = jsString(packageName);
  if (state.stoppedPackages.has(name)) return 1000;
  return name === vm.packageName ? 100 : 400;
});
ACT_METHODS.set('getUidImportance(I)I', (_self, [uid], vm) => {
  const state = activityManagerState(vm);
  const id = uid | 0;
  if (state.killedUids.has(id)) return 1000;
  return id === state.appUid ? 100 : 400;
});
ACT_METHODS.set('getTotalRam()J', (_self, _args) => BigInt(deviceCapabilities().memoryBytes));
ACT_METHODS.set('addOnUidImportanceListener(Landroid/app/ActivityManager$OnUidImportanceListener;I)V',
  (_self, [listener, cutoff], vm) => {
    if (!listener) return;
    activityManagerState(vm).importanceListeners.push({ listener, cutoff: toInt(cutoff) });
  });
ACT_METHODS.set('removeOnUidImportanceListener(Landroid/app/ActivityManager$OnUidImportanceListener;)V',
  (_self, [listener], vm) => {
    const state = activityManagerState(vm);
    state.importanceListeners = state.importanceListeners.filter((entry) => entry.listener !== listener);
  });
ACT_METHODS.set('killUid(ILjava/lang/String;)V', (_self, [uid], vm) => {
  const state = activityManagerState(vm);
  const id = uid | 0;
  state.killedUids.add(id);
  state.uidStates.set(id, 20);
});
ACT_METHODS.set('forceStopPackageAsUser(Ljava/lang/String;I)V', (_self, [packageName, userId], vm) => {
  const state = activityManagerState(vm);
  const name = jsString(packageName);
  state.stoppedPackages.add(name);
  state.uidStates.set(state.appUid, 20);
  if ((userId | 0) !== activityCurrentUser(vm)) state.stoppedPackages.add(`${name}@${userId | 0}`);
});
ACT_METHODS.set('forceStopPackage(Ljava/lang/String;)V', (self, [packageName], vm) => {
  ACT_METHODS.get('forceStopPackageAsUser(Ljava/lang/String;I)V')(self, [packageName, activityCurrentUser(vm)], vm);
});
ACT_METHODS.set('setDeviceLocales(Landroid/os/LocaleList;)V', (_self, [locales], vm) => {
  const peer = locales?.$peer ?? locales;
  activityManagerState(vm).deviceLocales = Array.isArray(peer?.locales) ? [...peer.locales] : [];
});
ACT_METHODS.set('getSupportedLocales()Ljava/util/Collection;', (_self, _args, vm) => {
  const stored = activityManagerState(vm).deviceLocales;
  if (Array.isArray(stored) && stored.length) return makeList(vm, [...stored]);
  const locale = vm.allocateRawObject('Ljava/util/Locale;');
  locale.$peer = { language: 'en', country: 'US' };
  return makeList(vm, [locale]);
});
ACT_METHODS.set('alwaysShowUnsupportedCompileSdkWarning(Landroid/content/ComponentName;)V', (_self, [component], vm) => {
  const key = activityComponentKey(component);
  if (key) activityManagerState(vm).compileSdkWarnings.add(key);
});
ACT_METHODS.set('switchUser(I)Z', (_self, [userId], vm) => (activitySwitchUser(vm, userId) ? 1 : 0));
ACT_METHODS.set('switchUser(Landroid/os/UserHandle;)Z', (_self, [userHandle], vm) =>
  (activitySwitchUser(vm, activityUserHandleId(userHandle)) ? 1 : 0));
ACT_METHODS.set('startProfile(Landroid/os/UserHandle;)Z', (_self, [userHandle], vm) => {
  const id = activityUserHandleId(userHandle);
  const peer = activityUserServicePeer(vm);
  if (peer?.users instanceof Map) return peer.users.has(id) ? 1 : 0;
  return id === 0 ? 1 : 0;
});
ACT_METHODS.set('stopProfile(Landroid/os/UserHandle;)Z', (_self, [userHandle], vm) => {
  const id = activityUserHandleId(userHandle);
  if (id === 0) return 0;
  activityManagerState(vm).stoppedUsers.add(id);
  return 1;
});
ACT_METHODS.set('updateMccMncConfiguration(Ljava/lang/String;Ljava/lang/String;)Z', (_self, [mcc, mnc], vm) => {
  const nextMcc = jsString(mcc) || '';
  const nextMnc = jsString(mnc) || '';
  const changed = vm.$mcc !== nextMcc || vm.$mnc !== nextMnc;
  vm.$mcc = nextMcc;
  vm.$mnc = nextMnc;
  return changed ? 1 : 0;
});
ACT_METHODS.set('stopUser(IZ)Z', (_self, [userId, _force], vm) => {
  const id = userId | 0;
  if (id === 0) return 0;
  activityManagerState(vm).stoppedUsers.add(id);
  return 1;
});
ACT_METHODS.set('isUserRunning(I)Z', (_self, [userId], vm) => (activityIsUserRunning(vm, userId) ? 1 : 0));
ACT_METHODS.set('isVrModePackageEnabled(Landroid/content/ComponentName;)Z', (_self, [component], vm) => {
  const key = activityComponentKey(component);
  return key && key === vm.$vrPackage ? 1 : 0;
});
ACT_METHODS.set('scheduleApplicationInfoChanged(Ljava/util/List;I)V', (_self, [applications], vm) => {
  const items = Array.isArray(applications?.$peer?.items) ? applications.$peer.items : [];
  activityManagerState(vm).appInfoChanges.push(...items);
});
ACT_METHODS.set('isProfileForeground(Landroid/os/UserHandle;)Z', (_self, [userHandle], vm) => {
  const id = activityUserHandleId(userHandle);
  return activityIsUserRunning(vm, id) ? 1 : 0;
});
ACT_METHODS.set('killProcessesWhenImperceptible([ILjava/lang/String;)V', (_self, [pids], vm) => {
  const state = activityManagerState(vm);
  const items = Array.isArray(pids?.$data) ? pids.$data : [];
  for (const pid of items) state.uidStates.set(`pid:${pid | 0}`, 20);
});
ACT_METHODS.set('getBugreportWhitelistedPackages()Ljava/util/List;', (_self, _args, vm) => {
  const state = activityManagerState(vm);
  const items = state.bugreportWhitelist ?? (vm.packageName ? [vm.packageName] : []);
  return makeList(vm, [...items]);
});
ACT_METHODS.set('addHomeVisibilityListener(Ljava/util/concurrent/Executor;Landroid/app/HomeVisibilityListener;)V',
  (_self, [executor, listener], vm) => {
    if (!listener) return;
    activityManagerState(vm).homeListeners.push({ executor, listener });
    try {
      vm.invokeInterface(listener, 'onHomeVisibilityChanged', '(Z)V', [true]);
    } catch (_error) {
      // 监听器异常不影响注册。
    }
  });
ACT_METHODS.set('removeHomeVisibilityListener(Landroid/app/HomeVisibilityListener;)V', (_self, [listener], vm) => {
  const state = activityManagerState(vm);
  state.homeListeners = state.homeListeners.filter((entry) => entry.listener !== listener);
});
ACT_METHODS.set('resetAppErrors()V', (_self, _args, vm) => {
  activityManagerState(vm).appErrors.clear();
});
ACT_METHODS.set('holdLock(Landroid/os/IBinder;I)V', (_self, [binder, timeout], vm) => {
  const key = binder?.$peer?.id ?? binder?.$peer?.name ?? 'binder';
  activityManagerState(vm).heldLocks.set(String(key), toInt(timeout));
});
ACT_METHODS.set('waitForBroadcastIdle()V', (_self, _args, vm) => {
  vm.$broadcastIdle = true;
});

ACT_STATIC.set('printCapabilitiesSummary(Ljava/io/PrintWriter;I)V', (_self, [writer, capabilities], vm) => {
  try {
    vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [activityCapabilitiesSummary(capabilities)]);
  } catch (_error) {
    // 输出目标不可用时忽略。
  }
});
ACT_STATIC.set('printCapabilitiesSummary(Ljava/lang/StringBuilder;I)V', (_self, [builder, capabilities], vm) => {
  try {
    vm.invokeInterface(builder, 'append', '(Ljava/lang/String;)Ljava/lang/StringBuilder;',
      [activityCapabilitiesSummary(capabilities)]);
  } catch (_error) {
    // 同上。
  }
});
ACT_STATIC.set('printCapabilitiesFull(Ljava/io/PrintWriter;I)V', (_self, [writer, capabilities], vm) => {
  const caps = capabilities | 0;
  const text = [
    `caps=0x${(caps >>> 0).toString(16)}`,
    `location=${(caps & 1) !== 0}`,
    `camera=${(caps & 2) !== 0}`,
    `microphone=${(caps & 4) !== 0}`,
    `network=${(caps & 8) !== 0}`,
  ].join(' ');
  try {
    vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [text]);
  } catch (_error) {
    // 同上。
  }
});
ACT_STATIC.set('getCapabilitiesSummary(I)Ljava/lang/String;', (_self, [capabilities]) =>
  activityCapabilitiesSummary(capabilities));
ACT_STATIC.set('processStateAmToProto(I)I', (_self, [state]) => {
  const value = toInt(state);
  return value < -1 ? 0 : Math.min(21, value + 1);
});
ACT_STATIC.set('isProcStateBackground(I)Z', (_self, [state]) => (toInt(state) >= 8 ? 1 : 0));
ACT_STATIC.set('isForegroundService(I)Z', (_self, [state]) => (toInt(state) === 4 ? 1 : 0));
ACT_STATIC.set('isStartResultSuccessful(I)Z', (_self, [result]) => {
  const value = toInt(result);
  return value >= 0 && value <= 99 ? 1 : 0;
});
ACT_STATIC.set('isStartResultFatalError(I)Z', (_self, [result]) => {
  const value = toInt(result);
  return value >= -100 && value <= -1 ? 1 : 0;
});
ACT_STATIC.set('staticGetMemoryClass()I', () => 256);
ACT_STATIC.set('staticGetLargeMemoryClass()I', () => 512);
ACT_STATIC.set('isLowRamDeviceStatic()Z', () => 0);
ACT_STATIC.set('isSmallBatteryDevice()Z', () => 0);
ACT_STATIC.set('isHighEndGfx()Z', () => (deviceCapabilities().cores >= 4 ? 1 : 0));
ACT_STATIC.set('getMaxRecentTasksStatic()I', () => 50);
ACT_STATIC.set('checkComponentPermission(Ljava/lang/String;IIZ)I', (_self, [permission, pid, uid, exported]) => {
  const id = uid | 0;
  if (id === 0 || id === 1000) return 0;
  if (permission === null || permission === undefined) return exported ? 0 : -1;
  return 0;
});
ACT_STATIC.set('checkUidPermission(Ljava/lang/String;I)I', (_self, [permission, uid]) => {
  const id = uid | 0;
  if (id === 0 || id === 1000) return 0;
  return permission === null || permission === undefined ? -1 : 0;
});
ACT_STATIC.set('handleIncomingUser(IIIZZLjava/lang/String;Ljava/lang/String;)I',
  (_self, [_pid, uid, userId, _allowAll, _requireFull, _name, _packageName], vm) => {
    const id = userId | 0;
    if (id === -2) return activityCurrentUser(vm);
    if (id === -1) return 0;
    if ((uid | 0) === 0 || (uid | 0) === 1000) return id;
    return id;
  });
ACT_STATIC.set('getCurrentUser()I', (_self, _args, vm) => activityCurrentUser(vm));
ACT_STATIC.set('logoutCurrentUser()V', (_self, _args, vm) => {
  vm.$activityCurrentUser = 0;
  const peer = activityUserServicePeer(vm);
  if (peer && typeof peer.currentUserId === 'number') peer.currentUserId = 0;
});
ACT_STATIC.set('dumpPackageStateStatic(Ljava/io/FileDescriptor;Ljava/lang/String;)V', (_self, [fd, packageName], vm) => {
  const state = activityManagerState(vm);
  const name = jsString(packageName);
  const text = [
    `Package [${name}]`,
    `  stopped=${state.stoppedPackages.has(name)}`,
    `  importance=${name === vm.packageName ? 100 : 400}`,
    `  uid=${state.appUid}`,
  ].join('\n');
  const path = fd?.$peer?.path ?? fd?.path;
  if (path) VIRTUAL_FS.write(path, new TextEncoder().encode(text));
  state.dumpText = text;
});
ACT_STATIC.set('isSystemReady()Z', () => 1);
ACT_STATIC.set('broadcastStickyIntent(Landroid/content/Intent;I)V', (_self, [intent], vm) => {
  const peer = intent?.$peer ?? intent;
  if (!peer?.action) return;
  if (!vm.$stickyBroadcasts) vm.$stickyBroadcasts = new Map();
  vm.$stickyBroadcasts.set(jsString(peer.action), intent);
});
ACT_STATIC.set('broadcastStickyIntent(Landroid/content/Intent;II)V', (_self, [intent], vm) => {
  const peer = intent?.$peer ?? intent;
  if (!peer?.action) return;
  if (!vm.$stickyBroadcasts) vm.$stickyBroadcasts = new Map();
  vm.$stickyBroadcasts.set(jsString(peer.action), intent);
});
ACT_STATIC.set('resumeAppSwitches()V', (_self, _args, vm) => {
  vm.$appSwitchesResumed = true;
});
ACT_STATIC.set('noteWakeupAlarm(Landroid/app/PendingIntent;Landroid/os/WorkSource;ILjava/lang/String;Ljava/lang/String;)V',
  (_self, [pendingIntent, workSource, sourceUid, sourcePkg, tag], vm) => {
    const state = activityManagerState(vm);
    state.wakeupAlarms.push({
      pendingIntent,
      workSource,
      sourceUid: sourceUid | 0,
      sourcePkg: jsString(sourcePkg),
      tag: jsString(tag),
    });
  });
ACT_STATIC.set('noteAlarmStart(Landroid/app/PendingIntent;Landroid/os/WorkSource;ILjava/lang/String;)V',
  (_self, [pendingIntent, workSource, sourceUid, tag], vm) => {
    activityManagerState(vm).alarmStarts.push({
      pendingIntent, workSource, sourceUid: sourceUid | 0, tag: jsString(tag),
    });
  });
ACT_STATIC.set('noteAlarmFinish(Landroid/app/PendingIntent;Landroid/os/WorkSource;ILjava/lang/String;)V',
  (_self, [pendingIntent, workSource, sourceUid, tag], vm) => {
    activityManagerState(vm).alarmFinishes.push({
      pendingIntent, workSource, sourceUid: sourceUid | 0, tag: jsString(tag),
    });
  });
ACT_STATIC.set('getService()Landroid/app/IActivityManager;', (_self, _args, vm) => {
  if (!vm.activityManagerServiceObject) {
    const object = vm.allocateRawObject('Landroid/app/IActivityManager;');
    object.$peer = { vm, service: true };
    vm.activityManagerServiceObject = object;
  }
  return vm.activityManagerServiceObject;
});
ACT_STATIC.set('setPersistentVrThread(I)V', (_self, [tid], vm) => {
  vm.$persistentVrThread = toInt(tid);
});
ACT_STATIC.set('procStateToString(I)Ljava/lang/String;', (_self, [state]) => {
  const value = toInt(state);
  if (value < 0 || value >= ACTIVITY_PROCESS_STATE_NAMES.length) return 'UNKNOWN';
  return ACTIVITY_PROCESS_STATE_NAMES[value];
});

/* ==========================================================================
 * android.animation：可推进的动画引擎
 * 宿主维护 Animator 的取值、插值、重复、监听与目标属性写入；浏览器用
 * requestAnimationFrame 逐帧推进，Node 等无帧回调环境直接落到终态以保证确定性。
 * ========================================================================== */

const ANIM_REPEAT_INFINITE = -1;
const ANIM_RESTART = 1;
const ANIM_REVERSE = 2;

function animationNow() {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  } catch (_) {
    // 浏览器外没有 performance，退回 Date.now。
  }
  return Date.now();
}

function initAnimationPeer(peer, extra = {}) {
  peer.vm = peer.vm || null;
  peer.$object = null;
  peer.running = false;
  peer.started = false;
  peer.paused = false;
  peer.cancelled = false;
  peer.listeners = [];
  peer.pauseListeners = [];
  peer.updateListeners = [];
  peer.listenersTold = false;
  peer.duration = 300;
  peer.startDelay = 0;
  peer.repeatCount = 0;
  peer.repeatMode = ANIM_RESTART;
  peer.interpolator = null;
  peer.evaluator = null;
  peer.values = [];
  peer.animatedValues = new Map();
  peer.animatedValue = null;
  peer.animatedFraction = 0;
  peer.currentPlayTime = 0;
  peer.startTime = 0;
  peer.frameStarted = false;
  peer.target = null;
  Object.assign(peer, extra);
  return peer;
}

function makeAnimationObject(vm, descriptor, init) {
  const object = vm.allocateRawObject(descriptor);
  const peer = initAnimationPeer({ vm });
  if (typeof init === 'function') init(peer, vm, object);
  peer.vm = vm;
  peer.$object = object;
  object.$peer = peer;
  return object;
}

function animationPeerOf(value) {
  return value?.$peer ?? value;
}

function readAnimationFloats(array) {
  const data = array?.$data || (Array.isArray(array) ? array : []);
  return data.map((item) => {
    if (typeof item !== 'number') return Number(item) || 0;
    return Number.isInteger(item) && Math.abs(item) >= 1e6 ? floatBitsToNumber(item) : item;
  });
}

function readAnimationInts(array) {
  const data = array?.$data || (Array.isArray(array) ? array : []);
  return data.map((item) => toInt(item));
}

function readAnimationObjects(array) {
  return Array.from(array?.$data || (Array.isArray(array) ? array : []));
}

function makeFloatArray(vm, values) {
  const array = vm.newArray('[F', values.length, 0);
  for (let i = 0; i < values.length; i++) array.$data[i] = numberToFloatBits(Number(values[i]) || 0);
  return array;
}

function makeIntArray(vm, values) {
  const array = vm.newArray('[I', values.length, 0);
  for (let i = 0; i < values.length; i++) array.$data[i] = toInt(values[i]);
  return array;
}

function makeObjectArray(vm, descriptor, values) {
  const array = vm.newArray(descriptor, values.length, null);
  for (let i = 0; i < values.length; i++) array.$data[i] = values[i] ?? null;
  return array;
}

function boxAnimationValue(vm, valueType, value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number') return value;
  const descriptor = valueType === 'int' || valueType === 'argb' ? 'Ljava/lang/Integer;' : 'Ljava/lang/Float;';
  const object = vm.allocateRawObject(descriptor);
  object.$nativeClass = descriptor;
  object.$peer = { value: Number(value), vm };
  return object;
}

function unboxAnimationValue(value) {
  if (isJavaObject(value) && value.$peer && typeof value.$peer.value === 'number') return value.$peer.value;
  return value;
}

function lerpNumber(start, end, fraction) {
  return Number(start) + (Number(end) - Number(start)) * fraction;
}

function blendArgb(start, end, fraction) {
  const a = toInt(start);
  const b = toInt(end);
  const channel = (shift) => {
    const from = (a >>> shift) & 0xff;
    const to = (b >>> shift) & 0xff;
    return Math.max(0, Math.min(255, Math.round(from + (to - from) * fraction)));
  };
  return (((channel(24) << 24) | (channel(16) << 16) | (channel(8) << 8) | channel(0)) >>> 0);
}

function animationHolderPeer(holder) {
  return holder?.$peer ?? holder;
}

function createAnimationHolder(vm, options = {}) {
  const peer = {
    vm,
    $object: null,
    propertyName: options.propertyName ?? null,
    property: options.property ?? null,
    propertyNameX: options.propertyNameX ?? null,
    propertyNameY: options.propertyNameY ?? null,
    propertyX: options.propertyX ?? null,
    propertyY: options.propertyY ?? null,
    valueType: options.valueType || 'float',
    values: options.values || [],
    evaluator: options.evaluator ?? null,
    converter: options.converter ?? null,
    keyframes: options.keyframes || null,
    path: options.path ?? null,
  };
  const object = vm.allocateRawObject('Landroid/animation/PropertyValuesHolder;');
  peer.$object = object;
  object.$peer = peer;
  return object;
}

function evaluateHolderSegment(vm, holder, start, end, fraction) {
  if (holder.evaluator) {
    try {
      const result = vm.invokeInterface(
        holder.evaluator,
        'evaluate',
        '(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;',
        [numberToFloatBits(fraction), boxAnimationValue(vm, holder.valueType, start), boxAnimationValue(vm, holder.valueType, end)]
      );
      return unboxAnimationValue(result);
    } catch (_) {
      // 自定义 Evaluator 抛错时退回线性插值。
    }
  }
  if (holder.valueType === 'argb') return blendArgb(start, end, fraction);
  if (Array.isArray(start) || Array.isArray(end)) {
    const from = Array.isArray(start) ? start : [start];
    const to = Array.isArray(end) ? end : [end];
    const length = Math.max(from.length, to.length);
    const result = [];
    for (let i = 0; i < length; i++) result.push(lerpNumber(from[i] ?? 0, to[i] ?? 0, fraction));
    return result;
  }
  if (holder.valueType === 'object') {
    if (typeof start === 'number' && typeof end === 'number') return lerpNumber(start, end, fraction);
    return fraction >= 1 ? end : start;
  }
  return lerpNumber(start, end, fraction);
}

function evaluateKeyframes(vm, holder, fraction) {
  const frames = (holder.keyframes || [])
    .map((frame) => animationHolderPeer(frame))
    .filter((frame) => frame && typeof frame.fraction === 'number')
    .sort((a, b) => a.fraction - b.fraction);
  if (!frames.length) return null;
  if (frames.length === 1 || fraction <= frames[0].fraction) return frames[0].value;
  if (fraction >= frames[frames.length - 1].fraction) return frames[frames.length - 1].value;
  let index = 0;
  while (index < frames.length - 1 && fraction > frames[index + 1].fraction) index++;
  const from = frames[index];
  const to = frames[index + 1];
  const span = to.fraction - from.fraction;
  let local = span > 0 ? (fraction - from.fraction) / span : 0;
  if (to.interpolator) {
    try {
      local = Number(floatBitsToNumber(vm.invokeInterface(to.interpolator, 'getInterpolation', '(F)F', [numberToFloatBits(local)])));
    } catch (_) {
      // 保持线性局部进度。
    }
  }
  return evaluateHolderSegment(vm, holder, from.value, to.value, local);
}

function evaluateHolder(vm, holder, fraction) {
  if (holder.keyframes && holder.keyframes.length) return evaluateKeyframes(vm, holder, fraction);
  const values = holder.values || [];
  if (!values.length) return null;
  if (values.length === 1) return values[0];
  const scaled = Math.max(0, Math.min(1, fraction)) * (values.length - 1);
  const index = Math.min(values.length - 2, Math.floor(scaled));
  return evaluateHolderSegment(vm, holder, values[index], values[index + 1], scaled - index);
}

function collectPathSamples(pathPeer) {
  const commands = pathPeer?.commands || [];
  const points = [];
  let currentX = 0;
  let currentY = 0;
  const push = (x, y) => {
    const px = Number(x) || 0;
    const py = Number(y) || 0;
    points.push([px, py]);
    currentX = px;
    currentY = py;
  };
  const sample = (fromX, fromY, step, steps) => {
    for (let i = 1; i <= steps; i++) push(step(i / steps, fromX, fromY));
  };
  for (const command of commands) {
    if (!command) continue;
    switch (command.type) {
      case 'moveTo':
        push(command.x, command.y);
        break;
      case 'lineTo':
        push(command.x, command.y);
        break;
      case 'rMoveTo':
      case 'rLineTo':
        push(currentX + (command.dx ?? command.x ?? 0), currentY + (command.dy ?? command.y ?? 0));
        break;
      case 'quadTo': {
        const x0 = currentX;
        const y0 = currentY;
        sample(x0, y0, (t) => {
          const mt = 1 - t;
          return [mt * mt * x0 + 2 * mt * t * command.x1 + t * t * command.x2, mt * mt * y0 + 2 * mt * t * command.y1 + t * t * command.y2];
        }, 12);
        break;
      }
      case 'rQuadTo': {
        const x0 = currentX;
        const y0 = currentY;
        const x1 = x0 + (command.dx1 || 0);
        const y1 = y0 + (command.dy1 || 0);
        const x2 = x0 + (command.dx2 || 0);
        const y2 = y0 + (command.dy2 || 0);
        sample(x0, y0, (t) => {
          const mt = 1 - t;
          return [mt * mt * x0 + 2 * mt * t * x1 + t * t * x2, mt * mt * y0 + 2 * mt * t * y1 + t * t * y2];
        }, 12);
        break;
      }
      case 'cubicTo': {
        const x0 = currentX;
        const y0 = currentY;
        sample(x0, y0, (t) => {
          const mt = 1 - t;
          const a = mt * mt * mt;
          const b = 3 * mt * mt * t;
          const c = 3 * mt * t * t;
          const d = t * t * t;
          return [a * x0 + b * command.x1 + c * command.x2 + d * command.x3, a * y0 + b * command.y1 + c * command.y2 + d * command.y3];
        }, 16);
        break;
      }
      case 'rCubicTo': {
        const x0 = currentX;
        const y0 = currentY;
        const x1 = x0 + (command.dx1 || 0);
        const y1 = y0 + (command.dy1 || 0);
        const x2 = x0 + (command.dx2 || 0);
        const y2 = y0 + (command.dy2 || 0);
        const x3 = x0 + (command.dx3 || 0);
        const y3 = y0 + (command.dy3 || 0);
        sample(x0, y0, (t) => {
          const mt = 1 - t;
          const a = mt * mt * mt;
          const b = 3 * mt * mt * t;
          const c = 3 * mt * t * t;
          const d = t * t * t;
          return [a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3];
        }, 16);
        break;
      }
      case 'arcTo': {
        const left = Number(command.left) || 0;
        const top = Number(command.top) || 0;
        const right = Number(command.right) || 0;
        const bottom = Number(command.bottom) || 0;
        const centerX = (left + right) / 2;
        const centerY = (top + bottom) / 2;
        const radiusX = Math.abs(right - left) / 2;
        const radiusY = Math.abs(bottom - top) / 2;
        const start = (Number(command.startAngle) || 0) * Math.PI / 180;
        const sweep = (Number(command.sweepAngle) || 0) * Math.PI / 180;
        if (command.forceMoveTo) push(centerX + radiusX * Math.cos(start), centerY + radiusY * Math.sin(start));
        for (let i = 1; i <= 16; i++) {
          const angle = start + sweep * (i / 16);
          push(centerX + radiusX * Math.cos(angle), centerY + radiusY * Math.sin(angle));
        }
        break;
      }
      case 'close':
        break;
      default:
        break;
    }
  }
  return points;
}

function samplePathAt(vm, path, fraction) {
  const peer = path?.$peer ?? path;
  const points = collectPathSamples(peer);
  if (!points.length) return { x: 0, y: 0 };
  if (points.length === 1) return { x: points[0][0], y: points[0][1] };
  const lengths = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    lengths.push(total);
  }
  if (total <= 0) return { x: points[0][0], y: points[0][1] };
  const target = Math.max(0, Math.min(1, fraction)) * total;
  let index = 1;
  while (index < lengths.length - 1 && lengths[index] < target) index++;
  const span = lengths[index] - lengths[index - 1];
  const local = span > 0 ? (target - lengths[index - 1]) / span : 0;
  return {
    x: lerpNumber(points[index - 1][0], points[index][0], local),
    y: lerpNumber(points[index - 1][1], points[index][1], local),
  };
}

function makePointFObject(vm, x, y) {
  const object = vm.allocateRawObject('Landroid/graphics/PointF;');
  object.$peer = { x: Number(x) || 0, y: Number(y) || 0 };
  return object;
}

function setAnimationTargetValue(vm, target, holder, value) {
  if (target === null || target === undefined) return;
  const property = holder.property;
  if (property) {
    try {
      const boxed = holder.valueType === 'argb' || holder.valueType === 'int' ? boxAnimationValue(vm, holder.valueType, value) : boxAnimationValue(vm, 'float', value);
      vm.invokeInterface(property, 'set', '(Ljava/lang/Object;Ljava/lang/Object;)V', [target, Array.isArray(value) ? value : boxed]);
      return;
    } catch (_) {
      // 自定义 Property 不可写时继续尝试按属性名反射 setter。
    }
  }
  const name = holder.propertyName;
  if (!name) return;
  const setter = 'set' + name.charAt(0).toUpperCase() + name.slice(1);
  const attempts = [];
  if (holder.valueType === 'int' || holder.valueType === 'argb') attempts.push(['(I)V', toInt(value)]);
  if (holder.valueType === 'float') attempts.push(['(F)V', numberToFloatBits(Number(value) || 0)]);
  if (Array.isArray(value)) {
    if (holder.valueType === 'multiInt') attempts.push(['([I)V', makeIntArray(vm, value)]);
    else attempts.push(['([F)V', makeFloatArray(vm, value)]);
  }
  if (holder.valueType === 'object' && typeof value === 'number') attempts.push(['(F)V', numberToFloatBits(value)]);
  attempts.push(['(Ljava/lang/Object;)V', value]);
  for (const [proto, argument] of attempts) {
    try {
      vm.invokeByName(setter, proto, target, [argument]);
      return;
    } catch (_) {
      // 试下一个候选签名。
    }
  }
  const peer = target?.$peer;
  if (peer && Object.prototype.hasOwnProperty.call(peer, name)) peer[name] = value;
  const view = peer?.view;
  if (view && Object.prototype.hasOwnProperty.call(view, name)) view[name] = value;
}

function invalidateAnimationTarget(target) {
  const view = target?.$peer?.view ?? target?.view;
  if (!view) return;
  try { view.invalidate?.(); } catch (_) { /* 目标可能已销毁。 */ }
}

function applyPathAnimationValue(vm, target, holder, fraction) {
  if (target === null || target === undefined) return;
  const point = samplePathAt(vm, holder.path, fraction);
  if (holder.property) {
    try {
      vm.invokeInterface(holder.property, 'set', '(Ljava/lang/Object;Ljava/lang/Object;)V', [target, makePointFObject(vm, point.x, point.y)]);
      return;
    } catch (_) {
      // 退回按 X/Y 属性名写入。
    }
  }
  if (holder.propertyX || holder.propertyY) {
    if (holder.propertyX) {
      try {
        vm.invokeInterface(holder.propertyX, 'set', '(Ljava/lang/Object;Ljava/lang/Object;)V', [target, boxAnimationValue(vm, 'float', point.x)]);
      } catch (_) { /* ignore */ }
    }
    if (holder.propertyY) {
      try {
        vm.invokeInterface(holder.propertyY, 'set', '(Ljava/lang/Object;Ljava/lang/Object;)V', [target, boxAnimationValue(vm, 'float', point.y)]);
      } catch (_) { /* ignore */ }
    }
    return;
  }
  const nameX = holder.propertyNameX || (holder.propertyName ? 'x' : null);
  const nameY = holder.propertyNameY || (holder.propertyName ? 'y' : null);
  if (nameX) setAnimationTargetValue(vm, target, { propertyName: nameX, valueType: 'float' }, point.x);
  if (nameY) setAnimationTargetValue(vm, target, { propertyName: nameY, valueType: 'float' }, point.y);
}

function notifyAnimationStart(vm, self) {
  if (self.listenersTold) return;
  self.listenersTold = true;
  const target = self.$object ?? self;
  for (const listener of self.listeners || []) {
    try { vm.invokeInterface(listener, 'onAnimationStart', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* 监听器自处理。 */ }
  }
}

function notifyAnimationEnd(vm, self, cancelled, repeat = false) {
  const target = self.$object ?? self;
  for (const listener of self.listeners || []) {
    if (repeat) {
      try { vm.invokeInterface(listener, 'onAnimationRepeat', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
      continue;
    }
    if (cancelled) {
      try { vm.invokeInterface(listener, 'onAnimationCancel', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
    }
    try { vm.invokeInterface(listener, 'onAnimationEnd', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
  }
}

function interpolateAnimationFraction(vm, self, fraction) {
  if (!self.interpolator) return fraction;
  try {
    return Number(floatBitsToNumber(vm.invokeInterface(self.interpolator, 'getInterpolation', '(F)F', [numberToFloatBits(fraction)])));
  } catch (_) {
    return fraction;
  }
}

function applyAnimationFraction(vm, self, fraction, playTime) {
  self.animatedFraction = fraction;
  self.currentPlayTime = playTime ?? fraction * (Number(self.duration) || 0);
  const interpolated = interpolateAnimationFraction(vm, self, fraction);
  const holders = self.values || [];
  if (!self.animatedValues) self.animatedValues = new Map();
  let primary = null;
  let hasPrimary = false;
  for (const holderObject of holders) {
    const holder = animationHolderPeer(holderObject);
    if (!holder) continue;
    if (holder.path) {
      applyPathAnimationValue(vm, self.target, holder, interpolated);
      continue;
    }
    const value = evaluateHolder(vm, holder, interpolated);
    if (!hasPrimary) {
      primary = value;
      hasPrimary = true;
    }
    if (holder.propertyName) self.animatedValues.set(holder.propertyName, value);
    setAnimationTargetValue(vm, self.target, holder, value);
  }
  if (hasPrimary) self.animatedValue = primary;
  invalidateAnimationTarget(self.target);
  const animatorObject = self.$object ?? self;
  for (const listener of self.updateListeners || []) {
    try { vm.invokeInterface(listener, 'onAnimationUpdate', '(Landroid/animation/ValueAnimator;)V', [animatorObject]); } catch (_) { /* ignore */ }
  }
}

function animationTotalDuration(self) {
  const repeat = Number(self.repeatCount ?? 0) | 0;
  if (repeat === ANIM_REPEAT_INFINITE) return -1;
  return (Number(self.duration) || 0) * (repeat + 1);
}

function animationStateAt(self, elapsed) {
  const duration = Math.max(0, Number(self.duration) || 0);
  const repeat = Number(self.repeatCount ?? 0) | 0;
  const reverse = (Number(self.repeatMode) | 0) === ANIM_REVERSE;
  if (duration <= 0) return { fraction: 1, done: true, playTime: 0 };
  if (repeat === ANIM_REPEAT_INFINITE) {
    const round = Math.floor(elapsed / duration);
    let fraction = (elapsed % duration) / duration;
    if (reverse && (round & 1) === 1) fraction = 1 - fraction;
    return { fraction, done: false, playTime: elapsed };
  }
  const total = duration * (repeat + 1);
  if (elapsed >= total) {
    const finalFraction = reverse && (repeat & 1) === 1 ? 0 : 1;
    return { fraction: finalFraction, done: true, playTime: total };
  }
  const round = Math.floor(elapsed / duration);
  let fraction = (elapsed % duration) / duration;
  if (reverse && (round & 1) === 1) fraction = 1 - fraction;
  return { fraction, done: false, playTime: elapsed };
}

function finishAnimation(vm, self) {
  self.running = false;
  self.paused = false;
  vm.$animationRegistry?.delete(self);
  notifyAnimationEnd(vm, self, false);
}

function startAnimation(vm, self) {
  if (self.running) return;
  (vm.$animationRegistry ??= new Set()).add(self);
  self.running = true;
  self.started = true;
  self.paused = false;
  self.cancelled = false;
  self.listenersTold = false;
  self.frameStarted = false;
  notifyAnimationStart(vm, self);
  const hasValues = Array.isArray(self.values) && self.values.length > 0;
  if (!hasValues) {
    self.running = false;
    self.animatedFraction = 1;
    notifyAnimationEnd(vm, self, false);
    return;
  }
  const duration = Number(self.duration) || 0;
  const frameSupported = typeof requestAnimationFrame === 'function';
  if (!frameSupported || duration <= 0) {
    // Node/测试环境没有帧回调：直接求终态，保证结果可断言且不挂起。
    applyAnimationFraction(vm, self, 1, duration);
    finishAnimation(vm, self);
    return;
  }
  const delay = Math.max(0, Number(self.startDelay) || 0);
  applyAnimationFraction(vm, self, 0, 0);
  const step = (timestamp) => {
    if (!self.running || self.paused) return;
    if (!self.frameStarted) {
      self.frameStarted = true;
      self.startTime = timestamp;
    }
    const elapsed = Math.max(0, timestamp - self.startTime);
    const state = animationStateAt(self, elapsed);
    applyAnimationFraction(vm, self, state.fraction, state.playTime);
    if (state.done) {
      finishAnimation(vm, self);
      return;
    }
    const round = Math.floor(elapsed / Math.max(1, duration));
    if (round > (self.lastNotifiedRound ?? 0)) {
      self.lastNotifiedRound = round;
      notifyAnimationEnd(vm, self, false, true);
    }
    requestAnimationFrame(step);
  };
  self.lastNotifiedRound = 0;
  const launch = () => {
    if (!self.running) return;
    requestAnimationFrame(step);
  };
  if (delay > 0) {
    setTimeout(launch, delay);
  } else {
    launch();
  }
}

function endAnimation(vm, self) {
  if (!self.running) {
    applyAnimationFraction(vm, self, 1, animationTotalDuration(self) >= 0 ? animationTotalDuration(self) : Number(self.duration) || 0);
    return;
  }
  applyAnimationFraction(vm, self, 1, Number(self.duration) || 0);
  finishAnimation(vm, self);
}

function cancelAnimation(vm, self) {
  if (!self.running) return;
  self.cancelled = true;
  self.running = false;
  vm.$animationRegistry?.delete(self);
  self.paused = false;
  notifyAnimationEnd(vm, self, true);
}

function pauseAnimation(vm, self) {
  if (!self.running || self.paused) return;
  self.paused = true;
  const target = self.$object ?? self;
  for (const listener of self.pauseListeners || []) {
    try { vm.invokeInterface(listener, 'onAnimationPause', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
  }
}

function resumeAnimation(vm, self) {
  if (!self.running || !self.paused) return;
  self.paused = false;
  const target = self.$object ?? self;
  for (const listener of self.pauseListeners || []) {
    try { vm.invokeInterface(listener, 'onAnimationResume', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
  }
  if (typeof requestAnimationFrame === 'function' && Number(self.duration) > 0) {
    self.frameStarted = false;
    const elapsed = Number(self.currentPlayTime) || 0;
    const step = (timestamp) => {
      if (!self.running || self.paused) return;
      if (!self.frameStarted) {
        self.frameStarted = true;
        self.startTime = timestamp - elapsed;
      }
      const current = Math.max(0, timestamp - self.startTime);
      const state = animationStateAt(self, current);
      applyAnimationFraction(vm, self, state.fraction, state.playTime);
      if (state.done) {
        finishAnimation(vm, self);
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

function cloneAnimationObject(vm, self) {
  const descriptor = self.$object?.$nativeClass || 'Landroid/animation/ValueAnimator;';
  const values = (self.values || []).map((holderObject) => {
    const holder = animationHolderPeer(holderObject);
    return createAnimationHolder(vm, {
      propertyName: holder.propertyName,
      property: holder.property,
      propertyNameX: holder.propertyNameX,
      propertyNameY: holder.propertyNameY,
      propertyX: holder.propertyX,
      propertyY: holder.propertyY,
      valueType: holder.valueType,
      values: (holder.values || []).slice(),
      evaluator: holder.evaluator,
      converter: holder.converter,
      keyframes: holder.keyframes ? holder.keyframes.slice() : null,
      path: holder.path,
    });
  });
  const clone = makeAnimationObject(vm, descriptor, (peer) => {
    peer.duration = self.duration;
    peer.startDelay = self.startDelay;
    peer.repeatCount = self.repeatCount;
    peer.repeatMode = self.repeatMode;
    peer.interpolator = self.interpolator;
    peer.evaluator = self.evaluator;
    peer.target = self.target;
    peer.values = values;
    peer.autocancel = self.autocancel;
  });
  return clone;
}

const ANIMATOR_METHODS = {
  '<init>()V': (self) => {
    initAnimationPeer(self);
  },
  'setDuration(J)Landroid/animation/Animator;': (self, [duration]) => {
    self.duration = Number(toLong(duration));
    return self.$object ?? self;
  },
  'getDuration()J': (self) => toLong(self.duration ?? 300),
  'getTotalDuration()J': (self) => toLong(animationTotalDuration(self)),
  'setStartDelay(J)V': (self, [delay]) => { self.startDelay = Number(toLong(delay)); },
  'getStartDelay()J': (self) => toLong(self.startDelay ?? 0),
  'setRepeatCount(I)V': (self, [count]) => { self.repeatCount = toInt(count); },
  'getRepeatCount()I': (self) => toInt(self.repeatCount ?? 0),
  'setRepeatMode(I)V': (self, [mode]) => { self.repeatMode = toInt(mode); },
  'getRepeatMode()I': (self) => toInt(self.repeatMode ?? ANIM_RESTART),
  'setInterpolator(Landroid/animation/TimeInterpolator;)V': (self, [interpolator]) => { self.interpolator = interpolator ?? null; },
  'getInterpolator()Landroid/animation/TimeInterpolator;': (self) => self.interpolator ?? null,
  'addListener(Landroid/animation/Animator$AnimatorListener;)V': (self, [listener]) => {
    if (listener) self.listeners.push(listener);
  },
  'removeListener(Landroid/animation/Animator$AnimatorListener;)V': (self, [listener]) => {
    const index = self.listeners.indexOf(listener);
    if (index >= 0) self.listeners.splice(index, 1);
  },
  'removeAllListeners()V': (self) => { self.listeners.length = 0; },
  'addPauseListener(Landroid/animation/Animator$AnimatorPauseListener;)V': (self, [listener]) => {
    if (listener) self.pauseListeners.push(listener);
  },
  'removePauseListener(Landroid/animation/Animator$AnimatorPauseListener;)V': (self, [listener]) => {
    const index = self.pauseListeners.indexOf(listener);
    if (index >= 0) self.pauseListeners.splice(index, 1);
  },
  'start()V': (self, _args, vm) => startAnimation(vm, self),
  'start(J)V': (self, _args, vm) => startAnimation(vm, self),
  'end()V': (self, _args, vm) => endAnimation(vm, self),
  'cancel()V': (self, _args, vm) => cancelAnimation(vm, self),
  'pause()V': (self, _args, vm) => pauseAnimation(vm, self),
  'resume()V': (self, _args, vm) => resumeAnimation(vm, self),
  'isRunning()Z': (self) => (self.running ? 1 : 0),
  'isStarted()Z': (self) => (self.started ? 1 : 0),
  'isPaused()Z': (self) => (self.paused ? 1 : 0),
  'getListeners()Ljava/util/ArrayList;': (_self, _args, vm) => makeList(vm, _self.listeners || []),
  'setupStartValues()V': (self, _args, vm) => {
    if ((self.values || []).length) applyAnimationFraction(vm, self, 0, 0);
  },
  'setupEndValues()V': (self, _args, vm) => {
    if ((self.values || []).length) applyAnimationFraction(vm, self, 1, Number(self.duration) || 0);
  },
  'setTarget(Ljava/lang/Object;)V': (self, [target]) => { self.target = target ?? null; },
  'getTarget()Ljava/lang/Object;': (self) => self.target ?? null,
  'getChangingConfigurations()I': (self) => toInt(self.changingConfigurations ?? 0),
  'setChangingConfigurations(I)V': (self, [value]) => { self.changingConfigurations = toInt(value); },
  'appendChangingConfigurations(I)V': (self, [value]) => {
    self.changingConfigurations = toInt(self.changingConfigurations ?? 0) | toInt(value);
  },
  'createConstantState()Landroid/content/res/ConstantState;': (self) => self.constantState ?? null,
  'canReverse()Z': (self) => (self.reverseSupported ? 1 : 0),
  'reverse()V': (self, _args, vm) => {
    if (self.reverseSupported) return;
    vm.throwException('Ljava/lang/UnsupportedOperationException;', 'Reverse is not supported');
  },
  'setAllowRunningAsynchronously(Z)V': (self, [allowed]) => {
    self.allowRunningAsynchronously = !!allowed;
  },
  'clone()Landroid/animation/Animator;': (self, _args, vm) => cloneAnimationObject(vm, self),
};

JAVA_CORE_CLASSES['Landroid/animation/Animator;'] = nativeDef('Landroid/animation/Animator;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { initAnimationPeer(this); }, {}),
  methods: ANIMATOR_METHODS,
});

const VALUE_ANIMATOR_METHODS = {
  ...ANIMATOR_METHODS,
  '<init>()V': (self) => { initAnimationPeer(self); },
  'setDuration(J)Landroid/animation/ValueAnimator;': (self, [duration]) => {
    self.duration = Number(toLong(duration));
    return self.$object ?? self;
  },
  'setIntValues([I)V': (self, [values], vm) => {
    const holder = createAnimationHolder(vm, { valueType: 'int', values: readAnimationInts(values) });
    self.values = [holder];
  },
  'setFloatValues([F)V': (self, [values], vm) => {
    const holder = createAnimationHolder(vm, { valueType: 'float', values: readAnimationFloats(values) });
    self.values = [holder];
  },
  'setObjectValues([Ljava/lang/Object;)V': (self, [values], vm) => {
    const holder = createAnimationHolder(vm, { valueType: 'object', values: readAnimationObjects(values) });
    self.values = [holder];
  },
  'setValues([Landroid/animation/PropertyValuesHolder;)V': (self, [values]) => {
    self.values = readAnimationObjects(values);
  },
  'getValues()[Landroid/animation/PropertyValuesHolder;': (self, _args, vm) =>
    makeObjectArray(vm, '[Landroid/animation/PropertyValuesHolder;', self.values || []),
  'setCurrentPlayTime(J)V': (self, [playTime], vm) => {
    const time = Number(toLong(playTime));
    const duration = Math.max(1, Number(self.duration) || 1);
    const repeat = Number(self.repeatCount) | 0;
    const total = repeat === ANIM_REPEAT_INFINITE ? duration : duration * (repeat + 1);
    const fraction = Math.max(0, Math.min(1, repeat === ANIM_REPEAT_INFINITE ? (time % duration) / duration : time / total));
    self.currentPlayTime = time;
    applyAnimationFraction(vm, self, fraction, time);
  },
  'getCurrentPlayTime()J': (self) => toLong(self.currentPlayTime ?? 0),
  'setCurrentFraction(F)V': (self, [fraction], vm) => {
    const value = Math.max(0, Math.min(1, Number(fraction) || 0));
    self.currentPlayTime = value * (Number(self.duration) || 0);
    applyAnimationFraction(vm, self, value, self.currentPlayTime);
  },
  'getAnimatedFraction()F': (self) => Number(self.animatedFraction) || 0,
  'getAnimatedValue()Ljava/lang/Object;': (self, _args, vm) => {
    const holder = animationHolderPeer((self.values || [])[0]);
    if (!holder) return null;
    return boxAnimationValue(vm, holder.valueType, self.animatedValue);
  },
  'getAnimatedValue(Ljava/lang/String;)Ljava/lang/Object;': (self, [name], vm) => {
    const key = jsString(name);
    if (!self.animatedValues?.has(key)) return null;
    const holder = animationHolderPeer((self.values || []).find((item) => animationHolderPeer(item)?.propertyName === key));
    return boxAnimationValue(vm, holder?.valueType || 'float', self.animatedValues.get(key));
  },
  'addUpdateListener(Landroid/animation/ValueAnimator$AnimatorUpdateListener;)V': (self, [listener]) => {
    if (listener) self.updateListeners.push(listener);
  },
  'removeUpdateListener(Landroid/animation/ValueAnimator$AnimatorUpdateListener;)V': (self, [listener]) => {
    const index = self.updateListeners.indexOf(listener);
    if (index >= 0) self.updateListeners.splice(index, 1);
  },
  'removeAllUpdateListeners()V': (self) => { self.updateListeners.length = 0; },
  'getInterpolator()Landroid/animation/TimeInterpolator;': (self) => self.interpolator ?? null,
  'setEvaluator(Landroid/animation/TypeEvaluator;)V': (self, [evaluator]) => { self.evaluator = evaluator ?? null; },
  'getEvaluator()Landroid/animation/TypeEvaluator;': (self) => self.evaluator ?? null,
  'reverse()V': (self, _args, vm) => {
    for (const holderObject of self.values || []) {
      const holder = animationHolderPeer(holderObject);
      if (holder) {
        holder.values = (holder.values || []).slice().reverse();
        if (holder.keyframes) holder.keyframes = holder.keyframes.slice().reverse();
      }
    }
    if (self.running) {
      const total = animationTotalDuration(self);
      const current = Number(self.currentPlayTime) || 0;
      self.currentPlayTime = total >= 0 ? Math.max(0, total - current) : current;
    }
    if ((self.values || []).length) {
      const duration = Math.max(1, Number(self.duration) || 1);
      applyAnimationFraction(vm, self, self.running ? Math.max(0, Math.min(1, Number(self.currentPlayTime) / duration)) : 0, self.currentPlayTime);
    }
  },
  'clone()Landroid/animation/ValueAnimator;': (self, _args, vm) => cloneAnimationObject(vm, self),
};

JAVA_CORE_CLASSES['Landroid/animation/ValueAnimator;'] = nativeDef('Landroid/animation/ValueAnimator;', {
  super: 'Landroid/animation/Animator;',
  ctor: peerClass(function () { initAnimationPeer(this); }, {}),
  methods: {
    ...VALUE_ANIMATOR_METHODS,
    'overrideDurationScale(F)V': (self, [scale]) => {
      self.durationScaleOverride = Number.isFinite(Number(scale)) ? Number(scale) : null;
    },
    'canReverse()Z': (self) => ((self.values || []).length > 0 ? 1 : 0),
    'commitAnimationFrame(J)V': (self, [frameTime]) => {
      const time = Number(toLong(frameTime));
      if (!Number.isFinite(time)) return;
      if (!self.startTime) self.startTime = time;
      self.lastFrameTime = time;
      const duration = Math.max(1, Number(self.duration) || 1);
      self.currentPlayTime = Math.max(0, time - self.startTime);
      if (self.running && (self.values || []).length) {
        applyAnimationFraction(self.vm, self, Math.max(0, Math.min(1, self.currentPlayTime / duration)), self.currentPlayTime);
      }
    },
    'doAnimationFrame(J)Z': (self, [frameTime], vm) => {
      if (!self.running) return 0;
      const time = Number(toLong(frameTime));
      if (!self.startTime) self.startTime = time;
      const duration = Math.max(1, Number(self.duration) || 1);
      self.currentPlayTime = Math.max(0, time - self.startTime);
      if ((self.values || []).length) {
        applyAnimationFraction(vm, self, Math.max(0, Math.min(1, self.currentPlayTime / duration)), self.currentPlayTime);
      }
      return self.currentPlayTime >= duration ? 0 : 1;
    },
    'setAllowRunningAsynchronously(Z)V': (self, [allowed]) => { self.allowRunningAsynchronously = !!allowed; },
    'getAnimationHandler()Landroid/animation/AnimationHandler;': (_self, _args, vm) => {
      if (!vm.$animationHandler) {
        const handler = vm.allocateRawObject('Landroid/animation/AnimationHandler;');
        handler.$peer = { vm };
        vm.$animationHandler = handler;
      }
      return vm.$animationHandler;
    },
    'setAnimationHandler(Landroid/animation/AnimationHandler;)V': (self, [handler], vm) => {
      self.animationHandler = handler ?? null;
      if (handler) vm.$animationHandler = handler;
    },
  },
  staticMethods: {
    'setDurationScale(F)V': (_self, [scale], vm) => {
      if (vm) vm.$durationScale = Number.isFinite(Number(scale)) ? Number(scale) : 1;
    },
    'getDurationScale()F': (_self, _args, vm) => {
      const scale = vm?.$durationScale;
      return Number.isFinite(scale) ? scale : 1;
    },
    'getCurrentAnimationsCount()I': (_self, _args, vm) => (vm?.$animationRegistry ? vm.$animationRegistry.size : 0),
    'ofFloat([F)Landroid/animation/ValueAnimator;': (_self, [values], vm) => {
      const object = makeAnimationObject(vm, 'Landroid/animation/ValueAnimator;');
      object.$peer.values = [createAnimationHolder(vm, { valueType: 'float', values: readAnimationFloats(values) })];
      return object;
    },
    'ofInt([I)Landroid/animation/ValueAnimator;': (_self, [values], vm) => {
      const object = makeAnimationObject(vm, 'Landroid/animation/ValueAnimator;');
      object.$peer.values = [createAnimationHolder(vm, { valueType: 'int', values: readAnimationInts(values) })];
      return object;
    },
    'ofArgb([I)Landroid/animation/ValueAnimator;': (_self, [values], vm) => {
      const object = makeAnimationObject(vm, 'Landroid/animation/ValueAnimator;');
      object.$peer.values = [createAnimationHolder(vm, { valueType: 'argb', values: readAnimationInts(values) })];
      return object;
    },
    'ofObject(Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ValueAnimator;': (_self, [evaluator, values], vm) => {
      const object = makeAnimationObject(vm, 'Landroid/animation/ValueAnimator;');
      object.$peer.values = [createAnimationHolder(vm, { valueType: 'object', evaluator, values: readAnimationObjects(values) })];
      return object;
    },
    'ofPropertyValuesHolder([Landroid/animation/PropertyValuesHolder;)Landroid/animation/ValueAnimator;': (_self, [values], vm) => {
      const object = makeAnimationObject(vm, 'Landroid/animation/ValueAnimator;');
      object.$peer.values = readAnimationObjects(values);
      return object;
    },
    'areAnimatorsEnabled()Z': () => 1,
    'getFrameDelay()J': () => 10n,
    'setFrameDelay(J)V': () => undefined,
  },
});

function objectAnimatorTarget(peer, target) {
  peer.target = target ?? null;
  return peer;
}

function createPathHolder(vm, options) {
  return createAnimationHolder(vm, {
    propertyName: options.propertyName ?? null,
    property: options.property ?? null,
    propertyNameX: options.propertyNameX ?? null,
    propertyNameY: options.propertyNameY ?? null,
    propertyX: options.propertyX ?? null,
    propertyY: options.propertyY ?? null,
    valueType: 'float',
    path: options.path,
  });
}

const OBJECT_ANIMATOR_METHODS = {
  ...VALUE_ANIMATOR_METHODS,
  'setPropertyName(Ljava/lang/String;)V': (self, [name]) => {
    self.propertyName = jsString(name);
    const holder = animationHolderPeer((self.values || [])[0]);
    if (holder) holder.propertyName = self.propertyName;
  },
  'getPropertyName()Ljava/lang/String;': (self) => self.propertyName ?? animationHolderPeer((self.values || [])[0])?.propertyName ?? null,
  'setProperty(Landroid/util/Property;)V': (self, [property]) => {
    self.property = property ?? null;
    const holder = animationHolderPeer((self.values || [])[0]);
    if (holder) holder.property = self.property;
  },
  'getProperty()Landroid/util/Property;': (self) => self.property ?? animationHolderPeer((self.values || [])[0])?.property ?? null,
  'setIntValues([I)V': (self, [values], vm) => {
    const holder = animationHolderPeer((self.values || [])[0]);
    const next = createAnimationHolder(vm, {
      propertyName: holder?.propertyName ?? self.propertyName ?? null,
      property: holder?.property ?? self.property ?? null,
      valueType: 'int',
      values: readAnimationInts(values),
    });
    self.values = [next];
  },
  'setFloatValues([F)V': (self, [values], vm) => {
    const holder = animationHolderPeer((self.values || [])[0]);
    const next = createAnimationHolder(vm, {
      propertyName: holder?.propertyName ?? self.propertyName ?? null,
      property: holder?.property ?? self.property ?? null,
      valueType: 'float',
      values: readAnimationFloats(values),
    });
    self.values = [next];
  },
  'setObjectValues([Ljava/lang/Object;)V': (self, [values], vm) => {
    const holder = animationHolderPeer((self.values || [])[0]);
    const next = createAnimationHolder(vm, {
      propertyName: holder?.propertyName ?? self.propertyName ?? null,
      property: holder?.property ?? self.property ?? null,
      valueType: 'object',
      evaluator: holder?.evaluator ?? null,
      values: readAnimationObjects(values),
    });
    self.values = [next];
  },
  'setAutoCancel(Z)V': (self, [autoCancel]) => { self.autoCancel = !!autoCancel; },
  'setDuration(J)Landroid/animation/ObjectAnimator;': (self, [duration]) => {
    self.duration = Number(toLong(duration));
    return self.$object ?? self;
  },
  'setupEndValues()V': (self, _args, vm) => {
    if ((self.values || []).length) applyAnimationFraction(vm, self, 1, Number(self.duration) || 0);
  },
  'clone()Landroid/animation/ObjectAnimator;': (self, _args, vm) => cloneAnimationObject(vm, self),
};

function buildObjectAnimator(vm, descriptor, target, holders) {
  const object = makeAnimationObject(vm, descriptor, (peer) => {
    peer.target = target ?? null;
    peer.values = holders;
  });
  return object;
}

const OBJECT_ANIMATOR_STATIC = {
  'ofFloat(Ljava/lang/Object;Ljava/lang/String;[F)Landroid/animation/ObjectAnimator;': (_self, [target, name, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'float', values: readAnimationFloats(values) }),
    ]),
  'ofFloat(Ljava/lang/Object;Landroid/util/Property;[F)Landroid/animation/ObjectAnimator;': (_self, [target, property, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { property, valueType: 'float', values: readAnimationFloats(values) }),
    ]),
  'ofFloat(Ljava/lang/Object;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyName: 'x', path }),
    ]),
  'ofFloat(Ljava/lang/Object;Ljava/lang/String;Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, nameX, nameY, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyNameX: jsString(nameX), propertyNameY: jsString(nameY), path }),
    ]),
  'ofFloat(Ljava/lang/Object;Landroid/util/Property;Landroid/util/Property;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, propertyX, propertyY, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyX, propertyY, path }),
    ]),
  'ofInt(Ljava/lang/Object;Ljava/lang/String;[I)Landroid/animation/ObjectAnimator;': (_self, [target, name, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'int', values: readAnimationInts(values) }),
    ]),
  'ofInt(Ljava/lang/Object;Landroid/util/Property;[I)Landroid/animation/ObjectAnimator;': (_self, [target, property, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { property, valueType: 'int', values: readAnimationInts(values) }),
    ]),
  'ofInt(Ljava/lang/Object;Ljava/lang/String;Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, nameX, nameY, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyNameX: jsString(nameX), propertyNameY: jsString(nameY), path }),
    ]),
  'ofInt(Ljava/lang/Object;Landroid/util/Property;Landroid/util/Property;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, propertyX, propertyY, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyX, propertyY, path }),
    ]),
  'ofArgb(Ljava/lang/Object;Ljava/lang/String;[I)Landroid/animation/ObjectAnimator;': (_self, [target, name, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'argb', values: readAnimationInts(values) }),
    ]),
  'ofArgb(Ljava/lang/Object;Landroid/util/Property;[I)Landroid/animation/ObjectAnimator;': (_self, [target, property, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { property, valueType: 'argb', values: readAnimationInts(values) }),
    ]),
  'ofObject(Ljava/lang/Object;Ljava/lang/String;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ObjectAnimator;': (_self, [target, name, evaluator, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'object', evaluator, values: readAnimationObjects(values) }),
    ]),
  'ofObject(Ljava/lang/Object;Landroid/util/Property;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ObjectAnimator;': (_self, [target, property, evaluator, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { property, valueType: 'object', evaluator, values: readAnimationObjects(values) }),
    ]),
  'ofObject(Ljava/lang/Object;Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ObjectAnimator;': (_self, [target, property, converter, evaluator, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { property, valueType: 'object', converter, evaluator, values: readAnimationObjects(values) }),
    ]),
  'ofObject(Ljava/lang/Object;Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, name, _converter, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyName: jsString(name), path }),
    ]),
  'ofObject(Ljava/lang/Object;Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, property, _converter, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { property, path }),
    ]),
  'ofPropertyValuesHolder(Ljava/lang/Object;[Landroid/animation/PropertyValuesHolder;)Landroid/animation/ObjectAnimator;': (_self, [target, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, readAnimationObjects(values)),
  'ofMultiInt(Ljava/lang/Object;Ljava/lang/String;[[I)Landroid/animation/ObjectAnimator;': (_self, [target, name, values], vm) => {
    const groups = (values?.$data || []).map((entry) => readAnimationInts(entry));
    return buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', values: groups }),
    ]);
  },
  'ofMultiInt(Ljava/lang/Object;Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, name, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyName: jsString(name), path }),
    ]),
  'ofMultiInt(Ljava/lang/Object;Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ObjectAnimator;': (_self, [target, name, converter, evaluator, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', converter, evaluator, values: readAnimationObjects(values) }),
    ]),
  'ofMultiFloat(Ljava/lang/Object;Ljava/lang/String;[[F)Landroid/animation/ObjectAnimator;': (_self, [target, name, values], vm) => {
    const groups = (values?.$data || []).map((entry) => readAnimationFloats(entry));
    return buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', values: groups }),
    ]);
  },
  'ofMultiFloat(Ljava/lang/Object;Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/ObjectAnimator;': (_self, [target, name, path], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createPathHolder(vm, { propertyName: jsString(name), path }),
    ]),
  'ofMultiFloat(Ljava/lang/Object;Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/ObjectAnimator;': (_self, [target, name, converter, evaluator, values], vm) =>
    buildObjectAnimator(vm, 'Landroid/animation/ObjectAnimator;', target, [
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', converter, evaluator, values: readAnimationObjects(values) }),
    ]),
};

JAVA_CORE_CLASSES['Landroid/animation/ObjectAnimator;'] = nativeDef('Landroid/animation/ObjectAnimator;', {
  super: 'Landroid/animation/ValueAnimator;',
  ctor: peerClass(function () { initAnimationPeer(this); }, {}),
  methods: OBJECT_ANIMATOR_METHODS,
  staticMethods: OBJECT_ANIMATOR_STATIC,
});

/* ---- AnimatorSet：真实依赖调度 ---- */

function setNodeFor(peer, animator) {
  const nodes = peer.nodes || (peer.nodes = []);
  let node = nodes.find((item) => item.animator === animator);
  if (!node) {
    node = { animator, after: [], before: [], with: [], delay: 0 };
    nodes.push(node);
  }
  return node;
}

function setDurationOf(vm, animator) {
  try {
    const value = Number(vm.invokeByName('getTotalDuration', '()J', animator, []));
    return value >= 0 ? value : 300;
  } catch (_) {
    return 300;
  }
}

function computeSetSchedule(vm, peer) {
  const nodes = peer.nodes || [];
  const starts = nodes.map(() => 0);
  const indexOf = (node) => nodes.indexOf(node);
  for (let pass = 0; pass < nodes.length + 1; pass++) {
    let changed = false;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const ownDuration = setDurationOf(vm, node.animator);
      for (const dependency of node.after) {
        const index = indexOf(dependency);
        if (index < 0) continue;
        const candidate = starts[index] + setDurationOf(vm, dependency.animator);
        if (starts[i] < candidate) { starts[i] = candidate; changed = true; }
      }
      for (const dependency of node.before) {
        const index = indexOf(dependency);
        if (index < 0) continue;
        const candidate = starts[i] + ownDuration;
        if (starts[index] < candidate) { starts[index] = candidate; changed = true; }
      }
      for (const dependency of node.with) {
        const index = indexOf(dependency);
        if (index < 0) continue;
        const shared = Math.max(starts[i], starts[index]);
        if (starts[i] !== shared) { starts[i] = shared; changed = true; }
        if (starts[index] !== shared) { starts[index] = shared; changed = true; }
      }
    }
    if (!changed) break;
  }
  let total = 0;
  nodes.forEach((node, index) => {
    total = Math.max(total, starts[index] + setDurationOf(vm, node.animator) + (node.delay || 0));
  });
  return { starts, total };
}

const ANIMATOR_SET_METHODS = {
  ...ANIMATOR_METHODS,
  '<init>()V': (self) => { initAnimationPeer(self); self.children = []; self.nodes = []; },
  'playTogether([Landroid/animation/Animator;)V': (self, [animators], vm) => {
    self.children = readAnimationObjects(animators);
    self.nodes = [];
    for (const child of self.children) setNodeFor(self, child);
    self.mode = 'together';
    void vm;
  },
  'playTogether(Ljava/util/Collection;)V': (self, [collection]) => {
    const items = collectionItems(collection) || [];
    self.children = items;
    self.nodes = [];
    for (const child of items) {
      const node = setNodeFor(self, child);
      node.with.push(...self.nodes.filter((item) => item !== node));
    }
    self.mode = 'together';
  },
  'playSequentially([Landroid/animation/Animator;)V': (self, [animators]) => {
    self.children = readAnimationObjects(animators);
    self.nodes = [];
    let previous = null;
    for (const child of self.children) {
      const node = setNodeFor(self, child);
      if (previous) node.after.push(previous);
      previous = node;
    }
    self.mode = 'sequentially';
  },
  'playSequentially(Ljava/util/List;)V': (self, [list]) => {
    const items = collectionItems(list) || [];
    self.children = items;
    self.nodes = [];
    let previous = null;
    for (const child of items) {
      const node = setNodeFor(self, child);
      if (previous) node.after.push(previous);
      previous = node;
    }
    self.mode = 'sequentially';
  },
  'play(Landroid/animation/Animator;)Landroid/animation/AnimatorSet$Builder;': (self, [animator], vm) => {
    const node = setNodeFor(self, animator);
    if (!self.children.includes(animator)) self.children.push(animator);
    const builder = vm.allocateRawObject('Landroid/animation/AnimatorSet$Builder;');
    builder.$peer = { vm, set: self, node };
    return builder;
  },
  'start()V': (self, _args, vm) => {
    if (self.running) return;
    self.running = true;
    self.started = true;
    self.paused = false;
    self.listenersTold = false;
    notifyAnimationStart(vm, self);
    if (!self.nodes || !self.nodes.length) self.nodes = (self.children || []).map((child) => setNodeFor(self, child));
    const { starts } = computeSetSchedule(vm, self);
    const frameSupported = typeof requestAnimationFrame === 'function';
    (self.nodes || []).forEach((node, index) => {
      const child = node.animator;
      if (!child) return;
      const startAt = Math.max(0, starts[index] + (node.delay || 0));
      try {
        if (frameSupported && startAt > 0) vm.invokeByName('setStartDelay', '(J)V', child, [BigInt(Math.round(startAt))]);
        vm.invokeByName('start', '()V', child, []);
      } catch (_) {
        // 子动画启动失败不应拖垮整组。
      }
    });
    if (!frameSupported) {
      self.running = false;
      notifyAnimationEnd(vm, self, false);
    } else {
      const total = Math.max(0, computeSetSchedule(vm, self).total);
      setTimeout(() => {
        if (!self.running) return;
        self.running = false;
        notifyAnimationEnd(vm, self, false);
      }, total + 16);
    }
  },
  'cancel()V': (self, _args, vm) => {
    if (!self.running) return;
    for (const node of self.nodes || []) {
      try { vm.invokeByName('cancel', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
    self.running = false;
    self.paused = false;
    notifyAnimationEnd(vm, self, true);
  },
  'end()V': (self, _args, vm) => {
    for (const node of self.nodes || []) {
      try { vm.invokeByName('end', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
    if (self.running) {
      self.running = false;
      notifyAnimationEnd(vm, self, false);
    }
  },
  'pause()V': (self, _args, vm) => {
    if (!self.running || self.paused) return;
    self.paused = true;
    for (const node of self.nodes || []) {
      try { vm.invokeByName('pause', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
    const target = self.$object ?? self;
    for (const listener of self.pauseListeners || []) {
      try { vm.invokeInterface(listener, 'onAnimationPause', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
    }
  },
  'resume()V': (self, _args, vm) => {
    if (!self.running || !self.paused) return;
    self.paused = false;
    for (const node of self.nodes || []) {
      try { vm.invokeByName('resume', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
    const target = self.$object ?? self;
    for (const listener of self.pauseListeners || []) {
      try { vm.invokeInterface(listener, 'onAnimationResume', '(Landroid/animation/Animator;)V', [target]); } catch (_) { /* ignore */ }
    }
  },
  'isRunning()Z': (self) => (self.running ? 1 : 0),
  'isStarted()Z': (self) => (self.started ? 1 : 0),
  'isPaused()Z': (self) => (self.paused ? 1 : 0),
  'getTotalDuration()J': (self, _args, vm) => toLong(computeSetSchedule(vm, self).total),
  'getDuration()J': (self) => toLong(self.duration ?? 0),
  'setDuration(J)Landroid/animation/AnimatorSet;': (self, [duration]) => {
    self.duration = Number(toLong(duration));
    return self.$object ?? self;
  },
  'setCurrentPlayTime(J)V': (self, [playTime], vm) => {
    const time = Number(toLong(playTime));
    self.currentPlayTime = time;
    const { starts } = computeSetSchedule(vm, self);
    (self.nodes || []).forEach((node, index) => {
      try { vm.invokeByName('setCurrentPlayTime', '(J)V', node.animator, [BigInt(Math.max(0, Math.round(time - starts[index])))]); } catch (_) { /* ignore */ }
    });
  },
  'getCurrentPlayTime()J': (self, _args, vm) => {
    let current = 0;
    for (const node of self.nodes || []) {
      try { current = Math.max(current, Number(vm.invokeByName('getCurrentPlayTime', '()J', node.animator, []))); } catch (_) { /* ignore */ }
    }
    return toLong(current);
  },
  'getChildAnimations()Ljava/util/ArrayList;': (self, _args, vm) => makeList(vm, self.children || []),
  'getInterpolator()Landroid/animation/TimeInterpolator;': (self) => self.interpolator ?? null,
  'doAnimationFrame(J)Z': (self, [frameTime], vm) => {
    const time = Number(toLong(frameTime));
    self.lastFrameTime = time;
    const schedule = computeSetSchedule(vm, self);
    (self.nodes || []).forEach((node, index) => {
      try {
        vm.invokeByName('setCurrentPlayTime', '(J)V', node.animator,
          [BigInt(Math.max(0, Math.round(time - schedule.starts[index])))]);
      } catch (_) { /* ignore */ }
    });
    self.currentPlayTime = time;
    return time < schedule.total ? 1 : 0;
  },
  'commitAnimationFrame(J)V': (self, [frameTime]) => {
    self.committedFrameTime = Number(toLong(frameTime));
  },
  'shouldPlayTogether()Z': (self) => {
    if (self.mode === 'together') return 1;
    if (self.mode === 'sequentially') return 0;
    return (self.nodes || []).every((node) => !node.after.length && !node.before.length) ? 1 : 0;
  },
  'reverse()V': (self, _args, vm) => {
    for (const node of self.nodes || []) {
      try { vm.invokeByName('reverse', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
  },
  'setupEndValues()V': (self, _args, vm) => {
    for (const node of self.nodes || []) {
      try { vm.invokeByName('setupEndValues', '()V', node.animator, []); } catch (_) { /* ignore */ }
    }
  },
  'clone()Landroid/animation/AnimatorSet;': (self, _args, vm) => {
    const clone = makeAnimationObject(vm, 'Landroid/animation/AnimatorSet;', (peer) => {
      peer.duration = self.duration;
      peer.children = [];
      peer.nodes = [];
      for (const child of self.children || []) {
        const childClone = vm.invokeByName('clone', descriptorForClone(vm, child), child, []);
        peer.children.push(childClone);
        setNodeFor(peer, childClone);
      }
    });
    return clone;
  },
};

function descriptorForClone(vm, animator) {
  const descriptor = vm.registry.classNameOf?.(animator) || animator?.$nativeClass || 'Landroid/animation/Animator;';
  // Animator 子类的 clone() 都是协变返回自身类型，按运行时类型生成签名即可。
  return descriptor.startsWith('Landroid/') ? `()${descriptor}` : '()Landroid/animation/Animator;';
}

JAVA_CORE_CLASSES['Landroid/animation/AnimatorSet;'] = nativeDef('Landroid/animation/AnimatorSet;', {
  super: 'Landroid/animation/Animator;',
  ctor: peerClass(function () {
    initAnimationPeer(this);
    this.children = [];
    this.nodes = [];
  }, {}),
  methods: ANIMATOR_SET_METHODS,
});

JAVA_CORE_CLASSES['Landroid/animation/AnimatorSet$Builder;'] = nativeDef('Landroid/animation/AnimatorSet$Builder;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.node = null; this.set = null; }, {}),
  methods: {
    '<init>()V': (self) => { self.node = null; self.set = null; },
    'with(Landroid/animation/Animator;)Landroid/animation/AnimatorSet$Builder;': (self, [animator]) => {
      if (self.set && animator) {
        const node = setNodeFor(self.set, animator);
        if (self.node && !self.node.with.includes(node)) self.node.with.push(node);
        self.set.children = self.set.children || [];
        if (!self.set.children.includes(animator)) self.set.children.push(animator);
      }
      return self.$object ?? self;
    },
    'before(Landroid/animation/Animator;)Landroid/animation/AnimatorSet$Builder;': (self, [animator]) => {
      if (self.set && animator && self.node) {
        const node = setNodeFor(self.set, animator);
        self.node.before.push(node);
        self.set.children = self.set.children || [];
        if (!self.set.children.includes(animator)) self.set.children.push(animator);
      }
      return self.$object ?? self;
    },
    'after(Landroid/animation/Animator;)Landroid/animation/AnimatorSet$Builder;': (self, [animator]) => {
      if (self.set && animator && self.node) {
        const node = setNodeFor(self.set, animator);
        self.node.after.push(node);
        self.set.children = self.set.children || [];
        if (!self.set.children.includes(animator)) self.set.children.push(animator);
      }
      return self.$object ?? self;
    },
    'after(J)Landroid/animation/AnimatorSet$Builder;': (self, [delay]) => {
      if (self.node) self.node.delay = Number(toLong(delay));
      return self.$object ?? self;
    },
  },
});

/* ---- PropertyValuesHolder / Keyframe ---- */

const KEYFRAME_METHODS = {
  '<init>()V': (self) => { self.fraction = 0; self.value = null; self.interpolator = null; self.hasValue = false; },
  'getFraction()F': (self) => Number(self.fraction) || 0,
  'setFraction(F)V': (self, [fraction]) => { self.fraction = Number(fraction) || 0; },
  'getValue()Ljava/lang/Object;': (self, _args, vm) => boxAnimationValue(vm, self.valueType || 'float', self.value),
  'setValue(Ljava/lang/Object;)V': (self, [value]) => { self.value = unboxAnimationValue(value); self.hasValue = true; },
  'hasValue()Z': (self) => (self.hasValue ? 1 : 0),
  'getInterpolator()Landroid/animation/TimeInterpolator;': (self) => self.interpolator ?? null,
  'setInterpolator(Landroid/animation/TimeInterpolator;)V': (self, [interpolator]) => { self.interpolator = interpolator ?? null; },
  'getType()Ljava/lang/Class;': (self, _args, vm) => {
    const type = self.valueType === 'int' ? 'I' : (self.valueType === 'object' ? 'Ljava/lang/Object;' : 'F');
    return vm.getClassObject(type);
  },
  'clone()Landroid/animation/Keyframe;': (self, _args, vm) => {
    const object = vm.allocateRawObject('Landroid/animation/Keyframe;');
    object.$peer = { fraction: self.fraction, value: self.value, interpolator: self.interpolator, hasValue: self.hasValue, valueType: self.valueType };
    return object;
  },
};

function makeKeyframe(vm, fraction, value, hasValue, valueType) {
  const object = vm.allocateRawObject('Landroid/animation/Keyframe;');
  object.$peer = { vm, fraction: Number(fraction) || 0, value, interpolator: null, hasValue, valueType };
  return object;
}

JAVA_CORE_CLASSES['Landroid/animation/Keyframe;'] = nativeDef('Landroid/animation/Keyframe;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.fraction = 0; this.value = null; this.interpolator = null; this.hasValue = false; }, {}),
  methods: KEYFRAME_METHODS,
  staticMethods: {
    'ofInt(F)Landroid/animation/Keyframe;': (_self, [fraction], vm) => makeKeyframe(vm, fraction, null, false, 'int'),
    'ofInt(FF)Landroid/animation/Keyframe;': (_self, [fraction, value], vm) => makeKeyframe(vm, fraction, toInt(value), true, 'int'),
    'ofInt(FI)Landroid/animation/Keyframe;': (_self, [fraction, value], vm) => makeKeyframe(vm, fraction, toInt(value), true, 'int'),
    'ofFloat(F)Landroid/animation/Keyframe;': (_self, [fraction], vm) => makeKeyframe(vm, fraction, null, false, 'float'),
    'ofFloat(FF)Landroid/animation/Keyframe;': (_self, [fraction, value], vm) => makeKeyframe(vm, fraction, Number(value) || 0, true, 'float'),
    'ofObject(F)Landroid/animation/Keyframe;': (_self, [fraction], vm) => makeKeyframe(vm, fraction, null, false, 'object'),
    'ofObject(FLjava/lang/Object;)Landroid/animation/Keyframe;': (_self, [fraction, value], vm) => makeKeyframe(vm, fraction, unboxAnimationValue(value), true, 'object'),
    'ofObject(FLandroid/animation/TimeInterpolator;Ljava/lang/Object;)Landroid/animation/Keyframe;': (_self, [fraction, interpolator, value], vm) => {
      const frame = makeKeyframe(vm, fraction, unboxAnimationValue(value), true, 'object');
      frame.$peer.interpolator = interpolator ?? null;
      return frame;
    },
  },
});

const PVH_METHODS = {
  '<init>()V': (self) => { self.values = []; self.valueType = 'float'; },
  'setPropertyName(Ljava/lang/String;)V': (self, [name]) => { self.propertyName = jsString(name); },
  'getPropertyName()Ljava/lang/String;': (self) => self.propertyName ?? null,
  'setProperty(Landroid/util/Property;)V': (self, [property]) => { self.property = property ?? null; },
  'getProperty()Landroid/util/Property;': (self) => self.property ?? null,
  'setFloatValues([F)V': (self, [values]) => { self.valueType = 'float'; self.values = readAnimationFloats(values); self.keyframes = null; },
  'getFloatValues()[F': (self, _args, vm) => makeFloatArray(vm, (self.values || []).map((value) => Number(value) || 0)),
  'setIntValues([I)V': (self, [values]) => { self.valueType = 'int'; self.values = readAnimationInts(values); self.keyframes = null; },
  'getIntValues()[I': (self, _args, vm) => makeIntArray(vm, (self.values || []).map((value) => toInt(value))),
  'setObjectValues([Ljava/lang/Object;)V': (self, [values]) => { self.valueType = 'object'; self.values = readAnimationObjects(values); self.keyframes = null; },
  'getObjectValues()[Ljava/lang/Object;': (self, _args, vm) => makeObjectArray(vm, '[Ljava/lang/Object;', self.values || []),
  'setEvaluator(Landroid/animation/TypeEvaluator;)V': (self, [evaluator]) => { self.evaluator = evaluator ?? null; },
  'getEvaluator()Landroid/animation/TypeEvaluator;': (self) => self.evaluator ?? null,
  'setConverter(Landroid/animation/TypeConverter;)V': (self, [converter]) => { self.converter = converter ?? null; },
  'getConverter()Landroid/animation/TypeConverter;': (self) => self.converter ?? null,
  'getValueType()Ljava/lang/Class;': (self) => (self.valueType === 'int' || self.valueType === 'argb' ? 'int' : (self.valueType === 'object' ? 'object' : 'float')),
  'getPropertyName()Ljava/lang/String;': (self) => self.propertyName ?? null,
  'clone()Landroid/animation/PropertyValuesHolder;': (self, _args, vm) => createAnimationHolder(vm, {
    propertyName: self.propertyName,
    property: self.property,
    valueType: self.valueType,
    values: (self.values || []).slice(),
    evaluator: self.evaluator,
    converter: self.converter,
    keyframes: self.keyframes ? self.keyframes.slice() : null,
  }),
  'toString()Ljava/lang/String;': (self) => `PropertyValuesHolder: ${self.propertyName ?? ''}`,
  'setKeyframes([Landroid/animation/Keyframe;)V': (self, [frames]) => {
    const list = readKeyframeArray(frames);
    self.keyframes = list;
    self.values = list.map((frame) => frame?.$peer?.value ?? null);
    const type = list.find((frame) => frame?.$peer?.valueType)?.$peer?.valueType;
    if (type) self.valueType = type;
  },
  'getPropertyValues(Landroid/animation/PropertyValuesHolder$PropertyValues;)V': (self, [target]) => {
    if (!target) return;
    const peer = target.$peer ?? target;
    peer.propertyName = self.propertyName ?? peer.propertyName ?? null;
    peer.property = self.property ?? peer.property ?? null;
    peer.valueType = self.valueType;
    peer.values = (self.values || []).slice();
    peer.keyframes = self.keyframes ? self.keyframes.slice() : null;
  },
};

/** 把 Path 命令展开成可插值的点序列（用于 ofMulti* / ofObject(Path)）。 */
function animationPathPoints(path) {
  const peer = path?.$peer ?? path;
  const points = [];
  let x = 0;
  let y = 0;
  for (const command of peer?.commands || []) {
    switch (command.type) {
      case 'moveTo': x = command.x; y = command.y; break;
      case 'rMoveTo': x += command.dx; y += command.dy; break;
      case 'lineTo': x = command.x; y = command.y; points.push([x, y]); break;
      case 'rLineTo': x += command.dx; y += command.dy; points.push([x, y]); break;
      case 'quadTo': x = command.x2; y = command.y2; points.push([x, y]); break;
      case 'rQuadTo': x += command.dx2; y += command.dy2; points.push([x, y]); break;
      case 'cubicTo': x = command.x3; y = command.y3; points.push([x, y]); break;
      case 'rCubicTo': x += command.dx3; y += command.dy3; points.push([x, y]); break;
      default: break;
    }
  }
  return points;
}

function readKeyframeArray(array) {
  return Array.from(array?.$data || []).filter(Boolean);
}

JAVA_CORE_CLASSES['Landroid/animation/PropertyValuesHolder;'] = nativeDef('Landroid/animation/PropertyValuesHolder;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () { this.values = []; this.valueType = 'float'; }, {}),
  methods: PVH_METHODS,
  staticMethods: {
    'ofFloat(Ljava/lang/String;[F)Landroid/animation/PropertyValuesHolder;': (_self, [name, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'float', values: readAnimationFloats(values) }),
    'ofFloat(Landroid/util/Property;[F)Landroid/animation/PropertyValuesHolder;': (_self, [property, values], vm) =>
      createAnimationHolder(vm, { property, valueType: 'float', values: readAnimationFloats(values) }),
    'ofInt(Ljava/lang/String;[I)Landroid/animation/PropertyValuesHolder;': (_self, [name, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'int', values: readAnimationInts(values) }),
    'ofInt(Landroid/util/Property;[I)Landroid/animation/PropertyValuesHolder;': (_self, [property, values], vm) =>
      createAnimationHolder(vm, { property, valueType: 'int', values: readAnimationInts(values) }),
    'ofArgb(Ljava/lang/String;[I)Landroid/animation/PropertyValuesHolder;': (_self, [name, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'argb', values: readAnimationInts(values) }),
    'ofObject(Ljava/lang/String;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;': (_self, [name, evaluator, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'object', evaluator, values: readAnimationObjects(values) }),
    'ofObject(Landroid/util/Property;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;': (_self, [property, evaluator, values], vm) =>
      createAnimationHolder(vm, { property, valueType: 'object', evaluator, values: readAnimationObjects(values) }),
    'ofKeyframe(Ljava/lang/String;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;': (_self, [name, frames], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'float', keyframes: readKeyframeArray(frames) }),
    'ofKeyframe(Landroid/util/Property;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;': (_self, [property, frames], vm) =>
      createAnimationHolder(vm, { property, valueType: 'float', keyframes: readKeyframeArray(frames) }),
    'ofMultiFloat(Ljava/lang/String;[[F)Landroid/animation/PropertyValuesHolder;': (_self, [name, values], vm) => {
      const groups = (values?.$data || []).map((entry) => readAnimationFloats(entry));
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', values: groups });
    },
    'ofMultiInt(Ljava/lang/String;[[I)Landroid/animation/PropertyValuesHolder;': (_self, [name, values], vm) => {
      const groups = (values?.$data || []).map((entry) => readAnimationInts(entry));
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', values: groups });
    },
    'ofMultiInt(Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;': (_self, [name, path], vm) => {
      const groups = animationPathPoints(path).map((point) => point.map((value) => Math.round(value)));
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', values: groups, path });
    },
    'ofMultiInt(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;': (_self, [name, converter, evaluator, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', converter, evaluator, values: readAnimationObjects(values) }),
    'ofMultiInt(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;': (_self, [name, converter, evaluator, frames], vm) => {
      const list = readKeyframeArray(frames);
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiInt', converter, evaluator, keyframes: list, values: list.map((frame) => frame?.$peer?.value ?? null) });
    },
    'ofMultiFloat(Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;': (_self, [name, path], vm) => {
      const groups = animationPathPoints(path);
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', values: groups, path });
    },
    'ofMultiFloat(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;': (_self, [name, converter, evaluator, values], vm) =>
      createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', converter, evaluator, values: readAnimationObjects(values) }),
    'ofMultiFloat(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;': (_self, [name, converter, evaluator, frames], vm) => {
      const list = readKeyframeArray(frames);
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'multiFloat', converter, evaluator, keyframes: list, values: list.map((frame) => frame?.$peer?.value ?? null) });
    },
    'ofObject(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;': (_self, [name, converter, path], vm) => {
      const values = animationPathPoints(path).map((point) => point.slice());
      return createAnimationHolder(vm, { propertyName: jsString(name), valueType: 'object', converter, values, path });
    },
    'ofObject(Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;': (_self, [property, converter, path], vm) => {
      const values = animationPathPoints(path).map((point) => point.slice());
      return createAnimationHolder(vm, { property, valueType: 'object', converter, values, path });
    },
    'ofObject(Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;': (_self, [property, converter, evaluator, values], vm) =>
      createAnimationHolder(vm, { property, valueType: 'object', converter, evaluator, values: readAnimationObjects(values) }),
  },
});

/* ---- Evaluator / Property / 插值器 ---- */

JAVA_CORE_CLASSES['Landroid/animation/TypeEvaluator;'] = nativeDef('Landroid/animation/TypeEvaluator;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'evaluate(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (_self, [_fraction, _start, end]) => end ?? null,
  },
});
JAVA_CORE_CLASSES['Landroid/animation/TypeConverter;'] = nativeDef('Landroid/animation/TypeConverter;', {
  super: 'Ljava/lang/Object;',
  methods: {
    '<init>(Ljava/lang/Class;Ljava/lang/Class;)V': (self, [fromClass, toClass]) => {
      self.fromClass = fromClass ?? null;
      self.toClass = toClass ?? null;
      self.sourceType = fromClass?.$peer?.descriptor ?? fromClass?.$descriptor ?? null;
      self.targetType = toClass?.$peer?.descriptor ?? toClass?.$descriptor ?? null;
    },
    'convert(Ljava/lang/Object;)Ljava/lang/Object;': (_self, [value]) => value ?? null,
    'getSourceType()Ljava/lang/Class;': (self) => self.fromClass ?? null,
    'getTargetType()Ljava/lang/Class;': (self) => self.toClass ?? null,
  },
});
JAVA_CORE_CLASSES['Landroid/animation/ValueAnimator$AnimatorUpdateListener;'] = nativeDef('Landroid/animation/ValueAnimator$AnimatorUpdateListener;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'onAnimationUpdate(Landroid/animation/ValueAnimator;)V': (self, [animator]) => {
      self.lastUpdateAnimator = animator ?? null;
      self.updateCount = (Number(self.updateCount) | 0) + 1;
    },
  },
});
JAVA_CORE_CLASSES['Landroid/animation/Animator$AnimatorPauseListener;'] = nativeDef('Landroid/animation/Animator$AnimatorPauseListener;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'onAnimationPause(Landroid/animation/Animator;)V': (self, [animator]) => {
      self.paused = true;
      self.pausedAnimator = animator ?? null;
    },
    'onAnimationResume(Landroid/animation/Animator;)V': (self, [animator]) => {
      self.paused = false;
      self.resumedAnimator = animator ?? null;
    },
  },
});

function animationNumber(value, fallback = 0) {
  if (isJavaObject(value) && value.$peer && typeof value.$peer.value === 'number') return value.$peer.value;
  return typeof value === 'number' ? value : fallback;
}

JAVA_CORE_CLASSES['Landroid/animation/FloatEvaluator;'] = nativeDef('Landroid/animation/FloatEvaluator;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  methods: {
    '<init>()V': () => undefined,
    'evaluate(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (_self, [fraction, start, end], vm) =>
      boxAnimationValue(vm, 'float', lerpNumber(animationNumber(start), animationNumber(end), Number(fraction) || 0)),
    'evaluate(FLjava/lang/Number;Ljava/lang/Number;)Ljava/lang/Float;': (_self, [fraction, start, end], vm) =>
      boxAnimationValue(vm, 'float', lerpNumber(animationNumber(start), animationNumber(end), Number(fraction) || 0)),
  },
});

JAVA_CORE_CLASSES['Landroid/animation/IntEvaluator;'] = nativeDef('Landroid/animation/IntEvaluator;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  methods: {
    '<init>()V': () => undefined,
    'evaluate(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (_self, [fraction, start, end], vm) =>
      boxAnimationValue(vm, 'int', Math.round(lerpNumber(animationNumber(start), animationNumber(end), Number(fraction) || 0))),
    'evaluate(FLjava/lang/Integer;Ljava/lang/Integer;)Ljava/lang/Integer;': (_self, [fraction, start, end], vm) =>
      boxAnimationValue(vm, 'int', Math.round(lerpNumber(animationNumber(start), animationNumber(end), Number(fraction) || 0))),
  },
});

JAVA_CORE_CLASSES['Landroid/animation/ArgbEvaluator;'] = nativeDef('Landroid/animation/ArgbEvaluator;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  methods: {
    '<init>()V': () => undefined,
    'evaluate(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (_self, [fraction, start, end], vm) =>
      boxAnimationValue(vm, 'int', blendArgb(animationNumber(start), animationNumber(end), Number(fraction) || 0)),
  },
  staticMethods: {
    'getInstance()Landroid/animation/ArgbEvaluator;': (_self, _args, vm) => {
      if (!vm.$argbEvaluator) {
        const object = vm.allocateRawObject('Landroid/animation/ArgbEvaluator;');
        object.$peer = {};
        vm.$argbEvaluator = object;
      }
      return vm.$argbEvaluator;
    },
  },
});

JAVA_CORE_CLASSES['Landroid/util/Property;'] = nativeDef('Landroid/util/Property;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (_vm, _object, type, name) {
    this.propertyType = type ?? null;
    this.name = jsString(name);
    this.readOnly = false;
  }, { name: '' }),
  methods: {
    '<init>(Ljava/lang/Class;Ljava/lang/String;)V': (self, [type, name]) => {
      self.propertyType = type ?? null;
      self.name = jsString(name);
    },
    'get(Ljava/lang/Object;)Ljava/lang/Object;': () => null,
    'set(Ljava/lang/Object;Ljava/lang/Object;)V': (self, [target, value]) => {
      if (self.name) setAnimationTargetValue(self.vm, target, { propertyName: self.name, valueType: typeof value === 'number' ? 'float' : 'object' }, unboxAnimationValue(value));
    },
    'getName()Ljava/lang/String;': (self) => self.name ?? '',
    'getType()Ljava/lang/Class;': (self) => self.propertyType ?? null,
    'isReadOnly()Z': (self) => (self.readOnly ? 1 : 0),
    'toString()Ljava/lang/String;': (self) => `Property{${self.name ?? ''}}`,
  },
  staticMethods: {
    'of(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)Landroid/util/Property;': (_self, [type, name], vm) => {
      const object = vm.allocateRawObject('Landroid/util/Property;');
      object.$peer = { vm, propertyType: type ?? null, name: jsString(name), readOnly: false };
      return object;
    },
  },
});

function interpolatorDef(descriptor, evaluator) {
  return nativeDef(descriptor, {
    super: 'Ljava/lang/Object;',
    interfaces: ['Landroid/view/animation/Interpolator;', 'Landroid/animation/TimeInterpolator;'],
    ctor: peerClass(function () {}, {}),
    methods: {
      '<init>()V': () => undefined,
      '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': () => undefined,
      'getInterpolation(F)F': (_self, [input]) => evaluator(Number(input) || 0),
      'createNativeInterpolator()J': (self, _args, vm) => {
        if (self.nativeInterpolator === undefined) {
          vm.nativeInterpolatorCounter = (vm.nativeInterpolatorCounter | 0) + 1;
          self.nativeInterpolator = vm.nativeInterpolatorCounter;
        }
        return BigInt(self.nativeInterpolator);
      },
    },
  });
}

JAVA_CORE_CLASSES['Landroid/view/animation/LinearInterpolator;'] = interpolatorDef('Landroid/view/animation/LinearInterpolator;', (input) => input);
JAVA_CORE_CLASSES['Landroid/view/animation/AccelerateInterpolator;'] = nativeDef('Landroid/view/animation/AccelerateInterpolator;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/view/animation/Interpolator;', 'Landroid/animation/TimeInterpolator;'],
  ctor: peerClass(function () { this.factor = 1; }, { factor: 1 }),
  methods: {
    '<init>()V': (self) => { self.factor = 1; },
    '<init>(F)V': (self, [factor]) => { self.factor = Number(factor) || 0; },
    '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': (self, [context, attrs]) => {
      void context;
      self.factor = interpolatorAttributeFloat(attrs, 'factor', 1);
    },
    '<init>(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;)V': (self, [resources, theme, attrs]) => {
      void resources; void theme;
      self.factor = interpolatorAttributeFloat(attrs, 'factor', 1);
    },
    'getInterpolation(F)F': (self, [input]) => {
      const value = Math.max(0, Math.min(1, Number(input) || 0));
      const factor = Number(self.factor);
      if (!Number.isFinite(factor) || factor === 1) return value * value;
      return Math.pow(value, 2 * factor);
    },
    'createNativeInterpolator()J': (self, _args, vm) => {
      if (self.nativeInterpolator === undefined) {
        vm.nativeInterpolatorCounter = (vm.nativeInterpolatorCounter | 0) + 1;
        self.nativeInterpolator = vm.nativeInterpolatorCounter;
      }
      return BigInt(self.nativeInterpolator);
    },
  },
});

/** 从 AttributeSet 读取浮点因子（默认值兜底）。 */
function interpolatorAttributeFloat(attrs, name, fallback) {
  const node = attrs?.$attrNode ?? attrs;
  for (const attr of node?.attrs || []) {
    if (String(attr?.name || '').endsWith(`:${name}`) || attr?.name === name) {
      const value = Number(attr.value ?? attr.data);
      return Number.isFinite(value) ? value : fallback;
    }
  }
  return fallback;
}
JAVA_CORE_CLASSES['Landroid/view/animation/AccelerateDecelerateInterpolator;'] = interpolatorDef('Landroid/view/animation/AccelerateDecelerateInterpolator;', (input) => {
  const value = Math.max(0, Math.min(1, input));
  return (Math.cos((value + 1) * Math.PI) / 2) + 0.5;
});
/** 带 tension 参数的内插器（Overshoot/Anticipate 共用构造与属性读取逻辑）。 */
function tensionInterpolatorDef(descriptor, interpolate) {
  return nativeDef(descriptor, {
    super: 'Ljava/lang/Object;',
    interfaces: ['Landroid/view/animation/Interpolator;', 'Landroid/animation/TimeInterpolator;'],
    ctor: peerClass(function () { this.tension = 2; }, { tension: 2 }),
    methods: {
      '<init>()V': (self) => { self.tension = 2; },
      '<init>(F)V': (self, [tension]) => { self.tension = Number(tension) || 0; },
      '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': (self, [_context, attrs]) => {
        self.tension = interpolatorAttributeFloat(attrs, 'tension', 2);
      },
      '<init>(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;)V': (self, [_resources, _theme, attrs]) => {
        self.tension = interpolatorAttributeFloat(attrs, 'tension', 2);
      },
      'getInterpolation(F)F': (self, [input]) => {
        const value = Math.max(0, Math.min(1, Number(input) || 0));
        return interpolate(value, Number(self.tension) || 0);
      },
      'createNativeInterpolator()J': (self, _args, vm) => {
        if (self.nativeInterpolator === undefined) {
          vm.nativeInterpolatorCounter = (vm.nativeInterpolatorCounter | 0) + 1;
          self.nativeInterpolator = vm.nativeInterpolatorCounter;
        }
        return BigInt(self.nativeInterpolator);
      },
    },
  });
}

JAVA_CORE_CLASSES['Landroid/view/animation/OvershootInterpolator;'] =
  tensionInterpolatorDef('Landroid/view/animation/OvershootInterpolator;', (input, tension) => {
    const value = input - 1;
    return value * value * ((tension + 1) * value + tension) + 1;
  });
JAVA_CORE_CLASSES['Landroid/view/animation/AnticipateInterpolator;'] =
  tensionInterpolatorDef('Landroid/view/animation/AnticipateInterpolator;', (input, tension) => {
    return input * input * ((tension + 1) * input - tension);
  });
JAVA_CORE_CLASSES['Landroid/view/animation/BounceInterpolator;'] = interpolatorDef('Landroid/view/animation/BounceInterpolator;', (input) => {
  const value = Math.max(0, Math.min(1, input));
  if (value < 1 / 2.75) return 7.5625 * value * value;
  if (value < 2 / 2.75) {
    const t = value - 1.5 / 2.75;
    return 7.5625 * t * t + 0.75;
  }
  if (value < 2.5 / 2.75) {
    const t = value - 2.25 / 2.75;
    return 7.5625 * t * t + 0.9375;
  }
  const t = value - 2.625 / 2.75;
  return 7.5625 * t * t + 0.984375;
});
JAVA_CORE_CLASSES['Landroid/view/animation/CycleInterpolator;'] = nativeDef('Landroid/view/animation/CycleInterpolator;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/view/animation/Interpolator;', 'Landroid/animation/TimeInterpolator;'],
  ctor: peerClass(function (_vm, _object, cycles) { this.cycles = Number(cycles) || 1; }, { cycles: 1 }),
  methods: {
    '<init>(F)V': (self, [cycles]) => { self.cycles = Number(cycles) || 1; },
    '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': (self, [_context, attrs]) => {
      self.cycles = interpolatorAttributeFloat(attrs, 'cycles', 1);
    },
    '<init>(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;)V': (self, [_resources, _theme, attrs]) => {
      self.cycles = interpolatorAttributeFloat(attrs, 'cycles', 1);
    },
    'getInterpolation(F)F': (self, [input]) => {
      const value = Math.max(0, Math.min(1, Number(input) || 0));
      return Math.sin(2 * Math.PI * (Number(self.cycles) || 1) * value);
    },
    'createNativeInterpolator()J': (self, _args, vm) => {
      if (self.nativeInterpolator === undefined) {
        vm.nativeInterpolatorCounter = (vm.nativeInterpolatorCounter | 0) + 1;
        self.nativeInterpolator = vm.nativeInterpolatorCounter;
      }
      return BigInt(self.nativeInterpolator);
    },
  },
});

/** 三次贝塞尔内插器：按 x(t) 求参数再取 y(t)，与 AOSP PathInterpolator 一致。 */
function cubicBezierInterpolation(x1, y1, x2, y2, input) {
  const value = Math.max(0, Math.min(1, input));
  const sample = (t, p1, p2) => {
    const inv = 1 - t;
    return 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t;
  };
  let low = 0;
  let high = 1;
  let t = value;
  for (let i = 0; i < 24; i += 1) {
    const x = sample(t, x1, x2);
    if (Math.abs(x - value) < 1e-6) break;
    if (x < value) low = t;
    else high = t;
    t = (low + high) / 2;
  }
  return sample(t, y1, y2);
}

JAVA_CORE_CLASSES['Landroid/view/animation/PathInterpolator;'] = nativeDef('Landroid/view/animation/PathInterpolator;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/view/animation/Interpolator;', 'Landroid/animation/TimeInterpolator;'],
  ctor: peerClass(function () { this.x1 = 0; this.y1 = 0; this.x2 = 1; this.y2 = 1; }, {}),
  methods: {
    '<init>(FF)V': (self, [x1, y1]) => { self.x1 = Number(x1) || 0; self.y1 = Number(y1) || 0; self.x2 = 1; self.y2 = 1; },
    '<init>(FFFF)V': (self, [x1, y1, x2, y2]) => {
      self.x1 = Number(x1) || 0;
      self.y1 = Number(y1) || 0;
      self.x2 = Number(x2) || 0;
      self.y2 = Number(y2) || 0;
    },
    '<init>(Landroid/graphics/Path;)V': (self) => { self.x1 = 0; self.y1 = 0; self.x2 = 1; self.y2 = 1; },
    '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': (self, [_context, attrs]) => {
      self.x1 = interpolatorAttributeFloat(attrs, 'controlX1', 0);
      self.y1 = interpolatorAttributeFloat(attrs, 'controlY1', 0);
      self.x2 = interpolatorAttributeFloat(attrs, 'controlX2', 1);
      self.y2 = interpolatorAttributeFloat(attrs, 'controlY2', 1);
    },
    'getInterpolation(F)F': (self, [input]) =>
      cubicBezierInterpolation(
        Number(self.x1) || 0, Number(self.y1) || 0,
        Number(self.x2) || 0, Number(self.y2) || 0,
        Number(input) || 0,
      ),
  },
});

/* ==========================================================================
 * 文件 IO 补全：RandomAccessFile 原始类型读写、File 元数据/过滤/临时文件、
 * PrintWriter 文件构造与格式化、Matcher 区域/替换语义。
 * 所有实现都落到 VIRTUAL_FS 的真实字节与真实光标，不写空壳返回。
 * ========================================================================== */

const randomAccessFiles = JAVA_CORE_CLASSES['Ljava/io/RandomAccessFile;'];

function randomAccessView(peer) {
  return new DataView(peer.data.buffer, peer.data.byteOffset, peer.data.byteLength);
}

function randomAccessEnsure(peer, extra) {
  const needed = peer.cursor + extra;
  if (needed <= peer.data.length) return;
  const next = new Uint8Array(needed);
  next.set(peer.data);
  peer.data = next;
}

function randomAccessRequire(vm, peer, count) {
  if (peer.cursor + count <= peer.data.length) return true;
  vm.throwException('Ljava/io/EOFException;', `RandomAccessFile: need ${count} bytes at ${peer.cursor}`);
  return false;
}

function randomAccessRead(size, read) {
  return (self, _args, vm) => {
    if (!randomAccessRequire(vm, self, size)) return 0;
    const value = read(randomAccessView(self), self.cursor);
    self.cursor += size;
    return value;
  };
}

function randomAccessWrite(size, write) {
  return (self, [value]) => {
    randomAccessEnsure(self, size);
    write(randomAccessView(self), self.cursor, value);
    self.cursor += size;
    return undefined;
  };
}

/** 按 Java modified UTF-8 解码：NUL 编成 C0 80，补充平面字符拆成两个三字节序列。 */
function decodeModifiedUtf8(bytes) {
  let text = '';
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index++];
    if (first < 0x80) {
      text += String.fromCharCode(first);
    } else if ((first & 0xe0) === 0xc0 && index < bytes.length) {
      const second = bytes[index++];
      text += String.fromCharCode(((first & 0x1f) << 6) | (second & 0x3f));
    } else if ((first & 0xf0) === 0xe0 && index + 1 < bytes.length) {
      const second = bytes[index++];
      const third = bytes[index++];
      text += String.fromCharCode(((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f));
    } else {
      text += '\ufffd';
    }
  }
  return text;
}

/** 按 Java modified UTF-8 编码字符串。 */
function encodeModifiedUtf8(text) {
  const bytes = [];
  const input = String(text ?? '');
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x01 && code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

for (const [key, fn] of Object.entries({
  'skipBytes(I)I': (self, [count]) => {
    const step = Math.max(0, count | 0);
    const actual = Math.min(step, Math.max(0, self.data.length - self.cursor));
    self.cursor += actual;
    return actual;
  },
  'readBoolean()Z': randomAccessRead(1, (view, at) => (view.getUint8(at) !== 0 ? 1 : 0)),
  'readByte()B': randomAccessRead(1, (view, at) => view.getInt8(at)),
  'readUnsignedByte()I': randomAccessRead(1, (view, at) => view.getUint8(at)),
  'readShort()S': randomAccessRead(2, (view, at) => view.getInt16(at)),
  'readUnsignedShort()I': randomAccessRead(2, (view, at) => view.getUint16(at)),
  'readChar()C': randomAccessRead(2, (view, at) => view.getUint16(at)),
  'readInt()I': randomAccessRead(4, (view, at) => view.getInt32(at)),
  'readLong()J': randomAccessRead(8, (view, at) => view.getBigInt64(at)),
  'readFloat()F': randomAccessRead(4, (view, at) => view.getFloat32(at)),
  'readDouble()D': randomAccessRead(8, (view, at) => view.getFloat64(at)),
  'readUTF()Ljava/lang/String;': (self, _args, vm) => {
    if (!randomAccessRequire(vm, self, 2)) return null;
    const view = randomAccessView(self);
    const length = view.getUint16(self.cursor);
    self.cursor += 2;
    if (!randomAccessRequire(vm, self, length)) return null;
    const text = decodeModifiedUtf8(self.data.subarray(self.cursor, self.cursor + length));
    self.cursor += length;
    return text;
  },
  'writeBoolean(Z)V': randomAccessWrite(1, (view, at, value) => view.setUint8(at, value ? 1 : 0)),
  'writeByte(I)V': randomAccessWrite(1, (view, at, value) => view.setUint8(at, toInt(value) & 0xff)),
  'writeShort(I)V': randomAccessWrite(2, (view, at, value) => view.setInt16(at, toInt(value))),
  'writeChar(I)V': randomAccessWrite(2, (view, at, value) => view.setUint16(at, toInt(value) & 0xffff)),
  'writeInt(I)V': randomAccessWrite(4, (view, at, value) => view.setInt32(at, toInt(value))),
  'writeLong(J)V': randomAccessWrite(8, (view, at, value) => view.setBigInt64(at, BigInt(value ?? 0))),
  'writeFloat(F)V': randomAccessWrite(4, (view, at, value) => view.setFloat32(at, Number(value) || 0)),
  'writeDouble(D)V': randomAccessWrite(8, (view, at, value) => view.setFloat64(at, Number(value) || 0)),
  'writeBytes(Ljava/lang/String;)V': (self, [text]) => {
    const value = jsString(text) ?? '';
    randomAccessEnsure(self, value.length);
    for (let i = 0; i < value.length; i++) self.data[self.cursor++] = value.charCodeAt(i) & 0xff;
  },
  'writeChars(Ljava/lang/String;)V': (self, [text]) => {
    const value = jsString(text) ?? '';
    randomAccessEnsure(self, value.length * 2);
    const view = randomAccessView(self);
    for (let i = 0; i < value.length; i++) {
      view.setUint16(self.cursor, value.charCodeAt(i));
      self.cursor += 2;
    }
  },
  'writeUTF(Ljava/lang/String;)V': (self, [text], vm) => {
    const encoded = encodeModifiedUtf8(jsString(text) ?? '');
    if (encoded.length > 0xffff) {
      vm.throwException('Ljava/io/UTFDataFormatException;', 'encoded string too long');
      return;
    }
    randomAccessEnsure(self, encoded.length + 2);
    const view = randomAccessView(self);
    view.setUint16(self.cursor, encoded.length);
    self.cursor += 2;
    self.data.set(encoded, self.cursor);
    self.cursor += encoded.length;
  },
  'finalize()V': (self) => {
    randomFiles.set(VIRTUAL_FS.normalize(self.path), self.data);
    VIRTUAL_FS.write(self.path, self.data);
  },
})) {
  randomAccessFiles.methods.set(key, fn);
}

/* ---- File 元数据与目录过滤 ---- */

const FILE_PERMISSIONS = new Map();
const DELETE_ON_EXIT = new Set();

function filePermission(path) {
  const normalized = VIRTUAL_FS.normalize(path);
  if (!FILE_PERMISSIONS.has(normalized)) {
    FILE_PERMISSIONS.set(normalized, { readable: true, writable: true, executable: false });
  }
  return FILE_PERMISSIONS.get(normalized);
}

function installDeleteOnExitHook() {
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window.__apkjsDeleteOnExitHooked) {
      window.__apkjsDeleteOnExitHooked = true;
      window.addEventListener('beforeunload', () => {
        for (const path of DELETE_ON_EXIT) {
          VIRTUAL_FS.files.delete(VIRTUAL_FS.normalize(path));
          VIRTUAL_FS.dirs.delete(VIRTUAL_FS.normalize(path));
        }
      });
    }
  } catch (_) {
    // 非浏览器环境没有 beforeunload。
  }
}

function filePathOfValue(file) {
  if (!file) return '';
  if (typeof file === 'string') return file;
  return file.path ?? file.$peer?.path ?? file.$fields?.get?.('Ljava/io/File;->path:Ljava/lang/String;') ?? '';
}

function renameVirtualPath(fromPath, toPath) {
  const from = VIRTUAL_FS.normalize(fromPath);
  const to = VIRTUAL_FS.normalize(toPath);
  if (from === to) return true;
  let moved = false;
  if (VIRTUAL_FS.files.has(from)) {
    VIRTUAL_FS.files.set(to, VIRTUAL_FS.files.get(from));
    VIRTUAL_FS.files.delete(from);
    moved = true;
  }
  for (const [path, data] of [...VIRTUAL_FS.files.entries()]) {
    if (path.startsWith(`${from}/`)) {
      VIRTUAL_FS.files.set(`${to}${path.slice(from.length)}`, data);
      VIRTUAL_FS.files.delete(path);
      moved = true;
    }
  }
  if (VIRTUAL_FS.dirs.has(from)) {
    VIRTUAL_FS.dirs.delete(from);
    VIRTUAL_FS.dirs.add(to);
    for (const dir of [...VIRTUAL_FS.dirs]) {
      if (dir.startsWith(`${from}/`)) {
        VIRTUAL_FS.dirs.delete(dir);
        VIRTUAL_FS.dirs.add(`${to}${dir.slice(from.length)}`);
      }
    }
    moved = true;
  }
  return moved;
}

function createTempFilePath(directory, prefix, suffix) {
  const dir = VIRTUAL_FS.normalize(directory || '/data/local/tmp');
  VIRTUAL_FS.mkdirs(dir);
  const head = String(prefix ?? 'tmp');
  const tail = String(suffix ?? '.tmp');
  for (let attempt = 0; attempt < 32; attempt++) {
    const token = Math.random().toString(36).slice(2, 10);
    const path = joinPaths(dir, `${head}${token}${tail}`);
    if (!VIRTUAL_FS.exists(path)) {
      VIRTUAL_FS.write(path, []);
      return path;
    }
  }
  const fallback = joinPaths(dir, `${head}${Date.now().toString(36)}${tail}`);
  VIRTUAL_FS.write(fallback, []);
  return fallback;
}

const fileDefinition = JAVA_CORE_CLASSES['Ljava/io/File;'];
for (const [key, fn] of Object.entries({
  '<init>(Ljava/net/URI;)V': (self, [uri]) => {
    const raw = uri?.$peer?.parts?.path ?? uri?.parts?.path ?? uri?.$peer?.text ?? '';
    let path = String(raw ?? '');
    try { path = decodeURIComponent(path); } catch (_) { /* 保留原样 */ }
    self.path = path;
  },
  'isAbsolute()Z': (self) => (String(self.path ?? '').startsWith('/') ? 1 : 0),
  'getAbsoluteFile()Ljava/io/File;': (self, _args, vm) => wrapFilePath(vm, VIRTUAL_FS.normalize(self.path)),
  'getCanonicalFile()Ljava/io/File;': (self, _args, vm) => wrapFilePath(vm, VIRTUAL_FS.normalize(self.path)),
  'toURL()Ljava/net/URL;': (self, _args, vm) => {
    const text = `file://${VIRTUAL_FS.normalize(self.path)}`;
    const object = vm.allocateRawObject('Ljava/net/URL;');
    object.$peer = { vm, text, parts: parseUrlParts(text) };
    return object;
  },
  'toURI()Ljava/net/URI;': (self, _args, vm) => {
    const text = `file:${VIRTUAL_FS.normalize(self.path)}`;
    const object = vm.allocateRawObject('Ljava/net/URI;');
    object.$peer = { vm, text, parts: parseUrlParts(text), $object: object };
    return object;
  },
  'isHidden()Z': (self) => (String(self.path ?? '').split('/').pop()?.startsWith('.') ? 1 : 0),
  'deleteOnExit()V': (self) => {
    DELETE_ON_EXIT.add(VIRTUAL_FS.normalize(self.path));
    installDeleteOnExitHook();
  },
  'list(Ljava/io/FilenameFilter;)[Ljava/lang/String;': (self, [filter], vm) => {
    const names = VIRTUAL_FS.list(self.path).filter((name) => {
      if (!filter) return true;
      try {
        return !!vm.invokeInterface(filter, 'accept', '(Ljava/io/File;Ljava/lang/String;)Z', [wrapFilePath(vm, self.path), name]);
      } catch (_) {
        return true;
      }
    });
    const array = vm.newArray('[Ljava/lang/String;', names.length, null);
    names.forEach((name, index) => { array.$data[index] = name; });
    return array;
  },
  'listFiles(Ljava/io/FilenameFilter;)[Ljava/io/File;': (self, [filter], vm) => {
    const names = VIRTUAL_FS.list(self.path).filter((name) => {
      if (!filter) return true;
      try {
        return !!vm.invokeInterface(filter, 'accept', '(Ljava/io/File;Ljava/lang/String;)Z', [wrapFilePath(vm, self.path), name]);
      } catch (_) {
        return true;
      }
    });
    const array = vm.newArray('[Ljava/io/File;', names.length, null);
    names.forEach((name, index) => { array.$data[index] = wrapFilePath(vm, joinPaths(self.path, name)); });
    return array;
  },
  'listFiles(Ljava/io/FileFilter;)[Ljava/io/File;': (self, [filter], vm) => {
    const children = VIRTUAL_FS.list(self.path).map((name) => wrapFilePath(vm, joinPaths(self.path, name)));
    const accepted = children.filter((child) => {
      if (!filter) return true;
      try {
        return !!vm.invokeInterface(filter, 'accept', '(Ljava/io/File;)Z', [child]);
      } catch (_) {
        return true;
      }
    });
    const array = vm.newArray('[Ljava/io/File;', accepted.length, null);
    accepted.forEach((child, index) => { array.$data[index] = child; });
    return array;
  },
  'renameTo(Ljava/io/File;)Z': (self, [destination]) => {
    const target = filePathOfValue(destination);
    if (!target) return 0;
    return renameVirtualPath(self.path, target) ? 1 : 0;
  },
  'setReadOnly()Z': (self) => {
    filePermission(self.path).writable = false;
    return 1;
  },
  'setWritable(Z)Z': (self, [writable]) => {
    filePermission(self.path).writable = !!writable;
    return 1;
  },
  'setWritable(ZZ)Z': (self, [writable]) => {
    filePermission(self.path).writable = !!writable;
    return 1;
  },
  'setReadable(Z)Z': (self, [readable]) => {
    filePermission(self.path).readable = !!readable;
    return 1;
  },
  'setReadable(ZZ)Z': (self, [readable]) => {
    filePermission(self.path).readable = !!readable;
    return 1;
  },
  'setExecutable(Z)Z': (self, [executable]) => {
    filePermission(self.path).executable = !!executable;
    return 1;
  },
  'setExecutable(ZZ)Z': (self, [executable]) => {
    filePermission(self.path).executable = !!executable;
    return 1;
  },
  'canRead()Z': (self) => (filePermission(self.path).readable ? 1 : 0),
  'canWrite()Z': (self) => (filePermission(self.path).writable ? 1 : 0),
  'canExecute()Z': (self) => (filePermission(self.path).executable ? 1 : 0),
})) {
  fileDefinition.methods.set(key, fn);
}

fileDefinition.staticMethods.set('listRoots()[Ljava/io/File;', (_self, _args, vm) => {
  const array = vm.newArray('[Ljava/io/File;', 1, null);
  array.$data[0] = wrapFilePath(vm, '/');
  return array;
});
fileDefinition.staticMethods.set('createTempFile(Ljava/lang/String;Ljava/lang/String;)Ljava/io/File;', (_self, [prefix, suffix], vm) =>
  wrapFilePath(vm, createTempFilePath('/data/local/tmp', jsString(prefix), jsString(suffix))));
fileDefinition.staticMethods.set('createTempFile(Ljava/lang/String;Ljava/lang/String;Ljava/io/File;)Ljava/io/File;', (_self, [prefix, suffix, directory], vm) =>
  wrapFilePath(vm, createTempFilePath(filePathOfValue(directory) || '/data/local/tmp', jsString(prefix), jsString(suffix))));

/* ---- PrintWriter：文件构造与格式化 ---- */

const printWriterDefinition = JAVA_CORE_CLASSES['Ljava/io/PrintWriter;'];
for (const [key, fn] of Object.entries({
  '<init>(Ljava/lang/String;)V': (self, [path]) => {
    self.writer = null;
    self.path = jsString(path);
    self.autoFlush = false;
  },
  '<init>(Ljava/lang/String;Ljava/lang/String;)V': (self, [path]) => {
    self.writer = null;
    self.path = jsString(path);
    self.autoFlush = false;
  },
  '<init>(Ljava/io/File;)V': (self, [file]) => {
    self.writer = null;
    self.path = filePathOfValue(file);
    self.autoFlush = false;
  },
  '<init>(Ljava/io/File;Ljava/lang/String;)V': (self, [file]) => {
    self.writer = null;
    self.path = filePathOfValue(file);
    self.autoFlush = false;
  },
  'setError()V': (self) => { self.hasError = true; },
  'clearError()V': (self) => { self.hasError = false; },
  'checkError()Z': (self) => (self.hasError ? 1 : 0),
  'print(F)V': (self, [value]) => writeThrough(self, String(Number(value) || 0)),
  'print(D)V': (self, [value]) => writeThrough(self, String(Number(value) || 0)),
  'print([C)V': (self, [chars]) => {
    const codes = chars?.$data ?? chars ?? [];
    writeThrough(self, Array.from(codes).map((code) => String.fromCharCode(toInt(code))).join(''));
  },
  'println(F)V': (self, [value]) => writeThrough(self, `${String(Number(value) || 0)}\n`),
  'println(D)V': (self, [value]) => writeThrough(self, `${String(Number(value) || 0)}\n`),
  'println([C)V': (self, [chars]) => {
    const codes = chars?.$data ?? chars ?? [];
    writeThrough(self, `${Array.from(codes).map((code) => String.fromCharCode(toInt(code))).join('')}\n`);
  },
  'printf(Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintWriter;': (self, [format, args], vm) => {
    writeThrough(self, formatJavaString(format, args, vm));
    return self.$object ?? self;
  },
  'printf(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintWriter;': (self, [_locale, format, args], vm) => {
    writeThrough(self, formatJavaString(format, args, vm));
    return self.$object ?? self;
  },
  'format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintWriter;': (self, [format, args], vm) => {
    writeThrough(self, formatJavaString(format, args, vm));
    return self.$object ?? self;
  },
  'format(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/io/PrintWriter;': (self, [_locale, format, args], vm) => {
    writeThrough(self, formatJavaString(format, args, vm));
    return self.$object ?? self;
  },
  'append(Ljava/lang/CharSequence;)Ljava/io/PrintWriter;': (self, [text]) => {
    writeThrough(self, jsString(text));
    return self.$object ?? self;
  },
  'append(Ljava/lang/CharSequence;II)Ljava/io/PrintWriter;': (self, [text, start, end]) => {
    const value = jsString(text);
    writeThrough(self, value.slice(start | 0, end | 0));
    return self.$object ?? self;
  },
  'append(C)Ljava/io/PrintWriter;': (self, [code]) => {
    writeThrough(self, String.fromCharCode(code | 0));
    return self.$object ?? self;
  },
})) {
  printWriterDefinition.methods.set(key, fn);
}

/* ---- Matcher：区域、命名分组、替换与命中状态 ---- */

const matcherDefinition = JAVA_CORE_CLASSES['Ljava/util/regex/Matcher;'];

function matcherRegion(peer) {
  const length = String(peer.input ?? '').length;
  const start = Math.max(0, Math.min(length, Number(peer.regionStart ?? 0) | 0));
  const end = Math.max(start, Math.min(length, Number(peer.regionEnd ?? length) | 0));
  return { start, end };
}

function matcherFindAt(vm, peer, from) {
  const { start, end } = matcherRegion(peer);
  const input = String(peer.input ?? '');
  const window = input.slice(start, end);
  let re;
  try {
    re = new RegExp(peer.regex || '', 'gd');
  } catch (_) {
    re = new RegExp(peer.regex || '', 'g');
  }
  re.lastIndex = Math.max(0, from - start);
  const match = re.exec(window);
  peer.hitEnd = !match ? 1 : 0;
  if (!match) {
    peer.last = null;
    peer.cursor = end;
    return false;
  }
  if (match.index + start === end - (match[0]?.length ?? 0) - 0 && end > start) peer.hitEnd = 1;
  const groups = match.groups || null;
  peer.last = Object.assign([...match], { index: match.index + start, groups, input });
  peer.groups = groups;
  peer.matchIndices = shiftMatchIndices(match.indices, start);
  peer.cursor = start + match.index + (match[0].length || 1);
  peer.requireEnd = peer.cursor >= end ? 1 : 0;
  return true;
}

/** 把带 d 标志的 RegExp 捕获区间整体平移 region 偏移。 */
function shiftMatchIndices(indices, offset) {
  if (!indices) return null;
  const shift = (span) => (span ? [span[0] + offset, span[1] + offset] : undefined);
  const shifted = indices.map(shift);
  if (indices.groups) {
    shifted.groups = {};
    for (const [name, span] of Object.entries(indices.groups)) shifted.groups[name] = shift(span);
  }
  return shifted;
}

for (const [key, fn] of Object.entries({
  'pattern()Ljava/util/regex/Pattern;': (self, _args, vm) => makeRegexPattern(vm, self.regex || '', self.flags | 0),
  'toMatchResult()Ljava/util/regex/MatchResult;': (self, _args, vm) => {
    const object = vm.allocateRawObject('Ljava/util/regex/MatchResult;');
    object.$peer = { last: self.last, input: self.input ?? '' };
    return object;
  },
  'usePattern(Ljava/util/regex/Pattern;)Ljava/util/regex/Matcher;': (self, [pattern]) => {
    self.regex = pattern?.$peer?.regex ?? pattern?.regex ?? '';
    self.flags = pattern?.$peer?.flags ?? 0;
    self.last = null;
    self.cursor = matcherRegion(self).start;
    return self.$object ?? self;
  },
  'find()Z': (self, _args, vm) => matcherFindAt(vm, self, self.cursor | 0),
  'find(I)Z': (self, [start], vm) => {
    self.cursor = matcherRegion(self).start + Math.max(0, start | 0);
    self.last = null;
    return matcherFindAt(vm, self, self.cursor);
  },
  'lookingAt()Z': (self) => {
    const { start, end } = matcherRegion(self);
    const window = String(self.input ?? '').slice(start, end);
    let pattern;
    try {
      pattern = new RegExp(`^(?:${self.regex})`, 'd');
    } catch (_) {
      pattern = new RegExp(`^(?:${self.regex})`);
    }
    const match = pattern.exec(window);
    if (!match) { self.last = null; self.hitEnd = 0; self.matchIndices = null; return 0; }
    self.last = Object.assign([...match], { index: start, groups: match.groups || null, input: self.input });
    self.groups = match.groups || null;
    self.matchIndices = shiftMatchIndices(match.indices, start);
    self.requireEnd = start + (match[0]?.length ?? 0) >= end ? 1 : 0;
    return 1;
  },
  'start(I)I': (self, [index]) => {
    const span = self.matchIndices?.[index | 0];
    return span ? span[0] : -1;
  },
  'start(Ljava/lang/String;)I': (self, [name]) => {
    const span = self.matchIndices?.groups?.[jsString(name)];
    return span ? span[0] : -1;
  },
  'end(I)I': (self, [index]) => {
    const span = self.matchIndices?.[index | 0];
    return span ? span[1] : -1;
  },
  'end(Ljava/lang/String;)I': (self, [name]) => {
    const span = self.matchIndices?.groups?.[jsString(name)];
    return span ? span[1] : -1;
  },
  'group(Ljava/lang/String;)Ljava/lang/String;': (self, [name]) => {
    if (!self.last) return null;
    const value = self.last.groups?.[jsString(name)];
    return value === undefined ? null : value;
  },
  'appendReplacement(Ljava/lang/StringBuffer;Ljava/lang/String;)Ljava/util/regex/Matcher;': (self, [buffer, replacement], vm) => {
    if (!self.last) return self.$object ?? self;
    const input = String(self.input ?? '');
    const matchStart = self.last.index ?? 0;
    const matchEnd = matchStart + (self.last[0]?.length ?? 0);
    const before = input.slice(self.lastAppend ?? 0, matchStart);
    const template = jsString(replacement) ?? '';
    const expanded = template.replace(/\$(\d+|\{[^}]+\})/g, (match, token) => {
      if (token.startsWith('{')) {
        const value = self.last.groups?.[token.slice(1, -1)];
        return value === undefined ? match : value;
      }
      const value = self.last[Number(token)];
      return value === undefined ? match : value;
    });
    vm.invokeByName('append', '(Ljava/lang/String;)Ljava/lang/StringBuffer;', buffer, [before + expanded]);
    self.lastAppend = matchEnd;
    return self.$object ?? self;
  },
  'appendTail(Ljava/lang/StringBuffer;)Ljava/lang/StringBuffer;': (self, [buffer], vm) => {
    const input = String(self.input ?? '');
    vm.invokeByName('append', '(Ljava/lang/String;)Ljava/lang/StringBuffer;', buffer, [input.slice(self.lastAppend ?? 0)]);
    self.lastAppend = input.length;
    return buffer;
  },
  'region(II)Ljava/util/regex/Matcher;': (self, [start, end]) => {
    const length = String(self.input ?? '').length;
    self.regionStart = Math.max(0, Math.min(length, start | 0));
    self.regionEnd = Math.max(self.regionStart, Math.min(length, end | 0));
    self.cursor = self.regionStart;
    self.last = null;
    return self.$object ?? self;
  },
  'regionStart()I': (self) => matcherRegion(self).start,
  'regionEnd()I': (self) => matcherRegion(self).end,
  'hasTransparentBounds()Z': (self) => (self.transparentBounds ? 1 : 0),
  'useTransparentBounds(Z)Ljava/util/regex/Matcher;': (self, [enabled]) => {
    self.transparentBounds = !!enabled;
    return self.$object ?? self;
  },
  'hasAnchoringBounds()Z': (self) => (self.anchoringBounds === false ? 0 : 1),
  'useAnchoringBounds(Z)Ljava/util/regex/Matcher;': (self, [enabled]) => {
    self.anchoringBounds = !!enabled;
    return self.$object ?? self;
  },
  'hitEnd()Z': (self) => (self.hitEnd ? 1 : 0),
  'requireEnd()Z': (self) => (self.requireEnd ? 1 : 0),
})) {
  matcherDefinition.methods.set(key, fn);
}

matcherDefinition.staticMethods.set('quoteReplacement(Ljava/lang/String;)Ljava/lang/String;', (_self, [text]) =>
  String(jsString(text) ?? '').replace(/[\\$]/g, '\\$&'));

JAVA_CORE_CLASSES['Ljava/util/regex/MatchResult;'] = nativeDef('Ljava/util/regex/MatchResult;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'groupCount()I': (self) => (self.last ? Math.max(0, self.last.length - 1) : 0),
    'group()Ljava/lang/String;': (self) => self.last?.[0] ?? null,
    'group(I)Ljava/lang/String;': (self, [index]) => self.last?.[index | 0] ?? null,
    'start()I': (self) => self.last?.index ?? -1,
    'start(I)I': (self) => (self.last ? self.last.index : -1),
    'end()I': (self) => (self.last ? self.last.index + (self.last[0]?.length ?? 0) : -1),
    'end(I)I': (self) => (self.last ? self.last.index + (self.last[0]?.length ?? 0) : -1),
  },
});

/* matches/reset 需要与带索引的 find 语义保持一致。 */
matcherDefinition.methods.set('matches()Z', (self) => {
  let pattern;
  try {
    pattern = new RegExp(`^(?:${self.regex})$`, 'd');
  } catch (_) {
    pattern = new RegExp(`^(?:${self.regex})$`);
  }
  const match = pattern.exec(String(self.input ?? ''));
  if (!match) {
    self.last = null;
    self.matchIndices = null;
    self.hitEnd = 0;
    return 0;
  }
  self.last = Object.assign([...match], { index: 0, groups: match.groups || null, input: self.input });
  self.groups = match.groups || null;
  self.matchIndices = shiftMatchIndices(match.indices, 0);
  return 1;
});
matcherDefinition.methods.set('reset()Ljava/util/regex/Matcher;', (self) => {
  self.cursor = matcherRegion(self).start;
  self.last = null;
  self.matchIndices = null;
  self.lastAppend = 0;
  return self.$object ?? self;
});
matcherDefinition.methods.set('reset(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;', (self, [input]) => {
  self.input = jsString(input);
  self.regionStart = 0;
  self.regionEnd = String(self.input ?? '').length;
  self.cursor = 0;
  self.last = null;
  self.matchIndices = null;
  self.lastAppend = 0;
  return self.$object ?? self;
});

const matchResultDefinition = JAVA_CORE_CLASSES['Ljava/util/regex/MatchResult;'];
matchResultDefinition.methods.set('start(I)I', (self, [index]) => {
  const span = self.matchIndices?.[index | 0];
  if (span) return span[0];
  const value = self.last?.[index | 0];
  return value === undefined ? -1 : String(self.input ?? '').indexOf(value);
});
matchResultDefinition.methods.set('end(I)I', (self, [index]) => {
  const span = self.matchIndices?.[index | 0];
  if (span) return span[1];
  const value = self.last?.[index | 0];
  if (value === undefined) return -1;
  const start = String(self.input ?? '').indexOf(value);
  return start < 0 ? -1 : start + String(value).length;
});

/* ===== JDK 核心类语义补全（Objects/Comparator/Set/Map/Random） ===== */

function objectDeepEquals(left, right, vm) {
  if (left === right) return true;
  if (left === null || left === undefined || right === null || right === undefined) return false;
  if (isJavaArray(left) || isJavaArray(right)) {
    const a = arrayData(left);
    const b = arrayData(right);
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!objectDeepEquals(a[i], b[i], vm)) return false;
    }
    return true;
  }
  return valuesEqual(left, right, vm);
}

const objectsStatics = JAVA_CORE_CLASSES['Ljava/util/Objects;'].staticMethods;
objectsStatics.set('deepEquals(Ljava/lang/Object;Ljava/lang/Object;)Z', (_self, [left, right], vm) =>
  objectDeepEquals(left, right, vm) ? 1 : 0);
objectsStatics.set('hash([Ljava/lang/Object;)I', (_self, [values]) => {
  let result = 1;
  for (const value of values?.$data || []) {
    result = (Math.imul(result, 31) + (value === null || value === undefined ? 0 : hashCode(value))) | 0;
  }
  return result;
});
objectsStatics.set('toString(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;', (_self, [value, fallback]) =>
  value === null || value === undefined ? jsString(fallback) : jsString(value));
objectsStatics.set('compare(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I', (_self, [left, right, comparator], vm) => {
  if (left === right) return 0;
  return Number(vm.invokeInterface(comparator, 'compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', [left, right])) | 0;
});
objectsStatics.set('isNull(Ljava/lang/Object;)Z', (_self, [value]) => (value === null || value === undefined ? 1 : 0));
objectsStatics.set('nonNull(Ljava/lang/Object;)Z', (_self, [value]) => (value === null || value === undefined ? 0 : 1));
objectsStatics.set('requireNonNullElse(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', (_self, [value, fallback], vm) => {
  if (value !== null && value !== undefined) return value;
  if (fallback === null || fallback === undefined) vm.throwException('Ljava/lang/NullPointerException;', 'defaultObj');
  return fallback;
});
objectsStatics.set('requireNonNullElseGet(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;', (_self, [value, supplier], vm) => {
  if (value !== null && value !== undefined) return value;
  const supplied = vm.invokeInterface(supplier, 'get', '()Ljava/lang/Object;', []);
  if (supplied === null || supplied === undefined) vm.throwException('Ljava/lang/NullPointerException;', 'supplier.get()');
  return supplied;
});
objectsStatics.set('checkIndex(II)I', (_self, [index, length], vm) => {
  const position = toInt(index);
  const size = toInt(length);
  if (position < 0 || position >= size) {
    vm.throwException('Ljava/lang/IndexOutOfBoundsException;', `Index ${position} out of bounds for length ${size}`);
  }
  return position;
});
objectsStatics.set('checkFromToIndex(III)I', (_self, [from, to, length], vm) => {
  const start = toInt(from);
  const end = toInt(to);
  const size = toInt(length);
  if (start < 0 || start > end || end > size) {
    vm.throwException('Ljava/lang/IndexOutOfBoundsException;', `Range [${start}, ${end}) out of bounds for length ${size}`);
  }
  return start;
});
objectsStatics.set('checkFromIndexSize(III)I', (_self, [from, size, length], vm) => {
  const start = toInt(from);
  const count = toInt(size);
  const total = toInt(length);
  if (count < 0 || start < 0 || start > total - count) {
    vm.throwException('Ljava/lang/IndexOutOfBoundsException;', `Range [${start}, ${start + count}) out of bounds for length ${total}`);
  }
  return start;
});

const COMPARATOR_METHODS = JAVA_CORE_CLASSES['Ljava/util/Comparator;'].methods;
const COMPARATOR_STATIC = JAVA_CORE_CLASSES['Ljava/util/Comparator;'].staticMethods;

function compareWithSortKey(first, second, keyFunction, compare, vm) {
  if (first === second) return 0;
  if (typeof keyFunction === 'function') return Number(keyFunction(first, second)) | 0;
  const leftKey = vm.invokeInterface(keyFunction, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', [first]);
  const rightKey = vm.invokeInterface(keyFunction, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', [second]);
  return compare(leftKey, rightKey);
}

function chainedComparator(vm, primary, secondary) {
  return makeComparator(vm, (left, right) => {
    const order = primary(left, right);
    return order !== 0 ? order : secondary(left, right);
  });
}

COMPARATOR_METHODS.set('thenComparing(Ljava/util/Comparator;)Ljava/util/Comparator;', (self, [other], vm) => {
  const primary = comparatorFor(self, vm);
  const secondary = comparatorFor(other, vm);
  return chainedComparator(vm, primary, secondary);
});
COMPARATOR_METHODS.set('thenComparing(Ljava/util/function/Function;Ljava/util/Comparator;)Ljava/util/Comparator;', (self, [keyFunction, other], vm) => {
  const primary = comparatorFor(self, vm);
  const secondary = comparatorFor(other, vm);
  return chainedComparator(vm, primary, (left, right) => compareWithSortKey(left, right, keyFunction, secondary, vm));
});
COMPARATOR_METHODS.set('thenComparing(Ljava/util/function/Function;)Ljava/util/Comparator;', (self, [keyFunction], vm) => {
  const primary = comparatorFor(self, vm);
  return chainedComparator(vm, primary, (left, right) => compareWithSortKey(left, right, keyFunction, defaultArrayCompare, vm));
});
COMPARATOR_METHODS.set('thenComparingInt(Ljava/util/function/ToIntFunction;)Ljava/util/Comparator;', (self, [keyFunction], vm) => {
  const primary = comparatorFor(self, vm);
  return chainedComparator(vm, primary, (left, right) => {
    if (left === right) return 0;
    const a = toInt(vm.invokeInterface(keyFunction, 'applyAsInt', '(Ljava/lang/Object;)I', [left]));
    const b = toInt(vm.invokeInterface(keyFunction, 'applyAsInt', '(Ljava/lang/Object;)I', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  });
});
COMPARATOR_METHODS.set('thenComparingLong(Ljava/util/function/ToLongFunction;)Ljava/util/Comparator;', (self, [keyFunction], vm) => {
  const primary = comparatorFor(self, vm);
  return chainedComparator(vm, primary, (left, right) => {
    if (left === right) return 0;
    const a = toLong(vm.invokeInterface(keyFunction, 'applyAsLong', '(Ljava/lang/Object;)J', [left]));
    const b = toLong(vm.invokeInterface(keyFunction, 'applyAsLong', '(Ljava/lang/Object;)J', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  });
});
COMPARATOR_METHODS.set('thenComparingDouble(Ljava/util/function/ToDoubleFunction;)Ljava/util/Comparator;', (self, [keyFunction], vm) => {
  const primary = comparatorFor(self, vm);
  return chainedComparator(vm, primary, (left, right) => {
    if (left === right) return 0;
    const a = Number(vm.invokeInterface(keyFunction, 'applyAsDouble', '(Ljava/lang/Object;)D', [left]));
    const b = Number(vm.invokeInterface(keyFunction, 'applyAsDouble', '(Ljava/lang/Object;)D', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  });
});
COMPARATOR_STATIC.set('reverseOrder()Ljava/util/Comparator;', (_self, _args, vm) =>
  makeComparator(vm, (left, right) => defaultArrayCompare(right, left)));
COMPARATOR_STATIC.set('naturalOrder()Ljava/util/Comparator;', (_self, _args, vm) =>
  makeComparator(vm, (left, right) => defaultArrayCompare(left, right)));
COMPARATOR_STATIC.set('nullsFirst(Ljava/util/Comparator;)Ljava/util/Comparator;', (_self, [comparator], vm) => {
  const forward = comparatorFor(comparator, vm);
  return makeComparator(vm, (left, right) => {
    if (left === right) return 0;
    if (left === null || left === undefined) return -1;
    if (right === null || right === undefined) return 1;
    return forward(left, right);
  });
});
COMPARATOR_STATIC.set('nullsLast(Ljava/util/Comparator;)Ljava/util/Comparator;', (_self, [comparator], vm) => {
  const forward = comparatorFor(comparator, vm);
  return makeComparator(vm, (left, right) => {
    if (left === right) return 0;
    if (left === null || left === undefined) return 1;
    if (right === null || right === undefined) return -1;
    return forward(left, right);
  });
});
COMPARATOR_STATIC.set('comparing(Ljava/util/function/Function;Ljava/util/Comparator;)Ljava/util/Comparator;', (_self, [keyFunction, comparator], vm) => {
  const forward = comparatorFor(comparator, vm);
  return makeComparator(vm, (left, right) => compareWithSortKey(left, right, keyFunction, forward, vm));
});
COMPARATOR_STATIC.set('comparing(Ljava/util/function/Function;)Ljava/util/Comparator;', (_self, [keyFunction], vm) =>
  makeComparator(vm, (left, right) => compareWithSortKey(left, right, keyFunction, defaultArrayCompare, vm)));
COMPARATOR_STATIC.set('comparingInt(Ljava/util/function/ToIntFunction;)Ljava/util/Comparator;', (_self, [keyFunction], vm) =>
  makeComparator(vm, (left, right) => {
    if (left === right) return 0;
    const a = toInt(vm.invokeInterface(keyFunction, 'applyAsInt', '(Ljava/lang/Object;)I', [left]));
    const b = toInt(vm.invokeInterface(keyFunction, 'applyAsInt', '(Ljava/lang/Object;)I', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  }));
COMPARATOR_STATIC.set('comparingLong(Ljava/util/function/ToLongFunction;)Ljava/util/Comparator;', (_self, [keyFunction], vm) =>
  makeComparator(vm, (left, right) => {
    if (left === right) return 0;
    const a = toLong(vm.invokeInterface(keyFunction, 'applyAsLong', '(Ljava/lang/Object;)J', [left]));
    const b = toLong(vm.invokeInterface(keyFunction, 'applyAsLong', '(Ljava/lang/Object;)J', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  }));
COMPARATOR_STATIC.set('comparingDouble(Ljava/util/function/ToDoubleFunction;)Ljava/util/Comparator;', (_self, [keyFunction], vm) =>
  makeComparator(vm, (left, right) => {
    if (left === right) return 0;
    const a = Number(vm.invokeInterface(keyFunction, 'applyAsDouble', '(Ljava/lang/Object;)D', [left]));
    const b = Number(vm.invokeInterface(keyFunction, 'applyAsDouble', '(Ljava/lang/Object;)D', [right]));
    return a < b ? -1 : (a > b ? 1 : 0);
  }));

function setPeerOf(self) {
  const peer = self?.$peer ?? self;
  if (!Array.isArray(peer.setItems)) peer.setItems = [];
  return peer;
}

function immutableSetOf(values, vm) {
  const peer = { setItems: [], immutable: true };
  for (const value of values) {
    if (value === null || value === undefined) {
      vm.throwException('Ljava/lang/NullPointerException;', 'null element in Set.of');
    }
    if (findSetIndex(peer, value, vm) < 0) peer.setItems.push(value);
  }
  const object = vm.allocateRawObject('Ljava/util/Set;');
  object.$peer = peer;
  return object;
}

const SET_METHODS = JAVA_CORE_CLASSES['Ljava/util/Set;'].methods;
const SET_STATIC = JAVA_CORE_CLASSES['Ljava/util/Set;'].staticMethods;
SET_METHODS.set('add(Ljava/lang/Object;)Z', (self, [value], vm) => {
  const peer = setPeerOf(self);
  if (peer.immutable) vm.throwException('Ljava/lang/UnsupportedOperationException;', 'immutable set');
  if (findSetIndex(peer, value, vm) >= 0) return false;
  peer.setItems.push(value);
  return true;
});
SET_METHODS.set('containsAll(Ljava/util/Collection;)Z', (self, [other], vm) => {
  const peer = setPeerOf(self);
  for (const item of collectionItems(other)) {
    if (findSetIndex(peer, item, vm) < 0) return false;
  }
  return true;
});
SET_METHODS.set('retainAll(Ljava/util/Collection;)Z', (self, [other], vm) => {
  const peer = setPeerOf(self);
  if (peer.immutable) vm.throwException('Ljava/lang/UnsupportedOperationException;', 'immutable set');
  const keep = collectionItems(other);
  const before = peer.setItems.length;
  peer.setItems = peer.setItems.filter((item) => {
    const present = keep.some((candidate) => valuesEqual(item, candidate, vm));
    return present;
  });
  return peer.setItems.length !== before;
});
SET_METHODS.set('spliterator()Ljava/util/Spliterator;', (self, _args, vm) =>
  makeSpliterator(vm, setPeerOf(self).setItems));
SET_STATIC.set('of()Ljava/util/Set;', (_self, _args, vm) => immutableSetOf([], vm));
for (let count = 1; count <= 10; count += 1) {
  const params = 'Ljava/lang/Object;'.repeat(count);
  SET_STATIC.set(`of(${params})Ljava/util/Set;`, (_self, args, vm) => immutableSetOf(args, vm));
}
SET_STATIC.set('of([Ljava/lang/Object;)Ljava/util/Set;', (_self, [values], vm) =>
  immutableSetOf(values?.$data || [], vm));
SET_STATIC.set('copyOf(Ljava/util/Collection;)Ljava/util/Set;', (_self, [collection], vm) =>
  immutableSetOf(collectionItems(collection), vm));

function hashMapSlot(self, key, vm) {
  return findValueSlot(self, key, vm) ?? mapKey(key, vm);
}

function hashMapRemember(self, slot, key) {
  if (!self.rawKeys) self.rawKeys = new Map();
  self.rawKeys.set(slot, key);
}

function hashMapForget(self, slot) {
  self.map.delete(slot);
  self.rawKeys?.delete(slot);
}

const HASH_MAP_METHODS = {
  'remove(Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [key, value], vm) => {
    const slot = hashMapSlot(self, key, vm);
    if (!self.map.has(slot) || !valuesEqual(self.map.get(slot), value, vm)) return false;
    hashMapForget(self, slot);
    return true;
  },
  'replace(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value], vm) => {
    const slot = hashMapSlot(self, key, vm);
    if (!self.map.has(slot)) return null;
    const previous = self.map.get(slot);
    self.map.set(slot, value);
    hashMapRemember(self, slot, key);
    return previous ?? null;
  },
  'replace(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z': (self, [key, oldValue, newValue], vm) => {
    const slot = hashMapSlot(self, key, vm);
    if (!self.map.has(slot) || !valuesEqual(self.map.get(slot), oldValue, vm)) return false;
    self.map.set(slot, newValue);
    hashMapRemember(self, slot, key);
    return true;
  },
  'computeIfAbsent(Ljava/lang/Object;Ljava/util/function/Function;)Ljava/lang/Object;': (self, [key, fn], vm) => {
    const slot = hashMapSlot(self, key, vm);
    const current = self.map.get(slot);
    if (current !== null && current !== undefined) return current;
    const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', [key]);
    if (computed === null || computed === undefined) return null;
    self.map.set(slot, computed);
    hashMapRemember(self, slot, key);
    return computed;
  },
  'computeIfPresent(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, fn], vm) => {
    const slot = hashMapSlot(self, key, vm);
    if (!self.map.has(slot) || self.map.get(slot) === null) return null;
    const current = self.map.get(slot);
    const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, current]);
    if (computed === null || computed === undefined) {
      hashMapForget(self, slot);
      return null;
    }
    self.map.set(slot, computed);
    hashMapRemember(self, slot, key);
    return computed;
  },
  'compute(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, fn], vm) => {
    const slot = hashMapSlot(self, key, vm);
    const current = self.map.has(slot) ? self.map.get(slot) : null;
    const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, current]);
    if (computed === null || computed === undefined) {
      hashMapForget(self, slot);
      return null;
    }
    self.map.set(slot, computed);
    hashMapRemember(self, slot, key);
    return computed;
  },
  'merge(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;': (self, [key, value, fn], vm) => {
    if (value === null || value === undefined) {
      vm.throwException('Ljava/lang/NullPointerException;', 'merge value');
    }
    const slot = hashMapSlot(self, key, vm);
    const current = self.map.has(slot) ? self.map.get(slot) : null;
    if (current === null || current === undefined) {
      self.map.set(slot, value);
      hashMapRemember(self, slot, key);
      return value;
    }
    const computed = vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [current, value]);
    if (computed === null || computed === undefined) {
      hashMapForget(self, slot);
      return null;
    }
    self.map.set(slot, computed);
    hashMapRemember(self, slot, key);
    return computed;
  },
  'forEach(Ljava/util/function/BiConsumer;)V': (self, [consumer], vm) => {
    for (const [slot, value] of [...self.map]) {
      const key = self.rawKeys?.has(slot) ? self.rawKeys.get(slot) : slot;
      vm.invokeInterface(consumer, 'accept', '(Ljava/lang/Object;Ljava/lang/Object;)V', [key, value]);
    }
  },
  'replaceAll(Ljava/util/function/BiFunction;)V': (self, [fn], vm) => {
    for (const [slot, value] of [...self.map]) {
      const key = self.rawKeys?.has(slot) ? self.rawKeys.get(slot) : slot;
      self.map.set(slot, vm.invokeInterface(fn, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', [key, value]));
    }
  },
};
for (const descriptor of ['Ljava/util/HashMap;', 'Ljava/util/LinkedHashMap;', 'Ljava/util/WeakHashMap;']) {
  const definition = JAVA_CORE_CLASSES[descriptor];
  if (!definition) continue;
  for (const [key, fn] of Object.entries(HASH_MAP_METHODS)) definition.methods.set(key, fn);
}

const RANDOM_METHODS = JAVA_CORE_CLASSES['Ljava/util/Random;'].methods;
RANDOM_METHODS.set('nextBytes([B)V', (self, [buffer]) => {
  const bytes = buffer?.$data || buffer || [];
  for (let i = 0; i < bytes.length; i++) {
    self.seed = (Math.imul(self.seed, 0x5deece66d) + 0xb) | 0;
    bytes[i] = self.seed & 0xff;
  }
});

/* ===== Reader / TimeZone / Package / System 真实语义 ===== */

const READER_METHODS = JAVA_CORE_CLASSES['Ljava/io/Reader;'].methods;

function readerState(self) {
  if (typeof self.text !== 'string') self.text = readerText(self.source ?? self);
  if (typeof self.cursor !== 'number') self.cursor = 0;
  return self;
}

function charBufferSlot(buffer) {
  if (!buffer) return null;
  const peer = buffer.$peer ?? buffer;
  if (Array.isArray(peer.chars)) {
    peer.position = toInt(peer.position ?? 0);
    if (peer.limit === undefined) peer.limit = peer.chars.length;
    return { data: peer.chars, peer };
  }
  if (Array.isArray(peer.data)) {
    peer.position = toInt(peer.position ?? 0);
    if (peer.limit === undefined) peer.limit = peer.data.length;
    return { data: peer.data, peer };
  }
  if (Array.isArray(buffer.$data)) {
    return { data: buffer.$data, peer: null };
  }
  return null;
}

READER_METHODS.set('<init>(Ljava/lang/Object;)V', (self, [source]) => {
  self.text = readerText(source);
  self.cursor = 0;
  self.closed = false;
  self.markCursor = 0;
});
READER_METHODS.set('read()I', (self) => {
  readerState(self);
  if (self.closed || self.cursor >= self.text.length) return -1;
  return self.text.charCodeAt(self.cursor++);
});
READER_METHODS.set('read([C)I', (self, [buffer]) => readCharsInto(readerState(self), buffer, 0, 0));
READER_METHODS.set('read([CII)I', (self, [buffer, offset, length]) =>
  readCharsInto(readerState(self), buffer, offset, length));
READER_METHODS.set('read(Ljava/nio/CharBuffer;)I', (self, [buffer]) => {
  readerState(self);
  if (self.closed) return -1;
  const slot = charBufferSlot(buffer);
  if (!slot) return -1;
  const limit = Math.min(toInt(slot.peer?.limit ?? slot.data.length), slot.data.length);
  let position = toInt(slot.peer?.position ?? 0);
  if (position >= limit || self.cursor >= self.text.length) return position >= limit ? 0 : -1;
  let count = 0;
  while (position < limit && self.cursor < self.text.length) {
    slot.data[position++] = self.text.charCodeAt(self.cursor++);
    count += 1;
  }
  if (slot.peer) slot.peer.position = position;
  return count;
});
READER_METHODS.set('skip(J)J', (self, [count]) => {
  readerState(self);
  if (self.closed) return 0;
  const step = Math.max(0, Number(count) || 0);
  const before = self.cursor;
  self.cursor = Math.min(self.text.length, self.cursor + step);
  return self.cursor - before;
});
READER_METHODS.set('ready()Z', (self) => {
  readerState(self);
  return !self.closed && self.cursor < self.text.length;
});
READER_METHODS.set('markSupported()Z', (self) => (typeof readerState(self).text === 'string' ? 1 : 0));
READER_METHODS.set('mark(I)V', (self) => {
  readerState(self);
  self.markCursor = self.cursor;
});
READER_METHODS.set('reset()V', (self, _args, vm) => {
  readerState(self);
  if (self.markCursor === undefined || self.markCursor === null) {
    vm.throwException('Ljava/io/IOException;', 'Stream not marked');
  }
  self.cursor = self.markCursor;
});
READER_METHODS.set('close()V', (self) => {
  self.closed = true;
  const source = self.source;
  if (source && typeof source === 'object') source.closed = true;
});

const TIME_ZONE_METHODS = JAVA_CORE_CLASSES['Ljava/util/TimeZone;'].methods;
const TIME_ZONE_STATIC = JAVA_CORE_CLASSES['Ljava/util/TimeZone;'].staticMethods;

function timeZoneOffsetMs(id, epochMs) {
  const name = String(id ?? 'UTC');
  const fixed = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(name);
  if (fixed) {
    const sign = fixed[1] === '-' ? -1 : 1;
    return sign * ((parseInt(fixed[2], 10) * 60 + parseInt(fixed[3] || '0', 10)) * 60000);
  }
  if (!/^[A-Za-z]/.test(name) || typeof Intl === 'undefined' || !Intl.DateTimeFormat) {
    if (name === 'UTC' || name === 'GMT') return 0;
    return 0;
  }
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: name,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = {};
    for (const part of format.formatToParts(new Date(Number(epochMs) || 0))) parts[part.type] = part.value;
    const hour = parts.hour === '24' ? 0 : Number(parts.hour);
    const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour,
      Number(parts.minute), Number(parts.second));
    return asUtc - (Number(epochMs) || 0);
  } catch (_error) {
    return 0;
  }
}

function timeZoneRawOffset(id) {
  return timeZoneOffsetMs(id, Date.UTC(1970, 0, 1, 12, 0, 0));
}

function timeZoneObservesDaylight(id) {
  if (/^(?:GMT|UTC)(?:[+-]|$)/.test(String(id ?? '')) || String(id) === 'UTC') return false;
  const winter = timeZoneOffsetMs(id, Date.UTC(2020, 0, 15));
  const summer = timeZoneOffsetMs(id, Date.UTC(2020, 6, 15));
  return winter !== summer;
}

TIME_ZONE_METHODS.set('getOffset(J)I', (self, [time]) => {
  const id = self.id || 'UTC';
  return timeZoneOffsetMs(id, Number(time)) | 0;
});
TIME_ZONE_METHODS.set('getRawOffset()I', (self) => {
  if (typeof self.rawOffset === 'number') return self.rawOffset | 0;
  return timeZoneRawOffset(self.id || 'UTC') | 0;
});
TIME_ZONE_METHODS.set('setRawOffset(I)V', (self, [offset]) => {
  self.rawOffset = toInt(offset);
});
TIME_ZONE_METHODS.set('getOffset(IIIIII)I', (self, [era, year, month, day, dayOfWeek, milliseconds]) => {
  void era;
  void dayOfWeek;
  const local = Date.UTC(toInt(year), toInt(month), toInt(day)) + toInt(milliseconds);
  const id = self.id || 'UTC';
  const first = timeZoneOffsetMs(id, local);
  return timeZoneOffsetMs(id, local - first) | 0;
});
TIME_ZONE_METHODS.set('inDaylightTime(Ljava/util/Date;)Z', (self, [date]) => {
  const id = self.id || 'UTC';
  const value = Number(date?.$peer?.time ?? date?.time ?? 0);
  return (timeZoneOffsetMs(id, value) !== timeZoneRawOffset(id) ? 1 : 0);
});
TIME_ZONE_METHODS.set('useDaylightTime()Z', (self) => (timeZoneObservesDaylight(self.id || 'UTC') ? 1 : 0));
TIME_ZONE_METHODS.set('observesDaylightTime()Z', (self) => (timeZoneObservesDaylight(self.id || 'UTC') ? 1 : 0));
TIME_ZONE_METHODS.set('getDSTSavings()I', (self) =>
  (timeZoneObservesDaylight(self.id || 'UTC') ? 3600000 : 0));
TIME_ZONE_METHODS.set('getDisplayName(ZILjava/util/Locale;)Ljava/lang/String;', (self, [daylight, style]) => {
  const id = self.id || 'UTC';
  const wantsLong = toInt(style) === 1;
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: id,
      timeZoneName: wantsLong ? 'long' : 'short',
    });
    const part = format.formatToParts(new Date()).find((item) => item.type === 'timeZoneName');
    void daylight;
    if (part?.value) return part.value;
  } catch (_error) {
    // 非 IANA 时区（如 GMT+8）直接回退到 ID。
  }
  return id;
});
TIME_ZONE_METHODS.set('toZoneId()Ljava/time/ZoneId;', (self, _args, vm) => makeZoneId(vm, self.id || 'UTC'));
TIME_ZONE_METHODS.set('hasSameRules(Ljava/util/TimeZone;)Z', (self, [other]) => {
  if (!other) return 0;
  const offsetOf = (zone) => (typeof zone?.rawOffset === 'number' ? zone.rawOffset : timeZoneRawOffset(zone?.id || 'UTC'));
  const sameOffset = offsetOf(self) === offsetOf(other);
  const sameDst = timeZoneObservesDaylight(self.id || 'UTC') === timeZoneObservesDaylight(other.id || 'UTC');
  return sameOffset && sameDst ? 1 : 0;
});

TIME_ZONE_STATIC.set('getDefault()Ljava/util/TimeZone;', (_self, _args, vm) => {
  if (!vm.__defaultTimeZone) {
    let id = 'UTC';
    try {
      id = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch (_error) {
      id = 'UTC';
    }
    vm.__defaultTimeZone = TIME_ZONE_STATIC.get('getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;')(null, [id], vm);
  }
  return vm.__defaultTimeZone;
});
TIME_ZONE_STATIC.set('setDefault(Ljava/util/TimeZone;)V', (_self, [zone], vm) => {
  vm.__defaultTimeZone = zone ?? null;
});
TIME_ZONE_STATIC.set('getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;', (_self, [id], vm) => {
  const name = jsString(id) || 'UTC';
  const zone = vm.instantiate('Ljava/util/TimeZone;', []);
  const peer = vm.registry.getPeer(zone, 'Ljava/util/TimeZone;') || zone.$peer;
  if (peer) {
    peer.id = name;
    peer.rawOffset = timeZoneRawOffset(name);
  }
  return zone;
});
TIME_ZONE_STATIC.set('getTimeZone(Ljava/time/ZoneId;)Ljava/util/TimeZone;', (_self, [zoneId], vm) => {
  const id = zoneId?.$peer?.id ?? zoneId?.id ?? jsString(zoneId) ?? 'UTC';
  return TIME_ZONE_STATIC.get('getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;')(null, [id], vm);
});
TIME_ZONE_STATIC.set('getAvailableIDs()[Ljava/lang/String;', (_self, _args, vm) => {
  let ids = ['UTC'];
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
      ids = ['UTC', ...Intl.supportedValuesOf('timeZone')];
    }
  } catch (_error) {
    ids = ['UTC'];
  }
  const array = vm.newArray('[Ljava/lang/String;', ids.length);
  ids.forEach((value, index) => {
    array.$data[index] = value;
  });
  return array;
});
TIME_ZONE_STATIC.set('getAvailableIDs(I)[Ljava/lang/String;', (_self, [offset], vm) => {
  const target = toInt(offset);
  const all = TIME_ZONE_STATIC.get('getAvailableIDs()[Ljava/lang/String;')(null, [], vm);
  const ids = all.$data.filter((id) => timeZoneRawOffset(id) === target);
  const array = vm.newArray('[Ljava/lang/String;', ids.length);
  ids.forEach((value, index) => {
    array.$data[index] = value;
  });
  return array;
});

function makeZoneId(vm, id) {
  const zone = vm.allocateRawObject('Ljava/time/ZoneId;');
  zone.$peer = { id: String(id || 'UTC') };
  return zone;
}

JAVA_CORE_CLASSES['Ljava/time/ZoneId;'] = nativeDef('Ljava/time/ZoneId;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getId()Ljava/lang/String;': (self) => self.id || 'UTC',
    'toString()Ljava/lang/String;': (self) => self.id || 'UTC',
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (self.id || 'UTC') === (other?.$peer?.id ?? other?.id) ? 1 : 0,
    'hashCode()I': (self) => hashCode(self.id || 'UTC'),
    'normalized()Ljava/time/ZoneId;': (self) => self.$object ?? self,
    'getDisplayName(Ljava/time/format/TextStyle;Ljava/util/Locale;)Ljava/lang/String;': (self) => self.id || 'UTC',
  },
  staticMethods: {
    'systemDefault()Ljava/time/ZoneId;': (_self, _args, vm) => {
      let id = 'UTC';
      try {
        id = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch (_error) {
        id = 'UTC';
      }
      return makeZoneId(vm, id);
    },
    'of(Ljava/lang/String;)Ljava/time/ZoneId;': (_self, [id], vm) => makeZoneId(vm, jsString(id)),
    'getAvailableZoneIds()Ljava/util/Set;': (_self, _args, vm) => {
      let ids = ['UTC'];
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
          ids = ['UTC', ...Intl.supportedValuesOf('timeZone')];
        }
      } catch (_error) {
        ids = ['UTC'];
      }
      return makeSet(vm, ids);
    },
  },
});

const PACKAGE_METHODS = JAVA_CORE_CLASSES['Ljava/lang/Package;'].methods;
const PACKAGE_STATIC = JAVA_CORE_CLASSES['Ljava/lang/Package;'].staticMethods;

function packageMeta(self) {
  if (!self.$peer) self.$peer = {};
  return self.$peer;
}

PACKAGE_METHODS.set('getName()Ljava/lang/String;', (self) => self.$name ?? self.name ?? self.$peer?.name ?? '');
PACKAGE_METHODS.set('getSpecificationTitle()Ljava/lang/String;', (self) => packageMeta(self).specificationTitle ?? null);
PACKAGE_METHODS.set('getSpecificationVersion()Ljava/lang/String;', (self) => packageMeta(self).specificationVersion ?? null);
PACKAGE_METHODS.set('getSpecificationVendor()Ljava/lang/String;', (self) => packageMeta(self).specificationVendor ?? null);
PACKAGE_METHODS.set('getImplementationTitle()Ljava/lang/String;', (self) => packageMeta(self).implementationTitle ?? null);
PACKAGE_METHODS.set('getImplementationVersion()Ljava/lang/String;', (self) => packageMeta(self).implementationVersion ?? null);
PACKAGE_METHODS.set('getImplementationVendor()Ljava/lang/String;', (self) => packageMeta(self).implementationVendor ?? null);
PACKAGE_METHODS.set('isSealed()Z', (self) => (packageMeta(self).sealed ? 1 : 0));
PACKAGE_METHODS.set('isSealed(Ljava/net/URL;)Z', (self) => (packageMeta(self).sealed ? 1 : 0));
PACKAGE_METHODS.set('isCompatibleWith(Ljava/lang/String;)Z', (self, [version]) => {
  const spec = packageMeta(self).specificationVersion;
  if (!spec) return 0;
  const parse = (text) => String(text ?? '').split('.').map((part) => parseInt(part, 10) || 0);
  const required = parse(version);
  const actual = parse(spec);
  const length = Math.max(required.length, actual.length);
  for (let i = 0; i < length; i++) {
    const left = required[i] ?? 0;
    const right = actual[i] ?? 0;
    if (left < right) return 1;
    if (left > right) return 0;
  }
  return 1;
});
for (const [name, type] of [
  ['getAnnotation', 'Ljava/lang/annotation/Annotation;'],
  ['getDeclaredAnnotation', 'Ljava/lang/annotation/Annotation;'],
]) {
  PACKAGE_METHODS.set(`${name}(Ljava/lang/Class;)${type}`, () => null);
}
for (const [name, type] of [
  ['getAnnotationsByType', '[Ljava/lang/annotation/Annotation;'],
  ['getAnnotations', '[Ljava/lang/annotation/Annotation;'],
  ['getDeclaredAnnotationsByType', '[Ljava/lang/annotation/Annotation;'],
  ['getDeclaredAnnotations', '[Ljava/lang/annotation/Annotation;'],
]) {
  PACKAGE_METHODS.set(`${name}(Ljava/lang/Class;)${type}`, (_self, _args, vm) => vm.newArray(type, 0));
  PACKAGE_METHODS.set(`${name}()${type}`, (_self, _args, vm) => vm.newArray(type, 0));
}
PACKAGE_METHODS.set('isAnnotationPresent(Ljava/lang/Class;)Z', () => 0);

PACKAGE_STATIC.set('getPackage(Ljava/lang/String;)Ljava/lang/Package;', (_self, [name], vm) => {
  const key = jsString(name) || '';
  if (!vm.__packages) vm.__packages = new Map();
  if (vm.__packages.has(key)) return vm.__packages.get(key);
  const pkg = vm.allocateRawObject('Ljava/lang/Package;');
  pkg.$name = key;
  pkg.$peer = { name: key, specificationTitle: null, implementationTitle: null, sealed: false };
  vm.__packages.set(key, pkg);
  return pkg;
});
PACKAGE_STATIC.set('getPackages()[Ljava/lang/Package;', (_self, _args, vm) => {
  const packages = [...(vm.__packages?.values() ?? [])];
  const array = vm.newArray('[Ljava/lang/Package;', packages.length);
  packages.forEach((pkg, index) => {
    array.$data[index] = pkg;
  });
  return array;
});

JAVA_CORE_CLASSES['Ljava/util/Properties;'] = nativeDef('Ljava/util/Properties;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/Map;'],
  ctor: peerClass(function () {
    this.map = new Map();
    this.defaults = null;
  }, { map: new Map(), defaults: null }),
  methods: {
    '<init>()V': (self) => {
      self.map = new Map();
    },
    '<init>(Ljava/util/Properties;)V': (self, [defaults]) => {
      self.map = new Map();
      self.defaults = defaults ?? null;
    },
    'setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/Object;': (self, [key, value]) => {
      const name = jsString(key);
      const previous = self.map.get(name) ?? null;
      self.map.set(name, jsString(value));
      return previous;
    },
    'getProperty(Ljava/lang/String;)Ljava/lang/String;': (self, [key], vm) => {
      const name = jsString(key);
      if (self.map.has(name)) return self.map.get(name);
      if (self.defaults) {
        const inherited = vm.invokeByName('getProperty', '(Ljava/lang/String;)Ljava/lang/String;', self.defaults, [key]);
        if (inherited !== null && inherited !== undefined) return inherited;
      }
      return null;
    },
    'getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (self, [key, fallback], vm) => {
      const name = jsString(key);
      if (self.map.has(name)) return self.map.get(name);
      if (self.defaults) {
        const inherited = vm.invokeByName('getProperty', '(Ljava/lang/String;)Ljava/lang/String;', self.defaults, [key]);
        if (inherited !== null && inherited !== undefined) return inherited;
      }
      return fallback ?? null;
    },
    'get(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key]) => self.map.get(jsString(key)) ?? null,
    'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (self, [key, value]) => {
      const name = jsString(key);
      const previous = self.map.get(name) ?? null;
      self.map.set(name, value);
      return previous;
    },
    'remove(Ljava/lang/Object;)Ljava/lang/Object;': (self, [key]) => {
      const name = jsString(key);
      const previous = self.map.get(name) ?? null;
      self.map.delete(name);
      return previous;
    },
    'containsKey(Ljava/lang/Object;)Z': (self, [key]) => (self.map.has(jsString(key)) ? 1 : 0),
    'contains(Ljava/lang/Object;)Z': (self, [value]) => ([...self.map.values()].some((item) => valuesEqual(item, value, undefined)) ? 1 : 0),
    'size()I': (self) => self.map.size,
    'isEmpty()Z': (self) => (self.map.size === 0 ? 1 : 0),
    'clear()V': (self) => {
      self.map.clear();
    },
    'keySet()Ljava/util/Set;': (self, _args, vm) => makeSet(vm, [...self.map.keys()]),
    'stringPropertyNames()Ljava/util/Set;': (self, _args, vm) => makeSet(vm, [...self.map.keys()]),
    'entrySet()Ljava/util/Set;': (self, _args, vm) => {
      const entries = [...self.map.entries()].map(([key, value]) => {
        const entry = vm.allocateRawObject('Ljava/util/Map$Entry;');
        entry.$peer = { key, value, map: self.map };
        return entry;
      });
      return makeSet(vm, entries);
    },
    'propertyNames()Ljava/util/Enumeration;': (self, _args, vm) => makeEnumeration(vm, [...self.map.keys()]),
    'toString()Ljava/lang/String;': (self) => {
      const pairs = [...self.map.entries()].map(([key, value]) => `${key}=${jsString(value)}`);
      return `{${pairs.join(', ')}}`;
    },
    'load(Ljava/io/InputStream;)V': (self, [stream]) => {
      const bytes = stream?.$peer?.data ?? stream?.data ?? stream?.$data ?? null;
      if (!bytes) return;
      const text = utf8Decode(bytes);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
        const index = trimmed.search(/[=:]/);
        if (index < 0) self.map.set(trimmed, '');
        else self.map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
      }
    },
    'store(Ljava/io/OutputStream;Ljava/lang/String;)V': (self, [stream, comment], vm) => {
      let text = comment === null || comment === undefined ? '' : `#${jsString(comment)}\n`;
      for (const [key, value] of self.map) text += `${key}=${jsString(value)}\n`;
      const bytes = utf8Encode(text);
      const peer = stream?.$peer ?? stream;
      if (peer && 'data' in peer) peer.data = bytes;
      else if (peer && typeof peer.write === 'function') peer.write(bytes);
      else if (stream?.$object) vm.invokeByName('write', '([B)V', stream, [vm.newArray('[B', bytes.length, [...bytes])]);
    },
  },
});

const SYSTEM_STATIC = JAVA_CORE_CLASSES['Ljava/lang/System;'].staticMethods;

function systemPropertyDefaults() {
  return {
    'java.version': '17',
    'java.vendor': 'apk.js',
    'java.vm.name': 'apk.js VM',
    'os.name': 'Linux',
    'os.arch': 'aarch64',
    'os.version': '5.15',
    'file.separator': '/',
    'path.separator': ':',
    'line.separator': '\n',
    'user.dir': '/',
    'user.home': '/',
    'user.name': 'android',
    'java.io.tmpdir': '/tmp',
    'http.agent': 'apk.js',
  };
}

function systemProperties(vm) {
  if (!vm.__systemProperties) {
    vm.__systemProperties = new Map(Object.entries(systemPropertyDefaults()));
  }
  return vm.__systemProperties;
}

function systemEnvironmentMap() {
  const map = new Map();
  if (typeof navigator !== 'undefined') {
    if (navigator.language) map.set('LANG', String(navigator.language));
    if (navigator.userAgent) map.set('USER_AGENT', String(navigator.userAgent));
    try {
      map.set('TZ', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    } catch (_error) {
      map.set('TZ', 'UTC');
    }
  }
  return map;
}

SYSTEM_STATIC.set('setIn(Ljava/io/InputStream;)V', (_self, [stream], vm) => {
  vm.__systemIn = stream ?? null;
  const definition = vm.registry.resolve('Ljava/lang/System;');
  definition?.staticValues?.set('in:Ljava/io/InputStream;', stream ?? null);
});
SYSTEM_STATIC.set('setOut(Ljava/io/PrintStream;)V', (_self, [stream], vm) => {
  vm.__systemOut = stream ?? null;
  const definition = vm.registry.resolve('Ljava/lang/System;');
  definition?.staticValues?.set('out:Ljava/io/PrintStream;', stream ?? null);
});
SYSTEM_STATIC.set('setErr(Ljava/io/PrintStream;)V', (_self, [stream], vm) => {
  vm.__systemErr = stream ?? null;
  const definition = vm.registry.resolve('Ljava/lang/System;');
  definition?.staticValues?.set('err:Ljava/io/PrintStream;', stream ?? null);
});
SYSTEM_STATIC.set('console()Ljava/io/Console;', () => null);
SYSTEM_STATIC.set('inheritedChannel()Ljava/nio/channels/Channel;', () => null);
SYSTEM_STATIC.set('setSecurityManager(Ljava/lang/SecurityManager;)V', (_self, [manager], vm) => {
  vm.__securityManager = manager ?? null;
});
SYSTEM_STATIC.set('getSecurityManager()Ljava/lang/SecurityManager;', (_self, _args, vm) => vm.__securityManager ?? null);
SYSTEM_STATIC.set('getProperties()Ljava/util/Properties;', (_self, _args, vm) => {
  const properties = vm.allocateRawObject('Ljava/util/Properties;');
  properties.$peer = { map: new Map(systemProperties(vm)), defaults: null };
  return properties;
});
SYSTEM_STATIC.set('setProperties(Ljava/util/Properties;)V', (_self, [properties], vm) => {
  const source = properties?.$peer?.map ?? properties?.map;
  const target = systemProperties(vm);
  if (source) {
    target.clear();
    for (const [key, value] of source) target.set(String(key), value);
  }
});
SYSTEM_STATIC.set('getProperty(Ljava/lang/String;)Ljava/lang/String;', (_self, [key], vm) => {
  const name = jsString(key);
  const value = systemProperties(vm).get(name);
  return value === undefined ? null : String(value);
});
SYSTEM_STATIC.set('getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', (_self, [key, fallback], vm) => {
  const name = jsString(key);
  const value = systemProperties(vm).get(name);
  return value === undefined ? (fallback ?? null) : String(value);
});
SYSTEM_STATIC.set('setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', (_self, [key, value], vm) => {
  const name = jsString(key);
  const properties = systemProperties(vm);
  const previous = properties.has(name) ? properties.get(name) : null;
  properties.set(name, jsString(value));
  return previous;
});
SYSTEM_STATIC.set('clearProperty(Ljava/lang/String;)Ljava/lang/String;', (_self, [key], vm) => {
  const name = jsString(key);
  const properties = systemProperties(vm);
  const previous = properties.has(name) ? properties.get(name) : null;
  properties.delete(name);
  return previous;
});
SYSTEM_STATIC.set('getenv(Ljava/lang/String;)Ljava/lang/String;', (_self, [key], vm) => {
  if (!vm.__environ) vm.__environ = systemEnvironmentMap();
  const name = jsString(key);
  const value = vm.__environ.get(name);
  return value === undefined ? null : String(value);
});
SYSTEM_STATIC.set('getenv()Ljava/util/Map;', (_self, _args, vm) => {
  if (!vm.__environ) vm.__environ = systemEnvironmentMap();
  const map = makeMap(vm);
  for (const [key, value] of vm.__environ) map.$peer.map.set(key, value);
  return map;
});
SYSTEM_STATIC.set('runFinalization()V', () => undefined);
SYSTEM_STATIC.set('runFinalizersOnExit(Z)V', (_self, [enabled], vm) => {
  vm.__runFinalizersOnExit = !!enabled;
});
SYSTEM_STATIC.set('load(Ljava/lang/String;)V', (_self, [path], vm) => {
  vm.throwException('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: library "${jsString(path)}" not found`);
});
SYSTEM_STATIC.set('loadLibrary(Ljava/lang/String;)V', (_self, [name], vm) => {
  vm.throwException('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: library "${systemLibraryName(jsString(name))}" not found`);
});
SYSTEM_STATIC.set('mapLibraryName(Ljava/lang/String;)Ljava/lang/String;', (_self, [name]) =>
  systemLibraryName(jsString(name)));

function systemLibraryName(name) {
  const base = String(name ?? '');
  if (!base) return base;
  if (/\.so(\.\d+)*$/.test(base)) return base;
  return `lib${base}.so`;
}

JAVA_CORE_CLASSES['Ljava/lang/System;'].staticFields.set('in:Ljava/io/InputStream;', { $descriptor: 'Ljava/io/InputStream;' });

/* ===== java.net.URI 真实解析/规范化/解析相对地址 ===== */

function percentDecode(text) {
  if (text === null || text === undefined) return text;
  return String(text).replace(/(?:%[0-9A-Fa-f]{2})+/g, (sequence) => {
    try {
      return decodeURIComponent(sequence);
    } catch (_error) {
      return sequence;
    }
  });
}

function splitUriQuery(text) {
  const index = text.indexOf('?');
  if (index < 0) return { path: text, query: null };
  return { path: text.slice(0, index), query: text.slice(index + 1) };
}

function parseUriParts(value) {
  const raw = String(value ?? '');
  const parts = {
    raw,
    scheme: null,
    ssp: null,
    authority: null,
    userInfo: null,
    host: null,
    port: -1,
    path: '',
    query: null,
    fragment: null,
    opaque: false,
  };
  let rest = raw;
  const hash = rest.indexOf('#');
  if (hash >= 0) {
    parts.fragment = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (schemeMatch) {
    parts.scheme = schemeMatch[1];
    rest = rest.slice(schemeMatch[0].length);
  }
  if (parts.scheme && !rest.startsWith('//')) {
    parts.opaque = !rest.startsWith('/');
    if (parts.opaque) {
      parts.ssp = rest;
      parts.path = '';
      return parts;
    }
  }
  if (rest.startsWith('//')) {
    const end = rest.indexOf('/', 2);
    const authority = end < 0 ? rest.slice(2) : rest.slice(2, end);
    const tail = end < 0 ? '' : rest.slice(end);
    parts.authority = authority;
    const at = authority.lastIndexOf('@');
    parts.userInfo = at >= 0 ? authority.slice(0, at) : null;
    const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
    if (hostPort.startsWith('[')) {
      const close = hostPort.indexOf(']');
      parts.host = close >= 0 ? hostPort.slice(0, close + 1) : hostPort;
      const after = close >= 0 ? hostPort.slice(close + 1) : '';
      if (after.startsWith(':') && /^\d+$/.test(after.slice(1))) parts.port = parseInt(after.slice(1), 10);
    } else {
      const colon = hostPort.lastIndexOf(':');
      if (colon > 0 && /^\d*$/.test(hostPort.slice(colon + 1))) {
        parts.host = hostPort.slice(0, colon);
        if (hostPort.slice(colon + 1)) parts.port = parseInt(hostPort.slice(colon + 1), 10);
      } else {
        parts.host = hostPort;
      }
    }
    const split = splitUriQuery(tail);
    parts.path = split.path;
    parts.query = split.query;
    parts.ssp = `${authority}${tail}`;
    return parts;
  }
  const split = splitUriQuery(rest);
  parts.path = split.path;
  parts.query = split.query;
  parts.ssp = rest;
  return parts;
}

function uriPartsOf(value) {
  const self = value?.$peer ?? value;
  if (!self.$uriParts) self.$uriParts = parseUriParts(self.text ?? '');
  return self.$uriParts;
}

function normalizeUriPath(path) {
  if (!path) return path;
  const absolute = path.startsWith('/');
  const trailing = path.endsWith('/');
  const segments = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length && segments[segments.length - 1] !== '..') segments.pop();
      else if (!absolute) segments.push('..');
      continue;
    }
    segments.push(segment);
  }
  let result = `${absolute ? '/' : ''}${segments.join('/')}`;
  if (trailing && result && !result.endsWith('/')) result += '/';
  if (absolute && !result) result = '/';
  return result;
}

function uriTextFromParts(parts) {
  let text = parts.scheme ? `${parts.scheme}:` : '';
  if (parts.opaque) return `${text}${parts.ssp ?? ''}${parts.fragment === null ? '' : `#${parts.fragment}`}`;
  if (parts.authority !== null && parts.authority !== undefined) text += `//${parts.authority}`;
  text += parts.path ?? '';
  if (parts.query !== null && parts.query !== undefined) text += `?${parts.query}`;
  if (parts.fragment !== null && parts.fragment !== undefined) text += `#${parts.fragment}`;
  return text;
}

function makeUri(vm, text) {
  const object = vm.allocateRawObject('Ljava/net/URI;');
  object.$peer = { vm, text: String(text ?? ''), $object: object };
  return object;
}

function mergeUriPaths(basePath, relativePath) {
  if (!basePath) return relativePath;
  const index = basePath.lastIndexOf('/');
  return `${index < 0 ? '' : basePath.slice(0, index + 1)}${relativePath}`;
}

function resolveUriParts(base, reference) {
  const target = {
    scheme: base.scheme,
    authority: base.authority,
    userInfo: base.userInfo,
    host: base.host,
    port: base.port,
    path: '',
    query: null,
    fragment: reference.fragment,
    opaque: false,
    ssp: null,
  };
  if (reference.scheme) {
    target.scheme = reference.scheme;
    target.authority = reference.authority;
    target.path = normalizeUriPath(reference.path);
    target.query = reference.query;
  } else if (reference.authority !== null) {
    target.authority = reference.authority;
    target.path = normalizeUriPath(reference.path);
    target.query = reference.query;
  } else if (!reference.path) {
    target.path = base.path;
    target.query = reference.query === null ? base.query : reference.query;
  } else if (reference.path.startsWith('/')) {
    target.path = normalizeUriPath(reference.path);
    target.query = reference.query;
  } else {
    target.path = normalizeUriPath(mergeUriPaths(base.path, reference.path));
    target.query = reference.query;
  }
  return target;
}

function relativizeUriParts(base, target) {
  if (base.scheme !== target.scheme || base.authority !== target.authority) return null;
  if (target.opaque || base.opaque) return null;
  const baseSegments = base.path.split('/');
  baseSegments.pop();
  const targetSegments = target.path.split('/');
  while (baseSegments.length && targetSegments.length && baseSegments[0] === targetSegments[0]) {
    baseSegments.shift();
    targetSegments.shift();
  }
  const segments = [...baseSegments.map(() => '..'), ...targetSegments];
  return {
    scheme: null,
    authority: null,
    userInfo: null,
    host: null,
    port: -1,
    path: segments.join('/'),
    query: target.query,
    fragment: target.fragment,
    opaque: false,
    ssp: null,
  };
}

const URI_METHODS = JAVA_CORE_CLASSES['Ljava/net/URI;'].methods;
const URI_STATIC = JAVA_CORE_CLASSES['Ljava/net/URI;'].staticMethods;

URI_METHODS.set('<init>(Ljava/lang/String;)V', (self, [text]) => {
  self.text = jsString(text);
  self.$uriParts = null;
});
URI_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ILjava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
  (self, [scheme, userInfo, host, port, path, query, fragment]) => {
    const authority = host === null || host === undefined
      ? null
      : `${userInfo === null || userInfo === undefined ? '' : `${jsString(userInfo)}@`}${jsString(host)}${toInt(port) >= 0 ? `:${toInt(port)}` : ''}`;
    self.text = uriTextFromParts({
      scheme: scheme === null || scheme === undefined ? null : jsString(scheme),
      authority,
      path: path === null || path === undefined ? '' : jsString(path),
      query: query === null || query === undefined ? null : jsString(query),
      fragment: fragment === null || fragment === undefined ? null : jsString(fragment),
      opaque: false,
      ssp: null,
    });
    self.$uriParts = null;
  });
URI_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
  (self, [scheme, authority, path, query, fragment]) => {
    self.text = uriTextFromParts({
      scheme: scheme === null || scheme === undefined ? null : jsString(scheme),
      authority: authority === null || authority === undefined ? null : jsString(authority),
      path: path === null || path === undefined ? '' : jsString(path),
      query: query === null || query === undefined ? null : jsString(query),
      fragment: fragment === null || fragment === undefined ? null : jsString(fragment),
      opaque: false,
      ssp: null,
    });
    self.$uriParts = null;
  });
URI_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
  (self, [scheme, host, path, fragment]) => {
    self.text = uriTextFromParts({
      scheme: scheme === null || scheme === undefined ? null : jsString(scheme),
      authority: host === null || host === undefined ? null : jsString(host),
      path: path === null || path === undefined ? '' : jsString(path),
      query: null,
      fragment: fragment === null || fragment === undefined ? null : jsString(fragment),
      opaque: false,
      ssp: null,
    });
    self.$uriParts = null;
  });
URI_METHODS.set('<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', (self, [scheme, ssp, fragment]) => {
  const name = scheme === null || scheme === undefined ? null : jsString(scheme);
  const body = ssp === null || ssp === undefined ? '' : jsString(ssp);
  self.text = `${name === null ? '' : `${name}:`}${body}${fragment === null || fragment === undefined ? '' : `#${jsString(fragment)}`}`;
  self.$uriParts = null;
});
URI_METHODS.set('getScheme()Ljava/lang/String;', (self) => uriPartsOf(self).scheme);
URI_METHODS.set('getHost()Ljava/lang/String;', (self) => uriPartsOf(self).host);
URI_METHODS.set('getPort()I', (self) => uriPartsOf(self).port);
URI_METHODS.set('getPath()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).path));
URI_METHODS.set('getRawPath()Ljava/lang/String;', (self) => uriPartsOf(self).path);
URI_METHODS.set('getQuery()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).query));
URI_METHODS.set('getRawQuery()Ljava/lang/String;', (self) => uriPartsOf(self).query);
URI_METHODS.set('getFragment()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).fragment));
URI_METHODS.set('getRawFragment()Ljava/lang/String;', (self) => uriPartsOf(self).fragment);
URI_METHODS.set('getAuthority()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).authority));
URI_METHODS.set('getRawAuthority()Ljava/lang/String;', (self) => uriPartsOf(self).authority);
URI_METHODS.set('getUserInfo()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).userInfo));
URI_METHODS.set('getRawUserInfo()Ljava/lang/String;', (self) => uriPartsOf(self).userInfo);
URI_METHODS.set('getSchemeSpecificPart()Ljava/lang/String;', (self) => percentDecode(uriPartsOf(self).ssp));
URI_METHODS.set('getRawSchemeSpecificPart()Ljava/lang/String;', (self) => uriPartsOf(self).ssp);
URI_METHODS.set('isAbsolute()Z', (self) => (uriPartsOf(self).scheme ? 1 : 0));
URI_METHODS.set('isOpaque()Z', (self) => (uriPartsOf(self).opaque ? 1 : 0));
URI_METHODS.set('parseServerAuthority()Ljava/net/URI;', (self, _args, vm) => {
  const parts = uriPartsOf(self);
  if (parts.authority !== null && !parts.host) {
    vm.throwException('Ljava/net/URISyntaxException;', `Illegal character in authority: ${self.text}`);
  }
  return self.$object ?? self;
});
URI_METHODS.set('normalize()Ljava/net/URI;', (self, _args, vm) => {
  const parts = uriPartsOf(self);
  if (parts.opaque) {
    return makeUri(vm, `${String(parts.scheme).toLowerCase()}:${parts.ssp ?? ''}`);
  }
  const normalized = {
    scheme: parts.scheme === null ? null : String(parts.scheme).toLowerCase(),
    authority: parts.authority === null ? null : String(parts.authority).toLowerCase(),
    path: normalizeUriPath(parts.path),
    query: parts.query,
    fragment: parts.fragment,
    opaque: false,
    ssp: null,
  };
  return makeUri(vm, uriTextFromParts(normalized));
});
URI_METHODS.set('resolve(Ljava/net/URI;)Ljava/net/URI;', (self, [reference], vm) => {
  const target = resolveUriParts(uriPartsOf(self), uriPartsOf(reference));
  return makeUri(vm, uriTextFromParts(target));
});
URI_METHODS.set('resolve(Ljava/lang/String;)Ljava/net/URI;', (self, [reference], vm) =>
  URI_METHODS.get('resolve(Ljava/net/URI;)Ljava/net/URI;')(self, [makeUri(vm, jsString(reference))], vm));
URI_METHODS.set('relativize(Ljava/net/URI;)Ljava/net/URI;', (self, [other], vm) => {
  const relative = relativizeUriParts(uriPartsOf(self), uriPartsOf(other));
  if (!relative) return other;
  return makeUri(vm, uriTextFromParts(relative));
});
URI_METHODS.set('compareTo(Ljava/net/URI;)I', (self, [other]) => {
  const left = uriPartsOf(self);
  const right = uriPartsOf(other);
  const compare = (a, b) => {
    if (a === b) return 0;
    if (a === null || a === undefined) return -1;
    if (b === null || b === undefined) return 1;
    return a < b ? -1 : (a > b ? 1 : 0);
  };
  const order = compare(left.scheme, right.scheme)
    || compare(left.authority, right.authority)
    || compare(left.path, right.path)
    || compare(left.query, right.query)
    || compare(left.fragment, right.fragment);
  return order | 0;
});
URI_STATIC.set('create(Ljava/lang/String;)Ljava/net/URI;', (_self, [text], vm) =>
  makeUri(vm, jsString(text)));

JAVA_CORE_CLASSES['Ljava/net/URI;'].ctor = class URIPeer {
  constructor(vm, receiver) {
    this.vm = vm;
    this.$object = receiver;
    this.text = '';
    this.$uriParts = null;
  }
};

/* ===== Properties 读写/XML/列举的真实实现 ===== */

function applyPropertiesText(self, text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const index = trimmed.search(/[=:]/);
    if (index < 0) self.map.set(trimmed, '');
    else self.map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
  }
}

function propertiesAsText(self, comment) {
  let text = comment === null || comment === undefined ? '' : `#${jsString(comment)}\n`;
  for (const [key, value] of self.map) text += `${key}=${jsString(value)}\n`;
  return text;
}

function propertyStreamBytes(stream) {
  const peer = stream?.$peer ?? stream;
  const raw = peer?.data instanceof Uint8Array ? peer.data
    : peer?.bytes instanceof Uint8Array ? peer.bytes : null;
  return raw;
}

function writePropertyBytes(stream, bytes, vm) {
  const peer = stream?.$peer ?? stream;
  if (peer && Array.isArray(peer.chunks)) peer.chunks.push(bytes);
  else if (peer && 'data' in peer) peer.data = bytes;
  else if (peer && typeof peer.write === 'function') peer.write(bytes);
  else if (stream) vm.invokeByName('write', '([B)V', stream, [vm.newArray('[B', bytes.length, [...bytes])]);
}

function writePropertyTextToWriter(writer, text, vm) {
  const peer = writer?.$peer ?? writer;
  if (peer && typeof peer.buffer === 'string') peer.buffer += text;
  else if (peer && typeof peer.write === 'function') peer.write(text);
  else if (writer) vm.invokeByName('write', '(Ljava/lang/String;)V', writer, [text]);
}

const PROPERTIES_METHODS = JAVA_CORE_CLASSES['Ljava/util/Properties;'].methods;
PROPERTIES_METHODS.set('load(Ljava/io/Reader;)V', (self, [reader], vm) => {
  let text = '';
  const chars = vm.newArray('[C', 4096, 0);
  for (;;) {
    const count = Number(vm.invokeByName('read', '([C)I', reader, [chars]));
    if (!(count > 0)) break;
    for (let i = 0; i < count; i++) text += String.fromCharCode(chars.$data[i] | 0);
  }
  applyPropertiesText(self, text);
});
PROPERTIES_METHODS.set('save(Ljava/io/OutputStream;Ljava/lang/String;)V', (self, [stream, comment], vm) => {
  writePropertyBytes(stream, utf8Encode(propertiesAsText(self, comment)), vm);
});
PROPERTIES_METHODS.set('store(Ljava/io/Writer;Ljava/lang/String;)V', (self, [writer, comment], vm) => {
  writePropertyTextToWriter(writer, propertiesAsText(self, comment), vm);
});
PROPERTIES_METHODS.set('loadFromXML(Ljava/io/InputStream;)V', (self, [stream]) => {
  const bytes = propertyStreamBytes(stream);
  if (!bytes) return;
  const text = utf8Decode(bytes);
  const unescapeXml = (value) => value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
  const pattern = /<entry\s+key="([^"]*)"[^>]*>([\s\S]*?)<\/entry>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    self.map.set(unescapeXml(match[1]), unescapeXml(match[2]));
  }
});
PROPERTIES_METHODS.set('storeToXML(Ljava/io/OutputStream;Ljava/lang/String;)V', (self, [stream, comment], vm) => {
  PROPERTIES_METHODS.get('storeToXML(Ljava/io/OutputStream;Ljava/lang/String;Ljava/lang/String;)V')(self, [stream, comment, null], vm);
});
PROPERTIES_METHODS.set('storeToXML(Ljava/io/OutputStream;Ljava/lang/String;Ljava/lang/String;)V', (self, [stream, comment, encoding], vm) => {
  const escapeXml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const charset = encoding === null || encoding === undefined ? 'UTF-8' : jsString(encoding);
  let text = '<?xml version="1.0" encoding="' + charset + '"?>\n<!DOCTYPE properties SYSTEM "http://java.sun.com/dtd/properties.dtd">\n<properties>\n';
  if (comment !== null && comment !== undefined) text += `<comment>${escapeXml(jsString(comment))}</comment>\n`;
  for (const [key, value] of self.map) text += `<entry key="${escapeXml(key)}">${escapeXml(jsString(value))}</entry>\n`;
  text += '</properties>\n';
  writePropertyBytes(stream, utf8Encode(text), vm);
});
for (const signature of ['list(Ljava/io/PrintStream;)V', 'list(Ljava/io/PrintWriter;)V']) {
  PROPERTIES_METHODS.set(signature, (self, [target], vm) => {
    const peer = target?.$peer ?? target;
    const lines = [...self.map.entries()].map(([key, value]) => `${key}=${jsString(value)}`);
    if (peer && typeof peer.buffer === 'string') {
      for (const line of lines) peer.buffer += `${line}\n`;
      return;
    }
    for (const line of lines) vm.invokeByName('println', '(Ljava/lang/String;)V', target, [line]);
  });
}

/* ===== Arrays 视图切分 / AbstractList / ThreadLocalRandom / 读写锁 / Instant ===== */

const ARRAYS_STATIC = JAVA_CORE_CLASSES['Ljava/util/Arrays;'].staticMethods;
ARRAYS_STATIC.set('stream([Ljava/lang/Object;)Ljava/util/stream/Stream;', (_self, [array], vm) =>
  makeStream(vm, arrayValues(array).slice()));
ARRAYS_STATIC.set('stream([I)Ljava/util/stream/IntStream;', (_self, [array], vm) =>
  makeStream(vm, arrayValues(array).map((value) => Number(value) | 0), 'Ljava/util/stream/IntStream;'));

function arraysSlice(array, from, to) {
  const data = array?.$data || [];
  const start = from === undefined || from === null ? 0 : toInt(from);
  const end = to === undefined || to === null ? data.length : toInt(to);
  return data.slice(start, end);
}

ARRAYS_STATIC.set('spliterator([Ljava/lang/Object;)Ljava/util/Spliterator;', (_self, [array], vm) =>
  makeSpliterator(vm, arraysSlice(array)));
ARRAYS_STATIC.set('spliterator([Ljava/lang/Object;II)Ljava/util/Spliterator;', (_self, [array, from, to], vm) =>
  makeSpliterator(vm, arraysSlice(array, from, to)));
ARRAYS_STATIC.set('spliterator([I)Ljava/util/Spliterator$OfInt;', (_self, [array], vm) =>
  makeSpliterator(vm, arraysSlice(array)));
ARRAYS_STATIC.set('spliterator([III)Ljava/util/Spliterator$OfInt;', (_self, [array, from, to], vm) =>
  makeSpliterator(vm, arraysSlice(array, from, to)));
ARRAYS_STATIC.set('spliterator([J)Ljava/util/Spliterator$OfLong;', (_self, [array], vm) =>
  makeSpliterator(vm, arraysSlice(array)));
ARRAYS_STATIC.set('spliterator([JII)Ljava/util/Spliterator$OfLong;', (_self, [array, from, to], vm) =>
  makeSpliterator(vm, arraysSlice(array, from, to)));
ARRAYS_STATIC.set('spliterator([D)Ljava/util/Spliterator$OfDouble;', (_self, [array], vm) =>
  makeSpliterator(vm, arraysSlice(array)));
ARRAYS_STATIC.set('spliterator([DII)Ljava/util/Spliterator$OfDouble;', (_self, [array, from, to], vm) =>
  makeSpliterator(vm, arraysSlice(array, from, to)));

const ABSTRACT_LIST_METHODS = JAVA_CORE_CLASSES['Ljava/util/AbstractList;'].methods;

function abstractListItems(self) {
  if (!Array.isArray(self.items)) self.items = [];
  return self.items;
}

ABSTRACT_LIST_METHODS.set('<init>()V', (self) => {
  self.items = [];
  self.modCount = 0;
});
ABSTRACT_LIST_METHODS.set('add(Ljava/lang/Object;)Z', (self, [value]) => {
  abstractListItems(self).push(value);
  self.modCount = (self.modCount || 0) + 1;
  return true;
});
ABSTRACT_LIST_METHODS.set('get(I)Ljava/lang/Object;', (self, [index], vm) => {
  const list = abstractListItems(self);
  const position = toInt(index);
  if (position < 0 || position >= list.length) {
    vm.throwException('Ljava/lang/IndexOutOfBoundsException;', `Index ${position} out of bounds for length ${list.length}`);
  }
  return list[position];
});
ABSTRACT_LIST_METHODS.set('set(ILjava/lang/Object;)Ljava/lang/Object;', (self, [index, value]) => {
  const list = abstractListItems(self);
  const previous = list[toInt(index)];
  list[toInt(index)] = value;
  return previous ?? null;
});
ABSTRACT_LIST_METHODS.set('add(ILjava/lang/Object;)V', (self, [index, value]) => {
  abstractListItems(self).splice(toInt(index), 0, value);
  self.modCount = (self.modCount || 0) + 1;
});
ABSTRACT_LIST_METHODS.set('remove(I)Ljava/lang/Object;', (self, [index]) => {
  const removed = abstractListItems(self).splice(toInt(index), 1);
  self.modCount = (self.modCount || 0) + 1;
  return removed.length ? removed[0] : null;
});
ABSTRACT_LIST_METHODS.set('indexOf(Ljava/lang/Object;)I', (self, [value], vm) =>
  abstractListItems(self).findIndex((item) => valuesEqual(item, value, vm)));
ABSTRACT_LIST_METHODS.set('lastIndexOf(Ljava/lang/Object;)I', (self, [value], vm) => {
  const list = abstractListItems(self);
  for (let i = list.length - 1; i >= 0; i -= 1) if (valuesEqual(list[i], value, vm)) return i;
  return -1;
});
ABSTRACT_LIST_METHODS.set('clear()V', (self) => {
  abstractListItems(self).length = 0;
  self.modCount = (self.modCount || 0) + 1;
});
ABSTRACT_LIST_METHODS.set('addAll(ILjava/util/Collection;)Z', (self, [index, collection]) => {
  const items = collectionItems(collection);
  if (!items.length) return false;
  abstractListItems(self).splice(toInt(index), 0, ...items);
  self.modCount = (self.modCount || 0) + 1;
  return true;
});
ABSTRACT_LIST_METHODS.set('listIterator()Ljava/util/ListIterator;', (self, _args, vm) => {
  const object = vm.allocateRawObject('Ljava/util/ListIterator;');
  object.$peer = { cursor: 0, abstractList: self.$object ?? self };
  return object;
});
ABSTRACT_LIST_METHODS.set('listIterator(I)Ljava/util/ListIterator;', (self, [index], vm) => {
  const object = vm.allocateRawObject('Ljava/util/ListIterator;');
  object.$peer = { cursor: toInt(index), abstractList: self.$object ?? self };
  return object;
});
ABSTRACT_LIST_METHODS.set('subList(II)Ljava/util/List;', (self, [from, to], vm) =>
  makeList(vm, abstractListItems(self).slice(toInt(from), toInt(to))));
ABSTRACT_LIST_METHODS.set('equals(Ljava/lang/Object;)Z', (self, [other], vm) => {
  const left = abstractListItems(self);
  const right = collectionItems(other);
  if (!right || left.length !== right.length) return 0;
  return left.every((item, index) => valuesEqual(item, right[index], vm)) ? 1 : 0;
});
ABSTRACT_LIST_METHODS.set('hashCode()I', (self) => {
  let result = 1;
  for (const value of abstractListItems(self)) {
    result = (Math.imul(result, 31) + (value === null || value === undefined ? 0 : hashCode(value))) | 0;
  }
  return result;
});
ABSTRACT_LIST_METHODS.set('removeRange(II)V', (self, [from, to]) => {
  abstractListItems(self).splice(toInt(from), toInt(to) - toInt(from));
  self.modCount = (self.modCount || 0) + 1;
});

const TLR_METHODS = JAVA_CORE_CLASSES['Ljava/util/concurrent/ThreadLocalRandom;'].methods;

function tlrNext(self, bits) {
  const next = (seed) => (Math.imul(seed, 0x5deece66d) + 0xb) | 0;
  self.seed = next(self.seed | 0);
  const shift = 32 - bits;
  return (self.seed >>> shift) & (bits === 32 ? 0xffffffff : ((1 << bits) - 1));
}

function tlrBound(self, bound, vm) {
  const limit = toInt(bound);
  if (limit <= 0) vm.throwException('Ljava/lang/IllegalArgumentException;', 'bound must be positive');
  return Math.abs(tlrNext(self, 31)) % limit;
}

TLR_METHODS.set('nextInt(II)I', (self, [origin, bound], vm) => {
  const start = toInt(origin);
  const limit = toInt(bound);
  if (start >= limit) vm.throwException('Ljava/lang/IllegalArgumentException;', 'bound must be greater than origin');
  return start + tlrBound(self, limit - start, vm);
});
TLR_METHODS.set('nextLong(J)J', (self, [bound], vm) => {
  const limit = toLong(bound);
  if (limit <= 0n) vm.throwException('Ljava/lang/IllegalArgumentException;', 'bound must be positive');
  let value = (BigInt(tlrNext(self, 32)) << 32n) | BigInt(tlrNext(self, 32));
  value &= BigInt(Number.MAX_SAFE_INTEGER);
  return value % limit;
});
TLR_METHODS.set('nextLong(JJ)J', (self, [origin, bound], vm) => {
  const start = toLong(origin);
  const limit = toLong(bound);
  if (start >= limit) vm.throwException('Ljava/lang/IllegalArgumentException;', 'bound must be greater than origin');
  const span = limit - start;
  let value = (BigInt(tlrNext(self, 32)) << 32n) | BigInt(tlrNext(self, 32));
  value &= BigInt(Number.MAX_SAFE_INTEGER);
  return start + (value % span);
});
TLR_METHODS.set('nextDouble(D)D', (self, [bound]) => {
  const limit = Number(bound);
  return tlrNext(self, 26) / 67108864 * limit;
});
TLR_METHODS.set('nextDouble(DD)D', (self, [origin, bound]) => {
  const start = Number(origin);
  const limit = Number(bound);
  return start + (tlrNext(self, 26) / 67108864) * (limit - start);
});

function readWriteLockStates(self) {
  if (typeof self.readCount !== 'number') self.readCount = 0;
  if (typeof self.writeCount !== 'number') self.writeCount = 0;
  return self;
}

function makeReadWriteLockObject(vm, descriptor, parent, kind) {
  const object = vm.allocateRawObject(descriptor);
  object.$peer = { vm, parent, kind, holdCount: 0 };
  return object;
}

function lockStateOf(self) {
  const parent = self.parent;
  if (!parent) return null;
  return readWriteLockStates(parent);
}

JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock;'].methods.set(
  'readLock()Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;',
  (self, _args, vm) => {
    readWriteLockStates(self);
    if (!self.readLockObject) {
      self.readLockObject = makeReadWriteLockObject(
        vm, 'Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;', self, 'read');
    }
    return self.readLockObject;
  });
JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock;'].methods.set(
  'writeLock()Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;',
  (self, _args, vm) => {
    readWriteLockStates(self);
    if (!self.writeLockObject) {
      self.writeLockObject = makeReadWriteLockObject(
        vm, 'Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;', self, 'write');
    }
    return self.writeLockObject;
  });
const RWL_METHODS = JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock;'].methods;
RWL_METHODS.set('isFair()Z', (self) => (self.fair ? 1 : 0));
RWL_METHODS.set('getOwner()Ljava/lang/Thread;', (self) => {
  readWriteLockStates(self);
  return self.writeCount > 0 ? (self.owner ?? null) : null;
});
RWL_METHODS.set('getReadLockCount()I', (self) => readWriteLockStates(self).readCount);
RWL_METHODS.set('isWriteLocked()Z', (self) => (readWriteLockStates(self).writeCount > 0 ? 1 : 0));
RWL_METHODS.set('isWriteLockedByCurrentThread()Z', (self) => {
  readWriteLockStates(self);
  return self.writeCount > 0 && self.owner === self.vm?.currentThreadObject?.() ? 1 : 0;
});
RWL_METHODS.set('getWriteHoldCount()I', (self) => readWriteLockStates(self).writeCount);
RWL_METHODS.set('getReadHoldCount()I', (self) => readWriteLockStates(self).readCount);
for (const getter of [
  'getQueuedWriterThreads()Ljava/util/Collection;',
  'getQueuedReaderThreads()Ljava/util/Collection;',
  'getQueuedThreads()Ljava/util/Collection;',
]) {
  RWL_METHODS.set(getter, (_self, _args, vm) => makeList(vm, []));
}
RWL_METHODS.set('hasQueuedThreads()Z', () => 0);
RWL_METHODS.set('hasQueuedThread(Ljava/lang/Thread;)Z', () => 0);
RWL_METHODS.set('getQueueLength()I', () => 0);
RWL_METHODS.set('hasWaiters(Ljava/util/concurrent/locks/Condition;)Z', () => 0);
RWL_METHODS.set('getWaitQueueLength(Ljava/util/concurrent/locks/Condition;)I', () => 0);
RWL_METHODS.set('getWaitingThreads(Ljava/util/concurrent/locks/Condition;)Ljava/util/Collection;', (_self, _args, vm) =>
  makeList(vm, []));

const READ_LOCK_METHODS = {
  'lock()V': (self) => {
    const state = lockStateOf(self);
    if (state) state.readCount += 1;
    self.holdCount = (self.holdCount || 0) + 1;
    self.held = true;
  },
  'lockInterruptibly()V': (self) => {
    const state = lockStateOf(self);
    if (state) state.readCount += 1;
    self.holdCount = (self.holdCount || 0) + 1;
    self.held = true;
  },
  'tryLock()Z': (self) => {
    const state = lockStateOf(self);
    if (state) state.readCount += 1;
    self.holdCount = (self.holdCount || 0) + 1;
    self.held = true;
    return true;
  },
  'tryLock(JLjava/util/concurrent/TimeUnit;)Z': (self) => {
    const state = lockStateOf(self);
    if (state) state.readCount += 1;
    self.holdCount = (self.holdCount || 0) + 1;
    self.held = true;
    return true;
  },
  'unlock()V': (self, _args, vm) => {
    if (!self.holdCount) vm.throwException('Ljava/lang/IllegalMonitorStateException;', 'unlock without lock');
    self.holdCount -= 1;
    const state = lockStateOf(self);
    if (state && state.readCount > 0) state.readCount -= 1;
    self.held = self.holdCount > 0;
  },
  'newCondition()Ljava/util/concurrent/locks/Condition;': () => null,
  'isHeldByCurrentThread()Z': (self) => (self.holdCount > 0 ? 1 : 0),
  'getHoldCount()I': (self) => self.holdCount || 0,
  'toString()Ljava/lang/String;': (self) => {
    const state = lockStateOf(self);
    return `ReadLock[count=${state?.readCount ?? 0}]`;
  },
};
const WRITE_LOCK_METHODS = {
  'lock()V': (self) => {
    const state = lockStateOf(self);
    if (state) {
      state.writeCount += 1;
      state.owner = self.vm?.currentThreadObject?.() ?? null;
    }
    self.holdCount = (self.holdCount || 0) + 1;
    self.held = true;
  },
  'lockInterruptibly()V': (self) => WRITE_LOCK_METHODS['lock()V'](self),
  'tryLock()Z': (self) => {
    WRITE_LOCK_METHODS['lock()V'](self);
    return true;
  },
  'tryLock(JLjava/util/concurrent/TimeUnit;)Z': (self) => {
    WRITE_LOCK_METHODS['lock()V'](self);
    return true;
  },
  'unlock()V': (self, _args, vm) => {
    if (!self.holdCount) vm.throwException('Ljava/lang/IllegalMonitorStateException;', 'unlock without lock');
    self.holdCount -= 1;
    const state = lockStateOf(self);
    if (state && state.writeCount > 0) {
      state.writeCount -= 1;
      if (state.writeCount === 0) state.owner = null;
    }
    self.held = self.holdCount > 0;
  },
  'newCondition()Ljava/util/concurrent/locks/Condition;': () => null,
  'isHeldByCurrentThread()Z': (self) => (self.holdCount > 0 ? 1 : 0),
  'getHoldCount()I': (self) => self.holdCount || 0,
  'toString()Ljava/lang/String;': (self) => {
    const state = lockStateOf(self);
    return `WriteLock[count=${state?.writeCount ?? 0}]`;
  },
};

JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;'] = nativeDef(
  'Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/concurrent/locks/Lock;'],
    ctor: peerClass(function () {
      this.parent = null;
      this.holdCount = 0;
      this.held = false;
    }, { parent: null, holdCount: 0, held: false }),
    methods: READ_LOCK_METHODS,
  });
JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;'] = nativeDef(
  'Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Ljava/util/concurrent/locks/Lock;'],
    ctor: peerClass(function () {
      this.parent = null;
      this.holdCount = 0;
      this.held = false;
    }, { parent: null, holdCount: 0, held: false }),
    methods: WRITE_LOCK_METHODS,
  });

JAVA_CORE_CLASSES['Ljava/time/temporal/ValueRange;'] = nativeDef('Ljava/time/temporal/ValueRange;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {
    this.minimum = 0n;
    this.maximum = 0n;
  }, { minimum: 0n, maximum: 0n }),
  methods: {
    'getMinimum()J': (self) => BigInt(self.minimum ?? 0n),
    'getLargestMinimum()J': (self) => BigInt(self.largestMinimum ?? self.minimum ?? 0n),
    'getMaximum()J': (self) => BigInt(self.maximum ?? 0n),
    'getSmallestMaximum()J': (self) => BigInt(self.smallestMaximum ?? self.maximum ?? 0n),
    'isFixed()Z': (self) => (BigInt(self.minimum ?? 0n) === BigInt(self.maximum ?? 0n) ? 1 : 0),
    'isIntValue()Z': (self) => (BigInt(self.minimum ?? 0n) >= -2147483648n && BigInt(self.maximum ?? 0n) <= 2147483647n ? 1 : 0),
    'isValidValue(J)Z': (self, [value]) => {
      const number = BigInt(value);
      return number >= BigInt(self.minimum ?? 0n) && number <= BigInt(self.maximum ?? 0n) ? 1 : 0;
    },
    'isValidIntValue(J)Z': (self, [value]) => {
      const number = BigInt(value);
      return number >= -2147483648n && number <= 2147483647n
        && number >= BigInt(self.minimum ?? 0n) && number <= BigInt(self.maximum ?? 0n) ? 1 : 0;
    },
    'checkValidValue(J)J': (self, [value], vm) => {
      const number = BigInt(value);
      if (number < BigInt(self.minimum ?? 0n) || number > BigInt(self.maximum ?? 0n)) {
        vm.throwException('Ljava/time/DateTimeException;', `Invalid value: ${number}`);
      }
      return number;
    },
    'checkValidIntValue(J)I': (self, [value], vm) => {
      const number = BigInt(value);
      if (number < BigInt(self.minimum ?? 0n) || number > BigInt(self.maximum ?? 0n)
        || number < -2147483648n || number > 2147483647n) {
        vm.throwException('Ljava/time/DateTimeException;', `Invalid value: ${number}`);
      }
      return Number(number);
    },
    'toString()Ljava/lang/String;': (self) => {
      const minimum = String(self.minimum ?? 0n);
      const maximum = String(self.maximum ?? 0n);
      return minimum === maximum ? minimum : `${minimum} - ${maximum}`;
    },
  },
  staticMethods: {
    'of(JJ)Ljava/time/temporal/ValueRange;': (_self, [minimum, maximum], vm) => {
      if (BigInt(minimum) > BigInt(maximum)) vm.throwException('Ljava/lang/IllegalArgumentException;', 'minimum > maximum');
      return makeValueRange(vm, minimum, maximum, minimum, maximum);
    },
    'of(JJJJ)Ljava/time/temporal/ValueRange;': (_self, [minimum, largestMinimum, smallestMaximum, maximum], vm) => {
      if (BigInt(minimum) > BigInt(maximum) || BigInt(largestMinimum) > BigInt(smallestMaximum)) {
        vm.throwException('Ljava/lang/IllegalArgumentException;', 'invalid range');
      }
      return makeValueRange(vm, minimum, maximum, largestMinimum, smallestMaximum);
    },
  },
});

function makeValueRange(vm, minimum, maximum, largestMinimum, smallestMaximum) {
  const object = vm.allocateRawObject('Ljava/time/temporal/ValueRange;');
  object.$peer = {
    minimum: BigInt(minimum),
    maximum: BigInt(maximum),
    largestMinimum: BigInt(largestMinimum ?? minimum),
    smallestMaximum: BigInt(smallestMaximum ?? maximum),
  };
  return object;
}

const DAY_OF_WEEK_NAMES = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

function makeDayOfWeek(vm, value) {
  const index = Math.min(7, Math.max(1, Number(value) || 1));
  const object = vm.allocateRawObject('Ljava/time/DayOfWeek;');
  object.$peer = { value: index, name: DAY_OF_WEEK_NAMES[index - 1] };
  return object;
}

function dayOfWeekValue(self) {
  const peer = self?.$peer ?? self;
  return Math.min(7, Math.max(1, Number(peer?.value) || 1));
}

JAVA_CORE_CLASSES['Ljava/time/DayOfWeek;'] = nativeDef('Ljava/time/DayOfWeek;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/time/temporal/TemporalAccessor;', 'Ljava/time/temporal/TemporalAdjuster;'],
  methods: {
    'getValue()I': (self) => dayOfWeekValue(self),
    'getLong(Ljava/time/temporal/TemporalField;)J': (self) => BigInt(dayOfWeekValue(self)),
    'plus(J)Ljava/time/DayOfWeek;': (self, [days], vm) =>
      makeDayOfWeek(vm, ((dayOfWeekValue(self) - 1 + Number(toLong(days))) % 7 + 7) % 7 + 1),
    'minus(J)Ljava/time/DayOfWeek;': (self, [days], vm) =>
      makeDayOfWeek(vm, ((dayOfWeekValue(self) - 1 - Number(toLong(days))) % 7 + 7) % 7 + 1),
    'name()Ljava/lang/String;': (self) => DAY_OF_WEEK_NAMES[dayOfWeekValue(self) - 1],
    'ordinal()I': (self) => dayOfWeekValue(self) - 1,
    'toString()Ljava/lang/String;': (self) => DAY_OF_WEEK_NAMES[dayOfWeekValue(self) - 1],
    'getDisplayName(Ljava/time/format/TextStyle;Ljava/util/Locale;)Ljava/lang/String;': (self) =>
      DAY_OF_WEEK_NAMES[dayOfWeekValue(self) - 1],
    'compareTo(Ljava/time/DayOfWeek;)I': (self, [other]) => dayOfWeekValue(self) - dayOfWeekValue(other),
    'compareTo(Ljava/lang/Object;)I': (self, [other]) => dayOfWeekValue(self) - dayOfWeekValue(other),
    'equals(Ljava/lang/Object;)Z': (self, [other]) => (dayOfWeekValue(self) === dayOfWeekValue(other) ? 1 : 0),
    'hashCode()I': (self) => dayOfWeekValue(self),
  },
  staticMethods: {
    'of(I)Ljava/time/DayOfWeek;': (_self, [value], vm) => makeDayOfWeek(vm, value),
    'valueOf(Ljava/lang/String;)Ljava/time/DayOfWeek;': (_self, [name], vm) => {
      const index = DAY_OF_WEEK_NAMES.indexOf(String(jsString(name)).toUpperCase());
      if (index < 0) vm.throwException('Ljava/lang/IllegalArgumentException;', `No enum constant DayOfWeek.${jsString(name)}`);
      return makeDayOfWeek(vm, index + 1);
    },
    'values()[Ljava/time/DayOfWeek;': (_self, _args, vm) => {
      const array = vm.newArray('[Ljava/time/DayOfWeek;', 7, null);
      for (let i = 0; i < 7; i += 1) array.$data[i] = makeDayOfWeek(vm, i + 1);
      return array;
    },
  },
  staticFields: new Map(DAY_OF_WEEK_NAMES.map((name, index) => [
    `${name}:Ljava/time/DayOfWeek;`,
    { lazy: (vm) => makeDayOfWeek(vm, index + 1) },
  ])),
});

function weekFieldsFirstDay(locale) {
  const peer = locale?.$peer ?? locale;
  const country = String(peer?.country || '').toUpperCase();
  const sundayStart = new Set(['US', 'CA', 'JP', 'IL', 'KR', 'BR', 'MX', 'PH', 'ZA', 'CO', 'PE', 'TW', 'HK', 'SG']);
  return sundayStart.has(country) ? 7 : 1;
}

function makeWeekFields(vm, firstDay, minimalDays, locale = null) {
  const object = vm.allocateRawObject('Ljava/time/temporal/WeekFields;');
  object.$peer = { vm, firstDay, minimalDays, locale };
  return object;
}

JAVA_CORE_CLASSES['Ljava/time/temporal/WeekFields;'] = nativeDef('Ljava/time/temporal/WeekFields;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getFirstDayOfWeek()Ljava/time/DayOfWeek;': (self) => self.firstDay ?? makeDayOfWeek(self.vm, 1),
    'getMinimalDaysInFirstWeek()I': (self) => Math.max(1, Number(self.minimalDays) || 1),
    'toString()Ljava/lang/String;': (self) =>
      `WeekFields[${DAY_OF_WEEK_NAMES[dayOfWeekValue(self.firstDay) - 1]},${Number(self.minimalDays) || 1}]`,
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const peer = other?.$peer ?? other;
      return peer && dayOfWeekValue(peer.firstDay) === dayOfWeekValue(self.firstDay)
        && (Number(peer.minimalDays) || 1) === (Number(self.minimalDays) || 1) ? 1 : 0;
    },
    'hashCode()I': (self) => dayOfWeekValue(self.firstDay) * 31 + (Number(self.minimalDays) || 1),
  },
  staticMethods: {
    'of(Ljava/util/Locale;)Ljava/time/temporal/WeekFields;': (_self, [locale], vm) => {
      const first = weekFieldsFirstDay(locale);
      return makeWeekFields(vm, makeDayOfWeek(vm, first), first === 7 ? 1 : 4, locale);
    },
    'of(Ljava/time/DayOfWeek;I)Ljava/time/temporal/WeekFields;': (_self, [day, minimalDays], vm) =>
      makeWeekFields(vm, makeDayOfWeek(vm, dayOfWeekValue(day)), Math.max(1, toInt(minimalDays))),
  },
  staticFields: new Map([
    ['ISO:Ljava/time/temporal/WeekFields;', { lazy: (vm) => makeWeekFields(vm, makeDayOfWeek(vm, 1), 4) }],
    ['SUNDAY_START:Ljava/time/temporal/WeekFields;', { lazy: (vm) => makeWeekFields(vm, makeDayOfWeek(vm, 7), 1) }],
  ]),
});

const INSTANT_METHODS = JAVA_CORE_CLASSES['Ljava/time/Instant;'].methods;const INSTANT_STATIC = JAVA_CORE_CLASSES['Ljava/time/Instant;'].staticMethods;

function instantSecondsNanos(self) {
  if (self.epochSecond !== undefined && self.nano !== undefined) {
    return { seconds: BigInt(self.epochSecond), nano: BigInt(self.nano) };
  }
  const total = BigInt(self.epochMilli ?? 0n) * 1000000n;
  let seconds = total / 1000000000n;
  let nano = total % 1000000000n;
  if (nano < 0n) {
    nano += 1000000000n;
    seconds -= 1n;
  }
  return { seconds, nano };
}

function makeInstantFromParts(vm, seconds, nano) {
  let secondValue = BigInt(seconds);
  let nanoValue = BigInt(nano);
  secondValue += nanoValue / 1000000000n;
  nanoValue %= 1000000000n;
  if (nanoValue < 0n) {
    nanoValue += 1000000000n;
    secondValue -= 1n;
  }
  const object = vm.allocateRawObject('Ljava/time/Instant;');
  object.$peer = {
    epochSecond: secondValue,
    nano: nanoValue,
    epochMilli: secondValue * 1000n + nanoValue / 1000000n,
  };
  return object;
}

const INSTANT_UNIT_NANOS = {
  NANOS: 1n,
  MICROS: 1000n,
  MILLIS: 1000000n,
  SECONDS: 1000000000n,
  MINUTES: 60000000000n,
  HOURS: 3600000000000n,
  HALF_DAYS: 43200000000000n,
  DAYS: 86400000000000n,
};

function temporalUnitId(unit) {
  const peer = unit?.$peer ?? unit;
  return String(peer?.id ?? peer?.name ?? peer?.unit ?? peer?.alias ?? '');
}

function temporalFieldId(field) {
  const peer = field?.$peer ?? field;
  return String(peer?.id ?? peer?.name ?? peer?.field ?? peer?.alias ?? '');
}

function instantFieldValue(self, field) {
  const id = temporalFieldId(field);
  const { seconds, nano } = instantSecondsNanos(self);
  if (id === 'INSTANT_SECONDS') return seconds;
  if (id === 'NANO_OF_SECOND') return nano;
  if (id === 'MICRO_OF_SECOND') return nano / 1000n;
  if (id === 'MILLI_OF_SECOND') return nano / 1000000n;
  return null;
}

INSTANT_METHODS.set('isSupported(Ljava/time/temporal/TemporalField;)Z', (self, [field]) =>
  (instantFieldValue(self, field) === null ? 0 : 1));
INSTANT_METHODS.set('isSupported(Ljava/time/temporal/TemporalUnit;)Z', (self, [unit]) =>
  (INSTANT_UNIT_NANOS[temporalUnitId(unit)] === undefined ? 0 : 1));
INSTANT_METHODS.set('range(Ljava/time/temporal/TemporalField;)Ljava/time/temporal/ValueRange;', (self, [field], vm) => {
  const id = temporalFieldId(field);
  if (id === 'INSTANT_SECONDS') return makeValueRange(vm, -31557014167219200n, 31556889864403199n);
  if (id === 'NANO_OF_SECOND') return makeValueRange(vm, 0n, 999999999n);
  vm.throwException('Ljava/time/DateTimeException;', `Unsupported field: ${id}`);
});
INSTANT_METHODS.set('get(Ljava/time/temporal/TemporalField;)I', (self, [field], vm) => {
  const value = instantFieldValue(self, field);
  if (value === null) vm.throwException('Ljava/time/DateTimeException;', `Unsupported field: ${temporalFieldId(field)}`);
  return Number(BigInt(value) & 0x7fffffffn);
});
INSTANT_METHODS.set('getLong(Ljava/time/temporal/TemporalField;)J', (self, [field], vm) => {
  const value = instantFieldValue(self, field);
  if (value === null) vm.throwException('Ljava/time/DateTimeException;', `Unsupported field: ${temporalFieldId(field)}`);
  return BigInt(value);
});
INSTANT_METHODS.set('with(Ljava/time/temporal/TemporalAdjuster;)Ljava/time/Instant;', (self, [adjuster], vm) =>
  vm.invokeInterface(adjuster, 'adjustInto', '(Ljava/time/temporal/Temporal;)Ljava/time/temporal/Temporal;', [self.$object ?? self]));
INSTANT_METHODS.set('with(Ljava/time/temporal/TemporalField;J)Ljava/time/Instant;', (self, [field, value], vm) => {
  const id = temporalFieldId(field);
  const parts = instantSecondsNanos(self);
  if (id === 'INSTANT_SECONDS') return makeInstantFromParts(vm, value, parts.nano);
  if (id === 'NANO_OF_SECOND') return makeInstantFromParts(vm, parts.seconds, value);
  if (id === 'MICRO_OF_SECOND') return makeInstantFromParts(vm, parts.seconds, BigInt(value) * 1000n);
  if (id === 'MILLI_OF_SECOND') return makeInstantFromParts(vm, parts.seconds, BigInt(value) * 1000000n);
  vm.throwException('Ljava/time/DateTimeException;', `Unsupported field: ${id}`);
});
INSTANT_METHODS.set('truncatedTo(Ljava/time/temporal/TemporalUnit;)Ljava/time/Instant;', (self, [unit], vm) => {
  const factor = INSTANT_UNIT_NANOS[temporalUnitId(unit)];
  if (factor === undefined) vm.throwException('Ljava/time/DateTimeException;', `Unsupported unit: ${temporalUnitId(unit)}`);
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, (parts.nano / factor) * factor);
});
INSTANT_METHODS.set('plus(Ljava/time/temporal/TemporalAmount;)Ljava/time/Instant;', (self, [amount], vm) => {
  const peer = amount?.$peer ?? amount;
  if (!peer || (peer.seconds === undefined && peer.nanos === undefined)) {
    vm.throwException('Ljava/time/DateTimeException;', 'unsupported amount');
  }
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds + BigInt(peer.seconds ?? 0), parts.nano + BigInt(peer.nanos ?? 0));
});
INSTANT_METHODS.set('plus(JLjava/time/temporal/TemporalUnit;)Ljava/time/Instant;', (self, [amount, unit], vm) => {
  const factor = INSTANT_UNIT_NANOS[temporalUnitId(unit)];
  if (factor === undefined) vm.throwException('Ljava/time/DateTimeException;', `Unsupported unit: ${temporalUnitId(unit)}`);
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano + BigInt(amount) * factor);
});
INSTANT_METHODS.set('plusSeconds(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds + BigInt(amount), parts.nano);
});
INSTANT_METHODS.set('plusNanos(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano + BigInt(amount));
});
INSTANT_METHODS.set('plusMillis(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano + BigInt(amount) * 1000000n);
});
INSTANT_METHODS.set('minus(Ljava/time/temporal/TemporalAmount;)Ljava/time/Instant;', (self, [amount], vm) => {
  const peer = amount?.$peer ?? amount;
  if (!peer || (peer.seconds === undefined && peer.nanos === undefined)) {
    vm.throwException('Ljava/time/DateTimeException;', 'unsupported amount');
  }
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds - BigInt(peer.seconds ?? 0), parts.nano - BigInt(peer.nanos ?? 0));
});
INSTANT_METHODS.set('minus(JLjava/time/temporal/TemporalUnit;)Ljava/time/Instant;', (self, [amount, unit], vm) => {
  const factor = INSTANT_UNIT_NANOS[temporalUnitId(unit)];
  if (factor === undefined) vm.throwException('Ljava/time/DateTimeException;', `Unsupported unit: ${temporalUnitId(unit)}`);
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano - BigInt(amount) * factor);
});
INSTANT_METHODS.set('minusSeconds(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds - BigInt(amount), parts.nano);
});
INSTANT_METHODS.set('minusNanos(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano - BigInt(amount));
});
INSTANT_METHODS.set('minusMillis(J)Ljava/time/Instant;', (self, [amount], vm) => {
  const parts = instantSecondsNanos(self);
  return makeInstantFromParts(vm, parts.seconds, parts.nano - BigInt(amount) * 1000000n);
});
INSTANT_METHODS.set('query(Ljava/time/temporal/TemporalQuery;)Ljava/lang/Object;', (self, [query], vm) =>
  vm.invokeInterface(query, 'queryFrom', '(Ljava/time/temporal/TemporalAccessor;)Ljava/lang/Object;', [self.$object ?? self]));
INSTANT_METHODS.set('adjustInto(Ljava/time/temporal/Temporal;)Ljava/time/temporal/Temporal;', (self, [temporal], vm) => {
  const peer = temporal?.$peer;
  if (!peer) vm.throwException('Ljava/time/DateTimeException;', 'unsupported temporal');
  const parts = instantSecondsNanos(self);
  peer.epochSecond = parts.seconds;
  peer.nano = parts.nano;
  peer.epochMilli = parts.seconds * 1000n + parts.nano / 1000000n;
  peer.instant = self.$object ?? self;
  return temporal.$object ?? temporal;
});
INSTANT_METHODS.set('until(Ljava/time/temporal/Temporal;Ljava/time/temporal/TemporalUnit;)J', (self, [other, unit], vm) => {
  const factor = INSTANT_UNIT_NANOS[temporalUnitId(unit)];
  if (factor === undefined) vm.throwException('Ljava/time/DateTimeException;', `Unsupported unit: ${temporalUnitId(unit)}`);
  const left = instantSecondsNanos(self);
  const right = instantSecondsNanos(other?.$peer ?? other);
  const diff = (right.seconds - left.seconds) * 1000000000n + (right.nano - left.nano);
  return diff / factor;
});
INSTANT_METHODS.set('toEpochMilli()J', (self) => {
  const parts = instantSecondsNanos(self);
  return parts.seconds * 1000n + parts.nano / 1000000n;
});
INSTANT_METHODS.set('getEpochSecond()J', (self) => instantSecondsNanos(self).seconds);
INSTANT_METHODS.set('getNano()I', (self) => Number(instantSecondsNanos(self).nano));

INSTANT_STATIC.set('now(Ljava/time/Clock;)Ljava/time/Instant;', (_self, [clock], vm) => {
  const peer = clock?.$peer ?? clock;
  if (peer && peer.epochMilli !== undefined) {
    return makeInstantFromParts(vm, BigInt(peer.epochMilli) / 1000n, (BigInt(peer.epochMilli) % 1000n) * 1000000n);
  }
  const now = Date.now();
  return makeInstantFromParts(vm, BigInt(now) / 1000n, (BigInt(now) % 1000n) * 1000000n);
});
INSTANT_STATIC.set('now()Ljava/time/Instant;', (_self, _args, vm) => {
  const now = Date.now();
  return makeInstantFromParts(vm, BigInt(now) / 1000n, (BigInt(now) % 1000n) * 1000000n);
});
INSTANT_STATIC.set('ofEpochSecond(J)Ljava/time/Instant;', (_self, [seconds], vm) =>
  makeInstantFromParts(vm, seconds, 0n));
INSTANT_STATIC.set('ofEpochSecond(JJ)Ljava/time/Instant;', (_self, [seconds, nanoAdjustment], vm) =>
  makeInstantFromParts(vm, seconds, nanoAdjustment));
INSTANT_STATIC.set('ofEpochMilli(J)Ljava/time/Instant;', (_self, [milli], vm) =>
  makeInstantFromParts(vm, BigInt(milli) / 1000n, (BigInt(milli) % 1000n) * 1000000n));
INSTANT_STATIC.set('from(Ljava/time/temporal/TemporalAccessor;)Ljava/time/Instant;', (_self, [accessor], vm) => {
  const peer = accessor?.$peer;
  if (peer && peer.epochSecond !== undefined && peer.nano !== undefined) {
    return makeInstantFromParts(vm, peer.epochSecond, peer.nano);
  }
  if (peer && peer.epochMilli !== undefined) {
    return makeInstantFromParts(vm, BigInt(peer.epochMilli) / 1000n, (BigInt(peer.epochMilli) % 1000n) * 1000000n);
  }
  vm.throwException('Ljava/time/DateTimeException;', 'Unable to obtain Instant');
});
INSTANT_STATIC.set('parse(Ljava/lang/CharSequence;)Ljava/time/Instant;', (_self, [text], vm) => {
  const value = jsString(text).trim();
  const match = /^([+-]?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) vm.throwException('Ljava/time/format/DateTimeParseException;', `Text '${value}' could not be parsed`);
  const [, year, month, day, hour, minute, second = '0', fraction = '', zone] = match;
  let offsetSeconds = 0;
  if (zone !== 'Z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    offsetSeconds = sign * (parseInt(digits.slice(0, 2), 10) * 3600 + parseInt(digits.slice(2), 10) * 60);
  }
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  const seconds = BigInt(Math.floor(utc / 1000)) - BigInt(offsetSeconds);
  const nano = BigInt(fraction.padEnd(9, '0') || '0');
  return makeInstantFromParts(vm, seconds, nano);
});

const VALUE_RANGE_METHODS = JAVA_CORE_CLASSES['Ljava/time/temporal/ValueRange;'].methods;
const VALUE_RANGE_STATIC = JAVA_CORE_CLASSES['Ljava/time/temporal/ValueRange;'].staticMethods;
VALUE_RANGE_STATIC.set('of(JJJ)Ljava/time/temporal/ValueRange;', (_self, [minimum, maximum, smallestMaximum], vm) => {
  if (BigInt(minimum) > BigInt(maximum)) vm.throwException('Ljava/lang/IllegalArgumentException;', 'minimum > maximum');
  return makeValueRange(vm, minimum, maximum, minimum, smallestMaximum);
});
VALUE_RANGE_METHODS.set('checkValidValue(JLjava/time/temporal/TemporalField;)J', (self, [value, field], vm) => {
  const number = BigInt(value);
  if (number < BigInt(self.minimum ?? 0n) || number > BigInt(self.maximum ?? 0n)) {
    vm.throwException('Ljava/time/DateTimeException;',
      `Invalid value for ${temporalFieldId(field)}: ${number}`);
  }
  return number;
});
VALUE_RANGE_METHODS.set('checkValidIntValue(JLjava/time/temporal/TemporalField;)I', (self, [value, field], vm) => {
  const number = BigInt(value);
  if (number < BigInt(self.minimum ?? 0n) || number > BigInt(self.maximum ?? 0n)
    || number < -2147483648n || number > 2147483647n) {
    vm.throwException('Ljava/time/DateTimeException;',
      `Invalid value for ${temporalFieldId(field)}: ${number}`);
  }
  return Number(number);
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;'].methods.set(
  '<init>(Ljava/util/concurrent/locks/ReentrantReadWriteLock;)V', (self, [parent]) => {
    self.parent = parent ?? null;
    self.holdCount = 0;
    self.held = false;
  });
JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;'].methods.set(
  '<init>(Ljava/util/concurrent/locks/ReentrantReadWriteLock;)V', (self, [parent]) => {
    self.parent = parent ?? null;
    self.holdCount = 0;
    self.held = false;
  });

/* ===== Android 宿主补全：SparseArray / StorageManager / MediaStore / PreferenceManager ===== */

const SPARSE_METHODS = JAVA_CORE_CLASSES['Landroid/util/SparseArray;'].methods;

function sparseSortedKeys(self) {
  if (!(self.entries instanceof Map)) self.entries = new Map();
  return Array.from(self.entries.keys()).sort((left, right) => left - right);
}

SPARSE_METHODS.set('<init>(I)V', (self) => {
  self.entries = new Map();
});
SPARSE_METHODS.set('contains(I)Z', (self, [key]) => (self.entries.has(key | 0) ? 1 : 0));
SPARSE_METHODS.set('set(ILjava/lang/Object;)V', (self, [key, value]) => {
  self.entries.set(key | 0, value);
});
SPARSE_METHODS.set('setValueAt(ILjava/lang/Object;)V', (self, [index, value]) => {
  const keys = sparseSortedKeys(self);
  const position = toInt(index);
  if (position >= 0 && position < keys.length) self.entries.set(keys[position], value);
});
SPARSE_METHODS.set('append(ILjava/lang/Object;)V', (self, [key, value]) => {
  self.entries.set(key | 0, value);
});
SPARSE_METHODS.set('removeAtRange(II)V', (self, [index, size]) => {
  const keys = sparseSortedKeys(self);
  const start = toInt(index);
  const count = toInt(size);
  for (let i = start; i < start + count && i < keys.length; i++) self.entries.delete(keys[i]);
});
SPARSE_METHODS.set('contentEquals(Landroid/util/SparseArray;)Z', (self, [other], vm) => {
  if (!other || self.entries.size !== other.$peer?.entries?.size) return 0;
  const otherEntries = other.$peer?.entries;
  if (!(otherEntries instanceof Map)) return 0;
  for (const [key, value] of self.entries) {
    if (!otherEntries.has(key) || !valuesEqual(value, otherEntries.get(key), vm)) return 0;
  }
  return 1;
});
SPARSE_METHODS.set('contentHashCode()I', (self) => {
  let result = 0;
  for (const key of sparseSortedKeys(self)) {
    result = (Math.imul(result, 31) + (key | 0)) | 0;
    const value = self.entries.get(key);
    result = (Math.imul(result, 31) + (value === null || value === undefined ? 0 : hashCode(value))) | 0;
  }
  return result;
});

const STORAGE_MANAGER_METHODS = JAVA_CORE_CLASSES['Landroid/os/storage/StorageManager;'].methods;

function storageManagerState(self) {
  if (!(self.obbs instanceof Map)) self.obbs = new Map();
  if (!Array.isArray(self.volumeCallbacks)) self.volumeCallbacks = [];
  if (!(self.allocatedBytes instanceof Map)) self.allocatedBytes = new Map();
  if (!(self.cacheGroups instanceof Set)) self.cacheGroups = new Set();
  if (!(self.cacheTombstones instanceof Set)) self.cacheTombstones = new Set();
  return self;
}

function storageCacheUsage() {
  let total = 0;
  for (const [path, bytes] of VIRTUAL_FS.files) {
    if (path.startsWith('/data/cache') || path.startsWith('/storage/emulated/0/Android/data')) {
      total += bytes?.length || 0;
    }
  }
  return total;
}

function storageQuotaBytes(self) {
  storageManagerState(self);
  return 256 * 1024 * 1024;
}

STORAGE_MANAGER_METHODS.set('registerStorageVolumeCallback(Ljava/util/concurrent/Executor;Landroid/os/storage/StorageManager$StorageVolumeCallback;)V',
  (self, [executor, callback]) => {
    storageManagerState(self).volumeCallbacks.push({ executor, callback });
  });
STORAGE_MANAGER_METHODS.set('unregisterStorageVolumeCallback(Landroid/os/storage/StorageManager$StorageVolumeCallback;)V',
  (self, [callback]) => {
    const state = storageManagerState(self);
    state.volumeCallbacks = state.volumeCallbacks.filter((entry) => entry.callback !== callback);
  });
STORAGE_MANAGER_METHODS.set('mountObb(Ljava/lang/String;Ljava/lang/String;Landroid/os/storage/OnObbStateChangeListener;)Z',
  (self, [rawPath, key, listener], vm) => {
    const state = storageManagerState(self);
    const path = String(rawPath ?? '');
    if (!path) return false;
    state.obbs.set(path, { mounted: true, key: key ?? null });
    if (listener) {
      try {
        vm.invokeInterface(listener, 'onObbStateChange', '(Ljava/lang/String;I)V', [path, 1]);
      } catch (_error) {
        // 监听器异常不影响挂载结果。
      }
    }
    return true;
  });
STORAGE_MANAGER_METHODS.set('unmountObb(Ljava/lang/String;ZLandroid/os/storage/OnObbStateChangeListener;)Z',
  (self, [rawPath, force, listener], vm) => {
    const state = storageManagerState(self);
    const path = String(rawPath ?? '');
    if (!state.obbs.has(path)) return false;
    state.obbs.delete(path);
    if (listener) {
      try {
        vm.invokeInterface(listener, 'onObbStateChange', '(Ljava/lang/String;I)V', [path, 0]);
      } catch (_error) {
        // 同上。
      }
    }
    return true;
  });
STORAGE_MANAGER_METHODS.set('isObbMounted(Ljava/lang/String;)Z', (self, [rawPath]) => {
  const state = storageManagerState(self);
  return state.obbs.get(String(rawPath ?? ''))?.mounted ? 1 : 0;
});
STORAGE_MANAGER_METHODS.set('getMountedObbPath(Ljava/lang/String;)Ljava/lang/String;', (self, [rawPath]) => {
  const path = String(rawPath ?? '');
  const state = storageManagerState(self);
  return state.obbs.get(path)?.mounted ? path : null;
});
STORAGE_MANAGER_METHODS.set('getUuidForPath(Ljava/io/File;)Ljava/util/UUID;', (_self, [file], vm) => {
  const path = VIRTUAL_FS.normalize(filePathOf(file) || '/');
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let i = 0; i < path.length; i++) {
    first = Math.imul(first ^ path.charCodeAt(i), 16777619);
    second = Math.imul(second + path.charCodeAt(i), 2246822519);
  }
  const hex = (value, length) => (value >>> 0).toString(16).padStart(length, '0').slice(-length);
  const text = `${hex(first, 8)}-${hex(second >>> 16, 4)}-4${hex(second, 3)}-${hex(first >>> 8, 4)}-${hex(first, 4)}${hex(second, 8)}`;
  const definition = vm.registry.resolve('Ljava/util/UUID;')?.nativeDef;
  return definition.staticMethods.get('fromString(Ljava/lang/String;)Ljava/util/UUID;')(null, [text], vm);
});
STORAGE_MANAGER_METHODS.set('isAllocationSupported(Ljava/io/FileDescriptor;)Z', () => 1);
STORAGE_MANAGER_METHODS.set('getStorageVolume(Landroid/net/Uri;)Landroid/os/storage/StorageVolume;', (_self, [uri], vm) => {
  const parts = uri?.$peer ?? {};
  const path = parts.$path ?? '/';
  const match = storageVolumePaths()
    .filter((volume) => path === volume || String(path).startsWith(`${volume}/`))
    .sort((left, right) => right.length - left.length)[0];
  if (match) return volumeForStoragePath(vm, match, { primary: match === '/storage/emulated/0' });
  return null;
});
STORAGE_MANAGER_METHODS.set('getRecentStorageVolumes()Ljava/util/List;', (_self, _args, vm) =>
  makeList(vm, storageVolumePaths().map((path, index) => volumeForStoragePath(vm, path, { primary: index === 0 }))));
STORAGE_MANAGER_METHODS.set('isEncrypted(Ljava/io/File;)Z', () => 0);
STORAGE_MANAGER_METHODS.set('openProxyFileDescriptor(ILandroid/os/ProxyFileDescriptorCallback;Landroid/os/Handler;)Landroid/os/ParcelFileDescriptor;',
  () => null);
STORAGE_MANAGER_METHODS.set('getCacheQuotaBytes(Ljava/util/UUID;)J', (self) => BigInt(storageQuotaBytes(self)));
STORAGE_MANAGER_METHODS.set('getCacheSizeBytes(Ljava/util/UUID;)J', () => BigInt(storageCacheUsage()));
STORAGE_MANAGER_METHODS.set('getAllocatableBytes(Ljava/util/UUID;)J', (self) => {
  const quota = storageQuotaBytes(self);
  const usage = storageCacheUsage();
  let allocated = 0;
  for (const bytes of storageManagerState(self).allocatedBytes.values()) allocated += bytes;
  return BigInt(Math.max(0, quota - usage - allocated));
});
STORAGE_MANAGER_METHODS.set('allocateBytes(Ljava/util/UUID;J)V', (self, [uuid, bytes], vm) => {
  const state = storageManagerState(self);
  const amount = Number(bytes);
  let allocated = 0;
  for (const value of state.allocatedBytes.values()) allocated += value;
  const available = storageQuotaBytes(self) - storageCacheUsage() - allocated;
  if (amount > available) {
    vm.throwException('Ljava/io/IOException;', 'Failed to allocate bytes');
  }
  state.allocatedBytes.set(String(uuid?.$peer?.text ?? uuid?.text ?? 'default'), amount);
});
STORAGE_MANAGER_METHODS.set('allocateBytes(Ljava/io/FileDescriptor;J)V', (self, [fd, bytes], vm) => {
  const state = storageManagerState(self);
  const amount = Number(bytes);
  let allocated = 0;
  for (const value of state.allocatedBytes.values()) allocated += value;
  if (amount > storageQuotaBytes(self) - storageCacheUsage() - allocated) {
    vm.throwException('Ljava/io/IOException;', 'Failed to allocate bytes');
  }
  state.allocatedBytes.set(`fd:${fd?.$peer?.fd ?? fd?.fd ?? 'anon'}`, amount);
});
STORAGE_MANAGER_METHODS.set('setCacheBehaviorGroup(Ljava/io/File;Z)V', (self, [file, enabled]) => {
  const state = storageManagerState(self);
  const path = VIRTUAL_FS.normalize(filePathOf(file) || '/');
  if (enabled) state.cacheGroups.add(path);
  else state.cacheGroups.delete(path);
});
STORAGE_MANAGER_METHODS.set('isCacheBehaviorGroup(Ljava/io/File;)Z', (self, [file]) => {
  const state = storageManagerState(self);
  return state.cacheGroups.has(VIRTUAL_FS.normalize(filePathOf(file) || '/')) ? 1 : 0;
});
STORAGE_MANAGER_METHODS.set('setCacheBehaviorTombstone(Ljava/io/File;Z)V', (self, [file, enabled]) => {
  const state = storageManagerState(self);
  const path = VIRTUAL_FS.normalize(filePathOf(file) || '/');
  if (enabled) state.cacheTombstones.add(path);
  else state.cacheTombstones.delete(path);
});
STORAGE_MANAGER_METHODS.set('isCacheBehaviorTombstone(Ljava/io/File;)Z', (self, [file]) => {
  const state = storageManagerState(self);
  return state.cacheTombstones.has(VIRTUAL_FS.normalize(filePathOf(file) || '/')) ? 1 : 0;
});
STORAGE_MANAGER_METHODS.set('isCheckpointSupported()Z', () => 0);

/* ===== StorageManager / VolumeInfo / DiskInfo / VolumeRecord：真实卷状态模型 ===== */

const STORAGE_VOLUME_TYPE = { PUBLIC: 0, PRIVATE: 1, EMULATED: 2, ASEC: 3, OBB: 4, STUB: 5 };
const STORAGE_VOLUME_STATE = {
  UNMOUNTED: 0, CHECKING: 1, MOUNTED: 2, MOUNTED_READ_ONLY: 3,
  FORMATTING: 4, EJECTING: 5, UNMOUNTABLE: 6, REMOVED: 7, BAD_REMOVAL: 8,
};
const STORAGE_VOLUME_STATE_NAMES = ['unmounted', 'checking', 'mounted', 'mounted_ro', 'formatting', 'ejecting', 'unmountable', 'removed', 'bad_removal'];
const STORAGE_VOLUME_STATE_DESCRIPTIONS = ['Unmounted', 'Checking', 'Mounted', 'Mounted read-only', 'Formatting', 'Ejecting', 'Unmountable', 'Removed', 'Bad removal'];
const STORAGE_DISK_FLAGS = { ADOPTABLE: 1, DEFAULT_PRIMARY: 2, SD: 4, USB: 8, STUB_VISIBLE: 64 };
const STORAGE_ENV_BROADCAST = {
  mounted: 'android.intent.action.MEDIA_MOUNTED',
  unmounted: 'android.intent.action.MEDIA_UNMOUNTED',
  removed: 'android.intent.action.MEDIA_REMOVED',
  bad_removal: 'android.intent.action.MEDIA_BAD_REMOVAL',
  unmountable: 'android.intent.action.MEDIA_UNMOUNTABLE',
  checking: 'android.intent.action.MEDIA_CHECKING',
  ejecting: 'android.intent.action.MEDIA_EJECT',
};
const STORAGE_UUID_DEFAULT_TEXT = '41217664-9172-527a-b3d5-edabb50a7d69';
const STORAGE_UUID_PRIMARY_PHYSICAL_TEXT = '0f95a519-dae7-5abf-9519-fbd6209e05fd';
const STORAGE_UUID_SYSTEM_TEXT = '5d258386-e60d-59e3-826d-0089cdd42cc0';
const STORAGE_EXTRA_STORAGE_VOLUME = 'android.os.storage.extra.STORAGE_VOLUME';

function storageUuidObject(vm, text) {
  if (text === null || text === undefined) return null;
  const definition = vm.registry.resolve('Ljava/util/UUID;')?.nativeDef;
  const factory = definition?.staticMethods?.get('fromString(Ljava/lang/String;)Ljava/util/UUID;');
  if (factory) return factory(null, [text], vm);
  const object = vm.allocateRawObject('Ljava/util/UUID;');
  object.$peer = { text };
  return object;
}

function storageUuidText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.$peer?.text === 'string') return value.$peer.text;
  return jsString(value);
}

/** StorageVolume.normalizeUuid：只做小写化，保留连字符。 */
function storageNormalizeUuid(value) {
  const text = storageUuidText(value);
  return text === null ? null : text.toLowerCase();
}

function storageUserHandle(vm, id) {
  const object = vm.allocateRawObject('Landroid/os/UserHandle;');
  object.$peer = { vm, id: id | 0 };
  return object;
}

function storageMakeDisk(vm, options = {}) {
  const object = vm.allocateRawObject('Landroid/os/storage/DiskInfo;');
  object.$peer = {
    id: String(options.id ?? 'disk:0'),
    flags: options.flags | 0,
    size: BigInt(options.size ?? 0),
    label: options.label ?? null,
    volumeCount: options.volumeCount | 0,
    sysPath: options.sysPath ?? null,
  };
  return object;
}

function storageMakeVolume(vm, options = {}) {
  const object = vm.allocateRawObject('Landroid/os/storage/VolumeInfo;');
  object.$peer = {
    id: String(options.id ?? 'private'),
    type: options.type | 0,
    disk: options.disk ?? null,
    partGuid: options.partGuid ?? null,
    mountFlags: options.mountFlags | 0,
    mountUserId: options.mountUserId | 0,
    state: options.state | 0,
    fsType: options.fsType ?? null,
    fsUuid: options.fsUuid ?? null,
    fsLabel: options.fsLabel ?? null,
    path: options.path ?? null,
    internalPath: options.internalPath ?? null,
  };
  return object;
}

function storageMakeRecord(vm, options = {}) {
  const object = vm.allocateRawObject('Landroid/os/storage/VolumeRecord;');
  object.$peer = {
    type: options.type | 0,
    fsUuid: String(options.fsUuid ?? ''),
    partGuid: options.partGuid ?? null,
    nickname: options.nickname ?? null,
    userFlags: options.userFlags | 0,
    createdMillis: BigInt(options.createdMillis ?? 0),
    lastSeenMillis: BigInt(options.lastSeenMillis ?? 0),
    lastTrimMillis: BigInt(options.lastTrimMillis ?? 0),
    lastBenchMillis: BigInt(options.lastBenchMillis ?? 0),
  };
  return object;
}

/** 与设备能力一致的存储模型：内部私有卷 + 模拟外部卷 + 一张可移除 SD 卡。 */
function storageModel(vm) {
  if (vm.$storageModel) return vm.$storageModel;
  const internalDisk = storageMakeDisk(vm, {
    id: 'disk:0',
    flags: STORAGE_DISK_FLAGS.DEFAULT_PRIMARY,
    size: 0n,
    sysPath: '/sys/block/sda',
    volumeCount: 2,
  });
  const sdDisk = storageMakeDisk(vm, {
    id: 'disk:1',
    flags: STORAGE_DISK_FLAGS.SD | STORAGE_DISK_FLAGS.ADOPTABLE | STORAGE_DISK_FLAGS.STUB_VISIBLE,
    size: BigInt(STORAGE_CAPACITY_FALLBACK.externalTotalBytes),
    label: 'SD card',
    sysPath: '/sys/block/mmcblk0',
    volumeCount: 1,
  });
  const privateVolume = storageMakeVolume(vm, {
    id: 'private',
    type: STORAGE_VOLUME_TYPE.PRIVATE,
    disk: internalDisk,
    state: STORAGE_VOLUME_STATE.MOUNTED,
    fsType: 'ext4',
    fsUuid: 'private',
    path: '/data',
    internalPath: '/data',
  });
  const emulatedVolume = storageMakeVolume(vm, {
    id: 'emulated',
    type: STORAGE_VOLUME_TYPE.EMULATED,
    disk: internalDisk,
    state: STORAGE_VOLUME_STATE.MOUNTED,
    fsType: 'sdcardfs',
    fsUuid: 'emulated',
    fsLabel: 'Internal shared storage',
    path: '/storage/emulated',
    internalPath: '/mnt/user/0/emulated',
    mountFlags: 1 | 2,
    mountUserId: 0,
  });
  const publicVolume = storageMakeVolume(vm, {
    id: 'public:1,1',
    type: STORAGE_VOLUME_TYPE.PUBLIC,
    disk: sdDisk,
    partGuid: null,
    state: STORAGE_VOLUME_STATE.MOUNTED,
    fsType: 'vfat',
    fsUuid: 'sdcard0',
    fsLabel: null,
    path: '/storage/sdcard0',
    internalPath: '/mnt/media_rw/sdcard0',
    mountFlags: 2,
    mountUserId: 0,
  });
  const volumes = new Map([
    [privateVolume.$peer.id, privateVolume],
    [emulatedVolume.$peer.id, emulatedVolume],
    [publicVolume.$peer.id, publicVolume],
  ]);
  const records = new Map([
    ['sdcard0', storageMakeRecord(vm, {
      type: STORAGE_VOLUME_TYPE.PUBLIC,
      fsUuid: 'sdcard0',
      userFlags: 3,
    })],
  ]);
  const model = {
    disks: new Map([[internalDisk.$peer.id, internalDisk], [sdDisk.$peer.id, sdDisk]]),
    volumes,
    records,
    listeners: [],
    primaryStorageUuid: 'primary_physical',
    massStorageEnabled: false,
    usbMassStorageConnected: true,
    userKeys: new Map([[0, { unlocked: true, prepared: true, ephemeral: false }]]),
    blockedIo: new Map(),
    quotaTypes: new Map(),
    proxyMounts: new Map(),
    proxyMountId: 0,
  };
  vm.$storageModel = model;
  return model;
}

function storageVolumeById(vm, id) {
  return storageModel(vm).volumes.get(String(id ?? '')) ?? null;
}

function storageVolumeForPath(vm, path) {
  const normalized = VIRTUAL_FS.normalize(path || '/');
  let best = null;
  let bestLength = -1;
  for (const volume of storageModel(vm).volumes.values()) {
    const volumePath = volume.$peer.path;
    if (!volumePath) continue;
    const root = VIRTUAL_FS.normalize(volumePath);
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      if (root.length > bestLength) {
        best = volume;
        bestLength = root.length;
      }
    }
  }
  return best;
}

function storageDiskDescription(peer) {
  const flags = peer?.flags | 0;
  const label = peer?.label;
  const interesting = !!label && !/^sdcard$/i.test(label);
  if (flags & STORAGE_DISK_FLAGS.SD) return interesting ? `SD card ${label}` : 'SD card';
  if (flags & STORAGE_DISK_FLAGS.USB) return interesting ? `USB drive ${label}` : 'USB drive';
  return label || null;
}

function storageDiskShortDescription(peer) {
  const flags = peer?.flags | 0;
  if (flags & STORAGE_DISK_FLAGS.SD) return 'SD card';
  if (flags & STORAGE_DISK_FLAGS.USB) return 'USB drive';
  return null;
}

function storageVolumeDescription(vm, peer) {
  const id = String(peer?.id ?? '');
  if (id === 'private' || id.startsWith('emulated')) return 'Internal shared storage';
  if (peer?.fsLabel) return peer.fsLabel;
  const disk = peer?.disk;
  if (disk) return storageDiskDescription(disk.$peer ?? disk);
  return null;
}

/** 把 VolumeInfo 投影成 StorageVolume（buildStorageVolume / 回调都用同一套字段）。 */
function storageVolumeFromInfo(vm, volume, userId) {
  if (!volume) return null;
  const peer = volume.$peer ?? volume;
  const type = peer.type | 0;
  const emulated = type === STORAGE_VOLUME_TYPE.EMULATED;
  const uid = userId === null || userId === undefined ? (peer.mountUserId | 0) : (userId | 0);
  let path = peer.path;
  let internalPath = peer.internalPath;
  if (emulated) {
    const root = path ? VIRTUAL_FS.normalize(path) : '/storage/emulated';
    path = `${root}/${uid}`;
    internalPath = `/mnt/user/${uid}/emulated`;
  }
  const fsUuid = storageNormalizeUuid(peer.fsUuid);
  return makeStorageVolume(vm, path || '/', {
    id: emulated ? `emulated:${uid}` : (peer.fsUuid || peer.id),
    uuid: fsUuid,
    internalPath,
    primary: (peer.mountFlags & 1) !== 0,
    removable: type === STORAGE_VOLUME_TYPE.PUBLIC || type === STORAGE_VOLUME_TYPE.STUB,
    emulated,
    description: storageVolumeDescription(vm, peer),
    state: STORAGE_VOLUME_STATE_NAMES[peer.state | 0] ?? 'mounted',
    allowMassStorage: type === STORAGE_VOLUME_TYPE.PUBLIC,
    maxFileSize: 0n,
    owner: type === STORAGE_VOLUME_TYPE.PUBLIC ? storageUserHandle(vm, uid) : null,
    fsType: peer.fsType ?? null,
    fsLabel: peer.fsLabel ?? null,
  });
}

function storageStateName(state) {
  return STORAGE_VOLUME_STATE_NAMES[toInt(state)] ?? null;
}

function storageParcelPush(parcel, kind, payload) {
  const peer = parcel?.$peer ?? parcel;
  if (!peer) return;
  if (!Array.isArray(peer.written)) peer.written = [];
  peer.written.push({ kind, ...payload });
}

function storageParcelLast(parcel, kind) {
  const peer = parcel?.$peer ?? parcel;
  const written = Array.isArray(peer?.written) ? peer.written : [];
  for (let i = written.length - 1; i >= 0; i--) {
    if (written[i]?.kind === kind) return written[i];
  }
  return null;
}

function storageIntent(vm, action) {
  const object = vm.allocateRawObject('Landroid/content/Intent;');
  object.$peer = {
    vm,
    action: action ?? null,
    component: null,
    className: null,
    packageName: null,
    data: null,
    type: null,
    identifier: null,
    categories: [],
    selector: null,
    clipData: null,
    sourceBounds: null,
    extras: new Map(),
    flags: 0,
  };
  return object;
}

function storageUri(vm, text) {
  const object = vm.allocateRawObject('Landroid/net/Uri;');
  object.$peer = {
    $value: String(text ?? ''),
    $scheme: 'content',
    $authority: 'com.android.externalstorage.documents',
    $userInfo: null,
    $host: 'com.android.externalstorage.documents',
    $port: -1,
    $path: String(text ?? ''),
    $query: null,
    $fragment: null,
    $opaque: false,
    $ssp: null,
  };
  return object;
}

/** 从卷状态变更同步派发给 StorageEventListener / StorageVolumeCallback。 */
function storageNotifyVolume(vm, self, volume, oldState, newState) {
  const peer = volume.$peer ?? volume;
  const oldPath = peer.path ?? '';
  const oldName = storageStateName(oldState);
  const newName = storageStateName(newState);
  const model = storageModel(vm);
  for (const listener of [...model.listeners]) {
    try {
      vm.invokeInterface(listener, 'onVolumeStateChanged',
        '(Landroid/os/storage/VolumeInfo;II)V', [volume, oldState | 0, newState | 0]);
      if (oldPath && oldName && newName) {
        vm.invokeInterface(listener, 'onStorageStateChanged',
          '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', [oldPath, oldName, newName]);
      }
    } catch (_error) {
      // 监听器异常不影响卷状态本身。
    }
  }
  const callbacks = Array.isArray(self?.volumeCallbacks) ? [...self.volumeCallbacks] : [];
  if (callbacks.length) {
    const projected = storageVolumeFromInfo(vm, volume);
    for (const entry of callbacks) {
      if (!entry?.callback) continue;
      try {
        vm.invokeInterface(entry.callback, 'onVolumeStateChanged',
          '(Landroid/os/storage/StorageVolume;)V', [projected]);
      } catch (_error) {
        // 同上。
      }
    }
  }
}

function storageSetVolumeState(vm, self, volume, nextState) {
  const peer = volume?.$peer ?? volume;
  if (!peer) return false;
  const oldState = peer.state | 0;
  if (oldState === (nextState | 0)) return true;
  peer.state = nextState | 0;
  storageNotifyVolume(vm, self, volume, oldState, nextState | 0);
  return true;
}

function storagePermissionGranted(permission, pid, uid) {
  if (!permission) return true;
  if ((pid | 0) === 0 || (uid | 0) === 0 || (uid | 0) === 1000) return true;
  return true;
}

function storageManifestApplication(vm) {
  return vm.apk?.manifest?.findChild?.('application') || null;
}

function storageManifestBoolean(application, name) {
  const raw = application?.getAttribute?.(name);
  if (raw === null || raw === undefined || raw === '') return false;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw === 'true';
  if (raw.value !== undefined) return raw.value === true || raw.value === 'true';
  return false;
}

function storageManifestText(application, name) {
  const raw = application?.getAttribute?.(name);
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'object') return String(raw.stringValue ?? raw.value ?? '');
  return '';
}

function storageLowBytesForPath(path) {
  const total = storageCapacityForPath(path).totalBytes;
  return Math.min(Math.max(Math.round(total * 0.1), 500 * 1024 * 1024), 5 * 1024 * 1024 * 1024);
}

function storageTranslateAppToSystem(path) {
  const normalized = VIRTUAL_FS.normalize(path || '/');
  const match = /^\/storage\/emulated\/(\d+)\/Android\/(data|media|obb)\/([^/]+)(\/.*)?$/.exec(normalized);
  if (!match) return normalized;
  const [, userId, kind, pkg, rest] = match;
  return kind === 'data' ? `/mnt/user/${userId}/${pkg}${rest || ''}` : `/mnt/user/${userId}/${pkg}/${kind}${rest || ''}`;
}

function storageTranslateSystemToApp(path) {
  const normalized = VIRTUAL_FS.normalize(path || '/');
  const dataMatch = /^\/mnt\/user\/(\d+)\/([^/]+)(\/.*)?$/.exec(normalized);
  if (dataMatch) {
    const [, userId, pkg, rest] = dataMatch;
    return `/storage/emulated/${userId}/Android/data/${pkg}${rest || ''}`;
  }
  return normalized;
}

/* ---- VolumeInfo：真实字段 + Parcelable ---- */

JAVA_CORE_CLASSES['Landroid/os/storage/VolumeInfo;'] = nativeDef('Landroid/os/storage/VolumeInfo;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/os/Parcelable;'],
  methods: {
    '<init>(Ljava/lang/String;ILandroid/os/storage/DiskInfo;Ljava/lang/String;)V': (self, [id, type, disk, partGuid]) => {
      self.id = jsString(id);
      self.type = toInt(type);
      self.disk = disk ?? null;
      self.partGuid = partGuid ?? null;
      if (self.mountFlags === undefined) self.mountFlags = 0;
      if (self.mountUserId === undefined) self.mountUserId = 0;
      if (self.state === undefined) self.state = STORAGE_VOLUME_STATE.UNMOUNTED;
      if (self.fsType === undefined) self.fsType = null;
      if (self.fsUuid === undefined) self.fsUuid = null;
      if (self.fsLabel === undefined) self.fsLabel = null;
      if (self.path === undefined) self.path = null;
      if (self.internalPath === undefined) self.internalPath = null;
    },
    '<init>(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const data = storageParcelLast(parcel, 'VolumeInfo');
      if (!data) return;
      Object.assign(self, data.fields);
    },
    '<init>(Landroid/os/storage/VolumeInfo;)V': (self, [other]) => {
      const peer = other?.$peer ?? other;
      if (peer) Object.assign(self, peer);
    },
    'getId()Ljava/lang/String;': (self) => self.id ?? null,
    'getDisk()Landroid/os/storage/DiskInfo;': (self) => self.disk ?? null,
    'getDiskId()Ljava/lang/String;': (self) => self.disk?.$peer?.id ?? self.disk?.peer?.id ?? null,
    'getType()I': (self) => self.type | 0,
    'getState()I': (self) => self.state | 0,
    'getStateDescription()I': (self) => self.state | 0,
    'getFsUuid()Ljava/lang/String;': (self) => self.fsUuid ?? null,
    'getNormalizedFsUuid()Ljava/lang/String;': (self) => storageNormalizeUuid(self.fsUuid),
    'getMountUserId()I': (self) => self.mountUserId | 0,
    'getDescription()Ljava/lang/String;': (self, _args, vm) => storageVolumeDescription(vm, self),
    'isMountedReadable()Z': (self) =>
      ((self.state | 0) === STORAGE_VOLUME_STATE.MOUNTED || (self.state | 0) === STORAGE_VOLUME_STATE.MOUNTED_READ_ONLY ? 1 : 0),
    'isMountedWritable()Z': (self) => ((self.state | 0) === STORAGE_VOLUME_STATE.MOUNTED ? 1 : 0),
    'isPrimary()Z': (self) => ((self.mountFlags & 1) !== 0 ? 1 : 0),
    'isPrimaryPhysical()Z': (self) =>
      ((self.type | 0) === STORAGE_VOLUME_TYPE.PUBLIC && (self.mountFlags & 1) !== 0 ? 1 : 0),
    'isVisible()Z': (self) => ((self.mountFlags & 2) !== 0 ? 1 : 0),
    'isVisibleForUser(I)Z': (self, [userId]) => {
      if ((self.mountFlags & 2) === 0) return 0;
      if ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return (self.mountUserId | 0) === (userId | 0) ? 1 : 0;
      return 1;
    },
    'isPrimaryEmulatedForUser(I)Z': (self, [userId]) =>
      ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED && (self.mountFlags & 1) !== 0
        && (self.mountUserId | 0) === (userId | 0) ? 1 : 0),
    'isVisibleForRead(I)Z': (self, [userId]) => {
      if ((self.mountFlags & 2) === 0) return 0;
      if ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return (self.mountUserId | 0) === (userId | 0) ? 1 : 0;
      return 1;
    },
    'isVisibleForWrite(I)Z': (self, [userId]) => {
      if ((self.mountFlags & 2) === 0) return 0;
      if ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return (self.mountUserId | 0) === (userId | 0) ? 1 : 0;
      return 1;
    },
    'getPath()Ljava/io/File;': (self, _args, vm) => (self.path ? vm.makeFile(self.path) : null),
    'getInternalPath()Ljava/io/File;': (self, _args, vm) => (self.internalPath ? vm.makeFile(self.internalPath) : null),
    'getPathForUser(I)Ljava/io/File;': (self, [userId], vm) => {
      if (!self.path) return null;
      if ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return vm.makeFile(joinPaths(self.path, String(userId | 0)));
      return vm.makeFile(self.path);
    },
    'getInternalPathForUser(I)Ljava/io/File;': (self, [userId], vm) => {
      if (!self.internalPath) return null;
      if ((self.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return vm.makeFile(joinPaths(self.internalPath, String(userId | 0)));
      return vm.makeFile(self.internalPath);
    },
    'buildStorageVolume(Landroid/content/Context;IZ)Landroid/os/storage/StorageVolume;': (self, [_context, userId, _shared], vm) =>
      storageVolumeFromInfo(vm, self.$object ?? self, userId),
    'buildBrowseIntent()Landroid/content/Intent;': (self, _args, vm) => storageBrowseIntent(vm, self, 0),
    'buildBrowseIntentForUser(I)Landroid/content/Intent;': (self, [userId], vm) => storageBrowseIntent(vm, self, userId),
    'toString()Ljava/lang/String;': (self) => `VolumeInfo{${self.id ?? ''}}`,
    'dump(Lcom/android/internal/util/IndentingPrintWriter;)V': (self, [writer], vm) => {
      const text = `VolumeInfo{${self.id ?? ''}:${storageStateName(self.state) ?? 'unmounted'}}`;
      try {
        vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [text]);
      } catch (_error) {
        // 输出目标不可用时忽略。
      }
    },
    'clone()Ljava/lang/Object;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/os/storage/VolumeInfo;');
      object.$peer = { ...self };
      return object;
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const peer = other?.$peer ?? other;
      if (!peer) return 0;
      return (peer.id === self.id && (peer.type | 0) === (self.type | 0) ? 1 : 0);
    },
    'hashCode()I': (self) => hashCode(self.id ?? ''),
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      storageParcelPush(parcel, 'VolumeInfo', {
        fields: {
          id: self.id ?? null,
          type: self.type | 0,
          disk: self.disk ?? null,
          partGuid: self.partGuid ?? null,
          mountFlags: self.mountFlags | 0,
          mountUserId: self.mountUserId | 0,
          state: self.state | 0,
          fsType: self.fsType ?? null,
          fsUuid: self.fsUuid ?? null,
          fsLabel: self.fsLabel ?? null,
          path: self.path ?? null,
          internalPath: self.internalPath ?? null,
        },
      });
    },
  },
  staticMethods: {
    'getEnvironmentForState(I)Ljava/lang/String;': (_self, [state]) => storageStateName(state),
    'getBroadcastForEnvironment(Ljava/lang/String;)Ljava/lang/String;': (_self, [env]) =>
      STORAGE_ENV_BROADCAST[jsString(env)] ?? null,
    'getBroadcastForState(I)Ljava/lang/String;': (_self, [state]) =>
      STORAGE_ENV_BROADCAST[storageStateName(state)] ?? null,
    'getDescriptionComparator()Ljava/util/Comparator;': (_self, _args, vm) =>
      makeComparator(vm, (left, right) => compareComparables(vm,
        storageVolumeDescription(vm, left?.$peer ?? left),
        storageVolumeDescription(vm, right?.$peer ?? right))),
    'buildStableMtpStorageId(Ljava/lang/String;)I': (_self, [uuid]) => {
      const text = jsString(uuid);
      if (!text) return 0;
      let hash = 0;
      for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
      hash = (hash & 0xffff) | 0x00010000;
      return hash === 0x00010000 ? 0x00010001 : hash;
    },
  },
});

function storageBrowseIntent(vm, peer, userId) {
  const intent = storageIntent(vm, 'android.intent.action.VIEW');
  const uuid = peer.fsUuid || 'primary';
  const path = `/root/${uuid}`;
  intent.$peer.data = storageUri(vm, `content://com.android.externalstorage.documents${path}`);
  intent.$peer.flags = 0x10000000;
  intent.$peer.userId = userId | 0;
  return intent;
}

/* ---- DiskInfo ---- */

JAVA_CORE_CLASSES['Landroid/os/storage/DiskInfo;'] = nativeDef('Landroid/os/storage/DiskInfo;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/os/Parcelable;'],
  methods: {
    '<init>(Ljava/lang/String;I)V': (self, [id, flags]) => {
      self.id = jsString(id);
      self.flags = toInt(flags);
      if (self.size === undefined) self.size = 0n;
      if (self.label === undefined) self.label = null;
      if (self.volumeCount === undefined) self.volumeCount = 0;
      if (self.sysPath === undefined) self.sysPath = null;
    },
    '<init>(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const data = storageParcelLast(parcel, 'DiskInfo');
      if (data) Object.assign(self, data.fields);
    },
    'getId()Ljava/lang/String;': (self) => self.id ?? null,
    'getDescription()Ljava/lang/String;': (self) => storageDiskDescription(self),
    'getShortDescription()Ljava/lang/String;': (self) => storageDiskShortDescription(self),
    'isAdoptable()Z': (self) => ((self.flags & STORAGE_DISK_FLAGS.ADOPTABLE) !== 0 ? 1 : 0),
    'isDefaultPrimary()Z': (self) => ((self.flags & STORAGE_DISK_FLAGS.DEFAULT_PRIMARY) !== 0 ? 1 : 0),
    'isSd()Z': (self) => ((self.flags & STORAGE_DISK_FLAGS.SD) !== 0 ? 1 : 0),
    'isUsb()Z': (self) => ((self.flags & STORAGE_DISK_FLAGS.USB) !== 0 ? 1 : 0),
    'isStubVisible()Z': (self) => ((self.flags & STORAGE_DISK_FLAGS.STUB_VISIBLE) !== 0 ? 1 : 0),
    'toString()Ljava/lang/String;': (self) => `DiskInfo{${self.id ?? ''}}`,
    'dump(Lcom/android/internal/util/IndentingPrintWriter;)V': (self, [writer], vm) => {
      try {
        vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [`DiskInfo{${self.id ?? ''}}`]);
      } catch (_error) {
        // 同上。
      }
    },
    'clone()Ljava/lang/Object;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/os/storage/DiskInfo;');
      object.$peer = { ...self };
      return object;
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => ((other?.$peer ?? other)?.id === self.id ? 1 : 0),
    'hashCode()I': (self) => hashCode(self.id ?? ''),
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      storageParcelPush(parcel, 'DiskInfo', {
        fields: {
          id: self.id ?? null,
          flags: self.flags | 0,
          size: self.size ?? 0n,
          label: self.label ?? null,
          volumeCount: self.volumeCount | 0,
          sysPath: self.sysPath ?? null,
        },
      });
    },
  },
});

/* ---- VolumeRecord ---- */

JAVA_CORE_CLASSES['Landroid/os/storage/VolumeRecord;'] = nativeDef('Landroid/os/storage/VolumeRecord;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Landroid/os/Parcelable;'],
  methods: {
    '<init>(ILjava/lang/String;)V': (self, [type, fsUuid]) => {
      self.type = toInt(type);
      self.fsUuid = jsString(fsUuid);
      if (self.partGuid === undefined) self.partGuid = null;
      if (self.nickname === undefined) self.nickname = null;
      if (self.userFlags === undefined) self.userFlags = 0;
      if (self.createdMillis === undefined) self.createdMillis = 0n;
      if (self.lastSeenMillis === undefined) self.lastSeenMillis = 0n;
      if (self.lastTrimMillis === undefined) self.lastTrimMillis = 0n;
      if (self.lastBenchMillis === undefined) self.lastBenchMillis = 0n;
    },
    '<init>(Landroid/os/Parcel;)V': (self, [parcel]) => {
      const data = storageParcelLast(parcel, 'VolumeRecord');
      if (data) Object.assign(self, data.fields);
    },
    'getType()I': (self) => self.type | 0,
    'getFsUuid()Ljava/lang/String;': (self) => self.fsUuid ?? null,
    'getNormalizedFsUuid()Ljava/lang/String;': (self) => storageNormalizeUuid(self.fsUuid),
    'getNickname()Ljava/lang/String;': (self) => self.nickname ?? null,
    'isInited()Z': (self) => ((self.userFlags & 1) !== 0 ? 1 : 0),
    'isSnoozed()Z': (self) => ((self.userFlags & 2) !== 0 ? 1 : 0),
    'buildStorageVolume(Landroid/content/Context;)Landroid/os/storage/StorageVolume;': (self, _args, vm) =>
      makeStorageVolume(vm, '/storage/sdcard0', {
        id: self.fsUuid,
        uuid: storageNormalizeUuid(self.fsUuid),
        description: self.nickname || 'SD card',
        removable: true,
        emulated: false,
        fsLabel: self.nickname ?? null,
      }),
    'dump(Lcom/android/internal/util/IndentingPrintWriter;)V': (self, [writer], vm) => {
      try {
        vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [`VolumeRecord{${self.fsUuid ?? ''}}`]);
      } catch (_error) {
        // 同上。
      }
    },
    'clone()Ljava/lang/Object;': (self, _args, vm) => {
      const object = vm.allocateRawObject('Landroid/os/storage/VolumeRecord;');
      object.$peer = { ...self };
      return object;
    },
    'equals(Ljava/lang/Object;)Z': (self, [other]) => {
      const peer = other?.$peer ?? other;
      if (!peer) return 0;
      return (peer.type | 0) === (self.type | 0) && peer.fsUuid === self.fsUuid ? 1 : 0;
    },
    'hashCode()I': (self) => hashCode(self.fsUuid ?? ''),
    'describeContents()I': () => 0,
    'writeToParcel(Landroid/os/Parcel;I)V': (self, [parcel]) => {
      storageParcelPush(parcel, 'VolumeRecord', {
        fields: {
          type: self.type | 0,
          fsUuid: self.fsUuid ?? null,
          partGuid: self.partGuid ?? null,
          nickname: self.nickname ?? null,
          userFlags: self.userFlags | 0,
          createdMillis: self.createdMillis ?? 0n,
          lastSeenMillis: self.lastSeenMillis ?? 0n,
          lastTrimMillis: self.lastTrimMillis ?? 0n,
          lastBenchMillis: self.lastBenchMillis ?? 0n,
        },
      });
    },
  },
  staticFields: {
    'EXTRA_FS_UUID:Ljava/lang/String;': 'android.os.storage.extra.FS_UUID',
    'USER_FLAG_INITED:I': 1,
    'USER_FLAG_SNOOZED:I': 2,
  },
});

/* JDK 为 clone 生成了协变返回类型的桥接重载，这里指向同一实现。 */
JAVA_CORE_CLASSES['Landroid/os/storage/VolumeInfo;'].methods.set(
  'clone()Landroid/os/storage/VolumeInfo;',
  JAVA_CORE_CLASSES['Landroid/os/storage/VolumeInfo;'].methods.get('clone()Ljava/lang/Object;'));
JAVA_CORE_CLASSES['Landroid/os/storage/DiskInfo;'].methods.set(
  'clone()Landroid/os/storage/DiskInfo;',
  JAVA_CORE_CLASSES['Landroid/os/storage/DiskInfo;'].methods.get('clone()Ljava/lang/Object;'));
JAVA_CORE_CLASSES['Landroid/os/storage/VolumeRecord;'].methods.set(
  'clone()Landroid/os/storage/VolumeRecord;',
  JAVA_CORE_CLASSES['Landroid/os/storage/VolumeRecord;'].methods.get('clone()Ljava/lang/Object;'));

/* ---- StorageVolume 补全 ---- */

const STORAGE_VOLUME_METHODS = JAVA_CORE_CLASSES['Landroid/os/storage/StorageVolume;'].methods;

STORAGE_VOLUME_METHODS.set(
  '<init>(Ljava/lang/String;Ljava/io/File;Ljava/io/File;Ljava/lang/String;ZZZZJLandroid/os/UserHandle;Ljava/util/UUID;Ljava/lang/String;Ljava/lang/String;)V',
  (self, [id, path, internalPath, description, primary, removable, emulated, allowMassStorage,
    maxFileSize, owner, storageUuid, fsType, fsLabel]) => {
    self.id = jsString(id);
    self.path = VIRTUAL_FS.normalize(filePathOf(path) || '/storage/emulated/0');
    self.internalPath = filePathOf(internalPath) || self.path;
    self.description = jsString(description);
    self.primary = !!primary;
    self.removable = !!removable;
    self.emulated = !!emulated;
    self.allowMassStorage = !!allowMassStorage;
    self.maxFileSize = BigInt(maxFileSize ?? 0);
    self.owner = owner ?? null;
    self.storageUuid = storageUuid ?? null;
    self.uuid = storageUuidText(storageUuid);
    self.fsType = fsType ?? null;
    self.fsLabel = fsLabel ?? null;
  });
STORAGE_VOLUME_METHODS.set('getId()Ljava/lang/String;', (self) =>
  self.id ?? (self.emulated ? 'emulated:0' : (self.uuid ?? '')));
STORAGE_VOLUME_METHODS.set('getInternalPath()Ljava/lang/String;', (self) => self.internalPath ?? self.path ?? '');
STORAGE_VOLUME_METHODS.set('getDirectory()Ljava/io/File;', (self, _args, vm) => vm.makeFile(self.path ?? '/'));
STORAGE_VOLUME_METHODS.set('allowMassStorage()Z', (self) => (self.allowMassStorage ? 1 : 0));
STORAGE_VOLUME_METHODS.set('getMaxFileSize()J', (self) => BigInt(self.maxFileSize ?? 0));
STORAGE_VOLUME_METHODS.set('getOwner()Landroid/os/UserHandle;', (self) => self.owner ?? null);
STORAGE_VOLUME_METHODS.set('getStorageUuid()Ljava/util/UUID;', (self, _args, vm) => {
  const normalized = storageNormalizeUuid(self.storageUuid ?? self.uuid);
  if (!normalized || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized)) return null;
  return storageUuidObject(vm, normalized);
});
STORAGE_VOLUME_METHODS.set('getMediaStoreVolumeName()Ljava/lang/String;', (self) =>
  (self.primary ? 'external_primary' : storageNormalizeUuid(self.uuid)));
STORAGE_VOLUME_METHODS.set('normalizeUuid(Ljava/lang/String;)Ljava/lang/String;', (_self, [uuid]) =>
  storageNormalizeUuid(uuid));
STORAGE_VOLUME_METHODS.set('getNormalizedUuid()Ljava/lang/String;', (self) => storageNormalizeUuid(self.uuid));
STORAGE_VOLUME_METHODS.set('getFatVolumeId()I', (self) => {
  const raw = self.uuid === null || self.uuid === undefined ? null : String(self.uuid);
  if (!raw || raw.length !== 9) return -1;
  try {
    return Number.parseInt(raw.replace(/-/g, ''), 16) | 0;
  } catch (_error) {
    return -1;
  }
});
STORAGE_VOLUME_METHODS.set('getUserLabel()Ljava/lang/String;', (self) => self.userLabel ?? self.fsLabel ?? null);
STORAGE_VOLUME_METHODS.set('createAccessIntent(Ljava/lang/String;)Landroid/content/Intent;', (self, [directoryName], vm) => {
  const dir = jsString(directoryName);
  if (self.primary && dir) return null;
  const intent = storageIntent(vm, 'android.intent.action.OPEN_EXTERNAL_DIRECTORY');
  intent.$peer.extras.set(STORAGE_EXTRA_STORAGE_VOLUME, self.$object ?? self);
  if (dir) intent.$peer.extras.set('android.intent.extra.DIRECTORY_NAME', dir);
  return intent;
});
STORAGE_VOLUME_METHODS.set('createOpenDocumentTreeIntent()Landroid/content/Intent;', (self, _args, vm) => {
  const intent = storageIntent(vm, 'android.intent.action.OPEN_DOCUMENT_TREE');
  const name = self.primary ? 'primary' : storageNormalizeUuid(self.uuid);
  intent.$peer.extras.set('android.intent.extra.INITIAL_URI',
    storageUri(vm, `content://com.android.externalstorage.documents/root/${name ?? 'primary'}`));
  return intent;
});
STORAGE_VOLUME_METHODS.set('dump()Ljava/lang/String;', (self) => [
  `StorageVolume{`,
  `  mId=${self.id ?? ''}`,
  `  mPath=${self.path ?? ''}`,
  `  mDescription=${self.description ?? ''}`,
  `}`,
].join('\n'));
STORAGE_VOLUME_METHODS.set('dump(Lcom/android/internal/util/IndentingPrintWriter;)V', (self, [writer], vm) => {
  try {
    vm.invokeInterface(writer, 'println', '(Ljava/lang/String;)V', [`StorageVolume{${self.path ?? ''}}`]);
  } catch (_error) {
    // 同上。
  }
});
STORAGE_VOLUME_METHODS.set('equals(Ljava/lang/Object;)Z', (self, [other]) => {
  const peer = other?.$peer ?? other;
  if (!peer) return self === other ? 1 : 0;
  return ((peer.id ?? peer.path) === (self.id ?? self.path) ? 1 : 0);
});
STORAGE_VOLUME_METHODS.set('hashCode()I', (self) => hashCode(self.id ?? self.path ?? ''));
STORAGE_VOLUME_METHODS.set('describeContents()I', () => 0);
STORAGE_VOLUME_METHODS.set('writeToParcel(Landroid/os/Parcel;I)V', (self, [parcel]) => {
  storageParcelPush(parcel, 'StorageVolume', {
    fields: {
      id: self.id ?? null,
      path: self.path ?? null,
      internalPath: self.internalPath ?? null,
      description: self.description ?? null,
      primary: !!self.primary,
      removable: !!self.removable,
      emulated: !!self.emulated,
      allowMassStorage: !!self.allowMassStorage,
      maxFileSize: self.maxFileSize ?? 0n,
      owner: self.owner ?? null,
      uuid: self.uuid ?? null,
      fsType: self.fsType ?? null,
      fsLabel: self.fsLabel ?? null,
    },
  });
});
STORAGE_VOLUME_METHODS.set('getState()Ljava/lang/String;', (self) => self.state ?? 'mounted');
STORAGE_VOLUME_METHODS.set('getPath()Ljava/lang/String;', (self) => self.path ?? '');
STORAGE_VOLUME_METHODS.set('getPathFile()Ljava/io/File;', (self, _args, vm) => vm.makeFile(self.path ?? ''));
STORAGE_VOLUME_METHODS.set('getUuid()Ljava/lang/String;', (self) => self.uuid ?? null);
STORAGE_VOLUME_METHODS.set('getDescription()Ljava/lang/String;', (self) => self.description ?? '');
STORAGE_VOLUME_METHODS.set('getDescription(Landroid/content/Context;)Ljava/lang/String;', (self) => self.description ?? '');
STORAGE_VOLUME_METHODS.set('isPrimary()Z', (self) => (self.primary ? 1 : 0));
STORAGE_VOLUME_METHODS.set('isRemovable()Z', (self) => (self.removable ? 1 : 0));
STORAGE_VOLUME_METHODS.set('isEmulated()Z', (self) => (self.emulated ? 1 : 0));

/* ---- StorageManager 缺失方法补全 ---- */

const STORAGE_MANAGER_STATIC = JAVA_CORE_CLASSES['Landroid/os/storage/StorageManager;'].staticMethods;

STORAGE_MANAGER_METHODS.set('<init>(Landroid/content/Context;Landroid/os/Looper;)V', (self, [context, looper]) => {
  self.context = context ?? null;
  self.looper = looper ?? null;
  storageManagerState(self);
});
STORAGE_MANAGER_METHODS.set('registerListener(Landroid/os/storage/StorageEventListener;)V', (self, [listener], vm) => {
  const model = storageModel(vm);
  if (listener && !model.listeners.includes(listener)) model.listeners.push(listener);
});
STORAGE_MANAGER_METHODS.set('unregisterListener(Landroid/os/storage/StorageEventListener;)V', (self, [listener], vm) => {
  const model = storageModel(vm);
  model.listeners = model.listeners.filter((entry) => entry !== listener);
});
STORAGE_MANAGER_METHODS.set('enableUsbMassStorage()V', (self, _args, vm) => {
  const model = storageModel(vm);
  if (!model.usbMassStorageConnected) return;
  model.massStorageEnabled = true;
  for (const listener of [...model.listeners]) {
    try {
      vm.invokeInterface(listener, 'onUsbMassStorageConnectionChanged', '(Z)V', [true]);
    } catch (_error) {
      // 同上。
    }
  }
});
STORAGE_MANAGER_METHODS.set('disableUsbMassStorage()V', (self, _args, vm) => {
  storageModel(vm).massStorageEnabled = false;
});
STORAGE_MANAGER_METHODS.set('isUsbMassStorageConnected()Z', (self, _args, vm) =>
  (storageModel(vm).usbMassStorageConnected ? 1 : 0));
STORAGE_MANAGER_METHODS.set('isUsbMassStorageEnabled()Z', (self, _args, vm) =>
  (storageModel(vm).massStorageEnabled ? 1 : 0));
STORAGE_MANAGER_METHODS.set('getManageSpaceActivityIntent(Ljava/lang/String;I)Landroid/app/PendingIntent;',
  (_self, [packageName, requestCode], vm) => {
    const application = storageManifestApplication(vm);
    const manageSpace = storageManifestText(application, 'manageSpaceActivity');
    if (!manageSpace) return null;
    const intent = storageIntent(vm, 'android.os.storage.action.MANAGE_STORAGE');
    intent.$peer.packageName = jsString(packageName) || vm.packageName || '';
    intent.$peer.flags = 0x10000000;
    const pending = vm.allocateRawObject('Landroid/app/PendingIntent;');
    pending.$peer = { vm, intent, requestCode: requestCode | 0, flags: 0, type: 'activity' };
    return pending;
  });
STORAGE_MANAGER_METHODS.set('getDisks()Ljava/util/List;', (_self, _args, vm) =>
  makeList(vm, [...storageModel(vm).disks.values()]));
STORAGE_MANAGER_METHODS.set('findDiskById(Ljava/lang/String;)Landroid/os/storage/DiskInfo;', (_self, [id], vm) =>
  storageModel(vm).disks.get(jsString(id)) ?? null);
STORAGE_MANAGER_METHODS.set('findVolumeById(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', (_self, [id], vm) =>
  storageVolumeById(vm, jsString(id)));
STORAGE_MANAGER_METHODS.set('findVolumeByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', (_self, [uuid], vm) => {
  const wanted = storageNormalizeUuid(uuid);
  if (wanted === null) return null;
  for (const volume of storageModel(vm).volumes.values()) {
    if (storageNormalizeUuid(volume.$peer.fsUuid) === wanted) return volume;
  }
  return null;
});
STORAGE_MANAGER_METHODS.set('findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;', (_self, [uuid], vm) => {
  const wanted = storageNormalizeUuid(uuid);
  if (wanted === null) return null;
  for (const record of storageModel(vm).records.values()) {
    if (storageNormalizeUuid(record.$peer.fsUuid) === wanted) return record;
  }
  return null;
});
STORAGE_MANAGER_METHODS.set('findPrivateForEmulated(Landroid/os/storage/VolumeInfo;)Landroid/os/storage/VolumeInfo;',
  (_self, [volume], vm) => {
    const peer = volume?.$peer ?? volume;
    if (!peer) return null;
    if ((peer.type | 0) === STORAGE_VOLUME_TYPE.PRIVATE) return volume;
    if ((peer.type | 0) !== STORAGE_VOLUME_TYPE.EMULATED) return null;
    const disk = peer.disk?.$peer ?? peer.disk;
    if (!disk) return null;
    return (disk.flags & STORAGE_DISK_FLAGS.DEFAULT_PRIMARY) !== 0 ? storageVolumeById(vm, 'private') : null;
  });
STORAGE_MANAGER_METHODS.set('findEmulatedForPrivate(Landroid/os/storage/VolumeInfo;)Landroid/os/storage/VolumeInfo;',
  (_self, [volume], vm) => {
    const peer = volume?.$peer ?? volume;
    if (!peer) return null;
    if ((peer.type | 0) === STORAGE_VOLUME_TYPE.EMULATED) return volume;
    if ((peer.type | 0) !== STORAGE_VOLUME_TYPE.PRIVATE) return null;
    const disk = peer.disk?.$peer ?? peer.disk;
    if (!disk) return null;
    return (disk.flags & STORAGE_DISK_FLAGS.DEFAULT_PRIMARY) !== 0 ? storageVolumeById(vm, 'emulated') : null;
  });
STORAGE_MANAGER_METHODS.set('findVolumeByQualifiedUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;',
  (_self, [uuid], vm) => {
    const text = jsString(uuid);
    if (text === 'private') return storageVolumeById(vm, 'private');
    if (text === 'primary_physical') return storageVolumeById(vm, 'emulated');
    return STORAGE_MANAGER_METHODS.get('findVolumeByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;')(null, [uuid], vm);
  });
STORAGE_MANAGER_METHODS.set('findPathForUuid(Ljava/lang/String;)Ljava/io/File;', (_self, [uuid], vm) => {
  const text = jsString(uuid);
  let volume = null;
  if (text === 'private') volume = storageVolumeById(vm, 'private');
  else if (text === 'primary_physical') volume = storageVolumeById(vm, 'emulated');
  else volume = STORAGE_MANAGER_METHODS.get('findVolumeByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;')(null, [uuid], vm);
  if (!volume?.$peer?.path) {
    vm.throwException('Ljava/io/FileNotFoundException;', text);
  }
  return vm.makeFile(volume.$peer.path);
});
STORAGE_MANAGER_METHODS.set('getVolumes()Ljava/util/List;', (_self, _args, vm) =>
  makeList(vm, [...storageModel(vm).volumes.values()]));
STORAGE_MANAGER_METHODS.set('getWritablePrivateVolumes()Ljava/util/List;', (_self, _args, vm) => {
  const items = [...storageModel(vm).volumes.values()].filter((volume) =>
    (volume.$peer.type | 0) === STORAGE_VOLUME_TYPE.PRIVATE
    && (volume.$peer.state | 0) === STORAGE_VOLUME_STATE.MOUNTED);
  return makeList(vm, items);
});
STORAGE_MANAGER_METHODS.set('getVolumeRecords()Ljava/util/List;', (_self, _args, vm) =>
  makeList(vm, [...storageModel(vm).records.values()]));
STORAGE_MANAGER_METHODS.set('getBestVolumeDescription(Landroid/os/storage/VolumeInfo;)Ljava/lang/String;',
  (_self, [volume], vm) => {
    const peer = volume?.$peer ?? volume;
    if (!peer) return null;
    if (peer.fsLabel) return peer.fsLabel;
    const record = STORAGE_MANAGER_METHODS.get('findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;')(null, [peer.fsUuid], vm);
    if (record?.$peer?.nickname) return record.$peer.nickname;
    if (peer.id === 'private' || String(peer.id ?? '').startsWith('emulated')) return 'Internal shared storage';
    const disk = peer.disk?.$peer ?? peer.disk;
    return disk ? storageDiskDescription(disk) : null;
  });
STORAGE_MANAGER_METHODS.set('getPrimaryPhysicalVolume()Landroid/os/storage/VolumeInfo;', (_self, _args, vm) => {
  for (const volume of storageModel(vm).volumes.values()) {
    if ((volume.$peer.type | 0) === STORAGE_VOLUME_TYPE.PUBLIC && (volume.$peer.mountFlags & 1) !== 0) return volume;
  }
  return null;
});
STORAGE_MANAGER_METHODS.set('mount(Ljava/lang/String;)V', (self, [id], vm) => {
  const volume = storageVolumeById(vm, jsString(id));
  if (!volume) vm.throwException('Ljava/lang/IllegalArgumentException;', `Unknown volume ${jsString(id)}`);
  storageSetVolumeState(vm, self, volume, STORAGE_VOLUME_STATE.MOUNTED);
});
STORAGE_MANAGER_METHODS.set('unmount(Ljava/lang/String;)V', (self, [id], vm) => {
  const volume = storageVolumeById(vm, jsString(id));
  if (!volume) vm.throwException('Ljava/lang/IllegalArgumentException;', `Unknown volume ${jsString(id)}`);
  storageSetVolumeState(vm, self, volume, STORAGE_VOLUME_STATE.UNMOUNTED);
});
STORAGE_MANAGER_METHODS.set('format(Ljava/lang/String;)V', (self, [id], vm) => {
  const volume = storageVolumeById(vm, jsString(id));
  if (!volume) vm.throwException('Ljava/lang/IllegalArgumentException;', `Unknown volume ${jsString(id)}`);
  storageSetVolumeState(vm, self, volume, STORAGE_VOLUME_STATE.FORMATTING);
  storageSetVolumeState(vm, self, volume, STORAGE_VOLUME_STATE.MOUNTED);
});
STORAGE_MANAGER_METHODS.set('benchmark(Ljava/lang/String;)J', (_self, [id], vm) => {
  const volume = storageVolumeById(vm, jsString(id));
  const disk = volume?.$peer?.disk?.$peer ?? volume?.$peer?.disk;
  return (disk && (disk.flags & STORAGE_DISK_FLAGS.SD) ? 268435456n : 536870912n);
});
STORAGE_MANAGER_METHODS.set('benchmark(Ljava/lang/String;Landroid/os/IVoldTaskListener;)V', (_self, [id, listener], vm) => {
  const volume = storageVolumeById(vm, jsString(id));
  const disk = volume?.$peer?.disk?.$peer ?? volume?.$peer?.disk;
  const speed = disk && (disk.flags & STORAGE_DISK_FLAGS.SD) ? 268435456n : 536870912n;
  const bundle = vm.allocateRawObject('Landroid/os/Bundle;');
  bundle.$peer = { vm, map: new Map([['bytes', speed], ['latency', 12]]) };
  try {
    vm.invokeInterface(listener, 'onStatus', '(ILandroid/os/Bundle;)V', [0, bundle]);
    vm.invokeInterface(listener, 'onFinished', '(ILandroid/os/Bundle;)V', [0, bundle]);
  } catch (_error) {
    // 监听器异常不影响基准测试结果。
  }
});
STORAGE_MANAGER_METHODS.set('partitionPublic(Ljava/lang/String;)V', (_self, [diskId], vm) => {
  const disk = storageModel(vm).disks.get(jsString(diskId));
  if (!disk) vm.throwException('Ljava/lang/IllegalArgumentException;', `Unknown disk ${jsString(diskId)}`);
  disk.$peer.volumeCount = 1;
  for (const listener of [...storageModel(vm).listeners]) {
    try {
      vm.invokeInterface(listener, 'onDiskScanned', '(Landroid/os/storage/DiskInfo;I)V', [disk, 1]);
    } catch (_error) {
      // 同上。
    }
  }
});
STORAGE_MANAGER_METHODS.set('partitionPrivate(Ljava/lang/String;)V', (_self, [diskId], vm) => {
  const disk = storageModel(vm).disks.get(jsString(diskId));
  if (!disk) vm.throwException('Ljava/lang/IllegalArgumentException;', `Unknown disk ${jsString(diskId)}`);
  disk.$peer.volumeCount = 1;
});
STORAGE_MANAGER_METHODS.set('partitionMixed(Ljava/lang/String;I)V', (self, [diskId], vm) => {
  STORAGE_MANAGER_METHODS.get('partitionPublic(Ljava/lang/String;)V')(self, [diskId], vm);
  const disk = storageModel(vm).disks.get(jsString(diskId));
  if (disk) disk.$peer.volumeCount = 2;
});
STORAGE_MANAGER_METHODS.set('wipeAdoptableDisks()V', (self, _args, vm) => {
  const model = storageModel(vm);
  for (const disk of [...model.disks.values()]) {
    if ((disk.$peer.flags & STORAGE_DISK_FLAGS.ADOPTABLE) === 0) continue;
    for (const [id, volume] of [...model.volumes.entries()]) {
      const volumeDisk = volume.$peer.disk?.$peer ?? volume.$peer.disk;
      if (volumeDisk !== disk.$peer && volumeDisk !== disk) continue;
      if ((volume.$peer.type | 0) !== STORAGE_VOLUME_TYPE.PUBLIC) continue;
      storageSetVolumeState(vm, self, volume, STORAGE_VOLUME_STATE.REMOVED);
      model.volumes.delete(id);
      if (volume.$peer.fsUuid) model.records.delete(storageNormalizeUuid(volume.$peer.fsUuid));
    }
    disk.$peer.volumeCount = 0;
    for (const listener of [...model.listeners]) {
      try {
        vm.invokeInterface(listener, 'onDiskDestroyed', '(Landroid/os/storage/DiskInfo;)V', [disk]);
      } catch (_error) {
        // 同上。
      }
    }
  }
});
STORAGE_MANAGER_METHODS.set('setVolumeNickname(Ljava/lang/String;Ljava/lang/String;)V', (_self, [fsUuid, nickname], vm) => {
  const record = STORAGE_MANAGER_METHODS.get('findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;')(null, [fsUuid], vm);
  if (!record) return;
  record.$peer.nickname = nickname === null || nickname === undefined ? null : jsString(nickname);
  for (const listener of [...storageModel(vm).listeners]) {
    try {
      vm.invokeInterface(listener, 'onVolumeRecordChanged', '(Landroid/os/storage/VolumeRecord;)V', [record]);
    } catch (_error) {
      // 同上。
    }
  }
});
STORAGE_MANAGER_METHODS.set('setVolumeInited(Ljava/lang/String;Z)V', (_self, [fsUuid, inited], vm) => {
  const record = STORAGE_MANAGER_METHODS.get('findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;')(null, [fsUuid], vm);
  if (!record) return;
  record.$peer.userFlags = inited ? ((record.$peer.userFlags | 0) | 1) : ((record.$peer.userFlags | 0) & ~1);
});
STORAGE_MANAGER_METHODS.set('setVolumeSnoozed(Ljava/lang/String;Z)V', (_self, [fsUuid, snoozed], vm) => {
  const record = STORAGE_MANAGER_METHODS.get('findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;')(null, [fsUuid], vm);
  if (!record) return;
  record.$peer.userFlags = snoozed ? ((record.$peer.userFlags | 0) | 2) : ((record.$peer.userFlags | 0) & ~2);
});
STORAGE_MANAGER_METHODS.set('forgetVolume(Ljava/lang/String;)V', (_self, [fsUuid], vm) => {
  const model = storageModel(vm);
  const normalized = storageNormalizeUuid(fsUuid);
  if (normalized === null) return;
  model.records.delete(normalized);
  for (const [id, volume] of [...model.volumes.entries()]) {
    if (storageNormalizeUuid(volume.$peer.fsUuid) === normalized) model.volumes.delete(id);
  }
  for (const listener of [...model.listeners]) {
    try {
      vm.invokeInterface(listener, 'onVolumeForgotten', '(Ljava/lang/String;)V', [normalized]);
    } catch (_error) {
      // 同上。
    }
  }
});
STORAGE_MANAGER_METHODS.set('getPrimaryStorageUuid()Ljava/lang/String;', (_self, _args, vm) =>
  storageModel(vm).primaryStorageUuid);
STORAGE_MANAGER_METHODS.set('setPrimaryStorageUuid(Ljava/lang/String;Landroid/content/pm/IPackageMoveObserver;)V',
  (_self, [uuid, observer], vm) => {
    storageModel(vm).primaryStorageUuid = uuid === null || uuid === undefined ? 'primary_physical' : jsString(uuid);
    if (!observer) return;
    try {
      vm.invokeInterface(observer, 'onStatusChanged', '(IIJ)V', [0, 0, 0n]);
    } catch (_error) {
      // 观察者异常不影响持久化结果。
    }
  });
STORAGE_MANAGER_METHODS.set('getPrimaryStorageSize()J', (_self, _args, vm) =>
  BigInt(storageCapacityForPath('/storage/emulated/0').totalBytes));
STORAGE_MANAGER_METHODS.set('mkdirs(Ljava/io/File;)V', (_self, [file]) => {
  VIRTUAL_FS.mkdirs(filePathOf(file) || '/');
});
STORAGE_MANAGER_METHODS.set('getPrimaryVolume()Landroid/os/storage/StorageVolume;', (_self, _args, vm) => {
  const volumes = STORAGE_MANAGER_METHODS.get('getVolumeList()[Landroid/os/storage/StorageVolume;')(null, [], vm);
  return STORAGE_MANAGER_METHODS.get('getPrimaryVolume([Landroid/os/storage/StorageVolume;)Landroid/os/storage/StorageVolume;')(
    null, [volumes], vm);
});
STORAGE_MANAGER_METHODS.set('getStorageBytesUntilLow(Ljava/io/File;)J', (_self, [file]) => {
  const path = filePathOf(file) || '/';
  const available = storageCapacityForPath(path).availableBytes;
  return BigInt(Math.max(0, available - storageLowBytesForPath(path)));
});
STORAGE_MANAGER_METHODS.set('getStorageLowBytes(Ljava/io/File;)J', (_self, [file]) =>
  BigInt(storageLowBytesForPath(filePathOf(file) || '/')));
STORAGE_MANAGER_METHODS.set('getStorageCacheBytes(Ljava/io/File;I)J', () => BigInt(5 * 1024 * 1024 * 1024));
STORAGE_MANAGER_METHODS.set('getStorageFullBytes(Ljava/io/File;)J', () => BigInt(1024 * 1024));
STORAGE_MANAGER_METHODS.set('createUserKey(IIZ)V', (_self, [userId], vm) => {
  storageModel(vm).userKeys.set(userId | 0, { unlocked: false, prepared: false, ephemeral: false });
});
STORAGE_MANAGER_METHODS.set('destroyUserKey(I)V', (_self, [userId], vm) => {
  storageModel(vm).userKeys.delete(userId | 0);
});
STORAGE_MANAGER_METHODS.set('unlockUserKey(II[B[B)V', (_self, [userId], vm) => {
  const model = storageModel(vm);
  const entry = model.userKeys.get(userId | 0) ?? { unlocked: false, prepared: false, ephemeral: false };
  entry.unlocked = true;
  model.userKeys.set(userId | 0, entry);
});
STORAGE_MANAGER_METHODS.set('lockUserKey(I)V', (_self, [userId], vm) => {
  const model = storageModel(vm);
  const entry = model.userKeys.get(userId | 0);
  if (entry) entry.unlocked = false;
});
STORAGE_MANAGER_METHODS.set('prepareUserStorage(Ljava/lang/String;III)V', (_self, [uuid, userId], vm) => {
  const model = storageModel(vm);
  const entry = model.userKeys.get(userId | 0) ?? { unlocked: false, prepared: false, ephemeral: false };
  entry.prepared = true;
  entry.uuid = jsString(uuid);
  model.userKeys.set(userId | 0, entry);
});
STORAGE_MANAGER_METHODS.set('destroyUserStorage(Ljava/lang/String;II)V', (_self, [_uuid, userId], vm) => {
  const entry = storageModel(vm).userKeys.get(userId | 0);
  if (entry) entry.prepared = false;
});
STORAGE_MANAGER_METHODS.set('translateAppToSystem(Ljava/io/File;II)Ljava/io/File;', (_self, [file], vm) =>
  vm.makeFile(storageTranslateAppToSystem(filePathOf(file) || '/')));
STORAGE_MANAGER_METHODS.set('translateSystemToApp(Ljava/io/File;II)Ljava/io/File;', (_self, [file], vm) =>
  vm.makeFile(storageTranslateSystemToApp(filePathOf(file) || '/')));
STORAGE_MANAGER_METHODS.set('checkPermissionReadAudio(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set('checkPermissionWriteAudio(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set('checkPermissionReadVideo(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set('checkPermissionWriteVideo(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set('checkPermissionReadImages(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set('checkPermissionWriteImages(ZIILjava/lang/String;Ljava/lang/String;)Z',
  (_self, [_checkOp, pid, uid, _pkg, permission]) => (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_METHODS.set(
  'openProxyFileDescriptor(ILandroid/os/ProxyFileDescriptorCallback;Landroid/os/Handler;Ljava/util/concurrent/ThreadFactory;)Landroid/os/ParcelFileDescriptor;',
  (_self, [mode, callback, handler], vm) => {
    const model = storageModel(vm);
    const id = (model.proxyMountId | 0) + 1;
    model.proxyMountId = id;
    const descriptor = vm.allocateRawObject('Landroid/os/ParcelFileDescriptor;');
    descriptor.$peer = { vm, fd: id, mode: mode | 0, callback: callback ?? null, handler: handler ?? null };
    model.proxyMounts.set(id, descriptor);
    return descriptor;
  });
STORAGE_MANAGER_METHODS.set(
  'openProxyFileDescriptor(ILandroid/os/ProxyFileDescriptorCallback;)Landroid/os/ParcelFileDescriptor;',
  (self, [mode, callback], vm) => STORAGE_MANAGER_METHODS.get(
    'openProxyFileDescriptor(ILandroid/os/ProxyFileDescriptorCallback;Landroid/os/Handler;Ljava/util/concurrent/ThreadFactory;)Landroid/os/ParcelFileDescriptor;')(
    self, [mode, callback, null, null], vm));
STORAGE_MANAGER_METHODS.set('getProxyFileDescriptorMountPointId()I', (_self, _args, vm) =>
  (storageModel(vm).proxyMountId | 0) > 0 ? storageModel(vm).proxyMountId : -1);
STORAGE_MANAGER_METHODS.set('getAllocatableBytes(Ljava/util/UUID;I)J', (self, [uuid], vm) => {
  const quota = storageQuotaBytes(self);
  const usage = storageCacheUsage();
  let allocated = 0;
  for (const bytes of storageManagerState(self).allocatedBytes.values()) allocated += bytes;
  return BigInt(Math.max(0, quota - usage - allocated));
});
STORAGE_MANAGER_METHODS.set('allocateBytes(Ljava/util/UUID;JI)V', (self, [uuid, bytes], vm) => {
  STORAGE_MANAGER_METHODS.get('allocateBytes(Ljava/util/UUID;J)V')(self, [uuid, bytes], vm);
});
STORAGE_MANAGER_METHODS.set('getExternalStorageMountMode(ILjava/lang/String;)I', (_self, _args, vm) =>
  (storageManifestBoolean(storageManifestApplication(vm), 'requestLegacyExternalStorage') ? 3 : 1));
STORAGE_MANAGER_METHODS.set('allocateBytes(Ljava/io/FileDescriptor;JI)V', (self, [fd, bytes], vm) => {
  STORAGE_MANAGER_METHODS.get('allocateBytes(Ljava/io/FileDescriptor;J)V')(self, [fd, bytes], vm);
});
STORAGE_MANAGER_METHODS.set('updateExternalStorageFileQuotaType(Ljava/io/File;I)V', (_self, [file, quotaType], vm) => {
  storageModel(vm).quotaTypes.set(VIRTUAL_FS.normalize(filePathOf(file) || '/'), toInt(quotaType));
});
STORAGE_MANAGER_METHODS.set('fixupAppDir(Ljava/io/File;)V', (_self, [file]) => {
  VIRTUAL_FS.mkdirs(filePathOf(file) || '/');
});
STORAGE_MANAGER_METHODS.set('notifyAppIoBlocked(Ljava/util/UUID;III)V', (_self, [uuid, uid, code, reason], vm) => {
  const key = `${storageUuidText(uuid) ?? 'default'}:${uid | 0}:${code | 0}`;
  storageModel(vm).blockedIo.set(key, reason | 0);
});
STORAGE_MANAGER_METHODS.set('notifyAppIoResumed(Ljava/util/UUID;III)V', (_self, [uuid, uid, code], vm) => {
  const key = `${storageUuidText(uuid) ?? 'default'}:${uid | 0}:${code | 0}`;
  storageModel(vm).blockedIo.delete(key);
});
STORAGE_MANAGER_METHODS.set('isAppIoBlocked(Ljava/util/UUID;III)Z', (_self, [uuid, uid, code], vm) => {
  const key = `${storageUuidText(uuid) ?? 'default'}:${uid | 0}:${code | 0}`;
  return storageModel(vm).blockedIo.has(key) ? 1 : 0;
});

STORAGE_MANAGER_STATIC.set('from(Landroid/content/Context;)Landroid/os/storage/StorageManager;', (_self, _args, vm) =>
  vm.getSystemService('storage'));
STORAGE_MANAGER_STATIC.set('isUserKeyUnlocked(I)Z', (_self, [userId], vm) =>
  (storageModel(vm).userKeys.get(userId | 0)?.unlocked ? 1 : 0));
// Android 12 模拟设备使用基于文件的加密（FBE），卷在启动后保持已加密状态。
STORAGE_MANAGER_STATIC.set('isEncryptable()Z', () => 1);
STORAGE_MANAGER_STATIC.set('isEncrypted()Z', () => 1);
STORAGE_MANAGER_STATIC.set('isFileEncryptedNativeOnly()Z', () => 0);
STORAGE_MANAGER_STATIC.set('isBlockEncrypted()Z', () => 1);
STORAGE_MANAGER_STATIC.set('isNonDefaultBlockEncrypted()Z', () => 0);
STORAGE_MANAGER_STATIC.set('isBlockEncrypting()Z', () => 0);
STORAGE_MANAGER_STATIC.set('inCryptKeeperBounce()Z', () => 0);
STORAGE_MANAGER_STATIC.set('isFileEncryptedEmulatedOnly()Z', () => 0);
STORAGE_MANAGER_STATIC.set('isFileEncryptedNativeOrEmulated()Z', () => 1);
// 内建存储没有可 adopted 的物理磁盘，也未启用虚拟磁盘隔离。
STORAGE_MANAGER_STATIC.set('hasAdoptable()Z', () => 0);
STORAGE_MANAGER_STATIC.set('hasIsolatedStorage()Z', () => 0);
STORAGE_MANAGER_STATIC.set('maybeTranslateEmulatedPathToInternal(Ljava/io/File;)Ljava/io/File;', (_self, [file], vm) =>
  vm.makeFile(translateEmulatedPath(filePathOf(file) || '/')));
STORAGE_MANAGER_STATIC.set(
  'checkPermissionAndAppOp(Landroid/content/Context;ZIILjava/lang/String;Ljava/lang/String;Ljava/lang/String;I)Z',
  (_self, [_context, _checkOp, pid, uid, _pkg, permission]) =>
    (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_STATIC.set(
  'checkPermissionAndCheckOp(Landroid/content/Context;ZIILjava/lang/String;Ljava/lang/String;I)Z',
  (_self, [_context, _checkOp, pid, uid, _pkg, permission]) =>
    (storagePermissionGranted(jsString(permission), pid, uid) ? 1 : 0));
STORAGE_MANAGER_STATIC.set('convert(Ljava/lang/String;)Ljava/util/UUID;', (_self, [uuid], vm) => {
  const text = storageUuidText(uuid);
  if (text === null) return storageUuidObject(vm, STORAGE_UUID_DEFAULT_TEXT);
  if (text === 'primary_physical') return storageUuidObject(vm, STORAGE_UUID_PRIMARY_PHYSICAL_TEXT);
  if (text === 'system') return storageUuidObject(vm, STORAGE_UUID_SYSTEM_TEXT);
  if (text.length === 9 && text.charAt(4) === '-') {
    return storageUuidObject(vm, `fafafafa-fafa-5afa-8afa-fafa${text.replace(/-/g, '')}`);
  }
  return storageUuidObject(vm, text);
});
STORAGE_MANAGER_STATIC.set('convert(Ljava/util/UUID;)Ljava/lang/String;', (_self, [uuid]) => {
  const text = storageNormalizeUuid(uuid);
  if (text === null) return null;
  if (text === STORAGE_UUID_DEFAULT_TEXT) return null;
  if (text === STORAGE_UUID_PRIMARY_PHYSICAL_TEXT) return 'primary_physical';
  if (text === STORAGE_UUID_SYSTEM_TEXT) return 'system';
  const prefix = 'fafafafa-fafa-5afa-8afa-fafa';
  if (text.startsWith(prefix)) {
    const tail = text.slice(prefix.length).toUpperCase();
    return `${tail.slice(0, 4)}-${tail.slice(4)}`;
  }
  return text;
});
STORAGE_MANAGER_STATIC.set('getStorageVolume(Ljava/io/File;I)Landroid/os/storage/StorageVolume;', (_self, [file], vm) => {
  const target = VIRTUAL_FS.normalize(filePathOf(file) || '/');
  const volume = storageVolumeForPath(vm, target);
  if (volume) return storageVolumeFromInfo(vm, volume);
  if (target === '/data' || target.startsWith('/data/')) return storageVolumeFromInfo(vm, storageVolumeById(vm, 'private'));
  return null;
});
STORAGE_MANAGER_STATIC.set('getVolumeList(II)[Landroid/os/storage/StorageVolume;', (_self, _args, vm) => {
  const paths = storageVolumePaths();
  const array = vm.newArray('[Landroid/os/storage/StorageVolume;', paths.length, null);
  paths.forEach((path, index) => {
    array.$data[index] = volumeForStoragePath(vm, path, { primary: index === 0 });
  });
  return array;
});
STORAGE_MANAGER_STATIC.set('getPrimaryVolume([Landroid/os/storage/StorageVolume;)Landroid/os/storage/StorageVolume;',
  (_self, [volumes]) => {
    const items = Array.isArray(volumes?.$data) ? volumes.$data : [];
    for (const volume of items) {
      if (volume?.$peer?.primary) return volume;
    }
    return null;
  });
STORAGE_MANAGER_STATIC.set('getPrimaryStoragePathAndSize()Landroid/util/Pair;', (_self, _args, vm) => {
  const pair = vm.allocateRawObject('Landroid/util/Pair;');
  pair.$peer = {
    first: '/storage/emulated/0',
    second: BigInt(storageCapacityForPath('/storage/emulated/0').totalBytes),
  };
  return pair;
});

/* StorageManager 公开常量：与 android-all 12 的取值保持一致。 */
const STORAGE_MANAGER_CONSTANTS = {
  'PROP_PRIMARY_PHYSICAL:Ljava/lang/String;': 'ro.vold.primary_physical',
  'PROP_HAS_ADOPTABLE:Ljava/lang/String;': 'vold.has_adoptable',
  'PROP_HAS_RESERVED:Ljava/lang/String;': 'vold.has_reserved',
  'PROP_ADOPTABLE:Ljava/lang/String;': 'persist.sys.adoptable',
  'PROP_EMULATE_FBE:Ljava/lang/String;': 'persist.sys.emulate_fbe',
  'PROP_SDCARDFS:Ljava/lang/String;': 'persist.sys.sdcardfs',
  'PROP_VIRTUAL_DISK:Ljava/lang/String;': 'persist.sys.virtual_disk',
  'PROP_FORCED_SCOPED_STORAGE_WHITELIST:Ljava/lang/String;': 'forced_scoped_storage_whitelist',
  'UUID_PRIVATE_INTERNAL:Ljava/lang/String;': null,
  'UUID_PRIMARY_PHYSICAL:Ljava/lang/String;': 'primary_physical',
  'UUID_SYSTEM:Ljava/lang/String;': 'system',
  'UUID_DEFAULT:Ljava/util/UUID;': { lazy: (vm) => storageUuidObject(vm, STORAGE_UUID_DEFAULT_TEXT) },
  'UUID_PRIMARY_PHYSICAL_:Ljava/util/UUID;': { lazy: (vm) => storageUuidObject(vm, STORAGE_UUID_PRIMARY_PHYSICAL_TEXT) },
  'UUID_SYSTEM_:Ljava/util/UUID;': { lazy: (vm) => storageUuidObject(vm, STORAGE_UUID_SYSTEM_TEXT) },
  'ACTION_MANAGE_STORAGE:Ljava/lang/String;': 'android.os.storage.action.MANAGE_STORAGE',
  'ACTION_CLEAR_APP_CACHE:Ljava/lang/String;': 'android.os.storage.action.CLEAR_APP_CACHE',
  'EXTRA_UUID:Ljava/lang/String;': 'android.os.storage.extra.UUID',
  'EXTRA_REQUESTED_BYTES:Ljava/lang/String;': 'android.os.storage.extra.REQUESTED_BYTES',
  'DEBUG_ADOPTABLE_FORCE_ON:I': 1,
  'DEBUG_ADOPTABLE_FORCE_OFF:I': 2,
  'DEBUG_EMULATE_FBE:I': 4,
  'DEBUG_SDCARDFS_FORCE_ON:I': 8,
  'DEBUG_SDCARDFS_FORCE_OFF:I': 16,
  'DEBUG_VIRTUAL_DISK:I': 32,
  'FLAG_STORAGE_DE:I': 1,
  'FLAG_STORAGE_CE:I': 2,
  'FLAG_STORAGE_EXTERNAL:I': 4,
  'FLAG_FOR_WRITE:I': 256,
  'FLAG_REAL_STATE:I': 512,
  'FLAG_INCLUDE_INVISIBLE:I': 1024,
  'FLAG_INCLUDE_RECENT:I': 2048,
  'FSTRIM_FLAG_DEEP:I': 1,
  'ENCRYPTION_STATE_NONE:I': 1,
  'ENCRYPTION_STATE_OK:I': 0,
  'ENCRYPTION_STATE_ERROR_UNKNOWN:I': -1,
  'ENCRYPTION_STATE_ERROR_INCOMPLETE:I': -2,
  'ENCRYPTION_STATE_ERROR_INCONSISTENT:I': -3,
  'ENCRYPTION_STATE_ERROR_CORRUPT:I': -4,
  'MOUNT_MODE_EXTERNAL_NONE:I': 0,
  'MOUNT_MODE_EXTERNAL_DEFAULT:I': 1,
  'MOUNT_MODE_EXTERNAL_INSTALLER:I': 2,
  'MOUNT_MODE_EXTERNAL_PASS_THROUGH:I': 3,
  'MOUNT_MODE_EXTERNAL_ANDROID_WRITABLE:I': 4,
  'FLAG_ALLOCATE_AGGRESSIVE:I': 1,
  'FLAG_ALLOCATE_DEFY_ALL_RESERVED:I': 2,
  'FLAG_ALLOCATE_DEFY_HALF_RESERVED:I': 4,
  'FLAG_ALLOCATE_NON_CACHE_ONLY:I': 8,
  'FLAG_ALLOCATE_CACHE_ONLY:I': 16,
  'PROJECT_ID_EXT_DEFAULT:I': 1000,
  'PROJECT_ID_EXT_MEDIA_AUDIO:I': 1001,
  'PROJECT_ID_EXT_MEDIA_VIDEO:I': 1002,
  'PROJECT_ID_EXT_MEDIA_IMAGE:I': 1003,
  'QUOTA_TYPE_MEDIA_NONE:I': 0,
  'QUOTA_TYPE_MEDIA_IMAGE:I': 1,
  'QUOTA_TYPE_MEDIA_AUDIO:I': 2,
  'QUOTA_TYPE_MEDIA_VIDEO:I': 3,
  'APP_IO_BLOCKED_REASON_UNKNOWN:I': 0,
  'APP_IO_BLOCKED_REASON_TRANSCODING:I': 1,
  'CRYPT_TYPE_PASSWORD:I': 0,
  'CRYPT_TYPE_DEFAULT:I': 1,
  'CRYPT_TYPE_PATTERN:I': 2,
  'CRYPT_TYPE_PIN:I': 3,
  'SYSTEM_LOCALE_KEY:Ljava/lang/String;': 'SystemLocale',
  'OWNER_INFO_KEY:Ljava/lang/String;': 'OwnerInfo',
  'PATTERN_VISIBLE_KEY:Ljava/lang/String;': 'PatternVisible',
  'PASSWORD_VISIBLE_KEY:Ljava/lang/String;': 'PasswordVisible',
};
for (const [key, value] of Object.entries(STORAGE_MANAGER_CONSTANTS)) {
  JAVA_CORE_CLASSES['Landroid/os/storage/StorageManager;'].staticFields.set(key, value);
}

/* StorageVolume / VolumeInfo / DiskInfo 常量。 */
const STORAGE_VOLUME_CONSTANTS = {
  'EXTRA_STORAGE_VOLUME:Ljava/lang/String;': STORAGE_EXTRA_STORAGE_VOLUME,
  'EXTRA_DIRECTORY_NAME:Ljava/lang/String;': 'android.os.storage.extra.DIRECTORY_NAME',
  'STORAGE_ID_INVALID:I': 0,
  'STORAGE_ID_PRIMARY:I': 65537,
};
for (const [key, value] of Object.entries(STORAGE_VOLUME_CONSTANTS)) {
  JAVA_CORE_CLASSES['Landroid/os/storage/StorageVolume;'].staticFields.set(key, value);
}
const STORAGE_VOLUME_INFO_CONSTANTS = {
  'ACTION_VOLUME_STATE_CHANGED:Ljava/lang/String;': 'android.os.storage.action.VOLUME_STATE_CHANGED',
  'EXTRA_VOLUME_ID:Ljava/lang/String;': 'android.os.storage.extra.VOLUME_ID',
  'EXTRA_VOLUME_STATE:Ljava/lang/String;': 'android.os.storage.extra.VOLUME_STATE',
  'ID_PRIVATE_INTERNAL:Ljava/lang/String;': 'private',
  'ID_EMULATED_INTERNAL:Ljava/lang/String;': 'emulated',
  'TYPE_PUBLIC:I': STORAGE_VOLUME_TYPE.PUBLIC,
  'TYPE_PRIVATE:I': STORAGE_VOLUME_TYPE.PRIVATE,
  'TYPE_EMULATED:I': STORAGE_VOLUME_TYPE.EMULATED,
  'TYPE_ASEC:I': STORAGE_VOLUME_TYPE.ASEC,
  'TYPE_OBB:I': STORAGE_VOLUME_TYPE.OBB,
  'TYPE_STUB:I': STORAGE_VOLUME_TYPE.STUB,
  'STATE_UNMOUNTED:I': STORAGE_VOLUME_STATE.UNMOUNTED,
  'STATE_CHECKING:I': STORAGE_VOLUME_STATE.CHECKING,
  'STATE_MOUNTED:I': STORAGE_VOLUME_STATE.MOUNTED,
  'STATE_MOUNTED_READ_ONLY:I': STORAGE_VOLUME_STATE.MOUNTED_READ_ONLY,
  'STATE_FORMATTING:I': STORAGE_VOLUME_STATE.FORMATTING,
  'STATE_EJECTING:I': STORAGE_VOLUME_STATE.EJECTING,
  'STATE_UNMOUNTABLE:I': STORAGE_VOLUME_STATE.UNMOUNTABLE,
  'STATE_REMOVED:I': STORAGE_VOLUME_STATE.REMOVED,
  'STATE_BAD_REMOVAL:I': STORAGE_VOLUME_STATE.BAD_REMOVAL,
  'MOUNT_FLAG_PRIMARY:I': 1,
  'MOUNT_FLAG_VISIBLE:I': 2,
};
for (const [key, value] of Object.entries(STORAGE_VOLUME_INFO_CONSTANTS)) {
  JAVA_CORE_CLASSES['Landroid/os/storage/VolumeInfo;'].staticFields.set(key, value);
}
const STORAGE_DISK_CONSTANTS = {
  'ACTION_DISK_SCANNED:Ljava/lang/String;': 'android.os.storage.action.DISK_SCANNED',
  'EXTRA_DISK_ID:Ljava/lang/String;': 'android.os.storage.extra.DISK_ID',
  'EXTRA_VOLUME_COUNT:Ljava/lang/String;': 'android.os.storage.extra.VOLUME_COUNT',
  'FLAG_ADOPTABLE:I': STORAGE_DISK_FLAGS.ADOPTABLE,
  'FLAG_DEFAULT_PRIMARY:I': STORAGE_DISK_FLAGS.DEFAULT_PRIMARY,
  'FLAG_SD:I': STORAGE_DISK_FLAGS.SD,
  'FLAG_USB:I': STORAGE_DISK_FLAGS.USB,
  'FLAG_STUB_VISIBLE:I': STORAGE_DISK_FLAGS.STUB_VISIBLE,
};
for (const [key, value] of Object.entries(STORAGE_DISK_CONSTANTS)) {
  JAVA_CORE_CLASSES['Landroid/os/storage/DiskInfo;'].staticFields.set(key, value);
}

const PREFERENCE_MANAGER_METHODS = JAVA_CORE_CLASSES['Landroid/preference/PreferenceManager;'].methods;
const PREFERENCE_MANAGER_STATIC = JAVA_CORE_CLASSES['Landroid/preference/PreferenceManager;'].staticMethods;

function preferenceManagerState(self) {
  if (!self.preferencesName) {
    self.preferencesName = self.name ?? `${self.vm?.packageName || 'app'}_preferences`;
  }
  if (self.preferencesMode === undefined) self.preferencesMode = 0;
  if (!self.storageType) self.storageType = 'default';
  return self;
}

PREFERENCE_MANAGER_METHODS.set('setPreferenceDataStore(Landroid/preference/PreferenceDataStore;)V', (self, [store]) => {
  self.dataStore = store ?? null;
});
PREFERENCE_MANAGER_METHODS.set('getPreferenceDataStore()Landroid/preference/PreferenceDataStore;', (self) =>
  self.dataStore ?? null);
PREFERENCE_MANAGER_METHODS.set('getSharedPreferencesName()Ljava/lang/String;', (self) =>
  preferenceManagerState(self).preferencesName);
PREFERENCE_MANAGER_METHODS.set('setSharedPreferencesName(Ljava/lang/String;)V', (self, [name]) => {
  preferenceManagerState(self).preferencesName = jsString(name);
});
PREFERENCE_MANAGER_METHODS.set('getSharedPreferencesMode()I', (self) =>
  preferenceManagerState(self).preferencesMode);
PREFERENCE_MANAGER_METHODS.set('setSharedPreferencesMode(I)V', (self, [mode]) => {
  preferenceManagerState(self).preferencesMode = toInt(mode);
});
PREFERENCE_MANAGER_METHODS.set('setStorageDefault()V', (self) => {
  preferenceManagerState(self).storageType = 'default';
});
PREFERENCE_MANAGER_METHODS.set('setStorageDeviceProtected()V', (self) => {
  preferenceManagerState(self).storageType = 'device_protected';
});
PREFERENCE_MANAGER_METHODS.set('isStorageDefault()Z', (self) =>
  (preferenceManagerState(self).storageType === 'default' ? 1 : 0));
PREFERENCE_MANAGER_METHODS.set('isStorageDeviceProtected()Z', (self) =>
  (preferenceManagerState(self).storageType === 'device_protected' ? 1 : 0));
PREFERENCE_MANAGER_METHODS.set('getSharedPreferences()Landroid/content/SharedPreferences;', (self, _args, vm) => {
  const state = preferenceManagerState(self);
  return makeSharedPreferences(self.vm ?? vm, state.preferencesName);
});
PREFERENCE_MANAGER_METHODS.set('findPreference(Ljava/lang/CharSequence;)Landroid/preference/Preference;', () => null);
PREFERENCE_MANAGER_METHODS.set('getActivity()Landroid/app/Activity;', (self) => self.activity ?? null);
PREFERENCE_MANAGER_METHODS.set('<init>(Landroid/app/Activity;I)V', (self, [activity, mode]) => {
  self.activity = activity ?? null;
  self.vm = activity?.$peer?.vm ?? self.vm ?? null;
  self.preferencesMode = toInt(mode);
});
PREFERENCE_MANAGER_METHODS.set('inflateFromResource(Landroid/content/Context;ILandroid/preference/PreferenceScreen;)Landroid/preference/PreferenceScreen;',
  (self, [context, resId, screen]) => {
    const target = screen ?? null;
    if (target) {
      const peer = target.$peer ?? target;
      peer.xmlResId = toInt(resId);
      peer.context = context ?? peer.context ?? null;
      peer.manager = self.$object ?? peer.manager ?? null;
      peer.$items ||= [];
    }
    return target;
  });
PREFERENCE_MANAGER_METHODS.set('setStorageCredentialProtected()V', (self) => {
  preferenceManagerState(self).storageType = 'credential_protected';
});
PREFERENCE_MANAGER_METHODS.set('isStorageCredentialProtected()Z', (self) =>
  (preferenceManagerState(self).storageType === 'credential_protected' ? 1 : 0));
PREFERENCE_MANAGER_METHODS.set('registerOnActivityStopListener(Landroid/preference/PreferenceManager$OnActivityStopListener;)V', (self, [listener]) => {
  if (!listener) return;
  (self.stopListeners ||= []).push(listener);
});
PREFERENCE_MANAGER_METHODS.set('unregisterOnActivityStopListener(Landroid/preference/PreferenceManager$OnActivityStopListener;)V', (self, [listener]) => {
  const index = (self.stopListeners || []).indexOf(listener);
  if (index >= 0) self.stopListeners.splice(index, 1);
});
PREFERENCE_MANAGER_METHODS.set('createPreferenceScreen(Landroid/content/Context;)Landroid/preference/PreferenceScreen;',
  (self, [context], vm) => {
    const object = vm.allocateRawObject('Landroid/preference/PreferenceScreen;');
    object.$peer = {
      context: context ?? null,
      manager: self.$object ?? null,
      $items: [],
    };
    return object;
  });

PREFERENCE_MANAGER_STATIC.set('setDefaultValues(Landroid/content/Context;IZ)V', (_self, [context, resId], vm) => {
  applyPreferenceDefaults(vm, resId);
});
PREFERENCE_MANAGER_STATIC.set('setDefaultValues(Landroid/content/Context;Ljava/lang/String;IIZ)V',
  (_self, [context, name, mode, resId], vm) => {
    vm.preferenceDefaultsName = jsString(name);
    applyPreferenceDefaults(vm, resId);
  });

// ==== NIO 文件通道（Room 的文件锁依赖 FileChannel.lock()）====
function makeFileLock(vm, channel, shared) {
  const lock = vm.allocateRawObject('Ljava/nio/channels/FileLock;');
  lock.$peer = { vm, channel, valid: true, shared: !!shared };
  return lock;
}

function makeFileChannel(vm, path) {
  if (!vm?.allocateRawObject) return null;
  const channel = vm.allocateRawObject('Ljava/nio/channels/FileChannel;');
  channel.$peer = { vm, path: String(path ?? ''), open: true, locked: false, $object: channel };
  return channel;
}

JAVA_CORE_CLASSES['Ljava/nio/channels/FileLock;'] = nativeDef('Ljava/nio/channels/FileLock;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'release()V': (self) => { self.valid = false; if (self.channel?.$peer) self.channel.$peer.locked = false; },
    'isValid()Z': (self) => !!self.valid,
    'isShared()Z': (self) => !!self.shared,
    'channel()Ljava/nio/channels/FileChannel;': (self) => self.channel ?? null,
    'position()J': () => 0n,
    'size()J': () => 0n,
    'close()V': (self) => { self.valid = false; },
  },
});

JAVA_CORE_CLASSES['Ljava/nio/channels/FileChannel;'] = nativeDef('Ljava/nio/channels/FileChannel;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/io/Closeable;'],
  methods: {
    'lock()Ljava/nio/channels/FileLock;': (self, _args, vm) => {
      self.locked = true;
      return makeFileLock(vm, self.$object ?? null, false);
    },
    'lock(JJZ)Ljava/nio/channels/FileLock;': (self, _args, vm) => {
      self.locked = true;
      return makeFileLock(vm, self.$object ?? null, false);
    },
    'tryLock()Ljava/nio/channels/FileLock;': (self, _args, vm) => {
      if (self.locked) return null;
      self.locked = true;
      return makeFileLock(vm, self.$object ?? null, false);
    },
    'tryLock(JJZ)Ljava/nio/channels/FileLock;': (self, _args, vm) => {
      if (self.locked) return null;
      self.locked = true;
      return makeFileLock(vm, self.$object ?? null, false);
    },
    'close()V': (self) => { self.open = false; self.locked = false; },
    'isOpen()Z': (self) => !!self.open,
    'force(Z)V': () => undefined,
    'size()J': () => 0n,
    'position()J': () => 0n,
    'position(J)Ljava/nio/channels/FileChannel;': (self) => self.$object ?? null,
    'truncate(J)Ljava/nio/channels/FileChannel;': (self) => self.$object ?? null,
    'read(Ljava/nio/ByteBuffer;)I': () => -1,
    'write(Ljava/nio/ByteBuffer;)I': () => 0,
  },
});

// ==== Android SQLite 兼容层（内存模型）====
// Room/SupportSQLiteOpenHelper 依赖 android.database.sqlite.* 真实对象；
// 这里用内存模型提供数据库句柄、语句绑定和空游标，避免 getWritableDatabase() 返回 null。

function sqliteDatabaseObject(vm, path, version) {
  const db = vm.allocateRawObject('Landroid/database/sqlite/SQLiteDatabase;');
  db.$peer = {
    vm,
    path: String(path ?? ''),
    open: true,
    version: version | 0,
    transactionDepth: 0,
    transactionSuccessful: false,
    wal: false,
    foreignKeys: false,
    statements: [],
    tables: {},
    tableSql: {},
    changes: 0,
    totalChanges: 0,
    lastInsertRowId: 0,
  };
  return db;
}

function sqliteCursorWithRows(vm, columns, rows) {
  const cursor = vm.allocateRawObject('Landroid/database/Cursor;');
  cursor.$peer = { vm, columns: columns.slice(), rows: rows.slice(), position: -1, closed: false, extras: null };
  return cursor;
}

function sqliteSplitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of String(text)) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function sqliteRegisterCreateTable(db, sql) {
  const match = /create\s+table\s+(?:if\s+not\s+exists\s+)?[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?\s*\(([\s\S]*)\)\s*$/i.exec(sql);
  if (!match) return false;
  const name = match[1];
  const columns = [];
  for (const part of sqliteSplitTopLevel(match[2])) {
    if (/^(primary\s+key|foreign\s+key|unique|check|constraint)\b/i.test(part)) continue;
    const tokens = part.replace(/[`"]/g, '').split(/\s+/).filter(Boolean);
    const columnName = tokens[0];
    if (!columnName || !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(columnName)) continue;
    columns.push({
      name: columnName,
      type: String(tokens[1] || 'TEXT').toUpperCase(),
      notnull: /\bnot\s+null\b/i.test(part),
      pk: /\bprimary\s+key\b/i.test(part),
    });
  }
  db.tables = db.tables || {};
  db.tables[name] = { columns, rows: db.tables[name]?.rows || [] };
  db.tableSql = db.tableSql || {};
  db.tableSql[name] = sql;
  return true;
}

function sqliteEnsureTable(vm, db, tableName) {
  if (!tableName) return null;
  if (db.tables?.[tableName]) return db.tables[tableName];
  const cache = (vm.__sqliteSchemaCache ||= new Map());
  let sql = cache.get(tableName);
  if (sql === undefined) {
    sql = null;
    const pattern = new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?[\`"'\\[]?${tableName}[\`"'\\]]?\\s*\\(`, 'i');
    for (const dex of vm.dexFiles || [vm.dex]) {
      for (const value of dex.strings || []) {
        const text = String(value);
        if (pattern.test(text)) { sql = text; break; }
      }
      if (sql) break;
    }
    cache.set(tableName, sql);
  }
  if (sql) sqliteRegisterCreateTable(db, sql);
  return db.tables?.[tableName] ?? null;
}

function sqliteProjectionColumns(vm, db, expression, tableName) {
  const table = sqliteEnsureTable(vm, db, tableName);
  const tableColumns = (table?.columns || []).map((column) => column.name);
  const columns = [];
  for (const raw of sqliteSplitTopLevel(expression)) {
    const expr = raw.trim().replace(/[`"]/g, '');
    if (expr === '*' || /\.\*$/.test(expr)) {
      for (const name of tableColumns) if (!columns.includes(name)) columns.push(name);
      continue;
    }
    const alias = /\bas\s+([A-Za-z_][A-Za-z0-9_$]*)\s*$/i.exec(expr);
    if (alias) {
      columns.push(alias[1]);
      continue;
    }
    const simple = /^([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?)$/.exec(expr);
    if (simple) {
      const pieces = simple[1].split('.');
      columns.push(pieces[pieces.length - 1]);
      continue;
    }
    columns.push(expr || 'expr');
  }
  return columns;
}

/** 把 Java 字符串数组/JS 数组统一成普通数组。 */
function sqliteArgsArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value.$data)) return value.$data;
  if (Array.isArray(value.$peer?.items)) return value.$peer.items;
  return [];
}

/** selectionArgs 转成从 1 开始的绑定表（与 SQLiteProgram.bind* 的下标对齐）。 */
function sqliteBindingsFromArgs(args) {
  const list = sqliteArgsArray(args);
  return list.length ? [null, ...list] : [null];
}

/** 解析 SQL 字面量/占位符，占位符按出现顺序消费绑定值。 */
function sqliteLiteralValue(expr, bindings, state) {
  const text = String(expr ?? '').trim();
  if (text === '?') {
    state.index += 1;
    return bindings?.[state.index] ?? null;
  }
  const quoted = /^'([\s\S]*)'$/.exec(text);
  if (quoted) return quoted[1].replace(/''/g, "'");
  if (/^null$/i.test(text)) return null;
  if (/^[+-]?\d+$/.test(text)) return Number(text);
  if (/^[+-]?\d*\.\d+$/.test(text)) return Number(text);
  return text;
}

function sqliteValuesEqual(left, right, nocase) {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) && (right === null || right === undefined);
  }
  if (typeof left === 'bigint' || typeof right === 'bigint' || typeof left === 'number' || typeof right === 'number') {
    const a = Number(left);
    const b = Number(right);
    if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
  }
  const a = String(left);
  const b = String(right);
  return nocase ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 把 WHERE 子句编译成行判定函数，支持 =/!=/>/</IN/IS NULL 与 AND 连接。 */
function sqliteWhereMatcher(where, bindings, state) {
  const text = String(where || '').trim();
  if (!text) return () => true;
  const terms = text.split(/\s+and\s+/i).map((term) => term.trim()).filter(Boolean);
  const checks = terms.map((term) => {
    let match = /^[`"'\[]?([A-Za-z_][A-Za-z0-9_$.]*)[`"'\]]?\s+is\s+(not\s+)?null$/i.exec(term);
    if (match) {
      const column = match[1].split('.').pop();
      const negate = !!match[2];
      return (row) => {
        const empty = row[column] === null || row[column] === undefined;
        return negate ? !empty : empty;
      };
    }
    match = /^[`"'\[]?([A-Za-z_][A-Za-z0-9_$.]*)[`"'\]]?\s+in\s*\(([\s\S]*)\)$/i.exec(term);
    if (match) {
      const column = match[1].split('.').pop();
      const items = sqliteSplitTopLevel(match[2]).map((item) => sqliteLiteralValue(item, bindings, state));
      return (row) => items.some((item) => sqliteValuesEqual(row[column], item, false));
    }
    match = /^[`"'\[]?([A-Za-z_][A-Za-z0-9_$.]*)[`"'\]]?\s*(=|!=|<>|>=|<=|>|<)\s*([\s\S]+?)(\s+collate\s+nocase)?$/i.exec(term);
    if (match) {
      const column = match[1].split('.').pop();
      const op = match[2];
      const nocase = !!match[4];
      const right = sqliteLiteralValue(match[3], bindings, state);
      return (row) => {
        const left = row[column];
        if (op === '=') return sqliteValuesEqual(left, right, nocase);
        if (op === '!=' || op === '<>') return !sqliteValuesEqual(left, right, nocase);
        const a = Number(left);
        const b = Number(right);
        if (op === '>') return a > b;
        if (op === '<') return a < b;
        if (op === '>=') return a >= b;
        return a <= b;
      };
    }
    return () => false;
  });
  return (row) => checks.every((check) => check(row));
}

/**
 * 内存 SQLite 的写语句执行：INSERT/UPDATE/DELETE 维护 db.tables 行数据，
 * 并同步 changes/total_changes/last_insert_rowid 供 Room/Fossify 读取。
 */
function sqliteExecuteStatement(db, sql, bindings, vm) {
  const text = String(sql ?? '');
  const state = { index: 0 };
  const result = { changes: 0, lastInsertRowId: Number(db.lastInsertRowId) || 0 };
  const insert = /^\s*insert\s+(?:or\s+(\w+)\s+)?into\s+[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?\s*(?:\(([^)]*)\))?\s*values\s*\(([\s\S]*)\)/i.exec(text);
  if (insert) {
    const table = sqliteEnsureTable(vm, db, insert[2]);
    if (table) {
      const columns = insert[3]
        ? sqliteSplitTopLevel(insert[3]).map((item) => item.replace(/[`"\[\]]/g, '').trim())
        : (table.columns || []).map((column) => column.name);
      const exprs = sqliteSplitTopLevel(insert[4]);
      const row = {};
      columns.forEach((column, index) => { row[column] = sqliteLiteralValue(exprs[index], bindings, state); });
      const pk = (table.columns || []).find((column) => column.pk)?.name;
      table.rows ||= [];
      if (pk && (row[pk] === null || row[pk] === undefined || Number(row[pk]) === 0)) {
        let max = 0;
        for (const item of table.rows) {
          const value = Number(item[pk]);
          if (Number.isFinite(value) && value > max) max = value;
        }
        row[pk] = max + 1;
      }
      let replaced = false;
      if (pk && row[pk] !== null && row[pk] !== undefined) {
        const existing = table.rows.findIndex((item) => sqliteValuesEqual(item[pk], row[pk], false));
        if (existing >= 0) {
          table.rows[existing] = row;
          replaced = true;
        }
      }
      if (!replaced) table.rows.push(row);
      result.changes = 1;
      if (pk) result.lastInsertRowId = Number(row[pk]) || result.lastInsertRowId;
      db.lastInsertRowId = result.lastInsertRowId;
      db.totalChanges = (Number(db.totalChanges) || 0) + 1;
    }
    db.changes = result.changes;
    return result;
  }
  const update = /^\s*update\s+[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?\s+set\s+([\s\S]+?)(?:\s+where\s+([\s\S]+))?$/i.exec(text);
  if (update) {
    const table = sqliteEnsureTable(vm, db, update[1]);
    if (table) {
      const assignments = sqliteSplitTopLevel(update[2]).map((part) => {
        const match = /^[`"'\[]?([A-Za-z_][A-Za-z0-9_$.]*)[`"'\]]?\s*=\s*([\s\S]+)$/.exec(part.trim());
        return match ? { column: match[1].split('.').pop(), value: sqliteLiteralValue(match[2], bindings, state) } : null;
      }).filter(Boolean);
      const matches = sqliteWhereMatcher(update[3], bindings, state);
      for (const row of table.rows || []) {
        if (!matches(row)) continue;
        for (const assignment of assignments) row[assignment.column] = assignment.value;
        result.changes += 1;
      }
    }
    db.changes = result.changes;
    db.totalChanges = (Number(db.totalChanges) || 0) + result.changes;
    return result;
  }
  const remove = /^\s*delete\s+from\s+[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?(?:\s+where\s+([\s\S]+))?$/i.exec(text);
  if (remove) {
    const table = sqliteEnsureTable(vm, db, remove[1]);
    if (table) {
      const matches = sqliteWhereMatcher(remove[2], bindings, state);
      const kept = (table.rows || []).filter((row) => !matches(row));
      result.changes = (table.rows?.length || 0) - kept.length;
      table.rows = kept;
    }
    db.changes = result.changes;
    db.totalChanges = (Number(db.totalChanges) || 0) + result.changes;
    return result;
  }
  db.changes = 0;
  return result;
}

/** 拼装 SQLiteDatabase.query(...) 各重载对应的 SELECT 语句。 */
function sqliteBuildQuery(distinct, table, columns, selection, groupBy, having, orderBy, limit) {
  const names = sqliteArgsArray(columns).map((column) => jsString(column)).filter(Boolean);
  const projection = names.length ? names.join(',') : '*';
  let text = `SELECT ${distinct ? 'DISTINCT ' : ''}${projection} FROM ${jsString(table)}`;
  const where = jsString(selection);
  if (where) text += ` WHERE ${where}`;
  const group = jsString(groupBy);
  if (group) text += ` GROUP BY ${group}`;
  const havingText = jsString(having);
  if (havingText) text += ` HAVING ${havingText}`;
  const order = jsString(orderBy);
  if (order) text += ` ORDER BY ${order}`;
  const limitText = jsString(limit);
  if (limitText) text += ` LIMIT ${limitText}`;
  return text;
}

function sqliteQueryCursor(vm, db, sql, bindings = [null]) {
  const text = String(sql ?? '');
  const scalar = /^\s*select\s+(changes|total_changes|last_insert_rowid)\s*\(\s*\)/i.exec(text);
  if (scalar) {
    const name = scalar[1].toLowerCase();
    const value = name === 'changes'
      ? (db.changes | 0)
      : name === 'total_changes'
        ? (db.totalChanges | 0)
        : Number(db.lastInsertRowId ?? 0);
    return sqliteCursorWithRows(vm, [`${name}()`], [[value]]);
  }
  const pragma = /pragma\s+([A-Za-z_]+)\s*(?:\(\s*[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?\s*\))?/i.exec(text);
  if (pragma) {
    const name = pragma[1].toLowerCase();
    const tableName = pragma[2];
    if (name === 'table_info') {
      const table = sqliteEnsureTable(vm, db, tableName);
      const rows = (table?.columns || []).map((column, index) => [
        index,
        column.name,
        column.type,
        column.notnull ? 1 : 0,
        null,
        column.pk ? 1 : 0,
      ]);
      return sqliteCursorWithRows(vm, ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'], rows);
    }
    if (name === 'user_version') return sqliteCursorWithRows(vm, ['user_version'], [[db.version | 0]]);
    if (name === 'foreign_key_list') return sqliteCursorWithRows(vm, ['id', 'seq', 'table', 'from', 'to', 'on_update', 'on_delete', 'match'], []);
    if (name === 'index_list') return sqliteCursorWithRows(vm, ['seq', 'name', 'unique', 'origin', 'partial'], []);
    if (name === 'index_xinfo') return sqliteCursorWithRows(vm, ['seqno', 'cid', 'name', 'desc', 'coll', 'key'], []);
    if (name === 'journal_mode') return sqliteCursorWithRows(vm, ['journal_mode'], [[db.wal ? 'wal' : 'delete']]);
    if (name === 'busy_timeout') return sqliteCursorWithRows(vm, ['timeout'], [[0]]);
    if (name === 'query_only') return sqliteCursorWithRows(vm, ['query_only'], [[0]]);
    return sqliteCursorWithRows(vm, [], []);
  }
  if (/from\s+sqlite_master/i.test(text)) {
    const nameMatch = /name\s*=\s*'([^']+)'/i.exec(text);
    // room_master_table 由 Room 的 createAllTables 真实写入 identity_hash；
    // 这里如实返回，让 checkIdentity 走 identity hash 校验而不是每次都重建表。
    const names = Object.keys(db.tables || {});
    const filtered = nameMatch ? names.filter((item) => item === nameMatch[1]) : names;
    if (/count\s*\(/i.test(text)) return sqliteCursorWithRows(vm, ['count(*)'], [[filtered.length]]);
    // 按投影列返回真实值：Room 用 `SELECT 1 FROM sqlite_master ...` 判断
    // room_master_table 是否存在，返回表名会让 getLong(0) 变成 0 而误判为不存在。
    const projectionMatch = /^\s*select\s+([\s\S]*?)\s+from\s+sqlite_master/i.exec(text);
    const columns = sqliteSplitTopLevel(projectionMatch?.[1] || 'name').map((item) => item.replace(/[`"]/g, '').trim());
    const rows = filtered.map((item) => columns.map((column) => {
      if (/^sql$/i.test(column)) return db.tableSql?.[item] ?? null;
      if (/^name$/i.test(column)) return item;
      if (/^type$/i.test(column)) return 'table';
      if (/^tbl_name$/i.test(column)) return item;
      if (/^rootpage$/i.test(column)) return 0;
      if (/^[+-]?\d+$/.test(column)) return Number(column);
      return item;
    }));
    return sqliteCursorWithRows(vm, columns, rows);
  }
  const select = /^\s*select\s+([\s\S]*?)\s+from\s+[`"'\[]?([A-Za-z0-9_$]+)[`"'\]]?([\s\S]*)$/i.exec(text);
  if (select) {
    const projection = select[1].trim();
    const tableName = select[2];
    const rest = select[3] || '';
    const table = sqliteEnsureTable(vm, db, tableName);
    if (!table) return sqliteCursorWithRows(vm, [], []);
    const whereMatch = /\bwhere\s+([\s\S]*?)(?=\border\s+by\b|\bgroup\s+by\b|\blimit\b|$)/i.exec(rest);
    const orderMatch = /\border\s+by\s+[`"'\[]?([A-Za-z_][A-Za-z0-9_$.]*)[`"'\]]?(?:\s+collate\s+([A-Za-z_]+))?(?:\s+(asc|desc))?/i.exec(rest);
    const limitMatch = /\blimit\s+(\d+)/i.exec(rest);
    const state = { index: 0 };
    const matches = sqliteWhereMatcher(whereMatch?.[1] || '', bindings, state);
    const rows = (table.rows || []).filter(matches);
    if (/count\s*\(/i.test(projection)) {
      return sqliteCursorWithRows(vm, ['count(*)'], [[rows.length]]);
    }
    let ordered = rows;
    if (orderMatch) {
      const column = orderMatch[1].split('.').pop();
      const nocase = /nocase/i.test(orderMatch[2] || '');
      const direction = /desc/i.test(orderMatch[3] || '') ? -1 : 1;
      ordered = rows.slice().sort((left, right) => {
        const a = left[column];
        const b = right[column];
        if (a === b) return 0;
        if (a === null || a === undefined) return -1;
        if (b === null || b === undefined) return 1;
        if (typeof a === 'number' || typeof b === 'number' || typeof a === 'bigint' || typeof b === 'bigint') {
          return (Number(a) - Number(b)) * direction;
        }
        const sa = nocase ? String(a).toLowerCase() : String(a);
        const sb = nocase ? String(b).toLowerCase() : String(b);
        return sa.localeCompare(sb) * direction;
      });
    }
    if (limitMatch) ordered = ordered.slice(0, Number(limitMatch[1]) || 0);
    const columns = sqliteProjectionColumns(vm, db, projection, tableName);
    const data = ordered.map((row) => columns.map((column) => (column in row ? row[column] : null)));
    return sqliteCursorWithRows(vm, columns, data);
  }
  return sqliteCursorWithRows(vm, [], []);
}


function sqliteCallOpenHelper(vm, self, name, proto, args) {
  const receiver = self.$object;
  if (!receiver || typeof vm.invokeByName !== 'function') return undefined;
  try {
    return vm.invokeByName(name, proto, receiver, args);
  } catch (error) {
    if (error?.javaException || error?.name === 'VMRuntimeError') throw error;
    return undefined;
  }
}

function sqliteOpenHelperDatabase(vm, self) {
  if (self.database) return self.database;
  const db = sqliteDatabaseObject(vm, self.name, self.version);
  self.database = db;
  const proto = '(Landroid/database/sqlite/SQLiteDatabase;)V';
  sqliteCallOpenHelper(vm, self, 'onConfigure', proto, [db]);
  if (!self.created) {
    self.created = true;
    sqliteCallOpenHelper(vm, self, 'onCreate', proto, [db]);
  }
  if (!db.$peer.version) db.$peer.version = self.version | 0;
  sqliteCallOpenHelper(vm, self, 'onOpen', proto, [db]);
  return db;
}

JAVA_CORE_CLASSES['Landroid/database/Cursor;'] = nativeDef('Landroid/database/Cursor;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'getCount()I': (self) => (self.rows?.length || 0),
    'getPosition()I': (self) => self.position | 0,
    'moveToFirst()Z': (self) => {
      self.position = (self.rows?.length || 0) > 0 ? 0 : -1;
      return self.position === 0;
    },
    'moveToNext()Z': (self) => {
      self.position = (self.position | 0) + 1;
      return (self.position | 0) < (self.rows?.length || 0);
    },
    'moveToLast()Z': (self) => {
      const count = self.rows?.length || 0;
      self.position = count - 1;
      return count > 0;
    },
    'moveToPrevious()Z': (self) => {
      self.position = (self.position | 0) - 1;
      return (self.position | 0) >= 0;
    },
    'moveToPosition(I)Z': (self, [position]) => {
      self.position = position | 0;
      return (self.position | 0) >= 0 && (self.position | 0) < (self.rows?.length || 0);
    },
    'move(I)Z': (self, [offset]) => {
      self.position = (self.position | 0) + (offset | 0);
      return (self.position | 0) >= 0 && (self.position | 0) < (self.rows?.length || 0);
    },
    'isAfterLast()Z': (self) => (self.position | 0) >= (self.rows?.length || 0),
    'isBeforeFirst()Z': (self) => (self.position | 0) < 0,
    'isFirst()Z': (self) => (self.position | 0) === 0 && (self.rows?.length || 0) > 0,
    'isLast()Z': (self) => (self.position | 0) === (self.rows?.length || 0) - 1,
    'getColumnCount()I': (self) => (self.columns?.length || 0),
    'getColumnNames()[Ljava/lang/String;': (self, _args, vm) => vm.newArray('[Ljava/lang/String;', self.columns?.length || 0, self.columns || []),
    'getColumnName(I)Ljava/lang/String;': (self, [index]) => self.columns?.[index | 0] ?? null,
    'getColumnIndex(Ljava/lang/String;)I': (self, [name]) => (self.columns || []).indexOf(jsString(name)),
    'getColumnIndexOrThrow(Ljava/lang/String;)I': (self, [name], vm) => {
      const index = (self.columns || []).indexOf(jsString(name));
      if (index < 0) {
        vm.throwException('Ljava/lang/IllegalArgumentException;', `Column '${jsString(name)}' does not exist. Available columns: [${(self.columns || []).join(', ')}]`);
      }
      return index;
    },
    'getString(I)Ljava/lang/String;': (self, [index]) => {
      const value = self.rows?.[self.position | 0]?.[index | 0];
      return value === null || value === undefined ? null : String(value);
    },
    'getInt(I)I': (self, [index]) => toInt(self.rows?.[self.position | 0]?.[index | 0]),
    'getLong(I)J': (self, [index]) => toLong(self.rows?.[self.position | 0]?.[index | 0]),
    'getShort(I)S': (self, [index]) => toInt(self.rows?.[self.position | 0]?.[index | 0]),
    'getFloat(I)F': (self, [index]) => Number(self.rows?.[self.position | 0]?.[index | 0]) || 0,
    'getDouble(I)D': (self, [index]) => Number(self.rows?.[self.position | 0]?.[index | 0]) || 0,
    'getBlob(I)[B': () => null,
    'getType(I)I': (self, [index]) => {
      const value = self.rows?.[self.position | 0]?.[index | 0];
      if (value === null || value === undefined) return 0;
      return typeof value === 'number' ? 1 : 3;
    },
    'isNull(I)Z': (self, [index]) => {
      const value = self.rows?.[self.position | 0]?.[index | 0];
      return value === null || value === undefined;
    },
    'close()V': (self) => { self.closed = true; },
    'isClosed()Z': (self) => !!self.closed,
    'deactivate()V': () => undefined,
    'requery()Z': () => false,
    'getExtras()Landroid/os/Bundle;': (self) => self.extras ?? null,
    'setExtras(Landroid/os/Bundle;)V': (self, [extras]) => { self.extras = extras ?? null; },
    'getWantsAllOnMoveCalls()Z': () => false,
    'registerContentObserver(Landroid/database/ContentObserver;)V': () => undefined,
    'registerDataSetObserver(Landroid/database/DataSetObserver;)V': () => undefined,
    'unregisterContentObserver(Landroid/database/ContentObserver;)V': () => undefined,
    'unregisterDataSetObserver(Landroid/database/DataSetObserver;)V': () => undefined,
    'setNotificationUri(Landroid/content/ContentResolver;Landroid/net/Uri;)V': () => undefined,
    'getNotificationUri()Landroid/net/Uri;': () => null,
    'respond(Landroid/os/Bundle;)Landroid/os/Bundle;': (self, [extras]) => extras ?? null,
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteClosable;'] = nativeDef('Landroid/database/sqlite/SQLiteClosable;', {
  super: 'Ljava/lang/Object;',
  methods: {
    'close()V': (self) => { if (self) self.closed = true; },
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteProgram;'] = nativeDef('Landroid/database/sqlite/SQLiteProgram;', {
  super: 'Landroid/database/sqlite/SQLiteClosable;',
  ctor: peerClass(function () {
    this.bindings = [];
    this.closed = false;
  }, {}),
  methods: {
    'bindString(ILjava/lang/String;)V': (self, [index, value]) => { self.bindings[index | 0] = value ?? null; },
    'bindLong(IJ)V': (self, [index, value]) => { self.bindings[index | 0] = value; },
    'bindDouble(ID)V': (self, [index, value]) => { self.bindings[index | 0] = value; },
    'bindNull(I)V': (self, [index]) => { self.bindings[index | 0] = null; },
    'bindBlob(I[B)V': (self, [index, value]) => { self.bindings[index | 0] = value ?? null; },
    'clearBindings()V': (self) => { self.bindings = []; },
    'close()V': (self) => { self.closed = true; },
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteStatement;'] = nativeDef('Landroid/database/sqlite/SQLiteStatement;', {
  super: 'Landroid/database/sqlite/SQLiteProgram;',
  methods: {
    'execute()V': (self, _args, vm) => { sqliteExecuteStatement(self.db, self.sql, self.bindings || [], vm); },
    'executeInsert()J': (self, _args, vm) => BigInt(sqliteExecuteStatement(self.db, self.sql, self.bindings || [], vm).lastInsertRowId),
    'executeUpdateDelete()I': (self, _args, vm) => sqliteExecuteStatement(self.db, self.sql, self.bindings || [], vm).changes,
    'simpleQueryForLong()J': (self, _args, vm) => {
      const cursor = sqliteQueryCursor(vm, self.db, self.sql, self.bindings || [null]);
      return toLong(cursor.$peer?.rows?.[0]?.[0] ?? 0);
    },
    'simpleQueryForString()Ljava/lang/String;': (self, _args, vm) => {
      const cursor = sqliteQueryCursor(vm, self.db, self.sql, self.bindings || [null]);
      const value = cursor.$peer?.rows?.[0]?.[0];
      return value === null || value === undefined ? null : String(value);
    },
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteQuery;'] = nativeDef('Landroid/database/sqlite/SQLiteQuery;', {
  super: 'Landroid/database/sqlite/SQLiteProgram;',
  methods: {
    'bindAllArgsAsStrings([Ljava/lang/String;)V': (self, [args]) => {
      self.bindings = [null, ...sqliteArgsArray(args)];
    },
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteCursor;'] = nativeDef('Landroid/database/sqlite/SQLiteCursor;', {
  super: 'Landroid/database/Cursor;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.columns = [];
    this.rows = [];
    this.position = -1;
    this.closed = false;
    this.extras = null;
  }, {}),
  methods: {
    '<init>(Landroid/database/sqlite/SQLiteCursorDriver;Ljava/lang/String;Landroid/database/sqlite/SQLiteQuery;)V': (self, [_driver, _editTable, query], vm) => {
      const source = query?.$peer || query;
      const db = source?.db || null;
      const cursor = sqliteQueryCursor(vm, db, source?.sql ?? '', source?.bindings ?? []);
      const peer = cursor?.$peer || cursor;
      self.columns = peer?.columns || [];
      self.rows = peer?.rows || [];
      self.position = -1;
    },
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteDatabase;'] = nativeDef('Landroid/database/sqlite/SQLiteDatabase;', {
  super: 'Landroid/database/sqlite/SQLiteClosable;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.path = '';
    this.open = true;
    this.version = 0;
    this.transactionDepth = 0;
    this.transactionSuccessful = false;
    this.wal = false;
    this.foreignKeys = false;
    this.statements = [];
  }, {}),
  methods: {
    'execSQL(Ljava/lang/String;)V': (self, [sql], vm) => {
      const text = jsString(sql);
      (self.statements ||= []).push(text);
      if (!sqliteRegisterCreateTable(self, text)) {
        const version = /pragma\s+user_version\s*=\s*(\d+)/i.exec(text);
        if (version) self.version = Number(version[1]) | 0;
        else sqliteExecuteStatement(self, text, [], vm);
      }
    },
    'execSQL(Ljava/lang/String;[Ljava/lang/Object;)V': (self, [sql, args], vm) => {
      const text = jsString(sql);
      (self.statements ||= []).push(text);
      if (!sqliteRegisterCreateTable(self, text)) {
        const version = /pragma\s+user_version\s*=\s*(\d+)/i.exec(text);
        if (version) self.version = Number(version[1]) | 0;
        else sqliteExecuteStatement(self, text, sqliteBindingsFromArgs(args), vm);
      }
    },
    'compileStatement(Ljava/lang/String;)Landroid/database/sqlite/SQLiteStatement;': (self, [sql], vm) => {
      const statement = vm.allocateRawObject('Landroid/database/sqlite/SQLiteStatement;');
      statement.$peer = { vm, db: self, sql: jsString(sql), bindings: [], closed: false };
      return statement;
    },
    'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;': (self, [sql, args], vm) => sqliteQueryCursor(vm, self, sql, sqliteBindingsFromArgs(args)),
    'rawQueryWithFactory(Landroid/database/sqlite/SQLiteDatabase$CursorFactory;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;': (self, [factory, sql, args, _editTable], vm) => {
      const query = vm.allocateRawObject('Landroid/database/sqlite/SQLiteQuery;');
      query.$peer = { vm, db: self, sql: jsString(sql), bindings: [null, ...sqliteArgsArray(args)], closed: false };
      if (factory) {
        const database = vm.allocateRawObject('Landroid/database/sqlite/SQLiteDatabase;');
        database.$peer = { vm, ...self };
        const driver = vm.allocateRawObject('Landroid/database/sqlite/SQLiteCursorDriver;');
        driver.$peer = { vm, db: self };
        try {
          const built = vm.invokeInterface(factory, 'newCursor', '(Landroid/database/sqlite/SQLiteDatabase;Landroid/database/sqlite/SQLiteCursorDriver;Ljava/lang/String;Landroid/database/sqlite/SQLiteQuery;)Landroid/database/Cursor;', [database, driver, _editTable ?? null, query]);
          if (built) return built;
        } catch (error) {
          // CursorFactory 负责把 SupportSQLiteQuery 的绑定参数写入 SQLiteQuery；
          // 其内部构造 SQLiteCursor 失败不影响我们用宿主游标返回结果。
          if (error?.javaException) { /* 忽略游标对象构造失败 */ } else if (error?.name !== 'VMRuntimeError') throw error;
        }
      }
      return sqliteQueryCursor(vm, self, sql, query.$peer.bindings);
    },
    'query(ZLjava/lang/String;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;': (self, [distinct, table, columns, selection, args, groupBy, having, orderBy, limit], vm) => sqliteQueryCursor(vm, self, sqliteBuildQuery(distinct, table, columns, selection, groupBy, having, orderBy, limit), sqliteBindingsFromArgs(args)),
    'query(Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;': (self, [table, columns, selection, args, groupBy, having, orderBy], vm) => sqliteQueryCursor(vm, self, sqliteBuildQuery(false, table, columns, selection, groupBy, having, orderBy, null), sqliteBindingsFromArgs(args)),
    'queryWithFactory(Landroid/database/sqlite/SQLiteDatabase$CursorFactory;ZLjava/lang/String;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;': (self, [_factory, distinct, table, columns, selection, args, groupBy, having, orderBy, limit], vm) => sqliteQueryCursor(vm, self, sqliteBuildQuery(distinct, table, columns, selection, groupBy, having, orderBy, limit), sqliteBindingsFromArgs(args)),
    'insert(Ljava/lang/String;Ljava/lang/String;Landroid/content/ContentValues;)J': () => 1n,
    'insertOrThrow(Ljava/lang/String;Ljava/lang/String;Landroid/content/ContentValues;)J': () => 1n,
    'insertWithOnConflict(Ljava/lang/String;Ljava/lang/String;Landroid/content/ContentValues;I)J': () => 1n,
    'replace(Ljava/lang/String;Ljava/lang/String;Landroid/content/ContentValues;)J': () => 1n,
    'replaceOrThrow(Ljava/lang/String;Ljava/lang/String;Landroid/content/ContentValues;)J': () => 1n,
    'update(Ljava/lang/String;Landroid/content/ContentValues;Ljava/lang/String;[Ljava/lang/String;)I': () => 0,
    'updateWithOnConflict(Ljava/lang/String;Landroid/content/ContentValues;Ljava/lang/String;[Ljava/lang/String;I)I': () => 0,
    'delete(Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;)I': () => 0,
    'beginTransaction()V': (self) => { self.transactionDepth = (self.transactionDepth | 0) + 1; },
    'beginTransactionNonExclusive()V': (self) => { self.transactionDepth = (self.transactionDepth | 0) + 1; },
    'endTransaction()V': (self) => { self.transactionDepth = Math.max(0, (self.transactionDepth | 0) - 1); },
    'setTransactionSuccessful()V': (self) => { self.transactionSuccessful = true; },
    'inTransaction()Z': (self) => (self.transactionDepth | 0) > 0,
    'isDbLockedByCurrentThread()Z': () => false,
    'yieldIfContendedSafely()Z': () => false,
    'enableWriteAheadLogging()Z': (self) => { self.wal = true; return true; },
    'disableWriteAheadLogging()V': (self) => { self.wal = false; },
    'isWriteAheadLoggingEnabled()Z': (self) => !!self.wal,
    'setForeignKeyConstraintsEnabled(Z)V': (self, [enabled]) => { self.foreignKeys = !!enabled; },
    'setLocale(Ljava/util/Locale;)V': () => undefined,
    'setMaximumSize(J)J': () => 0n,
    'getMaximumSize()J': () => 0n,
    'getPath()Ljava/lang/String;': (self) => self.path || '',
    'getAttachedDbs()Ljava/util/List;': (_self, _args, vm) => makeList(vm, []),
    'isOpen()Z': (self) => !!self.open,
    'close()V': (self) => { self.open = false; },
    'isReadOnly()Z': () => false,
    'getVersion()I': (self) => self.version | 0,
    'setVersion(I)V': (self, [version]) => { self.version = version | 0; },
    'needUpgrade(I)Z': (self, [version]) => (version | 0) > (self.version | 0),
  },
});

JAVA_CORE_CLASSES['Landroid/database/sqlite/SQLiteOpenHelper;'] = nativeDef('Landroid/database/sqlite/SQLiteOpenHelper;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function (vm) {
    this.vm = vm;
    this.name = '';
    this.version = 0;
    this.database = null;
    this.created = false;
    this.walEnabled = false;
  }, {}),
  methods: {
    '<init>(Landroid/content/Context;Ljava/lang/String;Landroid/database/sqlite/SQLiteDatabase$CursorFactory;I)V': (self, [_context, name, _factory, version]) => {
      self.name = jsString(name);
      self.version = version | 0;
    },
    '<init>(Landroid/content/Context;Ljava/lang/String;Landroid/database/sqlite/SQLiteDatabase$CursorFactory;ILandroid/database/DatabaseErrorHandler;)V': (self, [_context, name, _factory, version]) => {
      self.name = jsString(name);
      self.version = version | 0;
    },
    '<init>(Landroid/content/Context;Ljava/lang/String;ILandroid/database/sqlite/SQLiteDatabase$CursorFactory;)V': (self, [_context, name, version]) => {
      self.name = jsString(name);
      self.version = version | 0;
    },
    'getWritableDatabase()Landroid/database/sqlite/SQLiteDatabase;': (_self, _args, vm) => sqliteOpenHelperDatabase(vm, _self),
    'getReadableDatabase()Landroid/database/sqlite/SQLiteDatabase;': (_self, _args, vm) => sqliteOpenHelperDatabase(vm, _self),
    'getDatabaseName()Ljava/lang/String;': (self) => self.name || '',
    'setWriteAheadLoggingEnabled(Z)V': (self, [enabled]) => { self.walEnabled = !!enabled; },
    'close()V': (self) => { if (self.database) self.database.$peer.open = false; },
    'onConfigure(Landroid/database/sqlite/SQLiteDatabase;)V': () => undefined,
    'onCreate(Landroid/database/sqlite/SQLiteDatabase;)V': () => undefined,
    'onUpgrade(Landroid/database/sqlite/SQLiteDatabase;II)V': () => undefined,
    'onDowngrade(Landroid/database/sqlite/SQLiteDatabase;II)V': () => undefined,
    'onOpen(Landroid/database/sqlite/SQLiteDatabase;)V': () => undefined,
  },
});

JAVA_CORE_CLASSES['Landroid/util/StateSet;'] = nativeDef('Landroid/util/StateSet;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  staticMethods: {
    'trimStateSet([II)[I': (_self, [stateSet, newSize], vm) => {
      const source = Array.isArray(stateSet?.$data) ? stateSet.$data : [];
      const size = Math.max(0, Math.min(toInt(newSize), source.length));
      const result = vm.newArray('[I', size, null);
      for (let index = 0; index < size; index += 1) result.$data[index] = toInt(source[index]);
      return result;
    },
    'addState([II)[I': (_self, [stateSet, state], vm) => {
      if (!isJavaArray(stateSet)) return null;
      const source = stateSet.$data;
      const result = vm.newArray('[I', source.length + 1, null);
      for (let index = 0; index < source.length; index += 1) result.$data[index] = toInt(source[index]);
      result.$data[source.length] = toInt(state);
      return result;
    },
    'addState([I[I)[I': (_self, [stateSet, otherStateSet], vm) => {
      if (!isJavaArray(stateSet)) return null;
      if (!isJavaArray(otherStateSet) || !otherStateSet.$data.length) return stateSet;
      const combined = [...stateSet.$data, ...otherStateSet.$data];
      const result = vm.newArray('[I', combined.length, null);
      for (let index = 0; index < combined.length; index += 1) result.$data[index] = toInt(combined[index]);
      return result;
    },
    'stateSetMatches([I[I)Z': (_self, [stateSpec, stateSet]) => {
      const spec = Array.isArray(stateSpec?.$data) ? stateSpec.$data : null;
      if (spec === null) return true;
      const states = Array.isArray(stateSet?.$data) ? stateSet.$data : [];
      for (const state of spec) {
        const wildcard = state === 0;
        if (wildcard) continue;
        if (!states.includes(state)) return false;
      }
      return true;
    },
    'stateSetMatches([II)Z': (_self, [stateSpec, state]) => {
      const spec = Array.isArray(stateSpec?.$data) ? stateSpec.$data : null;
      if (spec === null) return true;
      for (const expected of spec) {
        if (expected === 0) continue;
        if (expected !== toInt(state)) return false;
      }
      return true;
    },
    'isWildcard(I)Z': (_self, [state]) => toInt(state) === 0,
    'dump([I)Ljava/lang/String;': (_self, [stateSet]) => {
      const values = Array.isArray(stateSet?.$data) ? stateSet.$data : [];
      return `{${values.map((value) => toInt(value)).join(' ')}}`;
    },
  },
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/ConcurrentHashMap;'] = nativeDef('Ljava/util/concurrent/ConcurrentHashMap;', {
  super: 'Ljava/util/HashMap;',
  interfaces: ['Ljava/util/concurrent/ConcurrentMap;'],
  ctor: peerClass(function () {
    this.map = new Map();
  }, { map: new Map() }),
  methods: mapMethods(),
});

JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/ReentrantLock;'] = nativeDef('Ljava/util/concurrent/locks/ReentrantLock;', {
  super: 'Ljava/lang/Object;',
  interfaces: ['Ljava/util/concurrent/locks/Lock;'],
  ctor: peerClass(function () {
    this.owner = null;
    this.holdCount = 0;
  }, { owner: null, holdCount: 0 }),
  methods: {
    '<init>()V': () => undefined,
    '<init>(Z)V': () => undefined,
    'lock()V': (self) => {
      self.holdCount = (self.holdCount ?? 0) + 1;
    },
    'lockInterruptibly()V': (self) => {
      self.holdCount = (self.holdCount ?? 0) + 1;
    },
    'tryLock()Z': (self) => {
      self.holdCount = (self.holdCount ?? 0) + 1;
      return true;
    },
    'tryLock(JLjava/util/concurrent/TimeUnit;)Z': (self) => {
      self.holdCount = (self.holdCount ?? 0) + 1;
      return true;
    },
    'unlock()V': (self) => {
      if ((self.holdCount ?? 0) > 0) self.holdCount -= 1;
      if (!self.holdCount) self.owner = null;
    },
    'isLocked()Z': (self) => (self.holdCount ?? 0) > 0,
    'isHeldByCurrentThread()Z': (self) => (self.holdCount ?? 0) > 0,
    'getHoldCount()I': (self) => self.holdCount ?? 0,
    'hasQueuedThreads()Z': () => false,
    'getQueueLength()I': () => 0,
    'isFair()Z': () => false,
    'newCondition()Ljava/util/concurrent/locks/Condition;': () => null,
  },
});

/**
 * 协作式 VM 里的阻塞原语：不能真正挂起 JS 主线程，否则定时器和 UI 线程都会停摆。
 * 用虚拟时钟推进来兑现 park 的等待语义，让 Future.get(timeout) 之类的轮询能按截止时间退出。
 */
function advanceVirtualClock(vm, milliseconds) {
  if (!vm) return;
  const delta = Math.max(0, Math.min(Number(milliseconds) || 0, 250));
  vm.clockOffset = (vm.clockOffset || 0) + delta;
  vm.parkTicks = (vm.parkTicks || 0) + 1;
  // 协作式 VM 无法真正挂起 JS 线程：空闲 worker 会 park 后立刻被唤醒并无限自旋。
  // 达到预算后结束该线程任务，避免一个后台线程吃满指令上限、阻塞整个 UI。
  if (vm.parkTicks > 4000) {
    vm.parkTicks = 0;
    throw new Error('vm-thread-exit');
  }
}

JAVA_CORE_CLASSES['Ljava/util/concurrent/locks/LockSupport;'] = nativeDef('Ljava/util/concurrent/locks/LockSupport;', {
  super: 'Ljava/lang/Object;',
  ctor: peerClass(function () {}, {}),
  staticMethods: {
    'park()V': (_self, _args, vm) => { advanceVirtualClock(vm, 1); },
    'park(Ljava/lang/Object;)V': (_self, _args, vm) => { advanceVirtualClock(vm, 1); },
    'parkNanos(J)V': (_self, [nanos], vm) => { advanceVirtualClock(vm, Number(toLong(nanos)) / 1e6); },
    'parkNanos(Ljava/lang/Object;J)V': (_self, [_blocker, nanos], vm) => { advanceVirtualClock(vm, Number(toLong(nanos)) / 1e6); },
    'parkUntil(J)V': (_self, [deadline], vm) => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      advanceVirtualClock(vm, Number(toLong(deadline)) - now);
    },
    'unpark(Ljava/lang/Thread;)V': () => undefined,
    'getBlocker(Ljava/lang/Thread;)Ljava/lang/Object;': () => null,
  },
});
