import { NativeClassDef } from '../runtime/class-registry.js';
import { floatBitsToNumber, numberToFloatBits, toInt, toLong } from '../runtime/values.js';
import { SoftwareGles } from '../native/gles.js';
import { View } from './view.js';
import {
  bufferTypedArray,
  isNioBuffer,
  nioPeer,
  readBufferValueAt,
  readBufferValues,
  writeBufferValues,
} from './nio.js';

function nativeDef(descriptor, options) {
  return new NativeClassDef(descriptor, options);
}

const EGL_SUCCESS = 0x3000;
const EGL_DEFAULT_DISPLAY = null;

const EGL_DISPLAY = 'Ljavax/microedition/khronos/egl/EGLDisplay;';
const EGL_CONFIG = 'Ljavax/microedition/khronos/egl/EGLConfig;';
const EGL_CONTEXT = 'Ljavax/microedition/khronos/egl/EGLContext;';
const EGL_SURFACE = 'Ljavax/microedition/khronos/egl/EGLSurface;';
const GL10_DESCRIPTOR = 'Ljavax/microedition/khronos/opengles/GL10;';

/* ------------------------------------------------------------------ */
/* OpenGL ES 常量                                                      */
/* ------------------------------------------------------------------ */

const GL_TEXTURE_2D = 0x0de1;
const GL_MODELVIEW = 0x1700;
const GL_PROJECTION = 0x1701;
const GL_TEXTURE = 0x1702;
const GL_VERTEX_ARRAY = 0x8074;
const GL_NORMAL_ARRAY = 0x8075;
const GL_COLOR_ARRAY = 0x8076;
const GL_TEXTURE_COORD_ARRAY = 0x8078;
const GL_DEPTH_TEST = 0x0b71;
const GL_BLEND = 0x0be2;
const GL_CULL_FACE = 0x0b44;
const GL_LIGHTING = 0x0b50;
const GL_FOG = 0x0b60;
const GL_ALPHA_TEST = 0x0bc0;
const GL_COLOR_MATERIAL = 0x0b57;
const GL_SCISSOR_TEST = 0x0c11;
const GL_STENCIL_TEST = 0x0b90;
const GL_FLOAT = 0x1406;
const GL_FIXED = 0x140c;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_UNSIGNED_INT = 0x1405;
const GL_LIGHT0 = 0x4000;
const GL_LIGHT1 = 0x4001;
const GL_POSITION = 0x1203;
const GL_AMBIENT = 0x1200;
const GL_DIFFUSE = 0x1201;
const GL_SPECULAR = 0x1202;
const GL_EMISSION = 0x1600;
const GL_SHININESS = 0x1601;
const GL_LIGHT_MODEL_AMBIENT = 0x0b53;
const GL_FOG_MODE = 0x0b65;
const GL_FOG_DENSITY = 0x0b62;
const GL_FOG_START = 0x0b63;
const GL_FOG_END = 0x0b64;
const GL_FOG_COLOR = 0x0b66;
const GL_FOG_EXP = 0x0800;
const GL_FOG_EXP2 = 0x0801;
const GL_FOG_LINEAR = 0x2601;
const GL_LINEAR = 0x2601;
const GL_NEVER = 0x0200;
const GL_LESS = 0x0201;
const GL_EQUAL = 0x0202;
const GL_LEQUAL = 0x0203;
const GL_GREATER = 0x0204;
const GL_NOTEQUAL = 0x0205;
const GL_GEQUAL = 0x0206;
const GL_ALWAYS = 0x0207;
const GL_TEXTURE_ENV = 0x2300;
const GL_TEXTURE_ENV_MODE = 0x2200;
const GL_MODULATE = 0x2100;
const GL_DECAL = 0x2101;
const GL_REPLACE = 0x1e01;
const GL_ADD = 0x0104;
const GL_COMPILE_STATUS = 0x8b81;
const GL_LINK_STATUS = 0x8b82;
const GL_VALIDATE_STATUS = 0x8b83;
const GL_DELETE_STATUS = 0x8b80;
const GL_INFO_LOG_LENGTH = 0x8b84;
const GL_SHADER_TYPE = 0x8b4f;
const GL_ACTIVE_UNIFORMS = 0x8b86;
const GL_ACTIVE_ATTRIBUTES = 0x8b89;
const GL_ATTACHED_SHADERS = 0x8b85;
const GL_VIEWPORT = 0x0ba2;
const GL_SCISSOR_BOX = 0x0c10;
const GL_FRAMEBUFFER_COMPLETE = 0x8cd5;
const GL_RGBA = 0x1908;

/** glReadPixels 的 format 通道数与 type 字节数（用于分配回读数组）。 */
const READ_FORMAT_CHANNELS = {
  0x1908: 4, // GL_RGBA
  0x1907: 3, // GL_RGB
  0x190a: 2, // GL_LUMINANCE_ALPHA
  0x1909: 1, // GL_LUMINANCE
  0x1906: 1, // GL_ALPHA
  0x1902: 1, // GL_DEPTH_COMPONENT
  0x1901: 1, // GL_STENCIL_INDEX
};
const READ_TYPE_BYTES = {
  0x1401: 1, // GL_UNSIGNED_BYTE
  0x1403: 2, // GL_UNSIGNED_SHORT
  0x1405: 4, // GL_UNSIGNED_INT
  0x1406: 4, // GL_FLOAT
  0x8d61: 2, // GL_HALF_FLOAT
};

/* ------------------------------------------------------------------ */
/* 4x4 矩阵（列主序，与 android.opengl.Matrix 一致）                   */
/* ------------------------------------------------------------------ */

const IDENTITY4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function identityMatrix() {
  return IDENTITY4.slice();
}

function multiply4(a, b) {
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

function multiplyVec4(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
    m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
  ];
}

function translationMatrix(x, y, z) {
  const m = identityMatrix();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

function scaleMatrix(x, y, z) {
  const m = identityMatrix();
  m[0] = x;
  m[5] = y;
  m[10] = z;
  return m;
}

function rotationMatrix(angleDegrees, x, y, z) {
  const length = Math.hypot(x, y, z) || 1;
  const nx = x / length;
  const ny = y / length;
  const nz = z / length;
  const radians = (angleDegrees * Math.PI) / 180;
  const s = Math.sin(radians);
  const c = Math.cos(radians);
  const t = 1 - c;
  return [
    nx * nx * t + c, ny * nx * t + nz * s, nx * nz * t - ny * s, 0,
    nx * ny * t - nz * s, ny * ny * t + c, ny * nz * t + nx * s, 0,
    nx * nz * t + ny * s, ny * nz * t - nx * s, nz * nz * t + c, 0,
    0, 0, 0, 1,
  ];
}

function frustumMatrix(left, right, bottom, top, near, far) {
  const m = new Array(16).fill(0);
  m[0] = (2 * near) / (right - left);
  m[5] = (2 * near) / (top - bottom);
  m[8] = (right + left) / (right - left);
  m[9] = (top + bottom) / (top - bottom);
  m[10] = -(far + near) / (far - near);
  m[11] = -1;
  m[14] = (-2 * far * near) / (far - near);
  return m;
}

function orthoMatrix(left, right, bottom, top, near, far) {
  const m = identityMatrix();
  m[0] = 2 / (right - left);
  m[5] = 2 / (top - bottom);
  m[10] = -2 / (far - near);
  m[12] = -(right + left) / (right - left);
  m[13] = -(top + bottom) / (top - bottom);
  m[14] = -(far + near) / (far - near);
  return m;
}

function perspectiveMatrix(fovy, aspect, near, far) {
  const f = 1 / Math.tan((fovy * Math.PI) / 360);
  const m = new Array(16).fill(0);
  m[0] = f / (aspect || 1);
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

function lookAtMatrix(eyeX, eyeY, eyeZ, centerX, centerY, centerZ, upX, upY, upZ) {
  let fx = centerX - eyeX;
  let fy = centerY - eyeY;
  let fz = centerZ - eyeZ;
  let length = Math.hypot(fx, fy, fz) || 1;
  fx /= length;
  fy /= length;
  fz /= length;
  let sx = fy * upZ - fz * upY;
  let sy = fz * upX - fx * upZ;
  let sz = fx * upY - fy * upX;
  length = Math.hypot(sx, sy, sz) || 1;
  sx /= length;
  sy /= length;
  sz /= length;
  const ux = sy * fz - sz * fy;
  const uy = sz * fx - sx * fz;
  const uz = sx * fy - sy * fx;
  return [
    sx, ux, -fx, 0,
    sy, uy, -fy, 0,
    sz, uz, -fz, 0,
    -(sx * eyeX + sy * eyeY + sz * eyeZ),
    -(ux * eyeX + uy * eyeY + uz * eyeZ),
    fx * eyeX + fy * eyeY + fz * eyeZ,
    1,
  ];
}

function transpose4(m) {
  const out = new Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) out[column * 4 + row] = m[row * 4 + column];
  }
  return out;
}

function invert4(m) {
  const out = new Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return identityMatrix();
  det = 1 / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/* ------------------------------------------------------------------ */
/* 参数读取 / 输出写回                                                 */
/* ------------------------------------------------------------------ */

function arrayLength(array) {
  if (!array) return 0;
  if (Array.isArray(array.$data)) return array.$data.length;
  if (Array.isArray(array)) return array.length;
  return nioPeer(array)?.capacity ?? 0;
}

function writeIntArray(array, index, value) {
  if (!array) return;
  if (Array.isArray(array.$data)) {
    array.$data[index] = value | 0;
    return;
  }
  if (array?.$peer?.kind === 'buffer') writeBufferValues(array, [value | 0], index);
  else if (Array.isArray(array)) array[index] = value | 0;
}

function writeFloatArray(array, index, value) {
  if (!array) return;
  if (Array.isArray(array.$data)) {
    array.$data[index] = numberToFloatBits(Number(value) || 0);
    return;
  }
  if (array?.$peer?.kind === 'buffer') writeBufferValues(array, [Number(value) || 0], index);
  else if (Array.isArray(array)) array[index] = Number(value) || 0;
}

function writeObjectArray(array, index, value) {
  if (!array) return;
  if (Array.isArray(array.$data)) array.$data[index] = value;
  else if (Array.isArray(array)) array[index] = value;
}

function writeIntOutput(output, values) {
  if (!output) return;
  if (Array.isArray(output.$data)) {
    const count = Math.min(output.$data.length, values.length);
    for (let i = 0; i < count; i++) output.$data[i] = values[i] | 0;
    return;
  }
  if (Array.isArray(output.$peer?.data)) {
    const count = Math.min(output.$peer.data.length, values.length);
    for (let i = 0; i < count; i++) output.$peer.data[i] = values[i] | 0;
    return;
  }
  if (output?.$peer?.kind === 'buffer') {
    writeBufferValues(output, values.map((value) => value | 0));
    return;
  }
  if (Array.isArray(output)) {
    const count = Math.min(output.length, values.length);
    for (let i = 0; i < count; i++) output[i] = values[i] | 0;
  }
}

function writeFloatOutput(output, values) {
  if (!output) return;
  if (Array.isArray(output.$data)) {
    const count = Math.min(output.$data.length, values.length);
    for (let i = 0; i < count; i++) output.$data[i] = numberToFloatBits(Number(values[i]) || 0);
    return;
  }
  if (Array.isArray(output.$peer?.data)) {
    const count = Math.min(output.$peer.data.length, values.length);
    for (let i = 0; i < count; i++) output.$peer.data[i] = Number(values[i]) || 0;
    return;
  }
  if (output?.$peer?.kind === 'buffer') {
    writeBufferValues(output, values.map((value) => Number(value) || 0));
    return;
  }
  if (Array.isArray(output)) {
    const count = Math.min(output.length, values.length);
    for (let i = 0; i < count; i++) output[i] = Number(values[i]) || 0;
  }
}

function readFloatArrayArg(array, offset, count) {
  return readBufferValues(array, count, offset | 0).map((value) => Number(value) || 0);
}

function readFloatBufferArg(buffer, offset, count) {
  const peer = nioPeer(buffer);
  if (peer) return readBufferValues(peer, count, (offset | 0) + peer.position);
  return readBufferValues(buffer, count, offset | 0);
}

/** 把 Java 数组 / NIO Buffer 转成 WebGL 能接受的类型化数组。 */
function typedArrayOf(source) {
  if (!source) return null;
  if (isNioBuffer(source)) return bufferTypedArray(source);
  const data = Array.isArray(source.$data) ? source.$data : (Array.isArray(source) ? source : null);
  if (!data) return null;
  const type = source.$type || '';
  if (type === '[F') {
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = floatBitsToNumber(data[i]);
    return out;
  }
  if (type === '[I') return Int32Array.from(data);
  if (type === '[B') return Uint8Array.from(data.map((value) => toInt(value) & 0xff));
  if (type === '[S') return Int16Array.from(data.map((value) => (toInt(value) & 0xffff) << 16 >> 16));
  if (type === '[Z') return Uint8Array.from(data.map((value) => (value ? 1 : 0)));
  return Float32Array.from(data.map((value) => Number(value) || 0));
}

/** 按 glTexImage2D 的 type 参数选择像素数据容器。 */
function pixelDataOf(source, type) {
  if (!source) return null;
  if (type === 0x1406) {
    const peer = nioPeer(source);
    if (peer) {
      const values = readBufferValues(peer, peer.limit - peer.position, peer.position);
      return Float32Array.from(values.map((value) => Number(value) || 0));
    }
    return typedArrayOf(source);
  }
  if (type === 0x8363 || type === 0x8033 || type === 0x8034 || type === 0x8368) {
    const peer = nioPeer(source);
    if (peer) {
      const count = Math.max(0, peer.limit - peer.position);
      const out = new Uint16Array(count);
      for (let i = 0; i < count; i++) out[i] = readBufferValueAt(peer, peer.position + i) & 0xffff;
      return out;
    }
    return typedArrayOf(source);
  }
  const peer = nioPeer(source);
  if (peer) {
    const count = Math.max(0, peer.limit - peer.position);
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) out[i] = readBufferValueAt(peer, peer.position + i) & 0xff;
    return out;
  }
  return typedArrayOf(source);
}

const GL_STRINGS = {
  0x1f00: 'apk.js',
  0x1f01: 'apk.js WebGL Renderer',
  0x1f02: 'OpenGL ES 3.2 apk.js',
  0x8b8c: 'OpenGL ES GLSL ES 3.20',
  0x1f03: 'GL_EXT_debug_marker GL_OES_texture_npot',
};

/* ------------------------------------------------------------------ */
/* GL 上下文                                                           */
/* ------------------------------------------------------------------ */

function readWebGlCanvas(vm, options) {
  const factory = vm?.glContextFactory;
  if (typeof factory === 'function') {
    try {
      const created = factory({
        vm,
        width: options.width | 0,
        height: options.height | 0,
        clientVersion: options.clientVersion | 0,
      });
      if (!created) return null;
      if (typeof created.getParameter === 'function') {
        return { gl: created, canvas: created.canvas || null, isWebGL2: !!created.__webgl2 };
      }
      return { gl: created.gl || null, canvas: created.canvas || null, isWebGL2: !!created.isWebGL2 };
    } catch (_error) {
      void _error;
      return null;
    }
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, options.width | 0);
    canvas.height = Math.max(1, options.height | 0);
    const attributes = {
      alpha: true,
      antialias: false,
      depth: true,
      stencil: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    };
    const gl =
      canvas.getContext('webgl2', attributes) ||
      canvas.getContext('webgl', attributes) ||
      canvas.getContext('experimental-webgl', attributes);
    if (!gl) return null;
    const isWebGL2 =
      typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    return { gl, canvas, isWebGL2 };
  } catch (_error) {
    return null;
  }
}

/**
 * 把 headless-gl 的帧缓冲回读到 2D 画布。
 * 浏览器里的 GL 画布本身就能显示，不需要这条路径；只有 Node 的 headless-gl
 * 由工具打上 `__apkjsBlit` 标记时才回读。
 */
function blitWebGlFrame(state, canvas) {
  const gl = state?.gl;
  if (!gl?.__apkjsBlit) return false;
  const width = gl.drawingBufferWidth | 0;
  const height = gl.drawingBufferHeight | 0;
  if (width <= 0 || height <= 0 || typeof canvas?.getContext !== 'function') return false;
  const context = canvas.getContext('2d');
  if (!context || typeof context.createImageData !== 'function') return false;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  const image = context.createImageData(width, height);
  const stride = width * 4;
  // WebGL 原点在左下角，2D 画布原点在左上角。
  for (let y = 0; y < height; y += 1) {
    const source = (height - 1 - y) * stride;
    image.data.set(pixels.subarray(source, source + stride), y * stride);
  }
  context.putImageData(image, 0, 0);
  return true;
}

/** 新建一个 GL 上下文状态；没有 GPU 时保留完整的 CPU 侧状态。 */
function createGlState(vm, options = {}) {
  const width = Math.max(1, toInt(options.width || vm?.screen?.width || 720));
  const height = Math.max(1, toInt(options.height || vm?.screen?.height || 1520));
  const created = readWebGlCanvas(vm, { ...options, width, height });
  // Node 侧没有 WebGL：用软件光栅器 + node-canvas 承接原生 GL 输出。
  let softwareGles = null;
  let canvas = created?.canvas ?? null;
  if (!created?.gl && vm && typeof vm.glCanvasFactory === 'function') {
    try {
      canvas = vm.glCanvasFactory({ width, height }) || null;
      // 原生 .so 的顶点数组/纹理数据在 NativeRuntime 的内存里，软件光栅器要共享同一块内存。
      // 如果原生库先于本视图初始化过 GL，直接复用它的上下文：否则 attach 换上下文会把
      // 原生设置好的投影矩阵/纹理整体丢掉。
      if (canvas) {
        softwareGles = vm.nativeRuntime?.gles || new SoftwareGles({ width, height, memory: vm.nativeRuntime?.memory || null });
        if (!softwareGles.memory && vm.nativeRuntime) softwareGles.memory = vm.nativeRuntime.memory;
        if (softwareGles.width !== width || softwareGles.height !== height) softwareGles.resize(width, height);
      }
    } catch (_error) {
      void _error;
      canvas = null;
    }
  }
  const state = {
    kind: 'glstate',
    vm,
    gl: created?.gl ?? null,
    canvas,
    softwareGles,
    isWebGL2: !!created?.isWebGL2,
    nextHandle: 1,
    objects: {
      shader: new Map(),
      program: new Map(),
      buffer: new Map(),
      texture: new Map(),
      framebuffer: new Map(),
      renderbuffer: new Map(),
      vertexArray: new Map(),
      sampler: new Map(),
      query: new Map(),
      transformFeedback: new Map(),
    },
    shaderTypes: new Map(),
    shaderSources: new Map(),
    uniformLocations: new Map(),
    uniformLocationIds: new WeakMap(),
    activeUnit: 0,
    boundTextures: new Map(),
    clientBuffers: new Map(),
    matrices: {
      modelView: identityMatrix(),
      projection: identityMatrix(),
      texture: identityMatrix(),
    },
    matrixMode: GL_MODELVIEW,
    matrixStacks: { modelView: [], projection: [], texture: [] },
    currentColor: [1, 1, 1, 1],
    currentNormal: [0, 0, 1],
    clientStates: { vertex: null, color: null, normal: null, texcoord: null },
    enabledClient: new Set(),
    enabledAttribs: new Set(),
    caps: new Set(),
    viewport: [0, 0, width, height],
    scissor: [0, 0, width, height],
    lighting: {
      lightModelAmbient: [0.2, 0.2, 0.2, 1],
      lights: [
        { ambient: [0, 0, 0, 1], diffuse: [1, 1, 1, 1], specular: [1, 1, 1, 1], position: [0, 0, 1, 0] },
        { ambient: [0, 0, 0, 1], diffuse: [0, 0, 0, 1], specular: [0, 0, 0, 1], position: [0, 0, 1, 0] },
      ],
    },
    material: {
      ambient: [0.2, 0.2, 0.2, 1],
      diffuse: [0.8, 0.8, 0.8, 1],
      specular: [0, 0, 0, 1],
      emission: [0, 0, 0, 1],
      shininess: 0,
    },
    fog: {
      mode: GL_FOG_LINEAR,
      color: [0, 0, 0, 1],
      density: 1,
      start: 0,
      end: 1,
    },
    alphaTest: { func: GL_ALWAYS, ref: 0 },
    texEnvMode: GL_MODULATE,
    clearColor: [0, 0, 0, 0],
    ff: null,
    surface: null,
  };
  return state;
}

function ensureGlState(vm) {
  if (!vm) return createGlState(null);
  if (!vm._glState) vm._glState = createGlState(vm);
  return vm._glState;
}

function stateOf(self, vm) {
  if (self?.state) return self.state;
  if (vm?._glState) return vm._glState;
  return ensureGlState(vm);
}

function createGlObject(vm, state) {
  const object = vm.allocateRawObject(GL10_DESCRIPTOR);
  object.$peer = { kind: 'gl', state, vm };
  return object;
}

function glStringOf(name) {
  return GL_STRINGS[toInt(name) & 0xffff] || 'apk.js';
}

function allocateHandle(state) {
  return state.nextHandle++;
}

function ensureWebObject(state, kind, id, creator) {
  const map = state.objects[kind];
  if (id === 0 || id === null || id === undefined) return null;
  let object = map.get(id);
  if (object === undefined) {
    object = state.gl && creator ? creator() : { placeholder: kind, id };
    map.set(id, object);
  }
  return object;
}

function glOf(state) {
  return state?.gl ?? null;
}

function setCapability(state, capability, enabled) {
  const cap = toInt(capability);
  if (enabled) state.caps.add(cap);
  else state.caps.delete(cap);
  const gl = glOf(state);
  if (gl) {
    if (enabled) gl.enable(cap);
    else gl.disable(cap);
  }
}

function clearColorOf(state) {
  return state.clearColor;
}

function glGetStringValue(state, name) {
  const gl = glOf(state);
  const id = toInt(name);
  let driver = '';
  if (gl && typeof gl.getParameter === 'function') {
    try {
      const version = gl.getParameter(0x1f02);
      if (typeof version === 'string') driver = version;
      if (id !== 0x1f02 && id !== 0x8b8c) {
        const value = gl.getParameter(id);
        if (typeof value === 'string') return value;
      }
    } catch (_error) {
      void _error;
    }
  }
  if (id === 0x1f02) return driver ? `OpenGL ES 3.2 apk.js (${driver})` : 'OpenGL ES 3.2 apk.js';
  if (id === 0x8b8c) return 'OpenGL ES GLSL ES 3.20';
  return GL_STRINGS[id & 0xffff] || 'apk.js';
}

function getParameterValues(state, name) {
  const gl = glOf(state);
  if (gl && typeof gl.getParameter === 'function') {
    try {
      const value = gl.getParameter(toInt(name));
      if (typeof value === 'number') return [value];
      if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value);
    } catch (_error) {
      void _error;
    }
  }
  if (toInt(name) === GL_VIEWPORT) return state.viewport.slice();
  if (toInt(name) === GL_SCISSOR_BOX) return state.scissor.slice();
  return [0];
}

function ensureObject(state, kind, id, creator) {
  return ensureWebObject(state, kind, id, creator);
}

function shaderObject(state, id) {
  return ensureObject(state, 'shader', id, () => state.gl.createShader(state.shaderTypes.get(id) || 0x8b31));
}

function programObject(state, id) {
  return ensureObject(state, 'program', id, () => state.gl.createProgram());
}

function bufferObject(state, id) {
  return ensureObject(state, 'buffer', id, () => state.gl.createBuffer());
}

function textureObject(state, id) {
  return ensureObject(state, 'texture', id, () => state.gl.createTexture());
}

function framebufferObject(state, id) {
  return ensureObject(state, 'framebuffer', id, () => state.gl.createFramebuffer());
}

function renderbufferObject(state, id) {
  return ensureObject(state, 'renderbuffer', id, () => state.gl.createRenderbuffer());
}

function vertexArrayObject(state, id) {
  return ensureObject(state, 'vertexArray', id, () => (state.gl.createVertexArray ? state.gl.createVertexArray() : null));
}

function samplerObject(state, id) {
  return ensureObject(state, 'sampler', id, () => (state.gl.createSampler ? state.gl.createSampler() : null));
}

function setShaderSource(state, shaderId, source) {
  const text = String(source ?? '');
  state.shaderSources.set(shaderId, text);
  const gl = glOf(state);
  const object = shaderObject(state, shaderId);
  if (gl && object && typeof gl.shaderSource === 'function') gl.shaderSource(object, text);
}

function getUniformLocationHandle(state, programId, name) {
  const gl = glOf(state);
  const key = String(name ?? '');
  if (!key) return -1;
  const programEntry = state.programsByName?.get(`${programId}:${key}`);
  if (programEntry !== undefined) return programEntry;
  let location = null;
  if (gl) {
    const program = programObject(state, programId);
    if (program) location = gl.getUniformLocation(program, key);
  }
  if (location === null || location === undefined) {
    if (!state.programsByName) state.programsByName = new Map();
    state.programsByName.set(`${programId}:${key}`, -1);
    return -1;
  }
  let id = state.uniformLocationIds.get(location);
  if (id === undefined) {
    id = allocateHandle(state);
    state.uniformLocationIds.set(location, id);
  }
  state.uniformLocations.set(id, { location, programId });
  if (!state.programsByName) state.programsByName = new Map();
  state.programsByName.set(`${programId}:${key}`, id);
  return id;
}

function resolveUniformLocation(state, id) {
  return state.uniformLocations.get(toInt(id))?.location ?? null;
}

function makeClientBuffer(state, peer) {
  const gl = glOf(state);
  if (!gl) return null;
  let entry = state.clientBuffers.get(peer);
  if (!entry) {
    entry = { buffer: gl.createBuffer() };
    state.clientBuffers.set(peer, entry);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer);
  const data = bufferTypedArray(peer);
  if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  return entry.buffer;
}

function uploadElementBuffer(state, source) {
  const gl = glOf(state);
  if (!gl) return null;
  const data = typedArrayOf(source);
  if (!data) return null;
  let entry = state.elementBuffer;
  if (!entry) {
    entry = gl.createBuffer();
    state.elementBuffer = entry;
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, entry);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  return entry;
}

function uniformFloatValues(source, count) {
  const peer = nioPeer(source);
  if (peer) return readBufferValues(peer, count, peer.position);
  return readBufferValues(source, count, 0);
}

function uniformIntValues(source, count) {
  const peer = nioPeer(source);
  if (peer) return readBufferValues(peer, count, peer.position);
  return readBufferValues(source, count, 0);
}

function uniformMatrix(state, location, count, transpose, source, size) {
  const gl = glOf(state);
  const loc = resolveUniformLocation(state, location);
  if (!gl || !loc) return;
  const total = (count | 0) * size * size || size * size;
  const values = uniformFloatValues(source, total);
  const floats = new Float32Array(values);
  let data = floats;
  if (transpose) {
    data = new Float32Array(total);
    for (let m = 0; m < Math.max(1, count | 0); m++) {
      const base = m * size * size;
      for (let column = 0; column < size; column++) {
        for (let row = 0; row < size; row++) {
          data[base + column * size + row] = floats[base + row * size + column];
        }
      }
    }
  }
  if (size === 2 && gl.uniformMatrix2fv) gl.uniformMatrix2fv(loc, false, data);
  else if (size === 3 && gl.uniformMatrix3fv) gl.uniformMatrix3fv(loc, false, data);
  else if (size === 4 && gl.uniformMatrix4fv) gl.uniformMatrix4fv(loc, false, data);
}

function uniformArrayFloats(state, location, count, source, components) {
  const gl = glOf(state);
  const loc = resolveUniformLocation(state, location);
  if (!gl || !loc) return;
  const total = (toInt(count) || 1) * components;
  const data = new Float32Array(uniformFloatValues(source, total));
  const method = gl[`uniform${components}fv`];
  if (method) method.call(gl, loc, data);
}

function uniformArrayInts(state, location, count, source, components) {
  const gl = glOf(state);
  const loc = resolveUniformLocation(state, location);
  if (!gl || !loc) return;
  const total = (toInt(count) || 1) * components;
  const data = new Int32Array(uniformIntValues(source, total).map((value) => toInt(value)));
  const method = gl[`uniform${components}iv`];
  if (method) method.call(gl, loc, data);
}

