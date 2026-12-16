/**
 * FrameLayout 子项重力与背景内边距回归。
 *
 * 1) right|center_vertical(0x15) 的低位与 CENTER_HORIZONTAL(0x01) 重叠，
 *    只看单个位会把右侧按钮误判成居中 → 360 跑分王标题与「设置」重叠。
 * 2) 9-patch 背景自带 npTc padding，AOSP 会把它应用到没有显式 padding 的方向，
 *    之前完全忽略 → 卡片内容压到边框上。
 */
import assert from 'node:assert/strict';
import { FrameLayout } from '../src/framework/layouts.js';
import { View, applyBackgroundPadding } from '../src/framework/view.js';

/* 右侧重力：right + center_vertical，带右边距 */
{
  const parent = new FrameLayout(null);
  const child = new View(null);
  child.layoutParams = { width: 176, height: 96, gravity: 0x15, rightMargin: 20 };
  child.parent = parent;
  parent.children = [child];
  child.setMeasuredDimension(176, 96);
  parent.layout(0, 0, 720, 94);
  assert.equal(child.left, 720 - 176 - 20, 'right 重力应贴右边缘并扣除右边距');
  assert.equal(child.top, Math.floor((94 - 96) / 2), 'center_vertical 应垂直居中');
}

/* 居中重力仍然居中 */
{
  const parent = new FrameLayout(null);
  const child = new View(null);
  child.layoutParams = { width: 200, height: 40, gravity: 0x11 };
  child.parent = parent;
  parent.children = [child];
  child.setMeasuredDimension(200, 40);
  parent.layout(0, 0, 720, 94);
  assert.equal(child.left, Math.floor((720 - 200) / 2));
}

/* 9-patch 背景 padding 补齐未显式设置的方向 */
{
  const view = new View(null);
  view.paddingTop = 10; // XML 显式 paddingTop 优先
  const ninePatch = { padding: [5, 5, 0, 10] };
  view.setBackground({ type: 'bitmap', path: 'res/drawable/card.9.png', bitmap: { ninePatch } });
  assert.equal(view.paddingLeft, 5, '背景左内边距应生效');
  assert.equal(view.paddingTop, 10, '显式 paddingTop 不应被背景覆盖');
  assert.equal(view.paddingBottom, 10, '背景底内边距应生效');

  const plain = new View(null);
  applyBackgroundPadding(plain, { type: 'bitmap', bitmap: { ninePatch: { padding: [4, 4, 4, 4] } } });
  assert.deepEqual(
    [plain.paddingLeft, plain.paddingTop, plain.paddingRight, plain.paddingBottom],
    [4, 4, 4, 4],
    '无显式 padding 时四边都取背景 padding',
  );

  const noNinePatch = new View(null);
  applyBackgroundPadding(noNinePatch, { type: 'color', color: 0xffffffff });
  assert.deepEqual(
    [noNinePatch.paddingLeft, noNinePatch.paddingTop, noNinePatch.paddingRight, noNinePatch.paddingBottom],
    [0, 0, 0, 0],
    '普通颜色背景不应产生内边距',
  );
}

console.log('layout gravity OK', { rightAligned: true, center: true, ninePatchPadding: true });
