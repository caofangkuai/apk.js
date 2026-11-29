/**
 * 系统状态类宿主补全回归：Environment / ServiceState / AudioManager。
 *
 * 断言都落在真实状态上：路径拼接、ServiceState 的字段读写与 RIL/网络制式换算、
 * AudioManager 的每路音量、静音、铃声模式与音频焦点栈。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES } from '../src/framework/java-core.js';

const vm = new JavaVM({});
registerFrameworkNativeClasses(vm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);

const defOf = (descriptor) => vm.registry.resolve(descriptor).nativeDef;
const stat = (descriptor, key, args = []) => defOf(descriptor).staticMethods.get(key)(null, args, vm);
const call = (descriptor, key, self, args = []) => defOf(descriptor).methods.get(key)(self, args, vm);
const filePath = (file) => file?.$peer?.path ?? file?.path ?? null;
const intArray = (values) => vm.newArray('[I', values.length, values);

/* 1. Environment：所有目录都由同一套路径规则推导 */
const ENV = 'Landroid/os/Environment;';
assert.equal(stat(ENV, 'getDataDirectoryPath()Ljava/lang/String;'), '/data');
assert.equal(filePath(stat(ENV, 'getDataDirectory()Ljava/io/File;')), '/data');
assert.equal(filePath(stat(ENV, 'getDataDirectory(Ljava/lang/String;)Ljava/io/File;', ['expand'])), '/data/expand');
assert.equal(stat(ENV, 'getDataDirectoryPath(Ljava/lang/String;)Ljava/lang/String;', ['expand']), '/data/expand');
assert.equal(filePath(stat(ENV, 'getDataSystemCeDirectory(I)Ljava/io/File;', [10])), '/data/system_ce/10');
assert.equal(filePath(stat(ENV, 'getDataMiscDeDirectory(I)Ljava/io/File;', [10])), '/data/misc_de/10');
assert.equal(filePath(stat(ENV, 'getDataUserCeDirectory(Ljava/lang/String;I)Ljava/io/File;', [null, 0])), '/data/user/0');
assert.equal(filePath(stat(ENV, 'getDataUserDePackageDirectory(Ljava/lang/String;ILjava/lang/String;)Ljava/io/File;',
  [null, 0, 'com.example'])), '/data/user_de/0/com.example');
assert.equal(filePath(stat(ENV, 'getDataPreloadsFileCacheDirectory(Ljava/lang/String;)Ljava/io/File;',
  ['com.example'])), '/data/preloads/file_cache/com.example');
assert.equal(filePath(stat(ENV, 'getPackageCacheDirectory()Ljava/io/File;')), '/data/package_cache');

const built = stat(ENV, 'buildPath(Ljava/io/File;[Ljava/lang/String;)Ljava/io/File;',
  [vm.makeFile('/data'), vm.newArray('[Ljava/lang/String;', 2, ['app', 'com.example'])]);
assert.equal(filePath(built), '/data/app/com.example');
const builtMany = stat(ENV, 'buildPaths([Ljava/io/File;[Ljava/lang/String;)[Ljava/io/File;',
  [vm.newArray('[Ljava/io/File;', 1, [vm.makeFile('/data')]), vm.newArray('[Ljava/lang/String;', 1, ['misc'])]);
assert.equal(builtMany.$data.length, 1);
assert.equal(filePath(builtMany.$data[0]), '/data/misc');

const appFiles = stat(ENV, 'buildExternalStorageAppFilesDirs(Ljava/lang/String;)[Ljava/io/File;', ['com.example']);
assert.equal(filePath(appFiles.$data[0]), '/storage/emulated/0/Android/data/com.example/files');
assert.equal(filePath(stat(ENV,
  'maybeTranslateEmulatedPathToInternal(Ljava/io/File;)Ljava/io/File;',
  [vm.makeFile('/storage/emulated/0/DCIM')])), '/data/media/0/DCIM');
assert.equal(stat(ENV, 'isStandardDirectory(Ljava/lang/String;)Z', ['Music']), 1);
assert.equal(stat(ENV, 'isStandardDirectory(Ljava/lang/String;)Z', ['NotStandard']), 0);
assert.equal(stat(ENV, 'classifyExternalStorageDirectory(Ljava/io/File;)I',
  [vm.makeFile('/storage/emulated/0/Pictures')]), 7);
assert.equal(stat(ENV, 'classifyExternalStorageDirectory(Ljava/io/File;)I',
  [vm.makeFile('/storage/emulated/0/Unknown')]), 1);

