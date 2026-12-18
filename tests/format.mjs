import assert from 'node:assert/strict';
import { formatJavaString } from '../src/framework/java-core.js';
import { decodeComplex } from '../src/res/axml.js';

assert.equal(formatJavaString('%.01f mA', [0]), '0.0 mA');
assert.equal(formatJavaString('%.2f', [3.14159]), '3.14');
assert.equal(formatJavaString('%d%%', [42]), '42%');
assert.equal(formatJavaString('%s', ['ok']), 'ok');
assert.equal(formatJavaString('%.01f', [{ $peer: { value: 42 } }]), '42.0');

// ARSC/AXML complex 值：mantissa 是左移 8 位的有符号整数，负值不能被二次符号修正
assert.deepEqual(decodeComplex(0x00000801), { value: 8, unit: 'dp', raw: 0x00000801 });
assert.deepEqual(decodeComplex(0xffffb701), { value: -73, unit: 'dp', raw: 0xffffb701 });
assert.equal(decodeComplex(((0xfffffe << 8) | 1) >>> 0).value, -2);
assert.equal(decodeComplex((1 << 8) | (3 << 4) | 2).value, 1 / 8388608);
console.log('format OK');

/*
 * DateUtils.formatDateTime / FileObserver 宿主实现。
 *
 * 真机 DateUtils 走 ICU；模拟器只需要可读的本地时间（文件列表最后修改时间），
 * 且 FileObserver 不能落成「未绑定方法」（Markor 文件浏览器会刷日志）。
 */
{
  const { JavaVM, parseParameterDescriptors } = await import('../src/runtime/vm.js');
  const { registerFrameworkNativeClasses } = await import('../src/framework/registry.js');
  const vm = new JavaVM({});
  registerFrameworkNativeClasses(vm);
  const proto = '(Landroid/content/Context;JI)Ljava/lang/String;';
  const ref = {
    classDesc: 'Landroid/text/format/DateUtils;',
    name: 'formatDateTime',
    proto: { descriptor: proto, parameters: parseParameterDescriptors(proto), returnType: 'Ljava/lang/String;' },
  };
  const stamp = new Date(2026, 11, 18, 9, 5).getTime();
  assert.equal(vm.invoke(ref, null, [null, stamp, 0x1], 'static'), '09:05', 'FORMAT_SHOW_TIME 只给时间');
  assert.equal(vm.invoke(ref, null, [null, stamp, 0x10 | 0x4], 'static'), '2026年12月18日', '日期 + 年份');
  assert.equal(vm.invoke(ref, null, [null, stamp, 0x10 | 0x20000], 'static'), '2026/12/18', 'FORMAT_NUMERIC_DATE 用斜杠');
  assert.equal(vm.invoke(ref, null, [null, stamp, 0x1 | 0x10 | 0x4], 'static'), '2026年12月18日 09:05', '日期 + 时间');
  const observer = vm.instantiate('Landroid/os/FileObserver;', ['/tmp', 0x2]);
  assert.equal(observer?.$peer?.path, '/tmp', 'FileObserver 应记录监听路径');
  const watch = { classDesc: 'Landroid/os/FileObserver;', name: 'startWatching', proto: { descriptor: '()V', parameters: [], returnType: 'V' } };
  assert.doesNotThrow(() => vm.invoke(watch, observer, [], 'virtual'), 'startWatching 不应抛错');
}