function uniformArrayUints(state, location, count, source, components) {
  const gl = glOf(state);
  const loc = resolveUniformLocation(state, location);
  if (!gl || !loc) return;
  const total = (toInt(count) || 1) * components;
  const data = new Uint32Array(uniformIntValues(source, total).map((value) => toInt(value) >>> 0));
  const method = gl[`uniform${components}uiv`];
  if (method) method.call(gl, loc, data);
}

function uniformMatrixNxM(state, location, count, transpose, source, rows, columns = rows) {
  const gl = glOf(state);
  const loc = resolveUniformLocation(state, location);
  if (!gl || !loc) return;
  const total = Math.max(1, toInt(count)) * rows * columns;
  const floats = uniformFloatValues(source, total);
  let data = new Float32Array(floats);
  if (transpose) {
    data = new Float32Array(total);
    for (let m = 0; m < Math.max(1, toInt(count)); m++) {
      const base = m * rows * columns;
      for (let column = 0; column < columns; column++) {
        for (let row = 0; row < rows; row++) {
          data[base + column * rows + row] = floats[base + row * columns + column];
        }
      }
    }
  }
  const method = gl[`uniformMatrix${rows}x${columns}fv`] || gl[`uniformMatrix${rows}fv`];
  if (method) method.call(gl, loc, false, data);
}

function writeBufferOrArrayFloat(target, values) {
  if (target?.$peer?.kind === 'buffer') {
    writeBufferValues(target, values.map((value) => Number(value) || 0), target.$peer.position);
    return;
  }
  writeFloatOutput(target, values);
}

function glValues(value) {
  if (typeof value === 'number' || typeof value === 'bigint') return [value];
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value, (item) => Number(item));
  return [];
}

function fillLongBuffer(target, values) {
  if (!target) return;
  if (target.$peer?.kind === 'buffer') {
    writeBufferValues(target, values.map((value) => BigInt(value)), target.$peer.position);
    return;
  }
  const data = Array.isArray(target.$data) ? target.$data : Array.isArray(target.$peer?.data) ? target.$peer.data : null;
  if (!data) return;
  const count = Math.min(data.length, values.length);
  for (let i = 0; i < count; i++) data[i] = BigInt(values[i]);
}

function activeUniformBlock(state, program, blockIndex) {
  const gl = glOf(state);
  const object = programObject(state, toInt(program));
  if (!gl || !object || !gl.getActiveUniformBlockName) return null;
  try {
    return gl.getActiveUniformBlockName(object, toInt(blockIndex)) ?? null;
  } catch (_error) {
    void _error;
    return null;
  }
}

function transformFeedbackInfo(state, program, index) {
  const gl = glOf(state);
  const object = programObject(state, toInt(program));
  if (!gl || !object || !gl.getTransformFeedbackVarying) return null;
  try {
    return gl.getTransformFeedbackVarying(object, toInt(index)) ?? null;
  } catch (_error) {
    void _error;
    return null;
  }
}

function bindTextureObject(state, target, id) {
  const gl = glOf(state);
  if (!state.boundTextures.has(state.activeUnit)) state.boundTextures.set(state.activeUnit, new Map());
  state.boundTextures.get(state.activeUnit).set(toInt(target), toInt(id));
  if (!gl) return;
  const object = toInt(id) === 0 ? null : textureObject(state, toInt(id));
  gl.bindTexture(toInt(target), object);
}

const GLES_METHODS = {
  /* ---- 基础状态 ---- */
  'glGetString(I)Ljava/lang/String;': (_self, [name], vm) => glGetStringValue(stateOf(null, vm), name),
  'glGetError()I': (_self, _args, vm) => {
    const gl = glOf(stateOf(null, vm));
    return gl && typeof gl.getError === 'function' ? toInt(gl.getError()) : 0;
  },
  'glClear(I)V': (_self, [mask], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.clear(toInt(mask));
  },
  'glClearColor(FFFF)V': (_self, [r, g, b, a], vm) => {
    const state = stateOf(null, vm);
    state.clearColor = [Number(r) || 0, Number(g) || 0, Number(b) || 0, Number(a) || 0];
    const gl = glOf(state);
    if (gl) gl.clearColor(state.clearColor[0], state.clearColor[1], state.clearColor[2], state.clearColor[3]);
  },
  'glClearDepthf(F)V': (_self, [depth], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.clearDepth(Number(depth) || 0);
  },
  'glClearStencil(I)V': (_self, [value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.clearStencil(toInt(value));
  },
  'glViewport(IIII)V': (_self, [x, y, width, height], vm) => {
    const state = stateOf(null, vm);
    state.viewport = [toInt(x), toInt(y), toInt(width), toInt(height)];
    const gl = glOf(state);
    if (gl) gl.viewport(state.viewport[0], state.viewport[1], state.viewport[2], state.viewport[3]);
  },
  'glScissor(IIII)V': (_self, [x, y, width, height], vm) => {
    const state = stateOf(null, vm);
    state.scissor = [toInt(x), toInt(y), toInt(width), toInt(height)];
    const gl = glOf(state);
    if (gl) gl.scissor(state.scissor[0], state.scissor[1], state.scissor[2], state.scissor[3]);
  },
  'glEnable(I)V': (_self, [capability], vm) => setCapability(stateOf(null, vm), capability, true),
  'glDisable(I)V': (_self, [capability], vm) => setCapability(stateOf(null, vm), capability, false),
  'glBlendFunc(II)V': (_self, [source, destination], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.blendFunc(toInt(source), toInt(destination));
  },
  'glBlendFuncSeparate(IIII)V': (_self, [sr, dr, sa, da], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.blendFuncSeparate) gl.blendFuncSeparate(toInt(sr), toInt(dr), toInt(sa), toInt(da));
  },
  'glBlendEquation(I)V': (_self, [mode], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.blendEquation(toInt(mode));
  },
  'glBlendEquationSeparate(II)V': (_self, [rgb, alpha], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.blendEquationSeparate) gl.blendEquationSeparate(toInt(rgb), toInt(alpha));
  },
  'glBlendColor(FFFF)V': (_self, [r, g, b, a], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.blendColor(Number(r) || 0, Number(g) || 0, Number(b) || 0, Number(a) || 0);
  },
  'glDepthFunc(I)V': (_self, [func], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.depthFunc(toInt(func));
  },
  'glDepthMask(Z)V': (_self, [flag], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.depthMask(!!flag);
  },
  'glDepthRangef(FF)V': (_self, [near, far], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.depthRange(Number(near) || 0, Number(far) || 0);
  },
  'glColorMask(ZZZZ)V': (_self, [r, g, b, a], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.colorMask(!!r, !!g, !!b, !!a);
  },
  'glCullFace(I)V': (_self, [mode], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.cullFace(toInt(mode));
  },
  'glFrontFace(I)V': (_self, [mode], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.frontFace(toInt(mode));
  },
  'glLineWidth(F)V': (_self, [width], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.lineWidth(Number(width) || 1);
  },
  'glPolygonOffset(FF)V': (_self, [factor, units], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.polygonOffset(Number(factor) || 0, Number(units) || 0);
  },
  'glPixelStorei(II)V': (_self, [pname, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.pixelStorei(toInt(pname), toInt(value));
  },
  'glHint(II)V': (_self, [target, mode], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.hint(toInt(target), toInt(mode));
  },
  'glFinish()V': (_self, _args, vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && typeof gl.finish === 'function') gl.finish();
  },
  'glFlush()V': (_self, _args, vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && typeof gl.flush === 'function') gl.flush();
  },
  'glStencilFunc(III)V': (_self, [func, reference, mask], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.stencilFunc(toInt(func), toInt(reference), toInt(mask) >>> 0);
  },
  'glStencilFuncSeparate(IIII)V': (_self, [face, func, reference, mask], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.stencilFuncSeparate) gl.stencilFuncSeparate(toInt(face), toInt(func), toInt(reference), toInt(mask) >>> 0);
  },
  'glStencilMask(I)V': (_self, [mask], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.stencilMask(toInt(mask) >>> 0);
  },
  'glStencilMaskSeparate(II)V': (_self, [face, mask], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.stencilMaskSeparate) gl.stencilMaskSeparate(toInt(face), toInt(mask) >>> 0);
  },
  'glStencilOp(III)V': (_self, [fail, depthFail, depthPass], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.stencilOp(toInt(fail), toInt(depthFail), toInt(depthPass));
  },
  'glStencilOpSeparate(IIII)V': (_self, [face, fail, depthFail, depthPass], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.stencilOpSeparate) gl.stencilOpSeparate(toInt(face), toInt(fail), toInt(depthFail), toInt(depthPass));
  },
  'glSampleCoverage(FZ)V': (_self, [value, invert], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.sampleCoverage) gl.sampleCoverage(Number(value) || 0, !!invert);
  },

  /* ---- Shader / Program ---- */
  'glCreateShader(I)I': (_self, [type], vm) => {
    const state = stateOf(null, vm);
    const id = allocateHandle(state);
    state.shaderTypes.set(id, toInt(type));
    shaderObject(state, id);
    return id;
  },
  'glCreateProgram()I': (_self, _args, vm) => {
    const state = stateOf(null, vm);
    const id = allocateHandle(state);
    programObject(state, id);
    return id;
  },
  'glShaderSource(ILjava/lang/String;)V': (_self, [shader, source], vm) => {
    setShaderSource(stateOf(null, vm), toInt(shader), source);
  },
  'glShaderSource(II[Ljava/lang/String;[I)V': (_self, [shader, count, strings, offsets], vm) => {
    const total = Math.min(toInt(count), arrayLength(strings));
    const parts = [];
    const starts = Array.isArray(offsets?.$data) ? offsets.$data : [];
    for (let i = 0; i < total; i++) {
      const text = String(strings.$data?.[i] ?? '');
      parts.push(text.slice(starts[i] | 0));
    }
    setShaderSource(stateOf(null, vm), toInt(shader), parts.join(''));
  },
  'glCompileShader(I)V': (_self, [shader], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = shaderObject(state, toInt(shader));
    if (gl && object) gl.compileShader(object);
  },
  'glAttachShader(II)V': (_self, [program, shader], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const programObjectRef = programObject(state, toInt(program));
    const shaderObjectRef = shaderObject(state, toInt(shader));
    if (programObjectRef && shaderObjectRef) gl.attachShader(programObjectRef, shaderObjectRef);
  },
  'glDetachShader(II)V': (_self, [program, shader], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const programObjectRef = programObject(state, toInt(program));
    const shaderObjectRef = shaderObject(state, toInt(shader));
    if (programObjectRef && shaderObjectRef) gl.detachShader(programObjectRef, shaderObjectRef);
  },
  'glLinkProgram(I)V': (_self, [program], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (gl && object) gl.linkProgram(object);
  },
  'glUseProgram(I)V': (_self, [program], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(program);
    gl.useProgram(id === 0 ? null : programObject(state, id));
    state.currentProgram = id;
  },
  'glDeleteShader(I)V': (_self, [shader], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const id = toInt(shader);
    const object = state.objects.shader.get(id);
    if (gl && object) gl.deleteShader(object);
    state.objects.shader.delete(id);
    state.shaderSources.delete(id);
  },
  'glDeleteProgram(I)V': (_self, [program], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const id = toInt(program);
    const object = state.objects.program.get(id);
    if (gl && object) gl.deleteProgram(object);
    state.objects.program.delete(id);
  },
  'glValidateProgram(I)V': (_self, [program], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (gl && object) gl.validateProgram(object);
  },
  'glBindAttribLocation(IILjava/lang/String;)V': (_self, [program, index, name], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (gl && object) gl.bindAttribLocation(object, toInt(index), String(name ?? ''));
  },
  'glGetAttribLocation(ILjava/lang/String;)I': (_self, [program, name], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (!gl || !object) return -1;
    const location = gl.getAttribLocation(object, String(name ?? ''));
    return location === null || location === undefined ? -1 : toInt(location);
  },
  'glGetUniformLocation(ILjava/lang/String;)I': (_self, [program, name], vm) =>
    getUniformLocationHandle(stateOf(null, vm), toInt(program), name),
  'glGetShaderiv(II[II)V': (_self, [shader, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const id = toInt(shader);
    const object = shaderObject(state, id);
    const name = toInt(pname);
    let value = 0;
    if (gl && object) {
      if (name === GL_COMPILE_STATUS) value = gl.getShaderParameter(object, GL_COMPILE_STATUS) ? 1 : 0;
      else if (name === GL_DELETE_STATUS) value = gl.getShaderParameter(object, GL_DELETE_STATUS) ? 1 : 0;
      else if (name === GL_SHADER_TYPE) value = state.shaderTypes.get(id) || 0;
      else if (name === GL_INFO_LOG_LENGTH) value = String(gl.getShaderInfoLog(object) || '').length + 1;
    } else if (name === GL_COMPILE_STATUS || name === GL_DELETE_STATUS) {
      value = 1;
    } else if (name === GL_SHADER_TYPE) {
      value = state.shaderTypes.get(id) || 0;
    }
    writeIntOutput(params, [value]);
  },
  'glGetProgramiv(II[II)V': (_self, [program, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const id = toInt(program);
    const object = programObject(state, id);
    const name = toInt(pname);
    let value = 0;
    if (gl && object) {
      if (name === GL_LINK_STATUS) value = gl.getProgramParameter(object, GL_LINK_STATUS) ? 1 : 0;
      else if (name === GL_VALIDATE_STATUS) value = gl.getProgramParameter(object, GL_VALIDATE_STATUS) ? 1 : 0;
      else if (name === GL_DELETE_STATUS) value = gl.getProgramParameter(object, GL_DELETE_STATUS) ? 1 : 0;
      else if (name === GL_ACTIVE_UNIFORMS) value = toInt(gl.getProgramParameter(object, GL_ACTIVE_UNIFORMS));
      else if (name === GL_ACTIVE_ATTRIBUTES) value = toInt(gl.getProgramParameter(object, GL_ACTIVE_ATTRIBUTES));
      else if (name === GL_ATTACHED_SHADERS) value = toInt(gl.getProgramParameter(object, GL_ATTACHED_SHADERS));
      else if (name === GL_INFO_LOG_LENGTH) value = String(gl.getProgramInfoLog(object) || '').length + 1;
    } else if (name === GL_LINK_STATUS || name === GL_VALIDATE_STATUS || name === GL_DELETE_STATUS) {
      value = 1;
    }
    writeIntOutput(params, [value]);
  },
  'glGetShaderInfoLog(I)Ljava/lang/String;': (_self, [shader], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = shaderObject(state, toInt(shader));
    return gl && object ? String(gl.getShaderInfoLog(object) || '') : '';
  },
  'glGetProgramInfoLog(I)Ljava/lang/String;': (_self, [program], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    return gl && object ? String(gl.getProgramInfoLog(object) || '') : '';
  },
  'glGetShaderSource(I)Ljava/lang/String;': (_self, [shader], vm) =>
    stateOf(null, vm).shaderSources.get(toInt(shader)) || '',
  'glGetShaderSource(II[II[BI)V': (_self, [shader, bufferSize, length, source], vm) => {
    const text = stateOf(null, vm).shaderSources.get(toInt(shader)) || '';
    writeIntOutput(length, [text.length + 1]);
    const data = Array.isArray(source?.$data) ? source.$data : null;
    if (data) {
      const count = Math.min(toInt(bufferSize), data.length);
      for (let i = 0; i < count; i++) data[i] = i < text.length ? text.charCodeAt(i) : 0;
    }
  },
  'glGetShaderSource(IILjava/nio/IntBuffer;B)V': (_self, [shader, bufferSize, length, source], vm) => {
    const text = stateOf(null, vm).shaderSources.get(toInt(shader)) || '';
    writeIntOutput(length, [text.length + 1]);
    const bytes = new Array(Math.max(0, toInt(bufferSize))).fill(0);
    for (let i = 0; i < Math.min(bytes.length, text.length); i++) bytes[i] = text.charCodeAt(i);
    if (Array.isArray(source?.$data)) {
      for (let i = 0; i < Math.min(source.$data.length, bytes.length); i++) source.$data[i] = bytes[i];
    } else {
      writeBufferValues(source, bytes);
    }
  },
  'glGetShaderPrecisionFormat(II[II[II)V': (_self, [shaderType, precisionType, range, precision], vm) => {
    const gl = glOf(stateOf(null, vm));
    let result = { rangeMin: 127, rangeMax: 127, precision: 23 };
    if (gl && typeof gl.getShaderPrecisionFormat === 'function') {
      const found = gl.getShaderPrecisionFormat(toInt(shaderType), toInt(precisionType));
      if (found) result = found;
    }
    writeIntOutput(range, [toInt(result.rangeMin), toInt(result.rangeMax)]);
    writeIntOutput(precision, [toInt(result.precision)]);
  },
  'glGetAttachedShaders(II[II[II)V': (_self, [program, maxCount, countOut, shadersOut], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    let attached = [];
    if (gl && object) attached = gl.getAttachedShaders(object) || [];
    writeIntOutput(countOut, [attached.length]);
    const data = Array.isArray(shadersOut?.$data) ? shadersOut.$data : null;
    if (data) {
      for (let i = 0; i < Math.min(toInt(maxCount), data.length); i++) {
        const found = attached[i];
        data[i] = found ? findHandle(state, 'shader', found) : 0;
      }
    }
  },

  /* ---- Uniform ---- */
  'glUniform1i(II)V': (_self, [location, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    const loc = resolveUniformLocation(stateOf(null, vm), location);
    if (gl && loc) gl.uniform1i(loc, toInt(value));
  },
  'glUniform1f(IF)V': (_self, [location, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform1f(loc, Number(value) || 0);
  },
  'glUniform2f(IFF)V': (_self, [location, x, y], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform2f(loc, Number(x) || 0, Number(y) || 0);
  },
  'glUniform3f(IFFF)V': (_self, [location, x, y, z], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform3f(loc, Number(x) || 0, Number(y) || 0, Number(z) || 0);
  },
  'glUniform4f(IFFFF)V': (_self, [location, x, y, z, w], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform4f(loc, Number(x) || 0, Number(y) || 0, Number(z) || 0, Number(w) || 0);
  },
  'glUniform2i(III)V': (_self, [location, x, y], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform2i(loc, toInt(x), toInt(y));
  },
  'glUniform3i(IIII)V': (_self, [location, x, y, z], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform3i(loc, toInt(x), toInt(y), toInt(z));
  },
  'glUniform4i(IIIII)V': (_self, [location, x, y, z, w], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform4i(loc, toInt(x), toInt(y), toInt(z), toInt(w));
  },
  'glUniform1fv(I[FI)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform1fv(loc, Float32Array.from(uniformFloatValues(value, toInt(count))));
  },
  'glUniform2fv(I[FI)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform2fv(loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 2)));
  },
  'glUniform3fv(I[FI)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform3fv(loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 3)));
  },
  'glUniform4fv(I[FI)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform4fv(loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 4)));
  },
  'glUniform1iv(I[II)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform1iv(loc, Int32Array.from(uniformIntValues(value, toInt(count))));
  },
  'glUniform2iv(I[II)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform2iv(loc, Int32Array.from(uniformIntValues(value, toInt(count) * 2)));
  },
  'glUniform3iv(I[II)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform3iv(loc, Int32Array.from(uniformIntValues(value, toInt(count) * 3)));
  },
  'glUniform4iv(I[II)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    if (gl && loc) gl.uniform4iv(loc, Int32Array.from(uniformIntValues(value, toInt(count) * 4)));
  },
  'glUniformMatrix2fv(IZ[FI)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 2),
  'glUniformMatrix3fv(IZ[FI)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 3),
  'glUniformMatrix4fv(IZ[FI)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 4),

  /* ---- 顶点属性 ---- */
  'glEnableVertexAttribArray(I)V': (_self, [index], vm) => {
    const state = stateOf(null, vm);
    state.enabledAttribs.add(toInt(index));
    const gl = glOf(state);
    if (gl) gl.enableVertexAttribArray(toInt(index));
  },
  'glDisableVertexAttribArray(I)V': (_self, [index], vm) => {
    const state = stateOf(null, vm);
    state.enabledAttribs.delete(toInt(index));
    const gl = glOf(state);
    if (gl) gl.disableVertexAttribArray(toInt(index));
  },
  'glVertexAttribPointer(IIIZII)V': (_self, [index, size, type, normalized, stride, offset], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttribPointer(toInt(index), toInt(size), toInt(type), !!normalized, toInt(stride), toInt(offset));
  },
  'glVertexAttribPointer(IIIZILjava/nio/Buffer;)V': (_self, [index, size, type, normalized, stride, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const peer = nioPeer(buffer);
    if (!gl || !peer) return;
    makeClientBuffer(state, peer);
    gl.vertexAttribPointer(toInt(index), toInt(size), toInt(type), !!normalized, toInt(stride), 0);
  },
  'glVertexAttribIPointer(IIIII)V': (_self, [index, size, type, stride, offset], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.vertexAttribIPointer) gl.vertexAttribIPointer(toInt(index), toInt(size), toInt(type), toInt(stride), toInt(offset));
  },
  'glVertexAttribIPointer(IIIILjava/nio/Buffer;)V': (_self, [index, size, type, stride, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const peer = nioPeer(buffer);
    if (!gl || !peer) return;
    makeClientBuffer(state, peer);
    if (gl.vertexAttribIPointer) gl.vertexAttribIPointer(toInt(index), toInt(size), toInt(type), toInt(stride), 0);
  },
  'glVertexAttrib1f(IF)V': (_self, [index, x], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib1f(toInt(index), Number(x) || 0);
  },
  'glVertexAttrib2f(IFF)V': (_self, [index, x, y], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib2f(toInt(index), Number(x) || 0, Number(y) || 0);
  },
  'glVertexAttrib3f(IFFF)V': (_self, [index, x, y, z], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib3f(toInt(index), Number(x) || 0, Number(y) || 0, Number(z) || 0);
  },
  'glVertexAttrib4f(IFFFF)V': (_self, [index, x, y, z, w], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib4f(toInt(index), Number(x) || 0, Number(y) || 0, Number(z) || 0, Number(w) || 0);
  },
  'glVertexAttrib1fv(I[FI)V': (_self, [index, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib1fv(toInt(index), Float32Array.from(uniformFloatValues(value, 1)));
  },
  'glVertexAttrib2fv(I[FI)V': (_self, [index, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib2fv(toInt(index), Float32Array.from(uniformFloatValues(value, 2)));
  },
  'glVertexAttrib3fv(I[FI)V': (_self, [index, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib3fv(toInt(index), Float32Array.from(uniformFloatValues(value, 3)));
  },
  'glVertexAttrib4fv(I[FI)V': (_self, [index, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.vertexAttrib4fv(toInt(index), Float32Array.from(uniformFloatValues(value, 4)));
  },

  /* ---- 绘制 ---- */
  'glDrawArrays(III)V': (_self, [mode, first, count], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.drawArrays(toInt(mode), toInt(first), toInt(count));
  },
  'glDrawElements(IIII)V': (_self, [mode, count, type, offset], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.drawElements(toInt(mode), toInt(count), toInt(type), toInt(offset));
  },
  'glDrawElements(IIILjava/nio/Buffer;)V': (_self, [mode, count, type, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    uploadElementBuffer(state, buffer);
    gl.drawElements(toInt(mode), toInt(count), toInt(type), 0);
  },
  'glDrawRangeElements(IIIIII)V': (_self, [mode, start, end, count, type, offset], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.drawRangeElements) gl.drawRangeElements(toInt(mode), toInt(start), toInt(end), toInt(count), toInt(type), toInt(offset));
  },
  'glDrawRangeElements(IIIIILjava/nio/Buffer;)V': (_self, [mode, start, end, count, type, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    uploadElementBuffer(state, buffer);
    if (gl.drawRangeElements) gl.drawRangeElements(toInt(mode), toInt(start), toInt(end), toInt(count), toInt(type), 0);
  },

  /* ---- Buffer ---- */
  'glGenBuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const total = Math.min(toInt(count), arrayLength(buffers));
    const values = [];
    for (let i = 0; i < total; i++) {
      const id = allocateHandle(state);
      bufferObject(state, id);
      values.push(id);
    }
    writeIntOutput(buffers, values);
  },
  'glBindBuffer(II)V': (_self, [target, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(buffer);
    gl.bindBuffer(toInt(target), id === 0 ? null : bufferObject(state, id));
  },
  'glBufferData(IILjava/nio/Buffer;I)V': (_self, [target, size, data, usage], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl) return;
    const typed = data ? typedArrayOf(data) : null;
    if (typed) gl.bufferData(toInt(target), typed, toInt(usage));
    else gl.bufferData(toInt(target), toInt(size), toInt(usage));
  },
  'glBufferSubData(IIILjava/nio/Buffer;)V': (_self, [target, offset, size, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl) return;
    const typed = data ? typedArrayOf(data) : null;
    if (typed) gl.bufferSubData(toInt(target), toInt(offset), typed);
    else {
      const blank = new Uint8Array(Math.max(0, toInt(size)));
      gl.bufferSubData(toInt(target), toInt(offset), blank);
    }
  },
  'glDeleteBuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const total = Math.min(toInt(count), arrayLength(buffers));
    for (let i = 0; i < total; i++) {
      const id = buffers.$data?.[i] ?? buffers?.[i];
      const object = state.objects.buffer.get(id);
      if (gl && object) gl.deleteBuffer(object);
      state.objects.buffer.delete(id);
    }
  },
  'glIsBuffer(I)Z': (_self, [buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = state.objects.buffer.get(toInt(buffer));
    if (gl && object) return gl.isBuffer(object) ? 1 : 0;
    return object ? 1 : 0;
  },
  'glIsVertexArray(I)Z': (_self, [array], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.vertexArray.get(toInt(array));
    if (state.gl?.isVertexArray && object) return state.gl.isVertexArray(object) ? 1 : 0;
    return object ? 1 : 0;
  },
  'glGetBufferParameteriv(II[II)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeIntOutput(params, [gl ? toInt(gl.getBufferParameter(toInt(target), toInt(pname))) : 0]);
  },

  /* ---- Texture ---- */
  'glGenTextures(I[II)V': (_self, [count, textures], vm) => {
    const state = stateOf(null, vm);
    const total = Math.min(toInt(count), arrayLength(textures));
    const values = [];
    for (let i = 0; i < total; i++) {
      const id = allocateHandle(state);
      textureObject(state, id);
      values.push(id);
    }
    writeIntOutput(textures, values);
  },
  'glBindTexture(II)V': (_self, [target, texture], vm) => {
    bindTextureObject(stateOf(null, vm), target, texture);
  },
  'glDeleteTextures(I[II)V': (_self, [count, textures], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const total = Math.min(toInt(count), arrayLength(textures));
    for (let i = 0; i < total; i++) {
      const id = textures.$data?.[i] ?? textures?.[i];
      const object = state.objects.texture.get(id);
      if (gl && object) gl.deleteTexture(object);
      state.objects.texture.delete(id);
    }
  },
  'glActiveTexture(I)V': (_self, [unit], vm) => {
    const state = stateOf(null, vm);
    const raw = toInt(unit);
    state.activeUnit = raw >= 0x84c0 ? raw - 0x84c0 : raw;
    const gl = glOf(state);
    if (gl) gl.activeTexture(raw >= 0x84c0 ? raw : 0x84c0 + state.activeUnit);
  },
  'glGenerateMipmap(I)V': (_self, [target], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.generateMipmap(toInt(target));
  },
  'glTexParameteri(III)V': (_self, [target, pname, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.texParameteri(toInt(target), toInt(pname), toInt(value));
  },
  'glTexParameterf(IIF)V': (_self, [target, pname, value], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.texParameterf(toInt(target), toInt(pname), Number(value) || 0);
  },
  'glTexImage2D(IIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, internalFormat, width, height, border, format, type, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl) return;
    const pixels = pixelDataOf(data, toInt(type));
    gl.texImage2D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(border), toInt(format), toInt(type), pixels);
  },
  'glTexSubImage2D(IIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, xoffset, yoffset, width, height, format, type, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl) return;
    const pixels = pixelDataOf(data, toInt(type));
    gl.texSubImage2D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(width), toInt(height), toInt(format), toInt(type), pixels);
  },
  'glCompressedTexImage2D(IIIIIIILjava/nio/Buffer;)V': (_self, [target, level, internalFormat, width, height, border, imageSize, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || typeof gl.compressedTexImage2D !== 'function') return;
    const pixels = pixelDataOf(data, GL_UNSIGNED_BYTE);
    gl.compressedTexImage2D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(border), pixels || toInt(imageSize));
  },
  'glCompressedTexSubImage2D(IIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, xoffset, yoffset, width, height, format, imageSize, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || typeof gl.compressedTexSubImage2D !== 'function') return;
    const pixels = pixelDataOf(data, GL_UNSIGNED_BYTE);
    gl.compressedTexSubImage2D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(width), toInt(height), toInt(format), pixels || toInt(imageSize));
  },
  'glGetTexParameteriv(II[II)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeIntOutput(params, [gl ? toInt(gl.getTexParameter(toInt(target), toInt(pname))) : 0]);
  },
  'glGetTexParameterfv(II[FI)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeFloatOutput(params, [gl ? Number(gl.getTexParameter(toInt(target), toInt(pname))) || 0 : 0]);
  },

  /* ---- 查询 ---- */
  'glGetIntegerv(I[II)V': (_self, [name, values, offset], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, all);
  },
  'glGetFloatv(I[FI)V': (_self, [name, values, offset], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    writeFloatOutput(offset ? shiftArray(values, toInt(offset)) : values, all);
  },
  'glGetBooleanv(I[ZI)V': (_self, [name, values], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    const output = Array.isArray(values?.$data) ? values.$data : null;
    if (output) {
      for (let i = 0; i < Math.min(output.length, all.length); i++) output[i] = all[i] ? 1 : 0;
    }
  },
  'glIsEnabled(I)Z': (_self, [name], vm) => (stateOf(null, vm).caps.has(toInt(name)) ? 1 : 0),
  'glReadPixels(IIIIIILjava/nio/Buffer;)V': (_self, args, vm) => {
    readPixelsImpl(stateOf(null, vm), args);
  },
  'glGetRenderbufferParameteriv(II[II)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeIntOutput(params, [gl ? toInt(gl.getRenderbufferParameter(toInt(target), toInt(pname))) : 0]);
  },
  'glGetFramebufferAttachmentParameteriv(III[II)V': (_self, [target, attachment, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeIntOutput(params, [gl ? toInt(gl.getFramebufferAttachmentParameter(toInt(target), toInt(attachment), toInt(pname))) : 0]);
  },
  'glGetVertexAttribiv(II[II)V': (_self, [index, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    writeIntOutput(params, [gl ? toInt(gl.getVertexAttrib(toInt(index), toInt(pname))) : 0]);
  },
  'glGetVertexAttribfv(II[FI)V': (_self, [index, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    const value = gl ? gl.getVertexAttrib(toInt(index), toInt(pname)) : 0;
    if (value && (Array.isArray(value) || ArrayBuffer.isView(value))) writeFloatOutput(params, Array.from(value));
    else writeFloatOutput(params, [Number(value) || 0]);
  },
  'glGetUniformiv(II[II)V': (_self, [program, location, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const object = programObject(state, toInt(program));
    let value = 0;
    if (gl && loc && object) value = gl.getUniform(object, loc);
    writeIntOutput(params, value && (Array.isArray(value) || ArrayBuffer.isView(value)) ? Array.from(value) : [toInt(value)]);
  },
  'glGetUniformfv(II[FI)V': (_self, [program, location, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const object = programObject(state, toInt(program));
    let value = 0;
    if (gl && loc && object) value = gl.getUniform(object, loc);
    writeFloatOutput(params, value && (Array.isArray(value) || ArrayBuffer.isView(value)) ? Array.from(value) : [Number(value) || 0]);
  },
  'glGetActiveAttrib(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;B)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const info = gl && object && typeof gl.getActiveAttrib === 'function' ? gl.getActiveAttrib(object, toInt(index)) : null;
    writeIntOutput(length, [info ? info.name.length + 1 : 0]);
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    writeNameBytes(name, info?.name ?? '', toInt(bufferSize));
  },
  'glGetActiveUniform(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;B)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const info = gl && object && typeof gl.getActiveUniform === 'function' ? gl.getActiveUniform(object, toInt(index)) : null;
    writeIntOutput(length, [info ? info.name.length + 1 : 0]);
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    writeNameBytes(name, info?.name ?? '', toInt(bufferSize));
  },

  /* ---- 帧缓冲 / 渲染缓冲 ---- */
  'glGenFramebuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const values = [];
    for (let i = 0; i < Math.min(toInt(count), arrayLength(buffers)); i++) {
      const id = allocateHandle(state);
      framebufferObject(state, id);
      values.push(id);
    }
    writeIntOutput(buffers, values);
  },
  'glBindFramebuffer(II)V': (_self, [target, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(buffer);
    gl.bindFramebuffer(toInt(target), id === 0 ? null : framebufferObject(state, id));
  },
  'glDeleteFramebuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    for (let i = 0; i < Math.min(toInt(count), arrayLength(buffers)); i++) {
      const id = buffers.$data?.[i] ?? buffers?.[i];
      const object = state.objects.framebuffer.get(id);
      if (gl && object) gl.deleteFramebuffer(object);
      state.objects.framebuffer.delete(id);
    }
  },
  'glCheckFramebufferStatus(I)I': (_self, [target], vm) => {
    const gl = glOf(stateOf(null, vm));
    return gl ? toInt(gl.checkFramebufferStatus(toInt(target))) : GL_FRAMEBUFFER_COMPLETE;
  },
  'glGenRenderbuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const values = [];
    for (let i = 0; i < Math.min(toInt(count), arrayLength(buffers)); i++) {
      const id = allocateHandle(state);
      renderbufferObject(state, id);
      values.push(id);
    }
    writeIntOutput(buffers, values);
  },
  'glBindRenderbuffer(II)V': (_self, [target, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(buffer);
    gl.bindRenderbuffer(toInt(target), id === 0 ? null : renderbufferObject(state, id));
  },
  'glDeleteRenderbuffers(I[II)V': (_self, [count, buffers], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    for (let i = 0; i < Math.min(toInt(count), arrayLength(buffers)); i++) {
      const id = buffers.$data?.[i] ?? buffers?.[i];
      const object = state.objects.renderbuffer.get(id);
      if (gl && object) gl.deleteRenderbuffer(object);
      state.objects.renderbuffer.delete(id);
    }
  },
  'glRenderbufferStorage(IIII)V': (_self, [target, format, width, height], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl) gl.renderbufferStorage(toInt(target), toInt(format), toInt(width), toInt(height));
  },
  'glRenderbufferStorageMultisample(IIIII)V': (_self, [target, samples, format, width, height], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.renderbufferStorageMultisample) gl.renderbufferStorageMultisample(toInt(target), toInt(samples), toInt(format), toInt(width), toInt(height));
  },
  'glFramebufferTexture2D(IIIII)V': (_self, [target, attachment, textarget, texture, level], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(texture);
    gl.framebufferTexture2D(toInt(target), toInt(attachment), toInt(textarget), id === 0 ? null : textureObject(state, id), toInt(level));
  },
  'glFramebufferRenderbuffer(IIII)V': (_self, [target, attachment, renderbufferTarget, renderbuffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(renderbuffer);
    gl.framebufferRenderbuffer(toInt(target), toInt(attachment), toInt(renderbufferTarget), id === 0 ? null : renderbufferObject(state, id));
  },
  'glBlitFramebuffer(IIIIIIIIII)V': (_self, args, vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.blitFramebuffer) gl.blitFramebuffer(...args.map((value) => toInt(value)));
  },
  'glInvalidateFramebuffer(II[II)V': (_self, [target, numAttachments, attachments], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.invalidateFramebuffer) {
      gl.invalidateFramebuffer(toInt(target), Int32Array.from(uniformIntValues(attachments, toInt(numAttachments))));
    }
  },
  'glBindVertexArray(I)V': (_self, [array], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const id = toInt(array);
    gl.bindVertexArray(id === 0 ? null : vertexArrayObject(state, id));
  },
  'glDeleteVertexArrays(I[II)V': (_self, [count, arrays], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    for (let i = 0; i < Math.min(toInt(count), arrayLength(arrays)); i++) {
      const id = arrays.$data?.[i] ?? arrays?.[i];
      const object = state.objects.vertexArray.get(id);
      if (gl && object) gl.deleteVertexArray(object);
      state.objects.vertexArray.delete(id);
    }
  },
  'glGenVertexArrays(I[II)V': (_self, [count, arrays], vm) => {
    const state = stateOf(null, vm);
    const values = [];
    for (let i = 0; i < Math.min(toInt(count), arrayLength(arrays)); i++) {
      const id = allocateHandle(state);
      vertexArrayObject(state, id);
      values.push(id);
    }
    writeIntOutput(arrays, values);
  },
  'glBindSampler(II)V': (_self, [unit, sampler], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.bindSampler) return;
    const id = toInt(sampler);
    gl.bindSampler(toInt(unit), id === 0 ? null : samplerObject(state, id));
  },
  'glVertexAttribDivisor(II)V': (_self, [index, divisor], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.vertexAttribDivisor) gl.vertexAttribDivisor(toInt(index), toInt(divisor));
  },
  'glDrawArraysInstanced(IIII)V': (_self, [mode, first, count, instances], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.drawArraysInstanced) gl.drawArraysInstanced(toInt(mode), toInt(first), toInt(count), toInt(instances));
  },
  'glDrawElementsInstanced(IIIII)V': (_self, [mode, count, type, offset, instances], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.drawElementsInstanced) gl.drawElementsInstanced(toInt(mode), toInt(count), toInt(type), toInt(offset), toInt(instances));
  },
  'glDrawElementsInstanced(IIILjava/nio/Buffer;I)V': (_self, [mode, count, type, buffer, instances], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.drawElementsInstanced) return;
    uploadElementBuffer(state, buffer);
    gl.drawElementsInstanced(toInt(mode), toInt(count), toInt(type), 0, toInt(instances));
  },
  'glDrawBuffers(I[II)V': (_self, [count, buffers], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.drawBuffers) gl.drawBuffers(Int32Array.from(uniformIntValues(buffers, toInt(count))));
  },
  'glUniformBlockBinding(III)V': (_self, [program, blockIndex, binding], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (gl && object && gl.uniformBlockBinding) gl.uniformBlockBinding(object, toInt(blockIndex), toInt(binding));
  },
  'glGetUniformBlockIndex(ILjava/lang/String;)I': (_self, [program, name], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (!gl || !object || !gl.getUniformBlockIndex) return -1;
    return toInt(gl.getUniformBlockIndex(object, String(name ?? '')));
  },
  'glBindBufferBase(III)V': (_self, [target, index, buffer], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.bindBufferBase) return;
    const id = toInt(buffer);
    gl.bindBufferBase(toInt(target), toInt(index), id === 0 ? null : bufferObject(state, id));
  },
  'glCopyBufferSubData(IIIII)V': (_self, [readTarget, writeTarget, readOffset, writeOffset, size], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (gl && gl.copyBufferSubData) gl.copyBufferSubData(toInt(readTarget), toInt(writeTarget), toInt(readOffset), toInt(writeOffset), toInt(size));
  },
  'glFenceSync(II)J': () => 0n,
  'glIsSync(J)Z': () => 0,
  'glDeleteSync(J)V': () => undefined,
  'glClientWaitSync(JIJ)I': (_self, [sync, flags, timeout]) => {
    void sync; void flags; void timeout;
    return 0x911a; // GL_ALREADY_SIGNALED
  },
  'glWaitSync(JIJ)V': () => undefined,
  'glGetInternalformativ(IIII[II)V': (_self, [target, format, pname, bufSize, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    let values = [0];
    if (gl && gl.getInternalformatParameter) {
      const found = gl.getInternalformatParameter(toInt(target), toInt(format), toInt(pname));
      if (found) values = Array.from(found);
    }
    writeIntOutput(params, values.slice(0, toInt(bufSize) || values.length));
  },
};

