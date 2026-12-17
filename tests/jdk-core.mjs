/**
 * JDK 核心类宿主补全回归（Objects/Comparator/Set/Map/Reader/TimeZone/Package/System/URI）。
 *
 * 断言点都落在真实状态上：数组比较、函数式回调、Map 键值变更、Reader 游标、
 * Intl 时区偏移、URI 组件解析与相对地址计算。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';

const vm = new JavaVM({});
registerFrameworkNativeClasses(vm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);

const stat = (descriptor, key, args) => {
  const definition = vm.registry.resolve(descriptor).nativeDef;
  return definition.staticMethods.get(key)(null, args, vm);
};
const call = (object, key, args = []) => {
  const name = key.slice(0, key.indexOf('('));
  const proto = key.slice(key.indexOf('('));
  return vm.invokeByName(name, proto, object, args);
};
const intArray = (values) => vm.newArray('[I', values.length, values);
const objectArray = (values) => vm.newArray('[Ljava/lang/Object;', values.length, values);
const unbox = (value) => (value?.$peer && typeof value.$peer.value === 'number' ? value.$peer.value : value);

/* 1. Objects：数组深比较、hash、空值回退与越界检查 */
const left = objectArray([1, intArray([2, 3])]);
const right = objectArray([1, intArray([2, 3])]);
assert.equal(stat('Ljava/util/Objects;', 'deepEquals(Ljava/lang/Object;Ljava/lang/Object;)Z', [left, right]), 1);
assert.equal(stat('Ljava/util/Objects;', 'deepEquals(Ljava/lang/Object;Ljava/lang/Object;)Z',
  [left, objectArray([1, intArray([2, 4])])]), 0);
assert.equal(stat('Ljava/util/Objects;', 'isNull(Ljava/lang/Object;)Z', [null]), 1);
assert.equal(stat('Ljava/util/Objects;', 'nonNull(Ljava/lang/Object;)Z', [left]), 1);
assert.equal(stat('Ljava/util/Objects;', 'requireNonNullElse(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;',
  [null, 'fallback']), 'fallback');
assert.throws(
  () => stat('Ljava/util/Objects;', 'checkIndex(II)I', [3, 3]),
  /out of bounds/,
  'checkIndex 必须在越界时抛异常'
);
assert.equal(stat('Ljava/util/Objects;', 'checkFromIndexSize(III)I', [2, 3, 5]), 2);
assert.notEqual(
  stat('Ljava/util/Objects;', 'hash([Ljava/lang/Object;)I', [left]),
  stat('Ljava/util/Objects;', 'hash([Ljava/lang/Object;)I', [objectArray([1, 2])])
);

/* 2. Comparator：自然序、空值策略、comparing + thenComparing 组合 */
const natural = stat('Ljava/util/Comparator;', 'naturalOrder()Ljava/util/Comparator;', []);
assert.ok(Number(call(natural, 'compare(Ljava/lang/Object;Ljava/lang/Object;)I', [1, 2])) < 0);
const reverse = stat('Ljava/util/Comparator;', 'reverseOrder()Ljava/util/Comparator;', []);
assert.ok(Number(call(reverse, 'compare(Ljava/lang/Object;Ljava/lang/Object;)I', [1, 2])) > 0);
const nullsFirst = stat('Ljava/util/Comparator;', 'nullsFirst(Ljava/util/Comparator;)Ljava/util/Comparator;', [natural]);
assert.equal(Number(call(nullsFirst, 'compare(Ljava/lang/Object;Ljava/lang/Object;)I', [null, 5])), -1);

const byLength = stat('Ljava/util/Comparator;', 'comparingInt(Ljava/util/function/ToIntFunction;)Ljava/util/Comparator;', [
  { applyAsInt: (value) => String(value).length },
]);
const byText = stat('Ljava/util/Comparator;', 'comparing(Ljava/util/function/Function;)Ljava/util/Comparator;', [
  { apply: (value) => String(value) },
]);
const combined = call(byLength, 'thenComparing(Ljava/util/Comparator;)Ljava/util/Comparator;', [byText]);
assert.ok(Number(call(combined, 'compare(Ljava/lang/Object;Ljava/lang/Object;)I', ['bb', 'a'])) > 0);
assert.ok(Number(call(combined, 'compare(Ljava/lang/Object;Ljava/lang/Object;)I', ['a', 'b'])) < 0);

/* 3. Set.of：去重且不可修改，copyOf 复用集合内容 */
const ofSet = stat('Ljava/util/Set;', 'of([Ljava/lang/Object;)Ljava/util/Set;', [objectArray(['a', 'b', 'a'])]);
assert.equal(Number(call(ofSet, 'size()I')), 2);
assert.equal(Number(call(ofSet, 'contains(Ljava/lang/Object;)Z', ['b'])), 1);
assert.equal(Number(call(ofSet, 'containsAll(Ljava/util/Collection;)Z', [stat('Ljava/util/Set;',
  'of([Ljava/lang/Object;)Ljava/util/Set;', [objectArray(['a'])])])), 1);
assert.throws(() => call(ofSet, 'add(Ljava/lang/Object;)Z', ['c']), /immutable set/);
const mutableSet = vm.allocateRawObject('Ljava/util/Set;');
mutableSet.$peer = { setItems: ['a', 'b', 'c'] };
assert.equal(Number(call(mutableSet, 'retainAll(Ljava/util/Collection;)Z', [stat('Ljava/util/Set;',
  'of([Ljava/lang/Object;)Ljava/util/Set;', [objectArray(['a', 'c'])])])), 1);
assert.equal(Number(call(mutableSet, 'size()I')), 2);
assert.equal(Number(call(mutableSet, 'retainAll(Ljava/util/Collection;)Z', [stat('Ljava/util/Set;',
  'of([Ljava/lang/Object;)Ljava/util/Set;', [objectArray(['a', 'c'])])])), 0);

