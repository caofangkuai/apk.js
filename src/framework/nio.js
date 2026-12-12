import { NativeClassDef } from '../runtime/class-registry.js';
import { floatBitsToNumber, numberToFloatBits, toInt, toLong } from '../runtime/values.js';

/**
 * java.nio 缓冲区在宿主侧的表示：所有类型都共享同一份字节数组 `bytes`，
 * 视图（slice / asFloatBuffer 等）只改写 `base` 与容量，读写都落在同一块内存上，
 * 因此 ByteBuffer 与它派生出的 FloatBuffer 能看到彼此写入的内容。
 */
const ELEMENT_SIZE = { byte: 1, short: 2, int: 4, float: 4, long: 8, double: 8 };
const TYPE_CHAR = { byte: 'B', short: 'S', int: 'I', float: 'F', long: 'J', double: 'D' };
const ARRAY_TYPE = { byte: '[B', short: '[S', int: '[I', float: '[F', long: '[J', double: '[D' };
const BUFFER_DESCRIPTOR = {
  byte: 'Ljava/nio/ByteBuffer;',
  short: 'Ljava/nio/ShortBuffer;',
  int: 'Ljava/nio/IntBuffer;',
  float: 'Ljava/nio/FloatBuffer;',
  long: 'Ljava/nio/LongBuffer;',
  double: 'Ljava/nio/DoubleBuffer;',
};

const DOUBLE_SCRATCH = new DataView(new ArrayBuffer(8));

function byteAt(peer, offset) {
  const value = peer.bytes[offset];
  return value === undefined ? 0 : value & 0xff;
}

function readUint(peer, offset, size) {
  if (size === 8) {
    let value = 0n;
    for (let i = 0; i < 8; i++) {
      const shift = peer.order === 'little' ? 7 - i : i;
      value = (value << 8n) | BigInt(byteAt(peer, offset + shift));
    }
    return value;
  }
  let value = 0;
  for (let i = 0; i < size; i++) {
    const shift = peer.order === 'little' ? size - 1 - i : i;
    value = value * 256 + byteAt(peer, offset + shift);
  }
  return value;
}

function writeUint(peer, offset, size, raw) {
  if (size === 8) {
    let value = typeof raw === 'bigint' ? BigInt.asUintN(64, raw) : BigInt(Math.trunc(Number(raw) || 0));
    value = BigInt.asUintN(64, value);
    for (let i = 0; i < 8; i++) {
      const shift = peer.order === 'little' ? i : 7 - i;
      peer.bytes[offset + shift] = Number((value >> BigInt(i * 8)) & 0xffn);
    }
    return;
  }
  const numeric = Math.trunc(Number(raw) || 0);
  const value = numeric < 0 ? numeric + Math.pow(256, size) : numeric;
  for (let i = 0; i < size; i++) {
    const shift = peer.order === 'little' ? i : size - 1 - i;
    peer.bytes[offset + shift] = Math.floor(value / Math.pow(256, i)) % 256;
  }
}

function elementOffset(peer, index) {
  return peer.base + index * peer.elemSize;
}

function readElement(peer, index) {
  const offset = elementOffset(peer, index);
  switch (peer.bufferType) {
    case 'byte': return (((readUint(peer, offset, 1) & 0xff) << 24) >> 24);
    case 'short': return ((readUint(peer, offset, 2) & 0xffff) << 16) >> 16;
    case 'int': return readUint(peer, offset, 4) | 0;
    case 'float': return floatBitsToNumber(readUint(peer, offset, 4) | 0);
    case 'long': return BigInt.asIntN(64, readUint(peer, offset, 8));
    case 'double': {
      const raw = readUint(peer, offset, 8);
      for (let i = 0; i < 8; i++) {
        const shift = peer.order === 'little' ? i : 7 - i;
        DOUBLE_SCRATCH.setUint8(shift, Number((raw >> BigInt(i * 8)) & 0xffn));
      }
      return DOUBLE_SCRATCH.getFloat64(0, false);
    }
    default: return 0;
  }
}

