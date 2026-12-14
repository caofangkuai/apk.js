export class Looper {
  constructor(vm) {
    this.vm = vm;
    this.queue = new MessageQueue(vm);
  }

  quit() {
    this.queue.clear();
  }

  quitSafely() {
    this.queue.clear();
  }
}

/** 队列附加状态：空闲回调、文件描述符监听、同步屏障与轮询标记。 */
function queueState(queue) {
  if (queue === null || queue === undefined || typeof queue !== 'object') return null;
  if (!queue.$queueState) {
    queue.$queueState = {
      idleHandlers: new Set(),
      fdListeners: new Map(),
      syncBarriers: new Map(),
      nextBarrierToken: 1,
      polling: false,
      dispatchingIdle: false,
      disposed: 0,
    };
  }
  return queue.$queueState;
}

export function addQueueIdleHandler(queue, handler) {
  const state = queueState(queue);
  if (state && handler) state.idleHandlers.add(handler);
}

export function removeQueueIdleHandler(queue, handler) {
  const state = queueState(queue);
  if (state) state.idleHandlers.delete(handler);
}

export function addQueueFdListener(queue, fd, events, listener) {
  const state = queueState(queue);
  if (!state || !fd) return;
  state.fdListeners.set(fd, { events: Number(events) | 0, listener: listener ?? null });
}

export function removeQueueFdListener(queue, fd) {
  const state = queueState(queue);
  if (state) state.fdListeners.delete(fd);
}

export function postQueueSyncBarrier(queue) {
  const state = queueState(queue);
  if (!state) return 0;
  const token = state.nextBarrierToken++;
  state.syncBarriers.set(token, { token, postedAt: Date.now() });
  return token;
}

export function removeQueueSyncBarrier(queue, token, vm) {
  const state = queueState(queue);
  const value = Number(token) | 0;
  if (!state || !state.syncBarriers.has(value)) {
    if (vm?.throwException) {
      vm.throwException('Ljava/lang/IllegalArgumentException;', `invalid barrier token ${value}`);
    }
    return;
  }
  state.syncBarriers.delete(value);
}

export function disposeQueue(queue) {
  const state = queueState(queue);
  if (!state) return;
  queue.clear?.();
  state.idleHandlers.clear();
  state.fdListeners.clear();
  state.syncBarriers.clear();
  state.disposed++;
}

export class MessageQueue {
  constructor(vm) {
    this.vm = vm;
    this.tasks = new Set();
  }

  post(runnable, delay = 0, meta = null) {
    const task = {
      runnable,
      meta,
      cancelled: false,
      timer: null,
    };
    task.timer = setTimeout(() => {
      if (task.cancelled) return;
      this.tasks.delete(task);
      const state = queueState(this);
      if (state) state.polling = true;
      try {
        this.vm.runRunnable(task.runnable);
      } catch (error) {
        if (!(error && error.message === 'vm-thread-exit')) {
          this.vm.uncaughtThreadError = this.vm.uncaughtThreadError || error;
          this.vm.log?.('error', 'thread', `消息任务未捕获异常: ${error?.message || error}`);
        }
      } finally {
        if (state) state.polling = false;
      }
      this.dispatchIdleHandlers();
    }, Math.max(0, Number(delay) || 0));
    this.tasks.add(task);
    return task;
  }

  /** 队列空闲时依次回调 IdleHandler；返回 false 的回调一次性移除。 */
  dispatchIdleHandlers() {
    if (this.tasks.size) return;
    const state = queueState(this);
    if (!state || state.idleHandlers.size === 0 || state.dispatchingIdle) return;
    state.dispatchingIdle = true;
    try {
      for (const handler of [...state.idleHandlers]) {
        let keep = true;
        try {
          keep = this.vm.invokeByName?.('queueIdle', '()Z', handler, []) !== 0;
        } catch (error) {
          this.vm.log?.('warn', 'messageQueue', `IdleHandler 回调失败: ${error?.message || error}`);
        }
        if (!keep) state.idleHandlers.delete(handler);
      }
    } finally {
      state.dispatchingIdle = false;
    }
  }

  addIdleHandler(handler) {
    addQueueIdleHandler(this, handler);
  }

  removeIdleHandler(handler) {
    removeQueueIdleHandler(this, handler);
  }

  addOnFileDescriptorEventListener(fd, events, listener) {
    addQueueFdListener(this, fd, events, listener);
  }

  removeOnFileDescriptorEventListener(fd) {
    removeQueueFdListener(this, fd);
  }

