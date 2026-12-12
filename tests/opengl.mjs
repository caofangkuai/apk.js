/**
 * OpenGL 接入回归：NIO 缓冲区、矩阵、GLES20 着色器/缓冲/纹理、GL10 固定管线、
 * EGL 生命周期与 GLSurfaceView 渲染回调。
 *
 * 使用记录型 WebGL mock（node-canvas 没有 WebGL），断言都落在真实翻译结果上：
 * Java 参数编码、NIO 数据上传、句柄映射、矩阵数值和 EGL 状态迁移。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';
import { floatBitsToNumber, numberToFloatBits } from '../src/runtime/values.js';
import { readBufferValues } from '../src/framework/nio.js';

const GL_TEXTURE_2D = 0x0de1;
const GL_TRIANGLES = 0x0004;
const GL_ARRAY_BUFFER = 0x8892;
const GL_ELEMENT_ARRAY_BUFFER = 0x8893;
const GL_FLOAT = 0x1406;
const GL_VERTEX_ARRAY = 0x8074;
const GL_PROJECTION = 0x1701;
const GL_MODELVIEW = 0x1700;

function createMockGl() {
  const calls = [];
  let resourceId = 1;
  const constants = {
    VERSION: 0x1f02,
    VENDOR: 0x1f00,
    RENDERER: 0x1f01,
    SHADING_LANGUAGE_VERSION: 0x8b8c,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    VALIDATE_STATUS: 0x8b83,
    DELETE_STATUS: 0x8b80,
    INFO_LOG_LENGTH: 0x8b84,
    SHADER_TYPE: 0x8b4f,
    ACTIVE_UNIFORMS: 0x8b86,
    ACTIVE_ATTRIBUTES: 0x8b89,
    ATTACHED_SHADERS: 0x8b85,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    ARRAY_BUFFER: GL_ARRAY_BUFFER,
    ELEMENT_ARRAY_BUFFER: GL_ELEMENT_ARRAY_BUFFER,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: GL_FLOAT,
    UNSIGNED_SHORT: 0x1403,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: GL_TEXTURE_2D,
    TRIANGLES: GL_TRIANGLES,
    DEPTH_TEST: 0x0b71,
    MAX_TEXTURE_SIZE: 0x0d33,
  };
  const overrides = {
    createShader: (type) => ({ kind: 'shader', id: resourceId++, type }),
    createProgram: () => ({ kind: 'program', id: resourceId++ }),
    createBuffer: () => ({ kind: 'buffer', id: resourceId++ }),
    createTexture: () => ({ kind: 'texture', id: resourceId++ }),
    createFramebuffer: () => ({ kind: 'framebuffer', id: resourceId++ }),
    createRenderbuffer: () => ({ kind: 'renderbuffer', id: resourceId++ }),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => '',
    getProgramInfoLog: () => '',
    getUniformLocation: (_program, name) => ({ kind: 'uniform', name }),
    getAttribLocation: (_program, name) => (name === 'aPosition' ? 0 : name === 'aColor' ? 1 : 2),
    getError: () => 0,
    getAttachedShaders: () => [],
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    getParameter: (name) => {
      if (name === constants.VERSION) return 'WebGL 2.0 (mock)';
      if (name === constants.MAX_TEXTURE_SIZE) return 4096;
      if (name === 0x0ba2) return new Int32Array([0, 0, 200, 100]);
      return 1;
    },
    isBuffer: () => true,
    isTexture: () => true,
    checkFramebufferStatus: () => 0x8cd5,
  };
  const target = { ...constants };
  const gl = new Proxy(target, {
    get(object, property) {
      if (property in object) return object[property];
      const override = overrides[property];
      if (override) {
        return (...args) => {
          calls.push({ name: String(property), args });
          return override(...args);
        };
      }
      return (...args) => {
        calls.push({ name: String(property), args });
        return undefined;
      };
    },
  });
  return {
    gl,
    calls,
    find(name) {
      return calls.filter((call) => call.name === name);
    },
    last(name) {
      const found = calls.filter((call) => call.name === name);
      return found.length ? found[found.length - 1] : null;
    },
  };
}

const mock = createMockGl();
const canvas = { width: 1, height: 1 };
const vm = new JavaVM({
  glContextFactory: () => ({ gl: mock.gl, canvas, isWebGL2: false }),
});
registerFrameworkNativeClasses(vm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);

const defOf = (descriptor) => vm.registry.resolve(descriptor).nativeDef;
const stat = (descriptor, key, args = []) => defOf(descriptor).staticMethods.get(key)(null, args, vm);
const call = (descriptor, key, self, args = []) => defOf(descriptor).methods.get(key)(self, args, vm);
const floatArray = (values) => vm.newArray('[F', values.length, values.map((value) => numberToFloatBits(value)));
const intArray = (values) => vm.newArray('[I', values.length, values);

/* 1. NIO：ByteBuffer / FloatBuffer 共享底层字节，put/get/position 语义正确 */
const BB = 'Ljava/nio/ByteBuffer;';
const FB = 'Ljava/nio/FloatBuffer;';
const IB = 'Ljava/nio/IntBuffer;';

