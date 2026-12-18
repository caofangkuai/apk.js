import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { AnalogClock, TimePicker, CalendarView, ImageView } from '../src/framework/widgets.js';
import { Canvas } from '../src/framework/graphics.js';

const require = createRequire(import.meta.url);
const { createCanvas } = require('canvas');

const cases = [
  ['AnalogClock', new AnalogClock(null)],
  ['TimePicker', Object.assign(new TimePicker(null), { hour: 10, minute: 30 })],
  ['CalendarView', Object.assign(new CalendarView(null), { date: Date.now() })],
];
for (const [name, view] of cases) {
  const canvas = createCanvas(200, 200);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 200, 200);
  view.layout(0, 0, 200, 200);
  view.onDraw({ context: ctx });
  const data = ctx.getImageData(0, 0, 200, 200).data;
  let painted = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] < 240 || data[i + 1] < 240 || data[i + 2] < 240) painted++;
  }
  assert.ok(painted > 100, `${name} 应绘制内容`);
  console.log(`${name} painted pixels:`, painted);
}
console.log('widgets OK');

/*
 * ImageView 的 Java Drawable（type/xml 直接挂在 peer 上）必须有固有尺寸并能着色。
 *
 * Material 的底栏图标走 setImageDrawable(DrawableCompat.wrap(...))，宿主收到的是
 * Java 对象而不是资源 drawable 结构：drawableIntrinsicSize 拿不到尺寸就会直接
 * 跳过绘制（Markor 底栏图标曾全是空白），imageTintList（itemIconTint）也要真的
 * 参与绘制，否则深色底上图标不可见。
 */
{
  const vector = {
    type: 'element',
    name: 'vector',
    attrs: [
      { name: 'width', value: { dimension: { value: 24, unit: 'dp' } } },
      { name: 'height', value: { dimension: { value: 24, unit: 'dp' } } },
      { name: 'viewportWidth', value: 24 },
      { name: 'viewportHeight', value: 24 },
    ],
    children: [
      {
        type: 'element',
        name: 'path',
        attrs: [
          { name: 'fillColor', value: '#ff000000' },
          { name: 'pathData', value: 'M0,0 L24,0 L24,24 L0,24 Z' },
        ],
      },
    ],
  };
  const view = new ImageView(null);
  view.drawable = { $peer: { type: 'xml', xml: vector } };
  assert.deepEqual(view.drawableIntrinsicSize(), { width: 24, height: 24 },
    'Java Drawable peer 要能拿到矢量固有尺寸');

  const canvas = createCanvas(48, 48);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 48, 48);
  view.layout(0, 0, 48, 48);
  view.imageTintList = { states: [[]], colors: [0xffff0000], color: 0xffff0000 };
  view.onDraw(new Canvas(ctx, 48, 48));
  const pixel = ctx.getImageData(24, 24, 1, 1).data;
  assert.ok(pixel[0] > 200 && pixel[1] < 60 && pixel[2] < 60,
    `矢量图标应按 imageTintList 着色，实际 rgba(${pixel[0]},${pixel[1]},${pixel[2]})`);
  console.log('ImageView tinted pixel:', [...pixel].slice(0, 3).join(','));
}
