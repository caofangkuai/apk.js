import { ATTR_IDS, typedValueToNumber } from '../res/axml.js';
import { convertDimension, parseColorString } from './resources.js';
import { viewObject } from './bridge.js';
import {
  VISIBILITY,
  View,
  ViewGroup,
  applyBackgroundPadding,
} from './view.js';
import {
  Button,
  CheckBox,
  EditText,
  ImageView,
  ProgressBar,
  RadioButton,
  ScrollView,
  Switch,
  TextView,
  ToggleButton,
  WebView,
} from './widgets.js';
import {
  AbsoluteLayout,
  FrameLayout,
  GridLayout,
  HorizontalScrollView,
  LinearLayout,
  ListView,
  RadioGroup,
  RelativeLayout,
  TableLayout,
  TableRow,
  Toolbar,
  ViewStub,
} from './layouts.js';

const VIEW_CLASSES = {
  View,
  ViewGroup,
  LinearLayout,
  FrameLayout,
  RelativeLayout,
  TextView,
  Button,
  EditText,
  ImageView,
  ScrollView,
  ProgressBar,
};

// 复选框/单选/开关这类 CompoundButton 没有 Button 的实心圆角底。这里按类名
// 后缀识别（含各平台的同名外观类），避免写具体包名。
function isCompoundButtonTag(name) {
  return /(?:CheckBox|RadioButton|Switch|SwitchCompat|SwitchMaterial|MaterialSwitch)$/.test(String(name || ''));
}

const RESOLVED_CLASSES = {
  'android.view.View': View,
  'android.view.ViewGroup': ViewGroup,
  'android.widget.LinearLayout': LinearLayout,
  'android.widget.FrameLayout': FrameLayout,
  'android.widget.RelativeLayout': RelativeLayout,
  'android.widget.AbsoluteLayout': AbsoluteLayout,
  'android.widget.TextView': TextView,
  'android.widget.Button': Button,
  'android.widget.EditText': EditText,
  'android.widget.ImageView': ImageView,
  'android.widget.ScrollView': ScrollView,
  'android.widget.HorizontalScrollView': HorizontalScrollView,
  'android.widget.ListView': ListView,
  'android.widget.ProgressBar': ProgressBar,
  'android.widget.TableLayout': TableLayout,
  'android.widget.TableRow': TableRow,
  'android.widget.GridLayout': GridLayout,
  'android.widget.Space': View,
  // RadioGroup 必须是 ViewGroup，否则布局里的单选按钮不会被 inflate 进来。
  'android.widget.RadioGroup': RadioGroup,
  'android.widget.RadioButton': RadioButton,
  'android.widget.CheckBox': CheckBox,
  'android.widget.ToggleButton': ToggleButton,
  'android.widget.Switch': Switch,
  'android.widget.CompoundButton': Button,
  'android.webkit.WebView': WebView,
};


/** 宿主侧扩展视图类（如 TabHost/TabWidget）通过这里注册，避免与框架模块循环依赖。 */
const EXTRA_VIEW_CLASSES = new Map();
const EXTRA_VIEW_BASES = new Map();

export function registerViewHostClass(fullName, descriptor, ctor) {
  if (fullName) EXTRA_VIEW_CLASSES.set(fullName, ctor);
  if (descriptor) EXTRA_VIEW_BASES.set(descriptor, ctor);
}

function resolveHostViewClass(name) {
  return RESOLVED_CLASSES[name] || EXTRA_VIEW_CLASSES.get(name) || null;
}

function findNestedLayoutParamsClass(vm, parentDescriptor) {
  if (!vm.__layoutParamsClassCache) vm.__layoutParamsClassCache = new Map();
  if (vm.__layoutParamsClassCache.has(parentDescriptor)) return vm.__layoutParamsClassCache.get(parentDescriptor);
  const targets = ['Landroid/view/ViewGroup$LayoutParams;', 'Landroid/view/ViewGroup$MarginLayoutParams;'];
  let best = null;
  let bestDepth = -1;
  const sources = [vm?.dexFile, ...(Array.isArray(vm?.dexFiles) ? vm.dexFiles : [])];
  for (const dex of sources) {
    if (!dex || !Array.isArray(dex.classes)) continue;
    for (const cls of dex.classes) {
      const descriptor = cls?.descriptor;
      if (typeof descriptor !== 'string') continue;
      if (!descriptor.startsWith(parentDescriptor.slice(0, -1) + '$')) continue;
      const superDescriptor = cls.superclass;
      if (!superDescriptor) continue;
      let depth = 0;
      let cursor = superDescriptor;
      const seen = new Set();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        if (targets.includes(cursor)) break;
        const resolved = vm?.registry?.resolve(cursor);
        cursor = resolved?.superDescriptor || resolved?.dexClass?.superclass || null;
        depth += 1;
      }
      if (!targets.includes(cursor)) continue;
      if (depth > bestDepth) {
        bestDepth = depth;
        best = descriptor;
      }
    }
  }
  vm.__layoutParamsClassCache.set(parentDescriptor, best);
  return best;
}

function generateLayoutParamsReturnType(vm, descriptor) {
  const seen = new Set();
  let desc = descriptor;
  while (desc && !seen.has(desc)) {
    seen.add(desc);
    const rc = vm.registry.resolve(desc);
    const dexClass = rc?.dexClass;
    if (dexClass?.methodsByName) {
      for (const [key, method] of dexClass.methodsByName) {
        if (!key.startsWith('generateLayoutParams(')) continue;
        const type = method?.proto?.returnType;
        if (type && type !== 'Landroid/view/ViewGroup$LayoutParams;') return type;
      }
    }
    desc = rc?.superDescriptor || null;
  }
  return null;
}

export function layoutParamsDescriptorFor(view, vm, parent = view?.parent) {
  const parentName = parent?.constructor?.name;
  const parentDescriptor = parent?.$descriptor;
  if (parentDescriptor && vm?.registry?.resolve) {
    const nested = findNestedLayoutParamsClass(vm, parentDescriptor);
    if (nested) return nested;
    const declared = generateLayoutParamsReturnType(vm, parentDescriptor);
    if (declared) return declared;
  }
  if (parentName === 'RelativeLayout') return 'Landroid/widget/RelativeLayout$LayoutParams;';
  if (parentName === 'LinearLayout') return 'Landroid/widget/LinearLayout$LayoutParams;';
  if (parentName === 'FrameLayout' || parentName === 'DecorView') return 'Landroid/widget/FrameLayout$LayoutParams;';
  if (parentName === 'AbsoluteLayout') return 'Landroid/widget/AbsoluteLayout$LayoutParams;';
  if (view?.layoutParams?.leftMargin !== undefined) return 'Landroid/view/ViewGroup$MarginLayoutParams;';
  return 'Landroid/view/ViewGroup$LayoutParams;';
}

function findDexMethod(vm, descriptor, name, protoDescriptor) {
  let desc = descriptor;
  const seen = new Set();
  while (desc && !seen.has(desc)) {
    seen.add(desc);
    const rc = vm.registry.resolve(desc);
    const method = rc?.dexClass?.findDeclaredMethod?.(name, protoDescriptor);
    if (method) return method;
    desc = rc?.superDescriptor || rc?.dexClass?.superclass || null;
  }
  return null;
}

function setLayoutParamsBaseFields(object, params) {
  const setBaseField = (name, value) => {
    for (const key of object.$fields.keys()) {
      if (key.endsWith('->' + name + ':I')) { object.$fields.set(key, value | 0); return; }
    }
    object.$fields.set('Landroid/view/ViewGroup$LayoutParams;->' + name + ':I', value | 0);
  };
  setBaseField('width', params.width | 0);
  setBaseField('height', params.height | 0);
  const hasMargins = params.leftMargin !== undefined || params.topMargin !== undefined
    || params.rightMargin !== undefined || params.bottomMargin !== undefined || params.gravity !== undefined;
  if (hasMargins) {
    const setIfPresent = (name, type, value) => {
      for (const key of object.$fields.keys()) {
        if (key.endsWith('->' + name + ':' + type)) object.$fields.set(key, value);
      }
    };
    if (params.leftMargin !== undefined) setIfPresent('leftMargin', 'I', params.leftMargin | 0);
    if (params.topMargin !== undefined) setIfPresent('topMargin', 'I', params.topMargin | 0);
    if (params.rightMargin !== undefined) setIfPresent('rightMargin', 'I', params.rightMargin | 0);
    if (params.bottomMargin !== undefined) setIfPresent('bottomMargin', 'I', params.bottomMargin | 0);
    if (typeof params.gravity === 'number') setIfPresent('gravity', 'I', params.gravity | 0);
  }
}