/* 2. ServiceState：字段读写、Bundle 往返与制式换算 */
const SS = 'Landroid/telephony/ServiceState;';
const ssDef = defOf(SS);
const state = {};
ssDef.methods.get('<init>()V')(state, [], vm);
assert.equal(call(SS, 'getState()I', state), 0);
assert.equal(call(SS, 'getVoiceNetworkType()I', state), 13);
assert.equal(call(SS, 'getOperatorNumeric()Ljava/lang/String;', state), '00101');

call(SS, 'setVoiceRegState(I)V', state, [1]);
assert.equal(call(SS, 'getState()I', state), 1);
call(SS, 'setDataRegState(I)V', state, [2]);
assert.equal(call(SS, 'getDataRegistrationState()I', state), 2);
call(SS, 'setOperatorName(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V', state, ['Carrier', 'C', '46000']);
assert.equal(call(SS, 'getVoiceOperatorNumeric()Ljava/lang/String;', state), '46000');
assert.equal(call(SS, 'getDataOperatorNumeric()Ljava/lang/String;', state), '46000');
call(SS, 'setCellBandwidths([I)V', state, [intArray([10, 20])]);
assert.deepEqual(Array.from(call(SS, 'getCellBandwidths()[I', state).$data), [10, 20]);
call(SS, 'setRilDataRadioTechnology(I)V', state, [14]);
assert.equal(call(SS, 'getDataNetworkType()I', state), 13);
call(SS, 'setEmergencyOnly(Z)V', state, [true]);
assert.ok(call(SS, 'isEmergencyOnly()Z', state));

assert.equal(stat(SS, 'rilRadioTechnologyToNetworkType(I)I', [14]), 13);
assert.equal(stat(SS, 'networkTypeToRilRadioTechnology(I)I', [13]), 14);
assert.equal(stat(SS, 'isGsm(I)Z', [13]), 1);
assert.equal(stat(SS, 'isCdma(I)Z', [4]), 1);
assert.equal(stat(SS, 'getBitmaskForTech(I)I', [14]), 1 << 13);
assert.equal(stat(SS, 'convertNetworkTypeBitmaskToBearerBitmask(I)I', [1 << 12]), 1 << 13);
assert.equal(stat(SS, 'convertBearerBitmaskToNetworkTypeBitmask(I)I', [1 << 13]), 1 << 12);
assert.equal(stat(SS, 'frequencyRangeToString(I)Ljava/lang/String;', [4]), 'mmwave');
assert.equal(stat(SS, 'isFrequencyRangeValid(I)Z', [5]), 0);
assert.equal(stat(SS, 'getBetterNRFrequencyRange(II)I', [3, 4]), 4);

const bundle = vm.instantiate('Landroid/os/Bundle;', []);
call(SS, 'fillInNotifierBundle(Landroid/os/Bundle;)V', state, [bundle]);
const restored = stat(SS, 'newFromBundle(Landroid/os/Bundle;)Landroid/telephony/ServiceState;', [bundle]);
assert.equal(call(SS, 'getDataRegState()I', restored.$peer), 2);
assert.equal(call(SS, 'getOperatorNumeric()Ljava/lang/String;', restored.$peer), '46000');

const otherState = {};
ssDef.methods.get('<init>()V')(otherState, [], vm);
call(SS, 'setVoiceRegState(I)V', otherState, [1]);
call(SS, 'setDataRegState(I)V', otherState, [2]);
const merged = stat(SS, 'mergeServiceStates(Landroid/telephony/ServiceState;Landroid/telephony/ServiceState;)Landroid/telephony/ServiceState;', [
  { $peer: state },
  { $peer: otherState },
]);
assert.equal(call(SS, 'getDataRegState()I', merged.$peer), 2);

/* 3. AudioManager：每路音量、静音、铃声模式与焦点都是真实状态 */
const AM = 'Landroid/media/AudioManager;';
const audio = new (defOf(AM).ctor)(vm);
assert.equal(call(AM, 'getStreamMaxVolume(I)I', audio, [3]), 15);
assert.equal(call(AM, 'getStreamVolume(I)I', audio, [3]), 8);
call(AM, 'setStreamVolume(III)V', audio, [3, 11, 0]);
assert.equal(call(AM, 'getStreamVolume(I)I', audio, [3]), 11);
assert.equal(call(AM, 'getLastAudibleStreamVolume(I)I', audio, [3]), 11);
call(AM, 'adjustStreamVolume(III)V', audio, [3, -1, 0]);
assert.equal(call(AM, 'getStreamVolume(I)I', audio, [3]), 10);
call(AM, 'adjustStreamVolume(III)V', audio, [3, 1, 0]);
assert.equal(call(AM, 'getStreamVolume(I)I', audio, [3]), 11);

