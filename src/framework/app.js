import { Resources } from './resources.js';
import { DecorView, SurfaceScreen, Window } from './window.js';
import { LayoutInflater } from './layout-inflater.js';
import { viewObject, contextFacade } from './bridge.js';
import { MeasureSpec, measureDepth } from './view.js';

export class ActivityHost {
  constructor(vm, activityObject) {
    this.vm = vm;
    this.object = activityObject;
    this.screen = vm.screen || null;
    this.decorView = null;
    this.window = null;
    this.contentView = null;
    this.finished = false;
    this.$resumed = false;
    this.title = '';
    this.intent = null;
    // startActivityForResult 结果回传：记录调用方、请求码与启动前的根 DecorView。
    this.$callerPeer = null;
    this.$requestCode = -1;
    this.$resultWho = null;
    this.$resultCode = 0;
    this.$resultData = null;
    this.$resultDelivered = false;
    this.$previousScreenDecor = null;
  }

  ensureWindow() {
    if (this.window) return;
    const context = contextFacade(this.vm);
    this.decorView = new DecorView(context, this.screen);
    // 深色主题下状态栏/导航栏跟随主题（Material 深色默认透明状态栏 + 黑色导航栏）；
    // DecorView 里原来写死的浅色会把深色页面的顶部/底部切成白条。
    const theme = this.vm?.themeAttributes || {};
    const explicit = theme.$explicitKeys;
    if (theme.isLightTheme === false) {
      // 只覆盖主题里**显式声明**的窗口属性：没写这些属性的页面保持旧的默认
      // DecorView 颜色，避免既有截图基线无谓漂移。
      if (explicit?.has('statusBarColor') && typeof theme.statusBarColor === 'number') {
        this.decorView.statusBarColor = theme.statusBarColor >>> 0;
      }
      if (explicit?.has('navigationBarColor') && typeof theme.navigationBarColor === 'number') {
        this.decorView.navigationBarColor = theme.navigationBarColor >>> 0;
      }
      if (explicit?.has('windowBackground') && typeof theme.windowBackground === 'number' && (theme.windowBackground >>> 24) >= 0x80) {
        this.decorView.background = { type: 'color', color: theme.windowBackground >>> 0 };
      }
    }
    this.decorView.$scheduleLayout = () => {
      this._pendingRelayout = true;
      if (this._inLayout || measureDepth > 0) return;
      if (this._relayoutScheduled) return;
      this._relayoutScheduled = true;
      const run = () => {
        this._relayoutScheduled = false;
        if (!this._pendingRelayout) return;
        this.relayout();
      };
      if (typeof queueMicrotask === 'function') queueMicrotask(run);
      else setTimeout(run, 0);
    };
    this.decorView.$scheduleDraw = () => this.screen?.invalidate();
    this.decorView.attachedToWindow = true;
    this.decorView.__isScreenRoot = true;
    this.window = new Window(context, this.decorView, this.screen);
    this.window.host = this;
    this.window.callback = this.object;
    this.window.$javaObject = this.vm.wrapPeer({
      vm: this.vm,
      window: this.window,
      decorView: this.decorView,
      constructor: { $descriptor: 'Landroid/view/Window;' },
    });
    if (this.screen) this.screen.setDecorView(this.decorView);
  }

  relayout(force = false) {
    if (!this.decorView || !this.screen) return;
    if (this._inLayout) {
      this._pendingRelayout = true;
      return;
    }
    const layoutWidth = this.screen.width;
    const layoutHeight = this.screen.height;
    if (!force && !this._pendingRelayout && this._layoutSignature === layoutWidth + 'x' + layoutHeight) {
      return;
    }
    this._inLayout = true;
    try {
      let guard = 0;
      do {
        this._pendingRelayout = false;
        const width = this.screen.width;
        const height = this.screen.height;
        this._layoutSignature = width + 'x' + height;
        this.decorView.measure(
          MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
          MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY)
        );
        this.decorView.layout(0, 0, width, height);
      } while (this._pendingRelayout && ++guard < 8);
    } finally {
      this._inLayout = false;
    }
    this.screen.invalidate();
  }

  setContentView(viewOrObject) {
    let view = viewOrObject?.$view || viewOrObject;
    if (!view) return;
    if (typeof view.measure !== 'function' && viewOrObject?.$nativeClass) {
      const peer = this.vm?.registry?.getPeer?.(viewOrObject, viewOrObject.$nativeClass);
      if (peer?.view) view = peer.view;
    }
    if (typeof view.measure !== 'function') {
      this.vm?.log?.('warn', 'Activity', `setContentView 收到非视图对象: ${viewOrObject?.$nativeClass || viewOrObject?.constructor?.name || typeof view}`);
      return;
    }
    this.ensureWindow();
    this.contentView = view;
    this.window.setContentView(view);
    this._pendingRelayout = true;
  }

  findViewById(id) {
    const target = id >>> 0;
    if (target === 0x01020002) {
      this.ensureWindow();
      const host = this.window?.decorView?.contentHost;
      if (host) {
        if (host.$javaObject && host.$javaObject.$view !== host) host.$javaObject = null;
        return viewObject(this.vm, host);
      }
      return null;
    }
    if (!this.contentView) return null;
    const view = this.contentView.findViewById(target);
    return view ? viewObject(this.vm, view) : null;
  }

  getWindowObject() {
    this.ensureWindow();
    return this.window.$javaObject;
  }

  finish() {
    this.finished = true;
    this.$resumed = false;
    const stack = this.vm.activityStack;
    if (Array.isArray(stack)) {
      const index = stack.indexOf(this);
      if (index >= 0) stack.splice(index, 1);
    }
    const previous = stack[stack.length - 1];
    if (previous && previous !== this && !previous.finished) {
      this.vm.activity = previous.object;
      if (previous.object?.$descriptor) this.vm.activityDescriptor = previous.object.$descriptor;
      previous.ensureWindow?.();
      const screen = this.vm.screen;
      if (screen && previous.decorView) {
        screen.decorView = previous.decorView;
        previous.decorView.setContentView(previous.contentView || null);
        screen.contentView = previous.contentView || null;
      }
      previous.relayout?.();
      this.vm.screen?.invalidate?.();
    }
    this.vm.onActivityFinished?.(this);
    // 把 setResult 的结果回传给 startActivityForResult 的调用方。
    const caller = this.$callerPeer;
    if (caller && caller !== this && !this.$resultDelivered) {
      this.$resultDelivered = true;
      this.$callerPeer = null;
      const requestCode = this.$requestCode | 0;
      const resultCode = this.$resultCode | 0;
      const resultData = this.$resultData ?? null;
      try {
        const callerObject = caller.object || caller;
        this.vm.invokeByName('onActivityResult', '(IILandroid/content/Intent;)V', callerObject, [requestCode, resultCode, resultData]);
      } catch (error) {
        this.vm.log?.('warn', 'Activity', `onActivityResult 回调失败: ${error?.message ?? error}`);
      }
    }
  }

  getTitle() {
    return this.title;
  }

  setTitle(title) {
    this.title = title;
    this.screen?.invalidate();
  }

  getResources() {
    return this.vm.resources;
  }
}

export function inflateLayout(vm, resId, root = null, attach = false) {
  const inflater = new LayoutInflater(contextFacade(vm));
  return inflater.inflate(resId, root, attach);
}

export { Resources, SurfaceScreen, Window, DecorView };
