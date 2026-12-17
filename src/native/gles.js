/**
 * Node 侧软件 GLES 1.x 光栅器。
 *
 * 原生 .so（libGLESv1_CM）的 GL 调用以宿主 stub 形式进入解释器，这里把
 * 固定管线的最小子集真正算成像素：清屏、视口/裁剪、矩阵栈、顶点数组、
 * 三角形/线段/点光栅化、颜色与深度缓冲、简单光照/雾、纹理采样，
 * 以及 glDrawTexiOES 贴图。渲染结果保存在 self.colorBuffer，可由
 * presentTo(canvas) 输出到 node-canvas（浏览器端仍走真实 WebGL）。
 *
 * 本文件不依赖 Node API，canvas 通过传入的 2D context 注入。
 */

import { readF32Bits, argAt } from './libc.js';

const GL_COLOR_BUFFER_BIT = 0x4000;
const GL_DEPTH_BUFFER_BIT = 0x0100;
const GL_STENCIL_BUFFER_BIT = 0x0400;

const GL_POINTS = 0x0000;
const GL_LINES = 0x0001;
const GL_LINE_LOOP = 0x0002;
const GL_LINE_STRIP = 0x0003;
const GL_TRIANGLES = 0x0004;
const GL_TRIANGLE_STRIP = 0x0005;
const GL_TRIANGLE_FAN = 0x0006;

const GL_DEPTH_TEST = 0x0b71;
const GL_BLEND = 0x0be2;
const GL_CULL_FACE = 0x0b44;
const GL_LIGHTING = 0x0b50;
const GL_FOG = 0x0b60;
const GL_ALPHA_TEST = 0x0bc0;
const GL_COLOR_MATERIAL = 0x0b57;
const GL_SCISSOR_TEST = 0x0c11;
const GL_TEXTURE_2D = 0x0de1;

const GL_MODELVIEW = 0x1700;
const GL_PROJECTION = 0x1701;
const GL_TEXTURE = 0x1702;

const GL_VERTEX_ARRAY = 0x8074;
const GL_NORMAL_ARRAY = 0x8075;
const GL_COLOR_ARRAY = 0x8076;
const GL_TEXTURE_COORD_ARRAY = 0x8078;

const GL_BYTE = 0x1400;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_SHORT = 0x1402;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_INT = 0x1404;
const GL_UNSIGNED_INT = 0x1405;
const GL_FLOAT = 0x1406;
const GL_FIXED = 0x140c;

const GL_NEVER = 0x0200;
const GL_LESS = 0x0201;
const GL_EQUAL = 0x0202;
const GL_LEQUAL = 0x0203;
const GL_GREATER = 0x0204;
const GL_NOTEQUAL = 0x0205;
const GL_GEQUAL = 0x0206;
const GL_ALWAYS = 0x0207;

const GL_ZERO = 0;
const GL_ONE = 1;
const GL_SRC_COLOR = 0x0300;
const GL_ONE_MINUS_SRC_COLOR = 0x0301;
const GL_SRC_ALPHA = 0x0302;
const GL_ONE_MINUS_SRC_ALPHA = 0x0303;
const GL_DST_ALPHA = 0x0304;
const GL_ONE_MINUS_DST_ALPHA = 0x0305;
const GL_DST_COLOR = 0x0306;
const GL_ONE_MINUS_DST_COLOR = 0x0307;
const GL_SRC_ALPHA_SATURATE = 0x0308;

const GL_FRONT = 0x0404;
const GL_BACK = 0x0405;
const GL_FRONT_AND_BACK = 0x0408;
const GL_CW = 0x0900;
const GL_CCW = 0x0901;

const GL_FLAT = 0x1d00;
const GL_SMOOTH = 0x1d01;

const GL_NEAREST = 0x2600;
const GL_LINEAR = 0x2601;
const GL_REPEAT = 0x2901;
const GL_CLAMP_TO_EDGE = 0x812f;

const GL_MODULATE = 0x2100;
const GL_DECAL = 0x2101;
const GL_REPLACE = 0x1e01;
const GL_ADD = 0x0104;

const GL_AMBIENT = 0x1200;
const GL_DIFFUSE = 0x1201;
const GL_SPECULAR = 0x1202;
const GL_POSITION = 0x1203;
const GL_EMISSION = 0x1600;
const GL_SHININESS = 0x1601;
const GL_LIGHT_MODEL_AMBIENT = 0x0b53;
const GL_LIGHT0 = 0x4000;

const GL_FOG_MODE = 0x0b65;
const GL_FOG_DENSITY = 0x0b62;
const GL_FOG_START = 0x0b63;
const GL_FOG_END = 0x0b64;
const GL_FOG_COLOR = 0x0b66;
const GL_FOG_EXP = 0x0800;
const GL_FOG_EXP2 = 0x0801;
const GL_LINEAR_FOG = 0x2601;

const GL_VIEWPORT = 0x0ba2;
const GL_SCISSOR_BOX = 0x0c10;
const GL_MAX_TEXTURE_SIZE = 0x0d33;
const GL_MAX_VIEWPORT_DIMS = 0x0d3a;
const GL_DEPTH_BITS = 0x0d56;
const GL_RED_BITS = 0x0d52;
const GL_GREEN_BITS = 0x0d53;
const GL_BLUE_BITS = 0x0d54;
const GL_ALPHA_BITS = 0x0d55;
const GL_STENCIL_BITS = 0x0d57;
const GL_SAMPLES = 0x80a9;

const GL_STRING_VENDOR = 0x1f00;
const GL_STRING_RENDERER = 0x1f01;
const GL_STRING_VERSION = 0x1f02;
const GL_STRING_EXTENSIONS = 0x1f03;

const GL_NO_ERROR = 0;

/* ------------------------------------------------------------------ */
/* 4x4 矩阵（列主序）                                                   */
/* ------------------------------------------------------------------ */

function identityMatrix() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiplyMatrix(a, b) {
  const out = new Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      out[column * 4 + row] =
        a[row] * b[column * 4] +
        a[4 + row] * b[column * 4 + 1] +
        a[8 + row] * b[column * 4 + 2] +
        a[12 + row] * b[column * 4 + 3];
    }
  }
  return out;
}

function transform4(m, x, y, z, w) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

