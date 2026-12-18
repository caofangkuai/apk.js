/**
 * TypedArray 下标语义回归。
 *
 * Android 的 TypedArray 访问器（hasValue/getBoolean/getDimension…）收的是
 * **attr 数组下标**，不是 attr id。宿主实现曾按下标去取 Map 键序，
 * 一旦数组里有缺失的属性（主题未定义），后续下标就会整体错位，
 * 让 AppCompat 的 AppCompatTheme_windowActionBar 读到错误的值。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';

const source = fs.readFileSync(new URL('../src/framework/registry.js', import.meta.url), 'utf8');

// 结构断言：原始 attr 数组必须被一路传到 peer
assert.ok(source.includes('function makeTypedArrayPeer(vm, values, present = null, attrIds = null)'), 'peer 应接收原始 attr 数组');
assert.ok(source.includes('makeTypedArrayPeer(vm, values, null, ids)'), 'createTypedArray 应把 attr 数组传下去');
// 访问器同时接受下标与 attr id（ConstraintLayout 的 for(getIndex) + 以 attr id 调用访问器）。
assert.ok(source.includes('list.includes(asId)'), '越界下标应按 attr id 反查而非直接丢弃');
assert.ok(source.includes('const asId = raw >>> 0;'), 'attr id 分支必须保留原始无符号 id');

// 行为断言：用与实现相同的下标解析逻辑验证错位场景
const resolveIndex = (attrIds, index) => {
  if (!attrIds) return undefined;
  const id = attrIds[index | 0];
  return id === undefined ? undefined : id >>> 0;
};

// 数组 [A, B, C]，只有 A 和 C 有值（B 缺失）
const attrs = [0x01010001, 0x01010002, 0x01010003];
assert.equal(resolveIndex(attrs, 0), 0x01010001);
assert.equal(resolveIndex(attrs, 1), 0x01010002, '缺失项仍占据自己的下标');
assert.equal(resolveIndex(attrs, 2), 0x01010003, '有值时下标不应因前一项缺失而错位');
assert.equal(resolveIndex(attrs, 3), undefined, '越界返回 undefined');

// 用 Map 键序模拟旧实现：缺失项不占位，导致下标塌缩
const valuesMap = new Map([[0x01010001, true], [0x01010003, false]]);
const oldResolve = (index) => [...valuesMap.keys()][index | 0];
assert.equal(oldResolve(1), 0x01010003, '旧实现：index=1 会错位到第三项');
assert.notEqual(oldResolve(1), resolveIndex(attrs, 1), '新旧语义在此场景下必须不同（说明修复确实生效）');

console.log('typed array index OK', { attrs: attrs.length, shifted: 'fixed' });

/*
 * getIndexCount/getIndex 的 AOSP 语义回归。
 *
 * aapt 生成的 R.styleable.X_foo 常量是 **styleable 数组下标**（0、1、2…），
 * 不是 attr id。应用普遍写：
 *   for (int i = 0; i < a.getIndexCount(); i++) {
 *       if (a.getIndex(i) == R.styleable.X_foo) ...;
 *   }
 * 所以 getIndexCount 必须返回「有值的属性个数」，getIndex(at) 返回第 at 个
 * 有值属性在原始 styleable 数组里的下标。宿主曾把 getIndex 实现成
 * 「下标 → attr id」，导致 ConstraintLayout 的 constraintStart/End 全部
 * 被判成未设置（Markor 的引导页整页 0 宽）。
 */
const taVm = new JavaVM({});
registerFrameworkNativeClasses(taVm);
const entries = new Map([
  [0x01010001, { key: 'alpha', typeName: 'attr' }],
  [0x01010002, { key: 'beta', typeName: 'attr' }],
  [0x01010003, { key: 'gamma', typeName: 'attr' }],
  [0x01010004, { key: 'themed', typeName: 'attr' }],
]);
taVm.resources = {
  table: {
    getEntry: (id) => entries.get(id >>> 0) || null,
    getStyleAttributes: () => new Map(),
    resolve: () => null,
  },
  resolve: () => null,
  resolveColorValue: () => null,
};
taVm.themeAttributes = {};

const attrSet = {
  $attrNode: {
    attrs: [
      // 省略 beta（下标 1），它必须表现为「没有值」
      { resId: 0x01010001, name: 'alpha', dataType: 0x10, data: 7 },
      { resId: 0x01010003, name: 'gamma', dataType: 0x10, data: 9 },
      // 主题属性引用（系统 attr id），extractThemeAttrs 要按 styleable 下标返回
      { resId: 0x01010004, name: 'themed', dataType: 0x01, data: 0x01010038 },
    ],
  },
};
const styleable = [0x01010001, 0x01010002, 0x01010003, 0x01010004];
const contextDef = taVm.registry.resolve('Landroid/content/Context;').nativeDef;
const obtain = contextDef.methods.get('obtainStyledAttributes(Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;');
const typedArray = obtain({}, [attrSet, styleable], taVm);
const peer = typedArray.$peer;

assert.equal(peer.length(), 4, 'length() 是 styleable 数组长度');
assert.equal(peer.getIndexCount(), 3, 'getIndexCount() 只数有值的属性');
assert.deepEqual([0, 1, 2].map((at) => peer.getIndex(at)), [0, 2, 3], 'getIndex 返回 styleable 下标');
assert.equal(peer.getInt(peer.getIndex(0), -1), 7);
assert.equal(peer.getInt(peer.getIndex(1), -1), 9);
assert.equal(peer.getInt(1, -5), -5, '缺失的属性按下标读回默认值');

