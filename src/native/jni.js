/**
 * JNI 桥接层：构造 JavaVM / JNIEnv 函数表，实现常用 JNI 函数。
 */
import { JavaArray, JavaObject, isJavaArray, isJavaObject } from '../runtime/values.js';
import { parseProtoDescriptor } from '../runtime/xposed.js';

// 标准 JNINativeInterface_ 顺序（与 Android jni.h 一致）
const JNI_FUNCTIONS = [
  'reserved0', 'reserved1', 'reserved2', 'reserved3',
  'GetVersion', 'DefineClass', 'FindClass', 'FromReflectedMethod', 'FromReflectedField',
  'ToReflectedMethod', 'GetSuperclass', 'IsAssignableFrom', 'ToReflectedField',
  'Throw', 'ThrowNew', 'ExceptionOccurred', 'ExceptionDescribe', 'ExceptionClear',
  'FatalError', 'PushLocalFrame', 'PopLocalFrame', 'NewGlobalRef', 'DeleteGlobalRef',
  'DeleteLocalRef', 'IsSameObject', 'NewLocalRef', 'EnsureLocalCapacity',
  'AllocObject', 'NewObject', 'NewObjectV', 'NewObjectA', 'GetObjectClass', 'IsInstanceOf',
  'GetMethodID',
  'CallObjectMethod', 'CallObjectMethodV', 'CallObjectMethodA',
  'CallBooleanMethod', 'CallBooleanMethodV', 'CallBooleanMethodA',
  'CallByteMethod', 'CallByteMethodV', 'CallByteMethodA',
  'CallCharMethod', 'CallCharMethodV', 'CallCharMethodA',
  'CallShortMethod', 'CallShortMethodV', 'CallShortMethodA',
  'CallIntMethod', 'CallIntMethodV', 'CallIntMethodA',
  'CallLongMethod', 'CallLongMethodV', 'CallLongMethodA',
  'CallFloatMethod', 'CallFloatMethodV', 'CallFloatMethodA',
  'CallDoubleMethod', 'CallDoubleMethodV', 'CallDoubleMethodA',
  'CallVoidMethod', 'CallVoidMethodV', 'CallVoidMethodA',
  'CallNonvirtualObjectMethod', 'CallNonvirtualObjectMethodV', 'CallNonvirtualObjectMethodA',
  'CallNonvirtualBooleanMethod', 'CallNonvirtualBooleanMethodV', 'CallNonvirtualBooleanMethodA',
  'CallNonvirtualByteMethod', 'CallNonvirtualByteMethodV', 'CallNonvirtualByteMethodA',
  'CallNonvirtualCharMethod', 'CallNonvirtualCharMethodV', 'CallNonvirtualCharMethodA',
  'CallNonvirtualShortMethod', 'CallNonvirtualShortMethodV', 'CallNonvirtualShortMethodA',
  'CallNonvirtualIntMethod', 'CallNonvirtualIntMethodV', 'CallNonvirtualIntMethodA',
  'CallNonvirtualLongMethod', 'CallNonvirtualLongMethodV', 'CallNonvirtualLongMethodA',
  'CallNonvirtualFloatMethod', 'CallNonvirtualFloatMethodV', 'CallNonvirtualFloatMethodA',
  'CallNonvirtualDoubleMethod', 'CallNonvirtualDoubleMethodV', 'CallNonvirtualDoubleMethodA',
  'CallNonvirtualVoidMethod', 'CallNonvirtualVoidMethodV', 'CallNonvirtualVoidMethodA',
  'GetFieldID',
  'GetObjectField', 'GetBooleanField', 'GetByteField', 'GetCharField', 'GetShortField',
  'GetIntField', 'GetLongField', 'GetFloatField', 'GetDoubleField',
  'SetObjectField', 'SetBooleanField', 'SetByteField', 'SetCharField', 'SetShortField',
  'SetIntField', 'SetLongField', 'SetFloatField', 'SetDoubleField',
  'GetStaticMethodID',
  'CallStaticObjectMethod', 'CallStaticObjectMethodV', 'CallStaticObjectMethodA',
  'CallStaticBooleanMethod', 'CallStaticBooleanMethodV', 'CallStaticBooleanMethodA',
  'CallStaticByteMethod', 'CallStaticByteMethodV', 'CallStaticByteMethodA',
  'CallStaticCharMethod', 'CallStaticCharMethodV', 'CallStaticCharMethodA',
  'CallStaticShortMethod', 'CallStaticShortMethodV', 'CallStaticShortMethodA',
  'CallStaticIntMethod', 'CallStaticIntMethodV', 'CallStaticIntMethodA',
  'CallStaticLongMethod', 'CallStaticLongMethodV', 'CallStaticLongMethodA',
  'CallStaticFloatMethod', 'CallStaticFloatMethodV', 'CallStaticFloatMethodA',
  'CallStaticDoubleMethod', 'CallStaticDoubleMethodV', 'CallStaticDoubleMethodA',
  'CallStaticVoidMethod', 'CallStaticVoidMethodV', 'CallStaticVoidMethodA',
  'GetStaticFieldID',
  'GetStaticObjectField', 'GetStaticBooleanField', 'GetStaticByteField', 'GetStaticCharField',
  'GetStaticShortField', 'GetStaticIntField', 'GetStaticLongField', 'GetStaticFloatField', 'GetStaticDoubleField',
  'SetStaticObjectField', 'SetStaticBooleanField', 'SetStaticByteField', 'SetStaticCharField',
  'SetStaticShortField', 'SetStaticIntField', 'SetStaticLongField', 'SetStaticFloatField', 'SetStaticDoubleField',
  'NewString', 'GetStringLength', 'GetStringChars', 'ReleaseStringChars',
  'NewStringUTF', 'GetStringUTFLength', 'GetStringUTFChars', 'ReleaseStringUTFChars',
  'GetArrayLength', 'NewObjectArray', 'GetObjectArrayElement', 'SetObjectArrayElement',
  'NewBooleanArray', 'NewByteArray', 'NewCharArray', 'NewShortArray', 'NewIntArray', 'NewLongArray',
  'NewFloatArray', 'NewDoubleArray',
  'GetBooleanArrayElements', 'GetByteArrayElements', 'GetCharArrayElements', 'GetShortArrayElements',
  'GetIntArrayElements', 'GetLongArrayElements', 'GetFloatArrayElements', 'GetDoubleArrayElements',
  'ReleaseBooleanArrayElements', 'ReleaseByteArrayElements', 'ReleaseCharArrayElements',
  'ReleaseShortArrayElements', 'ReleaseIntArrayElements', 'ReleaseLongArrayElements',
  'ReleaseFloatArrayElements', 'ReleaseDoubleArrayElements',
  'GetBooleanArrayRegion', 'GetByteArrayRegion', 'GetCharArrayRegion', 'GetShortArrayRegion',
  'GetIntArrayRegion', 'GetLongArrayRegion', 'GetFloatArrayRegion', 'GetDoubleArrayRegion',
  'SetBooleanArrayRegion', 'SetByteArrayRegion', 'SetCharArrayRegion', 'SetShortArrayRegion',
  'SetIntArrayRegion', 'SetLongArrayRegion', 'SetFloatArrayRegion', 'SetDoubleArrayRegion',
  'RegisterNatives', 'UnregisterNatives', 'MonitorEnter', 'MonitorExit',
  'GetJavaVM', 'GetStringRegion', 'GetStringUTFRegion',
  'GetPrimitiveArrayCritical', 'ReleasePrimitiveArrayCritical',
  'GetStringCritical', 'ReleaseStringCritical',
  'NewWeakGlobalRef', 'DeleteWeakGlobalRef', 'ExceptionCheck',
  'NewDirectByteBuffer', 'GetDirectBufferAddress', 'GetDirectBufferCapacity', 'GetObjectRefType',
];