function buildLayoutParamsWithAttributes(vm, descriptor, contextObject, attrSet) {
  const runtimeClass = vm.registry.resolve(descriptor);
  const dexClass = runtimeClass?.dexClass;
  if (!dexClass || typeof dexClass.findDeclaredMethod !== 'function') return null;
  const ctor = dexClass.findDeclaredMethod('<init>', '(Landroid/content/Context;Landroid/util/AttributeSet;)V');
  if (!ctor) return null;
  try {
    const object = vm.instantiate(descriptor, [contextObject, attrSet]);
    return object?.$fields?.size ? object : null;
  } catch {
    return null;
  }
}

function generateLayoutParamsFromParent(vm, parent, attrSet) {
  if (!vm || !parent?.$descriptor || !attrSet) return null;
  const method = findDexMethod(
    vm,
    parent.$descriptor,
    'generateLayoutParams',
    '(Landroid/util/AttributeSet;)Landroid/view/ViewGroup$LayoutParams;'
  );
  if (!method) return null;
  try {
    const parentObject = parent.$javaObject || viewObject(vm, parent);
    const object = vm.executeMethod(method, parentObject, [attrSet]);
    return object?.$fields?.size ? object : null;
  } catch (error) {
    // 父容器自己的 generateLayoutParams 失败时，下一步会退回按子视图类型
    // 生成 LayoutParams；但原因必须留痕，否则自定义约束（0dp + start/end）
    // 会静默退化成 UNSET。
    try {
      vm.log?.('debug', 'inflate', `generateLayoutParams 失败 ${parent.$descriptor}: ${error?.message ?? error}`);
    } catch {
      // 日志失败不影响回退流程。
    }
    return null;
  }
}

export function buildLayoutParamsViaDex(vm, descriptor, params, attrSet = null, contextObject = null) {
  try {
    const runtimeClass = vm.registry.resolve(descriptor);
    if (!runtimeClass?.dexClass) return null;
    let object = null;
    if (attrSet && contextObject) {
      object = buildLayoutParamsWithAttributes(vm, descriptor, contextObject, attrSet);
    }
    if (!object) {
      try {
        object = vm.instantiate(descriptor, [params.width | 0, params.height | 0]);
      } catch {
        object = null;
      }
    }
    if (!object || !object.$fields?.size) {
      try {
        object = vm.instantiate(descriptor, []);
      } catch {
        object = null;
      }
    }
    if (!object || !object.$fields?.size) return null;
    setLayoutParamsBaseFields(object, params);
    return object;
  } catch {
    return null;
  }
}

export function createChildLayoutParams(vm, parent, child, attrSet, contextObject, fallbackParams) {
  if (!vm || !parent || !attrSet) return null;
  const generated = generateLayoutParamsFromParent(vm, parent, attrSet);
  if (generated) {
    setLayoutParamsBaseFields(generated, fallbackParams);
    return generated;
  }
  const descriptor = layoutParamsDescriptorFor(child, vm, parent);
  if (!descriptor) return null;
  return buildLayoutParamsViaDex(vm, descriptor, fallbackParams, attrSet, contextObject);
}

export function coerceLayoutParams(params) {
  if (!params || typeof params !== 'object') return params;
  if (!params.$fields) {
    return params;
  }
  const out = { ...(params.$layoutParams || {}) };
  const axes = ['width', 'height', 'x', 'y', 'leftMargin', 'topMargin', 'rightMargin', 'bottomMargin', 'gravity', 'weight', 'startMargin', 'endMargin', 'column', 'span', 'margins'];
  for (const [key, value] of params.$fields) {
    for (const axis of axes) {
      if (key.endsWith(`->${axis}:I`) && typeof value === 'number') out[axis] = value;
      if (key.endsWith(`->${axis}:F`) && typeof value === 'number') out[axis] = value;
    }
  }
  if (out.width === undefined) out.width = -2;
  if (out.height === undefined) out.height = -2;
  return out;
}

/** 把 `table.getStyleAttributes()` 里的原始值还原成 AttributeSet 项形状。 */
function styleValueToAttribute(resId, name, raw) {
  if (raw === null || raw === undefined) return null;
  let value = raw;
  let data = 0;
  let dataType = 0x10;
  if (typeof raw === 'string') {
    dataType = 0x03;
    if (raw.startsWith('#')) {
      dataType = 0x1d;
    }
  } else if (typeof raw === 'boolean') {
    dataType = 0x12;
    data = raw ? -1 : 0;
    value = raw;
  } else if (typeof raw === 'number') {
    const numeric = raw >>> 0;
    if ((numeric >= 0x01000000 && numeric < 0x02000000) || (numeric >= 0x7f000000 && numeric <= 0x7fffffff)) {
      dataType = 0x01;
      data = numeric;
      value = { reference: numeric };
    } else {
      data = raw | 0;
    }
  } else if (typeof raw === 'object') {
    if (raw.dimension !== undefined) {
      dataType = 0x05;
      data = raw.raw ?? 0;
      value = { dimension: raw.dimension };
    } else if (raw.fraction !== undefined) {
      dataType = 0x06;
      data = raw.raw ?? 0;
      value = { fraction: raw.fraction };
    } else if (raw.reference !== undefined) {
      dataType = 0x01;
      data = raw.reference >>> 0;
      value = { reference: raw.reference >>> 0 };
    } else if (raw.value !== undefined) {
      return styleValueToAttribute(resId, name, raw.value);
    } else {
      return null;
    }
  }
  return { name, resId, value, data, dataType };
}

export class LayoutInflater {
  constructor(context) {
    this.context = context;
    this.resources = context.getResources();
    this.vm = context?.vm || context?.$vm || null;
    this.factory = null;
    this.filter = null;
  }

  inflate(resId, root = null, attachToRoot = false) {
    const xml = this.resources.getLayout(resId);
    const node = xml.root.children.find((c) => c.type === 'element');
    if (!node) throw new Error('布局 XML 无根节点');
    if (node.name === 'merge') {
      if (!(root instanceof ViewGroup)) {
        throw new Error('merge 布局需要 ViewGroup 作为根');
      }
      for (const childNode of node.children) {
        if (childNode.type !== 'element') continue;
        const child = this.inflateNode(childNode, root);
        if (child) this.mountChild(root, child, childNode);
      }
      this.finishInflate(root);
      return root;
    }
    const view = this.inflateNode(node, root);
    if (root && attachToRoot && root instanceof ViewGroup) this.mountChild(root, view, node);
    return view;
  }

  /** 按 AOSP createView(name, prefix, attrs) 的语义构造视图：短名默认走 android.widget 前缀。 */
  createViewFromName(name, prefix, attrs) {
    const tag = String(name ?? '');
    if (!tag) return null;
    const fullName = prefix ? `${prefix}.${tag}` : (tag.includes('.') ? tag : `android.widget.${tag}`);
    const sourceNode = attrs?.$attrNode || attrs?.$peer?.node || null;
    const node = {
      type: 'element',
      name: fullName,
      attrs: sourceNode?.attrs ? sourceNode.attrs.slice() : [],
      children: [],
    };
    const view = this.createView(node);
    if (view && node.attrs.length) this.applyAttributes(view, node);
    return view;
  }