/* 4. HashMap：条件删除/替换/compute/merge/forEach/replaceAll 都作用于真实 Map */
const map = vm.instantiate('Ljava/util/HashMap;', []);
call(map, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', ['a', 1]);
call(map, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', ['b', 2]);
assert.equal(Number(call(map, 'remove(Ljava/lang/Object;Ljava/lang/Object;)Z', ['a', 9])), 0);
assert.equal(Number(call(map, 'remove(Ljava/lang/Object;Ljava/lang/Object;)Z', ['a', 1])), 1);
assert.equal(unbox(call(map, 'replace(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', ['b', 3])), 2);
assert.equal(Number(call(map, 'replace(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z', ['b', 3, 4])), 1);
assert.equal(unbox(call(map, 'computeIfAbsent(Ljava/lang/Object;Ljava/util/function/Function;)Ljava/lang/Object;', [
  'c',
  { apply: (key) => key.toUpperCase() },
])), 'C');
assert.equal(unbox(call(map, 'merge(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;', [
  'b',
  10,
  { apply: (oldValue, value) => oldValue + value },
])), 14);
const seen = [];
call(map, 'forEach(Ljava/util/function/BiConsumer;)V', [{ accept: (key, value) => seen.push([key, value]) }]);
assert.deepEqual(seen.map(([key]) => key).sort(), ['b', 'c']);
call(map, 'replaceAll(Ljava/util/function/BiFunction;)V', [{ apply: (key, value) => `${key}:${value}` }]);
assert.equal(jsString(call(map, 'get(Ljava/lang/Object;)Ljava/lang/Object;', ['c'])), 'c:C');
assert.equal(call(map, 'compute(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;', [
  'c',
  () => null,
]), null);
assert.equal(Number(call(map, 'containsKey(Ljava/lang/Object;)Z', ['c'])), 0);

function jsString(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (value.$string !== undefined) return value.$string;
  return value?.$peer?.text ?? String(value);
}

/* 5. Reader：游标推进、跳过、mark/reset 与 ready */
const reader = vm.instantiate('Ljava/io/StringReader;', ['hello world']);
assert.equal(Number(call(reader, 'read()I')), 'h'.charCodeAt(0));
assert.equal(Number(call(reader, 'skip(J)J', [5n])), 5);
assert.equal(call(reader, 'ready()Z'), 1);
call(reader, 'mark(I)V', [100]);
assert.equal(Number(call(reader, 'read()I')), 'w'.charCodeAt(0));
call(reader, 'reset()V', []);
assert.equal(Number(call(reader, 'read()I')), 'w'.charCodeAt(0));
const chars = vm.newArray('[C', 5, 0);
assert.equal(Number(call(reader, 'read([CII)I', [chars, 1, 3])), 3);
assert.equal(String.fromCharCode(...chars.$data.slice(1, 4)), 'orl');
assert.equal(Number(call(reader, 'markSupported()Z')), 1);

/* 6. TimeZone：固定偏移与 IANA 偏移都来自真实时区规则 */
const shanghai = stat('Ljava/util/TimeZone;', 'getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;', ['Asia/Shanghai']);
assert.equal(Number(call(shanghai, 'getRawOffset()I')), 8 * 3600 * 1000);
assert.equal(Number(call(shanghai, 'getOffset(J)I', [0n])), 8 * 3600 * 1000);
assert.equal(Number(call(shanghai, 'observesDaylightTime()Z')), 0);
const fixed = stat('Ljava/util/TimeZone;', 'getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;', ['GMT+05:30']);
assert.equal(Number(call(fixed, 'getRawOffset()I')), 5.5 * 3600 * 1000);
assert.equal(Number(call(shanghai, 'hasSameRules(Ljava/util/TimeZone;)Z', [fixed])), 0);
const zoneId = call(shanghai, 'toZoneId()Ljava/time/ZoneId;');
assert.equal(call(zoneId, 'getId()Ljava/lang/String;'), 'Asia/Shanghai');
const available = stat('Ljava/util/TimeZone;', 'getAvailableIDs()[Ljava/lang/String;', []);
assert.ok(available.$data.includes('UTC'));

/* 7. URI：组件解析、百分号解码、normalize/resolve/relativize */
const uri = vm.instantiate('Ljava/net/URI;', ['https://user@Example.com:8443/a/b/../c%20d?q=1#frag']);
assert.equal(call(uri, 'getScheme()Ljava/lang/String;'), 'https');
assert.equal(call(uri, 'getHost()Ljava/lang/String;'), 'Example.com');
assert.equal(Number(call(uri, 'getPort()I')), 8443);
assert.equal(call(uri, 'getPath()Ljava/lang/String;'), '/a/b/../c d');
assert.equal(call(uri, 'getRawPath()Ljava/lang/String;'), '/a/b/../c%20d');
assert.equal(call(uri, 'getQuery()Ljava/lang/String;'), 'q=1');
assert.equal(call(uri, 'getFragment()Ljava/lang/String;'), 'frag');
assert.equal(call(uri, 'getUserInfo()Ljava/lang/String;'), 'user');
assert.equal(Number(call(uri, 'isAbsolute()Z')), 1);
assert.equal(call(uri, 'normalize()Ljava/net/URI;').$peer.text, 'https://user@example.com:8443/a/c%20d?q=1#frag');
const resolved = call(uri, 'resolve(Ljava/lang/String;)Ljava/net/URI;', ['../x?y=2']);
assert.equal(resolved.$peer.text, 'https://user@Example.com:8443/x?y=2');
const base = vm.instantiate('Ljava/net/URI;', ['https://example.com/a/b/c']);
const target = vm.instantiate('Ljava/net/URI;', ['https://example.com/a/d']);
assert.equal(call(base, 'relativize(Ljava/net/URI;)Ljava/net/URI;', [target]).$peer.text, '../d');
const opaque = vm.instantiate('Ljava/net/URI;', ['mailto:someone@example.com']);
assert.equal(Number(call(opaque, 'isOpaque()Z')), 1);
assert.equal(call(opaque, 'getSchemeSpecificPart()Ljava/lang/String;'), 'someone@example.com');
const content = vm.instantiate('Ljava/net/URI;', ['content://media/external/images/1']);
assert.equal(call(content, 'getAuthority()Ljava/lang/String;'), 'media');
assert.equal(call(content, 'getPath()Ljava/lang/String;'), '/external/images/1');

/* 8. Package：缓存实例并携带包名 */
const pkg = stat('Ljava/lang/Package;', 'getPackage(Ljava/lang/String;)Ljava/lang/Package;', ['com.example']);
assert.equal(call(pkg, 'getName()Ljava/lang/String;'), 'com.example');
assert.equal(
  stat('Ljava/lang/Package;', 'getPackage(Ljava/lang/String;)Ljava/lang/Package;', ['com.example']).$peer,
  pkg.$peer,
  'getPackage 应命中同一个缓存实例'
);
assert.equal(Number(call(pkg, 'isSealed()Z')), 0);
assert.equal(Number(stat('Ljava/lang/Package;', 'getPackages()[Ljava/lang/Package;', []).$data.length), 1);

/* 9. System：属性读写、清空与环境、库名映射 */
assert.equal(stat('Ljava/lang/System;', 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['file.separator']), '/');
assert.equal(stat('Ljava/lang/System;', 'setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;',
  ['demo.key', 'demo-value']), null);
assert.equal(stat('Ljava/lang/System;', 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['demo.key']), 'demo-value');
assert.equal(stat('Ljava/lang/System;', 'clearProperty(Ljava/lang/String;)Ljava/lang/String;', ['demo.key']), 'demo-value');
assert.equal(stat('Ljava/lang/System;', 'getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;',
  ['demo.key', 'fallback']), 'fallback');
const properties = stat('Ljava/lang/System;', 'getProperties()Ljava/util/Properties;', []);
assert.equal(call(properties, 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['os.name']), 'Linux');
assert.equal(stat('Ljava/lang/System;', 'mapLibraryName(Ljava/lang/String;)Ljava/lang/String;', ['crypto']), 'libcrypto.so');
const env = stat('Ljava/lang/System;', 'getenv()Ljava/util/Map;', []);
assert.ok(env?.$peer?.map instanceof Map);
assert.throws(
  () => stat('Ljava/lang/System;', 'loadLibrary(Ljava/lang/String;)V', ['missing']),
  /dlopen failed/
);

/* 10. Properties：set/get/默认值与 entrySet */
const props = vm.instantiate('Ljava/util/Properties;', []);
call(props, 'setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/Object;', ['alpha', '1']);
assert.equal(call(props, 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['alpha']), '1');
assert.equal(Number(call(props, 'size()I')), 1);
assert.equal(Number(call(props, 'containsKey(Ljava/lang/Object;)Z', ['alpha'])), 1);
assert.equal(Number(call(props, 'entrySet()Ljava/util/Set;').$peer.setItems.length), 1);
const xmlOut = { $peer: { data: new Uint8Array() } };
call(props, 'storeToXML(Ljava/io/OutputStream;Ljava/lang/String;)V', [xmlOut, 'demo']);
const xmlText = new TextDecoder().decode(xmlOut.$peer.data);
assert.match(xmlText, /<entry key="alpha">1<\/entry>/);
const xmlIn = {
  $peer: { data: new TextEncoder().encode('<properties><entry key="beta">2</entry></properties>') },
};
call(props, 'loadFromXML(Ljava/io/InputStream;)V', [xmlIn]);
assert.equal(call(props, 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['beta']), '2');
call(props, 'load(Ljava/io/Reader;)V', [vm.instantiate('Ljava/io/StringReader;', ['gamma=3\n'])]);
assert.equal(call(props, 'getProperty(Ljava/lang/String;)Ljava/lang/String;', ['gamma']), '3');
assert.equal(Number(call(props, 'size()I')), 3);

/* 11. Random.nextBytes：确定性填充给定字节数组 */
const random = vm.instantiate('Ljava/util/Random;', [12345n]);
const bytesA = vm.newArray('[B', 8, 0);
const bytesB = vm.newArray('[B', 8, 0);
call(random, 'nextBytes([B)V', [bytesA]);
const randomAgain = vm.instantiate('Ljava/util/Random;', [12345n]);
call(randomAgain, 'nextBytes([B)V', [bytesB]);
assert.deepEqual([...bytesA.$data], [...bytesB.$data], '相同种子应产生相同字节');
assert.ok(bytesA.$data.some((value) => value !== 0), 'nextBytes 应写入真实随机字节');

/* 12. AbstractList：基于真实元素数组的增删改查与哈希 */
const abstractList = vm.instantiate('Ljava/util/AbstractList;', []);
assert.equal(call(abstractList, 'add(Ljava/lang/Object;)Z', ['x']), 1);
call(abstractList, 'add(ILjava/lang/Object;)V', [0, 'y']);
assert.equal(call(abstractList, 'get(I)Ljava/lang/Object;', [0]), 'y');
assert.equal(call(abstractList, 'set(ILjava/lang/Object;)Ljava/lang/Object;', [1, 'z']), 'x');
assert.equal(Number(call(abstractList, 'indexOf(Ljava/lang/Object;)I', ['z'])), 1);
assert.equal(Number(call(abstractList, 'size()I')), 2);
assert.equal(Number(call(abstractList, 'hashCode()I')), 31 * (31 + 'y'.charCodeAt(0)) + 'z'.charCodeAt(0));
assert.equal(call(abstractList, 'remove(I)Ljava/lang/Object;', [0]), 'y');
assert.equal(Number(call(abstractList, 'size()I')), 1);

/* 13. Arrays.spliterator：区间切分视图与遍历 */
const intSpliterator = stat('Ljava/util/Arrays;', 'spliterator([III)Ljava/util/Spliterator$OfInt;',
  [intArray([1, 2, 3, 4, 5]), 1, 4]);
const seenNumbers = [];
call(intSpliterator, 'forEachRemaining(Ljava/util/function/Consumer;)V', [
  { accept: (value) => seenNumbers.push(value) },
]);
assert.deepEqual(seenNumbers, [2, 3, 4]);
assert.equal(Number(call(intSpliterator, 'getExactSizeIfKnown()J')), 0);

/* 14. ThreadLocalRandom：边界内的真实随机值 */
const tlr = vm.allocateRawObject('Ljava/util/concurrent/ThreadLocalRandom;');
tlr.$peer = { seed: 987654 };
const bounded = Number(call(tlr, 'nextInt(II)I', [10, 20]));
assert.ok(bounded >= 10 && bounded < 20);
const boundedLong = call(tlr, 'nextLong(J)J', [5n]);
assert.ok(boundedLong >= 0n && boundedLong < 5n);
assert.ok(Number(call(tlr, 'nextDouble(DD)D', [1, 2])) >= 1);

/* 15. ReentrantReadWriteLock：读写锁计数与线程持有状态 */
const rwlock = vm.instantiate('Ljava/util/concurrent/locks/ReentrantReadWriteLock;', []);
const readLock = call(rwlock, 'readLock()Ljava/util/concurrent/locks/ReentrantReadWriteLock$ReadLock;');
const writeLock = call(rwlock, 'writeLock()Ljava/util/concurrent/locks/ReentrantReadWriteLock$WriteLock;');
call(readLock, 'lock()V');
assert.equal(Number(call(readLock, 'getHoldCount()I')), 1);
assert.equal(Number(call(rwlock, 'getReadLockCount()I')), 1);
call(readLock, 'unlock()V');
assert.equal(Number(call(rwlock, 'getReadLockCount()I')), 0);
call(writeLock, 'lock()V');
assert.equal(Number(call(rwlock, 'isWriteLocked()Z')), 1);
assert.equal(Number(call(writeLock, 'isHeldByCurrentThread()Z')), 1);
assert.equal(Number(call(rwlock, 'getWriteHoldCount()I')), 1);
call(writeLock, 'unlock()V');
assert.equal(Number(call(rwlock, 'isWriteLocked()Z')), 0);

/* 16. Instant：纳秒精度运算、截断、解析与周期差 */
const instant = stat('Ljava/time/Instant;', 'ofEpochSecond(JJ)Ljava/time/Instant;', [1500n, 250000000n]);
assert.equal(call(instant, 'getEpochSecond()J'), 1500n);
assert.equal(Number(call(instant, 'getNano()I')), 250000000);
const plusInstant = call(instant, 'plusNanos(J)Ljava/time/Instant;', [1000000000n]);
assert.equal(call(plusInstant, 'getEpochSecond()J'), 1501n);
const truncatedInstant = call(instant, 'truncatedTo(Ljava/time/temporal/TemporalUnit;)Ljava/time/Instant;', [
  { id: 'MILLIS' },
]);
assert.equal(Number(call(truncatedInstant, 'getNano()I')), 250000000);
const parsed = stat('Ljava/time/Instant;', 'parse(Ljava/lang/CharSequence;)Ljava/time/Instant;',
  ['2020-01-02T03:04:05.123456789Z']);
assert.equal(call(parsed, 'getEpochSecond()J'), BigInt(Date.UTC(2020, 0, 2, 3, 4, 5) / 1000));
assert.equal(Number(call(parsed, 'getNano()I')), 123456789);
const range = call(instant, 'range(Ljava/time/temporal/TemporalField;)Ljava/time/temporal/ValueRange;', [
  { id: 'NANO_OF_SECOND' },
]);
assert.equal(call(range, 'getMaximum()J'), 999999999n);
assert.equal(Number(call(instant, 'isSupported(Ljava/time/temporal/TemporalField;)Z', [{ id: 'INSTANT_SECONDS' }])), 1);
assert.equal(call(instant, 'until(Ljava/time/temporal/Temporal;Ljava/time/temporal/TemporalUnit;)J', [
  parsed,
  { id: 'SECONDS' },
]), ((BigInt(Date.UTC(2020, 0, 2, 3, 4, 5) / 1000) - 1500n) * 1000000000n + 123456789n - 250000000n) / 1000000000n);

/* 17. SparseArray：有序键、setValueAt/append/removeAtRange 与内容比较 */
const sparse = vm.instantiate('Landroid/util/SparseArray;', []);
call(sparse, 'set(ILjava/lang/Object;)V', [7, 'seven']);
call(sparse, 'set(ILjava/lang/Object;)V', [3, 'three']);
call(sparse, 'set(ILjava/lang/Object;)V', [5, 'five']);
assert.equal(Number(call(sparse, 'size()I')), 3);
assert.equal(Number(call(sparse, 'keyAt(I)I', [0])), 3);
assert.equal(call(sparse, 'valueAt(I)Ljava/lang/Object;', [1]), 'five');
assert.equal(Number(call(sparse, 'contains(I)Z', [5])), 1);
assert.equal(Number(call(sparse, 'contains(I)Z', [4])), 0);
call(sparse, 'setValueAt(ILjava/lang/Object;)V', [1, 'FIVE']);
assert.equal(call(sparse, 'get(I)Ljava/lang/Object;', [5]), 'FIVE');
call(sparse, 'append(ILjava/lang/Object;)V', [9, 'nine']);
assert.equal(Number(call(sparse, 'keyAt(I)I', [3])), 9);
const sparseClone = call(sparse, 'clone()Landroid/util/SparseArray;');
assert.equal(Number(call(sparse, 'contentEquals(Landroid/util/SparseArray;)Z', [sparseClone])), 1);
assert.equal(call(sparse, 'contentHashCode()I'), call(sparseClone, 'contentHashCode()I'));
call(sparseClone, 'set(ILjava/lang/Object;)V', [4, 'four']);
assert.equal(Number(call(sparse, 'contentEquals(Landroid/util/SparseArray;)Z', [sparseClone])), 0);
call(sparse, 'removeAtRange(II)V', [0, 2]);
assert.equal(Number(call(sparse, 'size()I')), 2);
assert.equal(Number(call(sparse, 'keyAt(I)I', [0])), 7);

/* 18. StorageManager：OBB 回调、配额/可分配空间与缓存行为标记 */
const storage = vm.instantiate('Landroid/os/storage/StorageManager;', []);
const obbEvents = [];
const obbListener = { onObbStateChange: (path, state) => obbEvents.push([path, state]) };
assert.equal(Number(call(storage, 'mountObb(Ljava/lang/String;Ljava/lang/String;Landroid/os/storage/OnObbStateChangeListener;)Z',
  ['/obb/game.obb', 'key', obbListener])), 1);
assert.equal(Number(call(storage, 'isObbMounted(Ljava/lang/String;)Z', ['/obb/game.obb'])), 1);
assert.equal(obbEvents.length, 1);
assert.equal(obbEvents[0][1], 1);
assert.equal(call(storage, 'getMountedObbPath(Ljava/lang/String;)Ljava/lang/String;', ['/obb/game.obb']), '/obb/game.obb');
assert.equal(Number(call(storage, 'unmountObb(Ljava/lang/String;ZLandroid/os/storage/OnObbStateChangeListener;)Z',
  ['/obb/game.obb', true, obbListener])), 1);
assert.equal(obbEvents[1][1], 0);
assert.equal(Number(call(storage, 'isObbMounted(Ljava/lang/String;)Z', ['/obb/game.obb'])), 0);
const uuidFile = { $peer: { path: '/storage/emulated/0/Android/data/demo' } };
const pathUuid = call(storage, 'getUuidForPath(Ljava/io/File;)Ljava/util/UUID;', [uuidFile]);
assert.match(pathUuid.$peer.text, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const uuidFile2 = { $peer: { path: '/storage/emulated/0/Android/data/demo' } };
assert.equal(call(storage, 'getUuidForPath(Ljava/io/File;)Ljava/util/UUID;', [uuidFile2]).$peer.text, pathUuid.$peer.text);
assert.ok(call(storage, 'getCacheQuotaBytes(Ljava/util/UUID;)J', [pathUuid]) > 0n);
const freeBefore = call(storage, 'getAllocatableBytes(Ljava/util/UUID;)J', [pathUuid]);
call(storage, 'allocateBytes(Ljava/util/UUID;J)V', [pathUuid, 1024n]);
assert.equal(call(storage, 'getAllocatableBytes(Ljava/util/UUID;)J', [pathUuid]), freeBefore - 1024n);
const cacheDir = { $peer: { path: '/data/cache/demo' } };
assert.equal(Number(call(storage, 'isCacheBehaviorGroup(Ljava/io/File;)Z', [cacheDir])), 0);
call(storage, 'setCacheBehaviorGroup(Ljava/io/File;Z)V', [cacheDir, true]);
assert.equal(Number(call(storage, 'isCacheBehaviorGroup(Ljava/io/File;)Z', [cacheDir])), 1);
call(storage, 'setCacheBehaviorTombstone(Ljava/io/File;Z)V', [cacheDir, true]);
assert.equal(Number(call(storage, 'isCacheBehaviorTombstone(Ljava/io/File;)Z', [cacheDir])), 1);

/* 19. MediaStore：pending/original 标记、卷名与版本号 */
const mediaUri = { $peer: { $scheme: 'content', $authority: 'media', $path: '/external_primary/images/media/1', $query: null } };
const pending = stat('Landroid/provider/MediaStore;', 'setIncludePending(Landroid/net/Uri;)Landroid/net/Uri;', [mediaUri]);
assert.match(String(pending.$peer.$query), /include-pending=true/);
const original = stat('Landroid/provider/MediaStore;', 'setRequireOriginal(Landroid/net/Uri;)Landroid/net/Uri;', [pending]);
assert.equal(Number(stat('Landroid/provider/MediaStore;', 'getRequireOriginal(Landroid/net/Uri;)Z', [original])), 1);
assert.equal(Number(stat('Landroid/provider/MediaStore;', 'getRequireOriginal(Landroid/net/Uri;)Z', [mediaUri])), 0);
assert.equal(stat('Landroid/provider/MediaStore;', 'getVolumeName(Landroid/net/Uri;)Ljava/lang/String;', [mediaUri]),
  'external_primary');
assert.equal(stat('Landroid/provider/MediaStore;', 'getVersion(Landroid/content/Context;)Ljava/lang/String;', [null]), '1');
const volumeNames = stat('Landroid/provider/MediaStore;', 'getExternalVolumeNames(Landroid/content/Context;)Ljava/util/Set;', [null]);
assert.equal(Number(call(volumeNames, 'contains(Ljava/lang/Object;)Z', ['external_primary'])), 1);

/* 20. PreferenceManager：命名/模式/存储位置与默认偏好共享实例 */
const manager = vm.instantiate('Landroid/preference/PreferenceManager;', []);
assert.match(String(call(manager, 'getSharedPreferencesName()Ljava/lang/String;')), /_preferences$/);
call(manager, 'setSharedPreferencesName(Ljava/lang/String;)V', ['custom_prefs']);
assert.equal(call(manager, 'getSharedPreferencesName()Ljava/lang/String;'), 'custom_prefs');
call(manager, 'setSharedPreferencesMode(I)V', [1]);
assert.equal(Number(call(manager, 'getSharedPreferencesMode()I')), 1);
assert.equal(Number(call(manager, 'isStorageDefault()Z')), 1);
call(manager, 'setStorageDeviceProtected()V');
assert.equal(Number(call(manager, 'isStorageDeviceProtected()Z')), 1);
call(manager, 'setStorageDefault()V');
assert.equal(Number(call(manager, 'isStorageDefault()Z')), 1);
const prefs = call(manager, 'getSharedPreferences()Landroid/content/SharedPreferences;');
assert.equal(prefs.$peer.name, 'custom_prefs');
const store = { getString: () => 'stored' };
call(manager, 'setPreferenceDataStore(Landroid/preference/PreferenceDataStore;)V', [store]);
assert.equal(call(manager, 'getPreferenceDataStore()Landroid/preference/PreferenceDataStore;'), store);
assert.equal(call(manager, 'findPreference(Ljava/lang/CharSequence;)Landroid/preference/Preference;', ['x']), null);
const screen = call(manager, 'createPreferenceScreen(Landroid/content/Context;)Landroid/preference/PreferenceScreen;', [null]);
assert.ok(screen && screen.$peer && Array.isArray(screen.$peer.$items));

/* 21. ClipData / ClipDescription / Item：构造器、mime 过滤、增删、URI 收集与包裹状态 */
const init = (object, signature, args) => vm.invokeByName('<init>', signature, object, args);
const clipMimes = vm.newArray('[Ljava/lang/String;', 2, ['text/plain', 'text/html']);
const clipItem = vm.allocateRawObject('Landroid/content/ClipData$Item;');
init(clipItem, '(Ljava/lang/CharSequence;Ljava/lang/String;)V', ['hello', '<b>hello</b>']);
assert.equal(call(clipItem, 'coerceToHtmlText(Landroid/content/Context;)Ljava/lang/String;'), '<b>hello</b>');
assert.equal(call(clipItem, 'coerceToText(Landroid/content/Context;)Ljava/lang/CharSequence;'), 'hello');
const clip = vm.allocateRawObject('Landroid/content/ClipData;');
init(clip, '(Ljava/lang/CharSequence;[Ljava/lang/String;Landroid/content/ClipData$Item;)V', ['label', clipMimes, clipItem]);
assert.equal(Number(call(clip, 'getItemCount()I')), 1);
const description = call(clip, 'getDescription()Landroid/content/ClipDescription;');
assert.equal(Number(call(description, 'getMimeTypeCount()I')), 2);
assert.equal(Number(call(description, 'hasMimeType(Ljava/lang/String;)Z', ['text/*'])), 1);
assert.equal(Number(call(description, 'hasMimeType([Ljava/lang/String;)Z',
  [vm.newArray('[Ljava/lang/String;', 1, ['image/png'])])), 0);
assert.equal(Number(stat('Landroid/content/ClipDescription;', 'compareMimeTypes(Ljava/lang/String;Ljava/lang/String;)Z',
  ['text/*', 'text/plain'])), 1);
assert.equal(Number(stat('Landroid/content/ClipDescription;', 'compareMimeTypes(Ljava/lang/String;Ljava/lang/String;)Z',
  ['image/*', 'text/plain'])), 0);
const filteredMimes = call(description, 'filterMimeTypes(Ljava/lang/String;)[Ljava/lang/String;', ['image/*']);
assert.deepEqual([...filteredMimes.$data], ['image/*']);
assert.equal(Number(call(description, 'isStyledText()Z')), 1);
call(description, 'setTimestamp(J)V', [777n]);
assert.equal(call(description, 'getTimestamp()J'), 777n);
const clipExtras = vm.allocateRawObject('Landroid/os/PersistableBundle;');
clipExtras.$peer = {};
call(description, 'setExtras(Landroid/os/PersistableBundle;)V', [clipExtras]);
assert.equal(call(description, 'getExtras()Landroid/os/PersistableBundle;'), clipExtras);
const descriptionCopy = vm.allocateRawObject('Landroid/content/ClipDescription;');
init(descriptionCopy, '(Landroid/content/ClipDescription;)V', [description]);
assert.equal(Number(call(descriptionCopy, 'getMimeTypeCount()I')), 2);
assert.equal(call(descriptionCopy, 'getTimestamp()J'), 777n);
assert.throws(() => {
  const bad = vm.allocateRawObject('Landroid/content/ClipDescription;');
  init(bad, '(Ljava/lang/CharSequence;[Ljava/lang/String;)V', ['bad', vm.newArray('[Ljava/lang/String;', 1, [null])]);
  call(bad, 'validate()V');
}, /MIME/);

const itemUri = vm.allocateRawObject('Landroid/net/Uri;');
itemUri.$peer = { $value: 'content://media/external/images/1' };
const uriItem = vm.allocateRawObject('Landroid/content/ClipData$Item;');
init(uriItem, '(Landroid/net/Uri;)V', [itemUri]);
assert.equal(call(uriItem, 'getUri()Landroid/net/Uri;'), itemUri);
const activityInfo = vm.allocateRawObject('Landroid/content/pm/ActivityInfo;');
activityInfo.$peer = {};
call(uriItem, 'setActivityInfo(Landroid/content/pm/ActivityInfo;)V', [activityInfo]);
assert.equal(call(uriItem, 'getActivityInfo()Landroid/content/pm/ActivityInfo;'), activityInfo);

call(clip, 'addItem(Landroid/content/ClipData$Item;)V', [uriItem]);
assert.equal(Number(call(clip, 'getItemCount()I')), 2);
call(clip, 'setItemAt(ILandroid/content/ClipData$Item;)V', [1, clipItem]);
assert.equal(call(clip, 'getItemAt(I)Landroid/content/ClipData$Item;', [1]), clipItem);
call(clip, 'setItemAt(ILandroid/content/ClipData$Item;)V', [1, uriItem]);
const uriList = vm.allocateRawObject('Ljava/util/ArrayList;');
uriList.$peer = { items: [] };
call(clip, 'collectUris(Ljava/util/List;)V', [uriList]);
assert.deepEqual(uriList.$peer.items.map((entry) => entry.$peer.$value), ['content://media/external/images/1']);

const transfer = call(clip, 'copyForTransferWithActivityInfo()Landroid/content/ClipData;');
assert.notEqual(transfer, clip);
assert.equal(Number(call(transfer, 'getItemCount()I')), 2);
assert.equal(Number(call(clip, 'willParcelWithActivityInfo()Z')), 0);
call(clip, 'prepareToLeaveProcess(ZI)V', [true, 1]);
assert.equal(clip.$leavingProcess, true);
call(clip, 'prepareToEnterProcess(Landroid/content/AttributionSource;)V', [null]);
assert.equal(clip.$leavingProcess, false);
call(clip, 'fixUris(I)V', [2]);
assert.equal(itemUri.$peer.$fixMode, 2);

const clipText = vm.instantiate('Ljava/lang/StringBuilder;', []);
call(clip, 'toShortString(Ljava/lang/StringBuilder;Z)V', [clipText, true]);
assert.match(clipText.$peer.parts.join(''), /ClipData \{/);
const clipParcel = vm.allocateRawObject('Landroid/os/Parcel;');
clipParcel.$peer = {};
call(clip, 'writeToParcel(Landroid/os/Parcel;I)V', [clipParcel, 0]);
assert.equal(clipParcel.$peer.written[0].type, 'ClipData');
assert.equal(clipParcel.$peer.written[0].items.length, 2);

const listClip = vm.allocateRawObject('Landroid/content/ClipData;');
const clipList = vm.allocateRawObject('Ljava/util/ArrayList;');
clipList.$peer = { items: [clipItem] };
init(listClip, '(Landroid/content/ClipDescription;Ljava/util/ArrayList;)V', [description, clipList]);
assert.equal(Number(call(listClip, 'getItemCount()I')), 1);
const clipCopy = vm.allocateRawObject('Landroid/content/ClipData;');
init(clipCopy, '(Landroid/content/ClipData;)V', [clip]);
assert.equal(Number(call(clipCopy, 'getItemCount()I')), 2);
const htmlClip = stat('Landroid/content/ClipData;', 'newHtmlText(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/String;)Landroid/content/ClipData;',
  ['lbl', 'text', '<i>x</i>']);
assert.equal(call(call(htmlClip, 'getItemAt(I)Landroid/content/ClipData$Item;', [0]),
  'getHtmlText()Ljava/lang/String;'), '<i>x</i>');

/* 22. WebView：历史栈、查找、HTTP 认证、打印适配器、消息通道与静态网络能力 */
const webView = vm.allocateRawObject('Landroid/webkit/WebView;');
const webSignature = 'Landroid/webkit/WebView;';
call(webView, '<init>(Landroid/content/Context;Landroid/util/AttributeSet;IZ)V', [null, null, 0, true]);
assert.equal(webView.$peer.privateBrowsing, true);
const jsInterfaces = vm.allocateRawObject('Ljava/util/HashMap;');
jsInterfaces.$peer = { map: new Map([['bridge', vm.allocateRawObject('Ljava/lang/Object;')]]) };
call(vm.allocateRawObject(webSignature), '<init>(Landroid/content/Context;Landroid/util/AttributeSet;ILjava/util/Map;Z)V',
  [null, null, 0, jsInterfaces, false]);
assert.equal(webView.$peer.view.constructor.name, 'WebView');
call(webView, 'loadUrl(Ljava/lang/String;)V', ['https://a.example/']);
call(webView, 'loadUrl(Ljava/lang/String;)V', ['https://b.example/']);
assert.equal(Number(call(webView, 'canGoBack()Z')), 1);
assert.equal(Number(call(webView, 'canGoForward()Z')), 0);
const backForward = call(webView, 'copyBackForwardList()Landroid/webkit/WebBackForwardList;');
assert.equal(Number(call(backForward, 'getSize()I')), 2);
assert.equal(call(backForward, 'getCurrentItem()Landroid/webkit/WebHistoryItem;').$peer.$url, 'https://b.example/');
call(webView, 'goBack()V');
assert.equal(call(webView, 'getUrl()Ljava/lang/String;'), 'https://a.example/');
assert.equal(Number(call(webView, 'canGoForward()Z')), 1);
call(webView, 'goForward()V');
assert.equal(call(webView, 'getUrl()Ljava/lang/String;'), 'https://b.example/');
const webBundle = vm.allocateRawObject('Landroid/os/Bundle;');
webBundle.$peer = { map: new Map() };
assert.equal(Number(call(call(webView, 'saveState(Landroid/os/Bundle;)Landroid/webkit/WebBackForwardList;', [webBundle]), 'getSize()I')), 2);
const restoredView = vm.allocateRawObject(webSignature);
const restoredList = call(restoredView, 'restoreState(Landroid/os/Bundle;)Landroid/webkit/WebBackForwardList;', [webBundle]);
assert.equal(Number(call(restoredList, 'getSize()I')), 2);
assert.equal(call(restoredView, 'getUrl()Ljava/lang/String;'), 'https://b.example/');

call(webView, 'savePassword(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', ['example.com', 'user', 'secret']);
assert.equal(vm.$savedPasswords.get('example.com').password, 'secret');
call(webView, 'setHttpAuthUsernamePassword(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
  ['host.example', 'realm', 'authUser', 'authPass']);
assert.deepEqual([...call(webView, 'getHttpAuthUsernamePassword(Ljava/lang/String;Ljava/lang/String;)[Ljava/lang/String;',
  ['host.example', 'realm']).$data], ['authUser', 'authPass']);
assert.equal(call(webView, 'getHttpAuthUsernamePassword(Ljava/lang/String;Ljava/lang/String;)[Ljava/lang/String;',
  ['host.example', 'missing']), null);

call(webView, 'loadData(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', ['hello hello world', 'text/html', 'utf-8']);
assert.equal(Number(call(webView, 'showFindDialog(Ljava/lang/String;Z)Z', ['hello', true])), 1);
assert.equal(webView.$peer.view.findMatches, 2);
const zoomControls = call(webView, 'getZoomControls()Landroid/view/View;');
assert.equal(zoomControls.$view.$descriptor, 'Landroid/view/View;');
assert.equal(Number(call(webView, 'shouldDelayChildPressedState()Z')), 0);
assert.equal(Number(call(webView, 'isPaused()Z')), 0);
assert.equal(Number(call(webView, 'getVisibleTitleHeight()I')), 0);

const printAdapter = call(webView, 'createPrintDocumentAdapter()Landroid/print/PrintDocumentAdapter;');
call(printAdapter, 'onLayout(Landroid/print/PrintAttributes;Landroid/print/PrintAttributes;Landroid/os/CancellationSignal;Landroid/print/PrintDocumentAdapter$LayoutResultCallback;Landroid/os/Bundle;)V',
  [null, null, null, null, null]);
assert.equal(printAdapter.$peer.pageCount, 1);
const printPages = vm.newArray('[Landroid/print/PageRange;', 1, [vm.allocateRawObject('Landroid/print/PageRange;')]);
call(printAdapter, 'onWrite([Landroid/print/PageRange;Landroid/os/ParcelFileDescriptor;Landroid/os/CancellationSignal;Landroid/print/PrintDocumentAdapter$WriteResultCallback;)V',
  [printPages, null, null, null]);
assert.match(printAdapter.$peer.lastJobPath, /^\/print\/job-\d+\.json$/);
call(printAdapter, 'onFinish()V');
assert.equal(printAdapter.$peer.finished, true);

const webPorts = call(webView, 'createWebMessageChannel()[Landroid/webkit/WebMessagePort;');
assert.equal(webPorts.$data.length, 2);
const messageCallback = vm.allocateRawObject('Landroid/webkit/WebMessagePort$WebMessageCallback;');
call(webPorts.$data[0], 'setWebMessageCallback(Landroid/webkit/WebMessagePort$WebMessageCallback;)V', [messageCallback]);
const webMessage = vm.allocateRawObject('Landroid/webkit/WebMessage;');
call(webMessage, '<init>(Ljava/lang/String;)V', ['ping']);
call(webPorts.$data[1], 'postMessage(Landroid/webkit/WebMessage;)V', [webMessage]);
assert.equal(webPorts.$data[0].$peer.queue.length, 1);
assert.equal(call(webPorts.$data[0].$peer.queue[0], 'getData()Ljava/lang/String;'), 'ping');
call(webView, 'postWebMessage(Landroid/webkit/WebMessage;Landroid/net/Uri;)V', [webMessage, null]);
assert.equal(webView.$peer.view.webMessages.length, 1);

assert.equal(stat(webSignature, 'findAddress(Ljava/lang/String;)Ljava/lang/String;', ['']), null);
assert.match(stat(webSignature, 'findAddress(Ljava/lang/String;)Ljava/lang/String;', ['Shanghai']), /^-?\d+\.\d+,-?\d+\.\d+$/);
stat(webSignature, 'enablePlatformNotifications()V', []);
assert.equal(vm.$platformNotifications, true);
stat(webSignature, 'disablePlatformNotifications()V', []);
assert.equal(vm.$platformNotifications, false);
const pluginList = stat(webSignature, 'getPluginList()Landroid/webkit/PluginList;', []);
assert.equal(call(pluginList, 'getList()Ljava/util/List;').$peer.items.length, 0);
const plugin = vm.allocateRawObject('Landroid/webkit/Plugin;');
call(plugin, '<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', ['Flash', '/p', 'f.so', 'desc']);
call(pluginList, 'addPlugin(Landroid/webkit/Plugin;)V', [plugin]);
assert.equal(call(pluginList, 'getList()Ljava/util/List;').$peer.items.length, 1);
call(pluginList, 'clear()V');
assert.equal(call(pluginList, 'getList()Ljava/util/List;').$peer.items.length, 0);

/* 23. GLSurfaceView / DatePicker / CalendarView：EGL 生命周期、日期范围、网格与解析 */
const glView = vm.allocateRawObject('Landroid/opengl/GLSurfaceView;');
call(glView, '<init>(Landroid/content/Context;)V', [null]);
assert.equal(glView.$peer.renderer, null);
const glCalls = [];
const glRenderer = {
  onSurfaceCreated: () => glCalls.push('created'),
  onSurfaceChanged: (_gl, width, height) => glCalls.push(`changed:${width}x${height}`),
  onDrawFrame: () => glCalls.push('draw'),
};
call(glView, 'setRenderer(Landroid/opengl/GLSurfaceView$Renderer;)V', [glRenderer]);
// AOSP 的 EGL surface 要等视图完成布局才有真实尺寸；0×0 时不触发 GL 回调。
assert.deepEqual(glCalls, []);
call(glView, 'setRenderMode(I)V', [1]);
assert.equal(Number(call(glView, 'getRenderMode()I')), 1);
call(glView, 'setDebugFlags(I)V', [3]);
assert.equal(Number(call(glView, 'getDebugFlags()I')), 3);
call(glView, 'requestRender()V');
assert.deepEqual(glCalls, [], '视图还没有尺寸时不应绘制');
glView.$view.right = 320;
glView.$view.bottom = 240;
call(glView, 'requestRender()V');
assert.deepEqual(glCalls.slice(0, 3), ['created', 'changed:320x240', 'draw'], '拿到真实尺寸后才创建 surface 并出帧');
call(glView, 'setEGLConfigChooser(IIIIII)V', [8, 8, 8, 8, 16, 0]);
assert.equal(glView.$peer.eglConfigChooser.depth, 16);
const glWrapperOutput = vm.allocateRawObject('Ljavax/microedition/khronos/opengles/GL;');
call(glView, 'setGLWrapper(Landroid/opengl/GLSurfaceView$GLWrapper;)V', [{ wrap: () => glWrapperOutput }]);
assert.equal(glView.$peer.glWrapper.wrapped, glWrapperOutput);
const glHolder = vm.allocateRawObject('Landroid/view/SurfaceHolder;');
const createdContext = vm.allocateRawObject('Ljavax/microedition/khronos/egl/EGLContext;');
const createdSurface = vm.allocateRawObject('Ljavax/microedition/khronos/egl/EGLSurface;');
call(glView, 'setEGLContextFactory(Landroid/opengl/GLSurfaceView$EGLContextFactory;)V', [{ createContext: () => createdContext }]);
call(glView, 'setEGLWindowSurfaceFactory(Landroid/opengl/GLSurfaceView$EGLWindowSurfaceFactory;)V', [{ createWindowSurface: () => createdSurface }]);
call(glView, 'surfaceCreated(Landroid/view/SurfaceHolder;)V', [glHolder]);
assert.equal(glView.$peer.eglContext, createdContext);
assert.equal(glView.$peer.eglSurface, createdSurface);
assert.equal(glView.$peer.eglSurfaceCreated, true);
call(glView, 'surfaceChanged(Landroid/view/SurfaceHolder;III)V', [glHolder, 1, 320, 240]);
assert.equal(glView.$peer.surfaceWidth, 320);
assert.equal(glView.$peer.surfaceHeight, 240);
assert.ok(glCalls.includes('changed:320x240'));
let glRedrawn = false;
call(glView, 'surfaceRedrawNeededAsync(Landroid/view/SurfaceHolder;Ljava/lang/Runnable;)V', [glHolder, { run: () => { glRedrawn = true; } }]);
assert.equal(glRedrawn, true);
call(glView, 'setPreserveEGLContextOnPause(Z)V', [true]);
assert.equal(Number(call(glView, 'getPreserveEGLContextOnPause()Z')), 1);
call(glView, 'surfaceDestroyed(Landroid/view/SurfaceHolder;)V', [glHolder]);
assert.equal(glView.$peer.eglSurfaceCreated, false);
call(glView, 'finalize()V');
assert.equal(glView.$peer.finalized, true);

const picker = vm.allocateRawObject('Landroid/widget/DatePicker;');
call(picker, '<init>(Landroid/content/Context;)V', [null]);
assert.equal(Number(call(picker, 'getMode()I')), 1);
const pickerEvents = [];
const pickerListener = { onDateChanged: (_picker, year, month, day) => pickerEvents.push([year, month, day]) };
call(picker, 'init(IIILandroid/widget/DatePicker$OnDateChangedListener;)V', [2024, 1, 29, pickerListener]);
assert.deepEqual(pickerEvents, [[2024, 1, 29]]);
assert.equal(Number(call(picker, 'getYear()I')), 2024);
assert.equal(Number(call(picker, 'getMonth()I')), 1);
assert.equal(Number(call(picker, 'getDayOfMonth()I')), 29);
assert.equal(call(picker, 'getMinDate()J'), BigInt(-2208988800000));
assert.equal(call(picker, 'getMaxDate()J'), BigInt(4102444799000));
call(picker, 'updateDate(III)V', [2023, 0, 1]);
assert.deepEqual(pickerEvents[pickerEvents.length - 1], [2023, 0, 1]);
call(picker, 'setMinDate(J)V', [BigInt(Date.UTC(2024, 0, 1))]);
assert.equal(Number(call(picker, 'getYear()I')), 2024);
assert.equal(Number(call(picker, 'getMonth()I')), 0);
assert.equal(Number(call(picker, 'getDayOfMonth()I')), 1);
const pickerValidations = [];
call(picker, 'setValidationCallback(Landroid/widget/DatePicker$ValidationCallback;)V', [{ onValidationChanged: (valid) => pickerValidations.push(valid) }]);
call(picker, 'setMaxDate(J)V', [BigInt(Date.UTC(2023, 11, 31))]);
assert.deepEqual(pickerValidations, [false]);
call(picker, 'setMaxDate(J)V', [BigInt(Date.UTC(2025, 11, 31))]);
assert.deepEqual(pickerValidations, [false, true]);
assert.equal(Number(call(picker, 'getCalendarViewShown()Z')), 0);
const pickerCalendar = call(picker, 'getCalendarView()Landroid/widget/CalendarView;');
assert.equal(pickerCalendar.$peer.view.constructor.name, 'CalendarView');
assert.equal(pickerCalendar.$peer.date, Date.UTC(2024, 0, 1));
call(picker, 'setCalendarViewShown(Z)V', [true]);
assert.equal(Number(call(picker, 'getCalendarViewShown()Z')), 1);
assert.equal(pickerCalendar.$peer.view.visibility, 0);
call(picker, 'setFirstDayOfWeek(I)V', [2]);
assert.equal(Number(call(picker, 'getFirstDayOfWeek()I')), 2);
assert.equal(pickerCalendar.$peer.view.firstDayOfWeek, 1);
assert.equal(Number(call(picker, 'getSpinnersShown()Z')), 1);
call(picker, 'setSpinnersShown(Z)V', [false]);
assert.equal(Number(call(picker, 'getSpinnersShown()Z')), 0);

const calendarView = vm.allocateRawObject('Landroid/widget/CalendarView;');
call(calendarView, '<init>(Landroid/content/Context;)V', [null]);
call(calendarView, 'setDate(J)V', [BigInt(Date.UTC(2024, 1, 15))]);
assert.equal(call(calendarView, 'getDate()J'), BigInt(Date.UTC(2024, 1, 15)));
assert.equal(Number(calendarView.$peer.view.firstDayOfWeek), 0);
assert.equal(Number(call(calendarView, 'getFirstDayOfWeek()I')), 1);
call(calendarView, 'setFirstDayOfWeek(I)V', [2]);
assert.equal(Number(call(calendarView, 'getFirstDayOfWeek()I')), 2);
assert.equal(calendarView.$peer.view.firstDayOfWeek, 1);
assert.equal(call(calendarView, 'getMinDate()J'), BigInt(-2208988800000));
call(calendarView, 'setMinDate(J)V', [BigInt(Date.UTC(2024, 0, 1))]);
assert.equal(call(calendarView, 'getMinDate()J'), BigInt(Date.UTC(2024, 0, 1)));
call(calendarView, 'setMaxDate(J)V', [BigInt(Date.UTC(2024, 11, 31))]);
assert.equal(call(calendarView, 'getMaxDate()J'), BigInt(Date.UTC(2024, 11, 31)));
calendarView.$peer.view.left = 0;
calendarView.$peer.view.top = 0;
calendarView.$peer.view.right = 700;
calendarView.$peer.view.bottom = 620;
const boundsRect = { $fields: new Map() };
assert.equal(Number(call(calendarView, 'getBoundsForDate(JLandroid/graphics/Rect;)Z', [BigInt(Date.UTC(2024, 1, 15)), boundsRect])), 1);
assert.deepEqual(
  ['left', 'top', 'right', 'bottom'].map((name) => boundsRect.$fields.get('Landroid/graphics/Rect;->' + name + ':I')),
  [300, 228, 400, 326]
);
assert.equal(Number(call(calendarView, 'getBoundsForDate(JLandroid/graphics/Rect;)Z', [BigInt(Date.UTC(2024, 2, 1)), boundsRect])), 0);
const icuCalendar = vm.allocateRawObject('Landroid/icu/util/Calendar;');
assert.equal(Number(stat('Landroid/widget/CalendarView;', 'parseDate(Ljava/lang/String;Landroid/icu/util/Calendar;)Z', ['2024-02-15', icuCalendar])), 1);
assert.deepEqual([icuCalendar.year, icuCalendar.month, icuCalendar.day], [2024, 1, 15]);
assert.equal(Number(stat('Landroid/widget/CalendarView;', 'parseDate(Ljava/lang/String;Landroid/icu/util/Calendar;)Z', ['02/15/2024', icuCalendar])), 1);
assert.equal(Number(stat('Landroid/widget/CalendarView;', 'parseDate(Ljava/lang/String;Landroid/icu/util/Calendar;)Z', ['2024-13-01', icuCalendar])), 0);
assert.equal(Number(stat('Landroid/widget/CalendarView;', 'parseDate(Ljava/lang/String;Landroid/icu/util/Calendar;)Z', ['02/30/2024', icuCalendar])), 0);
assert.equal(Number(stat('Landroid/widget/CalendarView;', 'parseDate(Ljava/lang/String;Landroid/icu/util/Calendar;)Z', ['not-a-date', icuCalendar])), 0);

/* 24. Debug.MemoryInfo 分项统计与 UserHandle uid/gid 换算 */
const memoryInfo = vm.instantiate('Landroid/os/Debug$MemoryInfo;', []);
const memoryTotalPss = Number(call(memoryInfo, 'getTotalPss()I'));
assert.ok(memoryTotalPss > 0);
assert.equal(Number(call(memoryInfo, 'getSummaryTotalPss()I')), memoryTotalPss);
assert.ok(Number(call(memoryInfo, 'getTotalRss()I')) > memoryTotalPss);
assert.ok(Number(call(memoryInfo, 'getSummaryJavaHeap()I')) > 0);
assert.ok(Number(call(memoryInfo, 'getSummaryCode()I')) > 0);
assert.equal(Number(call(memoryInfo, 'hasSwappedOutPss()Z')), 0);
const memoryStats = call(memoryInfo, 'getMemoryStats()Ljava/util/Map;');
assert.equal(memoryStats.$peer.map.get('summary.total-pss'), String(memoryTotalPss));
assert.equal(String(call(memoryInfo, 'getMemoryStat(Ljava/lang/String;)Ljava/lang/String;', ['summary.java-heap'])), String(Number(call(memoryInfo, 'getSummaryJavaHeap()I'))));
assert.equal(call(memoryInfo, 'getMemoryStat(Ljava/lang/String;)Ljava/lang/String;', ['no.such.key']), null);
const memoryInfoCopy = vm.instantiate('Landroid/os/Debug$MemoryInfo;', []);
call(memoryInfoCopy, 'set(Landroid/os/Debug$MemoryInfo;)V', [memoryInfo]);
assert.equal(Number(call(memoryInfoCopy, 'getTotalPss()I')), memoryTotalPss);
const memoryParcel = { $peer: { written: [] } };
call(memoryInfo, 'writeToParcel(Landroid/os/Parcel;I)V', [memoryParcel, 0]);
assert.equal(memoryParcel.$peer.memoryInfo.dalvikPss, memoryInfo.$peer.dalvikPss);
const memoryRestored = vm.instantiate('Landroid/os/Debug$MemoryInfo;', []);
call(memoryRestored, 'readFromParcel(Landroid/os/Parcel;)V', [memoryParcel]);
assert.equal(Number(call(memoryRestored, 'getTotalPss()I')), memoryTotalPss);

const userHandle = vm.instantiate('Landroid/os/UserHandle;', [10]);
assert.equal(Number(call(userHandle, 'getIdentifier()I')), 10);
assert.equal(Number(call(userHandle, 'isOwner()Z')), 0);
assert.equal(Number(call(userHandle, 'isSystem()Z')), 0);
assert.equal(Number(call(userHandle, 'getUid(I)I', [10050])), 1010050);
assert.equal(Number(call(userHandle, 'equals(Ljava/lang/Object;)Z', [{ $peer: { id: 10 } }])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getUid(II)I', [10, 10050])), 1010050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getUserId(I)I', [1010050])), 10);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getAppId(I)I', [1010050])), 10050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isApp(I)Z', [1010050])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isCore(I)Z', [1000])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isIsolated(I)Z', [1090000])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isSameUser(II)Z', [1010050, 1010060])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isSameApp(II)Z', [1010050, 1010060])), 0);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getSharedAppGid(II)I', [0, 10050])), 50050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getSharedAppGid(I)I', [10050])), 50050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getAppIdFromSharedAppGid(I)I', [50050])), 10050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'isSharedAppGid(I)Z', [50050])), 1);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getCacheAppGid(II)I', [0, 10050])), 20050);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'getUserGid(I)I', [2])), 209997);
assert.equal(stat('Landroid/os/UserHandle;', 'formatUid(I)Ljava/lang/String;', [10050]), 'u0a50');
assert.equal(stat('Landroid/os/UserHandle;', 'formatUid(I)Ljava/lang/String;', [1000]), '1000');
assert.equal(Number(stat('Landroid/os/UserHandle;', 'parseUserArg(Ljava/lang/String;)I', ['cur'])), -2);
assert.equal(Number(stat('Landroid/os/UserHandle;', 'parseUserArg(Ljava/lang/String;)I', ['bad'])), -10000);
const uidArray = vm.newArray('[I', 2, 0);
uidArray.$data[0] = 1;
uidArray.$data[1] = 2;
const handleList = stat('Landroid/os/UserHandle;', 'toUserHandles([I)Ljava/util/List;', [uidArray]);
assert.equal(handleList.$peer.items.length, 2);
assert.equal(Number(call(handleList.$peer.items[1], 'getIdentifier()I')), 2);
const uidBack = stat('Landroid/os/UserHandle;', 'fromUserHandles(Ljava/util/List;)[I', [handleList]);
assert.deepEqual(Array.from(uidBack.$data), [1, 2]);
const handleForUid = stat('Landroid/os/UserHandle;', 'getUserHandleForUid(I)Landroid/os/UserHandle;', [1010050]);
assert.equal(Number(call(handleForUid, 'getIdentifier()I')), 10);
const userParcel = { $peer: { written: [] } };
call(userHandle, 'writeToParcel(Landroid/os/Parcel;I)V', [userParcel, 0]);
assert.equal(userParcel.$peer.userId, 10);
const userRestored = stat('Landroid/os/UserHandle;', 'readFromParcel(Landroid/os/Parcel;)Landroid/os/UserHandle;', [userParcel]);
assert.equal(Number(call(userRestored, 'getIdentifier()I')), 10);
const userFromParcel = vm.allocateRawObject('Landroid/os/UserHandle;');
call(userFromParcel, '<init>(Landroid/os/Parcel;)V', [userParcel]);
assert.equal(Number(call(userFromParcel, 'getIdentifier()I')), 10);
const uidBuilder = vm.instantiate('Ljava/lang/StringBuilder;', []);
stat('Landroid/os/UserHandle;', 'formatUid(Ljava/lang/StringBuilder;I)V', [uidBuilder, 10050]);
assert.equal(uidBuilder.$peer.parts.join(''), 'u0a50');