call(AM, 'setStreamMute(IZ)V', audio, [3, true]);
assert.equal(call(AM, 'isStreamMute(I)Z', audio, [3]), 1);
call(AM, 'setStreamMute(IZ)V', audio, [3, false]);
assert.equal(call(AM, 'isStreamMute(I)Z', audio, [3]), 0);

call(AM, 'setRingerMode(I)V', audio, [0]);
assert.equal(call(AM, 'getRingerMode()I', audio), 0);
assert.equal(call(AM, 'isSilentMode()Z', audio), 1);
call(AM, 'setRingerMode(I)V', audio, [2]);
assert.equal(call(AM, 'isSilentMode()Z', audio), 0);

call(AM, 'setMasterMute(ZI)V', audio, [true, 0]);
assert.ok(call(AM, 'isMasterMute()Z', audio));

assert.equal(call(AM, 'getVolumeIndexForAttributes(Landroid/media/AudioAttributes;)I', audio, [null]), 11);
call(AM, 'setVolumeIndexForAttributes(Landroid/media/AudioAttributes;II)V', audio, [null, 5, 0]);
assert.equal(call(AM, 'getVolumeIndexForAttributes(Landroid/media/AudioAttributes;)I', audio, [null]), 5);
assert.equal(call(AM, 'getMaxVolumeIndexForAttributes(Landroid/media/AudioAttributes;)I', audio, [null]), 15);

call(AM, 'setSupportedSystemUsages([I)V', audio, [intArray([1, 2])]);
assert.deepEqual(Array.from(call(AM, 'getSupportedSystemUsages()[I', audio).$data), [1, 2]);

assert.equal(call(AM, 'getDevicesForStream(I)I', audio, [0]), 1 << 1);
assert.equal(call(AM, 'getDevicesForStream(I)I', audio, [3]), 1 << 2);
assert.equal(stat(AM, 'getDevicesStatic(I)[Landroid/media/AudioDeviceInfo;', [0]).$data.length, 2);
assert.equal(stat(AM, 'isOutputDevice(I)Z', [2]), 1);
assert.equal(stat(AM, 'isInputDevice(I)Z', [2]), 0);
assert.equal(stat(AM, 'isInputDevice(I)Z', [15]), 1);

assert.equal(call(AM, 'requestAudioFocus(Landroid/media/AudioManager$OnAudioFocusChangeListener;II)I', audio, [null, 3, 1]), 1);
assert.equal(call(AM, 'isAudioFocusExclusive()Z', audio), 0);
assert.equal(stat(AM, 'audioFocusToString(I)Ljava/lang/String;', [3]), 'GAIN_TRANSIENT_MAY_DUCK');
assert.equal(stat(AM, 'adjustToString(I)Ljava/lang/String;', [-1]), 'LOWER');
assert.equal(stat(AM, 'flagsToString(I)Ljava/lang/String;', [1 | 4]), 'SHOW_UI|PLAY_SOUND');
assert.equal(stat(AM, 'isValidRingerMode(I)Z', [3]), 0);

/* 4. ApplicationInfo：标志位驱动的派生属性与代码/资源路径 */
const AI = 'Landroid/content/pm/ApplicationInfo;';
const aiDef = defOf(AI);
const ai = {};
aiDef.methods.get('<init>()V')(ai, [], vm);
assert.equal(call(AI, 'isSystemApp()Z', ai), 0);
assert.equal(call(AI, 'isInternal()Z', ai), 1);

call(AI, 'setCodePath(Ljava/lang/String;)V', ai, ['/data/app/base.apk']);
assert.equal(call(AI, 'getCodePath()Ljava/lang/String;', ai), '/data/app/base.apk');
call(AI, 'setSplitCodePaths([Ljava/lang/String;)V', ai,
  [vm.newArray('[Ljava/lang/String;', 1, ['/data/app/split.apk'])]);
assert.deepEqual(Array.from(call(AI, 'getSplitCodePaths()[Ljava/lang/String;', ai).$data), ['/data/app/split.apk']);
assert.deepEqual(Array.from(call(AI, 'getAllApkPaths()[Ljava/lang/String;', ai).$data),
  ['/data/app/base.apk', '/data/app/split.apk']);
