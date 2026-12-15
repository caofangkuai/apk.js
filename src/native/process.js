/**
 * 原生运行时的轻量协作式进程调度器。
 *
 * 用于支持依赖 fork/pipe/select/waitpid 的原生基准代码（lmbench benchmp）：
 * 每个进程拥有独立的内存快照与文件描述符表，管道对象在进程间共享。
 * 当进程在阻塞式系统调用上等待时抛出 ProcessYield，调度器切换到其它进程；
 * 条件满足后再重新执行该系统调用。
 */

export class ProcessYield extends Error {
  constructor() {
    super('process-yield');
    this.isProcessYield = true;
    this.stubAddr = 0;
  }
}

export class ProcessExit extends Error {
  constructor(status = 0, signal = 0) {
    super(`process-exit:${status}:${signal}`);
    this.isProcessExit = true;
    this.status = status >>> 0;
    this.signal = signal >>> 0;
  }
}

export class Pipe {
  constructor() {
    this.buffer = [];
    this.head = 0;
    this.writeHandles = 0;
    this.readHandles = 0;
    this.writerClosed = false;
  }

  readable() {
    return this.buffer.length > this.head || this.writerClosed || this.writeHandles === 0;
  }

  available() {
    return this.buffer.length - this.head;
  }

  read(count) {
    const avail = this.buffer.length - this.head;
    const n = Math.min(count, avail);
    if (n <= 0) return new Uint8Array(0);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = this.buffer[this.head + i] & 0xff;
    this.head += n;
    if (this.head > 4096 && this.head * 2 > this.buffer.length) {
      this.buffer = this.buffer.slice(this.head);
      this.head = 0;
    } else if (this.head === this.buffer.length) {
      this.buffer = [];
      this.head = 0;
    }
    return out;
  }

  write(bytes) {
    for (let i = 0; i < bytes.length; i += 1) this.buffer.push(bytes[i] & 0xff);
    return bytes.length;
  }
}

export class NativeProcess {
  constructor(pid, cpu, memory, fdTable, fileObjects, nextFd) {
    this.pid = pid;
    this.cpu = cpu;
    this.memory = memory;
    this.fdTable = fdTable;
    this.fileObjects = fileObjects;
    this.nextFd = nextFd;
    this.state = 'runnable';
    this.wait = null;
    this.pendingStubAddr = 0;
    this.exited = false;
    this.exitStatus = 0;
    this.exitSignal = 0;
    this.reaped = false;
    this.isRoot = false;
    this.ppid = 1;
  }
}

export class ProcessScheduler {
  constructor(runtime) {
    this.runtime = runtime;
    this.processes = new Map();
    this.order = [];
    this.current = null;
    this.nextPid = 30000;
    this.root = null;
    this.inScheduler = false;
  }

  createRoot(cpu) {
    const proc = new NativeProcess(12345, cpu, this.runtime.memory, this.runtime.fdTable, this.runtime.fileObjects, this.runtime.nextFd);
    proc.isRoot = true;
    proc.ppid = 1;
    this.root = proc;
    this.processes.set(proc.pid, proc);
    this.order.push(proc.pid);
    return proc;
  }

  activate(proc) {
    if (this.current && this.current !== proc) this.saveProcess(this.current);
    const rt = this.runtime;
    rt.activeMemory = proc.memory;
    rt.memory = proc.memory;
    rt.fdTable = proc.fdTable;
    rt.fileObjects = proc.fileObjects;
    rt.nextFd = proc.nextFd;
    rt.currentProcess = proc;
    this.current = proc;
  }

  saveProcess(proc) {
    if (!proc) return;
    const rt = this.runtime;
    proc.memory = rt.memory;
    proc.fdTable = rt.fdTable;
    proc.fileObjects = rt.fileObjects;
    proc.nextFd = rt.nextFd;
  }

  addProcess(proc) {
    this.processes.set(proc.pid, proc);
    this.order.push(proc.pid);
  }

  /** 克隆当前进程（POSIX fork 语义）。返回子进程 pid。 */
  forkCurrent(cpu) {
    const parent = this.current;
    if (!parent) throw new Error('fork: 当前没有进程上下文');
    const childMemory = parent.memory.clone();
    const fdTable = new Map();
    for (const [fd, entry] of parent.fdTable) {
      if (entry?.kind === 'pipe') {
        if (entry.end === 'read') entry.pipe.readHandles += 1;
        else entry.pipe.writeHandles += 1;
        fdTable.set(fd, { kind: 'pipe', pipe: entry.pipe, end: entry.end });
      } else if (entry && typeof entry === 'object') {
        fdTable.set(fd, entry);
      } else {
        fdTable.set(fd, entry);
      }
    }
    const fileObjects = new Map(parent.fileObjects);
    const childPid = this.nextPid++;
    const childCpu = this.runtime.createCpu(cpu.machine, childMemory, {
      thumb: cpu.thumb,
      sp: cpu.r ? cpu.r[13] : cpu.stack,
      returnAddress: cpu.returnAddress,
      threadId: cpu.threadId,
      trace: cpu.trace,
      traceLimit: cpu.traceLimit,
      maxInstructions: cpu.maxInstructions,
    });
    childCpu.copyStateFrom(cpu);
    // fork 在子进程中返回 0，并从函数返回点继续执行
    childCpu.applyForkResult();
    childCpu.halted = false;
    const child = new NativeProcess(childPid, childCpu, childMemory, fdTable, fileObjects, parent.nextFd);
    child.ppid = parent.pid;
    this.addProcess(child);
    return childPid;
  }