const byteBuffer = stat(BB, 'allocateDirect(I)Ljava/nio/ByteBuffer;', [16]);
assert.equal(byteBuffer.$peer.kind, 'buffer');
assert.equal(byteBuffer.$peer.capacity, 16);
const floatBuffer = call(BB, 'asFloatBuffer()Ljava/nio/FloatBuffer;', byteBuffer.$peer);
assert.equal(floatBuffer.$peer.capacity, 4);
call(FB, 'put([F)Ljava/nio/FloatBuffer;', floatBuffer.$peer, [floatArray([1.5, -2.25, 3, 4])]);
assert.equal(call(FB, 'position()I', floatBuffer.$peer), 4);
call(FB, 'position(I)Ljava/nio/Buffer;', floatBuffer.$peer, [0]);
assert.deepEqual(readBufferValues(floatBuffer, 4, 0), [1.5, -2.25, 3, 4]);
assert.equal(call(FB, 'get()F', floatBuffer.$peer), 1.5);
assert.equal(floatBuffer.$peer.position, 1);
call(FB, 'rewind()Ljava/nio/Buffer;', floatBuffer.$peer);

const intBuffer = stat(IB, 'allocate(I)Ljava/nio/IntBuffer;', [2]);
call(IB, 'put(I)Ljava/nio/IntBuffer;', intBuffer.$peer, [7]);
call(IB, 'put(I)Ljava/nio/IntBuffer;', intBuffer.$peer, [-9]);
call(IB, 'flip()Ljava/nio/Buffer;', intBuffer.$peer);
assert.deepEqual(readBufferValues(intBuffer, 2, 0), [7, -9]);

const wrapped = stat(BB, 'wrap([B)Ljava/nio/ByteBuffer;', [vm.newArray('[B', 3, [1, 2, 255])]);
assert.deepEqual(readBufferValues(wrapped, 3, 0), [1, 2, -1]);
const order = stat('Ljava/nio/ByteOrder;', 'nativeOrder()Ljava/nio/ByteOrder;');
assert.equal(order.$peer.name, 'LITTLE_ENDIAN');
call(BB, 'order(Ljava/nio/ByteOrder;)Ljava/nio/ByteBuffer;', wrapped.$peer, [order]);

