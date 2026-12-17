/**
 * 软件 GLES 光栅器回归：原生 GL 符号 → 三角/四边形填充、深度、纹理、
 * 光照、glDrawTexiOES、glReadPixels、present 到 node-canvas，以及
 * GLSurfaceView 在 Node 下把软件帧缓冲合成到视图画布。
 *
 * 断言全部落在真实像素与状态上：参数按 ARM32 软浮点 ABI 写入寄存器/栈，
 * 顶点数组放在原生内存里。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NativeRuntime } from '../src/native/runtime.js';
import { ArmCpu } from '../src/native/arm.js';
import { f32Bits } from '../src/native/libc.js';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';

const require = createRequire(import.meta.url);
const { createCanvas } = require('canvas');

const GL_COLOR_BUFFER_BIT = 0x4000;
const GL_DEPTH_BUFFER_BIT = 0x0100;
const GL_TRIANGLES = 0x0004;
const GL_TRIANGLE_STRIP = 0x0005;
const GL_PROJECTION = 0x1701;
const GL_MODELVIEW = 0x1700;
const GL_VERTEX_ARRAY = 0x8074;
const GL_NORMAL_ARRAY = 0x8075;
const GL_TEXTURE_COORD_ARRAY = 0x8078;
const GL_TEXTURE_2D = 0x0de1;
const GL_DEPTH_TEST = 0x0b71;
const GL_LIGHTING = 0x0b50;
const GL_FLOAT = 0x1406;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_RGBA = 0x1908;
const GL_LIGHT0 = 0x4000;
const GL_DIFFUSE = 0x1201;
const GL_AMBIENT = 0x1200;
const GL_POSITION = 0x1203;
const GL_SCISSOR_TEST = 0x0c11;
const GL_FOG = 0x0b60;
const GL_FOG_MODE = 0x0b65;
const GL_FOG_DENSITY = 0x0b62;
const GL_FOG_START = 0x0b63;
const GL_FOG_END = 0x0b64;
const GL_FOG_COLOR = 0x0b66;
const GL_FOG_EXP = 0x0800;
const GL_FOG_EXP2 = 0x0801;
const GL_LINEAR = 0x2601;

const f = f32Bits;

/** 建立 ARM32 软浮点调用环境：前 4 个参数进 r0..r3，其余放在栈上。 */
function createRig(width = 64, height = 64) {
  const rt = new NativeRuntime({ screen: { width, height } });
  const cpu = new ArmCpu(rt.memory, rt);
  const stack = rt.memory.alloc(0x1000, 8);
  cpu.r[13] = stack;
  const gles = rt.ensureGles(width, height);
  const gl = (name, ...words) => {
    for (let i = 0; i < words.length; i++) {
      if (i < 4) cpu.r[i] = words[i] >>> 0;
      else rt.memory.writeU32(stack + (i - 4) * 4, words[i] >>> 0);
    }
    rt.invokeStub(rt.resolveSymbol(name), cpu);
    return cpu.r[0];
  };
  const pixel = (x, y) => {
    const offset = (y * width + x) * 4;
    return Array.from(gles.colorBuffer.subarray(offset, offset + 4));
  };
  const expectPixel = (x, y, expected, tolerance = 2) => {
    const actual = pixel(x, y);
    expected.forEach((value, index) => {
      assert.ok(Math.abs(actual[index] - value) <= tolerance, `像素 (${x},${y}) 通道 ${index}: ${actual[index]} ≈ ${value}`);
    });
  };
  return { rt, cpu, gles, gl, pixel, expectPixel, width, height, stack };
}

function allocFloats(rt, values) {
  const address = rt.memory.alloc(values.length * 4, 4);
  values.forEach((value, index) => rt.memory.writeF32(address + index * 4, value));
  return address;
}

function setup2D(rig) {
  const { gl, width, height } = rig;
  gl('glViewport', 0, 0, width, height);
  gl('glDisable', GL_SCISSOR_TEST);
  gl('glMatrixMode', GL_PROJECTION);
  gl('glLoadIdentity');
  gl('glOrthof', f(0), f(width), f(0), f(height), f(-1), f(1));
  gl('glMatrixMode', GL_MODELVIEW);
  gl('glLoadIdentity');
}