function writeElement(peer, index, value) {
  const offset = elementOffset(peer, index);
  switch (peer.bufferType) {
    case 'byte': writeUint(peer, offset, 1, toInt(value) & 0xff); break;
    case 'short': writeUint(peer, offset, 2, toInt(value) & 0xffff); break;
    case 'int': writeUint(peer, offset, 4, toInt(value) >>> 0); break;
    case 'float': writeUint(peer, offset, 4, numberToFloatBits(Number(value) || 0)); break;
    case 'long': writeUint(peer, offset, 8, toLong(value)); break;
    case 'double': {
      DOUBLE_SCRATCH.setFloat64(0, Number(value) || 0, false);
      const raw = DOUBLE_SCRATCH.getBigUint64(0, false);
      for (let i = 0; i < 8; i++) {
        const shift = peer.order === 'little' ? i : 7 - i;
        peer.bytes[offset + shift] = Number((raw >> BigInt(i * 8)) & 0xffn);
      }
      break;
    }
    default: break;
  }
}

function makePeer(vm, kind, capacity, options = {}) {
  const elemSize = ELEMENT_SIZE[kind];
  const length = Math.max(0, capacity | 0) * elemSize;
  const peer = {
    kind: 'buffer',
    bufferType: kind,
    elemSize,
    bytes: options.bytes || new Array(length).fill(0),
    base: options.base || 0,
    position: 0,
    limit: Math.max(0, capacity | 0),
    capacity: Math.max(0, capacity | 0),
    order: options.order || 'big',
    direct: options.direct !== false,
    readOnly: !!options.readOnly,
    mark: -1,
    vm,
  };
  if (peer.bytes.length < peer.base + length) peer.bytes.length = peer.base + length;
  return peer;
}

function wrapPeer(peer) {
  const descriptor = BUFFER_DESCRIPTOR[peer.bufferType];
  const object = peer.vm.allocateRawObject(descriptor);
  object.$peer = peer;
  peer.$object = object;
  return object;
}

function createBufferObject(vm, kind, capacity, options = {}) {
  return wrapPeer(makePeer(vm, kind, capacity, options));
}

function chained(self) {
  return self.$object ?? self;
}

function clampPosition(self, value) {
  return Math.max(0, Math.min(self.limit, toInt(value)));
}

/** 从一个视图创建另一个视图（共享底层字节数组）。 */
function deriveView(self, kind, byteBase, capacity) {
  const peer = makePeer(self.vm, kind, capacity, {
    bytes: self.bytes,
    base: byteBase,
    order: self.order,
    direct: self.direct,
    readOnly: self.readOnly,
  });
  peer.capacity = Math.max(0, capacity | 0);
  peer.limit = peer.capacity;
  return wrapPeer(peer);
}

function orderOfValue(value) {
  const peer = value?.$peer;
  const raw = String(peer?.order ?? peer?.name ?? '').toLowerCase();
  return raw.startsWith('little') ? 'little' : 'big';
}

function bufferArrayObject(self, vm) {
  const values = new Array(self.capacity);
  for (let i = 0; i < self.capacity; i++) {
    const value = readElement(self, i);
    values[i] = self.bufferType === 'float' ? numberToFloatBits(value)
      : self.bufferType === 'double' ? 0
        : self.bufferType === 'long' ? BigInt(value)
          : value;
  }
  return vm.newArray(ARRAY_TYPE[self.bufferType], self.capacity, values);
}