/* 工作线程 sleep 预算：顺序 sleep 不立即退栈，超出预算才让出事件循环 */
vm.workerYieldable = true;
vm.workerSleepBudget = 16;
const clockBefore = vm.clockOffset || 0;
for (let i = 0; i < 16; i++) stat('Ljava/lang/Thread;', 'sleep(J)V', [200n]);
assert.equal((vm.clockOffset || 0) - clockBefore, 16 * 200);
assert.throws(
  () => stat('Ljava/lang/Thread;', 'sleep(J)V', [200n]),
  (error) => error.$apkjsThreadYield === true && error.delay === 200,
);
vm.workerYieldable = false;
vm.workerSleepBudget = 0;

/* Spanned / SpannedString：getSpans 要按区间过滤，且数组长度必须正确 */
{
  const defOf = (descriptor) => vm.registry.resolve(descriptor).nativeDef;
  const spanA = vm.newArray('[I', 1, [1]); // 只需要一个可比较的对象引用
  const spanB = vm.newArray('[I', 1, [2]);
  const spannableDef = defOf('Landroid/text/SpannableString;');
  const spannableObject = vm.allocateRawObject('Landroid/text/SpannableString;');
  const spannable = new spannableDef.ctor(vm, spannableObject);
  spannableObject.$peer = spannable;
  spannableDef.methods.get('<init>(Ljava/lang/CharSequence;)V')(spannable, ['abcdef']);
  spannableDef.methods.get('setSpan(Ljava/lang/Object;III)V')(spannable, [spanA, 1, 3, 0]);
  spannableDef.methods.get('setSpan(Ljava/lang/Object;III)V')(spannable, [spanB, 4, 6, 0]);
  const all = spannableDef.methods.get('getSpans(IILjava/lang/Class;)[Ljava/lang/Object;')(spannable, [0, 6, null], vm);
  assert.equal(all.$data.length, 2, '两个 span 都应返回（原来的写法把数组当成长度，长度是错的）');
  assert.equal(all.$data[0], spanA, '按起点升序返回');
  assert.equal(all.$data[1], spanB);
  const clipped = spannableDef.methods.get('getSpans(IILjava/lang/Class;)[Ljava/lang/Object;')(spannable, [3, 5, null], vm);
  assert.equal(clipped.$data.length, 1, '只返回与 [3,5) 有交集的 span');
  assert.equal(clipped.$data[0], spanB);
  assert.equal(spannableDef.methods.get('getSpanFlags(Ljava/lang/Object;)I')(spannable, [spanA]), 0);

  // SpannedString 是应用侧常用的只读 Spanned 实现（Fossify Notes 确认新建笔记时会调）。
  const spannedDef = defOf('Landroid/text/SpannedString;');
  assert.ok(spannedDef, 'spannedString 必须注册');
  const spannedObject = vm.allocateRawObject('Landroid/text/SpannedString;');
  const spanned = new spannedDef.ctor(vm, spannedObject);
  spannedObject.$peer = spanned;
  spannedDef.methods.get('<init>(Ljava/lang/CharSequence;)V')(spanned, [spannableObject]);
  assert.equal(String(spannedDef.methods.get('toString()Ljava/lang/String;')(spanned)), 'abcdef', '构造时要拷出文本');
  const copied = spannedDef.methods.get('getSpans(IILjava/lang/Class;)[Ljava/lang/Object;')(spanned, [0, 6, null], vm);
  assert.equal(copied.$data.length, 2, 'SpannedString 也要返回 span');
  assert.equal(spannedDef.methods.get('charAt(I)C')(spanned, [1]), 98, 'charAt 应返回 "b"');
  const sliced = spannedDef.methods.get('subSequence(II)Ljava/lang/CharSequence;')(spanned, [2, 5], vm);
  assert.equal(String(sliced.$peer.text), 'cde');
  assert.equal(sliced.$peer.spans.length, 2, '切出来的子串保留所有相交的 span');
  assert.equal(sliced.$peer.spans[0].start, 0);
  assert.equal(sliced.$peer.spans[0].end, 1, '[1,3) 与 [2,5) 相交的部分是 [0,1)（相对子串起点）');
  assert.equal(sliced.$peer.spans[1].start, 2);
  assert.equal(sliced.$peer.spans[1].end, 3);
  assert.equal(String(spannedDef.staticMethods.get('valueOf(Ljava/lang/CharSequence;)Landroid/text/SpannedString;')(null, ['xy'], vm).$peer.text), 'xy');
}