/* 1. 清屏、视口与裁剪框 */
{
  const rig = createRig();
  const { gl, gles, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0.2), f(0.4), f(0.6), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  expectPixel(0, 0, [51, 102, 153, 255]);
  assert.equal(gles.viewport.join(','), '0,0,64,64');
  assert.ok(Math.abs(gles.colorBuffer[0] / 255 - 0.2) < 0.01);

  // scissor 限制清屏范围：框外保留原色
  gl('glEnable', GL_SCISSOR_TEST);
  gl('glScissor', 0, 0, 32, 32);
  gl('glClearColor', f(1), f(1), f(1), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  expectPixel(10, 10, [255, 255, 255, 255]);
  expectPixel(40, 40, [51, 102, 153, 255]);
  gl('glDisable', GL_SCISSOR_TEST);

  // 清屏按视口像素计费，软件光栅化不改变计费口径
  gl('glViewport', 0, 0, 64, 64);
  const before = rig.rt.virtualTimeNs;
  gl('glClear', GL_COLOR_BUFFER_BIT);
  assert.ok(Math.abs((rig.rt.virtualTimeNs - before) - 64 * 64 * 0.4) < 1e-6, 'glClear 仍按视口像素计费');
}

/* 2. 正交投影 + 顶点数组画三角形 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  setup2D(rig);
  const vertices = allocFloats(rt, [8, 8, 56, 8, 32, 56]);
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  gl('glVertexPointer', 2, GL_FLOAT, 0, vertices);
  gl('glColor4f', f(1), f(0), f(0), f(1));
  gl('glDrawArrays', GL_TRIANGLES, 0, 3);
  expectPixel(32, 20, [255, 0, 0, 255]);
  expectPixel(2, 62, [0, 0, 0, 255]);
  assert.equal(rig.gles.stats.triangles, 1);
  assert.ok(rig.gles.stats.pixels > 300);

  // 顶点是否被光栅化而不是仅计费
  const elapsed = rt.virtualTimeNs;
  assert.ok(elapsed > 0);
}

/* 3. 深度测试：近处覆盖远处，顺序无关 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
  gl('glMatrixMode', GL_PROJECTION);
  gl('glLoadIdentity');
  gl('glOrthof', f(-1), f(1), f(-1), f(1), f(-1), f(1));
  gl('glMatrixMode', GL_MODELVIEW);
  gl('glLoadIdentity');
  gl('glEnable', GL_DEPTH_TEST);
  gl('glDepthFunc', 0x0203); // GL_LEQUAL
  gl('glEnableClientState', GL_VERTEX_ARRAY);

  const far = allocFloats(rt, [-1, -1, -0.8, 1, -1, -0.8, -1, 1, -0.8, 1, 1, -0.8]);
  const near = allocFloats(rt, [-1, -1, 0.2, 1, -1, 0.2, -1, 1, 0.2, 1, 1, 0.2]);
  gl('glVertexPointer', 3, GL_FLOAT, 0, far);
  gl('glColor4f', f(1), f(0), f(0), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  expectPixel(32, 32, [255, 0, 0, 255]);
  gl('glVertexPointer', 3, GL_FLOAT, 0, near);
  gl('glColor4f', f(0), f(0), f(1), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  expectPixel(32, 32, [0, 0, 255, 255], 1);

  // 反向顺序也由深度决定：先近后远，远处被深度测试丢弃
  gl('glClear', GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
  gl('glVertexPointer', 3, GL_FLOAT, 0, near);
  gl('glColor4f', f(0), f(0), f(1), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  gl('glVertexPointer', 2, GL_FLOAT, 0, far);
  gl('glColor4f', f(1), f(0), f(0), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  expectPixel(32, 32, [0, 0, 255, 255], 1);
}

/* 3b. 跨近平面的三角形不能把可见片元的深度拉近 */
{
  const rig = createRig();
  const { gl, rt, gles } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
  gl('glMatrixMode', GL_PROJECTION);
  gl('glLoadIdentity');
  gl('glFrustumf', f(-0.5), f(0.5), f(-0.5), f(0.5), f(1), f(1000));
  gl('glMatrixMode', GL_MODELVIEW);
  gl('glLoadIdentity');
  gl('glEnable', GL_DEPTH_TEST);
  gl('glDepthFunc', 0x0203); // GL_LEQUAL
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  // 一个顶点落在相机后面、另外两个在 60 单位外：只有一部分可见。
  // 可见片元的真实深度都在 60 单位以外（窗口深度 ≈0.985），近平面交点
  // 不能把它们拉近。第一个顶点在下方 200，保证画面中心落在远处的那半边。
  const vertices = allocFloats(rt, [0, -200, 10, -100, -20, -60, 100, -20, -60]);
  gl('glVertexPointer', 3, GL_FLOAT, 0, vertices);
  gl('glColor4f', f(1), f(0), f(0), f(1));
  gl('glDrawArrays', GL_TRIANGLES, 0, 3);
  let painted = 0;
  for (let i = 0; i < gles.depthBuffer.length; i++) {
    const depth = gles.depthBuffer[i];
    if (depth >= 1) continue;
    painted += 1;
    assert.ok(depth > 0.98, `跨近平面三角形的深度 ${depth.toFixed(4)} 不应小于 0.98`);
  }
  assert.ok(painted > 200, `跨近平面三角形应覆盖若干像素，实际 ${painted}`);
}

/* 4. glDrawElements：真实索引缓冲 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  setup2D(rig);
  const vertices = allocFloats(rt, [8, 8, 56, 8, 8, 56, 56, 56]);
  const indices = rt.memory.alloc(12, 2);
  [0, 1, 2, 1, 3, 2].forEach((value, index) => rt.memory.writeU16(indices + index * 2, value));
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  gl('glVertexPointer', 2, GL_FLOAT, 0, vertices);
  gl('glColor4f', f(0), f(1), f(0), f(1));
  gl('glDrawElements', GL_TRIANGLES, 6, GL_UNSIGNED_SHORT, indices);
  expectPixel(32, 32, [0, 255, 0, 255]);
  assert.equal(rig.gles.stats.triangles, 2);
}

/* 5. 纹理：2×2 RGBA 上传、TRIANGLE_STRIP、MODULATE 混合 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  setup2D(rig);
  const idPtr = rt.memory.alloc(4, 4);
  gl('glGenTextures', 1, idPtr);
  const textureId = rt.memory.readU32(idPtr);
  assert.ok(textureId > 0);
  gl('glBindTexture', GL_TEXTURE_2D, textureId);
  const pixels = rt.memory.alloc(16, 4);
  // 每行左红右蓝，行间重复
  [255, 0, 0, 255, 0, 0, 255, 255, 255, 0, 0, 255, 0, 0, 255, 255]
    .forEach((value, index) => rt.memory.writeU8(pixels + index, value));
  gl('glTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
  gl('glTexParameteri', GL_TEXTURE_2D, 0x2800, 0x2600); // MAG_FILTER = NEAREST
  gl('glTexParameteri', GL_TEXTURE_2D, 0x2801, 0x2600); // MIN_FILTER = NEAREST
  const vertices = allocFloats(rt, [0, 0, 64, 0, 0, 64, 64, 64]);
  const texcoords = allocFloats(rt, [0, 0, 1, 0, 0, 1, 1, 1]);
  gl('glEnable', GL_TEXTURE_2D);
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  gl('glEnableClientState', GL_TEXTURE_COORD_ARRAY);
  gl('glVertexPointer', 2, GL_FLOAT, 0, vertices);
  gl('glTexCoordPointer', 2, GL_FLOAT, 0, texcoords);
  gl('glColor4f', f(1), f(1), f(1), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  expectPixel(16, 32, [255, 0, 0, 255], 4);
  expectPixel(48, 32, [0, 0, 255, 255], 4);
}

/* 5b. RGB（无 alpha）上传：GL_RGB=0x1907，每像素 3 字节，采样后 alpha 必须是 1 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  setup2D(rig);
  const idPtr = rt.memory.alloc(4, 4);
  gl('glGenTextures', 1, idPtr);
  gl('glBindTexture', GL_TEXTURE_2D, rt.memory.readU32(idPtr));
  const pixels = rt.memory.alloc(12, 4);
  // 2×2 RGB：左列纯红、右列纯蓝
  [255, 0, 0, 0, 0, 255, 255, 0, 0, 0, 0, 255].forEach((value, index) => rt.memory.writeU8(pixels + index, value));
  gl('glTexImage2D', GL_TEXTURE_2D, 0, 0x1907, 2, 2, 0, 0x1907, GL_UNSIGNED_BYTE, pixels);
  gl('glTexParameteri', GL_TEXTURE_2D, 0x2800, 0x2600);
  gl('glTexParameteri', GL_TEXTURE_2D, 0x2801, 0x2600);
  const vertices = allocFloats(rt, [0, 0, 64, 0, 0, 64, 64, 64]);
  const texcoords = allocFloats(rt, [0, 0, 1, 0, 0, 1, 1, 1]);
  gl('glEnable', GL_TEXTURE_2D);
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  gl('glEnableClientState', GL_TEXTURE_COORD_ARRAY);
  gl('glVertexPointer', 2, GL_FLOAT, 0, vertices);
  gl('glTexCoordPointer', 2, GL_FLOAT, 0, texcoords);
  gl('glColor4f', f(1), f(1), f(1), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  expectPixel(16, 32, [255, 0, 0, 255], 4);
  expectPixel(48, 32, [0, 0, 255, 255], 4);
}


{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  const idPtr = rt.memory.alloc(4, 4);
  gl('glGenTextures', 1, idPtr);
  const textureId = rt.memory.readU32(idPtr);
  gl('glBindTexture', GL_TEXTURE_2D, textureId);
  const pixels = rt.memory.alloc(4, 4);
  [0, 255, 0, 255].forEach((value, index) => rt.memory.writeU8(pixels + index, value));
  gl('glTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
  gl('glDrawTexiOES', 0, 0, 0, 64, 64);
  expectPixel(32, 32, [0, 255, 0, 255]);
  gl('glClear', GL_COLOR_BUFFER_BIT);
  gl('glDrawTexiOES', 0, 0, 0, 32, 32);
  expectPixel(16, 16, [0, 255, 0, 255]);
  expectPixel(48, 48, [0, 0, 0, 255]);
}

/* 7. 固定管线光照：法线朝向决定漫反射强弱 */
{
  const rig = createRig();
  const { gl, rt, expectPixel } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0), f(0), f(0), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  gl('glMatrixMode', GL_PROJECTION);
  gl('glLoadIdentity');
  gl('glOrthof', f(-1), f(1), f(-1), f(1), f(-1), f(1));
  gl('glMatrixMode', GL_MODELVIEW);
  gl('glLoadIdentity');
  gl('glEnable', GL_LIGHTING);
  const white = allocFloats(rt, [1, 1, 1, 1]);
  const black = allocFloats(rt, [0, 0, 0, 1]);
  gl('glMaterialfv', 0x0408, GL_DIFFUSE, white);
  gl('glMaterialfv', 0x0408, GL_AMBIENT, black);
  gl('glMaterialfv', 0x0408, 0x1600, black); // EMISSION
  gl('glLightfv', GL_LIGHT0, GL_DIFFUSE, white);
  const position = allocFloats(rt, [0, 0, -1, 0]); // 方向光：方向指向 +Z
  gl('glLightfv', GL_LIGHT0, GL_POSITION, position);
  const vertices = allocFloats(rt, [-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]);
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  gl('glEnableClientState', GL_NORMAL_ARRAY);
  gl('glVertexPointer', 3, GL_FLOAT, 0, vertices);
  const front = allocFloats(rt, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  gl('glNormalPointer', GL_FLOAT, 0, front);
  gl('glColor4f', f(1), f(1), f(1), f(1));
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  const lit = rig.pixel(32, 32);
  assert.ok(lit[0] > 240, `朝向光源应接近白色，实际 ${lit}`);
  gl('glClear', GL_COLOR_BUFFER_BIT);
  const back = allocFloats(rt, [0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1]);
  gl('glNormalPointer', GL_FLOAT, 0, back);
  gl('glDrawArrays', GL_TRIANGLE_STRIP, 0, 4);
  const dark = rig.pixel(32, 32);
  assert.ok(dark[0] < 80, `背向光源应只剩环境光，实际 ${dark}`);
}

/* 7b. 雾浓度按固定管线的视空间深度 |z_eye| 算（不是到视点的欧氏距离） */
{
  const rig = createRig();
  const { gl, rt } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glMatrixMode', GL_PROJECTION);
  gl('glLoadIdentity');
  gl('glOrthof', f(-2), f(2), f(-2), f(2), f(-3), f(3));
  gl('glMatrixMode', GL_MODELVIEW);
  gl('glLoadIdentity');
  gl('glEnable', GL_FOG);
  gl('glFogf', GL_FOG_MODE, f(GL_FOG_EXP));
  gl('glFogf', GL_FOG_DENSITY, f(1));
  gl('glFogfv', GL_FOG_COLOR, allocFloats(rt, [1, 0, 0, 1]));
  gl('glColor4f', f(1), f(1), f(1), f(1));
  gl('glEnableClientState', GL_VERTEX_ARRAY);
  // 两块小三角形：左边那块 z = -2.5（深度 2.5），右边那块 z = 0 但 x 到 1.5。
  // 按 |z_eye| 算，右边不该起雾；若误用欧氏距离，右边(≈1.6)会比左边浓。
  const vertices = allocFloats(rt, [
    -0.2, -0.2, -2.5, 0.2, -0.2, -2.5, -0.2, 0.2, -2.5,
    1.45, -0.2, 0, 1.85, -0.2, 0, 1.45, 0.2, 0,
  ]);
  gl('glVertexPointer', 3, GL_FLOAT, 0, vertices);
  const clear = () => {
    gl('glClearColor', f(0), f(0), f(0), f(1));
    gl('glClear', GL_COLOR_BUFFER_BIT);
  };
  clear();
  gl('glDrawArrays', GL_TRIANGLES, 0, 6);
  const deep = rig.pixel(30, 30);
  const side = rig.pixel(57, 30);
  // 雾色是红色：红通道保持 255，绿通道就是留下的亮度
  assert.equal(deep[0], 255);
  assert.equal(side[0], 255);
  assert.ok(deep[1] < 60, `深度 2.5 处应几乎全是雾（exp(-2.5)≈0.08），实际 ${deep}`);
  assert.ok(side[1] > 240, `同一 z_eye 上横向偏移不应改变雾浓度，实际 ${side}`);

  // GL_EXP2 用深度的平方，深度 > 1 时比 GL_EXP 更浓
  gl('glFogf', GL_FOG_MODE, f(GL_FOG_EXP2));
  clear();
  gl('glDrawArrays', GL_TRIANGLES, 0, 6);
  assert.ok(rig.pixel(30, 30)[1] < deep[1] - 10, `EXP2 应比 EXP 更浓：EXP ${deep}`);

  // GL_LINEAR 用 start/end 与同一份深度：(3 - 2.5) / (3 - 2) = 0.5
  gl('glFogf', GL_FOG_MODE, f(GL_LINEAR));
  gl('glFogf', GL_FOG_START, f(2));
  gl('glFogf', GL_FOG_END, f(3));
  clear();
  gl('glDrawArrays', GL_TRIANGLES, 0, 6);
  const linear = rig.pixel(30, 30);
  assert.ok(linear[1] > 90 && linear[1] < 170, `LINEAR 在 start/end 中点应剩一半亮度，实际 ${linear}`);
  assert.ok(rig.pixel(57, 30)[1] > 240, 'start 以内不应起雾');

  // 关掉雾后不应再混入雾色
  gl('glDisable', GL_FOG);
  clear();
  gl('glDrawArrays', GL_TRIANGLES, 0, 6);
  assert.deepEqual(rig.pixel(30, 30), [255, 255, 255, 255]);
}

/* 8. glReadPixels 与 present 到 node-canvas（含上下翻转） */
{
  const rig = createRig();
  const { gl, rt, gles } = rig;
  gl('glViewport', 0, 0, 64, 64);
  gl('glClearColor', f(0.1), f(0.2), f(0.3), f(1));
  gl('glClear', GL_COLOR_BUFFER_BIT);
  const readback = rt.memory.alloc(16, 4);
  gl('glReadPixels', 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, readback);
  assert.deepEqual(Array.from(rt.memory.readBytes(readback, 4)), [26, 51, 77, 255]);

  const canvas = createCanvas(64, 64);
  assert.equal(gles.presentTo(canvas), true);
  const bottomLeft = Array.from(canvas.getContext('2d').getImageData(0, 63, 1, 1).data);
  assert.deepEqual(bottomLeft, [26, 51, 77, 255], 'GL 原点在左下，present 后应翻转到画布左下角');
  const topLeft = Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data);
  assert.deepEqual(topLeft, [26, 51, 77, 255]);
}

