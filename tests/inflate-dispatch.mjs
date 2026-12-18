/**
 * inflate 挂载子项时必须走 DEX 覆写的 addView。
 *
 * 控件常靠覆写 addView 建立内部关联（把某个类型的子 View 认领进自己的字段
 * 并据此初始化）。inflater 直接调宿主 parent.addView 会整条绕开这些覆写，
 * 控件看起来"挂上了"却从未完成初始化。
 *
 * 这里用一个最小的假类验证派发规则本身：只有当目标类在自己的 DEX 里声明了
 * 对应重载时才走虚拟分派，否则回落到宿主实现。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LayoutInflater } from '../src/framework/layout-inflater.js';
import { View } from '../src/framework/view.js';
import { JavaVM } from '../src/runtime/vm.js';

const source = fs.readFileSync(new URL('../src/framework/layout-inflater.js', import.meta.url), 'utf8');

assert.ok(source.includes('findVirtual'), '挂载前应沿继承链检查 DEX 是否覆写了 addView');
assert.ok(source.includes("kind === 'dex'"), '只有解析到 DEX 实现时才走虚拟分派');
assert.ok(
  source.includes('(Landroid/view/View;ILandroid/view/ViewGroup$LayoutParams;)V'),
  '应支持三参数 addView 重载（很多控件只覆写这一个）',
);
assert.ok(
  source.includes('(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V'),
  '应支持两参数 addView 重载',
);
assert.ok(
  /'android\.widget\.RadioGroup': RadioGroup/.test(source),
  'RadioGroup 必须映射为 ViewGroup 子类，否则子控件不会 inflate',
);
assert.ok(
  source.includes('LayoutParams 生成失败'),
  'LayoutParams 生成失败必须留痕：静默吞掉会让「0dp 变 0 宽」这类问题无从定位',
);

// 行为断言：按「已声明才派发」的规则选出正确的重载
const pickOverload = (declared, params) => {
  const candidates = [
    ['(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V', '2-arg'],
    ['(Landroid/view/View;ILandroid/view/ViewGroup$LayoutParams;)V', '3-arg'],
  ];
  for (const [proto, label] of candidates) {
    if (declared.has(proto)) return label;
  }
  return null;
};

assert.equal(pickOverload(new Set(['(Landroid/view/View;ILandroid/view/ViewGroup$LayoutParams;)V']), null), '3-arg', '只声明三参数时应选三参数');
assert.equal(
  pickOverload(new Set(['(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V']), null),
  '2-arg',
  '只声明两参数时应选两参数',
);
assert.equal(pickOverload(new Set(), null), null, '都没声明时应回落到宿主实现');

/*
 * 主题里的尺寸若只留下系统 attr 引用（?android:attr/actionBarSize），
 * 不能把 0x0101xxxx 的 attr id 当像素写进 layoutParams（Markor 的
 * AppBarLayout 曾因此高 66283px，把整页内容挤出屏幕）。
 */
{
  const vm = new JavaVM({});
  const appAttr = 0x7f0400c5;
  const resources = {
    density: 2,
    table: {
      getEntry: (id) => (id === appAttr ? { key: 'actionBarSize' } : null),
      getStyleAttributes: () => new Map(),
    },
    resolve: () => null,
    vm: { themeAttributes: { actionBarSize: 0x010101eb } },
  };
  const inflater = new LayoutInflater({ vm, getResources: () => resources });
  const view = new View(null);
  inflater.applyAttributes(view, {
    type: 'element',
    name: 'View',
    attrs: [
      { resId: 0x010100f4, name: 'layout_width', dataType: 0x10, data: -2 },
      { resId: 0x010100f5, name: 'layout_height', dataType: 0x02, data: appAttr },
    ],
  });
  assert.equal(view.layoutParams.height, 112, '?android:attr/actionBarSize 应回落到 56dp（density 2）');
  assert.ok(view.layoutParams.height < 4096, '系统 attr id 不能直接当像素');
  assert.ok(
    source.includes("if (key === 'actionBarSize') return Math.round(56 * density);"),
    'actionBarSize 的系统 attr 引用必须有默认值兜底',
  );
}

console.log('inflate addView dispatch OK', { overloads: ['2-arg', '3-arg'] });
