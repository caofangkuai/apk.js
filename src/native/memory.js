/**
 * 原生 .so 运行器的稀疏内存总线。
 *
 * 以 64KB 页按需分配，支持 32/64 位地址（32 位地址空间映射到 Map 页号），
 * 提供对齐无关的 8/16/32/64 位读写、C 字符串、memcpy/memset 等原语。
 */
const PAGE_SHIFT = 16;
const PAGE_SIZE = 1 << PAGE_SHIFT;
const PAGE_MASK = PAGE_SIZE - 1;

function toAddr(value) {
  return typeof value === 'bigint' ? Number(value & 0xffffffffffffn) : Number(value) >>> 0;
}

const FLOAT_SCRATCH = new DataView(new ArrayBuffer(8));

export class NativeMemory {
  constructor() {
    this.pages = new Map();
    // 单页缓存：原生代码的访存几乎都落在同一页内，命中时省掉 Map.get。
    // 页只会新增、从不替换或删除，所以按页号缓存一个引用永远有效。
    this._cachedIndex = -1;
    this._cachedPage = null;
    this.heapBase = 0x50000000;
    this.heapTop = 0x50000000;
    this.heapEnd = 0x70000000;
    this.allocations = new Map();
    this.readBytesCount = 0;
    this.writeBytesCount = 0;
  }

  ensurePage(pageIndex) {
    let page = this.pages.get(pageIndex);
    if (!page) {
      page = new Uint8Array(PAGE_SIZE);
      this.pages.set(pageIndex, page);
    }
    if (pageIndex !== this._cachedIndex) {
      this._cachedIndex = pageIndex;
      this._cachedPage = page;
    }
    return page;
  }

  /** 读路径专用：命中单页缓存时不再查 Map。 */
  cachedPage(pageIndex) {
    if (pageIndex === this._cachedIndex) return this._cachedPage;
    const page = this.pages.get(pageIndex);
    if (page) {
      this._cachedIndex = pageIndex;
      this._cachedPage = page;
    }
    return page;
  }

  clone() {
    const copy = new NativeMemory();
    copy.heapBase = this.heapBase;
    copy.heapTop = this.heapTop;
    copy.heapEnd = this.heapEnd;
    copy.allocations = new Map(this.allocations);
    for (const [pageIndex, page] of this.pages) copy.pages.set(pageIndex, page.slice());
    return copy;
  }

  hasAddress(addr) {
    const a = toAddr(addr);
    return this.cachedPage(a >>> PAGE_SHIFT) !== undefined;
  }

  readU8(addr) {
    const a = toAddr(addr);
    const page = this.cachedPage(a >>> PAGE_SHIFT);
    if (!page) return 0;
    return page[a & PAGE_MASK];
  }

  writeU8(addr, value) {
    const a = toAddr(addr);
    const page = this.ensurePage(a >>> PAGE_SHIFT);
    page[a & PAGE_MASK] = value & 0xff;
  }

  readI8(addr) {
    const v = this.readU8(addr);
    return v & 0x80 ? v - 0x100 : v;
  }

  writeI8(addr, value) {
    this.writeU8(addr, value);
  }

  readU16(addr) {
    const a = toAddr(addr);
    if ((a & 0xffff) <= PAGE_SIZE - 2) {
      const page = this.cachedPage(a >>> PAGE_SHIFT);
      if (!page) return 0;
      const o = a & PAGE_MASK;
      return page[o] | (page[o + 1] << 8);
    }
    return (this.readU8(a) | (this.readU8(a + 1) << 8)) >>> 0;
  }

  readI16(addr) {
    const v = this.readU16(addr);
    return v & 0x8000 ? v - 0x10000 : v;
  }

  writeU16(addr, value) {
    const a = toAddr(addr);
    const v = value & 0xffff;
    if ((a & 0xffff) <= PAGE_SIZE - 2) {
      const page = this.ensurePage(a >>> PAGE_SHIFT);
      const o = a & PAGE_MASK;
      page[o] = v & 0xff;
      page[o + 1] = (v >>> 8) & 0xff;
      return;
    }
    this.writeU8(a, v);
    this.writeU8(a + 1, v >>> 8);
  }

  writeI16(addr, value) {
    this.writeU16(addr, value);
  }

  readU32(addr) {
    const a = toAddr(addr);
    const offset = a & PAGE_MASK;
    if (offset <= PAGE_SIZE - 4) {
      const page = this.cachedPage(a >>> PAGE_SHIFT);
      if (!page) return 0;
      return (page[offset] | (page[offset + 1] << 8) | (page[offset + 2] << 16) | (page[offset + 3] << 24)) >>> 0;
    }
    return (this.readU8(a) | (this.readU8(a + 1) << 8) | (this.readU8(a + 2) << 16) | (this.readU8(a + 3) << 24)) >>> 0;
  }

  readI32(addr) {
    return this.readU32(addr) | 0;
  }

  writeU32(addr, value) {
    const a = toAddr(addr);
    const v = Number(value) >>> 0;
    const offset = a & PAGE_MASK;
    if (offset <= PAGE_SIZE - 4) {
      const page = this.ensurePage(a >>> PAGE_SHIFT);
      page[offset] = v & 0xff;
      page[offset + 1] = (v >>> 8) & 0xff;
      page[offset + 2] = (v >>> 16) & 0xff;
      page[offset + 3] = (v >>> 24) & 0xff;
      return;
    }
    this.writeU8(a, v);
    this.writeU8(a + 1, v >>> 8);
    this.writeU8(a + 2, v >>> 16);
    this.writeU8(a + 3, v >>> 24);
  }