  inflateNode(node, parent, inheritedTheme = null) {
    if (!node || node.type !== 'element') return null;
    if (node.name === 'include') return this.inflateInclude(node, parent, inheritedTheme);
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    const ownTheme = applyViewThemeOverlay(vm, node);
    const theme = ownTheme || inheritedTheme;
    try {
      const view = this.createView(node, parent);
      if (theme?.attributes) view.$themeAttributes = theme.attributes;
      // 传统 ActionBar 的标题/菜单是 Toolbar 内部用 DEX 创建的，拿不到标签主题；
      // 记下 actionBarTheme 覆盖值供 TextView/ImageView 绘制时继承，而不改动全局主题。
      const actionBarOverlayStyle = actionBarThemeStyleForNode(node, vm);
      if (actionBarOverlayStyle) {
        const borrowed = applyViewThemeOverlay(vm, { attrs: [{ resId: ATTR_IDS.theme, value: actionBarOverlayStyle }] });
        if (borrowed?.attributes) view.$actionBarThemeAttributes = borrowed.attributes;
        borrowed?.restore?.();
      }
      this.applyAttributes(view, node);
      if (view instanceof ViewGroup || typeof view.addView === 'function') {
        for (const childNode of node.children) {
          if (childNode.type !== 'element') continue;
          const child = this.inflateNode(childNode, view, theme);
          if (child) this.mountChild(view, child, childNode);
        }
      }
      this.finishInflate(view);
      return view;
    } finally {
      if (ownTheme) ownTheme.restore();
    }
  }

  finishInflate(view) {
    if (!view) return;
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    const object = view.$javaObject;
    const descriptor = view.$descriptor;
    if (!vm || !object || !descriptor || typeof vm.findVirtual !== 'function') return;
    let resolved;
    try {
      resolved = vm.findVirtual(descriptor, 'onFinishInflate', '()V');
    } catch {
      return;
    }
    if (!resolved || resolved.kind !== 'dex') return;
    try {
      vm.invoke({ classDesc: descriptor, name: 'onFinishInflate', proto: resolved.method.proto }, object, [], 'virtual');
    } catch (error) {
      // 与 Android 一致：初始化失败不应中断整棵布局的构建，
      // 但原因要留痕，否则控件静默失效后无从查起。
      try {
        vm.log?.('debug', 'inflate', `onFinishInflate 失败 ${descriptor}: ${error?.message ?? error}`);
      } catch {
        // 忽略日志本身的失败。
      }
    }
  }

  mountChild(parent, child, node) {
    this.applyParentLayoutParams(child, node, parent);
    // 子类可能覆写了 addView（例如用 addView 拦截 EditText 建立内部关联）。
    // 直接调宿主 parent.addView 会绕开这些覆写，导致整条初始化链路失效；
    // 但只有 DEX 里真的声明了该方法时才派发，否则会白白多绕一层。
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    const parentObject = parent?.$javaObject;
    const childObject = child?.$javaObject;
    if (vm && parentObject && childObject) {
      let descriptor = null;
      try {
        descriptor = vm.registry.classNameOf(parentObject);
      } catch {
        descriptor = null;
      }
      // 必须沿继承链找：子类可能继承父类声明的 addView，
      // 只看当前类会漏掉，导致控件内部缓存字段永远为 null。
      const declared = (proto) => {
        if (!descriptor) return false;
        try {
          const resolved = vm.findVirtual(descriptor, 'addView', proto);
          return resolved?.kind === 'dex' && !!resolved.method?.code;
        } catch {
          return false;
        }
      };
      const params = child.$layoutParamsObject || null;
      const candidates = [
        ['(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V', [childObject, params]],
        ['(Landroid/view/View;ILandroid/view/ViewGroup$LayoutParams;)V', [childObject, -1, params]],
      ];
      for (const [proto, args] of candidates) {
        if (!declared(proto)) continue;
        try {
          vm.invokeByName('addView', proto, parentObject, args);
          return;
        } catch (error) {
          // 派发失败要继续尝试其它重载，但失败原因必须留痕：
          // 控件常常在覆写的 addView 里做初始化，静默吞掉会让整条链路
          // 无声失效，事后极难定位。
          try {
            vm.log?.('debug', 'inflate', `addView 派发失败 ${descriptor}.${proto}: ${error?.message ?? error}`);
          } catch {
            // 日志本身失败不影响挂载流程。
          }
        }
      }
    }
    parent.addView(child);
  }

  applyParentLayoutParams(child, node, parent) {
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    if (!vm || !parent || !child || !node) return;
    try {
      const attrSet = this.buildAttributeSet(node);
      if (!attrSet) return;
      const fallbackParams = child.layoutParams || { width: -2, height: -2 };
      const object = createChildLayoutParams(
        vm,
        parent,
        child,
        attrSet,
        vm.contextObject || this.context,
        fallbackParams
      );
      if (!object) return;
      object.$layoutParams = { ...fallbackParams };
      child.$layoutParamsObject = object;
      child.$layoutParamsAttrSet = attrSet;
      const coerced = coerceLayoutParams(object);
      if (coerced) child.layoutParams = coerced;
    } catch (error) {
      // 保留 applyAttributes 生成的通用宽高参数，但失败原因必须留痕：
      // 自定义 ViewGroup 的 LayoutParams 生成失败会让约束字段全丢（0dp 变 0 宽），
      // 静默吞掉事后完全无从定位（Markor 的 AppIntro 页就是这么查了两轮）。
      try {
        vm.log?.('debug', 'inflate', `LayoutParams 生成失败 ${child?.$descriptor ?? '?'}: ${error?.message ?? error}`);
      } catch {
        // 日志失败不影响挂载流程。
      }
    }
  }

  inflateInclude(node, parent, inheritedTheme = null) {
    const layoutAttr = (node.attrs || []).find((a) => a.resId === 0x010100f2 || a.name === 'layout');
    const resId = layoutAttr
      ? (typeof layoutAttr.value === 'object' && layoutAttr.value?.reference !== undefined
        ? layoutAttr.value.reference
        : (layoutAttr.data >>> 0))
      : 0;
    if (!resId) return null;
    const xml = this.resources.getLayout(resId);
    const root = xml.root.children.find((c) => c.type === 'element');
    if (!root) return null;
    if (root.name === 'merge') {
      const children = root.children.filter((c) => c.type === 'element').map((c) => this.inflateNode(c, parent, inheritedTheme));
      this.applyAttributes(children[0], node);
      return children[0] || null;
    }
    const view = this.inflateNode(root, parent, inheritedTheme);
    this.applyAttributes(view, node);
    return view;
  }

  createView(node, parent = null) {
    // AOSP 支持 <view class="fully.qualified.Name"/> 写法（SearchView 内部布局就依赖它）。
    let tag = node.name;
    if (tag === 'view' || tag === 'View') {
      const classAttr = (node.attrs || []).find((attr) => attr.name === 'class');
      const className = classAttr ? resolvedString(classAttr, this.resources) : '';
      if (className) tag = className;
    }
    // Factory2/Factory 先于默认映射：AppCompat 依赖它把 TextView/ImageView
    // 替换成 AppCompat 系列，应用随后会强转成这些类型。
    const factoryView = this.createViewWithFactory(tag, node, parent);
    if (factoryView) {
      if (isCompoundButtonTag(tag) && !(node.attrs || []).some((a) => a.name === 'background')) factoryView.background = null;
      return factoryView;
    }
    const fullName = tag.includes('.') ? tag : `android.widget.${tag}`;
    if (fullName === 'android.view.ViewStub' || fullName === 'android.widget.ViewStub') {
      const stub = new ViewStub(this.context);
      stub.$descriptor = `L${fullName.replace(/\./g, '/')};`;
      const vm = this.context?.vm || this.context?.$vm || this.vm || null;
      if (vm) stub.$vm = vm;
      return stub;
    }
    const ctor = resolveHostViewClass(fullName) || resolveHostViewClass(tag) || VIEW_CLASSES[tag];
    if (!ctor) {
      const base = this.baseFromDexSuperclass(fullName) || View;
      const fallback = new base(this.context);
      fallback.$unknownTag = fullName;
      fallback.$descriptor = `L${fullName.replace(/\./g, '/')};`;
      this.runDexConstructor(fallback, node);
      if (isCompoundButtonTag(fullName) && !(node.attrs || []).some((a) => a.name === 'background')) fallback.background = null;
      return fallback;
    }
    const view = new ctor(this.context);
    this.runDexConstructor(view, node);
    if (isCompoundButtonTag(fullName) && !(node.attrs || []).some((a) => a.name === 'background')) {
      // 这些控件走 DEX 构造器时宿主基类常回退到 Button，继承了实心圆角
      // 按钮底；复合按钮默认透明底（只有 track/thumb），除非 XML 显式给了 background。
      view.background = null;
    }
    return view;
  }

