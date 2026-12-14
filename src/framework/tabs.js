import { FrameLayout, LinearLayout } from './layouts.js';
import { TextView } from './widgets.js';
import { viewObject, unwrapView } from './bridge.js';
import { LayoutInflater } from './layout-inflater.js';

export const ANDROID_ID_TABHOST = 0x01020012;
export const ANDROID_ID_TABCURRENT = 0x01020011;
export const ANDROID_ID_TABS = 0x01020013;

function javaSelf(self) {
  return self?.object || self?.$object || self;
}

/** 把 Java View / ViewGroup 参数还原成宿主 JS View。 */
function toHostView(value) {
  if (!value) return null;
  const view = unwrapView(value);
  if (view) return view;
  if (typeof value.measure === 'function') return value;
  return null;
}

/**
 * android.widget.TabWidget：横向排列每个标签的指示视图。
 * AOSP 中所有标签等宽（LinearLayout weight=1），选中态通过 setSelected 告知指示视图。
 */
export class TabWidgetView extends LinearLayout {
  constructor(context = null) {
    super(context);
    this.orientation = 0;
    this.$descriptor = 'Landroid/widget/TabWidget;';
    this.currentTab = -1;
    this.dividerDrawable = null;
    this.dividerPadding = 0;
    this.leftStripEnabled = true;
    this.rightStripEnabled = true;
  }

  setCurrentTab(index) {
    this.currentTab = index | 0;
    for (let i = 0; i < this.children.length; i++) {
      const child = this.children[i];
      child?.setSelected?.(i === this.currentTab);
      child?.refreshDrawableState?.();
    }
    this.invalidate();
    return this;
  }

  addTabView(view, index) {
    const position = typeof index === 'number' && index >= 0 ? index : this.children.length;
    return this.addView(view, position, {
      width: 0,
      height: -1,
      weight: 1,
      gravity: -1,
      leftMargin: 0,
      topMargin: 0,
      rightMargin: 0,
      bottomMargin: 0,
    });
  }
}

/**
 * android.widget.TabHost：容器里包含 TabWidget 与内容 FrameLayout。
 * 真正的内容切换在这里驱动 LocalActivityManager / TabContentFactory / View 内容。
 */
export class TabHostView extends FrameLayout {
  constructor(context = null) {
    super(context);
    this.$descriptor = 'Landroid/widget/TabHost;';
    this.tabs = [];
    this.currentTab = -1;
    this.currentTabTag = null;
    this.tabChangeListener = null;
    this.managerObject = null;
    this.managerPeer = null;
    this.tabWidgetView = null;
    this.contentFrame = null;
    this.setupDone = false;
    this.currentContentView = null;
  }

  resolveParts() {
    if (!this.tabWidgetView) {
      const found = this.findViewById(ANDROID_ID_TABS);
      if (found) this.tabWidgetView = found;
    }
    if (!this.contentFrame) {
      const found = this.findViewById(ANDROID_ID_TABCURRENT);
      if (found) this.contentFrame = found;
    }
    if (!this.tabWidgetView) {
      const widget = this.findDescendantOfDescriptor('Landroid/widget/TabWidget;');
      if (widget) this.tabWidgetView = widget;
    }
    if (!this.contentFrame) {
      for (const child of this.children) {
        if (child === this.tabWidgetView) continue;
        if (child instanceof FrameLayout && child.id !== ANDROID_ID_TABHOST) {
          // 找不到显式 id 时退回第一个 FrameLayout 容器。
          const candidate = child.findViewById?.(ANDROID_ID_TABCURRENT) || child;
          if (candidate && candidate !== this.tabWidgetView) {
            this.contentFrame = candidate;
            break;
          }
        }
      }
    }
  }

  findDescendantOfDescriptor(descriptor) {
    for (const child of this.children) {
      if (child?.$descriptor === descriptor) return child;
      const nested = child?.findDescendantOfDescriptor?.(descriptor);
      if (nested) return nested;
    }
    return null;
  }

  setup(managerObject = null) {
    this.resolveParts();
    this.setupDone = true;
    if (managerObject) {
      this.managerObject = managerObject;
      try {
        this.managerPeer = this.vm?.registry?.getPeer?.(managerObject, 'Landroid/app/LocalActivityManager;') ?? null;
      } catch {
        this.managerPeer = managerObject?.$peer ?? null;
      }
    }
    if (this.tabWidgetView && this.currentTab >= 0) {
      this.tabWidgetView.setCurrentTab?.(this.currentTab);
    }
    return this;
  }