/** 把 Java 侧数组参数（[F 存的是原始位模式）转换成宿主 float 数组。 */
function javaArrayValues(source) {
  if (!source) return [];
  if (source?.$peer?.kind === 'buffer') {
    const peer = source.$peer;
    const values = new Array(peer.capacity);
    for (let i = 0; i < peer.capacity; i++) values[i] = readElement(peer, i);
    return values;
  }
  const data = Array.isArray(source.$data) ? source.$data : (Array.isArray(source) ? source : []);
  const type = source.$type || '';
  if (type === '[F') return data.map((value) => floatBitsToNumber(value));
  if (type === '[D') return data.map((value) => Number(value) || 0);
  if (type === '[J') return data.map((value) => Number(typeof value === 'bigint' ? value : Number(value) || 0));
  if (type === '[B') return data.map((value) => toInt(value) & 0xff);
  if (type === '[S') return data.map((value) => (toInt(value) & 0xffff));
  return data.map((value) => toInt(value));
}

export function isNioBuffer(value) {
  return !!value && typeof value === 'object' && value.$peer?.kind === 'buffer';
}

export function nioPeer(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind === 'buffer') return value;
  return value.$peer?.kind === 'buffer' ? value.$peer : null;
}

export function bufferKind(value) {
  return nioPeer(value)?.bufferType ?? null;
}

export function bufferElementSize(value) {
  return nioPeer(value)?.elemSize ?? 1;
}

export function bufferCapacity(value) {
  return nioPeer(value)?.capacity ?? 0;
}

export function bufferByteOffset(value) {
  const peer = nioPeer(value);
  return peer ? peer.base + peer.position * peer.elemSize : 0;
}

export function bufferByteLength(value) {
  const peer = nioPeer(value);
  if (!peer) return 0;
  return Math.max(0, peer.limit - peer.position) * peer.elemSize;
}

/** 按元素读取（浮点缓冲返回真实数值，浮点数组返回解位后的数值）。 */
export function readBufferValues(source, count, startIndex = 0) {
  if (!source) return [];
  const peer = nioPeer(source);
  const length = Math.max(0, count | 0);
  if (peer) {
    const values = new Array(length);
    for (let i = 0; i < length; i++) values[i] = readElement(peer, startIndex + i);
    return values;
  }
  const data = javaArrayValues(source);
  const values = new Array(length);
  for (let i = 0; i < length; i++) values[i] = data[startIndex + i] ?? 0;
  return values;
}

export function readBufferValueAt(source, index) {
  const peer = nioPeer(source);
  if (peer) return readElement(peer, index);
  const data = javaArrayValues(source);
  return data[index] ?? 0;
}

export function writeBufferValues(target, values, startIndex = 0) {
  const peer = nioPeer(target);
  if (!peer) return;
  for (let i = 0; i < values.length; i++) writeElement(peer, startIndex + i, values[i]);
}

/** 把缓冲区的字节按 WebGL 需要的类型打包。 */
export function bufferTypedArray(source) {
  const peer = nioPeer(source);
  if (!peer) {
    const values = javaArrayValues(source);
    if (Array.isArray(values) && values.length) return Float32Array.from(values);
    return null;
  }
  const count = Math.max(0, peer.limit - peer.position);
  switch (peer.bufferType) {
    case 'byte': {
      const out = new Uint8Array(count);
      for (let i = 0; i < count; i++) out[i] = readElement(peer, peer.position + i) & 0xff;
      return out;
    }
    case 'short': {
      const out = new Int16Array(count);
      for (let i = 0; i < count; i++) out[i] = readElement(peer, peer.position + i);
      return out;
    }
    case 'int': {
      const out = new Int32Array(count);
      for (let i = 0; i < count; i++) out[i] = readElement(peer, peer.position + i);
      return out;
    }
    case 'float': {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = readElement(peer, peer.position + i);
      return out;
    }
    default: {
      const out = new Float64Array(count);
      for (let i = 0; i < count; i++) out[i] = Number(readElement(peer, peer.position + i)) || 0;
      return out;
    }
  }
}