  createViewWithFactory(tag, node, parent) {
    const factory = this.factory;
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    if (!factory || !vm) return null;
    if (tag === 'merge' || tag === 'include' || tag === 'requestFocus' || tag === 'tag') return null;
    const attrs = this.buildAttributeSet(node);
    if (!attrs) return null;
    const context = this.context ?? vm.contextObject ?? null;
    const parentObject = parent ? (parent.$javaObject || viewObject(vm, parent)) : null;
    const descriptor = vm.registry.classNameOf(factory);
    const attempt = (proto, args) => {
      let resolved = null;
      try {
        resolved = vm.findVirtual(descriptor, 'onCreateView', proto);
      } catch {
        resolved = null;
      }
      if (!resolved) return null;
      try {
        const created = vm.invokeByName('onCreateView', proto, factory, args);
        return created?.$view || null;
      } catch (error) {
        try {
          vm.log?.('debug', 'inflate', `Factory.onCreateView 失败 ${descriptor}: ${error?.message ?? error}`);
        } catch {
          // 日志失败不影响回退到默认映射。
        }
        return null;
      }
    };
    return attempt(
      '(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
      [parentObject, tag, context, attrs]
    ) || attempt(
      '(Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
      [tag, context, attrs]
    );
  }

  baseFromDexSuperclass(fullName) {
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    if (!vm) return null;
    const nativeBaseBySuper = {
      'Landroid/view/View;': View,
      'Landroid/view/ViewGroup;': FrameLayout,
      'Landroid/widget/FrameLayout;': FrameLayout,
      'Landroid/widget/LinearLayout;': LinearLayout,
      'Landroid/widget/RelativeLayout;': RelativeLayout,
      'Landroid/widget/AbsoluteLayout;': AbsoluteLayout,
      'Landroid/widget/TableLayout;': TableLayout,
      'Landroid/widget/TableRow;': TableRow,
      'Landroid/widget/GridLayout;': GridLayout,
      'Landroid/widget/Toolbar;': Toolbar,
      'Landroid/widget/ScrollView;': ScrollView,
      'Landroid/widget/HorizontalScrollView;': HorizontalScrollView,
      'Landroid/widget/ListView;': ListView,
      'Landroid/widget/TextView;': TextView,
      'Landroid/widget/CheckedTextView;': TextView,
      'Landroid/widget/Button;': Button,
      'Landroid/widget/RadioGroup;': RadioGroup,
      'Landroid/widget/RadioButton;': RadioButton,
      'Landroid/widget/CheckBox;': CheckBox,
      'Landroid/widget/ToggleButton;': ToggleButton,
      'Landroid/widget/Switch;': Switch,
      'Landroid/widget/CompoundButton;': Button,
      'Landroid/widget/EditText;': EditText,
      'Landroid/widget/ImageView;': ImageView,
      'Landroid/widget/ProgressBar;': ProgressBar,
      'Landroid/webkit/WebView;': WebView,
    };
    let desc = `L${fullName.replace(/\./g, '/')};`;
    const visited = new Set();
    for (;;) {
      if (!desc || visited.has(desc)) return null;
      visited.add(desc);
      if (nativeBaseBySuper[desc]) return nativeBaseBySuper[desc];
      if (EXTRA_VIEW_BASES.has(desc)) return EXTRA_VIEW_BASES.get(desc);
      // dex 类查 dex 父类；框架类（如 TextClock）走宿主 nativeDef 的 superDescriptor。
      const superDesc = vm.registry.findDexClass?.(desc)?.superclass
        || vm.registry.resolve?.(desc)?.superDescriptor
        || null;
      if (!superDesc) return null;
      desc = superDesc;
    }
  }

  buildAttributeSet(node) {
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    if (!vm || !node) return null;
    // 把样式（style）里的属性合并进 AttributeSet 的副本：AOSP 的资源加载会让
    // ViewGroup.LayoutParams 的 DEX 构造器从 AttributeSet 读到 style 里声明的
    // layout_gravity / layout_margin 等；只给宿主 inflater 解析、不给它们看，
    // 混淆后的 LayoutParams 字段就保持默认值（FAB 的 bottom|end 变成 0）。
    const table = this.resources?.table || null;
    const styleAttr = (node.attrs || []).find((attr) => attr.name === 'style');
    if (styleAttr && table?.getStyleAttributes) {
      const styleId = resolveStyleReference(styleAttr, this.resources);
      if (typeof styleId === 'number' && styleId) {
        const existing = new Set((node.attrs || []).map((a) => (a.resId >>> 0)).filter(Boolean));
        const styleAttrs = table.getStyleAttributes(styleId >>> 0);
        if (styleAttrs?.size) {
          const merged = [...(node.attrs || [])];
          for (const [attrId, raw] of styleAttrs) {
            const id = attrId >>> 0;
            if (existing.has(id)) continue;
            const entry = table.getEntry?.(id);
            const name = entry?.key || `attr_${id.toString(16)}`;
            const synth = styleValueToAttribute(id, name, raw);
            if (synth) merged.push(synth);
          }
          if (merged.length !== (node.attrs || []).length) node = { ...node, attrs: merged };
        }
      }
    }
    const object = vm.allocateRawObject('Landroid/util/AttributeSet;');
    object.$peer = {
      $descriptor: 'Landroid/util/AttributeSet;',
      node,
      resources: this.resources,
      getAttributeCount: () => (node.attrs || []).length,
      getIdAttributeResourceValue: (index, fallback) => {
        const attr = (node.attrs || [])[index | 0];
        return attr ? (attr.resId >>> 0) || fallback : fallback;
      },
    };
    object.$attrNode = node;
    object.$attrResources = this.resources;
    return object;
  }

  runDexConstructor(view, node = null) {
    const vm = this.context?.vm || this.context?.$vm || this.vm || null;
    if (!vm || !view?.$descriptor) return null;
    const dexClass = vm.registry.resolve(view.$descriptor)?.dexClass;
    if (!dexClass) return null;
    const directMethods = dexClass.directMethods || [];
    const findCtor = (desc) => directMethods.find((m) => m.name === '<init>' && m.proto?.descriptor === desc);
    const attrSet = node ? this.buildAttributeSet(node) : null;
    const contextObject = vm.contextObject || this.context;

    const withAttrs = attrSet ? findCtor('(Landroid/content/Context;Landroid/util/AttributeSet;)V') : null;
    const ctor = withAttrs || findCtor('(Landroid/content/Context;)V');
    if (!ctor) return null;
    const object = viewObject(vm, view);
    const args = withAttrs ? [contextObject, attrSet] : [contextObject];
    try {
      vm.executeMethod(ctor, object, args);
      return object;
    } catch (error) {
      if (error?.name === 'VMRuntimeError' || error?.javaException) return object;
      throw error;
    }
  }