function shiftArray(array, offset) {
  if (Array.isArray(array?.$data)) {
    return { $data: array.$data.slice(offset), $type: array.$type };
  }
  return array;
}

function findHandle(state, kind, object) {
  for (const [id, found] of state.objects[kind]) {
    if (found === object) return id;
  }
  return 0;
}

function writeNameBytes(target, name, bufferSize) {
  const bytes = Array.from(name).map((char) => char.charCodeAt(0));
  bytes.push(0);
  const limit = Math.max(0, bufferSize);
  const padded = new Array(limit).fill(0);
  for (let i = 0; i < Math.min(limit, bytes.length); i++) padded[i] = bytes[i];
  if (target?.$peer?.kind === 'buffer') {
    writeBufferValues(target, padded);
    return;
  }
  const data = Array.isArray(target?.$data) ? target.$data : Array.isArray(target?.$peer?.data) ? target.$peer.data : null;
  if (!data) return;
  const count = Math.min(data.length, limit);
  for (let i = 0; i < count; i++) data[i] = padded[i];
}

/* ------------------------------------------------------------------ */
/* GL10 固定管线                                                       */
/* ------------------------------------------------------------------ */

const FF_VERTEX_SOURCE = `
attribute vec3 aPosition;
attribute vec4 aColor;
attribute vec3 aNormal;
attribute vec2 aTexCoord;
uniform mat4 uMVP;
uniform mat4 uModelView;
uniform mat4 uTexMatrix;
uniform mat3 uNormalMatrix;
uniform bool uLighting;
uniform bool uColorMaterial;
uniform float uPointSize;
uniform vec3 uLight0Dir;
uniform vec4 uLight0Color;
uniform vec3 uLight1Dir;
uniform vec4 uLight1Color;
uniform vec4 uGlobalAmbient;
uniform vec4 uMaterialAmbient;
uniform vec4 uMaterialDiffuse;
varying vec4 vColor;
varying vec2 vTexCoord;
varying float vFogDepth;
void main() {
  vec4 viewPosition = uModelView * vec4(aPosition, 1.0);
  gl_Position = uMVP * vec4(aPosition, 1.0);
  gl_PointSize = uPointSize;
  if (uLighting) {
    vec3 n = normalize(uNormalMatrix * aNormal);
    float d0 = max(dot(n, normalize(uLight0Dir)), 0.0);
    float d1 = max(dot(n, normalize(uLight1Dir)), 0.0);
    vec4 lit = uGlobalAmbient + uMaterialAmbient;
    lit += uLight0Color * (uMaterialDiffuse * d0);
    lit += uLight1Color * (uMaterialDiffuse * d1);
    vec4 material = uColorMaterial ? lit * aColor : vec4(lit.rgb, uMaterialDiffuse.a);
    vColor = material;
  } else {
    vColor = aColor;
  }
  vTexCoord = (uTexMatrix * vec4(aTexCoord, 0.0, 1.0)).xy;
  vFogDepth = length(viewPosition.xyz);
}`;

const FF_FRAGMENT_SOURCE = `
precision mediump float;
varying vec4 vColor;
varying vec2 vTexCoord;
varying float vFogDepth;
uniform sampler2D uTexture;
uniform bool uUseTexture;
uniform int uTexEnv;
uniform bool uFogEnabled;
uniform int uFogMode;
uniform float uFogStart;
uniform float uFogEnd;
uniform float uFogDensity;
uniform vec4 uFogColor;
uniform bool uAlphaTest;
uniform int uAlphaFunc;
uniform float uAlphaRef;
void main() {
  vec4 color = vColor;
  if (uUseTexture) {
    vec4 texel = texture2D(uTexture, vTexCoord);
    if (uTexEnv == 0x1E01) color = texel;
    else if (uTexEnv == 0x2101) color = vec4(texel.rgb, color.a);
    else if (uTexEnv == 0x0104) color = vec4(min(color.rgb + texel.rgb, vec3(1.0)), color.a * texel.a);
    else color *= texel;
  }
  if (uFogEnabled) {
    float factor = 1.0;
    if (uFogMode == 0x0800) factor = 1.0 - exp(-uFogDensity * vFogDepth);
    else if (uFogMode == 0x0801) factor = 1.0 - exp(-uFogDensity * uFogDensity * vFogDepth * vFogDepth);
    else factor = clamp((vFogDepth - uFogStart) / max(uFogEnd - uFogStart, 0.0001), 0.0, 1.0);
    color = vec4(mix(color.rgb, uFogColor.rgb, factor), color.a);
  }
  if (uAlphaTest) {
    bool pass = true;
    if (uAlphaFunc == 0x0200) pass = false;
    else if (uAlphaFunc == 0x0201) pass = color.a < uAlphaRef;
    else if (uAlphaFunc == 0x0202) pass = abs(color.a - uAlphaRef) < 0.001;
    else if (uAlphaFunc == 0x0203) pass = color.a <= uAlphaRef;
    else if (uAlphaFunc == 0x0204) pass = color.a > uAlphaRef;
    else if (uAlphaFunc == 0x0205) pass = abs(color.a - uAlphaRef) >= 0.001;
    else if (uAlphaFunc == 0x0206) pass = color.a >= uAlphaRef;
    if (!pass) discard;
  }
  gl_FragColor = color;
}`;

const FF_UNIFORMS = [
  'uMVP', 'uModelView', 'uTexMatrix', 'uNormalMatrix',
  'uLighting', 'uColorMaterial',
  'uPointSize',
  'uLight0Dir', 'uLight0Color', 'uLight1Dir', 'uLight1Color',
  'uGlobalAmbient', 'uMaterialAmbient', 'uMaterialDiffuse',
  'uTexture', 'uUseTexture', 'uTexEnv',
  'uFogEnabled', 'uFogMode', 'uFogStart', 'uFogEnd', 'uFogDensity', 'uFogColor',
  'uAlphaTest', 'uAlphaFunc', 'uAlphaRef',
];

function compileProgram(gl, vertexSource, fragmentSource) {
  const vertex = gl.createShader(gl.VERTEX_SHADER);
  const fragment = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vertex || !fragment) return null;
  gl.shaderSource(vertex, vertexSource);
  gl.shaderSource(fragment, fragmentSource);
  gl.compileShader(vertex);
  gl.compileShader(fragment);
  if (!gl.getShaderParameter(vertex, gl.COMPILE_STATUS)) return null;
  if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) return null;
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  return program;
}

/** 惰性编译固定管线着色器（WebGL 没有固定管线，用等价着色器实现）。 */
function ensureFixedProgram(state) {
  if (state.ff) return state.ff;
  const gl = glOf(state);
  if (!gl) return null;
  const program = compileProgram(gl, FF_VERTEX_SOURCE, FF_FRAGMENT_SOURCE);
  if (!program) return null;
  const uniforms = {};
  for (const name of FF_UNIFORMS) uniforms[name] = gl.getUniformLocation(program, name);
  const attribs = {
    position: gl.getAttribLocation(program, 'aPosition'),
    color: gl.getAttribLocation(program, 'aColor'),
    normal: gl.getAttribLocation(program, 'aNormal'),
    texcoord: gl.getAttribLocation(program, 'aTexCoord'),
  };
  state.ff = {
    program,
    uniforms,
    attribs,
    buffers: {},
  };
  return state.ff;
}

function matrixKey(mode) {
  if (mode === GL_PROJECTION) return 'projection';
  if (mode === GL_TEXTURE) return 'texture';
  return 'modelView';
}

function currentMatrix(state) {
  return state.matrices[matrixKey(state.matrixMode)];
}

function setCurrentMatrix(state, matrix) {
  state.matrices[matrixKey(state.matrixMode)] = matrix;
}

function pushMatrix(state) {
  state.matrixStacks[matrixKey(state.matrixMode)].push(currentMatrix(state));
}

function popMatrix(state) {
  const stack = state.matrixStacks[matrixKey(state.matrixMode)];
  if (stack.length) state.matrices[matrixKey(state.matrixMode)] = stack.pop();
}

function matrixFromJavaArray(array, offset, count) {
  const values = readBufferValues(array, count, offset | 0).map((value) => Number(value) || 0);
  const out = new Array(16).fill(0);
  for (let i = 0; i < Math.min(16, values.length); i++) out[i] = values[i];
  return out;
}

function matrixFromFloatBuffer(buffer, offset) {
  const peer = nioPeer(buffer);
  const values = peer
    ? readBufferValues(peer, 16, (offset | 0) + peer.position)
    : readBufferValues(buffer, 16, offset | 0);
  const out = new Array(16).fill(0);
  for (let i = 0; i < Math.min(16, values.length); i++) out[i] = Number(values[i]) || 0;
  return out;
}

function setPointer(state, slot, size, type, stride, buffer) {
  const peer = nioPeer(buffer);
  state.clientStates[slot] = {
    size: size | 0,
    type: type | 0,
    stride: stride | 0,
    buffer,
    peer,
    offset: peer ? peer.position : 0,
    elemSize: peer?.elemSize ?? 4,
  };
}

function pointerStrideElements(pointer) {
  if (!pointer || !pointer.peer) return 0;
  if (pointer.stride > 0) return Math.max(1, Math.round(pointer.stride / pointer.elemSize));
  return Math.max(1, pointer.size);
}

function pointerComponent(pointer, vertex, component, normalize) {
  if (!pointer?.peer) return 0;
  const stride = pointerStrideElements(pointer);
  const raw = readBufferValueAt(pointer.peer, pointer.offset + vertex * stride + component);
  if (pointer.type === GL_FIXED) return Number(raw) / 65536;
  if (normalize && pointer.type === GL_UNSIGNED_BYTE) return Number(raw) / 255;
  if (normalize && pointer.type === GL_UNSIGNED_SHORT) return Number(raw) / 65535;
  return Number(raw) || 0;
}

function uploadFixedArray(state, key, data) {
  const gl = glOf(state);
  const ff = state.ff;
  if (!gl || !ff) return null;
  let buffer = ff.buffers[key];
  if (!buffer) {
    buffer = gl.createBuffer();
    ff.buffers[key] = buffer;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  return buffer;
}

function normalize3(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2]) || 1;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function normalMatrixOf(modelView) {
  const inverse = invert4(modelView);
  const transpose = transpose4(inverse);
  return new Float32Array([
    transpose[0], transpose[1], transpose[2],
    transpose[4], transpose[5], transpose[6],
    transpose[8], transpose[9], transpose[10],
  ]);
}

function readIndices(buffer, count, type) {
  const peer = nioPeer(buffer);
  if (!peer) return [];
  const indices = new Array(Math.max(0, count | 0));
  for (let i = 0; i < indices.length; i++) {
    const value = readBufferValueAt(peer, peer.position + i);
    indices[i] = toInt(value);
  }
  void type;
  return indices;
}

/**
 * 用固定管线着色器绘制一次。WebGL 没有顶点数组对象之外的固定管线，
 * 因此这里把客户端顶点数组打包成动态 VBO，再把矩阵/光照/雾/纹理状态写成 uniform。
 */
function fixedFunctionDraw(state, mode, first, count, indices) {
  const gl = glOf(state);
  const ff = ensureFixedProgram(state);
  const vertexPointer = state.clientStates.vertex;
  if (!gl || !ff || !vertexPointer?.peer) return;
  const vertexCount = indices && indices.length
    ? Math.max(0, ...indices) + 1
    : Math.max(0, first | 0) + Math.max(0, count | 0);
  if (vertexCount <= 0) return;

  const positionData = new Float32Array(vertexCount * 3);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    positionData[vertex * 3] = pointerComponent(vertexPointer, vertex, 0, false);
    positionData[vertex * 3 + 1] = pointerComponent(vertexPointer, vertex, 1, false);
    positionData[vertex * 3 + 2] = vertexPointer.size > 2 ? pointerComponent(vertexPointer, vertex, 2, false) : 0;
  }

  const colorPointer = state.clientStates.color;
  const useColorArray = state.enabledClient.has(GL_COLOR_ARRAY) && colorPointer?.peer;
  const colorData = new Float32Array(vertexCount * 4);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    if (useColorArray) {
      colorData[vertex * 4] = pointerComponent(colorPointer, vertex, 0, true);
      colorData[vertex * 4 + 1] = pointerComponent(colorPointer, vertex, 1, true);
      colorData[vertex * 4 + 2] = pointerComponent(colorPointer, vertex, 2, true);
      colorData[vertex * 4 + 3] = colorPointer.size > 3 ? pointerComponent(colorPointer, vertex, 3, true) : 1;
    } else {
      colorData[vertex * 4] = state.currentColor[0];
      colorData[vertex * 4 + 1] = state.currentColor[1];
      colorData[vertex * 4 + 2] = state.currentColor[2];
      colorData[vertex * 4 + 3] = state.currentColor[3];
    }
  }

  const normalPointer = state.clientStates.normal;
  const useNormalArray = state.enabledClient.has(GL_NORMAL_ARRAY) && normalPointer?.peer;
  const normalData = new Float32Array(vertexCount * 3);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    if (useNormalArray) {
      normalData[vertex * 3] = pointerComponent(normalPointer, vertex, 0, false);
      normalData[vertex * 3 + 1] = pointerComponent(normalPointer, vertex, 1, false);
      normalData[vertex * 3 + 2] = pointerComponent(normalPointer, vertex, 2, false);
    } else {
      normalData[vertex * 3] = state.currentNormal[0];
      normalData[vertex * 3 + 1] = state.currentNormal[1];
      normalData[vertex * 3 + 2] = state.currentNormal[2];
    }
  }

  const texcoordPointer = state.clientStates.texcoord;
  const useTexcoords = state.enabledClient.has(GL_TEXTURE_COORD_ARRAY) && texcoordPointer?.peer;
  const texcoordData = new Float32Array(vertexCount * 2);
  if (useTexcoords) {
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      texcoordData[vertex * 2] = pointerComponent(texcoordPointer, vertex, 0, false);
      texcoordData[vertex * 2 + 1] = texcoordPointer.size > 1 ? pointerComponent(texcoordPointer, vertex, 1, false) : 0;
    }
  } else if (state.multiTexCoords?.[0]) {
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      texcoordData[vertex * 2] = state.multiTexCoords[0][0];
      texcoordData[vertex * 2 + 1] = state.multiTexCoords[0][1];
    }
  }

  gl.useProgram(ff.program);
  const bindAttrib = (location, size, data) => {
    if (location === null || location === undefined || location < 0) return;
    const buffer = uploadFixedArray(state, `attr${location}`, data);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
  };
  bindAttrib(ff.attribs.position, 3, positionData);
  bindAttrib(ff.attribs.color, 4, colorData);
  bindAttrib(ff.attribs.normal, 3, normalData);
  bindAttrib(ff.attribs.texcoord, 2, texcoordData);

  const modelView = state.matrices.modelView;
  const mvp = multiply4(state.matrices.projection, modelView);
  if (ff.uniforms.uMVP) gl.uniformMatrix4fv(ff.uniforms.uMVP, false, new Float32Array(mvp));
  if (ff.uniforms.uModelView) gl.uniformMatrix4fv(ff.uniforms.uModelView, false, new Float32Array(modelView));
  if (ff.uniforms.uTexMatrix) gl.uniformMatrix4fv(ff.uniforms.uTexMatrix, false, new Float32Array(state.matrices.texture));
  if (ff.uniforms.uNormalMatrix) gl.uniformMatrix3fv(ff.uniforms.uNormalMatrix, false, normalMatrixOf(modelView));

  const lightingEnabled = state.caps.has(GL_LIGHTING);
  if (ff.uniforms.uLighting) gl.uniform1i(ff.uniforms.uLighting, lightingEnabled ? 1 : 0);
  if (ff.uniforms.uColorMaterial) gl.uniform1i(ff.uniforms.uColorMaterial, state.caps.has(GL_COLOR_MATERIAL) ? 1 : 0);
  if (ff.uniforms.uPointSize) gl.uniform1f(ff.uniforms.uPointSize, state.pointSize || 1);
  const light0 = state.lighting.lights[0];
  const light1 = state.lighting.lights[1];
  if (ff.uniforms.uLight0Dir) gl.uniform3fv(ff.uniforms.uLight0Dir, new Float32Array(normalize3([-light0.position[0], -light0.position[1], -light0.position[2]])));
  if (ff.uniforms.uLight0Color) gl.uniform4fv(ff.uniforms.uLight0Color, new Float32Array(light0.diffuse));
  if (ff.uniforms.uLight1Dir) gl.uniform3fv(ff.uniforms.uLight1Dir, new Float32Array(normalize3([-light1.position[0], -light1.position[1], -light1.position[2]])));
  if (ff.uniforms.uLight1Color) gl.uniform4fv(ff.uniforms.uLight1Color, new Float32Array(light1.diffuse));
  if (ff.uniforms.uGlobalAmbient) gl.uniform4fv(ff.uniforms.uGlobalAmbient, new Float32Array(state.lighting.lightModelAmbient));
  if (ff.uniforms.uMaterialAmbient) gl.uniform4fv(ff.uniforms.uMaterialAmbient, new Float32Array(state.material.ambient));
  if (ff.uniforms.uMaterialDiffuse) gl.uniform4fv(ff.uniforms.uMaterialDiffuse, new Float32Array(state.material.diffuse));

  const textureEnabled = state.caps.has(GL_TEXTURE_2D);
  const bound = state.boundTextures.get(0)?.get(GL_TEXTURE_2D) || 0;
  const texture = textureEnabled && bound ? state.objects.texture.get(bound) || null : null;
  if (textureEnabled) gl.activeTexture(gl.TEXTURE0);
  if (ff.uniforms.uTexture) gl.uniform1i(ff.uniforms.uTexture, 0);
  if (ff.uniforms.uUseTexture) gl.uniform1i(ff.uniforms.uUseTexture, texture ? 1 : 0);
  if (ff.uniforms.uTexEnv) gl.uniform1i(ff.uniforms.uTexEnv, state.texEnvMode | 0);
  if (texture) gl.bindTexture(GL_TEXTURE_2D, texture);

  const fogEnabled = state.caps.has(GL_FOG);
  if (ff.uniforms.uFogEnabled) gl.uniform1i(ff.uniforms.uFogEnabled, fogEnabled ? 1 : 0);
  if (ff.uniforms.uFogMode) gl.uniform1i(ff.uniforms.uFogMode, state.fog.mode | 0);
  if (ff.uniforms.uFogStart) gl.uniform1f(ff.uniforms.uFogStart, state.fog.start);
  if (ff.uniforms.uFogEnd) gl.uniform1f(ff.uniforms.uFogEnd, state.fog.end);
  if (ff.uniforms.uFogDensity) gl.uniform1f(ff.uniforms.uFogDensity, state.fog.density);
  if (ff.uniforms.uFogColor) gl.uniform4fv(ff.uniforms.uFogColor, new Float32Array(state.fog.color));

  const alphaTestEnabled = state.caps.has(GL_ALPHA_TEST);
  if (ff.uniforms.uAlphaTest) gl.uniform1i(ff.uniforms.uAlphaTest, alphaTestEnabled ? 1 : 0);
  if (ff.uniforms.uAlphaFunc) gl.uniform1i(ff.uniforms.uAlphaFunc, state.alphaTest.func | 0);
  if (ff.uniforms.uAlphaRef) gl.uniform1f(ff.uniforms.uAlphaRef, state.alphaTest.ref);

  if (indices && indices.length) {
    const data = new Uint16Array(indices);
    let indexBuffer = ff.buffers.indices;
    if (!indexBuffer) {
      indexBuffer = gl.createBuffer();
      ff.buffers.indices = indexBuffer;
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    gl.drawElements(toInt(mode), indices.length, gl.UNSIGNED_SHORT, 0);
  } else {
    gl.drawArrays(toInt(mode), first | 0, count | 0);
  }
}

