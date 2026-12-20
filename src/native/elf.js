/**
 * ELF 共享库加载器（支持 ELF32 / ELF64，ARM / AArch64 / x86 / x86_64）。
 *
 * 负责解析程序头/动态段/动态符号表，把 PT_LOAD 段映射到 NativeMemory，
 * 应用 REL / RELA 重定位，并通过回调解析未定义的外部符号。
 */
const DT = {
  NULL: 0,
  NEEDED: 1,
  PLTRELSZ: 2,
  PLTGOT: 3,
  HASH: 4,
  STRTAB: 5,
  SYMTAB: 6,
  RELA: 7,
  RELASZ: 8,
  RELAENT: 9,
  STRSZ: 10,
  SYMENT: 11,
  INIT: 12,
  FINI: 13,
  SONAME: 14,
  RPATH: 15,
  REL: 17,
  RELSZ: 18,
  RELENT: 19,
  PLTREL: 20,
  JMPREL: 23,
  INIT_ARRAY: 25,
  FINI_ARRAY: 26,
  INIT_ARRAYSZ: 27,
  FINI_ARRAYSZ: 28,
  RELACOUNT: 0x6ffffff9,
  RELCOUNT: 0x6ffffffa,
};

export const MACHINE = {
  ARM: 40,
  AARCH64: 183,
  I386: 3,
  X86_64: 62,
};

export function readElfHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 52 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    throw new Error('不是有效的 ELF 文件');
  }
  const is64 = bytes[4] === 2;
  const little = bytes[5] !== 2;
  const machine = view.getUint16(18, little);
  const entry = is64 ? Number(view.getBigUint64(24, little)) : view.getUint32(24, little) >>> 0;
  const phoff = is64 ? Number(view.getBigUint64(32, little)) : view.getUint32(28, little) >>> 0;
  const shoff = is64 ? Number(view.getBigUint64(40, little)) : view.getUint32(32, little) >>> 0;
  const phentsize = view.getUint16(is64 ? 54 : 42, little);
  const phnum = view.getUint16(is64 ? 56 : 44, little);
  const shentsize = view.getUint16(is64 ? 58 : 46, little);
  const shnum = view.getUint16(is64 ? 60 : 48, little);
  return { is64, little, machine, entry, phoff, shoff, phentsize, phnum, shentsize, shnum };
}

export function readProgramHeaders(bytes, header) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  for (let i = 0; i < header.phnum; i += 1) {
    const off = header.phoff + i * header.phentsize;
    if (off + header.phentsize > bytes.length) break;
    if (header.is64) {
      out.push({
        type: view.getUint32(off, true),
        flags: view.getUint32(off + 4, true),
        offset: Number(view.getBigUint64(off + 8, true)),
        vaddr: Number(view.getBigUint64(off + 16, true)),
        filesz: Number(view.getBigUint64(off + 32, true)),
        memsz: Number(view.getBigUint64(off + 40, true)),
        align: Number(view.getBigUint64(off + 48, true)),
      });
    } else {
      out.push({
        type: view.getUint32(off, true),
        offset: view.getUint32(off + 4, true),
        vaddr: view.getUint32(off + 8, true),
        filesz: view.getUint32(off + 16, true),
        memsz: view.getUint32(off + 20, true),
        flags: view.getUint32(off + 24, true),
        align: view.getUint32(off + 28, true),
      });
    }
  }
  return out;
}

function alignDown(v, a) {
  const align = Math.max(1, a || 1);
  return Math.floor(v / align) * align;
}

function alignUp(v, a) {
  const align = Math.max(1, a || 1);
  return Math.ceil(v / align) * align;
}

function readSectionHeaders(bytes, header) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const list = [];
  if (!header.shoff || !header.shnum) return list;
  for (let i = 0; i < header.shnum; i += 1) {
    const off = header.shoff + i * header.shentsize;
    if (off + header.shentsize > bytes.length) break;
    if (header.is64) {
      list.push({
        name: view.getUint32(off, true),
        type: view.getUint32(off + 4, true),
        offset: Number(view.getBigUint64(off + 24, true)),
        size: Number(view.getBigUint64(off + 32, true)),
        link: view.getUint32(off + 40, true),
        entsize: Number(view.getBigUint64(off + 56, true)),
      });
    } else {
      list.push({
        name: view.getUint32(off, true),
        type: view.getUint32(off + 4, true),
        offset: view.getUint32(off + 16, true),
        size: view.getUint32(off + 20, true),
        link: view.getUint32(off + 24, true),
        entsize: view.getUint32(off + 36, true),
      });
    }
  }
  return list;
}