/* 9. glGetString 返回可读的原生字符串 */
{
  const rig = createRig();
  const { gl, rt } = rig;
  const address = gl('glGetString', 0x1f02);
  assert.ok(address > 0);
  assert.match(rt.memory.readCString(address), /^OpenGL ES-CM 1\.1 apk\.js/);
  assert.equal(gl('glGetError'), 0);
}

/* 10. GLSurfaceView：Node 下把软件帧缓冲画到视图画布 */
{
  const vm = new JavaVM({ glCanvasFactory: ({ width, height }) => createCanvas(Math.max(1, width), Math.max(1, height)) });
  registerFrameworkNativeClasses(vm);
  for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);
  const GLSurfaceView = 'Landroid/opengl/GLSurfaceView;';
  const def = vm.registry.resolve(GLSurfaceView).nativeDef;
  const peer = new def.ctor(vm, {});
  peer.$view.right = 32;
  peer.$view.bottom = 16;
  const renderer = { onSurfaceCreated() {}, onSurfaceChanged() {}, onDrawFrame() {} };
  def.methods.get('setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V')(peer, [renderer], vm);
  assert.ok(peer.glState?.softwareGles, '无 WebGL 时应创建软件光栅器');
  assert.equal(peer.glState.canvas.width, 32);
  assert.equal(peer.glState.canvas.height, 16);
  const gles = peer.glState.softwareGles;
  gles.glClearColor(0, 1, 0, 1);
  gles.glClear(GL_COLOR_BUFFER_BIT);

  const screen = createCanvas(32, 16);
  const context = screen.getContext('2d');
  peer.$view.onDraw({ context });
  const pixel = Array.from(context.getImageData(8, 8, 1, 1).data);
  assert.deepEqual(pixel, [0, 255, 0, 255], 'GLSurfaceView 应把软件帧缓冲合成到屏幕画布');
}