/** glReadPixels 的共用实现：按 format/type 分配足够大的回读数组。 */
function readPixelsImpl(state, [x, y, width, height, format, type, pixels]) {
  const gl = glOf(state);
  if (!gl) return;
  const channels = READ_FORMAT_CHANNELS[toInt(format) & 0xffff] ?? 4;
  const elementBytes = READ_TYPE_BYTES[toInt(type) & 0xffff] ?? 4;
  const count = Math.max(0, toInt(width)) * Math.max(0, toInt(height)) * channels * elementBytes;
  let target;
  if (toInt(type) === 0x1406) target = new Float32Array(count);
  else if (toInt(type) === 0x1403) target = new Uint16Array(count);
  else if (toInt(type) === 0x1405) target = new Uint32Array(count);
  else target = new Uint8Array(count);
  gl.readPixels(toInt(x), toInt(y), toInt(width), toInt(height), toInt(format), toInt(type), target);
  if (pixels) writeBufferValues(pixels, Array.from(target), nioPeer(pixels)?.position ?? 0);
}

const GL10Methods = {
  'glReadPixels(IIIIIILjava/nio/Buffer;)V': (self, args, vm) => {
    readPixelsImpl(stateOf(self, vm), args);
  },
  'glLogicOp(I)V': (self, [opcode], vm) => {
    stateOf(self, vm).logicOp = toInt(opcode);
  },
  'glGetString(I)Ljava/lang/String;': (self, [name], vm) => glGetStringValue(stateOf(self, vm), name),
  'glGetError()I': (self, _args, vm) => {
    const gl = glOf(stateOf(self, vm));
    return gl && typeof gl.getError === 'function' ? toInt(gl.getError()) : 0;
  },
  'glClear(I)V': (self, [mask], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.clear(toInt(mask));
  },
  'glClearColor(FFFF)V': (self, [r, g, b, a], vm) => {
    const state = stateOf(self, vm);
    state.clearColor = [Number(r) || 0, Number(g) || 0, Number(b) || 0, Number(a) || 0];
    const gl = glOf(state);
    if (gl) gl.clearColor(state.clearColor[0], state.clearColor[1], state.clearColor[2], state.clearColor[3]);
  },
  'glClearColorx(IIII)V': (self, [r, g, b, a], vm) => {
    const state = stateOf(self, vm);
    state.clearColor = [toInt(r) / 65536, toInt(g) / 65536, toInt(b) / 65536, toInt(a) / 65536];
    const gl = glOf(state);
    if (gl) gl.clearColor(state.clearColor[0], state.clearColor[1], state.clearColor[2], state.clearColor[3]);
  },
  'glClearDepthx(I)V': (self, [depth], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.clearDepth(toInt(depth) / 65536);
  },
  'glClearDepthf(F)V': (self, [depth], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.clearDepth(Number(depth) || 0);
  },
  'glClearStencil(I)V': (self, [value], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.clearStencil(toInt(value));
  },
  'glViewport(IIII)V': GLES_METHODS['glViewport(IIII)V'],
  'glScissor(IIII)V': GLES_METHODS['glScissor(IIII)V'],
  'glEnable(I)V': (self, [capability], vm) => setCapability(stateOf(self, vm), capability, true),
  'glDisable(I)V': (self, [capability], vm) => setCapability(stateOf(self, vm), capability, false),
  'glBlendFunc(II)V': GLES_METHODS['glBlendFunc(II)V'],
  'glBlendEquation(I)V': GLES_METHODS['glBlendEquation(I)V'],
  'glBlendColor(FFFF)V': GLES_METHODS['glBlendColor(FFFF)V'],
  'glDepthFunc(I)V': GLES_METHODS['glDepthFunc(I)V'],
  'glDepthMask(Z)V': GLES_METHODS['glDepthMask(Z)V'],
  'glDepthRangef(FF)V': GLES_METHODS['glDepthRangef(FF)V'],
  'glDepthRangex(II)V': (self, [near, far], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.depthRange(toInt(near) / 65536, toInt(far) / 65536);
  },
  'glColorMask(ZZZZ)V': GLES_METHODS['glColorMask(ZZZZ)V'],
  'glCullFace(I)V': GLES_METHODS['glCullFace(I)V'],
  'glFrontFace(I)V': GLES_METHODS['glFrontFace(I)V'],
  'glLineWidth(F)V': GLES_METHODS['glLineWidth(F)V'],
  'glLineWidthx(I)V': (self, [width], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.lineWidth(toInt(width) / 65536);
  },
  'glPolygonOffset(FF)V': GLES_METHODS['glPolygonOffset(FF)V'],
  'glPolygonOffsetx(II)V': (self, [factor, units], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl) gl.polygonOffset(toInt(factor) / 65536, toInt(units) / 65536);
  },
  'glPixelStorei(II)V': GLES_METHODS['glPixelStorei(II)V'],
  'glFinish()V': GLES_METHODS['glFinish()V'],
  'glFlush()V': GLES_METHODS['glFlush()V'],
  'glHint(II)V': GLES_METHODS['glHint(II)V'],
  'glSampleCoveragex(IZ)V': (self, [value, invert], vm) => {
    const gl = glOf(stateOf(self, vm));
    if (gl && gl.sampleCoverage) gl.sampleCoverage(toInt(value) / 65536, !!invert);
  },
  'glStencilFunc(III)V': GLES_METHODS['glStencilFunc(III)V'],
  'glStencilMask(I)V': GLES_METHODS['glStencilMask(I)V'],
  'glStencilOp(III)V': GLES_METHODS['glStencilOp(III)V'],

  /* ---- 矩阵 ---- */
  'glMatrixMode(I)V': (self, [mode], vm) => {
    stateOf(self, vm).matrixMode = toInt(mode);
  },
  'glLoadIdentity()V': (self, _args, vm) => {
    setCurrentMatrix(stateOf(self, vm), identityMatrix());
  },
  'glLoadMatrixf([FI)V': (self, [matrix, offset], vm) => {
    setCurrentMatrix(stateOf(self, vm), matrixFromJavaArray(matrix, offset, 16));
  },
  'glLoadMatrixx([II)V': (self, [matrix, offset], vm) => {
    const values = readBufferValues(matrix, 16, toInt(offset)).map((value) => toInt(value) / 65536);
    const out = new Array(16).fill(0);
    for (let i = 0; i < Math.min(16, values.length); i++) out[i] = values[i];
    setCurrentMatrix(stateOf(self, vm), out);
  },
  'glLoadMatrixf(Ljava/nio/FloatBuffer;)V': (self, [matrix], vm) => {
    setCurrentMatrix(stateOf(self, vm), matrixFromFloatBuffer(matrix, 0));
  },
  'glLoadMatrixx(Ljava/nio/IntBuffer;)V': (self, [matrix], vm) => {
    const peer = nioPeer(matrix);
    const values = peer ? readBufferValues(peer, 16, peer.position) : [];
    const out = new Array(16).fill(0);
    for (let i = 0; i < Math.min(16, values.length); i++) out[i] = toInt(values[i]) / 65536;
    setCurrentMatrix(stateOf(self, vm), out);
  },
  'glMultMatrixf([FI)V': (self, [matrix, offset], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), matrixFromJavaArray(matrix, offset, 16)));
  },
  'glMultMatrixx([II)V': (self, [matrix, offset], vm) => {
    const values = readBufferValues(matrix, 16, toInt(offset)).map((value) => toInt(value) / 65536);
    const out = new Array(16).fill(0);
    for (let i = 0; i < Math.min(16, values.length); i++) out[i] = values[i];
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), out));
  },
  'glMultMatrixf(Ljava/nio/FloatBuffer;)V': (self, [matrix], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), matrixFromFloatBuffer(matrix, 0)));
  },
  'glMultMatrixx(Ljava/nio/IntBuffer;)V': (self, [matrix], vm) => {
    const peer = nioPeer(matrix);
    const values = peer ? readBufferValues(peer, 16, peer.position) : [];
    const out = new Array(16).fill(0);
    for (let i = 0; i < Math.min(16, values.length); i++) out[i] = toInt(values[i]) / 65536;
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), out));
  },
  'glTranslatef(FFF)V': (self, [x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), translationMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
  },
  'glTranslatex(III)V': (self, [x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), translationMatrix(toInt(x) / 65536, toInt(y) / 65536, toInt(z) / 65536)));
  },
  'glRotatef(FFFF)V': (self, [angle, x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1)));
  },
  'glRotatex(IIII)V': (self, [angle, x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), rotationMatrix(toInt(angle) / 65536, toInt(x) / 65536, toInt(y) / 65536, toInt(z) / 65536)));
  },
  'glScalef(FFF)V': (self, [x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), scaleMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
  },
  'glScalex(III)V': (self, [x, y, z], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), scaleMatrix(toInt(x) / 65536, toInt(y) / 65536, toInt(z) / 65536)));
  },
  'glOrthof(FFFFFF)V': (self, [left, right, bottom, top, near, far], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), orthoMatrix(Number(left) || 0, Number(right) || 0, Number(bottom) || 0, Number(top) || 0, Number(near) || 0, Number(far) || 0)));
  },
  'glOrthox(IIIIII)V': (self, args, vm) => {
    const values = args.map((value) => toInt(value) / 65536);
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), orthoMatrix(values[0], values[1], values[2], values[3], values[4], values[5])));
  },
  'glFrustumf(FFFFFF)V': (self, [left, right, bottom, top, near, far], vm) => {
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), frustumMatrix(Number(left) || 0, Number(right) || 0, Number(bottom) || 0, Number(top) || 0, Number(near) || 0, Number(far) || 0)));
  },
  'glFrustumx(IIIIII)V': (self, args, vm) => {
    const values = args.map((value) => toInt(value) / 65536);
    const state = stateOf(self, vm);
    setCurrentMatrix(state, multiply4(currentMatrix(state), frustumMatrix(values[0], values[1], values[2], values[3], values[4], values[5])));
  },
  'glPushMatrix()V': (self, _args, vm) => pushMatrix(stateOf(self, vm)),
  'glPopMatrix()V': (self, _args, vm) => popMatrix(stateOf(self, vm)),

  /* ---- 颜色 / 法线 ---- */
  'glColor4f(FFFF)V': (self, [r, g, b, a], vm) => {
    stateOf(self, vm).currentColor = [Number(r) || 0, Number(g) || 0, Number(b) || 0, Number(a) || 0];
  },
  'glColor4x(IIII)V': (self, [r, g, b, a], vm) => {
    stateOf(self, vm).currentColor = [toInt(r) / 65536, toInt(g) / 65536, toInt(b) / 65536, toInt(a) / 65536];
  },
  'glColor4ub(BBBB)V': (self, [r, g, b, a], vm) => {
    stateOf(self, vm).currentColor = [(toInt(r) & 0xff) / 255, (toInt(g) & 0xff) / 255, (toInt(b) & 0xff) / 255, (toInt(a) & 0xff) / 255];
  },
  'glNormal3f(FFF)V': (self, [x, y, z], vm) => {
    stateOf(self, vm).currentNormal = [Number(x) || 0, Number(y) || 0, Number(z) || 1];
  },
  'glNormal3x(III)V': (self, [x, y, z], vm) => {
    stateOf(self, vm).currentNormal = [toInt(x) / 65536, toInt(y) / 65536, toInt(z) / 65536];
  },
  'glShadeModel(I)V': (self, [mode], vm) => {
    stateOf(self, vm).shadeModel = toInt(mode);
  },

  /* ---- 顶点数组 ---- */
  'glEnableClientState(I)V': (self, [capability], vm) => {
    stateOf(self, vm).enabledClient.add(toInt(capability));
  },
  'glDisableClientState(I)V': (self, [capability], vm) => {
    stateOf(self, vm).enabledClient.delete(toInt(capability));
  },
  'glVertexPointer(IIILjava/nio/Buffer;)V': (self, [size, type, stride, buffer], vm) => {
    setPointer(stateOf(self, vm), 'vertex', size, type, stride, buffer);
  },
  'glColorPointer(IIILjava/nio/Buffer;)V': (self, [size, type, stride, buffer], vm) => {
    setPointer(stateOf(self, vm), 'color', size, type, stride, buffer);
  },
  'glNormalPointer(IILjava/nio/Buffer;)V': (self, [type, stride, buffer], vm) => {
    setPointer(stateOf(self, vm), 'normal', 3, type, stride, buffer);
  },
  'glTexCoordPointer(IIILjava/nio/Buffer;)V': (self, [size, type, stride, buffer], vm) => {
    setPointer(stateOf(self, vm), 'texcoord', size, type, stride, buffer);
  },
  'glDrawArrays(III)V': (self, [mode, first, count], vm) => {
    fixedFunctionDraw(stateOf(self, vm), mode, first, count, null);
  },
  'glDrawElements(IIILjava/nio/Buffer;)V': (self, [mode, count, type, buffer], vm) => {
    const indices = readIndices(buffer, count, type);
    fixedFunctionDraw(stateOf(self, vm), mode, 0, 0, indices);
  },

  /* ---- 纹理 ---- */
  'glGenTextures(I[II)V': GLES_METHODS['glGenTextures(I[II)V'],
  'glBindTexture(II)V': (self, [target, texture], vm) => {
    bindTextureObject(stateOf(self, vm), target, texture);
  },
  'glDeleteTextures(I[II)V': GLES_METHODS['glDeleteTextures(I[II)V'],
  'glTexParameteri(III)V': GLES_METHODS['glTexParameteri(III)V'],
  'glTexParameterx(III)V': GLES_METHODS['glTexParameteri(III)V'],
  'glTexParameterf(IIF)V': GLES_METHODS['glTexParameterf(IIF)V'],
  'glTexImage2D(IIIIIIIILjava/nio/Buffer;)V': GLES_METHODS['glTexImage2D(IIIIIIIILjava/nio/Buffer;)V'],
  'glTexSubImage2D(IIIIIIIILjava/nio/Buffer;)V': GLES_METHODS['glTexSubImage2D(IIIIIIIILjava/nio/Buffer;)V'],
  'glTexEnvx(III)V': (self, [target, pname, param], vm) => {
    if (toInt(target) === GL_TEXTURE_ENV && toInt(pname) === GL_TEXTURE_ENV_MODE) stateOf(self, vm).texEnvMode = toInt(param);
  },
  'glTexEnvf(IIF)V': (self, [target, pname, param], vm) => {
    if (toInt(target) === GL_TEXTURE_ENV && toInt(pname) === GL_TEXTURE_ENV_MODE) stateOf(self, vm).texEnvMode = toInt(param);
  },
  'glTexEnvfv(II[FI)V': (self, [target, pname, params], vm) => {
    if (toInt(target) === GL_TEXTURE_ENV && toInt(pname) === GL_TEXTURE_ENV_MODE) {
      stateOf(self, vm).texEnvMode = toInt(readBufferValues(params, 1, 0)[0]);
    }
  },
  'glTexEnvxv(II[II)V': (self, [target, pname, params], vm) => {
    if (toInt(target) === GL_TEXTURE_ENV && toInt(pname) === GL_TEXTURE_ENV_MODE) {
      stateOf(self, vm).texEnvMode = toInt(readBufferValues(params, 1, 0)[0]);
    }
  },
  'glActiveTexture(I)V': GLES_METHODS['glActiveTexture(I)V'],
  'glClientActiveTexture(I)V': (self, [unit], vm) => {
    const raw = toInt(unit);
    stateOf(self, vm).activeUnit = raw >= 0x84c0 ? raw - 0x84c0 : raw;
  },

  /* ---- 光照 / 材质 / 雾 ---- */
  'glLightf(IIF)V': (self, [light, pname, value], vm) => {
    applyLightScalar(stateOf(self, vm), light, pname, value);
  },
  'glLightx(III)V': (self, [light, pname, value], vm) => {
    applyLightScalar(stateOf(self, vm), light, pname, toInt(value) / 65536);
  },
  'glLightfv(II[FI)V': (self, [light, pname, params, offset], vm) => {
    applyLightVector(stateOf(self, vm), light, pname, readFloatArrayArg(params, offset, 4));
  },
  'glLightfv(IILjava/nio/FloatBuffer;)V': (self, [light, pname, params], vm) => {
    applyLightVector(stateOf(self, vm), light, pname, readFloatBufferArg(params, 0, 4));
  },
  'glLightxv(II[II)V': (self, [light, pname, params, offset], vm) => {
    const values = readBufferValues(params, 4, toInt(offset)).map((value) => toInt(value) / 65536);
    applyLightVector(stateOf(self, vm), light, pname, values);
  },
  'glLightxv(IILjava/nio/IntBuffer;)V': (self, [light, pname, params], vm) => {
    const peer = nioPeer(params);
    const values = peer ? readBufferValues(peer, 4, peer.position).map((value) => toInt(value) / 65536) : [];
    applyLightVector(stateOf(self, vm), light, pname, values);
  },
  'glLightModelf(IF)V': (self, [pname, value], vm) => {
    applyLightModelScalar(stateOf(self, vm), pname, value);
  },
  'glLightModelx(II)V': (self, [pname, value], vm) => {
    applyLightModelScalar(stateOf(self, vm), pname, toInt(value) / 65536);
  },
  'glLightModelfv(I[FI)V': (self, [pname, params, offset], vm) => {
    applyLightModelVector(stateOf(self, vm), pname, readFloatArrayArg(params, offset, 4));
  },
  'glLightModelfv(ILjava/nio/FloatBuffer;)V': (self, [pname, params], vm) => {
    applyLightModelVector(stateOf(self, vm), pname, readFloatBufferArg(params, 0, 4));
  },
  'glLightModelxv(I[II)V': (self, [pname, params, offset], vm) => {
    applyLightModelVector(stateOf(self, vm), pname, readBufferValues(params, 4, toInt(offset)).map((value) => toInt(value) / 65536));
  },
  'glLightModelxv(ILjava/nio/IntBuffer;)V': (self, [pname, params], vm) => {
    const peer = nioPeer(params);
    applyLightModelVector(stateOf(self, vm), pname, peer ? readBufferValues(peer, 4, peer.position).map((value) => toInt(value) / 65536) : []);
  },
  'glMaterialf(IIF)V': (self, [face, pname, value], vm) => {
    if (toInt(pname) === GL_SHININESS) stateOf(self, vm).material.shininess = Number(value) || 0;
  },
  'glMaterialx(III)V': (self, [face, pname, value], vm) => {
    if (toInt(pname) === GL_SHININESS) stateOf(self, vm).material.shininess = toInt(value) / 65536;
  },
  'glMaterialfv(II[FI)V': (self, [face, pname, params, offset], vm) => {
    applyMaterial(stateOf(self, vm), pname, readFloatArrayArg(params, offset, 4));
  },
  'glMaterialfv(IILjava/nio/FloatBuffer;)V': (self, [face, pname, params], vm) => {
    applyMaterial(stateOf(self, vm), pname, readFloatBufferArg(params, 0, 4));
  },
  'glMaterialxv(II[II)V': (self, [face, pname, params, offset], vm) => {
    applyMaterial(stateOf(self, vm), pname, readBufferValues(params, 4, toInt(offset)).map((value) => toInt(value) / 65536));
  },
  'glMaterialxv(IILjava/nio/IntBuffer;)V': (self, [face, pname, params], vm) => {
    const peer = nioPeer(params);
    applyMaterial(stateOf(self, vm), pname, peer ? readBufferValues(peer, 4, peer.position).map((value) => toInt(value) / 65536) : []);
  },
  'glFogf(IF)V': (self, [pname, value], vm) => applyFog(stateOf(self, vm), pname, Number(value) || 0, true),
  'glFogx(II)V': (self, [pname, value], vm) => {
    const scaled = toInt(pname) === GL_FOG_MODE ? toInt(value) : toInt(value) / 65536;
    applyFog(stateOf(self, vm), pname, scaled, true);
  },
  'glFogfv(I[FI)V': (self, [pname, params, offset], vm) => applyFogVector(stateOf(self, vm), pname, readFloatArrayArg(params, offset, 4)),
  'glFogfv(ILjava/nio/FloatBuffer;)V': (self, [pname, params], vm) => applyFogVector(stateOf(self, vm), pname, readFloatBufferArg(params, 0, 4)),
  'glFogxv(I[II)V': (self, [pname, params, offset], vm) => applyFogVector(stateOf(self, vm), pname, readBufferValues(params, 4, toInt(offset)).map((value) => toInt(value) / 65536)),
  'glFogxv(ILjava/nio/IntBuffer;)V': (self, [pname, params], vm) => {
    const peer = nioPeer(params);
    applyFogVector(stateOf(self, vm), pname, peer ? readBufferValues(peer, 4, peer.position).map((value) => toInt(value) / 65536) : []);
  },
  'glAlphaFunc(IF)V': (self, [func, reference], vm) => {
    const state = stateOf(self, vm);
    state.alphaTest.func = toInt(func);
    state.alphaTest.ref = Number(reference) || 0;
  },
  'glAlphaFuncx(II)V': (self, [func, reference], vm) => {
    const state = stateOf(self, vm);
    state.alphaTest.func = toInt(func);
    state.alphaTest.ref = toInt(reference) / 65536;
  },
  'glMultiTexCoord4f(IFFFF)V': (self, [unit, s, t, r, q], vm) => {
    const state = stateOf(self, vm);
    const raw = toInt(unit);
    const index = raw >= 0x84c0 ? raw - 0x84c0 : raw;
    if (!state.multiTexCoords) state.multiTexCoords = {};
    state.multiTexCoords[index] = [Number(s) || 0, Number(t) || 0, Number(r) || 0, Number(q) || 1];
  },
  'glMultiTexCoord4x(IIIII)V': (self, [unit, s, t, r, q], vm) => {
    const state = stateOf(self, vm);
    const raw = toInt(unit);
    const index = raw >= 0x84c0 ? raw - 0x84c0 : raw;
    if (!state.multiTexCoords) state.multiTexCoords = {};
    state.multiTexCoords[index] = [toInt(s) / 65536, toInt(t) / 65536, toInt(r) / 65536, toInt(q) / 65536];
  },
  'glPointSize(F)V': (self, [size], vm) => {
    stateOf(self, vm).pointSize = Math.max(1, Number(size) || 1);
  },
  'glPointSizex(I)V': (self, [size], vm) => {
    stateOf(self, vm).pointSize = Math.max(1, toInt(size) / 65536);
  },

  /* ---- 查询 ---- */
  'glGetIntegerv(I[II)V': (self, [name, values, offset], vm) => {
    const all = getParameterValues(stateOf(self, vm), name);
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, all);
  },
  'glGetFloatv(I[FI)V': (self, [name, values, offset], vm) => {
    const all = getParameterValues(stateOf(self, vm), name);
    writeFloatOutput(offset ? shiftArray(values, toInt(offset)) : values, all);
  },
  'glGetIntegerv(ILjava/nio/IntBuffer;)V': (self, [name, values], vm) => {
    fillIntBuffer(values, getParameterValues(stateOf(self, vm), name));
  },
  'glGetFloatv(ILjava/nio/FloatBuffer;)V': (self, [name, values], vm) => {
    const all = getParameterValues(stateOf(self, vm), name).map((value) => Number(value) || 0);
    if (values?.$peer?.kind === 'buffer') writeBufferValues(values, all, values.$peer.position);
    else writeFloatOutput(values, all);
  },
  'glGetBooleanv(ILjava/nio/IntBuffer;)V': (self, [name, values], vm) => {
    fillIntBuffer(values, getParameterValues(stateOf(self, vm), name).map((value) => (value ? 1 : 0)));
  },
};

function applyLightScalar(state, light, pname, value) {
  const index = toInt(light) - GL_LIGHT0;
  const target = state.lighting.lights[index];
  if (!target) return;
  if (toInt(pname) === GL_POSITION) target.position = [0, 0, 0, 0];
  else if (toInt(pname) === GL_DIFFUSE) target.diffuse = [value, value, value, 1];
  else if (toInt(pname) === GL_AMBIENT) target.ambient = [value, value, value, 1];
  else if (toInt(pname) === GL_SPECULAR) target.specular = [value, value, value, 1];
}

function applyLightVector(state, light, pname, values) {
  const index = toInt(light) - GL_LIGHT0;
  const target = state.lighting.lights[index];
  if (!target || !values.length) return;
  const vector = [
    Number(values[0]) || 0,
    Number(values[1]) || 0,
    Number(values[2]) || 0,
    values.length > 3 ? Number(values[3]) || 0 : 1,
  ];
  const name = toInt(pname);
  if (name === GL_POSITION) target.position = vector;
  else if (name === GL_DIFFUSE) target.diffuse = vector;
  else if (name === GL_AMBIENT) target.ambient = vector;
  else if (name === GL_SPECULAR) target.specular = vector;
}

function applyLightModelScalar(state, pname, value) {
  if (toInt(pname) === GL_LIGHT_MODEL_AMBIENT) state.lighting.lightModelAmbient = [value, value, value, 1];
}

