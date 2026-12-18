import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { DexInterpreter } from '../src/runtime/interpreter.js';

/*
 * 解释器一元运算的位模式回归。
 *
 * 在本 VM 里 float 寄存器存的是 IEEE754 位模式（0x82 int-to-float 用
 * numberToFloatBits 装箱），所以 neg-float 只能翻转符号位。宿主曾经写成
 * `-value`（把位模式当整数取负）：0.4f(0x3ecccccd) 会变成 -11.2f
 * (0xc1333333)，ConstraintLayout 权重线性方程组的负系数全部被污染，
 * 2:5:3 的垂直链会解出 19/574/699 这种尺寸。
 */

const vm = new JavaVM({});
const interpreter = new DexInterpreter(vm);

function runStatic(insns, registersSize = 2) {
  const method = {
    classDesc: 'Lregression/UnaryOps;',
    name: 'run',
    isStatic: true,
    proto: { parameters: [], returnType: 'F' },
    code: { insns: Uint16Array.from(insns), registersSize, insSize: 0, tries: [] },
  };
  return interpreter.execute(method, null, []);
}

const floatBits = (n) => {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, n);
  return view.getUint32(0);
};

const doubleValue = (bits) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(64, bits));
  return view.getFloat64(0);
};

// const/high16 v0, #0x3f80 (1.0f) ; neg-float v1, v0 ; return v1
assert.equal(runStatic([0x0015, 0x3f80, 0x017f, 0x010f]) >>> 0, 0xbf800000, 'neg-float 1.0f 应为 -1.0f');

// const v0, #0x3ecccccd (0.4f) ; neg-float v1, v0 ; return v1
assert.equal(
  runStatic([0x0014, 0xcccd, 0x3ecc, 0x017f, 0x010f]) >>> 0,
  floatBits(-0.4),
  'neg-float 0.4f 应为 -0.4f，而不是把位模式当整数取负'
);

// const/high16 v0, #0xbf80 (-1.0f) ; neg-float v1, v0 ; return v1
assert.equal(runStatic([0x0015, 0xbf80, 0x017f, 0x010f]) >>> 0, 0x3f800000, 'neg-float -1.0f 应为 1.0f');

// const-wide/high16 v0, #0x3ff0 (1.0) ; neg-double v2, v0 ; return-wide v2
const negDouble = runStatic([0x0019, 0x3ff0, 0x0280, 0x0210], 4);
assert.equal(doubleValue(negDouble), -1, 'neg-double 1.0 应为 -1.0');

console.log('interpreter unary ops OK', { negFloat: '-0.4f', negDouble: -1 });