call(AI, 'setResourcePath(Ljava/lang/String;)V', ai, ['/data/app/res']);
assert.equal(call(AI, 'getResourcePath()Ljava/lang/String;', ai), '/data/app/res');

ai.flags = 1 | 4 | 4194304; // SYSTEM | HAS_CODE | SUPPORTS_RTL
assert.equal(call(AI, 'isSystemApp()Z', ai), 1);
assert.equal(call(AI, 'hasCode()Z', ai), 1);
assert.equal(call(AI, 'hasRtlSupport()Z', ai), 1);
ai.privateFlags = 8 | 64; // PRIVILEGED | DIRECT_BOOT_AWARE
assert.equal(call(AI, 'isPrivilegedApp()Z', ai), 1);
assert.equal(call(AI, 'isDirectBootAware()Z', ai), 1);
ai.privateFlags |= 262144; // VENDOR
assert.equal(call(AI, 'isVendor()Z', ai), 1);
assert.equal(call(AI, 'isInternal()Z', ai), 0);

ai.uid = 10000;
call(AI, 'initForUser(I)V', ai, [10]);
assert.equal(ai.uid, 1010000);
call(AI, 'setVersionCode(J)V', ai, [1234567890123n]);
assert.equal(ai.versionCode, 1234567890123);
call(AI, 'setHiddenApiEnforcementPolicy(I)V', ai, [2]);
assert.equal(call(AI, 'getHiddenApiEnforcementPolicy()I', ai), 2);
assert.equal(stat(AI, 'isValidHiddenApiEnforcementPolicy(I)Z', [3]), 0);

/* 5. UserManager：单用户模型 + 真实用户/限制/账户/quiet mode 状态 */
const UM = 'Landroid/os/UserManager;';
const um = vm.getSystemService('user').$peer;
const userHandle = (id) => {
  const handle = vm.allocateRawObject('Landroid/os/UserHandle;');
  handle.$peer = { vm, id };
  return handle;
};
const infoId = (info) => info?.$peer?.id ?? null;

assert.equal(call(UM, 'getUserCount()I', um), 1);
assert.equal(call(UM, 'getUserHandle()I', um), 0);
assert.equal(call(UM, 'getUserName()Ljava/lang/String;', um), 'apk.js');
assert.equal(call(UM, 'getUserType()Ljava/lang/String;', um), 'android.os.usertype.full.SYSTEM');
assert.equal(call(UM, 'isPrimaryUser()Z', um), true);
assert.equal(call(UM, 'isAdminUser()Z', um), true);
assert.equal(call(UM, 'isGuestUser()Z', um), false);
assert.equal(call(UM, 'isManagedProfile()Z', um), false);
assert.equal(infoId(call(UM, 'getUserInfo(I)Landroid/content/pm/UserInfo;', um, [0])), 0);
assert.equal(call(UM, 'getUserInfo(I)Landroid/content/pm/UserInfo;', um, [0]).$peer.name, 'apk.js');

// 创建/删除用户走真实记录
const created = call(UM, 'createUser(Ljava/lang/String;I)Landroid/content/pm/UserInfo;', um, ['Work', 0]);
const createdId = infoId(created);
assert.equal(created.$peer.name, 'Work');
assert.equal(call(UM, 'getUserCount()I', um), 2);
assert.equal(call(UM, 'getUsers()Ljava/util/List;', um).$peer.items.length, 2);
assert.equal(call(UM, 'getUserSerialNumber(I)I', um, [createdId]), createdId);
assert.equal(call(UM, 'getUserHandle(I)I', um, [createdId]), createdId);
assert.equal(call(UM, 'getUserForSerialNumber(J)Landroid/os/UserHandle;', um, [BigInt(createdId)]).$peer.id, createdId);
assert.equal(call(UM, 'removeUser(I)Z', um, [createdId]), true);
assert.equal(call(UM, 'removeUser(I)Z', um, [0]), false, '系统用户不可删除');
assert.equal(call(UM, 'getUserCount()I', um), 1);