function applyLightModelVector(state, pname, values) {
  if (toInt(pname) !== GL_LIGHT_MODEL_AMBIENT || !values.length) return;
  state.lighting.lightModelAmbient = [values[0] || 0, values[1] || 0, values[2] || 0, values.length > 3 ? values[3] : 1];
}

function applyMaterial(state, pname, values) {
  if (!values.length) return;
  const name = toInt(pname);
  const vector = [values[0] || 0, values[1] || 0, values[2] || 0, values.length > 3 ? values[3] || 0 : 1];
  if (name === GL_AMBIENT) state.material.ambient = vector;
  else if (name === GL_DIFFUSE) state.material.diffuse = vector;
  else if (name === GL_SPECULAR) state.material.specular = vector;
  else if (name === GL_EMISSION) state.material.emission = vector;
  else if (name === GL_SHININESS) state.material.shininess = values[0] || 0;
}

function applyFog(state, pname, value, scalar) {
  const name = toInt(pname);
  if (name === GL_FOG_MODE) state.fog.mode = toInt(value);
  else if (name === GL_FOG_DENSITY) state.fog.density = Number(value) || 0;
  else if (name === GL_FOG_START) state.fog.start = Number(value) || 0;
  else if (name === GL_FOG_END) state.fog.end = Number(value) || 0;
  void scalar;
}

function applyFogVector(state, pname, values) {
  if (toInt(pname) !== GL_FOG_COLOR || !values.length) return;
  state.fog.color = [values[0] || 0, values[1] || 0, values[2] || 0, values.length > 3 ? values[3] : 1];
}

/* ------------------------------------------------------------------ */
/* EGL                                                                 */
/* ------------------------------------------------------------------ */

function eglDisplayObject(vm) {
  const object = vm.allocateRawObject(EGL_DISPLAY);
  object.$peer = { kind: 'display', id: 1, vm };
  vm._eglDisplay = object;
  return object;
}

function eglConfigObject(vm, index = 0, attribs = null) {
  const object = vm.allocateRawObject(EGL_CONFIG);
  object.$peer = {
    kind: 'config',
    id: index + 1,
    vm,
    attribs: attribs || {
      0x3021: 8,
      0x3022: 8,
      0x3023: 8,
      0x3024: 8,
      0x3025: 24,
      0x3026: 8,
      0x3033: 0x0004,
      0x3040: 0x0004,
    },
  };
  return object;
}

function eglSurfaceObject(vm, options = {}) {
  const object = vm.allocateRawObject(EGL_SURFACE);
  const view = options.view ?? null;
  object.$peer = {
    kind: 'surface',
    id: 1,
    vm,
    width: options.width ?? (view?.getWidth?.() || 0),
    height: options.height ?? (view?.getHeight?.() || 0),
    target: options.target ?? null,
    view,
  };
  return object;
}

function eglContextObject(vm, options = {}) {
  const object = vm.allocateRawObject(EGL_CONTEXT);
  const state = options.state || createGlState(vm, {
    width: options.width ?? (vm?.screen?.width || 0),
    height: options.height ?? (vm?.screen?.height || 0),
    clientVersion: options.clientVersion || 2,
  });
  const glObject = createGlObject(vm, state);
  object.$peer = { kind: 'context', state, gl: glObject };
  object.gl = glObject;
  vm._eglContext = object;
  return object;
}

function eglSingleton(vm) {
  if (vm._egl10Object) return vm._egl10Object;
  const object = vm.allocateRawObject('Ljavax/microedition/khronos/egl/EGL10;');
  vm.registry.getPeer(object, 'Ljavax/microedition/khronos/egl/EGL10;');
  vm._egl10Object = object;
  vm._egl10 = object;
  return object;
}

function configAttribValue(attribute) {
  switch (toInt(attribute) & 0xffff) {
    case 0x3020: return 0;
    case 0x3021: return 8;
    case 0x3022: return 8;
    case 0x3023: return 8;
    case 0x3024: return 8;
    case 0x3025: return 24;
    case 0x3026: return 8;
    case 0x3027: return 1;
    case 0x302d: return 0;
    case 0x302f: return 1;
    case 0x3031: return 4;
    case 0x3032: return 0;
    case 0x3033: return 0x0004;
    case 0x3040: return 0x0004;
    case 0x3034: return 0;
    case 0x3035: return 0;
    case 0x3036: return 0;
    case 0x3037: return 0;
    case 0x3038: return 0;
    default: return 0;
  }
}

function configAttribOf(config, attribute) {
  const stored = config?.$peer?.attribs?.[toInt(attribute) & 0xffff];
  return stored === undefined ? configAttribValue(attribute) : stored;
}

function readAttribPairs(source) {
  const values = readBufferValues(source, arrayLength(source), 0).map((value) => toInt(value));
  const map = {};
  for (let i = 0; i + 1 < values.length; i += 2) {
    if (values[i] === 0x3038) break;
    map[values[i] & 0xffff] = values[i + 1];
  }
  return map;
}

function eglContextVersion(attribs) {
  const map = readAttribPairs(attribs);
  return map[0x3098] || 2;
}

function surfaceTargetView(target) {
  return target?.$peer?.view ?? target?.$view ?? target?.view ?? null;
}

function eglSurfaceView(surface) {
  return surface?.$peer?.view ?? surfaceTargetView(surface?.$peer?.target) ?? null;
}

function EGL10MethodsImpl(vm) {
  void vm;
  return {
    'eglGetDisplay(Ljava/lang/Object;)Ljavax/microedition/khronos/egl/EGLDisplay;': (self) => self.display,
    'eglGetCurrentDisplay()Ljavax/microedition/khronos/egl/EGLDisplay;': (self) => self.display,
    'eglInitialize(Ljavax/microedition/khronos/egl/EGLDisplay;[I)Z': (self, [_display, version], callVm) => {
      writeIntArray(version, 0, 1);
      writeIntArray(version, 1, 4);
      if (callVm) callVm._eglDisplay = self.display;
      return true;
    },
    'eglTerminate(Ljavax/microedition/khronos/egl/EGLDisplay;)Z': () => true,
    'eglGetError()I': () => EGL_SUCCESS,
    'eglGetConfigs(Ljavax/microedition/khronos/egl/EGLDisplay;[Ljavax/microedition/khronos/egl/EGLConfig;I[I)Z': (self, [_display, configs, size, num], callVm) => {
      const capacity = arrayLength(configs);
      const count = Math.min(capacity, Math.max(0, toInt(size)), 1);
      writeIntArray(num, 0, count || 1);
      for (let i = 0; i < count; i++) writeObjectArray(configs, i, eglConfigObject(callVm || self.vm, i));
      return true;
    },
    'eglGetConfigAttrib(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;I[I)Z': (_self, [_display, config, attribute, value]) => {
      writeIntArray(value, 0, configAttribOf(config, attribute));
      return true;
    },
    'eglChooseConfig(Ljavax/microedition/khronos/egl/EGLDisplay;[I[Ljavax/microedition/khronos/egl/EGLConfig;I[I)Z': (self, [_display, attribs, configs, size, num], callVm) => {
      const requested = readAttribPairs(attribs);
      const capacity = arrayLength(configs);
      const count = Math.min(capacity, Math.max(0, toInt(size)), 1);
      writeIntArray(num, 0, count || 1);
      for (let i = 0; i < count; i++) {
        writeObjectArray(configs, i, eglConfigObject(callVm || self.vm, i, requested));
      }
      return true;
    },
    'eglQueryString(Ljavax/microedition/khronos/egl/EGLDisplay;I)Ljava/lang/String;': (_self, [_display, name]) => {
      switch (toInt(name) & 0xffff) {
        case 0x3053: return 'Android';
        case 0x3054: return '1.4 apk.js';
        case 0x3055: return 'EGL_KHR_image_base EGL_KHR_gl_texture_2D_image EGL_ANDROID_presentation_time';
        case 0x308d: return 'OpenGL_ES';
        default: return 'apk.js';
      }
    },
    'eglCreateContext(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljavax/microedition/khronos/egl/EGLContext;[I)Ljavax/microedition/khronos/egl/EGLContext;': (self, [_display, config, _share, attribs], callVm) => {
      const ownerVm = callVm || self.vm;
      return eglContextObject(ownerVm, {
        clientVersion: eglContextVersion(attribs),
        width: ownerVm?.screen?.width || 0,
        height: ownerVm?.screen?.height || 0,
      });
    },
    'eglDestroyContext(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLContext;)Z': (self, [_display, context]) => {
      if (context?.$peer) context.$peer.destroyed = true;
      return true;
    },
    'eglMakeCurrent(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;Ljavax/microedition/khronos/egl/EGLSurface;Ljavax/microedition/khronos/egl/EGLContext;)Z': (self, [_display, draw, read, context], callVm) => {
      const ownerVm = callVm || self.vm;
      ownerVm._eglCurrentContext = context ?? null;
      ownerVm._eglCurrentSurface = draw ?? null;
      ownerVm._eglCurrentReadSurface = read ?? null;
      ownerVm._glState = context?.$peer?.state ?? null;
      const view = eglSurfaceView(draw);
      if (ownerVm._glState && view) ownerVm._glState.surface = { view, width: view.getWidth?.() || 0, height: view.getHeight?.() || 0 };
      return true;
    },
    'eglGetCurrentContext()Ljavax/microedition/khronos/egl/EGLContext;': (self) => self.vm?._eglCurrentContext ?? null,
    'eglCreateWindowSurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljava/lang/Object;[I)Ljavax/microedition/khronos/egl/EGLSurface;': (self, [_display, _config, nativeWindow], callVm) => {
      const ownerVm = callVm || self.vm;
      const view = surfaceTargetView(nativeWindow);
      return eglSurfaceObject(ownerVm, {
        view,
        target: nativeWindow ?? null,
        width: view?.getWidth?.() || ownerVm?.screen?.width || 0,
        height: view?.getHeight?.() || ownerVm?.screen?.height || 0,
      });
    },
    'eglCreatePbufferSurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;[I)Ljavax/microedition/khronos/egl/EGLSurface;': (self, [_display, _config, attribs], callVm) => {
      const attributes = readAttribPairs(attribs);
      return eglSurfaceObject(callVm || self.vm, {
        width: attributes[0x3057] || 0,
        height: attributes[0x3056] || 0,
      });
    },
    'eglCreatePixmapSurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljava/lang/Object;[I)Ljavax/microedition/khronos/egl/EGLSurface;': (self, [_display, _config, nativePixmap], callVm) =>
      eglSurfaceObject(callVm || self.vm, { target: nativePixmap ?? null }),
    'eglDestroySurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;)Z': (self, [_display, surface]) => {
      if (surface?.$peer) surface.$peer.destroyed = true;
      if (self.vm?._eglCurrentSurface === surface) self.vm._eglCurrentSurface = null;
      return true;
    },
    'eglSwapBuffers(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;)Z': (self, [_display, surface], callVm) => {
      const ownerVm = callVm || self.vm;
      const view = eglSurfaceView(surface);
      view?.invalidate?.();
      ownerVm?.screen?.invalidate?.();
      if (surface?.$peer) {
        surface.$peer.width = view?.getWidth?.() || surface.$peer.width || 0;
        surface.$peer.height = view?.getHeight?.() || surface.$peer.height || 0;
      }
      return true;
    },
    'eglGetCurrentSurface(I)Ljavax/microedition/khronos/egl/EGLSurface;': (self, [read], callVm) => {
      const ownerVm = callVm || self.vm;
      return toInt(read) === 0x305a ? ownerVm?._eglCurrentReadSurface ?? null : ownerVm?._eglCurrentSurface ?? null;
    },
    'eglWaitGL()Z': () => true,
    'eglWaitNative(I)Z': () => true,
    'eglWaitNative(ILjava/lang/Object;)Z': () => true,
    'eglCopyBuffers(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;Ljava/lang/Object;)Z': () => true,
    'eglBindAPI(I)Z': () => true,
    'eglQueryAPI()I': () => 0x30a0,
    'eglReleaseThread()Z': () => true,
    'eglSwapInterval(Ljavax/microedition/khronos/egl/EGLDisplay;I)Z': (self, [_display, interval]) => {
      if (self.vm) self.vm._eglSwapInterval = toInt(interval);
      return true;
    },
    'eglQueryContext(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLContext;I[I)Z': (self, [_display, context, attribute, value]) => {
      const attributeId = toInt(attribute);
      let result = 0;
      if (attributeId === 0x3028) result = 1;
      else if (attributeId === 0x3098) result = context?.$peer?.clientVersion || 2;
      else if (attributeId === 0x3097) result = 0x30a0;
      writeIntArray(value, 0, result);
      return true;
    },
    'eglQuerySurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;I[I)Z': (self, [_display, surface, attribute, value], callVm) => {
      const attributeId = toInt(attribute);
      const view = eglSurfaceView(surface);
      const ownerVm = callVm || self.vm;
      let result = 0;
      if (attributeId === 0x3057) result = view?.getWidth?.() || surface?.$peer?.width || Number(ownerVm?.screen?.width) || 0;
      else if (attributeId === 0x3056) result = view?.getHeight?.() || surface?.$peer?.height || Number(ownerVm?.screen?.height) || 0;
      else if (attributeId === 0x3028) result = 1;
      writeIntArray(value, 0, result);
      return true;
    },
  };
}

/* ------------------------------------------------------------------ */
/* GLSurfaceView                                                      */
/* ------------------------------------------------------------------ */

class GLSurfaceViewPeer {
  constructor(vm, object) {
    this.vm = vm;
    this.object = object;
    this.renderer = null;
    this.clientVersion = 2;
    this.renderMode = 1;
    this.debugFlags = 0;
    this.eglContextFactory = null;
    this.eglWindowSurfaceFactory = null;
    this.eglConfigChooser = null;
    this.glWrapper = null;
    this.preserveEGLContextOnPause = false;
    this.paused = false;
    this.destroyed = false;
    this.glState = null;
    this.glObject = null;
    this.created = false;
    this.needFrame = false;
    this.frameScheduled = false;
    this.drawing = false;
    this.lastWidth = 0;
    this.lastHeight = 0;
    this.surfaceHolder = null;
    this.surfaceWidth = 0;
    this.surfaceHeight = 0;
    this.eglDisplay = null;
    this.eglConfig = null;
    this.eglContext = null;
    this.eglSurface = null;
    this.eglSurfaceCreated = false;
    this.finalized = false;
    this.$view = new View(vm?.contextObject ?? null);
    this.$view.vm = vm;
    this.$view.$descriptor = 'Landroid/opengl/GLSurfaceView;';
    this.$view.$javaObject = object;
    this.$view.onDraw = (canvas) => this.present(canvas);
    object.$view = this.$view;
  }

  ensureState(width = 0, height = 0) {
    if (this.glState) return this.glState;
    this.glState = createGlState(this.vm, {
      width: width || this.$view.getWidth() || 0,
      height: height || this.$view.getHeight() || 0,
      clientVersion: this.clientVersion,
    });
    this.glObject = createGlObject(this.vm, this.glState);
    if (this.glWrapper?.wrapper && this.vm) {
      try {
        const wrapped = this.vm.invokeInterface(
          this.glWrapper.wrapper,
          'wrap',
          '(Ljavax/microedition/khronos/opengles/GL;)Ljavax/microedition/khronos/opengles/GL;',
          [this.glObject],
        );
        this.glWrapper.wrapped = wrapped ?? null;
      } catch (_error) {
        void _error;
      }
    }
    if (this.vm) this.vm._glState = this.glState;
    return this.glState;
  }

  currentGl() {
    this.ensureState();
    this.glObject.$peer.state = this.glState;
    return this.glWrapper?.wrapped ?? this.glObject;
  }

  ensureEgl() {
    if (this.eglDisplay || !this.vm) return;
    this.egl10 = eglSingleton(this.vm);
    this.eglDisplay = this.vm._eglDisplay || eglDisplayObject(this.vm);
    this.eglConfig = eglConfigObject(this.vm, 0);
  }

  createEglSurface(holder) {
    if (!this.vm) return;
    this.ensureEgl();
    const vm = this.vm;
    let context = null;
    let surface = null;
    if (this.eglContextFactory) {
      try {
        context = vm.invokeInterface(
          this.eglContextFactory,
          'createContext',
          '(Ljavax/microedition/khronos/egl/EGL10;Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;)Ljavax/microedition/khronos/egl/EGLContext;',
          [this.egl10, this.eglDisplay, this.eglConfig],
        ) ?? null;
      } catch (_error) {
        void _error;
      }
    }
    if (!context) {
      context = eglContextObject(vm, {
        clientVersion: this.clientVersion,
        width: this.$view.getWidth(),
        height: this.$view.getHeight(),
      });
    }
    const drawable = holder ?? this.surfaceHolder;
    if (this.eglWindowSurfaceFactory) {
      try {
        surface = vm.invokeInterface(
          this.eglWindowSurfaceFactory,
          'createWindowSurface',
          '(Ljavax/microedition/khronos/egl/EGL10;Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljava/lang/Object;)Ljavax/microedition/khronos/egl/EGLSurface;',
          [this.egl10, this.eglDisplay, this.eglConfig, drawable],
        ) ?? null;
      } catch (_error) {
        void _error;
      }
    }
    if (!surface) {
      surface = eglSurfaceObject(vm, {
        view: this.$view,
        target: drawable,
        width: this.$view.getWidth(),
        height: this.$view.getHeight(),
      });
    }
    this.eglContext = context;
    this.eglSurface = surface;
    this.eglSurfaceCreated = true;
    if (context?.$peer?.state) {
      this.glState = context.$peer.state;
      this.glObject = context.$peer.gl;
      if (this.glState) vm._glState = this.glState;
    }
    return surface;
  }

  destroyEglSurface() {
    if (!this.vm) return;
    if (this.eglContextFactory?.destroyContext) {
      try {
        this.vm.invokeInterface(
          this.eglContextFactory,
          'destroyContext',
          '(Ljavax/microedition/khronos/egl/EGL10;Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLContext;)V',
          [this.egl10, this.eglDisplay, this.eglContext],
        );
      } catch (_error) {
        void _error;
      }
    }
    if (this.eglWindowSurfaceFactory?.destroySurface) {
      try {
        this.vm.invokeInterface(
          this.eglWindowSurfaceFactory,
          'destroySurface',
          '(Ljavax/microedition/khronos/egl/EGL10;Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;)V',
          [this.egl10, this.eglDisplay, this.eglSurface],
        );
      } catch (_error) {
        void _error;
      }
    }
    this.eglContext = null;
    this.eglSurface = null;
    this.eglSurfaceCreated = false;
  }

  invokeRenderer(name, args) {
    if (!this.renderer || !this.vm) return;
    const proto = name === 'onDrawFrame'
      ? '(Ljavax/microedition/khronos/opengles/GL10;)V'
      : name === 'onSurfaceChanged'
        ? '(Ljavax/microedition/khronos/opengles/GL10;II)V'
        : '(Ljavax/microedition/khronos/opengles/GL10;Ljavax/microedition/khronos/egl/EGLConfig;)V';
    try {
      this.vm.invokeInterface(this.renderer, name, proto, args);
    } catch (_error) {
      void _error;
    }
  }

  ensureSurface() {
    const width = Math.max(0, this.$view.getWidth() | 0);
    const height = Math.max(0, this.$view.getHeight() | 0);
    const state = this.ensureState(width, height);
    // 与 AOSP 一致：EGL surface 在视图拿到真实尺寸后才算创建完成，
    // 尺寸为 0 时 onSurfaceCreated/onSurfaceChanged 都不触发。
    if (!this.created && width > 0 && height > 0) {
      this.created = true;
      this.invokeRenderer('onSurfaceCreated', [this.currentGl(), eglConfigObject(this.vm, 0)]);
    }
    return state;
  }

  syncSize(width, height) {
    this.ensureSurface();
    if (width <= 0 || height <= 0) return;
    const canvas = this.glState?.canvas;
    if (canvas) {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    }
    if (this.glState?.softwareGles) this.glState.softwareGles.resize(width, height);
    else if (this.glState?.gl?.__apkjsResize) {
      // headless-gl 的绘制缓冲不会跟着画布变，尺寸不一致时用扩展调整（会清空帧缓冲）。
      const gl = this.glState.gl;
      if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) gl.__apkjsResize(width, height);
    }
    if (this.glState) this.glState.surface = { view: this.$view, width, height };
    if (width !== this.lastWidth || height !== this.lastHeight) {
      this.lastWidth = width;
      this.lastHeight = height;
      this.invokeRenderer('onSurfaceChanged', [this.currentGl(), width, height]);
      this.needFrame = true;
    }
  }

  drawFrame() {
    if (this.paused || this.destroyed || this.drawing || !this.renderer || !this.created) return;
    this.drawing = true;
    try {
      this.ensureState(this.lastWidth, this.lastHeight);
      if (this.vm) this.vm._glState = this.glState;
      // 原生 GL 基准按帧耗时换算帧率，帧间隔受垂直同步约束（60fps 上限）
      const nativeRuntime = this.vm?.nativeRuntime;
      nativeRuntime?.beginGpuFrame?.();
      // Node 下把原生 GL 输出接到本视图的软件光栅器上，present 时再上屏。
      if (this.glState?.softwareGles && nativeRuntime?.attachGles) {
        // 原生库可能晚于 GL 上下文创建：补齐共享内存，否则原生顶点数组读不到数据。
        if (!this.glState.softwareGles.memory) this.glState.softwareGles.memory = nativeRuntime.memory;
        nativeRuntime.attachGles(this.glState.softwareGles);
        this.glState.softwareGles.resize(this.lastWidth || this.$view.getWidth(), this.lastHeight || this.$view.getHeight());
      }
      this.invokeRenderer('onDrawFrame', [this.currentGl()]);
      this.needFrame = false;
    } finally {
      this.drawing = false;
    }
  }

  requestRender() {
    const width = this.$view.getWidth();
    const height = this.$view.getHeight();
    this.syncSize(width, height);
    this.drawFrame();
    this.$view.invalidate?.();
    this.scheduleFrame();
  }

  scheduleFrame() {
    if (this.frameScheduled || this.renderMode !== 1 || this.paused || this.destroyed) return;
    this.frameScheduled = true;
    const step = () => {
      this.frameScheduled = false;
      if (this.paused || this.destroyed || !this.renderer) return;
      this.requestRender();
    };
    if (typeof requestAnimationFrame === 'function') {
      this.frameHandle = requestAnimationFrame(step);
    } else {
      // Node 等无 rAF 环境用定时器回退，保证 GLSurfaceView 持续出帧（unref 避免阻止进程退出）
      this.frameHandle = setTimeout(step, 16);
      if (typeof this.frameHandle?.unref === 'function') this.frameHandle.unref();
    }
  }

  present(canvas) {
    const width = this.$view.getWidth();
    const height = this.$view.getHeight();
    if (width <= 0 || height <= 0) return;
    this.syncSize(width, height);
    if (this.needFrame) this.drawFrame();
    const glCanvas = this.glState?.canvas;
    if (!glCanvas) return;
    // 软件光栅器的帧缓冲先刷到 GL 画布，再按视图位置合成到屏幕画布。
    if (this.glState.softwareGles) this.glState.softwareGles.presentTo(glCanvas);
    else if (this.glState.gl) blitWebGlFrame(this.glState, glCanvas);
    // 原生 GL 只在软件光栅器上光栅化：Java 侧即使走真实 WebGL，也要把原生帧合成到同一张画布。
    const nativeGles = this.vm?.nativeRuntime?.gles;
    if (nativeGles && nativeGles !== this.glState.softwareGles) nativeGles.presentTo(glCanvas);
    const context = canvas?.context;
    if (context && typeof context.drawImage === 'function') {
      context.save?.();
      context.drawImage(glCanvas, 0, 0, width, height);
      context.restore?.();
    }
  }
}

const GLSurfaceViewDef = nativeDef('Landroid/opengl/GLSurfaceView;', {
  super: 'Landroid/view/View;',
  ctor: GLSurfaceViewPeer,
  methods: {
    '<init>(Landroid/content/Context;)V': (self, [context]) => {
      if (self.$view) self.$view.context = context ?? self.$view.context;
    },
    '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V': (self, [context]) => {
      if (self.$view) self.$view.context = context ?? self.$view.context;
    },
    'setEGLContextClientVersion(I)V': (self, [version]) => {
      self.clientVersion = Math.max(1, toInt(version));
    },
    'setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V': (self, [renderer]) => {
      self.renderer = renderer ?? null;
      if (!renderer) return;
      self.ensureSurface();
      self.syncSize(self.$view.getWidth(), self.$view.getHeight());
      if (!self.paused) {
        self.drawFrame();
        self.scheduleFrame();
      }
    },
    'setRenderMode(I)V': (self, [mode]) => {
      self.renderMode = toInt(mode);
      if (self.renderMode === 1) self.scheduleFrame();
    },
    'getRenderMode()I': (self) => self.renderMode | 0,
    'requestRender()V': (self) => self.requestRender(),
    'queueEvent(Ljava/lang/Runnable;)V': (self, [runnable], vm) => {
      if (!runnable || !vm) return;
      try {
        vm.invokeInterface(runnable, 'run', '()V', []);
      } catch (_error) {
        void _error;
      }
    },
    'onPause()V': (self) => {
      self.paused = true;
      if (!self.preserveEGLContextOnPause) {
        self.destroyEglSurface();
        self.glState = null;
        self.glObject = null;
        self.created = false;
        self.lastWidth = 0;
        self.lastHeight = 0;
      }
    },
    'onResume()V': (self) => {
      self.paused = false;
      if (!self.eglSurfaceCreated) self.createEglSurface(self.surfaceHolder);
      self.ensureState();
      self.syncSize(self.$view.getWidth(), self.$view.getHeight());
      self.drawFrame();
      self.scheduleFrame();
    },
    'setEGLConfigChooser(IIIIII)V': (self, [red, green, blue, alpha, depth, stencil]) => {
      self.eglConfigChooser = { red, green, blue, alpha, depth, stencil };
    },
    'setEGLConfigChooser(Z)V': (self, [needDepth]) => {
      self.eglConfigChooser = { needDepth: !!needDepth };
    },
    'setEGLConfigChooser(Landroid/opengl/GLSurfaceView$EGLConfigChooser;)V': (self, [chooser]) => {
      self.eglConfigChooser = chooser ?? null;
    },
    'setDebugFlags(I)V': (self, [flags]) => { self.debugFlags = toInt(flags); },
    'getDebugFlags()I': (self) => self.debugFlags | 0,
    'setGLWrapper(Landroid/opengl/GLSurfaceView$GLWrapper;)V': (self, [wrapper]) => {
      self.glWrapper = { wrapper: wrapper ?? null, wrapped: null };
      if (!wrapper || !self.glObject || !self.vm) return;
      try {
        self.glWrapper.wrapped = self.vm.invokeInterface(
          wrapper,
          'wrap',
          '(Ljavax/microedition/khronos/opengles/GL;)Ljavax/microedition/khronos/opengles/GL;',
          [self.glObject],
        ) ?? null;
      } catch (_error) {
        void _error;
      }
    },
    'setEGLContextFactory(Landroid/opengl/GLSurfaceView$EGLContextFactory;)V': (self, [factory]) => {
      self.eglContextFactory = factory ?? null;
    },
    'setEGLWindowSurfaceFactory(Landroid/opengl/GLSurfaceView$EGLWindowSurfaceFactory;)V': (self, [factory]) => {
      self.eglWindowSurfaceFactory = factory ?? null;
    },
    'getPreserveEGLContextOnPause()Z': (self) => (self.preserveEGLContextOnPause ? 1 : 0),
    'setPreserveEGLContextOnPause(Z)V': (self, [preserve]) => { self.preserveEGLContextOnPause = !!preserve; },
    'surfaceCreated(Landroid/view/SurfaceHolder;)V': (self, [holder]) => {
      self.surfaceHolder = holder ?? self.surfaceHolder;
      self.paused = false;
      self.createEglSurface(self.surfaceHolder);
      self.created = false;
      self.ensureSurface();
      self.syncSize(self.$view.getWidth(), self.$view.getHeight());
      if (!self.paused) {
        self.drawFrame();
        self.scheduleFrame();
      }
    },
    'surfaceDestroyed(Landroid/view/SurfaceHolder;)V': (self) => {
      self.destroyEglSurface();
      self.surfaceHolder = null;
      self.created = false;
      self.paused = true;
    },
    'surfaceChanged(Landroid/view/SurfaceHolder;III)V': (self, [_holder, _format, width, height]) => {
      self.surfaceWidth = toInt(width);
      self.surfaceHeight = toInt(height);
      self.syncSize(self.surfaceWidth, self.surfaceHeight);
      self.drawFrame();
    },
    'surfaceRedrawNeeded(Landroid/view/SurfaceHolder;)V': (self) => {
      self.drawFrame();
    },
    'surfaceRedrawNeededAsync(Landroid/view/SurfaceHolder;Ljava/lang/Runnable;)V': (self, [_holder, runnable], vm) => {
      self.drawFrame();
      if (!runnable || !vm) return;
      try {
        vm.invokeInterface(runnable, 'run', '()V', []);
      } catch (_error) {
        void _error;
      }
    },
    'finalize()V': (self) => {
      self.finalized = true;
      self.destroyed = true;
      self.destroyEglSurface();
      self.renderer = null;
      self.glState = null;
      self.glObject = null;
    },
  },
});