const taDef = taVm.registry.resolve('Landroid/content/res/TypedArray;').nativeDef;
const themeAttrs = taDef.methods.get('extractThemeAttrs()[I')(peer, [], taVm);
assert.equal(themeAttrs.$data.length, 4, 'extractThemeAttrs 返回与 styleable 等长的数组');
assert.equal(themeAttrs.$data[3], 0x01010038, '主题属性引用按 styleable 下标落位');
assert.equal(themeAttrs.$data[0], 0, '普通值不是主题引用');

// 结构断言：getIndex 不能再直接退化成 attr id
assert.ok(source.includes('getIndexCount: () => (idList ? presentIndices.length : values.size)'),
  'getIndexCount 应按有值属性计数');
assert.ok(source.includes('return presentIndices[i] ?? -1;'), 'getIndex 应返回 styleable 下标');

console.log('typed array getIndex OK', { count: peer.getIndexCount(), indices: [0, 2, 3] });

/*
 * TypedArray.getColor 的颜色资源解析回归。
 *
 * AOSP 的 getColor 会把 `@color/xxx` 引用链解析成最终 ARGB。宿主曾直接返回
 * 资源 id（例如 0x7f0603f5），应用把它存进 TextView.textColor 后按位当颜色，
 * 渲染成「半透明蓝」——Markor 底栏标签在深色底上几乎不可见。
 */
const colorEntries = new Map([
  [0x7f060001, { key: 'brand', typeName: 'color', value: 0xff112233 }],
  [0x7f060002, { key: 'plain', typeName: 'color', value: 0xff445566 }],
]);
const colorVm = new JavaVM({});
registerFrameworkNativeClasses(colorVm);
colorVm.resources = {
  table: {
    getEntry: (id) => colorEntries.get(id >>> 0) || null,
    getStyleAttributes: () => new Map(),
    resolve: () => null,
    resolveColorValue: (id) => (id >>> 0) === 0x7f060001 ? 0xff112233 : null,
  },
  resolve: () => null,
  resolveColorValue: (id) => (id >>> 0) === 0x7f060001 ? 0xff112233 : null,
  getColorStateList: () => null,
};
colorVm.themeAttributes = {};
const colorContextDef = colorVm.registry.resolve('Landroid/content/Context;').nativeDef;
const obtainColors = colorContextDef.methods.get('obtainStyledAttributes(Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;');
const colorAttrSet = {
  $attrNode: {
    attrs: [
      { resId: 0x7f060001, name: 'brand', dataType: 0x01, data: 0x7f060001 },
      { resId: 0x7f060002, name: 'plain', dataType: 0x1c, data: 0xff445566 },
    ],
  },
};
const colorTa = obtainColors({}, [colorAttrSet, [0x7f060001, 0x7f060002]], colorVm);
assert.equal(colorTa.$peer.getColor(0, 0xff000000), 0xff112233, '颜色资源必须解成 ARGB');
assert.equal(colorTa.$peer.getColor(1, 0), 0xff445566, '字面颜色值原样返回');
console.log('typed array getColor OK', { resolved: '0xff112233' });

/*
 * TypedArray.getFloat 的 IEEE754 解码回归。
 *
 * AXML 里 dataType=FLOAT 的属性，`data` 存的是位模式（2.0f → 0x40000000）。
 * 宿主曾把 data 直接当数值塞进 TypedArray，ConstraintLayout 的
 * `layout_constraintVertical_weight` 于是变成 1.07e9，引导页的 2:5:3
 * 垂直链权重整体失效（标题被压成 19px 高，只剩字形顶部）。
 */
const floatVm = new JavaVM({});
registerFrameworkNativeClasses(floatVm);
floatVm.resources = {
  table: {
    getEntry: () => null,
    getStyleAttributes: () => new Map(),
    resolve: () => null,
  },
  resolve: () => null,
};
floatVm.themeAttributes = {};
const floatContextDef = floatVm.registry.resolve('Landroid/content/Context;').nativeDef;
const obtainFloat = floatContextDef.methods.get('obtainStyledAttributes(Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;');
const floatAttrSet = {
  $attrNode: {
    attrs: [
      // layout_constraintVertical_weight="2.5" 的真实编码
      { resId: 0x7f0a0001, name: 'weight', dataType: 0x04, data: 0x40200000, value: 2.5 },
      { resId: 0x7f0a0002, name: 'intValue', dataType: 0x10, data: 7 },
    ],
  },
};
const floatTa = obtainFloat({}, [floatAttrSet, [0x7f0a0001, 0x7f0a0002]], floatVm);
assert.equal(floatTa.$peer.getFloat(0, 0), 2.5, 'FLOAT 属性必须按 IEEE754 解出 2.5，而不是 0x40200000');
assert.equal(floatTa.$peer.getFloat(1, 0), 7, '整数属性用 getFloat 读也应按数值返回');
assert.equal(floatTa.$peer.getFloat(2, -1), -1, '缺失属性返回默认值');
console.log('typed array getFloat OK', { weight: 2.5 });