  closePipeEntry(entry) {
    const pipe = entry.pipe;
    if (entry.end === 'read') {
      pipe.readHandles -= 1;
      if (pipe.readHandles <= 0) pipe.readHandles = 0;
    } else {
      pipe.writeHandles -= 1;
      if (pipe.writeHandles <= 0) {
        pipe.writeHandles = 0;
        pipe.writerClosed = true;
      }
    }
  }

  cleanupProcess(proc) {
    for (const [, entry] of proc.fdTable) {
      if (entry?.kind === 'pipe') this.closePipeEntry(entry);
    }
    proc.fdTable.clear();
  }

  markExited(proc, status = 0, signal = 0) {
    if (proc.exited) return;
    proc.exited = true;
    proc.state = 'exited';
    proc.exitStatus = status >>> 0;
    proc.exitSignal = signal >>> 0;
    proc.wait = null;
    this.cleanupProcess(proc);
  }

  killProcess(proc, signal) {
    if (!proc || proc.exited) return;
    if (signal === 9 || signal === 15 || signal === 14 || signal === 2) {
      this.markExited(proc, 0, signal);
    }
  }

  blockCurrent(wait) {
    const proc = this.current;
    if (!proc) throw new Error('blockCurrent: 当前没有进程上下文');
    proc.wait = wait;
    proc.state = 'blocked';
    throw new ProcessYield();
  }

  /** 主动让出一次调度机会（非阻塞系统调用轮询时使用），当前进程保持可运行。 */
  yieldCurrent() {
    const proc = this.current;
    if (!proc) throw new Error('yieldCurrent: 当前没有进程上下文');
    proc.wait = null;
    proc.state = 'runnable';
    throw new ProcessYield();
  }

  isReadable(proc, fd) {
    const entry = proc.fdTable.get(fd);
    if (!entry) return true; // EBADF 视作就绪，让调用方拿到错误
    if (entry.kind === 'pipe') {
      if (entry.end === 'read') return entry.pipe.readable();
      return false;
    }
    return true;
  }

  isWritable(proc, fd) {
    const entry = proc.fdTable.get(fd);
    if (!entry) return true;
    if (entry.kind === 'pipe') {
      if (entry.end === 'write') return entry.pipe.readHandles > 0;
      return false;
    }
    return true;
  }

  selectReady(proc, wait) {
    for (const fd of wait.readFds || []) if (this.isReadable(proc, fd)) return true;
    for (const fd of wait.writeFds || []) if (this.isWritable(proc, fd)) return true;
    return false;
  }

  checkWait(proc, nowNs) {
    const wait = proc.wait;
    if (!wait) return true;
    const now = nowNs ?? this.runtime.virtualNowNs();
    if (wait.type === 'read' || wait.type === 'readWrite') {
      return this.isReadable(proc, wait.fd);
    }
    if (wait.type === 'select') {
      if (this.selectReady(proc, wait)) return true;
      if (wait.deadlineNs != null && now >= wait.deadlineNs) {
        proc.selectTimedOut = true;
        return true;
      }
      return false;
    }
    if (wait.type === 'poll') {
      // 非阻塞 select 轮询：fd 就绪时提前唤醒；否则等待调度器给一次重试机会
      return this.selectReady(proc, wait);
    }
    if (wait.type === 'waitpid') {
      if (wait.pid > 0) {
        const child = this.processes.get(wait.pid);
        return !child || child.exited;
      }
      for (const p of this.processes.values()) {
        if (p !== proc && p.pid !== this.root?.pid && p.exited && !p.reaped) return true;
      }
      return false;
    }
    return true;
  }

  wakeWaiters(nowNs) {
    const now = nowNs ?? this.runtime.virtualNowNs();
    for (const proc of this.processes.values()) {
      if (proc.state !== 'blocked') continue;
      if (this.checkWait(proc, now)) {
        proc.state = 'runnable';
        proc.wait = null;
      }
    }
  }