/* ------------------------------------------------------------------ */
/* android.opengl.Matrix                                              */
/* ------------------------------------------------------------------ */

function readMatrixParam(source, offset) {
  if (isNioBuffer(source)) return matrixFromFloatBuffer(source, offset);
  return matrixFromJavaArray(source, offset, 16);
}

function writeMatrixParam(target, offset, values) {
  if (isNioBuffer(target)) {
    const peer = nioPeer(target);
    writeBufferValues(target, values, (offset | 0) + (peer?.position ?? 0));
    return;
  }
  for (let i = 0; i < 16; i++) writeFloatArray(target, (offset | 0) + i, values[i]);
}

function readVectorParam(source, offset, count) {
  if (isNioBuffer(source)) {
    const peer = nioPeer(source);
    return readBufferValues(peer, count, (offset | 0) + (peer?.position ?? 0)).map((value) => Number(value) || 0);
  }
  return readBufferValues(source, count, offset | 0).map((value) => Number(value) || 0);
}

function writeVectorParam(target, offset, values) {
  if (isNioBuffer(target)) {
    const peer = nioPeer(target);
    writeBufferValues(target, values, (offset | 0) + (peer?.position ?? 0));
    return;
  }
  for (let i = 0; i < values.length; i++) writeFloatArray(target, (offset | 0) + i, values[i]);
}