  ensureSetup() {
    if (!this.setupDone) this.resolveParts();
  }

  addTab(specPeer, specObject) {
    this.ensureSetup();
    const tag = specPeer?.tag ?? '';
    const index = this.tabs.length;
    let indicatorView = toHostView(specPeer?.indicatorView);
    if (!indicatorView) {
      const label = specPeer?.indicatorLabel;
      if (label !== null && label !== undefined) {
        const vm = this.vm || (this.context?.vm || this.context?.$vm || null);
        const context = this.context || vm?.contextObject || null;
        const text = new TextView(context);
        text.$descriptor = 'Landroid/widget/TextView;';
        text.setText(String(label));
        text.setClickable?.(true);
        indicatorView = text;
        if (vm) {
          const obj = viewObject(vm, text);
          specPeer.indicatorView = obj;
        }
      }
    }
    const entry = {
      tag,
      specPeer,
      specObject: specObject ?? specPeer?.$object ?? null,
      indicatorView,
      indicatorObject: specPeer?.indicatorView ?? null,
      contentIntent: specPeer?.contentIntent ?? null,
      contentView: specPeer?.contentView ? toHostView(specPeer.contentView) : null,
      contentViewId: specPeer?.contentViewId | 0,
      contentFactory: specPeer?.contentFactory ?? null,
      createdContentView: null,
      factoryView: null,
    };
    if (indicatorView && this.vm && !entry.indicatorObject) {
      entry.indicatorObject = viewObject(this.vm, indicatorView);
    } else if (specPeer?.indicatorView) {
      entry.indicatorObject = specPeer.indicatorView;
    }
    this.tabs.push(entry);
    if (indicatorView && this.tabWidgetView) {
      this.tabWidgetView.addTabView(indicatorView, index);
      // 点击标签指示视图切换对应页。
      indicatorView.setOnClickListener(() => {
        try {
          this.setCurrentTab(index);
        } catch (error) {
          const vm = this.vm;
          if (vm?.log) vm.log('warn', 'TabHost', `切换标签失败 ${tag}: ${error?.message ?? error}`);
          else throw error;
        }
      });
      indicatorView.setClickable?.(true);
    }
    if (this.currentTab < 0) {
      // AOSP 在加入第一个标签时会选中它。
      this.setCurrentTab(0);
    }
    this.requestLayout();
    return entry;
  }

  getTabIndexByTag(tag) {
    const text = tag === null || tag === undefined ? null : String(tag);
    if (text === null) return -1;
    return this.tabs.findIndex((tab) => tab.tag === text);
  }

  buildTabContent(tab) {
    const vm = this.vm;
    if (tab.contentView) return tab.contentView;
    if (tab.contentFactory) {
      if (!tab.factoryView) {
        let result = null;
        try {
          result = vm.invokeInterface(tab.contentFactory, 'createTabContent', '(Ljava/lang/String;)Landroid/view/View;', [tab.tag]);
        } catch (error) {
          vm?.log?.('warn', 'TabHost', `TabContentFactory 创建内容失败 ${tab.tag}: ${error?.message ?? error}`);
        }
        tab.factoryView = toHostView(result) || null;
      }
      if (tab.factoryView) return tab.factoryView;
    }
    if (tab.contentViewId) {
      if (!tab.createdContentView) {
        try {
          const inflater = new LayoutInflater(this.context || vm?.contextObject || null);
          inflater.vm = vm;
          const view = inflater.inflate(tab.contentViewId);
          tab.createdContentView = view;
        } catch (error) {
          vm?.log?.('warn', 'TabHost', `TabHost 内容布局膨胀失败: ${error?.message ?? error}`);
        }
      }
      if (tab.createdContentView) return tab.createdContentView;
    }
    if (tab.contentIntent) {
      if (!this.managerObject) {
        vm?.log?.('warn', 'TabHost', `标签 ${tab.tag} 使用 Intent 内容但未绑定 LocalActivityManager`);
        return null;
      }
      try {
        const windowObject = vm.invokeByName(
          'startActivity',
          '(Ljava/lang/String;Landroid/content/Intent;)Landroid/view/Window;',
          this.managerObject,
          [tab.tag, tab.contentIntent]
        );
        if (!windowObject) return null;
        const decorObject = vm.invokeByName('getDecorView', '()Landroid/view/View;', windowObject, []);
        return toHostView(decorObject);
      } catch (error) {
        vm?.log?.('warn', 'TabHost', `启动标签 Activity 失败 ${tab.tag}: ${error?.message ?? error}`);
        return null;
      }
    }
    return null;
  }