const JNI_INDEX = new Map(JNI_FUNCTIONS.map((name, index) => [name, index]));

function jarg(cpu, i) {
  if (i < 3) return cpu.r[i + 1] >>> 0;
  return cpu.readU32((cpu.r[13] + (i - 3) * 4) >>> 0) >>> 0;
}

function readCStr(cpu, ptr) {
  if (!ptr) return '';
  return cpu.memory.readCString(ptr);
}

function scratchF64Bits(value) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, Number(value), true);
  return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
}

function bitsF64(bits) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(0, Number(bits & 0xffffffffn), true);
  view.setUint32(4, Number((bits >> 32n) & 0xffffffffn), true);
  return view.getFloat64(0, true);
}

export function createJniEnv(runtime) {
  const mem = runtime.memory;
  const vm = runtime.vm;

  // 句柄表已经由 runtime 提供 createHandle/getHandle/removeHandle
  const refs = runtime;

  const handlers = {
    GetVersion: () => 0x00010006,
    FindClass: (cpu) => {
      const name = readCStr(cpu, jarg(cpu, 0));
      let descriptor = name;
      if (!descriptor.startsWith('[')) {
        if (!descriptor.startsWith('L')) descriptor = `L${descriptor};`;
      }
      return runtime.createHandle('class', { descriptor });
    },
    GetSuperclass: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      if (!clazz || clazz.kind !== 'class') return 0;
      const desc = clazz.value.descriptor;
      if (desc === 'Ljava/lang/Object;') return 0;
      const rc = vm?.registry?.resolve?.(desc);
      const superDesc = rc?.superDescriptor || 'Ljava/lang/Object;';
      return runtime.createHandle('class', { descriptor: superDesc });
    },
    IsAssignableFrom: () => 1,
    RegisterNatives: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      const methodsPtr = jarg(cpu, 1);
      const count = jarg(cpu, 2) | 0;
      if (!clazz || clazz.kind !== 'class') return -1;
      const classDesc = clazz.value.descriptor;
      for (let i = 0; i < count; i += 1) {
        const entry = (methodsPtr + i * 12) >>> 0;
        const name = mem.readCString(mem.readU32(entry));
        const sig = mem.readCString(mem.readU32(entry + 4));
        const fnPtr = mem.readU32(entry + 8) >>> 0;
        runtime.registerNativeMethod(classDesc, name, sig, fnPtr);
      }
      return 0;
    },
    UnregisterNatives: () => 0,
    Throw: (cpu) => {
      const ex = runtime.getHandle(jarg(cpu, 0));
      runtime.logToVm('error', `[JNI] Throw ${ex?.value?.descriptor || ''}`);
      return 0;
    },
    ThrowNew: (cpu) => {
      const cls = runtime.getHandle(jarg(cpu, 0));
      const msg = readCStr(cpu, jarg(cpu, 1));
      runtime.logToVm('error', `[JNI] ThrowNew ${cls?.value?.descriptor || ''}: ${msg}`);
      return 0;
    },
    ExceptionOccurred: () => 0,
    ExceptionCheck: () => 0,
    ExceptionDescribe: () => undefined,
    ExceptionClear: () => undefined,
    FatalError: (cpu) => {
      runtime.logToVm('error', `[JNI] FatalError: ${readCStr(cpu, jarg(cpu, 0))}`);
      throw new Error('JNI FatalError');
    },
    PushLocalFrame: () => 0,
    PopLocalFrame: () => 0,
    NewGlobalRef: (cpu) => {
      const h = jarg(cpu, 0);
      if (!h) return 0;
      const entry = runtime.getHandle(h);
      if (!entry) return 0;
      return runtime.createHandle(entry.kind, entry.value);
    },
    NewLocalRef: (cpu) => {
      const h = jarg(cpu, 0);
      if (!h) return 0;
      const entry = runtime.getHandle(h);
      if (!entry) return 0;
      return runtime.createHandle(entry.kind, entry.value);
    },
    DeleteGlobalRef: (cpu) => { runtime.removeHandle(jarg(cpu, 0)); return undefined; },
    DeleteLocalRef: (cpu) => { runtime.removeHandle(jarg(cpu, 0)); return undefined; },
    DeleteWeakGlobalRef: (cpu) => { runtime.removeHandle(jarg(cpu, 0)); return undefined; },
    IsSameObject: (cpu) => {
      const a = runtime.getHandle(jarg(cpu, 0));
      const b = runtime.getHandle(jarg(cpu, 1));
      if (!a || !b) return (a ? 1 : 0) === (b ? 1 : 0) ? 1 : 0;
      return a.value === b.value ? 1 : 0;
    },

    NewStringUTF: (cpu) => {
      const str = readCStr(cpu, jarg(cpu, 0));
      return runtime.createHandle('string', str);
    },
    GetStringLength: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      if (!h) return 0;
      return String(h.value).length;
    },
    GetStringUTFLength: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      if (!h) return 0;
      return new TextEncoder().encode(String(h.value)).length;
    },
    GetStringUTFChars: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      const isCopy = jarg(cpu, 1);
      if (!h) return 0;
      const str = String(h.value);
      const addr = mem.cstrAlloc(str);
      if (isCopy) mem.writeU32(isCopy, 1);
      return addr;
    },
    ReleaseStringUTFChars: () => undefined,
    GetStringChars: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      const isCopy = jarg(cpu, 1);
      if (!h) return 0;
      const str = String(h.value);
      const addr = mem.alloc((str.length + 1) * 2, 2);
      for (let i = 0; i < str.length; i += 1) mem.writeU16(addr + i * 2, str.charCodeAt(i));
      mem.writeU16(addr + str.length * 2, 0);
      if (isCopy) mem.writeU32(isCopy, 1);
      return addr;
    },
    ReleaseStringChars: () => undefined,
    GetStringUTFRegion: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      const start = jarg(cpu, 1) | 0;
      const len = jarg(cpu, 2) | 0;
      const buf = jarg(cpu, 3);
      if (h && buf) {
        const bytes = new TextEncoder().encode(String(h.value).slice(start, start + len));
        mem.writeBytes(buf, bytes);
        mem.writeU8(buf + bytes.length, 0);
      }
      return undefined;
    },
    GetStringRegion: (cpu) => {
      const h = runtime.getHandle(jarg(cpu, 0));
      const start = jarg(cpu, 1) | 0;
      const len = jarg(cpu, 2) | 0;
      const buf = jarg(cpu, 3);
      if (h && buf) {
        const str = String(h.value);
        for (let i = 0; i < len; i += 1) mem.writeU16(buf + i * 2, str.charCodeAt(start + i) || 0);
      }
      return undefined;
    },

    GetArrayLength: (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      const data = runtime.arrayData(entry?.value);
      return data ? data.length : 0;
    },
    NewObjectArray: (cpu) => {
      const len = jarg(cpu, 0) | 0;
      const clazz = runtime.getHandle(jarg(cpu, 1));
      const desc = clazz?.value?.descriptor || 'Ljava/lang/Object;';
      const elemDesc = desc.startsWith('[') ? desc.slice(1) : desc;
      const arr = new JavaArray(`[${elemDesc}`, new Array(Math.max(0, len)).fill(null), vm);
      return runtime.createHandle('array', arr);
    },
    GetObjectArrayElement: (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      const index = jarg(cpu, 1) | 0;
      const data = runtime.arrayData(entry?.value);
      return runtime.toJniRef(data ? data[index] : null);
    },
    SetObjectArrayElement: (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      const index = jarg(cpu, 1) | 0;
      const valueHandle = jarg(cpu, 2);
      const data = runtime.arrayData(entry?.value);
      if (data) data[index] = runtime.fromJniRef(valueHandle);
      return undefined;
    },
    NewBooleanArray: (cpu) => runtime.newPrimitiveArray('[Z', jarg(cpu, 0) | 0),
    NewByteArray: (cpu) => runtime.newPrimitiveArray('[B', jarg(cpu, 0) | 0),
    NewCharArray: (cpu) => runtime.newPrimitiveArray('[C', jarg(cpu, 0) | 0),
    NewShortArray: (cpu) => runtime.newPrimitiveArray('[S', jarg(cpu, 0) | 0),
    NewIntArray: (cpu) => runtime.newPrimitiveArray('[I', jarg(cpu, 0) | 0),
    NewLongArray: (cpu) => runtime.newPrimitiveArray('[J', jarg(cpu, 0) | 0),
    NewFloatArray: (cpu) => runtime.newPrimitiveArray('[F', jarg(cpu, 0) | 0),
    NewDoubleArray: (cpu) => runtime.newPrimitiveArray('[D', jarg(cpu, 0) | 0),

    GetObjectClass: (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      let descriptor = 'Ljava/lang/Object;';
      if (entry) {
        if (entry.kind === 'string') descriptor = 'Ljava/lang/String;';
        else if (entry.kind === 'array') descriptor = entry.value?.$type || '[Ljava/lang/Object;';
        else if (isJavaObject(entry.value)) {
          descriptor = vm?.registry?.classNameOf?.(entry.value) || entry.value.$nativeClass || 'Ljava/lang/Object;';
        }
      }
      return runtime.createHandle('class', { descriptor });
    },
    IsInstanceOf: () => 1,
    GetMethodID: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      const name = readCStr(cpu, jarg(cpu, 1));
      const sig = readCStr(cpu, jarg(cpu, 2));
      if (!clazz) return 0;
      return runtime.createHandle('method', { classDesc: clazz.value.descriptor, name, sig });
    },
    GetStaticMethodID: (cpu) => handlers.GetMethodID(cpu),
    GetFieldID: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      const name = readCStr(cpu, jarg(cpu, 1));
      const sig = readCStr(cpu, jarg(cpu, 2));
      if (!clazz) return 0;
      return runtime.createHandle('field', { classDesc: clazz.value.descriptor, name, sig });
    },
    GetStaticFieldID: (cpu) => handlers.GetFieldID(cpu),
    GetJavaVM: (cpu) => {
      const out = jarg(cpu, 0);
      if (out) mem.writeU32(out, runtime.vmStructAddr);
      return 0;
    },
    NewObject: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      if (!clazz) return 0;
      const descriptor = clazz.value.descriptor;
      try {
        const obj = vm.instantiate(descriptor, []);
        return runtime.toJniRef(obj);
      } catch (error) {
        runtime.logToVm('warn', `[JNI] NewObject ${descriptor} 失败: ${error.message}`);
        return 0;
      }
    },
    NewObjectV: (cpu) => handlers.NewObject(cpu),
    NewObjectA: (cpu) => handlers.NewObject(cpu),
    AllocObject: (cpu) => {
      const clazz = runtime.getHandle(jarg(cpu, 0));
      if (!clazz) return 0;
      try {
        const obj = vm.allocateRawObject(clazz.value.descriptor);
        return runtime.toJniRef(obj);
      } catch {
        return 0;
      }
    },
    MonitorEnter: () => 0,
    MonitorExit: () => 0,
    NewDirectByteBuffer: () => 0,
    GetDirectBufferAddress: () => 0,
    GetDirectBufferCapacity: () => 0,
    GetObjectRefType: () => 1,
  };

  // 数组元素访问
  const arrayElementSize = (desc) => {
    if (!desc) return 4;
    const t = desc.replace(/^\[+/, '');
    if (t === 'B' || t === 'Z') return 1;
    if (t === 'C' || t === 'S') return 2;
    if (t === 'J' || t === 'D') return 8;
    return 4;
  };
  const copyArrayOut = (cpu, handle, isCopyArg) => {
    const entry = runtime.getHandle(handle);
    const arr = entry?.value;
    const data = runtime.arrayData(arr);
    if (!data) return 0;
    const type = arr?.$type || '[I';
    const elem = type.replace(/^\[+/, '');
    const size = arrayElementSize(type);
    const addr = mem.alloc(Math.max(1, data.length * size), size);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      if (elem === 'J') mem.writeI64(addr + i * 8, BigInt(v ?? 0));
      else if (elem === 'D') mem.writeF64(addr + i * 8, Number(v ?? 0));
      else if (elem === 'F') mem.writeF32(addr + i * 4, Number(v ?? 0));
      else if (elem === 'C') mem.writeU16(addr + i * 2, Number(v ?? 0));
      else if (elem === 'S') mem.writeI16(addr + i * 2, Number(v ?? 0));
      else if (elem === 'B' || elem === 'Z') mem.writeU8(addr + i, Number(v ?? 0));
      else mem.writeI32(addr + i * 4, Number(v ?? 0));
    }
    if (isCopyArg) mem.writeU32(isCopyArg, 1);
    runtime.arrayBuffers.set(addr, { handle, length: data.length });
    return addr;
  };
  const copyArrayBack = (cpu, addr, mode) => {
    const info = runtime.arrayBuffers.get(addr >>> 0);
    if (!info) return;
    if (mode === 2) return; // JNI_ABORT
    const entry = runtime.getHandle(info.handle);
    const arr = entry?.value;
    const data = runtime.arrayData(arr);
    if (!data) return;
    const type = arr?.$type || '[I';
    const elem = type.replace(/^\[+/, '');
    const size = arrayElementSize(type);
    for (let i = 0; i < info.length; i += 1) {
      if (elem === 'J') data[i] = mem.readI64(addr + i * 8);
      else if (elem === 'D') data[i] = mem.readF64(addr + i * 8);
      else if (elem === 'F') data[i] = mem.readF32(addr + i * 4);
      else if (elem === 'C' || elem === 'S') data[i] = mem.readI16(addr + i * 2);
      else if (elem === 'B' || elem === 'Z') data[i] = mem.readI8(addr + i);
      else data[i] = mem.readI32(addr + i * 4);
    }
  };
  for (const [prefix, type] of [
    ['Boolean', 'Z'], ['Byte', 'B'], ['Char', 'C'], ['Short', 'S'], ['Int', 'I'], ['Long', 'J'], ['Float', 'F'], ['Double', 'D'],
  ]) {
    handlers[`Get${prefix}ArrayElements`] = (cpu) => copyArrayOut(cpu, jarg(cpu, 0), jarg(cpu, 1));
    handlers[`Release${prefix}ArrayElements`] = (cpu) => {
      copyArrayBack(cpu, jarg(cpu, 0), jarg(cpu, 2) | 0);
      return undefined;
    };
    handlers[`Get${prefix}ArrayRegion`] = (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      const data = runtime.arrayData(entry?.value);
      const start = jarg(cpu, 1) | 0;
      const len = jarg(cpu, 2) | 0;
      const buf = jarg(cpu, 3);
      if (!data || !buf) return undefined;
      const typeDesc = `[${type}`;
      const size = arrayElementSize(typeDesc);
      for (let i = 0; i < len; i += 1) {
        const v = data[start + i] ?? 0;
        const addr = buf + i * size;
        if (type === 'J') mem.writeI64(addr, BigInt(v));
        else if (type === 'D') mem.writeF64(addr, Number(v));
        else if (type === 'F') mem.writeF32(addr, Number(v));
        else if (type === 'C' || type === 'S') mem.writeU16(addr, Number(v));
        else if (type === 'B' || type === 'Z') mem.writeU8(addr, Number(v));
        else mem.writeI32(addr, Number(v));
      }
      return undefined;
    };
    handlers[`Set${prefix}ArrayRegion`] = (cpu) => {
      const entry = runtime.getHandle(jarg(cpu, 0));
      const data = runtime.arrayData(entry?.value);
      const start = jarg(cpu, 1) | 0;
      const len = jarg(cpu, 2) | 0;
      const buf = jarg(cpu, 3);
      if (!data || !buf) return undefined;
      const typeDesc = `[${type}`;
      const size = arrayElementSize(typeDesc);
      for (let i = 0; i < len; i += 1) {
        const addr = buf + i * size;
        let v;
        if (type === 'J') v = mem.readI64(addr);
        else if (type === 'D') v = mem.readF64(addr);
        else if (type === 'F') v = mem.readF32(addr);
        else if (type === 'C' || type === 'S') v = mem.readU16(addr);
        else if (type === 'B' || type === 'Z') v = mem.readU8(addr);
        else v = mem.readI32(addr);
        data[start + i] = v;
      }
      return undefined;
    };
  }
  handlers.GetPrimitiveArrayCritical = (cpu) => handlers.GetByteArrayElements(cpu);
  handlers.ReleasePrimitiveArrayCritical = (cpu) => undefined;

  // 方法调用：C++ 包装通常会调用 *MethodV 变体
  const callMethod = (cpu, isStatic, returnKind) => {
    const objHandle = jarg(cpu, 0);
    const methodHandle = jarg(cpu, 1);
    const method = runtime.getHandle(methodHandle)?.value;
    if (!method) return 0;
    const proto = parseProtoDescriptor(method.sig || '()V');
    const args = [];
    // 读取参数：支持简单情况，按寄存器/栈读取（未展开 va_list 场景时按 r3 起算）
    let argIndex = 2; // jarg 0=obj,1=methodId
    for (const param of proto.parameters) {
      if (param === 'D' || param === 'J') {
        if ((argIndex & 1) !== 0) argIndex += 1;
        const isD = param === 'D';
        const lo = jarg(cpu, argIndex);
        const hi = jarg(cpu, argIndex + 1);
        argIndex += 2;
        const bits = (BigInt(hi) << 32n) | BigInt(lo);
        args.push(param === 'D' ? bitsF64(bits) : BigInt.asIntN(64, bits));
        void isD;
      } else if (param === 'F') {
        const buf = new ArrayBuffer(4);
        new DataView(buf).setUint32(0, jarg(cpu, argIndex), true);
        args.push(new DataView(buf).getFloat32(0, true));
        argIndex += 1;
      } else if (param === 'I' || param === 'S' || param === 'B' || param === 'C' || param === 'Z') {
        args.push(jarg(cpu, argIndex) | 0);
        argIndex += 1;
      } else {
        args.push(runtime.fromJniRef(jarg(cpu, argIndex)));
        argIndex += 1;
      }
    }
    try {
      let receiver = null;
      let classDesc = method.classDesc;
      if (!isStatic) {
        receiver = runtime.fromJniRef(objHandle);
        if (isJavaObject(receiver)) classDesc = vm.registry.classNameOf(receiver) || classDesc;
      }
      const ref = { classDesc, name: method.name, proto };
      const result = vm.invoke(ref, receiver, args, isStatic ? 'static' : 'virtual');
      void returnKind;
      return runtime.toJniReturn(proto.returnType, result);
    } catch (error) {
      runtime.logToVm('warn', `[JNI] 调用 ${method.classDesc}.${method.name}${method.sig} 失败: ${error.message}`);
      return 0;
    }
  };
  const methodKinds = ['Object', 'Boolean', 'Byte', 'Char', 'Short', 'Int', 'Long', 'Float', 'Double', 'Void'];
  for (const kind of methodKinds) {
    handlers[`Call${kind}MethodV`] = (cpu) => callMethod(cpu, false, kind);
    handlers[`Call${kind}Method`] = (cpu) => callMethod(cpu, false, kind);
    handlers[`Call${kind}MethodA`] = (cpu) => callMethod(cpu, false, kind);
    handlers[`CallStatic${kind}MethodV`] = (cpu) => callMethod(cpu, true, kind);
    handlers[`CallStatic${kind}Method`] = (cpu) => callMethod(cpu, true, kind);
    handlers[`CallStatic${kind}MethodA`] = (cpu) => callMethod(cpu, true, kind);
  }

  // 字段访问最小实现（dex 对象字段）
  const fieldKey = (field, sig) => `${field}:${sig}`;
  handlers.GetIntField = (cpu) => runtime.readFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value) | 0;
  handlers.GetLongField = (cpu) => {
    const v = runtime.readFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value);
    return BigInt(v ?? 0);
  };
  handlers.GetBooleanField = (cpu) => (runtime.readFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value) ? 1 : 0);
  handlers.GetObjectField = (cpu) => runtime.toJniRef(runtime.readFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value));
  handlers.SetIntField = (cpu) => { runtime.writeFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value, jarg(cpu, 2) | 0); return undefined; };
  handlers.SetBooleanField = (cpu) => { runtime.writeFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value, jarg(cpu, 2) ? 1 : 0); return undefined; };
  handlers.SetObjectField = (cpu) => { runtime.writeFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value, runtime.fromJniRef(jarg(cpu, 2))); return undefined; };
  handlers.SetLongField = (cpu) => { runtime.writeFieldValue(vm, runtime.getHandle(jarg(cpu, 0))?.value, runtime.getHandle(jarg(cpu, 1))?.value, BigInt.asIntN(64, (BigInt(jarg(cpu, 2)) << 32n) | BigInt(jarg(cpu, 3)))); return undefined; };
  void fieldKey;
  void refs;

  // 生成函数表
  const tableAddr = mem.alloc(JNI_FUNCTIONS.length * 4 + 64, 8);
  for (let i = 0; i < JNI_FUNCTIONS.length; i += 1) {
    const name = JNI_FUNCTIONS[i];
    const impl = handlers[name];
    const stubAddr = runtime.registerStub(`JNI:${name}`, (cpu) => {
      if (impl) return impl(cpu);
      if (!runtime.warnedMissingJni.has(name)) {
        runtime.warnedMissingJni.add(name);
        runtime.logToVm('debug', `[JNI] 未实现 ${name}，返回默认值 0`);
      }
      return 0;
    });
    mem.writeU32(tableAddr + i * 4, stubAddr);
  }
  // JNIEnv 结构：首字为函数表指针
  const envAddr = mem.alloc(16, 8);
  mem.writeU32(envAddr, tableAddr);
  // JavaVM 结构
  const vmTable = mem.alloc(32, 4);
  const getEnvStub = runtime.registerStub('JavaVM:GetEnv', (cpu) => {
    const outPtr = cpu.r[1] >>> 0;
    if (outPtr) mem.writeU32(outPtr, envAddr);
    return 0;
  });
  const attachStub = runtime.registerStub('JavaVM:AttachCurrentThread', (cpu) => {
    const outPtr = cpu.r[1] >>> 0;
    if (outPtr) mem.writeU32(outPtr, envAddr);
    return 0;
  });
  for (let i = 0; i < 8; i += 1) mem.writeU32(vmTable + i * 4, 0);
  mem.writeU32(vmTable + 12, runtime.registerStub('JavaVM:Destroy', () => 0));
  mem.writeU32(vmTable + 16, attachStub);
  mem.writeU32(vmTable + 20, runtime.registerStub('JavaVM:Detach', () => 0));
  mem.writeU32(vmTable + 24, getEnvStub);
  const vmStructAddr = mem.alloc(16, 8);
  mem.writeU32(vmStructAddr, vmTable);
  runtime.envAddr = envAddr;
  runtime.vmStructAddr = vmStructAddr;
  return { envAddr, vmStructAddr, tableAddr };
}

export { JNI_FUNCTIONS, JNI_INDEX, scratchF64Bits };