const Matrix = nativeDef('Landroid/opengl/Matrix;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'identityM([FI)V': (_self, [matrix, offset]) => writeMatrixParam(matrix, offset, identityMatrix()),
    'identityM(Ljava/nio/FloatBuffer;I)V': (_self, [matrix, offset]) => writeMatrixParam(matrix, offset, identityMatrix()),
    'setIdentityM([FI)V': (_self, [matrix, offset]) => writeMatrixParam(matrix, offset, identityMatrix()),
    'setIdentityM(Ljava/nio/FloatBuffer;I)V': (_self, [matrix, offset]) => writeMatrixParam(matrix, offset, identityMatrix()),
    'multiplyMM([FI[FI[FI)V': (_self, [result, resultOffset, lhs, lhsOffset, rhs, rhsOffset]) => {
      const product = multiply4(readMatrixParam(lhs, lhsOffset), readMatrixParam(rhs, rhsOffset));
      writeMatrixParam(result, resultOffset, product);
    },
    'multiplyMM(Ljava/nio/FloatBuffer;ILjava/nio/FloatBuffer;ILjava/nio/FloatBuffer;I)V': (_self, [result, resultOffset, lhs, lhsOffset, rhs, rhsOffset]) => {
      const product = multiply4(readMatrixParam(lhs, lhsOffset), readMatrixParam(rhs, rhsOffset));
      writeMatrixParam(result, resultOffset, product);
    },
    'multiplyMV([FI[FI[FI)V': (_self, [result, resultOffset, lhs, lhsOffset, rhs, rhsOffset]) => {
      const product = multiplyVec4(readMatrixParam(lhs, lhsOffset), readVectorParam(rhs, rhsOffset, 4));
      writeVectorParam(result, resultOffset, product);
    },
    'multiplyMV(Ljava/nio/FloatBuffer;ILjava/nio/FloatBuffer;ILjava/nio/FloatBuffer;I)V': (_self, [result, resultOffset, lhs, lhsOffset, rhs, rhsOffset]) => {
      const product = multiplyVec4(readMatrixParam(lhs, lhsOffset), readVectorParam(rhs, rhsOffset, 4));
      writeVectorParam(result, resultOffset, product);
    },
    'translateM([FIFFF)V': (_self, [matrix, offset, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, translationMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'translateM(Ljava/nio/FloatBuffer;IFFF)V': (_self, [matrix, offset, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, translationMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'translateM([FI[FIFFF)V': (_self, [target, targetOffset, matrix, matrixOffset, x, y, z]) => {
      const source = readMatrixParam(matrix, matrixOffset);
      writeMatrixParam(target, targetOffset, multiply4(source, translationMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'translateM([FI[FI)V': (_self, [target, targetOffset, matrix, matrixOffset]) => {
      writeMatrixParam(target, targetOffset, readMatrixParam(matrix, matrixOffset));
    },
    'rotateM([FIFFFF)V': (_self, [matrix, offset, angle, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1)));
    },
    'rotateM(Ljava/nio/FloatBuffer;IFFFF)V': (_self, [matrix, offset, angle, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1)));
    },
    'rotateM([FI[FIFFFF)V': (_self, [target, targetOffset, matrix, matrixOffset, angle, x, y, z]) => {
      const source = readMatrixParam(matrix, matrixOffset);
      writeMatrixParam(target, targetOffset, multiply4(source, rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1)));
    },
    'scaleM([FIFFF)V': (_self, [matrix, offset, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, scaleMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'scaleM(Ljava/nio/FloatBuffer;IFFF)V': (_self, [matrix, offset, x, y, z]) => {
      const source = readMatrixParam(matrix, offset);
      writeMatrixParam(matrix, offset, multiply4(source, scaleMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'scaleM([FI[FIFFF)V': (_self, [target, targetOffset, matrix, matrixOffset, x, y, z]) => {
      const source = readMatrixParam(matrix, matrixOffset);
      writeMatrixParam(target, targetOffset, multiply4(source, scaleMatrix(Number(x) || 0, Number(y) || 0, Number(z) || 0)));
    },
    'setRotateM([FIFFFF)V': (_self, [matrix, offset, angle, x, y, z]) => {
      writeMatrixParam(matrix, offset, rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1));
    },
    'setRotateM(Ljava/nio/FloatBuffer;IFFFF)V': (_self, [matrix, offset, angle, x, y, z]) => {
      writeMatrixParam(matrix, offset, rotationMatrix(Number(angle) || 0, Number(x) || 0, Number(y) || 0, Number(z) || 1));
    },
    'setLookAtM([FIFFFFFFFFF)V': (_self, [matrix, offset, eyeX, eyeY, eyeZ, centerX, centerY, centerZ, upX, upY, upZ]) => {
      writeMatrixParam(matrix, offset, lookAtMatrix(
        Number(eyeX) || 0, Number(eyeY) || 0, Number(eyeZ) || 0,
        Number(centerX) || 0, Number(centerY) || 0, Number(centerZ) || 0,
        Number(upX) || 0, Number(upY) || 1, Number(upZ) || 0,
      ));
    },
    'frustumM([FIFFFFFF)V': (_self, [matrix, offset, left, right, bottom, top, near, far]) => {
      writeMatrixParam(matrix, offset, frustumMatrix(
        Number(left) || 0, Number(right) || 0, Number(bottom) || 0,
        Number(top) || 0, Number(near) || 0, Number(far) || 0,
      ));
    },
    'perspectiveM([FIFFFF)V': (_self, [matrix, offset, fovy, aspect, near, far]) => {
      writeMatrixParam(matrix, offset, perspectiveMatrix(
        Number(fovy) || 0, Number(aspect) || 1, Number(near) || 0, Number(far) || 0,
      ));
    },
    'orthoM([FIFFFFFF)V': (_self, [matrix, offset, left, right, bottom, top, near, far]) => {
      writeMatrixParam(matrix, offset, orthoMatrix(
        Number(left) || 0, Number(right) || 0, Number(bottom) || 0,
        Number(top) || 0, Number(near) || 0, Number(far) || 0,
      ));
    },
    'invertM([FI[FI)V': (_self, [inverse, inverseOffset, matrix, matrixOffset]) => {
      writeMatrixParam(inverse, inverseOffset, invert4(readMatrixParam(matrix, matrixOffset)));
    },
    'invertM(Ljava/nio/FloatBuffer;ILjava/nio/FloatBuffer;I)V': (_self, [inverse, inverseOffset, matrix, matrixOffset]) => {
      writeMatrixParam(inverse, inverseOffset, invert4(readMatrixParam(matrix, matrixOffset)));
    },
    'transposeM([FI[FI)V': (_self, [transposed, transposedOffset, matrix, matrixOffset]) => {
      writeMatrixParam(transposed, transposedOffset, transpose4(readMatrixParam(matrix, matrixOffset)));
    },
    'transposeM(Ljava/nio/FloatBuffer;ILjava/nio/FloatBuffer;I)V': (_self, [transposed, transposedOffset, matrix, matrixOffset]) => {
      writeMatrixParam(transposed, transposedOffset, transpose4(readMatrixParam(matrix, matrixOffset)));
    },
  },
});

/* ------------------------------------------------------------------ */
/* GLUtils                                                            */
/* ------------------------------------------------------------------ */

function bitmapPeerOf(bitmap) {
  if (!bitmap || typeof bitmap !== 'object') return null;
  const peer = bitmap.$peer ?? bitmap;
  if (!peer || typeof peer !== 'object') return null;
  if (peer.image !== undefined || peer.width !== undefined) return peer;
  return null;
}

function glUtilsTexImage(vm, target, level, internalFormat, format, type, bitmap, border) {
  const state = ensureGlState(vm);
  const gl = glOf(state);
  const peer = bitmapPeerOf(bitmap);
  if (!gl || !peer) return;
  if (peer.image) {
    gl.texImage2D(toInt(target), toInt(level), toInt(internalFormat), toInt(format), toInt(type), peer.image);
    return;
  }
  const width = Math.max(0, toInt(peer.width));
  const height = Math.max(0, toInt(peer.height));
  if (!width || !height) return;
  const count = width * height * 4;
  const blank = toInt(type) === GL_FLOAT ? new Float32Array(count) : new Uint8Array(count);
  gl.texImage2D(toInt(target), toInt(level), toInt(internalFormat), width, height, toInt(border), toInt(format), toInt(type), blank);
}

const GLUtils = nativeDef('Landroid/opengl/GLUtils;', {
  super: 'Ljava/lang/Object;',
  staticMethods: {
    'texImage2D(IILandroid/graphics/Bitmap;I)V': (_self, [target, level, bitmap, border], vm) =>
      glUtilsTexImage(vm, target, level, GL_RGBA, GL_RGBA, GL_UNSIGNED_BYTE, bitmap, border),
    'texImage2D(IIILandroid/graphics/Bitmap;I)V': (_self, [target, level, internalFormat, bitmap, border], vm) =>
      glUtilsTexImage(vm, target, level, internalFormat, GL_RGBA, GL_UNSIGNED_BYTE, bitmap, border),
    'texImage2D(IIIIILandroid/graphics/Bitmap;I)V': (_self, [target, level, internalFormat, format, type, bitmap, border], vm) =>
      glUtilsTexImage(vm, target, level, internalFormat, format, type, bitmap, border),
    'getInternalFormat(Landroid/graphics/Bitmap;)I': () => GL_RGBA,
    'getType(Landroid/graphics/Bitmap;)I': () => GL_UNSIGNED_BYTE,
    'getType(Landroid/graphics/Bitmap;I)I': () => GL_UNSIGNED_BYTE,
  },
});

/* ------------------------------------------------------------------ */
/* GLES20 / GLES30 附加接口                                            */
/* ------------------------------------------------------------------ */

function passGl(state, method, args) {
  const gl = glOf(state);
  if (!gl || typeof gl[method] !== 'function') return undefined;
  try {
    return gl[method](...args);
  } catch (_error) {
    void _error;
    return undefined;
  }
}

function intBufferValues(source, count) {
  const peer = nioPeer(source);
  if (peer) return readBufferValues(peer, count, peer.position).map((value) => toInt(value));
  return readBufferValues(source, count, 0).map((value) => toInt(value));
}

function fillIntBuffer(target, values) {
  if (!target) return;
  if (target.$peer?.kind === 'buffer') {
    writeBufferValues(target, values.map((value) => toInt(value)), target.$peer.position);
    return;
  }
  if (Array.isArray(target.$peer?.data)) {
    const count = Math.min(target.$peer.data.length, values.length);
    for (let i = 0; i < count; i++) target.$peer.data[i] = values[i] | 0;
    return;
  }
  writeIntOutput(target, values);
}

function genHandles(state, kind, count, output, creator) {
  const values = [];
  for (let i = 0; i < Math.max(0, toInt(count)); i++) {
    const id = allocateHandle(state);
    if (creator) creator(state, id, kind);
    if (!creator) {
      if (!state.objects[kind]) state.objects[kind] = new Map();
      state.objects[kind].set(id, { placeholder: kind, id });
    }
    values.push(id);
  }
  fillIntBuffer(output, values);
}

function deleteHandles(state, kind, count, output) {
  const ids = intBufferValues(output, toInt(count));
  const gl = glOf(state);
  for (const id of ids) {
    const object = state.objects[kind].get(id);
    if (gl && object) {
      const method = `delete${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
      if (typeof gl[method] === 'function') gl[method](object);
    }
    state.objects[kind].delete(id);
  }
}

const GLES20_EXTRA = {
  'glGetActiveAttrib(III[II[II[BI)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveAttrib ? state.gl.getActiveAttrib(object, toInt(index)) : null;
    writeIntOutput(length, [info ? info.name.length + 1 : 0]);
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    writeNameBytes(name, info?.name ?? '', toInt(bufferSize));
  },
  'glGetActiveAttrib(II[II[II)Ljava/lang/String;': (_self, [program, index, size, type], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveAttrib ? state.gl.getActiveAttrib(object, toInt(index)) : null;
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    return info?.name ?? '';
  },
  'glGetActiveAttrib(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)Ljava/lang/String;': (_self, [program, index, size, type], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveAttrib ? state.gl.getActiveAttrib(object, toInt(index)) : null;
    fillIntBuffer(size, [info ? info.size : 0]);
    fillIntBuffer(type, [info ? info.type : 0]);
    return info?.name ?? '';
  },
  'glGetActiveUniform(III[II[II[BI)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveUniform ? state.gl.getActiveUniform(object, toInt(index)) : null;
    writeIntOutput(length, [info ? info.name.length + 1 : 0]);
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    writeNameBytes(name, info?.name ?? '', toInt(bufferSize));
  },
  'glGetActiveUniform(II[II[II)Ljava/lang/String;': (_self, [program, index, size, type], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveUniform ? state.gl.getActiveUniform(object, toInt(index)) : null;
    writeIntOutput(size, [info ? info.size : 0]);
    writeIntOutput(type, [info ? info.type : 0]);
    return info?.name ?? '';
  },
  'glGetActiveUniform(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)Ljava/lang/String;': (_self, [program, index, size, type], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const info = object && state.gl?.getActiveUniform ? state.gl.getActiveUniform(object, toInt(index)) : null;
    fillIntBuffer(size, [info ? info.size : 0]);
    fillIntBuffer(type, [info ? info.type : 0]);
    return info?.name ?? '';
  },
  'glDeleteBuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    deleteHandles(stateOf(null, vm), 'buffer', count, buffers),
  'glGenBuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    genHandles(stateOf(null, vm), 'buffer', count, buffers, (state, id) => bufferObject(state, id)),
  'glDeleteTextures(ILjava/nio/IntBuffer;)V': (_self, [count, textures], vm) =>
    deleteHandles(stateOf(null, vm), 'texture', count, textures),
  'glGenTextures(ILjava/nio/IntBuffer;)V': (_self, [count, textures], vm) =>
    genHandles(stateOf(null, vm), 'texture', count, textures, (state, id) => textureObject(state, id)),
  'glDeleteFramebuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    deleteHandles(stateOf(null, vm), 'framebuffer', count, buffers),
  'glGenFramebuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    genHandles(stateOf(null, vm), 'framebuffer', count, buffers, (state, id) => framebufferObject(state, id)),
  'glDeleteRenderbuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    deleteHandles(stateOf(null, vm), 'renderbuffer', count, buffers),
  'glGenRenderbuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) =>
    genHandles(stateOf(null, vm), 'renderbuffer', count, buffers, (state, id) => renderbufferObject(state, id)),
  'glGetIntegerv(ILjava/nio/IntBuffer;)V': (_self, [name, values], vm) => {
    fillIntBuffer(values, getParameterValues(stateOf(null, vm), name));
  },
  'glGetFloatv(ILjava/nio/FloatBuffer;)V': (_self, [name, values], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    if (values?.$peer?.kind === 'buffer') writeBufferValues(values, all.map((value) => Number(value) || 0), values.$peer.position);
    else writeFloatOutput(values, all);
  },
  'glGetBooleanv(ILjava/nio/IntBuffer;)V': (_self, [name, values], vm) => {
    fillIntBuffer(values, getParameterValues(stateOf(null, vm), name).map((value) => (value ? 1 : 0)));
  },
  'glGetShaderiv(IILjava/nio/IntBuffer;)V': (_self, [shader, pname, params], vm) => {
    const state = stateOf(null, vm);
    const object = shaderObject(state, toInt(shader));
    const gl = glOf(state);
    let value = 0;
    if (gl && object && toInt(pname) === GL_COMPILE_STATUS) value = gl.getShaderParameter(object, GL_COMPILE_STATUS) ? 1 : 0;
    else if (toInt(pname) === GL_COMPILE_STATUS) value = 1;
    fillIntBuffer(params, [value]);
  },
  'glGetProgramiv(IILjava/nio/IntBuffer;)V': (_self, [program, pname, params], vm) => {
    const state = stateOf(null, vm);
    const object = programObject(state, toInt(program));
    const gl = glOf(state);
    let value = 0;
    if (gl && object && toInt(pname) === GL_LINK_STATUS) value = gl.getProgramParameter(object, GL_LINK_STATUS) ? 1 : 0;
    else if (toInt(pname) === GL_LINK_STATUS) value = 1;
    fillIntBuffer(params, [value]);
  },
  'glGetBufferParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    fillIntBuffer(params, [gl ? toInt(gl.getBufferParameter(toInt(target), toInt(pname))) : 0]);
  },
  'glGetRenderbufferParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    fillIntBuffer(params, [gl ? toInt(gl.getRenderbufferParameter(toInt(target), toInt(pname))) : 0]);
  },
  'glGetFramebufferAttachmentParameteriv(IIILjava/nio/IntBuffer;)V': (_self, [target, attachment, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    fillIntBuffer(params, [gl ? toInt(gl.getFramebufferAttachmentParameter(toInt(target), toInt(attachment), toInt(pname))) : 0]);
  },
  'glGetTexParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    fillIntBuffer(params, [gl ? toInt(gl.getTexParameter(toInt(target), toInt(pname))) : 0]);
  },
  'glGetTexParameterfv(IILjava/nio/FloatBuffer;)V': (_self, [target, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (params?.$peer?.kind === 'buffer') writeBufferValues(params, [gl ? Number(gl.getTexParameter(toInt(target), toInt(pname))) || 0 : 0], params.$peer.position);
  },
  'glGetVertexAttribiv(IILjava/nio/IntBuffer;)V': (_self, [index, pname, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    fillIntBuffer(params, [gl ? toInt(gl.getVertexAttrib(toInt(index), toInt(pname))) : 0]);
  },
  'glGetUniformiv(IILjava/nio/IntBuffer;)V': (_self, [program, location, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const object = programObject(state, toInt(program));
    const value = gl && loc && object ? gl.getUniform(object, loc) : 0;
    fillIntBuffer(params, value && (Array.isArray(value) || ArrayBuffer.isView(value)) ? Array.from(value) : [toInt(value)]);
  },
  'glGetUniformfv(IILjava/nio/FloatBuffer;)V': (_self, [program, location, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const object = programObject(state, toInt(program));
    const value = gl && loc && object ? gl.getUniform(object, loc) : 0;
    const all = value && (Array.isArray(value) || ArrayBuffer.isView(value)) ? Array.from(value) : [Number(value) || 0];
    if (params?.$peer?.kind === 'buffer') writeBufferValues(params, all, params.$peer.position);
  },
  'glUniform1fv(IILjava/nio/FloatBuffer;)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const loc = resolveUniformLocation(state, location);
    if (loc) passGl(state, 'uniform1fv', [loc, Float32Array.from(uniformFloatValues(value, toInt(count)))]);
  },
  'glUniform2fv(IILjava/nio/FloatBuffer;)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const loc = resolveUniformLocation(state, location);
    if (loc) passGl(state, 'uniform2fv', [loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 2))]);
  },
  'glUniform3fv(IILjava/nio/FloatBuffer;)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const loc = resolveUniformLocation(state, location);
    if (loc) passGl(state, 'uniform3fv', [loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 3))]);
  },
  'glUniform4fv(IILjava/nio/FloatBuffer;)V': (_self, [location, count, value], vm) => {
    const state = stateOf(null, vm);
    const loc = resolveUniformLocation(state, location);
    if (loc) passGl(state, 'uniform4fv', [loc, Float32Array.from(uniformFloatValues(value, toInt(count) * 4))]);
  },
  'glUniformMatrix2fv(IIZLjava/nio/FloatBuffer;)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 2),
  'glUniformMatrix3fv(IIZLjava/nio/FloatBuffer;)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 3),
  'glUniformMatrix4fv(IIZLjava/nio/FloatBuffer;)V': (_self, [location, count, transpose, value], vm) =>
    uniformMatrix(stateOf(null, vm), location, toInt(count), !!transpose, value, 4),
  'glVertexAttrib1fv(ILjava/nio/FloatBuffer;)V': (_self, [index, value], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'vertexAttrib1fv', [toInt(index), Float32Array.from(uniformFloatValues(value, 1))]);
  },
  'glVertexAttrib2fv(ILjava/nio/FloatBuffer;)V': (_self, [index, value], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'vertexAttrib2fv', [toInt(index), Float32Array.from(uniformFloatValues(value, 2))]);
  },
  'glVertexAttrib3fv(ILjava/nio/FloatBuffer;)V': (_self, [index, value], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'vertexAttrib3fv', [toInt(index), Float32Array.from(uniformFloatValues(value, 3))]);
  },
  'glVertexAttrib4fv(ILjava/nio/FloatBuffer;)V': (_self, [index, value], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'vertexAttrib4fv', [toInt(index), Float32Array.from(uniformFloatValues(value, 4))]);
  },
  'glTexParameteriv(II[II)V': (_self, [target, pname, params], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'texParameteriv', [toInt(target), toInt(pname), Int32Array.from(uniformIntValues(params, 4))]);
  },
  'glTexParameterfv(II[FI)V': (_self, [target, pname, params], vm) => {
    const state = stateOf(null, vm);
    passGl(state, 'texParameterfv', [toInt(target), toInt(pname), Float32Array.from(uniformFloatValues(params, 4))]);
  },
  'glIsTexture(I)Z': (_self, [texture], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.texture.get(toInt(texture));
    if (state.gl?.isTexture && object) return state.gl.isTexture(object) ? 1 : 0;
    return object ? 1 : 0;
  },
  'glIsFramebuffer(I)Z': (_self, [framebuffer], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.framebuffer.get(toInt(framebuffer));
    if (state.gl?.isFramebuffer && object) return state.gl.isFramebuffer(object) ? 1 : 0;
    return object ? 1 : 0;
  },
  'glIsRenderbuffer(I)Z': (_self, [renderbuffer], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.renderbuffer.get(toInt(renderbuffer));
    if (state.gl?.isRenderbuffer && object) return state.gl.isRenderbuffer(object) ? 1 : 0;
    return object ? 1 : 0;
  },
  'glIsProgram(I)Z': (_self, [program], vm) => (stateOf(null, vm).objects.program.has(toInt(program)) ? 1 : 0),
  'glIsShader(I)Z': (_self, [shader], vm) => (stateOf(null, vm).objects.shader.has(toInt(shader)) ? 1 : 0),
  'glGetShaderPrecisionFormat(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)V': (_self, [shaderType, precisionType, range, precision], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let result = { rangeMin: 127, rangeMax: 127, precision: 23 };
    if (gl && typeof gl.getShaderPrecisionFormat === 'function') {
      const found = gl.getShaderPrecisionFormat(toInt(shaderType), toInt(precisionType));
      if (found) result = found;
    }
    fillIntBuffer(range, [toInt(result.rangeMin), toInt(result.rangeMax)]);
    fillIntBuffer(precision, [toInt(result.precision)]);
  },
  'glGetIntegeri_v(II[II)V': (_self, [target, index, data, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let value = 0;
    if (gl && gl.getIndexedParameter) value = gl.getIndexedParameter(toInt(target), toInt(index));
    else if (gl) value = gl.getParameter(toInt(target));
    writeIntOutput(offset ? shiftArray(data, toInt(offset)) : data, [toInt(value)]);
  },
  'glGetIntegeri_v(IILjava/nio/IntBuffer;)V': (_self, [target, index, data], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let value = 0;
    if (gl && gl.getIndexedParameter) value = gl.getIndexedParameter(toInt(target), toInt(index));
    else if (gl) value = gl.getParameter(toInt(target));
    fillIntBuffer(data, [toInt(value)]);
  },
  'glGetTexLevelParameteriv(IIII[II)V': (_self, [target, level, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const value = gl && gl.getTexLevelParameter ? gl.getTexLevelParameter(toInt(target), toInt(level), toInt(pname)) : 0;
    writeIntOutput(params, [toInt(value)]);
  },
  'glGetActiveUniformsiv(II[III[II)V': (_self, [program, count, uniformIndices, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const indices = intBufferValues(uniformIndices, toInt(count));
    const values = indices.map((index) => {
      if (gl && object && gl.getActiveUniforms) return toInt(gl.getActiveUniforms(object, [index], toInt(pname))[0]);
      return 0;
    });
    writeIntOutput(params, values);
  },
};

const GLES30_EXTRA = {
  'glReadBuffer(I)V': (_self, [mode], vm) => passGl(stateOf(null, vm), 'readBuffer', [toInt(mode)]),
  'glTexStorage2D(IIIII)V': (_self, items, vm) => passGl(stateOf(null, vm), 'texStorage2D', items.map((value) => toInt(value))),
  'glTexStorage3D(IIIIII)V': (_self, items, vm) => passGl(stateOf(null, vm), 'texStorage3D', items.map((value) => toInt(value))),
  'glGenSamplers(I[II)V': (_self, [count, samplers], vm) =>
    genHandles(stateOf(null, vm), 'sampler', count, samplers, (state, id) => samplerObject(state, id)),
  'glGenSamplers(ILjava/nio/IntBuffer;)V': (_self, [count, samplers], vm) =>
    genHandles(stateOf(null, vm), 'sampler', count, samplers, (state, id) => samplerObject(state, id)),
  'glDeleteSamplers(I[II)V': (_self, [count, samplers], vm) => deleteHandles(stateOf(null, vm), 'sampler', count, samplers),
  'glDeleteSamplers(ILjava/nio/IntBuffer;)V': (_self, [count, samplers], vm) => deleteHandles(stateOf(null, vm), 'sampler', count, samplers),
  'glIsSampler(I)Z': (_self, [sampler], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.sampler.get(toInt(sampler));
    return object && state.gl?.isSampler ? (state.gl.isSampler(object) ? 1 : 0) : (object ? 1 : 0);
  },
  'glSamplerParameteri(III)V': (_self, [sampler, pname, value], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.sampler.get(toInt(sampler));
    if (object) passGl(state, 'samplerParameteri', [object, toInt(pname), toInt(value)]);
  },
  'glSamplerParameterf(IIF)V': (_self, [sampler, pname, value], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.sampler.get(toInt(sampler));
    if (object) passGl(state, 'samplerParameterf', [object, toInt(pname), Number(value) || 0]);
  },
  'glBeginQuery(II)V': (_self, [target, query], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.query?.get(toInt(query));
    if (!state.boundQueries) state.boundQueries = new Map();
    state.boundQueries.set(toInt(target), toInt(query));
    if (object) passGl(state, 'beginQuery', [toInt(target), object]);
  },
  'glEndQuery(I)V': (_self, [target], vm) => {
    const state = stateOf(null, vm);
    if (state.boundQueries) state.boundQueries.delete(toInt(target));
    passGl(state, 'endQuery', [toInt(target)]);
  },
  'glGenQueries(I[II)V': (_self, [count, queries], vm) => {
    const state = stateOf(null, vm);
    if (!state.objects.query) state.objects.query = new Map();
    const values = [];
    for (let i = 0; i < Math.min(toInt(count), arrayLength(queries)); i++) {
      const id = allocateHandle(state);
      const object = state.gl?.createQuery ? state.gl.createQuery() : { placeholder: 'query', id };
      state.objects.query.set(id, object);
      values.push(id);
    }
    writeIntOutput(queries, values);
  },
  'glDeleteQueries(I[II)V': (_self, [count, queries], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    for (let i = 0; i < Math.min(toInt(count), arrayLength(queries)); i++) {
      const id = queries.$data?.[i] ?? queries?.[i];
      const object = state.objects.query?.get(id);
      if (gl && object && gl.deleteQuery) gl.deleteQuery(object);
      state.objects.query?.delete(id);
    }
  },
  'glIsQuery(I)Z': (_self, [query], vm) => (stateOf(null, vm).objects.query?.has(toInt(query)) ? 1 : 0),
  'glGetQueryiv(II[II)V': (_self, [target, pname, params], vm) => {
    const value = passGl(stateOf(null, vm), 'getQuery', [toInt(target), toInt(pname)]);
    writeIntOutput(params, [toInt(value)]);
  },
  'glGetQueryObjectuiv(II[II)V': (_self, [query, pname, params], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.query?.get(toInt(query));
    writeIntOutput(params, [object ? toInt(passGl(state, 'getQueryParameter', [object, toInt(pname)])) : 0]);
  },
  'glMapBufferRange(IIIJ)I': () => 0,
  'glUnmapBuffer(I)Z': (_self, [target], vm) => {
    const state = stateOf(null, vm);
    flushBufferMapping(state, target, 0, -1);
    state.bufferMappings?.delete(toInt(target));
    return 1;
  },
  'glFlushMappedBufferRange(III)V': (_self, [target, offset, length], vm) => {
    flushBufferMapping(stateOf(null, vm), target, offset, length);
  },
  'glGetInteger64v(I[JI)V': (_self, [name, values, offset], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    const data = Array.isArray(values?.$data) ? values.$data : null;
    if (!data) return;
    for (let i = 0; i < Math.min(data.length - (offset | 0), all.length); i++) data[(offset | 0) + i] = BigInt(Math.trunc(Number(all[i]) || 0));
  },
  'glGetInteger64i_v(II[JI)V': (_self, [target, index, values, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let value = 0;
    if (gl && gl.getIndexedParameter) value = gl.getIndexedParameter(toInt(target), toInt(index));
    const data = Array.isArray(values?.$data) ? values.$data : null;
    if (data) data[offset | 0] = BigInt(Math.trunc(Number(value) || 0));
  },
  'glTexImage3D(IIIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, internalFormat, width, height, depth, border, format, type, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || !gl.texImage3D) return;
    const pixels = pixelDataOf(data, toInt(type));
    gl.texImage3D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(depth), toInt(border), toInt(format), toInt(type), pixels);
  },
  'glTexSubImage3D(IIIIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || !gl.texSubImage3D) return;
    const pixels = pixelDataOf(data, toInt(type));
    gl.texSubImage3D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(zoffset), toInt(width), toInt(height), toInt(depth), toInt(format), toInt(type), pixels);
  },
  'glCompressedTexImage3D(IIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, internalFormat, width, height, depth, border, imageSize, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || !gl.compressedTexImage3D) return;
    const pixels = pixelDataOf(data, GL_UNSIGNED_BYTE);
    gl.compressedTexImage3D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(depth), toInt(border), pixels || toInt(imageSize));
  },
  'glGetBufferParameteri64v(II[JI)V': (_self, [target, pname, values, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const value = gl ? gl.getBufferParameter(toInt(target), toInt(pname)) : 0;
    const data = Array.isArray(values?.$data) ? values.$data : null;
    if (data) data[offset | 0] = BigInt(Math.trunc(Number(value) || 0));
  },
  'glBindBufferRange(IIIII)V': (_self, [target, index, buffer, offset, size], vm) => {
    const state = stateOf(null, vm);
    const object = state.objects.buffer.get(toInt(buffer)) || null;
    passGl(state, 'bindBufferRange', [toInt(target), toInt(index), object, toInt(offset), toInt(size)]);
  },
  'glGetUniformIndices(I[Ljava/lang/String;[II)V': (_self, [program, names, indices], vm) => {
    void names;
    writeIntOutput(indices, new Array(arrayLength(names)).fill(0));
  },
  'glGetActiveUniformsiv(II[III[II)V': GLES20_EXTRA['glGetActiveUniformsiv(II[III[II)V'],
  'glGetActiveUniformBlockiv(IIILjava/nio/IntBuffer;)V': (_self, [program, index, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const value = gl && object && gl.getActiveUniformBlockParameter
      ? gl.getActiveUniformBlockParameter(object, toInt(index), toInt(pname))
      : 0;
    fillIntBuffer(params, [toInt(value)]);
  },
  'glGetActiveUniformBlockName(II)Ljava/lang/String;': (_self, [program, index], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    if (!gl || !object || !gl.getActiveUniformBlockName) return '';
    return String(gl.getActiveUniformBlockName(object, toInt(index)) || '');
  },
  'glGetSynciv(JII[II[II)V': (_self, [sync, pname, bufSize, length, values], vm) => {
    void sync; void vm;
    const name = toInt(pname);
    let value = 0;
    if (name === 0x9114) value = 0x911a; // GL_SYNC_STATUS -> GL_SIGNALED
    else if (name === 0x9113) value = 0x9117; // GL_SYNC_CONDITION -> GL_SYNC_GPU_COMMANDS_COMPLETE
    else if (name === 0x9115) value = 0; // GL_SYNC_FLAGS
    writeIntOutput(length, [1]);
    const data = Array.isArray(values?.$data) ? values.$data : Array.isArray(values?.$peer?.data) ? values.$peer.data : null;
    if (data) {
      const count = Math.min(data.length, Math.max(0, toInt(bufSize)) || data.length);
      for (let i = 0; i < count; i++) data[i] = i === 0 ? value : 0;
    }
  },
};

const PIXEL_PACK_BUFFER = 0x88eb;
const PIXEL_UNPACK_BUFFER = 0x88ec;

function unpackPixels(state, offset, byteLength) {
  const gl = glOf(state);
  if (!gl || !gl.getBufferSubData || byteLength <= 0) return null;
  const data = new Uint8Array(byteLength);
  try {
    gl.getBufferSubData(PIXEL_UNPACK_BUFFER, toInt(offset), data);
    return data;
  } catch (_error) {
    void _error;
    return null;
  }
}

function flushBufferMapping(state, target, offset, length) {
  const mapping = state?.bufferMappings?.get(toInt(target));
  const gl = glOf(state);
  if (!mapping || !gl) return;
  const peer = nioPeer(mapping.buffer);
  if (!peer) return;
  const start = Math.max(0, toInt(offset));
  const count = length < 0 ? mapping.length : Math.min(Math.max(0, toInt(length)), Math.max(0, mapping.length - start));
  const data = new Uint8Array(Math.max(0, count));
  for (let i = 0; i < data.length; i++) data[i] = readBufferValueAt(peer, i + start) & 0xff;
  try {
    gl.bufferSubData(toInt(target), mapping.offset + start, data);
  } catch (_error) {
    void _error;
  }
}

function pixelsByteLength(width, height, depth, format, type) {  const channels = READ_FORMAT_CHANNELS[toInt(format) & 0xffff] ?? 4;
  const elementBytes = READ_TYPE_BYTES[toInt(type) & 0xffff] ?? 1;
  return Math.max(0, toInt(width)) * Math.max(0, toInt(height)) * Math.max(0, toInt(depth)) * channels * elementBytes;
}

function activeAttribInfo(state, program, index) {
  const gl = glOf(state);
  if (!gl) return null;
  const object = programObject(state, toInt(program));
  return object ? gl.getActiveAttrib(object, toInt(index)) : null;
}

function activeUniformInfo(state, program, index) {
  const gl = glOf(state);
  if (!gl) return null;
  const object = programObject(state, toInt(program));
  return object ? gl.getActiveUniform(object, toInt(index)) : null;
}

function writeActiveInfo(info, bufferSize, length, size, type, name) {
  if (!info) {
    writeIntOutput(length, [0]);
    writeIntOutput(size, [0]);
    writeIntOutput(type, [0]);
    writeNameBytes(name, '', bufferSize);
    return;
  }
  writeIntOutput(length, [info.name.length + 1]);
  writeIntOutput(size, [info.size]);
  writeIntOutput(type, [info.type]);
  writeNameBytes(name, info.name, bufferSize);
}

function queryParameterValue(state, query, pname) {
  const gl = glOf(state);
  if (!gl) return 0;
  const object = state.objects.query?.get(toInt(query));
  if (!object) return 0;
  try {
    return toInt(gl.getQueryParameter(object, toInt(pname)));
  } catch (_error) {
    void _error;
    return 0;
  }
}

/** 真实 GLES20/GLES30 Java API 的缺失重载（数组/IntBuffer/FloatBuffer、3D 纹理、query、sampler 等）。 */
const GLES_API_COMPAT = {
  'glCopyTexImage2D(IIIIIIII)V': (_self, [target, level, internalFormat, x, y, width, height, border], vm) => {
    passGl(stateOf(null, vm), 'copyTexImage2D', [toInt(target), toInt(level), toInt(internalFormat), toInt(x), toInt(y), toInt(width), toInt(height), toInt(border)]);
  },
  'glCopyTexSubImage2D(IIIIIIII)V': (_self, [target, level, xoffset, yoffset, x, y, width, height], vm) => {
    passGl(stateOf(null, vm), 'copyTexSubImage2D', [toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(x), toInt(y), toInt(width), toInt(height)]);
  },
  'glGetActiveAttrib(III[II[II[II[BI)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    writeActiveInfo(activeAttribInfo(stateOf(null, vm), program, index), bufferSize, length, size, type, name);
  },
  'glGetActiveUniform(III[II[II[II[BI)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    writeActiveInfo(activeUniformInfo(stateOf(null, vm), program, index), bufferSize, length, size, type, name);
  },
  'glGetAttachedShaders(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)V': (_self, [program, maxCount, count, shaders], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const values = gl && object ? Array.from(gl.getAttachedShaders(object) || []) : [];
    const handles = values.map((shader) => {
      for (const [id, item] of state.objects.shader.entries()) if (item === shader) return id;
      return 0;
    });
    fillIntBuffer(count, [handles.length]);
    fillIntBuffer(shaders, handles.slice(0, Math.max(0, toInt(maxCount))));
  },
  'glGetVertexAttribfv(IILjava/nio/FloatBuffer;)V': (_self, [index, pname, values], vm) => {
    writeBufferOrArrayFloat(values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glGetVertexAttribiv(IILjava/nio/IntBuffer;)V': (_self, [index, pname, values], vm) => {
    fillIntBuffer(values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glGetTexParameterfv(IILjava/nio/FloatBuffer;)V': (_self, [target, pname, values], vm) => {
    writeBufferOrArrayFloat(values, glValues(passGl(stateOf(null, vm), 'getTexParameter', [toInt(target), toInt(pname)])));
  },
  'glGetTexParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, values], vm) => {
    fillIntBuffer(values, glValues(passGl(stateOf(null, vm), 'getTexParameter', [toInt(target), toInt(pname)])));
  },
  'glGetUniformfv(II[FI)V': (_self, [program, location, values, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const data = gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : [];
    writeFloatOutput(offset ? shiftArray(values, toInt(offset)) : values, data);
  },
  'glGetUniformfv(IILjava/nio/FloatBuffer;)V': (_self, [program, location, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    writeBufferOrArrayFloat(values, gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : []);
  },
  'glGetUniformiv(II[II)V': (_self, [program, location, values, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    const data = gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : [];
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, data);
  },
  'glGetUniformiv(IILjava/nio/IntBuffer;)V': (_self, [program, location, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    fillIntBuffer(values, gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : []);
  },
  'glGetShaderiv(IILjava/nio/IntBuffer;)V': (_self, [shader, pname, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = shaderObject(state, toInt(shader));
    fillIntBuffer(values, [gl && object ? toInt(gl.getShaderParameter(object, toInt(pname))) : 0]);
  },
  'glGetProgramiv(IILjava/nio/IntBuffer;)V': (_self, [program, pname, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    fillIntBuffer(values, [gl && object ? toInt(gl.getProgramParameter(object, toInt(pname))) : 0]);
  },
  'glGetBufferParameteriv(II[II)V': (_self, [target, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, [toInt(passGl(stateOf(null, vm), 'getBufferParameter', [toInt(target), toInt(pname)]))]);
  },
  'glGetBufferParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, values], vm) => {
    fillIntBuffer(values, [toInt(passGl(stateOf(null, vm), 'getBufferParameter', [toInt(target), toInt(pname)]))]);
  },
  'glGetFramebufferAttachmentParameteriv(III[II)V': (_self, [target, attachment, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, [toInt(passGl(stateOf(null, vm), 'getFramebufferAttachmentParameter', [toInt(target), toInt(attachment), toInt(pname)]))]);
  },
  'glGetFramebufferAttachmentParameteriv(IIILjava/nio/IntBuffer;)V': (_self, [target, attachment, pname, values], vm) => {
    fillIntBuffer(values, [toInt(passGl(stateOf(null, vm), 'getFramebufferAttachmentParameter', [toInt(target), toInt(attachment), toInt(pname)]))]);
  },
  'glGetRenderbufferParameteriv(II[II)V': (_self, [target, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, [toInt(passGl(stateOf(null, vm), 'getRenderbufferParameter', [toInt(target), toInt(pname)]))]);
  },
  'glGetRenderbufferParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, values], vm) => {
    fillIntBuffer(values, [toInt(passGl(stateOf(null, vm), 'getRenderbufferParameter', [toInt(target), toInt(pname)]))]);
  },
  'glGetShaderPrecisionFormat(II[II[II)V': (_self, [shaderType, precisionType, range, rangeOffset, precision, precisionOffset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let result = { rangeMin: 127, rangeMax: 127, precision: 23 };
    if (gl && gl.getShaderPrecisionFormat) result = gl.getShaderPrecisionFormat(toInt(shaderType), toInt(precisionType)) || result;
    writeIntOutput(shiftArray(range, toInt(rangeOffset)), [toInt(result.rangeMin), toInt(result.rangeMax)]);
    writeIntOutput(shiftArray(precision, toInt(precisionOffset)), [toInt(result.precision)]);
  },
  'glGetShaderSource(II[II[BI)V': GLES_METHODS['glGetShaderSource(II[II[BI)V'],
  'glGetShaderSource(I)Ljava/lang/String;': (_self, [shader], vm) => stateOf(null, vm).shaderSources.get(toInt(shader)) || '',
  'glReleaseShaderCompiler()V': () => undefined,
  'glShaderBinary(I[IIILjava/nio/Buffer;I)V': () => undefined,
  'glShaderBinary(ILjava/nio/IntBuffer;ILjava/nio/Buffer;I)V': () => undefined,
  'glTexParameterfv(IILjava/nio/FloatBuffer;)V': (_self, [target, pname, values], vm) => {
    passGl(stateOf(null, vm), 'texParameterfv', [toInt(target), toInt(pname), new Float32Array(uniformFloatValues(values, 4))]);
  },
  'glTexParameteriv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, values], vm) => {
    passGl(stateOf(null, vm), 'texParameteriv', [toInt(target), toInt(pname), new Int32Array(uniformIntValues(values, 4).map((value) => toInt(value)))]);
  },
  'glUniform1fv(II[FI)V': (_self, [location, count, values], vm) => uniformArrayFloats(stateOf(null, vm), location, count, values, 1),
  'glUniform2fv(II[FI)V': (_self, [location, count, values], vm) => uniformArrayFloats(stateOf(null, vm), location, count, values, 2),
  'glUniform3fv(II[FI)V': (_self, [location, count, values], vm) => uniformArrayFloats(stateOf(null, vm), location, count, values, 3),
  'glUniform4fv(II[FI)V': (_self, [location, count, values], vm) => uniformArrayFloats(stateOf(null, vm), location, count, values, 4),
  'glUniform1iv(II[II)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 1),
  'glUniform2iv(II[II)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 2),
  'glUniform3iv(II[II)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 3),
  'glUniform4iv(II[II)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 4),
  'glUniform1iv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 1),
  'glUniform2iv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 2),
  'glUniform3iv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 3),
  'glUniform4iv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayInts(stateOf(null, vm), location, count, values, 4),
  'glUniformMatrix2fv(IIZ[FI)V': (_self, [location, count, transpose, values], vm) => uniformMatrix(stateOf(null, vm), location, count, transpose, values, 2),
  'glUniformMatrix3fv(IIZ[FI)V': (_self, [location, count, transpose, values], vm) => uniformMatrix(stateOf(null, vm), location, count, transpose, values, 3),
  'glUniformMatrix4fv(IIZ[FI)V': (_self, [location, count, transpose, values], vm) => uniformMatrix(stateOf(null, vm), location, count, transpose, values, 4),
  'glUniformMatrix2x3fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 2, 3),
  'glUniformMatrix3x2fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 3, 2),
  'glUniformMatrix2x4fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 2, 4),
  'glUniformMatrix4x2fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 4, 2),
  'glUniformMatrix3x4fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 3, 4),
  'glUniformMatrix4x3fv(IIZ[FI)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 4, 3),
  'glUniformMatrix2x3fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 2, 3),
  'glUniformMatrix3x2fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 3, 2),
  'glUniformMatrix2x4fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 2, 4),
  'glUniformMatrix4x2fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 4, 2),
  'glUniformMatrix3x4fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 3, 4),
  'glUniformMatrix4x3fv(IIZLjava/nio/FloatBuffer;)V': (_self, a, vm) => uniformMatrixNxM(stateOf(null, vm), a[0], a[1], a[2], a[3], 4, 3),
  'glTexImage3D(IIIIIIIIII)V': (_self, [target, level, internalFormat, width, height, depth, border, format, type, offset], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || !gl.texImage3D) return;
    const pixels = unpackPixels(stateOf(null, vm), offset, pixelsByteLength(width, height, depth, format, type));
    gl.texImage3D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(depth), toInt(border), toInt(format), toInt(type), pixels);
  },
  'glTexSubImage3D(IIIIIIIIIII)V': (_self, [target, level, xoffset, yoffset, zoffset, width, height, depth, format, type, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.texSubImage3D) return;
    const pixels = unpackPixels(state, offset, pixelsByteLength(width, height, depth, format, type));
    gl.texSubImage3D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(zoffset), toInt(width), toInt(height), toInt(depth), toInt(format), toInt(type), pixels);
  },
  'glCopyTexSubImage3D(IIIIIIIII)V': (_self, [target, level, xoffset, yoffset, zoffset, x, y, width, height], vm) => {
    passGl(stateOf(null, vm), 'copyTexSubImage3D', [toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(zoffset), toInt(x), toInt(y), toInt(width), toInt(height)]);
  },
  'glCompressedTexImage3D(IIIIIIIII)V': (_self, [target, level, internalFormat, width, height, depth, border, imageSize, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.compressedTexImage3D) return;
    const pixels = unpackPixels(state, offset, toInt(imageSize));
    gl.compressedTexImage3D(toInt(target), toInt(level), toInt(internalFormat), toInt(width), toInt(height), toInt(depth), toInt(border), pixels);
  },
  'glCompressedTexSubImage3D(IIIIIIIIIILjava/nio/Buffer;)V': (_self, [target, level, xoffset, yoffset, zoffset, width, height, depth, format, imageSize, data], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl || !gl.compressedTexSubImage3D) return;
    gl.compressedTexSubImage3D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(zoffset), toInt(width), toInt(height), toInt(depth), toInt(format), pixelDataOf(data, GL_UNSIGNED_BYTE) || toInt(imageSize));
  },
  'glCompressedTexSubImage3D(IIIIIIIIIII)V': (_self, [target, level, xoffset, yoffset, zoffset, width, height, depth, format, imageSize, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl || !gl.compressedTexSubImage3D) return;
    gl.compressedTexSubImage3D(toInt(target), toInt(level), toInt(xoffset), toInt(yoffset), toInt(zoffset), toInt(width), toInt(height), toInt(depth), toInt(format), unpackPixels(state, offset, toInt(imageSize)));
  },
  'glGenQueries(ILjava/nio/IntBuffer;)V': (_self, [count, output], vm) =>
    genHandles(stateOf(null, vm), 'query', count, output, (state, id) => {
      const gl = glOf(state);
      if (!state.objects.query) state.objects.query = new Map();
      state.objects.query.set(id, gl && gl.createQuery ? gl.createQuery() : { placeholder: 'query', id });
    }),
  'glDeleteQueries(ILjava/nio/IntBuffer;)V': (_self, [count, output], vm) => deleteHandles(stateOf(null, vm), 'query', count, output),
  'glGetQueryiv(IILjava/nio/IntBuffer;)V': (_self, [target, pname, values], vm) => {
    const state = stateOf(null, vm);
    const query = state.boundQueries?.get(toInt(target)) ?? 0;
    fillIntBuffer(values, [queryParameterValue(state, query, pname)]);
  },
  'glGetQueryObjectuiv(IILjava/nio/IntBuffer;)V': (_self, [query, pname, values], vm) => {
    fillIntBuffer(values, [queryParameterValue(stateOf(null, vm), query, pname)]);
  },
  'glGetBufferPointerv(II)Ljava/nio/Buffer;': (_self, [target], vm) => {
    const mapping = stateOf(null, vm).bufferMappings?.get(toInt(target));
    return mapping?.buffer ?? null;
  },
  'glDrawBuffers(ILjava/nio/IntBuffer;)V': (_self, [count, buffers], vm) => {
    const values = intBufferValues(buffers, toInt(count));
    passGl(stateOf(null, vm), 'drawBuffers', [values.map((value) => toInt(value))]);
  },
  'glFramebufferTextureLayer(IIIII)V': (_self, [target, attachment, texture, level, layer], vm) => {
    passGl(stateOf(null, vm), 'framebufferTextureLayer', [toInt(target), toInt(attachment), textureObject(stateOf(null, vm), toInt(texture)), toInt(level), toInt(layer)]);
  },
  'glMapBufferRange(IIII)Ljava/nio/Buffer;': (_self, [target, offset, length, access], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const bufferDef = vm?.registry?.resolve?.('Ljava/nio/ByteBuffer;')?.nativeDef;
    if (!gl || !bufferDef) return null;
    const mapped = bufferDef.staticMethods.get('allocateDirect(I)Ljava/nio/ByteBuffer;')(null, [toInt(length)], vm);
    try {
      const data = new Uint8Array(Math.max(0, toInt(length)));
      gl.getBufferSubData(toInt(target), toInt(offset), data);
      writeBufferValues(mapped, Array.from(data));
    } catch (_error) {
      void _error;
    }
    if (!state.bufferMappings) state.bufferMappings = new Map();
    state.bufferMappings.set(toInt(target), { buffer: mapped, offset: toInt(offset), length: toInt(length) });
    return mapped;
  },
  'glDeleteVertexArrays(ILjava/nio/IntBuffer;)V': (_self, [count, arrays], vm) => deleteHandles(stateOf(null, vm), 'vertexArray', count, arrays),
  'glGenVertexArrays(ILjava/nio/IntBuffer;)V': (_self, [count, arrays], vm) => genHandles(stateOf(null, vm), 'vertexArray', count, arrays),
  'glBeginTransformFeedback(I)V': (_self, [mode], vm) => passGl(stateOf(null, vm), 'beginTransformFeedback', [toInt(mode)]),
  'glEndTransformFeedback()V': (_self, _args, vm) => passGl(stateOf(null, vm), 'endTransformFeedback', []),
  'glTransformFeedbackVaryings(I[Ljava/lang/String;I)V': (_self, [program, varyings, bufferMode], vm) => {
    const names = Array.isArray(varyings?.$data) ? varyings.$data.map((item) => (item?.$value ?? item?.value ?? item)) : [];
    passGl(stateOf(null, vm), 'transformFeedbackVaryings', [programObject(stateOf(null, vm), toInt(program)), names.map(String), toInt(bufferMode)]);
  },
  'glGetTransformFeedbackVarying(III[II[II[II[BI)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    writeActiveInfo(transformFeedbackInfo(stateOf(null, vm), program, index), bufferSize, length, size, type, name);
  },
  'glGetTransformFeedbackVarying(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;B)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    writeActiveInfo(transformFeedbackInfo(stateOf(null, vm), program, index), bufferSize, length, size, type, name);
  },
  'glGetTransformFeedbackVarying(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/ByteBuffer;)V': (_self, [program, index, bufferSize, length, size, type, name], vm) => {
    writeActiveInfo(transformFeedbackInfo(stateOf(null, vm), program, index), bufferSize, length, size, type, name);
  },
  'glGetTransformFeedbackVarying(II[II[II)Ljava/lang/String;': (_self, [program, index], vm) => transformFeedbackInfo(stateOf(null, vm), program, index)?.name ?? '',
  'glGetTransformFeedbackVarying(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)Ljava/lang/String;': (_self, [program, index], vm) => transformFeedbackInfo(stateOf(null, vm), program, index)?.name ?? '',
  'glGetVertexAttribIiv(II[II)V': (_self, [index, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glGetVertexAttribIiv(IILjava/nio/IntBuffer;)V': (_self, [index, pname, values], vm) => {
    fillIntBuffer(values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glGetVertexAttribIuiv(II[II)V': (_self, [index, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glGetVertexAttribIuiv(IILjava/nio/IntBuffer;)V': (_self, [index, pname, values], vm) => {
    fillIntBuffer(values, glValues(passGl(stateOf(null, vm), 'getVertexAttrib', [toInt(index), toInt(pname)])));
  },
  'glVertexAttribI4i(IIIII)V': (_self, [index, x, y, z, w], vm) => passGl(stateOf(null, vm), 'vertexAttribI4i', [toInt(index), toInt(x), toInt(y), toInt(z), toInt(w)]),
  'glVertexAttribI4ui(IIIII)V': (_self, [index, x, y, z, w], vm) => passGl(stateOf(null, vm), 'vertexAttribI4ui', [toInt(index), toInt(x), toInt(y), toInt(z), toInt(w)]),
  'glVertexAttribI4iv(I[II)V': (_self, [index, values, offset], vm) => {
    passGl(stateOf(null, vm), 'vertexAttribI4iv', [toInt(index), new Int32Array(intBufferValues(values, 4).slice(toInt(offset), toInt(offset) + 4).map((value) => toInt(value)))]);
  },
  'glVertexAttribI4iv(ILjava/nio/IntBuffer;)V': (_self, [index, values], vm) => {
    passGl(stateOf(null, vm), 'vertexAttribI4iv', [toInt(index), new Int32Array(intBufferValues(values, 4).map((value) => toInt(value)))]);
  },
  'glVertexAttribI4uiv(I[II)V': (_self, [index, values, offset], vm) => {
    passGl(stateOf(null, vm), 'vertexAttribI4uiv', [toInt(index), new Uint32Array(intBufferValues(values, 4).slice(toInt(offset), toInt(offset) + 4).map((value) => toInt(value) >>> 0))]);
  },
  'glVertexAttribI4uiv(ILjava/nio/IntBuffer;)V': (_self, [index, values], vm) => {
    passGl(stateOf(null, vm), 'vertexAttribI4uiv', [toInt(index), new Uint32Array(intBufferValues(values, 4).map((value) => toInt(value) >>> 0))]);
  },
  'glGetUniformuiv(II[II)V': (_self, [program, location, values, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : []);
  },
  'glGetUniformuiv(IILjava/nio/IntBuffer;)V': (_self, [program, location, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const loc = resolveUniformLocation(state, location);
    fillIntBuffer(values, gl && loc ? glValues(gl.getUniform(programObject(state, toInt(program)), loc)) : []);
  },
  'glGetFragDataLocation(ILjava/lang/String;)I': (_self, [program, name], vm) => toInt(passGl(stateOf(null, vm), 'getFragDataLocation', [programObject(stateOf(null, vm), toInt(program)), String(name)])),
  'glUniform1ui(II)V': (_self, [location, value], vm) => passGl(stateOf(null, vm), 'uniform1ui', [resolveUniformLocation(stateOf(null, vm), location), toInt(value) >>> 0]),
  'glUniform2ui(III)V': (_self, [location, x, y], vm) => passGl(stateOf(null, vm), 'uniform2ui', [resolveUniformLocation(stateOf(null, vm), location), toInt(x) >>> 0, toInt(y) >>> 0]),
  'glUniform3ui(IIII)V': (_self, [location, x, y, z], vm) => passGl(stateOf(null, vm), 'uniform3ui', [resolveUniformLocation(stateOf(null, vm), location), toInt(x) >>> 0, toInt(y) >>> 0, toInt(z) >>> 0]),
  'glUniform4ui(IIIII)V': (_self, [location, x, y, z, w], vm) => passGl(stateOf(null, vm), 'uniform4ui', [resolveUniformLocation(stateOf(null, vm), location), toInt(x) >>> 0, toInt(y) >>> 0, toInt(z) >>> 0, toInt(w) >>> 0]),
  'glUniform1uiv(II[II)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 1),
  'glUniform2uiv(II[II)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 2),
  'glUniform3uiv(II[II)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 3),
  'glUniform4uiv(II[II)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 4),
  'glUniform1uiv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 1),
  'glUniform2uiv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 2),
  'glUniform3uiv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 3),
  'glUniform4uiv(IILjava/nio/IntBuffer;)V': (_self, [location, count, values], vm) => uniformArrayUints(stateOf(null, vm), location, count, values, 4),
  'glClearBufferiv(II[II)V': (_self, [buffer, drawbuffer, values, offset], vm) => {
    passGl(stateOf(null, vm), 'clearBufferiv', [toInt(buffer), toInt(drawbuffer), new Int32Array(intBufferValues(values, 4).slice(toInt(offset), toInt(offset) + 4).map((value) => toInt(value)))]);
  },
  'glClearBufferiv(IILjava/nio/IntBuffer;)V': (_self, [buffer, drawbuffer, values], vm) => {
    passGl(stateOf(null, vm), 'clearBufferiv', [toInt(buffer), toInt(drawbuffer), new Int32Array(intBufferValues(values, 4).map((value) => toInt(value)))]);
  },
  'glClearBufferuiv(II[II)V': (_self, [buffer, drawbuffer, values, offset], vm) => {
    passGl(stateOf(null, vm), 'clearBufferuiv', [toInt(buffer), toInt(drawbuffer), new Uint32Array(intBufferValues(values, 4).slice(toInt(offset), toInt(offset) + 4).map((value) => toInt(value) >>> 0))]);
  },
  'glClearBufferuiv(IILjava/nio/IntBuffer;)V': (_self, [buffer, drawbuffer, values], vm) => {
    passGl(stateOf(null, vm), 'clearBufferuiv', [toInt(buffer), toInt(drawbuffer), new Uint32Array(intBufferValues(values, 4).map((value) => toInt(value) >>> 0))]);
  },
  'glClearBufferfv(II[FI)V': (_self, [buffer, drawbuffer, values, offset], vm) => {
    passGl(stateOf(null, vm), 'clearBufferfv', [toInt(buffer), toInt(drawbuffer), new Float32Array(uniformFloatValues(offset ? shiftArray(values, toInt(offset)) : values, 4))]);
  },
  'glClearBufferfv(IILjava/nio/FloatBuffer;)V': (_self, [buffer, drawbuffer, values], vm) => {
    passGl(stateOf(null, vm), 'clearBufferfv', [toInt(buffer), toInt(drawbuffer), new Float32Array(uniformFloatValues(values, 4))]);
  },
  'glClearBufferfi(IIFI)V': (_self, [buffer, drawbuffer, depth, stencil], vm) => {
    passGl(stateOf(null, vm), 'clearBufferfi', [toInt(buffer), toInt(drawbuffer), Number(depth) || 0, toInt(stencil)]);
  },
  'glGetStringi(II)Ljava/lang/String;': (_self, [name, index], vm) => {
    const gl = glOf(stateOf(null, vm));
    if (!gl) return null;
    if ((toInt(name) & 0xffff) === 0x1f03 && typeof gl.getSupportedExtensions === 'function') {
      return gl.getSupportedExtensions()[toInt(index)] ?? null;
    }
    if (typeof gl.getIndexedParameter === 'function' && (toInt(name) & 0xffff) === 0x86a3) {
      try {
        return gl.getIndexedParameter(toInt(name), toInt(index)) ?? null;
      } catch (_error) {
        void _error;
      }
    }
    return null;
  },
  'glGetUniformIndices(I[Ljava/lang/String;Ljava/nio/IntBuffer;)V': (_self, [program, names, indices], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const list = Array.isArray(names?.$data) ? names.$data.map((item) => String(item?.$value ?? item?.value ?? item)) : [];
    const values = gl && gl.getUniformIndices ? gl.getUniformIndices(programObject(state, toInt(program)), list) : [];
    fillIntBuffer(indices, Array.from(values || [], (value) => toInt(value)));
  },
  'glGetActiveUniformsiv(IILjava/nio/IntBuffer;ILjava/nio/IntBuffer;)V': (_self, [program, uniformCount, uniformIndices, pname, params], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    const object = programObject(state, toInt(program));
    const indices = intBufferValues(uniformIndices, toInt(uniformCount));
    const values = indices.map((index) => (gl && object && gl.getActiveUniforms ? toInt(gl.getActiveUniforms(object, [index], toInt(pname))[0]) : 0));
    fillIntBuffer(params, values);
  },
  'glGetActiveUniformBlockName(III[II[BI)V': (_self, [program, blockIndex, bufferSize, length, name], vm) => {
    const info = activeUniformBlock(stateOf(null, vm), program, blockIndex);
    writeIntOutput(length, [info ? info.length + 1 : 0]);
    writeNameBytes(name, info ?? '', bufferSize);
  },
  'glGetActiveUniformBlockName(IILjava/nio/Buffer;Ljava/nio/Buffer;)V': (_self, [program, blockIndex, length, name], vm) => {
    const info = activeUniformBlock(stateOf(null, vm), program, blockIndex);
    fillIntBuffer(length, [info ? info.length + 1 : 0]);
    if (name?.$peer?.kind === 'buffer') writeBufferValues(name, Array.from(info || '').map((char) => char.charCodeAt(0)).concat([0]));
  },
  'glGetInteger64v(ILjava/nio/LongBuffer;)V': (_self, [name, values], vm) => {
    const all = getParameterValues(stateOf(null, vm), name);
    fillLongBuffer(values, all.map((value) => BigInt(Math.trunc(Number(value) || 0))));
  },
  'glGetSynciv(JIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;)V': (_self, [sync, pname, bufSize, length, values], vm) => {
    void sync; void vm;
    const name = toInt(pname);
    let value = 0;
    if (name === 0x9114) value = 0x911a;
    else if (name === 0x9113) value = 0x9117;
    fillIntBuffer(length, [1]);
    fillIntBuffer(values, [value]);
    void bufSize;
  },
  'glGetInteger64i_v(IILjava/nio/LongBuffer;)V': (_self, [target, index, values], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    let value = 0;
    if (gl && gl.getIndexedParameter) value = gl.getIndexedParameter(toInt(target), toInt(index));
    fillLongBuffer(values, [BigInt(Math.trunc(Number(value) || 0))]);
  },
  'glGetBufferParameteri64v(IILjava/nio/LongBuffer;)V': (_self, [target, pname, values], vm) => {
    fillLongBuffer(values, [BigInt(Math.trunc(Number(passGl(stateOf(null, vm), 'getBufferParameter', [toInt(target), toInt(pname)])) || 0))]);
  },
  'glSamplerParameteriv(II[II)V': (_self, [sampler, pname, values, offset], vm) => {
    passGl(stateOf(null, vm), 'samplerParameteriv', [samplerObject(stateOf(null, vm), sampler), toInt(pname), new Int32Array(intBufferValues(values, 4).slice(toInt(offset), toInt(offset) + 4).map((value) => toInt(value)))]);
  },
  'glSamplerParameteriv(IILjava/nio/IntBuffer;)V': (_self, [sampler, pname, values], vm) => {
    passGl(stateOf(null, vm), 'samplerParameteriv', [samplerObject(stateOf(null, vm), sampler), toInt(pname), new Int32Array(intBufferValues(values, 4).map((value) => toInt(value)))]);
  },
  'glSamplerParameterfv(II[FI)V': (_self, [sampler, pname, values, offset], vm) => {
    passGl(stateOf(null, vm), 'samplerParameterfv', [samplerObject(stateOf(null, vm), sampler), toInt(pname), new Float32Array(uniformFloatValues(offset ? shiftArray(values, toInt(offset)) : values, 4))]);
  },
  'glSamplerParameterfv(IILjava/nio/FloatBuffer;)V': (_self, [sampler, pname, values], vm) => {
    passGl(stateOf(null, vm), 'samplerParameterfv', [samplerObject(stateOf(null, vm), sampler), toInt(pname), new Float32Array(uniformFloatValues(values, 4))]);
  },
  'glGetSamplerParameteriv(II[II)V': (_self, [sampler, pname, values, offset], vm) => {
    writeIntOutput(offset ? shiftArray(values, toInt(offset)) : values, glValues(passGl(stateOf(null, vm), 'getSamplerParameter', [samplerObject(stateOf(null, vm), sampler), toInt(pname)])));
  },
  'glGetSamplerParameteriv(IILjava/nio/IntBuffer;)V': (_self, [sampler, pname, values], vm) => {
    fillIntBuffer(values, glValues(passGl(stateOf(null, vm), 'getSamplerParameter', [samplerObject(stateOf(null, vm), sampler), toInt(pname)])));
  },
  'glGetSamplerParameterfv(II[FI)V': (_self, [sampler, pname, values, offset], vm) => {
    writeFloatOutput(offset ? shiftArray(values, toInt(offset)) : values, glValues(passGl(stateOf(null, vm), 'getSamplerParameter', [samplerObject(stateOf(null, vm), sampler), toInt(pname)])));
  },
  'glGetSamplerParameterfv(IILjava/nio/FloatBuffer;)V': (_self, [sampler, pname, values], vm) => {
    writeBufferOrArrayFloat(values, glValues(passGl(stateOf(null, vm), 'getSamplerParameter', [samplerObject(stateOf(null, vm), sampler), toInt(pname)])));
  },
  'glBindTransformFeedback(II)V': (_self, [target, id], vm) => {
    const state = stateOf(null, vm);
    ensureWebObject(state, 'transformFeedback', toInt(id), () => null);
    state.boundTransformFeedback = toInt(id);
    void target;
  },
  'glDeleteTransformFeedbacks(I[II)V': (_self, [count, ids, offset], vm) => {
    deleteHandles(stateOf(null, vm), 'transformFeedback', count, offset ? shiftArray(ids, toInt(offset)) : ids);
  },
  'glDeleteTransformFeedbacks(ILjava/nio/IntBuffer;)V': (_self, [count, ids], vm) => deleteHandles(stateOf(null, vm), 'transformFeedback', count, ids),
  'glGenTransformFeedbacks(I[II)V': (_self, [count, ids, offset], vm) => genHandles(stateOf(null, vm), 'transformFeedback', count, offset ? shiftArray(ids, toInt(offset)) : ids),
  'glGenTransformFeedbacks(ILjava/nio/IntBuffer;)V': (_self, [count, ids], vm) => genHandles(stateOf(null, vm), 'transformFeedback', count, ids),
  'glIsTransformFeedback(I)Z': (_self, [id], vm) => (stateOf(null, vm).objects.transformFeedback?.has(toInt(id)) ? 1 : 0),
  'glPauseTransformFeedback()V': () => undefined,
  'glResumeTransformFeedback()V': () => undefined,
  'glGetProgramBinary(II[II[IILjava/nio/Buffer;)V': (_self, [program, bufSize, length, lengthOffset, binaryFormat, binaryFormatOffset, binary], vm) => {
    void program; void binary;
    writeIntOutput(shiftArray(length, toInt(lengthOffset)), [0]);
    writeIntOutput(shiftArray(binaryFormat, toInt(binaryFormatOffset)), [0]);
    void bufSize; void vm;
  },
  'glGetProgramBinary(IILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/Buffer;)V': (_self, [program, bufSize, length, binaryFormat, binary], vm) => {
    void program; void binary; void bufSize; void vm;
    fillIntBuffer(length, [0]);
    fillIntBuffer(binaryFormat, [0]);
  },
  'glProgramBinary(IILjava/nio/Buffer;I)V': () => undefined,
  'glProgramParameteri(III)V': () => undefined,
  'glInvalidateFramebuffer(IILjava/nio/IntBuffer;)V': (_self, [target, numAttachments, attachments], vm) => {
    const values = intBufferValues(attachments, toInt(numAttachments));
    passGl(stateOf(null, vm), 'invalidateFramebuffer', [toInt(target), values.map((value) => toInt(value))]);
  },
  'glInvalidateSubFramebuffer(II[IIIIII)V': (_self, [target, numAttachments, attachments, offset, x, y, width, height], vm) => {
    const values = intBufferValues(attachments, toInt(numAttachments)).slice(toInt(offset), toInt(offset) + toInt(numAttachments));
    passGl(stateOf(null, vm), 'invalidateSubFramebuffer', [toInt(target), values.map((value) => toInt(value)), toInt(x), toInt(y), toInt(width), toInt(height)]);
  },
  'glInvalidateSubFramebuffer(IILjava/nio/IntBuffer;IIII)V': (_self, [target, numAttachments, attachments, x, y, width, height], vm) => {
    const values = intBufferValues(attachments, toInt(numAttachments));
    passGl(stateOf(null, vm), 'invalidateSubFramebuffer', [toInt(target), values.map((value) => toInt(value)), toInt(x), toInt(y), toInt(width), toInt(height)]);
  },
  'glGetInternalformativ(IIII[II)V': (_self, [target, internalFormat, pname, bufSize, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    const values = gl && gl.getInternalformatParameter ? Array.from(gl.getInternalformatParameter(toInt(target), toInt(internalFormat), toInt(pname)) || []) : [0];
    writeIntOutput(params, values.slice(0, Math.max(0, toInt(bufSize)) || values.length).map((value) => toInt(value)));
  },
  'glGetInternalformativ(IIIILjava/nio/IntBuffer;)V': (_self, [target, internalFormat, pname, bufSize, params], vm) => {
    const gl = glOf(stateOf(null, vm));
    const values = gl && gl.getInternalformatParameter ? Array.from(gl.getInternalformatParameter(toInt(target), toInt(internalFormat), toInt(pname)) || []) : [0];
    fillIntBuffer(params, values.slice(0, Math.max(0, toInt(bufSize)) || values.length).map((value) => toInt(value)));
  },
  'glReadPixels(IIIIIII)V': (_self, [x, y, width, height, format, type, offset], vm) => {
    const state = stateOf(null, vm);
    const gl = glOf(state);
    if (!gl) return;
    const channels = READ_FORMAT_CHANNELS[toInt(format) & 0xffff] ?? 4;
    const elementBytes = READ_TYPE_BYTES[toInt(type) & 0xffff] ?? 4;
    const count = Math.max(0, toInt(width)) * Math.max(0, toInt(height)) * channels * elementBytes;
    const data = new Uint8Array(count);
    gl.readPixels(toInt(x), toInt(y), toInt(width), toInt(height), toInt(format), toInt(type), data);
    try {
      gl.bufferSubData(PIXEL_PACK_BUFFER, toInt(offset), data);
    } catch (_error) {
      void _error;
    }
  },
};

const GLES20 = nativeDef('Landroid/opengl/GLES20;', {
  super: 'Ljava/lang/Object;',
  staticMethods: Object.assign({}, GLES_METHODS, GLES20_EXTRA, GLES_API_COMPAT),
});

const GLES30 = nativeDef('Landroid/opengl/GLES30;', {
  super: 'Ljava/lang/Object;',
  staticMethods: Object.assign({}, GLES_METHODS, GLES20_EXTRA, GLES30_EXTRA, GLES_API_COMPAT),
});

const GLES11_BUFFER_METHODS = {
  'glGenBuffers(I[II)V': GLES_METHODS['glGenBuffers(I[II)V'],
  'glBindBuffer(II)V': GLES_METHODS['glBindBuffer(II)V'],
  'glBufferData(IILjava/nio/Buffer;I)V': GLES_METHODS['glBufferData(IILjava/nio/Buffer;I)V'],
  'glBufferSubData(IIILjava/nio/Buffer;)V': GLES_METHODS['glBufferSubData(IIILjava/nio/Buffer;)V'],
  'glDeleteBuffers(I[II)V': GLES_METHODS['glDeleteBuffers(I[II)V'],
  'glIsBuffer(I)Z': GLES_METHODS['glIsBuffer(I)Z'],
  'glGetBufferParameteriv(II[II)V': GLES_API_COMPAT['glGetBufferParameteriv(II[II)V'],
  'glGetBufferParameteriv(IILjava/nio/IntBuffer;)V': GLES_API_COMPAT['glGetBufferParameteriv(IILjava/nio/IntBuffer;)V'],
  'glGetBufferPointerv(II)Ljava/nio/Buffer;': GLES_API_COMPAT['glGetBufferPointerv(II)Ljava/nio/Buffer;'],
  'glDrawElements(IIILjava/nio/Buffer;)V': GL10Methods['glDrawElements(IIILjava/nio/Buffer;)V'],
};

const GLES10 = nativeDef('Landroid/opengl/GLES10;', {
  super: 'Ljava/lang/Object;',
  staticMethods: GL10Methods,
});

const GLES11 = nativeDef('Landroid/opengl/GLES11;', {
  super: 'Ljava/lang/Object;',
  staticMethods: Object.assign({}, GL10Methods, GLES11_BUFFER_METHODS),
});

const EGL10Methods = EGL10MethodsImpl();


/* ------------------------------------------------------------------ */
/* GLU                                                               */
/* ------------------------------------------------------------------ */

function gluFloatArrayNumbers(array, offset = 0, count = array?.$data?.length ?? array?.length ?? 0) {
  const list = array?.$data ?? array;
  const out = [];
  if (!list) return out;
  const start = Math.max(0, offset | 0);
  for (let i = 0; i < count; i++) {
    const raw = list[start + i];
    out.push(typeof raw === 'number' ? floatBitsToNumber(raw | 0) : Number(raw) || 0);
  }
  return out;
}

function gluMatrixFromArray(array, offset = 0) {
  const values = gluFloatArrayNumbers(array, offset, 16);
  const out = new Array(16).fill(0);
  for (let i = 0; i < Math.min(16, values.length); i++) out[i] = values[i];
  return out;
}

function gluWriteFloatArray(array, offset, values) {
  if (!array) return;
  const list = array.$data ?? array;
  if (!Array.isArray(list)) return;
  const start = Math.max(0, offset | 0);
  for (let i = 0; i < values.length; i++) list[start + i] = numberToFloatBits(values[i]);
}

function gluMultiply(state, matrix) {
  setCurrentMatrix(state, multiply4(currentMatrix(state), matrix));
}

const GLU_METHODS = {
  'gluOrtho2D(Ljavax/microedition/khronos/opengles/GL10;FFFF)V': (_self, [gl, left, right, bottom, top], vm) => {
    const state = stateOf(gl, vm);
    gluMultiply(state, orthoMatrix(Number(left) || 0, Number(right) || 0, Number(bottom) || 0, Number(top) || 0, -1, 1));
  },
  'gluPerspective(Ljavax/microedition/khronos/opengles/GL10;FFFF)V': (_self, [gl, fovy, aspect, zNear, zFar], vm) => {
    const state = stateOf(gl, vm);
    gluMultiply(state, perspectiveMatrix(Number(fovy) || 0, Number(aspect) || 1, Number(zNear) || 1, Number(zFar) || 100));
  },
  'gluLookAt(Ljavax/microedition/khronos/opengles/GL10;FFFFFFFFFF)V': (_self, [gl, ex, ey, ez, cx, cy, cz, ux, uy, uz], vm) => {
    const state = stateOf(gl, vm);
    gluMultiply(state, lookAtMatrix(Number(ex) || 0, Number(ey) || 0, Number(ez) || 0,
      Number(cx) || 0, Number(cy) || 0, Number(cz) || 0, Number(ux) || 0, Number(uy) || 0, Number(uz) || 0));
  },
  'gluProject(FFF[FI[FI[II[FI)I': (_self, args) => {
    const [objX, objY, objZ, model, modelOffset, project, projectOffset, view, viewOffset, win, winOffset] = args;
    const m = gluMatrixFromArray(model, modelOffset);
    const p = gluMatrixFromArray(project, projectOffset);
    const mv = multiply4(p, m);
    const clip = multiplyVec4(mv, [Number(objX) || 0, Number(objY) || 0, Number(objZ) || 0, 1]);
    const w = clip[3] || 1;
    const ndcX = clip[0] / w;
    const ndcY = clip[1] / w;
    const ndcZ = clip[2] / w;
    const viewList = view?.$data ?? view ?? [];
    const base = viewOffset | 0;
    const vx = Number(viewList[base]) || 0;
    const vy = Number(viewList[base + 1]) || 0;
    const vw = Number(viewList[base + 2]) || 0;
    const vh = Number(viewList[base + 3]) || 0;
    gluWriteFloatArray(win, winOffset, [
      vx + (ndcX + 1) * vw / 2,
      vy + (ndcY + 1) * vh / 2,
      (ndcZ + 1) / 2,
    ]);
    return 1;
  },
  'gluUnProject(FFF[FI[FI[II[FI)I': () => 0,
  'gluErrorString(I)Ljava/lang/String;': (_self, [code]) => {
    const value = toInt(code);
    if (value === 0) return 'no error';
    if (value === 0x0500) return 'invalid enumerant';
    if (value === 0x0501) return 'invalid value';
    if (value === 0x0502) return 'invalid operation';
    if (value === 0x0505) return 'out of memory';
    if (value === 0x0506) return 'invalid framebuffer operation';
    return `GLU error 0x${(value >>> 0).toString(16)}`;
  },
  'gluGetString(I)Ljava/lang/String;': (_self, [name]) => (toInt(name) === 0x1001 ? '1.3' : null),
};

const GLU = nativeDef('Landroid/opengl/GLU;', {
  super: 'Ljava/lang/Object;',
  staticMethods: GLU_METHODS,
});

export const OPENGL_CLASSES = {
  EGL: nativeDef('Ljavax/microedition/khronos/egl/EGL;', { super: 'Ljava/lang/Object;' }),
  EGL10: nativeDef('Ljavax/microedition/khronos/egl/EGL10;', {
    super: 'Ljavax/microedition/khronos/egl/EGL;',
    ctor: class EGL10Peer {
      constructor(vm) {
        this.vm = vm;
        this.display = eglDisplayObject(vm);
      }
    },
    staticFields: new Map([
      ['EGL_DEFAULT_DISPLAY:Ljava/lang/Object;', EGL_DEFAULT_DISPLAY],
      ['EGL_NO_DISPLAY:Ljavax/microedition/khronos/egl/EGLDisplay;', null],
      ['EGL_NO_CONTEXT:Ljavax/microedition/khronos/egl/EGLContext;', null],
      ['EGL_NO_SURFACE:Ljavax/microedition/khronos/egl/EGLSurface;', null],
      ['EGL_SUCCESS:I', EGL_SUCCESS],
      ['EGL_FALSE:I', 0],
      ['EGL_TRUE:I', 1],
      ['EGL_OPENGL_ES_API:I', 0x30a0],
      ['EGL_OPENGL_ES_BIT:I', 0x0001],
      ['EGL_OPENGL_ES2_BIT:I', 0x0004],
      ['EGL_OPENGL_ES3_BIT_KHR:I', 0x0040],
      ['EGL_RENDERABLE_TYPE:I', 0x3040],
      ['EGL_NONE:I', 0x3038],
      ['EGL_WINDOW_BIT:I', 0x0004],
      ['EGL_SURFACE_TYPE:I', 0x3033],
      ['EGL_RED_SIZE:I', 0x3024],
      ['EGL_GREEN_SIZE:I', 0x3023],
      ['EGL_BLUE_SIZE:I', 0x3022],
      ['EGL_ALPHA_SIZE:I', 0x3021],
      ['EGL_DEPTH_SIZE:I', 0x3025],
      ['EGL_STENCIL_SIZE:I', 0x3026],
      ['EGL_VENDOR:I', 0x3053],
      ['EGL_VERSION:I', 0x3054],
      ['EGL_EXTENSIONS:I', 0x3055],
      ['EGL_CLIENT_APIS:I', 0x308d],
      ['EGL_WIDTH:I', 0x3057],
      ['EGL_HEIGHT:I', 0x3056],
      ['EGL_CONFIG_ID:I', 0x3028],
      ['EGL_CONTEXT_CLIENT_VERSION:I', 0x3098],
    ]),
    methods: EGL10Methods,
  }),
  EGLDisplay: nativeDef(EGL_DISPLAY, { super: 'Ljava/lang/Object;' }),
  EGLConfig: nativeDef(EGL_CONFIG, { super: 'Ljava/lang/Object;' }),
  EGLSurface: nativeDef(EGL_SURFACE, { super: 'Ljava/lang/Object;' }),
  EGLContext: nativeDef(EGL_CONTEXT, {
    super: 'Ljava/lang/Object;',
    methods: {
      'getGL()Ljavax/microedition/khronos/opengles/GL;': (self) => self.gl ?? null,
    },
    staticMethods: {
      'getEGL()Ljavax/microedition/khronos/egl/EGL;': (_self, _args, vm) => eglSingleton(vm),
      'getCurrent()Ljavax/microedition/khronos/egl/EGLContext;': (_self, _args, vm) => vm?._eglCurrentContext ?? null,
    },
  }),
  GL: nativeDef('Ljavax/microedition/khronos/opengles/GL;', { super: 'Ljava/lang/Object;' }),
  GL10: nativeDef(GL10_DESCRIPTOR, {
    super: 'Ljavax/microedition/khronos/opengles/GL;',
    methods: GL10Methods,
  }),
  GL11: nativeDef('Ljavax/microedition/khronos/opengles/GL11;', { super: 'Ljava/lang/Object;' }),
  GLES10,
  GLES11,
  GLES20,
  GLES30,
  GLSurfaceView: GLSurfaceViewDef,
  GLSurfaceViewRenderer: nativeDef('Landroid/opengl/GLSurfaceView$Renderer;', {
    super: 'Ljava/lang/Object;',
    interfaces: ['Landroid/opengl/GLSurfaceView$Renderer;'],
    methods: {
      'onSurfaceCreated(Ljavax/microedition/khronos/opengles/GL10;Ljavax/microedition/khronos/egl/EGLConfig;)V': (self, [gl, config]) => {
        self.gl = gl ?? self.gl ?? null;
        self.eglConfig = config ?? self.eglConfig ?? null;
        self.surfaceCreatedCount = (Number(self.surfaceCreatedCount) | 0) + 1;
      },
      'onSurfaceChanged(Ljavax/microedition/khronos/opengles/GL10;II)V': (self, [gl, width, height]) => {
        self.gl = gl ?? self.gl ?? null;
        self.surfaceWidth = width | 0;
        self.surfaceHeight = height | 0;
        self.surfaceChangedCount = (Number(self.surfaceChangedCount) | 0) + 1;
      },
      'onDrawFrame(Ljavax/microedition/khronos/opengles/GL10;)V': (self, [gl]) => {
        self.gl = gl ?? self.gl ?? null;
        self.drawFrameCount = (Number(self.drawFrameCount) | 0) + 1;
      },
    },
  }),
  Matrix,
  GLUtils,
  GLU,
};