  /**
   * 应用 android:style 里的默认属性。
   * AOSP 的 View 构造链路会先读 style/defStyle，再由标签上的直接属性覆盖；
   * 这里按同样的优先级把 style 支持到的属性写入视图与 LayoutParams。
   */
  applyStyleDefaults(view, node, lp) {
    const styleAttr = (node.attrs || []).find((attr) => attr.name === 'style');
    if (!styleAttr) return;
    const table = this.resources?.table;
    if (!table?.getStyleAttributes) return;
    const styleId = resolveStyleReference(styleAttr, this.resources);
    if (typeof styleId !== 'number' || !styleId) return;
    const attributes = table.getStyleAttributes(styleId >>> 0);
    if (!attributes || !attributes.size) return;

    const density = this.resources.density || 1;
    const has = (id) => attributes.has(id >>> 0);
    const raw = (id) => attributes.get(id >>> 0);
    const resolveRaw = (value) => {
      if (value && typeof value === 'object' && value.reference !== undefined) {
        const refId = value.reference >>> 0;
        // 样式里的 `?attr/colorSecondaryContainer` 这类引用会在资源表里留下
        // attr 条目（typeName='attr'），必须查当前主题值；直接 resources.resolve
        // 拿不到颜色，backgroundTint 就会变成 attr id 而不是主题色。
        const entry = table.getEntry?.(refId);
        if (entry?.typeName === 'attr' || entry?.key && refId >= 0x01000000) {
          const themeValue = this.resources?.vm?.themeAttributes?.[entry.key];
          if (themeValue !== undefined && themeValue !== null) return themeValue;
        }
        const resolved = this.resources.resolve?.(refId);
        return resolved === null || resolved === undefined ? value : resolved;
      }
      if (typeof value === 'string' && value.startsWith('@') && this.resources.resolveName) {
        const resolved = this.resources.resolveName(value);
        if (resolved !== null && resolved !== undefined && resolved !== value) {
          return typeof resolved === 'number' ? (this.resources.resolve?.(resolved) ?? resolved) : resolved;
        }
      }
      if (typeof value === 'number') {
        const id = value >>> 0;
        if (id >= 0x01000000 && id <= 0x7fffffff) {
          const entry = table.getEntry?.(id);
          if (entry?.typeName === 'attr') {
            const themeValue = this.resources?.vm?.themeAttributes?.[entry.key];
            if (themeValue !== undefined && themeValue !== null) return themeValue;
          }
        }
      }
      return value;
    };
    const asSize = (value) => convertDimension(resolveRaw(value), density);
    const asInt = (value) => {
      const resolved = resolveRaw(value);
      return typeof resolved === 'number' ? resolved | 0 : Number(resolved) | 0;
    };
    const asBool = (value) => {
      const resolved = resolveRaw(value);
      return resolved === true || resolved === 'true' || Number(resolved) === 1 || Number(resolved) === -1;
    };

    // LayoutParams：style 里同样可以有 layout_* 属性。
    if (has(ATTR_IDS.layout_width)) {
      const value = raw(ATTR_IDS.layout_width);
      const resolved = resolveRaw(value);
      lp.width = typeof resolved === 'number' ? resolved | 0 : asSize(value);
    }
    if (has(ATTR_IDS.layout_height)) {
      const value = raw(ATTR_IDS.layout_height);
      const resolved = resolveRaw(value);
      lp.height = typeof resolved === 'number' ? resolved | 0 : asSize(value);
    }
    if (has(ATTR_IDS.weight)) lp.weight = Number(resolveRaw(raw(ATTR_IDS.weight))) || 0;
    if (has(ATTR_IDS.layout_gravity)) lp.gravity = asInt(raw(ATTR_IDS.layout_gravity));
    const styleMargins = [
      [ATTR_IDS.layout_margin, ['leftMargin', 'topMargin', 'rightMargin', 'bottomMargin']],
      [ATTR_IDS.layout_marginLeft, ['leftMargin']],
      [ATTR_IDS.layout_marginTop, ['topMargin']],
      [ATTR_IDS.layout_marginRight, ['rightMargin']],
      [ATTR_IDS.layout_marginBottom, ['bottomMargin']],
    ];
    for (const [id, targets] of styleMargins) {
      if (!has(id)) continue;
      const value = asSize(raw(id));
      for (const target of targets) lp[target] = value;
    }

    if (has(ATTR_IDS.background)) {
      const background = resolveBackgroundDrawable(
        raw(ATTR_IDS.background),
        this.resources,
        (value) => {
          if (value && typeof value === 'object' && value.reference !== undefined) {
            const resolved = this.resources.resolve?.(value.reference >>> 0);
            return resolved === null || resolved === undefined ? value : resolved;
          }
          return value;
        },
      );
      view.background = background;
    }
    if (has(ATTR_IDS.backgroundTint)) view.backgroundTint = asInt(raw(ATTR_IDS.backgroundTint)) >>> 0;
    else {
      // 资源里库自带一份同名的 app 属性（如 `<item name="backgroundTint">
      // ?attr/colorSecondaryContainer</item>`），id 不是 framework 的
      // android:backgroundTint；按属性名兜底找一次。
      for (const [aid, value] of attributes) {
        const key = table.getEntry?.(aid >>> 0)?.key;
        if (key !== 'backgroundTint') continue;
        const resolved = resolveRaw(value);
        if (typeof resolved === 'number') view.backgroundTint = resolved >>> 0;
        else if (resolved) view.backgroundTintList = resolved;
        break;
      }
    }
    if (has(ATTR_IDS.visibility)) view.visibility = asInt(raw(ATTR_IDS.visibility));

    if (has(ATTR_IDS.padding)) {
      const value = asSize(raw(ATTR_IDS.padding));
      view.setPadding(value, value, value, value);
    }
    for (const [id, field] of [
      [ATTR_IDS.paddingLeft, 'paddingLeft'],
      [ATTR_IDS.paddingTop, 'paddingTop'],
      [ATTR_IDS.paddingRight, 'paddingRight'],
      [ATTR_IDS.paddingBottom, 'paddingBottom'],
    ]) {
      if (has(id)) view[field] = asSize(raw(id));
    }

    if (has(ATTR_IDS.textSize) && typeof view.setTextSize === 'function') view.setTextSize(asSize(raw(ATTR_IDS.textSize)));
    if (has(ATTR_IDS.textColor) && typeof view.setTextColor === 'function') {
      const resolved = resolveRaw(raw(ATTR_IDS.textColor));
      if (typeof resolved === 'number') {
        let color = resolved >>> 0;
        if ((color >>> 24) < 0x80 && typeof this.resources.resolveColorValue === 'function') {
          const mapped = this.resources.resolveColorValue(color);
          if (typeof mapped === 'number') color = mapped >>> 0;
        }
        if ((color >>> 24) >= 0x80) view.setTextColor(color);
      }
    }
    if (has(ATTR_IDS.textStyle) && typeof view.setTextStyle === 'function') view.setTextStyle(asInt(raw(ATTR_IDS.textStyle)));
    if (has(ATTR_IDS.textAllCaps) && typeof view.setTextAllCaps === 'function') view.setTextAllCaps(asBool(raw(ATTR_IDS.textAllCaps)));
    if (has(ATTR_IDS.gravity)) view.gravity = asInt(raw(ATTR_IDS.gravity));
    if (has(ATTR_IDS.fontFamily) && typeof view.setTypeface === 'function') {
      const family = resolveRaw(raw(ATTR_IDS.fontFamily));
      if (typeof family === 'string' && family) view.setTypeface(family);
    }
    if (has(ATTR_IDS.minWidth)) view.minWidth = asSize(raw(ATTR_IDS.minWidth));
    if (has(ATTR_IDS.minHeight)) view.minHeight = asSize(raw(ATTR_IDS.minHeight));
  }