/* 2. Matrix：单位矩阵、平移/投影与向量乘 */
const MATRIX = 'Landroid/opengl/Matrix;';
const matrix = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'setIdentityM([FI)V', [matrix, 0]);
assert.deepEqual(matrix.$data.map((value) => floatBitsToNumber(value)), [
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);
stat(MATRIX, 'translateM([FIFFF)V', [matrix, 0, 10, 20, 30]);
assert.equal(floatBitsToNumber(matrix.$data[12]), 10);
assert.equal(floatBitsToNumber(matrix.$data[13]), 20);
assert.equal(floatBitsToNumber(matrix.$data[14]), 30);

const identity = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'setIdentityM([FI)V', [identity, 0]);
const product = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'multiplyMM([FI[FI[FI)V', [product, 0, identity, 0, matrix, 0]);
assert.equal(floatBitsToNumber(product.$data[12]), 10);
const vector = floatArray([0, 0, 0, 1]);
const result = vm.newArray('[F', 4, [0, 0, 0, 0]);
stat(MATRIX, 'multiplyMV([FI[FI[FI)V', [result, 0, product, 0, vector, 0]);
assert.deepEqual(result.$data.map((value) => Math.round(floatBitsToNumber(value))), [10, 20, 30, 1]);

const perspective = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'perspectiveM([FIFFFF)V', [perspective, 0, 90, 2, 1, 100]);
assert.equal(floatBitsToNumber(perspective.$data[11]), -1);
const inverse = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'invertM([FI[FI)V', [inverse, 0, perspective, 0]);
const restored = vm.newArray('[F', 16, new Array(16).fill(0));
stat(MATRIX, 'multiplyMM([FI[FI[FI)V', [restored, 0, perspective, 0, inverse, 0]);
for (let i = 0; i < 16; i++) {
  const expected = i % 5 === 0 ? 1 : 0;
  assert.ok(Math.abs(floatBitsToNumber(restored.$data[i]) - expected) < 1e-4, `inverse[${i}]`);
}

/* 3. GLES20：着色器生命周期、uniform、VBO 上传与绘制 */
const GLES20 = 'Landroid/opengl/GLES20;';
const vertexShader = stat(GLES20, 'glCreateShader(I)I', [0x8b31]);
assert.ok(vertexShader > 0);
stat(GLES20, 'glShaderSource(ILjava/lang/String;)V', [vertexShader, 'attribute vec3 aPosition; void main(){ gl_Position = vec4(aPosition,1.0); }']);
stat(GLES20, 'glCompileShader(I)V', [vertexShader]);
const compileStatus = intArray([0]);
stat(GLES20, 'glGetShaderiv(II[II)V', [vertexShader, 0x8b81, compileStatus, 0]);
assert.equal(compileStatus.$data[0], 1);
assert.equal(mock.last('compileShader').args.length, 1);

const fragmentShader = stat(GLES20, 'glCreateShader(I)I', [0x8b30]);
stat(GLES20, 'glShaderSource(ILjava/lang/String;)V', [fragmentShader, 'precision mediump float; void main(){ gl_FragColor = vec4(1.0); }']);
stat(GLES20, 'glCompileShader(I)V', [fragmentShader]);
const program = stat(GLES20, 'glCreateProgram()I');
assert.ok(program > 0);
stat(GLES20, 'glAttachShader(II)V', [program, vertexShader]);
stat(GLES20, 'glAttachShader(II)V', [program, fragmentShader]);
stat(GLES20, 'glLinkProgram(I)V', [program]);
stat(GLES20, 'glUseProgram(I)V', [program]);
assert.equal(mock.last('useProgram').args[0].kind, 'program');