const BUFFER_METHODS = {
  'capacity()I': (self) => self.capacity | 0,
  'position()I': (self) => self.position | 0,
  'position(I)Ljava/nio/Buffer;': (self, [value]) => {
    self.position = clampPosition(self, value);
    return chained(self);
  },
  'limit()I': (self) => self.limit | 0,
  'limit(I)Ljava/nio/Buffer;': (self, [value]) => {
    self.limit = Math.max(0, Math.min(self.capacity, toInt(value)));
    if (self.position > self.limit) self.position = self.limit;
    return chained(self);
  },
  'remaining()I': (self) => Math.max(0, self.limit - self.position),
  'hasRemaining()Z': (self) => (self.limit > self.position ? 1 : 0),
  'mark()Ljava/nio/Buffer;': (self) => {
    self.mark = self.position;
    return chained(self);
  },
  'reset()Ljava/nio/Buffer;': (self) => {
    self.position = self.mark >= 0 ? Math.min(self.mark, self.limit) : 0;
    return chained(self);
  },
  'clear()Ljava/nio/Buffer;': (self) => {
    self.position = 0;
    self.limit = self.capacity;
    self.mark = -1;
    return chained(self);
  },
  'flip()Ljava/nio/Buffer;': (self) => {
    self.limit = self.position;
    self.position = 0;
    self.mark = -1;
    return chained(self);
  },
  'rewind()Ljava/nio/Buffer;': (self) => {
    self.position = 0;
    self.mark = -1;
    return chained(self);
  },
  'isDirect()Z': (self) => (self.direct ? 1 : 0),
  'isReadOnly()Z': (self) => (self.readOnly ? 1 : 0),
  'hasArray()Z': () => 1,
  'array()Ljava/lang/Object;': (self, _args, vm) => bufferArrayObject(self, vm),
  'arrayOffset()I': () => 0,
};

function typedMethods(kind, descriptor) {
  const typeChar = TYPE_CHAR[kind];
  const arrayType = `[${typeChar}`;
  const methods = {
    [`get()${typeChar}`]: (self) => {
      if (self.position >= self.limit) return kind === 'long' ? 0n : 0;
      const value = readElement(self, self.position);
      self.position += 1;
      return value;
    },
    [`get(I)${typeChar}`]: (self, [index]) => readElement(self, Math.max(0, Math.min(self.capacity - 1, toInt(index)))),
    [`put(${typeChar})${descriptor}`]: (self, [value]) => {
      if (self.position < self.limit && !self.readOnly) writeElement(self, self.position, value);
      self.position = Math.min(self.limit, self.position + 1);
      return chained(self);
    },
    [`put(I${typeChar})${descriptor}`]: (self, [index, value]) => {
      if (!self.readOnly) writeElement(self, toInt(index), value);
      return chained(self);
    },
    [`get(${arrayType})${descriptor}`]: (self, [target], vm) => copyOut(self, target, 0, arrayLengthOf(target), vm),
    [`get(${arrayType}II)${descriptor}`]: (self, [target, offset, length], vm) => copyOut(self, target, offset, length, vm),
    [`put(${arrayType})${descriptor}`]: (self, [source]) => copyIn(self, source, 0, arrayLengthOf(source)),
    [`put(${arrayType}II)${descriptor}`]: (self, [source, offset, length]) => copyIn(self, source, offset, length),
    [`put(Ljava/nio/${kindName(kind)}Buffer;)${descriptor}`]: (self, [source]) => copyFromBuffer(self, source),
    [`slice()${descriptor}`]: (self) => deriveView(self, kind, self.base + self.position * self.elemSize, self.limit - self.position),
    [`duplicate()${descriptor}`]: (self) => {
      const view = deriveView(self, kind, self.base, self.capacity);
      const peer = view.$peer;
      peer.position = self.position;
      peer.limit = self.limit;
      peer.mark = self.mark;
      return view;
    },
    [`compact()${descriptor}`]: (self) => {
      const remaining = Math.max(0, self.limit - self.position);
      for (let i = 0; i < remaining; i++) writeElement(self, i, readElement(self, self.position + i));
      self.position = remaining;
      self.limit = self.capacity;
      self.mark = -1;
      return chained(self);
    },
  };
  return methods;
}