const STB_LOCAL = 0;

export class LoadedElf {
  constructor(memory, bytes, options = {}) {
    this.memory = memory;
    this.bytes = bytes;
    this.header = readElfHeader(bytes);
    this.arch = options.arch || null;
    this.base = options.base >>> 0 || 0x10000000;
    this.name = options.name || '';
    this.resolveSymbol = options.resolveSymbol || (() => 0);
    this.segments = readProgramHeaders(bytes, this.header);
    this.needed = [];
    this.exports = new Map();
    this.imports = new Map();
    this.dynamic = new Map();
    this.symbolTable = [];
    this.strtabAddress = 0;
    this.imageEnd = 0;
    this.load();
  }

  get machine() {
    return this.header.machine;
  }

  get is64() {
    return this.header.is64;
  }

  load() {
    const { memory, bytes, base, segments, header } = this;
    let minVaddr = Infinity;
    let maxVaddr = 0;
    for (const seg of segments) {
      if (seg.type !== 1) continue; // PT_LOAD
      const start = seg.vaddr;
      const end = seg.vaddr + seg.memsz;
      if (start < minVaddr) minVaddr = start;
      if (end > maxVaddr) maxVaddr = end;
      const fileBytes = seg.filesz ? bytes.subarray(seg.offset, seg.offset + seg.filesz) : new Uint8Array(0);
      memory.writeBytes(base + seg.vaddr, fileBytes);
      if (seg.memsz > seg.filesz) memory.fill(base + seg.vaddr + seg.filesz, 0, seg.memsz - seg.filesz);
    }
    this.imageStart = minVaddr;
    this.imageEnd = maxVaddr;
    this.endAddress = base + maxVaddr;
    // 登记可执行段范围：ArmCpu 的基本块缓存据此判断写入是否落在 .text 里
    // （只有这种写入才是自修改代码，需要让缓存失效）。只看 PF_X 段，这样
    // 应用写全局变量（.data/.bss）不会误伤缓存。
    for (const seg of segments) {
      if (seg.type !== 1 || !(seg.flags & 1)) continue;
      const lo = base + seg.vaddr;
      const hi = lo + seg.memsz;
      if (memory.codeRangeLo === 0 || lo < memory.codeRangeLo) memory.codeRangeLo = lo;
      if (hi > memory.codeRangeHi) memory.codeRangeHi = hi;
    }
    this.readDynamic();
    this.readSymbols();
    this.applyRelocations();
    this.readInitArray();
  }

  readDynamic() {
    const { memory, base, segments } = this;
    const dynSeg = segments.find((s) => s.type === 2); // PT_DYNAMIC
    if (!dynSeg) return;
    const entrySize = this.is64 ? 16 : 8;
    let addr = base + dynSeg.vaddr;
    const limit = addr + dynSeg.memsz;
    while (addr + entrySize <= limit) {
      const tag = this.is64 ? Number(memory.readU64(addr)) : memory.readI32(addr);
      const value = this.is64 ? Number(memory.readU64(addr + 8)) : memory.readU32(addr + 4);
      if (tag === DT.NULL) break;
      if (!this.dynamic.has(tag)) this.dynamic.set(tag, value);
      addr += entrySize;
    }
    const strtab = this.dynamic.get(DT.STRTAB);
    this.strtabAddress = strtab !== undefined ? base + strtab : 0;
    if (this.dynamic.has(DT.NEEDED) && this.strtabAddress) {
      // 多个 DT_NEEDED 被 dynamic map 覆盖了，重扫一次收集全部。
      let cursor = base + dynSeg.vaddr;
      while (cursor + entrySize <= limit) {
        const tag = this.is64 ? Number(memory.readU64(cursor)) : memory.readI32(cursor);
        const value = this.is64 ? Number(memory.readU64(cursor + 8)) : memory.readU32(cursor + 4);
        if (tag === DT.NULL) break;
        if (tag === DT.NEEDED) {
          const name = memory.readCString(base + value);
          if (name) this.needed.push(name);
        }
        cursor += entrySize;
      }
    }
  }