const uniform = stat(GLES20, 'glGetUniformLocation(ILjava/lang/String;)I', [program, 'uColor']);
assert.ok(uniform > 0);
stat(GLES20, 'glUniform4f(IFFFF)V', [uniform, 0.1, 0.2, 0.3, 0.4]);
const uniformCall = mock.last('uniform4f');
assert.equal(uniformCall.args[0].name, 'uColor');
assert.deepEqual(uniformCall.args.slice(1), [0.1, 0.2, 0.3, 0.4]);
stat(GLES20, 'glUniform1fv(II[FI)V', [uniform, 2, vm.newArray('[F', 2, [numberToFloatBits(0.5), numberToFloatBits(0.25)])]);
const uniformArrayCall = mock.last('uniform1fv');
assert.deepEqual(Array.from(uniformArrayCall.args[1]), [0.5, 0.25]);
const matrixBits = vm.newArray('[F', 16, [
  numberToFloatBits(2), 0, 0, 0,
  0, numberToFloatBits(2), 0, 0,
  0, 0, numberToFloatBits(2), 0,
  numberToFloatBits(1), numberToFloatBits(2), numberToFloatBits(3), 1,
]);
stat(GLES20, 'glUniformMatrix4fv(IIZ[FI)V', [uniform, 1, false, matrixBits]);
assert.deepEqual(Array.from(mock.last('uniformMatrix4fv').args[2]).slice(0, 3), [2, 0, 0]);
assert.deepEqual(Array.from(mock.last('uniformMatrix4fv').args[2]).slice(12, 15), [1, 2, 3]);

const buffers = intArray([0]);
stat(GLES20, 'glGenBuffers(I[II)V', [1, buffers]);
const bufferHandle = buffers.$data[0];
assert.ok(bufferHandle > 0);
stat(GLES20, 'glBindBuffer(II)V', [GL_ARRAY_BUFFER, bufferHandle]);
const positions = stat(FB, 'allocate(I)Ljava/nio/FloatBuffer;', [9]);
call(FB, 'put([F)Ljava/nio/FloatBuffer;', positions.$peer, [floatArray([0, 0, 0, 1, 0, 0, 0, 1, 0])]);
call(FB, 'position(I)Ljava/nio/Buffer;', positions.$peer, [0]);
stat(GLES20, 'glBufferData(IILjava/nio/Buffer;I)V', [GL_ARRAY_BUFFER, 36, positions, 0x88e4]);
const upload = mock.last('bufferData');
assert.ok(upload.args[1] instanceof Float32Array);
assert.deepEqual(Array.from(upload.args[1]), [0, 0, 0, 1, 0, 0, 0, 1, 0]);

stat(GLES20, 'glEnableVertexAttribArray(I)V', [0]);
stat(GLES20, 'glVertexAttribPointer(IIIZILjava/nio/Buffer;)V', [0, 3, GL_FLOAT, false, 0, positions]);
assert.equal(mock.last('vertexAttribPointer').args[0], 0);
stat(GLES20, 'glDrawArrays(III)V', [GL_TRIANGLES, 0, 3]);
assert.deepEqual(mock.last('drawArrays').args, [GL_TRIANGLES, 0, 3]);

const textures = intArray([0]);
stat(GLES20, 'glGenTextures(I[II)V', [1, textures]);
const textureHandle = textures.$data[0];
assert.ok(textureHandle > 0);
stat(GLES20, 'glBindTexture(II)V', [GL_TEXTURE_2D, textureHandle]);
const pixels = stat(BB, 'allocateDirect(I)Ljava/nio/ByteBuffer;', [4]);
call(BB, 'put(B)Ljava/nio/ByteBuffer;', pixels.$peer, [255]);
call(BB, 'put(B)Ljava/nio/ByteBuffer;', pixels.$peer, [0]);
call(BB, 'put(B)Ljava/nio/ByteBuffer;', pixels.$peer, [0]);
call(BB, 'put(B)Ljava/nio/ByteBuffer;', pixels.$peer, [255]);
call(BB, 'position(I)Ljava/nio/Buffer;', pixels.$peer, [0]);
stat(GLES20, 'glTexImage2D(IIIIIIIILjava/nio/Buffer;)V', [GL_TEXTURE_2D, 0, 0x1908, 1, 1, 0, 0x1908, 0x1401, pixels]);
const textureUpload = mock.last('texImage2D');
assert.equal(textureUpload.args[3], 1);
assert.deepEqual(Array.from(textureUpload.args[8]), [255, 0, 0, 255]);