  pickNext() {
    const list = this.order;
    if (!list.length) return null;
    let start = 0;
    if (this.current) {
      const idx = list.indexOf(this.current.pid);
      if (idx >= 0) start = idx + 1;
    }
    for (let i = 0; i < list.length; i += 1) {
      const pid = list[(start + i) % list.length];
      const proc = this.processes.get(pid);
      if (!proc || proc.exited) continue;
      if (proc.state === 'runnable' || (proc.pid === this.current?.pid && proc.state === 'running')) return proc;
    }
    // 没有可运行进程时，按轮转顺序让一个非阻塞轮询（select 超时为 0）进程重试
    if (this.current) {
      const idx = list.indexOf(this.current.pid);
      if (idx >= 0) start = idx + 1;
    }
    for (let i = 0; i < list.length; i += 1) {
      const p = this.processes.get(list[(start + i) % list.length]);
      if (p && !p.exited && p.state === 'blocked' && p.wait?.type === 'poll') {
        p.state = 'runnable';
        p.wait = null;
        return p;
      }
    }
    for (const p of this.processes.values()) {
      if (!p.exited && p.state === 'blocked' && p.wait?.type === 'poll') {
        p.state = 'runnable';
        p.wait = null;
        return p;
      }
    }
    return null;
  }

  advanceToNextDeadline() {
    let nearest = null;
    for (const p of this.processes.values()) {
      if (p.exited || p.state !== 'blocked') continue;
      const wait = p.wait;
      if (wait && wait.deadlineNs != null) {
        if (nearest === null || wait.deadlineNs < nearest) nearest = wait.deadlineNs;
      }
    }
    if (nearest === null) return false;
    const now = this.runtime.virtualNowNs();
    if (nearest > now) this.runtime.virtualTimeNs = nearest;
    this.wakeWaiters();
    return true;
  }

  resumePendingStub(proc) {
    const runtime = this.runtime;
    const cpu = proc.cpu;
    const addr = proc.pendingStubAddr >>> 0;
    try {
      runtime.invokeStub(addr, cpu);
    } catch (error) {
      if (error && error.isProcessYield && !error.stubAddr) error.stubAddr = addr;
      throw error;
    }
    proc.pendingStubAddr = 0;
    cpu.resumeAfterStub();
  }

  run(rootCpu) {
    const proc = this.createRoot(rootCpu);
    this.inScheduler = true;
    const savedMemory = this.runtime.memory;
    const savedFdTable = this.runtime.fdTable;
    const savedFileObjects = this.runtime.fileObjects;
    const savedNextFd = this.runtime.nextFd;
    try {
      while (true) {
        if (this.current) this.runtime.advanceClock(this.current.cpu);
        this.wakeWaiters();
        let next = this.pickNext();
        if (!next && this.advanceToNextDeadline()) next = this.pickNext();
        if (!next) {
          if (proc.exited) break;
          const blocked = [...this.processes.values()].filter((p) => !p.exited).map((p) => `${p.pid}:${p.wait?.type || p.state}`);
          throw new Error(`原生进程调度死锁: ${blocked.join(', ')}`);
        }
        this.activate(next);
        if (next.state !== 'running') next.state = 'running';
        let outcome = 'ok';
        try {
          if (next.pendingStubAddr) this.resumePendingStub(next);
          next.cpu.halted = false;
          next.cpu.run();
        } catch (error) {
          if (error instanceof ProcessYield) {
            if (error.stubAddr) next.pendingStubAddr = error.stubAddr >>> 0;
            outcome = 'yield';
          } else if (error instanceof ProcessExit) {
            this.markExited(next, error.status, error.signal);
            outcome = 'exit';
          } else if (error && error.nativeAbort) {
            this.markExited(next, 1, 0);
            outcome = 'abort';
          } else {
            this.runtime.advanceClock(next.cpu);
            this.saveProcess(next);
            throw error;
          }
        }
        this.runtime.advanceClock(next.cpu);
        this.saveProcess(next);
        if (outcome === 'yield') continue;
        if (outcome === 'exit' || outcome === 'abort') {
          if (next.isRoot) break;
          continue;
        }
        // cpu.run 正常返回（PC 命中返回地址）
        if (next.isRoot) break;
        this.markExited(next, 0, 0);
      }
      const ret = typeof rootCpu.readReturnU64 === 'function' ? rootCpu.readReturnU64() : null;
      const r0 = ret === null ? rootCpu.r[0] >>> 0 : Number(ret & 0xffffffffn);
      const r1 = ret === null ? rootCpu.r[1] >>> 0 : Number((ret >> 32n) & 0xffffffffn);
      return { r0, r1, cpu: rootCpu };
    } finally {
      this.inScheduler = false;
      this.runtime.memory = savedMemory;
      this.runtime.activeMemory = savedMemory;
      this.runtime.fdTable = savedFdTable;
      this.runtime.fileObjects = savedFileObjects;
      this.runtime.nextFd = savedNextFd;
      this.runtime.currentProcess = null;
      this.current = null;
    }
  }
}