function kindName(kind) {
  return kind === 'byte' ? 'Byte' : kind === 'short' ? 'Short' : kind === 'int' ? 'Int' : kind === 'float' ? 'Float' : kind === 'long' ? 'Long' : 'Double';
}

function arrayLengthOf(source) {
  if (!source) return 0;
  if (Array.isArray(source.$data)) return source.$data.length;
  if (Array.isArray(source)) return source.length;
  return nioPeer(source)?.capacity ?? 0;
}

function copyOut(self, target, offset, length, vm) {
  const start = Math.max(0, toInt(offset));
  const count = Math.min(Math.max(0, toInt(length)), Math.max(0, self.limit - self.position));
  if (Array.isArray(target?.$data)) {
    const values = new Array(count);
    for (let i = 0; i < count; i++) {
      const value = readElement(self, self.position + i);
      values[i] = self.bufferType === 'float' ? numberToFloatBits(value)
        : self.bufferType === 'long' ? BigInt(value)
          : value;
    }
    for (let i = 0; i < count; i++) target.$data[start + i] = values[i];
  } else if (target?.$peer?.kind === 'buffer') {
    writeBufferValues(target, readBufferValues(self, count, self.position), start);
  } else {
    void vm;
  }
  self.position = Math.min(self.limit, self.position + count);
  return chained(self);
}

function copyIn(self, source, offset, length) {
  const start = Math.max(0, toInt(offset));
  const available = Math.max(0, self.limit - self.position);
  const count = Math.min(Math.max(0, toInt(length)), available);
  const values = readBufferValues(source, count, start);
  for (let i = 0; i < count; i++) writeElement(self, self.position + i, values[i]);
  self.position = Math.min(self.limit, self.position + count);
  return chained(self);
}

function copyFromBuffer(self, source) {
  const peer = nioPeer(source);
  if (!peer) return chained(self);
  const count = Math.min(peer.limit - peer.position, self.limit - self.position);
  const values = readBufferValues(peer, count, peer.position);
  for (let i = 0; i < count; i++) writeElement(self, self.position + i, values[i]);
  peer.position += count;
  self.position += count;
  return chained(self);
}

const BYTE_BUFFER_EXTRA = {
  'order()Ljava/nio/ByteOrder;': (self) => byteOrderObject(self.vm, self.order),
  'order(Ljava/nio/ByteOrder;)Ljava/nio/ByteBuffer;': (self, [value]) => {
    self.order = orderOfValue(value);
    return chained(self);
  },
  'asFloatBuffer()Ljava/nio/FloatBuffer;': (self) => byteViewAs(self, 'float'),
  'asIntBuffer()Ljava/nio/IntBuffer;': (self) => byteViewAs(self, 'int'),
  'asShortBuffer()Ljava/nio/ShortBuffer;': (self) => byteViewAs(self, 'short'),
  'asLongBuffer()Ljava/nio/LongBuffer;': (self) => byteViewAs(self, 'long'),
  'asDoubleBuffer()Ljava/nio/DoubleBuffer;': (self) => byteViewAs(self, 'double'),
  'slice()Ljava/nio/ByteBuffer;': (self) => deriveView(self, 'byte', self.base + self.position, self.limit - self.position),
  'duplicate()Ljava/nio/ByteBuffer;': (self) => {
    const view = deriveView(self, 'byte', self.base, self.capacity);
    view.$peer.position = self.position;
    view.$peer.limit = self.limit;
    return view;
  },
  'asReadOnlyBuffer()Ljava/nio/ByteBuffer;': (self) => {
    const view = deriveView(self, 'byte', self.base, self.capacity);
    view.$peer.readOnly = true;
    return view;
  },
  'getShort()S': (self) => readByteElement(self, 2, false),
  'getShort(I)S': (self, [index]) => readByteElementAt(self, index, 2, false),
  'putShort(S)Ljava/nio/ByteBuffer;': (self, [value]) => writeByteElement(self, 2, value, true),
  'putShort(IS)Ljava/nio/ByteBuffer;': (self, [index, value]) => writeByteElementAt(self, index, 2, value),
  'getInt()I': (self) => readByteElement(self, 4, false) | 0,
  'getInt(I)I': (self, [index]) => readByteElementAt(self, index, 4, false) | 0,
  'putInt(I)Ljava/nio/ByteBuffer;': (self, [value]) => writeByteElement(self, 4, value, true),
  'putInt(II)Ljava/nio/ByteBuffer;': (self, [index, value]) => writeByteElementAt(self, index, 4, value),
  'getFloat()F': (self) => floatBitsToNumber(readByteElement(self, 4, false) | 0),
  'getFloat(I)F': (self, [index]) => floatBitsToNumber(readByteElementAt(self, index, 4, false) | 0),
  'putFloat(F)Ljava/nio/ByteBuffer;': (self, [value]) => writeByteElement(self, 4, numberToFloatBits(value), true),
  'putFloat(IF)Ljava/nio/ByteBuffer;': (self, [index, value]) => writeByteElementAt(self, index, 4, numberToFloatBits(value)),
  'getLong()J': (self) => readByteElement(self, 8, false),
  'getLong(I)J': (self, [index]) => readByteElementAt(self, index, 8, false),
  'putLong(J)Ljava/nio/ByteBuffer;': (self, [value]) => writeByteElement(self, 8, value, true),
  'putLong(IJ)Ljava/nio/ByteBuffer;': (self, [index, value]) => writeByteElementAt(self, index, 8, value),
};