const viewport = intArray([0, 0, 0, 0]);
stat(GLES20, 'glGetIntegerv(I[II)V', [0x0ba2, viewport, 0]);
assert.deepEqual(viewport.$data, [0, 0, 200, 100]);
assert.equal(stat(GLES20, 'glGetString(I)Ljava/lang/String;', [0x1f02]), 'OpenGL ES 3.2 apk.js (WebGL 2.0 (mock))');

const readback = stat(BB, 'allocateDirect(I)Ljava/nio/ByteBuffer;', [24]);
call(BB, 'put(B)Ljava/nio/ByteBuffer;', readback.$peer, [9]);
call(BB, 'position(I)Ljava/nio/Buffer;', readback.$peer, [0]);
stat(GLES20, 'glReadPixels(IIIIIILjava/nio/Buffer;)V', [0, 0, 2, 3, 0x1908, 0x1401, readback]);
assert.equal(mock.last('readPixels').args[6].byteLength, 24);

/* 4. EGL + GL10：真实上下文创建、固定管线矩阵与绘制 */
const EGL10 = 'Ljavax/microedition/khronos/egl/EGL10;';
const egl10 = new (defOf(EGL10).ctor)(vm);
const display = call(EGL10, 'eglGetDisplay(Ljava/lang/Object;)Ljavax/microedition/khronos/egl/EGLDisplay;', egl10);
const version = intArray([0, 0]);
assert.equal(call(EGL10, 'eglInitialize(Ljavax/microedition/khronos/egl/EGLDisplay;[I)Z', egl10, [display, version]), true);
assert.deepEqual(version.$data, [1, 4]);
const configs = vm.newArray('[Ljavax/microedition/khronos/egl/EGLConfig;', 1, [null]);
const numConfig = intArray([0]);
assert.equal(call(EGL10, 'eglChooseConfig(Ljavax/microedition/khronos/egl/EGLDisplay;[I[Ljavax/microedition/khronos/egl/EGLConfig;I[I)Z',
  egl10, [display, intArray([0x3024, 8, 0x3038]), configs, 1, numConfig]), true);
assert.equal(numConfig.$data[0], 1);
const config = configs.$data[0];
assert.ok(config?.$peer);
const eglContext = call(EGL10, 'eglCreateContext(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljavax/microedition/khronos/egl/EGLContext;[I)Ljavax/microedition/khronos/egl/EGLContext;',
  egl10, [display, config, null, intArray([0x3098, 2, 0x3038])]);
assert.ok(eglContext?.$peer?.state);
const surface = call(EGL10, 'eglCreateWindowSurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLConfig;Ljava/lang/Object;[I)Ljavax/microedition/khronos/egl/EGLSurface;',
  egl10, [display, config, null, null]);
assert.ok(surface?.$peer);
assert.equal(call(EGL10, 'eglMakeCurrent(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;Ljavax/microedition/khronos/egl/EGLSurface;Ljavax/microedition/khronos/egl/EGLContext;)Z',
  egl10, [display, surface, surface, eglContext]), true);
assert.equal(call(EGL10, 'eglGetCurrentContext()Ljavax/microedition/khronos/egl/EGLContext;', egl10), eglContext);
assert.equal(vm._glState, eglContext.$peer.state);

