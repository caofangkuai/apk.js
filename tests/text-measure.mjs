/**
 * 文本测量缓存回归。
 *
 * Canvas 的 measureText 在 Node 侧走 Pango 文本整形，单次几十微秒，而布局每帧都会
 * 重复量同一批文案。曾经 measureTextWidth 只在「估算宽度」这条兜底分支里写缓存，
 * 真正从 Canvas 量到的宽度直接 return，于是每次布局都重新整形一遍——跑分王 3D 页
 * 十几秒里有 19 万次 measureText（约占整页时间六成）。
 *
 * 这里用假的测量上下文计数，钉住三件事：
 *   1. 命中 Canvas 的测量结果必须回填缓存；
 *   2. 字号不同不能共用缓存（避免量错宽度）；
 *   3. wrapText 的逐词/逐字测量重复调用时全部命中缓存。
 */
import assert from 'node:assert/strict';

let measures = 0;
const fakeContext = {
  font: '',
  measureText(text) {
    measures += 1;
    return { width: String(text).length * 8 };
  },
};
globalThis.__APKJS_MEASURE_CANVAS = { getContext: () => fakeContext };

const { measureTextWidth, wrapText } = await import('../src/framework/graphics.js');

assert.equal(measureTextWidth('待评测', 14), 24, '假上下文下宽度应为 3 字 × 8');
assert.equal(measures, 1, '首次测量应落到 Canvas');
assert.equal(measureTextWidth('待评测', 14), 24);
assert.equal(measures, 1, '同一文案第二次测量必须命中缓存，不能再调 Canvas');

measureTextWidth('待评测', 20);
assert.equal(measures, 2, '字号不同必须重新测量');

const sameText = 'CPU浮点运算得分：';
measureTextWidth(sameText, 14);
const beforeRepeat = measures;
measureTextWidth(sameText, 14);
assert.equal(measures, beforeRepeat, '重复测量同一文案不应再调用 Canvas');

const text = '一键评测，全面了解手机性能！';
wrapText(text, 14, 40);
const afterFirstWrap = measures;
assert.ok(afterFirstWrap > beforeRepeat, 'wrapText 需要逐词/逐字测量');
wrapText(text, 14, 40);
assert.equal(measures, afterFirstWrap, 'wrapText 重复调用必须全部命中缓存');

console.log('text-measure: ok');