  setCurrentTab(index) {
    const target = index | 0;
    if (target < 0 || target >= this.tabs.length) {
      const message = `Bad tab index: ${target}`;
      if (this.vm?.throwException) this.vm.throwException('Ljava/lang/IllegalArgumentException;', message);
      throw new Error(message);
    }
    this.ensureSetup();
    if (target === this.currentTab) return this.tabs[target];
    const tab = this.tabs[target];
    const changed = true;
    this.currentTab = target;
    this.currentTabTag = tab.tag;
    if (this.tabWidgetView?.setCurrentTab) this.tabWidgetView.setCurrentTab(target);
    // 切换内容：先把旧的内容视图摘下来，再挂载当前标签的内容。
    const frame = this.contentFrame || this;
    if (this.currentContentView && this.currentContentView.parent === frame) {
      frame.removeView(this.currentContentView);
    } else if (frame.children && frame.children.length) {
      for (const child of frame.children.slice()) frame.removeView(child);
    }
    const content = this.buildTabContent(tab);
    this.currentContentView = content;
    if (content) {
      if (content.parent) content.parent.removeView(content);
      content.layoutParams = { width: -1, height: -1 };
      frame.addView(content, { width: -1, height: -1 });
    }
    if (changed && this.tabChangeListener) {
      const vm = this.vm;
      try {
        vm.invokeInterface(this.tabChangeListener, 'onTabChanged', '(Ljava/lang/String;)V', [tab.tag]);
      } catch (error) {
        if (vm?.log) vm.log('warn', 'TabHost', `OnTabChangeListener 回调异常 ${tab.tag}: ${error?.message ?? error}`);
        else throw error;
      }
    }
    this.requestLayout();
    this.invalidate();
    return tab;
  }

  setCurrentTabByTag(tag) {
    const index = this.getTabIndexByTag(tag);
    if (index < 0) return;
    this.setCurrentTab(index);
  }

  getCurrentTabView() {
    const tab = this.tabs[this.currentTab];
    if (!tab) return null;
    if (tab.indicatorObject) return tab.indicatorObject;
    const vm = this.vm || (this.context?.vm || this.context?.$vm || null);
    return vm ? viewObject(vm, tab.indicatorView) : tab.indicatorView;
  }

  getTabView(index) {
    const tab = this.tabs[index | 0];
    if (!tab) return null;
    if (tab.indicatorObject) return tab.indicatorObject;
    const vm = this.vm || (this.context?.vm || this.context?.$vm || null);
    return vm ? viewObject(vm, tab.indicatorView) : tab.indicatorView;
  }

  getTabWidget() {
    this.ensureSetup();
    const vm = this.vm || (this.context?.vm || this.context?.$vm || null);
    return this.tabWidgetView ? (vm ? viewObject(vm, this.tabWidgetView) : this.tabWidgetView) : null;
  }

  getTabContentView() {
    this.ensureSetup();
    return this.contentFrame ? (this.vm ? viewObject(this.vm, this.contentFrame) : this.contentFrame) : null;
  }

  clearAllTabs() {
    if (this.tabWidgetView) {
      for (const child of this.tabWidgetView.children.slice()) this.tabWidgetView.removeView(child);
    }
    const frame = this.contentFrame || this;
    if (frame && frame !== this && frame.children) {
      for (const child of frame.children.slice()) frame.removeView(child);
    }
    this.tabs = [];
    this.currentTab = -1;
    this.currentTabTag = null;
    this.currentContentView = null;
    if (this.managerObject) {
      try {
        this.vm?.invokeByName('removeAllActivities', '()V', this.managerObject, []);
      } catch {
        // 忽略清理失败。
      }
    }
    this.requestLayout();
    this.invalidate();
  }
}

export { javaSelf, toHostView };