const gl10 = eglContext.$peer.gl;
const GL10 = 'Ljavax/microedition/khronos/opengles/GL10;';
call(GL10, 'glMatrixMode(I)V', gl10.$peer, [GL_PROJECTION]);
call(GL10, 'glLoadIdentity()V', gl10.$peer);
call(GL10, 'glOrthof(FFFFFF)V', gl10.$peer, [0, 100, 0, 100, -1, 1]);
call(GL10, 'glMatrixMode(I)V', gl10.$peer, [GL_MODELVIEW]);
call(GL10, 'glLoadIdentity()V', gl10.$peer);
call(GL10, 'glTranslatef(FFF)V', gl10.$peer, [10, 20, 0]);
call(GL10, 'glPushMatrix()V', gl10.$peer);
call(GL10, 'glRotatef(FFFF)V', gl10.$peer, [90, 0, 0, 1]);
call(GL10, 'glPopMatrix()V', gl10.$peer);
assert.equal(eglContext.$peer.state.matrices.modelView[12], 10);
assert.equal(eglContext.$peer.state.matrices.modelView[13], 20);
const translateBits = vm.newArray('[F', 16, [
  numberToFloatBits(1), 0, 0, 0,
  0, numberToFloatBits(1), 0, 0,
  0, 0, numberToFloatBits(1), 0,
  numberToFloatBits(5), numberToFloatBits(6), 0, numberToFloatBits(1),
]);
call(GL10, 'glMultMatrixf([FI)V', gl10.$peer, [translateBits, 0]);
assert.equal(eglContext.$peer.state.matrices.modelView[12], 15);
assert.equal(eglContext.$peer.state.matrices.modelView[13], 26);

const vertexPositions = stat(FB, 'allocate(I)Ljava/nio/FloatBuffer;', [6]);
call(FB, 'put([F)Ljava/nio/FloatBuffer;', vertexPositions.$peer, [floatArray([0, 0, 50, 0, 0, 50])]);
call(FB, 'position(I)Ljava/nio/Buffer;', vertexPositions.$peer, [0]);
call(GL10, 'glEnableClientState(I)V', gl10.$peer, [GL_VERTEX_ARRAY]);
call(GL10, 'glVertexPointer(IIILjava/nio/Buffer;)V', gl10.$peer, [2, GL_FLOAT, 0, vertexPositions]);
call(GL10, 'glColor4f(FFFF)V', gl10.$peer, [1, 0, 0, 1]);
call(GL10, 'glDrawArrays(III)V', gl10.$peer, [GL_TRIANGLES, 0, 3]);
const fixedDraw = mock.last('drawArrays');
assert.deepEqual(fixedDraw.args.slice(0, 3), [GL_TRIANGLES, 0, 3]);
const fixedProgram = mock.find('linkProgram');
assert.ok(fixedProgram.length >= 1, '固定管线着色器应已链接');

const surfaceSize = intArray([0]);
call(EGL10, 'eglQuerySurface(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;I[I)Z',
  egl10, [display, surface, 0x3057, surfaceSize]);
assert.ok(surfaceSize.$data[0] >= 0);
assert.equal(call(EGL10, 'eglSwapBuffers(Ljavax/microedition/khronos/egl/EGLDisplay;Ljavax/microedition/khronos/egl/EGLSurface;)Z', egl10, [display, surface]), true);

/* 5. GLSurfaceView：渲染回调、尺寸变化与上屏 */
const GLSurfaceView = 'Landroid/opengl/GLSurfaceView;';
const renderer = {
  created: 0,
  changed: null,
  frames: 0,
  onSurfaceCreated() { this.created += 1; },
  onSurfaceChanged(_gl, width, height) { this.changed = [width, height]; },
  onDrawFrame() { this.frames += 1; },
};
const surfaceViewPeer = new (defOf(GLSurfaceView).ctor)(vm, {});
surfaceViewPeer.$view.right = 200;
surfaceViewPeer.$view.bottom = 100;
call(GLSurfaceView, 'setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V', surfaceViewPeer, [renderer]);
assert.equal(renderer.created, 1);
assert.deepEqual(renderer.changed, [200, 100]);
assert.ok(renderer.frames >= 1);
assert.equal(surfaceViewPeer.glState.canvas.width, 200);
assert.equal(surfaceViewPeer.glState.canvas.height, 100);

const framesBefore = renderer.frames;
call(GLSurfaceView, 'requestRender()V', surfaceViewPeer);
assert.equal(renderer.frames, framesBefore + 1);