// 限制项：写入/读取/监听
const restrictionEvents = [];
const restrictionListener = {
  onUserRestrictionsChanged(userId, current, previous) {
    restrictionEvents.push([userId, userBundleKeys(current), userBundleKeys(previous)]);
  },
};
function userBundleKeys(bundle) {
  const map = bundle?.$peer?.map;
  return map instanceof Map ? [...map.keys()] : Object.keys(map || {});
}
call(UM, 'addUserRestrictionsListener(Landroid/os/IUserRestrictionsListener;)V', um, [restrictionListener]);
call(UM, 'setUserRestriction(Ljava/lang/String;Z)V', um, ['no_fun', true]);
assert.equal(call(UM, 'hasUserRestriction(Ljava/lang/String;)Z', um, ['no_fun']), true);
assert.equal(call(UM, 'hasUserRestriction(Ljava/lang/String;)Z', um, ['other']), false);
assert.equal(call(UM, 'getUserRestrictionSource(Ljava/lang/String;Landroid/os/UserHandle;)I', um, ['no_fun', userHandle(0)]), 1);
assert.equal(call(UM, 'getUserRestrictionSource(Ljava/lang/String;Landroid/os/UserHandle;)I', um, ['other', userHandle(0)]), 0);
assert.equal(restrictionEvents.length, 1);
assert.deepEqual(restrictionEvents[0][1], ['no_fun']);
call(UM, 'setUserRestriction(Ljava/lang/String;Z)V', um, ['no_fun', false]);
assert.equal(call(UM, 'hasUserRestriction(Ljava/lang/String;)Z', um, ['no_fun']), false);
assert.equal(restrictionEvents.length, 2);

// profile：父用户、quiet mode、profile id 列表
const profile = call(UM, 'createProfileForUser(Ljava/lang/String;Ljava/lang/String;II)Landroid/content/pm/UserInfo;', um,
  ['WorkProfile', 'android.os.usertype.profile.MANAGED', 0, 0]);
const profileId = infoId(profile);
assert.equal(profile.$peer.profileGroupId, 0);
assert.equal(infoId(call(UM, 'getProfileParent(I)Landroid/content/pm/UserInfo;', um, [profileId])), 0);
assert.deepEqual(Array.from(call(UM, 'getProfileIds(IZ)[I', um, [0, true]).$data), [profileId]);
assert.equal(call(UM, 'getProfiles(I)Ljava/util/List;', um, [0]).$peer.items.length, 1);
assert.equal(call(UM, 'getUserProfiles()Ljava/util/List;', um).$peer.items.length, 2);
assert.equal(call(UM, 'isSameProfileGroup(II)Z', um, [0, profileId]), true);
assert.equal(call(UM, 'getCredentialOwnerProfile(I)I', um, [profileId]), 0);
assert.equal(call(UM, 'requestQuietModeEnabled(ZLandroid/os/UserHandle;)Z', um, [true, userHandle(profileId)]), true);
assert.equal(call(UM, 'isQuietModeEnabled(Landroid/os/UserHandle;)Z', um, [userHandle(profileId)]), true);
assert.equal(call(UM, 'requestQuietModeEnabled(ZLandroid/os/UserHandle;)Z', um, [false, userHandle(profileId)]), true);
assert.equal(call(UM, 'isQuietModeEnabled(Landroid/os/UserHandle;)Z', um, [userHandle(profileId)]), false);

// 应用限制 Bundle 往返
const restrictions = vm.allocateRawObject('Landroid/os/Bundle;');
restrictions.$peer = { vm, map: { read_contacts: true } };
call(UM, 'setApplicationRestrictions(Ljava/lang/String;Landroid/os/Bundle;Landroid/os/UserHandle;)V', um,
  ['com.example', restrictions, userHandle(0)]);
const stored = call(UM, 'getApplicationRestrictions(Ljava/lang/String;)Landroid/os/Bundle;', um, ['com.example']);
assert.equal(stored.$peer.map.get('read_contacts'), true);

// 静态用户类型判定
assert.equal(stat(UM, 'isUserTypeManagedProfile(Ljava/lang/String;)Z', ['android.os.usertype.profile.MANAGED']), true);
assert.equal(stat(UM, 'isUserTypeGuest(Ljava/lang/String;)Z', ['android.os.usertype.full.GUEST']), true);
assert.equal(stat(UM, 'isUserTypeManagedProfile(Ljava/lang/String;)Z', ['android.os.usertype.full.SYSTEM']), false);
assert.equal(stat(UM, 'getMaxSupportedUsers()I'), 1);
assert.equal(stat(UM, 'getUserTypeForStatsd(Ljava/lang/String;)I', ['android.os.usertype.profile.MANAGED']), 6);

console.log('framework state OK');