  readSymbols() {
    const { memory, base, dynamic, header } = this;
    const symtab = dynamic.get(DT.SYMTAB);
    const strtab = dynamic.get(DT.STRTAB);
    if (symtab === undefined || strtab === undefined) return;
    const symBase = base + symtab;
    const strBase = base + strtab;
    const symEntry = this.is64 ? 24 : 16;
    let count = 0;
    // 优先从 section headers 的 SHT_DYNSYM 读取精确数量。
    const sections = readSectionHeaders(this.bytes, header);
    for (const section of sections) {
      if (section.type === 11) { // SHT_DYNSYM
        count = Math.floor(section.size / (section.entsize || symEntry));
        break;
      }
    }
    if (!count && dynamic.has(DT.HASH)) {
      const hashAddr = base + dynamic.get(DT.HASH);
      count = memory.readU32(hashAddr + 4);
    }
    if (!count) {
      const strOffset = strtab;
      count = Math.max(1, Math.floor((strOffset - symtab) / symEntry));
    }
    for (let i = 0; i < count; i += 1) {
      const addr = symBase + i * symEntry;
      let stName;
      let stValue;
      let stShndx;
      let stInfo;
      if (this.is64) {
        stName = memory.readU32(addr);
        stInfo = memory.readU8(addr + 4);
        stShndx = memory.readU16(addr + 6);
        stValue = memory.readU32(addr + 8);
      } else {
        stName = memory.readU32(addr);
        stValue = memory.readU32(addr + 4);
        stInfo = memory.readU8(addr + 12);
        stShndx = memory.readU16(addr + 14);
      }
      const name = stName ? memory.readCString(strBase + stName) : '';
      const bind = stInfo >> 4;
      const entry = { name, value: stValue, shndx: stShndx, bind, info: stInfo };
      this.symbolTable.push(entry);
      if (!name) continue;
      if (stShndx === 0) {
        if (bind !== STB_LOCAL && !this.imports.has(name)) this.imports.set(name, 0);
      } else if (bind !== STB_LOCAL) {
        // Thumb 函数符号的 st_value 保留 bit0，调用方依赖它切换指令集状态。
        this.exports.set(name, (base + stValue) >>> 0);
      }
    }
    // 解析导入符号地址。
    for (const name of this.imports.keys()) {
      this.imports.set(name, this.resolveSymbol(name, this) >>> 0);
    }
  }

  resolveSymbolValue(index, is64Rela = false) {
    if (!index) return 0;
    const sym = this.symbolTable[index];
    if (!sym) return 0;
    if (sym.shndx === 0) {
      return this.imports.get(sym.name) ?? 0;
    }
    // 对齐符号值：ARM Thumb 位保留
    return (this.base + sym.value) >>> 0;
  }

  applyRelocations() {
    const { memory, base, dynamic } = this;
    const rel = dynamic.get(DT.REL);
    const relsz = dynamic.get(DT.RELSZ) || 0;
    const relent = dynamic.get(DT.RELENT) || 8;
    if (rel !== undefined) this.applyRelTable(base + rel, relsz, relent, false);
    const rela = dynamic.get(DT.RELA);
    const relasz = dynamic.get(DT.RELASZ) || 0;
    const relaent = dynamic.get(DT.RELAENT) || (this.is64 ? 24 : 12);
    if (rela !== undefined) {
      const size = dynamic.get(DT.RELASZ) || 0;
      this.applyRelTable(base + rela, size, relaent, true);
    }
    const jmprel = dynamic.get(DT.JMPREL);
    const pltrelsz = dynamic.get(DT.PLTRELSZ) || 0;
    const pltrel = dynamic.get(DT.PLTREL) || 17;
    if (jmprel !== undefined) {
      if (pltrel === 7) this.applyRelTable(base + jmprel, pltrelsz, this.is64 ? 24 : 12, true);
      else this.applyRelTable(base + jmprel, pltrelsz, this.is64 ? 16 : 8, false);
    }
  }

  applyRelTable(startAddr, size, entrySize, isRela) {
    const { memory } = this;
    if (!size || !entrySize) return;
    const count = Math.floor(size / entrySize);
    for (let i = 0; i < count; i += 1) {
      const addr = startAddr + i * entrySize;
      let rOffset;
      let type;
      let symIndex;
      let addend = null;
      if (this.is64) {
        rOffset = memory.readU32(addr);
        type = memory.readU32(addr + 8);
        symIndex = memory.readU32(addr + 12);
        addend = isRela ? Number(memory.readI64(addr + 16)) : null;
      } else {
        rOffset = memory.readU32(addr);
        const raw = memory.readU32(addr + 4);
        type = raw & 0xff;
        symIndex = raw >>> 8;
        addend = isRela ? memory.readI32(addr + 8) : null;
      }
      this.applyOneReloc(type, symIndex, rOffset, addend, isRela, addr);
    }
  }