let drawn = null;
const fakeCanvas = {
  context: {
    save() {},
    restore() {},
    drawImage(image, x, y, width, height) { drawn = [image, x, y, width, height]; },
  },
};
surfaceViewPeer.$view.onDraw(fakeCanvas);
assert.ok(drawn);
assert.equal(drawn[0], canvas);
assert.deepEqual(drawn.slice(1), [0, 0, 200, 100]);

call(GLSurfaceView, 'onPause()V', surfaceViewPeer);
assert.equal(surfaceViewPeer.glState, null);
call(GLSurfaceView, 'onResume()V', surfaceViewPeer);
assert.ok(surfaceViewPeer.glState);
assert.equal(renderer.created, 2);
call(GLSurfaceView, 'setRenderMode(I)V', surfaceViewPeer, [0]);
assert.equal(surfaceViewPeer.renderMode, 0);

/* 6. GLUtils：Bitmap 上传为纹理 */
const GLUtils = 'Landroid/opengl/GLUtils;';
const bitmap = { $peer: { width: 2, height: 2, image: null } };
stat(GLUtils, 'texImage2D(IILandroid/graphics/Bitmap;I)V', [GL_TEXTURE_2D, 0, bitmap, 0]);
const utilUpload = mock.last('texImage2D');
assert.equal(utilUpload.args[3], 2);
assert.equal(utilUpload.args[4], 2);
assert.equal(utilUpload.args[8].length, 16);
assert.equal(stat(GLUtils, 'getInternalFormat(Landroid/graphics/Bitmap;)I', [bitmap]), 0x1908);

/* 5. GL10 API 完整面与无工厂时的默认画布尺寸 */
const GL10_API = 'Ljavax/microedition/khronos/opengles/GL10;';
assert.ok(defOf(GL10_API).methods.has('glReadPixels(IIIIIILjava/nio/Buffer;)V'), 'GL10 应提供 glReadPixels');
assert.ok(defOf(GL10_API).methods.has('glNormalPointer(IILjava/nio/Buffer;)V'), 'GL10 应提供 glNormalPointer');
const bareVm = new JavaVM({});
registerFrameworkNativeClasses(bareVm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) bareVm.registry.registerNative(cls);
const bareViewport = bareVm.newArray('[I', 4, [0, 0, 0, 0]);
bareVm.registry.resolve(GLES20).nativeDef.staticMethods.get('glGetIntegerv(I[II)V')(null, [0x0ba2, bareViewport, 0], bareVm);
assert.deepEqual(bareViewport.$data, [0, 0, 720, 1520]);
const realSignatures = [
  'glUniform1fv(II[FI)V',
  'glUniform4fv(IILjava/nio/FloatBuffer;)V',
  'glUniform1iv(II[II)V',
  'glUniformMatrix4fv(IIZ[FI)V',
  'glUniformMatrix4x3fv(IIZLjava/nio/FloatBuffer;)V',
  'glGetActiveAttrib(III[II[II[II[BI)V',
  'glGetActiveUniform(III[II[II[II[BI)V',
  'glCopyTexImage2D(IIIIIIII)V',
  'glTexParameterfv(IILjava/nio/FloatBuffer;)V',
  'glReadPixels(IIIIIII)V',
  'glMapBufferRange(IIII)Ljava/nio/Buffer;',
  'glVertexAttribI4i(IIIII)V',
  'glClearBufferfv(II[FI)V',
  'glDrawBuffers(ILjava/nio/IntBuffer;)V',
  'glGenSamplers(I[II)V',
  'glGetStringi(II)Ljava/lang/String;',
];
for (const signature of realSignatures) {
  assert.ok(defOf('Landroid/opengl/GLES30;').staticMethods.has(signature), `GLES30 缺少真实签名 ${signature}`);
}

console.log('opengl: ok');