  postSyncBarrier() {
    return postQueueSyncBarrier(this);
  }

  removeSyncBarrier(token) {
    removeQueueSyncBarrier(this, token, this.vm);
  }

  isPolling() {
    return !!queueState(this)?.polling;
  }

  finalize() {
    disposeQueue(this);
  }

  removeTask(task) {
    if (!task || task.cancelled) return;
    task.cancelled = true;
    if (task.timer !== null) clearTimeout(task.timer);
    this.tasks.delete(task);
  }

  removeWhere(predicate) {
    for (const task of [...this.tasks]) {
      if (predicate(task)) this.removeTask(task);
    }
  }

  clear() {
    for (const task of [...this.tasks]) this.removeTask(task);
  }

  isIdle() {
    return this.tasks.size === 0;
  }
}

function messageField(message, name, fallback = null) {
  if (message === null || message === undefined) return fallback;
  if (message.$peer && Object.prototype.hasOwnProperty.call(message.$peer, name)) {
    return message.$peer[name];
  }
  if (Object.prototype.hasOwnProperty.call(message, name)) return message[name];
  return fallback;
}

export class Handler {
  constructor(vm, looper = null, callback = null) {
    this.vm = vm;
    this.looper = looper || vm.mainLooper || null;
    this.callback = callback;
    this.owner = null;
    this.tasks = new Set();
  }

  get queue() {
    return this.looper?.queue || this.vm.messageQueue;
  }

  enqueue(runnable, delay, meta = null) {
    const task = this.queue.post(runnable, delay, meta);
    this.tasks.add(task);
    return true;
  }

  post(runnable) {
    return this.postDelayed(runnable, 0);
  }

  postDelayed(runnable, delay = 0) {
    return this.enqueue(runnable, Number(delay) || 0);
  }

  postAtFrontOfQueue(runnable) {
    return this.post(runnable);
  }

  removeCallbacks(runnable) {
    for (const task of [...this.tasks]) {
      if (task.runnable === runnable) {
        this.queue.removeTask(task);
        this.tasks.delete(task);
      }
    }
  }

  removeMessages(what) {
    const expected = Number(what) | 0;
    for (const task of [...this.tasks]) {
      if (task.meta && (task.meta.what | 0) === expected) {
        this.queue.removeTask(task);
        this.tasks.delete(task);
      }
    }
  }

  removeCallbacksAndMessages(token) {
    for (const task of [...this.tasks]) {
      const matchesToken = token === null || token === undefined || task.meta?.obj === token;
      if (matchesToken) {
        this.queue.removeTask(task);
        this.tasks.delete(task);
      }
    }
  }

  sendMessage(message) {
    return this.sendMessageDelayed(message, 0);
  }

  sendMessageDelayed(message, delay = 0) {
    const callback = messageField(message, 'callback', null);
    if (callback) {
      return this.enqueue(() => this.vm.runRunnable(callback), delay);
    }
    const what = messageField(message, 'what', 0) | 0;
    const obj = messageField(message, 'obj', null);
    return this.enqueue(() => this.dispatchMessage(message), delay, { what, obj });
  }

  sendEmptyMessage(what) {
    return this.sendEmptyMessageDelayed(what, 0);
  }

  sendEmptyMessageDelayed(what, delay = 0) {
    const value = Number(what) | 0;
    const message = { what: value };
    return this.enqueue(() => this.dispatchMessage(message), delay, { what: value });
  }

  dispatchMessage(message) {
    if (typeof process !== 'undefined' && process.env?.APKJS_DBG_MSG) {
      const w = messageField(message, 'what', undefined);
      console.error('[HANDLER] dispatch owner=', this.owner?.$dexClass?.descriptor || this.owner?.$nativeClass || '(js)', 'what=', w, 'msgKeys=', message && typeof message === 'object' ? Object.keys(message).slice(0,8).join(',') : typeof message);
    }
    const callback = messageField(message, 'callback', null);
    if (callback) {
      this.vm.runRunnable(callback);
      return;
    }
    this.vm.invokeHandlerMessage(this.owner || this, message);
  }

  getLooper() {
    return this.looper;
  }
}

export class Message {
  constructor(vm) {
    this.vm = vm;
    this.what = 0;
    this.arg1 = 0;
    this.arg2 = 0;
    this.obj = null;
    this.callback = null;
    this.target = null;
  }

  toString() {
    return `Message{what=${this.what}}`;
  }
}