  applyAttributes(view, node) {
    const get = (id) => node.attrs.find((a) => a.resId === id) || null;
    const getByName = (name) => node.attrs.find((a) => a.name === name) || null;
    const resources = this.resources;
    const density = resources.density || 1;

    // 已经有布局参数时以它为底：<include> 会在根视图 inflate 完后再调一次
    // applyAttributes（传的是 include 标签本身），若这时重新按默认参数建 lp，
    // 会把被包含布局根上的 layout_height="?attr/actionBarSize" 等冲掉，
    // 整页 Toolbar 就变成 MATCH_PARENT。include 标签自己写了 layout_* 时下面
    // 照常覆盖，与 AOSP 一致。
    const params = view.layoutParams
      || (view instanceof ViewGroup
        ? view.generateDefaultLayoutParams?.() || { width: -2, height: -2 }
        : { width: -2, height: -2 });
    const lp = {
      width: -2,
      height: -2,
      weight: 0,
      gravity: -1,
      leftMargin: 0,
      topMargin: 0,
      rightMargin: 0,
      bottomMargin: 0,
      ...params,
    };

    const idAttr = get(ATTR_IDS.id);
    if (idAttr) {
      view.id = typeof idAttr.value === 'object' && idAttr.value?.reference !== undefined
        ? idAttr.value.reference
        : (idAttr.data >>> 0);
    }

    if (view instanceof ViewStub) {
      const layoutAttr = getByName('layout') || node.attrs.find((a) => a.resId === 0x010100f2);
      if (layoutAttr) {
        view.$stubLayout = layoutAttr.value?.reference !== undefined ? (layoutAttr.value.reference >>> 0) : (layoutAttr.data >>> 0);
      }
      const inflatedAttr = getByName('inflatedId');
      if (inflatedAttr) {
        view.$stubInflatedId = inflatedAttr.value?.reference !== undefined ? (inflatedAttr.value.reference >>> 0) : (inflatedAttr.data >>> 0);
      }
    }

    const widthAttr = get(ATTR_IDS.layout_width);
    if (widthAttr) lp.width = toLayoutSize(widthAttr, resources, density);
    const heightAttr = get(ATTR_IDS.layout_height);
    if (heightAttr) lp.height = toLayoutSize(heightAttr, resources, density);

    const weightAttr = get(ATTR_IDS.weight);
    if (weightAttr) lp.weight = Number(weightAttr.value) || 0;

    const layoutGravityAttr = get(ATTR_IDS.layout_gravity);
    if (layoutGravityAttr) lp.gravity = Number(layoutGravityAttr.value) | 0;

    for (const [name, key] of [
      ['layout_column', 'column'],
      ['layout_row', 'row'],
      ['layout_columnSpan', 'columnSpan'],
      ['layout_rowSpan', 'rowSpan'],
      ['layout_columnWeight', 'columnWeight'],
      ['layout_rowWeight', 'rowWeight'],
    ]) {
      const attr = getByName(name);
      if (attr) lp[key] = Number(attr.value) || 0;
    }

    const marginAttrs = [
      ['layout_margin', 'leftMargin', 'topMargin', 'rightMargin', 'bottomMargin'],
      ['layout_marginLeft', 'leftMargin'],
      ['layout_marginTop', 'topMargin'],
      ['layout_marginRight', 'rightMargin'],
      ['layout_marginBottom', 'bottomMargin'],
    ];
    for (const [name, ...targets] of marginAttrs) {
      const attr = get(ATTR_IDS[name]);
      if (!attr) continue;
      const value = resolveDimensionAttr(attr, resources, density);
      for (const target of targets) lp[target] = value;
    }

    // AOSP 在 View 构造时就把 style 里的属性当作默认值，标签上的直接属性随后覆盖。
    this.applyStyleDefaults(view, node, lp);

    view.layoutParams = lp;

    const relativeRuleAttrs = [
      ['layout_alignParentTop', 'alignParentTop', 'bool'],
      ['layout_alignParentBottom', 'alignParentBottom', 'bool'],
      ['layout_alignParentLeft', 'alignParentLeft', 'bool'],
      ['layout_alignParentRight', 'alignParentRight', 'bool'],
      // LTR 环境下 start/end 与 left/right 等价。
      ['layout_alignParentStart', 'alignParentLeft', 'bool'],
      ['layout_alignParentEnd', 'alignParentRight', 'bool'],
      ['layout_centerInParent', 'centerInParent', 'bool'],
      ['layout_centerHorizontal', 'centerHorizontal', 'bool'],
      ['layout_centerVertical', 'centerVertical', 'bool'],
      ['layout_below', 'below', 'id'],
      ['layout_above', 'above', 'id'],
      ['layout_toLeftOf', 'toLeftOf', 'id'],
      ['layout_toRightOf', 'toRightOf', 'id'],
      ['layout_toStartOf', 'toLeftOf', 'id'],
      ['layout_toEndOf', 'toRightOf', 'id'],
      ['layout_alignTop', 'alignTop', 'id'],
      ['layout_alignBottom', 'alignBottom', 'id'],
      ['layout_alignLeft', 'alignLeft', 'id'],
      ['layout_alignRight', 'alignRight', 'id'],
      ['layout_alignStart', 'alignLeft', 'id'],
      ['layout_alignEnd', 'alignRight', 'id'],
    ];
    for (const [attrName, ruleName, kind] of relativeRuleAttrs) {
      const attr = get(ATTR_IDS[attrName]);
      if (!attr) continue;
      lp.rules ||= {};
      if (kind === 'id') {
        let ref = attr.value?.reference ?? attr.data ?? attr.value;
        if (typeof ref === 'string') {
          const name = ref.replace(/^@(id|\+id)\//, '');
          const resolved = this.resources.getIdentifier(name, 'id');
          ref = resolved || ref;
        }
        if (typeof ref === 'number') lp.rules[ruleName] = ref >>> 0;
      } else {
        const value = attr.value;
        lp.rules[ruleName] = typeof value === 'boolean' ? value : Number(value) !== 0;
      }
    }

    const paddingAttr = get(ATTR_IDS.padding);
    if (paddingAttr) {
      const value = resolveDimensionAttr(paddingAttr, resources, density);
      view.setPadding(value, value, value, value);
    }
    // 记录显式 padding：背景 drawable 的 padding 不覆盖这些方向（AOSP 语义）。
    const explicitPadding = view.$explicitPadding || (view.$explicitPadding = {});
    const paddingLeft = get(ATTR_IDS.paddingLeft);
    if (paddingLeft) {
      view.paddingLeft = resolveDimensionAttr(paddingLeft, resources, density);
      explicitPadding.left = true;
    }
    const paddingTop = get(ATTR_IDS.paddingTop);
    if (paddingTop) {
      view.paddingTop = resolveDimensionAttr(paddingTop, resources, density);
      explicitPadding.top = true;
    }
    const paddingRight = get(ATTR_IDS.paddingRight);
    if (paddingRight) {
      view.paddingRight = resolveDimensionAttr(paddingRight, resources, density);
      explicitPadding.right = true;
    }
    const paddingBottom = get(ATTR_IDS.paddingBottom);
    if (paddingBottom) {
      view.paddingBottom = resolveDimensionAttr(paddingBottom, resources, density);
      explicitPadding.bottom = true;
    }

    const backgroundAttr = get(ATTR_IDS.background);
    if (backgroundAttr) {
      const background = resolveBackgroundDrawable(backgroundAttr, resources, (value) => resolveAttrValue(value, resources));
      if (background) {
        view.background = background;
        applyBackgroundPadding(view, background);
      }
    }

    const backgroundTint = get(ATTR_IDS.backgroundTint);
    if (backgroundTint) {
      const resolved = resolveAttrValue(backgroundTint, resources);
      if (typeof resolved === 'number') view.backgroundTint = resolved >>> 0;
    }

    const visibilityAttr = get(ATTR_IDS.visibility);
    if (visibilityAttr) view.visibility = Number(visibilityAttr.value) | 0;

    const alphaAttr = get(ATTR_IDS.alpha);
    if (alphaAttr) view.alpha = Number(alphaAttr.value) || 1;

    const enabledAttr = get(ATTR_IDS.enabled);
    if (enabledAttr) view.enabled = Boolean(enabledAttr.value);

    if (view instanceof LinearLayout) {
      const orientationAttr = get(ATTR_IDS.orientation);
      if (orientationAttr) view.orientation = Number(orientationAttr.value) | 0;
      const gravityAttr = get(ATTR_IDS.gravity);
      if (gravityAttr) view.gravity = Number(gravityAttr.value) | 0;
    }

    // android:foreground / foregroundGravity 属于 View，不是布局的子项 gravity。
    const foregroundAttr = getByName('foreground');
    if (foregroundAttr) {
      const foreground = resolveBackgroundDrawable(foregroundAttr, resources, (value) => resolveAttrValue(value, resources));
      if (foreground) view.foreground = foreground;
    }
    const foregroundGravityAttr = getByName('foregroundGravity');
    if (foregroundGravityAttr) view.foregroundGravity = Number(foregroundGravityAttr.value) | 0;

    if (view instanceof TextView) {
      const textAttr = get(ATTR_IDS.text) || getByName('text');
      if (textAttr) view.setText(resolvedString(textAttr, resources));
      const textSizeAttr = get(ATTR_IDS.textSize);
      if (textSizeAttr) view.setTextSize(resolveDimensionAttr(textSizeAttr, resources, density));
      const textColorAttr = get(ATTR_IDS.textColor);
      if (textColorAttr) {
        const resolved = resolveAttrValue(textColorAttr, resources);
        if (typeof resolved === 'number') {
          let color = resolved >>> 0;
          // 布局里的 textColor 常常是资源引用（0x7f... / 0x01...），直接当 ARGB 会变成黑色。
          if ((color >>> 24) < 0x80 && typeof resources?.resolveColorValue === 'function') {
            const mapped = resources.resolveColorValue(color);
            if (typeof mapped === 'number') color = mapped >>> 0;
          }
          if ((color >>> 24) >= 0x80) view.setTextColor(color);
        }
      }
      const textStyleAttr = get(ATTR_IDS.textStyle);
      if (textStyleAttr) view.setTextStyle(Number(textStyleAttr.value) | 0);
      const textAllCapsAttr = get(ATTR_IDS.textAllCaps);
      if (textAllCapsAttr) view.setTextAllCaps(Boolean(textAllCapsAttr.value));
      const gravityAttr = get(ATTR_IDS.gravity);
      if (gravityAttr) view.gravity = Number(gravityAttr.value) | 0;
      const hintAttr = getByName('hint');
      if (hintAttr) view.hintText = resolvedString(hintAttr, resources);
      const maxLinesAttr = getByName('maxLines');
      if (maxLinesAttr) view.maxLines = Number(maxLinesAttr.value) | 0;
      const singleLineAttr = getByName('singleLine');
      if (singleLineAttr) view.singleLine = Boolean(singleLineAttr.value);
    }

    {
      const minWidthAttr = get(ATTR_IDS.minWidth) || getByName('minWidth');
      if (minWidthAttr) view.minWidth = resolveDimensionAttr(minWidthAttr, resources, density);
      const minHeightAttr = get(ATTR_IDS.minHeight) || getByName('minHeight');
      if (minHeightAttr) view.minHeight = resolveDimensionAttr(minHeightAttr, resources, density);
    }

    if (view instanceof ImageView) {
      const srcAttr = get(ATTR_IDS.src);
      if (srcAttr && srcAttr.value?.reference !== undefined) {
        view.drawable = resources.getDrawable(srcAttr.value.reference);
      }
      const scaleAttr = getByName('scaleType');
      if (scaleAttr) view.scaleType = String(scaleAttr.value);
    }

    if (view instanceof ProgressBar) {
      const progressAttr = getByName('progress');
      if (progressAttr) view.progress = Number(progressAttr.value) || 0;
      const styleAttr = getByName('style');
      if (styleAttr?.value !== undefined && styleAttr.value !== null) {
        let styleId = styleAttr.value;
        if (typeof styleId === 'object' && styleId.reference !== undefined) styleId = styleId.reference;
        const key = typeof styleId === 'number' ? resources.table?.getEntry?.(styleId >>> 0)?.key : null;
        const styleName = String(styleAttr.value);
        const horizontalStyle = /(?:^|\.)ProgressBar\.Horizontal$/.test(key || '')
          || /(?:^|\.)ProgressBar\.Horizontal$/.test(styleName);
        if (horizontalStyle) {
          view.setStyleHorizontal?.(true);
        }
      }
      const indeterminateAttr = getByName('indeterminate');
      if (indeterminateAttr) view.setIndeterminate?.(indeterminateAttr.value === true || indeterminateAttr.value === 'true');
    }

    const tagAttr = getByName('tag');
    if (tagAttr) view.tag = String(tagAttr.value ?? '');
    return view;
  }
}

function resolveThemeSize(themeValue, resources, density) {
  let value = themeValue;
  for (let depth = 0; depth < 6; depth += 1) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') {
      if (value.dimension !== undefined) return Math.round(convertDimension(value, density));
      if (value.reference !== undefined) {
        value = value.reference;
        continue;
      }
      return null;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.startsWith('@') && resources?.resolveName) {
        const resolved = resources.resolveName(text);
        if (resolved !== null && resolved !== undefined && resolved !== value) {
          value = resolved;
          continue;
        }
      }
      return null;
    }
    if (typeof value !== 'number') return null;
    const numeric = value >>> 0;
    if (numeric >= 0x01000000 && numeric <= 0x7fffffff) {
      const entry = resources?.table?.getEntry?.(numeric);
      const themeAttrs = resources?.vm?.themeAttributes;
      if (entry?.key && themeAttrs && themeAttrs[entry.key] !== undefined && themeAttrs[entry.key] !== value) {
        value = themeAttrs[entry.key];
        continue;
      }
      const resolved = resources?.resolve?.(numeric);
      if (resolved !== null && resolved !== undefined && resolved !== value) {
        value = resolved;
        continue;
      }
      // 系统包（android）的 attr 条目不在 APK 的 resources.arsc 里：
      // 主题里 `?android:attr/xxx` 只剩一个 0x0101xxxx 引用，绝不能当成像素。
      if (numeric >= 0x01010000 && numeric < 0x02000000) return null;
    }
    return Math.round(value > 0 && value <= 168 ? value * density : value);
  }
  return null;
}