  writeI32(addr, value) {
    this.writeU32(addr, value);
  }

  readU64(addr) {
    const lo = BigInt(this.readU32(addr));
    const hi = BigInt(this.readU32(addr + 4));
    return (hi << 32n) | lo;
  }

  readI64(addr) {
    return BigInt.asIntN(64, this.readU64(addr));
  }

  writeU64(addr, value) {
    const v = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value))));
    this.writeU32(addr, Number(v & 0xffffffffn));
    this.writeU32(addr + 4, Number((v >> 32n) & 0xffffffffn));
  }

  writeI64(addr, value) {
    this.writeU64(addr, value);
  }

  readF32(addr) {
    FLOAT_SCRATCH.setUint32(0, this.readU32(addr), true);
    return FLOAT_SCRATCH.getFloat32(0, true);
  }

  writeF32(addr, value) {
    FLOAT_SCRATCH.setFloat32(0, Number(value), true);
    this.writeU32(addr, FLOAT_SCRATCH.getUint32(0, true));
  }

  readF64(addr) {
    FLOAT_SCRATCH.setUint32(0, this.readU32(addr), true);
    FLOAT_SCRATCH.setUint32(4, this.readU32(addr + 4), true);
    return FLOAT_SCRATCH.getFloat64(0, true);
  }

  writeF64(addr, value) {
    FLOAT_SCRATCH.setFloat64(0, Number(value), true);
    this.writeU32(addr, FLOAT_SCRATCH.getUint32(0, true));
    this.writeU32(addr + 4, FLOAT_SCRATCH.getUint32(4, true));
  }

  readBytes(addr, length) {
    const a = toAddr(addr);
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const pageIndex = (a + offset) >>> PAGE_SHIFT;
      const pageOffset = (a + offset) & PAGE_MASK;
      const chunk = Math.min(PAGE_SIZE - pageOffset, length - offset);
      const page = this.pages.get(pageIndex);
      if (page) out.set(page.subarray(pageOffset, pageOffset + chunk), offset);
      offset += chunk;
    }
    this.readBytesCount += length;
    return out;
  }

  writeBytes(addr, bytes) {
    const a = toAddr(addr);
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let offset = 0;
    while (offset < data.length) {
      const pageIndex = (a + offset) >>> PAGE_SHIFT;
      const pageOffset = (a + offset) & PAGE_MASK;
      const chunk = Math.min(PAGE_SIZE - pageOffset, data.length - offset);
      const page = this.ensurePage(pageIndex);
      page.set(data.subarray(offset, offset + chunk), pageOffset);
      offset += chunk;
    }
    this.writeBytesCount += data.length;
  }

  fill(addr, value, length) {
    const a = toAddr(addr);
    let offset = 0;
    while (offset < length) {
      const pageIndex = (a + offset) >>> PAGE_SHIFT;
      const pageOffset = (a + offset) & PAGE_MASK;
      const chunk = Math.min(PAGE_SIZE - pageOffset, length - offset);
      const page = this.ensurePage(pageIndex);
      page.fill(value & 0xff, pageOffset, pageOffset + chunk);
      offset += chunk;
    }
  }

  copy(dst, src, length) {
    if (dst === src || !length) return;
    // 允许重叠：先拷贝到临时数组再写回（memmove 语义）。
    const bytes = this.readBytes(src, length);
    this.writeBytes(dst, bytes);
  }

  readCString(addr, maxLength = 1 << 20) {
    const a = toAddr(addr);
    if (!a) return '';
    const bytes = [];
    for (let i = 0; i < maxLength; i += 1) {
      const b = this.readU8(a + i);
      if (!b) break;
      bytes.push(b);
    }
    if (typeof TextDecoder === 'function') return new TextDecoder().decode(new Uint8Array(bytes));
    return String.fromCharCode(...bytes);
  }

  writeCString(addr, text) {
    const str = String(text ?? '');
    const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(str) : Uint8Array.from(str, (c) => c.charCodeAt(0) & 0xff);
    this.writeBytes(addr, bytes);
    this.writeU8(addr + bytes.length, 0);
    return bytes.length + 1;
  }

  mapRegion(addr, bytes, zeroLength = 0) {
    const a = toAddr(addr);
    if (bytes?.length) this.writeBytes(a, bytes);
    if (zeroLength) this.fill(a + (bytes?.length || 0), 0, zeroLength);
  }

  /** 简单的线性堆分配器（8 字节对齐），返回 32 位地址。 */
  alloc(size, alignment = 8) {
    const amount = Math.max(1, Number(size) | 0);
    const align = Math.max(1, alignment | 0);
    this.heapTop = (this.heapTop + align - 1) & ~(align - 1);
    if (this.heapTop + amount > this.heapEnd) throw new Error('原生堆内存耗尽');
    const addr = this.heapTop >>> 0;
    this.heapTop += amount;
    this.allocations.set(addr, amount);
    return addr;
  }

  free(addr) {
    this.allocations.delete(toAddr(addr));
  }

  realloc(addr, size) {
    const a = toAddr(addr);
    const next = this.alloc(size);
    const old = this.allocations.get(a);
    if (old) this.copy(next, a, Math.min(old, size));
    this.free(a);
    return next;
  }

  cstrAlloc(text) {
    const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(String(text ?? '')) : Uint8Array.from(String(text ?? ''), (c) => c.charCodeAt(0) & 0xff);
    const addr = this.alloc(bytes.length + 1, 1);
    this.writeBytes(addr, bytes);
    this.writeU8(addr + bytes.length, 0);
    return addr;
  }
}

export function toNativeAddress(value) {
  return toAddr(value);
}