function transform3(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z,
    m[1] * x + m[5] * y + m[9] * z,
    m[2] * x + m[6] * y + m[10] * z,
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/* ------------------------------------------------------------------ */
/* 参数绑定：按 GLES 符号签名从 CPU 寄存器读参数                         */
/* ------------------------------------------------------------------ */

/**
 * GL 符号签名：i = 整数/指针，f = 单精度浮点。
 * 32 位 ARM 是软浮点（float 放在 r0..r3 里），AArch64 / x86_64 有独立的
 * 浮点参数寄存器，因此两类参数分别计数。
 */
export const GLES_SIGNATURES = {
  glActiveTexture: 'i',
  glAlphaFunc: 'if',
  glBindTexture: 'ii',
  glBlendFunc: 'ii',
  glClear: 'i',
  glClearColor: 'ffff',
  glClearColorx: 'iiii',
  glClearDepthf: 'f',
  glClearDepthx: 'i',
  glClearStencil: 'i',
  glClientActiveTexture: 'i',
  glColor4f: 'ffff',
  glColor4ub: 'iiii',
  glColor4x: 'iiii',
  glColorMask: 'iiii',
  glColorPointer: 'iiip',
  glCompressedTexImage2D: 'iiiiiiip',
  glCompressedTexSubImage2D: 'iiiiiiiip',
  glCopyTexImage2D: 'iiiiiii',
  glCopyTexSubImage2D: 'iiiiiiii',
  glCullFace: 'i',
  glDeleteTextures: 'ip',
  glDepthFunc: 'i',
  glDepthMask: 'i',
  glDepthRangef: 'ff',
  glDepthRangex: 'ii',
  glDisable: 'i',
  glDisableClientState: 'i',
  glDrawArrays: 'iii',
  glDrawElements: 'iiip',
  glDrawTexfOES: 'fffff',
  glDrawTexfvOES: 'p',
  glDrawTexiOES: 'iiiii',
  glDrawTexivOES: 'p',
  glDrawTexsOES: 'iiiii',
  glDrawTexsvOES: 'p',
  glDrawTexxOES: 'iiiii',
  glDrawTexxvOES: 'p',
  glEnable: 'i',
  glEnableClientState: 'i',
  glFinish: '',
  glFlush: '',
  glFogf: 'if',
  glFogfv: 'ip',
  glFogx: 'ii',
  glFogxv: 'ip',
  glFrontFace: 'i',
  glFrustumf: 'ffffff',
  glFrustumx: 'iiiiii',
  glGetError: '',
  glGetFixedv: 'ip',
  glGetFloatv: 'ip',
  glGetIntegerv: 'ip',
  glGetString: 'i',
  glHint: 'ii',
  glLightf: 'iif',
  glLightfv: 'iip',
  glLightx: 'iii',
  glLightxv: 'iip',
  glLightModelf: 'if',
  glLightModelfv: 'ip',
  glLightModelx: 'ii',
  glLightModelxv: 'ip',
  glLineWidth: 'f',
  glLineWidthx: 'i',
  glLoadIdentity: '',
  glLoadMatrixf: 'p',
  glLoadMatrixx: 'p',
  glMaterialf: 'iif',
  glMaterialfv: 'iip',
  glMaterialx: 'iii',
  glMaterialxv: 'iip',
  glMatrixMode: 'i',
  glMultMatrixf: 'p',
  glMultMatrixx: 'p',
  glMultiTexCoord4f: 'iffff',
  glNormal3f: 'fff',
  glNormal3x: 'iii',
  glNormalPointer: 'iip',
  glOrthof: 'ffffff',
  glOrthox: 'iiiiii',
  glPixelStorei: 'ii',
  glPointParameterf: 'if',
  glPointParameterfv: 'ip',
  glPointParameterx: 'ii',
  glPointParameterxv: 'ip',
  glPointSize: 'f',
  glPointSizex: 'i',
  glPolygonOffset: 'ff',
  glPolygonOffsetx: 'ii',
  glPopMatrix: '',
  glPushMatrix: '',
  glReadPixels: 'iiiiiip',
  glRotatef: 'ffff',
  glRotatex: 'iiii',
  glSampleCoverage: 'fi',
  glSampleCoveragex: 'ii',
  glScalef: 'fff',
  glScalex: 'iii',
  glScissor: 'iiii',
  glShadeModel: 'i',
  glStencilFunc: 'iii',
  glStencilMask: 'i',
  glStencilOp: 'iii',
  glTexCoordPointer: 'iiip',
  glTexEnvf: 'iif',
  glTexEnvfv: 'iip',
  glTexEnvx: 'iii',
  glTexEnvxv: 'iip',
  glTexImage2D: 'iiiiiiiip',
  glTexParameterf: 'iif',
  glTexParameterfv: 'iip',
  glTexParameteri: 'iii',
  glTexParameteriv: 'iip',
  glTexParameterx: 'iii',
  glTexParameterxv: 'iip',
  glTexSubImage2D: 'iiiiiiiip',
  glTranslatef: 'fff',
  glTranslatex: 'iii',
  glVertexPointer: 'iiip',
  glViewport: 'iiii',
  glGenTextures: 'ip',
  glIsTexture: 'i',
  glGetTexParameterfv: 'iip',
  glGetTexParameteriv: 'iip',
  glGetTexParameterxv: 'iip',
};

/** 指针参数在签名里写成 p，和 i 一样按 32 位整数读取。 */
export function readGlesArgs(cpu, signature) {
  const args = [];
  let intIndex = 0;
  let fpIndex = 0;
  const separateFp = !!cpu?.fpArgsInRegs && typeof cpu.readFpArgF32 === 'function';
  for (const kind of signature) {
    if (kind === 'f') {
      let bits = null;
      if (separateFp) bits = cpu.readFpArgF32(fpIndex);
      if (bits === null || bits === undefined) {
        // ARM32 软浮点：float 参数占一个通用寄存器；x86-32 也从栈/寄存器取。
        bits = argAt(cpu, intIndex);
        intIndex += 1;
      } else {
        fpIndex += 1;
      }
      args.push(readF32Bits(bits >>> 0));
    } else {
      args.push(argAt(cpu, intIndex) >>> 0);
      intIndex += 1;
    }
  }
  return args;
}

/* ------------------------------------------------------------------ */
/* 软件 GL 上下文                                                       */
/* ------------------------------------------------------------------ */

export class SoftwareGles {
  constructor(options = {}) {
    this.memory = options.memory || null;
    this.intern = typeof options.intern === 'function' ? options.intern : null;
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.width = 1;
    this.height = 1;
    this.colorBuffer = new Uint8ClampedArray(4);
    this.depthBuffer = new Float32Array(1);
    // 贴图采样复用的输出缓冲：逐像素采样不再分配新数组（光栅化最热路径）。
    this._texel = new Float64Array(4);
    this.stats = { frames: 0, drawCalls: 0, triangles: 0, pixels: 0, textures: 0 };
    this.lastError = GL_NO_ERROR;
    this.presenters = [];
    this.dirty = false;
    this.reset();
    this.resize(options.width || 720, options.height || 1520);
  }

  /** 清空状态，回到 GL 初始默认值（不改变帧缓冲尺寸）。 */
  reset() {
    this.clearColor = [0, 0, 0, 0];
    this.clearDepth = 1;
    this.clearStencil = 0;
    this.viewport = [0, 0, this.width, this.height];
    this.scissor = [0, 0, this.width, this.height];
    this.caps = new Set();
    this.clientEnabled = new Set();
    this.matrices = {
      modelview: identityMatrix(),
      projection: identityMatrix(),
      texture: identityMatrix(),
    };
    this.matrixMode = GL_MODELVIEW;
    this.matrixStacks = { modelview: [], projection: [], texture: [] };
    this.currentColor = [1, 1, 1, 1];
    this.currentNormal = [0, 0, 1];
    this.currentTexCoord = [0, 0, 0, 1];
    this.clientArrays = { vertex: null, color: null, normal: null, texcoord: null };
    this.shadeModel = GL_SMOOTH;
    this.depthFunc = GL_LESS;
    this.depthMask = true;
    this.blendSrc = GL_ONE;
    this.blendDst = GL_ZERO;
    this.cullFaceMode = GL_BACK;
    this.frontFace = GL_CCW;
    this.alphaFunc = GL_ALWAYS;
    this.alphaRef = 0;
    this.depthRange = [0, 1];
    this.textures = new Map();
    this.nextTextureId = 1;
    this.boundTexture = 0;
    this.activeTextureUnit = 0;
    this.texEnvMode = GL_MODULATE;
    this.texCoords = new Map();
    this.lightModelAmbient = [0.2, 0.2, 0.2, 1];
    this.lights = [];
    for (let i = 0; i < 8; i++) {
      this.lights.push({
        ambient: [0, 0, 0, 1],
        diffuse: i === 0 ? [1, 1, 1, 1] : [0, 0, 0, 1],
        specular: i === 0 ? [1, 1, 1, 1] : [0, 0, 0, 1],
        position: [0, 0, 1, 0],
      });
    }
    this.material = {
      ambient: [0.2, 0.2, 0.2, 1],
      diffuse: [0.8, 0.8, 0.8, 1],
      specular: [0, 0, 0, 1],
      emission: [0, 0, 0, 1],
      shininess: 0,
    };
    this.fog = {
      mode: GL_LINEAR_FOG,
      density: 1,
      start: 0,
      end: 1,
      color: [0, 0, 0, 1],
    };
    this.dirty = false;
  }

  resize(width, height) {
    const w = Math.max(1, Math.floor(width) || 1);
    const h = Math.max(1, Math.floor(height) || 1);
    if (w === this.width && h === this.height && this.colorBuffer.length === w * h * 4) return;
    this.width = w;
    this.height = h;
    this.colorBuffer = new Uint8ClampedArray(w * h * 4);
    this.depthBuffer = new Float32Array(w * h);
    this.depthBuffer.fill(1);
    this.viewport = [0, 0, w, h];
    this.scissor = [0, 0, w, h];
    this.dirty = true;
  }

  onPresent(callback) {
    if (typeof callback !== 'function') return () => {};
    this.presenters.push(callback);
    return () => {
      const index = this.presenters.indexOf(callback);
      if (index >= 0) this.presenters.splice(index, 1);
    };
  }

  /* ---------------- 清屏 / 视口 / 裁剪 ---------------- */

  glClearColor(r, g, b, a) {
    this.clearColor = [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }

  glClearDepthf(depth) {
    this.clearDepth = clamp01(depth);
  }

  glClearDepthx(depth) {
    this.clearDepth = clamp01(depth / 65536);
  }

  glClearStencil(value) {
    this.clearStencil = value | 0;
  }

  glClear(mask) {
    const bits = mask | 0;
    const [sx, sy, sw, sh] = this.capEnabled(GL_SCISSOR_TEST) ? this.scissor : [0, 0, this.width, this.height];
    const x0 = Math.max(0, sx);
    const y0 = Math.max(0, sy);
    const x1 = Math.min(this.width, sx + Math.max(0, sw));
    const y1 = Math.min(this.height, sy + Math.max(0, sh));
    if (bits & GL_COLOR_BUFFER_BIT) {
      const [r, g, b, a] = this.clearColor.map((channel) => Math.round(channel * 255));
      for (let y = y0; y < y1; y++) {
        let offset = (y * this.width + x0) * 4;
        for (let x = x0; x < x1; x++) {
          this.colorBuffer[offset] = r;
          this.colorBuffer[offset + 1] = g;
          this.colorBuffer[offset + 2] = b;
          this.colorBuffer[offset + 3] = a;
          offset += 4;
        }
      }
      this.dirty = true;
    }
    if (bits & GL_DEPTH_BUFFER_BIT) {
      for (let y = y0; y < y1; y++) this.depthBuffer.fill(this.clearDepth, y * this.width + x0, y * this.width + x1);
    }
    return undefined;
  }

  glViewport(x, y, width, height) {
    this.viewport = [x | 0, y | 0, Math.max(0, width | 0), Math.max(0, height | 0)];
  }

  glScissor(x, y, width, height) {
    this.scissor = [x | 0, y | 0, Math.max(0, width | 0), Math.max(0, height | 0)];
  }

  /* ---------------- 能力开关 ---------------- */

  capEnabled(cap) {
    return this.caps.has(cap | 0);
  }

  glEnable(cap) {
    this.caps.add(cap | 0);
  }

  glDisable(cap) {
    this.caps.delete(cap | 0);
  }

  glEnableClientState(array) {
    this.clientEnabled.add(array | 0);
  }

  glDisableClientState(array) {
    this.clientEnabled.delete(array | 0);
  }

  glCullFace(mode) {
    this.cullFaceMode = mode | 0;
  }

  glFrontFace(mode) {
    this.frontFace = mode | 0;
  }

  glDepthFunc(func) {
    this.depthFunc = func | 0;
  }

  glDepthMask(flag) {
    this.depthMask = !!flag;
  }

  glDepthRangef(near, far) {
    this.depthRange = [near, far];
  }

  glDepthRangex(near, far) {
    this.depthRange = [near / 65536, far / 65536];
  }

  glBlendFunc(src, dst) {
    this.blendSrc = src | 0;
    this.blendDst = dst | 0;
  }

  glAlphaFunc(func, ref) {
    this.alphaFunc = func | 0;
    this.alphaRef = Number(ref) || 0;
  }

  glShadeModel(mode) {
    this.shadeModel = mode | 0;
  }

  glHint() {}
  glLineWidth() {}
  glLineWidthx() {}
  glPointSize(value) {
    this.pointSize = Math.max(1, Math.round(Number(value) || 1));
  }
  glPointSizex(value) {
    this.pointSize = Math.max(1, Math.round(value / 65536));
  }
  glPolygonOffset() {}
  glPolygonOffsetx() {}
  glPixelStorei() {}
  glSampleCoverage() {}
  glSampleCoveragex() {}
  glStencilFunc() {}
  glStencilMask() {}
  glStencilOp() {}

  /* ---------------- 矩阵栈 ---------------- */

  glMatrixMode(mode) {
    const value = mode | 0;
    this.matrixMode = value === GL_PROJECTION ? GL_PROJECTION : value === GL_TEXTURE ? GL_TEXTURE : GL_MODELVIEW;
  }

  matrixKey() {
    if (this.matrixMode === GL_PROJECTION) return 'projection';
    if (this.matrixMode === GL_TEXTURE) return 'texture';
    return 'modelview';
  }

  glLoadIdentity() {
    this.matrices[this.matrixKey()] = identityMatrix();
  }

  glPushMatrix() {
    const key = this.matrixKey();
    this.matrixStacks[key].push(this.matrices[key].slice());
    if (this.matrixStacks[key].length > 32) this.matrixStacks[key].shift();
  }

  glPopMatrix() {
    const key = this.matrixKey();
    const previous = this.matrixStacks[key].pop();
    if (previous) this.matrices[key] = previous;
  }

  glLoadMatrixf(pointer) {
    const values = this.readFloats(pointer, 16);
    this.matrices[this.matrixKey()] = values;
  }

  glLoadMatrixx(pointer) {
    this.matrices[this.matrixKey()] = this.readFixed(pointer, 16);
  }

  glMultMatrixf(pointer) {
    const values = this.readFloats(pointer, 16);
    const key = this.matrixKey();
    this.matrices[key] = multiplyMatrix(this.matrices[key], values);
  }

  glMultMatrixx(pointer) {
    const values = this.readFixed(pointer, 16);
    const key = this.matrixKey();
    this.matrices[key] = multiplyMatrix(this.matrices[key], values);
  }

  glTranslatef(x, y, z) {
    const m = identityMatrix();
    m[12] = Number(x) || 0;
    m[13] = Number(y) || 0;
    m[14] = Number(z) || 0;
    const key = this.matrixKey();
    this.matrices[key] = multiplyMatrix(this.matrices[key], m);
  }

  glTranslatex(x, y, z) {
    this.glTranslatef(x / 65536, y / 65536, z / 65536);
  }

  glScalef(x, y, z) {
    const m = identityMatrix();
    m[0] = Number(x) || 0;
    m[5] = Number(y) || 0;
    m[10] = Number(z) || 0;
    const key = this.matrixKey();
    this.matrices[key] = multiplyMatrix(this.matrices[key], m);
  }

  glScalex(x, y, z) {
    this.glScalef(x / 65536, y / 65536, z / 65536);
  }

  glRotatef(angle, x, y, z) {
    const radians = (Number(angle) || 0) * Math.PI / 180;
    let axis = normalize3([Number(x) || 0, Number(y) || 0, Number(z) || 0]);
    if (!Number.isFinite(axis[0]) || (axis[0] === 0 && axis[1] === 0 && axis[2] === 0)) axis = [0, 0, 1];
    const [ax, ay, az] = axis;
    const c = Math.cos(radians);
    const s = Math.sin(radians);
    const t = 1 - c;
    const m = identityMatrix();
    m[0] = t * ax * ax + c;
    m[1] = t * ax * ay + s * az;
    m[2] = t * ax * az - s * ay;
    m[4] = t * ax * ay - s * az;
    m[5] = t * ay * ay + c;
    m[6] = t * ay * az + s * ax;
    m[8] = t * ax * az + s * ay;
    m[9] = t * ay * az - s * ax;
    m[10] = t * az * az + c;
    const key = this.matrixKey();
    this.matrices[key] = multiplyMatrix(this.matrices[key], m);
  }

  glRotatex(angle, x, y, z) {
    this.glRotatef(angle / 65536, x / 65536, y / 65536, z / 65536);
  }

  glFrustumf(left, right, bottom, top, near, far) {
    const m = new Array(16).fill(0);
    const rl = right - left || 1;
    const tb = top - bottom || 1;
    const fn = far - near || 1;
    m[0] = 2 * near / rl;
    m[5] = 2 * near / tb;
    m[8] = (right + left) / rl;
    m[9] = (top + bottom) / tb;
    m[10] = -(far + near) / fn;
    m[11] = -1;
    m[14] = -2 * far * near / fn;
    this.matrices.projection = multiplyMatrix(this.matrices.projection, m);
  }

  glFrustumx(left, right, bottom, top, near, far) {
    this.glFrustumf(left / 65536, right / 65536, bottom / 65536, top / 65536, near / 65536, far / 65536);
  }

  glOrthof(left, right, bottom, top, near, far) {
    const m = identityMatrix();
    m[0] = 2 / ((right - left) || 1);
    m[5] = 2 / ((top - bottom) || 1);
    m[10] = -2 / ((far - near) || 1);
    m[12] = -(right + left) / ((right - left) || 1);
    m[13] = -(top + bottom) / ((top - bottom) || 1);
    m[14] = -(far + near) / ((far - near) || 1);
    this.matrices.projection = multiplyMatrix(this.matrices.projection, m);
  }

  glOrthox(left, right, bottom, top, near, far) {
    this.glOrthof(left / 65536, right / 65536, bottom / 65536, top / 65536, near / 65536, far / 65536);
  }

  /* ---------------- 当前属性 ---------------- */

  glColor4f(r, g, b, a) {
    this.currentColor = [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }

  glColor4ub(r, g, b, a) {
    this.currentColor = [(r & 0xff) / 255, (g & 0xff) / 255, (b & 0xff) / 255, (a & 0xff) / 255];
  }

  glColor4x(r, g, b, a) {
    this.currentColor = [clamp01(r / 65536), clamp01(g / 65536), clamp01(b / 65536), clamp01(a / 65536)];
  }

  glColorMask() {}

  glNormal3f(x, y, z) {
    this.currentNormal = [Number(x) || 0, Number(y) || 0, Number(z) || 1];
  }

  glNormal3x(x, y, z) {
    this.currentNormal = [x / 65536, y / 65536, z / 65536];
  }

  glMultiTexCoord4f(unit, s, t, r, q) {
    this.currentTexCoord = [Number(s) || 0, Number(t) || 0, Number(r) || 0, Number(q) || 1];
    this.texCoords.set(unit | 0, this.currentTexCoord.slice());
  }

  /* ---------------- 客户端顶点数组 ---------------- */

  glVertexPointer(size, type, stride, pointer) {
    this.clientArrays.vertex = this.pointerOf(size, type, stride, pointer);
  }

  glColorPointer(size, type, stride, pointer) {
    this.clientArrays.color = this.pointerOf(size, type, stride, pointer);
  }

  glNormalPointer(type, stride, pointer) {
    this.clientArrays.normal = this.pointerOf(3, type, stride, pointer);
  }

  glTexCoordPointer(size, type, stride, pointer) {
    this.clientArrays.texcoord = this.pointerOf(size, type, stride, pointer);
  }

  pointerOf(size, type, stride, pointer) {
    return {
      size: Math.max(1, size | 0),
      type: type | 0,
      stride: Math.max(0, stride | 0),
      address: pointer >>> 0,
    };
  }

  /* ---------------- 纹理 ---------------- */

  glGenTextures(count, pointer) {
    const total = Math.max(0, count | 0);
    const ids = [];
    for (let i = 0; i < total; i++) {
      const id = this.nextTextureId++;
      this.textures.set(id, {
        width: 0,
        height: 0,
        pixels: null,
        minFilter: GL_NEAREST,
        magFilter: GL_LINEAR,
        wrapS: GL_REPEAT,
        wrapT: GL_REPEAT,
      });
      ids.push(id);
      if (pointer && this.memory) this.memory.writeU32(pointer + i * 4, id);
    }
    this.stats.textures = this.textures.size;
    return ids;
  }

  glBindTexture(target, texture) {
    if ((target & 0xffff) === GL_TEXTURE_2D) this.boundTexture = texture | 0;
  }

  glDeleteTextures(count, pointer) {
    const total = Math.max(0, count | 0);
    if (!this.memory) return;
    for (let i = 0; i < total; i++) {
      const id = this.memory.readU32(pointer + i * 4);
      this.textures.delete(id);
      if (this.boundTexture === id) this.boundTexture = 0;
    }
  }

  glIsTexture(texture) {
    return this.textures.has(texture | 0) ? 1 : 0;
  }

  textureParamsOf(target, create = true) {
    void target;
    let texture = this.textures.get(this.boundTexture);
    if (!texture && create) {
      texture = {
        width: 0,
        height: 0,
        pixels: null,
        minFilter: GL_NEAREST,
        magFilter: GL_LINEAR,
        wrapS: GL_REPEAT,
        wrapT: GL_REPEAT,
      };
      this.textures.set(this.boundTexture, texture);
    }
    return texture || null;
  }

  glTexParameteri(target, name, value) {
    this.applyTexParameter(target, name, value | 0);
  }

  glTexParameterx(target, name, value) {
    this.applyTexParameter(target, name, (value / 65536) | 0);
  }

  glTexParameterf(target, name, value) {
    this.applyTexParameter(target, name, Number(value) | 0);
  }

  applyTexParameter(target, name, value) {
    const texture = this.textureParamsOf(target);
    if (!texture) return;
    switch (name & 0xffff) {
      case 0x2801: texture.minFilter = value; break;
      case 0x2800: texture.magFilter = value; break;
      case 0x2802: texture.wrapS = value; break;
      case 0x2803: texture.wrapT = value; break;
      default: break;
    }
  }

  glTexParameteriv(target, name, pointer) {
    const values = this.readInts(pointer, 1);
    this.applyTexParameter(target, name, values[0] | 0);
  }

  glTexParameterfv(target, name, pointer) {
    const values = this.readFloats(pointer, 1);
    this.applyTexParameter(target, name, values[0] | 0);
  }

  glTexParameterxv(target, name, pointer) {
    const values = this.readInts(pointer, 1);
    this.applyTexParameter(target, name, values[0] / 65536);
  }

  glTexEnvx(target, name, value) {
    if ((target & 0xffff) === 0x2300 && (name & 0xffff) === 0x2200) this.texEnvMode = value | 0;
  }

  glTexEnvf(target, name, value) {
    this.glTexEnvx(target, name, Number(value) | 0);
  }

  glTexEnvfv(target, name, pointer) {
    const values = this.readFloats(pointer, 1);
    this.glTexEnvx(target, name, values[0] | 0);
  }

  glTexEnvxv(target, name, pointer) {
    const values = this.readInts(pointer, 1);
    this.glTexEnvx(target, name, values[0] | 0);
  }

  glTexImage2D(target, level, internalFormat, width, height, border, format, type, pointer) {
    void level; void border;
    if ((target & 0xffff) !== GL_TEXTURE_2D) return;
    const texture = this.textureParamsOf(target);
    if (!texture) return;
    const w = Math.max(0, width | 0);
    const h = Math.max(0, height | 0);
    texture.width = w;
    texture.height = h;
    texture.internalFormat = internalFormat | 0;
    texture.pixels = w && h ? this.readTexturePixels(pointer >>> 0, w, h, format | 0, type | 0) : null;
    this.stats.textures = this.textures.size;
  }

  glTexSubImage2D(target, level, xoffset, yoffset, width, height, format, type, pointer) {
    void level;
    const texture = this.textureParamsOf(target, false);
    if (!texture || !texture.pixels) return;
    const w = Math.max(0, width | 0);
    const h = Math.max(0, height | 0);
    const patch = this.readTexturePixels(pointer >>> 0, w, h, format | 0, type | 0);
    for (let y = 0; y < h; y++) {
      const dy = yoffset + y;
      if (dy < 0 || dy >= texture.height) continue;
      for (let x = 0; x < w; x++) {
        const dx = xoffset + x;
        if (dx < 0 || dx >= texture.width) continue;
        const src = (y * w + x) * 4;
        const dst = (dy * texture.width + dx) * 4;
        texture.pixels[dst] = patch[src];
        texture.pixels[dst + 1] = patch[src + 1];
        texture.pixels[dst + 2] = patch[src + 2];
        texture.pixels[dst + 3] = patch[src + 3];
      }
    }
  }

  glCompressedTexImage2D() {}

  glCompressedTexSubImage2D() {}

  glCopyTexImage2D(target, level, internalFormat, x, y, width, height) {
    void level; void internalFormat;
    const texture = this.textureParamsOf(target);
    if (!texture) return;
    const w = Math.max(0, width | 0);
    const h = Math.max(0, height | 0);
    texture.width = w;
    texture.height = h;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < h; row++) {
      for (let column = 0; column < w; column++) {
        const sx = Math.max(0, Math.min(this.width - 1, x + column));
        const sy = Math.max(0, Math.min(this.height - 1, y + row));
        const source = (sy * this.width + sx) * 4;
        const destination = (row * w + column) * 4;
        pixels[destination] = this.colorBuffer[source];
        pixels[destination + 1] = this.colorBuffer[source + 1];
        pixels[destination + 2] = this.colorBuffer[source + 2];
        pixels[destination + 3] = this.colorBuffer[source + 3];
      }
    }
    texture.pixels = pixels;
  }

  glCopyTexSubImage2D() {}

  readTexturePixels(address, width, height, format, type) {
    const pixels = new Uint8ClampedArray(width * height * 4);
    if (!address || !this.memory) return pixels;
    const total = width * height;
    // GLES 的 16 位打包格式：每像素固定 2 字节。
    const packed565 = type === 0x8363;
    const packed4444 = type === 0x8033;
    const packed5551 = type === 0x8034;
    const packed = packed565 || packed4444 || packed5551;
    const channels = packed ? 1 : textureChannels(format);
    const bytes = packed ? 2 : typeBytes(type);
    const raw = this.memory.readBytes(address, total * channels * bytes);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0; i < total; i++) {
      const offset = i * channels * bytes;
      const target = i * 4;
      if (packed) {
        const value = view.getUint16(offset, true);
        if (packed565) {
          pixels[target] = ((value >> 11) & 0x1f) * 255 / 31;
          pixels[target + 1] = ((value >> 5) & 0x3f) * 255 / 63;
          pixels[target + 2] = (value & 0x1f) * 255 / 31;
          pixels[target + 3] = 255;
        } else if (packed4444) {
          pixels[target] = ((value >> 12) & 0x0f) * 17;
          pixels[target + 1] = ((value >> 8) & 0x0f) * 17;
          pixels[target + 2] = ((value >> 4) & 0x0f) * 17;
          pixels[target + 3] = (value & 0x0f) * 17;
        } else {
          pixels[target] = ((value >> 11) & 0x1f) * 255 / 31;
          pixels[target + 1] = ((value >> 6) & 0x1f) * 255 / 31;
          pixels[target + 2] = ((value >> 1) & 0x1f) * 255 / 31;
          pixels[target + 3] = (value & 0x01) ? 255 : 0;
        }
        continue;
      }
      if (type === GL_FLOAT) {
        const r = channels >= 1 ? view.getFloat32(offset, true) : 1;
        const g = channels >= 2 ? view.getFloat32(offset + 4, true) : r;
        const b = channels >= 3 ? view.getFloat32(offset + 8, true) : r;
        const a = channels >= 4 ? view.getFloat32(offset + 12, true) : 1;
        pixels[target] = r * 255;
        pixels[target + 1] = g * 255;
        pixels[target + 2] = b * 255;
        pixels[target + 3] = a * 255;
        continue;
      }
      if (format === 0x1907 /* RGB */) {
        pixels[target] = raw[offset];
        pixels[target + 1] = raw[offset + 1];
        pixels[target + 2] = raw[offset + 2];
        pixels[target + 3] = 255;
      } else if (format === 0x1909 /* LUMINANCE */) {
        pixels[target] = raw[offset];
        pixels[target + 1] = raw[offset];
        pixels[target + 2] = raw[offset];
        pixels[target + 3] = 255;
      } else if (format === 0x190a /* LUMINANCE_ALPHA */) {
        pixels[target] = raw[offset];
        pixels[target + 1] = raw[offset];
        pixels[target + 2] = raw[offset];
        pixels[target + 3] = raw[offset + 1];
      } else if (format === 0x1906 /* ALPHA */) {
        pixels[target] = 255;
        pixels[target + 1] = 255;
        pixels[target + 2] = 255;
        pixels[target + 3] = raw[offset];
      } else {
        pixels[target] = raw[offset];
        pixels[target + 1] = raw[offset + 1];
        pixels[target + 2] = raw[offset + 2];
        pixels[target + 3] = channels >= 4 ? raw[offset + 3] : 255;
      }
    }
    return pixels;
  }

  /* ---------------- 光照 / 材质 / 雾 ---------------- */

  glLightfv(light, name, pointer) {
    this.applyLight(light, name, this.readFloats(pointer, 4));
  }

  glLightf(light, name, value) {
    const number = Number(value) || 0;
    this.applyLight(light, name, [number, number, number, 1]);
  }

  glLightx(light, name, value) {
    this.glLightf(light, name, value / 65536);
  }

  glLightxv(light, name, pointer) {
    this.applyLight(light, name, this.readFixed(pointer, 4));
  }

  applyLight(light, name, values) {
    const slot = this.lights[(light & 0xff)] || this.lights[0];
    if (!slot) return;
    switch (name & 0xffff) {
      case GL_AMBIENT: slot.ambient = values.slice(0, 4); break;
      case GL_DIFFUSE: slot.diffuse = values.slice(0, 4); break;
      case GL_SPECULAR: slot.specular = values.slice(0, 4); break;
      case GL_POSITION: {
        // 与 OpenGL 一致：设置时用当前模型视图矩阵变换到眼睛空间。
        slot.position = transform4(this.matrices.modelview, values[0], values[1], values[2], values[3]);
        break;
      }
      default: break;
    }
  }

  glLightModelf(name, value) {
    const number = Number(value) || 0;
    if ((name & 0xffff) === GL_LIGHT_MODEL_AMBIENT) this.lightModelAmbient = [number, number, number, 1];
  }

  glLightModelfv(name, pointer) {
    const values = this.readFloats(pointer, 4);
    if ((name & 0xffff) === GL_LIGHT_MODEL_AMBIENT) this.lightModelAmbient = values.slice(0, 4);
  }

  glLightModelx(name, value) {
    this.glLightModelf(name, value / 65536);
  }

  glLightModelxv(name, pointer) {
    const values = this.readFixed(pointer, 4);
    if ((name & 0xffff) === GL_LIGHT_MODEL_AMBIENT) this.lightModelAmbient = values.slice(0, 4);
  }

  glMaterialfv(face, name, pointer) {
    void face;
    const values = this.readFloats(pointer, 4);
    switch (name & 0xffff) {
      case GL_AMBIENT: this.material.ambient = values.slice(0, 4); break;
      case GL_DIFFUSE: this.material.diffuse = values.slice(0, 4); break;
      case GL_SPECULAR: this.material.specular = values.slice(0, 4); break;
      case GL_EMISSION: this.material.emission = values.slice(0, 4); break;
      case GL_SHININESS: this.material.shininess = values[0]; break;
      default: break;
    }
  }

  glMaterialf(face, name, value) {
    if ((name & 0xffff) === GL_SHININESS) this.material.shininess = Number(value) || 0;
    void face;
  }

  glMaterialx(face, name, value) {
    this.glMaterialf(face, name, value / 65536);
  }

  glMaterialxv(face, name, pointer) {
    const values = this.readFixed(pointer, 4);
    switch (name & 0xffff) {
      case GL_AMBIENT: this.material.ambient = values.slice(0, 4); break;
      case GL_DIFFUSE: this.material.diffuse = values.slice(0, 4); break;
      case GL_SPECULAR: this.material.specular = values.slice(0, 4); break;
      case GL_EMISSION: this.material.emission = values.slice(0, 4); break;
      case GL_SHININESS: this.material.shininess = values[0]; break;
      default: break;
    }
  }

  glFogf(name, value) {
    const number = Number(value) || 0;
    switch (name & 0xffff) {
      case GL_FOG_MODE: this.fog.mode = number | 0; break;
      case GL_FOG_DENSITY: this.fog.density = number; break;
      case GL_FOG_START: this.fog.start = number; break;
      case GL_FOG_END: this.fog.end = number; break;
      case GL_FOG_COLOR: this.fog.color = [number, number, number, 1]; break;
      default: break;
    }
  }

  glFogx(name, value) {
    this.glFogf(name, value / 65536);
  }

  glFogfv(name, pointer) {
    const values = this.readFloats(pointer, 4);
    if ((name & 0xffff) === GL_FOG_COLOR) this.fog.color = values.slice(0, 4);
    else if ((name & 0xffff) === GL_FOG_MODE) this.fog.mode = values[0] | 0;
  }

  glFogxv(name, pointer) {
    const values = this.readFixed(pointer, 4);
    if ((name & 0xffff) === GL_FOG_COLOR) this.fog.color = values.slice(0, 4);
  }

  glPointParameterf() {}
  glPointParameterfv() {}
  glPointParameterx() {}
  glPointParameterxv() {}

  /* ---------------- 查询 ---------------- */

  glGetError() {
    const error = this.lastError;
    this.lastError = GL_NO_ERROR;
    return error;
  }

  glGetString(name) {
    switch (name & 0xffff) {
      case GL_STRING_VENDOR: return 'apk.js';
      case GL_STRING_RENDERER: return 'apk.js Software GLES Rasterizer';
      case GL_STRING_VERSION: return 'OpenGL ES-CM 1.1 apk.js';
      case GL_STRING_EXTENSIONS: return 'GL_OES_texture_npot GL_OES_draw_texture GL_OES_fixed_point';
      default: return 'apk.js';
    }
  }

  glGetIntegerv(name, pointer) {
    const values = this.getParameterValues(name);
    if (!pointer || !this.memory) return values;
    values.forEach((value, index) => this.memory.writeU32(pointer + index * 4, value >>> 0));
    return values;
  }

  glGetFloatv(name, pointer) {
    const values = this.getParameterValues(name).map((value) => Number(value) || 0);
    if (!pointer || !this.memory) return values;
    values.forEach((value, index) => this.memory.writeF32(pointer + index * 4, value));
    return values;
  }

  glGetFixedv(name, pointer) {
    const values = this.getParameterValues(name).map((value) => Math.round((Number(value) || 0) * 65536));
    if (!pointer || !this.memory) return values;
    values.forEach((value, index) => this.memory.writeU32(pointer + index * 4, value >>> 0));
    return values;
  }

  glGetTexParameteriv() {}
  glGetTexParameterfv() {}
  glGetTexParameterxv() {}

  getParameterValues(name) {
    switch (name & 0xffff) {
      case GL_VIEWPORT: return this.viewport.slice();
      case GL_SCISSOR_BOX: return this.scissor.slice();
      case GL_MAX_TEXTURE_SIZE: return [2048];
      case GL_MAX_VIEWPORT_DIMS: return [4096, 4096];
      case GL_DEPTH_BITS: return [24];
      case GL_RED_BITS: return [8];
      case GL_GREEN_BITS: return [8];
      case GL_BLUE_BITS: return [8];
      case GL_ALPHA_BITS: return [8];
      case GL_STENCIL_BITS: return [8];
      case GL_SAMPLES: return [0];
      default: return [0];
    }
  }

  glReadPixels(x, y, width, height, format, type, pointer) {
    const w = Math.max(0, width | 0);
    const h = Math.max(0, height | 0);
    const channels = readFormatChannels(format);
    const bytes = typeBytes(type);
    if (!pointer || !this.memory) return;
    const out = new Uint8Array(w * h * channels * bytes);
    const view = new DataView(out.buffer);
    for (let row = 0; row < h; row++) {
      for (let column = 0; column < w; column++) {
        const sx = x + column;
        const sy = y + row;
        const inside = sx >= 0 && sx < this.width && sy >= 0 && sy < this.height;
        const source = inside ? (sy * this.width + sx) * 4 : -1;
        const target = (row * w + column) * channels * bytes;
        const r = inside ? this.colorBuffer[source] : 0;
        const g = inside ? this.colorBuffer[source + 1] : 0;
        const b = inside ? this.colorBuffer[source + 2] : 0;
        const a = inside ? this.colorBuffer[source + 3] : 0;
        if (type === GL_FLOAT) {
          const values = [r / 255, g / 255, b / 255, a / 255];
          for (let c = 0; c < channels; c++) view.setFloat32(target + c * 4, values[c], true);
          continue;
        }
        const values = [{ 0x1908: [r, g, b, a], 0x1907: [r, g, b], 0x1909: [r], 0x190a: [r, a], 0x1906: [a] }[format & 0xffff] || [r, g, b, a]][0];
        for (let c = 0; c < channels; c++) {
          const value = Math.max(0, Math.min(255, values[c] ?? 0));
          if (bytes === 1) out[target + c] = value;
          else if (bytes === 2) view.setUint16(target + c * 2, value * 257, true);
          else view.setUint32(target + c * 4, value * 0x01010101, true);
        }
      }
    }
    this.memory.writeBytes(pointer, out);
  }

  glFinish() {}
  glFlush() {}

  /* ---------------- 绘制 ---------------- */

  glDrawArrays(mode, first, count) {
    const total = Math.max(0, count | 0);
    if (!total) return;
    const start = Math.max(0, first | 0);
    this.drawVertices(mode | 0, this.collectVertices(start, total, null));
  }

  glDrawElements(mode, count, type, pointer) {
    const total = Math.max(0, count | 0);
    if (!total) return;
    const indices = this.readIndices(pointer >>> 0, total, type | 0);
    if (!indices.length) return;
    const maxIndex = indices.reduce((max, value) => (value > max ? value : max), 0);
    const vertices = this.collectVertices(0, maxIndex + 1, indices);
    this.drawVertices(mode | 0, vertices);
  }

  readIndices(address, count, type) {
    if (!address || !this.memory) return [];
    const bytes = typeBytes(type);
    const raw = this.memory.readBytes(address, count * bytes);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      if (type === GL_UNSIGNED_BYTE) indices[i] = raw[i];
      else if (type === GL_UNSIGNED_SHORT) indices[i] = view.getUint16(i * 2, true);
      else indices[i] = view.getUint32(i * 4, true);
    }
    return indices;
  }

  /**
   * 取出顶点属性并完成固定管线变换，返回带裁剪空间的顶点。
   * indices 为 null 时表示顺序绘制（first/count 已展开）。
   */
  collectVertices(first, count, indices) {
    const vertexPointer = this.clientArrays.vertex;
    const positions = this.readAttribute(vertexPointer, first, count, 3, false);
    const colorPointer = this.clientArrays.color;
    const useColor = this.clientEnabled.has(GL_COLOR_ARRAY) && colorPointer;
    const colors = useColor ? this.readAttribute(colorPointer, first, count, 4, true) : null;
    const normalPointer = this.clientArrays.normal;
    const useNormal = this.clientEnabled.has(GL_NORMAL_ARRAY) && normalPointer;
    const normals = useNormal ? this.readAttribute(normalPointer, first, count, 3, false) : null;
    const texcoordPointer = this.clientArrays.texcoord;
    const useTexcoord = this.clientEnabled.has(GL_TEXTURE_COORD_ARRAY) && texcoordPointer;
    const texcoords = useTexcoord ? this.readAttribute(texcoordPointer, first, count, 2, false) : null;

    const modelview = this.matrices.modelview;
    const projection = this.matrices.projection;
    const lighting = this.capEnabled(GL_LIGHTING);
    const fog = this.capEnabled(GL_FOG);
    const vertices = new Array(indices ? indices.length : count);
    for (let slot = 0; slot < vertices.length; slot++) {
      const local = indices ? indices[slot] : slot;
      const px = positions ? positions[local * 3] : 0;
      const py = positions ? positions[local * 3 + 1] : 0;
      const pz = positions ? positions[local * 3 + 2] : 0;
      const eye = transform4(modelview, px, py, pz, 1);
      let color = colors
        ? [colors[local * 4], colors[local * 4 + 1], colors[local * 4 + 2], colors[local * 4 + 3]]
        : this.currentColor.slice();
      if (lighting) {
        const normal = normals
          ? normalize3([normals[local * 3], normals[local * 3 + 1], normals[local * 3 + 2]])
          : normalize3(this.currentNormal);
        color = this.shadeColor(normal, [eye[0], eye[1], eye[2]], color);
      }
      let fogFactor = 1;
      // 雾坐标取视点到顶点的距离：地平面这类大面积几何在固定深度上横跨整个
      // 屏幕，若只按 |z_eye| 算，同一屏行上左右两侧的雾浓度完全相同，镜头横向
      // 移动时雾也不变；按到视点的实际距离算，雾才会随离镜头的远近单调增加。
      if (fog) fogFactor = this.fogFactor(Math.hypot(eye[0], eye[1], eye[2]));
      const clip = transform4(projection, eye[0], eye[1], eye[2], eye[3]);
      vertices[slot] = {
        x: clip[0],
        y: clip[1],
        z: clip[2],
        w: clip[3],
        r: color[0],
        g: color[1],
        b: color[2],
        a: color[3],
        u: texcoords ? texcoords[local * 2] : this.currentTexCoord[0],
        v: texcoords ? texcoords[local * 2 + 1] : this.currentTexCoord[1],
        fog: fogFactor,
        flat: [color[0], color[1], color[2], color[3]],
      };
    }
    return vertices;
  }

  /** 计算固定管线光照颜色（环境 + 漫反射，支持颜色材质）。 */
  shadeColor(normal, eyePosition, vertexColor) {
    const colorMaterial = this.capEnabled(GL_COLOR_MATERIAL);
    const ambient = colorMaterial ? vertexColor : this.material.ambient;
    const diffuse = colorMaterial ? vertexColor : this.material.diffuse;
    let r = this.material.emission[0] + ambient[0] * this.lightModelAmbient[0] + diffuse[0] * this.lightModelAmbient[0];
    let g = this.material.emission[1] + ambient[1] * this.lightModelAmbient[1] + diffuse[1] * this.lightModelAmbient[1];
    let b = this.material.emission[2] + ambient[2] * this.lightModelAmbient[2] + diffuse[2] * this.lightModelAmbient[2];
    for (const light of this.lights) {
      const position = light.position;
      const directional = Math.abs(position[3]) < 1e-6;
      let direction = directional
        ? normalize3([-position[0], -position[1], -position[2]])
        : normalize3([position[0] - eyePosition[0], position[1] - eyePosition[1], position[2] - eyePosition[2]]);
      if (!directional) {
        const distance = Math.hypot(position[0] - eyePosition[0], position[1] - eyePosition[1], position[2] - eyePosition[2]) || 1;
        direction = [direction[0], direction[1], direction[2]];
        void distance;
      }
      const lambert = Math.max(0, dot3(normal, direction));
      r += diffuse[0] * light.diffuse[0] * lambert + ambient[0] * light.ambient[0];
      g += diffuse[1] * light.diffuse[1] * lambert + ambient[1] * light.ambient[1];
      b += diffuse[2] * light.diffuse[2] * lambert + ambient[2] * light.ambient[2];
    }
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(vertexColor[3])];
  }

  fogFactor(distance) {
    const fog = this.fog;
    if (fog.mode === GL_FOG_EXP) return clamp01(Math.exp(-fog.density * distance));
    if (fog.mode === GL_FOG_EXP2) return clamp01(Math.exp(-Math.pow(fog.density * distance, 2)));
    const span = (fog.end - fog.start) || 1;
    return clamp01((fog.end - distance) / span);
  }

  /** 读取顶点属性数组（原生内存指针）。 */
  readAttribute(pointer, first, count, components, normalize) {
    if (!pointer) return null;
    const size = pointer.size || components;
    const values = new Float32Array(count * components);
    if (!this.memory || !pointer.address) return values;
    const bytes = typeBytes(pointer.type);
    const stride = pointer.stride || size * bytes;
    const span = count > 0 ? (count - 1) * stride + size * bytes : 0;
    const raw = this.memory.readBytes(pointer.address + first * stride, span);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const read = (offset) => {
      switch (pointer.type) {
        case GL_BYTE: return view.getInt8(offset);
        case GL_UNSIGNED_BYTE: return normalize ? view.getUint8(offset) / 255 : view.getUint8(offset);
        case GL_SHORT: return view.getInt16(offset, true);
        case GL_UNSIGNED_SHORT: return normalize ? view.getUint16(offset, true) / 65535 : view.getUint16(offset, true);
        case GL_INT: return view.getInt32(offset, true);
        case GL_UNSIGNED_INT: return view.getUint32(offset, true);
        case GL_FIXED: return view.getInt32(offset, true) / 65536;
        case GL_FLOAT:
        default: return view.getFloat32(offset, true);
      }
    };
    for (let i = 0; i < count; i++) {
      const base = i * stride;
      for (let c = 0; c < components; c++) {
        const component = c < size ? read(base + c * bytes) : c === 3 ? 1 : 0;
        values[i * components + c] = component;
      }
    }
    return values;
  }

  glDrawTexiOES(x, y, z, width, height) {
    this.drawTextureRect(x, y, z, width, height);
  }

  glDrawTexfOES(x, y, z, width, height) {
    this.drawTextureRect(x, y, z, width, height);
  }

  glDrawTexxOES(x, y, z, width, height) {
    this.drawTextureRect(x / 65536, y / 65536, z / 65536, width / 65536, height / 65536);
  }

  glDrawTexsOES(x, y, z, width, height) {
    this.drawTextureRect(x | 0, y | 0, z | 0, width | 0, height | 0);
  }

  glDrawTexfvOES(pointer) {
    const values = this.readFloats(pointer, 5);
    this.drawTextureRect(values[0], values[1], values[2], values[3], values[4]);
  }

  glDrawTexivOES(pointer) {
    const values = this.readInts(pointer, 5);
    this.drawTextureRect(values[0], values[1], values[2], values[3], values[4]);
  }

  glDrawTexxvOES(pointer) {
    const values = this.readInts(pointer, 5);
    this.drawTextureRect(values[0] / 65536, values[1] / 65536, values[2] / 65536, values[3] / 65536, values[4] / 65536);
  }

  glDrawTexsvOES(pointer) {
    const values = this.readInts(pointer, 5);
    this.drawTextureRect(values[0], values[1], values[2], values[3], values[4]);
  }

  /** glDrawTexiOES：直接用当前纹理铺一个像素矩形（原点在左下）。 */
  drawTextureRect(x, y, z, width, height) {
    void z;
    const texture = this.textures.get(this.boundTexture);
    const w = Math.round(width);
    const h = Math.round(height);
    if (!texture?.pixels || !w || !h) return;
    const left = Math.round(x);
    const bottom = Math.round(y);
    const [scissorX, scissorY, scissorW, scissorH] = this.capEnabled(GL_SCISSOR_TEST)
      ? this.scissor
      : [0, 0, this.width, this.height];
    const x0 = Math.max(0, left, scissorX);
    const x1 = Math.min(this.width, left + w, scissorX + scissorW);
    const y0 = Math.max(0, bottom, scissorY);
    const y1 = Math.min(this.height, bottom + h, scissorY + scissorH);
    const blend = this.capEnabled(GL_BLEND);
    for (let py = y0; py < y1; py++) {
      const v = (py - bottom) / h;
      for (let px = x0; px < x1; px++) {
        const u = (px - left) / w;
        const texel = this.sampleTexture(texture, u, v);
        const offset = (py * this.width + px) * 4;
        if (blend) {
          this.blendPixel(offset, texel[0] * 255, texel[1] * 255, texel[2] * 255, texel[3] * 255);
        } else {
          this.colorBuffer[offset] = texel[0] * 255;
          this.colorBuffer[offset + 1] = texel[1] * 255;
          this.colorBuffer[offset + 2] = texel[2] * 255;
          this.colorBuffer[offset + 3] = texel[3] * 255;
        }
        this.stats.pixels += 1;
      }
    }
    this.stats.drawCalls += 1;
    this.dirty = true;
  }

  /** 按图元类型装配并光栅化。 */
  drawVertices(mode, vertices) {
    if (!vertices?.length) return;
    this.stats.drawCalls += 1;
    if (mode === GL_TRIANGLES) {
      for (let i = 0; i + 2 < vertices.length; i += 3) this.rasterizeTriangle(vertices[i], vertices[i + 1], vertices[i + 2]);
    } else if (mode === GL_TRIANGLE_STRIP) {
      for (let i = 0; i + 2 < vertices.length; i++) {
        if (i % 2 === 0) this.rasterizeTriangle(vertices[i], vertices[i + 1], vertices[i + 2]);
        else this.rasterizeTriangle(vertices[i + 1], vertices[i], vertices[i + 2]);
      }
    } else if (mode === GL_TRIANGLE_FAN) {
      for (let i = 1; i + 1 < vertices.length; i++) this.rasterizeTriangle(vertices[0], vertices[i], vertices[i + 1]);
    } else if (mode === GL_LINES) {
      for (let i = 0; i + 1 < vertices.length; i += 2) this.rasterizeLine(vertices[i], vertices[i + 1]);
    } else if (mode === GL_LINE_STRIP) {
      for (let i = 0; i + 1 < vertices.length; i++) this.rasterizeLine(vertices[i], vertices[i + 1]);
    } else if (mode === GL_LINE_LOOP) {
      for (let i = 0; i < vertices.length; i++) this.rasterizeLine(vertices[i], vertices[(i + 1) % vertices.length]);
    } else if (mode === GL_POINTS) {
      for (const vertex of vertices) this.rasterizePoint(vertex);
    }
    this.dirty = true;
  }

  /**
   * 近/远/左右/上下裁剪面裁剪（Sutherland-Hodgman），裁剪后再做透视除法。
   */
  clipTriangle(a, b, c) {
    // 绝大多数三角形整个落在裁剪体内，直接原样返回：Sutherland-Hodgman 每裁一个
    // 平面都要重建一遍多边形数组，完全是白花的分配与遍历。
    if (insideFrustum(a) && insideFrustum(b) && insideFrustum(c)) return [a, b, c];
    let polygon = [a, b, c];
    // 近平面必须最先裁：它保证剩下的顶点 w >= near，之后各平面裁出来的
    // 插值顶点都不会落在 w≈0 上。若先按 w>0 裁，交点 w 只有 1e-6，
    // 换算成屏幕坐标是 ±1e9 像素、深度是 ±1e6，深度插值会被这个巨大顶点
    // 拉偏（几十万像素的三角形铺满全屏且深度整体前移），把后面的几何全挡掉。
    const planes = [
      (v) => v.z + v.w,
      (v) => v.w - 1e-6,
      (v) => v.x + v.w,
      (v) => v.w - v.x,
      (v) => v.y + v.w,
      (v) => v.w - v.y,
      (v) => v.w - v.z,
    ];
    for (const plane of planes) {
      if (polygon.length < 3) return [];
      const output = [];
      for (let i = 0; i < polygon.length; i++) {
        const current = polygon[i];
        const next = polygon[(i + 1) % polygon.length];
        const dCurrent = plane(current);
        const dNext = plane(next);
        if (dCurrent >= 0) output.push(current);
        if ((dCurrent >= 0) !== (dNext >= 0)) {
          const t = dCurrent / (dCurrent - dNext);
          output.push(lerpVertex(current, next, t));
        }
      }
      polygon = output;
    }
    return polygon;
  }

  rasterizeTriangle(v0, v1, v2) {
    const polygon = this.clipTriangle(v0, v1, v2);
    if (polygon.length < 3) return;
    for (let i = 1; i + 1 < polygon.length; i++) this.fillTriangle(polygon[0], polygon[i], polygon[i + 1], v0);
  }

  screenVertex(vertex) {
    const w = vertex.w || 1e-6;
    const invW = 1 / w;
    const ndcX = vertex.x * invW;
    const ndcY = vertex.y * invW;
    const ndcZ = vertex.z * invW;
    const [vx, vy, vw, vh] = this.viewport;
    const depth = this.depthRange[0] + (ndcZ * 0.5 + 0.5) * (this.depthRange[1] - this.depthRange[0]);
    return {
      x: vx + (ndcX * 0.5 + 0.5) * vw,
      y: vy + (ndcY * 0.5 + 0.5) * vh,
      z: depth,
      invW,
      // 透视正确插值：属性先乘 1/w。
      r: vertex.r * invW,
      g: vertex.g * invW,
      b: vertex.b * invW,
      a: vertex.a * invW,
      u: vertex.u * invW,
      v: vertex.v * invW,
      fog: vertex.fog * invW,
      flat: vertex.flat,
    };
  }

  fillTriangle(p0, p1, p2, flatSource) {
    const a = this.screenVertex(p0);
    const b = this.screenVertex(p1);
    const c = this.screenVertex(p2);
    let area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (!Number.isFinite(area) || Math.abs(area) < 1e-9) return;
    const counterClockwise = area > 0;
    const frontFacing = this.frontFace === GL_CCW ? counterClockwise : !counterClockwise;
    if (this.capEnabled(GL_CULL_FACE)) {
      const cullFront = this.cullFaceMode === GL_FRONT || this.cullFaceMode === GL_FRONT_AND_BACK;
      const cullBack = this.cullFaceMode === GL_BACK || this.cullFaceMode === GL_FRONT_AND_BACK;
      if ((frontFacing && cullFront) || (!frontFacing && cullBack)) return;
    }
    let v0 = a;
    let v1 = b;
    let v2 = c;
    if (area < 0) {
      v1 = c;
      v2 = b;
      area = -area;
    }
    const scissor = this.capEnabled(GL_SCISSOR_TEST) ? this.scissor : null;
    const minX = Math.max(0, scissor ? scissor[0] : 0, Math.floor(Math.min(v0.x, v1.x, v2.x)));
    const maxX = Math.min(
      this.width - 1,
      scissor ? scissor[0] + scissor[2] - 1 : this.width - 1,
      Math.ceil(Math.max(v0.x, v1.x, v2.x)),
    );
    const minY = Math.max(0, scissor ? scissor[1] : 0, Math.floor(Math.min(v0.y, v1.y, v2.y)));
    const maxY = Math.min(
      this.height - 1,
      scissor ? scissor[1] + scissor[3] - 1 : this.height - 1,
      Math.ceil(Math.max(v0.y, v1.y, v2.y)),
    );
    if (minX > maxX || minY > maxY) return;
    const texture = this.capEnabled(GL_TEXTURE_2D) ? this.textures.get(this.boundTexture) : null;
    const textured = !!(texture && texture.pixels);
    const depthTest = this.capEnabled(GL_DEPTH_TEST);
    const blend = this.capEnabled(GL_BLEND);
    const alphaTest = this.capEnabled(GL_ALPHA_TEST);
    const fog = this.capEnabled(GL_FOG);
    const useFlat = this.shadeModel === GL_FLAT;
    this.stats.triangles += 1;
    // 内层循环是整条渲染管线最热的路径：所有属性在屏幕空间里都是 x 的线性函数，
    // 因此逐行先算出左端点，再按常量步进累加，省掉每像素三次除法与十余次乘法。
    const invArea = 1 / area;
    // 边函数 e_i(px, py) = A_i*px + B_i*py + C_i，w_i = e_i / area（area 已取正）。
    const A0 = v1.y - v2.y;
    const B0 = v2.x - v1.x;
    const C0 = v1.x * v2.y - v2.x * v1.y;
    const A1 = v2.y - v0.y;
    const B1 = v0.x - v2.x;
    const C1 = v2.x * v0.y - v0.x * v2.y;
    const A2 = v0.y - v1.y;
    const B2 = v1.x - v0.x;
    const C2 = v0.x * v1.y - v1.x * v0.y;
    // 内层判定用的是 w >= -1e-7，这里换成同样尺度的边函数阈值。
    const eps = 1e-7 * area;
    const dw0 = A0 * invArea;
    const dw1 = A1 * invArea;
    const stepZ = dw0 * (v0.z - v2.z) + dw1 * (v1.z - v2.z);
    const stepInvW = dw0 * (v0.invW - v2.invW) + dw1 * (v1.invW - v2.invW);
    const stepR = dw0 * (v0.r - v2.r) + dw1 * (v1.r - v2.r);
    const stepG = dw0 * (v0.g - v2.g) + dw1 * (v1.g - v2.g);
    const stepB = dw0 * (v0.b - v2.b) + dw1 * (v1.b - v2.b);
    const stepA = dw0 * (v0.a - v2.a) + dw1 * (v1.a - v2.a);
    const stepU = dw0 * (v0.u - v2.u) + dw1 * (v1.u - v2.u);
    const stepV = dw0 * (v0.v - v2.v) + dw1 * (v1.v - v2.v);
    const stepFog = dw0 * (v0.fog - v2.fog) + dw1 * (v1.fog - v2.fog);
    const deltaZ0 = v0.z - v2.z;
    const deltaZ1 = v1.z - v2.z;
    const deltaW0 = v0.invW - v2.invW;
    const deltaW1 = v1.invW - v2.invW;
    const deltaR0 = v0.r - v2.r;
    const deltaR1 = v1.r - v2.r;
    const deltaG0 = v0.g - v2.g;
    const deltaG1 = v1.g - v2.g;
    const deltaB0 = v0.b - v2.b;
    const deltaB1 = v1.b - v2.b;
    const deltaA0 = v0.a - v2.a;
    const deltaA1 = v1.a - v2.a;
    const deltaU0 = v0.u - v2.u;
    const deltaU1 = v1.u - v2.u;
    const deltaV0 = v0.v - v2.v;
    const deltaV1 = v1.v - v2.v;
    const deltaFog0 = v0.fog - v2.fog;
    const deltaFog1 = v1.fog - v2.fog;
    const buf = this.colorBuffer;
    const depth = this.depthBuffer;
    const depthFunc = this.depthFunc;
    const depthMask = this.depthMask;
    const bufferWidth = this.width;
    const fogR = this.fog.color[0];
    const fogG = this.fog.color[1];
    const fogB = this.fog.color[2];
    const texEnv = this.texEnvMode;
    const alphaFunc = this.alphaFunc;
    const alphaRef = this.alphaRef;
    const flatR = useFlat ? flatSource.r : 0;
    const flatG = useFlat ? flatSource.g : 0;
    const flatB = useFlat ? flatSource.b : 0;
    const flatA = useFlat ? flatSource.a : 0;
    // 贴图参数在循环外取好、采样算式直接内联：每像素少一次方法调用和多次
    // this.xxx 读取，避免 V8 在热循环里反复去优化（实测每像素几十纳秒）。
    const texWidth = textured ? texture.width : 0;
    const texHeight = textured ? texture.height : 0;
    const texPixels = textured ? texture.pixels : null;
    const texLinear = textured && texture.magFilter !== GL_NEAREST;
    const texClampS = textured && texture.wrapS === GL_CLAMP_TO_EDGE;
    const texClampT = textured && texture.wrapT === GL_CLAMP_TO_EDGE;
    const inv255 = 1 / 255;
    let painted = 0;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      const rowOffset = y * bufferWidth;
      // 每个 w_i >= 0 都是对 px 的单侧约束：先解出行内区间，避免在包围盒里空转。
      let lo = -Infinity;
      let hi = Infinity;
      let rowEmpty = false;
      const limit = (A, bEdge) => {
        if (A > 0) {
          const bound = (-eps - bEdge) / A;
          if (bound > lo) lo = bound;
        } else if (A < 0) {
          const bound = (-eps - bEdge) / A;
          if (bound < hi) hi = bound;
        } else if (bEdge < -eps) {
          rowEmpty = true;
        }
      };
      limit(A0, B0 * py + C0);
      limit(A1, B1 * py + C1);
      limit(A2, B2 * py + C2);
      if (rowEmpty) continue;
      const xStart = Math.max(minX, Math.floor(lo - 0.5));
      const xEnd = Math.min(maxX, Math.ceil(hi - 0.5) + 1);
      if (xStart > xEnd) continue;
      const px0 = xStart + 0.5;
      let w0 = (A0 * px0 + B0 * py + C0) * invArea;
      let w1 = (A1 * px0 + B1 * py + C1) * invArea;
      let z = v2.z + w0 * deltaZ0 + w1 * deltaZ1;
      let invW = v2.invW + w0 * deltaW0 + w1 * deltaW1;
      let red = v2.r + w0 * deltaR0 + w1 * deltaR1;
      let green = v2.g + w0 * deltaG0 + w1 * deltaG1;
      let blue = v2.b + w0 * deltaB0 + w1 * deltaB1;
      let alpha = v2.a + w0 * deltaA0 + w1 * deltaA1;
      let tu = v2.u + w0 * deltaU0 + w1 * deltaU1;
      let tv = v2.v + w0 * deltaV0 + w1 * deltaV1;
      let fogAcc = v2.fog + w0 * deltaFog0 + w1 * deltaFog1;
      for (
        let x = xStart;
        x <= xEnd;
        x++, w0 += dw0, w1 += dw1, z += stepZ, invW += stepInvW,
        red += stepR, green += stepG, blue += stepB, alpha += stepA,
        tu += stepU, tv += stepV, fogAcc += stepFog
      ) {
        if (w0 < -1e-7 || w1 < -1e-7 || 1 - w0 - w1 < -1e-7) continue;
        const index = rowOffset + x;
        if (depthTest && !compareDepth(depthFunc, z, depth[index])) continue;
        const perspective = invW ? 1 / invW : 0;
        let cr = red * perspective;
        let cg = green * perspective;
        let cb = blue * perspective;
        let ca = alpha * perspective;
        if (useFlat) {
          cr = flatR;
          cg = flatG;
          cb = flatB;
          ca = flatA;
        }
        if (textured) {
          let u = tu * perspective;
          let v = tv * perspective;
          if (texClampS) u = u < 0 ? 0 : u > 1 ? 1 : u;
          else u -= Math.floor(u);
          if (texClampT) v = v < 0 ? 0 : v > 1 ? 1 : v;
          else v -= Math.floor(v);
          let tr;
          let tg;
          let tb;
          let ta;
          if (texLinear) {
            const fx = u * texWidth - 0.5;
            const fy = v * texHeight - 0.5;
            const ix = Math.floor(fx);
            const iy = Math.floor(fy);
            const tx = fx - ix;
            const ty = fy - iy;
            const ix0 = ix < 0 ? 0 : ix > texWidth - 1 ? texWidth - 1 : ix;
            const ix1 = ix + 1 < 0 ? 0 : ix + 1 > texWidth - 1 ? texWidth - 1 : ix + 1;
            const iy0 = iy < 0 ? 0 : iy > texHeight - 1 ? texHeight - 1 : iy;
            const iy1 = iy + 1 < 0 ? 0 : iy + 1 > texHeight - 1 ? texHeight - 1 : iy + 1;
            const o00 = (iy0 * texWidth + ix0) * 4;
            const o10 = (iy0 * texWidth + ix1) * 4;
            const o01 = (iy1 * texWidth + ix0) * 4;
            const o11 = (iy1 * texWidth + ix1) * 4;
            const wx = 1 - tx;
            const wy = 1 - ty;
            tr = ((texPixels[o00] * wx + texPixels[o10] * tx) * wy + (texPixels[o01] * wx + texPixels[o11] * tx) * ty) * inv255;
            tg = ((texPixels[o00 + 1] * wx + texPixels[o10 + 1] * tx) * wy + (texPixels[o01 + 1] * wx + texPixels[o11 + 1] * tx) * ty) * inv255;
            tb = ((texPixels[o00 + 2] * wx + texPixels[o10 + 2] * tx) * wy + (texPixels[o01 + 2] * wx + texPixels[o11 + 2] * tx) * ty) * inv255;
            ta = ((texPixels[o00 + 3] * wx + texPixels[o10 + 3] * tx) * wy + (texPixels[o01 + 3] * wx + texPixels[o11 + 3] * tx) * ty) * inv255;
          } else {
            const ix = Math.min(texWidth - 1, Math.max(0, u * texWidth | 0));
            const iy = Math.min(texHeight - 1, Math.max(0, v * texHeight | 0));
            const o = (iy * texWidth + ix) * 4;
            tr = texPixels[o] * inv255;
            tg = texPixels[o + 1] * inv255;
            tb = texPixels[o + 2] * inv255;
            ta = texPixels[o + 3] * inv255;
          }
          if (texEnv === GL_REPLACE) {
            cr = tr; cg = tg; cb = tb; ca = ta;
          } else if (texEnv === GL_DECAL) {
            cr = cr * (1 - ta) + tr * ta;
            cg = cg * (1 - ta) + tg * ta;
            cb = cb * (1 - ta) + tb * ta;
          } else if (texEnv === GL_ADD) {
            cr += tr; cg += tg; cb += tb; ca *= ta;
          } else {
            cr *= tr; cg *= tg; cb *= tb; ca *= ta;
          }
        }
        if (alphaTest && !compareAlpha(alphaFunc, ca, alphaRef)) continue;
        if (fog) {
          const factor = fogAcc * perspective;
          cr = cr * factor + fogR * (1 - factor);
          cg = cg * factor + fogG * (1 - factor);
          cb = cb * factor + fogB * (1 - factor);
        }
        if (depthMask && depthTest) depth[index] = z;
        const offset = index * 4;
        const outR = (cr < 0 ? 0 : cr > 1 ? 1 : cr) * 255;
        const outG = (cg < 0 ? 0 : cg > 1 ? 1 : cg) * 255;
        const outB = (cb < 0 ? 0 : cb > 1 ? 1 : cb) * 255;
        const outA = (ca < 0 ? 0 : ca > 1 ? 1 : ca) * 255;
        if (blend) this.blendPixel(offset, outR, outG, outB, outA);
        else {
          buf[offset] = outR;
          buf[offset + 1] = outG;
          buf[offset + 2] = outB;
          buf[offset + 3] = outA;
        }
        painted += 1;
      }
    }
    this.stats.pixels += painted;
  }

  rasterizeLine(a, b) {
    const p0 = this.screenVertex(a);
    const p1 = this.screenVertex(b);
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(p1.x - p0.x), Math.abs(p1.y - p0.y))));
    const depthTest = this.capEnabled(GL_DEPTH_TEST);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(p0.x + (p1.x - p0.x) * t);
      const y = Math.round(p0.y + (p1.y - p0.y) * t);
      if (x < 0 || x >= this.width || y < 0 || y >= this.height) continue;
      const index = y * this.width + x;
      const z = p0.z + (p1.z - p0.z) * t;
      if (depthTest && !compareDepth(this.depthFunc, z, this.depthBuffer[index])) continue;
      if (depthTest && this.depthMask) this.depthBuffer[index] = z;
      const offset = index * 4;
      if (this.capEnabled(GL_BLEND)) this.blendPixel(offset, p0.r * 255, p0.g * 255, p0.b * 255, p0.a * 255);
      else {
        this.colorBuffer[offset] = p0.r * 255;
        this.colorBuffer[offset + 1] = p0.g * 255;
        this.colorBuffer[offset + 2] = p0.b * 255;
        this.colorBuffer[offset + 3] = p0.a * 255;
      }
    }
    this.stats.pixels += steps;
  }

  rasterizePoint(vertex) {
    const point = this.screenVertex(vertex);
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    const index = y * this.width + x;
    if (this.capEnabled(GL_DEPTH_TEST) && !compareDepth(this.depthFunc, point.z, this.depthBuffer[index])) return;
    if (this.capEnabled(GL_DEPTH_TEST) && this.depthMask) this.depthBuffer[index] = point.z;
    const offset = index * 4;
    if (this.capEnabled(GL_BLEND)) this.blendPixel(offset, point.r * 255, point.g * 255, point.b * 255, point.a * 255);
    else {
      this.colorBuffer[offset] = point.r * 255;
      this.colorBuffer[offset + 1] = point.g * 255;
      this.colorBuffer[offset + 2] = point.b * 255;
      this.colorBuffer[offset + 3] = point.a * 255;
    }
  }

  blendPixel(offset, r, g, b, a) {
    const sr = clamp01(r / 255) * 255;
    const sg = clamp01(g / 255) * 255;
    const sb = clamp01(b / 255) * 255;
    const sa = clamp01(a / 255);
    const dr = this.colorBuffer[offset];
    const dg = this.colorBuffer[offset + 1];
    const db = this.colorBuffer[offset + 2];
    const da = this.colorBuffer[offset + 3] / 255;
    const [fr, fg, fb, fa] = blendFactor(this.blendSrc, sr, sg, sb, sa, dr, dg, db, da);
    const [br, bg, bb, ba] = blendFactor(this.blendDst, sr, sg, sb, sa, dr, dg, db, da);
    this.colorBuffer[offset] = sr * fr + dr * br;
    this.colorBuffer[offset + 1] = sg * fg + dg * bg;
    this.colorBuffer[offset + 2] = sb * fb + db * bb;
    this.colorBuffer[offset + 3] = (sa * fa + da * ba) * 255;
  }

  /**
   * 采样贴图，结果写进复用的 this._texel（0..1 浮点 RGBA），返回该数组。
   * 光栅化内层循环每像素都会调用，因此不做任何分配。
   */
  sampleTexture(texture, u, v) {
    const out = this._texel;
    const { width, height, pixels } = texture;
    if (!pixels || !width || !height) {
      out[0] = 1; out[1] = 1; out[2] = 1; out[3] = 1;
      return out;
    }
    let x;
    let y;
    if (texture.magFilter === GL_NEAREST) {
      x = Math.floor(this.wrapCoord(texture.wrapS, u) * width);
      y = Math.floor(this.wrapCoord(texture.wrapT, v) * height);
      x = Math.min(width - 1, Math.max(0, x));
      y = Math.min(height - 1, Math.max(0, y));
      const offset = (y * width + x) * 4;
      out[0] = pixels[offset] / 255;
      out[1] = pixels[offset + 1] / 255;
      out[2] = pixels[offset + 2] / 255;
      out[3] = pixels[offset + 3] / 255;
      return out;
    }
    const fx = this.wrapCoord(texture.wrapS, u) * width - 0.5;
    const fy = this.wrapCoord(texture.wrapT, v) * height - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const ix0 = Math.min(width - 1, Math.max(0, x0));
    const ix1 = Math.min(width - 1, Math.max(0, x0 + 1));
    const iy0 = Math.min(height - 1, Math.max(0, y0));
    const iy1 = Math.min(height - 1, Math.max(0, y0 + 1));
    const o00 = (iy0 * width + ix0) * 4;
    const o10 = (iy0 * width + ix1) * 4;
    const o01 = (iy1 * width + ix0) * 4;
    const o11 = (iy1 * width + ix1) * 4;
    const wx = 1 - tx;
    const wy = 1 - ty;
    for (let i = 0; i < 4; i++) {
      const top = pixels[o00 + i] * wx + pixels[o10 + i] * tx;
      const bottom = pixels[o01 + i] * wx + pixels[o11 + i] * tx;
      out[i] = (top * wy + bottom * ty) / 255;
    }
    return out;
  }

  wrapCoord(mode, value) {
    if (mode === GL_CLAMP_TO_EDGE) return clamp01(value);
    return value - Math.floor(value);
  }

  /* ---------------- 原生内存读取 ---------------- */

  readFloats(pointer, count) {
    if (!pointer || !this.memory) return new Array(count).fill(0);
    const values = new Array(count);
    for (let i = 0; i < count; i++) values[i] = this.memory.readF32(pointer + i * 4);
    return values;
  }

  readFixed(pointer, count) {
    if (!pointer || !this.memory) return new Array(count).fill(0);
    const values = new Array(count);
    for (let i = 0; i < count; i++) values[i] = this.memory.readI32(pointer + i * 4) / 65536;
    return values;
  }

  readInts(pointer, count) {
    if (!pointer || !this.memory) return new Array(count).fill(0);
    const values = new Array(count);
    for (let i = 0; i < count; i++) values[i] = this.memory.readU32(pointer + i * 4);
    return values;
  }

  /* ---------------- 呈现 ---------------- */

  /** 输出为自上而下的 RGBA 字节（WebGL/Canvas 方向）。 */
  toRgba() {
    const { width, height, colorBuffer } = this;
    const out = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const source = ((height - 1 - y) * width) * 4;
      out.set(colorBuffer.subarray(source, source + width * 4), y * width * 4);
    }
    return out;
  }

  /** 把帧缓冲画到一个 Canvas 2D context 上（node-canvas 或浏览器 canvas 均可）。 */
  presentTo(canvas) {
    const context = canvas?.getContext?.('2d');
    if (!context) return false;
    if (canvas.width !== this.width) canvas.width = this.width;
    if (canvas.height !== this.height) canvas.height = this.height;
    const image = context.createImageData(this.width, this.height);
    image.data.set(this.toRgba());
    context.putImageData(image, 0, 0);
    this.stats.frames += 1;
    for (const presenter of this.presenters) {
      try { presenter(this, canvas); } catch (_error) { /* 呈现回调不影响渲染 */ }
    }
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* 辅助函数                                                             */
/* ------------------------------------------------------------------ */

function typeBytes(type) {
  switch (type) {
    case GL_BYTE:
    case GL_UNSIGNED_BYTE: return 1;
    case GL_SHORT:
    case GL_UNSIGNED_SHORT: return 2;
    case GL_INT:
    case GL_UNSIGNED_INT:
    case GL_FLOAT:
    case GL_FIXED:
    default: return 4;
  }
}

function textureChannels(format) {
  switch (format) {
    case 0x1907: return 3; // RGB
    case 0x1909: return 1; // LUMINANCE
    case 0x190a: return 2; // LUMINANCE_ALPHA
    case 0x1906: return 1; // ALPHA
    default: return 4;     // RGBA
  }
}

function readFormatChannels(format) {
  switch (format) {
    case 0x1907: return 3;
    case 0x1909:
    case 0x1906:
    case 0x1902: return 1;
    case 0x190a: return 2;
    default: return 4;
  }
}

function compareDepth(func, incoming, stored) {
  switch (func) {
    case GL_NEVER: return false;
    case GL_LESS: return incoming < stored;
    case GL_EQUAL: return Math.abs(incoming - stored) < 1e-7;
    case GL_LEQUAL: return incoming <= stored;
    case GL_GREATER: return incoming > stored;
    case GL_NOTEQUAL: return Math.abs(incoming - stored) >= 1e-7;
    case GL_GEQUAL: return incoming >= stored;
    case GL_ALWAYS: return true;
    default: return incoming < stored;
  }
}

function compareAlpha(func, alpha, reference) {
  switch (func) {
    case GL_NEVER: return false;
    case GL_LESS: return alpha < reference;
    case GL_EQUAL: return Math.abs(alpha - reference) < 1e-6;
    case GL_LEQUAL: return alpha <= reference;
    case GL_GREATER: return alpha > reference;
    case GL_NOTEQUAL: return Math.abs(alpha - reference) >= 1e-6;
    case GL_GEQUAL: return alpha >= reference;
    case GL_ALWAYS:
    default: return true;
  }
}

function blendFactor(factor, sr, sg, sb, sa, dr, dg, db, da) {
  switch (factor) {
    case GL_ZERO: return [0, 0, 0, 0];
    case GL_ONE: return [1, 1, 1, 1];
    case GL_SRC_COLOR: return [sr / 255, sg / 255, sb / 255, sa];
    case GL_ONE_MINUS_SRC_COLOR: return [1 - sr / 255, 1 - sg / 255, 1 - sb / 255, 1 - sa];
    case GL_SRC_ALPHA: return [sa, sa, sa, sa];
    case GL_ONE_MINUS_SRC_ALPHA: return [1 - sa, 1 - sa, 1 - sa, 1 - sa];
    case GL_DST_ALPHA: return [da, da, da, da];
    case GL_ONE_MINUS_DST_ALPHA: return [1 - da, 1 - da, 1 - da, 1 - da];
    case GL_DST_COLOR: return [dr / 255, dg / 255, db / 255, da];
    case GL_ONE_MINUS_DST_COLOR: return [1 - dr / 255, 1 - dg / 255, 1 - db / 255, 1 - da];
    case GL_SRC_ALPHA_SATURATE: {
      const value = Math.min(sa, 1 - da);
      return [value, value, value, 1];
    }
    default: return [1, 1, 1, 1];
  }
}

/** 顶点是否完全落在六个裁剪面以内（w > 0 与近/远/左右/上下平面）。 */
function insideFrustum(v) {
  return v.w - 1e-6 >= 0 && v.z + v.w >= 0 && v.w - v.z >= 0
    && v.x + v.w >= 0 && v.w - v.x >= 0 && v.y + v.w >= 0 && v.w - v.y >= 0;
}

function lerpVertex(a, b, t) {
  const mix = (x, y) => x + (y - x) * t;
  return {
    x: mix(a.x, b.x),
    y: mix(a.y, b.y),
    z: mix(a.z, b.z),
    w: mix(a.w, b.w),
    r: mix(a.r, b.r),
    g: mix(a.g, b.g),
    b: mix(a.b, b.b),
    a: mix(a.a, b.a),
    u: mix(a.u, b.u),
    v: mix(a.v, b.v),
    fog: mix(a.fog, b.fog),
    flat: a.flat,
  };
}