function toLayoutSize(attr, resources, density) {
  let value = attr.value;
  const themeAttrs = resources?.vm?.themeAttributes;
  if (themeAttrs && (attr.dataType === 0x01 || attr.dataType === 0x02) && (attr.data >>> 0) > 0) {
    const entry = resources.table?.getEntry(attr.data >>> 0);
    const key = entry?.key || attr.name;
    const themeValue = key ? themeAttrs[key] : undefined;
    if (themeValue !== undefined && themeValue !== null) {
      const resolvedTheme = resolveThemeSize(themeValue, resources, density);
      if (resolvedTheme !== null) return resolvedTheme;
      // 主题值是 `?android:attr/actionBarSize` 这类系统 attr 引用，app 资源表
      // 解析不到；按 AOSP 默认动作栏高度（56dp）兜底，别把 attr id 当像素。
      if (key === 'actionBarSize') return Math.round(56 * density);
    }
  }
  if (
    typeof value === 'number' &&
    (value >>> 0) >= 0x01000000 &&
    (value >>> 0) <= 0x7fffffff &&
    resources?.resolve
  ) {
    const resolved = resources.resolve(value >>> 0);
    if (resolved !== null && resolved !== undefined) value = resolved;
  }
  if (typeof value === 'number') {
    if (attr.dataType === 0x02) return -2;
    return value;
  }
  if (value && typeof value === 'object' && value.dimension) {
    return Math.round(convertDimension(value, density));
  }
  if (attr.dataType === 0x10 || attr.dataType === 0x11) {
    return attr.data | 0;
  }
  return -2;
}

const VIEW_THEME_ATTR_KEYS = new Map([
  [0x01010030, 'colorForeground'],
  [0x01010031, 'colorBackground'],
  [0x01010036, 'textColorPrimary'],
  [0x01010037, 'textColorSecondary'],
  [0x01010038, 'textColorTertiary'],
  [0x01010039, 'textColorPrimaryInverse'],
  [0x0101003a, 'textColorSecondaryInverse'],
  [0x01010095, 'textSize'],
  [0x01010098, 'textColor'],
  [0x01010099, 'textColorHighlight'],
  [0x0101009a, 'textColorHint'],
  [0x0101009b, 'textColorLink'],
]);

function viewThemeStyleId(node, resources) {
  if (!node?.attrs || !resources?.table) return 0;
  const attr = node.attrs.find((a) => (a.resId >>> 0) === ATTR_IDS.theme || a.name === 'theme');
  if (attr) return resolveStyleReference(attr, resources);
  return 0;
}

function actionBarThemeStyleForNode(node, vm) {
  const styleAttr = (node?.attrs || []).find((a) => a.name === 'style');
  const theme = vm?.themeAttributes;
  if (!styleAttr || !theme?.$attrReferences) return 0;
  const nodeStyleId = resolveStyleReference(styleAttr, vm.resources);
  const actionBarStyleId = theme.$attrReferences.actionBarStyle;
  if (!nodeStyleId || !actionBarStyleId || (nodeStyleId >>> 0) !== (actionBarStyleId >>> 0)) return 0;
  const overlay = theme.$attrReferences.actionBarTheme;
  return typeof overlay === 'number' ? overlay >>> 0 : 0;
}