function readByteElement(self, size, signed) {
  const offset = self.base + self.position;
  const value = readUint(self, offset, size);
  self.position = Math.min(self.limit, self.position + size);
  if (size === 8) return signed ? BigInt.asIntN(64, value) : value;
  return signed ? value | 0 : value;
}

function readByteElementAt(self, index, size) {
  const value = readUint(self, self.base + toInt(index), size);
  return size === 8 ? value : value | 0;
}

function writeByteElement(self, size, value, advance) {
  if (!self.readOnly) {
    const raw = size === 8 ? toLong(value) : size === 4 ? toInt(value) >>> 0 : toInt(value) & (size === 2 ? 0xffff : 0xff);
    writeUint(self, self.base + self.position, size, raw);
  }
  if (advance) self.position = Math.min(self.limit, self.position + size);
  return chained(self);
}

function writeByteElementAt(self, index, size, value) {
  if (!self.readOnly) {
    const raw = size === 8 ? toLong(value) : size === 4 ? toInt(value) >>> 0 : toInt(value) & (size === 2 ? 0xffff : 0xff);
    writeUint(self, self.base + toInt(index), size, raw);
  }
  return chained(self);
}

function byteViewAs(self, kind) {
  const remaining = Math.max(0, self.limit - self.position);
  const capacity = Math.floor(remaining / ELEMENT_SIZE[kind]);
  return deriveView(self, kind, self.base + self.position, capacity);
}

function allocateStatic(kind) {
  return (_self, [capacity], vm) => createBufferObject(vm, kind, toInt(capacity), { direct: false });
}

function allocateDirectStatic(kind) {
  return (_self, [capacity], vm) => createBufferObject(vm, kind, toInt(capacity), { direct: true });
}

function wrapStatic(kind, descriptor) {
  const arrayType = ARRAY_TYPE[kind];
  return (_self, args, vm) => {
    const source = args[0];
    const offset = args.length > 1 ? toInt(args[1]) : 0;
    const length = args.length > 2 ? toInt(args[2]) : arrayLengthOf(source) - offset;
    const values = readBufferValues(source, Math.max(0, length), offset);
    const peer = makePeer(vm, kind, Math.max(0, length), { direct: false });
    for (let i = 0; i < values.length; i++) writeElement(peer, i, values[i]);
    void arrayType;
    return wrapPeer(peer);
  };
}

function bufferMethodsFor(kind, descriptor) {
  return Object.assign({}, BUFFER_METHODS, typedMethods(kind, descriptor));
}

