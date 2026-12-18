/**
 * 测量链路回归：MATCH_PARENT 子项经父容器 getChildMeasureSpec 得到 EXACTLY 后撑满。
 *
 * AOSP 语义：View.onMeasure 不看自身 layoutParams，MATCH_PARENT 的撑满由父容器
 * getChildMeasureSpec 把 AT_MOST/EXACTLY 规格转成 EXACTLY 实现；直接对 TextView
 * 用 AT_MOST 测量时按 resolveSize 取 min(desiredWidth, size)。
 * 空输入的 EditText desiredWidth 约等于 0，若父容器不按 AOSP 转规格就会量出 0 宽。
 * 另外 ViewGroup 缺 generateDefaultLayoutParams 时 layoutParams 会是空，
 * 测量同样会塌成 0。
 */
import assert from 'node:assert/strict';
import { EditText, TextView } from '../src/framework/widgets.js';
import { FrameLayout } from '../src/framework/layouts.js';
import { View, ViewGroup, MeasureSpec } from '../src/framework/view.js';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';

const AT_MOST = (size) => MeasureSpec.makeMeasureSpec(size, MeasureSpec.AT_MOST);
const EXACTLY = (size) => MeasureSpec.makeMeasureSpec(size, MeasureSpec.EXACTLY);

/* MATCH_PARENT 子项：父容器传 EXACTLY 后撑满可用宽度（AOSP getChildMeasureSpec） */
const parentLayout = new FrameLayout(null);
const matchParent = new EditText(null);
matchParent.layoutParams = { width: -1, height: -2 };
parentLayout.children = [matchParent];
matchParent.parent = parentLayout;
parentLayout.measure(EXACTLY(624), AT_MOST(400));
parentLayout.layout(0, 0, 624, parentLayout.measuredHeight);
assert.equal(matchParent.measuredWidth, 624, 'MATCH_PARENT 的 EditText 经父容器后应撑满可用宽度');

/* 直接 AT_MOST 测量按 AOSP resolveSize 语义：不因 MATCH_PARENT 而无脑撑满 */
const direct = new TextView(null);
direct.layoutParams = { width: -1, height: -2 };
direct.text = '';
direct.measure(AT_MOST(624), AT_MOST(100));
assert.ok(direct.measuredWidth <= 624, 'AT_MOST 下不得超过可用宽度');

/* WRAP_CONTENT 仍按内容宽度，不无脑撑满 */
const wrap = new TextView(null);
wrap.layoutParams = { width: -2, height: -2 };
wrap.text = '短';
wrap.measure(AT_MOST(624), AT_MOST(100));
assert.ok(wrap.measuredWidth < 624, `WRAP_CONTENT 不应撑满（实际 ${wrap.measuredWidth}）`);
assert.ok(wrap.measuredWidth > 0, 'WRAP_CONTENT 仍应有内容宽度');

/* EXACTLY 下两者都取给定尺寸 */
for (const width of [-1, -2]) {
  const view = new TextView(null);
  view.layoutParams = { width, height: -2 };
  view.text = '';
  view.measure(EXACTLY(300), AT_MOST(100));
  assert.equal(view.measuredWidth, 300, `EXACTLY 下 width=${width} 应取 300`);
}

/* 没有 layoutParams 时按 WRAP_CONTENT 处理，不撑满 */
const noParams = new TextView(null);
noParams.text = '短';
noParams.measure(AT_MOST(624), AT_MOST(100));
assert.ok(noParams.measuredWidth < 624, '缺少 layoutParams 时不应撑满');

/* ViewGroup.generateDefaultLayoutParams 必须存在且给出 WRAP_CONTENT */
const vmg = new JavaVM({});
registerFrameworkNativeClasses(vmg);
const group = vmg.registry.resolve('Landroid/view/ViewGroup;');
assert.ok(
  group.nativeDef.findInstanceMethod('generateDefaultLayoutParams', '()Landroid/view/ViewGroup$LayoutParams;'),
  'ViewGroup 必须实现 generateDefaultLayoutParams',
);

const container = new ViewGroup(null);
const generated = container.generateDefaultLayoutParams?.();
if (generated) {
  assert.equal(generated.width, -2, '默认 LayoutParams 宽度应为 WRAP_CONTENT');
  assert.equal(generated.height, -2, '默认 LayoutParams 高度应为 WRAP_CONTENT');
}

/* 容器持有子项时，缺少 layoutParams 也能完成测量 */
const parent = new ViewGroup(null);
const child = new View(null);
child.parent = parent;
parent.children = [child];
child.top = 0;
child.bottom = 10;
assert.doesNotThrow(() => parent.measure(AT_MOST(300), AT_MOST(300)), '缺少 layoutParams 不应抛错');

/* measureChild（不带 margins）必须按 AOSP 用父规格测量子项 */
{
  const host = new ViewGroup(null);
  const target = new View(null);
  target.layoutParams = { width: -1, height: -1 };
  target.parent = host;
  host.children = [target];
  host.measureChild(target, EXACTLY(624), EXACTLY(400));
  assert.equal(target.measuredWidth, 624, 'measureChild 应把 MATCH_PARENT 子项量成父尺寸');
  assert.equal(target.measuredHeight, 400);
  const groupDef = vmg.registry.resolve('Landroid/view/ViewGroup;');
  assert.ok(
    groupDef.nativeDef.findInstanceMethod('measureChild', '(Landroid/view/View;II)V'),
    'ViewGroup 必须绑定 measureChild（ViewPager2 靠它量内部 RecyclerView）',
  );
}

console.log('measure constraints OK', {
  matchParent: matchParent.measuredWidth,
  wrap: wrap.measuredWidth,
  exactly: 300,
});