function applyViewThemeOverlay(vm, node) {
  const table = vm?.resources?.table;
  if (!vm || !table) return null;
  const styleId = viewThemeStyleId(node, vm.resources);
  if (!styleId) return null;
  const store = vm.themeAttributes || (vm.themeAttributes = {});
  const saved = { ...store };
  const savedRefs = store.$attrReferences ? { ...store.$attrReferences } : null;
  // 只记录 overlay 样式真正声明的属性：其余属性必须继续跟随全局主题。
  // 以前把整个 store 拷贝成视图私有主题，主题后续切到深色（values-night /
  // 再次 applyStyle）时，这些早先 inflate 的视图仍然停在浅色默认值。
  const overlayKeys = new Set();
  const overlayRefs = {};
  const seen = new Set();
  const apply = (id) => {
    id = id >>> 0;
    if (seen.has(id)) return;
    seen.add(id);
    const entry = table.getEntry(id);
    if (!entry) return;
    const parent = entry.bag && typeof entry.bag.parent === 'number' ? entry.bag.parent >>> 0 : 0;
    if (parent) apply(parent);
    const attributes = table.getStyleAttributes(id);
    if (!attributes || !attributes.size) return;
    for (const [attrId, rawValue] of attributes) {
      const key = table.getEntry(attrId)?.key || VIEW_THEME_ATTR_KEYS.get(attrId >>> 0);
      if (!key) continue;
      let value = rawValue;
      if (value && typeof value === 'object' && 'reference' in value) {
        store.$attrReferences ||= {};
        store.$attrReferences[key] = value.reference >>> 0;
        overlayRefs[key] = value.reference >>> 0;
        const resolved = table.resolve(value.reference);
        value = resolved === null || resolved === undefined ? value.reference : resolved;
      }
      store[key] = value;
      overlayKeys.add(key);
    }
  };
  apply(styleId);
  // 视图主题 = overlay 声明值 + 原型链上的全局主题：全局主题刷新后自动跟随。
  const attributes = Object.create(store);
  for (const key of overlayKeys) attributes[key] = store[key];
  attributes.$attrReferences = Object.assign(Object.create(store.$attrReferences || null), overlayRefs);
  return {
    attributes,
    restore: () => {
      for (const key of Object.keys(store)) {
        if (!(key in saved)) delete store[key];
      }
      Object.assign(store, saved);
      if (savedRefs) store.$attrReferences = savedRefs;
      else delete store.$attrReferences;
    },
  };
}

/** 解析 style 属性：可能是直接的 @style/id，也可能是主题里的 ?attr/xxx 引用。 */
function resolveStyleReference(attr, resources) {
  if (!attr) return 0;
  let id = 0;
  const value = attr.value;
  if (value && typeof value === 'object' && value.reference !== undefined) id = value.reference >>> 0;
  else if (typeof value === 'number') id = value >>> 0;
  else if (typeof value === 'string') {
    const resolved = resources?.resolveName?.(value);
    if (typeof resolved === 'number') id = resolved >>> 0;
    else {
      const match = /(?:0x([0-9a-fA-F]+)|(\d+))$/.exec(value);
      if (match) id = (match[1] ? parseInt(match[1], 16) : parseInt(match[2], 10)) >>> 0;
    }
  }
  if (!id && (attr.data >>> 0) > 0) id = attr.data >>> 0;
  if (!id) return 0;
  const table = resources?.table;
  for (let depth = 0; depth < 4; depth += 1) {
    const entry = table?.getEntry?.(id);
    const systemAttr = !entry && id >= 0x01000000 && id < 0x02000000;
    if (entry?.typeName !== 'attr' && !systemAttr) break;
    const key = entry?.key;
    if (!key) break;
    const store = resources?.vm?.themeAttributes;
    const ref = store?.$attrReferences?.[key];
    const themed = store?.[key];
    let nextId = 0;
    if (typeof ref === 'number') {
      const refEntry = table?.getEntry?.(ref >>> 0);
      if (refEntry?.typeName === 'style' || refEntry?.bag) nextId = ref >>> 0;
    }
    if (!nextId && typeof themed === 'number') {
      const themedEntry = table?.getEntry?.(themed >>> 0);
      if (themedEntry?.typeName === 'style' || themedEntry?.bag) nextId = themed >>> 0;
    }
    if (!nextId || nextId === id) break;
    id = nextId;
  }
  const entry = table?.getEntry?.(id);
  if (entry?.typeName === 'attr') return 0;
  return id;
}

function resolveAttrValue(attr, resources) {
  const value = attr.value;
  if (value && typeof value === 'object' && value.reference !== undefined) {
    const refId = value.reference >>> 0;
    const entry = resources?.table?.getEntry?.(refId);
    if (entry?.typeName === 'attr') {
      const themed = resources.resolveThemedAttr?.(refId) ?? resources?.vm?.themeAttributes?.[entry.key];
      if (themed !== undefined && themed !== null) return themed;
    }
    return resources.resolve(refId);
  }
  if (attr.dataType === 0x02 && (attr.data >>> 0) > 0 && resources?.table) {
    const entry = resources.table.getEntry(attr.data >>> 0);
    const key = entry?.key;
    const themeAttrs = resources?.vm?.themeAttributes;
    const themeValue = key ? themeAttrs?.[key] : undefined;
    if (themeValue !== undefined && themeValue !== null) {
      // 主题值也可以是字符串（?attr/selectableItemBackground 通常指向
      // res/drawable/*.xml），不能只接受 number/dimension，否则字符串会被
      // 丢弃并退回 attr id，随后被当成颜色画成整块半透明蓝。
      if (typeof themeValue === 'number') {
        const target = resources.table.getEntry(themeValue >>> 0);
        if (target?.typeName === 'attr' || (themeValue >>> 0) >= 0x01010000 && (themeValue >>> 0) < 0x02000000) {
          const nested = target?.key
            ? resources.vm?.themeAttributes?.[target.key]
            : resources.resolveThemedAttr?.(themeValue >>> 0);
          if (nested !== undefined && nested !== null) return nested;
        }
        return themeValue;
      }
      if (typeof themeValue === 'object' && themeValue.dimension !== undefined) return themeValue;
      return themeValue;
    }
    if (key === 'actionBarSize') return { dimension: { value: 56, unit: 'dp', raw: 1 } };
  }
  return value;
}

const BITMAP_BACKGROUND_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

/**
 * 解析 android:background。
 *
 * 它既可能是颜色，也可能是 drawable（位图 / 9-patch / shape / vector）。
 * 之前只认以 .xml 结尾的 drawable，指向 .png/.9.png 的位图会落到「按颜色解析」分支，
 * parseColorString 返回 null，背景被静默丢掉——360 跑分王的对话框正是这样把
 * 白字画在了白底上，整块对话框看起来是空的。
 */
function resolveBackgroundDrawable(attr, resources, resolve) {
  if (!attr) return null;
  const reference = attr?.value?.reference ?? (typeof attr?.value === 'number' ? attr.value : null);
  const resolved = resolve(attr);
  if (typeof resolved === 'number') {
    const entry = resources?.table?.getEntry?.(resolved >>> 0);
    if (entry?.typeName === 'drawable') {
      const drawable = resources.getDrawable(resolved);
      if (drawable) return drawable;
    }
    return { type: 'color', color: resolved >>> 0 };
  }
  if (typeof resolved === 'string') {
    if (resolved.endsWith('.xml') || BITMAP_BACKGROUND_RE.test(resolved)) {
      const drawable = reference != null ? resources.getDrawable(reference) : null;
      if (drawable) return drawable;
      return null;
    }
    const color = parseColorString(resolved);
    if (color !== null) return { type: 'color', color };
  }
  return null;
}

function resolveDimensionAttr(attr, resources, density) {
  if (!attr) return 0;
  return convertDimension(resolveAttrValue(attr, resources), density);
}

function resolvedString(attr, resources) {
  const value = resolveAttrValue(attr, resources);
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return String(attr.rawValue ?? '');
  return String(value);
}

export function createViewFromTag(context, tag) {
  const fullName = tag.includes('.') ? tag : `android.widget.${tag}`;
  if (fullName === 'android.widget.ViewStub' || fullName === 'android.view.ViewStub') {
    return new ViewStub(context);
  }
  const ctor = resolveHostViewClass(fullName) || resolveHostViewClass(tag) || VIEW_CLASSES[tag];
  return ctor ? new ctor(context) : new View(context);
}
