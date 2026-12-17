import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ApkSimulator } from '../src/entries/android-framework.js';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');

const sim = new ApkSimulator({});
await assert.rejects(() => sim.loadFromUrl('not a url'), /地址无效/);
await assert.rejects(() => sim.loadFromUrl('ftp://example.com/app.apk'), /HTTP\(S\)/);
assert.doesNotThrow(() => sim.assertSize(51 * 1024 * 1024));
const limited = new ApkSimulator({ device: { maxApkSize: 1024 * 1024 } });
assert.throws(() => limited.assertSize(2 * 1024 * 1024), /大小上限/);
assert.throws(() => sim.capture(), /不支持截图/);
const withCanvas = new ApkSimulator({ canvas: { toDataURL: () => 'data:image/png;base64,AA==' } });
assert.equal(withCanvas.capture(), 'data:image/png;base64,AA==');

// 含原生库的 APK 现在可以直接交给模拟器门面：.so 由 JS 多架构解释器执行，
// 不再是拒绝加载的理由。这里用假 start 验证门面把原生库字节原样交给引擎。
{
  const zip = await JSZip.loadAsync(fs.readFileSync(new URL('../apks/ranfen.apk', import.meta.url)));
  const nativeEntry = Object.keys(zip.files).find((name) => /^lib\/[^/]+\/[^/]+\.so$/.test(name));
  assert.ok(nativeEntry, '测试 APK 应含原生库');
  let started = null;
  const nativeSim = new ApkSimulator({});
  nativeSim.start = async (apk) => { started = apk; return nativeSim; };
  await nativeSim.loadFromZip(zip);
  assert.ok(started, '含 lib/ 的 APK 不应再被门面拒绝');
  assert.ok(started.zipEntry(nativeEntry).length > 0, '原生库字节要能从 APK 取到');
}

console.log('api validation OK');