/* 11. GLSurfaceView 的软件光栅器与原生运行器共享同一块内存 */
{
  const vm = new JavaVM({ glCanvasFactory: ({ width, height }) => createCanvas(Math.max(1, width), Math.max(1, height)) });
  registerFrameworkNativeClasses(vm);
  for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);
  const def = vm.registry.resolve('Landroid/opengl/GLSurfaceView;').nativeDef;
  const peer = new def.ctor(vm, {});
  peer.$view.right = 32;
  peer.$view.bottom = 32;
  const renderer = { onSurfaceCreated() {}, onSurfaceChanged() {}, onDrawFrame() {} };
  def.methods.get('setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V')(peer, [renderer], vm);
  const gles = peer.glState.softwareGles;
  assert.equal(gles.memory, null, '原生运行器尚未创建时没有共享内存');

  // 原生库在 GL 上下文之后加载：下一帧应补齐内存，否则读顶点数组全是 0。
  const rt = new NativeRuntime({ screen: { width: 32, height: 32 } });
  vm.nativeRuntime = rt;
  peer.needFrame = true;
  peer.drawFrame();
  assert.equal(gles.memory, rt.memory, '原生 GL 与 Java GL 必须共享同一块内存');
  // 原生 init 里设置的投影/纹理必须和上屏用同一个上下文，否则 attach 时整体丢失。
  assert.equal(rt.ensureGles(), gles, '原生 GL 必须复用 Java 侧 GLSurfaceView 的软件上下文');
}

console.log('gles-software: ok');