/* 字符串被强转成 Spanned 时（资源文本在真机上是 SpannedString），span 查询要给出空结果 */
{
  const spans = vm.invokeByName('getSpans', '(IILjava/lang/Class;)[Ljava/lang/Object;', 'abc', [0, 3, null]);
  assert.equal(spans.$data.length, 0, 'String 没有 span，应返回空数组而不是 null');
  assert.equal(vm.invokeByName('getSpanStart', '(Ljava/lang/Object;)I', 'abc', [null]), -1);
  assert.equal(vm.invokeByName('getSpanEnd', '(Ljava/lang/Object;)I', 'abc', [null]), -1);
  assert.equal(vm.invokeByName('getSpanFlags', '(Ljava/lang/Object;)I', 'abc', [null]), 0);
  assert.equal(vm.invokeByName('nextSpanTransition', '(IILjava/lang/Class;)I', 'abc', [1, 3, null]), 3);
}

/* 装箱值：模拟器用 JS number/bigint 表示 int/long，check-cast 到包装类必须通过 */
{
  assert.equal(vm.registry.checkCast(3, 'Ljava/lang/Integer;'), 3);
  assert.equal(vm.registry.checkCast(3n, 'Ljava/lang/Long;'), 3n);
  assert.equal(vm.registry.checkCast(true, 'Ljava/lang/Boolean;'), true);
  assert.equal(vm.registry.checkCast(65, 'Ljava/lang/Character;'), 65);
  assert.equal(vm.registry.checkCast(1.5, 'Ljava/lang/Double;'), 1.5);
  let threw = null;
  try {
    vm.registry.checkCast(3, 'Ljava/lang/String;');
  } catch (error) {
    threw = error;
  }
  assert.ok(threw, 'int 强转 String 仍应抛 ClassCastException');
}

console.log('jdk-core OK');