function createBufferDef(descriptor, kind, staticMethods, extraMethods = null) {
  return new NativeClassDef(descriptor, {
    super: 'Ljava/nio/Buffer;',
    methods: Object.assign(bufferMethodsFor(kind, descriptor), extraMethods || {}),
    staticMethods,
  });
}

function byteOrderObject(vm, order) {
  if (!vm) return null;
  if (!vm._byteOrderObjects) vm._byteOrderObjects = {};
  const key = order === 'little' ? 'little' : 'big';
  if (!vm._byteOrderObjects[key]) {
    const object = vm.allocateRawObject('Ljava/nio/ByteOrder;');
    object.$peer = {
      kind: 'byteorder',
      order: key,
      name: key === 'little' ? 'LITTLE_ENDIAN' : 'BIG_ENDIAN',
    };
    vm._byteOrderObjects[key] = object;
  }
  return vm._byteOrderObjects[key];
}

const BYTE_BUFFER = createBufferDef('Ljava/nio/ByteBuffer;', 'byte', {
  'allocateDirect(I)Ljava/nio/ByteBuffer;': allocateDirectStatic('byte'),
  'allocate(I)Ljava/nio/ByteBuffer;': allocateStatic('byte'),
  'wrap([B)Ljava/nio/ByteBuffer;': wrapStatic('byte'),
  'wrap([BII)Ljava/nio/ByteBuffer;': wrapStatic('byte'),
}, BYTE_BUFFER_EXTRA);

const SHORT_BUFFER = createBufferDef('Ljava/nio/ShortBuffer;', 'short', {
  'allocate(I)Ljava/nio/ShortBuffer;': allocateStatic('short'),
  'wrap([S)Ljava/nio/ShortBuffer;': wrapStatic('short'),
  'wrap([SII)Ljava/nio/ShortBuffer;': wrapStatic('short'),
});

const INT_BUFFER = createBufferDef('Ljava/nio/IntBuffer;', 'int', {
  'allocate(I)Ljava/nio/IntBuffer;': allocateStatic('int'),
  'wrap([I)Ljava/nio/IntBuffer;': wrapStatic('int'),
  'wrap([III)Ljava/nio/IntBuffer;': wrapStatic('int'),
});

const FLOAT_BUFFER = createBufferDef('Ljava/nio/FloatBuffer;', 'float', {
  'allocate(I)Ljava/nio/FloatBuffer;': allocateStatic('float'),
  'wrap([F)Ljava/nio/FloatBuffer;': wrapStatic('float'),
  'wrap([FII)Ljava/nio/FloatBuffer;': wrapStatic('float'),
});

const LONG_BUFFER = createBufferDef('Ljava/nio/LongBuffer;', 'long', {
  'allocate(I)Ljava/nio/LongBuffer;': allocateStatic('long'),
  'wrap([J)Ljava/nio/LongBuffer;': wrapStatic('long'),
  'wrap([JII)Ljava/nio/LongBuffer;': wrapStatic('long'),
});

const DOUBLE_BUFFER = createBufferDef('Ljava/nio/DoubleBuffer;', 'double', {
  'allocate(I)Ljava/nio/DoubleBuffer;': allocateStatic('double'),
  'wrap([D)Ljava/nio/DoubleBuffer;': wrapStatic('double'),
  'wrap([DII)Ljava/nio/DoubleBuffer;': wrapStatic('double'),
});

const BUFFER_BASE = new NativeClassDef('Ljava/nio/Buffer;', {
  super: 'Ljava/lang/Object;',
  methods: BUFFER_METHODS,
});

export const NIO_CLASSES = {
  Buffer: BUFFER_BASE,
  ByteBuffer: BYTE_BUFFER,
  ShortBuffer: SHORT_BUFFER,
  IntBuffer: INT_BUFFER,
  FloatBuffer: FLOAT_BUFFER,
  LongBuffer: LONG_BUFFER,
  DoubleBuffer: DOUBLE_BUFFER,
};