  applyOneReloc(type, symIndex, rOffset, addend, isRela, entryAddr) {
    const { memory, base, header } = this;
    const place = base + rOffset;
    const S = this.resolveSymbolValue(symIndex);
    const is64 = this.is64;
    const readAddend = () => (isRela ? addend : (is64 ? Number(memory.readI64(place)) : memory.readI32(place)));
    const write32 = (v) => memory.writeU32(place, v >>> 0);
    const write64 = (v) => memory.writeU64(place, BigInt.asUintN(64, BigInt(v)));
    if (header.machine === MACHINE.ARM) {
      switch (type) {
        case 2: // R_ARM_ABS32
        case 43: { // R_ARM_TARGET1
          write32(S + readAddend());
          break;
        }
        case 21: // R_ARM_GLOB_DAT
        case 22: // R_ARM_JUMP_SLOT
        case 23: // R_ARM_RELATIVE
          if (type === 23) write32((base + readAddend()) >>> 0);
          else write32(S);
          break;
        case 3: // R_ARM_REL32
          write32(S + readAddend() - place);
          break;
        case 26: // R_ARM_GOT_BREL
          write32(S + readAddend());
          break;
        default:
          break;
      }
      return;
    }
    if (header.machine === MACHINE.AARCH64) {
      switch (type) {
        case 1027: // R_AARCH64_RELATIVE
          write64(BigInt(base) + BigInt(readAddend() || 0));
          break;
        case 1025: // GLOB_DAT
        case 1026: // JUMP_SLOT
          write64(S);
          break;
        case 257: // ABS64
          write64(BigInt(S) + BigInt(readAddend() || 0));
          break;
        case 258: // ABS32
          write32(Number(BigInt(S) + BigInt(readAddend() || 0)));
          break;
        default:
          break;
      }
      return;
    }
    if (header.machine === MACHINE.X86_64) {
      switch (type) {
        case 8: // R_X86_64_RELATIVE
          write64(BigInt(base) + BigInt(readAddend() || 0));
          break;
        case 6: // GLOB_DAT
        case 7: // JUMP_SLOT
          write64(S);
          break;
        case 1: // 64
          write64(BigInt(S) + BigInt(readAddend() || 0));
          break;
        case 2: { // PC32
          const delta = BigInt(S) + BigInt(readAddend() || 0) - BigInt(place);
          write32(Number(BigInt.asIntN(32, delta)));
          break;
        }
        default:
          break;
      }
      return;
    }
    if (header.machine === MACHINE.I386) {
      switch (type) {
        case 8: // R_386_RELATIVE
          write32(base + readAddend());
          break;
        case 6: // GLOB_DAT
        case 7: // JUMP_SLOT
          write32(S);
          break;
        case 1: // 32
          write32(S + readAddend());
          break;
        case 2: // PC32
          write32((S + readAddend() - place) >>> 0);
          break;
        default:
          break;
      }
    }
  }

  readInitArray() {
    const { memory, base, dynamic } = this;
    this.initArray = [];
    this.finiArray = [];
    const readArray = (tag, sizeTag, target) => {
      const va = dynamic.get(tag);
      const size = dynamic.get(sizeTag) || 0;
      if (va === undefined || !size) return;
      const ptrSize = this.is64 ? 8 : 4;
      const count = Math.floor(size / ptrSize);
      for (let i = 0; i < count; i += 1) {
        const addr = base + va + i * ptrSize;
        const value = this.is64 ? Number(memory.readU64(addr)) : memory.readU32(addr);
        if (!value || value === 0xffffffff) continue;
        target.push(value);
      }
    };
    readArray(DT.INIT_ARRAY, DT.INIT_ARRAYSZ, this.initArray);
    readArray(DT.FINI_ARRAY, DT.FINI_ARRAYSZ, this.finiArray);
    const init = dynamic.get(DT.INIT);
    if (init) this.initFunction = base + init;
  }
}

export function isElf(bytes) {
  return bytes && bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
}

export function elfAbi(machine, is64) {
  if (machine === MACHINE.ARM) return 'armeabi-v7a';
  if (machine === MACHINE.AARCH64) return 'arm64-v8a';
  if (machine === MACHINE.I386) return 'x86';
  if (machine === MACHINE.X86_64) return 'x86_64';
  return null;
}

export { alignUp, alignDown };
